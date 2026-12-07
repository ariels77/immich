import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  pathExists,
  resolveCollisionFreePath,
  resolveRealRoots,
  validateRealFileInsideRoots,
} from './fs-utils.mjs';
import { hashFileSha256 } from './scanner.mjs';

const defaultExecFileAsync = promisify(execFile);
const activeEntryLocks = new Set();

function createDomainError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

export function buildQuarantineRelativePath(originalPath) {
  const resolved = path.resolve(originalPath);
  const uncMatch = /^\\\\([^\\]+)\\([^\\]+)\\?(.*)$/.exec(originalPath);
  if (uncMatch) {
    const host = uncMatch[1].replace(/[^a-zA-Z0-9._-]/g, '_');
    const share = uncMatch[2].replace(/[^a-zA-Z0-9._-]/g, '_');
    const rest = uncMatch[3].replace(/^[\\/]+/, '');
    return rest ? path.join('unc', host, share, rest) : path.join('unc', host, share);
  }
  const parsed = path.parse(resolved);
  const drivePrefix = parsed.root
    .replace(/[:\\/]+/g, '')
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .trim();
  const relative = resolved.slice(parsed.root.length).replace(/^[\\/]+/, '');
  return drivePrefix ? path.join(drivePrefix, relative) : relative;
}

export async function safeMoveFile(
  sourcePath,
  destinationPath,
  expectedSha256 = null,
  fsOps = { mkdir, rename, copyFile, unlink, hashFileSha256 },
) {
  const ops = { mkdir, rename, copyFile, unlink, hashFileSha256, ...fsOps };
  await ops.mkdir(path.dirname(destinationPath), { recursive: true });
  const finalDest = await resolveCollisionFreePath(destinationPath);

  try {
    await ops.rename(sourcePath, finalDest);
    return finalDest;
  } catch (error) {
    if (!error || (error.code !== 'EXDEV' && error.code !== 'EPERM')) {
      throw error;
    }
  }

  const tempDest = `${finalDest}.tmp-${randomUUID()}`;
  const sourceHash = expectedSha256 ?? (await ops.hashFileSha256(sourcePath));
  let promoted = false;
  try {
    await ops.copyFile(sourcePath, tempDest);
    const copiedHash = await ops.hashFileSha256(tempDest);
    if (copiedHash !== sourceHash) {
      await ops.unlink(tempDest).catch(() => {});
      throw new Error(`Checksum mismatch while moving ${sourcePath} to ${finalDest}`);
    }
    await ops.rename(tempDest, finalDest);
    promoted = true;
    await ops.unlink(sourcePath);
    return finalDest;
  } catch (error) {
    if (promoted) {
      await ops.unlink(finalDest).catch(() => {});
    } else {
      await ops.unlink(tempDest).catch(() => {});
    }
    throw error;
  }
}

export async function sendToWindowsRecycleBin(
  filePath,
  { platform = process.platform, execFileImpl = defaultExecFileAsync } = {},
) {
  if (platform !== 'win32') {
    throw createDomainError(400, 'Windows Recycle Bin mode is only available on Windows');
  }
  const script =
    "Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($env:IMMICH_DELETE_PATH, 'OnlyErrorDialogs', 'SendToRecycleBin')";
  await execFileImpl('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    windowsHide: true,
    env: {
      ...process.env,
      IMMICH_DELETE_PATH: path.resolve(filePath),
    },
  });
}

function createCompactBatchId() {
  const now = new Date();
  const stamp = [
    now.getUTCFullYear(),
    String(now.getUTCMonth() + 1).padStart(2, '0'),
    String(now.getUTCDate()).padStart(2, '0'),
    'T',
    String(now.getUTCHours()).padStart(2, '0'),
    String(now.getUTCMinutes()).padStart(2, '0'),
    String(now.getUTCSeconds()).padStart(2, '0'),
  ].join('');
  return `${stamp}_${randomUUID().slice(0, 8)}`;
}

async function resolveCurrentSha256(db, resolvedPath, info, signal = null) {
  const indexed = db.getFileByPath('source', resolvedPath);
  if (
    indexed?.sha256 &&
    Number(indexed.size) === Number(info.size) &&
    Number(indexed.mtime_ms) === Math.trunc(info.mtimeMs)
  ) {
    return indexed.sha256;
  }
  return hashFileSha256(resolvedPath, signal);
}

