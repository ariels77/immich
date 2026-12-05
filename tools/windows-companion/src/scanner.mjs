import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { access, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { isPathInside, normalizeComparePath } from './config.mjs';
import { SYSTEM_EXCLUDED_DIR_NAMES, classifyMediaType, getExtension } from './media.mjs';

export function hashFileSha256(filePath, signal = null, onChunkBytes = null) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Hashing aborted', 'AbortError'));
      return;
    }

    const hash = createHash('sha256');
    const stream = createReadStream(filePath, { highWaterMark: 256 * 1024 });

    const cleanup = () => {
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
    };

    const onAbort = () => {
      const abortError = new DOMException('Hashing aborted', 'AbortError');
      stream.destroy(abortError);
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    stream.on('data', (chunk) => {
      hash.update(chunk);
      if (onChunkBytes) {
        try {
          onChunkBytes(chunk.length);
        } catch (error) {
          stream.destroy(error);
        }
      }
    });
    stream.on('error', (error) => {
      cleanup();
      reject(error);
    });
    stream.on('end', () => {
      cleanup();
      resolve(hash.digest('hex'));
    });
  });
}

export async function checkRootAvailability(roots) {
  const results = [];
  for (const root of roots) {
    const resolved = path.resolve(root);
    try {
      await access(resolved);
      const info = await stat(resolved);
      if (info.isDirectory()) {
        results.push({ path: resolved, available: true, reason: null });
      } else {
        results.push({ path: resolved, available: false, reason: 'Not a directory' });
      }
    } catch (error) {
      results.push({
        path: resolved,
        available: false,
        reason: error && error.code ? error.code : String(error),
      });
    }
  }
  return results;
}

async function* walkMediaFiles(rootDir, { excludedNames, quarantineDir, allowedExtensions, errors, signal, onDir = null }) {
  const stack = [rootDir];
  while (stack.length > 0) {
    if (signal?.aborted) {
      return;
    }
    const currentDir = stack.pop();
    if (quarantineDir && isPathInside(currentDir, quarantineDir)) {
      continue;
    }
    if (onDir) {
      onDir(currentDir);
    }

    let entries;
    try {
      entries = await readdir(currentDir, { withFileTypes: true });
    } catch (error) {
      errors.push({ path: currentDir, message: error?.message ?? String(error) });
      continue;
    }

    for (const entry of entries) {
      if (signal?.aborted) {
        return;
      }
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isSymbolicLink()) {
        continue;
      }
      if (entry.isDirectory()) {
        if (excludedNames.has(entry.name.toLowerCase())) {
          continue;
        }
        if (quarantineDir && isPathInside(fullPath, quarantineDir)) {
          continue;
        }
        stack.push(fullPath);
        continue;
      }
      if (!entry.isFile()) {
        continue;
      }
      const mediaType = classifyMediaType(fullPath, allowedExtensions);
      if (mediaType) {
        yield { fullPath, mediaType };
      }
    }
  }
}

const BATCH_COMMIT_SIZE = 200;
const HASHED_FLUSH_THRESHOLD = 50;
const FLUSH_INTERVAL_MS = 2000;
const PROGRESS_EMIT_INTERVAL_MS = 200;
const CACHED_YIELD_BATCH = 100;
const CACHED_YIELD_INTERVAL_MS = 50;

function yieldEventLoop() {
  return new Promise((resolve) => setImmediate(resolve));
}

