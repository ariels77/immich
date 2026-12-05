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

test('buildExactDuplicateReport applies preferred ranking, pagination, and all filter options', async () => {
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
    const cleanNonPreferred = path.join(otherFolder, 'portrait.jpg');
    const copyNonPreferred = path.join(otherFolder, 'portrait (1).jpg');
    const zeroA = path.join(otherFolder, 'empty_a.jpg');
    const zeroB = path.join(otherFolder, 'empty_b.jpg');
    const uniquePhoto = path.join(myPictures, 'unique.jpg');

    await writeFile(preferredKeep, 'same-photo-bytes-12345');
    await writeFile(preferredCopy, 'same-photo-bytes-12345');
    await writeFile(scatteredCopy, 'same-photo-bytes-12345');
    await writeFile(videoSameFolderA, 'same-video-bytes-9999999999');
    await writeFile(videoSameFolderB, 'same-video-bytes-9999999999');
    await writeFile(cleanNonPreferred, 'portrait-bytes');
    await writeFile(copyNonPreferred, 'portrait-bytes');
    await writeFile(zeroA, '');
    await writeFile(zeroB, '');
    await writeFile(uniquePhoto, 'unique-photo-bytes');

    const olderTime = new Date(1_700_000_000_000);
    const newerTime = new Date(1_700_000_060_000);
    await utimes(videoSameFolderA, olderTime, olderTime);
    await utimes(videoSameFolderB, newerTime, newerTime);

    await scanScope({ db, scope: 'source', roots: [myPictures, desktopDump, otherFolder] });

    const allReport = buildExactDuplicateReport(db, [myPictures, desktopDump]);
    assert.equal(allReport.summary.totalGroups, 4);
    assert.equal(allReport.summary.totalExtraCopies, 5);
    assert.deepEqual(db.getExactDuplicateSummary('source'), {
      totalGroups: 4,
      totalExtraCopies: 5,
      totalReclaimableBytes: allReport.summary.totalReclaimableBytes,
    });

    const beachGroup = allReport.groups.find((g) => g.suggestedKeepPath === preferredKeep);
    assert.equal(beachGroup.spansMultipleFolders, true);
    assert.equal(beachGroup.files[0].isPreferred, true);
    assert.equal(beachGroup.files[0].preferredRank, 1);
    assert.equal(beachGroup.files[1].path, preferredCopy);
    assert.equal(beachGroup.files[2].path, scatteredCopy);
    assert.equal(beachGroup.files[2].preferredRank, 2);

    const videoGroup = allReport.groups.find((g) => g.mediaType === 'video');
    assert.equal(videoGroup.suggestedKeepPath, videoSameFolderA);
    assert.equal(videoGroup.spansMultipleFolders, false);
    assert.equal(videoGroup.files[0].keepReason, 'Earliest/shortest path');

    const portraitGroup = allReport.groups.find((g) => g.suggestedKeepPath === cleanNonPreferred);
    assert.equal(portraitGroup.files[0].keepReason, 'Clean filename & earliest/shortest path');

    const page1 = buildExactDuplicateReport(db, [myPictures], { limit: 2, offset: 0 });
    assert.equal(page1.groups.length, 2);
    assert.equal(page1.summary.hasMore, true);
    const page2 = buildExactDuplicateReport(db, [myPictures], { limit: 2, offset: 2 });
    assert.equal(page2.groups.length, 2);
    assert.equal(page2.summary.hasMore, false);

    const videosOnly = buildExactDuplicateReport(db, [myPictures], { mediaType: 'video' });
    assert.equal(videosOnly.groups.length, 1);

    const preferredOnly = buildExactDuplicateReport(db, [myPictures], { onlyWithPreferred: true });
    assert.equal(preferredOnly.groups.length, 1);
    assert.equal(preferredOnly.groups[0].suggestedKeepPath, preferredKeep);

    const crossFolderOnly = buildExactDuplicateReport(db, [myPictures], { onlyCrossFolder: true });
    assert.equal(crossFolderOnly.groups.length, 1);

    const searchByHash = buildExactDuplicateReport(db, [myPictures], { search: videoGroup.sha256.slice(0, 10) });
    assert.equal(searchByHash.groups.length, 1);
    assert.equal(searchByHash.groups[0].mediaType, 'video');

    const searchMiss = buildExactDuplicateReport(db, [myPictures], { search: 'nonexistent' });
    assert.equal(searchMiss.groups.length, 0);
  } finally {
    db.close();
    await rm(tempRoot, { recursive: true, force: true });
  }
});
