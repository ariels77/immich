import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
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
const VALID_PNG_VARIANT_4 = Buffer.concat([VALID_PNG_1X1, Buffer.from('variant-4')]);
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
  'browser E2E covers onboarding, settings validation/test, scan, exact/visual duplicates, confirm modal, quarantine, backup sync, and audit logs',
  { skip: !findBrowserBinary() },
  async (t) => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'immich-companion-e2e-'));
    const dataDir = path.join(tempRoot, 'data');
    const myPictures = path.join(tempRoot, 'MyPictures');
    const subAlbum = path.join(myPictures, 'SubAlbum');
    const downloads = path.join(tempRoot, 'Downloads');
    const externalDrive = path.join(tempRoot, 'ExternalBackup');
    const emptyFolder = path.join(tempRoot, 'EmptyFolder');
    const hiddenFolder = path.join(tempRoot, '.hidden-folder');
    const specialFolder = path.join(tempRoot, "Photos & 'Trips' (2025)");

    await mkdir(subAlbum, { recursive: true });
    await mkdir(downloads, { recursive: true });
    await mkdir(emptyFolder, { recursive: true });
    await mkdir(hiddenFolder, { recursive: true });
    await mkdir(specialFolder, { recursive: true });
    await mkdir(path.join(externalDrive, 'MovedFolder'), { recursive: true });
    await mkdir(path.join(externalDrive, 'Archive2019'), { recursive: true });

    const keepFile = path.join(myPictures, 'holiday.png');
    const dupFile = path.join(downloads, 'holiday (1).png');
    const missingFile = path.join(myPictures, 'not_backed_up.png');
    const relocatedFile = path.join(myPictures, 'relocated.png');
    const visualExtraFile = path.join(myPictures, 'visual_extra.png');

    await writeFile(keepFile, VALID_PNG_1X1);
    await writeFile(dupFile, VALID_PNG_1X1);
    await writeFile(missingFile, VALID_PNG_VARIANT_2);
    await writeFile(relocatedFile, VALID_PNG_VARIANT_3);
    await writeFile(visualExtraFile, VALID_PNG_VARIANT_4);

    await writeFile(path.join(externalDrive, 'holiday.png'), VALID_PNG_1X1);
    await writeFile(path.join(externalDrive, 'MovedFolder', 'renamed_relocated.png'), VALID_PNG_VARIANT_3);
    await writeFile(path.join(externalDrive, 'visual_extra.png'), VALID_PNG_VARIANT_4);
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
          JSON.stringify([{ id: 'lib-1', name: 'My Pictures', assetCount: 4, importPaths: ['/mnt/media/my-pictures'] }]),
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
                  isFavorite: true,
                  localDateTime: '2025-07-01T10:00:00.000Z',
                  exifInfo: {
                    fileSizeInByte: VALID_PNG_1X1.length,
                    exifImageWidth: 1,
                    exifImageHeight: 1,
                    make: 'Canon',
                    model: 'R6',
                  },
                },
                {
                  id: 'asset-extra',
                  originalFileName: 'visual_extra.png',
                  originalPath: '/mnt/media/my-pictures/visual_extra.png',
                  libraryId: 'lib-1',
                  type: 'IMAGE',
                  localDateTime: '2025-07-01T10:00:02.000Z',
                  exifInfo: { fileSizeInByte: VALID_PNG_VARIANT_4.length, exifImageWidth: 1, exifImageHeight: 1 },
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
      await page.waitFor("document.querySelector('#overview-onboarding').innerText.includes('Welcome')");

      await page.click('[data-tab="backup"]');
      await page.waitFor("document.querySelector('#backup-status-banner').innerText.includes('No PC files indexed yet')");

      await page.click('[data-tab="settings"]');
      await page.waitFor("document.querySelector('#tab-settings').classList.contains('active')");
      await page.waitFor("document.querySelector('#settings-data-dir').innerText.length > 0");

      await page.setValue('#cfg-immich-url', 'not-a-valid-url');
      await page.click('#btn-save-settings');
      await page.waitFor("document.querySelector('#settings-feedback').innerText.includes('http://')");

      await page.click('#btn-browse-source-folders');
      await page.waitFor("!document.querySelector('#folder-picker-modal').classList.contains('hidden')");
      await page.waitFor("document.querySelector('#folder-picker-path').value.length > 0");
      await page.setValue('#folder-picker-path', tempRoot);
      await page.click('#folder-picker-go');
      await page.waitFor("document.querySelector('#folder-picker-list').innerText.includes('MyPictures')");
      assert.ok((await page.getText('#folder-picker-list')).includes("Photos & 'Trips' (2025)"));

      await page.setValue('#folder-picker-filter', 'NoSuchFolderXYZ');
      await page.waitFor("document.querySelector('#folder-picker-list').innerText.includes('No subfolders match')");
      await page.setValue('#folder-picker-filter', 'MyPic');
      await page.waitFor("document.querySelectorAll('.folder-picker-check').length === 1");
      await page.setValue('#folder-picker-filter', '');
      await page.waitFor("document.querySelectorAll('.folder-picker-check').length >= 3");

      await page.evaluate(
        `(() => { const el = Array.from(document.querySelectorAll('.folder-picker-check')).find((item) => item.dataset.folderSelectPath === ${JSON.stringify(myPictures)}); el.focus(); el.click(); })()`,
      );
      await page.waitFor("document.querySelector('#folder-picker-selected-label').innerText.includes('Selected (1)')");
      const focusPreservedAfterToggle = await page.evaluate(
        `document.activeElement?.dataset?.folderSelectPath === ${JSON.stringify(myPictures)}`,
      );
      assert.equal(focusPreservedAfterToggle, true);

      await page.evaluate(
        `Array.from(document.querySelectorAll('.folder-picker-open-btn')).find((item) => item.dataset.folderOpenPath === ${JSON.stringify(myPictures)}).click()`,
      );
      await page.waitFor("document.querySelector('#folder-picker-list').innerText.includes('SubAlbum')");
      assert.equal(
        await page.evaluate("document.querySelector('#folder-picker-select-current').getAttribute('aria-pressed')"),
        'true',
      );
      assert.equal(
        await page.evaluate("document.querySelector('.folder-crumb-btn.current')?.getAttribute('aria-current')"),
        'location',
      );

      await page.evaluate(
        `Array.from(document.querySelectorAll('.folder-picker-open-btn')).find((item) => item.dataset.folderOpenPath === ${JSON.stringify(subAlbum)}).click()`,
      );
      await page.waitFor("document.querySelector('#folder-picker-list').innerText.includes('No subfolders in this directory')");
      await page.click('#folder-picker-select-current');
      await page.waitFor("document.querySelector('#folder-picker-selected-label').innerText.includes('Selected (2)')");

      await page.click('#folder-picker-up');
      await page.waitFor("document.querySelector('#folder-picker-list').innerText.includes('SubAlbum')");
      await page.evaluate(
        `Array.from(document.querySelectorAll('.folder-crumb-btn')).find((item) => item.dataset.folderJumpPath === ${JSON.stringify(tempRoot)}).click()`,
      );
      await page.waitFor("document.querySelector('#folder-picker-list').innerText.includes('Downloads')");

      await page.evaluate(
        `Array.from(document.querySelectorAll('.folder-picker-check')).find((item) => item.dataset.folderSelectPath === ${JSON.stringify(downloads)}).click()`,
      );
      await page.waitFor("document.querySelector('#folder-picker-selected-label').innerText.includes('Selected (3)')");

      await page.evaluate(
        `Array.from(document.querySelectorAll('.folder-chip-remove')).find((item) => item.dataset.folderRemovePath === ${JSON.stringify(subAlbum)}).click()`,
      );
      await page.waitFor("document.querySelector('#folder-picker-selected-label').innerText.includes('Selected (2)')");
      assert.equal(
        await page.evaluate("document.querySelector('#folder-picker-modal').contains(document.activeElement)"),
        true,
      );

      await page.click('#folder-picker-show-hidden');
      await page.waitFor("document.querySelector('#folder-picker-list').innerText.includes('.hidden-folder')");
      await page.click('#folder-picker-show-hidden');
      await page.waitFor(
        "document.querySelector('#folder-picker-list').innerText.includes('MyPictures') && !document.querySelector('#folder-picker-list').innerText.includes('.hidden-folder')",
      );

      await page.setValue('#folder-picker-path', path.join(tempRoot, 'MissingDirXYZ'));
      await page.evaluate(
        "document.querySelector('#folder-picker-path').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))",
      );
      await page.waitFor("!document.querySelector('#folder-picker-error').classList.contains('hidden')");
      assert.ok((await page.getText('#folder-picker-error')).includes('still viewing'));
      assert.equal(
        await page.evaluate("document.querySelector('#folder-picker-error').getAttribute('role')"),
        'alert',
      );

      await page.setValue('#folder-picker-path', tempRoot);
      await page.click('#folder-picker-go');
      await page.waitFor(
        "document.querySelector('#folder-picker-error').classList.contains('hidden') && document.querySelector('#folder-picker-list').innerText.includes('MyPictures')",
      );

      await page.click('#folder-picker-refresh-roots');
      await page.waitFor(
        "document.querySelectorAll('.folder-quick-btn').length >= 1 && document.querySelector('#folder-picker-list').innerText.includes('MyPictures')",
      );

      await page.evaluate(
        "document.body.focus(); document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));",
      );
      assert.equal(
        await page.evaluate("document.querySelector('#folder-picker-modal').contains(document.activeElement)"),
        true,
      );

      await page.click('#folder-picker-clear-all');
      await page.waitFor("document.querySelector('#folder-picker-selected-label').innerText.includes('Selected (0)')");
      await page.evaluate(
        `Array.from(document.querySelectorAll('.folder-picker-check')).find((item) => item.dataset.folderSelectPath === ${JSON.stringify(myPictures)}).click()`,
      );
      await page.evaluate(
        `Array.from(document.querySelectorAll('.folder-picker-check')).find((item) => item.dataset.folderSelectPath === ${JSON.stringify(downloads)}).click()`,
      );
      await page.waitFor("document.querySelector('#folder-picker-apply').innerText.includes('Use Selected Folders (2)')");
      await page.click('#folder-picker-apply');
      await page.waitFor("document.querySelector('#folder-picker-modal').classList.contains('hidden')");
      const pickedSources = await page.evaluate("document.querySelector('#cfg-source-folders').value");
      assert.equal(pickedSources, `${myPictures}\n${downloads}`);

      const originalQuarantineDir = await page.evaluate("document.querySelector('#cfg-quarantine-dir').value");
      await page.click('#btn-browse-quarantine-dir');
      await page.waitFor("!document.querySelector('#folder-picker-modal').classList.contains('hidden')");
      await page.waitFor("!document.querySelector('#folder-picker-notice').classList.contains('hidden')");
      await page.waitFor("document.querySelector('#folder-picker-path').value.length > 0");
      await page.setValue('#folder-picker-path', tempRoot);
      await page.click('#folder-picker-go');
      await page.waitFor("document.querySelector('#folder-picker-list').innerText.includes('EmptyFolder')");

      await page.evaluate(
        `Array.from(document.querySelectorAll('.folder-picker-check')).find((item) => item.dataset.folderSelectPath === ${JSON.stringify(emptyFolder)}).click()`,
      );
      await page.waitFor("document.querySelectorAll('.folder-chip').length === 1");
      await page.evaluate(
        `Array.from(document.querySelectorAll('.folder-picker-check')).find((item) => item.dataset.folderSelectPath === ${JSON.stringify(downloads)}).click()`,
      );
      await page.waitFor("document.querySelectorAll('.folder-chip').length === 1");
      await page.evaluate("document.querySelector('.folder-chip-remove').click()");
      await page.waitFor("document.querySelector('#folder-picker-apply').disabled === true");
      await page.evaluate(
        `Array.from(document.querySelectorAll('.folder-picker-check')).find((item) => item.dataset.folderSelectPath === ${JSON.stringify(emptyFolder)}).click()`,
      );
      await page.waitFor("document.querySelector('#folder-picker-apply').disabled === false");
      await page.evaluate(
        "(() => { const el = document.querySelector('#folder-picker-select-current'); el.focus(); el.click(); })()",
      );
      await page.waitFor("document.querySelector('#folder-picker-select-current').disabled === true");
      assert.equal(await page.evaluate('document.activeElement?.id'), 'folder-picker-path');
      assert.equal(await page.evaluate('Boolean(document.activeElement?.disabled)'), false);
      await page.evaluate(
        `Array.from(document.querySelectorAll('.folder-picker-check')).find((item) => item.dataset.folderSelectPath === ${JSON.stringify(emptyFolder)}).click()`,
      );
      await page.click('#folder-picker-apply');
      await page.waitFor("document.querySelector('#folder-picker-modal').classList.contains('hidden')");
      assert.equal(await page.evaluate("document.querySelector('#cfg-quarantine-dir').value"), emptyFolder);

      await page.click('#btn-browse-quarantine-dir');
      await page.waitFor("!document.querySelector('#folder-picker-modal').classList.contains('hidden')");
      await page.waitFor("document.querySelector('#folder-picker-path').value.length > 0");
      await page.evaluate(
        "document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))",
      );
      await page.waitFor("document.querySelector('#folder-picker-modal').classList.contains('hidden')");
      assert.equal(await page.evaluate('document.activeElement?.id'), 'btn-browse-quarantine-dir');
      await page.setValue('#cfg-quarantine-dir', originalQuarantineDir);

      await page.setValue('#cfg-preferred-folders', myPictures);
      await page.setValue('#cfg-backup-folders', externalDrive);
      await page.setValue('#cfg-immich-url', 'http://immich.local:2283');
      await page.setValue('#cfg-immich-key', 'e2e-api-key');
      await page.setValue('#cfg-path-mappings', `/mnt/media/my-pictures => ${myPictures}`);

      await page.click('#btn-test-immich');
      await page.waitFor("document.querySelector('#immich-test-result').innerText.includes('Connected to Immich v3.4.0')");

      await page.click('#btn-save-settings');
      await page.waitFor("document.querySelector('#toast-container').innerText.includes('Settings saved')");
      await page.waitFor("document.querySelector('#cfg-immich-key').value === ''");
      await page.waitFor("document.querySelector('#cfg-immich-key-status').innerText.includes('saved locally')");

      await page.click('[data-tab="backup"]');
      await page.waitFor("document.querySelector('#tab-backup').classList.contains('active')");
      await page.waitFor("document.querySelector('#backup-status-banner').innerText.length > 0");
      assert.equal(await page.evaluate("document.querySelector('#btn-backup-rescan').disabled"), false);

      await page.click('[data-tab="overview"]');
      await page.waitFor("document.querySelector('#sidebar-immich-label').innerText.includes('Immich v3.4.0 connected')");

      await page.click('#btn-scan-all');
      await page.waitFor("document.querySelector('#kpi-pc-media')?.innerText.trim() === '5'", 10_000);
      await page.waitFor("document.querySelector('#nav-badge-exact').innerText.trim() === '1'", 10_000);
      await page.waitFor("!document.querySelector('#btn-scan-all').disabled", 10_000);

      await page.click('[data-tab="exact-duplicates"]');
      await page.waitFor("document.querySelectorAll('.dup-group').length === 1");
      await page.waitFor(
        "Array.from(document.querySelectorAll('.dup-thumb-wrap img')).every((img) => img.complete && img.naturalWidth > 0)",
      );

      const exactText = await page.getText('#exact-groups-list');
      assert.ok(exactText.includes('KEEP'));
      assert.ok(exactText.includes('SOFT DELETE'));
      assert.ok(exactText.includes('Preferred #1'));

      await page.evaluate("document.querySelectorAll('.exact-keep-toggle')[1].click()");
      await page.waitFor("document.querySelector('.btn-resolve-group').disabled === true");
      await page.evaluate("document.querySelectorAll('.exact-keep-toggle')[1].click()");
      await page.waitFor("document.querySelector('.btn-resolve-group').disabled === false");

      await page.setValue('#exact-search', 'holiday');
      await page.waitFor("document.querySelectorAll('.dup-group').length === 1");

      await page.click('.dup-thumb-wrap');
      await page.waitFor("!document.querySelector('#lightbox').classList.contains('hidden')");
      await page.click('#lightbox-close');
      await page.waitFor("document.querySelector('#lightbox').classList.contains('hidden')");

      await page.click('.btn-resolve-group');
      await page.waitFor("!document.querySelector('#confirm-modal').classList.contains('hidden')");
      const activeIdOnDanger = await page.evaluate('document.activeElement?.id');
      assert.equal(activeIdOnDanger, 'confirm-modal-cancel');
      await page.click('#confirm-modal-ok');
      await page.waitFor("document.querySelector('#toast-container').innerText.includes('Undo Batch')");
      assert.equal(await fileExists(dupFile), false);
      assert.equal(await fileExists(keepFile), true);

      await page.click('.toast-action-btn');
      await page.waitFor("document.querySelector('#nav-badge-exact').innerText.trim() === '1'");
      assert.equal(await fileExists(dupFile), true);

      await page.click('#btn-soft-delete-all-suggested');
      await page.waitFor("!document.querySelector('#confirm-modal').classList.contains('hidden')");
      await page.click('#confirm-modal-cancel');
      await page.waitFor("document.querySelector('#confirm-modal').classList.contains('hidden')");
      assert.equal(await fileExists(dupFile), true);

      await page.click('#btn-soft-delete-all-suggested');
      await page.waitFor("!document.querySelector('#confirm-modal').classList.contains('hidden')");
      await page.click('#confirm-modal-ok');
      await page.waitFor("document.querySelector('#nav-badge-exact').innerText.trim() === '0'");
      assert.equal(await fileExists(dupFile), false);

      await page.click('[data-tab="visual-duplicates"]');
      await page.waitFor("document.querySelector('#visual-groups-list').innerText.includes('Mapped to Windows')");
      const visualText = await page.getText('#visual-groups-list');
      assert.ok(visualText.includes('Favorite'));
      assert.ok(visualText.includes('Canon R6'));
      await page.waitFor(
        "Array.from(document.querySelectorAll('#visual-groups-list img')).every((img) => img.complete && img.naturalWidth > 0)",
      );

      await page.click('.btn-resolve-visual');
      await page.waitFor("!document.querySelector('#confirm-modal').classList.contains('hidden')");
      await page.click('#confirm-modal-ok');
      await page.waitFor("document.querySelector('#visual-groups-list').innerText.includes('Soft-deleted')");
      assert.equal(await fileExists(visualExtraFile), false);

      await page.click('[data-tab="quarantine"]');
      await page.waitFor("document.querySelectorAll('.btn-restore-one').length === 2");
      await page.waitFor("document.querySelector('#quarantine-dir-label').innerText.includes('quarantine')");

      const activeEntriesBeforePurge = app.db.listSoftDeletes({ includeHistory: false });
      const firstQuarantinePath = activeEntriesBeforePurge[0].quarantinePath;

      await page.click('.btn-purge-one');
      await page.waitFor("!document.querySelector('#confirm-modal').classList.contains('hidden')");
      await page.click('#confirm-modal-ok');
      await page.waitFor("document.querySelector('#nav-badge-quarantine').innerText.trim() === '1'");
      assert.equal(await fileExists(firstQuarantinePath), false);

      await page.click('.btn-restore-one');
      await page.waitFor("document.querySelector('#nav-badge-quarantine').innerText.trim() === '0'");

      await page.click('#quarantine-show-history');
      await page.waitFor("document.querySelector('#quarantine-list').innerText.includes('Purged')");

      await page.click('[data-tab="backup"]');
      await page.waitFor("document.querySelector('#backup-status-banner').innerText.includes('1 PC file(s)')");

      await page.click('[data-backup-view="relocated"]');
      await page.waitFor("document.querySelector('#backup-relocated-list').innerText.includes('renamed_relocated.png')");

      await page.click('[data-backup-view="backup-only"]');
      await page.waitFor("document.querySelector('#backup-only-summary').innerText.includes('Archive2019')");

      await page.click('[data-backup-view="missing"]');
      await page.click('#btn-copy-missing');
      await page.waitFor("!document.querySelector('#confirm-modal').classList.contains('hidden')");
      await page.click('#confirm-modal-ok');
      await page.waitFor("document.querySelector('#backup-status-banner').innerText.includes('Backup Verified (100% covered)')");

      const syncedFiles = await readdir(path.join(externalDrive, 'SyncedFromPC', 'MyPictures'));
      assert.ok(syncedFiles.includes('not_backed_up.png'));

      await page.click('[data-tab="audit"]');
      await page.waitFor("document.querySelector('#audit-list').innerText.includes('soft delete')");
      const auditText = await page.getText('#audit-list');
      assert.ok(auditText.includes('restore'));
      assert.ok(auditText.includes('purge'));
      assert.ok(auditText.includes('backup copy'));
      assert.ok(auditText.includes('batch:'));

      await page.setValue('#audit-action-filter', 'backup_copy');
      await page.waitFor("document.querySelector('#audit-summary-bar').innerText.includes('Showing 1 of 1')");

      const liveBatchDir = path.join(myPictures, 'LiveScanBatch');
      await mkdir(liveBatchDir, { recursive: true });
      const videoBuf = Buffer.alloc(4 * 1024 * 1024, 0x2a);
      for (let i = 0; i < 65; i += 1) {
        videoBuf[0] = i & 0xff;
        await writeFile(path.join(liveBatchDir, `clip_${String(i).padStart(3, '0')}.mp4`), videoBuf);
      }

      await page.click('[data-tab="overview"]');
      await page.waitFor("document.querySelector('#tab-overview').classList.contains('active')");

      await page.click('#btn-scan-source');
      await page.waitFor("!document.querySelector('#scan-banner').classList.contains('hidden')", 10_000);
      assert.equal(await page.evaluate("document.querySelector('#btn-scan-source').disabled"), true);
      assert.equal(await page.evaluate("document.querySelector('#btn-scan-all').disabled"), true);
      await page.waitFor("document.querySelector('#scan-progress-bar').hasAttribute('value')", 10_000);
      await page.waitFor(
        "document.querySelectorAll('#scan-banner-stats .scan-stat').length >= 3 && /Newly hashed:\\s*[1-9]/.test(document.querySelector('#scan-banner-stats').innerText)",
        10_000,
      );
      await page.click('#btn-cancel-scan');
      await page.waitFor("document.querySelector('#scan-banner').classList.contains('hidden')", 10_000);
      await page.waitFor("!document.querySelector('#scan-resume-banner').classList.contains('hidden')", 10_000);
      assert.ok((await page.getText('#scan-resume-title')).includes('was cancelled'));
      assert.ok((await page.getText('#scan-resume-detail')).includes('files indexed'));

      const cancelledBeforeResume = app.db.getLatestScanByScope('source');
      assert.equal(cancelledBeforeResume.status, 'cancelled');
      assert.ok(
        cancelledBeforeResume.hashedFiles > 0,
        `Expected cancelled scan to save hashedFiles > 0, got ${cancelledBeforeResume.hashedFiles}`,
      );

      await page.evaluate("(() => { const el = document.querySelector('#btn-resume-scan'); el.focus(); el.click(); })()");
      await page.waitFor("document.querySelector('#scan-resume-banner').classList.contains('hidden')", 10_000);
      assert.notEqual(await page.evaluate('document.activeElement?.tagName'), 'BODY');
      await page.waitFor(
        "document.querySelector('#scan-banner').classList.contains('hidden') && !document.querySelector('#btn-scan-source').disabled && Number((document.querySelector('#kpi-pc-media')?.innerText || '0').replaceAll(',', '')) >= 65",
        20_000,
      );

      const resumedScan = app.db.getLatestScanByScope('source');
      assert.equal(resumedScan.status, 'completed');
      assert.ok(
        resumedScan.reusedFiles >= cancelledBeforeResume.hashedFiles && resumedScan.reusedFiles > 0,
        `Expected resumed scan to reuse >=${cancelledBeforeResume.hashedFiles} cached files, got ${resumedScan.reusedFiles}`,
      );
      const finalIndexed = Number((await page.getText('#kpi-pc-media')).replaceAll(',', ''));
      assert.ok(finalIndexed >= 65, `Expected >=65 indexed PC files after resume, got ${finalIndexed}`);

      for (let i = 65; i < 120; i += 1) {
        videoBuf[0] = i & 0xff;
        await writeFile(path.join(liveBatchDir, `clip_${String(i).padStart(3, '0')}.mp4`), videoBuf);
      }

      await page.click('#btn-scan-source');
      await page.waitFor("!document.querySelector('#scan-banner').classList.contains('hidden')", 10_000);
      await page.waitFor("document.querySelector('#scan-progress-bar').hasAttribute('value')", 10_000);
      await page.click('#btn-cancel-scan');
      await page.waitFor("document.querySelector('#scan-banner').classList.contains('hidden')", 10_000);
      await page.waitFor("!document.querySelector('#scan-resume-banner').classList.contains('hidden')", 10_000);

      await page.click('#btn-dismiss-resume');
      await page.waitFor("document.querySelector('#scan-resume-banner').classList.contains('hidden')");
      assert.equal(
        await page.evaluate("document.querySelector('#scan-resume-banner').contains(document.activeElement)"),
        false,
      );
      assert.ok(await page.evaluate("Boolean(window.localStorage.getItem('immichCompanion.dismissedResumeKey'))"));

      const frontendCov = await page.collectScriptCoverage('/app.js');
      assert.ok(frontendCov, 'Expected V8 coverage for /app.js');
      t.diagnostic(
        `Frontend /app.js accurate V8 coverage: ${frontendCov.funcPercent}% functions (${frontendCov.coveredFuncs}/${frontendCov.totalFuncs}), ${frontendCov.bytePercent}% bytes`,
      );
      assert.ok(frontendCov.funcPercent >= 65, `Expected >=65% accurate app.js function coverage, got ${frontendCov.funcPercent}%`);
      assert.ok(frontendCov.bytePercent >= 60, `Expected >=60% accurate app.js byte coverage, got ${frontendCov.bytePercent}%`);

      await page.navigate(baseUrl);
      await page.waitFor("document.querySelector('#overview-scans').innerText.includes('cancelled')", 10_000);
      assert.equal(
        await page.evaluate("document.querySelector('#scan-resume-banner').classList.contains('hidden')"),
        true,
      );

      assert.deepEqual(page.getDialogs(), []);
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
