import { createReadStream } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { copyMissingToBackup, validateBackup } from './backup.mjs';
import { ConfigStore, getDefaultDataDir, getDefaultPicturesDir, isPathInside } from './config.mjs';
import { CompanionDatabase } from './database.mjs';
import { buildExactDuplicateReport } from './duplicates.mjs';
import { ImmichClient } from './immich-client.mjs';
import { classifyMediaType, getExtension, getMimeType } from './media.mjs';
import { checkRootAvailability, hashFileSha256, scanScope } from './scanner.mjs';
import { purgeSoftDeleteEntry, restoreSoftDeleteEntry, softDeleteFiles } from './soft-delete.mjs';

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(CURRENT_DIR, 'public');

const STATIC_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
};

const LOCALHOST_HOST_PATTERN = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;
const MUTATING_METHODS = new Set(['POST', 'PUT', 'DELETE', 'PATCH']);

class HttpError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendError(res, statusCode, message) {
  sendJson(res, statusCode, { error: message });
}

function assertLocalhostRequest(req) {
  const hostHeader = req.headers.host;
  if (hostHeader && !LOCALHOST_HOST_PATTERN.test(hostHeader)) {
    throw new HttpError(403, 'Forbidden host');
  }

  const method = req.method || 'GET';
  if (MUTATING_METHODS.has(method)) {
    const originHeader = req.headers.origin;
    if (originHeader) {
      let parsedOrigin;
      try {
        parsedOrigin = new URL(originHeader);
      } catch {
        throw new HttpError(403, 'Forbidden origin');
      }
      if (!LOCALHOST_HOST_PATTERN.test(parsedOrigin.host)) {
        throw new HttpError(403, 'Cross-origin mutating requests are not allowed');
      }
    }
  }
}

function decodeUriSegment(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new HttpError(400, 'Malformed URI parameter');
  }
}

async function readJsonBody(req, maxBytes = 5 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      throw new HttpError(413, 'Request payload too large');
    }
    chunks.push(chunk);
  }
  if (chunks.length === 0) {
    return {};
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) {
    return {};
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, 'Invalid JSON request body');
  }
}

async function isRealPreviewPathAllowed(filePath, config) {
  const allowedRoots = [...config.sourceFolders, ...config.backupFolders, config.quarantineDir].filter(Boolean);
  const resolved = path.resolve(filePath);
  if (!allowedRoots.some((root) => isPathInside(resolved, root))) {
    return { allowed: false, realPath: null };
  }

  let realTarget;
  try {
    realTarget = await realpath(resolved);
  } catch {
    return { allowed: true, realPath: null };
  }

  const realRoots = [];
  for (const root of allowedRoots) {
    try {
      realRoots.push(await realpath(root));
    } catch {
      realRoots.push(path.resolve(root));
    }
  }

  const allowed = realRoots.some((root) => isPathInside(realTarget, root));
  return { allowed, realPath: allowed ? realTarget : null };
}

function pipeFileStream(stream, res) {
  stream.on('error', () => {
    if (!res.headersSent) {
      sendError(res, 500, 'Failed to read media file');
      return;
    }
    res.destroy();
  });
  res.on('close', () => {
    if (!stream.destroyed) {
      stream.destroy();
    }
  });
  stream.pipe(res);
}

