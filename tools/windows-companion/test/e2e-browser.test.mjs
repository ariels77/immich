import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createCompanionApp } from '../src/server.mjs';
import { findBrowserBinary, launchBrowserPage } from './cdp-helper.mjs';

const VALID_PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aU6sAAAAASUVORK5CYII=',
  'base64',
);

const VALID_PNG_VARIANT_2 = Buffer.concat([VALID_PNG_1X1, Buffer.from('variant-2')]);
const VALID_PNG_VARIANT_3 = Buffer.concat([VALID_PNG_1X1, Buffer.from('variant-3')]);
const VALID_PNG_ARCHIVE = Buffer.concat([VALID_PNG_1X1, Buffer.from('archive-2019')]);

async function fileExists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

test(
  'browser E2E covers settings, scan, exact/visual duplicates, lightbox, soft-delete, undo, quarantine, and backup validation',
  { skip: !findBrowserBinary() },
  async (t) => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'immich-companion-e2e-'));
    const dataDir = path.join(tempRoot, 'data');
    const myPictures = path.join(tempRoot, 'MyPictures');
    const downloads = path.join(tempRoot, 'Downloads');
    const externalDrive = path.join(tempRoot, 'ExternalBackup');

    await mkdir(myPictures, { recursive: true });
    await mkdir(downloads, { recursive: true });
    await mkdir(path.join(externalDrive, 'MovedFolder'), { recursive: true });
    await mkdir(path.join(externalDrive, 'Archive2019'), { recursive: true });

    const keepFile = path.join(myPictures, 'holiday.png');
    const dupFile = path.join(downloads, 'holiday (1).png');
    const missingFile = path.join(myPictures, 'not_backed_up.png');
    const relocatedFile = path.join(myPictures, 'relocated.png');

    await writeFile(keepFile, VALID_PNG_1X1);
    await writeFile(dupFile, VALID_PNG_1X1);
    await writeFile(missingFile, VALID_PNG_VARIANT_2);
    await writeFile(relocatedFile, VALID_PNG_VARIANT_3);

    await writeFile(path.join(externalDrive, 'holiday.png'), VALID_PNG_1X1);
    await writeFile(path.join(externalDrive, 'MovedFolder', 'renamed_relocated.png'), VALID_PNG_VARIANT_3);
    await writeFile(path.join(externalDrive, 'Archive2019', 'old_photo.png'), VALID_PNG_ARCHIVE);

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
          JSON.stringify([{ id: 'lib-1', name: 'My Pictures', assetCount: 3, importPaths: ['/mnt/media/my-pictures'] }]),
          { status: 200 },
        );
      }
      if (u.endsWith('/api/libraries/lib-1/scan') && options.method === 'POST') {
        return new Response(null, { status: 204 });
      }
      if (u.endsWith('/api/duplicates')) {
        return new Response(
          JSON.stringify([
            {
              duplicateId: 'vis-group-1',
              suggestedKeepAssetIds: ['asset-keep'],
              assets: [
                {
                  id: 'asset-keep',
                  originalFileName: 'holiday.png',
                  originalPath: '/mnt/media/my-pictures/holiday.png',
                  libraryId: 'lib-1',
                  type: 'IMAGE',
                  localDateTime: '2025-07-01T10:00:00.000Z',
                  exifInfo: { fileSizeInByte: VALID_PNG_1X1.length, exifImageWidth: 1, exifImageHeight: 1 },
                },
                {
                  id: 'asset-extra',
                  originalFileName: 'not_backed_up.png',
                  originalPath: '/mnt/media/my-pictures/not_backed_up.png',
                  libraryId: 'lib-1',
                  type: 'IMAGE',
                  localDateTime: '2025-07-01T10:00:02.000Z',
                  exifInfo: { fileSizeInByte: VALID_PNG_VARIANT_2.length, exifImageWidth: 1, exifImageHeight: 1 },
                },
              ],
            },
          ]),
          { status: 200 },
        );
      }
      if (u.includes('/api/assets/') && u.includes('/thumbnail')) {
        return new Response(VALID_PNG_1X1, {
          status: 200,
          headers: { 'content-type': 'image/png' },
        });
      }
      return new Response('Not found', { status: 404 });
    };

    const app = createCompanionApp({ dataDir, fetchImpl: mockFetch });
    const { port } = await app.start(0, '127.0.0.1');
    const baseUrl = `http://127.0.0.1:${port}/`;
    let page = null;

    try {
      page = await launchBrowserPage(baseUrl);
      await page.waitFor("document.querySelector('#overview-kpis').textContent.includes('PC Media Indexed')");

      await page.click('[data-tab="settings"]');
      await page.waitFor("document.querySelector('#tab-settings').classList.contains('active')");

      await page.setValue('#cfg-source-folders', `${myPictures}\n${downloads}`);
      await page.setValue('#cfg-preferred-folders', myPictures);
      await page.setValue('#cfg-backup-folders', externalDrive);
      await page.setValue('#cfg-immich-url', 'http://immich.local:2283');
      await page.setValue('#cfg-immich-key', 'e2e-api-key');
      await page.setValue('#cfg-path-mappings', `/mnt/media/my-pictures => ${myPictures}`);
      await page.click('#btn-save-settings');
      await page.waitFor("document.querySelector('#toast-container').innerText.includes('Settings saved')");

      await page.click('[data-tab="overview"]');
      await page.waitFor("document.querySelector('#sidebar-immich-label').innerText.includes('Immich v3.4.0 connected')");

      await page.click('#btn-scan-all');
      await page.waitFor("document.querySelector('#overview-kpis').innerText.includes('4')", 10_000);
      await page.waitFor("document.querySelector('#nav-badge-exact').innerText.trim() === '1'", 10_000);

      await page.click('[data-tab="exact-duplicates"]');
      await page.waitFor("document.querySelectorAll('.dup-group').length === 1");
      await page.waitFor(
        "Array.from(document.querySelectorAll('.dup-thumb-wrap img')).every((img) => img.complete && img.naturalWidth > 0)",
      );

      const exactText = await page.getText('#exact-groups-list');
      assert.ok(exactText.includes('KEEP'));
      assert.ok(exactText.includes('SOFT DELETE'));
      assert.ok(exactText.includes('Preferred #1'));

      await page.click('.dup-thumb-wrap');
      await page.waitFor("!document.querySelector('#lightbox').classList.contains('hidden')");
      await page.click('#lightbox-close');
      await page.waitFor("document.querySelector('#lightbox').classList.contains('hidden')");

      await page.click('.btn-resolve-group');
      await page.waitFor("document.querySelector('#toast-container').innerText.includes('Undo Batch')");
      assert.equal(await fileExists(dupFile), false);
      assert.equal(await fileExists(keepFile), true);

      await page.click('#toast-container button');
      await page.waitFor("document.querySelector('#nav-badge-exact').innerText.trim() === '1'");
      assert.equal(await fileExists(dupFile), true);

      await page.click('#btn-soft-delete-all-suggested');
      await page.waitFor("document.querySelector('#nav-badge-exact').innerText.trim() === '0'");
      assert.equal(await fileExists(dupFile), false);

      await page.click('[data-tab="quarantine"]');
      await page.waitFor("document.querySelectorAll('.btn-restore-one').length === 1");
      await page.click('.btn-purge-one');
      await page.waitFor("document.querySelector('#nav-badge-quarantine').innerText.trim() === '0'");

      await page.click('[data-tab="visual-duplicates"]');
      await page.waitFor("document.querySelector('#visual-groups-list').innerText.includes('Mapped to Windows')");
      await page.waitFor(
        "Array.from(document.querySelectorAll('#visual-groups-list img')).every((img) => img.complete && img.naturalWidth > 0)",
      );

      await page.click('[data-tab="backup"]');
      await page.waitFor("document.querySelector('#backup-status-banner').innerText.includes('1 PC file(s)')");

      await page.click('[data-backup-view="relocated"]');
      await page.waitFor("document.querySelector('#backup-relocated-list').innerText.includes('renamed_relocated.png')");

      await page.click('[data-backup-view="backup-only"]');
      await page.waitFor("document.querySelector('#backup-only-summary').innerText.includes('Archive2019')");

      await page.click('[data-backup-view="missing"]');
      await page.click('#btn-copy-missing');
      await page.waitFor("document.querySelector('#backup-status-banner').innerText.includes('Backup Verified (100% covered)')");

      const frontendCov = await page.collectScriptCoverage('/app.js');
      assert.ok(frontendCov, 'Expected V8 coverage for /app.js');
      t.diagnostic(
        `Frontend /app.js V8 coverage: ${frontendCov.funcPercent}% functions (${frontendCov.coveredFuncs}/${frontendCov.totalFuncs}), ${frontendCov.bytePercent}% bytes`,
      );
      assert.ok(frontendCov.funcPercent >= 75, `Expected >=75% app.js function coverage, got ${frontendCov.funcPercent}%`);
      assert.deepEqual(page.getErrors(), []);
    } finally {
      if (page) {
        await page.close();
      }
      await app.close();
      await rm(tempRoot, { recursive: true, force: true });
    }
  },
);
