import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFile, lstat, mkdir, realpath, rename, rmdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { isPathInside, normalizeComparePath } from './config.mjs';
import {
  pathExists,
  resolveCollisionFreePath,
  resolveRealRoots,
  validateRealFileInsideRoots,
} from './fs-utils.mjs';
import { BACKUP_QUARANTINE_DIR_NAME } from './media.mjs';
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

export async function pruneEmptyFolders(
  startDirs,
  roots,
  { excludedRoots = [], realAllowedRoots = null, realExcludedRoots = null } = {},
) {
  const validRoots = (roots || []).filter(Boolean).map((root) => path.resolve(root));
  if (validRoots.length === 0 || !Array.isArray(startDirs) || startDirs.length === 0) {
    return [];
  }
  const validExcluded = (excludedRoots || []).filter(Boolean).map((root) => path.resolve(root));
  const rootKeySet = new Set(validRoots.map((root) => normalizeComparePath(root)));
  const realAllowed =
    Array.isArray(realAllowedRoots) && realAllowedRoots.length === validRoots.length
      ? realAllowedRoots
      : await resolveRealRoots(validRoots);
  const realRootKeySet = new Set(realAllowed.map((root) => normalizeComparePath(root)));
  const realExcluded =
    Array.isArray(realExcludedRoots) && realExcludedRoots.length === validExcluded.length
      ? realExcludedRoots
      : await resolveRealRoots(validExcluded);

  const uniqueCandidates = new Map();
  for (const dir of startDirs) {
    if (typeof dir !== 'string' || !dir.trim()) {
      continue;
    }
    const resolved = path.resolve(dir);
    uniqueCandidates.set(normalizeComparePath(resolved), resolved);
  }
  const sortedCandidates = [...uniqueCandidates.values()].sort(
    (a, b) => b.split(path.sep).length - a.split(path.sep).length || b.length - a.length,
  );

  const removed = [];
  const removedKeys = new Set();
  for (const startDir of sortedCandidates) {
    let current = startDir;
    for (let depth = 0; depth < 128; depth += 1) {
      const currentKey = normalizeComparePath(current);
      if (rootKeySet.has(currentKey) || removedKeys.has(currentKey)) {
        break;
      }
      if (!validRoots.some((root) => isPathInside(current, root))) {
        break;
      }
      if (validExcluded.some((root) => isPathInside(current, root))) {
        break;
      }

      let info;
      try {
        info = await lstat(current);
      } catch {
        break;
      }
      if (info.isSymbolicLink() || !info.isDirectory()) {
        break;
      }

      let realCurrent;
      try {
        realCurrent = await realpath(current);
      } catch {
        break;
      }
      const realCurrentKey = normalizeComparePath(realCurrent);
      if (realRootKeySet.has(realCurrentKey)) {
        break;
      }
      if (!realAllowed.some((root) => isPathInside(realCurrent, root))) {
        break;
      }
      if (realExcluded.some((root) => isPathInside(realCurrent, root))) {
        break;
      }

      try {
        await rmdir(realCurrent);
      } catch {
        break;
      }
      removedKeys.add(currentKey);
      removed.push(current);

      const parent = path.dirname(current);
      if (parent === current) {
        break;
      }
      current = parent;
    }
  }
  return removed;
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
        scope: 'source',
        reason,
        deletedAt: new Date().toISOString(),
      };
      const sourceRootPath =
        allowedRoots
          .filter((root) => isPathInside(resolved, root))
          .sort((a, b) => b.length - a.length)[0] ||
        check.matchingRoot ||
        '';
      const relativePath = sourceRootPath ? path.relative(path.resolve(sourceRootPath), resolved) : '';
      db.runInTransaction(() => {
        db.insertSoftDelete(entry);
        db.deleteFileByPath('source', resolved);
        if (sha256) {
          db.insertMirrorDeletion({
            id: randomUUID(),
            softDeleteId: entry.id,
            sourcePath: resolved,
            sourceRootPath,
            relativePath,
            sha256,
            size,
            createdAt: entry.deletedAt,
          });
        }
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

  const removedFolders = await pruneEmptyFolders(
    deleted.map((entry) => path.dirname(entry.originalPath)),
    allowedRoots,
    { excludedRoots, realAllowedRoots, realExcludedRoots },
  );
  if (auditLogger && removedFolders.length > 0) {
    for (const folderPath of removedFolders) {
      await auditLogger.record({
        action: 'prune_empty_folder',
        status: 'success',
        sourcePath: folderPath,
        batchId,
        mode: selectedMode,
        reason,
        metadata: { scope: 'source' },
      });
    }
  }

  return { batchId, mode: selectedMode, deleted, errors, cancelled, removedFolders };
}

async function assertBackupQuarantineAccessible(quarantinePath, backupFolders = [], verb = 'accessing') {
  const configuredRoots = (backupFolders || []).filter(Boolean);
  let matchingRoot = configuredRoots
    .filter((root) => isPathInside(quarantinePath, root))
    .sort((a, b) => b.length - a.length)[0];

  if (!matchingRoot && configuredRoots.length > 0) {
    const realRoots = await resolveRealRoots(configuredRoots);
    matchingRoot = realRoots
      .filter((root) => root && isPathInside(quarantinePath, root))
      .sort((a, b) => b.length - a.length)[0];
  }

  if (configuredRoots.length > 0 && !matchingRoot) {
    throw createDomainError(
      400,
      `External backup drive is disconnected or not configured — reconnect your backup drive before ${verb} backup quarantine entries`,
    );
  }

  if (matchingRoot) {
    const rootOk = await pathExists(matchingRoot);
    const qDirOk = rootOk && (await pathExists(path.join(matchingRoot, BACKUP_QUARANTINE_DIR_NAME)));
    if (!rootOk || !qDirOk) {
      throw createDomainError(
        400,
        `External backup drive is disconnected — reconnect your backup drive before ${verb} backup quarantine entries`,
      );
    }
    return;
  }

  if (!(await pathExists(path.dirname(quarantinePath)))) {
    throw createDomainError(
      400,
      `External backup drive is disconnected — reconnect your backup drive before ${verb} backup quarantine entries`,
    );
  }
}

export async function restoreSoftDeleteEntry({ db, id, backupFolders = [], auditLogger = null }) {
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

    const entryScope = entry.scope === 'backup' ? 'backup' : 'source';
    if (entryScope === 'backup') {
      await assertBackupQuarantineAccessible(entry.quarantinePath, backupFolders, 'restoring');
    }

    let qInfo;
    try {
      qInfo = await lstat(entry.quarantinePath);
    } catch {
      throw createDomainError(
        400,
        entryScope === 'backup'
          ? 'External backup drive is disconnected or quarantined file is missing — reconnect your backup drive and try again'
          : 'Quarantined file is missing on disk and cannot be restored',
      );
    }
    if (qInfo.isSymbolicLink() || !qInfo.isFile()) {
      throw createDomainError(400, 'Quarantined path is a symbolic link or not a regular file — refusing to restore');
    }

    const restoredPath = await safeMoveFile(entry.quarantinePath, entry.originalPath, entry.sha256);
    const restoredAt = new Date().toISOString();
    db.runInTransaction(() => {
      db.markSoftDeleteRestored(id, restoredAt);
      if (entryScope === 'backup') {
        db.reopenMirrorDeletionByBackupSoftDeleteId(id, restoredAt);
      } else {
        db.cancelMirrorDeletionBySoftDeleteId(id, restoredAt);
      }
    });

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
          scope: entryScope,
          originalPath: entry.originalPath,
          collisionRenamed: restoredPath !== entry.originalPath,
        },
      });
    }

    return {
      id,
      scope: entryScope,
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

export async function purgeSoftDeleteEntry({ db, id, backupFolders = [], auditLogger = null }) {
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

    if (entry.scope === 'backup') {
      await assertBackupQuarantineAccessible(entry.quarantinePath, backupFolders, 'purging');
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
        metadata: {
          entryId: id,
          scope: entry.scope === 'backup' ? 'backup' : 'source',
          originalPath: entry.originalPath,
        },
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
