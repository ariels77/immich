import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access, copyFile, lstat, mkdir, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { isPathInside } from './config.mjs';
import { hashFileSha256 } from './scanner.mjs';

const execFileAsync = promisify(execFile);

async function pathExists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function resolveCollisionFreePath(targetPath) {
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

export function buildQuarantineRelativePath(originalPath) {
  const resolved = path.resolve(originalPath);
  const parsed = path.parse(resolved);
  const drivePrefix = parsed.root
    .replace(/[:\\/]+/g, '')
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .trim();
  const relative = resolved.slice(parsed.root.length).replace(/^[\\/]+/, '');
  return drivePrefix ? path.join(drivePrefix, relative) : relative;
}

export async function safeMoveFile(sourcePath, destinationPath, expectedSha256 = null) {
  await mkdir(path.dirname(destinationPath), { recursive: true });
  const finalDest = await resolveCollisionFreePath(destinationPath);

  try {
    await rename(sourcePath, finalDest);
    return finalDest;
  } catch (error) {
    if (!error || (error.code !== 'EXDEV' && error.code !== 'EPERM')) {
      throw error;
    }
  }

  const tempDest = `${finalDest}.tmp-${randomUUID()}`;
  const sourceHash = expectedSha256 ?? (await hashFileSha256(sourcePath));
  try {
    await copyFile(sourcePath, tempDest);
    const copiedHash = await hashFileSha256(tempDest);
    if (copiedHash !== sourceHash) {
      await unlink(tempDest).catch(() => {});
      throw new Error(`Checksum mismatch while moving ${sourcePath} to ${finalDest}`);
    }
    await rename(tempDest, finalDest);
    await unlink(sourcePath);
    return finalDest;
  } catch (error) {
    await unlink(tempDest).catch(() => {});
    throw error;
  }
}

export async function sendToWindowsRecycleBin(filePath) {
  if (process.platform !== 'win32') {
    throw new Error('Windows Recycle Bin mode is only available on Windows');
  }
  const script =
    "Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($args[0], 'OnlyErrorDialogs', 'SendToRecycleBin')";
  await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script, path.resolve(filePath)], {
    windowsHide: true,
  });
}

export function isPathAllowedForSoftDelete(targetPath, config) {
  const resolved = path.resolve(targetPath);
  if (isPathInside(resolved, config.quarantineDir)) {
    return false;
  }
  return config.sourceFolders.some((root) => isPathInside(resolved, root));
}

export async function softDeleteFiles({ db, paths, config, reason = 'duplicate', mode = null }) {
  const selectedMode = mode ?? config.softDeleteMode ?? 'quarantine';
  const batchId = new Date().toISOString().replace(/[:.]/g, '-') + '_' + randomUUID().slice(0, 8);
  const deleted = [];
  const errors = [];

  for (const rawPath of paths) {
    const resolved = path.resolve(rawPath);
    if (!isPathAllowedForSoftDelete(resolved, config)) {
      errors.push({ path: resolved, message: 'Path is outside configured PC source folders' });
      continue;
    }

    try {
      const info = await lstat(resolved);
      if (info.isSymbolicLink()) {
        errors.push({ path: resolved, message: 'Symbolic links cannot be soft-deleted' });
        continue;
      }
      if (!info.isFile()) {
        errors.push({ path: resolved, message: 'Path is not a file' });
        continue;
      }

      const indexed = db.getFileByPath('source', resolved);
      const sha256 = indexed?.sha256 ?? (await hashFileSha256(resolved));
      const size = Number(info.size);
      let quarantinePath = null;

      if (selectedMode === 'recycle-bin') {
        await sendToWindowsRecycleBin(resolved);
      } else {
        const relativeSubpath = buildQuarantineRelativePath(resolved);
        const targetPath = path.join(config.quarantineDir, batchId, relativeSubpath);
        quarantinePath = await safeMoveFile(resolved, targetPath, sha256);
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
      db.insertSoftDelete(entry);
      db.deleteFileByPath('source', resolved);
      deleted.push(entry);
    } catch (error) {
      errors.push({ path: resolved, message: error?.message ?? String(error) });
    }
  }

  return { batchId, mode: selectedMode, deleted, errors };
}

export async function restoreSoftDeleteEntry({ db, id }) {
  const entry = db.getSoftDeleteById(id);
  if (!entry) {
    throw new Error(`Soft-delete entry ${id} not found`);
  }
  if (entry.restoredAt) {
    throw new Error(`Entry ${id} was already restored`);
  }
  if (entry.purgedAt) {
    throw new Error(`Entry ${id} was permanently purged`);
  }
  if (entry.mode !== 'quarantine' || !entry.quarantinePath) {
    throw new Error('Recycle Bin entries must be restored from the Windows Recycle Bin');
  }

  const restoredPath = await safeMoveFile(entry.quarantinePath, entry.originalPath, entry.sha256);
  const restoredAt = new Date().toISOString();
  db.markSoftDeleteRestored(id, restoredAt);

  return {
    id,
    originalPath: entry.originalPath,
    restoredPath,
    restoredAt,
  };
}

export async function purgeSoftDeleteEntry({ db, id }) {
  const entry = db.getSoftDeleteById(id);
  if (!entry) {
    throw new Error(`Soft-delete entry ${id} not found`);
  }
  if (entry.purgedAt || entry.restoredAt) {
    return { id, alreadyClosed: true };
  }
  if (entry.quarantinePath && (await pathExists(entry.quarantinePath))) {
    await unlink(entry.quarantinePath);
  }
  const purgedAt = new Date().toISOString();
  db.markSoftDeletePurged(id, purgedAt);
  return { id, purgedAt };
}
