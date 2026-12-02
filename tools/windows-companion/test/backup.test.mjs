import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AuditLogger } from '../src/audit.mjs';
import { copyMissingToBackup, validateBackup } from '../src/backup.mjs';
import { CompanionDatabase } from '../src/database.mjs';
import { scanScope } from '../src/scanner.mjs';

test('validateBackup identifies missing, exact, relocated, and backup-only files and safely syncs with audit logs', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'immich-companion-backup-'));
  const pcPictures = path.join(tempRoot, 'MyPictures');
  const pcExtra = path.join(tempRoot, 'OtherFolder');
  const outsideDir = path.join(tempRoot, 'OutsidePC');
  const backupDrive = path.join(tempRoot, 'ExternalDrive');
  const fileNotDir = path.join(tempRoot, 'not-a-dir.txt');
  const db = new CompanionDatabase(path.join(tempRoot, 'test.sqlite'));
  const auditLogger = new AuditLogger({ db, logFilePath: path.join(tempRoot, 'audit.log.jsonl') });

  try {
    await mkdir(path.join(pcPictures, '2024'), { recursive: true });
    await mkdir(pcExtra, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    await mkdir(path.join(backupDrive, '2024'), { recursive: true });
    await mkdir(path.join(backupDrive, 'Reorganized'), { recursive: true });
    await mkdir(path.join(backupDrive, 'Archive2019'), { recursive: true });
    await mkdir(path.join(backupDrive, 'SyncedFromPC', 'MyPictures', '2024'), { recursive: true });

    const emptyReport = await validateBackup({
      db,
      sourceFolders: [pcPictures],
      backupFolders: [backupDrive],
    });
    assert.equal(emptyReport.summary.totalSourceFiles, 0);
    assert.equal(emptyReport.summary.coveragePercent, null);
    assert.equal(emptyReport.summary.isFullyBackedUp, false);

    const exactSource = path.join(pcPictures, '2024', 'exact.jpg');
    const relocatedSource = path.join(pcExtra, 'moved.jpg');
    const missingSource = path.join(pcPictures, '2024', 'missing.jpg');
    const outsideSource = path.join(outsideDir, 'outside.jpg');
    const leafSymlink = path.join(pcPictures, 'leaf-escape.jpg');
    const dirSymlink = path.join(pcPictures, 'dir-escape');
    const destSymlink = path.join(backupDrive, 'LinkSubfolder');
    const existingCollisionTarget = path.join(backupDrive, 'SyncedFromPC', 'MyPictures', '2024', 'missing.jpg');

    await writeFile(exactSource, 'exact-image-bytes');
    await writeFile(relocatedSource, 'relocated-image-bytes');
    await writeFile(missingSource, 'missing-image-bytes');
    await writeFile(outsideSource, 'outside-bytes');
    await writeFile(fileNotDir, 'not-a-directory');
    await symlink(outsideSource, leafSymlink);
    await symlink(outsideDir, dirSymlink);
    await symlink(outsideDir, destSymlink);

    await writeFile(path.join(backupDrive, '2024', 'exact.jpg'), 'exact-image-bytes');
    await writeFile(path.join(backupDrive, 'Reorganized', 'renamed_copy.jpg'), 'relocated-image-bytes');
    await writeFile(path.join(backupDrive, 'Archive2019', 'old_memory.jpg'), 'backup-only-bytes');
    await writeFile(existingCollisionTarget, 'different-preexisting-file-must-not-be-overwritten');

    await scanScope({ db, scope: 'source', roots: [pcPictures, pcExtra] });
    await scanScope({ db, scope: 'backup', roots: [backupDrive] });

    const report = await validateBackup({
      db,
      sourceFolders: [pcPictures, pcExtra],
      backupFolders: [backupDrive],
      limit: 1,
      offset: 0,
    });

    assert.equal(report.summary.isFullyBackedUp, false);
    assert.equal(report.summary.totalSourceFiles, 3);
    assert.equal(report.summary.missingCount, 1);
    assert.equal(report.summary.exactMatchCount, 1);
    assert.equal(report.summary.relocatedMatchCount, 1);
    assert.equal(report.summary.backupOnlyCount, 2);
    assert.equal(report.missingFromBackup[0].path, missingSource);
    assert.ok(report.backupOnlyFolderSummary.some((item) => item.folder === 'Archive2019'));

    await assert.rejects(
      () =>
        copyMissingToBackup({
          db,
          filePaths: [missingSource],
          backupRoot: fileNotDir,
          sourceFolders: [pcPictures, pcExtra],
        }),
      /not a directory/,
    );

    await assert.rejects(
      () =>
        copyMissingToBackup({
          db,
          filePaths: [missingSource],
          backupRoot: backupDrive,
          targetSubfolder: '../escape',
          sourceFolders: [pcPictures, pcExtra],
        }),
      /remain inside/,
    );

    await assert.rejects(
      () =>
        copyMissingToBackup({
          db,
          filePaths: [missingSource],
          backupRoot: backupDrive,
          targetSubfolder: 'LinkSubfolder',
          sourceFolders: [pcPictures, pcExtra],
        }),
      /symbolic link/,
    );

    await writeFile(missingSource, 'missing-image-bytes-edited-after-scan');

    const progressUpdates = [];
    const copyRes = await copyMissingToBackup({
      db,
      filePaths: [missingSource, outsideSource, leafSymlink, path.join(dirSymlink, 'outside.jpg')],
      backupRoot: backupDrive,
      targetSubfolder: 'SyncedFromPC',
      sourceFolders: [pcPictures, pcExtra],
      auditLogger,
      onProgress: (p) => progressUpdates.push(p),
    });

    assert.equal(copyRes.copied.length, 1);
    assert.equal(copyRes.errors.length, 3);
    assert.ok(progressUpdates.length >= 2);
    assert.notEqual(copyRes.copied[0].destinationPath, existingCollisionTarget);
    assert.equal(await readFile(existingCollisionTarget, 'utf8'), 'different-preexisting-file-must-not-be-overwritten');
    assert.equal(await readFile(copyRes.copied[0].destinationPath, 'utf8'), 'missing-image-bytes-edited-after-scan');

    const destEntries = await readdir(path.dirname(copyRes.copied[0].destinationPath));
    assert.equal(destEntries.some((name) => name.includes('.tmp-')), false);

    const retryRes = await copyMissingToBackup({
      db,
      filePaths: [missingSource],
      backupRoot: backupDrive,
      targetSubfolder: 'SyncedFromPC',
      sourceFolders: [pcPictures, pcExtra],
      auditLogger,
    });
    assert.equal(retryRes.copied.length, 0);
    assert.equal(retryRes.skipped.length, 1);

    await scanScope({ db, scope: 'source', roots: [pcPictures, pcExtra] });
    const afterReport = await validateBackup({
      db,
      sourceFolders: [pcPictures, pcExtra],
      backupFolders: [backupDrive],
    });
    assert.equal(afterReport.summary.isFullyBackedUp, true);
    assert.equal(afterReport.summary.missingCount, 0);
    assert.equal(afterReport.summary.coveragePercent, 100);

    const disconnectedReport = await validateBackup({
      db,
      sourceFolders: [pcPictures, pcExtra],
      backupFolders: [path.join(tempRoot, 'UnpluggedDrive')],
    });
    assert.equal(disconnectedReport.summary.isFullyBackedUp, false);

    await assert.rejects(
      () =>
        copyMissingToBackup({
          db,
          filePaths: [missingSource],
          backupRoot: path.join(tempRoot, 'UnpluggedDrive'),
          sourceFolders: [pcPictures, pcExtra],
        }),
      (err) => err.statusCode === 400 && /unavailable/.test(err.message),
    );

    const extraMissing1 = path.join(pcPictures, '2024', 'cancel_1.jpg');
    const extraMissing2 = path.join(pcPictures, '2024', 'cancel_2.jpg');
    await writeFile(extraMissing1, 'cancel-bytes-1');
    await writeFile(extraMissing2, 'cancel-bytes-2');
    await scanScope({ db, scope: 'source', roots: [pcPictures, pcExtra] });

    const pagedReport = await validateBackup({
      db,
      sourceFolders: [pcPictures, pcExtra],
      backupFolders: [backupDrive],
      limit: 1,
      missingOffset: 1,
      relocatedOffset: 0,
    });
    assert.equal(pagedReport.missingFromBackup.length, 1);
    assert.equal(pagedReport.backedUpRelocated.length, 1);

    const abortController = new AbortController();
    const cancelRes = await copyMissingToBackup({
      db,
      filePaths: [extraMissing1, extraMissing2],
      backupRoot: backupDrive,
      targetSubfolder: 'SyncedFromPC',
      sourceFolders: [pcPictures, pcExtra],
      signal: abortController.signal,
      onProgress: (p) => {
        if (p.processed >= 1) {
          abortController.abort();
        }
      },
    });
    assert.equal(cancelRes.cancelled, true);
    assert.equal(cancelRes.copied.length, 1);

    const aliasDir = path.join(tempRoot, 'AliasPictures');
    await symlink(pcPictures, aliasDir);
    const aliasCopyRes = await copyMissingToBackup({
      db,
      filePaths: [path.join(aliasDir, '2024', 'cancel_2.jpg')],
      backupRoot: backupDrive,
      targetSubfolder: 'SyncedFromPC',
      sourceFolders: [pcPictures, aliasDir],
    });
    assert.equal(aliasCopyRes.copied.length, 1);
    assert.equal(aliasCopyRes.errors.length, 0);

    const auditSummary = auditLogger.getSummary();
    assert.equal(auditSummary.backupCopyCount, 1);
    assert.equal(auditSummary.skippedCount, 1);
    assert.equal(auditSummary.errorCount, 3);
    const jsonlLines = (await readFile(path.join(tempRoot, 'audit.log.jsonl'), 'utf8')).trim().split('\n');
    assert.equal(jsonlLines.length, 5);
  } finally {
    db.close();
    await rm(tempRoot, { recursive: true, force: true });
  }
});