async function servePreviewFile(req, res, filePath, config) {
  const resolved = path.resolve(filePath);
  if (!classifyMediaType(resolved)) {
    sendError(res, 403, 'Preview is restricted to supported media files');
    return;
  }

  const { allowed, realPath } = await isRealPreviewPathAllowed(resolved, config);
  if (!allowed) {
    sendError(res, 403, 'Preview path is outside configured folders');
    return;
  }
  if (!realPath || !classifyMediaType(realPath)) {
    sendError(res, realPath ? 403 : 404, realPath ? 'Preview is restricted to supported media files' : 'File not found');
    return;
  }

  let info;
  try {
    info = await stat(realPath);
    if (!info.isFile()) {
      sendError(res, 404, 'File not found');
      return;
    }
  } catch {
    sendError(res, 404, 'File not found');
    return;
  }

  const mimeType = getMimeType(realPath);
  const fileSize = info.size;
  const rangeHeader = req.headers.range;

  if (rangeHeader) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
    if (!match) {
      res.writeHead(416, { 'Content-Range': `bytes */${fileSize}` });
      res.end();
      return;
    }
    const start = match[1] ? Number.parseInt(match[1], 10) : 0;
    const end = match[2] ? Math.min(Number.parseInt(match[2], 10), fileSize - 1) : fileSize - 1;
    if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= fileSize) {
      res.writeHead(416, { 'Content-Range': `bytes */${fileSize}` });
      res.end();
      return;
    }
    res.writeHead(206, {
      'Content-Type': mimeType,
      'Content-Range': `bytes ${start}-${end}/${fileSize}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': end - start + 1,
      'Cache-Control': 'private, max-age=60',
    });
    pipeFileStream(createReadStream(realPath, { start, end }), res);
    return;
  }

  res.writeHead(200, {
    'Content-Type': mimeType,
    'Content-Length': fileSize,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, max-age=60',
  });
  pipeFileStream(createReadStream(realPath), res);
}

async function serveStaticAsset(res, pathname) {
  const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const candidate = path.resolve(PUBLIC_DIR, relative);
  if (!isPathInside(candidate, PUBLIC_DIR)) {
    sendError(res, 403, 'Forbidden');
    return;
  }
  try {
    const data = await readFile(candidate);
    const ext = path.extname(candidate).toLowerCase();
    res.writeHead(200, {
      'Content-Type': STATIC_MIME[ext] || 'application/octet-stream',
      'Content-Length': data.length,
      'Cache-Control': 'no-cache',
    });
    res.end(data);
  } catch {
    sendError(res, 404, 'Not found');
  }
}

function escapeCsvCell(value) {
  let text = String(value ?? '');
  if (/^[=+\-@\t\r]/.test(text)) {
    text = `'${text}`;
  }
  if (/[",\r\n]/.test(text)) {
    return `"${text.replaceAll('"', '""')}"`;
  }
  return text;
}

export function createCompanionApp({ dataDir = getDefaultDataDir(), fetchImpl = fetch } = {}) {
  const resolvedDataDir = path.resolve(dataDir);
  const configStore = new ConfigStore(resolvedDataDir);
  const db = new CompanionDatabase(path.join(resolvedDataDir, 'companion.sqlite'));

  let activeScan = null;
  let activeScanController = null;

  async function runScanJob(scope) {
    const config = await configStore.load();
    const scopesToRun = scope === 'all' ? ['source', 'backup'] : [scope];
    activeScanController = new AbortController();
    const signal = activeScanController.signal;

    const results = [];
    activeScan = {
      running: true,
      requestedScope: scope,
      startedAt: new Date().toISOString(),
      progress: null,
      results: [],
      error: null,
    };

    try {
      for (const currentScope of scopesToRun) {
        if (signal.aborted) {
          break;
        }
        const roots = currentScope === 'source' ? config.sourceFolders : config.backupFolders;
        const result = await scanScope({
          db,
          scope: currentScope,
          roots,
          excludeDirNames: config.excludeDirNames,
          quarantineDir: config.quarantineDir,
          signal,
          onProgress: (progress) => {
            if (activeScan) {
              activeScan.progress = progress;
            }
          },
        });
        results.push(result);
        activeScan.results = results;
      }
      activeScan = {
        ...activeScan,
        running: false,
        finishedAt: new Date().toISOString(),
        results,
      };
      return results;
    } catch (error) {
      activeScan = {
        ...activeScan,
        running: false,
        finishedAt: new Date().toISOString(),
        error: error?.message ?? String(error),
      };
      throw error;
    } finally {
      activeScanController = null;
    }
  }

  async function reindexRestoredFile(filePath, config) {
    const matchingRoot = config.sourceFolders.find((root) => isPathInside(filePath, root));
    if (!matchingRoot) {
      return;
    }
    const mediaType = classifyMediaType(filePath);
    if (!mediaType) {
      return;
    }
    const info = await stat(filePath);
    const sha256 = await hashFileSha256(filePath);
    db.upsertFile({
      path: filePath,
      scope: 'source',
      rootPath: matchingRoot,
      relativePath: path.relative(matchingRoot, filePath),
      fileName: path.basename(filePath),
      ext: getExtension(filePath),
      mediaType,
      size: Number(info.size),
      mtimeMs: Math.trunc(info.mtimeMs),
      birthtimeMs: Math.trunc(info.birthtimeMs || info.mtimeMs),
      sha256,
      scanId: `restore-${Date.now()}`,
      updatedAt: new Date().toISOString(),
    });
  }

  const server = http.createServer(async (req, res) => {
    const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = parsedUrl.pathname;
    const method = req.method || 'GET';

    try {
      assertLocalhostRequest(req);

      if (method === 'GET' && pathname === '/api/health') {
        sendJson(res, 200, { ok: true, platform: process.platform, dataDir: resolvedDataDir });
        return;
      }

      if (method === 'GET' && pathname === '/api/config') {
        const config = await configStore.load();
        sendJson(res, 200, {
          config,
          meta: {
            platform: process.platform,
            dataDir: resolvedDataDir,
            defaultPicturesDir: getDefaultPicturesDir(),
          },
        });
        return;
      }

      if (method === 'PUT' && pathname === '/api/config') {
        const body = await readJsonBody(req);
        const saved = await configStore.save(body);
        sendJson(res, 200, { config: saved });
        return;
      }

      if (method === 'GET' && pathname === '/api/overview') {
        const config = await configStore.load();
        const [sourceAvailability, backupAvailability] = await Promise.all([
          checkRootAvailability(config.sourceFolders),
          checkRootAvailability(config.backupFolders),
        ]);
        const sourceStats = db.getScopeStats('source');
        const backupStats = db.getScopeStats('backup');
        const duplicateSummary = buildExactDuplicateReport(db, config.preferredFolders, { limit: 0 }).summary;
        const activeQuarantine = db.listSoftDeletes({ includeHistory: false });
        const quarantineBytes = activeQuarantine.reduce((sum, item) => sum + Number(item.size || 0), 0);
        const client = new ImmichClient({ url: config.immichUrl, apiKey: config.immichApiKey, fetchImpl });
        const immich = await client.getStatus();

        sendJson(res, 200, {
          platform: process.platform,
          sourceStats,
          backupStats,
          sourceAvailability,
          backupAvailability,
          duplicateSummary,
          quarantine: {
            activeCount: activeQuarantine.length,
            activeBytes: quarantineBytes,
          },
          activeScan,
          latestScans: db.getLatestScans(6),
          immich,
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/scan') {
        if (activeScan?.running) {
          sendError(res, 409, 'A scan is already running');
          return;
        }
        const body = await readJsonBody(req);
        const scope = ['source', 'backup', 'all'].includes(body.scope) ? body.scope : 'all';
        const wait = parsedUrl.searchParams.get('wait') === 'true' || body.wait === true;

        if (wait) {
          const results = await runScanJob(scope);
          sendJson(res, 200, { status: 'completed', results });
          return;
        }

        runScanJob(scope).catch(() => {});
        sendJson(res, 202, { status: 'started', scope });
        return;
      }

      if (method === 'GET' && pathname === '/api/scan/status') {
        sendJson(res, 200, {
          activeScan,
          latestScans: db.getLatestScans(10),
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/scan/cancel') {
        if (activeScanController) {
          activeScanController.abort();
          sendJson(res, 200, { cancelled: true });
          return;
        }
        sendJson(res, 200, { cancelled: false });
        return;
      }

      if (method === 'GET' && pathname === '/api/duplicates/exact') {
        const config = await configStore.load();
        const search = parsedUrl.searchParams.get('search') || '';
        const mediaType = parsedUrl.searchParams.get('mediaType') || 'all';
        const onlyWithPreferred = parsedUrl.searchParams.get('onlyWithPreferred') === 'true';
        const onlyCrossFolder = parsedUrl.searchParams.get('onlyCrossFolder') === 'true';
        const limit = Math.min(Number.parseInt(parsedUrl.searchParams.get('limit') || '200', 10) || 200, 1000);
        const report = buildExactDuplicateReport(db, config.preferredFolders, {
          search,
          mediaType,
          onlyWithPreferred,
          onlyCrossFolder,
          limit,
        });
        sendJson(res, 200, report);
        return;
      }

      if (method === 'GET' && pathname === '/api/duplicates/visual') {
        const config = await configStore.load();
        if (!config.immichApiKey) {
          sendJson(res, 200, {
            configured: false,
            groups: [],
            message: 'Configure your Immich URL and API key in Settings to browse ML visual duplicates.',
          });
          return;
        }
        const client = new ImmichClient({ url: config.immichUrl, apiKey: config.immichApiKey, fetchImpl });
        const groups = await client.getVisualDuplicates(config.pathMappings);
        sendJson(res, 200, { configured: true, groups });
        return;
      }

      if (method === 'POST' && pathname === '/api/soft-delete') {
        const config = await configStore.load();
        const body = await readJsonBody(req);
        const paths = Array.isArray(body.paths) ? body.paths : [];
        if (paths.length === 0) {
          sendError(res, 400, 'At least one file path is required');
          return;
        }
        const result = await softDeleteFiles({
          db,
          paths,
          config,
          reason: typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : 'duplicate',
          mode: body.mode === 'recycle-bin' || body.mode === 'quarantine' ? body.mode : config.softDeleteMode,
        });

        let immichScanTriggered = false;
        if (result.deleted.length > 0 && config.autoScanImmichAfterDelete && config.immichApiKey) {
          try {
            const client = new ImmichClient({ url: config.immichUrl, apiKey: config.immichApiKey, fetchImpl });
            await client.scanAllLibraries();
            immichScanTriggered = true;
          } catch {
            immichScanTriggered = false;
          }
        }

        sendJson(res, 200, { ...result, immichScanTriggered });
        return;
      }

      if (method === 'GET' && pathname === '/api/quarantine') {
        const includeHistory = parsedUrl.searchParams.get('includeHistory') === 'true';
        const entries = db.listSoftDeletes({ includeHistory });
        sendJson(res, 200, { entries });
        return;
      }

      const restoreMatch = /^\/api\/quarantine\/([^/]+)\/restore$/.exec(pathname);
      if (method === 'POST' && restoreMatch) {
        const config = await configStore.load();
        const id = decodeUriSegment(restoreMatch[1]);
        const restored = await restoreSoftDeleteEntry({ db, id });
        await reindexRestoredFile(restored.restoredPath, config).catch(() => {});
        sendJson(res, 200, restored);
        return;
      }

      if (method === 'POST' && pathname === '/api/quarantine/restore-batch') {
        const config = await configStore.load();
        const body = await readJsonBody(req);
        const batchId = typeof body.batchId === 'string' ? body.batchId : '';
        const active = db.listSoftDeletes({ includeHistory: false }).filter((item) => item.batchId === batchId);
        const restored = [];
        const errors = [];
        for (const item of active) {
          try {
            const result = await restoreSoftDeleteEntry({ db, id: item.id });
            await reindexRestoredFile(result.restoredPath, config).catch(() => {});
            restored.push(result);
          } catch (error) {
            errors.push({ id: item.id, message: error?.message ?? String(error) });
          }
        }
        sendJson(res, 200, { batchId, restored, errors });
        return;
      }

      if (method === 'POST' && pathname === '/api/quarantine/purge-all') {
        const active = db.listSoftDeletes({ includeHistory: false });
        const purged = [];
        const errors = [];
        for (const item of active) {
          try {
            purged.push(await purgeSoftDeleteEntry({ db, id: item.id }));
          } catch (error) {
            errors.push({ id: item.id, message: error?.message ?? String(error) });
          }
        }
        sendJson(res, 200, { purgedCount: purged.length, errors });
        return;
      }

      const purgeMatch = /^\/api\/quarantine\/([^/]+)$/.exec(pathname);
      if (method === 'DELETE' && purgeMatch) {
        const id = decodeUriSegment(purgeMatch[1]);
        const result = await purgeSoftDeleteEntry({ db, id });
        sendJson(res, 200, result);
        return;
      }

      if (method === 'GET' && pathname === '/api/backup/validate') {
        const config = await configStore.load();
        const limit = Math.min(Number.parseInt(parsedUrl.searchParams.get('limit') || '500', 10) || 500, 5000);
        const report = await validateBackup({
          db,
          sourceFolders: config.sourceFolders,
          backupFolders: config.backupFolders,
          limit,
        });
        sendJson(res, 200, report);
        return;
      }

      if (method === 'GET' && pathname === '/api/backup/export') {
        const config = await configStore.load();
        const format = parsedUrl.searchParams.get('format') === 'csv' ? 'csv' : 'json';
        const report = await validateBackup({
          db,
          sourceFolders: config.sourceFolders,
          backupFolders: config.backupFolders,
          limit: 1_000_000,
        });

        if (format === 'csv') {
          const lines = ['status,source_path,relative_path,size_bytes,sha256'];
          for (const item of report.missingFromBackup) {
            lines.push(
              ['MISSING_FROM_BACKUP', item.path, item.relativePath, item.size, item.sha256]
                .map(escapeCsvCell)
                .join(','),
            );
          }
          const csv = lines.join('\n') + '\n';
          res.writeHead(200, {
            'Content-Type': 'text/csv; charset=utf-8',
            'Content-Disposition': 'attachment; filename="backup-missing-report.csv"',
            'Content-Length': Buffer.byteLength(csv),
          });
          res.end(csv);
          return;
        }

        const payload = JSON.stringify(report, null, 2);
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Disposition': 'attachment; filename="backup-validation-report.json"',
          'Content-Length': Buffer.byteLength(payload),
        });
        res.end(payload);
        return;
      }

      if (method === 'POST' && pathname === '/api/backup/copy-missing') {
        const config = await configStore.load();
        const body = await readJsonBody(req);
        const paths = Array.isArray(body.paths) ? body.paths : [];
        const backupRoot =
          typeof body.backupRoot === 'string' && body.backupRoot.trim()
            ? path.resolve(body.backupRoot.trim())
            : config.backupFolders[0];
        if (!backupRoot) {
          sendError(res, 400, 'No backup folder configured');
          return;
        }
        if (!config.backupFolders.some((root) => isPathInside(backupRoot, root))) {
          sendError(res, 403, 'Target backup folder must be inside a configured backup folder');
          return;
        }
        const targetSubfolder =
          typeof body.targetSubfolder === 'string' ? body.targetSubfolder.trim() : 'SyncedFromPC';
        const resolvedSubfolder = targetSubfolder ? path.resolve(backupRoot, targetSubfolder) : backupRoot;
        if (!isPathInside(resolvedSubfolder, backupRoot)) {
          sendError(res, 403, 'Target subfolder must remain inside the configured backup folder');
          return;
        }
        const result = await copyMissingToBackup({
          db,
          filePaths: paths,
          backupRoot,
          targetSubfolder,
          sourceFolders: config.sourceFolders,
        });
        sendJson(res, 200, result);
        return;
      }

      if (method === 'GET' && pathname === '/api/immich/status') {
        const config = await configStore.load();
        const client = new ImmichClient({ url: config.immichUrl, apiKey: config.immichApiKey, fetchImpl });
        sendJson(res, 200, await client.getStatus());
        return;
      }

      if (method === 'POST' && pathname === '/api/immich/scan-libraries') {
        const config = await configStore.load();
        if (!config.immichApiKey) {
          sendError(res, 400, 'Immich API key is not configured');
          return;
        }
        const client = new ImmichClient({ url: config.immichUrl, apiKey: config.immichApiKey, fetchImpl });
        const scanned = await client.scanAllLibraries();
        sendJson(res, 200, { scanned });
        return;
      }

      const thumbMatch = /^\/api\/immich\/thumbnail\/([^/]+)$/.exec(pathname);
      if (method === 'GET' && thumbMatch) {
        const config = await configStore.load();
        if (!config.immichApiKey) {
          sendError(res, 400, 'Immich API key is not configured');
          return;
        }
        const client = new ImmichClient({ url: config.immichUrl, apiKey: config.immichApiKey, fetchImpl });
        const { contentType, buffer } = await client.fetchThumbnail(decodeUriSegment(thumbMatch[1]));
        res.writeHead(200, {
          'Content-Type': contentType,
          'Content-Length': buffer.length,
          'Cache-Control': 'private, max-age=300',
        });
        res.end(buffer);
        return;
      }

      if (method === 'GET' && pathname === '/api/preview') {
        const targetPath = parsedUrl.searchParams.get('path');
        if (!targetPath) {
          sendError(res, 400, 'Missing path query parameter');
          return;
        }
        const config = await configStore.load();
        await servePreviewFile(req, res, targetPath, config);
        return;
      }

      if (method === 'GET') {
        await serveStaticAsset(res, pathname);
        return;
      }

      sendError(res, 404, 'Not found');
    } catch (error) {
      const statusCode = error instanceof HttpError ? error.statusCode : 500;
      sendError(res, statusCode, error?.message ?? String(error));
    }
  });

  return {
    server,
    db,
    configStore,
    start(port = 3005, host = '127.0.0.1') {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.removeListener('error', reject);
          const address = server.address();
          resolve({
            host,
            port: typeof address === 'object' && address ? address.port : port,
          });
        });
      });
    },
    close() {
      return new Promise((resolve) => {
        if (activeScanController) {
          activeScanController.abort();
        }
        server.close(() => {
          db.close();
          resolve();
        });
      });
    },
  };
}
