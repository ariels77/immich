import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { access, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { isPathInside, normalizeComparePath } from './config.mjs';
import { SYSTEM_EXCLUDED_DIR_NAMES, classifyMediaType, getExtension } from './media.mjs';

export function hashFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath, { highWaterMark: 256 * 1024 });
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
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
    let pendingWrites = 0;
    let inTransaction = false;

    const ensureTransaction = () => {
      if (!inTransaction) {
        db.beginTransaction();
        inTransaction = true;
      }
    };

    const flushTransaction = () => {
      if (inTransaction) {
        db.commitTransaction();
        inTransaction = false;
        pendingWrites = 0;
      }
    };

    try {
      removedFiles += db.deleteScopeFilesNotInRoots(scope, normalizedRoots);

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
            ensureTransaction();
            db.touchFileScan(scope, fullPath, scanId, rootPath, relativePath);
            reusedFiles += 1;
            totalFiles += 1;
            pendingWrites += 1;
          } else {
            try {
              const sha256 = await hashFileSha256(fullPath);
              ensureTransaction();
              db.upsertFile({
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
              });
              hashedFiles += 1;
              totalFiles += 1;
              pendingWrites += 1;
            } catch (error) {
              errors.push({ path: fullPath, message: error?.message ?? String(error) });
            }
          }

          if (pendingWrites >= BATCH_COMMIT_SIZE) {
            flushTransaction();
          }

          if (totalFiles % 25 === 0) {
            emitProgress('scanning', fullPath);
          }
        }

        flushTransaction();

        if (!signal?.aborted) {
          removedFiles += db.deleteUnseenForRoot(scope, rootPath, scanId);
        }
      }
    } catch (innerError) {
      if (inTransaction) {
        db.rollbackTransaction();
        inTransaction = false;
      }
      throw innerError;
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
    db.updateScanRecord({
      id: scanId,
      finishedAt,
      totalFiles,
      hashedFiles,
      reusedFiles,
      removedFiles,
      errorCount: errors.length + 1,
      status: 'failed',
    });
    throw error;
  }
}
