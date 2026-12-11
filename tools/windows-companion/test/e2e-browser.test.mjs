import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises';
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

      await page.setValue('#exact-page-size', '25');
      await page.waitFor("document.querySelectorAll('.dup-group').length === 1");

      await page.click('#exact-show-previews');
      await page.waitFor("document.querySelectorAll('#exact-groups-list .dup-thumb-wrap img').length === 0");
      assert.equal(await page.evaluate("window.localStorage.getItem('immichCompanion.showExactPreviews')"), 'false');
      await page.click('#exact-groups-list [data-preview-url]');
      await page.waitFor("!document.querySelector('#lightbox').classList.contains('hidden')");
      await page.click('#lightbox-close');
      await page.waitFor("document.querySelector('#lightbox').classList.contains('hidden')");

      await page.click('#exact-show-previews');
      await page.waitFor("document.querySelectorAll('#exact-groups-list .dup-thumb-wrap img').length === 2");
      assert.equal(await page.evaluate("window.localStorage.getItem('immichCompanion.showExactPreviews')"), 'true');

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

test(
  'browser E2E covers multi-page exact/visual pagination, incremental DOM append, video placeholder, compact persistence, in-place delete, empty states, and load error recovery',
  { skip: !findBrowserBinary() },
  async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'immich-companion-e2e-scale-'));
    const dataDir = path.join(tempRoot, 'data');
    const prefDir = path.join(tempRoot, 'Preferred');
    const otherDir = path.join(tempRoot, 'Other');
    await mkdir(prefDir, { recursive: true });
    await mkdir(otherDir, { recursive: true });

    const createdFiles = [];
    const writePair = async (idx, isVideo) => {
      const ext = isVideo ? '.mp4' : '.png';
      const payload = isVideo
        ? Buffer.concat([Buffer.from('00000018667479706d703432', 'hex'), Buffer.alloc(1200 + idx * 40, idx & 0xff)])
        : Buffer.concat([VALID_PNG_1X1, Buffer.alloc(100 + idx * 20, idx & 0xff)]);
      const nameA = isVideo ? `clip_${String(idx).padStart(2, '0')}.mp4` : `pic_${String(idx).padStart(2, '0')}.png`;
      const nameB = isVideo
        ? `clip_${String(idx).padStart(2, '0')} (1).mp4`
        : `pic_${String(idx).padStart(2, '0')} (1).png`;
      const fileA = path.join(prefDir, nameA);
      const fileB = path.join(otherDir, nameB);
      await writeFile(fileA, payload);
      await writeFile(fileB, payload);
      createdFiles.push({ idx, isVideo, ext, size: payload.length, fileA, fileB, nameA, nameB });
    };

    for (let i = 0; i < 65; i += 1) {
      await writePair(i, i === 64);
    }

    const visualGroupsPayload = Array.from({ length: 58 }, (_, i) => ({
      duplicateId: `vis-scale-${String(i).padStart(3, '0')}`,
      suggestedKeepAssetIds: [`vis-keep-${i}`],
      assets: [
        {
          id: `vis-keep-${i}`,
          originalFileName: `pic_${String(i).padStart(2, '0')}.png`,
          originalPath: `/mnt/pref/pic_${String(i).padStart(2, '0')}.png`,
          libraryId: 'lib-1',
          type: 'IMAGE',
          isFavorite: true,
          localDateTime: '2025-07-01T10:00:00.000Z',
          exifInfo: { fileSizeInByte: createdFiles[i].size, exifImageWidth: 1, exifImageHeight: 1 },
        },
        {
          id: `vis-extra-${i}`,
          originalFileName: `pic_${String(i).padStart(2, '0')} (1).png`,
          originalPath: `/mnt/other/pic_${String(i).padStart(2, '0')} (1).png`,
          libraryId: 'lib-1',
          type: 'IMAGE',
          isFavorite: false,
          localDateTime: '2025-07-01T10:00:05.000Z',
          exifInfo: { fileSizeInByte: createdFiles[i].size, exifImageWidth: 1, exifImageHeight: 1 },
        },
      ],
    }));

    const mockFetch = async (url, options = {}) => {
      const u = String(url);
      if (u.endsWith('/api/server/ping')) {
        return new Response(JSON.stringify({ res: 'pong' }), { status: 200 });
      }
      if (u.endsWith('/api/server/version')) {
        return new Response(JSON.stringify({ major: 3, minor: 4, patch: 0 }), { status: 200 });
      }
      if (u.endsWith('/api/libraries') && (!options.method || options.method === 'GET')) {
        return new Response(JSON.stringify([{ id: 'lib-1', name: 'Preferred', importPaths: ['/mnt/pref'] }]), {
          status: 200,
        });
      }
      if (u.endsWith('/api/libraries/lib-1/scan') && options.method === 'POST') {
        return new Response(null, { status: 204 });
      }
      if (u.endsWith('/api/duplicates')) {
        return new Response(JSON.stringify(visualGroupsPayload), { status: 200 });
      }
      if (u.includes('/api/assets/') && u.includes('/thumbnail')) {
        return new Response(VALID_PNG_1X1, { status: 200, headers: { 'Content-Type': 'image/png' } });
      }
      return new Response('Not found', { status: 404 });
    };

    const app = createCompanionApp({ dataDir, fetchImpl: mockFetch });
    const { port } = await app.start(0, '127.0.0.1');
    const baseUrl = `http://127.0.0.1:${port}`;
    let page = null;

    try {
      await fetch(`${baseUrl}/api/config`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sourceFolders: [prefDir, otherDir],
          preferredFolders: [prefDir],
          immichUrl: 'http://mock-immich.local',
          immichApiKey: 'test-api-key',
          pathMappings: [
            { containerPrefix: '/mnt/pref', localPrefix: prefDir },
            { containerPrefix: '/mnt/other', localPrefix: otherDir },
          ],
        }),
      });
      await fetch(`${baseUrl}/api/scan?wait=true`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'source' }),
      });

      page = await launchBrowserPage(baseUrl);
      await page.waitFor("document.querySelector('#nav-badge-exact').innerText.trim() === '65'", 10_000);

      await page.click('[data-tab="exact-duplicates"]');
      await page.waitFor("document.querySelectorAll('#exact-groups-list .dup-group').length === 50", 10_000);
      assert.equal(await page.evaluate("document.querySelectorAll('#exact-groups-list video').length"), 0);
      assert.ok(
        await page.evaluate("document.querySelector('#btn-soft-delete-all-suggested').innerText.includes('Loaded Unchecked')"),
      );
      assert.ok(
        await page.evaluate("document.querySelector('#btn-exact-load-more').innerText.includes('Load 15 More (15 remaining)')"),
      );

      assert.equal(await page.evaluate("document.querySelectorAll('#exact-groups-list .video-placeholder').length"), 2);
      await page.click('#exact-groups-list .video-placeholder');
      await page.waitFor("!document.querySelector('#lightbox').classList.contains('hidden')");
      assert.equal(await page.evaluate("Boolean(document.querySelector('#lightbox-body video'))"), true);
      await page.click('#lightbox-close');
      await page.waitFor("document.querySelector('#lightbox').classList.contains('hidden')");
      assert.equal(await page.evaluate("document.querySelectorAll('#lightbox-body video').length"), 0);

      await page.setValue('#exact-page-size', '25');
      await page.waitFor("document.querySelectorAll('#exact-groups-list .dup-group').length === 25", 10_000);
      assert.equal(await page.evaluate("window.localStorage.getItem('immichCompanion.exactPageSize')"), '25');

      await page.click('#exact-show-previews');
      await page.waitFor("document.querySelectorAll('#exact-groups-list .dup-thumb-wrap').length === 0", 10_000);
      assert.ok(
        await page.evaluate(
          "document.querySelector('#exact-groups-list [data-preview-url]')?.getAttribute('aria-label')?.startsWith('Preview ')",
        ),
      );
      await page.click('#exact-groups-list [data-preview-url]');
      await page.waitFor("!document.querySelector('#lightbox').classList.contains('hidden')");
      await page.click('#lightbox-close');
      await page.waitFor("document.querySelector('#lightbox').classList.contains('hidden')");

      await page.navigate(baseUrl);
      await page.waitFor("document.querySelector('#nav-badge-exact').innerText.trim() === '65'", 10_000);
      await page.click('[data-tab="exact-duplicates"]');
      await page.waitFor("document.querySelectorAll('#exact-groups-list .dup-group').length === 25", 10_000);
      assert.equal(await page.evaluate("document.querySelector('#exact-page-size').value"), '25');
      assert.equal(await page.evaluate("document.querySelector('#exact-show-previews').checked"), false);
      assert.equal(await page.evaluate("document.querySelectorAll('#exact-groups-list .dup-thumb-wrap').length"), 0);

      await page.evaluate(`(() => {
        const firstGroup = document.querySelector('#exact-groups-list .dup-group');
        firstGroup.__preservedRef = true;
        firstGroup.querySelectorAll('.exact-keep-toggle')[1].click();
      })()`);
      await page.waitFor("document.querySelector('#exact-groups-list .dup-group .btn-resolve-group').disabled === true");

      await page.evaluate(`(() => {
        const btn = document.getElementById('btn-exact-load-more');
        btn.click();
        btn.click();
      })()`);
      await page.waitFor("document.querySelectorAll('#exact-groups-list .dup-group').length === 50", 10_000);
      assert.equal(
        await page.evaluate("document.querySelector('#exact-groups-list .dup-group').__preservedRef === true"),
        true,
      );
      assert.equal(
        await page.evaluate(
          "new Set(Array.from(document.querySelectorAll('#exact-groups-list .dup-group')).map((el) => el.dataset.sha)).size",
        ),
        50,
      );
      assert.equal(
        await page.evaluate("document.querySelector('#exact-groups-list .dup-group .btn-resolve-group').disabled"),
        true,
      );

      await page.click('#btn-soft-delete-all-suggested');
      await page.waitFor("!document.querySelector('#confirm-modal').classList.contains('hidden')");
      const bulkMsg = await page.getText('#confirm-modal-message');
      const bulkDetail = await page.getText('#confirm-modal-detail');
      assert.ok(bulkMsg.includes('49 of 50 loaded group(s)'));
      assert.ok(bulkMsg.includes('15 unloaded group(s) will not be affected'));
      assert.ok(bulkDetail.includes('…and 44 more'));
      await page.click('#confirm-modal-cancel');
      await page.waitFor("document.querySelector('#confirm-modal').classList.contains('hidden')");

      await page.evaluate(`(() => {
        const btn = document.querySelectorAll('#exact-groups-list .dup-group')[2].querySelector('.btn-resolve-group');
        btn.focus();
        btn.click();
      })()`);
      await page.waitFor("!document.querySelector('#confirm-modal').classList.contains('hidden')");
      await page.click('#confirm-modal-ok');
      await page.waitFor("document.querySelectorAll('#exact-groups-list .dup-group').length === 49", 10_000);
      assert.equal(
        await page.evaluate("document.activeElement !== document.body && document.activeElement !== null"),
        true,
      );
      assert.equal(
        await page.evaluate("document.querySelector('#exact-groups-list .dup-group').__preservedRef === true"),
        true,
      );
      assert.equal(
        await page.evaluate("document.querySelector('#exact-groups-list .dup-group .btn-resolve-group').disabled"),
        true,
      );

      await page.click('#btn-exact-load-more');
      await page.waitFor("document.querySelectorAll('#exact-groups-list .dup-group').length === 64", 10_000);
      assert.equal(await page.evaluate("document.querySelector('#exact-pagination').classList.contains('hidden')"), true);

      await page.setValue('#exact-search', 'no-such-duplicate-match-xyz');
      await page.waitFor("document.querySelector('#exact-groups-list').innerText.includes('0 of 64')", 10_000);
      await page.click('.btn-clear-exact-filters');
      await page.waitFor("document.querySelectorAll('#exact-groups-list .dup-group').length === 25", 10_000);

      await page.evaluate(`(() => {
        const origFetch = window.fetch.bind(window);
        window.__restoreFetch = origFetch;
        window.fetch = (input, init) => {
          if (String(input).includes('/api/duplicates/exact')) {
            window.fetch = origFetch;
            return Promise.resolve(new Response(JSON.stringify({ error: 'Simulated server outage' }), {
              status: 500,
              headers: { 'Content-Type': 'application/json' },
            }));
          }
          return origFetch(input, init);
        };
      })()`);
      await page.click('#btn-refresh-exact');
      await page.waitFor("document.querySelector('#exact-groups-list').innerText.includes('Simulated server outage')", 10_000);
      assert.equal(await page.evaluate("document.querySelector('#btn-soft-delete-all-suggested').disabled"), true);
      assert.equal(await page.evaluate("document.querySelector('#exact-pagination').classList.contains('hidden')"), true);
      await page.click('#exact-show-previews');
      assert.equal(
        await page.evaluate("document.querySelector('#exact-groups-list').innerText.includes('Simulated server outage')"),
        true,
      );

      await page.click('[data-tab="visual-duplicates"]');
      await page.waitFor("document.querySelectorAll('#visual-groups-list .dup-group').length === 50", 10_000);
      assert.ok(
        await page.evaluate("document.querySelector('#btn-visual-load-more').innerText.includes('Load 8 More (8 remaining)')"),
      );
      await page.evaluate("document.querySelector('#visual-groups-list .dup-group').__visRef = true");
      await page.click('#btn-visual-load-more');
      await page.waitFor("document.querySelectorAll('#visual-groups-list .dup-group').length === 58", 10_000);
      assert.equal(
        await page.evaluate("document.querySelector('#visual-groups-list .dup-group').__visRef === true"),
        true,
      );
      assert.equal(await page.evaluate("document.querySelector('#visual-pagination').classList.contains('hidden')"), true);

      await page.evaluate("document.querySelectorAll('#visual-groups-list .dup-group')[1].querySelector('.btn-resolve-visual').click()");
      await page.waitFor("!document.querySelector('#confirm-modal').classList.contains('hidden')");
      await page.click('#confirm-modal-ok');
      await page.waitFor(
        "document.querySelectorAll('#visual-groups-list .dup-group')[1].innerText.includes('Soft-deleted')",
        10_000,
      );
      assert.equal(
        await page.evaluate("document.querySelector('#visual-groups-list .dup-group').__visRef === true"),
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

test(
  'browser E2E covers Duplicate Folders, subtree rollup, Overlapping Folder Pairs, Same-folder copy names, and Bulk Clean All Matching with Dry-Run Preview and Undo Batch',
  { skip: !findBrowserBinary() },
  async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'immich-companion-e2e-stage1-'));
    const dataDir = path.join(tempRoot, 'data');
    const prefDir = path.join(tempRoot, 'Preferred', '2023');
    const downloadsRoot = path.join(tempRoot, 'Downloads');
    const fullMirrorDir = path.join(downloadsRoot, 'FullMirror');
    const partialDumpDir = path.join(downloadsRoot, 'PartialDump');
    const treeSub1 = path.join(downloadsRoot, 'TreeDump', 'Sub1');
    const treeSub2 = path.join(downloadsRoot, 'TreeDump', 'Sub2');

    await mkdir(prefDir, { recursive: true });
    await mkdir(fullMirrorDir, { recursive: true });
    await mkdir(partialDumpDir, { recursive: true });
    await mkdir(treeSub1, { recursive: true });
    await mkdir(treeSub2, { recursive: true });

    const p1 = Buffer.concat([VALID_PNG_1X1, Buffer.from('stage1-img-1')]);
    const p2 = Buffer.concat([VALID_PNG_1X1, Buffer.from('stage1-img-2')]);
    const p3 = Buffer.concat([VALID_PNG_1X1, Buffer.from('stage1-img-3')]);
    const pUnique = Buffer.concat([VALID_PNG_1X1, Buffer.from('stage1-unique-only')]);

    const prefImg1 = path.join(prefDir, 'img_1.png');
    const prefImg1Copy = path.join(prefDir, 'img_1 (1).png');
    const prefImg2 = path.join(prefDir, 'img_2.png');
    const prefImg3 = path.join(prefDir, 'img_3.png');

    await writeFile(prefImg1, p1);
    await writeFile(prefImg1Copy, p1);
    await writeFile(prefImg2, p2);
    await writeFile(prefImg3, p3);

    const mirror1 = path.join(fullMirrorDir, 'img_1.png');
    const mirror2 = path.join(fullMirrorDir, 'img_2.png');
    const mirror3 = path.join(fullMirrorDir, 'img_3.png');
    await writeFile(mirror1, p1);
    await writeFile(mirror2, p2);
    await writeFile(mirror3, p3);

    const partialDup = path.join(partialDumpDir, 'img_2.png');
    const partialUnique = path.join(partialDumpDir, 'unique_keep.png');
    await writeFile(partialDup, p2);
    await writeFile(partialUnique, pUnique);

    const treeFile1 = path.join(treeSub1, 'img_1.png');
    const treeFile2 = path.join(treeSub2, 'img_3.png');
    await writeFile(treeFile1, p1);
    await writeFile(treeFile2, p3);

    const app = createCompanionApp({ dataDir });
    const { port } = await app.start(0, '127.0.0.1');
    const baseUrl = `http://127.0.0.1:${port}`;
    let page = null;

    try {
      await fetch(`${baseUrl}/api/config`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sourceFolders: [path.join(tempRoot, 'Preferred'), downloadsRoot],
          preferredFolders: [path.join(tempRoot, 'Preferred')],
        }),
      });
      await fetch(`${baseUrl}/api/scan?wait=true`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'source' }),
      });

      page = await launchBrowserPage(baseUrl);
      await page.waitFor("document.querySelector('#nav-badge-exact').innerText.trim() === '3'", 10_000);

      await page.click('[data-tab="exact-duplicates"]');
      await page.waitFor("document.querySelectorAll('#exact-groups-list .dup-group').length === 3", 10_000);
      await page.waitFor("Number(document.querySelector('#exact-folders-badge').innerText.trim()) >= 4", 10_000);

      await page.click('#exact-only-copy-names');
      await page.waitFor("document.querySelectorAll('#exact-groups-list .dup-group').length === 1", 10_000);

      await page.click('#btn-bulk-clean-matching');
      await page.waitFor("!document.querySelector('#confirm-modal').classList.contains('hidden')", 10_000);
      const copyPlanMsg = await page.getText('#confirm-modal-message');
      assert.ok(copyPlanMsg.includes('1 file(s)'));
      assert.ok(copyPlanMsg.includes('Guaranteed (based on current scan index): at least 1 byte-identical copy'));
      assert.ok(copyPlanMsg.includes('Uses automatic keep rules'));
      const copyWarnVisible = await page.evaluate(
        "!document.querySelector('#confirm-modal-warning').classList.contains('hidden')",
      );
      assert.equal(copyWarnVisible, true);
      await page.click('#confirm-modal-ok');
      await page.waitFor("document.querySelector('#toast-container').innerText.includes('Undo Batch')", 10_000);
      assert.equal(await fileExists(prefImg1Copy), false);
      assert.equal(await fileExists(prefImg1), true);

      await page.click('#toast-container .toast-action-btn');
      await page.waitFor(
        "document.querySelector('#toast-container').innerText.includes('Restored 1 file(s)')",
        10_000,
      );
      assert.equal(await fileExists(prefImg1Copy), true);

      await page.click('#btn-bulk-clean-matching');
      await page.waitFor("!document.querySelector('#confirm-modal').classList.contains('hidden')", 10_000);
      await page.click('#confirm-modal-ok');
      await page.waitFor("document.querySelector('#toast-container').innerText.includes('Bulk soft-deleted 1 file(s)')", 10_000);
      assert.equal(await fileExists(prefImg1Copy), false);

      await page.evaluate(`(() => {
        const groupsTab = document.getElementById('exact-tab-groups');
        groupsTab.focus();
        groupsTab.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
      })()`);
      await page.waitFor("document.querySelector('#folders-list').textContent.includes('FullMirror')", 10_000);
      assert.equal(await page.evaluate("document.getElementById('exact-tab-folders').getAttribute('tabindex')"), '0');
      assert.equal(await page.evaluate("document.getElementById('exact-tab-groups').getAttribute('tabindex')"), '-1');
      assert.ok(await page.evaluate("document.querySelector('#folders-list').textContent.includes('2 Competing Folders')"));
      assert.ok(await page.evaluate("document.querySelector('#folders-list').textContent.includes('100% Redundant')"));
      assert.ok(await page.evaluate("document.querySelector('#folders-list').textContent.includes('1 unique kept')"));
      assert.equal(
        await page.evaluate(
          `document.querySelector('.folder-choice-row[data-folder-path=' + JSON.stringify(${JSON.stringify(prefDir)}) + ']').classList.contains('is-keep')`,
        ),
        true,
      );
      assert.equal(
        await page.evaluate(
          `document.querySelector('.folder-choice-row[data-folder-path=' + JSON.stringify(${JSON.stringify(fullMirrorDir)}) + ']').classList.contains('is-delete')`,
        ),
        true,
      );

      await page.evaluate(`(() => {
        const btn = document.querySelector('#folders-list .folder-sample-thumb[data-preview-url]');
        if (btn) btn.click();
      })()`);
      await page.waitFor("!document.querySelector('#lightbox').classList.contains('hidden')", 10_000);
      await page.click('#lightbox-close');
      await page.waitFor("document.querySelector('#lightbox').classList.contains('hidden')", 10_000);

      await page.evaluate(
        `document.querySelector('.btn-folder-choice[data-folder-path=' + JSON.stringify(${JSON.stringify(prefDir)}) + '][data-choice="delete"]').click()`,
      );
      await page.waitFor(
        `document.querySelector('.folder-choice-row[data-folder-path=' + JSON.stringify(${JSON.stringify(prefDir)}) + ']').classList.contains('is-delete') && document.querySelector('.folder-choice-row[data-folder-path=' + JSON.stringify(${JSON.stringify(fullMirrorDir)}) + ']').classList.contains('is-keep')`,
        10_000,
      );
      await page.evaluate(
        `document.querySelector('.folder-choice-row[data-folder-path=' + JSON.stringify(${JSON.stringify(prefDir)}) + ']').closest('.folder-dup-card').querySelector('.btn-clean-folder-set').click()`,
      );
      await page.waitFor("!document.querySelector('#confirm-modal').classList.contains('hidden')", 10_000);
      const prefWarnText = await page.getText('#confirm-modal-warning');
      assert.ok(prefWarnText.includes('Preferred Folders'));
      await page.click('#confirm-modal-cancel');
      await page.waitFor("document.querySelector('#confirm-modal').classList.contains('hidden')", 10_000);
      await page.waitFor(
        `document.activeElement === document.querySelector('.folder-choice-row[data-folder-path=' + JSON.stringify(${JSON.stringify(prefDir)}) + ']').closest('.folder-dup-card').querySelector('.btn-clean-folder-set')`,
        10_000,
      );

      await page.evaluate(
        `document.querySelector('.btn-folder-choice[data-folder-path=' + JSON.stringify(${JSON.stringify(prefDir)}) + '][data-choice="keep"]').click()`,
      );
      await page.waitFor(
        `document.querySelector('.folder-choice-row[data-folder-path=' + JSON.stringify(${JSON.stringify(prefDir)}) + ']').classList.contains('is-keep') && document.querySelector('.folder-choice-row[data-folder-path=' + JSON.stringify(${JSON.stringify(fullMirrorDir)}) + ']').classList.contains('is-delete')`,
        10_000,
      );

      await page.setValue('#folders-search', 'no-such-folder-match');
      await page.waitFor("document.querySelectorAll('#folders-list .btn-clear-folder-filters').length === 1", 10_000);
      await page.click('#folders-list .btn-clear-folder-filters');
      await page.waitFor("document.querySelector('#folders-list').textContent.includes('FullMirror')", 10_000);

      await page.evaluate(`(() => {
        const sel = document.getElementById('folders-sort');
        sel.value = 'size';
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await page.waitFor("document.querySelectorAll('#folders-list .btn-clean-folder-set').length >= 4", 10_000);

      await page.click('#folders-only-redundant');
      await page.waitFor(
        `document.querySelector('.folder-choice-row[data-folder-path=' + JSON.stringify(${JSON.stringify(fullMirrorDir)}) + ']') !== null && document.querySelector('.folder-choice-row[data-folder-path=' + JSON.stringify(${JSON.stringify(partialDumpDir)}) + ']') === null`,
        10_000,
      );
      await page.click('#folders-only-redundant');
      await page.waitFor(
        `document.querySelector('.folder-choice-row[data-folder-path=' + JSON.stringify(${JSON.stringify(partialDumpDir)}) + ']') !== null`,
        10_000,
      );

      await page.click('#folders-include-subtrees');
      await page.waitFor("document.querySelector('#folders-list').textContent.includes('2 folders in tree')", 10_000);
      await page.click('#folders-include-subtrees');
      await page.waitFor(
        "document.querySelectorAll('#folders-list .btn-clean-folder-set').length > 0 && !document.querySelector('#folders-list').textContent.includes('2 folders in tree')",
        10_000,
      );

      await page.click('#btn-folders-queue-recommended');
      await page.waitFor(
        "document.querySelectorAll('#folders-list .folder-set-queue-cb:checked').length >= 2 && !document.querySelector('#btn-folders-apply-batch').disabled",
        10_000,
      );
      await page.click('#btn-folders-clear-queue');
      await page.waitFor(
        "document.querySelectorAll('#folders-list .folder-set-queue-cb:checked').length === 0 && document.querySelector('#btn-folders-apply-batch').disabled",
        10_000,
      );

      await page.evaluate(`(() => {
        const c1 = document.querySelector('.folder-choice-row[data-folder-path=' + JSON.stringify(${JSON.stringify(fullMirrorDir)}) + ']').closest('.folder-dup-card').querySelector('.folder-set-queue-cb');
        const c2 = document.querySelector('.folder-choice-row[data-folder-path=' + JSON.stringify(${JSON.stringify(partialDumpDir)}) + ']').closest('.folder-dup-card').querySelector('.folder-set-queue-cb');
        c1.click();
        c2.click();
      })()`);
      await page.waitFor(
        "document.querySelectorAll('#folders-list .folder-set-queue-cb:checked').length === 2 && document.querySelector('#btn-folders-apply-batch').textContent.includes('2 Sets')",
        10_000,
      );
      await page.click('#btn-folders-apply-batch');
      await page.waitFor("!document.querySelector('#confirm-modal').classList.contains('hidden')", 10_000);
      const batchMsg = await page.getText('#confirm-modal-message');
      assert.ok(batchMsg.includes('4 file(s)'));
      await page.click('#confirm-modal-ok');
      await page.waitFor(
        "!document.querySelector('#folders-list').textContent.includes('FullMirror') && !document.querySelector('#folders-list').textContent.includes('PartialDump')",
        10_000,
      );
      const batchToast = await page.getText('#toast-container');
      assert.ok(batchToast.includes('and removed 1 empty folder(s)'));
      assert.equal(await fileExists(fullMirrorDir), false);
      assert.equal(await fileExists(partialDumpDir), true);
      assert.equal(await fileExists(mirror1), false);
      assert.equal(await fileExists(mirror2), false);
      assert.equal(await fileExists(mirror3), false);
      assert.equal(await fileExists(partialDup), false);
      assert.equal(await fileExists(partialUnique), true);
      assert.equal(await fileExists(prefImg1), true);

      await page.click('[data-exact-view="pairs"]');
      await page.waitFor("document.querySelectorAll('#pairs-list .btn-clean-pair').length >= 2", 10_000);
      assert.ok(await page.evaluate("document.querySelector('#pairs-list').textContent.includes('Preferred #1')"));

      await page.setValue('#pairs-search', 'Sub1');
      await page.waitFor("document.querySelectorAll('#pairs-list .folder-dup-card').length === 1", 10_000);
      assert.equal(await page.evaluate("document.querySelector('#exact-pairs-badge').innerText.trim()"), '2');

      await page.evaluate("document.querySelector('#pairs-list .btn-pair-choice[data-side=\"B\"][data-choice=\"keep\"]').click()");
      await page.waitFor(
        "document.querySelector('#pairs-list .btn-pair-choice[data-side=\"B\"][data-choice=\"keep\"]').getAttribute('aria-pressed') === 'true'",
        10_000,
      );
      await page.evaluate("document.querySelector('#pairs-list .btn-pair-choice[data-side=\"A\"][data-choice=\"keep\"]').click()");
      await page.waitFor(
        "document.querySelector('#pairs-list .btn-pair-choice[data-side=\"A\"][data-choice=\"keep\"]').getAttribute('aria-pressed') === 'true'",
        10_000,
      );

      await page.evaluate("document.querySelector('#pairs-list .btn-clean-pair').click()");
      await page.waitFor("!document.querySelector('#confirm-modal').classList.contains('hidden')", 10_000);
      await page.click('#confirm-modal-ok');
      await page.waitFor("Number(document.querySelector('#exact-pairs-badge').innerText.trim()) === 1", 10_000);
      assert.equal(await fileExists(treeFile1), false);
      assert.equal(await fileExists(prefImg1), true);

      await page.evaluate(`(() => {
        const origFetch = window.fetch;
        window.__origFetch = origFetch;
        window.fetch = (url, opts) => {
          if (String(url).startsWith('/api/duplicates/folders')) {
            return Promise.reject(new Error('Simulated folder analysis outage'));
          }
          return origFetch(url, opts);
        };
      })()`);
      await page.click('#btn-refresh-exact');
      await page.waitFor(
        "document.querySelector('#pairs-list').textContent.includes('Could not analyze overlapping folder pairs')",
        10_000,
      );
      assert.equal(await page.evaluate("document.querySelector('#btn-refresh-exact').disabled"), false);
      await page.evaluate(`(() => {
        if (window.__origFetch) {
          window.fetch = window.__origFetch;
        }
      })()`);

      await page.evaluate(`(() => {
        const origFetch = window.fetch;
        window.__origFetch = origFetch;
        window.fetch = (url, opts) => {
          if (String(url) === '/api/soft-delete/status') {
            return Promise.reject(new Error('Simulated poll disconnect'));
          }
          return origFetch(url, opts);
        };
        updateBulkDeleteBanner({
          running: true,
          cancelling: false,
          mode: 'quarantine',
          totalFiles: 10,
          totalBytes: 1000,
          summaryLabel: 'Simulated job',
          progress: { processedFiles: 1, totalFiles: 10, deletedFiles: 1, errorCount: 0, completedBytes: 100, currentFile: 'a.png' },
        });
        startBulkDeletePolling();
      })()`);
      await page.waitFor(
        "document.querySelector('#bulk-delete-banner').classList.contains('hidden') && document.querySelector('#toast-container').innerText.includes('Lost connection to companion server while polling bulk soft-delete progress')",
        10_000,
      );
      await page.evaluate(`(() => {
        if (window.__origFetch) {
          window.fetch = window.__origFetch;
        }
      })()`);

      for (let i = 0; i < 55; i += 1) {
        const extraDir = path.join(downloadsRoot, `ExtraPageDir_${String(i).padStart(2, '0')}`);
        await mkdir(extraDir, { recursive: true });
        await writeFile(path.join(extraDir, 'img_3.png'), p3);
      }
      await fetch(`${baseUrl}/api/scan?wait=true`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'source' }),
      });

      await page.click('[data-exact-view="folders"]');
      await page.waitFor(
        "!document.querySelector('#folders-pagination').classList.contains('hidden') && document.querySelectorAll('#folders-list .folder-dup-card').length === 50",
        10_000,
      );
      await page.click('#btn-folders-load-more');
      await page.waitFor(
        "document.querySelectorAll('#folders-list .folder-dup-card').length > 50 && document.querySelector('#folders-pagination').classList.contains('hidden')",
        10_000,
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

test(
  'Stage 2 E2E browser: Remembered Mirror-Delete from PC, Needs Manual Review, same-drive quarantine, Backup Drive badge, Undo Batch, Dismiss, and Audit filter',
  { skip: !findBrowserBinary() },
  async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'immich-companion-e2e-mirror-'));
    const pcRoot = path.join(tempRoot, 'PC');
    const backupRoot = path.join(tempRoot, 'Backup');
    const quarantineDir = path.join(tempRoot, 'PCQuarantine');
    const dataDir = path.join(tempRoot, 'data');

    await mkdir(path.join(pcRoot, 'Keep'), { recursive: true });
    await mkdir(path.join(pcRoot, 'Dup'), { recursive: true });
    await mkdir(path.join(backupRoot, 'Keep'), { recursive: true });
    await mkdir(path.join(backupRoot, 'Dup'), { recursive: true });
    await mkdir(path.join(backupRoot, 'RelocA'), { recursive: true });
    await mkdir(path.join(backupRoot, 'RelocB'), { recursive: true });
    await mkdir(quarantineDir, { recursive: true });

    const exactBytes = Buffer.concat([VALID_PNG_1X1, Buffer.from('stage2-mirror-exact')]);
    const relocBytes = Buffer.concat([VALID_PNG_1X1, Buffer.from('stage2-mirror-reloc')]);
    const onlyBytes = Buffer.concat([VALID_PNG_1X1, Buffer.from('stage2-mirror-only')]);

    const exactKeepPc = path.join(pcRoot, 'Keep', 'exact.png');
    const exactDupPc = path.join(pcRoot, 'Dup', 'exact.png');
    const exactKeepBak = path.join(backupRoot, 'Keep', 'exact.png');
    const exactDupBak = path.join(backupRoot, 'Dup', 'exact.png');
    await writeFile(exactKeepPc, exactBytes);
    await writeFile(exactDupPc, exactBytes);
    await writeFile(exactKeepBak, exactBytes);
    await writeFile(exactDupBak, exactBytes);

    const relocKeepPc = path.join(pcRoot, 'Keep', 'reloc.png');
    const relocDupPc = path.join(pcRoot, 'Dup', 'reloc.png');
    const relocBakA = path.join(backupRoot, 'RelocA', 'reloc_a.png');
    const relocBakB = path.join(backupRoot, 'RelocB', 'reloc_b.png');
    await writeFile(relocKeepPc, relocBytes);
    await writeFile(relocDupPc, relocBytes);
    await writeFile(relocBakA, relocBytes);
    await writeFile(relocBakB, relocBytes);

    const onlyKeepPc = path.join(pcRoot, 'Keep', 'only.png');
    const onlyDupPc = path.join(pcRoot, 'Dup', 'only.png');
    const onlyBak = path.join(backupRoot, 'Dup', 'only.png');
    await writeFile(onlyKeepPc, onlyBytes);
    await writeFile(onlyDupPc, onlyBytes);
    await writeFile(onlyBak, onlyBytes);

    const app = createCompanionApp({ dataDir });
    const { port } = await app.start(0, '127.0.0.1');
    const baseUrl = `http://127.0.0.1:${port}`;
    let page = null;

    try {
      await fetch(`${baseUrl}/api/config`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sourceFolders: [pcRoot],
          preferredFolders: [path.join(pcRoot, 'Keep')],
          backupFolders: [backupRoot],
          quarantineDir,
          softDeleteMode: 'quarantine',
        }),
      });
      await fetch(`${baseUrl}/api/scan?wait=true`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'all' }),
      });
      await fetch(`${baseUrl}/api/soft-delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paths: [exactDupPc, relocDupPc, onlyDupPc], reason: 'duplicate' }),
      });

      page = await launchBrowserPage(baseUrl);
      await page.waitFor("document.querySelector('#kpi-pc-media')?.innerText.trim() === '3'", 10_000);

      await page.click('.nav-item[data-tab="backup"]');
      await page.waitFor("document.querySelector('#backup-mirror-badge')?.innerText.trim() === '2'", 10_000);

      await page.evaluate(`(() => {
        const firstTab = document.querySelector('#backup-subtab-missing');
        firstTab.focus();
        firstTab.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
      })()`);
      await page.waitFor("document.querySelector('#backup-view-mirror').classList.contains('active')", 10_000);

      const summaryText = await page.evaluate("document.querySelector('#backup-mirror-summary').textContent");
      assert.match(summaryText, /1 exact match/i);
      assert.match(summaryText, /1 needing manual review/i);
      assert.match(summaryText, /1 protected/i);

      assert.equal(await page.evaluate("document.querySelectorAll('.mirror-exact-cb:checked').length"), 1);
      assert.equal(await page.evaluate("document.querySelectorAll('.mirror-manual-cb:checked').length"), 0);
      assert.match(
        await page.evaluate("document.querySelector('#btn-apply-backup-mirror').textContent"),
        /1 Selected/,
      );

      await page.evaluate(`(() => {
        const cbs = [...document.querySelectorAll('.mirror-manual-cb')];
        const target = cbs.find((el) => el.dataset.backupPath.endsWith('reloc_b.png'));
        target.click();
      })()`);
      await page.waitFor(
        "document.querySelector('#btn-apply-backup-mirror').textContent.includes('2 Selected')",
        10_000,
      );

      await page.click('#btn-apply-backup-mirror');
      await page.waitFor("!document.querySelector('#confirm-modal').classList.contains('hidden')", 10_000);
      const modalText = await page.evaluate("document.querySelector('#confirm-modal-message').textContent");
      assert.match(modalText, /2 file\(s\)/);
      assert.match(modalText, /\.immich-companion-quarantine/);

      await page.click('#confirm-modal-ok');
      await page.waitFor(
        "document.querySelector('#backup-mirror-badge').innerText.trim() === '0' && document.querySelector('#toast-container').innerText.includes('.immich-companion-quarantine')",
        10_000,
      );

      assert.equal(await fileExists(exactDupBak), false);
      assert.equal(await fileExists(relocBakB), false);
      assert.equal(await fileExists(exactKeepBak), true);
      assert.equal(await fileExists(relocBakA), true);
      assert.equal(await fileExists(onlyBak), true);
      assert.equal(await fileExists(path.join(backupRoot, '.immich-companion-quarantine')), true);

      await page.click('.nav-item[data-tab="quarantine"]');
      await page.waitFor(
        "document.querySelector('#quarantine-list').textContent.includes('Backup Drive') && document.querySelector('#quarantine-list').textContent.includes('Undo Backup Batch')",
        10_000,
      );

      await page.evaluate(`(() => {
        const btns = [...document.querySelectorAll('.btn-restore-batch')];
        const backupBtn = btns.find((b) => b.textContent.includes('Undo Backup Batch'));
        backupBtn.click();
      })()`);
      await page.waitFor(
        "!document.querySelector('#quarantine-list').textContent.includes('Backup Drive')",
        10_000,
      );

      assert.equal(await fileExists(exactDupBak), true);
      assert.equal(await fileExists(relocBakB), true);

      await page.click('.nav-item[data-tab="backup"]');
      await page.waitFor("document.querySelector('#backup-mirror-badge').innerText.trim() === '2'", 10_000);
      await page.click('#backup-subtab-mirror');
      await page.waitFor("document.querySelectorAll('.mirror-manual-card').length === 1", 10_000);

      await page.click('.mirror-manual-card .btn-mirror-dismiss');
      await page.waitFor(
        "document.querySelectorAll('.mirror-manual-card').length === 0 && document.querySelector('#backup-mirror-badge').innerText.trim() === '1'",
        10_000,
      );
      assert.equal(await fileExists(relocBakB), true);

      await page.click('.nav-item[data-tab="audit"]');
      await page.waitFor("document.querySelector('#audit-action-filter') !== null", 10_000);
      await page.evaluate(`(() => {
        const sel = document.querySelector('#audit-action-filter');
        sel.value = 'backup_mirror_delete';
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await page.waitFor(
        "document.querySelector('#audit-summary-bar').textContent.includes('Showing 2 of 2')",
        10_000,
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

test(
  'Stage 2 E2E browser guardrails: unscanned backup, selection preservation on dismiss, manual-review last-copy & duplicate candidate blocks, Select All sync, toast Undo Batch, dismiss-all/absent, disconnected drive UI, Purge All breakdown, and pagination',
  { skip: !findBrowserBinary() },
  async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'immich-companion-e2e-mirror-guard-'));
    const pcRoot = path.join(tempRoot, 'PC');
    const backupRoot = path.join(tempRoot, 'Backup');
    const backupUnplugged = path.join(tempRoot, 'BackupUnplugged');
    const quarantineDir = path.join(tempRoot, 'PCQuarantine');
    const dataDir = path.join(tempRoot, 'data');

    await mkdir(path.join(pcRoot, 'Keep'), { recursive: true });
    await mkdir(path.join(pcRoot, 'Dup1'), { recursive: true });
    await mkdir(path.join(pcRoot, 'Dup2'), { recursive: true });
    await mkdir(path.join(backupRoot, 'Keep'), { recursive: true });
    await mkdir(path.join(backupRoot, 'Dup1'), { recursive: true });
    await mkdir(path.join(backupRoot, 'Dup2'), { recursive: true });
    await mkdir(path.join(backupRoot, 'RelocA'), { recursive: true });
    await mkdir(path.join(backupRoot, 'RelocB'), { recursive: true });
    await mkdir(quarantineDir, { recursive: true });

    const ex1 = Buffer.concat([VALID_PNG_1X1, Buffer.from('guard-exact-1')]);
    const ex2 = Buffer.concat([VALID_PNG_1X1, Buffer.from('guard-exact-2')]);
    const sharedManual = Buffer.concat([VALID_PNG_1X1, Buffer.from('guard-shared-manual')]);
    const absBytes = Buffer.concat([VALID_PNG_1X1, Buffer.from('guard-absent')]);

    const ex1Pc = path.join(pcRoot, 'Dup1', 'ex1.png');
    const ex2Pc = path.join(pcRoot, 'Dup1', 'ex2.png');
    const man1Pc = path.join(pcRoot, 'Dup1', 'man.png');
    const man2Pc = path.join(pcRoot, 'Dup2', 'man.png');
    const absPc = path.join(pcRoot, 'Dup1', 'abs.png');

    await writeFile(path.join(pcRoot, 'Keep', 'ex1.png'), ex1);
    await writeFile(ex1Pc, ex1);
    await writeFile(path.join(pcRoot, 'Keep', 'ex2.png'), ex2);
    await writeFile(ex2Pc, ex2);
    await writeFile(path.join(pcRoot, 'Keep', 'man.png'), sharedManual);
    await writeFile(man1Pc, sharedManual);
    await writeFile(man2Pc, sharedManual);
    await writeFile(path.join(pcRoot, 'Keep', 'abs.png'), absBytes);
    await writeFile(absPc, absBytes);

    const ex1BakDup = path.join(backupRoot, 'Dup1', 'ex1.png');
    const ex2BakDup = path.join(backupRoot, 'Dup1', 'ex2.png');
    await writeFile(path.join(backupRoot, 'Keep', 'ex1.png'), ex1);
    await writeFile(ex1BakDup, ex1);
    await writeFile(path.join(backupRoot, 'Keep', 'ex2.png'), ex2);
    await writeFile(ex2BakDup, ex2);
    await writeFile(path.join(backupRoot, 'RelocA', 'm_a.png'), sharedManual);
    await writeFile(path.join(backupRoot, 'RelocB', 'm_b.png'), sharedManual);

    const app = createCompanionApp({ dataDir });
    const { port } = await app.start(0, '127.0.0.1');
    const baseUrl = `http://127.0.0.1:${port}`;
    let page = null;

    try {
      await fetch(`${baseUrl}/api/config`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sourceFolders: [pcRoot],
          preferredFolders: [path.join(pcRoot, 'Keep')],
          backupFolders: [backupRoot],
          quarantineDir,
          softDeleteMode: 'quarantine',
        }),
      });
      await fetch(`${baseUrl}/api/scan?wait=true`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'source' }),
      });
      await fetch(`${baseUrl}/api/soft-delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paths: [ex1Pc, ex2Pc, man1Pc, man2Pc, absPc], reason: 'duplicate' }),
      });

      page = await launchBrowserPage(baseUrl);
      await page.waitFor("document.querySelector('#kpi-pc-media')?.innerText.trim() === '4'", 10_000);
      await page.click('.nav-item[data-tab="backup"]');
      await page.click('#backup-subtab-mirror');
      await page.waitFor(
        "document.querySelector('#backup-mirror-banner').textContent.includes('not scanned yet')",
        10_000,
      );
      assert.equal(
        await page.evaluate("document.querySelector('#btn-mirror-dismiss-absent').classList.contains('hidden')"),
        true,
      );

      await fetch(`${baseUrl}/api/scan?wait=true`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'backup' }),
      });
      await page.click('.nav-item[data-tab="overview"]');
      await page.click('.nav-item[data-tab="backup"]');
      await page.click('#backup-subtab-mirror');
      await page.waitFor(
        "document.querySelectorAll('.mirror-exact-cb').length === 2 && document.querySelectorAll('.mirror-manual-card').length === 2",
        10_000,
      );
      assert.equal(
        await page.evaluate("document.querySelector('#btn-mirror-dismiss-absent').classList.contains('hidden')"),
        false,
      );

      await page.evaluate(`(() => {
        const cards = [...document.querySelectorAll('.mirror-manual-card')];
        const c1a = [...cards[0].querySelectorAll('.mirror-manual-cb')].find((el) => el.dataset.backupPath.endsWith('m_a.png'));
        const c1b = [...cards[0].querySelectorAll('.mirror-manual-cb')].find((el) => el.dataset.backupPath.endsWith('m_b.png'));
        c1a.click();
        c1b.click();
      })()`);
      assert.equal(await page.evaluate("document.querySelectorAll('.mirror-manual-cb:checked').length"), 1);

      await page.evaluate(`(() => {
        const cards = [...document.querySelectorAll('.mirror-manual-card')];
        const c2b = [...cards[1].querySelectorAll('.mirror-manual-cb')].find((el) => el.dataset.backupPath.endsWith('m_b.png'));
        c2b.click();
      })()`);
      await page.waitFor(
        "document.querySelector('#toast-container').innerText.includes('already selected under another item')",
        10_000,
      );

      await page.evaluate(`(() => {
        const cards = [...document.querySelectorAll('.mirror-manual-card')];
        const c2a = [...cards[1].querySelectorAll('.mirror-manual-cb')].find((el) => el.dataset.backupPath.endsWith('m_a.png'));
        c2a.click();
      })()`);
      await page.waitFor(
        "document.querySelector('#toast-container').innerText.includes('At least 1 copy must remain')",
        10_000,
      );

      await page.evaluate(`(() => {
        const ex1Cb = [...document.querySelectorAll('.mirror-exact-cb')].find((el) => el.dataset.backupPath.endsWith('ex1.png'));
        ex1Cb.click();
      })()`);
      await page.waitFor(
        "document.querySelectorAll('.mirror-exact-cb:checked').length === 1 && document.querySelector('#mirror-exact-select-all').indeterminate === true",
        10_000,
      );

      await page.click('#btn-mirror-dismiss-absent');
      await page.waitFor(
        "document.querySelector('#btn-mirror-dismiss-absent').classList.contains('hidden')",
        10_000,
      );
      assert.equal(
        await page.evaluate(
          "[...document.querySelectorAll('.mirror-exact-cb')].find((el) => el.dataset.backupPath.endsWith('ex1.png')).checked",
        ),
        false,
      );
      assert.equal(await page.evaluate("document.querySelectorAll('.mirror-manual-cb:checked').length"), 1);

      await page.evaluate(`(() => {
        const firstManualDismiss = document.querySelector('#backup-mirror-manual-list .btn-mirror-dismiss');
        firstManualDismiss.focus();
        firstManualDismiss.click();
      })()`);
      await page.waitFor("document.querySelectorAll('.mirror-manual-card').length === 1", 10_000);
      assert.equal(
        await page.evaluate(
          "Boolean(document.activeElement && document.activeElement.classList.contains('btn-mirror-dismiss') && !document.activeElement.disabled && document.getElementById('backup-mirror-manual-list').contains(document.activeElement))",
        ),
        true,
      );

      await page.click('#btn-mirror-dismiss-all-manual');
      await page.waitFor("!document.querySelector('#confirm-modal').classList.contains('hidden')", 10_000);
      await page.click('#confirm-modal-ok');
      await page.waitFor("document.querySelectorAll('.mirror-manual-card').length === 0", 10_000);
      assert.equal(
        await page.evaluate(
          "[...document.querySelectorAll('.mirror-exact-cb')].find((el) => el.dataset.backupPath.endsWith('ex1.png')).checked",
        ),
        false,
      );

      await page.click('#mirror-exact-select-all');
      await page.waitFor("document.querySelectorAll('.mirror-exact-cb:checked').length === 2", 10_000);
      await page.click('#mirror-exact-select-all');
      await page.waitFor("document.querySelectorAll('.mirror-exact-cb:checked').length === 0", 10_000);
      await page.evaluate(`(() => {
        const ex2Cb = [...document.querySelectorAll('.mirror-exact-cb')].find((el) => el.dataset.backupPath.endsWith('ex2.png'));
        ex2Cb.click();
      })()`);
      await page.click('#btn-apply-backup-mirror');
      await page.waitFor("!document.querySelector('#confirm-modal').classList.contains('hidden')", 10_000);
      const exactOnlyModal = await page.evaluate("document.querySelector('#confirm-modal-message').textContent");
      assert.match(exactOnlyModal, /1 exact, 0 manual review/);
      await page.click('#confirm-modal-ok');
      await page.waitFor(
        "document.querySelector('#backup-mirror-badge').innerText.trim() === '1' && document.querySelector('#toast-container .toast-action-btn') !== null",
        10_000,
      );
      assert.equal(await fileExists(ex2BakDup), false);

      await page.evaluate(`(() => {
        const btns = [...document.querySelectorAll('#toast-container .toast-action-btn')];
        btns[btns.length - 1].click();
      })()`);
      await page.waitFor("document.querySelector('#backup-mirror-badge').innerText.trim() === '2'", 10_000);
      assert.equal(await fileExists(ex2BakDup), true);

      await page.evaluate(`(() => {
        const ex2Cb = [...document.querySelectorAll('.mirror-exact-cb')].find((el) => el.dataset.backupPath.endsWith('ex2.png'));
        ex2Cb.click();
      })()`);
      await page.click('#btn-apply-backup-mirror');
      await page.waitFor("!document.querySelector('#confirm-modal').classList.contains('hidden')", 10_000);
      await page.click('#confirm-modal-ok');
      await page.waitFor("document.querySelector('#backup-mirror-badge').innerText.trim() === '1'", 10_000);

      await page.click('.nav-item[data-tab="quarantine"]');
      await page.waitFor("document.querySelector('#quarantine-dir-label').textContent.includes('.immich-companion-quarantine')", 10_000);
      await page.click('#btn-purge-all');
      await page.waitFor("!document.querySelector('#confirm-modal').classList.contains('hidden')", 10_000);
      const purgeAllDetail = await page.evaluate("document.querySelector('#confirm-modal-detail').textContent");
      assert.match(purgeAllDetail, /PC Quarantine/);
      assert.match(purgeAllDetail, /External Backup Drive/);
      await page.click('#confirm-modal-cancel');
      await page.waitFor("document.querySelector('#confirm-modal').classList.contains('hidden')", 10_000);

      await rename(backupRoot, backupUnplugged);
      try {
        await page.click('#btn-refresh-quarantine');
        await page.waitFor(
          "document.querySelector('#quarantine-list').textContent.includes('Drive Disconnected')",
          10_000,
        );
        await page.click('.nav-item[data-tab="backup"]');
        await page.click('#backup-subtab-mirror');
        await page.waitFor(
          "document.querySelector('#backup-mirror-banner').textContent.includes('disconnected') && document.querySelector('#btn-apply-backup-mirror').disabled === true",
          10_000,
        );
        assert.equal(
          await page.evaluate("document.querySelectorAll('.mirror-exact-cb:disabled').length === 1"),
          true,
        );
      } finally {
        await rename(backupUnplugged, backupRoot);
      }

      await mkdir(path.join(pcRoot, 'Dup1'), { recursive: true });
      await mkdir(path.join(backupRoot, 'Dup1'), { recursive: true });
      const bulkPcPaths = [];
      for (let i = 0; i < 105; i += 1) {
        const payload = Buffer.concat([VALID_PNG_1X1, Buffer.from(`page-item-${i}`)]);
        const kp = path.join(pcRoot, 'Keep', `pg_${i}.png`);
        const dp = path.join(pcRoot, 'Dup1', `pg_${i}.png`);
        await writeFile(kp, payload);
        await writeFile(dp, payload);
        await writeFile(path.join(backupRoot, 'Keep', `pg_${i}.png`), payload);
        await writeFile(path.join(backupRoot, 'Dup1', `pg_${i}.png`), payload);
        bulkPcPaths.push(dp);
      }
      await fetch(`${baseUrl}/api/scan?wait=true`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'all' }),
      });
      await fetch(`${baseUrl}/api/soft-delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paths: bulkPcPaths, reason: 'duplicate' }),
      });
      await page.click('.nav-item[data-tab="overview"]');
      await page.click('.nav-item[data-tab="backup"]');
      await page.click('#backup-subtab-mirror');
      await page.waitFor(
        "!document.querySelector('#backup-mirror-exact-pagination').classList.contains('hidden') && document.querySelectorAll('.mirror-exact-cb').length === 100",
        10_000,
      );
      await page.click('#btn-backup-mirror-exact-load-more');
      await page.waitFor(
        "document.querySelectorAll('.mirror-exact-cb').length === 106 && document.querySelector('#backup-mirror-exact-pagination').classList.contains('hidden')",
        10_000,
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


