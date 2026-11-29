import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createCompanionApp } from '../src/server.mjs';

test('HTTP server covers end-to-end workflows, all API endpoints, Range previews, and security boundaries', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'immich-companion-http-'));
  const dataDir = path.join(tempRoot, 'data');
  const myPictures = path.join(tempRoot, 'MyPictures');
  const scattered = path.join(tempRoot, 'Downloads');
  const backupDir = path.join(tempRoot, 'ExternalDrive');
  const unauthorizedBackup = path.join(tempRoot, 'OtherDrive');
  const secretFile = path.join(tempRoot, 'secret.jpg');

  await mkdir(myPictures, { recursive: true });
  await mkdir(scattered, { recursive: true });
  await mkdir(backupDir, { recursive: true });
  await mkdir(unauthorizedBackup, { recursive: true });

  const picKeep = path.join(myPictures, 'holiday.jpg');
  const picDup = path.join(scattered, 'holiday.jpg');
  const picNotBackedUp = path.join(myPictures, 'new, "quoted".jpg');
  const nonMediaInSource = path.join(myPictures, 'private.txt');

  await writeFile(picKeep, 'identical-holiday-bytes');
  await writeFile(picDup, 'identical-holiday-bytes');
  await writeFile(picNotBackedUp, 'brand-new-shot-bytes');
  await writeFile(nonMediaInSource, 'not-an-image');
  await writeFile(path.join(backupDir, 'holiday.jpg'), 'identical-holiday-bytes');
  await writeFile(secretFile, 'not-allowed-bytes');

  let immichScanCalls = 0;
  const mockFetch = async (url, options = {}) => {
    const u = String(url);
    if (u.endsWith('/api/server/ping')) {
      return new Response(JSON.stringify({ res: 'pong' }), { status: 200 });
    }
    if (u.endsWith('/api/server/version')) {
      return new Response(JSON.stringify({ major: 3, minor: 4, patch: 0 }), { status: 200 });
    }
    if (u.endsWith('/api/libraries') && (!options.method || options.method === 'GET')) {
      return new Response(
        JSON.stringify([{ id: 'lib-1', name: 'My Pictures', assetCount: 2, importPaths: ['/mnt/media/my-pictures'] }]),
        { status: 200 },
      );
    }
    if (u.endsWith('/api/libraries/lib-1/scan') && options.method === 'POST') {
      immichScanCalls += 1;
      return new Response(null, { status: 204 });
    }
    if (u.endsWith('/api/duplicates')) {
      return new Response(
        JSON.stringify([
          {
            duplicateId: 'dup-visual-1',
            suggestedKeepAssetIds: ['asset-1'],
            assets: [
              {
                id: 'asset-1',
                originalFileName: 'holiday.jpg',
                originalPath: '/mnt/media/my-pictures/holiday.jpg',
                libraryId: 'lib-1',
                type: 'IMAGE',
                exifInfo: { fileSizeInByte: 23, exifImageWidth: 800, exifImageHeight: 600 },
              },
              {
                id: 'asset-2',
                originalFileName: 'holiday.jpg',
                originalPath: '/mnt/media/downloads/holiday.jpg',
                libraryId: 'lib-1',
                type: 'IMAGE',
                exifInfo: { fileSizeInByte: 23, exifImageWidth: 800, exifImageHeight: 600 },
              },
            ],
          },
        ]),
        { status: 200 },
      );
    }
    if (u.includes('/api/assets/asset-1/thumbnail')) {
      return new Response(Buffer.from('fake-jpeg'), {
        status: 200,
        headers: { 'content-type': 'image/jpeg' },
      });
    }
    return new Response('Not found', { status: 404 });
  };

  const app = createCompanionApp({ dataDir, fetchImpl: mockFetch });
  const { port } = await app.start(0, '127.0.0.1');
  const base = `http://127.0.0.1:${port}`;

  try {
    const healthRes = await fetch(`${base}/api/health`);
    assert.equal(healthRes.status, 200);
    assert.equal((await healthRes.json()).ok, true);

    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.headers.get('content-type'), /text\/html/);

    const traversalRes = await fetch(`${base}/..%2f..%2fpackage.json`);
    assert.ok(traversalRes.status === 403 || traversalRes.status === 404);

    const unconfiguredVisual = await fetch(`${base}/api/duplicates/visual`);
    assert.equal((await unconfiguredVisual.json()).configured, false);

    const unconfiguredScan = await fetch(`${base}/api/immich/scan-libraries`, { method: 'POST' });
    assert.equal(unconfiguredScan.status, 400);

    const saveRes = await fetch(`${base}/api/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourceFolders: [myPictures, scattered],
        preferredFolders: [myPictures],
        backupFolders: [backupDir],
        immichUrl: 'http://immich.local:2283',
        immichApiKey: 'test-key',
        pathMappings: [
          { containerPrefix: '/mnt/media/my-pictures', localPrefix: myPictures },
          { containerPrefix: '/mnt/media/downloads', localPrefix: scattered },
        ],
      }),
    });
    assert.equal(saveRes.status, 200);

    const cfgRes = await fetch(`${base}/api/config`);
    assert.equal((await cfgRes.json()).config.sourceFolders.length, 2);

    const scanRes = await fetch(`${base}/api/scan?wait=true`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'all' }),
    });
    assert.equal(scanRes.status, 200);

    const scanStatusRes = await fetch(`${base}/api/scan/status`);
    const scanStatus = await scanStatusRes.json();
    assert.equal(scanStatus.activeScan.running, false);
    assert.ok(scanStatus.latestScans.length >= 2);

    const cancelIdleRes = await fetch(`${base}/api/scan/cancel`, { method: 'POST' });
    assert.equal((await cancelIdleRes.json()).cancelled, false);

    const overviewRes = await fetch(`${base}/api/overview`);
    const overview = await overviewRes.json();
    assert.equal(overview.sourceStats.totalFiles, 3);
    assert.equal(overview.duplicateSummary.totalGroups, 1);
    assert.equal(overview.immich.connected, true);

    const immichStatusRes = await fetch(`${base}/api/immich/status`);
    assert.equal((await immichStatusRes.json()).authValid, true);

    const manualImmichScan = await fetch(`${base}/api/immich/scan-libraries`, { method: 'POST' });
    assert.equal((await manualImmichScan.json()).scanned.length, 1);

    const exactRes = await fetch(`${base}/api/duplicates/exact`);
    const exactData = await exactRes.json();
    assert.equal(exactData.summary.totalGroups, 1);
    assert.equal(exactData.groups[0].suggestedKeepPath, picKeep);

    const visualRes = await fetch(`${base}/api/duplicates/visual`);
    const visualData = await visualRes.json();
    assert.equal(visualData.configured, true);
    assert.equal(visualData.groups[0].assets[0].localPath, picKeep);
    assert.equal(visualData.groups[0].assets[1].localPath, picDup);

    const thumbRes = await fetch(`${base}/api/immich/thumbnail/asset-1`);
    assert.equal(thumbRes.status, 200);
    assert.equal(await thumbRes.text(), 'fake-jpeg');

    const emptyDeleteRes = await fetch(`${base}/api/soft-delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths: [] }),
    });
    assert.equal(emptyDeleteRes.status, 400);

    const softDeleteRes = await fetch(`${base}/api/soft-delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths: [picDup], reason: 'exact-duplicate' }),
    });
    const softDeleteData = await softDeleteRes.json();
    assert.equal(softDeleteData.deleted.length, 1);
    assert.equal(softDeleteData.immichScanTriggered, true);
    assert.equal(immichScanCalls, 2);

    const quarantineListRes = await fetch(`${base}/api/quarantine`);
    const quarantineList = await quarantineListRes.json();
    assert.equal(quarantineList.entries.length, 1);

    const restoreOneRes = await fetch(
      `${base}/api/quarantine/${encodeURIComponent(quarantineList.entries[0].id)}/restore`,
      { method: 'POST' },
    );
    assert.equal(restoreOneRes.status, 200);
    assert.equal((await restoreOneRes.json()).restoredPath, picDup);

    const exactAfterRestore = await (await fetch(`${base}/api/duplicates/exact`)).json();
    assert.equal(exactAfterRestore.summary.totalGroups, 1);

    const secondDelete = await (
      await fetch(`${base}/api/soft-delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paths: [picDup], reason: 'second-delete' }),
      })
    ).json();

    const purgeAllRes = await fetch(`${base}/api/quarantine/purge-all`, { method: 'POST' });
    assert.equal((await purgeAllRes.json()).purgedCount, 1);

    const historyRes = await fetch(`${base}/api/quarantine?includeHistory=true`);
    assert.equal((await historyRes.json()).entries.length, 2);
    assert.ok(secondDelete.batchId);

    const backupRes = await fetch(`${base}/api/backup/validate`);
    const backupData = await backupRes.json();
    assert.equal(backupData.summary.missingCount, 1);
    assert.equal(backupData.missingFromBackup[0].path, picNotBackedUp);

    const csvRes = await fetch(`${base}/api/backup/export?format=csv`);
    assert.equal(csvRes.status, 200);
    const csvText = await csvRes.text();
    assert.ok(csvText.includes('MISSING_FROM_BACKUP'));
    assert.ok(csvText.includes('""quoted""'));

    const jsonExportRes = await fetch(`${base}/api/backup/export?format=json`);
    assert.equal(jsonExportRes.status, 200);
    assert.equal((await jsonExportRes.json()).summary.missingCount, 1);

    const forbiddenCopyRes = await fetch(`${base}/api/backup/copy-missing`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths: [picNotBackedUp], backupRoot: unauthorizedBackup }),
    });
    assert.equal(forbiddenCopyRes.status, 403);

    const copyMissingRes = await fetch(`${base}/api/backup/copy-missing`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths: [picNotBackedUp], targetSubfolder: 'Synced' }),
    });
    assert.equal((await copyMissingRes.json()).copied.length, 1);

    const afterBackup = await (await fetch(`${base}/api/backup/validate`)).json();
    assert.equal(afterBackup.summary.missingCount, 0);
    assert.equal(afterBackup.summary.isFullyBackedUp, true);

    const missingParamPreview = await fetch(`${base}/api/preview`);
    assert.equal(missingParamPreview.status, 400);

    const allowedPreview = await fetch(`${base}/api/preview?path=${encodeURIComponent(picKeep)}`);
    assert.equal(allowedPreview.status, 200);
    assert.equal(await allowedPreview.text(), 'identical-holiday-bytes');

    const rangePreview = await fetch(`${base}/api/preview?path=${encodeURIComponent(picKeep)}`, {
      headers: { Range: 'bytes=0-8' },
    });
    assert.equal(rangePreview.status, 206);
    assert.equal(await rangePreview.text(), 'identical');

    const badRangePreview = await fetch(`${base}/api/preview?path=${encodeURIComponent(picKeep)}`, {
      headers: { Range: 'bytes=9999-10000' },
    });
    assert.equal(badRangePreview.status, 416);

    const nonMediaPreview = await fetch(`${base}/api/preview?path=${encodeURIComponent(nonMediaInSource)}`);
    assert.equal(nonMediaPreview.status, 403);

    const forbiddenPreview = await fetch(`${base}/api/preview?path=${encodeURIComponent(secretFile)}`);
    assert.equal(forbiddenPreview.status, 403);

    const unknownMethodRes = await fetch(`${base}/api/unknown`, { method: 'PATCH' });
    assert.equal(unknownMethodRes.status, 404);
  } finally {
    await app.close();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('HTTP server blocks CSRF origins, DNS rebinding hosts, symlink preview escapes, subfolder traversal, and malformed requests', async () => {
  const { default: http } = await import('node:http');
  const { symlink } = await import('node:fs/promises');

  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'immich-companion-sec-'));
  const dataDir = path.join(tempRoot, 'data');
  const sourceDir = path.join(tempRoot, 'Pictures');
  const backupDir = path.join(tempRoot, 'Backup');
  const outsideFile = path.join(tempRoot, 'outside.jpg');

  await mkdir(sourceDir, { recursive: true });
  await mkdir(backupDir, { recursive: true });
  await writeFile(outsideFile, 'outside-secret-image');
  const symlinkEscape = path.join(sourceDir, 'escape.jpg');
  await symlink(outsideFile, symlinkEscape);
  const formulaNamedFile = path.join(sourceDir, '=SUM(A1).jpg');
  await writeFile(formulaNamedFile, 'formula-image-bytes');

  const app = createCompanionApp({ dataDir });
  const { port } = await app.start(0, '127.0.0.1');
  const base = `http://127.0.0.1:${port}`;

  try {
    await fetch(`${base}/api/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourceFolders: [sourceDir],
        backupFolders: [backupDir],
        immichUrl: 'javascript:alert(1)',
      }),
    });

    const cfgData = await (await fetch(`${base}/api/config`)).json();
    assert.equal(cfgData.config.immichUrl, 'http://localhost:2283');

    const csrfRes = await fetch(`${base}/api/soft-delete`, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/plain',
        Origin: 'https://evil.example',
      },
      body: JSON.stringify({ paths: [formulaNamedFile] }),
    });
    assert.equal(csrfRes.status, 403);

    const hostRebindStatus = await new Promise((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port, path: '/api/health', method: 'GET', headers: { Host: 'evil.example' } },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        },
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(hostRebindStatus, 403);

    const symlinkPreviewRes = await fetch(`${base}/api/preview?path=${encodeURIComponent(symlinkEscape)}`);
    assert.equal(symlinkPreviewRes.status, 403);

    const symlinkDeleteRes = await fetch(`${base}/api/soft-delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths: [symlinkEscape] }),
    });
    const symlinkDeleteData = await symlinkDeleteRes.json();
    assert.equal(symlinkDeleteData.deleted.length, 0);
    assert.match(symlinkDeleteData.errors[0].message, /Symbolic links/);

    const subfolderTraversalRes = await fetch(`${base}/api/backup/copy-missing`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths: [formulaNamedFile], targetSubfolder: '../../escape' }),
    });
    assert.equal(subfolderTraversalRes.status, 403);

    const badJsonRes = await fetch(`${base}/api/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: '{invalid-json',
    });
    assert.equal(badJsonRes.status, 400);

    const badUriRes = await fetch(`${base}/api/quarantine/%E0%A4%A/restore`, { method: 'POST' });
    assert.equal(badUriRes.status, 400);

    await fetch(`${base}/api/scan?wait=true`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'source' }),
    });

    const csvText = await (await fetch(`${base}/api/backup/export?format=csv`)).text();
    assert.ok(csvText.includes("'=SUM(A1).jpg"));
  } finally {
    await app.close();
    await rm(tempRoot, { recursive: true, force: true });
  }
});
