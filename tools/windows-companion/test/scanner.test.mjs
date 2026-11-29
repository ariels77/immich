import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CompanionDatabase } from '../src/database.mjs';
import { classifyMediaType, getMimeType, isBrowserPreviewable } from '../src/media.mjs';
import { checkRootAvailability, scanScope } from '../src/scanner.mjs';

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

test('scanScope honors AbortSignal cancellation without pruning previously indexed files', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'immich-companion-abort-'));
  const photosDir = path.join(tempRoot, 'Photos');
  const db = new CompanionDatabase(path.join(tempRoot, 'test.sqlite'));

  try {
    await mkdir(photosDir, { recursive: true });
    await writeFile(path.join(photosDir, 'one.jpg'), 'one-bytes');
    await writeFile(path.join(photosDir, 'two.jpg'), 'two-bytes');

    await scanScope({ db, scope: 'source', roots: [photosDir] });
    assert.equal(db.getFilesByScope('source').length, 2);

    const controller = new AbortController();
    controller.abort();

    const cancelled = await scanScope({
      db,
      scope: 'source',
      roots: [photosDir],
      signal: controller.signal,
    });

    assert.equal(cancelled.status, 'cancelled');
    assert.equal(cancelled.removedFiles, 0);
    assert.equal(db.getFilesByScope('source').length, 2);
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
