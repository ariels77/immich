import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { browseDirectory, buildPathBreadcrumbs, getBrowseRoots } from '../src/fs-utils.mjs';
import { createCompanionApp } from '../src/server.mjs';

function rawHttpRequest({ port, method = 'GET', reqPath = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: reqPath, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    req.on('error', reject);
    if (body !== null) {
      req.write(body);
    }
    req.end();
  });
}

test('HTTP server covers end-to-end workflows, API key redaction, audit logs, async backup copy, Range previews, and domain errors', async () => {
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
                isFavorite: true,
                exifInfo: { fileSizeInByte: 23, exifImageWidth: 800, exifImageHeight: 600, make: 'Sony', model: 'A7' },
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
    if (u.includes('/api/assets/bad-mime/thumbnail')) {
      return new Response('<script>alert(1)</script>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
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
    assert.equal(healthRes.headers.get('x-frame-options'), 'DENY');
    assert.equal(healthRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal((await healthRes.json()).ok, true);

    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.headers.get('content-type'), /text\/html/);
    assert.match(htmlRes.headers.get('content-security-policy'), /frame-ancestors 'none'/);

    const traversalRes = await fetch(`${base}/..%2f..%2fpackage.json`);
    assert.equal(traversalRes.status, 403);

    const unconfiguredVisual = await fetch(`${base}/api/duplicates/visual`);
    assert.equal((await unconfiguredVisual.json()).configured, false);

    const unconfiguredScan = await fetch(`${base}/api/immich/scan-libraries`, { method: 'POST' });
    assert.equal(unconfiguredScan.status, 400);

    const unconfiguredThumb = await fetch(`${base}/api/immich/thumbnail/asset-1`);
    assert.equal(unconfiguredThumb.status, 400);

    const noBackupCopy = await fetch(`${base}/api/backup/copy-missing`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths: [picNotBackedUp] }),
    });
    assert.equal(noBackupCopy.status, 400);

    const emptyCopy = await fetch(`${base}/api/backup/copy-missing`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths: [] }),
    });
    assert.equal(emptyCopy.status, 400);

    const saveRes = await fetch(`${base}/api/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourceFolders: [myPictures, scattered],
        preferredFolders: [myPictures],
        backupFolders: [backupDir],
        immichUrl: 'http://immich.local:2283',
        immichApiKey: 'test-secret-key',
        pathMappings: [
          { containerPrefix: '/mnt/media/my-pictures', localPrefix: myPictures },
          { containerPrefix: '/mnt/media/downloads', localPrefix: scattered },
        ],
      }),
    });
    assert.equal(saveRes.status, 200);
    const savedBody = await saveRes.json();
    assert.equal(savedBody.config.immichApiKey, '');
    assert.equal(savedBody.config.hasImmichApiKey, true);

    const cfgRes = await fetch(`${base}/api/config`);
    const cfgBody = await cfgRes.json();
    assert.equal(cfgBody.config.sourceFolders.length, 2);
    assert.equal(cfgBody.config.immichApiKey, '');
    assert.equal(cfgBody.config.hasImmichApiKey, true);

    const keepKeySave = await fetch(`${base}/api/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourceFolders: [myPictures, scattered],
        preferredFolders: [myPictures],
        backupFolders: [backupDir],
        immichUrl: 'http://immich.local:2283',
        immichApiKey: '',
        pathMappings: [
          { containerPrefix: '/mnt/media/my-pictures', localPrefix: myPictures },
          { containerPrefix: '/mnt/media/downloads', localPrefix: scattered },
        ],
      }),
    });
    assert.equal((await keepKeySave.json()).config.hasImmichApiKey, true);

    const testConnRes = await fetch(`${base}/api/immich/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ immichUrl: 'http://immich.local:2283' }),
    });
    assert.equal(testConnRes.status, 200);
    assert.equal((await testConnRes.json()).authValid, true);

    const badTestConnRes = await fetch(`${base}/api/immich/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ immichUrl: 'javascript:alert(1)' }),
    });
    assert.equal(badTestConnRes.status, 400);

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

    const badgesRes = await fetch(`${base}/api/badges`);
    const badges = await badgesRes.json();
    assert.equal(badges.exactGroups, 1);
    assert.equal(badges.missingBackupCount, 1);
    assert.equal(badges.totalSourceFiles, 3);

    const overviewRes = await fetch(`${base}/api/overview`);
    const overview = await overviewRes.json();
    assert.equal(overview.sourceStats.totalFiles, 3);
    assert.equal(overview.duplicateSummary.totalGroups, 1);
    assert.equal(overview.immich.connected, true);

    const immichStatusRes = await fetch(`${base}/api/immich/status`);
    assert.equal((await immichStatusRes.json()).authValid, true);

    const manualImmichScan = await fetch(`${base}/api/immich/scan-libraries`, { method: 'POST' });
    assert.equal((await manualImmichScan.json()).scanned.length, 1);

    const exactNegativeLimit = await fetch(`${base}/api/duplicates/exact?limit=-5`);
    const exactData = await exactNegativeLimit.json();
    assert.equal(exactData.summary.limit, 1);
    assert.equal(exactData.summary.totalGroups, 1);
    assert.equal(exactData.groups[0].suggestedKeepPath, picKeep);

    const visualRes = await fetch(`${base}/api/duplicates/visual`);
    const visualData = await visualRes.json();
    assert.equal(visualData.configured, true);
    assert.equal(visualData.groups[0].assets[0].localPath, picKeep);
    assert.equal(visualData.groups[0].assets[0].isPreferred, true);
    assert.equal(visualData.groups[0].assets[1].localPath, picDup);

    const thumbRes = await fetch(`${base}/api/immich/thumbnail/asset-1?size=preview`);
    assert.equal(thumbRes.status, 200);
    assert.match(thumbRes.headers.get('content-security-policy'), /sandbox/);
    assert.equal(await thumbRes.text(), 'fake-jpeg');

    const badMimeThumb = await fetch(`${base}/api/immich/thumbnail/bad-mime`);
    assert.equal(badMimeThumb.status, 502);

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
    assert.ok(quarantineList.quarantineDir);

    const unknownRestore = await fetch(`${base}/api/quarantine/no-such-id/restore`, { method: 'POST' });
    assert.equal(unknownRestore.status, 404);

    const restoreOneRes = await fetch(
      `${base}/api/quarantine/${encodeURIComponent(quarantineList.entries[0].id)}/restore`,
      { method: 'POST' },
    );
    assert.equal(restoreOneRes.status, 200);
    assert.equal((await restoreOneRes.json()).restoredPath, picDup);

    const doubleRestore = await fetch(
      `${base}/api/quarantine/${encodeURIComponent(quarantineList.entries[0].id)}/restore`,
      { method: 'POST' },
    );
    assert.equal(doubleRestore.status, 409);

    const exactAfterRestore = await (await fetch(`${base}/api/duplicates/exact`)).json();
    assert.equal(exactAfterRestore.summary.totalGroups, 1);

    const secondDelete = await (
      await fetch(`${base}/api/soft-delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paths: [picDup], reason: 'second-delete' }),
      })
    ).json();

    const restoreBatchRes = await fetch(`${base}/api/quarantine/restore-batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ batchId: secondDelete.batchId }),
    });
    assert.equal(restoreBatchRes.status, 200);
    assert.equal((await restoreBatchRes.json()).restored.length, 1);

    const thirdDelete = await (
      await fetch(`${base}/api/soft-delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paths: [picDup], reason: '=FORMULA_REASON' }),
      })
    ).json();
    const deleteOneRes = await fetch(
      `${base}/api/quarantine/${encodeURIComponent(thirdDelete.deleted[0].id)}`,
      { method: 'DELETE' },
    );
    assert.equal(deleteOneRes.status, 200);
    assert.ok((await deleteOneRes.json()).purgedAt);

    const purgeAllRes = await fetch(`${base}/api/quarantine/purge-all`, { method: 'POST' });
    assert.equal((await purgeAllRes.json()).purgedCount, 0);

    const historyRes = await fetch(`${base}/api/quarantine?includeHistory=true`);
    assert.equal((await historyRes.json()).entries.length, 3);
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

    const syncCopyRes = await fetch(`${base}/api/backup/copy-missing`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths: [picNotBackedUp], targetSubfolder: 'Synced' }),
    });
    assert.equal(syncCopyRes.status, 200);
    assert.equal((await syncCopyRes.json()).copied.length, 1);

    const asyncCopyRes = await fetch(`${base}/api/backup/copy-missing`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths: [picNotBackedUp], targetSubfolder: 'Synced', async: true }),
    });
    assert.equal(asyncCopyRes.status, 202);

    let copyStatus;
    for (let i = 0; i < 40; i += 1) {
      copyStatus = await (await fetch(`${base}/api/backup/copy-status`)).json();
      if (!copyStatus.activeCopyJob?.running) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(copyStatus.activeCopyJob.running, false);
    assert.equal(copyStatus.activeCopyJob.result.skipped.length, 1);

    const cancelCopyIdle = await fetch(`${base}/api/backup/copy-cancel`, { method: 'POST' });
    assert.equal((await cancelCopyIdle.json()).cancelled, false);

    const afterBackup = await (await fetch(`${base}/api/backup/validate`)).json();
    assert.equal(afterBackup.summary.missingCount, 0);
    assert.equal(afterBackup.summary.isFullyBackedUp, true);

    const auditLogsRes = await fetch(`${base}/api/audit-logs`);
    const auditLogs = await auditLogsRes.json();
    assert.ok(auditLogs.totalCount >= 8);
    assert.equal(auditLogs.summary.softDeleteCount, 3);
    assert.equal(auditLogs.summary.restoreCount, 2);
    assert.equal(auditLogs.summary.purgeCount, 1);
    assert.equal(auditLogs.summary.backupCopyCount, 1);
    assert.equal(auditLogs.summary.skippedCount, 1);
    assert.equal('metadataJson' in auditLogs.entries[0], false);

    const auditPaged = await (await fetch(`${base}/api/audit-logs?limit=2&offset=0`)).json();
    assert.equal(auditPaged.entries.length, 2);
    assert.equal(auditPaged.hasMore, true);

    const auditStatusFiltered = await (await fetch(`${base}/api/audit-logs?status=skipped`)).json();
    assert.equal(auditStatusFiltered.totalCount, 1);
    assert.equal(auditStatusFiltered.entries[0].action, 'backup_copy');

    const auditSearchWildcard = await (await fetch(`${base}/api/audit-logs?search=FORMULA_REASON`)).json();
    assert.equal(auditSearchWildcard.totalCount, 2);

    const auditSearchNoFalseMatch = await (await fetch(`${base}/api/audit-logs?search=FORMULAXREASON`)).json();
    assert.equal(auditSearchNoFalseMatch.totalCount, 0);

    const auditCsv = await (await fetch(`${base}/api/audit-logs/export?format=csv&action=soft_delete`)).text();
    assert.ok(auditCsv.includes('soft_delete'));
    assert.ok(auditCsv.includes("'=FORMULA_REASON"));
    assert.equal(auditCsv.includes('backup_copy'), false);

    const auditJson = await (await fetch(`${base}/api/audit-logs/export?format=json`)).json();
    assert.equal(auditJson.totalCount, auditLogs.totalCount);

    const auditJsonl = await (await fetch(`${base}/api/audit-logs/export?format=jsonl`)).text();
    assert.equal(auditJsonl.trim().split('\n').length, auditLogs.totalCount);

    const auditFileContent = await readFile(path.join(dataDir, 'audit.log.jsonl'), 'utf8');
    assert.ok(auditFileContent.includes('"action":"backup_copy"'));

    const missingParamPreview = await fetch(`${base}/api/preview`);
    assert.equal(missingParamPreview.status, 400);

    const headPreview = await fetch(`${base}/api/preview?path=${encodeURIComponent(picKeep)}`, { method: 'HEAD' });
    assert.equal(headPreview.status, 200);
    assert.equal(headPreview.headers.get('content-length'), String('identical-holiday-bytes'.length));

    const allowedPreview = await fetch(`${base}/api/preview?path=${encodeURIComponent(picKeep)}`);
    assert.equal(allowedPreview.status, 200);
    assert.equal(await allowedPreview.text(), 'identical-holiday-bytes');

    const rangePreview = await fetch(`${base}/api/preview?path=${encodeURIComponent(picKeep)}`, {
      headers: { Range: 'bytes=0-8' },
    });
    assert.equal(rangePreview.status, 206);
    assert.equal(await rangePreview.text(), 'identical');

    const suffixRangePreview = await fetch(`${base}/api/preview?path=${encodeURIComponent(picKeep)}`, {
      headers: { Range: 'bytes=-5' },
    });
    assert.equal(suffixRangePreview.status, 206);
    assert.equal(await suffixRangePreview.text(), 'bytes');

    const emptyRangePreview = await fetch(`${base}/api/preview?path=${encodeURIComponent(picKeep)}`, {
      headers: { Range: 'bytes=-' },
    });
    assert.equal(emptyRangePreview.status, 416);

    const badRangePreview = await fetch(`${base}/api/preview?path=${encodeURIComponent(picKeep)}`, {
      headers: { Range: 'bytes=9999-10000' },
    });
    assert.equal(badRangePreview.status, 416);

    const nonMediaPreview = await fetch(`${base}/api/preview?path=${encodeURIComponent(nonMediaInSource)}`);
    assert.equal(nonMediaPreview.status, 403);

    const forbiddenPreview = await fetch(`${base}/api/preview?path=${encodeURIComponent(secretFile)}`);
    assert.equal(forbiddenPreview.status, 403);

    const missingFilePreview = await fetch(
      `${base}/api/preview?path=${encodeURIComponent(path.join(myPictures, 'missing.jpg'))}`,
    );
    assert.equal(missingFilePreview.status, 404);

    const unknownMethodRes = await fetch(`${base}/api/unknown`, { method: 'PATCH' });
    assert.equal(unknownMethodRes.status, 404);
  } finally {
    await app.close();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('HTTP server blocks CSRF origins, cross-port CSRF, DNS rebinding, 413 payloads, concurrent scans, symlink escapes, and CSV formulas', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'immich-companion-sec-'));
  const dataDir = path.join(tempRoot, 'data');
  const sourceDir = path.join(tempRoot, 'Pictures');
  const backupDir = path.join(tempRoot, 'Backup');
  const outsideFile = path.join(tempRoot, 'outside.jpg');
  const outsideDir = path.join(tempRoot, 'OutsideSecretDir');

  await mkdir(sourceDir, { recursive: true });
  await mkdir(backupDir, { recursive: true });
  await mkdir(outsideDir, { recursive: true });
  await writeFile(outsideFile, 'outside-secret-image');
  await writeFile(path.join(outsideDir, 'secret2.jpg'), 'secret2');
  const symlinkEscape = path.join(sourceDir, 'escape.jpg');
  await symlink(outsideFile, symlinkEscape);
  const dirSymlinkEscape = path.join(sourceDir, 'dir-escape');
  await symlink(outsideDir, dirSymlinkEscape);
  const formulaNamedFile = path.join(sourceDir, '=SUM(A1).jpg');
  await writeFile(formulaNamedFile, 'formula-image-bytes');

  for (let i = 0; i < 40; i += 1) {
    await writeFile(path.join(sourceDir, `bulk_${i}.jpg`), `bulk-content-${i}`);
  }

  const backupSymlinkEscape = path.join(backupDir, 'escaped-backup-root');
  await symlink(outsideDir, backupSymlinkEscape);

  const seenImmichRequests = [];
  const secMockFetch = async (url, options = {}) => {
    seenImmichRequests.push({ url: String(url), headers: options.headers || {} });
    if (String(url).endsWith('/api/server/ping')) {
      return new Response(JSON.stringify({ res: 'pong' }), { status: 200 });
    }
    return new Response(JSON.stringify([]), { status: 200 });
  };

  const app = createCompanionApp({ dataDir, fetchImpl: secMockFetch });
  const { port } = await app.start(0, '127.0.0.1');
  const base = `http://127.0.0.1:${port}`;

  try {
    const invalidUrlSave = await fetch(`${base}/api/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourceFolders: [sourceDir],
        backupFolders: [backupDir],
        immichUrl: 'javascript:alert(1)',
      }),
    });
    assert.equal(invalidUrlSave.status, 400);

    const invalidMappingsSave = await fetch(`${base}/api/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourceFolders: [sourceDir],
        backupFolders: [backupDir],
        invalidPathMappingLines: ['/bad/mapping -> C:\\Bad'],
      }),
    });
    assert.equal(invalidMappingsSave.status, 400);

    const invalidArraySave = await fetch(`${base}/api/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify([]),
    });
    assert.equal(invalidArraySave.status, 400);

    const validSave = await fetch(`${base}/api/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourceFolders: [sourceDir],
        backupFolders: [backupDir],
        immichUrl: 'http://immich-a.local:2283',
        immichApiKey: 'origin-a-secret',
      }),
    });
    assert.equal(validSave.status, 200);

    seenImmichRequests.length = 0;
    const diffOriginTest = await fetch(`${base}/api/immich/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ immichUrl: 'http://evil-host.local:9999' }),
    });
    assert.equal(diffOriginTest.status, 200);
    assert.equal(
      seenImmichRequests.some((r) => r.headers['x-api-key'] === 'origin-a-secret'),
      false,
    );

    const originChangedSave = await fetch(`${base}/api/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourceFolders: [sourceDir],
        backupFolders: [backupDir],
        immichUrl: 'http://immich-b.local:2283',
        immichApiKey: '',
      }),
    });
    const originChangedData = await originChangedSave.json();
    assert.equal(originChangedData.config.hasImmichApiKey, false);
    assert.ok(originChangedData.warnings.some((w) => w.includes('API key was cleared')));

    await fetch(`${base}/api/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourceFolders: [sourceDir],
        backupFolders: [backupDir],
        immichUrl: 'http://immich-b.local:2283',
        immichApiKey: 'temp-key',
      }),
    });
    const clearedKeySave = await fetch(`${base}/api/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourceFolders: [sourceDir],
        backupFolders: [backupDir],
        immichUrl: 'http://immich-b.local:2283',
        clearImmichApiKey: true,
      }),
    });
    assert.equal((await clearedKeySave.json()).config.hasImmichApiKey, false);

    const csrfRes = await fetch(`${base}/api/soft-delete`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://evil.example',
      },
      body: JSON.stringify({ paths: [formulaNamedFile] }),
    });
    assert.equal(csrfRes.status, 403);

    const crossPortCsrf = await fetch(`${base}/api/soft-delete`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: `http://127.0.0.1:${port + 1}`,
      },
      body: JSON.stringify({ paths: [formulaNamedFile] }),
    });
    assert.equal(crossPortCsrf.status, 403);

    const nullOriginCsrf = await fetch(`${base}/api/soft-delete`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'null',
      },
      body: JSON.stringify({ paths: [formulaNamedFile] }),
    });
    assert.equal(nullOriginCsrf.status, 403);

    const secFetchCrossSite = await fetch(`${base}/api/soft-delete`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Sec-Fetch-Site': 'cross-site',
      },
      body: JSON.stringify({ paths: [formulaNamedFile] }),
    });
    assert.equal(secFetchCrossSite.status, 403);

    const textPlainCsrf = await fetch(`${base}/api/soft-delete`, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/plain',
      },
      body: JSON.stringify({ paths: [formulaNamedFile] }),
    });
    assert.equal(textPlainCsrf.status, 403);

    const hostRebind = await rawHttpRequest({ port, reqPath: '/api/health', headers: { Host: 'evil.example' } });
    assert.equal(hostRebind.status, 403);

    const wrongPortHost = await rawHttpRequest({
      port,
      reqPath: '/api/health',
      headers: { Host: `127.0.0.1:${port + 1}` },
    });
    assert.equal(wrongPortHost.status, 403);

    const oversizedBody = 'x'.repeat(5 * 1024 * 1024 + 64);
    const tooLargeRes = await rawHttpRequest({
      port,
      method: 'PUT',
      reqPath: '/api/config',
      headers: { Host: `127.0.0.1:${port}`, 'Content-Type': 'application/json' },
      body: oversizedBody,
    });
    assert.equal(tooLargeRes.status, 413);

    const symlinkPreviewRes = await fetch(`${base}/api/preview?path=${encodeURIComponent(symlinkEscape)}`);
    assert.equal(symlinkPreviewRes.status, 403);

    const symlinkDeleteRes = await fetch(`${base}/api/soft-delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths: [symlinkEscape, path.join(dirSymlinkEscape, 'secret2.jpg')] }),
    });
    const symlinkDeleteData = await symlinkDeleteRes.json();
    assert.equal(symlinkDeleteData.deleted.length, 0);
    assert.equal(symlinkDeleteData.errors.length, 2);

    const backupRootSymlinkRes = await fetch(`${base}/api/backup/copy-missing`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths: [formulaNamedFile], backupRoot: backupSymlinkEscape }),
    });
    assert.equal(backupRootSymlinkRes.status, 403);

    const subfolderTraversalRes = await fetch(`${base}/api/backup/copy-missing`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths: [formulaNamedFile], targetSubfolder: '../../escape' }),
    });
    assert.equal(subfolderTraversalRes.status, 403);

    const unpluggedBackup = path.join(tempRoot, 'UnpluggedUSB');
    await fetch(`${base}/api/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourceFolders: [sourceDir],
        backupFolders: [unpluggedBackup],
      }),
    });
    const unpluggedCopyRes = await fetch(`${base}/api/backup/copy-missing`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths: [formulaNamedFile] }),
    });
    assert.equal(unpluggedCopyRes.status, 400);
    assert.match((await unpluggedCopyRes.json()).error, /unavailable/);

    await fetch(`${base}/api/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourceFolders: [sourceDir],
        backupFolders: [backupDir],
      }),
    });

    const badJsonRes = await fetch(`${base}/api/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: '{invalid-json',
    });
    assert.equal(badJsonRes.status, 400);

    const badUriRes = await fetch(`${base}/api/quarantine/%E0%A4%A/restore`, { method: 'POST' });
    assert.equal(badUriRes.status, 400);

    const [scanA, scanB] = await Promise.all([
      fetch(`${base}/api/scan`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'source' }),
      }),
      fetch(`${base}/api/scan`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'source' }),
      }),
    ]);
    const scanStatuses = [scanA.status, scanB.status].sort();
    assert.deepEqual(scanStatuses, [202, 409]);

    const softDeleteDuringScan = await fetch(`${base}/api/soft-delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths: [path.join(sourceDir, 'bulk_0.jpg')] }),
    });
    assert.ok(softDeleteDuringScan.status === 409 || softDeleteDuringScan.status === 200);

    for (let i = 0; i < 60; i += 1) {
      const st = await (await fetch(`${base}/api/scan/status`)).json();
      if (!st.activeScan?.running) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    const bulkPaths = [];
    for (let i = 0; i < 40; i += 1) {
      bulkPaths.push(path.join(sourceDir, `bulk_${i}.jpg`));
    }
    const [copyA, copyB, cancelCopyActive] = await Promise.all([
      fetch(`${base}/api/backup/copy-missing`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paths: bulkPaths, async: true }),
      }),
      fetch(`${base}/api/backup/copy-missing`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paths: bulkPaths, async: true }),
      }),
      fetch(`${base}/api/backup/copy-cancel`, { method: 'POST' }),
    ]);
    assert.deepEqual([copyA.status, copyB.status].sort(), [202, 409]);
    assert.equal(cancelCopyActive.status, 200);

    for (let i = 0; i < 60; i += 1) {
      const st = await (await fetch(`${base}/api/backup/copy-status`)).json();
      if (!st.activeCopyJob?.running) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    const csvText = await (await fetch(`${base}/api/backup/export?format=csv`)).text();
    assert.ok(csvText.includes("'=SUM(A1).jpg"));

    await fetch(`${base}/api/scan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'source' }),
    });
  } finally {
    await app.close();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('HTTP server enforces cleared-URL API key reset, configured backup root indexing, non-object JSON 400s, and scan/mutation exclusion', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'immich-companion-reg-'));
  const dataDir = path.join(tempRoot, 'data');
  const sourceDir = path.join(tempRoot, 'Pictures');
  const realBackupTarget = path.join(tempRoot, 'RealBackupDrive');
  const symlinkBackupRoot = path.join(tempRoot, 'BackupLink');
  const backupSubfolderRoot = path.join(realBackupTarget, 'NestedTarget');

  await mkdir(sourceDir, { recursive: true });
  await mkdir(backupSubfolderRoot, { recursive: true });
  await symlink(realBackupTarget, symlinkBackupRoot);

  const picOne = path.join(sourceDir, 'one.jpg');
  const picTwo = path.join(sourceDir, 'two.jpg');
  await writeFile(picOne, 'regression-pic-one');
  await writeFile(picTwo, 'regression-pic-two');

  const mutationBatch = [];
  for (let i = 0; i < 40; i += 1) {
    const filePath = path.join(sourceDir, `mut_${i}.jpg`);
    await writeFile(filePath, `mutation-file-${i}`);
    mutationBatch.push(filePath);
  }

  const app = createCompanionApp({ dataDir });
  const { port } = await app.start(0, '127.0.0.1');
  const base = `http://127.0.0.1:${port}`;

  try {
    const remoteSave = await fetch(`${base}/api/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourceFolders: [sourceDir],
        backupFolders: [symlinkBackupRoot],
        immichUrl: 'https://immich.example.com',
        immichApiKey: 'remote-origin-key',
      }),
    });
    assert.equal(remoteSave.status, 200);
    assert.equal((await remoteSave.json()).config.hasImmichApiKey, true);

    const clearedUrlSave = await fetch(`${base}/api/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourceFolders: [sourceDir],
        backupFolders: [symlinkBackupRoot],
        immichUrl: '',
      }),
    });
    assert.equal(clearedUrlSave.status, 200);
    const clearedUrlData = await clearedUrlSave.json();
    assert.equal(clearedUrlData.config.hasImmichApiKey, false);
    assert.ok(clearedUrlData.warnings.some((w) => w.includes('API key was cleared')));

    await fetch(`${base}/api/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourceFolders: [sourceDir],
        backupFolders: [symlinkBackupRoot],
        immichUrl: 'https://immich.example.com',
        immichApiKey: 'remote-origin-key-2',
      }),
    });
    const omittedUrlSave = await fetch(`${base}/api/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourceFolders: [sourceDir],
        backupFolders: [symlinkBackupRoot],
      }),
    });
    assert.equal(omittedUrlSave.status, 200);
    const omittedUrlData = await omittedUrlSave.json();
    assert.equal(omittedUrlData.config.hasImmichApiKey, false);
    assert.ok(omittedUrlData.warnings.some((w) => w.includes('API key was cleared')));

    const nonObjectEndpoints = [
      '/api/scan',
      '/api/soft-delete',
      '/api/backup/copy-missing',
      '/api/quarantine/restore-batch',
      '/api/immich/test',
    ];
    for (const endpoint of nonObjectEndpoints) {
      for (const rawBody of ['null', '123', '[]']) {
        const res = await fetch(`${base}${endpoint}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: rawBody,
        });
        assert.equal(res.status, 400, `${endpoint} with body ${rawBody} should return 400`);
      }
    }

    const initialScan = await fetch(`${base}/api/scan?wait=true`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'all' }),
    });
    assert.equal(initialScan.status, 200);

    const symlinkCopyRes = await fetch(`${base}/api/backup/copy-missing`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        paths: [picOne],
        backupRoot: symlinkBackupRoot,
        targetSubfolder: 'Synced',
      }),
    });
    assert.equal(symlinkCopyRes.status, 200);
    assert.equal((await symlinkCopyRes.json()).copied.length, 1);

    const subfolderCopyRes = await fetch(`${base}/api/backup/copy-missing`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        paths: [picTwo],
        backupRoot: path.join(symlinkBackupRoot, 'NestedTarget'),
        targetSubfolder: 'SubSynced',
      }),
    });
    assert.equal(subfolderCopyRes.status, 200);
    assert.equal((await subfolderCopyRes.json()).copied.length, 1);

    const indexedBackupFiles = app.db.getFilesByScope('backup');
    assert.equal(indexedBackupFiles.length, 2);
    for (const row of indexedBackupFiles) {
      assert.equal(row.rootPath, symlinkBackupRoot);
    }

    const rescanBackup = await fetch(`${base}/api/scan?wait=true`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'backup' }),
    });
    assert.equal(rescanBackup.status, 200);
    const rescanData = await rescanBackup.json();
    assert.equal(rescanData.results[0].removedFiles, 0);
    assert.equal(rescanData.results[0].reusedFiles, 2);

    const softDeletePromise = fetch(`${base}/api/soft-delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths: mutationBatch, reason: 'concurrency-test' }),
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const scanDuringDelete = await fetch(`${base}/api/scan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'source' }),
    });
    const softDeleteRes = await softDeletePromise;
    assert.equal(softDeleteRes.status, 200);
    assert.ok(scanDuringDelete.status === 409 || scanDuringDelete.status === 202);
    if (scanDuringDelete.status === 409) {
      assert.match((await scanDuringDelete.json()).error, /soft-delete or restore is in progress/);
    }
  } finally {
    await app.close();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('GET /api/fs/browse and fs-utils browse helpers handle win32 paths, timeouts, truncation, hidden dirs, symlinks, and security headers', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'immich-companion-browse-'));
  const dataDir = path.join(tempRoot, 'data');
  const dirA = path.join(tempRoot, 'Folder 10');
  const dirB = path.join(tempRoot, 'Folder 2');
  const hiddenDir = path.join(tempRoot, '.secret-folder');
  const regularFile = path.join(tempRoot, 'photo.jpg');
  const symlinkTarget = path.join(tempRoot, 'TargetDir');
  const symlinkDir = path.join(tempRoot, 'LinkedDir');
  const brokenLink = path.join(tempRoot, 'BrokenLink');
  const fileLink = path.join(tempRoot, 'FileLink');

  await mkdir(dirA, { recursive: true });
  await mkdir(dirB, { recursive: true });
  await mkdir(hiddenDir, { recursive: true });
  await mkdir(symlinkTarget, { recursive: true });
  await writeFile(regularFile, 'image-bytes');
  await symlink(symlinkTarget, symlinkDir);
  await symlink(path.join(tempRoot, 'MissingTarget'), brokenLink);
  await symlink(regularFile, fileLink);

  const winCrumbs = buildPathBreadcrumbs('C:\\Users\\Alice\\Pictures', path.win32);
  assert.deepEqual(winCrumbs, [
    { label: 'C:\\', path: 'C:\\' },
    { label: 'Users', path: 'C:\\Users' },
    { label: 'Alice', path: 'C:\\Users\\Alice' },
    { label: 'Pictures', path: 'C:\\Users\\Alice\\Pictures' },
  ]);

  const relativeCrumbs = buildPathBreadcrumbs('foo/bar/baz', path.posix);
  assert.deepEqual(relativeCrumbs, [
    { label: 'foo', path: 'foo' },
    { label: 'bar', path: 'foo/bar' },
    { label: 'baz', path: 'foo/bar/baz' },
  ]);

  const posixBackslashCrumbs = buildPathBreadcrumbs('/tmp/my\\folder/sub', path.posix);
  assert.deepEqual(posixBackslashCrumbs, [
    { label: '/', path: '/' },
    { label: 'tmp', path: '/tmp' },
    { label: 'my\\folder', path: '/tmp/my\\folder' },
    { label: 'sub', path: '/tmp/my\\folder/sub' },
  ]);

  const winRoots = await getBrowseRoots({
    platform: 'win32',
    homedir: 'C:\\Users\\Alice',
    defaultPicturesDir: 'C:\\Users\\Alice\\Pictures',
    oneDriveDir: 'C:\\Users\\Alice\\OneDrive',
    timeoutMs: 25,
    accessImpl: async (candidate) => {
      if (candidate === 'Z:\\') {
        await new Promise((resolve) => setTimeout(resolve, 250));
        return;
      }
      if (
        [
          'C:\\',
          'E:\\',
          'C:\\Users\\Alice',
          'C:\\Users\\Alice\\Pictures',
          'C:\\Users\\Alice\\Desktop',
          'C:\\Users\\Alice\\OneDrive\\Pictures',
        ].includes(candidate)
      ) {
        return;
      }
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    },
    statImpl: async (candidate) => ({
      isDirectory: () => candidate !== 'C:\\Users\\Alice\\Desktop',
    }),
  });
  assert.deepEqual(
    winRoots.roots.map((r) => r.path),
    ['C:\\', 'E:\\'],
  );
  assert.deepEqual(
    winRoots.shortcuts.map((s) => s.label),
    ['Pictures', 'Home', 'OneDrive Pictures'],
  );

  const mockWinDirents = [
    { name: 'Photos 10', isDirectory: () => true },
    { name: 'Photos 2', isDirectory: () => true },
    { name: '$Recycle.Bin', isDirectory: () => true },
    { name: 'System Volume Information', isDirectory: () => true },
    { name: 'Recovery', isDirectory: () => true },
    { name: 'readme.txt', isDirectory: () => false },
  ];
  const winBrowseNested = await browseDirectory('C:\\Users\\Alice', {
    platform: 'win32',
    includeRoots: false,
    statImpl: async () => ({ isDirectory: () => true }),
    readdirImpl: async () => mockWinDirents,
  });
  assert.equal(winBrowseNested.platform, 'win32');
  assert.equal(winBrowseNested.currentPath, 'C:\\Users\\Alice');
  assert.equal(winBrowseNested.parentPath, 'C:\\Users');
  assert.equal(winBrowseNested.roots, null);
  assert.equal(winBrowseNested.shortcuts, null);
  assert.deepEqual(
    winBrowseNested.directories.map((d) => d.path),
    ['C:\\Users\\Alice\\Photos 2', 'C:\\Users\\Alice\\Photos 10'],
  );
  assert.equal(winBrowseNested.breadcrumbs[0].path, 'C:\\');

  const winBrowseRoot = await browseDirectory('C:', {
    platform: 'win32',
    showHidden: true,
    includeRoots: false,
    statImpl: async () => ({ isDirectory: () => true }),
    readdirImpl: async () => mockWinDirents,
  });
  assert.equal(winBrowseRoot.currentPath, 'C:\\');
  assert.equal(winBrowseRoot.parentPath, null);
  assert.ok(winBrowseRoot.directories.some((d) => d.name === '$Recycle.Bin'));
  assert.ok(winBrowseRoot.directories.some((d) => d.name === 'System Volume Information'));

  const hugeDirents = Array.from({ length: 2005 }, (_, i) => ({
    name: `Dir_${i}`,
    isDirectory: () => true,
  }));
  const truncatedBrowse = await browseDirectory('/many', {
    platform: 'posix',
    includeRoots: false,
    statImpl: async () => ({ isDirectory: () => true }),
    readdirImpl: async () => hugeDirents,
  });
  assert.equal(truncatedBrowse.truncated, true);
  assert.equal(truncatedBrowse.totalDirectories, 2005);
  assert.equal(truncatedBrowse.directories.length, 2000);

  await assert.rejects(
    () =>
      browseDirectory(tempRoot, {
        includeRoots: false,
        statImpl: async () => {
          throw Object.assign(new Error('denied'), { code: 'EACCES' });
        },
      }),
    (err) => err.statusCode === 403,
  );
  await assert.rejects(
    () =>
      browseDirectory(tempRoot, {
        includeRoots: false,
        statImpl: async () => {
          throw Object.assign(new Error('io error'), { code: 'EIO' });
        },
      }),
    (err) => err.statusCode === 400,
  );
  await assert.rejects(
    () =>
      browseDirectory(tempRoot, {
        includeRoots: false,
        readdirImpl: async () => {
          throw Object.assign(new Error('denied'), { code: 'EPERM' });
        },
      }),
    (err) => err.statusCode === 403,
  );
  await assert.rejects(
    () =>
      browseDirectory(tempRoot, {
        includeRoots: false,
        readdirImpl: async () => {
          throw Object.assign(new Error('io error'), { code: 'EIO' });
        },
      }),
    (err) => err.statusCode === 400,
  );

  const app = createCompanionApp({ dataDir });
  const { port } = await app.start(0, '127.0.0.1');
  const base = `http://127.0.0.1:${port}`;

  try {
    assert.equal((await fetch(`${base}/api/fs/browse`, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
    assert.equal((await fetch(`${base}/api/fs/browse`, { headers: { 'Sec-Fetch-Site': 'same-site' } })).status, 403);
    const noCorsRes = await rawHttpRequest({
      port,
      reqPath: '/api/fs/browse',
      headers: { Host: `127.0.0.1:${port}`, 'Sec-Fetch-Mode': 'no-cors' },
    });
    assert.equal(noCorsRes.status, 403);
    assert.equal((await fetch(`${base}/api/fs/browse`, { headers: { Origin: 'https://evil.example' } })).status, 403);
    const rebindRes = await rawHttpRequest({ port, reqPath: '/api/fs/browse', headers: { Host: 'evil.example' } });
    assert.equal(rebindRes.status, 403);

    assert.equal((await fetch(`${base}/api/fs/browse`, { headers: { 'Sec-Fetch-Site': 'same-origin' } })).status, 200);
    const defaultRes = await fetch(`${base}/api/fs/browse`, { headers: { 'Sec-Fetch-Site': 'none' } });
    assert.equal(defaultRes.status, 200);
    const defaultData = await defaultRes.json();
    assert.ok(defaultData.currentPath);
    assert.ok(Array.isArray(defaultData.roots));
    assert.ok(Array.isArray(defaultData.breadcrumbs));
    assert.equal(defaultData.platform, process.platform);

    const listRes = await fetch(
      `${base}/api/fs/browse?path=${encodeURIComponent(tempRoot)}&includeRoots=false`,
    );
    assert.equal(listRes.status, 200);
    const listData = await listRes.json();
    assert.equal(listData.currentPath, tempRoot);
    assert.equal(listData.parentPath, path.dirname(tempRoot));
    assert.equal(listData.roots, null);
    assert.equal(listData.shortcuts, null);
    const names = listData.directories.map((d) => d.name);
    assert.ok(names.indexOf('Folder 2') < names.indexOf('Folder 10'));
    assert.equal(names.includes('.secret-folder'), false);
    assert.equal(names.includes('photo.jpg'), false);
    assert.equal(names.includes('LinkedDir'), false);

    const hiddenRes = await fetch(
      `${base}/api/fs/browse?path=${encodeURIComponent(tempRoot)}&showHidden=true&refreshRoots=true`,
    );
    assert.equal(hiddenRes.status, 200);
    const hiddenData = await hiddenRes.json();
    assert.ok(Array.isArray(hiddenData.roots));
    assert.ok(hiddenData.directories.some((d) => d.name === '.secret-folder'));
    assert.equal(
      hiddenData.directories.some((d) => d.name === 'LinkedDir'),
      false,
    );

    const rootDirRes = await fetch(`${base}/api/fs/browse?path=${encodeURIComponent(path.parse(tempRoot).root)}&includeRoots=false`);
    assert.equal(rootDirRes.status, 200);
    assert.equal((await rootDirRes.json()).parentPath, null);

    assert.equal(
      (await fetch(`${base}/api/fs/browse?path=${encodeURIComponent(path.join(tempRoot, 'DoesNotExist'))}`)).status,
      404,
    );
    assert.equal((await fetch(`${base}/api/fs/browse?path=${encodeURIComponent(brokenLink)}`)).status, 404);
    assert.equal((await fetch(`${base}/api/fs/browse?path=${encodeURIComponent(regularFile)}`)).status, 400);
    assert.equal((await fetch(`${base}/api/fs/browse?path=${encodeURIComponent(fileLink)}`)).status, 400);
  } finally {
    await app.close();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('HTTP server recovers interrupted scans on startup, exposes resumableScan, and supports POST /api/scan resume', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'immich-companion-scan-resume-'));
  const dataDir = path.join(tempRoot, 'data');
  const sourceDir = path.join(tempRoot, 'Pictures');
  const backupDir = path.join(tempRoot, 'Backup');

  await mkdir(sourceDir, { recursive: true });
  await mkdir(backupDir, { recursive: true });
  await writeFile(path.join(sourceDir, 'one.jpg'), 'pic-one');
  await writeFile(path.join(sourceDir, 'two.jpg'), 'pic-two');
  await writeFile(path.join(backupDir, 'one.jpg'), 'pic-one');

  const firstApp = createCompanionApp({ dataDir });
  const { port: port1 } = await firstApp.start(0, '127.0.0.1');
  const base1 = `http://127.0.0.1:${port1}`;

  try {
    await fetch(`${base1}/api/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourceFolders: [sourceDir],
        backupFolders: [backupDir],
      }),
    });

    const noResumeRes = await fetch(`${base1}/api/scan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ resume: true }),
    });
    assert.equal(noResumeRes.status, 400);

    await fetch(`${base1}/api/scan?wait=true`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'backup' }),
    });

    firstApp.db.insertScanRecord({
      id: 'orphaned-source-scan',
      scope: 'source',
      roots: [sourceDir],
      startedAt: new Date().toISOString(),
      discoveredFiles: 2,
      totalFiles: 1,
      hashedFiles: 1,
      status: 'running',
    });
  } finally {
    await firstApp.close();
  }

  const restartedApp = createCompanionApp({ dataDir });
  const { port: port2 } = await restartedApp.start(0, '127.0.0.1');
  const base2 = `http://127.0.0.1:${port2}`;

  try {
    const overview = await (await fetch(`${base2}/api/overview`)).json();
    assert.ok(overview.resumableScan);
    assert.equal(overview.resumableScan.scope, 'source');
    assert.equal(overview.resumableScan.status, 'interrupted');
    assert.equal(overview.resumableScan.indexedSoFar, 1);
    assert.equal(overview.resumableScan.discoveredFiles, 2);

    const statusBefore = await (await fetch(`${base2}/api/scan/status`)).json();
    assert.equal(statusBefore.resumableScan.scope, 'source');

    const resumeRes = await fetch(`${base2}/api/scan?wait=true`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ resume: true }),
    });
    assert.equal(resumeRes.status, 200);
    const resumeData = await resumeRes.json();
    assert.equal(resumeData.results.length, 1);
    assert.equal(resumeData.results[0].scope, 'source');
    assert.equal(resumeData.results[0].status, 'completed');
    assert.equal(resumeData.results[0].totalFiles, 2);

    const statusAfter = await (await fetch(`${base2}/api/scan/status`)).json();
    assert.equal(statusAfter.resumableScan, null);
  } finally {
    await restartedApp.close();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('HTTP server enforces scan validation, active cancel, resume 409 locks, Scan All multi-scope resume, eligible-scope filtering, and unavailable status', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'immich-companion-scan-api-'));
  const dataDir = path.join(tempRoot, 'data');
  const sourceDir = path.join(tempRoot, 'Pictures');
  const backupDir = path.join(tempRoot, 'Backup');
  const missingDrive = path.join(tempRoot, 'UnpluggedDrive');

  await mkdir(sourceDir, { recursive: true });
  await mkdir(backupDir, { recursive: true });

  const largePayload = Buffer.alloc(4 * 1024 * 1024, 0x33);
  for (let i = 0; i < 8; i += 1) {
    await writeFile(path.join(sourceDir, `large_${i}.jpg`), largePayload);
  }
  for (let i = 0; i < 40; i += 1) {
    await writeFile(path.join(sourceDir, `pic_${i}.jpg`), `photo-data-${i}`);
  }
  await writeFile(path.join(backupDir, 'backup_one.jpg'), 'backup-data-1');

  const app = createCompanionApp({ dataDir });
  const { port } = await app.start(0, '127.0.0.1');
  const base = `http://127.0.0.1:${port}`;

  try {
    await fetch(`${base}/api/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourceFolders: [sourceDir],
        backupFolders: [],
      }),
    });

    const badScopeRes = await fetch(`${base}/api/scan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'bogus' }),
    });
    assert.equal(badScopeRes.status, 400);

    const noResumableExplicit = await fetch(`${base}/api/scan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'source', resume: true }),
    });
    assert.equal(noResumableExplicit.status, 400);

    const sourceOnlyAllRes = await fetch(`${base}/api/scan?wait=true`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'all' }),
    });
    assert.equal(sourceOnlyAllRes.status, 200);
    const sourceOnlyAllData = await sourceOnlyAllRes.json();
    assert.equal(sourceOnlyAllData.status, 'completed');
    assert.equal(sourceOnlyAllData.results.length, 1);
    assert.equal(sourceOnlyAllData.results[0].scope, 'source');

    await fetch(`${base}/api/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourceFolders: [sourceDir],
        backupFolders: [backupDir],
      }),
    });

    for (let i = 0; i < 8; i += 1) {
      await writeFile(path.join(sourceDir, `fresh_${i}.jpg`), Buffer.alloc(6 * 1024 * 1024, 0x44 + i));
    }

    const startAsyncRes = await fetch(`${base}/api/scan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'all' }),
    });
    assert.equal(startAsyncRes.status, 202);

    const resumeWhileRunningRes = await fetch(`${base}/api/scan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ resume: true }),
    });
    assert.equal(resumeWhileRunningRes.status, 409);

    const cancelActiveRes = await fetch(`${base}/api/scan/cancel`, { method: 'POST' });
    assert.equal(cancelActiveRes.status, 200);
    const cancelActiveData = await cancelActiveRes.json();
    assert.equal(cancelActiveData.cancelled, true);

    for (let i = 0; i < 100; i += 1) {
      const st = await (await fetch(`${base}/api/scan/status`)).json();
      if (!st.activeScan?.running) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    const statusAfterCancel = await (await fetch(`${base}/api/scan/status`)).json();
    assert.equal(statusAfterCancel.activeScan.running, false);
    assert.ok(statusAfterCancel.resumableScan);
    assert.equal(statusAfterCancel.resumableScan.status, 'cancelled');

    const now = Date.now();
    app.db.insertScanRecord({
      id: 'all-step1-cancel',
      scope: 'source',
      requestedScope: 'all',
      roots: [sourceDir],
      startedAt: new Date(now + 1000).toISOString(),
      finishedAt: new Date(now + 1100).toISOString(),
      discoveredFiles: 56,
      totalFiles: 10,
      hashedFiles: 10,
      status: 'cancelled',
    });
    const step1Status = await (await fetch(`${base}/api/scan/status`)).json();
    assert.equal(step1Status.resumableScan.scope, 'all');
    assert.deepEqual(step1Status.resumableScan.scopes, ['source', 'backup']);

    const resumeAllRes = await fetch(`${base}/api/scan?wait=true`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ resume: true }),
    });
    assert.equal(resumeAllRes.status, 200);
    const resumeAllData = await resumeAllRes.json();
    assert.equal(resumeAllData.status, 'completed');
    assert.equal(resumeAllData.results.length, 2);
    assert.deepEqual(
      resumeAllData.results.map((r) => r.scope),
      ['source', 'backup'],
    );

    app.db.insertScanRecord({
      id: 'all-step2-cancel',
      scope: 'backup',
      requestedScope: 'all',
      roots: [backupDir],
      startedAt: new Date(now + 2000).toISOString(),
      finishedAt: new Date(now + 2100).toISOString(),
      discoveredFiles: 5,
      totalFiles: 1,
      hashedFiles: 1,
      status: 'cancelled',
    });
    const step2Status = await (await fetch(`${base}/api/scan/status`)).json();
    assert.equal(step2Status.resumableScan.scope, 'backup');
    assert.deepEqual(step2Status.resumableScan.scopes, ['backup']);

    const copyPaths = Array.from({ length: 8 }, (_, idx) => path.join(sourceDir, `large_${idx}.jpg`));
    const copyStartRes = await fetch(`${base}/api/backup/copy-missing`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths: copyPaths, async: true }),
    });
    assert.equal(copyStartRes.status, 202);
    const resumeDuringCopyRes = await fetch(`${base}/api/scan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ resume: true }),
    });
    assert.equal(resumeDuringCopyRes.status, 409);

    for (let i = 0; i < 120; i += 1) {
      const st = await (await fetch(`${base}/api/backup/copy-status`)).json();
      if (!st.activeCopyJob?.running) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    app.db.insertScanRecord({
      id: 'both-cancelled-source',
      scope: 'source',
      requestedScope: 'source',
      roots: [sourceDir],
      startedAt: new Date(now + 3000).toISOString(),
      finishedAt: new Date(now + 3100).toISOString(),
      discoveredFiles: 56,
      totalFiles: 5,
      hashedFiles: 5,
      status: 'cancelled',
    });
    const bothStatus = await (await fetch(`${base}/api/scan/status`)).json();
    assert.equal(bothStatus.resumableScan.scope, 'all');
    assert.deepEqual(bothStatus.resumableScan.scopes, ['source', 'backup']);

    await fetch(`${base}/api/scan?wait=true`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'source' }),
    });
    app.db.deleteScopeFilesNotInRoots('backup', []);
    app.db.insertScanRecord({
      id: 'backup-cancelled-then-removed',
      scope: 'backup',
      requestedScope: 'backup',
      roots: [backupDir],
      startedAt: new Date(now + 4000).toISOString(),
      finishedAt: new Date(now + 4100).toISOString(),
      discoveredFiles: 2,
      totalFiles: 0,
      hashedFiles: 0,
      status: 'cancelled',
    });
    await fetch(`${base}/api/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourceFolders: [sourceDir],
        backupFolders: [],
      }),
    });
    const filteredOutStatus = await (await fetch(`${base}/api/scan/status`)).json();
    assert.equal(filteredOutStatus.resumableScan, null);

    await fetch(`${base}/api/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourceFolders: [sourceDir],
        backupFolders: [missingDrive],
      }),
    });
    const unavailableRes = await fetch(`${base}/api/scan?wait=true`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'backup' }),
    });
    assert.equal(unavailableRes.status, 200);
    const unavailableData = await unavailableRes.json();
    assert.equal(unavailableData.status, 'unavailable');
    assert.equal(unavailableData.results[0].status, 'unavailable');
  } finally {
    await app.close();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('GET /api/duplicates/exact enforces default limit=50, clamping, non-numeric fallbacks, multi-page pagination, and filter forwarding', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'immich-companion-exact-api-'));
  const prefDir = path.join(tempRoot, 'Preferred');
  const otherDir = path.join(tempRoot, 'Other');
  const dataDir = path.join(tempRoot, 'data');
  await mkdir(prefDir, { recursive: true });
  await mkdir(otherDir, { recursive: true });

  const app = createCompanionApp({ dataDir });
  const { port } = await app.start(0, '127.0.0.1');
  const base = `http://127.0.0.1:${port}`;

  try {
    await fetch(`${base}/api/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourceFolders: [prefDir, otherDir],
        preferredFolders: [prefDir],
      }),
    });

    app.db.runInTransaction(() => {
      for (let i = 0; i < 65; i += 1) {
        const sha = String(i).padStart(64, 'a');
        const isVideo = i % 5 === 0;
        const ext = isVideo ? '.mp4' : '.jpg';
        const mediaType = isVideo ? 'video' : 'image';
        const dirA = i % 2 === 0 ? prefDir : otherDir;
        const dirB = i % 3 === 0 ? otherDir : dirA;
        const nameA = `item_${String(i).padStart(2, '0')}${ext}`;
        const nameB = `item_${String(i).padStart(2, '0')}_copy${ext}`;
        app.db.upsertFile({
          path: path.join(dirA, nameA),
          scope: 'source',
          rootPath: dirA,
          relativePath: nameA,
          fileName: nameA,
          ext,
          mediaType,
          size: 5000 + i * 50,
          mtimeMs: 1_700_000_000_000 + i,
          birthtimeMs: 1_700_000_000_000 + i,
          sha256: sha,
          scanId: 'api-page-scan',
          updatedAt: '2026-01-01T00:00:00.000Z',
        });
        app.db.upsertFile({
          path: path.join(dirB, nameB),
          scope: 'source',
          rootPath: dirB,
          relativePath: nameB,
          fileName: nameB,
          ext,
          mediaType,
          size: 5000 + i * 50,
          mtimeMs: 1_700_000_000_001 + i,
          birthtimeMs: 1_700_000_000_001 + i,
          sha256: sha,
          scanId: 'api-page-scan',
          updatedAt: '2026-01-01T00:00:00.000Z',
        });
      }
    });

    const defRes = await (await fetch(`${base}/api/duplicates/exact`)).json();
    assert.equal(defRes.summary.limit, 50);
    assert.equal(defRes.summary.offset, 0);
    assert.equal(defRes.summary.totalGroups, 65);
    assert.equal(defRes.groups.length, 50);
    assert.equal(defRes.summary.hasMore, true);

    const page2Res = await (await fetch(`${base}/api/duplicates/exact?limit=50&offset=50`)).json();
    assert.equal(page2Res.summary.offset, 50);
    assert.equal(page2Res.groups.length, 15);
    assert.equal(page2Res.summary.hasMore, false);

    const clampedLow = await (await fetch(`${base}/api/duplicates/exact?limit=0&offset=-5`)).json();
    assert.equal(clampedLow.summary.limit, 1);
    assert.equal(clampedLow.summary.offset, 0);
    assert.equal(clampedLow.groups.length, 1);

    const clampedHigh = await (await fetch(`${base}/api/duplicates/exact?limit=5000&offset=9999999`)).json();
    assert.equal(clampedHigh.summary.limit, 1000);
    assert.equal(clampedHigh.summary.offset, 1_000_000);
    assert.equal(clampedHigh.groups.length, 0);
    assert.equal(clampedHigh.summary.hasMore, false);

    const nonNumeric = await (await fetch(`${base}/api/duplicates/exact?limit=abc&offset=xyz`)).json();
    assert.equal(nonNumeric.summary.limit, 50);
    assert.equal(nonNumeric.summary.offset, 0);
    assert.equal(nonNumeric.groups.length, 50);

    const filtered = await (
      await fetch(`${base}/api/duplicates/exact?mediaType=video&onlyWithPreferred=true&onlyCrossFolder=true`)
    ).json();
    assert.ok(filtered.summary.filteredGroups > 0);
    assert.ok(filtered.groups.every((g) => g.mediaType === 'video' && g.hasPreferred && g.spansMultipleFolders));

    const searchRes = await (await fetch(`${base}/api/duplicates/exact?search=item_10`)).json();
    assert.equal(searchRes.summary.filteredGroups, 1);

    const invalidTypeRes = await (await fetch(`${base}/api/duplicates/exact?mediaType=audio`)).json();
    assert.equal(invalidTypeRes.summary.filteredGroups, 0);
    assert.equal(invalidTypeRes.groups.length, 0);
  } finally {
    await app.close();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('Stage 1 API covers /api/duplicates/folders, /api/duplicates/bulk-plan, /api/duplicates/bulk-soft-delete, cancel, and 409 locks', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'immich-companion-stage1-api-'));
  const prefDir = path.join(tempRoot, 'Preferred');
  const fullMirror = path.join(tempRoot, 'Downloads', 'FullMirror');
  const partialDump = path.join(tempRoot, 'Downloads', 'PartialDump');
  const dataDir = path.join(tempRoot, 'data');
  await mkdir(prefDir, { recursive: true });
  await mkdir(fullMirror, { recursive: true });
  await mkdir(partialDump, { recursive: true });

  const buf1 = Buffer.from('photo-payload-one-111111');
  const buf2 = Buffer.from('photo-payload-two-222222');
  const bufUnique = Buffer.from('unique-photo-only-in-partial');

  await writeFile(path.join(prefDir, 'a.jpg'), buf1);
  await writeFile(path.join(prefDir, 'a (1).jpg'), buf1);
  await writeFile(path.join(prefDir, 'b.jpg'), buf2);
  await writeFile(path.join(fullMirror, 'a.jpg'), buf1);
  await writeFile(path.join(fullMirror, 'b.jpg'), buf2);
  await writeFile(path.join(partialDump, 'b.jpg'), buf2);
  await writeFile(path.join(partialDump, 'unique.jpg'), bufUnique);

  const app = createCompanionApp({ dataDir });
  const { port } = await app.start(0, '127.0.0.1');
  const base = `http://127.0.0.1:${port}`;

  try {
    await fetch(`${base}/api/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourceFolders: [prefDir, path.join(tempRoot, 'Downloads')],
        preferredFolders: [prefDir],
      }),
    });

    await fetch(`${base}/api/scan?wait=true`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'source' }),
    });

    const copyNamesRes = await (
      await fetch(`${base}/api/duplicates/exact?onlySameFolderCopyNames=true`)
    ).json();
    assert.equal(copyNamesRes.summary.filteredGroups, 1);
    assert.equal(copyNamesRes.groups[0].files[0].fileName, 'a.jpg');

    const foldersRes = await (
      await fetch(`${base}/api/duplicates/folders?onlyRedundant=true&sortBy=bytes`)
    ).json();
    assert.ok(foldersRes.summary.totalRedundantFolders >= 1);
    assert.ok(foldersRes.folders.some((f) => f.folderPath === fullMirror && f.isFullyRedundant === true));
    assert.ok(foldersRes.pairs.length >= 1);
    assert.equal(foldersRes.pairs[0].folderA, prefDir);
    assert.equal(foldersRes.pairs[0].folderAIsPreferred, true);

    const invalidPlanRes = await fetch(`${base}/api/duplicates/bulk-plan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'invalid' }),
    });
    assert.equal(invalidPlanRes.status, 400);

    const folderPlanRes = await fetch(`${base}/api/duplicates/bulk-plan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'folder', folderPath: partialDump, includeSubtrees: false }),
    });
    assert.equal(folderPlanRes.status, 200);
    const folderPlan = await folderPlanRes.json();
    assert.equal(folderPlan.fileCount, 1);
    assert.equal('paths' in folderPlan, false);
    assert.equal(folderPlan.samplePaths[0], path.join(partialDump, 'b.jpg'));

    const execMirrorRes = await fetch(`${base}/api/duplicates/bulk-soft-delete?wait=true`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'folder', folderPath: fullMirror, includeSubtrees: false }),
    });
    assert.equal(execMirrorRes.status, 200);
    const execMirror = await execMirrorRes.json();
    assert.equal(execMirror.started, true);
    assert.equal(execMirror.deletedCount, 2);
    assert.ok(execMirror.batchId);

    const statusRes = await (await fetch(`${base}/api/soft-delete/status`)).json();
    assert.equal(statusRes.activeDeleteJob.running, false);
    assert.equal(statusRes.activeDeleteJob.result.deletedCount, 2);

    const noopCancel = await (await fetch(`${base}/api/soft-delete/cancel`, { method: 'POST' })).json();
    assert.equal(noopCancel.cancelled, false);

    const emptyExec = await (
      await fetch(`${base}/api/duplicates/bulk-soft-delete?wait=true`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'folder', folderPath: fullMirror, includeSubtrees: false }),
      })
    ).json();
    assert.equal(emptyExec.started, false);
    assert.equal(emptyExec.fileCount, 0);

    const execCopyNames = await (
      await fetch(`${base}/api/duplicates/bulk-soft-delete?wait=true`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'all-matching', onlySameFolderCopyNames: true }),
      })
    ).json();
    assert.equal(execCopyNames.started, true);
    assert.equal(execCopyNames.deletedCount, 1);

    const execPair = await (
      await fetch(`${base}/api/duplicates/bulk-soft-delete?wait=true`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'folder-pair', keepFolder: prefDir, deleteFolder: partialDump }),
      })
    ).json();
    assert.equal(execPair.started, true);
    assert.equal(execPair.deletedCount, 1);

    const afterCleanExact = await (await fetch(`${base}/api/duplicates/exact`)).json();
    assert.equal(afterCleanExact.summary.totalGroups, 0);

    const restoreBatchRes = await fetch(`${base}/api/quarantine/restore-batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ batchId: execMirror.batchId }),
    });
    assert.equal(restoreBatchRes.status, 200);
    assert.equal((await restoreBatchRes.json()).restored.length, 2);

    const foldersAfterRestore = await (await fetch(`${base}/api/duplicates/folders`)).json();
    assert.ok(Array.isArray(foldersAfterRestore.folderSets));
    const competingSet = foldersAfterRestore.folderSets.find(
      (s) => s.kind === 'competing' && s.folders.some((f) => f.folderPath === prefDir),
    );
    assert.ok(competingSet);
    assert.deepEqual(competingSet.defaultKeepFolders, [prefDir]);
    assert.deepEqual(competingSet.defaultDeleteFolders, [fullMirror]);

    const invalidSetsRes = await fetch(`${base}/api/duplicates/bulk-plan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'folder-sets',
        selections: [{ keepFolders: [prefDir], deleteFolders: [prefDir] }],
      }),
    });
    assert.equal(invalidSetsRes.status, 400);

    const planSetsRes = await fetch(`${base}/api/duplicates/bulk-plan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'folder-sets',
        selections: [{ keepFolders: [prefDir], deleteFolders: [fullMirror], includeSubtrees: false }],
      }),
    });
    assert.equal(planSetsRes.status, 200);
    const planSets = await planSetsRes.json();
    assert.equal(planSets.fileCount, 2);
    assert.ok(planSets.planToken);

    const tokenlessExec = await fetch(`${base}/api/duplicates/bulk-soft-delete?wait=true`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'folder-sets',
        selections: [{ keepFolders: [prefDir], deleteFolders: [fullMirror], includeSubtrees: false }],
      }),
    });
    assert.equal(tokenlessExec.status, 400);

    const staleExec = await fetch(`${base}/api/duplicates/bulk-soft-delete?wait=true`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'folder-sets',
        selections: [{ keepFolders: [prefDir], deleteFolders: [fullMirror], includeSubtrees: false }],
        expectedPlanToken: 'stale-token',
      }),
    });
    assert.equal(staleExec.status, 409);

    const execSets = await (
      await fetch(`${base}/api/duplicates/bulk-soft-delete?wait=true`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'folder-sets',
          selections: [{ keepFolders: [prefDir], deleteFolders: [fullMirror], includeSubtrees: false }],
          expectedPlanToken: planSets.planToken,
        }),
      })
    ).json();
    assert.equal(execSets.started, true);
    assert.equal(execSets.deletedCount, 2);
    assert.equal(execSets.removedFolderCount, 1);
  } finally {
    await app.close();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('Stage 1 API enforces async 202 lifecycle, active cancel, all 409 locks, stale planToken 409, param clamping, non-object 400s, recycle-bin platform guard, Immich rescan, and clean close()', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'immich-companion-stage1-locks-'));
  const prefDir = path.join(tempRoot, 'Preferred');
  const dupDir = path.join(tempRoot, 'DupBatch');
  const dupDir2 = path.join(tempRoot, 'DupBatch2');
  const dataDir = path.join(tempRoot, 'data');
  await mkdir(prefDir, { recursive: true });
  await mkdir(dupDir, { recursive: true });
  await mkdir(dupDir2, { recursive: true });

  const fileCount = 260;
  for (let i = 0; i < fileCount; i += 1) {
    const content = Buffer.from(`stage1-lock-payload-${String(i).padStart(4, '0')}`);
    await writeFile(path.join(prefDir, `img_${i}.jpg`), content);
    await writeFile(path.join(dupDir, `img_${i}.jpg`), content);
    await writeFile(path.join(dupDir2, `img_${i}.jpg`), content);
  }

  let immichScanCalls = 0;
  const mockFetch = async (url, options) => {
    const u = String(url);
    if (u.endsWith('/api/libraries')) {
      return new Response(JSON.stringify([{ id: 'lib-1', name: 'Main', assetCount: 100, importPaths: ['/mnt'] }]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (u.endsWith('/api/libraries/lib-1/scan') && options?.method === 'POST') {
      immichScanCalls += 1;
      return new Response(null, { status: 204 });
    }
    return new Response('not found', { status: 404 });
  };

  const app = createCompanionApp({ dataDir, fetchImpl: mockFetch });
  const { port } = await app.start(0, '127.0.0.1');
  const base = `http://127.0.0.1:${port}`;

  try {
    await fetch(`${base}/api/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourceFolders: [prefDir, dupDir, dupDir2],
        preferredFolders: [prefDir],
        immichUrl: 'http://immich.local',
        immichApiKey: 'test-key',
        autoScanImmichAfterDelete: true,
      }),
    });

    await fetch(`${base}/api/scan?wait=true`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'source' }),
    });

    for (const endpoint of ['/api/duplicates/bulk-plan', '/api/duplicates/bulk-soft-delete']) {
      for (const badBody of ['[]', '"hello"', 'null', '123']) {
        const res = await fetch(`${base}${endpoint}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: badBody,
        });
        assert.equal(res.status, 400);
      }
    }

    const clampedFolders = await (
      await fetch(`${base}/api/duplicates/folders?limit=0&offset=-10&pairLimit=0&pairOffset=-5&sortBy=bogus`)
    ).json();
    assert.equal(clampedFolders.summary.limit, 1);
    assert.equal(clampedFolders.summary.offset, 0);
    assert.equal(clampedFolders.summary.pairLimit, 1);
    assert.equal(clampedFolders.summary.pairOffset, 0);
    assert.equal(clampedFolders.folders.length, 1);
    assert.equal(clampedFolders.pairs.length, 1);

    const sizeSorted = await (
      await fetch(`${base}/api/duplicates/folders?sortBy=size&pairSearch=DupBatch2&pairLimit=10&pairOffset=0`)
    ).json();
    assert.ok(sizeSorted.folders.length >= 2);
    assert.equal(sizeSorted.summary.filteredPairs, 2);
    assert.equal(sizeSorted.summary.totalPairs, 3);

    if (process.platform !== 'win32') {
      const rbRes = await fetch(`${base}/api/duplicates/bulk-soft-delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'folder', folderPath: dupDir, deleteMode: 'recycle-bin' }),
      });
      assert.equal(rbRes.status, 400);
    }

    const planRes = await fetch(`${base}/api/duplicates/bulk-plan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'folder', folderPath: dupDir, includeSubtrees: false }),
    });
    assert.equal(planRes.status, 200);
    const plan = await planRes.json();
    assert.equal(plan.fileCount, fileCount);
    assert.equal('paths' in plan, false);
    assert.equal('expectedSha256ByPath' in plan, false);
    assert.equal(typeof plan.planToken, 'string');

    const staleTokenRes = await fetch(`${base}/api/duplicates/bulk-soft-delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'folder',
        folderPath: dupDir,
        includeSubtrees: false,
        expectedPlanToken: 'stale-token-mismatch',
      }),
    });
    assert.equal(staleTokenRes.status, 409);

    const seedDelRes = await fetch(`${base}/api/soft-delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths: [path.join(dupDir2, 'img_0.jpg')], reason: 'seed-quarantine' }),
    });
    assert.equal(seedDelRes.status, 200);
    const seedDel = await seedDelRes.json();
    const seedEntryId = seedDel.deleted[0].id;
    const seedBatchId = seedDel.batchId;

    const startRes = await fetch(`${base}/api/duplicates/bulk-soft-delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'folder',
        folderPath: dupDir,
        includeSubtrees: false,
        expectedPlanToken: plan.planToken,
      }),
    });
    assert.equal(startRes.status, 202);
    const startData = await startRes.json();
    assert.equal(startData.started, true);
    assert.equal(startData.activeDeleteJob.running, true);

    const [overlapBulk, overlapSingle, overlapRestore, overlapRestoreBatch, overlapScan] = await Promise.all([
      fetch(`${base}/api/duplicates/bulk-soft-delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'folder', folderPath: dupDir2, includeSubtrees: false }),
      }),
      fetch(`${base}/api/soft-delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paths: [path.join(dupDir2, 'img_1.jpg')] }),
      }),
      fetch(`${base}/api/quarantine/${encodeURIComponent(seedEntryId)}/restore`, { method: 'POST' }),
      fetch(`${base}/api/quarantine/restore-batch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ batchId: seedBatchId }),
      }),
      fetch(`${base}/api/scan`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'source' }),
      }),
    ]);
    assert.equal(overlapBulk.status, 409);
    assert.equal(overlapSingle.status, 409);
    assert.equal(overlapRestore.status, 409);
    assert.equal(overlapRestoreBatch.status, 409);
    assert.equal(overlapScan.status, 409);

    const cancelRes = await fetch(`${base}/api/soft-delete/cancel`, { method: 'POST' });
    assert.equal(cancelRes.status, 200);
    const cancelData = await cancelRes.json();
    assert.equal(cancelData.cancelled, true);

    let finalJob = null;
    for (let i = 0; i < 80; i += 1) {
      const st = await (await fetch(`${base}/api/soft-delete/status`)).json();
      if (!st.activeDeleteJob?.running) {
        finalJob = st.activeDeleteJob;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.ok(finalJob);
    assert.equal(finalJob.running, false);
    assert.equal(finalJob.result.cancelled, true);
    assert.ok(finalJob.result.deletedCount < fileCount);
    if (finalJob.result.deletedCount > 0) {
      assert.equal(finalJob.result.immichScanTriggered, true);
      assert.ok(immichScanCalls >= 1);
    }

    const scanAsync = await fetch(`${base}/api/scan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'source' }),
    });
    assert.equal(scanAsync.status, 202);
    const bulkDuringScan = await fetch(`${base}/api/duplicates/bulk-soft-delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'folder', folderPath: dupDir2, includeSubtrees: false }),
    });
    assert.equal(bulkDuringScan.status, 409);
    for (let i = 0; i < 80; i += 1) {
      const st = await (await fetch(`${base}/api/scan/status`)).json();
      if (!st.activeScan?.running) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    const startForClose = await fetch(`${base}/api/duplicates/bulk-soft-delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'folder', folderPath: dupDir2, includeSubtrees: false }),
    });
    assert.equal(startForClose.status, 202);
    await app.close();
  } finally {
    await app.close().catch(() => {});
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('Stage 2 API covers mirror-plan, mirror-delete, mirror-dismiss, 409 locks, stale planToken, backup restore without Immich rescan, disconnected purge 400, and audit filtering', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'immich-companion-mirror-api-'));
  const pcRoot = path.join(tempRoot, 'PC');
  const backupRoot = path.join(tempRoot, 'Backup');
  const quarantineDir = path.join(tempRoot, 'Quarantine');
  const dataDir = path.join(tempRoot, 'data');

  await mkdir(path.join(pcRoot, 'Keep'), { recursive: true });
  await mkdir(path.join(pcRoot, 'Dup'), { recursive: true });
  await mkdir(path.join(backupRoot, 'Keep'), { recursive: true });
  await mkdir(path.join(backupRoot, 'Dup'), { recursive: true });
  await mkdir(path.join(backupRoot, 'RelocA'), { recursive: true });
  await mkdir(path.join(backupRoot, 'RelocB'), { recursive: true });
  await mkdir(quarantineDir, { recursive: true });

  const exactKeepPc = path.join(pcRoot, 'Keep', 'exact.jpg');
  const exactDupPc = path.join(pcRoot, 'Dup', 'exact.jpg');
  const exactKeepBak = path.join(backupRoot, 'Keep', 'exact.jpg');
  const exactDupBak = path.join(backupRoot, 'Dup', 'exact.jpg');
  await writeFile(exactKeepPc, 'api-exact-bytes');
  await writeFile(exactDupPc, 'api-exact-bytes');
  await writeFile(exactKeepBak, 'api-exact-bytes');
  await writeFile(exactDupBak, 'api-exact-bytes');

  const relocKeepPc = path.join(pcRoot, 'Keep', 'reloc.jpg');
  const relocDupPc = path.join(pcRoot, 'Dup', 'reloc.jpg');
  const relocBakA = path.join(backupRoot, 'RelocA', 'reloc_a.jpg');
  const relocBakB = path.join(backupRoot, 'RelocB', 'reloc_b.jpg');
  await writeFile(relocKeepPc, 'api-reloc-bytes');
  await writeFile(relocDupPc, 'api-reloc-bytes');
  await writeFile(relocBakA, 'api-reloc-bytes');
  await writeFile(relocBakB, 'api-reloc-bytes');

  const absentKeepPc = path.join(pcRoot, 'Keep', 'absent.jpg');
  const absentDupPc = path.join(pcRoot, 'Dup', 'absent.jpg');
  await writeFile(absentKeepPc, 'api-absent-bytes');
  await writeFile(absentDupPc, 'api-absent-bytes');

  let immichScanCalls = 0;
  const mockFetch = async (url, options) => {
    const u = String(url);
    if (u.endsWith('/api/server/version')) {
      return new Response(JSON.stringify({ major: 1, minor: 120, patch: 0 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (u.endsWith('/api/libraries')) {
      return new Response(JSON.stringify([{ id: 'lib-1', name: 'Main', assetCount: 100, importPaths: ['/mnt'] }]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (u.endsWith('/api/libraries/lib-1/scan') && options?.method === 'POST') {
      immichScanCalls += 1;
      return new Response(null, { status: 204 });
    }
    return new Response('not found', { status: 404 });
  };

  const app = createCompanionApp({ dataDir, fetchImpl: mockFetch });
  const { port } = await app.start(0, '127.0.0.1');
  const base = `http://127.0.0.1:${port}`;

  try {
    await fetch(`${base}/api/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourceFolders: [pcRoot],
        preferredFolders: [path.join(pcRoot, 'Keep')],
        backupFolders: [backupRoot],
        quarantineDir,
        softDeleteMode: 'quarantine',
        immichUrl: 'http://127.0.0.1:2283',
        immichApiKey: 'test-key',
        autoScanImmichAfterDelete: true,
      }),
    });

    const scanRes = await fetch(`${base}/api/scan?wait=true`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'all' }),
    });
    assert.equal(scanRes.status, 200);

    const pcSoftDelRes = await fetch(`${base}/api/soft-delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths: [exactDupPc, relocDupPc, absentDupPc], reason: 'duplicate' }),
    });
    assert.equal(pcSoftDelRes.status, 200);
    const pcSoftDelData = await pcSoftDelRes.json();
    assert.equal(pcSoftDelData.removedFolderCount, 1);
    assert.equal(immichScanCalls, 1);

    const badges = await (await fetch(`${base}/api/badges`)).json();
    assert.equal(badges.pendingMirrorCount, 2);
    const overview = await (await fetch(`${base}/api/overview`)).json();
    assert.equal(overview.pendingMirrorCount, 2);

    for (const ep of ['/api/backup/mirror-plan', '/api/backup/mirror-delete', '/api/backup/mirror-dismiss']) {
      const badJson = await fetch(`${base}${ep}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '[]',
      });
      assert.equal(badJson.status, 400);
    }

    const clampedLow = await (
      await fetch(`${base}/api/backup/mirror-plan?limit=0&exactOffset=-5&manualOffset=bogus`)
    ).json();
    assert.equal(clampedLow.summary.limit, 1);
    assert.equal(clampedLow.summary.exactOffset, 0);
    assert.equal(clampedLow.summary.manualOffset, 0);
    const clampedHigh = await (await fetch(`${base}/api/backup/mirror-plan?limit=9999`)).json();
    assert.equal(clampedHigh.summary.limit, 500);

    const report = await (await fetch(`${base}/api/backup/mirror-plan?limit=50`)).json();
    assert.equal(report.summary.exactMatchCount, 1);
    assert.equal(report.summary.manualReviewCount, 1);
    assert.equal(report.summary.alreadyAbsentCount, 1);
    assert.equal(report.summary.hasIndexedBackup, true);

    const relocIntentId = report.needsManualReview[0].intentId;
    const planRes = await fetch(`${base}/api/backup/mirror-plan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        includeAllExact: true,
        selections: [{ intentId: relocIntentId, backupPath: relocBakB }],
      }),
    });
    assert.equal(planRes.status, 200);
    const plan = await planRes.json();
    assert.equal(plan.items, undefined);
    assert.equal(plan.fileCount, 2);
    assert.equal(plan.exactCount, 1);
    assert.equal(plan.manualCount, 1);
    assert.ok(plan.planToken);

    const staleTokenRes = await fetch(`${base}/api/backup/mirror-delete?wait=true`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        includeAllExact: true,
        selections: [{ intentId: relocIntentId, backupPath: relocBakB }],
        expectedPlanToken: 'stale-token-mismatch',
      }),
    });
    assert.equal(staleTokenRes.status, 409);

    const emptyDeleteRes = await fetch(`${base}/api/backup/mirror-delete?wait=true`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ includeAllExact: false, selections: [] }),
    });
    assert.equal(emptyDeleteRes.status, 200);
    assert.equal((await emptyDeleteRes.json()).started, false);

    const execRes = await fetch(`${base}/api/backup/mirror-delete?wait=true`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        includeAllExact: true,
        selections: [{ intentId: relocIntentId, backupPath: relocBakB }],
        expectedPlanToken: plan.planToken,
      }),
    });
    assert.equal(execRes.status, 200);
    const execData = await execRes.json();
    assert.equal(execData.started, true);
    assert.equal(execData.scope, 'backup');
    assert.equal(execData.deletedCount, 2);
    assert.ok(execData.removedFolderCount >= 1);
    assert.equal(execData.immichScanTriggered, false);
    assert.equal(immichScanCalls, 1);

    const auditFiltered = await (await fetch(`${base}/api/audit-logs?action=backup_mirror_delete`)).json();
    assert.equal(auditFiltered.totalCount, 2);
    assert.equal(auditFiltered.summary.backupMirrorDeleteCount, 2);
    const pruneAuditRes = await (await fetch(`${base}/api/audit-logs?action=prune_empty_folder`)).json();
    assert.ok(pruneAuditRes.totalCount >= 2);

    const quarantine = await (await fetch(`${base}/api/quarantine`)).json();
    const backupEntries = quarantine.entries.filter((e) => e.scope === 'backup');
    assert.equal(backupEntries.length, 2);
    assert.equal(backupEntries[0].backupAvailable, true);
    const backupBatchId = backupEntries[0].batchId;

    const previewRes = await fetch(
      `${base}/api/preview?path=${encodeURIComponent(backupEntries[0].quarantinePath)}`,
    );
    assert.equal(previewRes.status, 200);

    const singleRestoreRes = await fetch(
      `${base}/api/quarantine/${encodeURIComponent(backupEntries[0].id)}/restore`,
      { method: 'POST' },
    );
    assert.equal(singleRestoreRes.status, 200);
    const singleRestoreData = await singleRestoreRes.json();
    assert.equal(singleRestoreData.scope, 'backup');
    assert.equal(singleRestoreData.immichScanTriggered, false);
    assert.equal(immichScanCalls, 1);

    const restoreBatchRes = await fetch(`${base}/api/quarantine/restore-batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ batchId: backupBatchId }),
    });
    assert.equal(restoreBatchRes.status, 200);
    const restoreBatchData = await restoreBatchRes.json();
    assert.equal(restoreBatchData.restored.length, 1);
    assert.equal(restoreBatchData.immichScanTriggered, false);
    assert.equal(immichScanCalls, 1);

    const reopenedReport = await (await fetch(`${base}/api/backup/mirror-plan`)).json();
    assert.equal(reopenedReport.summary.exactMatchCount, 1);
    assert.equal(reopenedReport.summary.manualReviewCount, 1);

    const dismissRes = await fetch(`${base}/api/backup/mirror-dismiss`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dismissAllManual: true, dismissAllAbsent: true }),
    });
    assert.equal(dismissRes.status, 200);
    assert.equal((await dismissRes.json()).dismissedCount, 2);

    const afterDismiss = await (await fetch(`${base}/api/backup/mirror-plan`)).json();
    assert.equal(afterDismiss.summary.exactMatchCount, 1);
    assert.equal(afterDismiss.summary.manualReviewCount, 0);
    assert.equal(afterDismiss.summary.alreadyAbsentCount, 0);

    const reExecRes = await fetch(`${base}/api/backup/mirror-delete?wait=true`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ includeAllExact: true }),
    });
    assert.equal(reExecRes.status, 200);
    const qAfter = await (await fetch(`${base}/api/quarantine`)).json();
    const bakEntry = qAfter.entries.find((e) => e.scope === 'backup');
    assert.ok(bakEntry);

    const backupUnpluggedPath = path.join(tempRoot, 'BackupPhysicallyUnplugged');
    await rename(backupRoot, backupUnpluggedPath);
    try {
      const qUnplugged = await (await fetch(`${base}/api/quarantine`)).json();
      const bakEntryUnplugged = qUnplugged.entries.find((e) => e.id === bakEntry.id);
      assert.equal(bakEntryUnplugged.backupAvailable, false);

      const unpluggedRestore = await fetch(
        `${base}/api/quarantine/${encodeURIComponent(bakEntry.id)}/restore`,
        { method: 'POST' },
      );
      assert.equal(unpluggedRestore.status, 400);

      const unpluggedPurge = await fetch(`${base}/api/quarantine/${encodeURIComponent(bakEntry.id)}`, {
        method: 'DELETE',
      });
      assert.equal(unpluggedPurge.status, 400);

      const purgeAllMixed = await fetch(`${base}/api/quarantine/purge-all`, { method: 'POST' });
      assert.equal(purgeAllMixed.status, 200);
      const purgeAllData = await purgeAllMixed.json();
      assert.ok(purgeAllData.purgedCount >= 1);
      assert.equal(purgeAllData.errors.length, 1);
      assert.equal(purgeAllData.errors[0].id, bakEntry.id);
    } finally {
      await rename(backupUnpluggedPath, backupRoot);
    }

    const qStillHasBak = await (await fetch(`${base}/api/quarantine`)).json();
    assert.ok(qStillHasBak.entries.some((e) => e.id === bakEntry.id));

    await mkdir(path.join(pcRoot, 'Dup'), { recursive: true });
    await mkdir(path.join(backupRoot, 'Dup'), { recursive: true });
    const bulkCount = 200;
    const bulkPcPaths = [];
    const copyPaths = [];
    for (let i = 0; i < bulkCount; i += 1) {
      const payload = `bulk-mirror-file-${i}-${'x'.repeat(2048)}`;
      const kp = path.join(pcRoot, 'Keep', `bm_${i}.jpg`);
      const dp = path.join(pcRoot, 'Dup', `bm_${i}.jpg`);
      await writeFile(kp, payload);
      await writeFile(dp, payload);
      await writeFile(path.join(backupRoot, 'Keep', `bm_${i}.jpg`), payload);
      await writeFile(path.join(backupRoot, 'Dup', `bm_${i}.jpg`), payload);
      bulkPcPaths.push(dp);
      if (i < 40) {
        const missingSrc = path.join(pcRoot, 'Keep', `copy_only_${i}.jpg`);
        await writeFile(missingSrc, `copy-only-payload-${i}-${'y'.repeat(16384)}`);
        copyPaths.push(missingSrc);
      }
    }
    await fetch(`${base}/api/scan?wait=true`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'all' }),
    });
    await fetch(`${base}/api/soft-delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths: bulkPcPaths, reason: 'duplicate' }),
    });

    const page1 = await (await fetch(`${base}/api/backup/mirror-plan?limit=50&exactOffset=0`)).json();
    assert.equal(page1.exactMatches.length, 50);
    assert.equal(page1.summary.hasMoreExact, true);
    const page2 = await (await fetch(`${base}/api/backup/mirror-plan?limit=50&exactOffset=50`)).json();
    assert.equal(page2.exactMatches.length, 50);
    assert.notEqual(page1.exactMatches[0].intentId, page2.exactMatches[0].intentId);

    const backupScanStart = await fetch(`${base}/api/scan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'backup' }),
    });
    assert.equal(backupScanStart.status, 202);
    const [mirrorDuringScan, restoreOneDuringScan, restoreBatchDuringScan] = await Promise.all([
      fetch(`${base}/api/backup/mirror-delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ includeAllExact: true }),
      }),
      fetch(`${base}/api/quarantine/${encodeURIComponent(bakEntry.id)}/restore`, { method: 'POST' }),
      fetch(`${base}/api/quarantine/restore-batch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ batchId: bakEntry.batchId }),
      }),
    ]);
    assert.equal(mirrorDuringScan.status, 409);
    assert.equal(restoreOneDuringScan.status, 409);
    assert.equal(restoreBatchDuringScan.status, 409);
    for (let i = 0; i < 100; i += 1) {
      const st = await (await fetch(`${base}/api/scan/status`)).json();
      if (!st.activeScan?.running) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    const copyStart = await fetch(`${base}/api/backup/copy-missing`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths: copyPaths, async: true }),
    });
    assert.equal(copyStart.status, 202);
    const [mirrorDuringCopy, restoreOneDuringCopy, restoreBatchDuringCopy] = await Promise.all([
      fetch(`${base}/api/backup/mirror-delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ includeAllExact: true }),
      }),
      fetch(`${base}/api/quarantine/${encodeURIComponent(bakEntry.id)}/restore`, { method: 'POST' }),
      fetch(`${base}/api/quarantine/restore-batch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ batchId: bakEntry.batchId }),
      }),
    ]);
    assert.equal(mirrorDuringCopy.status, 409);
    assert.equal(restoreOneDuringCopy.status, 409);
    assert.equal(restoreBatchDuringCopy.status, 409);
    await fetch(`${base}/api/backup/copy-cancel`, { method: 'POST' });
    for (let i = 0; i < 100; i += 1) {
      const st = await (await fetch(`${base}/api/backup/copy-status`)).json();
      if (!st.activeCopyJob?.running) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    const asyncStart = await fetch(`${base}/api/backup/mirror-delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ includeAllExact: true }),
    });
    assert.equal(asyncStart.status, 202);
    const asyncBody = await asyncStart.json();
    assert.equal(asyncBody.activeDeleteJob.scope, 'backup');

    const [lockScan, lockCopy, lockDismiss, lockMirror] = await Promise.all([
      fetch(`${base}/api/scan`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'backup' }),
      }),
      fetch(`${base}/api/backup/copy-missing`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paths: [exactKeepPc] }),
      }),
      fetch(`${base}/api/backup/mirror-dismiss`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dismissAllManual: true }),
      }),
      fetch(`${base}/api/backup/mirror-delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ includeAllExact: true }),
      }),
    ]);
    assert.equal(lockScan.status, 409);
    assert.equal(lockCopy.status, 409);
    assert.equal(lockDismiss.status, 409);
    assert.equal(lockMirror.status, 409);

    const cancelMirror = await fetch(`${base}/api/soft-delete/cancel`, { method: 'POST' });
    assert.equal(cancelMirror.status, 200);
    const cancelData = await cancelMirror.json();
    assert.equal(cancelData.cancelled, true);

    let finalJob = null;
    for (let i = 0; i < 100; i += 1) {
      const st = await (await fetch(`${base}/api/soft-delete/status`)).json();
      if (!st.activeDeleteJob?.running) {
        finalJob = st.activeDeleteJob;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.ok(finalJob);
    assert.equal(finalJob.running, false);
    assert.equal(finalJob.result.cancelled, true);
    assert.ok(finalJob.result.deletedCount < bulkCount);

    const startBeforeClose = await fetch(`${base}/api/backup/mirror-delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ includeAllExact: true }),
    });
    assert.equal(startBeforeClose.status, 202);
    await app.close();
  } finally {
    await app.close().catch(() => {});
    await rm(tempRoot, { recursive: true, force: true });
  }
});
