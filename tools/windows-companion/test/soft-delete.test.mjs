import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AuditLogger } from '../src/audit.mjs';
import { ConfigStore, normalizeRawFolderPath, redactConfig, sanitizeConfig, validateConfigInput } from '../src/config.mjs';
import { CompanionDatabase } from '../src/database.mjs';
import { ImmichClient, mapContainerPathToLocal } from '../src/immich-client.mjs';
import { scanScope } from '../src/scanner.mjs';
import {
  buildQuarantineRelativePath,
  purgeSoftDeleteEntry,
  pruneEmptyFolders,
  restoreSoftDeleteEntry,
  safeMoveFile,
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

test('softDeleteFiles moves files to quarantine, blocks symlink escapes, handles stale SHA-256, logs audit events, and purges', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'immich-companion-softdel-'));
  const sourceDir = path.join(tempRoot, 'Pictures');
  const subDir = path.join(sourceDir, 'Sub');
  const outsideDir = path.join(tempRoot, 'Outside');
  const quarantineDir = path.join(tempRoot, 'Quarantine');
  const db = new CompanionDatabase(path.join(tempRoot, 'test.sqlite'));
  const auditLogger = new AuditLogger({ db, logFilePath: path.join(tempRoot, 'audit.log.jsonl') });

  try {
    await mkdir(subDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });

    const duplicateFile = path.join(sourceDir, 'dup.jpg');
    const outsideFile = path.join(outsideDir, 'secret.jpg');
    const missingFile = path.join(sourceDir, 'does-not-exist.jpg');
    const dirSymlink = path.join(sourceDir, 'escaped-dir');
    await writeFile(duplicateFile, 'duplicate-content');
    await writeFile(outsideFile, 'outside-content');
    await symlink(outsideDir, dirSymlink);

    const config = {
      sourceFolders: [sourceDir],
      quarantineDir,
      softDeleteMode: 'quarantine',
    };

    await scanScope({ db, scope: 'source', roots: [sourceDir], quarantineDir });
    await writeFile(duplicateFile, 'duplicate-content-modified-after-scan');

    const result = await softDeleteFiles({
      db,
      paths: [duplicateFile, outsideFile, subDir, missingFile, path.join(dirSymlink, 'secret.jpg')],
      config,
      reason: 'test-duplicate',
      auditLogger,
    });

    assert.equal(result.deleted.length, 1);
    assert.equal(result.errors.length, 4);
    assert.equal(await exists(duplicateFile), false);
    assert.equal(await exists(outsideFile), true);
    assert.equal(await exists(result.deleted[0].quarantinePath), true);
    assert.equal(db.getFilesByScope('source').length, 0);

    await writeFile(duplicateFile, 'replacement-file-at-original-path');
    const collisionRestored = await restoreSoftDeleteEntry({ db, id: result.deleted[0].id, auditLogger });
    assert.notEqual(collisionRestored.restoredPath, duplicateFile);
    assert.equal(collisionRestored.collisionRenamed, true);
    assert.equal(await readFile(collisionRestored.restoredPath, 'utf8'), 'duplicate-content-modified-after-scan');
    assert.equal(await readFile(duplicateFile, 'utf8'), 'replacement-file-at-original-path');

    await assert.rejects(
      () => restoreSoftDeleteEntry({ db, id: result.deleted[0].id, auditLogger }),
      (err) => err.statusCode === 409 && /already restored/.test(err.message),
    );
    await assert.rejects(
      () => restoreSoftDeleteEntry({ db, id: 'unknown-id', auditLogger }),
      (err) => err.statusCode === 404 && /not found/.test(err.message),
    );

    const alreadyClosedPurge = await purgeSoftDeleteEntry({ db, id: result.deleted[0].id, auditLogger });
    assert.equal(alreadyClosedPurge.alreadyClosed, true);
    await assert.rejects(
      () => purgeSoftDeleteEntry({ db, id: 'unknown-id', auditLogger }),
      (err) => err.statusCode === 404 && /not found/.test(err.message),
    );

    const secondDelete = await softDeleteFiles({
      db,
      paths: [duplicateFile],
      config,
      reason: 'purge-test',
      auditLogger,
    });
    const quarantinePath = secondDelete.deleted[0].quarantinePath;
    await purgeSoftDeleteEntry({ db, id: secondDelete.deleted[0].id, auditLogger });
    assert.equal(await exists(quarantinePath), false);
    assert.equal(db.listSoftDeletes({ includeHistory: false }).length, 0);
    await assert.rejects(
      () => restoreSoftDeleteEntry({ db, id: secondDelete.deleted[0].id }),
      (err) => err.statusCode === 409 && /permanently purged/.test(err.message),
    );

    db.insertSoftDelete({
      id: 'rb-entry',
      batchId: 'rb-batch',
      originalPath: path.join(sourceDir, 'recycled.jpg'),
      quarantinePath: null,
      sha256: 'abc',
      size: 42,
      mode: 'recycle-bin',
      reason: 'rb-test',
      deletedAt: new Date().toISOString(),
    });
    assert.equal(db.getActiveQuarantineStats().activeCount, 0);
    assert.equal(db.getActiveQuarantineStats().recycleBinCount, 1);
    await assert.rejects(
      () => restoreSoftDeleteEntry({ db, id: 'rb-entry' }),
      (err) => err.statusCode === 400 && /Recycle Bin/.test(err.message),
    );
    await assert.rejects(
      () => purgeSoftDeleteEntry({ db, id: 'rb-entry' }),
      (err) => err.statusCode === 400 && /Recycle Bin/.test(err.message),
    );

    const auditSummary = auditLogger.getSummary();
    assert.equal(auditSummary.softDeleteCount, 2);
    assert.equal(auditSummary.restoreCount, 1);
    assert.equal(auditSummary.purgeCount, 1);
    assert.ok(auditSummary.errorCount >= 6);
    const jsonlContent = await readFile(path.join(tempRoot, 'audit.log.jsonl'), 'utf8');
    assert.ok(jsonlContent.includes('"action":"soft_delete"'));
    assert.ok(jsonlContent.includes('"action":"restore"'));
    assert.ok(jsonlContent.includes('"action":"purge"'));

    const uncA = buildQuarantineRelativePath('\\\\server\\share\\photos\\a.jpg');
    const uncB = buildQuarantineRelativePath('\\\\servers\\hare\\photos\\a.jpg');
    assert.notEqual(uncA, uncB);
    assert.ok(uncA.includes('server') && uncA.includes('share'));

    if (process.platform !== 'win32') {
      await assert.rejects(() => sendToWindowsRecycleBin(outsideFile), /only available on Windows/);
      const rbTarget = path.join(sourceDir, 'rb-fail.jpg');
      await writeFile(rbTarget, 'rb-bytes');
      const rbRes = await softDeleteFiles({
        db,
        paths: [rbTarget],
        config,
        mode: 'recycle-bin',
        reason: 'rb-nonwin',
        auditLogger,
      });
      assert.equal(rbRes.deleted.length, 0);
      assert.equal(rbRes.errors.length, 1);
      assert.match(rbRes.errors[0].message, /only available on Windows/);
    }

    let capturedCmd = null;
    await sendToWindowsRecycleBin(path.join(sourceDir, 'photo; Start-Process calc #.jpg'), {
      platform: 'win32',
      execFileImpl: async (file, args, opts) => {
        capturedCmd = { file, args, opts };
      },
    });
    assert.equal(capturedCmd.file, 'powershell.exe');
    assert.equal(capturedCmd.args.length, 4);
    assert.ok(capturedCmd.args[3].includes('$env:IMMICH_DELETE_PATH'));
    assert.equal(capturedCmd.args.some((arg) => arg.includes('Start-Process')), false);
    assert.ok(capturedCmd.opts.env.IMMICH_DELETE_PATH.endsWith('photo; Start-Process calc #.jpg'));
  } finally {
    db.close();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('safeMoveFile handles EXDEV/EPERM cross-drive fallback, checksum verification, and unlink-failure cleanup', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'immich-companion-exdev-'));
  const srcA = path.join(tempRoot, 'srcA.jpg');
  const destA = path.join(tempRoot, 'dest', 'srcA.jpg');
  const srcB = path.join(tempRoot, 'srcB.jpg');
  const destB = path.join(tempRoot, 'dest', 'srcB.jpg');
  const srcC = path.join(tempRoot, 'srcC.jpg');
  const destC = path.join(tempRoot, 'dest', 'srcC.jpg');

  try {
    await writeFile(srcA, 'cross-drive-bytes');
    await writeFile(srcB, 'mismatch-bytes');
    await writeFile(srcC, 'locked-source-bytes');

    const { rename: realRename, unlink: realUnlink } = await import('node:fs/promises');
    let firstRenameFailed = false;
    const movedPath = await safeMoveFile(srcA, destA, null, {
      rename: async (from, to) => {
        if (!firstRenameFailed) {
          firstRenameFailed = true;
          const err = new Error('EXDEV');
          err.code = 'EXDEV';
          throw err;
        }
        return realRename(from, to);
      },
    });
    assert.equal(movedPath, destA);
    assert.equal(await exists(srcA), false);
    assert.equal(await readFile(destA, 'utf8'), 'cross-drive-bytes');

    await assert.rejects(
      () =>
        safeMoveFile(srcB, destB, '0000000000000000000000000000000000000000000000000000000000000000', {
          rename: async () => {
            const err = new Error('EPERM');
            err.code = 'EPERM';
            throw err;
          },
        }),
      /Checksum mismatch/,
    );
    assert.equal(await exists(srcB), true);
    assert.equal(await exists(destB), false);

    let renameStep = 0;
    await assert.rejects(
      () =>
        safeMoveFile(srcC, destC, null, {
          rename: async (from, to) => {
            renameStep += 1;
            if (renameStep === 1) {
              const err = new Error('EXDEV');
              err.code = 'EXDEV';
              throw err;
            }
            return realRename(from, to);
          },
          unlink: async (target) => {
            if (target === srcC) {
              const err = new Error('EBUSY');
              err.code = 'EBUSY';
              throw err;
            }
            return realUnlink(target);
          },
        }),
      /EBUSY/,
    );
    assert.equal(await exists(srcC), true);
    assert.equal(await exists(destC), false);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('config validation, redaction, quote normalization, and atomic 0600 persistence work as expected', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'immich-companion-cfg-'));
  const store = new ConfigStore(tempRoot);

  try {
    const initial = await store.load();
    assert.equal(initial.softDeleteMode, 'quarantine');

    assert.equal(normalizeRawFolderPath(`  "${path.join(tempRoot, 'Quoted')}"  `), path.join(tempRoot, 'Quoted'));

    const invalidArray = validateConfigInput([], tempRoot);
    assert.equal(invalidArray.valid, false);

    const invalidUrl = validateConfigInput({ immichUrl: 'localhost:2283' }, tempRoot);
    assert.equal(invalidUrl.valid, false);

    const invalidQuarantine = validateConfigInput(
      {
        sourceFolders: [path.join(tempRoot, 'Pics')],
        quarantineDir: tempRoot,
      },
      tempRoot,
    );
    assert.equal(invalidQuarantine.valid, false);

    const overlapWarn = validateConfigInput(
      {
        sourceFolders: [path.join(tempRoot, 'Pics'), path.join(tempRoot, 'Pics', '2024')],
        backupFolders: [path.join(tempRoot, 'Pics')],
      },
      tempRoot,
    );
    assert.equal(overlapWarn.valid, true);
    assert.ok(overlapWarn.warnings.length >= 2);

    const sanitized = sanitizeConfig(
      {
        sourceFolders: ['  ', 123, `"${path.join(tempRoot, 'A')}"`, path.join(tempRoot, 'A') + path.sep],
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

    const redacted = redactConfig(sanitized);
    assert.equal(redacted.immichApiKey, '');
    assert.equal(redacted.hasImmichApiKey, true);

    await store.save(sanitized);
    const reloaded = await store.load();
    assert.equal(reloaded.immichApiKey, 'secret-key');
    if (process.platform !== 'win32') {
      const info = await stat(store.configPath);
      assert.equal(info.mode & 0o777, 0o600);
    }

    await writeFile(store.configPath, '{broken-json');
    await assert.rejects(() => store.load(), SyntaxError);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('ImmichClient hardens redirects, path traversal, thumbnail MIME/IDs, and 401 vs 403 auth status', async () => {
  const mappings = [
    { containerPrefix: '/mnt/media/my-pictures/', localPrefix: '/Users/alice/Pictures' },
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
  assert.equal(mapContainerPathToLocal('/mnt/media/my-pictures/../../etc/passwd', mappings), null);
  assert.equal(mapContainerPathToLocal('/mnt/other/a.jpg', mappings), null);

  const seenRequests = [];
  const onlineClient = new ImmichClient({
    url: 'http://immich.test',
    apiKey: 'valid-key',
    fetchImpl: async (url, options) => {
      seenRequests.push({ url: String(url), options });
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
      if (u.includes('/api/assets/html-id/thumbnail')) {
        return new Response('<script>alert(1)</script>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        });
      }
      if (u.includes('/api/assets/huge-header-id/thumbnail')) {
        return new Response(Buffer.from('x'), {
          status: 200,
          headers: { 'content-type': 'image/jpeg', 'content-length': String(11 * 1024 * 1024) },
        });
      }
      if (u.includes('/api/assets/huge-stream-id/thumbnail')) {
        const bigStream = new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(6 * 1024 * 1024));
            controller.enqueue(new Uint8Array(6 * 1024 * 1024));
            controller.close();
          },
        });
        return new Response(bigStream, {
          status: 200,
          headers: { 'content-type': 'image/jpeg' },
        });
      }
      if (u.includes('/api/assets/good-id/thumbnail?size=preview')) {
        return new Response(Buffer.from('preview-bytes'), {
          status: 200,
          headers: { 'content-type': 'image/webp' },
        });
      }
      return new Response('missing', { status: 404 });
    },
  });

  const okStatus = await onlineClient.getStatus();
  assert.equal(okStatus.connected, true);
  assert.equal(okStatus.authValid, true);
  assert.equal(okStatus.authStatus, 'valid');
  assert.equal(okStatus.version, '3.4.1');
  assert.equal(okStatus.libraryCount, 1);

  const pingReq = seenRequests.find((r) => r.url.endsWith('/api/server/ping'));
  const versionReq = seenRequests.find((r) => r.url.endsWith('/api/server/version'));
  const libsReq = seenRequests.find((r) => r.url.endsWith('/api/libraries'));
  assert.equal(pingReq.options.headers['x-api-key'], undefined);
  assert.equal(versionReq.options.headers['x-api-key'], undefined);
  assert.equal(libsReq.options.redirect, 'error');
  assert.equal(libsReq.options.headers['x-api-key'], 'valid-key');

  const previewThumb = await onlineClient.fetchThumbnail('good-id', 'preview');
  assert.equal(previewThumb.contentType, 'image/webp');
  assert.equal(previewThumb.buffer.toString(), 'preview-bytes');

  await assert.rejects(() => onlineClient.fetchThumbnail('..'), /Invalid Immich asset ID/);
  await assert.rejects(() => onlineClient.fetchThumbnail('html-id'), /Unsupported thumbnail media type/);
  await assert.rejects(() => onlineClient.fetchThumbnail('huge-header-id'), /exceeds maximum/);
  await assert.rejects(() => onlineClient.fetchThumbnail('huge-stream-id'), /exceeds maximum/);
  await assert.rejects(() => onlineClient.fetchThumbnail('missing-id'), /Thumbnail fetch failed \(404\)/);

  const forbiddenClient = new ImmichClient({
    url: 'http://immich.test',
    apiKey: 'limited-key',
    fetchImpl: async (url) => {
      if (String(url).endsWith('/api/server/ping')) {
        return new Response(JSON.stringify({ res: 'pong' }), { status: 200 });
      }
      return new Response('Forbidden', { status: 403 });
    },
  });
  const forbiddenStatus = await forbiddenClient.getStatus();
  assert.equal(forbiddenStatus.connected, true);
  assert.equal(forbiddenStatus.authValid, false);
  assert.equal(forbiddenStatus.authStatus, 'forbidden');
  assert.match(forbiddenStatus.authError, /library\.read/);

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
  assert.equal(badAuthStatus.authStatus, 'unauthorized');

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

test('softDeleteFiles supports custom batchId, pre-aborted and mid-batch AbortSignal, throwing onProgress, and expectedSha256ByPath drift guard', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'immich-companion-sd-batch-'));
  const sourceDir = path.join(tempRoot, 'Pictures');
  const quarantineDir = path.join(tempRoot, 'quarantine');
  await mkdir(sourceDir, { recursive: true });

  const f1 = path.join(sourceDir, 'one.jpg');
  const f2 = path.join(sourceDir, 'two.jpg');
  const f3 = path.join(sourceDir, 'three.jpg');
  const fDrift = path.join(sourceDir, 'drift.jpg');
  await writeFile(f1, 'file-one-bytes');
  await writeFile(f2, 'file-two-bytes');
  await writeFile(f3, 'file-three-bytes');
  await writeFile(fDrift, 'original-content');

  const db = new CompanionDatabase(path.join(tempRoot, 'companion.sqlite'));
  const auditLogger = new AuditLogger({ db, logFilePath: path.join(tempRoot, 'audit.jsonl') });
  const config = {
    sourceFolders: [sourceDir],
    quarantineDir,
    softDeleteMode: 'quarantine',
  };

  try {
    const preAborted = new AbortController();
    preAborted.abort();
    const preRes = await softDeleteFiles({
      db,
      paths: [f1, f2],
      config,
      reason: 'pre-abort-test',
      batchId: 'custom-pre-abort-batch',
      signal: preAborted.signal,
      auditLogger,
    });
    assert.equal(preRes.batchId, 'custom-pre-abort-batch');
    assert.equal(preRes.cancelled, true);
    assert.equal(preRes.deleted.length, 0);
    assert.equal(await exists(f1), true);
    assert.equal(await exists(f2), true);

    const midController = new AbortController();
    const progressEvents = [];
    const midRes = await softDeleteFiles({
      db,
      paths: [f1, f2, f3],
      config,
      reason: 'mid-abort-test',
      batchId: 'custom-mid-batch',
      signal: midController.signal,
      onProgress: (progress) => {
        progressEvents.push(progress);
        midController.abort();
        throw new Error('UI callback exploded');
      },
      auditLogger,
    });
    assert.equal(midRes.batchId, 'custom-mid-batch');
    assert.equal(midRes.cancelled, true);
    assert.equal(midRes.deleted.length, 1);
    assert.equal(progressEvents.length, 1);
    assert.equal(progressEvents[0].batchId, 'custom-mid-batch');
    assert.equal(progressEvents[0].processedFiles, 1);
    assert.equal(progressEvents[0].totalFiles, 3);
    assert.ok(midRes.deleted[0].quarantinePath.includes('custom-mid-batch'));
    assert.equal(await exists(f1), false);
    assert.equal(await exists(f2), true);
    assert.equal(await exists(f3), true);

    await writeFile(fDrift, 'mutated-on-disk-after-plan');
    const expectedMap = new Map([[path.resolve(fDrift), 'a'.repeat(64)]]);
    const driftRes = await softDeleteFiles({
      db,
      paths: [fDrift, f2],
      expectedSha256ByPath: expectedMap,
      config,
      reason: 'drift-guard-test',
      batchId: 'custom-drift-batch',
      auditLogger,
    });
    assert.equal(driftRes.cancelled, false);
    assert.equal(driftRes.deleted.length, 1);
    assert.equal(driftRes.deleted[0].originalPath, f2);
    assert.equal(driftRes.errors.length, 1);
    assert.equal(driftRes.errors[0].path, fDrift);
    assert.match(driftRes.errors[0].message, /changed on disk since last scan/);
    assert.equal(await exists(fDrift), true);
    assert.equal(await exists(f2), false);

    const restored = await restoreSoftDeleteEntry({ db, id: midRes.deleted[0].id, auditLogger });
    assert.equal(typeof restored.sha256, 'string');
    assert.equal(restored.sha256.length, 64);
    assert.equal(await exists(f1), true);
  } finally {
    db.close();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('softDeleteFiles prunes folders left empty, logs audit entries, preserves roots/clutter/symlinks, handles partial/cancelled batches, and restore recreates folders', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'immich-companion-prune-'));
  const sourceDir = path.join(tempRoot, 'Pictures');
  const quarantineDir = path.join(tempRoot, 'quarantine');
  const emptiedLeaf = path.join(sourceDir, 'Trip', '2023', 'Raw');
  const emptiedMid = path.join(sourceDir, 'Trip', '2023');
  const siblingWithFile = path.join(sourceDir, 'Trip', 'Keepers');
  const lonelyRootChild = path.join(sourceDir, 'OnlyOne');
  const clutterDir = path.join(sourceDir, 'ClutterFolder');
  await mkdir(emptiedLeaf, { recursive: true });
  await mkdir(siblingWithFile, { recursive: true });
  await mkdir(lonelyRootChild, { recursive: true });
  await mkdir(clutterDir, { recursive: true });

  const deepFile = path.join(emptiedLeaf, 'deep.jpg');
  const midFile = path.join(emptiedMid, 'mid.jpg');
  const lonelyFile = path.join(lonelyRootChild, 'lonely.jpg');
  const keeper = path.join(siblingWithFile, 'keep.jpg');
  const clutterPhoto = path.join(clutterDir, 'photo.jpg');
  await writeFile(deepFile, 'deep-bytes');
  await writeFile(midFile, 'mid-bytes');
  await writeFile(lonelyFile, 'lonely-bytes');
  await writeFile(keeper, 'keeper-bytes');
  await writeFile(clutterPhoto, 'clutter-photo');
  await writeFile(path.join(clutterDir, 'Thumbs.db'), 'thumbs');
  await writeFile(path.join(clutterDir, 'desktop.ini'), 'desktop');

  const db = new CompanionDatabase(path.join(tempRoot, 'companion.sqlite'));
  const auditLogger = new AuditLogger({ db, logFilePath: path.join(tempRoot, 'audit.jsonl') });
  const config = { sourceFolders: [sourceDir], quarantineDir, softDeleteMode: 'quarantine' };

  try {
    const result = await softDeleteFiles({ db, paths: [deepFile, midFile, lonelyFile, clutterPhoto], config, auditLogger });
    assert.equal(result.deleted.length, 4);
    assert.equal(await exists(emptiedLeaf), false);
    assert.equal(await exists(emptiedMid), false);
    assert.equal(await exists(lonelyRootChild), false);
    assert.equal(await exists(path.join(sourceDir, 'Trip')), true);
    assert.equal(await exists(siblingWithFile), true);
    assert.equal(await exists(clutterDir), true);
    assert.equal(await exists(sourceDir), true);
    assert.deepEqual([...result.removedFolders].sort(), [emptiedLeaf, emptiedMid, lonelyRootChild].sort());

    const pruneAudit = db.listAuditLogs({ action: 'prune_empty_folder' });
    assert.equal(pruneAudit.totalCount, 3);
    assert.deepEqual(
      pruneAudit.entries.map((item) => item.sourcePath).sort(),
      [emptiedLeaf, emptiedMid, lonelyRootChild].sort(),
    );

    const deepEntry = result.deleted.find((e) => e.originalPath === deepFile);
    await restoreSoftDeleteEntry({ db, id: deepEntry.id, auditLogger });
    assert.equal(await exists(deepFile), true);
    assert.equal(await readFile(deepFile, 'utf8'), 'deep-bytes');

    assert.deepEqual(await pruneEmptyFolders([siblingWithFile], [sourceDir]), []);
    assert.deepEqual(await pruneEmptyFolders([sourceDir], [sourceDir]), []);
    assert.deepEqual(await pruneEmptyFolders([quarantineDir], [sourceDir]), []);
    assert.deepEqual(await pruneEmptyFolders(['', null, path.join(sourceDir, 'nonexistent')], [sourceDir]), []);
    assert.equal(await exists(sourceDir), true);

    const sharedParent = path.join(sourceDir, 'SharedEmpty');
    const branchA = path.join(sharedParent, 'A');
    const branchB = path.join(sharedParent, 'B');
    await mkdir(branchA, { recursive: true });
    await mkdir(branchB, { recursive: true });
    const siblingRemoved = await pruneEmptyFolders([branchA, branchB], [sourceDir]);
    assert.equal(await exists(branchA), false);
    assert.equal(await exists(branchB), false);
    assert.equal(await exists(sharedParent), false);
    assert.deepEqual([...siblingRemoved].sort(), [branchA, branchB, sharedParent].sort());

    const excludedRoot = path.join(sourceDir, '.immich-companion-quarantine');
    const excludedInsideSource = path.join(excludedRoot, 'empty-sub');
    await mkdir(excludedInsideSource, { recursive: true });
    assert.deepEqual(
      await pruneEmptyFolders([excludedInsideSource], [sourceDir], {
        excludedRoots: [excludedRoot],
        realExcludedRoots: [],
      }),
      [],
    );
    assert.equal(await exists(excludedInsideSource), true);

    const linkedQuarantine = path.join(sourceDir, 'linked-q');
    await symlink(excludedRoot, linkedQuarantine);
    assert.deepEqual(
      await pruneEmptyFolders([path.join(linkedQuarantine, 'empty-sub')], [sourceDir], {
        excludedRoots: [excludedRoot],
      }),
      [],
    );
    assert.equal(await exists(excludedInsideSource), true);

    const outsideDir = path.join(tempRoot, 'outside-empty');
    const outsideNested = path.join(outsideDir, 'nested-empty');
    await mkdir(outsideNested, { recursive: true });
    const symlinkDir = path.join(sourceDir, 'linked-outside');
    await symlink(outsideDir, symlinkDir);
    assert.deepEqual(await pruneEmptyFolders([symlinkDir, path.join(symlinkDir, 'nested-empty')], [sourceDir]), []);
    assert.equal(await exists(symlinkDir), true);
    assert.equal(await exists(outsideNested), true);

    const linkedRootAlias = path.join(tempRoot, 'linked-source-root');
    await symlink(sourceDir, linkedRootAlias);
    const subInsideSource = path.join(sourceDir, 'AliasSub');
    await mkdir(subInsideSource, { recursive: true });
    assert.deepEqual(await pruneEmptyFolders([subInsideSource], [sourceDir, subInsideSource]), []);
    assert.equal(await exists(subInsideSource), true);
    const aliasToRoot = path.join(sourceDir, 'self-alias');
    await symlink(sourceDir, aliasToRoot);
    assert.deepEqual(await pruneEmptyFolders([aliasToRoot], [linkedRootAlias]), []);
    assert.equal(await exists(sourceDir), true);

    const cancelDir1 = path.join(sourceDir, 'Cancel1');
    const cancelDir2 = path.join(sourceDir, 'Cancel2');
    const driftDir = path.join(sourceDir, 'DriftDir');
    await mkdir(cancelDir1, { recursive: true });
    await mkdir(cancelDir2, { recursive: true });
    await mkdir(driftDir, { recursive: true });
    const c1 = path.join(cancelDir1, 'c1.jpg');
    const c2 = path.join(cancelDir2, 'c2.jpg');
    const df = path.join(driftDir, 'd.jpg');
    await writeFile(c1, 'c1');
    await writeFile(c2, 'c2');
    await writeFile(df, 'drift-live');

    const preAborted = new AbortController();
    preAborted.abort();
    const preRes = await softDeleteFiles({ db, paths: [c1], config, signal: preAborted.signal });
    assert.deepEqual(preRes.removedFolders, []);
    assert.equal(await exists(cancelDir1), true);

    const midAbort = new AbortController();
    const midRes = await softDeleteFiles({
      db,
      paths: [c1, c2],
      config,
      signal: midAbort.signal,
      onProgress: (p) => {
        if (p.processedFiles >= 1) {
          midAbort.abort();
        }
      },
    });
    assert.equal(midRes.cancelled, true);
    assert.deepEqual(midRes.removedFolders, [cancelDir1]);
    assert.equal(await exists(cancelDir1), false);
    assert.equal(await exists(cancelDir2), true);

    const driftRes = await softDeleteFiles({
      db,
      paths: [df],
      config,
      expectedSha256ByPath: new Map([[df, '0'.repeat(64)]]),
    });
    assert.equal(driftRes.deleted.length, 0);
    assert.deepEqual(driftRes.removedFolders, []);
    assert.equal(await exists(driftDir), true);
  } finally {
    db.close();
    await rm(tempRoot, { recursive: true, force: true });
  }
});
