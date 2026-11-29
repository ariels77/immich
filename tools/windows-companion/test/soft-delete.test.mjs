import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ConfigStore, sanitizeConfig } from '../src/config.mjs';
import { CompanionDatabase } from '../src/database.mjs';
import { ImmichClient, mapContainerPathToLocal } from '../src/immich-client.mjs';
import { scanScope } from '../src/scanner.mjs';
import {
  purgeSoftDeleteEntry,
  restoreSoftDeleteEntry,
  sendToWindowsRecycleBin,
  softDeleteFiles,
} from '../src/soft-delete.mjs';

async function exists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

test('softDeleteFiles moves files to quarantine, handles collisions on restore, enforces guards, and purges', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'immich-companion-softdel-'));
  const sourceDir = path.join(tempRoot, 'Pictures');
  const subDir = path.join(sourceDir, 'Sub');
  const outsideDir = path.join(tempRoot, 'Outside');
  const quarantineDir = path.join(tempRoot, 'Quarantine');
  const db = new CompanionDatabase(path.join(tempRoot, 'test.sqlite'));

  try {
    await mkdir(subDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });

    const duplicateFile = path.join(sourceDir, 'dup.jpg');
    const outsideFile = path.join(outsideDir, 'secret.jpg');
    const missingFile = path.join(sourceDir, 'does-not-exist.jpg');
    await writeFile(duplicateFile, 'duplicate-content');
    await writeFile(outsideFile, 'outside-content');

    const config = {
      sourceFolders: [sourceDir],
      quarantineDir,
      softDeleteMode: 'quarantine',
    };

    await scanScope({ db, scope: 'source', roots: [sourceDir], quarantineDir });

    const result = await softDeleteFiles({
      db,
      paths: [duplicateFile, outsideFile, subDir, missingFile],
      config,
      reason: 'test-duplicate',
    });

    assert.equal(result.deleted.length, 1);
    assert.equal(result.errors.length, 3);
    assert.equal(await exists(duplicateFile), false);
    assert.equal(await exists(outsideFile), true);
    assert.equal(await exists(result.deleted[0].quarantinePath), true);
    assert.equal(db.getFilesByScope('source').length, 0);

    await writeFile(duplicateFile, 'replacement-file-at-original-path');
    const collisionRestored = await restoreSoftDeleteEntry({ db, id: result.deleted[0].id });
    assert.notEqual(collisionRestored.restoredPath, duplicateFile);
    assert.equal(await readFile(collisionRestored.restoredPath, 'utf8'), 'duplicate-content');
    assert.equal(await readFile(duplicateFile, 'utf8'), 'replacement-file-at-original-path');

    await assert.rejects(() => restoreSoftDeleteEntry({ db, id: result.deleted[0].id }), /already restored/);
    await assert.rejects(() => restoreSoftDeleteEntry({ db, id: 'unknown-id' }), /not found/);

    const alreadyClosedPurge = await purgeSoftDeleteEntry({ db, id: result.deleted[0].id });
    assert.equal(alreadyClosedPurge.alreadyClosed, true);
    await assert.rejects(() => purgeSoftDeleteEntry({ db, id: 'unknown-id' }), /not found/);

    const secondDelete = await softDeleteFiles({
      db,
      paths: [duplicateFile],
      config,
      reason: 'purge-test',
    });
    const quarantinePath = secondDelete.deleted[0].quarantinePath;
    await purgeSoftDeleteEntry({ db, id: secondDelete.deleted[0].id });
    assert.equal(await exists(quarantinePath), false);
    assert.equal(db.listSoftDeletes({ includeHistory: false }).length, 0);
    await assert.rejects(() => restoreSoftDeleteEntry({ db, id: secondDelete.deleted[0].id }), /permanently purged/);

    if (process.platform !== 'win32') {
      await assert.rejects(() => sendToWindowsRecycleBin(outsideFile), /only available on Windows/);
    }
  } finally {
    db.close();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('config sanitization and persistence normalize paths, deduplicate folders, and handle invalid inputs', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'immich-companion-cfg-'));
  const store = new ConfigStore(tempRoot);

  try {
    const initial = await store.load();
    assert.equal(initial.softDeleteMode, 'quarantine');

    const sanitized = sanitizeConfig(
      {
        sourceFolders: ['  ', 123, path.join(tempRoot, 'A'), path.join(tempRoot, 'A') + path.sep],
        preferredFolders: [path.join(tempRoot, 'A')],
        backupFolders: [path.join(tempRoot, 'B')],
        softDeleteMode: 'recycle-bin',
        excludeDirNames: ['Cache', 'cache', '  '],
        immichUrl: 'http://localhost:2283///',
        immichApiKey: '  secret-key  ',
        pathMappings: [
          null,
          { containerPrefix: '', localPrefix: '/x' },
          { containerPrefix: '/mnt/media/pics/', localPrefix: path.join(tempRoot, 'A') },
        ],
        autoScanImmichAfterDelete: false,
      },
      tempRoot,
    );

    assert.equal(sanitized.sourceFolders.length, 1);
    assert.equal(sanitized.softDeleteMode, 'recycle-bin');
    assert.deepEqual(sanitized.excludeDirNames, ['cache']);
    assert.equal(sanitized.immichUrl, 'http://localhost:2283');
    assert.equal(sanitized.immichApiKey, 'secret-key');
    assert.equal(sanitized.pathMappings.length, 1);
    assert.equal(sanitized.pathMappings[0].containerPrefix, '/mnt/media/pics');
    assert.equal(sanitized.autoScanImmichAfterDelete, false);

    await store.save(sanitized);
    const reloaded = await store.load();
    assert.equal(reloaded.immichApiKey, 'secret-key');
    assert.equal(reloaded.softDeleteMode, 'recycle-bin');
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('ImmichClient handles status checks, auth errors, offline errors, media types, and path mapping', async () => {
  const mappings = [
    { containerPrefix: '/mnt/media/my-pictures', localPrefix: '/Users/alice/Pictures' },
    { containerPrefix: '/mnt/media/my-pictures/raw', localPrefix: '/Volumes/RawDrive' },
  ];
  assert.equal(mapContainerPathToLocal('', mappings), null);
  assert.equal(mapContainerPathToLocal('/mnt/media/my-pictures', mappings), '/Users/alice/Pictures');
  assert.equal(
    mapContainerPathToLocal('/mnt/media/my-pictures/2025/a.jpg', mappings),
    path.join('/Users/alice/Pictures', '2025', 'a.jpg'),
  );
  assert.equal(
    mapContainerPathToLocal('/mnt/media/my-pictures/raw/shot.dng', mappings),
    path.join('/Volumes/RawDrive', 'shot.dng'),
  );
  assert.equal(mapContainerPathToLocal('/mnt/other/a.jpg', mappings), null);

  const onlineClient = new ImmichClient({
    url: 'http://immich.test',
    apiKey: 'valid-key',
    fetchImpl: async (url) => {
      const u = String(url);
      if (u.endsWith('/api/server/ping')) {
        return new Response(JSON.stringify({ res: 'pong' }), { status: 200 });
      }
      if (u.endsWith('/api/server/version')) {
        return new Response(JSON.stringify({ major: 3, minor: 4, patch: 1 }), { status: 200 });
      }
      if (u.endsWith('/api/libraries')) {
        return new Response(JSON.stringify([{ id: 'l1', name: 'Main', assetCount: 10, importPaths: ['/mnt'] }]), {
          status: 200,
        });
      }
      if (u.endsWith('/api/server/media-types')) {
        return new Response(JSON.stringify({ image: ['.JPG'], video: ['.MP4'] }), { status: 200 });
      }
      return new Response('missing', { status: 404 });
    },
  });

  const okStatus = await onlineClient.getStatus();
  assert.equal(okStatus.connected, true);
  assert.equal(okStatus.authValid, true);
  assert.equal(okStatus.version, '3.4.1');
  assert.equal(okStatus.libraryCount, 1);

  const exts = await onlineClient.getSupportedMediaExtensions();
  assert.equal(exts.has('.jpg'), true);
  assert.equal(exts.has('.mp4'), true);

  await assert.rejects(() => onlineClient.fetchThumbnail('missing-id'), /Thumbnail fetch failed \(404\)/);

  const badAuthClient = new ImmichClient({
    url: 'http://immich.test',
    apiKey: 'bad-key',
    fetchImpl: async (url) => {
      if (String(url).endsWith('/api/server/ping')) {
        return new Response(JSON.stringify({ res: 'pong' }), { status: 200 });
      }
      return new Response('Unauthorized', { status: 401 });
    },
  });
  const badAuthStatus = await badAuthClient.getStatus();
  assert.equal(badAuthStatus.connected, true);
  assert.equal(badAuthStatus.authValid, false);

  const offlineClient = new ImmichClient({
    url: 'http://immich.test',
    apiKey: 'key',
    fetchImpl: async () => {
      throw new Error('ECONNREFUSED');
    },
  });
  const offlineStatus = await offlineClient.getStatus();
  assert.equal(offlineStatus.connected, false);
  assert.match(offlineStatus.error, /ECONNREFUSED/);
});
