import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, rename, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import {
  assertDestinationInsideRoot,
  resolveCollisionFreePath,
  validateRealFileInsideRoots,
} from './fs-utils.mjs';
import { classifyMediaType, getExtension, isBrowserPreviewable } from './media.mjs';
import { checkRootAvailability, hashFileSha256 } from './scanner.mjs';

function normalizeRel(relativePath) {
  return relativePath.replaceAll('\\', '/').toLowerCase();
}

function createDomainError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

export async function validateBackup({
  db,
  sourceFolders,
  backupFolders,
  limit = 500,
  offset = 0,
  missingOffset = null,
  relocatedOffset = null,
}) {
  const [sourceAvailability, backupAvailability] = await Promise.all([
    checkRootAvailability(sourceFolders),
    checkRootAvailability(backupFolders),
  ]);

  const sourceFiles = db.getFilesByScope('source');
  const backupFiles = db.getFilesByScope('backup');

  const backupByHash = new Map();
  for (const file of backupFiles) {
    if (!backupByHash.has(file.sha256)) {
      backupByHash.set(file.sha256, []);
    }
    backupByHash.get(file.sha256).push(file);
  }

  const sourceHashes = new Set(sourceFiles.map((file) => file.sha256));

  const missingFromBackup = [];
  const backedUpRelocated = [];
  let exactMatchCount = 0;
  let missingBytes = 0;

  for (const file of sourceFiles) {
    const matches = backupByHash.get(file.sha256);
    if (!matches || matches.length === 0) {
      missingBytes += Number(file.size);
      missingFromBackup.push({
        ...file,
        size: Number(file.size),
        mtimeMs: Number(file.mtimeMs),
        previewable: isBrowserPreviewable(file.path),
      });
      continue;
    }

    const srcRel = normalizeRel(file.relativePath);
    const exactMatch = matches.find((candidate) => normalizeRel(candidate.relativePath) === srcRel);
    if (exactMatch) {
      exactMatchCount += 1;
    } else {
      backedUpRelocated.push({
        sourcePath: file.path,
        backupPaths: matches.map((candidate) => candidate.path),
        relativePath: file.relativePath,
        size: Number(file.size),
        sha256: file.sha256,
      });
    }
  }

  let backupOnlyCount = 0;
  let backupOnlyBytes = 0;
  const backupOnlyByFolder = new Map();

  for (const file of backupFiles) {
    if (!sourceHashes.has(file.sha256)) {
      const size = Number(file.size);
      backupOnlyCount += 1;
      backupOnlyBytes += size;
      const topSegment = file.relativePath.split(/[\\/]/)[0] || '(root)';
      const bucket = backupOnlyByFolder.get(topSegment) ?? { folder: topSegment, count: 0, bytes: 0 };
      bucket.count += 1;
      bucket.bytes += size;
      backupOnlyByFolder.set(topSegment, bucket);
    }
  }

  const coveredCount = exactMatchCount + backedUpRelocated.length;
  const coveragePercent =
    sourceFiles.length === 0 ? null : Math.round((coveredCount / sourceFiles.length) * 10_000) / 100;

  const isFullyBackedUp =
    sourceFiles.length > 0 &&
    missingFromBackup.length === 0 &&
    backupAvailability.some((item) => item.available);

  const backupOnlyFolderSummary = [...backupOnlyByFolder.values()].sort((a, b) => b.bytes - a.bytes);
  const safeOffset = Math.max(0, Number.isFinite(Number(offset)) ? Number(offset) : 0);
  const safeMissingOffset =
    missingOffset !== null && Number.isFinite(Number(missingOffset))
      ? Math.max(0, Number(missingOffset))
      : safeOffset;
  const safeRelocatedOffset =
    relocatedOffset !== null && Number.isFinite(Number(relocatedOffset))
      ? Math.max(0, Number(relocatedOffset))
      : safeOffset;
  const safeLimit = Math.max(1, Number.isFinite(Number(limit)) ? Number(limit) : 500);

  return {
    sourceAvailability,
    backupAvailability,
    summary: {
      isFullyBackedUp,
      coveragePercent,
      totalSourceFiles: sourceFiles.length,
      totalBackupFiles: backupFiles.length,
      uniqueSourceHashes: sourceHashes.size,
      uniqueBackupHashes: backupByHash.size,
      missingCount: missingFromBackup.length,
      missingBytes,
      exactMatchCount,
      relocatedMatchCount: backedUpRelocated.length,
      backupOnlyCount,
      backupOnlyBytes,
      offset: safeOffset,
      missingOffset: safeMissingOffset,
      relocatedOffset: safeRelocatedOffset,
      limit: safeLimit,
      hasMoreMissing: safeMissingOffset + safeLimit < missingFromBackup.length,
      hasMoreRelocated: safeRelocatedOffset + safeLimit < backedUpRelocated.length,
    },
    missingFromBackup: missingFromBackup.slice(safeMissingOffset, safeMissingOffset + safeLimit),
    backedUpRelocated: backedUpRelocated.slice(safeRelocatedOffset, safeRelocatedOffset + safeLimit),
    backupOnlyFolderSummary,
  };
}

