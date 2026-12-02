import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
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
    assert.equal(second.unavailableRoots.length, 1);
    assert.equal(db.getFilesByScope('backup').length, 1);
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
