import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { copyMissingToBackup, validateBackup } from '../src/backup.mjs';
import { CompanionDatabase } from '../src/database.mjs';
import { scanScope } from '../src/scanner.mjs';

test('validateBackup identifies missing, exact, relocated, and backup-only files and safely syncs with collision avoidance', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'immich-companion-backup-'));
  const pcPictures = path.join(tempRoot, 'MyPictures');
  const pcExtra = path.join(tempRoot, 'OtherFolder');
  const outsideDir = path.join(tempRoot, 'OutsidePC');
  const backupDrive = path.join(tempRoot, 'ExternalDrive');
  const fileNotDir = path.join(tempRoot, 'not-a-dir.txt');
  const db = new CompanionDatabase(path.join(tempRoot, 'test.sqlite'));

  try {
    await mkdir(path.join(pcPictures, '2024'), { recursive: true });
    await mkdir(pcExtra, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    await mkdir(path.join(backupDrive, '2024'), { recursive: true });
    await mkdir(path.join(backupDrive, 'Reorganized'), { recursive: true });
    await mkdir(path.join(backupDrive, 'Archive2019'), { recursive: true });
    await mkdir(path.join(backupDrive, 'SyncedFromPC', 'MyPictures', '2024'), { recursive: true });

    const exactSource = path.join(pcPictures, '2024', 'exact.jpg');
    const relocatedSource = path.join(pcExtra, 'moved.jpg');
    const missingSource = path.join(pcPictures, '2024', 'missing.jpg');
    const outsideSource = path.join(outsideDir, 'outside.jpg');
    const existingCollisionTarget = path.join(backupDrive, 'SyncedFromPC', 'MyPictures', '2024', 'missing.jpg');

    await writeFile(exactSource, 'exact-image-bytes');
    await writeFile(relocatedSource, 'relocated-image-bytes');
    await writeFile(missingSource, 'missing-image-bytes');
    await writeFile(outsideSource, 'outside-bytes');
    await writeFile(fileNotDir, 'not-a-directory');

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

    const copyRes = await copyMissingToBackup({
      db,
      filePaths: [missingSource, outsideSource],
      backupRoot: backupDrive,
      targetSubfolder: 'SyncedFromPC',
      sourceFolders: [pcPictures, pcExtra],
    });

    assert.equal(copyRes.copied.length, 1);
    assert.equal(copyRes.errors.length, 1);
    assert.notEqual(copyRes.copied[0].destinationPath, existingCollisionTarget);
    assert.equal(await readFile(existingCollisionTarget, 'utf8'), 'different-preexisting-file-must-not-be-overwritten');
    assert.equal(await readFile(copyRes.copied[0].destinationPath, 'utf8'), 'missing-image-bytes');

    const afterReport = await validateBackup({
      db,
      sourceFolders: [pcPictures, pcExtra],
      backupFolders: [backupDrive],
    });

    assert.equal(afterReport.summary.isFullyBackedUp, true);
    assert.equal(afterReport.summary.missingCount, 0);
    assert.equal(afterReport.summary.coveragePercent, 100);
  } finally {
    db.close();
    await rm(tempRoot, { recursive: true, force: true });
  }
});