async function resolveCurrentSourceSha256(db, resolvedSource, info, signal = null) {
  const indexed = db.getFileByPath('source', resolvedSource);
  if (
    indexed?.sha256 &&
    Number(indexed.size) === Number(info.size) &&
    Number(indexed.mtime_ms) === Math.trunc(info.mtimeMs)
  ) {
    return indexed.sha256;
  }
  return hashFileSha256(resolvedSource, signal);
}

export async function copyMissingToBackup({
  db,
  filePaths,
  backupRoot,
  indexRootPath = null,
  indexRealRootPath = null,
  targetSubfolder = 'SyncedFromPC',
  sourceFolders,
  skipAlreadyBackedUp = true,
  signal = null,
  onProgress = null,
  auditLogger = null,
}) {
  const resolvedBackupRoot = path.resolve(backupRoot);
  let rootInfo;
  try {
    rootInfo = await stat(resolvedBackupRoot);
  } catch (error) {
    throw createDomainError(
      400,
      `Backup destination ${resolvedBackupRoot} is unavailable (${error?.code ?? error?.message ?? 'missing'})`,
    );
  }
  if (!rootInfo.isDirectory()) {
    throw createDomainError(400, `Backup destination ${resolvedBackupRoot} is not a directory`);
  }

  const baseDestination = targetSubfolder
    ? path.resolve(resolvedBackupRoot, targetSubfolder)
    : resolvedBackupRoot;

  const { realRoot } = await assertDestinationInsideRoot(baseDestination, resolvedBackupRoot);
  const effectiveIndexRoot = indexRootPath ? path.resolve(indexRootPath) : resolvedBackupRoot;
  const effectiveIndexRealRoot = indexRealRootPath ? path.resolve(indexRealRootPath) : realRoot;

  const copied = [];
  const skipped = [];
  const errors = [];
  const syncScanId = `sync-${randomUUID()}`;
  const totalCount = filePaths.length;

  for (let index = 0; index < filePaths.length; index += 1) {
    if (signal?.aborted) {
      break;
    }

    const rawPath = filePaths[index];
    const resolvedSource = path.resolve(String(rawPath));
    if (onProgress) {
      onProgress({
        processed: index,
        total: totalCount,
        copiedCount: copied.length,
        skippedCount: skipped.length,
        errorCount: errors.length,
        currentPath: resolvedSource,
      });
    }

    const check = await validateRealFileInsideRoots(resolvedSource, sourceFolders || []);
    if (!check.ok) {
      const message =
        check.reason === 'symlink'
          ? 'Symbolic links cannot be copied to backup'
          : check.reason === 'outside' || check.reason === 'symlink-escape'
            ? 'Source file is outside configured PC folders'
            : check.message;
      errors.push({ path: resolvedSource, message });
      if (auditLogger) {
        await auditLogger.record({
          action: 'backup_copy',
          status: 'error',
          sourcePath: resolvedSource,
          batchId: syncScanId,
          reason: targetSubfolder || 'backup-sync',
          errorMessage: message,
        });
      }
      continue;
    }

    let tempDestination = null;
    let expectedHash = null;
    const sourceSize = Number(check.info.size);

    try {
      expectedHash = await resolveCurrentSourceSha256(db, resolvedSource, check.info, signal);
      if (signal?.aborted) {
        break;
      }

      if (skipAlreadyBackedUp && db.hasHashInScope('backup', expectedHash)) {
        skipped.push({ sourcePath: resolvedSource, sha256: expectedHash, reason: 'Already exists in backup' });
        if (auditLogger) {
          await auditLogger.record({
            action: 'backup_copy',
            status: 'skipped',
            sourcePath: resolvedSource,
            sha256: expectedHash,
            size: sourceSize,
            batchId: syncScanId,
            reason: 'already-backed-up',
          });
        }
        continue;
      }

      const rootLabel = path.basename(check.matchingRealRoot) || 'source';
      const relativeFromRoot = path.relative(check.matchingRealRoot, check.realPath);
      const rawDestination = path.join(baseDestination, rootLabel, relativeFromRoot);
      await assertDestinationInsideRoot(rawDestination, resolvedBackupRoot);
      await mkdir(path.dirname(rawDestination), { recursive: true });
      const { realDest: realFinalDirDest } = await assertDestinationInsideRoot(rawDestination, resolvedBackupRoot);

      const finalDestination = await resolveCollisionFreePath(rawDestination);
      tempDestination = `${finalDestination}.tmp-${randomUUID()}`;

      await copyFile(check.realPath, tempDestination);
      const actualHash = await hashFileSha256(tempDestination, signal);
      if (actualHash !== expectedHash) {
        await unlink(tempDestination).catch(() => {});
        throw new Error('Copied file checksum mismatch');
      }
      await rename(tempDestination, finalDestination);
      tempDestination = null;

      const destInfo = await stat(finalDestination);
      const mediaType = classifyMediaType(finalDestination) ?? 'image';
      const realFinalPath = path.join(path.dirname(realFinalDirDest), path.basename(finalDestination));
      const indexedRelativePath = path.relative(effectiveIndexRealRoot, realFinalPath);
      const indexedPath = path.join(effectiveIndexRoot, indexedRelativePath);
      db.upsertFile({
        path: indexedPath,
        scope: 'backup',
        rootPath: effectiveIndexRoot,
        relativePath: indexedRelativePath,
        fileName: path.basename(finalDestination),
        ext: getExtension(finalDestination),
        mediaType,
        size: Number(destInfo.size),
        mtimeMs: Math.trunc(destInfo.mtimeMs),
        birthtimeMs: Math.trunc(destInfo.birthtimeMs || destInfo.mtimeMs),
        sha256: actualHash,
        scanId: syncScanId,
        updatedAt: new Date().toISOString(),
      });

      copied.push({
        sourcePath: resolvedSource,
        destinationPath: finalDestination,
        sha256: actualHash,
        size: Number(destInfo.size),
      });

      if (auditLogger) {
        await auditLogger.record({
          action: 'backup_copy',
          status: 'success',
          sourcePath: resolvedSource,
          destinationPath: finalDestination,
          sha256: actualHash,
          size: Number(destInfo.size),
          batchId: syncScanId,
          reason: targetSubfolder || 'backup-sync',
        });
      }
    } catch (error) {
      if (tempDestination) {
        await unlink(tempDestination).catch(() => {});
      }
      if (signal?.aborted || error?.name === 'AbortError') {
        break;
      }
      const message = error?.message ?? String(error);
      errors.push({ path: resolvedSource, message });
      if (auditLogger) {
        await auditLogger.record({
          action: 'backup_copy',
          status: 'error',
          sourcePath: resolvedSource,
          sha256: expectedHash,
          size: sourceSize,
          batchId: syncScanId,
          reason: targetSubfolder || 'backup-sync',
          errorMessage: message,
        });
      }
    }
  }

  if (onProgress) {
    onProgress({
      processed: copied.length + skipped.length + errors.length,
      total: totalCount,
      copiedCount: copied.length,
      skippedCount: skipped.length,
      errorCount: errors.length,
      currentPath: null,
    });
  }

  return {
    cancelled: Boolean(signal?.aborted),
    copied,
    skipped,
    errors,
  };
}
