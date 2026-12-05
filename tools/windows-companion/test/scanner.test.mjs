import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { CompanionDatabase } from '../src/database.mjs';
import { classifyMediaType, getMimeType, isBrowserPreviewable } from '../src/media.mjs';
import { checkRootAvailability, hashFileSha256, scanScope } from '../src/scanner.mjs';

test('scanScope indexes media incrementally, reuses unchanged hashes, and prunes removed files', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'immich-companion-scan-'));
  const photosDir = path.join(tempRoot, 'MyPictures');
  const nestedDir = path.join(photosDir, '2024', 'Trip');
  const quarantineDir = path.join(photosDir, 'quarantine');
  const ignoredDir = path.join(photosDir, 'CustomCache');
  const db = new CompanionDatabase(path.join(tempRoot, 'test.sqlite'));

  try {
    await mkdir(nestedDir, { recursive: true });
    await mkdir(quarantineDir, { recursive: true });
    await mkdir(ignoredDir, { recursive: true });

    const imgA = path.join(photosDir, 'a.jpg');
    const vidB = path.join(nestedDir, 'b.mp4');
    const txtIgnored = path.join(photosDir, 'notes.txt');
    const quarantinedFile = path.join(quarantineDir, 'deleted.jpg');
    const customIgnoredFile = path.join(ignoredDir, 'cached.jpg');
    const symlinkPath = path.join(photosDir, 'link_to_a.jpg');

    await writeFile(imgA, 'photo-a-bytes');
    await writeFile(vidB, 'video-b-bytes');
    await writeFile(txtIgnored, 'ignored-text');
    await writeFile(quarantinedFile, 'should-not-index');
    await writeFile(customIgnoredFile, 'custom-ignored');
    await symlink(imgA, symlinkPath);

    const progressEvents = [];
    const first = await scanScope({
      db,
      scope: 'source',
      roots: [photosDir, nestedDir],
      excludeDirNames: ['CustomCache'],
      quarantineDir,
      onProgress: (event) => progressEvents.push(event),
    });

    assert.equal(first.status, 'completed');
    assert.equal(first.totalFiles, 2);
    assert.equal(first.hashedFiles, 2);
    assert.equal(first.reusedFiles, 0);
    assert.ok(progressEvents.some((e) => e.phase === 'completed'));

    const second = await scanScope({
      db,
      scope: 'source',
      roots: [photosDir],
      excludeDirNames: ['CustomCache'],
      quarantineDir,
    });

    assert.equal(second.totalFiles, 2);
    assert.equal(second.hashedFiles, 0);
    assert.equal(second.reusedFiles, 2);

    await writeFile(imgA, 'photo-a-bytes-modified-content');
    await unlink(vidB);

    const third = await scanScope({
      db,
      scope: 'source',
      roots: [photosDir],
      excludeDirNames: ['CustomCache'],
      quarantineDir,
    });

    assert.equal(third.totalFiles, 1);
    assert.equal(third.hashedFiles, 1);
    assert.equal(third.removedFiles, 1);

    const emptyScan = await scanScope({
      db,
      scope: 'source',
      roots: [],
    });
    assert.equal(emptyScan.removedFiles, 1);
    assert.equal(db.getFilesByScope('source').length, 0);
  } finally {
    db.close();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('scanScope preserves cached backup entries when an external drive root is disconnected', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'immich-companion-offline-'));
  const backupDir = path.join(tempRoot, 'ExternalBackup');
  const fileAsRoot = path.join(tempRoot, 'not-a-dir.jpg');
  const db = new CompanionDatabase(path.join(tempRoot, 'test.sqlite'));

  try {
    await mkdir(backupDir, { recursive: true });
    await writeFile(path.join(backupDir, 'keep.jpg'), 'backup-image-bytes');
    await writeFile(fileAsRoot, 'regular-file');

    const rootCheck = await checkRootAvailability([backupDir, fileAsRoot, path.join(tempRoot, 'missing')]);
    assert.equal(rootCheck[0].available, true);
    assert.equal(rootCheck[1].available, false);
    assert.equal(rootCheck[1].reason, 'Not a directory');
    assert.equal(rootCheck[2].available, false);

    const first = await scanScope({ db, scope: 'backup', roots: [backupDir] });
    assert.equal(first.totalFiles, 1);

    await rm(backupDir, { recursive: true, force: true });

    const second = await scanScope({ db, scope: 'backup', roots: [backupDir] });
    assert.equal(second.status, 'unavailable');
    assert.equal(second.unavailableRoots.length, 1);
    assert.equal(db.getFilesByScope('backup').length, 1);
    const resumable = db.getResumableScanSummary(['backup']);
    assert.ok(resumable);
    assert.equal(resumable.status, 'unavailable');
    assert.equal(resumable.scope, 'backup');
  } finally {
    db.close();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('scanScope honors pre-aborted and mid-scan AbortSignal without pruning or losing concurrent writes', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'immich-companion-abort-'));
  const photosDir = path.join(tempRoot, 'Photos');
  const db = new CompanionDatabase(path.join(tempRoot, 'test.sqlite'));

  try {
    await mkdir(photosDir, { recursive: true });
    for (let i = 0; i < 30; i += 1) {
      await writeFile(path.join(photosDir, `img_${String(i).padStart(3, '0')}.jpg`), `bytes-${i}`);
    }

    await scanScope({ db, scope: 'source', roots: [photosDir] });
    assert.equal(db.getFilesByScope('source').length, 30);

    const preAborted = new AbortController();
    preAborted.abort();
    const cancelledPre = await scanScope({
      db,
      scope: 'source',
      roots: [],
      signal: preAborted.signal,
    });
    assert.equal(cancelledPre.status, 'cancelled');
    assert.equal(cancelledPre.removedFiles, 0);
    assert.equal(db.getFilesByScope('source').length, 30);

    await assert.rejects(
      () => hashFileSha256(path.join(photosDir, 'img_000.jpg'), preAborted.signal),
      (err) => err?.name === 'AbortError',
    );

    const midController = new AbortController();
    let abortedMid = false;
    const cancelledMid = await scanScope({
      db,
      scope: 'source',
      roots: [photosDir],
      signal: midController.signal,
      onProgress: (progress) => {
        if (progress.totalFiles >= 25 && !abortedMid) {
          abortedMid = true;
          midController.abort();
        }
      },
    });
    assert.equal(cancelledMid.status, 'cancelled');
    assert.equal(abortedMid, true);
    assert.equal(db.getFilesByScope('source').length, 30);
  } finally {
    db.close();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('scanScope flushes >200 batch commits, records read errors, and isolates concurrent DB mutations', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'immich-companion-batch-'));
  const photosDir = path.join(tempRoot, 'ManyPhotos');
  const blockedDir = path.join(photosDir, 'NoAccess');
  const db = new CompanionDatabase(path.join(tempRoot, 'test.sqlite'));

  try {
    await mkdir(blockedDir, { recursive: true });
    for (let i = 0; i < 205; i += 1) {
      await writeFile(path.join(photosDir, `photo_${String(i).padStart(3, '0')}.jpg`), `content-${i}`);
    }

    const canTestChmod = process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0;
    if (canTestChmod) {
      await chmod(blockedDir, 0o000);
    }

    let concurrentWriteDone = false;
    const result = await scanScope({
      db,
      scope: 'source',
      roots: [photosDir],
      onProgress: (progress) => {
        if (!concurrentWriteDone && progress.totalFiles >= 25) {
          concurrentWriteDone = true;
          db.insertSoftDelete({
            id: 'concurrent-entry',
            batchId: 'batch-concurrent',
            originalPath: path.join(photosDir, 'concurrent.jpg'),
            quarantinePath: null,
            sha256: 'abc',
            size: 10,
            mode: 'quarantine',
            reason: 'concurrent-check',
            deletedAt: new Date().toISOString(),
          });
        }
      },
    });

    assert.equal(result.status, 'completed');
    assert.equal(result.totalFiles, 205);
    assert.equal(db.getFilesByScope('source').length, 205);
    assert.ok(db.getSoftDeleteById('concurrent-entry'));
    if (canTestChmod) {
      assert.ok(result.errors.length >= 1);
      const latest = db.getLatestScans(1)[0];
      assert.ok(latest.errorCount >= 1);
      assert.ok(latest.errors.length >= 1);
    }

    assert.throws(() => {
      db.runInTransaction(() => {
        db.insertSoftDelete({
          id: 'rollback-entry',
          batchId: 'batch-rb',
          originalPath: '/tmp/rb.jpg',
          quarantinePath: null,
          sha256: 'rb',
          size: 5,
          mode: 'quarantine',
          reason: 'rollback-test',
          deletedAt: new Date().toISOString(),
        });
        throw new Error('force-rollback');
      });
    }, /force-rollback/);
    assert.equal(db.getSoftDeleteById('rollback-entry'), undefined);
  } finally {
    await chmod(blockedDir, 0o755).catch(() => {});
    db.close();
    db.close();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('scanScope reports two-phase byte progress, flushes mid-scan hashes on cancel for 100% cache reuse on resume, and recovers interrupted scans', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'immich-companion-resume-'));
  const photosDir = path.join(tempRoot, 'Photos');
  const dbPath = path.join(tempRoot, 'test.sqlite');
  let db = new CompanionDatabase(dbPath);

  try {
    await mkdir(photosDir, { recursive: true });
    const largeChunkPayload = Buffer.alloc(320 * 1024, 0x41);
    await writeFile(path.join(photosDir, 'img_000.jpg'), largeChunkPayload);
    for (let i = 1; i < 60; i += 1) {
      await writeFile(path.join(photosDir, `img_${String(i).padStart(3, '0')}.jpg`), `unique-photo-bytes-${i}`);
    }

    let streamedBytes = 0;
    const directHash = await hashFileSha256(path.join(photosDir, 'img_000.jpg'), null, (len) => {
      streamedBytes += len;
    });
    assert.equal(directHash.length, 64);
    assert.equal(streamedBytes, largeChunkPayload.length);

    const phasesSeen = new Set();
    const abortCtrl = new AbortController();
    let abortedAt = 0;
    const firstCancelled = await scanScope({
      db,
      scope: 'source',
      roots: [photosDir],
      signal: abortCtrl.signal,
      onProgress: (progress) => {
        phasesSeen.add(progress.phase);
        assert.ok(progress.lastUpdatedAt);
        if (progress.phase === 'discovering') {
          assert.equal(progress.percent, null);
        }
        if (progress.phase === 'scanning' && progress.hashedFiles >= 25 && abortedAt === 0) {
          abortedAt = progress.hashedFiles;
          assert.ok(typeof progress.percent === 'number' && progress.percent > 0 && progress.percent <= 100);
          assert.equal(progress.discoveredFiles, 60);
          abortCtrl.abort();
        }
      },
    });

    assert.ok(phasesSeen.has('discovering'));
    assert.ok(phasesSeen.has('scanning'));
    assert.ok(phasesSeen.has('cancelled'));
    assert.equal(firstCancelled.status, 'cancelled');
    assert.equal(firstCancelled.discoveredFiles, 60);
    assert.ok(firstCancelled.hashedFiles >= 25 && firstCancelled.hashedFiles < 60);
    assert.equal(db.getFilesByScope('source').length, firstCancelled.hashedFiles);

    const resumableAfterCancel = db.getResumableScanSummary(['source', 'backup']);
    assert.ok(resumableAfterCancel);
    assert.equal(resumableAfterCancel.scope, 'source');
    assert.equal(resumableAfterCancel.status, 'cancelled');
    assert.equal(resumableAfterCancel.indexedSoFar, firstCancelled.hashedFiles);
    assert.equal(resumableAfterCancel.discoveredFiles, 60);

    const resumedPhases = new Set();
    const resumed = await scanScope({
      db,
      scope: 'source',
      roots: [photosDir],
      onProgress: (progress) => {
        resumedPhases.add(progress.phase);
      },
    });

    assert.equal(resumed.status, 'completed');
    assert.equal(resumed.discoveredFiles, 60);
    assert.equal(resumed.totalFiles, 60);
    assert.equal(resumed.reusedFiles, firstCancelled.hashedFiles);
    assert.equal(resumed.hashedFiles, 60 - firstCancelled.hashedFiles);
    assert.ok(resumedPhases.has('finalizing'));
    assert.ok(resumedPhases.has('completed'));
    assert.equal(db.getResumableScanSummary(['source', 'backup']), null);

    db.insertScanRecord({
      id: 'crashed-scan-1',
      scope: 'source',
      roots: [photosDir],
      startedAt: new Date().toISOString(),
      discoveredFiles: 60,
      totalFiles: 18,
      hashedFiles: 18,
      status: 'running',
    });
    const marked = db.markInterruptedScans();
    assert.equal(marked, 1);
    const resumableAfterCrash = db.getResumableScanSummary(['source', 'backup']);
    assert.equal(resumableAfterCrash.status, 'interrupted');
    assert.equal(resumableAfterCrash.indexedSoFar, 18);
  } finally {
    db.close();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('media classification handles custom extension sets, unknown extensions, and MIME lookup', () => {
  const custom = new Set(['.jpg', '.mp4']);
  assert.equal(classifyMediaType('photo.JPG', custom), 'image');
  assert.equal(classifyMediaType('clip.mp4', custom), 'video');
  assert.equal(classifyMediaType('image.png', custom), null);
  assert.equal(classifyMediaType('README', null), null);
  assert.equal(getMimeType('archive.cr2'), 'application/octet-stream');
  assert.equal(getMimeType('photo.webp'), 'image/webp');
  assert.equal(isBrowserPreviewable('video.mp4'), true);
  assert.equal(isBrowserPreviewable('raw.dng'), false);
});

test('CompanionDatabase migrates legacy scan_history table without progress columns and preserves rows', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'immich-companion-migrate-'));
  const dbPath = path.join(tempRoot, 'legacy.sqlite');
  let raw = null;
  let db = null;

  try {
    raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE scan_history (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        roots_json TEXT NOT NULL,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        total_files INTEGER NOT NULL DEFAULT 0,
        hashed_files INTEGER NOT NULL DEFAULT 0,
        reused_files INTEGER NOT NULL DEFAULT 0,
        removed_files INTEGER NOT NULL DEFAULT 0,
        error_count INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL
      );
    `);
    raw
      .prepare(
        `INSERT INTO scan_history (id, scope, roots_json, started_at, finished_at, total_files, hashed_files, reused_files, removed_files, error_count, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run('legacy-scan-1', 'source', '["C:\\\\Photos"]', '2025-01-01T00:00:00.000Z', '2025-01-01T00:01:00.000Z', 42, 42, 0, 0, 0, 'completed');
    raw.close();
    raw = null;

    db = new CompanionDatabase(dbPath);
    const cols = db.db
      .prepare('PRAGMA table_info(scan_history)')
      .all()
      .map((col) => col.name);
    for (const expected of ['errors_json', 'discovered_files', 'processed_bytes', 'total_bytes', 'requested_scope']) {
      assert.ok(cols.includes(expected), `Expected migrated column ${expected}`);
    }

    const scans = db.getLatestScans(5);
    assert.equal(scans.length, 1);
    assert.equal(scans[0].id, 'legacy-scan-1');
    assert.equal(scans[0].totalFiles, 42);
    assert.deepEqual(scans[0].errors, []);
    assert.equal(scans[0].discoveredFiles, 0);
    assert.equal(scans[0].requestedScope, 'source');

    db.insertScanRecord({
      id: 'migrated-running-scan',
      scope: 'source',
      roots: ['C:\\Photos'],
      startedAt: '2025-01-02T00:00:00.000Z',
      status: 'running',
    });
    db.updateScanProgress({
      id: 'migrated-running-scan',
      discoveredFiles: 42,
      totalFiles: 20,
      hashedFiles: 20,
      reusedFiles: 0,
      removedFiles: 0,
      processedBytes: 1024,
      totalBytes: 2048,
      errorCount: 0,
    });
    const updated = db.getLatestScanByScope('source');
    assert.equal(updated.id, 'migrated-running-scan');
    assert.equal(updated.discoveredFiles, 42);
    assert.equal(updated.processedBytes, 1024);
  } finally {
    if (raw) {
      raw.close();
    }
    if (db) {
      db.close();
    }
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('scanScope persists 50-file mid-scan checkpoints, handles mid-stream abort, callback errors, 0-byte files, unreadable files, failed scans, and Scan All resume intent', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'immich-companion-edges-'));
  const photosDir = path.join(tempRoot, 'Photos');
  const zeroDir = path.join(tempRoot, 'ZeroByte');
  const db = new CompanionDatabase(path.join(tempRoot, 'test.sqlite'));
  const unreadableFile = path.join(photosDir, 'unreadable.jpg');

  try {
    await mkdir(photosDir, { recursive: true });
    await mkdir(zeroDir, { recursive: true });

    const bigFile = path.join(photosDir, 'big_stream.jpg');
    await writeFile(bigFile, Buffer.alloc(512 * 1024, 0x5a));
    for (let i = 0; i < 80; i += 1) {
      await writeFile(path.join(photosDir, `item_${String(i).padStart(3, '0')}.jpg`), `payload-${i}`);
    }

    const midStreamAbort = new AbortController();
    await assert.rejects(
      () =>
        hashFileSha256(bigFile, midStreamAbort.signal, () => {
          midStreamAbort.abort();
        }),
      (err) => err?.name === 'AbortError',
    );

    await assert.rejects(
      () =>
        hashFileSha256(bigFile, null, () => {
          throw new Error('boom-callback');
        }),
      /boom-callback/,
    );

    const discoverAbort = new AbortController();
    const discoverCancelled = await scanScope({
      db,
      scope: 'source',
      roots: [photosDir],
      signal: discoverAbort.signal,
      onProgress: (progress) => {
        if (progress.phase === 'discovering' && !discoverAbort.signal.aborted) {
          discoverAbort.abort();
        }
      },
    });
    assert.equal(discoverCancelled.status, 'cancelled');
    assert.equal(discoverCancelled.hashedFiles, 0);

    const canTestChmod = process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0;
    if (canTestChmod) {
      await writeFile(unreadableFile, 'secret-unreadable');
      await chmod(unreadableFile, 0o000);
    }

    let checkpointVerifiedMidScan = false;
    const checkpointResult = await scanScope({
      db,
      scope: 'source',
      roots: [photosDir],
      onProgress: (progress) => {
        if (progress.phase === 'scanning' && progress.hashedFiles >= 50 && !checkpointVerifiedMidScan) {
          const persistedCount = db.getFilesByScope('source').length;
          const activeRow = db.getLatestScanByScope('source');
          assert.ok(persistedCount >= 50, `Expected >=50 mid-scan persisted rows, got ${persistedCount}`);
          assert.equal(activeRow.status, 'running');
          assert.ok(activeRow.hashedFiles >= 50);
          checkpointVerifiedMidScan = true;
        }
      },
    });
    assert.equal(checkpointVerifiedMidScan, true);
    assert.equal(checkpointResult.status, 'completed');
    if (canTestChmod) {
      assert.ok(checkpointResult.errors.some((e) => e.path === unreadableFile));
      await chmod(unreadableFile, 0o644);
    }

    await writeFile(path.join(zeroDir, 'empty_1.jpg'), Buffer.alloc(0));
    await writeFile(path.join(zeroDir, 'empty_2.jpg'), Buffer.alloc(0));
    const zeroEvents = [];
    const zeroResult = await scanScope({
      db,
      scope: 'backup',
      roots: [zeroDir],
      onProgress: (p) => zeroEvents.push(p),
    });
    assert.equal(zeroResult.status, 'completed');
    assert.equal(zeroResult.totalFiles, 2);
    assert.ok(zeroEvents.some((e) => e.phase === 'scanning' && typeof e.percent === 'number'));
    assert.ok(zeroEvents.some((e) => e.phase === 'completed' && e.percent === 100));

    const sameTimestamp = new Date().toISOString();
    db.insertScanRecord({
      id: 'same-ms-backup-completed',
      scope: 'backup',
      requestedScope: 'backup',
      roots: [zeroDir],
      startedAt: sameTimestamp,
      finishedAt: sameTimestamp,
      discoveredFiles: 2,
      totalFiles: 2,
      hashedFiles: 0,
      reusedFiles: 2,
      status: 'completed',
    });
    db.insertScanRecord({
      id: 'same-ms-source-all-cancelled',
      scope: 'source',
      requestedScope: 'all',
      roots: [photosDir],
      startedAt: sameTimestamp,
      finishedAt: sameTimestamp,
      discoveredFiles: 80,
      totalFiles: 10,
      hashedFiles: 10,
      status: 'cancelled',
    });
    const resumableSameMs = db.getResumableScanSummary(['source', 'backup']);
    assert.ok(resumableSameMs);
    assert.equal(resumableSameMs.scope, 'all');
    assert.deepEqual(resumableSameMs.scopes, ['source', 'backup']);

    const cancelAllCtrl = new AbortController();
    cancelAllCtrl.abort();
    const cancelledAllSource = await scanScope({
      db,
      scope: 'source',
      requestedScope: 'all',
      roots: [photosDir],
      signal: cancelAllCtrl.signal,
    });
    assert.equal(cancelledAllSource.status, 'cancelled');
    const resumableAll = db.getResumableScanSummary(['source', 'backup']);
    assert.ok(resumableAll);
    assert.equal(resumableAll.scope, 'all');
    assert.deepEqual(resumableAll.scopes, ['source', 'backup']);
    const resumableSourceOnly = db.getResumableScanSummary(['source']);
    assert.equal(resumableSourceOnly.scope, 'source');
    assert.deepEqual(resumableSourceOnly.scopes, ['source']);

    const originalUpdate = db.updateScanProgress.bind(db);
    db.updateScanProgress = () => {
      throw new Error('simulated-db-write-failure');
    };
    try {
      await assert.rejects(
        () => scanScope({ db, scope: 'source', roots: [photosDir] }),
        /simulated-db-write-failure/,
      );
    } finally {
      db.updateScanProgress = originalUpdate;
    }
    const failedResumable = db.getResumableScanSummary(['source']);
    assert.ok(failedResumable);
    assert.equal(failedResumable.status, 'failed');
  } finally {
    await chmod(unreadableFile, 0o644).catch(() => {});
    db.close();
    await rm(tempRoot, { recursive: true, force: true });
  }
});