export async function softDeleteFiles({
  db,
  paths,
  config,
  reason = 'duplicate',
  mode = null,
  auditLogger = null,
  batchId: requestedBatchId = null,
  signal = null,
  onProgress = null,
  expectedSha256ByPath = null,
}) {
  const selectedMode = mode ?? config.softDeleteMode ?? 'quarantine';
  const batchId =
    typeof requestedBatchId === 'string' && requestedBatchId.trim()
      ? requestedBatchId.trim()
      : createCompactBatchId();
  const deleted = [];
  const errors = [];
  let completedBytes = 0;
  let processedFiles = 0;
  let cancelled = false;

  const allowedRoots = (config.sourceFolders || []).filter(Boolean);
  const excludedRoots = config.quarantineDir ? [config.quarantineDir] : [];
  const [realAllowedRoots, realExcludedRoots] = await Promise.all([
    resolveRealRoots(allowedRoots),
    resolveRealRoots(excludedRoots),
  ]);

  const getExpectedSha256 = (resolvedPath) => {
    if (!expectedSha256ByPath) {
      return null;
    }
    if (expectedSha256ByPath instanceof Map) {
      return expectedSha256ByPath.get(resolvedPath) || null;
    }
    return expectedSha256ByPath[resolvedPath] || null;
  };

  const emitProgress = (currentFile) => {
    if (!onProgress) {
      return;
    }
    try {
      onProgress({
        batchId,
        processedFiles,
        totalFiles: paths.length,
        deletedFiles: deleted.length,
        errorCount: errors.length,
        completedBytes,
        currentFile,
      });
    } catch {}
  };

  for (const rawPath of paths) {
    if (signal?.aborted) {
      cancelled = true;
      break;
    }

    const resolved = path.resolve(String(rawPath));
    const check = await validateRealFileInsideRoots(resolved, allowedRoots, {
      excludedRoots,
      realAllowedRoots,
      realExcludedRoots,
    });

    if (!check.ok) {
      const message =
        check.reason === 'symlink'
          ? 'Symbolic links cannot be soft-deleted'
          : check.reason === 'symlink-escape' || check.reason === 'outside' || check.reason === 'excluded'
            ? 'Path is outside configured PC source folders'
            : check.message;
      errors.push({ path: resolved, message });
      if (auditLogger) {
        await auditLogger.record({
          action: 'soft_delete',
          status: 'error',
          sourcePath: resolved,
          batchId,
          mode: selectedMode,
          reason,
          errorMessage: message,
        });
      }
      processedFiles += 1;
      emitProgress(resolved);
      continue;
    }

    let sha256 = null;
    const size = Number(check.info.size);

    try {
      sha256 = await resolveCurrentSha256(db, resolved, check.info, signal);
      if (signal?.aborted) {
        cancelled = true;
        break;
      }

      const expectedSha256 = getExpectedSha256(resolved);
      if (expectedSha256 && sha256 !== expectedSha256) {
        const message = 'File changed on disk since last scan — skipped for safety';
        errors.push({ path: resolved, message });
        if (auditLogger) {
          await auditLogger.record({
            action: 'soft_delete',
            status: 'error',
            sourcePath: resolved,
            sha256,
            size,
            batchId,
            mode: selectedMode,
            reason,
            errorMessage: message,
          });
        }
        processedFiles += 1;
        emitProgress(resolved);
        continue;
      }

      let quarantinePath = null;

      if (selectedMode === 'recycle-bin') {
        await sendToWindowsRecycleBin(check.realPath);
      } else {
        const relativeSubpath = buildQuarantineRelativePath(resolved);
        const targetPath = path.join(config.quarantineDir, batchId, relativeSubpath);
        quarantinePath = await safeMoveFile(check.realPath, targetPath, sha256);
      }

      const entry = {
        id: randomUUID(),
        batchId,
        originalPath: resolved,
        quarantinePath,
        sha256,
        size,
        mode: selectedMode,
        reason,
        deletedAt: new Date().toISOString(),
      };
      db.runInTransaction(() => {
        db.insertSoftDelete(entry);
        db.deleteFileByPath('source', resolved);
      });
      deleted.push(entry);
      completedBytes += size;

      if (auditLogger) {
        await auditLogger.record({
          action: 'soft_delete',
          status: 'success',
          sourcePath: resolved,
          destinationPath: quarantinePath,
          sha256,
          size,
          batchId,
          mode: selectedMode,
          reason,
          metadata: { entryId: entry.id },
        });
      }
    } catch (error) {
      if (error?.name === 'AbortError' || signal?.aborted) {
        cancelled = true;
        break;
      }
      const message = error?.message ?? String(error);
      errors.push({ path: resolved, message });
      if (auditLogger) {
        await auditLogger.record({
          action: 'soft_delete',
          status: 'error',
          sourcePath: resolved,
          sha256,
          size,
          batchId,
          mode: selectedMode,
          reason,
          errorMessage: message,
        });
      }
    }
    processedFiles += 1;
    emitProgress(resolved);
  }

  return { batchId, mode: selectedMode, deleted, errors, cancelled };
}

