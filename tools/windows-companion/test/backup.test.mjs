import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { AuditLogger } from '../src/audit.mjs';
import {
  BACKUP_QUARANTINE_DIR_NAME,
  buildBackupMirrorReport,
  copyMissingToBackup,
  getActionableMirrorCount,
  getMirrorIntentIdsByBucket,
  mirrorDeleteOnBackup,
  planBackupMirrorExecution,
  validateBackup,
} from '../src/backup.mjs';
import { CompanionDatabase } from '../src/database.mjs';
import { scanScope } from '../src/scanner.mjs';
import { purgeSoftDeleteEntry, restoreSoftDeleteEntry, softDeleteFiles } from '../src/soft-delete.mjs';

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

async function pathExists(targetPath) {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

test('Stage 2 backup mirror engine classifies exact, manual-review, protected, and absent intents and enforces same-drive quarantine and undo', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'immich-companion-mirror-'));
  const pcRoot = path.join(tempRoot, 'PC');
  const backupRoot = path.join(tempRoot, 'Backup');
  const quarantineDir = path.join(tempRoot, 'PCQuarantine');
  const db = new CompanionDatabase(path.join(tempRoot, 'test.sqlite'));
  const auditLogger = new AuditLogger({ db, logFilePath: path.join(tempRoot, 'audit.log.jsonl') });

  try {
    await mkdir(path.join(pcRoot, 'Keep'), { recursive: true });
    await mkdir(path.join(pcRoot, 'Dup'), { recursive: true });
    await mkdir(path.join(backupRoot, 'Keep'), { recursive: true });
    await mkdir(path.join(backupRoot, 'Dup'), { recursive: true });
    await mkdir(path.join(backupRoot, 'RelocatedA'), { recursive: true });
    await mkdir(path.join(backupRoot, 'RelocatedB'), { recursive: true });
    await mkdir(path.join(backupRoot, 'NoSourceA'), { recursive: true });
    await mkdir(path.join(backupRoot, 'NoSourceB'), { recursive: true });
    await mkdir(quarantineDir, { recursive: true });

    const exactKeepPc = path.join(pcRoot, 'Keep', 'exact.jpg');
    const exactDupPc = path.join(pcRoot, 'Dup', 'exact.jpg');
    const exactKeepBak = path.join(backupRoot, 'Keep', 'exact.jpg');
    const exactDupBak = path.join(backupRoot, 'Dup', 'exact.jpg');
    await writeFile(exactKeepPc, 'exact-mirror-bytes-111');
    await writeFile(exactDupPc, 'exact-mirror-bytes-111');
    await writeFile(exactKeepBak, 'exact-mirror-bytes-111');
    await writeFile(exactDupBak, 'exact-mirror-bytes-111');

    const relocKeepPc = path.join(pcRoot, 'Keep', 'reloc.jpg');
    const relocDupPc = path.join(pcRoot, 'Dup', 'reloc.jpg');
    const relocBakA = path.join(backupRoot, 'RelocatedA', 'reloc_a.jpg');
    const relocBakB = path.join(backupRoot, 'RelocatedB', 'reloc_b.jpg');
    await writeFile(relocKeepPc, 'relocated-mirror-bytes-222');
    await writeFile(relocDupPc, 'relocated-mirror-bytes-222');
    await writeFile(relocBakA, 'relocated-mirror-bytes-222');
    await writeFile(relocBakB, 'relocated-mirror-bytes-222');

    const onlyCopyKeepPc = path.join(pcRoot, 'Keep', 'only.jpg');
    const onlyCopyDupPc = path.join(pcRoot, 'Dup', 'only.jpg');
    const onlyCopyBak = path.join(backupRoot, 'Dup', 'only.jpg');
    await writeFile(onlyCopyKeepPc, 'only-backup-copy-bytes-333');
    await writeFile(onlyCopyDupPc, 'only-backup-copy-bytes-333');
    await writeFile(onlyCopyBak, 'only-backup-copy-bytes-333');

    const noSrcPc = path.join(pcRoot, 'Dup', 'nosrc.jpg');
    const noSrcBakA = path.join(backupRoot, 'NoSourceA', 'nosrc_a.jpg');
    const noSrcBakB = path.join(backupRoot, 'NoSourceB', 'nosrc_b.jpg');
    await writeFile(noSrcPc, 'no-source-copy-bytes-444');
    await writeFile(noSrcBakA, 'no-source-copy-bytes-444');
    await writeFile(noSrcBakB, 'no-source-copy-bytes-444');

    const absentPc = path.join(pcRoot, 'Dup', 'absent.jpg');
    const absentKeepPc = path.join(pcRoot, 'Keep', 'absent.jpg');
    await writeFile(absentPc, 'absent-on-backup-bytes-555');
    await writeFile(absentKeepPc, 'absent-on-backup-bytes-555');

    const cancelPc = path.join(pcRoot, 'Dup', 'undo_me.jpg');
    const cancelKeepPc = path.join(pcRoot, 'Keep', 'undo_me.jpg');
    await writeFile(cancelPc, 'undo-main-intent-bytes-666');
    await writeFile(cancelKeepPc, 'undo-main-intent-bytes-666');
    await writeFile(path.join(backupRoot, 'Keep', 'undo_me.jpg'), 'undo-main-intent-bytes-666');
    await writeFile(path.join(backupRoot, 'Dup', 'undo_me.jpg'), 'undo-main-intent-bytes-666');

    await scanScope({ db, scope: 'source', roots: [pcRoot] });
    await scanScope({ db, scope: 'backup', roots: [backupRoot] });

    const config = {
      sourceFolders: [pcRoot],
      backupFolders: [backupRoot],
      quarantineDir,
      softDeleteMode: 'quarantine',
    };

    const pcDelete = await softDeleteFiles({
      db,
      paths: [exactDupPc, relocDupPc, onlyCopyDupPc, noSrcPc, absentPc, cancelPc],
      config,
      reason: 'duplicate',
      mode: 'quarantine',
      auditLogger,
    });
    assert.equal(pcDelete.deleted.length, 6);
    assert.equal(db.getPendingMirrorDeletionCount(), 6);

    const cancelEntry = pcDelete.deleted.find((e) => e.originalPath === cancelPc);
    const restoredMain = await restoreSoftDeleteEntry({ db, id: cancelEntry.id, auditLogger });
    assert.equal(restoredMain.scope, 'source');
    assert.equal(db.getPendingMirrorDeletionCount(), 5);

    const report = await buildBackupMirrorReport({
      db,
      sourceFolders: [pcRoot],
      backupFolders: [backupRoot],
      limit: 50,
    });
    assert.equal(report.quarantineDirName, BACKUP_QUARANTINE_DIR_NAME);
    assert.equal(report.summary.pendingIntentsCount, 5);
    assert.equal(report.summary.exactMatchCount, 1);
    assert.equal(report.summary.manualReviewCount, 2);
    assert.equal(report.summary.protectedOnlyCopyCount, 1);
    assert.equal(report.summary.alreadyAbsentCount, 1);
    assert.equal(report.exactMatches[0].backupPath, exactDupBak);
    assert.equal(report.exactMatches[0].remainingBackupCopiesAfter, 1);

    const relocManual = report.needsManualReview.find((i) => i.reason === 'relocated');
    const noSrcManual = report.needsManualReview.find((i) => i.reason === 'no-source-copy');
    assert.ok(relocManual);
    assert.ok(noSrcManual);
    assert.equal(relocManual.candidates.length, 2);
    assert.equal(noSrcManual.sourceCopyCount, 0);

    const manualIds = await getMirrorIntentIdsByBucket({
      db,
      sourceFolders: [pcRoot],
      backupFolders: [backupRoot],
      bucket: 'manual',
    });
    const absentIds = await getMirrorIntentIdsByBucket({
      db,
      sourceFolders: [pcRoot],
      backupFolders: [backupRoot],
      bucket: 'absent',
    });
    assert.equal(manualIds.length, 2);
    assert.equal(absentIds.length, 1);

    const protectedIntent = db
      .listMirrorDeletions({ status: 'pending' })
      .find((item) => item.sourcePath === onlyCopyDupPc);
    assert.ok(protectedIntent);

    const plan1 = await planBackupMirrorExecution({
      db,
      sourceFolders: [pcRoot],
      backupFolders: [backupRoot],
      includeAllExact: true,
      selections: [
        { intentId: relocManual.intentId, backupPath: relocBakB },
        { intentId: noSrcManual.intentId, backupPath: noSrcBakB },
        { intentId: protectedIntent.id, backupPath: onlyCopyBak },
      ],
    });
    const plan2 = await planBackupMirrorExecution({
      db,
      sourceFolders: [pcRoot],
      backupFolders: [backupRoot],
      includeAllExact: true,
      selections: [
        { intentId: relocManual.intentId, backupPath: relocBakB },
        { intentId: noSrcManual.intentId, backupPath: noSrcBakB },
        { intentId: protectedIntent.id, backupPath: onlyCopyBak },
      ],
    });
    assert.equal(plan1.planToken, plan2.planToken);
    assert.equal(plan1.fileCount, 3);
    assert.equal(plan1.exactCount, 1);
    assert.equal(plan1.manualCount, 2);
    assert.equal(plan1.noSourceCopyCount, 1);
    assert.equal(plan1.protectedSkippedCount, 1);
    assert.ok(plan1.warnings.some((w) => /last remaining copy/.test(w)));
    assert.ok(plan1.warnings.some((w) => /no remaining copy indexed on your PC/.test(w)));

    const progressEvents = [];
    const execResult = await mirrorDeleteOnBackup({
      db,
      items: plan1.items,
      backupFolders: [backupRoot],
      auditLogger,
      onProgress: (p) => progressEvents.push(p),
    });
    assert.equal(execResult.scope, 'backup');
    assert.equal(execResult.deleted.length, 3);
    assert.equal(execResult.errors.length, 0);
    assert.equal(progressEvents.length, 3);
    assert.deepEqual(
      [...execResult.removedFolders].sort(),
      [path.dirname(relocBakB), path.dirname(noSrcBakB)].sort(),
    );
    assert.equal(await pathExists(path.dirname(relocBakB)), false);
    assert.equal(await pathExists(path.dirname(noSrcBakB)), false);
    assert.equal(await pathExists(path.dirname(exactDupBak)), true);
    assert.equal(await pathExists(backupRoot), true);
    assert.equal(await pathExists(path.join(backupRoot, BACKUP_QUARANTINE_DIR_NAME)), true);
    assert.ok(db.listAuditLogs({ action: 'prune_empty_folder' }).totalCount >= 2);

    assert.equal(await pathExists(exactDupBak), false);
    assert.equal(await pathExists(exactKeepBak), true);
    assert.equal(await pathExists(relocBakB), false);
    assert.equal(await pathExists(relocBakA), true);
    assert.equal(await pathExists(noSrcBakB), false);
    assert.equal(await pathExists(noSrcBakA), true);
    assert.equal(await pathExists(onlyCopyBak), true);

    for (const del of execResult.deleted) {
      assert.equal(del.scope, 'backup');
      assert.ok(del.quarantinePath.startsWith(path.join(backupRoot, BACKUP_QUARANTINE_DIR_NAME)));
      assert.equal(await pathExists(del.quarantinePath), true);
    }

    const rescanBak = await scanScope({ db, scope: 'backup', roots: [backupRoot] });
    assert.equal(rescanBak.status, 'completed');
    const indexedBackupPaths = db.getFilesByScope('backup').map((f) => f.path);
    assert.equal(
      indexedBackupPaths.some((p) => p.includes(BACKUP_QUARANTINE_DIR_NAME)),
      false,
    );

    const noSrcDeletedEntry = execResult.deleted.find((d) => d.originalPath === noSrcBakB);
    const restoredNoSrc = await restoreSoftDeleteEntry({ db, id: noSrcDeletedEntry.id, auditLogger });
    assert.equal(restoredNoSrc.scope, 'backup');
    assert.equal(await pathExists(path.dirname(noSrcBakB)), true);
    assert.equal(await pathExists(noSrcBakB), true);
    assert.equal(await readFile(noSrcBakB, 'utf8'), 'no-source-copy-bytes-444');

    const exactDeletedEntry = execResult.deleted.find((d) => d.originalPath === exactDupBak);
    const restoredBak = await restoreSoftDeleteEntry({ db, id: exactDeletedEntry.id, auditLogger });
    assert.equal(restoredBak.scope, 'backup');
    assert.equal(await pathExists(exactDupBak), true);
    await scanScope({ db, scope: 'backup', roots: [backupRoot] });

    const reopenedReport = await buildBackupMirrorReport({
      db,
      sourceFolders: [pcRoot],
      backupFolders: [backupRoot],
    });
    assert.equal(reopenedReport.summary.exactMatchCount, 1);
    assert.equal(reopenedReport.exactMatches[0].backupPath, exactDupBak);

    const relocDeletedEntry = execResult.deleted.find((d) => d.originalPath === relocBakB);
    await assert.rejects(
      () =>
        purgeSoftDeleteEntry({
          db,
          id: relocDeletedEntry.id,
          auditLogger,
          backupFolders: [path.join(tempRoot, 'DisconnectedBackupDrive')],
        }),
      (err) => err.statusCode === 400 && /unavailable|disconnected/i.test(err.message),
    );
    const purgedBak = await purgeSoftDeleteEntry({
      db,
      id: relocDeletedEntry.id,
      auditLogger,
      backupFolders: [backupRoot],
    });
    assert.ok(purgedBak.purgedAt);
    assert.equal(await pathExists(relocDeletedEntry.quarantinePath), false);

    assert.equal(auditLogger.getSummary().backupMirrorDeleteCount, 3);
  } finally {
    db.close();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('Stage 2 handles legacy DB backfill, live SHA-256 drift, symlink rejection, and AbortSignal cancellation', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'immich-companion-mirror-edge-'));
  const dbPath = path.join(tempRoot, 'legacy.sqlite');
  const pcRoot = path.join(tempRoot, 'PC');
  const backupRoot = path.join(tempRoot, 'Backup');
  const outsideDir = path.join(tempRoot, 'Outside');

  await mkdir(path.join(pcRoot, 'A'), { recursive: true });
  await mkdir(path.join(backupRoot, 'A'), { recursive: true });
  await mkdir(path.join(backupRoot, 'B'), { recursive: true });
  await mkdir(outsideDir, { recursive: true });

  const rawDb = new DatabaseSync(dbPath);
  rawDb.exec(`
    CREATE TABLE soft_deletes (
      id TEXT PRIMARY KEY,
      batch_id TEXT NOT NULL,
      original_path TEXT NOT NULL,
      quarantine_path TEXT,
      sha256 TEXT,
      size INTEGER,
      mode TEXT NOT NULL,
      reason TEXT NOT NULL,
      deleted_at TEXT NOT NULL,
      restored_at TEXT,
      purged_at TEXT
    );
  `);
  rawDb
    .prepare(
      `INSERT INTO soft_deletes (id, batch_id, original_path, quarantine_path, sha256, size, mode, reason, deleted_at, restored_at, purged_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run('legacy-active', 'b1', path.join(pcRoot, 'A', 'leg.jpg'), '/q/leg.jpg', 'a'.repeat(64), 100, 'quarantine', 'duplicate', '2026-01-01T00:00:00.000Z', null, null);
  rawDb
    .prepare(
      `INSERT INTO soft_deletes (id, batch_id, original_path, quarantine_path, sha256, size, mode, reason, deleted_at, restored_at, purged_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run('legacy-restored', 'b1', path.join(pcRoot, 'A', 'rest.jpg'), '/q/rest.jpg', 'b'.repeat(64), 100, 'quarantine', 'duplicate', '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z', null);
  rawDb.close();

  const db = new CompanionDatabase(dbPath);
  const auditLogger = new AuditLogger({ db, logFilePath: path.join(tempRoot, 'audit.log.jsonl') });
  try {
    const backfilled = db.listMirrorDeletions({ status: 'pending' });
    assert.equal(backfilled.length, 1);
    assert.equal(backfilled[0].softDeleteId, 'legacy-active');

    db.close();
    const db2 = new CompanionDatabase(dbPath);
    try {
      assert.equal(db2.listMirrorDeletions({ status: 'pending' }).length, 1);

      const driftBak1 = path.join(backupRoot, 'A', 'drift.jpg');
      const driftBak2 = path.join(backupRoot, 'B', 'drift.jpg');
      const symTarget = path.join(outsideDir, 'secret.jpg');
      const symBak = path.join(backupRoot, 'A', 'link.jpg');
      const abortBak1 = path.join(backupRoot, 'A', 'ab1.jpg');
      const abortBak1Keep = path.join(backupRoot, 'B', 'ab1.jpg');
      const abortBak2 = path.join(backupRoot, 'A', 'ab2.jpg');
      const abortBak2Keep = path.join(backupRoot, 'B', 'ab2.jpg');

      await writeFile(driftBak1, 'original-drift-bytes');
      await writeFile(driftBak2, 'original-drift-bytes');
      await writeFile(symTarget, 'secret-bytes');
      await symlink(symTarget, symBak);
      await writeFile(abortBak1, 'abort-bytes-1');
      await writeFile(abortBak1Keep, 'abort-bytes-1');
      await writeFile(abortBak2, 'abort-bytes-2');
      await writeFile(abortBak2Keep, 'abort-bytes-2');

      await scanScope({ db: db2, scope: 'backup', roots: [backupRoot] });
      const driftIndexed = db2.getFileByPath('backup', driftBak1);
      const ab1Indexed = db2.getFileByPath('backup', abortBak1);
      const ab2Indexed = db2.getFileByPath('backup', abortBak2);

      db2.insertMirrorDeletion({
        id: 'intent-drift',
        softDeleteId: 'sd-drift',
        sourcePath: path.join(pcRoot, 'A', 'drift.jpg'),
        relativePath: path.join('A', 'drift.jpg'),
        sha256: driftIndexed.sha256,
        size: driftIndexed.size,
        createdAt: new Date().toISOString(),
      });
      db2.insertMirrorDeletion({
        id: 'intent-sym',
        softDeleteId: 'sd-sym',
        sourcePath: path.join(pcRoot, 'A', 'link.jpg'),
        relativePath: path.join('A', 'link.jpg'),
        sha256: 'c'.repeat(64),
        size: 12,
        createdAt: new Date().toISOString(),
      });
      db2.insertMirrorDeletion({
        id: 'intent-ab1',
        softDeleteId: 'sd-ab1',
        sourcePath: path.join(pcRoot, 'A', 'ab1.jpg'),
        relativePath: path.join('A', 'ab1.jpg'),
        sha256: ab1Indexed.sha256,
        size: ab1Indexed.size,
        createdAt: new Date().toISOString(),
      });
      db2.insertMirrorDeletion({
        id: 'intent-ab2',
        softDeleteId: 'sd-ab2',
        sourcePath: path.join(pcRoot, 'A', 'ab2.jpg'),
        relativePath: path.join('A', 'ab2.jpg'),
        sha256: ab2Indexed.sha256,
        size: ab2Indexed.size,
        createdAt: new Date().toISOString(),
      });

      await writeFile(driftBak1, 'MODIFIED-AFTER-SCAN-BYTES-LONGER');

      const guardRes = await mirrorDeleteOnBackup({
        db: db2,
        items: [
          { intentId: 'intent-drift', backupPath: driftBak1, sha256: driftIndexed.sha256 },
          { intentId: 'intent-sym', backupPath: symBak, sha256: 'c'.repeat(64) },
          { intentId: 'missing-intent', backupPath: abortBak1, sha256: ab1Indexed.sha256 },
        ],
        backupFolders: [backupRoot],
        auditLogger,
      });
      assert.equal(guardRes.deleted.length, 0);
      assert.equal(guardRes.errors.length, 3);
      assert.match(guardRes.errors[0].message, /changed on disk/i);
      assert.match(guardRes.errors[1].message, /Symbolic links/i);
      assert.match(guardRes.errors[2].message, /no longer pending/i);
      assert.equal(await pathExists(driftBak1), true);

      const preAborted = new AbortController();
      preAborted.abort();
      const preRes = await mirrorDeleteOnBackup({
        db: db2,
        items: [{ intentId: 'intent-ab1', backupPath: abortBak1, sha256: ab1Indexed.sha256 }],
        backupFolders: [backupRoot],
        signal: preAborted.signal,
      });
      assert.equal(preRes.cancelled, true);
      assert.equal(preRes.deleted.length, 0);

      const midAbort = new AbortController();
      const midRes = await mirrorDeleteOnBackup({
        db: db2,
        items: [
          { intentId: 'intent-ab1', backupPath: abortBak1, sha256: ab1Indexed.sha256 },
          { intentId: 'intent-ab2', backupPath: abortBak2, sha256: ab2Indexed.sha256 },
        ],
        backupFolders: [backupRoot],
        signal: midAbort.signal,
        onProgress: (p) => {
          if (p.processedFiles >= 1) {
            midAbort.abort();
          }
        },
      });
      assert.equal(midRes.cancelled, true);
      assert.equal(midRes.deleted.length, 1);
      assert.equal(await pathExists(abortBak1), false);
      assert.equal(await pathExists(abortBak2), true);
    } finally {
      db2.close();
    }
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('Stage 2 hardening covers execution-time last-copy guard, out-of-order restore, unplugged mount-point safety, symlinked backup roots, quarantine symlink escape, legacy classification, multi-root sorting, and selection edge cases', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'immich-companion-mirror-hardening-'));
  const pcRoot = path.join(tempRoot, 'PC');
  const backupReal = path.join(tempRoot, 'BackupReal');
  const backupLink = path.join(tempRoot, 'BackupLink');
  const backup2 = path.join(tempRoot, 'Backup2');
  const backupUnplugged = path.join(tempRoot, 'BackupUnplugged');
  const quarantineDir = path.join(tempRoot, 'PCQuarantine');
  const db = new CompanionDatabase(path.join(tempRoot, 'test.sqlite'));
  const auditLogger = new AuditLogger({ db, logFilePath: path.join(tempRoot, 'audit.log.jsonl') });

  try {
    await mkdir(path.join(pcRoot, 'Keep'), { recursive: true });
    await mkdir(path.join(pcRoot, 'Dup'), { recursive: true });
    await mkdir(path.join(backupReal, 'Keep'), { recursive: true });
    await mkdir(path.join(backupReal, 'Dup'), { recursive: true });
    await mkdir(path.join(backupReal, 'EscapeTarget'), { recursive: true });
    await mkdir(path.join(backup2, 'Keep'), { recursive: true });
    await mkdir(path.join(backup2, 'Dup'), { recursive: true });
    await mkdir(quarantineDir, { recursive: true });
    await symlink(backupReal, backupLink);

    const imgKeepPc = path.join(pcRoot, 'Keep', 'photo.jpg');
    const imgDupPc = path.join(pcRoot, 'Dup', 'photo.jpg');
    await writeFile(imgKeepPc, 'hardening-photo-bytes-1');
    await writeFile(imgDupPc, 'hardening-photo-bytes-1');
    await scanScope({ db, scope: 'source', roots: [pcRoot] });

    const config = {
      sourceFolders: [pcRoot],
      backupFolders: [backupLink],
      quarantineDir,
      softDeleteMode: 'quarantine',
    };
    const pcDel = await softDeleteFiles({
      db,
      paths: [imgDupPc],
      config,
      reason: 'duplicate',
      mode: 'quarantine',
      auditLogger,
    });
    const pcSoftDeleteId = pcDel.deleted[0].id;

    const unscannedReport = await buildBackupMirrorReport({
      db,
      sourceFolders: [pcRoot],
      backupFolders: [backupLink],
    });
    assert.equal(unscannedReport.summary.hasIndexedBackup, false);
    assert.equal(unscannedReport.summary.totalBackupFiles, 0);
    assert.equal(unscannedReport.summary.alreadyAbsentCount, 0);
    assert.equal(unscannedReport.summary.exactMatchCount, 0);
    assert.equal(getActionableMirrorCount({ db, sourceFolders: [pcRoot] }).actionableCount, 0);

    const bakKeepLink = path.join(backupLink, 'Keep', 'photo.jpg');
    const bakDupLink = path.join(backupLink, 'Dup', 'photo.jpg');
    await writeFile(bakKeepLink, 'hardening-photo-bytes-1');
    await writeFile(bakDupLink, 'hardening-photo-bytes-1');
    await scanScope({ db, scope: 'backup', roots: [backupLink] });

    const escapeLinkPath = path.join(backupReal, BACKUP_QUARANTINE_DIR_NAME);
    await symlink(path.join(backupReal, 'EscapeTarget'), escapeLinkPath);
    const planEscape = await planBackupMirrorExecution({
      db,
      sourceFolders: [pcRoot],
      backupFolders: [backupLink],
      includeAllExact: true,
    });
    const escapeExec = await mirrorDeleteOnBackup({
      db,
      items: planEscape.items,
      backupFolders: [backupLink],
      auditLogger,
    });
    assert.equal(escapeExec.deleted.length, 0);
    assert.equal(escapeExec.errors.length, 1);
    assert.match(escapeExec.errors[0].message, /\.immich-companion-quarantine|symbolic link/i);
    await rm(escapeLinkPath, { force: true });

    const execSymlinkRoot = await mirrorDeleteOnBackup({
      db,
      items: planEscape.items,
      backupFolders: [backupLink],
      auditLogger,
    });
    assert.equal(execSymlinkRoot.deleted.length, 1);
    assert.equal(execSymlinkRoot.errors.length, 0);
    const bakEntry = execSymlinkRoot.deleted[0];
    assert.ok(bakEntry.quarantinePath.startsWith(path.join(backupLink, BACKUP_QUARANTINE_DIR_NAME)));

    await rename(backupReal, backupUnplugged);
    await assert.rejects(
      () => restoreSoftDeleteEntry({ db, id: bakEntry.id, backupFolders: [backupLink], auditLogger }),
      (err) => err.statusCode === 400 && /disconnected/i.test(err.message),
    );
    await assert.rejects(
      () => purgeSoftDeleteEntry({ db, id: bakEntry.id, backupFolders: [backupLink], auditLogger }),
      (err) => err.statusCode === 400 && /disconnected/i.test(err.message),
    );

    await mkdir(backupReal, { recursive: true });
    await assert.rejects(
      () => restoreSoftDeleteEntry({ db, id: bakEntry.id, backupFolders: [backupLink], auditLogger }),
      (err) => err.statusCode === 400 && /disconnected/i.test(err.message),
    );
    assert.equal(await pathExists(path.join(backupReal, 'Dup')), false);
    await assert.rejects(
      () => purgeSoftDeleteEntry({ db, id: bakEntry.id, backupFolders: [backupLink], auditLogger }),
      (err) => err.statusCode === 400 && /disconnected/i.test(err.message),
    );
    await rm(backupReal, { recursive: true, force: true });
    await rename(backupUnplugged, backupReal);

    const restoredPcFirst = await restoreSoftDeleteEntry({ db, id: pcSoftDeleteId, auditLogger });
    assert.equal(restoredPcFirst.scope, 'source');
    const restoredBakSecond = await restoreSoftDeleteEntry({
      db,
      id: bakEntry.id,
      backupFolders: [backupLink],
      auditLogger,
    });
    assert.equal(restoredBakSecond.scope, 'backup');
    assert.equal(await pathExists(bakDupLink), true);
    const allIntents = db.listMirrorDeletions({ status: 'all' });
    assert.equal(allIntents.length, 1);
    assert.equal(allIntents[0].status, 'cancelled');
    assert.equal(db.dismissMirrorDeletions([]), 0);
    assert.equal(db.getHashCountsByScopeAndHashes('source', []).size, 0);

    const originalGetFilesByScope = db.getFilesByScope.bind(db);
    db.getFilesByScope = () => {
      throw new Error('classifyMirrorDeletions must not scan full scope table');
    };
    try {
      const zeroPendingCounts = getActionableMirrorCount({ db, sourceFolders: [pcRoot] });
      assert.equal(zeroPendingCounts.actionableCount, 0);
      assert.equal(zeroPendingCounts.hasIndexedBackup, true);
      const zeroPendingReport = await buildBackupMirrorReport({
        db,
        sourceFolders: [pcRoot],
        backupFolders: [backupLink],
      });
      assert.equal(zeroPendingReport.summary.pendingIntentsCount, 0);
      assert.equal(zeroPendingReport.summary.hasIndexedBackup, true);
    } finally {
      db.getFilesByScope = originalGetFilesByScope;
    }

    const twoCopyHash = db.getFileByPath('backup', bakKeepLink).sha256;
    await scanScope({ db, scope: 'backup', roots: [backupLink] });
    db.insertMirrorDeletion({
      id: 'exec-guard-1',
      softDeleteId: 'sd-eg-1',
      sourcePath: path.join(pcRoot, 'Dup', 'photo.jpg'),
      relativePath: 'Dup/photo.jpg',
      sha256: twoCopyHash,
      size: 23,
      createdAt: new Date().toISOString(),
    });
    db.insertMirrorDeletion({
      id: 'exec-guard-2',
      softDeleteId: 'sd-eg-2',
      sourcePath: path.join(pcRoot, 'Keep', 'photo.jpg'),
      relativePath: 'Keep/photo.jpg',
      sha256: twoCopyHash,
      size: 23,
      createdAt: new Date().toISOString(),
    });
    const lastCopyRes = await mirrorDeleteOnBackup({
      db,
      items: [
        { intentId: 'exec-guard-1', backupPath: bakDupLink, sha256: twoCopyHash },
        { intentId: 'exec-guard-2', backupPath: bakKeepLink, sha256: twoCopyHash },
      ],
      backupFolders: [backupLink],
      auditLogger,
    });
    assert.equal(lastCopyRes.deleted.length, 1);
    assert.equal(lastCopyRes.errors.length, 1);
    assert.match(lastCopyRes.errors[0].message, /last remaining.*copy/i);
    assert.equal(await pathExists(bakKeepLink), true);

    await restoreSoftDeleteEntry({ db, id: lastCopyRes.deleted[0].id, backupFolders: [backupLink] });
    await scanScope({ db, scope: 'backup', roots: [backupLink] });

    const winBakKeep = path.join(backup2, 'Keep', 'WIN.JPG');
    const winBakDup = path.join(backup2, 'Dup', 'WIN.JPG');
    const winPcKeep = path.join(pcRoot, 'Keep', 'win.jpg');
    await writeFile(winBakKeep, 'windows-case-bytes');
    await writeFile(winBakDup, 'windows-case-bytes');
    await writeFile(winPcKeep, 'windows-case-bytes');
    await scanScope({ db, scope: 'source', roots: [pcRoot] });
    await scanScope({ db, scope: 'backup', roots: [backupLink, backup2] });
    const winSha = db.getFileByPath('source', winPcKeep).sha256;

    db.insertMirrorDeletion({
      id: 'legacy-mapped-exact',
      softDeleteId: 'sd-legacy-mapped',
      sourcePath: path.join(pcRoot, 'Dup', 'win.jpg'),
      relativePath: '',
      sha256: winSha,
      size: 18,
      createdAt: new Date().toISOString(),
    });
    db.insertMirrorDeletion({
      id: 'legacy-unmapped',
      softDeleteId: 'sd-legacy-unmapped',
      sourcePath: path.join(tempRoot, 'OtherUnmappedDrive', 'win.jpg'),
      relativePath: '',
      sha256: winSha,
      size: 18,
      createdAt: new Date().toISOString(),
    });

    const multiBakDupLink = path.join(backupLink, 'Dup', 'win.jpg');
    await writeFile(multiBakDupLink, 'windows-case-bytes');
    await scanScope({ db, scope: 'backup', roots: [backupLink, backup2] });

    const multiReport = await buildBackupMirrorReport({
      db,
      sourceFolders: [pcRoot],
      backupFolders: [path.join(tempRoot, 'DisconnectedRoot'), backup2],
    });
    const mappedExact = multiReport.exactMatches.find((m) => m.intentId === 'legacy-mapped-exact');
    assert.ok(mappedExact);
    assert.equal(mappedExact.backupRoot, backup2);
    assert.equal(mappedExact.backupAvailable, true);
    const unmappedManual = multiReport.needsManualReview.find((m) => m.intentId === 'legacy-unmapped');
    assert.ok(unmappedManual);
    assert.equal(unmappedManual.reason, 'unmapped-source-folder');

    const individualExactPlan = await planBackupMirrorExecution({
      db,
      sourceFolders: [pcRoot],
      backupFolders: [backupLink, backup2],
      includeAllExact: false,
      excludedExactIntentIds: ['legacy-mapped-exact'],
      selections: [
        null,
        { intentId: '', backupPath: '' },
        { intentId: 'unknown-intent', backupPath: winBakDup },
        { intentId: 'legacy-mapped-exact', backupPath: path.join(backupLink, 'Keep', 'photo.jpg') },
        { intentId: 'legacy-mapped-exact', backupPath: mappedExact.backupPath },
        { intentId: 'legacy-mapped-exact', backupPath: mappedExact.backupPath },
      ],
    });
    assert.equal(individualExactPlan.fileCount, 1);
    assert.equal(individualExactPlan.exactCount, 1);
    assert.equal(individualExactPlan.manualCount, 0);

    const excludedExactPlan = await planBackupMirrorExecution({
      db,
      sourceFolders: [pcRoot],
      backupFolders: [backupLink, backup2],
      includeAllExact: true,
      excludedExactIntentIds: ['legacy-mapped-exact'],
    });
    assert.equal(
      excludedExactPlan.items.some((item) => item.intentId === 'legacy-mapped-exact'),
      false,
    );

    const disconnectedPlan = await planBackupMirrorExecution({
      db,
      sourceFolders: [pcRoot],
      backupFolders: [path.join(tempRoot, 'DisconnectedRoot')],
      includeAllExact: true,
      selections: [{ intentId: 'legacy-unmapped', backupPath: winBakKeep }],
    });
    assert.equal(disconnectedPlan.fileCount, 0);
    assert.ok(disconnectedPlan.unavailableSkippedCount >= 2);
    assert.ok(disconnectedPlan.warnings.some((w) => /disconnected/i.test(w)));
  } finally {
    db.close();
    await rm(tempRoot, { recursive: true, force: true });
  }
});


