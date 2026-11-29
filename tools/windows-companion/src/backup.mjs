import { randomUUID } from 'node:crypto';
import { access, copyFile, mkdir, rename, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { isPathInside } from './config.mjs';
import { classifyMediaType, getExtension, isBrowserPreviewable } from './media.mjs';
import { checkRootAvailability, hashFileSha256 } from './scanner.mjs';

function normalizeRel(relativePath) {
  return relativePath.replaceAll('\\', '/').toLowerCase();
}

export async function validateBackup({ db, sourceFolders, backupFolders, limit = 500 }) {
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
  const backedUpExactPath = [];
  const backedUpRelocated = [];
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
      backedUpExactPath.push({
        sourcePath: file.path,
        backupPath: exactMatch.path,
        relativePath: file.relativePath,
        size: Number(file.size),
        sha256: file.sha256,
      });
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

  const backupOnly = [];
  let backupOnlyBytes = 0;
  const backupOnlyByFolder = new Map();

  for (const file of backupFiles) {
    if (!sourceHashes.has(file.sha256)) {
      const size = Number(file.size);
      backupOnlyBytes += size;
      const topSegment = file.relativePath.split(/[\\/]/)[0] || '(root)';
      const bucket = backupOnlyByFolder.get(topSegment) ?? { folder: topSegment, count: 0, bytes: 0 };
      bucket.count += 1;
      bucket.bytes += size;
      backupOnlyByFolder.set(topSegment, bucket);
      backupOnly.push({
        ...file,
        size,
        mtimeMs: Number(file.mtimeMs),
        previewable: isBrowserPreviewable(file.path),
      });
    }
  }

  const coveredCount = backedUpExactPath.length + backedUpRelocated.length;
  const coveragePercent =
    sourceFiles.length === 0 ? 100 : Math.round((coveredCount / sourceFiles.length) * 10_000) / 100;

  const isFullyBackedUp =
    sourceFiles.length > 0 &&
    missingFromBackup.length === 0 &&
    backupAvailability.some((item) => item.available);

  const backupOnlyFolderSummary = [...backupOnlyByFolder.values()].sort((a, b) => b.bytes - a.bytes);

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
      exactMatchCount: backedUpExactPath.length,
      relocatedMatchCount: backedUpRelocated.length,
      backupOnlyCount: backupOnly.length,
      backupOnlyBytes,
    },
    missingFromBackup: missingFromBackup.slice(0, limit),
    backedUpRelocated: backedUpRelocated.slice(0, limit),
    backupOnlyFolderSummary,
    backupOnlySample: backupOnly.slice(0, Math.min(limit, 200)),
  };
}

async function pathExists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function resolveUniqueDest(targetPath) {
  if (!(await pathExists(targetPath))) {
    return targetPath;
  }
  const parsed = path.parse(targetPath);
  for (let counter = 1; counter < 10_000; counter += 1) {
    const candidate = path.join(parsed.dir, `${parsed.name}_${counter}${parsed.ext}`);
    if (!(await pathExists(candidate))) {
      return candidate;
    }
  }
  return path.join(parsed.dir, `${parsed.name}_${Date.now()}${parsed.ext}`);
}

export async function copyMissingToBackup({ db, filePaths, backupRoot, targetSubfolder = 'SyncedFromPC', sourceFolders }) {
  const resolvedBackupRoot = path.resolve(backupRoot);
  const rootInfo = await stat(resolvedBackupRoot);
  if (!rootInfo.isDirectory()) {
    throw new Error(`Backup destination ${resolvedBackupRoot} is not a directory`);
  }

  const baseDestination = targetSubfolder
    ? path.resolve(resolvedBackupRoot, targetSubfolder)
    : resolvedBackupRoot;

  if (!isPathInside(baseDestination, resolvedBackupRoot)) {
    throw new Error('Target subfolder must remain inside the configured backup folder');
  }

  const copied = [];
  const errors = [];
  const syncScanId = `sync-${randomUUID()}`;

  for (const rawPath of filePaths) {
    const resolvedSource = path.resolve(rawPath);
    const matchingSourceRoot = sourceFolders.find((root) => isPathInside(resolvedSource, root));
    if (!matchingSourceRoot) {
      errors.push({ path: resolvedSource, message: 'Source file is outside configured PC folders' });
      continue;
    }

    try {
      const rootLabel = path.basename(matchingSourceRoot) || 'source';
      const relativeFromRoot = path.relative(matchingSourceRoot, resolvedSource);
      const rawDestination = path.join(baseDestination, rootLabel, relativeFromRoot);
      await mkdir(path.dirname(rawDestination), { recursive: true });
      const finalDestination = await resolveUniqueDest(rawDestination);
      const tempDestination = `${finalDestination}.tmp-${randomUUID()}`;

      const indexed = db.getFileByPath('source', resolvedSource);
      const expectedHash = indexed?.sha256 ?? (await hashFileSha256(resolvedSource));

      await copyFile(resolvedSource, tempDestination);
      const actualHash = await hashFileSha256(tempDestination);
      if (actualHash !== expectedHash) {
        await unlink(tempDestination).catch(() => {});
        throw new Error('Copied file checksum mismatch');
      }
      await rename(tempDestination, finalDestination);

      const destInfo = await stat(finalDestination);
      const mediaType = classifyMediaType(finalDestination) ?? 'image';
      db.upsertFile({
        path: finalDestination,
        scope: 'backup',
        rootPath: resolvedBackupRoot,
        relativePath: path.relative(resolvedBackupRoot, finalDestination),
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
    } catch (error) {
      errors.push({ path: resolvedSource, message: error?.message ?? String(error) });
    }
  }

  return { copied, errors };
}
