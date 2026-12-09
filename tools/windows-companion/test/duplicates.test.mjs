import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { CompanionDatabase } from '../src/database.mjs';
import {
  buildDuplicateFoldersReport,
  buildExactDuplicateReport,
  compareKeepPriority,
  hasCopyLikeName,
  planBulkDuplicateSoftDelete,
} from '../src/duplicates.mjs';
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

test('buildExactDuplicateReport paginates large datasets in SQL, escapes LIKE wildcards, handles Unicode search, and respects folder boundaries', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'immich-companion-dups-scale-'));
  const db = new CompanionDatabase(path.join(tempRoot, 'scale.sqlite'));
  const prefDir = path.join(tempRoot, 'Pictures');
  const siblingPrefDir = path.join(tempRoot, 'PicturesExtra');
  const otherDir = path.join(tempRoot, 'Downloads');

  try {
    db.runInTransaction(() => {
      for (let i = 0; i < 600; i += 1) {
        const sha = String(i).padStart(64, 'b');
        const size = 10_000 + i * 100;
        const isVideo = i % 10 === 0;
        const ext = isVideo ? '.mp4' : '.jpg';
        const mediaType = isVideo ? 'video' : 'image';
        const dirA = i % 3 === 0 ? prefDir : i % 3 === 1 ? siblingPrefDir : otherDir;
        const dirB = i % 2 === 0 ? otherDir : dirA;
        const nameA = i === 5 ? '50%_discount_pic.jpg' : i === 6 ? 'Café_Trip.jpg' : `photo_${i}${ext}`;
        const nameB = i === 5 ? '50%_discount_pic (1).jpg' : i === 6 ? 'Café_Trip (1).jpg' : `photo_${i} (1)${ext}`;
        db.upsertFile({
          path: path.join(dirA, nameA),
          scope: 'source',
          rootPath: dirA,
          relativePath: nameA,
          fileName: nameA,
          ext,
          mediaType,
          size,
          mtimeMs: 1_700_000_000_000 + i,
          birthtimeMs: 1_700_000_000_000 + i,
          sha256: sha,
          scanId: 'scale-scan',
          updatedAt: '2026-01-01T00:00:00.000Z',
        });
        db.upsertFile({
          path: path.join(dirB, nameB),
          scope: 'source',
          rootPath: dirB,
          relativePath: nameB,
          fileName: nameB,
          ext,
          mediaType,
          size,
          mtimeMs: 1_700_000_000_001 + i,
          birthtimeMs: 1_700_000_000_001 + i,
          sha256: sha,
          scanId: 'scale-scan',
          updatedAt: '2026-01-01T00:00:00.000Z',
        });
      }
    });

    const expectedTotalReclaimable = (600 * (10_000 + 69_900)) / 2;

    const page1 = buildExactDuplicateReport(db, [prefDir], { limit: 50, offset: 0 });
    assert.equal(page1.summary.totalGroups, 600);
    assert.equal(page1.summary.filteredGroups, 600);
    assert.equal(page1.summary.totalExtraCopies, 600);
    assert.equal(page1.summary.filteredExtraCopies, 600);
    assert.equal(page1.summary.totalReclaimableBytes, expectedTotalReclaimable);
    assert.equal(page1.summary.filteredReclaimableBytes, expectedTotalReclaimable);
    assert.equal(page1.groups.length, 50);
    assert.equal(page1.summary.hasMore, true);
    assert.equal('pathKey' in page1.groups[0].files[0], false);
    assert.equal('dirKey' in page1.groups[0].files[0], false);

    const allInOnePage = buildExactDuplicateReport(db, [prefDir], { limit: 600, offset: 0 });
    assert.equal(allInOnePage.groups.length, 600);
    assert.equal(allInOnePage.summary.hasMore, false);
    assert.equal(new Set(allInOnePage.groups.map((g) => g.sha256)).size, 600);

    const page2 = buildExactDuplicateReport(db, [prefDir], { limit: 50, offset: 50 });
    assert.equal(page2.groups.length, 50);
    const p1Set = new Set(page1.groups.map((g) => g.sha256));
    assert.equal(
      page2.groups.some((g) => p1Set.has(g.sha256)),
      false,
    );
    assert.ok(page1.groups[49].reclaimableBytes >= page2.groups[0].reclaimableBytes);

    const pastEnd = buildExactDuplicateReport(db, [prefDir], { limit: 50, offset: 1000 });
    assert.equal(pastEnd.groups.length, 0);
    assert.equal(pastEnd.summary.totalGroups, 600);
    assert.equal(pastEnd.summary.filteredGroups, 600);
    assert.equal(pastEnd.summary.filteredExtraCopies, 600);
    assert.equal(pastEnd.summary.filteredReclaimableBytes, expectedTotalReclaimable);
    assert.equal(pastEnd.summary.hasMore, false);

    const zeroLimit = buildExactDuplicateReport(db, [prefDir], { limit: 0, offset: 0 });
    assert.equal(zeroLimit.groups.length, 0);
    assert.equal(zeroLimit.summary.totalGroups, 600);
    assert.equal(zeroLimit.summary.filteredGroups, 600);
    assert.equal(zeroLimit.summary.filteredReclaimableBytes, expectedTotalReclaimable);
    assert.equal(zeroLimit.summary.hasMore, false);

    const preferredOnly = buildExactDuplicateReport(db, [prefDir], { onlyWithPreferred: true, limit: 500, offset: 0 });
    assert.equal(preferredOnly.summary.totalGroups, 600);
    assert.equal(preferredOnly.summary.filteredGroups, 200);
    assert.equal(preferredOnly.summary.filteredExtraCopies, 200);
    assert.equal(preferredOnly.groups.length, 200);
    assert.ok(preferredOnly.groups.every((g) => g.hasPreferred));

    const emptyPrefOnly = buildExactDuplicateReport(db, [], { onlyWithPreferred: true });
    assert.equal(emptyPrefOnly.summary.totalGroups, 600);
    assert.equal(emptyPrefOnly.summary.filteredGroups, 0);
    assert.equal(emptyPrefOnly.summary.filteredExtraCopies, 0);
    assert.equal(emptyPrefOnly.summary.filteredReclaimableBytes, 0);
    assert.equal(emptyPrefOnly.groups.length, 0);

    const directEmptyPref = db.queryExactDuplicatePage('source', { onlyWithPreferred: true, preferredPrefixes: [] });
    assert.equal(directEmptyPref.filteredGroups, 0);
    assert.deepEqual(directEmptyPref.pageHashes, []);

    const invalidType = buildExactDuplicateReport(db, [prefDir], { mediaType: 'audio' });
    assert.equal(invalidType.summary.totalGroups, 600);
    assert.equal(invalidType.summary.filteredGroups, 0);
    assert.equal(invalidType.groups.length, 0);

    const combined = buildExactDuplicateReport(db, [prefDir], {
      mediaType: 'video',
      onlyWithPreferred: true,
      onlyCrossFolder: true,
      limit: 50,
      offset: 0,
    });
    assert.ok(combined.summary.filteredGroups > 0);
    assert.ok(combined.groups.every((g) => g.mediaType === 'video' && g.hasPreferred && g.spansMultipleFolders));

    const wildcardSearch = buildExactDuplicateReport(db, [prefDir], { search: '50%_' });
    assert.equal(wildcardSearch.summary.filteredGroups, 1);
    assert.equal(wildcardSearch.groups[0].files[0].fileName, '50%_discount_pic.jpg');

    const unicodeSearch = buildExactDuplicateReport(db, [prefDir], { search: 'café' });
    assert.equal(unicodeSearch.summary.filteredGroups, 1);
    assert.equal(unicodeSearch.groups[0].files[0].fileName, 'Café_Trip.jpg');
  } finally {
    db.close();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('SQL and JS fallback handle emoji preferred folders, Turkish Unicode dir_key, backslash LIKE escaping, mixed media types, >100 preferred folders, and legacy schema migration', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'immich-companion-dup-edge-'));
  const dbPath = path.join(tempRoot, 'legacy.sqlite');
  const emojiPref = path.join(tempRoot, '🏖Photos');
  const emojiSibling = path.join(tempRoot, '🏖PhotosExtra');
  const secondPref = path.join(tempRoot, 'Family');
  const otherDir = path.join(tempRoot, 'Unsorted');
  let db;

  try {
    const { DatabaseSync } = await import('node:sqlite');
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE indexed_files (
        scope TEXT NOT NULL,
        path_key TEXT NOT NULL,
        path TEXT NOT NULL,
        root_key TEXT NOT NULL,
        root_path TEXT NOT NULL,
        relative_path TEXT NOT NULL,
        file_name TEXT NOT NULL,
        ext TEXT NOT NULL,
        media_type TEXT NOT NULL,
        size INTEGER NOT NULL,
        mtime_ms INTEGER NOT NULL,
        birthtime_ms INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        last_seen_scan_id TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (scope, path_key)
      );
      CREATE INDEX idx_indexed_files_scope_sha256 ON indexed_files (scope, sha256);
    `);
    const legacyFileA = path.join(emojiPref, 'İstanbul_legacy.jpg');
    const legacyFileB = path.join(emojiPref, 'copy_legacy.jpg');
    const insertLegacy = raw.prepare(
      `INSERT INTO indexed_files (
        scope, path_key, path, root_key, root_path, relative_path, file_name, ext, media_type,
        size, mtime_ms, birthtime_ms, sha256, last_seen_scan_id, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insertLegacy.run(
      'source',
      legacyFileA,
      legacyFileA,
      emojiPref,
      emojiPref,
      'İstanbul_legacy.jpg',
      'İstanbul_legacy.jpg',
      '.jpg',
      'image',
      4000,
      1000,
      1000,
      'e'.repeat(64),
      'legacy-scan',
      '2026-01-01T00:00:00.000Z',
    );
    insertLegacy.run(
      'source',
      legacyFileB,
      legacyFileB,
      emojiPref,
      emojiPref,
      'copy_legacy.jpg',
      'copy_legacy.jpg',
      '.jpg',
      'image',
      4000,
      1001,
      1001,
      'e'.repeat(64),
      'legacy-scan',
      '2026-01-01T00:00:00.000Z',
    );
    raw.close();

    db = new CompanionDatabase(dbPath);

    const indexes = db.db.prepare("PRAGMA index_list('indexed_files')").all().map((row) => row.name);
    assert.equal(indexes.includes('idx_indexed_files_scope_sha256'), false);
    assert.equal(indexes.includes('idx_indexed_files_scope_sha256_size'), true);

    db.runInTransaction(() => {
      const addPair = (sha, files) => {
        for (const f of files) {
          db.upsertFile({
            path: f.path,
            scope: 'source',
            rootPath: f.root,
            relativePath: f.name,
            fileName: f.name,
            ext: path.extname(f.name),
            mediaType: f.mediaType || 'image',
            size: f.size,
            mtimeMs: f.mtimeMs || 2000,
            birthtimeMs: f.mtimeMs || 2000,
            sha256: sha,
            scanId: 'edge-scan',
            updatedAt: '2026-01-01T00:00:00.000Z',
          });
        }
      };

      addPair('1'.repeat(64), [
        { path: path.join(emojiPref, 'beach.jpg'), root: emojiPref, name: 'beach.jpg', size: 5000 },
        { path: path.join(otherDir, 'beach (1).jpg'), root: otherDir, name: 'beach (1).jpg', size: 5000 },
      ]);

      addPair('2'.repeat(64), [
        { path: path.join(emojiSibling, 'sibling.jpg'), root: emojiSibling, name: 'sibling.jpg', size: 6000 },
        { path: path.join(otherDir, 'sibling (1).jpg'), root: otherDir, name: 'sibling (1).jpg', size: 6000 },
      ]);

      addPair('3'.repeat(64), [
        { path: path.join(secondPref, 'back\\slash.mp4'), root: secondPref, name: 'back\\slash.mp4', mediaType: 'video', size: 9000 },
        { path: path.join(otherDir, 'back\\slash_copy.mp4'), root: otherDir, name: 'back\\slash_copy.mp4', mediaType: 'video', size: 9000 },
      ]);

      addPair('4'.repeat(64), [
        { path: path.join(secondPref, 'empty.jpg'), root: secondPref, name: 'empty.jpg', mediaType: 'image', size: 0 },
        { path: path.join(otherDir, 'empty.mp4'), root: otherDir, name: 'empty.mp4', mediaType: 'video', size: 0 },
      ]);
    });

    const emojiPreferred = buildExactDuplicateReport(db, [emojiPref + path.sep], { onlyWithPreferred: true });
    assert.equal(emojiPreferred.summary.filteredGroups, 2);
    assert.deepEqual(
      emojiPreferred.groups.map((g) => g.sha256),
      ['1'.repeat(64), 'e'.repeat(64)],
    );

    const legacySameFolderCross = buildExactDuplicateReport(db, [emojiPref], {
      search: 'istanbul',
      onlyCrossFolder: true,
    });
    assert.equal(legacySameFolderCross.summary.filteredGroups, 0);

    const legacyUnicodeSearch = buildExactDuplicateReport(db, [emojiPref], { search: 'i̇stanbul' });
    assert.equal(legacyUnicodeSearch.summary.filteredGroups, 1);
    assert.equal(legacyUnicodeSearch.groups[0].sha256, 'e'.repeat(64));

    const multiPref = buildExactDuplicateReport(db, [emojiPref, secondPref], { onlyWithPreferred: true });
    assert.equal(multiPref.summary.filteredGroups, 4);

    const backslashSearch = buildExactDuplicateReport(db, [secondPref], { search: 'back\\slash' });
    assert.equal(backslashSearch.summary.filteredGroups, 1);
    assert.equal(backslashSearch.groups[0].sha256, '3'.repeat(64));

    const mixedAsVideo = buildExactDuplicateReport(db, [secondPref], { mediaType: 'video', search: 'empty' });
    assert.equal(mixedAsVideo.summary.filteredGroups, 1);
    assert.equal(mixedAsVideo.groups[0].mediaType, 'mixed');

    const mixedAsImage = buildExactDuplicateReport(db, [secondPref], { mediaType: 'image', search: 'empty' });
    assert.equal(mixedAsImage.summary.filteredGroups, 1);
    assert.equal(mixedAsImage.groups[0].mediaType, 'mixed');

    const manyPreferred = [emojiPref, secondPref];
    for (let i = 0; i < 103; i += 1) {
      manyPreferred.push(path.join(tempRoot, `extra-pref-${i}`));
    }

    const sqlMultiPref = buildExactDuplicateReport(db, [emojiPref, secondPref], {
      onlyWithPreferred: true,
      onlyCrossFolder: true,
      mediaType: 'video',
      limit: 10,
      offset: 0,
    });
    const jsMultiPref = buildExactDuplicateReport(db, manyPreferred, {
      onlyWithPreferred: true,
      onlyCrossFolder: true,
      mediaType: 'video',
      limit: 10,
      offset: 0,
    });
    assert.deepEqual(jsMultiPref.summary, sqlMultiPref.summary);
    assert.deepEqual(
      jsMultiPref.groups.map((g) => ({ sha256: g.sha256, mediaType: g.mediaType })),
      sqlMultiPref.groups.map((g) => ({ sha256: g.sha256, mediaType: g.mediaType })),
    );

    const jsSearch = buildExactDuplicateReport(db, manyPreferred, {
      onlyWithPreferred: true,
      search: 'back\\slash',
      limit: 10,
      offset: 0,
    });
    assert.equal(jsSearch.summary.filteredGroups, 1);
    assert.equal(jsSearch.groups[0].sha256, '3'.repeat(64));

    const jsZeroLimit = buildExactDuplicateReport(db, manyPreferred, { onlyWithPreferred: true, limit: 0, offset: 0 });
    assert.equal(jsZeroLimit.groups.length, 0);
    assert.equal(jsZeroLimit.summary.filteredGroups, 4);
    assert.equal(jsZeroLimit.summary.hasMore, false);

    const jsCrossAll = buildExactDuplicateReport(db, manyPreferred, {
      onlyWithPreferred: true,
      onlyCrossFolder: true,
      limit: 10,
      offset: 0,
    });
    const sqlCrossAll = buildExactDuplicateReport(db, [emojiPref, secondPref], {
      onlyWithPreferred: true,
      onlyCrossFolder: true,
      limit: 10,
      offset: 0,
    });
    assert.deepEqual(jsCrossAll.summary, sqlCrossAll.summary);
    assert.equal(jsCrossAll.summary.filteredGroups, 3);

    const jsPastEnd = buildExactDuplicateReport(db, manyPreferred, { onlyWithPreferred: true, limit: 10, offset: 50 });
    assert.equal(jsPastEnd.groups.length, 0);
    assert.equal(jsPastEnd.summary.filteredGroups, 4);
    assert.equal(jsPastEnd.summary.hasMore, false);

    db.db.exec("UPDATE indexed_files SET dir_key = '', path_lower = ''");
    db.close();
    db = new CompanionDatabase(dbPath);
    const healedSearch = buildExactDuplicateReport(db, [secondPref], { search: 'back\\slash' });
    assert.equal(healedSearch.summary.filteredGroups, 1);
  } finally {
    if (db) {
      db.close();
    }
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('buildDuplicateFoldersReport and planBulkDuplicateSoftDelete enforce safe-keep invariants across folders, subtrees, pairs, and all-matching rules', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'immich-companion-stage1-dup-'));
  const db = new CompanionDatabase(path.join(tempRoot, 'companion.sqlite'));
  const prefDir = path.join(tempRoot, 'Preferred');
  const downloadsRoot = path.join(tempRoot, 'Downloads');
  const fullMirror = path.join(downloadsRoot, 'FullMirror');
  const partialDir = path.join(downloadsRoot, 'Partial');
  const internalOnlyDir = path.join(downloadsRoot, 'InternalOnly');
  const treeRoot = path.join(downloadsRoot, 'PhoneDump');
  const treeSubA = path.join(treeRoot, 'DCIM');
  const treeSubB = path.join(treeRoot, 'WhatsApp');

  try {
    const addFile = (rootPath, dirPath, fileName, sha256, size, mediaType = 'image') => {
      const filePath = path.join(dirPath, fileName);
      db.upsertFile({
        path: filePath,
        scope: 'source',
        rootPath,
        relativePath: path.relative(rootPath, filePath),
        fileName,
        ext: path.extname(fileName),
        mediaType,
        size,
        mtimeMs: 1_700_000_000_000,
        birthtimeMs: 1_700_000_000_000,
        sha256,
        scanId: 'stage1-scan',
        updatedAt: '2026-01-01T00:00:00.000Z',
      });
    };

    const sha1 = '1'.repeat(64);
    const sha2 = '2'.repeat(64);
    const sha3 = '3'.repeat(64);
    const shaInternal = '4'.repeat(64);
    const shaTreeInternal = '5'.repeat(64);
    const shaUnique = '6'.repeat(64);

    db.runInTransaction(() => {
      addFile(prefDir, prefDir, 'sunset.jpg', sha1, 5000);
      addFile(prefDir, prefDir, 'sunset (1).jpg', sha1, 5000);
      addFile(prefDir, prefDir, 'clip.mp4', sha2, 9000, 'video');
      addFile(prefDir, prefDir, 'mountain.jpg', sha3, 4000);

      addFile(downloadsRoot, fullMirror, 'sunset.jpg', sha1, 5000);
      addFile(downloadsRoot, fullMirror, 'clip.mp4', sha2, 9000, 'video');

      addFile(downloadsRoot, partialDir, 'clip.mp4', sha2, 9000, 'video');
      addFile(downloadsRoot, partialDir, 'only_here.jpg', shaUnique, 3000);

      addFile(downloadsRoot, internalOnlyDir, 'dup_a.jpg', shaInternal, 2000);
      addFile(downloadsRoot, internalOnlyDir, 'dup_a (1).jpg', shaInternal, 2000);

      addFile(downloadsRoot, treeSubA, 'sunset.jpg', sha1, 5000);
      addFile(downloadsRoot, treeSubA, 'subtree_only.jpg', shaTreeInternal, 7000);
      addFile(downloadsRoot, treeSubB, 'mountain.jpg', sha3, 4000);
      addFile(downloadsRoot, treeSubB, 'subtree_only_copy.jpg', shaTreeInternal, 7000);
    });

    const copyOnly = buildExactDuplicateReport(db, [prefDir], { onlySameFolderCopyNames: true });
    assert.equal(copyOnly.summary.filteredGroups, 2);
    const copyShas = new Set(copyOnly.groups.map((g) => g.sha256));
    assert.ok(copyShas.has(sha1));
    assert.ok(copyShas.has(shaInternal));

    const directReport = buildDuplicateFoldersReport(db, [prefDir], { includeSubtrees: false });
    const mirrorEntry = directReport.folders.find((f) => f.folderPath === fullMirror);
    assert.ok(mirrorEntry);
    assert.equal(mirrorEntry.isFullyRedundant, true);
    assert.equal(mirrorEntry.duplicateFiles, 2);
    assert.equal(mirrorEntry.uniqueFiles, 0);
    assert.equal(mirrorEntry.duplicatePercent, 100);
    assert.ok(mirrorEntry.topCounterpartFolders.some((c) => c.folderPath === prefDir && c.isPreferred));

    const partialEntry = directReport.folders.find((f) => f.folderPath === partialDir);
    assert.ok(partialEntry);
    assert.equal(partialEntry.isFullyRedundant, false);
    assert.equal(partialEntry.duplicateFiles, 1);
    assert.equal(partialEntry.uniqueFiles, 1);
    assert.equal(partialEntry.duplicatePercent, 50);

    assert.equal(
      directReport.folders.some((f) => f.folderPath === internalOnlyDir),
      false,
    );

    const byPercent = buildDuplicateFoldersReport(db, [prefDir], { sortBy: 'percent', onlyRedundant: true });
    assert.ok(byPercent.folders.every((f) => f.isFullyRedundant));
    const byCount = buildDuplicateFoldersReport(db, [prefDir], { sortBy: 'count', search: 'fullmirror' });
    assert.equal(byCount.folders.length, 1);
    assert.equal(byCount.folders[0].folderPath, fullMirror);

    const treeReport = buildDuplicateFoldersReport(db, [prefDir], { includeSubtrees: true });
    const phoneDumpEntry = treeReport.folders.find((f) => f.folderPath === treeRoot);
    assert.ok(phoneDumpEntry);
    assert.equal(phoneDumpEntry.subfolderCount, 2);
    assert.equal(phoneDumpEntry.totalFiles, 4);
    assert.equal(phoneDumpEntry.duplicateFiles, 2);
    assert.equal(phoneDumpEntry.uniqueFiles, 2);
    assert.equal(phoneDumpEntry.isFullyRedundant, false);

    const mirrorPlan = planBulkDuplicateSoftDelete(db, [prefDir], {
      mode: 'folder',
      folderPath: fullMirror,
      includeSubtrees: false,
    });
    assert.equal(mirrorPlan.fileCount, 2);
    assert.equal(mirrorPlan.preferredFolderFileCount, 0);

    const partialPlan = planBulkDuplicateSoftDelete(db, [prefDir], {
      mode: 'folder',
      folderPath: partialDir,
      includeSubtrees: false,
    });
    assert.equal(partialPlan.fileCount, 1);
    assert.equal(partialPlan.paths[0], path.join(partialDir, 'clip.mp4'));

    const internalPlan = planBulkDuplicateSoftDelete(db, [prefDir], {
      mode: 'folder',
      folderPath: internalOnlyDir,
      includeSubtrees: false,
    });
    assert.equal(internalPlan.fileCount, 0);

    const treePlan = planBulkDuplicateSoftDelete(db, [prefDir], {
      mode: 'folder',
      folderPath: treeRoot,
      includeSubtrees: true,
    });
    assert.equal(treePlan.fileCount, 2);
    assert.equal(
      treePlan.paths.some((p) => p.includes('subtree_only')),
      false,
    );

    const pairPlan = planBulkDuplicateSoftDelete(db, [prefDir], {
      mode: 'folder-pair',
      keepFolder: prefDir,
      deleteFolder: fullMirror,
    });
    assert.equal(pairPlan.fileCount, 2);

    const reversePairPlan = planBulkDuplicateSoftDelete(db, [prefDir], {
      mode: 'folder-pair',
      keepFolder: fullMirror,
      deleteFolder: prefDir,
    });
    assert.equal(reversePairPlan.fileCount, 3);
    assert.equal(reversePairPlan.preferredFolderFileCount, 3);
    assert.equal(reversePairPlan.warnings.length, 1);

    const copyMatchPlan = planBulkDuplicateSoftDelete(db, [prefDir], {
      mode: 'all-matching',
      onlySameFolderCopyNames: true,
    });
    assert.equal(copyMatchPlan.fileCount, 2);
    assert.ok(copyMatchPlan.paths.every((p) => hasCopyLikeName(path.basename(p))));

    const prefMatchPlan = planBulkDuplicateSoftDelete(db, [prefDir], {
      mode: 'all-matching',
      onlyWithPreferred: true,
    });
    assert.equal(prefMatchPlan.preferredFolderFileCount, 0);
    assert.equal(prefMatchPlan.fileCount, 5);

    const allMatchPlan = planBulkDuplicateSoftDelete(db, [prefDir], { mode: 'all-matching' });
    assert.ok(allMatchPlan.fileCount >= 7);

    const manyPreferred = [prefDir];
    for (let i = 0; i < 105; i += 1) {
      manyPreferred.push(path.join(tempRoot, `extra-${i}`));
    }
    const jsCopyReport = buildExactDuplicateReport(db, manyPreferred, {
      onlyWithPreferred: true,
      onlySameFolderCopyNames: true,
    });
    assert.equal(jsCopyReport.summary.filteredGroups, 1);
    const jsPrefPlan = planBulkDuplicateSoftDelete(db, manyPreferred, {
      mode: 'all-matching',
      onlyWithPreferred: true,
    });
    assert.equal(jsPrefPlan.fileCount, prefMatchPlan.fileCount);

    assert.throws(() => planBulkDuplicateSoftDelete(db, [prefDir], { mode: 'folder', folderPath: '' }), /folderPath/);
    assert.throws(
      () => planBulkDuplicateSoftDelete(db, [prefDir], { mode: 'folder-pair', keepFolder: prefDir, deleteFolder: prefDir }),
      /different folders/,
    );
    assert.throws(
      () => planBulkDuplicateSoftDelete(db, [prefDir], { mode: 'folder-pair', keepFolder: prefDir, deleteFolder: '' }),
      /keepFolder and deleteFolder are required/,
    );
    assert.throws(() => planBulkDuplicateSoftDelete(db, [prefDir], { mode: 'unknown' }), /mode must be/);
  } finally {
    db.close();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('Stage 1 edge cases cover 3-level wrapper pruning, subtree redundant-byte dedup, containsPreferred, legacy has_copy_name migration, pairSearch/pagination, 21-folder cap, and planToken determinism', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'immich-companion-stage1-edge-'));
  const dbPath = path.join(tempRoot, 'companion.sqlite');
  let db = null;

  try {
    const emptyDb = new CompanionDatabase(path.join(tempRoot, 'empty.sqlite'));
    try {
      const emptyFolders = buildDuplicateFoldersReport(emptyDb, [], { includeSubtrees: true });
      assert.equal(emptyFolders.summary.totalFoldersWithDuplicates, 0);
      assert.equal(emptyFolders.summary.totalPairs, 0);
      assert.equal(emptyFolders.folders.length, 0);
      assert.equal(emptyFolders.pairs.length, 0);
      assert.deepEqual(
        emptyDb.queryMatchingExactDuplicateHashes('source', { onlyWithPreferred: true, preferredPrefixes: [] }),
        [],
      );
      const emptyPlan = planBulkDuplicateSoftDelete(emptyDb, [], { mode: 'all-matching' });
      assert.equal(emptyPlan.fileCount, 0);
      assert.equal(typeof emptyPlan.planToken, 'string');
    } finally {
      emptyDb.close();
    }

    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE indexed_files (
        scope TEXT NOT NULL,
        path_key TEXT NOT NULL,
        path TEXT NOT NULL,
        root_key TEXT NOT NULL,
        root_path TEXT NOT NULL,
        relative_path TEXT NOT NULL,
        file_name TEXT NOT NULL,
        ext TEXT NOT NULL,
        media_type TEXT NOT NULL,
        size INTEGER NOT NULL,
        mtime_ms INTEGER NOT NULL,
        birthtime_ms INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        last_seen_scan_id TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (scope, path_key)
      );
    `);
    const legacyDir = path.join(tempRoot, 'LegacyCopyDir');
    const legacyOrig = path.join(legacyDir, 'old.jpg');
    const legacyCopy = path.join(legacyDir, 'old (1).jpg');
    const ins = raw.prepare(`
      INSERT INTO indexed_files (
        scope, path_key, path, root_key, root_path, relative_path, file_name, ext, media_type,
        size, mtime_ms, birthtime_ms, sha256, last_seen_scan_id, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    ins.run(
      'source',
      legacyOrig,
      legacyOrig,
      legacyDir,
      legacyDir,
      'old.jpg',
      'old.jpg',
      '.jpg',
      'image',
      2500,
      1000,
      1000,
      'a'.repeat(64),
      'legacy',
      '2026-01-01T00:00:00.000Z',
    );
    ins.run(
      'source',
      legacyCopy,
      legacyCopy,
      legacyDir,
      legacyDir,
      'old (1).jpg',
      'old (1).jpg',
      '.jpg',
      'image',
      2500,
      1000,
      1000,
      'a'.repeat(64),
      'legacy',
      '2026-01-01T00:00:00.000Z',
    );
    raw.close();

    db = new CompanionDatabase(dbPath);
    const legacyCopyRes = buildExactDuplicateReport(db, [], { onlySameFolderCopyNames: true });
    assert.equal(legacyCopyRes.summary.filteredGroups, 1);
    assert.equal(legacyCopyRes.groups[0].sha256, 'a'.repeat(64));

    db.db.exec('UPDATE indexed_files SET has_copy_name = -1');
    db.close();
    db = new CompanionDatabase(dbPath);
    const healedCopyRes = buildExactDuplicateReport(db, [], { onlySameFolderCopyNames: true });
    assert.equal(healedCopyRes.summary.filteredGroups, 1);

    db.touchFileScan('source', legacyOrig, 'touched-scan', legacyDir, 'old.jpg');
    const touchedRow = db.db
      .prepare('SELECT file_name, has_copy_name FROM indexed_files WHERE scope = ? AND path = ?')
      .get('source', legacyOrig);
    assert.equal(touchedRow.file_name, 'old.jpg');
    assert.equal(touchedRow.has_copy_name, 0);

    const addFile = (rootPath, dirPath, fileName, sha256, size, mediaType = 'image') => {
      const filePath = path.join(dirPath, fileName);
      db.upsertFile({
        path: filePath,
        scope: 'source',
        rootPath,
        relativePath: path.relative(rootPath, filePath),
        fileName,
        ext: path.extname(fileName),
        mediaType,
        size,
        mtimeMs: 1_700_000_000_000,
        birthtimeMs: 1_700_000_000_000,
        sha256,
        scanId: 'edge-scan',
        updatedAt: '2026-01-01T00:00:00.000Z',
      });
    };

    const mainRoot = path.join(tempRoot, 'MainRoot');
    const prefSub = path.join(mainRoot, 'KeepHere');
    const otherSub = path.join(mainRoot, 'OtherSub');
    const wrapRoot = path.join(tempRoot, 'WrapRoot');
    const wrapA = path.join(wrapRoot, 'LevelA');
    const wrapB = path.join(wrapA, 'LevelB');
    const wrapC = path.join(wrapB, 'LevelC');
    const multiRedundantRoot = path.join(tempRoot, 'RedundantTree');
    const redChild1 = path.join(multiRedundantRoot, 'Child1');
    const redChild2 = path.join(multiRedundantRoot, 'Child2');
    const copyOnlyDir = path.join(tempRoot, 'OnlyCopyNamed');

    const shaWrap = 'b'.repeat(64);
    const shaRed1 = 'c'.repeat(64);
    const shaRed2 = 'd'.repeat(64);
    const shaFanout = 'e'.repeat(64);

    db.runInTransaction(() => {
      addFile(mainRoot, prefSub, 'wrap.jpg', shaWrap, 4000);
      addFile(mainRoot, prefSub, 'r1.jpg', shaRed1, 1000);
      addFile(mainRoot, otherSub, 'r2.jpg', shaRed2, 2000);

      addFile(wrapRoot, wrapC, 'wrap.jpg', shaWrap, 4000);

      addFile(multiRedundantRoot, redChild1, 'r1.jpg', shaRed1, 1000);
      addFile(multiRedundantRoot, redChild2, 'r2.jpg', shaRed2, 2000);

      addFile(copyOnlyDir, copyOnlyDir, 'old (2).jpg', 'a'.repeat(64), 2500);
      addFile(copyOnlyDir, copyOnlyDir, 'old (3).jpg', 'a'.repeat(64), 2500);

      for (let i = 0; i < 21; i += 1) {
        const fanDir = path.join(tempRoot, 'Fanout', `Dir${i}`);
        addFile(path.join(tempRoot, 'Fanout'), fanDir, 'fan.jpg', shaFanout, 500);
      }
    });

    const treeReport = buildDuplicateFoldersReport(db, [prefSub], { includeSubtrees: true, limit: 200, pairLimit: 200 });
    assert.equal(
      treeReport.folders.some((f) => f.folderPath === wrapRoot),
      false,
    );
    assert.equal(
      treeReport.folders.some((f) => f.folderPath === wrapA),
      false,
    );
    assert.equal(
      treeReport.folders.some((f) => f.folderPath === wrapB),
      false,
    );
    assert.equal(
      treeReport.folders.some((f) => f.folderPath === wrapC),
      true,
    );

    const mainRootEntry = treeReport.folders.find((f) => f.folderPath === mainRoot);
    assert.ok(mainRootEntry);
    assert.equal(mainRootEntry.isPreferred, false);
    assert.equal(mainRootEntry.containsPreferred, true);

    const redRootOnly = buildDuplicateFoldersReport(db, [prefSub], {
      includeSubtrees: true,
      search: 'redundanttree',
    });
    assert.ok(redRootOnly.folders.some((f) => f.folderPath === multiRedundantRoot && f.isFullyRedundant));
    assert.ok(redRootOnly.folders.some((f) => f.folderPath === redChild1 && f.isFullyRedundant));
    assert.ok(redRootOnly.folders.some((f) => f.folderPath === redChild2 && f.isFullyRedundant));
    const fanoutBytes = 21 * 500;
    const expectedNonNestedRedundantBytes = 5000 + 5000 + 4000 + 3000 + (4000 + 1000 + 2000) + fanoutBytes;
    assert.equal(treeReport.summary.totalRedundantBytes, expectedNonNestedRedundantBytes);

    assert.equal(
      treeReport.pairs.some((p) => p.folderA.includes('Fanout') && p.folderB.includes('Fanout')),
      false,
    );

    const bySize = buildDuplicateFoldersReport(db, [prefSub], { sortBy: 'size', limit: 200 });
    assert.ok(bySize.folders.length >= 2);
    for (let i = 1; i < bySize.folders.length; i += 1) {
      assert.ok(bySize.folders[i - 1].duplicateBytes >= bySize.folders[i].duplicateBytes);
    }

    const byCount = buildDuplicateFoldersReport(db, [prefSub], { sortBy: 'count', limit: 200 });
    assert.ok(byCount.folders.length >= 2);
    for (let i = 1; i < byCount.folders.length; i += 1) {
      assert.ok(byCount.folders[i - 1].duplicateFiles >= byCount.folders[i].duplicateFiles);
    }

    const page1 = buildDuplicateFoldersReport(db, [prefSub], { limit: 2, offset: 0, pairLimit: 1, pairOffset: 0 });
    assert.equal(page1.folders.length, 2);
    assert.equal(page1.summary.hasMore, true);
    assert.equal(page1.pairs.length, 1);
    assert.equal(page1.summary.hasMorePairs, true);

    const pairFiltered = buildDuplicateFoldersReport(db, [prefSub], {
      search: 'nonexistent-folder-xyz',
      pairSearch: 'Child1',
      pairLimit: 10,
      pairOffset: 0,
    });
    assert.equal(pairFiltered.folders.length, 0);
    assert.equal(pairFiltered.summary.totalPairs, page1.summary.totalPairs);
    assert.equal(pairFiltered.summary.filteredPairs, 1);
    assert.equal(pairFiltered.pairs.length, 1);

    const copyNamePlan = planBulkDuplicateSoftDelete(db, [prefSub], {
      mode: 'all-matching',
      onlySameFolderCopyNames: true,
    });
    assert.equal(
      copyNamePlan.paths.some((p) => p.startsWith(copyOnlyDir)),
      false,
    );
    assert.equal(copyNamePlan.paths.includes(path.join(legacyDir, 'old (1).jpg')), true);

    const planA = planBulkDuplicateSoftDelete(db, [prefSub], {
      mode: 'folder',
      folderPath: multiRedundantRoot,
      includeSubtrees: true,
      softDeleteMode: 'quarantine',
    });
    const planB = planBulkDuplicateSoftDelete(db, [prefSub], {
      mode: 'folder',
      folderPath: multiRedundantRoot,
      includeSubtrees: true,
      softDeleteMode: 'quarantine',
    });
    const planRecycle = planBulkDuplicateSoftDelete(db, [prefSub], {
      mode: 'folder',
      folderPath: multiRedundantRoot,
      includeSubtrees: true,
      softDeleteMode: 'recycle-bin',
    });
    assert.equal(planA.planToken, planB.planToken);
    assert.notEqual(planA.planToken, planRecycle.planToken);
    assert.equal(planA.expectedSha256ByPath.size, planA.fileCount);
    assert.match(planA.keptSafeguard, /based on current scan index/);

    const manyPref = [prefSub];
    for (let i = 0; i < 105; i += 1) {
      manyPref.push(path.join(tempRoot, `pad-pref-${i}`));
    }
    const sqlCombined = planBulkDuplicateSoftDelete(db, [prefSub], {
      mode: 'all-matching',
      onlyWithPreferred: true,
      onlyCrossFolder: true,
      mediaType: 'image',
      search: 'r1',
    });
    const jsCombined = planBulkDuplicateSoftDelete(db, manyPref, {
      mode: 'all-matching',
      onlyWithPreferred: true,
      onlyCrossFolder: true,
      mediaType: 'image',
      search: 'r1',
    });
    assert.equal(jsCombined.fileCount, sqlCombined.fileCount);
    assert.equal(jsCombined.planToken, sqlCombined.planToken);
  } finally {
    if (db) {
      db.close();
    }
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('buildDuplicateFoldersReport groups competing folder sets cleanly and planBulkDuplicateSoftDelete enforces folder-sets safety and validation', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'immich-companion-foldersets-'));
  let db;
  try {
    const prefTrip = path.join(tempRoot, 'Photos', '2023', 'Trip');
    const oldPcTrip = path.join(tempRoot, 'OldPC', '2023', 'Trip');
    const usbTrip = path.join(tempRoot, 'USB', 'Trip');
    const bigAlbum = path.join(tempRoot, 'Albums', 'BigAlbum');
    const smallSubset = path.join(tempRoot, 'Temp', 'SmallSubset');
    const albumA = path.join(tempRoot, 'Sorted', 'Jan');
    const albumB = path.join(tempRoot, 'Sorted', 'Feb');
    const albumC = path.join(tempRoot, 'Sorted', 'Mar');
    const scatteredHub = path.join(tempRoot, 'UnsortedDump');
    const treeKeepRoot = path.join(tempRoot, 'KeepTree');
    const treeKeepSub1 = path.join(treeKeepRoot, 'SubA');
    const treeKeepSub2 = path.join(treeKeepRoot, 'SubB');
    const treeCopyRoot = path.join(tempRoot, 'CopyTree');
    const treeCopySub1 = path.join(treeCopyRoot, 'SubA');
    const treeCopySub2 = path.join(treeCopyRoot, 'SubB');

    for (const dir of [
      prefTrip,
      oldPcTrip,
      usbTrip,
      bigAlbum,
      smallSubset,
      albumA,
      albumB,
      albumC,
      scatteredHub,
      treeKeepSub1,
      treeKeepSub2,
      treeCopySub1,
      treeCopySub2,
    ]) {
      await mkdir(dir, { recursive: true });
    }

    for (let i = 1; i <= 3; i += 1) {
      const payload = Buffer.alloc(1000 * i, i);
      await writeFile(path.join(prefTrip, `trip_${i}.jpg`), payload);
      await writeFile(path.join(oldPcTrip, `trip_${i}.jpg`), payload);
      await writeFile(path.join(usbTrip, `trip_${i}.jpg`), payload);
    }

    for (let i = 1; i <= 4; i += 1) {
      const payload = Buffer.alloc(600, 10 + i);
      await writeFile(path.join(bigAlbum, `big_${i}.jpg`), payload);
    }
    await writeFile(path.join(smallSubset, 'big_1.jpg'), Buffer.alloc(600, 11));

    const janBytes = Buffer.alloc(700, 21);
    const febBytes = Buffer.alloc(700, 22);
    const marBytes = Buffer.alloc(700, 23);
    await writeFile(path.join(albumA, 'jan.jpg'), janBytes);
    await writeFile(path.join(albumB, 'feb.jpg'), febBytes);
    await writeFile(path.join(albumC, 'mar.jpg'), marBytes);
    await writeFile(path.join(scatteredHub, 'jan.jpg'), janBytes);
    await writeFile(path.join(scatteredHub, 'feb.jpg'), febBytes);
    await writeFile(path.join(scatteredHub, 'mar.jpg'), marBytes);

    const t1 = Buffer.alloc(900, 31);
    const t2 = Buffer.alloc(900, 32);
    await writeFile(path.join(treeKeepSub1, 't1.jpg'), t1);
    await writeFile(path.join(treeKeepSub2, 't2.jpg'), t2);
    await writeFile(path.join(treeCopySub1, 't1.jpg'), t1);
    await writeFile(path.join(treeCopySub2, 't2.jpg'), t2);

    db = new CompanionDatabase(path.join(tempRoot, 'companion.db'));
    await scanScope({ db, scope: 'source', roots: [tempRoot] });

    const direct = buildDuplicateFoldersReport(db, [prefTrip, treeKeepRoot], {
      includeSubtrees: false,
      limit: 200,
    });
    assert.ok(direct.summary.competingSetCount >= 3);

    const tripSet = direct.folderSets.find(
      (s) => s.kind === 'competing' && s.folders.some((f) => f.folderPath === prefTrip),
    );
    assert.ok(tripSet);
    assert.equal(tripSet.folders.length, 3);
    assert.deepEqual(tripSet.defaultKeepFolders, [prefTrip]);
    assert.equal(tripSet.defaultDeleteFolders.length, 2);
    assert.ok(tripSet.defaultDeleteFolders.includes(oldPcTrip));
    assert.ok(tripSet.defaultDeleteFolders.includes(usbTrip));
    assert.equal(tripSet.reclaimableFiles, 6);

    const subsetSet = direct.folderSets.find(
      (s) => s.kind === 'competing' && s.folders.some((f) => f.folderPath === smallSubset),
    );
    assert.ok(subsetSet);
    assert.equal(subsetSet.folders.length, 2);
    assert.deepEqual(subsetSet.defaultKeepFolders, [bigAlbum]);
    assert.deepEqual(subsetSet.defaultDeleteFolders, [smallSubset]);

    const hubSet = direct.folderSets.find((s) => s.folders.some((f) => f.folderPath === scatteredHub));
    assert.ok(hubSet);
    assert.equal(hubSet.kind, 'redundant-folder');
    assert.equal(hubSet.counterpartFolderCount, 3);
    assert.deepEqual(hubSet.defaultKeepFolders, [scatteredHub]);
    assert.deepEqual(hubSet.defaultDeleteFolders, []);

    const onlyRedundant = buildDuplicateFoldersReport(db, [prefTrip], {
      includeSubtrees: false,
      onlyRedundant: true,
      limit: 200,
    });
    assert.ok(onlyRedundant.folderSets.every((s) => s.hasFullyRedundant));

    const searched = buildDuplicateFoldersReport(db, [prefTrip], {
      includeSubtrees: false,
      search: 'usbtrip'.replace('usbtrip', 'usb'),
      limit: 200,
    });
    assert.equal(searched.folderSets.length, 1);
    assert.equal(searched.folderSets[0].setId, tripSet.setId);

    for (const sortBy of ['size', 'percent', 'count', 'bytes']) {
      const sorted = buildDuplicateFoldersReport(db, [prefTrip], { sortBy, limit: 200 });
      assert.equal(sorted.summary.filteredFolderSets, direct.summary.filteredFolderSets);
    }

    const paged = buildDuplicateFoldersReport(db, [prefTrip], { limit: 2, offset: 0 });
    assert.equal(paged.folderSets.length, 2);
    assert.equal(paged.summary.hasMoreSets, true);

    const treeReport = buildDuplicateFoldersReport(db, [prefTrip, treeKeepRoot], {
      includeSubtrees: true,
      limit: 200,
    });
    const treeSet = treeReport.folderSets.find(
      (s) =>
        s.kind === 'competing' &&
        s.folders.some((f) => f.folderPath === treeKeepRoot) &&
        s.folders.some((f) => f.folderPath === treeCopyRoot),
    );
    assert.ok(treeSet);
    assert.deepEqual(treeSet.defaultKeepFolders, [treeKeepRoot]);
    assert.deepEqual(treeSet.defaultDeleteFolders, [treeCopyRoot]);
    assert.equal(
      treeReport.folderSets.some(
        (s) =>
          s.kind === 'competing' &&
          s.folders.some((f) => f.folderPath === treeKeepSub1) &&
          s.folders.some((f) => f.folderPath === treeCopySub1),
      ),
      false,
    );

    const flippedPlan = planBulkDuplicateSoftDelete(db, [prefTrip], {
      mode: 'folder-sets',
      selections: [{ keepFolders: [oldPcTrip], deleteFolders: [prefTrip], includeSubtrees: false }],
    });
    assert.equal(flippedPlan.fileCount, 3);
    assert.equal(flippedPlan.preferredFolderFileCount, 3);
    assert.equal(flippedPlan.warnings.length, 1);
    assert.ok(flippedPlan.paths.every((p) => p.startsWith(prefTrip)));

    const batchPlan = planBulkDuplicateSoftDelete(db, [prefTrip, treeKeepRoot], {
      mode: 'folder-sets',
      selections: [
        { keepFolders: [prefTrip], deleteFolders: [oldPcTrip, usbTrip], includeSubtrees: false },
        { keepFolders: [bigAlbum], deleteFolders: [smallSubset], includeSubtrees: false },
        { keepFolders: [], deleteFolders: [scatteredHub], includeSubtrees: false },
        { keepFolders: [treeKeepRoot], deleteFolders: [treeCopyRoot], includeSubtrees: true },
      ],
    });
    assert.equal(batchPlan.fileCount, 6 + 1 + 3 + 2);
    assert.equal(batchPlan.preferredFolderFileCount, 0);
    assert.match(batchPlan.summaryLabel, /Apply 4 duplicate folder set choices/);

    assert.throws(
      () => planBulkDuplicateSoftDelete(db, [], { mode: 'folder-sets', selections: [] }),
      (err) => err.statusCode === 400,
    );
    assert.throws(
      () => planBulkDuplicateSoftDelete(db, [], { mode: 'folder-sets', selections: [null] }),
      (err) => err.statusCode === 400,
    );
    assert.throws(
      () =>
        planBulkDuplicateSoftDelete(db, [], {
          mode: 'folder-sets',
          selections: [{ keepFolders: [prefTrip], deleteFolders: [] }],
        }),
      (err) => err.statusCode === 400,
    );
    assert.throws(
      () =>
        planBulkDuplicateSoftDelete(db, [], {
          mode: 'folder-sets',
          selections: [{ keepFolders: [prefTrip], deleteFolders: [prefTrip] }],
        }),
      (err) => err.statusCode === 400,
    );
    assert.throws(
      () =>
        planBulkDuplicateSoftDelete(db, [], {
          mode: 'folder-sets',
          selections: [{ keepFolders: [treeKeepSub1], deleteFolders: [treeKeepRoot], includeSubtrees: true }],
        }),
      (err) => err.statusCode === 400,
    );
    assert.throws(
      () =>
        planBulkDuplicateSoftDelete(db, [], {
          mode: 'folder-sets',
          selections: [
            { keepFolders: [treeKeepRoot], deleteFolders: [treeCopyRoot], includeSubtrees: true },
            { keepFolders: [], deleteFolders: [treeKeepSub1], includeSubtrees: false },
          ],
        }),
      (err) => err.statusCode === 400,
    );
    assert.throws(
      () =>
        planBulkDuplicateSoftDelete(db, [], {
          mode: 'folder-sets',
          selections: Array.from({ length: 501 }, () => ({ keepFolders: [], deleteFolders: [scatteredHub] })),
        }),
      (err) => err.statusCode === 400,
    );

    const allThreeDeleted = planBulkDuplicateSoftDelete(db, [], {
      mode: 'folder-sets',
      selections: [
        { keepFolders: [], deleteFolders: [oldPcTrip] },
        { keepFolders: [], deleteFolders: [prefTrip] },
        { keepFolders: [], deleteFolders: [usbTrip] },
      ],
    });
    assert.equal(allThreeDeleted.fileCount, 0);

    const twoOfThreeDeleted = planBulkDuplicateSoftDelete(db, [], {
      mode: 'folder-sets',
      selections: [
        { keepFolders: [], deleteFolders: [oldPcTrip] },
        { keepFolders: [], deleteFolders: [usbTrip] },
      ],
    });
    assert.equal(twoOfThreeDeleted.fileCount, 6);
    assert.ok(twoOfThreeDeleted.paths.every((p) => !p.startsWith(prefTrip)));

    for (const [keepPath, deletePath] of [[`${prefTrip}${path.sep}`, prefTrip]]) {
      assert.throws(
        () =>
          planBulkDuplicateSoftDelete(db, [], {
            mode: 'folder-sets',
            selections: [{ keepFolders: [keepPath], deleteFolders: [deletePath] }],
          }),
        (err) => err.statusCode === 400 && /must not overlap/.test(err.message),
      );
    }

    const pageOne = buildDuplicateFoldersReport(db, [prefTrip], { limit: 2, offset: 0, sortBy: 'size' });
    const pageTwo = buildDuplicateFoldersReport(db, [prefTrip], { limit: 2, offset: 2, sortBy: 'size' });
    const pagedIds = [...pageOne.folderSets, ...pageTwo.folderSets].map((s) => s.setId);
    assert.equal(new Set(pagedIds).size, pagedIds.length);
    const beyond = buildDuplicateFoldersReport(db, [prefTrip], { limit: 2, offset: 500 });
    assert.equal(beyond.folderSets.length, 0);
    assert.equal(beyond.summary.hasMoreSets, false);

    assert.throws(
      () =>
        planBulkDuplicateSoftDelete(db, [], {
          mode: 'folder-sets',
          selections: [{ keepFolders: [prefTrip], deleteFolders: [prefTrip] }],
        }),
      (err) => err.statusCode === 400 && err.message.includes(prefTrip),
    );

    assert.throws(
      () =>
        planBulkDuplicateSoftDelete(db, [], {
          mode: 'folder-sets',
          selections: [
            {
              keepFolders: [prefTrip],
              deleteFolders: Array.from({ length: 101 }, (_, i) => path.join(tempRoot, `extra-${i}`)),
            },
          ],
        }),
      (err) => err.statusCode === 400,
    );
  } finally {
    if (db) {
      db.close();
    }
    await rm(tempRoot, { recursive: true, force: true });
  }
});
