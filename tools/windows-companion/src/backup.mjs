import { createHash, randomUUID } from 'node:crypto';
import { copyFile, mkdir, rename, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { isPathInside, normalizeComparePath } from './config.mjs';
import {
  assertDestinationInsideRoot,
  resolveCollisionFreePath,
  resolveRealRoots,
  validateRealFileInsideRoots,
} from './fs-utils.mjs';
import { BACKUP_QUARANTINE_DIR_NAME, classifyMediaType, getExtension, isBrowserPreviewable } from './media.mjs';
import { checkRootAvailability, hashFileSha256 } from './scanner.mjs';
import { pruneEmptyFolders, safeMoveFile } from './soft-delete.mjs';

export { BACKUP_QUARANTINE_DIR_NAME };

function normalizeRel(relativePath) {
  return String(relativePath || '').replaceAll('\\', '/').replace(/^\/+/, '').toLowerCase();
}

function resolveRelativePathFromRoots(filePath, roots = []) {
  if (!filePath || !Array.isArray(roots) || roots.length === 0) {
    return '';
  }
  const resolved = path.resolve(filePath);
  const matching = roots
    .filter((root) => root && isPathInside(resolved, root))
    .sort((a, b) => b.length - a.length)[0];
  return matching ? path.relative(path.resolve(matching), resolved) : '';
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

function classifyMirrorDeletions({ db, sourceFolders = [], backupAvailability = [] }) {
  const availableRootKeys = new Set(
    backupAvailability.filter((item) => item.available).map((item) => normalizeComparePath(item.path)),
  );
  const pendingIntents = db.listMirrorDeletions({ status: 'pending' });
  const totalBackupFiles = db.countFilesByScope('backup');
  const hasIndexedBackup = totalBackupFiles > 0;

  const pendingById = new Map();
  for (const intent of pendingIntents) {
    pendingById.set(intent.id, intent);
  }

  if (pendingIntents.length === 0 || !hasIndexedBackup) {
    return {
      availableRootKeys,
      totalBackupFiles,
      hasIndexedBackup,
      pendingIntents,
      pendingById,
      sourceHashCounts: new Map(),
      backupByHash: new Map(),
      backupByPathKey: new Map(),
      exactMatches: [],
      exactMatchBytes: 0,
      needsManualReview: [],
      manualReviewBytes: 0,
      protectedOnlyCopyCount: 0,
      alreadyAbsentIds: [],
    };
  }

  const uniquePendingHashes = [...new Set(pendingIntents.map((intent) => intent.sha256).filter(Boolean))];
  const sourceHashCounts = db.getHashCountsByScopeAndHashes('source', uniquePendingHashes);
  const backupByHash = db.getFilesByScopeAndHashes('backup', uniquePendingHashes);
  const backupByPathKey = new Map();
  const remainingByHash = new Map();
  for (const [sha256, list] of backupByHash.entries()) {
    remainingByHash.set(sha256, list.length);
    for (const file of list) {
      backupByPathKey.set(normalizeComparePath(file.path), file);
    }
  }

  const assignedBackupPaths = new Set();
  const matchedIntentIds = new Set();
  const absentIntentIds = new Set();
  const exactMatches = [];
  let exactMatchBytes = 0;

  for (const intent of pendingIntents) {
    const backupCopies = backupByHash.get(intent.sha256) || [];
    if (backupCopies.length === 0) {
      absentIntentIds.add(intent.id);
      continue;
    }
    const remaining = remainingByHash.get(intent.sha256) ?? 0;
    if (remaining <= 1) {
      continue;
    }
    const sourceCopyCount = sourceHashCounts.get(intent.sha256) ?? 0;
    if (sourceCopyCount < 1) {
      continue;
    }
    const effectiveRel = intent.relativePath || resolveRelativePathFromRoots(intent.sourcePath, sourceFolders);
    if (!effectiveRel) {
      continue;
    }
    const targetRel = normalizeRel(effectiveRel);
    const matchingCandidates = backupCopies.filter(
      (candidate) =>
        !assignedBackupPaths.has(normalizeComparePath(candidate.path)) &&
        normalizeRel(candidate.relativePath) === targetRel,
    );
    if (matchingCandidates.length === 0) {
      continue;
    }
    matchingCandidates.sort((a, b) => {
      const aAvail = availableRootKeys.has(normalizeComparePath(a.rootPath)) ? 1 : 0;
      const bAvail = availableRootKeys.has(normalizeComparePath(b.rootPath)) ? 1 : 0;
      return bAvail - aAvail || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    });
    const chosen = matchingCandidates[0];
    const chosenSize = Number(chosen.size ?? intent.size ?? 0);
    assignedBackupPaths.add(normalizeComparePath(chosen.path));
    remainingByHash.set(intent.sha256, remaining - 1);
    matchedIntentIds.add(intent.id);
    exactMatchBytes += chosenSize;
    exactMatches.push({
      intentId: intent.id,
      sourcePath: intent.sourcePath,
      relativePath: effectiveRel,
      backupPath: chosen.path,
      backupRoot: chosen.rootPath,
      backupAvailable: availableRootKeys.has(normalizeComparePath(chosen.rootPath)),
      sha256: intent.sha256,
      size: chosenSize,
      deletedAt: intent.createdAt,
      sourceCopyCount,
      remainingBackupCopiesAfter: remaining - 1,
      previewable: isBrowserPreviewable(chosen.path),
      mediaType: chosen.mediaType,
      fileName: chosen.fileName,
      ext: chosen.ext,
    });
  }

  const needsManualReview = [];
  let manualReviewBytes = 0;
  let protectedOnlyCopyCount = 0;

  for (const intent of pendingIntents) {
    if (matchedIntentIds.has(intent.id) || absentIntentIds.has(intent.id)) {
      continue;
    }
    const backupCopies = backupByHash.get(intent.sha256) || [];
    const remaining = remainingByHash.get(intent.sha256) ?? 0;
    if (remaining <= 1) {
      protectedOnlyCopyCount += 1;
      continue;
    }
    const unassignedCopies = backupCopies.filter(
      (candidate) => !assignedBackupPaths.has(normalizeComparePath(candidate.path)),
    );
    if (unassignedCopies.length <= 1) {
      protectedOnlyCopyCount += 1;
      continue;
    }
    const effectiveRel = intent.relativePath || resolveRelativePathFromRoots(intent.sourcePath, sourceFolders);
    const sourceCopyCount = sourceHashCounts.get(intent.sha256) ?? 0;
    const reason =
      sourceCopyCount === 0 ? 'no-source-copy' : !effectiveRel ? 'unmapped-source-folder' : 'relocated';
    const itemSize = Number(intent.size || unassignedCopies[0]?.size || 0);
    manualReviewBytes += itemSize;
    needsManualReview.push({
      intentId: intent.id,
      sourcePath: intent.sourcePath,
      relativePath: effectiveRel,
      sha256: intent.sha256,
      size: itemSize,
      deletedAt: intent.createdAt,
      sourceCopyCount,
      reason,
      backupCopyCount: unassignedCopies.length,
      maxDeletable: unassignedCopies.length - 1,
      candidates: unassignedCopies.map((candidate) => ({
        backupPath: candidate.path,
        backupRoot: candidate.rootPath,
        relativePath: candidate.relativePath,
        fileName: candidate.fileName,
        ext: candidate.ext,
        size: Number(candidate.size || 0),
        backupAvailable: availableRootKeys.has(normalizeComparePath(candidate.rootPath)),
        exactPathMatch: Boolean(effectiveRel && normalizeRel(candidate.relativePath) === normalizeRel(effectiveRel)),
        previewable: isBrowserPreviewable(candidate.path),
        mediaType: candidate.mediaType,
      })),
    });
  }

  return {
    availableRootKeys,
    totalBackupFiles,
    hasIndexedBackup,
    pendingIntents,
    pendingById,
    sourceHashCounts,
    backupByHash,
    backupByPathKey,
    exactMatches,
    exactMatchBytes,
    needsManualReview,
    manualReviewBytes,
    protectedOnlyCopyCount,
    alreadyAbsentIds: [...absentIntentIds],
  };
}

export function getActionableMirrorCount({ db, sourceFolders = [] }) {
  const classified = classifyMirrorDeletions({ db, sourceFolders, backupAvailability: [] });
  return {
    actionableCount: classified.exactMatches.length + classified.needsManualReview.length,
    exactMatchCount: classified.exactMatches.length,
    manualReviewCount: classified.needsManualReview.length,
    protectedOnlyCopyCount: classified.protectedOnlyCopyCount,
    alreadyAbsentCount: classified.alreadyAbsentIds.length,
    pendingIntentsCount: classified.pendingIntents.length,
    totalBackupFiles: classified.totalBackupFiles,
    hasIndexedBackup: classified.hasIndexedBackup,
  };
}

export async function buildBackupMirrorReport({
  db,
  sourceFolders = [],
  backupFolders = [],
  limit = 100,
  exactOffset = 0,
  manualOffset = 0,
}) {
  const backupAvailability = await checkRootAvailability(backupFolders || []);
  const classified = classifyMirrorDeletions({ db, sourceFolders, backupAvailability });

  const safeLimit = Math.max(1, Math.min(500, Number.isFinite(Number(limit)) ? Math.floor(Number(limit)) : 100));
  const safeExactOffset = Math.max(0, Number.isFinite(Number(exactOffset)) ? Math.floor(Number(exactOffset)) : 0);
  const safeManualOffset = Math.max(0, Number.isFinite(Number(manualOffset)) ? Math.floor(Number(manualOffset)) : 0);
  const availableExactCount = classified.exactMatches.filter((item) => item.backupAvailable).length;

  return {
    backupAvailability,
    quarantineDirName: BACKUP_QUARANTINE_DIR_NAME,
    summary: {
      pendingIntentsCount: classified.pendingIntents.length,
      totalBackupFiles: classified.totalBackupFiles,
      hasIndexedBackup: classified.hasIndexedBackup,
      exactMatchCount: classified.exactMatches.length,
      availableExactCount,
      exactMatchBytes: classified.exactMatchBytes,
      manualReviewCount: classified.needsManualReview.length,
      manualReviewBytes: classified.manualReviewBytes,
      protectedOnlyCopyCount: classified.protectedOnlyCopyCount,
      alreadyAbsentCount: classified.alreadyAbsentIds.length,
      hasAvailableBackup: classified.availableRootKeys.size > 0,
      limit: safeLimit,
      exactOffset: safeExactOffset,
      manualOffset: safeManualOffset,
      hasMoreExact: safeExactOffset + safeLimit < classified.exactMatches.length,
      hasMoreManual: safeManualOffset + safeLimit < classified.needsManualReview.length,
    },
    exactMatches: classified.exactMatches.slice(safeExactOffset, safeExactOffset + safeLimit),
    needsManualReview: classified.needsManualReview.slice(safeManualOffset, safeManualOffset + safeLimit),
  };
}

export async function planBackupMirrorExecution({
  db,
  sourceFolders = [],
  backupFolders = [],
  includeAllExact = false,
  excludedExactIntentIds = [],
  selections = [],
}) {
  const backupAvailability = await checkRootAvailability(backupFolders || []);
  const classified = classifyMirrorDeletions({ db, sourceFolders, backupAvailability });
  const excludedSet = new Set(
    Array.isArray(excludedExactIntentIds) ? excludedExactIntentIds.filter((id) => typeof id === 'string') : [],
  );
  const exactByIntentId = new Map(classified.exactMatches.map((item) => [item.intentId, item]));

  const rawCandidates = [];
  let unavailableSkippedCount = 0;

  if (includeAllExact) {
    for (const item of classified.exactMatches) {
      if (excludedSet.has(item.intentId)) {
        continue;
      }
      if (!item.backupAvailable) {
        unavailableSkippedCount += 1;
        continue;
      }
      rawCandidates.push({
        intentId: item.intentId,
        backupPath: item.backupPath,
        backupRoot: item.backupRoot,
        sha256: item.sha256,
        size: item.size,
        sourcePath: item.sourcePath,
        bucket: 'exact',
        noSourceCopy: item.sourceCopyCount === 0,
      });
    }
  }

  if (Array.isArray(selections)) {
    for (const sel of selections) {
      if (!sel || typeof sel !== 'object') {
        continue;
      }
      const intentId = typeof sel.intentId === 'string' ? sel.intentId.trim() : '';
      const backupPath = typeof sel.backupPath === 'string' ? sel.backupPath.trim() : '';
      if (!intentId || !backupPath) {
        continue;
      }
      const intent = classified.pendingById.get(intentId);
      if (!intent) {
        continue;
      }
      const indexedFile = classified.backupByPathKey.get(normalizeComparePath(path.resolve(backupPath)));
      if (!indexedFile || indexedFile.sha256 !== intent.sha256) {
        continue;
      }
      if (!classified.availableRootKeys.has(normalizeComparePath(indexedFile.rootPath))) {
        unavailableSkippedCount += 1;
        continue;
      }
      const sourceCopyCount = classified.sourceHashCounts.get(intent.sha256) ?? 0;
      const exactMatch = exactByIntentId.get(intent.id);
      const isExactSelection = Boolean(
        exactMatch && normalizeComparePath(exactMatch.backupPath) === normalizeComparePath(indexedFile.path),
      );
      rawCandidates.push({
        intentId: intent.id,
        backupPath: indexedFile.path,
        backupRoot: indexedFile.rootPath,
        sha256: intent.sha256,
        size: Number(indexedFile.size ?? intent.size ?? 0),
        sourcePath: intent.sourcePath,
        bucket: isExactSelection ? 'exact' : 'manual',
        noSourceCopy: sourceCopyCount === 0,
      });
    }
  }

  const liveBackupCounts = new Map();
  for (const [sha256, list] of classified.backupByHash.entries()) {
    liveBackupCounts.set(sha256, list.length);
  }
  const seenIntentIds = new Set();
  const seenBackupPathKeys = new Set();
  const items = [];
  const folderBuckets = new Map();
  let totalBytes = 0;
  let exactCount = 0;
  let manualCount = 0;
  let noSourceCopyCount = 0;
  let protectedSkippedCount = 0;

  for (const candidate of rawCandidates) {
    const pathKey = normalizeComparePath(candidate.backupPath);
    if (seenIntentIds.has(candidate.intentId) || seenBackupPathKeys.has(pathKey)) {
      continue;
    }
    const remaining = liveBackupCounts.get(candidate.sha256) ?? 0;
    if (remaining <= 1) {
      protectedSkippedCount += 1;
      continue;
    }
    seenIntentIds.add(candidate.intentId);
    seenBackupPathKeys.add(pathKey);
    liveBackupCounts.set(candidate.sha256, remaining - 1);
    items.push(candidate);

    totalBytes += candidate.size;
    if (candidate.bucket === 'manual') {
      manualCount += 1;
    } else {
      exactCount += 1;
    }
    if (candidate.noSourceCopy) {
      noSourceCopyCount += 1;
    }

    const dirPath = path.dirname(candidate.backupPath);
    const dirKey = normalizeComparePath(dirPath);
    let bucket = folderBuckets.get(dirKey);
    if (!bucket) {
      bucket = { folderPath: dirPath, fileCount: 0, bytes: 0 };
      folderBuckets.set(dirKey, bucket);
    }
    bucket.fileCount += 1;
    bucket.bytes += candidate.size;
  }

  const folderBreakdown = [...folderBuckets.values()]
    .sort((a, b) => b.bytes - a.bytes || b.fileCount - a.fileCount)
    .slice(0, 15);

  const warnings = [];
  if (noSourceCopyCount > 0) {
    warnings.push(
      `${noSourceCopyCount.toLocaleString()} manually selected file(s) have no remaining copy indexed on your PC — at least 1 copy will still remain on Backup.`,
    );
  }
  if (protectedSkippedCount > 0) {
    warnings.push(
      `${protectedSkippedCount.toLocaleString()} selection(s) were automatically skipped to protect the last remaining copy on your external backup drive.`,
    );
  }
  if (unavailableSkippedCount > 0) {
    warnings.push(
      `${unavailableSkippedCount.toLocaleString()} selection(s) were skipped because their backup drive is currently disconnected.`,
    );
  }

  const planEntries = items
    .map((item) => `${item.intentId}\0${path.resolve(item.backupPath)}\0${item.sha256}`)
    .sort();
  const planHasher = createHash('sha256');
  planHasher.update(
    JSON.stringify({
      count: planEntries.length,
      totalBytes,
      exactCount,
      manualCount,
      noSourceCopyCount,
    }),
  );
  for (const entry of planEntries) {
    planHasher.update('\n');
    planHasher.update(entry);
  }

  return {
    items,
    fileCount: items.length,
    totalBytes,
    exactCount,
    manualCount,
    noSourceCopyCount,
    protectedSkippedCount,
    unavailableSkippedCount,
    folderBreakdown,
    totalAffectedFolders: folderBuckets.size,
    samplePaths: items.slice(0, 8).map((item) => item.backupPath),
    warnings,
    planToken: planHasher.digest('hex'),
    quarantineDirName: BACKUP_QUARANTINE_DIR_NAME,
    keptSafeguard:
      'Guaranteed (based on current backup scan index): at least 1 byte-identical copy of every file remains untouched on your external backup drive, with 1-click Undo Batch.',
  };
}

async function resolveCurrentBackupSha256(db, resolvedPath, info, signal = null) {
  const indexed = db.getFileByPath('backup', resolvedPath);
  if (
    indexed?.sha256 &&
    Number(indexed.size) === Number(info.size) &&
    Number(indexed.mtime_ms) === Math.trunc(info.mtimeMs)
  ) {
    return indexed.sha256;
  }
  return hashFileSha256(resolvedPath, signal);
}

export async function mirrorDeleteOnBackup({
  db,
  items,
  backupFolders,
  batchId = null,
  signal = null,
  onProgress = null,
  auditLogger = null,
}) {
  const activeBatchId = batchId || `mirror-${randomUUID().slice(0, 12)}`;
  const allowedRoots = (backupFolders || []).filter(Boolean);
  const excludedRoots = allowedRoots.map((root) => path.join(root, BACKUP_QUARANTINE_DIR_NAME));
  const [realAllowedRoots, realExcludedRoots] = await Promise.all([
    resolveRealRoots(allowedRoots),
    resolveRealRoots(excludedRoots),
  ]);

  const deleted = [];
  const errors = [];
  let cancelled = false;
  let processedFiles = 0;
  let completedBytes = 0;

  const emitProgress = (currentFile = '') => {
    if (typeof onProgress !== 'function') {
      return;
    }
    try {
      onProgress({
        batchId: activeBatchId,
        processedFiles,
        totalFiles: items.length,
        deletedFiles: deleted.length,
        errorCount: errors.length,
        completedBytes,
        currentFile,
      });
    } catch {}
  };

  for (const item of items) {
    if (signal?.aborted) {
      cancelled = true;
      break;
    }

    const resolved = path.resolve(String(item.backupPath));
    const intent = db.getMirrorDeletionById(item.intentId);
    if (!intent || intent.status !== 'pending') {
      const message = 'Mirror deletion intent is no longer pending — skipped';
      errors.push({ path: resolved, message });
      processedFiles += 1;
      emitProgress(resolved);
      continue;
    }

    const check = await validateRealFileInsideRoots(resolved, allowedRoots, {
      excludedRoots,
      realAllowedRoots,
      realExcludedRoots,
    });
    if (!check.ok) {
      const message =
        check.reason === 'symlink'
          ? 'Symbolic links cannot be mirror-deleted on backup'
          : check.reason === 'symlink-escape' || check.reason === 'outside' || check.reason === 'excluded'
            ? 'Path is outside configured external backup folders'
            : check.message;
      errors.push({ path: resolved, message });
      if (auditLogger) {
        await auditLogger.record({
          action: 'backup_mirror_delete',
          status: 'error',
          sourcePath: resolved,
          batchId: activeBatchId,
          mode: 'quarantine',
          reason: 'backup-mirror-delete',
          errorMessage: message,
          metadata: { intentId: intent.id, originalMainPath: intent.sourcePath },
        });
      }
      processedFiles += 1;
      emitProgress(resolved);
      continue;
    }

    let liveSha256 = null;
    const size = Number(check.info.size);

    try {
      liveSha256 = await resolveCurrentBackupSha256(db, resolved, check.info, signal);
      if (signal?.aborted) {
        cancelled = true;
        break;
      }

      if (liveSha256 !== intent.sha256 || (item.sha256 && liveSha256 !== item.sha256)) {
        const message = 'Backup file changed on disk since last scan — skipped for safety';
        errors.push({ path: resolved, message });
        if (auditLogger) {
          await auditLogger.record({
            action: 'backup_mirror_delete',
            status: 'error',
            sourcePath: resolved,
            sha256: liveSha256,
            size,
            batchId: activeBatchId,
            mode: 'quarantine',
            reason: 'backup-mirror-delete',
            errorMessage: message,
            metadata: { intentId: intent.id, originalMainPath: intent.sourcePath },
          });
        }
        processedFiles += 1;
        emitProgress(resolved);
        continue;
      }

      if (db.countHashInScope('backup', liveSha256) <= 1) {
        const message = 'Skipped to protect the last remaining byte-identical copy on backup drive';
        errors.push({ path: resolved, message });
        if (auditLogger) {
          await auditLogger.record({
            action: 'backup_mirror_delete',
            status: 'error',
            sourcePath: resolved,
            sha256: liveSha256,
            size,
            batchId: activeBatchId,
            mode: 'quarantine',
            reason: 'backup-mirror-delete',
            errorMessage: message,
            metadata: { intentId: intent.id, originalMainPath: intent.sourcePath },
          });
        }
        processedFiles += 1;
        emitProgress(resolved);
        continue;
      }

      const relativeInsideBackup = path.relative(check.matchingRealRoot, check.realPath);
      const logicalRoot = path.resolve(check.matchingRoot || check.matchingRealRoot);
      const quarantineRoot = path.join(logicalRoot, BACKUP_QUARANTINE_DIR_NAME);
      const targetPath = path.join(quarantineRoot, activeBatchId, relativeInsideBackup);
      if (!isPathInside(targetPath, quarantineRoot)) {
        throw createDomainError(403, 'Target quarantine path escapes backup quarantine directory');
      }
      const { realRoot, realDest } = await assertDestinationInsideRoot(targetPath, logicalRoot);
      const realQuarantineRoot = path.join(realRoot, BACKUP_QUARANTINE_DIR_NAME);
      if (!isPathInside(realDest, realQuarantineRoot)) {
        throw createDomainError(403, 'Backup quarantine directory resolves outside .immich-companion-quarantine');
      }
      const quarantinePath = await safeMoveFile(check.realPath, targetPath, liveSha256);

      const deletedAt = new Date().toISOString();
      const entry = {
        id: randomUUID(),
        batchId: activeBatchId,
        originalPath: resolved,
        quarantinePath,
        sha256: liveSha256,
        size,
        mode: 'quarantine',
        scope: 'backup',
        reason: 'backup-mirror-delete',
        deletedAt,
      };
      try {
        db.runInTransaction(() => {
          if (db.countHashInScope('backup', liveSha256) <= 1) {
            throw createDomainError(409, 'Skipped to protect the last remaining byte-identical copy on backup drive');
          }
          const appliedChanges = db.markMirrorDeletionApplied(intent.id, {
            resolvedAt: deletedAt,
            backupPath: resolved,
            backupSoftDeleteId: entry.id,
          });
          if (appliedChanges !== 1) {
            throw createDomainError(409, 'Mirror deletion intent is no longer pending — skipped');
          }
          db.insertSoftDelete(entry);
          db.deleteFileByPath('backup', resolved);
        });
      } catch (txError) {
        await safeMoveFile(quarantinePath, check.realPath, liveSha256).catch(() => {});
        throw txError;
      }

      deleted.push({ ...entry, intentId: intent.id, originalMainPath: intent.sourcePath });
      completedBytes += size;

      if (auditLogger) {
        await auditLogger.record({
          action: 'backup_mirror_delete',
          status: 'success',
          sourcePath: resolved,
          destinationPath: quarantinePath,
          sha256: liveSha256,
          size,
          batchId: activeBatchId,
          mode: 'quarantine',
          reason: 'backup-mirror-delete',
          metadata: {
            entryId: entry.id,
            intentId: intent.id,
            originalMainPath: intent.sourcePath,
          },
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
          action: 'backup_mirror_delete',
          status: 'error',
          sourcePath: resolved,
          sha256: liveSha256,
          size,
          batchId: activeBatchId,
          mode: 'quarantine',
          reason: 'backup-mirror-delete',
          errorMessage: message,
          metadata: { intentId: intent.id, originalMainPath: intent.sourcePath },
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
        batchId: activeBatchId,
        mode: 'quarantine',
        reason: 'backup-mirror-delete',
        metadata: { scope: 'backup' },
      });
    }
  }

  return {
    batchId: activeBatchId,
    mode: 'quarantine',
    scope: 'backup',
    deleted,
    errors,
    cancelled,
    removedFolders,
  };
}

export async function getMirrorIntentIdsByBucket({ db, sourceFolders = [], backupFolders = [], bucket = 'manual' }) {
  const backupAvailability = await checkRootAvailability(backupFolders || []);
  const classified = classifyMirrorDeletions({ db, sourceFolders, backupAvailability });
  if (bucket === 'absent') {
    return classified.alreadyAbsentIds;
  }
  if (bucket === 'manual') {
    return classified.needsManualReview.map((item) => item.intentId);
  }
  return [];
}
