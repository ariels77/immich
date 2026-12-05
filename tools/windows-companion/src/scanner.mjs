import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { access, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { isPathInside, normalizeComparePath } from './config.mjs';
import { SYSTEM_EXCLUDED_DIR_NAMES, classifyMediaType, getExtension } from './media.mjs';

export function hashFileSha256(filePath, signal = null) {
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

    stream.on('data', (chunk) => hash.update(chunk));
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

async function* walkMediaFiles(rootDir, { excludedNames, quarantineDir, allowedExtensions, errors, signal }) {
  const stack = [rootDir];
  while (stack.length > 0) {
    if (signal?.aborted) {
      return;
    }
    const currentDir = stack.pop();
    if (quarantineDir && isPathInside(currentDir, quarantineDir)) {
      continue;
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

export async function scanScope({
  db,
  scope,
  roots,
  excludeDirNames = [],
  quarantineDir = null,
  allowedExtensions = null,
  onProgress = null,
  signal = null,
}) {
  const scanId = randomUUID();
  const startedAt = new Date().toISOString();
  const normalizedRoots = roots.map((root) => path.resolve(root));
  const availability = await checkRootAvailability(normalizedRoots);
  const availableRoots = availability.filter((item) => item.available).map((item) => item.path);
  const unavailableRoots = availability.filter((item) => !item.available);

  db.insertScanRecord({
    id: scanId,
    scope,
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
  let totalFiles = 0;
  let hashedFiles = 0;
  let reusedFiles = 0;
  let removedFiles = 0;

  const emitProgress = (phase, currentPath = null) => {
    if (onProgress) {
      onProgress({
        scanId,
        scope,
        phase,
        currentPath,
        totalFiles,
        hashedFiles,
        reusedFiles,
        removedFiles,
        errorCount: errors.length,
        availableRoots,
        unavailableRoots,
      });
    }
  };

  try {
    const BATCH_COMMIT_SIZE = 200;
    const pendingOps = [];

    const flushPendingOps = () => {
      if (pendingOps.length === 0) {
        return;
      }
      db.runInTransaction(() => {
        for (const op of pendingOps) {
          if (op.type === 'touch') {
            db.touchFileScan(op.scope, op.filePath, op.scanId, op.rootPath, op.relativePath);
          } else {
            db.upsertFile(op.record);
          }
        }
      });
      pendingOps.length = 0;
    };

    if (!signal?.aborted) {
      removedFiles += db.deleteScopeFilesNotInRoots(scope, normalizedRoots);
    }

    for (const rootPath of availableRoots) {
      if (signal?.aborted) {
        break;
      }
      emitProgress('scanning', rootPath);

      for await (const { fullPath, mediaType } of walkMediaFiles(rootPath, {
        excludedNames,
        quarantineDir,
        allowedExtensions,
        errors,
        signal,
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
        const relativePath = path.relative(rootPath, fullPath);
        const existing = db.getFileByPath(scope, fullPath);

        if (existing && Number(existing.size) === size && Number(existing.mtime_ms) === mtimeMs) {
          pendingOps.push({ type: 'touch', scope, filePath: fullPath, scanId, rootPath, relativePath });
          reusedFiles += 1;
          totalFiles += 1;
        } else {
          try {
            const sha256 = await hashFileSha256(fullPath, signal);
            if (signal?.aborted) {
              break;
            }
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
            totalFiles += 1;
          } catch (error) {
            if (signal?.aborted || error?.name === 'AbortError') {
              break;
            }
            errors.push({ path: fullPath, message: error?.message ?? String(error) });
          }
        }

        if (pendingOps.length >= BATCH_COMMIT_SIZE) {
          flushPendingOps();
        }

        if (totalFiles > 0 && totalFiles % 25 === 0) {
          emitProgress('scanning', fullPath);
        }
      }

      flushPendingOps();

      if (!signal?.aborted) {
        removedFiles += db.deleteUnseenForRoot(scope, rootPath, scanId);
      }
    }

    const status = signal?.aborted ? 'cancelled' : 'completed';
    const finishedAt = new Date().toISOString();
    db.updateScanRecord({
      id: scanId,
      finishedAt,
      totalFiles,
      hashedFiles,
      reusedFiles,
      removedFiles,
      errorCount: errors.length,
      errors: errors.slice(0, 50),
      status,
    });

    emitProgress(status, null);

    return {
      scanId,
      scope,
      status,
      startedAt,
      finishedAt,
      totalFiles,
      hashedFiles,
      reusedFiles,
      removedFiles,
      availableRoots,
      unavailableRoots,
      errors,
    };
  } catch (error) {
    const finishedAt = new Date().toISOString();
    const errorRecord = { path: scope, message: error?.message ?? String(error) };
    try {
      db.updateScanRecord({
        id: scanId,
        finishedAt,
        totalFiles,
        hashedFiles,
        reusedFiles,
        removedFiles,
        errorCount: errors.length + 1,
        errors: [...errors.slice(0, 49), errorRecord],
        status: 'failed',
      });
    } catch {}
    throw error;
  }
}
