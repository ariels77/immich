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