export async function restoreSoftDeleteEntry({ db, id, auditLogger = null }) {
  if (activeEntryLocks.has(id)) {
    throw createDomainError(409, `Entry ${id} is currently being processed`);
  }
  activeEntryLocks.add(id);

  let entry = null;
  try {
    entry = db.getSoftDeleteById(id);
    if (!entry) {
      throw createDomainError(404, `Soft-delete entry ${id} not found`);
    }
    if (entry.restoredAt) {
      throw createDomainError(409, `Entry ${id} was already restored`);
    }
    if (entry.purgedAt) {
      throw createDomainError(409, `Entry ${id} was permanently purged`);
    }
    if (entry.mode !== 'quarantine' || !entry.quarantinePath) {
      throw createDomainError(400, 'Recycle Bin entries must be restored from the Windows Recycle Bin');
    }

    const restoredPath = await safeMoveFile(entry.quarantinePath, entry.originalPath, entry.sha256);
    const restoredAt = new Date().toISOString();
    db.markSoftDeleteRestored(id, restoredAt);

    if (auditLogger) {
      await auditLogger.record({
        action: 'restore',
        status: 'success',
        sourcePath: entry.quarantinePath,
        destinationPath: restoredPath,
        sha256: entry.sha256,
        size: entry.size,
        batchId: entry.batchId,
        mode: entry.mode,
        reason: entry.reason,
        metadata: {
          entryId: id,
          originalPath: entry.originalPath,
          collisionRenamed: restoredPath !== entry.originalPath,
        },
      });
    }

    return {
      id,
      originalPath: entry.originalPath,
      restoredPath,
      restoredAt,
      sha256: entry.sha256,
      collisionRenamed: restoredPath !== entry.originalPath,
    };
  } catch (error) {
    if (auditLogger) {
      await auditLogger.record({
        action: 'restore',
        status: 'error',
        sourcePath: entry?.quarantinePath ?? null,
        destinationPath: entry?.originalPath ?? null,
        sha256: entry?.sha256 ?? null,
        size: entry?.size ?? 0,
        batchId: entry?.batchId ?? null,
        mode: entry?.mode ?? null,
        reason: entry?.reason ?? null,
        errorMessage: error?.message ?? String(error),
        metadata: { entryId: id },
      });
    }
    throw error;
  } finally {
    activeEntryLocks.delete(id);
  }
}

export async function purgeSoftDeleteEntry({ db, id, auditLogger = null }) {
  if (activeEntryLocks.has(id)) {
    throw createDomainError(409, `Entry ${id} is currently being processed`);
  }
  activeEntryLocks.add(id);

  let entry = null;
  try {
    entry = db.getSoftDeleteById(id);
    if (!entry) {
      throw createDomainError(404, `Soft-delete entry ${id} not found`);
    }
    if (entry.purgedAt || entry.restoredAt) {
      return { id, alreadyClosed: true };
    }
    if (entry.mode !== 'quarantine' || !entry.quarantinePath) {
      throw createDomainError(
        400,
        'Recycle Bin entries cannot be purged from Companion — empty them from the Windows Recycle Bin instead',
      );
    }

    if (await pathExists(entry.quarantinePath)) {
      await unlink(entry.quarantinePath);
    }
    const purgedAt = new Date().toISOString();
    db.markSoftDeletePurged(id, purgedAt);

    if (auditLogger) {
      await auditLogger.record({
        action: 'purge',
        status: 'success',
        sourcePath: entry.quarantinePath,
        destinationPath: null,
        sha256: entry.sha256,
        size: entry.size,
        batchId: entry.batchId,
        mode: entry.mode,
        reason: entry.reason,
        metadata: { entryId: id, originalPath: entry.originalPath },
      });
    }

    return { id, purgedAt };
  } catch (error) {
    if (auditLogger) {
      await auditLogger.record({
        action: 'purge',
        status: 'error',
        sourcePath: entry?.quarantinePath ?? null,
        sha256: entry?.sha256 ?? null,
        size: entry?.size ?? 0,
        batchId: entry?.batchId ?? null,
        mode: entry?.mode ?? null,
        reason: entry?.reason ?? null,
        errorMessage: error?.message ?? String(error),
        metadata: { entryId: id },
      });
    }
    throw error;
  } finally {
    activeEntryLocks.delete(id);
  }
}
