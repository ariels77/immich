import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CompanionDatabase } from '../src/database.mjs';
import { buildExactDuplicateReport, compareKeepPriority, hasCopyLikeName } from '../src/duplicates.mjs';
import { scanScope } from '../src/scanner.mjs';

test('hasCopyLikeName detects common Windows duplicate filename patterns', () => {
  assert.equal(hasCopyLikeName('IMG_0001 (1).jpg'), true);
  assert.equal(hasCopyLikeName('IMG_0001 - Copy.jpg'), true);
  assert.equal(hasCopyLikeName('Copy of vacation.png'), true);
  assert.equal(hasCopyLikeName('photo_copy2.jpg'), true);
  assert.equal(hasCopyLikeName('photo [2].jpg'), true);
  assert.equal(hasCopyLikeName('IMG_0001.jpg'), false);
});

test('compareKeepPriority breaks ties by depth, mtime, path length, and lexical order', () => {
  const shallow = { path: '/a/pic.jpg', fileName: 'pic.jpg', mtimeMs: 2000 };
  const deep = { path: '/a/b/c/pic.jpg', fileName: 'pic.jpg', mtimeMs: 1000 };
  assert.ok(compareKeepPriority(shallow, deep, []) < 0);

  const older = { path: '/a/b.jpg', fileName: 'b.jpg', mtimeMs: 1000 };
  const newer = { path: '/a/a.jpg', fileName: 'a.jpg', mtimeMs: 2000 };
  assert.ok(compareKeepPriority(older, newer, []) < 0);

  const shorter = { path: '/a/x.jpg', fileName: 'x.jpg', mtimeMs: 1000 };
  const longer = { path: '/a/xxxx.jpg', fileName: 'xxxx.jpg', mtimeMs: 1000 };
  assert.ok(compareKeepPriority(shorter, longer, []) < 0);

  const lexA = { path: '/a/aa.jpg', fileName: 'aa.jpg', mtimeMs: 1000 };
  const lexB = { path: '/a/bb.jpg', fileName: 'bb.jpg', mtimeMs: 1000 };
  assert.ok(compareKeepPriority(lexA, lexB, []) < 0);
});

test('buildExactDuplicateReport applies preferred ranking and supports all filter options', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'immich-companion-dups-'));
  const myPictures = path.join(tempRoot, 'MyPictures');
  const desktopDump = path.join(tempRoot, 'DesktopDump');
  const otherFolder = path.join(tempRoot, 'OtherFolder');
  const db = new CompanionDatabase(path.join(tempRoot, 'test.sqlite'));

  try {
    await mkdir(myPictures, { recursive: true });
    await mkdir(desktopDump, { recursive: true });
    await mkdir(otherFolder, { recursive: true });

    const preferredKeep = path.join(myPictures, 'beach.jpg');
    const preferredCopy = path.join(myPictures, 'beach (1).jpg');
    const scatteredCopy = path.join(desktopDump, 'beach.jpg');
    const videoSameFolderA = path.join(otherFolder, 'clip (1).mp4');
    const videoSameFolderB = path.join(otherFolder, 'clip (2).mp4');
    const uniquePhoto = path.join(myPictures, 'unique.jpg');

    await writeFile(preferredKeep, 'same-photo-bytes-12345');
    await writeFile(preferredCopy, 'same-photo-bytes-12345');
    await writeFile(scatteredCopy, 'same-photo-bytes-12345');
    await writeFile(videoSameFolderA, 'same-video-bytes-9999999999');
    await writeFile(videoSameFolderB, 'same-video-bytes-9999999999');
    await writeFile(uniquePhoto, 'unique-photo-bytes');

    const olderTime = new Date(1_700_000_000_000);
    const newerTime = new Date(1_700_000_060_000);
    await utimes(videoSameFolderA, olderTime, olderTime);
    await utimes(videoSameFolderB, newerTime, newerTime);

    await scanScope({ db, scope: 'source', roots: [myPictures, desktopDump, otherFolder] });

    const allReport = buildExactDuplicateReport(db, [myPictures]);
    assert.equal(allReport.summary.totalGroups, 2);
    assert.equal(allReport.summary.totalExtraCopies, 3);

    const beachGroup = allReport.groups.find((g) => g.mediaType === 'image');
    assert.equal(beachGroup.suggestedKeepPath, preferredKeep);
    assert.equal(beachGroup.spansMultipleFolders, true);
    assert.equal(beachGroup.files[0].isPreferred, true);
    assert.equal(beachGroup.files[1].path, preferredCopy);
    assert.equal(beachGroup.files[2].path, scatteredCopy);

    const videoGroup = allReport.groups.find((g) => g.mediaType === 'video');
    assert.equal(videoGroup.suggestedKeepPath, videoSameFolderA);
    assert.equal(videoGroup.spansMultipleFolders, false);
    assert.equal(videoGroup.files[0].keepReason, 'Earliest/shortest path');

    const videosOnly = buildExactDuplicateReport(db, [myPictures], { mediaType: 'video' });
    assert.equal(videosOnly.groups.length, 1);
    assert.equal(videosOnly.groups[0].mediaType, 'video');

    const preferredOnly = buildExactDuplicateReport(db, [myPictures], { onlyWithPreferred: true });
    assert.equal(preferredOnly.groups.length, 1);
    assert.equal(preferredOnly.groups[0].suggestedKeepPath, preferredKeep);

    const crossFolderOnly = buildExactDuplicateReport(db, [myPictures], { onlyCrossFolder: true });
    assert.equal(crossFolderOnly.groups.length, 1);
    assert.equal(crossFolderOnly.groups[0].suggestedKeepPath, preferredKeep);

    const searchByName = buildExactDuplicateReport(db, [myPictures], { search: 'clip' });
    assert.equal(searchByName.groups.length, 1);
    assert.equal(searchByName.groups[0].mediaType, 'video');

    const searchMiss = buildExactDuplicateReport(db, [myPictures], { search: 'nonexistent' });
    assert.equal(searchMiss.groups.length, 0);
  } finally {
    db.close();
    await rm(tempRoot, { recursive: true, force: true });
  }
});