export async function scanScope({
  db,
  scope,
  requestedScope = scope,
  roots,
  excludeDirNames = [],
  quarantineDir = null,
  allowedExtensions = null,
  onProgress = null,
  signal = null,
}) {
  const scanId = randomUUID();
  const scanStartedMs = Date.now();
  const startedAt = new Date(scanStartedMs).toISOString();
  const normalizedRoots = roots.map((root) => path.resolve(root));
  const availability = await checkRootAvailability(normalizedRoots);
  const availableRoots = availability.filter((item) => item.available).map((item) => item.path);
  const unavailableRoots = availability.filter((item) => !item.available);

  db.insertScanRecord({
    id: scanId,
    scope,
    requestedScope,
    roots: normalizedRoots,
    startedAt,
    status: 'running',
  });

  const excludedNames = new Set([
    ...SYSTEM_EXCLUDED_DIR_NAMES,
    ...excludeDirNames.map((name) => name.toLowerCase()),
  ]);

  const errors = [];
  const visitedPaths = new Set();
  const pendingOps = [];
  let discoveredFiles = 0;
  let totalBytes = 0;
  let totalFiles = 0;
  let processedFiles = 0;
  let hashedFiles = 0;
  let reusedFiles = 0;
  let removedFiles = 0;
  let processedBytes = 0;
  let hashedBytes = 0;
  let currentFileBytes = 0;
  let currentFileSize = 0;
  let hashedSinceFlush = 0;
  let lastFlushAt = scanStartedMs;
  let lastProgressEmitAt = 0;
  let scanningStartedMs = null;
  let activeHashingMs = 0;
  let currentHashStartMs = null;

  const emitProgress = (phase, currentPath = null, { force = false } = {}) => {
    if (!onProgress) {
      return;
    }
    const now = Date.now();
    if (!force && now - lastProgressEmitAt < PROGRESS_EMIT_INTERVAL_MS) {
      return;
    }
    lastProgressEmitAt = now;

    const elapsedMs = Math.max(0, now - scanStartedMs);
    const scanElapsedMs = scanningStartedMs !== null ? Math.max(0, now - scanningStartedMs) : 0;
    const effectiveHashingMs =
      activeHashingMs + (currentHashStartMs !== null ? Math.max(0, now - currentHashStartMs) : 0);
    const effectiveProcessedBytes =
      totalBytes > 0 ? Math.min(totalBytes, processedBytes + currentFileBytes) : processedBytes + currentFileBytes;

    let percent = null;
    if (phase === 'completed') {
      percent = 100;
    } else if (phase === 'scanning' || phase === 'finalizing') {
      if (discoveredFiles === 0) {
        percent = 100;
      } else if (totalBytes > 0) {
        percent = Math.min(100, Math.round((effectiveProcessedBytes / totalBytes) * 1000) / 10);
      } else {
        percent = Math.min(100, Math.round((processedFiles / discoveredFiles) * 1000) / 10);
      }
    }

    const filesPerSec = scanElapsedMs >= 250 ? Number((processedFiles / (scanElapsedMs / 1000)).toFixed(1)) : 0;
    const bytesPerSec = effectiveHashingMs >= 200 ? Math.round(hashedBytes / (effectiveHashingMs / 1000)) : 0;

    let etaMs = null;
    if (phase === 'scanning' && totalBytes > 0) {
      const remainingBytes = Math.max(0, totalBytes - effectiveProcessedBytes);
      if (remainingBytes === 0) {
        etaMs = 0;
      } else if (bytesPerSec > 0 && effectiveHashingMs >= 500) {
        etaMs = Math.round((remainingBytes / bytesPerSec) * 1000);
      }
    }

    onProgress({
      scanId,
      scope,
      phase,
      currentPath,
      discoveredFiles,
      totalFiles,
      processedFiles,
      hashedFiles,
      reusedFiles,
      removedFiles,
      totalBytes,
      processedBytes: effectiveProcessedBytes,
      hashedBytes,
      currentFileBytes,
      currentFileSize,
      percent,
      elapsedMs,
      scanElapsedMs,
      filesPerSec,
      bytesPerSec,
      etaMs,
      lastUpdatedAt: new Date(now).toISOString(),
      errorCount: errors.length,
      availableRoots,
      unavailableRoots,
    });
  };

  const flushPendingOps = ({ forceProgressRow = false } = {}) => {
    if (pendingOps.length === 0 && !forceProgressRow) {
      return false;
    }
    db.runInTransaction(() => {
      for (const op of pendingOps) {
        if (op.type === 'touch') {
          db.touchFileScan(op.scope, op.filePath, op.scanId, op.rootPath, op.relativePath);
        } else {
          db.upsertFile(op.record);
        }
      }
      db.updateScanProgress({
        id: scanId,
        discoveredFiles,
        totalFiles,
        hashedFiles,
        reusedFiles,
        removedFiles,
        processedBytes,
        totalBytes,
        errorCount: errors.length,
      });
    });
    pendingOps.length = 0;
    hashedSinceFlush = 0;
    lastFlushAt = Date.now();
    return true;
  };

  try {
    if (!signal?.aborted) {
      removedFiles += db.deleteScopeFilesNotInRoots(scope, normalizedRoots);
    }

    const allRootsUnavailable = availableRoots.length === 0 && unavailableRoots.length > 0;
    const discoveredByRoot = [];

    if (!signal?.aborted && !allRootsUnavailable) {
      emitProgress('discovering', availableRoots[0] || null, { force: true });

      for (const rootPath of availableRoots) {
        if (signal?.aborted) {
          break;
        }
        const rootFiles = [];
        for await (const { fullPath, mediaType } of walkMediaFiles(rootPath, {
          excludedNames,
          quarantineDir,
          allowedExtensions,
          errors,
          signal,
          onDir: (dirPath) => emitProgress('discovering', dirPath),
        })) {
          if (signal?.aborted) {
            break;
          }
          const compareKey = normalizeComparePath(fullPath);
          if (visitedPaths.has(compareKey)) {
            continue;
          }
          visitedPaths.add(compareKey);

          let info;
          try {
            info = await stat(fullPath);
          } catch (error) {
            errors.push({ path: fullPath, message: error?.message ?? String(error) });
            continue;
          }

          const size = Number(info.size);
          const mtimeMs = Math.trunc(info.mtimeMs);
          const birthtimeMs = Math.trunc(info.birthtimeMs || info.mtimeMs);
          discoveredFiles += 1;
          totalBytes += size;
          rootFiles.push({ fullPath, mediaType, size, mtimeMs, birthtimeMs });

          emitProgress('discovering', fullPath, { force: discoveredFiles % 25 === 0 });
        }
        discoveredByRoot.push({ rootPath, files: rootFiles });
      }
    }

    visitedPaths.clear();

    const completedRoots = [];

    if (!signal?.aborted && !allRootsUnavailable) {
      scanningStartedMs = Date.now();
      flushPendingOps({ forceProgressRow: true });
      emitProgress('scanning', discoveredByRoot[0]?.files[0]?.fullPath || availableRoots[0] || null, { force: true });

      let cachedSinceYield = 0;
      let lastYieldAt = Date.now();

      for (const entry of discoveredByRoot) {
        const { rootPath, files } = entry;
        if (signal?.aborted) {
          break;
        }

        for (const item of files) {
          if (signal?.aborted) {
            break;
          }
          const { fullPath, mediaType } = item;
          let { size, mtimeMs, birthtimeMs } = item;
          const relativePath = path.relative(rootPath, fullPath);
          const existing = db.getFileByPath(scope, fullPath);

          if (existing && Number(existing.size) === size && Number(existing.mtime_ms) === mtimeMs) {
            pendingOps.push({ type: 'touch', scope, filePath: fullPath, scanId, rootPath, relativePath });
            reusedFiles += 1;
            totalFiles += 1;
            processedFiles += 1;
            processedBytes += size;
            cachedSinceYield += 1;
          } else {
            let freshInfo;
            try {
              freshInfo = await stat(fullPath);
            } catch (error) {
              processedFiles += 1;
              processedBytes += size;
              errors.push({ path: fullPath, message: error?.message ?? String(error) });
              emitProgress('scanning', fullPath, { force: processedFiles % 25 === 0 });
              continue;
            }
            const freshSize = Number(freshInfo.size);
            const freshMtimeMs = Math.trunc(freshInfo.mtimeMs);
            const freshBirthtimeMs = Math.trunc(freshInfo.birthtimeMs || freshInfo.mtimeMs);
            if (freshSize !== size) {
              totalBytes = Math.max(0, totalBytes + (freshSize - size));
              size = freshSize;
            }
            mtimeMs = freshMtimeMs;
            birthtimeMs = freshBirthtimeMs;

            if (existing && Number(existing.size) === size && Number(existing.mtime_ms) === mtimeMs) {
              pendingOps.push({ type: 'touch', scope, filePath: fullPath, scanId, rootPath, relativePath });
              reusedFiles += 1;
              totalFiles += 1;
              processedFiles += 1;
              processedBytes += size;
            } else {
              currentFileBytes = 0;
              currentFileSize = size;
              currentHashStartMs = Date.now();
              emitProgress('scanning', fullPath);
              try {
                const sha256 = await hashFileSha256(fullPath, signal, (chunkLength) => {
                  currentFileBytes = size > 0 ? Math.min(size, currentFileBytes + chunkLength) : currentFileBytes + chunkLength;
                  hashedBytes += chunkLength;
                  emitProgress('scanning', fullPath);
                });
                activeHashingMs += Math.max(0, Date.now() - currentHashStartMs);
                currentHashStartMs = null;
                currentFileBytes = 0;
                currentFileSize = 0;
                if (signal?.aborted) {
                  break;
                }

                const postInfo = await stat(fullPath);
                if (Number(postInfo.size) !== size || Math.trunc(postInfo.mtimeMs) !== mtimeMs) {
                  processedFiles += 1;
                  processedBytes += size;
                  errors.push({ path: fullPath, message: 'File modified while hashing' });
                } else {
                  pendingOps.push({
                    type: 'upsert',
                    record: {
                      path: fullPath,
                      scope,
                      rootPath,
                      relativePath,
                      fileName: path.basename(fullPath),
                      ext: getExtension(fullPath),
                      mediaType,
                      size,
                      mtimeMs,
                      birthtimeMs,
                      sha256,
                      scanId,
                      updatedAt: new Date().toISOString(),
                    },
                  });
                  hashedFiles += 1;
                  hashedSinceFlush += 1;
                  totalFiles += 1;
                  processedFiles += 1;
                  processedBytes += size;
                }
              } catch (error) {
                if (currentHashStartMs !== null) {
                  activeHashingMs += Math.max(0, Date.now() - currentHashStartMs);
                  currentHashStartMs = null;
                }
                currentFileBytes = 0;
                currentFileSize = 0;
                if (signal?.aborted || error?.name === 'AbortError') {
                  break;
                }
                processedFiles += 1;
                processedBytes += size;
                errors.push({ path: fullPath, message: error?.message ?? String(error) });
              }
            }
          }

          let didFlush = false;
          if (
            pendingOps.length >= BATCH_COMMIT_SIZE ||
            hashedSinceFlush >= HASHED_FLUSH_THRESHOLD ||
            (pendingOps.length > 0 && Date.now() - lastFlushAt >= FLUSH_INTERVAL_MS)
          ) {
            didFlush = flushPendingOps();
          }

          emitProgress('scanning', fullPath, { force: processedFiles > 0 && processedFiles % 25 === 0 });

          if (didFlush || cachedSinceYield >= CACHED_YIELD_BATCH || Date.now() - lastYieldAt >= CACHED_YIELD_INTERVAL_MS) {
            cachedSinceYield = 0;
            lastYieldAt = Date.now();
            await yieldEventLoop();
          }
        }

        flushPendingOps();
        files.length = 0;

        if (!signal?.aborted) {
          completedRoots.push(rootPath);
        }
      }

      if (!signal?.aborted && completedRoots.length > 0) {
        emitProgress('finalizing', completedRoots[completedRoots.length - 1], { force: true });
        for (const rootPath of completedRoots) {
          removedFiles += db.deleteUnseenForRoot(scope, rootPath, scanId);
        }
      }
    }

    flushPendingOps();

    const status = signal?.aborted ? 'cancelled' : allRootsUnavailable ? 'unavailable' : 'completed';
    const finishedAt = new Date().toISOString();
    db.updateScanRecord({
      id: scanId,
      finishedAt,
      discoveredFiles,
      totalFiles,
      hashedFiles,
      reusedFiles,
      removedFiles,
      processedBytes,
      totalBytes,
      errorCount: errors.length,
      errors: errors.slice(0, 50),
      status,
    });

    emitProgress(status, null, { force: true });

    return {
      scanId,
      scope,
      requestedScope,
      status,
      startedAt,
      finishedAt,
      discoveredFiles,
      totalFiles,
      hashedFiles,
      reusedFiles,
      removedFiles,
      processedBytes,
      totalBytes,
      availableRoots,
      unavailableRoots,
      errors,
    };
  } catch (error) {
    try {
      flushPendingOps();
    } catch {}
    const finishedAt = new Date().toISOString();
    const errorRecord = { path: scope, message: error?.message ?? String(error) };
    try {
      db.updateScanRecord({
        id: scanId,
        finishedAt,
        discoveredFiles,
        totalFiles,
        hashedFiles,
        reusedFiles,
        removedFiles,
        processedBytes,
        totalBytes,
        errorCount: errors.length + 1,
        errors: [...errors.slice(0, 49), errorRecord],
        status: 'failed',
      });
    } catch {}
    throw error;
  }
}
