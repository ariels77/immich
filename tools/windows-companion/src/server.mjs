import { createReadStream } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AuditLogger } from './audit.mjs';
import {
  buildBackupMirrorReport,
  copyMissingToBackup,
  getActionableMirrorCount,
  getMirrorIntentIdsByBucket,
  mirrorDeleteOnBackup,
  planBackupMirrorExecution,
  validateBackup,
} from './backup.mjs';
import {
  ConfigStore,
  createDefaultConfig,
  getDefaultDataDir,
  getDefaultPicturesDir,
  isPathInside,
  normalizeComparePath,
  redactConfig,
  validateConfigInput,
} from './config.mjs';
import { CompanionDatabase } from './database.mjs';
import {
  buildDuplicateFoldersReport,
  buildExactDuplicateReport,
  planBulkDuplicateSoftDelete,
} from './duplicates.mjs';
import { assertDestinationInsideRoot, browseDirectory, pathExists, resolveRealRoots } from './fs-utils.mjs';
import { ImmichClient } from './immich-client.mjs';
import {
  BACKUP_QUARANTINE_DIR_NAME,
  classifyMediaType,
  getExtension,
  getMimeType,
  isBrowserPreviewable,
} from './media.mjs';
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

const LOCALHOST_HOST_PATTERN = /^(127\.0\.0\.1|localhost|\[::1\])(?::(\d+))?$/i;
const MUTATING_METHODS = new Set(['POST', 'PUT', 'DELETE', 'PATCH']);
const BASE_SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
};
const HTML_CSP =
  "default-src 'self'; img-src 'self' data:; media-src 'self'; style-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

class HttpError extends Error {
  constructor(statusCode, message, extra = null) {
    super(message);
    this.statusCode = statusCode;
    this.extra = extra;
  }
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    ...BASE_SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendError(res, statusCode, message, extra = null) {
  sendJson(res, statusCode, extra ? { error: message, ...extra } : { error: message });
}

function assertSameOriginHeaders(req, hostHeader, { requireJsonContentType = false, rejectNoCorsMode = false } = {}) {
  const secFetchSite = req.headers['sec-fetch-site'];
  if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
    throw new HttpError(403, 'Cross-site requests are not allowed');
  }

  if (rejectNoCorsMode && req.headers['sec-fetch-mode'] === 'no-cors') {
    throw new HttpError(403, 'no-cors requests are not allowed');
  }

  const originHeader = req.headers.origin;
  if (originHeader !== undefined) {
    let parsedOrigin;
    try {
      parsedOrigin = new URL(originHeader);
    } catch {
      throw new HttpError(403, 'Forbidden origin');
    }
    if (
      (parsedOrigin.protocol !== 'http:' && parsedOrigin.protocol !== 'https:') ||
      parsedOrigin.host.toLowerCase() !== hostHeader.trim().toLowerCase()
    ) {
      throw new HttpError(403, 'Cross-origin requests are not allowed');
    }
  }

  if (requireJsonContentType) {
    const contentType = req.headers['content-type'];
    if (contentType && !contentType.toLowerCase().split(';')[0].trim().startsWith('application/json')) {
      throw new HttpError(403, 'Mutating requests must use application/json');
    }
  }
}

function assertLocalhostRequest(req, boundPort = null) {
  const hostHeader = req.headers.host;
  if (!hostHeader) {
    throw new HttpError(403, 'Missing Host header');
  }
  const hostMatch = LOCALHOST_HOST_PATTERN.exec(hostHeader.trim());
  if (!hostMatch) {
    throw new HttpError(403, 'Forbidden host');
  }
  if (boundPort) {
    const reqPort = hostMatch[2] || '80';
    if (reqPort !== String(boundPort)) {
      throw new HttpError(403, 'Forbidden host port');
    }
  }

  const method = req.method || 'GET';
  if (MUTATING_METHODS.has(method)) {
    assertSameOriginHeaders(req, hostHeader, { requireJsonContentType: true });
  }
}

function decodeUriSegment(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new HttpError(400, 'Malformed URI parameter');
  }
}

function parseClampedInt(raw, fallback, min, max) {
  if (raw === null || raw === undefined || raw === '') {
    return fallback;
  }
  const parsed = Number.parseInt(String(raw), 10);
  if (!Number.isFinite(parsed)) {
    return fallback;
  }
  return Math.max(min, Math.min(parsed, max));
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
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new HttpError(400, 'Invalid JSON request body');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'JSON request body must be an object');
  }
  return parsed;
}

async function isRealPreviewPathAllowed(filePath, config) {
  const allowedRoots = [...config.sourceFolders, ...config.backupFolders, config.quarantineDir].filter(Boolean);
  const resolved = path.resolve(filePath);
  const realRoots = await resolveRealRoots(allowedRoots);
  const lexicallyInside =
    allowedRoots.some((root) => isPathInside(resolved, root)) ||
    realRoots.some((root) => root && isPathInside(resolved, root));
  if (!lexicallyInside) {
    return { allowed: false, realPath: null };
  }

  let realTarget;
  try {
    realTarget = await realpath(resolved);
  } catch {
    return { allowed: true, realPath: null };
  }

  const allowed = realRoots.some((root) => root && isPathInside(realTarget, root));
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

function parseByteRange(rangeHeader, fileSize) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
  if (!match) {
    return null;
  }
  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) {
    return null;
  }
  if (!rawStart && rawEnd) {
    const suffixLength = Number.parseInt(rawEnd, 10);
    if (!Number.isFinite(suffixLength) || suffixLength <= 0 || fileSize === 0) {
      return null;
    }
    const start = Math.max(0, fileSize - suffixLength);
    return { start, end: fileSize - 1 };
  }
  const start = Number.parseInt(rawStart, 10);
  const end = rawEnd ? Math.min(Number.parseInt(rawEnd, 10), fileSize - 1) : fileSize - 1;
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || start >= fileSize) {
    return null;
  }
  return { start, end };
}

async function servePreviewFile(req, res, filePath, config, isHead = false) {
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
  const mediaHeaders = {
    ...BASE_SECURITY_HEADERS,
    'Content-Security-Policy': "default-src 'none'; sandbox",
  };

  if (rangeHeader) {
    const parsedRange = parseByteRange(rangeHeader, fileSize);
    if (!parsedRange) {
      res.writeHead(416, {
        ...mediaHeaders,
        'Content-Range': `bytes */${fileSize}`,
      });
      res.end();
      return;
    }
    const { start, end } = parsedRange;
    res.writeHead(206, {
      ...mediaHeaders,
      'Content-Type': mimeType,
      'Content-Range': `bytes ${start}-${end}/${fileSize}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': end - start + 1,
      'Cache-Control': 'private, max-age=60',
    });
    if (isHead) {
      res.end();
      return;
    }
    pipeFileStream(createReadStream(realPath, { start, end }), res);
    return;
  }

  res.writeHead(200, {
    ...mediaHeaders,
    'Content-Type': mimeType,
    'Content-Length': fileSize,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, max-age=60',
  });
  if (isHead) {
    res.end();
    return;
  }
  pipeFileStream(createReadStream(realPath), res);
}

async function serveStaticAsset(res, pathname) {
  let decodedPath;
  try {
    decodedPath = decodeURIComponent(pathname);
  } catch {
    sendError(res, 400, 'Malformed URI path');
    return;
  }
  const relative = decodedPath === '/' ? 'index.html' : decodedPath.replace(/^\/+/, '');
  const candidate = path.resolve(PUBLIC_DIR, relative);
  if (!isPathInside(candidate, PUBLIC_DIR)) {
    sendError(res, 403, 'Forbidden');
    return;
  }
  try {
    const data = await readFile(candidate);
    const ext = path.extname(candidate).toLowerCase();
    const headers = {
      ...BASE_SECURITY_HEADERS,
      'Content-Type': STATIC_MIME[ext] || 'application/octet-stream',
      'Content-Length': data.length,
      'Cache-Control': 'no-cache',
    };
    if (ext === '.html') {
      headers['Content-Security-Policy'] = HTML_CSP;
    }
    res.writeHead(200, headers);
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
  db.markInterruptedScans();
  const auditLogger = new AuditLogger({
    db,
    logFilePath: path.join(resolvedDataDir, 'audit.log.jsonl'),
  });

  let boundPort = null;
  let activeScan = null;
  let activeScanController = null;
  let activeScanPromise = null;

  let activeCopyJob = null;
  let activeCopyController = null;
  let activeCopyPromise = null;

  let activeDeleteJob = null;
  let activeDeleteController = null;
  let activeDeletePromise = null;

  let activeSourceMutations = 0;
  let activeBackupMutations = 0;
  const activeMutationPromises = new Set();
  let isClosing = false;

  function trackMutation(fn) {
    const promise = Promise.resolve().then(fn);
    activeMutationPromises.add(promise);
    const cleanup = () => activeMutationPromises.delete(promise);
    promise.then(cleanup, cleanup);
    return promise;
  }

  function getEligibleScanScopes(config) {
    const scopes = [];
    if (Array.isArray(config.sourceFolders) && config.sourceFolders.length > 0) {
      scopes.push('source');
    }
    if (Array.isArray(config.backupFolders) && config.backupFolders.length > 0) {
      scopes.push('backup');
    }
    return scopes;
  }

  function resolveScopesForAll(config) {
    const scopes = [];
    if ((config.sourceFolders || []).length > 0 || db.getScopeStats('source').totalFiles > 0) {
      scopes.push('source');
    }
    if ((config.backupFolders || []).length > 0 || db.getScopeStats('backup').totalFiles > 0) {
      scopes.push('backup');
    }
    return scopes;
  }

  function startScanJob(scope, { resumed = false, scopesToRun: explicitScopes = null, config: loadedConfig = null } = {}) {
    const controller = new AbortController();
    activeScanController = controller;
    const scopesToRun =
      Array.isArray(explicitScopes) && explicitScopes.length > 0
        ? explicitScopes
        : scope === 'all'
          ? ['source', 'backup']
          : [scope];
    const effectiveRequestedScope = scopesToRun.length > 1 ? 'all' : scopesToRun[0] || scope;
    const startedAt = new Date().toISOString();
    activeScan = {
      running: true,
      cancelling: false,
      resumed: Boolean(resumed),
      requestedScope: effectiveRequestedScope,
      scopesToRun,
      scopeIndex: 0,
      scopeCount: scopesToRun.length,
      startedAt,
      lastUpdatedAt: startedAt,
      progress: null,
      results: [],
      error: null,
    };

    const jobPromise = (async () => {
      try {
        const config = loadedConfig || (await configStore.load());
        const results = [];

        for (let idx = 0; idx < scopesToRun.length; idx += 1) {
          const currentScope = scopesToRun[idx];
          if (controller.signal.aborted && results.some((r) => r.status === 'cancelled')) {
            break;
          }
          if (activeScan) {
            activeScan.scopeIndex = idx;
            activeScan.progress = null;
            activeScan.lastUpdatedAt = new Date().toISOString();
          }
          const roots = currentScope === 'source' ? config.sourceFolders : config.backupFolders;
          const result = await scanScope({
            db,
            scope: currentScope,
            requestedScope: effectiveRequestedScope,
            roots,
            excludeDirNames: config.excludeDirNames,
            quarantineDir: config.quarantineDir,
            signal: controller.signal,
            onProgress: (progress) => {
              if (activeScan) {
                activeScan.progress = progress;
                activeScan.lastUpdatedAt = progress.lastUpdatedAt || new Date().toISOString();
              }
            },
          });
          results.push(result);
          if (activeScan) {
            activeScan.results = results;
          }
        }
        const finishedAt = new Date().toISOString();
        activeScan = {
          ...activeScan,
          running: false,
          cancelling: false,
          finishedAt,
          lastUpdatedAt: finishedAt,
          results,
        };
        return results;
      } catch (error) {
        const finishedAt = new Date().toISOString();
        activeScan = {
          ...activeScan,
          running: false,
          cancelling: false,
          finishedAt,
          lastUpdatedAt: finishedAt,
          error: error?.message ?? String(error),
        };
        throw error;
      } finally {
        if (activeScanController === controller) {
          activeScanController = null;
        }
        if (activeScanPromise === jobPromise) {
          activeScanPromise = null;
        }
      }
    })();

    activeScanPromise = jobPromise;
    return jobPromise;
  }

  function startCopyJob({
    filePaths,
    backupRoot,
    indexRootPath = null,
    indexRealRootPath = null,
    targetSubfolder,
    sourceFolders,
  }) {
    const controller = new AbortController();
    activeCopyController = controller;
    activeCopyJob = {
      running: true,
      startedAt: new Date().toISOString(),
      backupRoot,
      targetSubfolder,
      progress: {
        processed: 0,
        total: filePaths.length,
        copiedCount: 0,
        skippedCount: 0,
        errorCount: 0,
        currentPath: null,
      },
      result: null,
      error: null,
    };

    const jobPromise = (async () => {
      try {
        const result = await copyMissingToBackup({
          db,
          filePaths,
          backupRoot,
          indexRootPath,
          indexRealRootPath,
          targetSubfolder,
          sourceFolders,
          signal: controller.signal,
          auditLogger,
          onProgress: (progress) => {
            if (activeCopyJob) {
              activeCopyJob.progress = progress;
            }
          },
        });
        activeCopyJob = {
          ...activeCopyJob,
          running: false,
          finishedAt: new Date().toISOString(),
          result,
        };
        return result;
      } catch (error) {
        activeCopyJob = {
          ...activeCopyJob,
          running: false,
          finishedAt: new Date().toISOString(),
          error: error?.message ?? String(error),
        };
        throw error;
      } finally {
        if (activeCopyController === controller) {
          activeCopyController = null;
        }
        if (activeCopyPromise === jobPromise) {
          activeCopyPromise = null;
        }
      }
    })();

    activeCopyPromise = jobPromise;
    return jobPromise;
  }

  function startBulkSoftDeleteJob({
    paths,
    expectedSha256ByPath = null,
    config,
    reason,
    mode,
    summaryLabel,
    totalBytes,
  }) {
    const controller = new AbortController();
    activeDeleteController = controller;
    activeSourceMutations += 1;
    const startedAt = new Date().toISOString();
    activeDeleteJob = {
      running: true,
      cancelling: false,
      scope: 'source',
      startedAt,
      lastUpdatedAt: startedAt,
      summaryLabel,
      mode: mode || config.softDeleteMode || 'quarantine',
      totalFiles: paths.length,
      totalBytes,
      progress: {
        batchId: null,
        processedFiles: 0,
        totalFiles: paths.length,
        deletedFiles: 0,
        errorCount: 0,
        completedBytes: 0,
        currentFile: '',
      },
      result: null,
      error: null,
    };

    const jobPromise = (async () => {
      try {
        const result = await softDeleteFiles({
          db,
          paths,
          expectedSha256ByPath,
          config,
          reason,
          mode,
          auditLogger,
          signal: controller.signal,
          onProgress: (progress) => {
            if (activeDeleteJob) {
              activeDeleteJob.progress = progress;
              activeDeleteJob.lastUpdatedAt = new Date().toISOString();
            }
          },
        });
        const immichScan =
          !isClosing && result.deleted.length > 0
            ? await triggerImmichRescanIfEnabled(config)
            : { immichScanTriggered: false, immichScanError: null };
        const fullResult = {
          batchId: result.batchId,
          mode: result.mode,
          scope: 'source',
          deletedCount: result.deleted.length,
          removedFolderCount: (result.removedFolders || []).length,
          errorCount: result.errors.length,
          errors: result.errors.slice(0, 20),
          cancelled: Boolean(result.cancelled),
          ...immichScan,
        };
        activeDeleteJob = {
          ...activeDeleteJob,
          running: false,
          cancelling: false,
          finishedAt: new Date().toISOString(),
          lastUpdatedAt: new Date().toISOString(),
          result: fullResult,
        };
        return fullResult;
      } catch (error) {
        activeDeleteJob = {
          ...activeDeleteJob,
          running: false,
          cancelling: false,
          finishedAt: new Date().toISOString(),
          lastUpdatedAt: new Date().toISOString(),
          error: error?.message ?? String(error),
        };
        throw error;
      } finally {
        activeSourceMutations = Math.max(0, activeSourceMutations - 1);
        if (activeDeleteController === controller) {
          activeDeleteController = null;
        }
        if (activeDeletePromise === jobPromise) {
          activeDeletePromise = null;
        }
      }
    })();

    activeDeletePromise = jobPromise;
    return jobPromise;
  }

  function startBackupMirrorDeleteJob({ items, config, summaryLabel, totalBytes }) {
    const controller = new AbortController();
    activeDeleteController = controller;
    activeBackupMutations += 1;
    const startedAt = new Date().toISOString();
    activeDeleteJob = {
      running: true,
      cancelling: false,
      scope: 'backup',
      startedAt,
      lastUpdatedAt: startedAt,
      summaryLabel,
      mode: 'quarantine',
      totalFiles: items.length,
      totalBytes,
      progress: {
        batchId: null,
        processedFiles: 0,
        totalFiles: items.length,
        deletedFiles: 0,
        errorCount: 0,
        completedBytes: 0,
        currentFile: '',
      },
      result: null,
      error: null,
    };

    const jobPromise = (async () => {
      try {
        const result = await mirrorDeleteOnBackup({
          db,
          items,
          backupFolders: config.backupFolders,
          signal: controller.signal,
          auditLogger,
          onProgress: (progress) => {
            if (activeDeleteJob) {
              activeDeleteJob.progress = progress;
              activeDeleteJob.lastUpdatedAt = new Date().toISOString();
            }
          },
        });
        const fullResult = {
          batchId: result.batchId,
          mode: 'quarantine',
          scope: 'backup',
          deletedCount: result.deleted.length,
          removedFolderCount: (result.removedFolders || []).length,
          errorCount: result.errors.length,
          errors: result.errors.slice(0, 20),
          cancelled: Boolean(result.cancelled),
          immichScanTriggered: false,
          immichScanError: null,
        };
        activeDeleteJob = {
          ...activeDeleteJob,
          running: false,
          cancelling: false,
          finishedAt: new Date().toISOString(),
          lastUpdatedAt: new Date().toISOString(),
          result: fullResult,
        };
        return fullResult;
      } catch (error) {
        activeDeleteJob = {
          ...activeDeleteJob,
          running: false,
          cancelling: false,
          finishedAt: new Date().toISOString(),
          lastUpdatedAt: new Date().toISOString(),
          error: error?.message ?? String(error),
        };
        throw error;
      } finally {
        activeBackupMutations = Math.max(0, activeBackupMutations - 1);
        if (activeDeleteController === controller) {
          activeDeleteController = null;
        }
        if (activeDeletePromise === jobPromise) {
          activeDeletePromise = null;
        }
      }
    })();

    activeDeletePromise = jobPromise;
    return jobPromise;
  }

  async function triggerImmichRescanIfEnabled(config) {
    if (!config.autoScanImmichAfterDelete || !config.immichApiKey) {
      return { immichScanTriggered: false, immichScanError: null };
    }
    try {
      const client = new ImmichClient({ url: config.immichUrl, apiKey: config.immichApiKey, fetchImpl });
      await client.scanAllLibraries();
      return { immichScanTriggered: true, immichScanError: null };
    } catch (error) {
      return { immichScanTriggered: false, immichScanError: error?.message ?? String(error) };
    }
  }

  async function reindexRestoredFile(filePath, config, knownSha256 = null, scope = 'source') {
    const targetScope = scope === 'backup' ? 'backup' : 'source';
    const roots = targetScope === 'backup' ? config.backupFolders : config.sourceFolders;
    const matchingRoot = (roots || [])
      .filter((root) => root && isPathInside(filePath, root))
      .sort((a, b) => b.length - a.length)[0];
    if (!matchingRoot) {
      return;
    }
    const mediaType = classifyMediaType(filePath);
    if (!mediaType) {
      return;
    }
    const info = await stat(filePath);
    const sha256 =
      typeof knownSha256 === 'string' && knownSha256.length > 0 ? knownSha256 : await hashFileSha256(filePath);
    db.upsertFile({
      path: filePath,
      scope: targetScope,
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

  const isScanActiveForScope = (targetScope) =>
    Boolean(
      activeScan?.running &&
        (Array.isArray(activeScan.scopesToRun)
          ? activeScan.scopesToRun.includes(targetScope)
          : activeScan.requestedScope === 'all' || activeScan.requestedScope === targetScope),
    );

  const getUrlOrigin = (rawUrl) => {
    try {
      return new URL(rawUrl).origin;
    } catch {
      return null;
    }
  };

  const server = http.createServer(async (req, res) => {
    const method = req.method || 'GET';

    try {
      if (isClosing) {
        throw new HttpError(503, 'Server is shutting down');
      }
      let parsedUrl;
      try {
        parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
      } catch {
        throw new HttpError(400, 'Malformed request URL');
      }
      const pathname = parsedUrl.pathname;

      assertLocalhostRequest(req, boundPort);

      if (method === 'GET' && pathname === '/api/health') {
        sendJson(res, 200, { ok: true, platform: process.platform, dataDir: resolvedDataDir });
        return;
      }

      if (method === 'GET' && pathname === '/api/fs/browse') {
        assertSameOriginHeaders(req, req.headers.host || '', { rejectNoCorsMode: true });
        const targetPath = parsedUrl.searchParams.get('path') || '';
        const showHidden = parsedUrl.searchParams.get('showHidden') === 'true';
        const includeRoots = parsedUrl.searchParams.get('includeRoots') !== 'false';
        const refreshRoots = parsedUrl.searchParams.get('refreshRoots') === 'true';
        const listing = await browseDirectory(targetPath, { showHidden, includeRoots, refreshRoots });
        sendJson(res, 200, listing);
        return;
      }

      if (method === 'GET' && pathname === '/api/config') {
        const config = await configStore.load();
        sendJson(res, 200, {
          config: redactConfig(config),
          meta: {
            platform: process.platform,
            dataDir: resolvedDataDir,
            defaultPicturesDir: getDefaultPicturesDir(),
            auditLogPath: auditLogger.logFilePath,
          },
        });
        return;
      }

      if (method === 'PUT' && pathname === '/api/config') {
        const existing = await configStore.load();
        const body = await readJsonBody(req);

        const mergedInput = { ...body };
        const defaultImmichUrl = createDefaultConfig(resolvedDataDir).immichUrl;
        const existingOrigin = getUrlOrigin(existing.immichUrl);
        const nextUrlRaw =
          typeof body.immichUrl === 'string' && body.immichUrl.trim()
            ? body.immichUrl.trim()
            : defaultImmichUrl;
        const nextOrigin = getUrlOrigin(nextUrlRaw);
        const originChanged = Boolean(existingOrigin && nextOrigin && existingOrigin !== nextOrigin);

        if (body.clearImmichApiKey === true) {
          mergedInput.immichApiKey = '';
        } else if (typeof body.immichApiKey !== 'string' || body.immichApiKey.trim() === '') {
          mergedInput.immichApiKey = originChanged ? '' : existing.immichApiKey;
        }

        const validation = validateConfigInput(mergedInput, resolvedDataDir);
        if (!validation.valid) {
          sendError(res, 400, validation.errors.join(' '), {
            errors: validation.errors,
            warnings: validation.warnings,
          });
          return;
        }

        const saved = await configStore.save(validation.config);
        const [sourceCheck, backupCheck] = await Promise.all([
          checkRootAvailability(saved.sourceFolders),
          checkRootAvailability(saved.backupFolders),
        ]);
        const warnings = [...validation.warnings];
        if (originChanged && existing.immichApiKey && !saved.immichApiKey) {
          warnings.push('Immich server URL changed — saved API key was cleared for security. Paste a key for the new server if needed.');
        }
        for (const item of sourceCheck) {
          if (!item.available) {
            warnings.push(`PC source folder not currently accessible: ${item.path} (${item.reason})`);
          }
        }
        for (const item of backupCheck) {
          if (!item.available) {
            warnings.push(`Backup folder not currently connected: ${item.path} (${item.reason})`);
          }
        }

        sendJson(res, 200, { config: redactConfig(saved), warnings });
        return;
      }

      if (method === 'GET' && pathname === '/api/badges') {
        const config = await configStore.load();
        const duplicateSummary = db.getExactDuplicateSummary('source');
        const quarantine = db.getActiveQuarantineStats();
        const sourceStats = db.getScopeStats('source');
        const missingBackupCount = db.getMissingBackupCount();
        const mirrorCounts = getActionableMirrorCount({ db, sourceFolders: config.sourceFolders });
        const auditSummary = auditLogger.getSummary();
        sendJson(res, 200, {
          exactGroups: duplicateSummary.totalGroups,
          quarantineActiveCount: quarantine.activeCount,
          recycleBinCount: quarantine.recycleBinCount,
          missingBackupCount,
          pendingMirrorCount: mirrorCounts.actionableCount,
          totalSourceFiles: sourceStats.totalFiles,
          auditTotalCount: auditSummary.totalCount,
        });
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
        const duplicateSummary = db.getExactDuplicateSummary('source');
        const quarantine = db.getActiveQuarantineStats();
        const missingBackupCount = db.getMissingBackupCount();
        const mirrorCounts = getActionableMirrorCount({ db, sourceFolders: config.sourceFolders });
        const auditSummary = auditLogger.getSummary();
        const client = new ImmichClient({ url: config.immichUrl, apiKey: config.immichApiKey, fetchImpl });
        const immich = await client.getStatus();

        const resumableScan = activeScan?.running
          ? null
          : db.getResumableScanSummary(getEligibleScanScopes(config));

        sendJson(res, 200, {
          platform: process.platform,
          sourceStats,
          backupStats,
          sourceAvailability,
          backupAvailability,
          duplicateSummary,
          missingBackupCount,
          pendingMirrorCount: mirrorCounts.actionableCount,
          quarantine,
          auditSummary,
          activeScan,
          resumableScan,
          activeCopyJob,
          activeDeleteJob,
          latestScans: db.getLatestScans(6),
          immich,
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/scan') {
        const body = await readJsonBody(req);
        if (activeScan?.running) {
          sendError(res, 409, 'A scan is already running');
          return;
        }
        const resume = body.resume === true;
        if (body.scope !== undefined && body.scope !== null && body.scope !== '') {
          if (!['source', 'backup', 'all'].includes(body.scope)) {
            sendError(res, 400, 'Invalid scan scope (expected source, backup, or all)');
            return;
          }
        }
        let scope = ['source', 'backup', 'all'].includes(body.scope) ? body.scope : null;
        const config = await configStore.load();
        if (isClosing) {
          sendError(res, 503, 'Server is shutting down');
          return;
        }
        if (activeScan?.running) {
          sendError(res, 409, 'A scan is already running');
          return;
        }

        let scopesToRun;
        if (resume) {
          const eligibleScopes = getEligibleScanScopes(config);
          const candidateScopes =
            scope === 'source' || scope === 'backup'
              ? eligibleScopes.includes(scope)
                ? [scope]
                : []
              : eligibleScopes;
          const resumable = db.getResumableScanSummary(candidateScopes);
          if (!resumable) {
            sendError(res, 400, 'No interrupted or cancelled scan to resume');
            return;
          }
          scope = resumable.scope;
          scopesToRun = resumable.scopes;
        } else {
          if (!scope) {
            scope = 'all';
          }
          if (scope === 'all') {
            scopesToRun = resolveScopesForAll(config);
            if (scopesToRun.length === 0) {
              scopesToRun = ['source'];
            }
          } else {
            scopesToRun = [scope];
          }
        }

        if (activeCopyJob?.running && scopesToRun.includes('backup')) {
          sendError(res, 409, 'Cannot start a backup scan while a backup copy job is running');
          return;
        }
        if (activeBackupMutations > 0 && scopesToRun.includes('backup')) {
          sendError(res, 409, 'Cannot start a backup scan while backup mirror-delete or restore is in progress');
          return;
        }
        if (activeSourceMutations > 0 && scopesToRun.includes('source')) {
          sendError(res, 409, 'Cannot start a PC folder scan while soft-delete or restore is in progress');
          return;
        }
        const wait = parsedUrl.searchParams.get('wait') === 'true' || body.wait === true;
        const jobPromise = startScanJob(scope, { resumed: resume, scopesToRun, config });

        if (wait) {
          const results = await jobPromise;
          const overallStatus = results.some((r) => r.status === 'cancelled')
            ? 'cancelled'
            : results.some((r) => r.status === 'unavailable')
              ? 'unavailable'
              : 'completed';
          sendJson(res, 200, { status: overallStatus, results });
          return;
        }

        jobPromise.catch(() => {});
        sendJson(res, 202, { status: 'started', scope: scopesToRun.length > 1 ? 'all' : scopesToRun[0], resumed: resume });
        return;
      }

      if (method === 'GET' && pathname === '/api/scan/status') {
        let resumableScan = null;
        if (!activeScan?.running) {
          const config = await configStore.load();
          if (!activeScan?.running) {
            resumableScan = db.getResumableScanSummary(getEligibleScanScopes(config));
          }
        }
        sendJson(res, 200, {
          activeScan,
          resumableScan,
          latestScans: db.getLatestScans(10),
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/scan/cancel') {
        if (activeScanController) {
          if (activeScan) {
            activeScan.cancelling = true;
          }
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
        const onlySameFolderCopyNames = parsedUrl.searchParams.get('onlySameFolderCopyNames') === 'true';
        const limit = parseClampedInt(parsedUrl.searchParams.get('limit'), 50, 1, 1000);
        const offset = parseClampedInt(parsedUrl.searchParams.get('offset'), 0, 0, 1_000_000);
        const report = buildExactDuplicateReport(db, config.preferredFolders, {
          search,
          mediaType,
          onlyWithPreferred,
          onlyCrossFolder,
          onlySameFolderCopyNames,
          limit,
          offset,
        });
        sendJson(res, 200, report);
        return;
      }

      if (method === 'GET' && pathname === '/api/duplicates/folders') {
        const config = await configStore.load();
        const includeSubtrees = parsedUrl.searchParams.get('includeSubtrees') === 'true';
        const onlyRedundant = parsedUrl.searchParams.get('onlyRedundant') === 'true';
        const search = parsedUrl.searchParams.get('search') || '';
        const pairSearch = parsedUrl.searchParams.get('pairSearch') || '';
        const rawSort = parsedUrl.searchParams.get('sortBy') || 'bytes';
        const sortBy = rawSort === 'percent' || rawSort === 'count' || rawSort === 'size' ? rawSort : 'bytes';
        const limit = parseClampedInt(parsedUrl.searchParams.get('limit'), 50, 1, 500);
        const offset = parseClampedInt(parsedUrl.searchParams.get('offset'), 0, 0, 1_000_000);
        const pairLimit = parseClampedInt(parsedUrl.searchParams.get('pairLimit'), 50, 1, 500);
        const pairOffset = parseClampedInt(parsedUrl.searchParams.get('pairOffset'), 0, 0, 1_000_000);
        const report = buildDuplicateFoldersReport(db, config.preferredFolders, {
          includeSubtrees,
          onlyRedundant,
          search,
          pairSearch,
          sortBy,
          limit,
          offset,
          pairLimit,
          pairOffset,
        });
        sendJson(res, 200, report);
        return;
      }

      if (method === 'POST' && pathname === '/api/duplicates/bulk-plan') {
        const config = await configStore.load();
        const body = await readJsonBody(req);
        const deleteMode =
          body.deleteMode === 'recycle-bin' || body.deleteMode === 'quarantine'
            ? body.deleteMode
            : config.softDeleteMode;
        const plan = planBulkDuplicateSoftDelete(db, config.preferredFolders, {
          ...body,
          softDeleteMode: deleteMode,
        });
        const { paths: _paths, expectedSha256ByPath: _expectedSha256ByPath, ...publicPlan } = plan;
        sendJson(res, 200, {
          ...publicPlan,
          softDeleteMode: deleteMode,
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/duplicates/bulk-soft-delete') {
        const config = await configStore.load();
        const body = await readJsonBody(req);
        if (isClosing) {
          sendError(res, 503, 'Server is shutting down');
          return;
        }
        if (isScanActiveForScope('source')) {
          sendError(res, 409, 'Cannot soft-delete files while a PC folder scan is running — wait or cancel the scan first');
          return;
        }
        if (activeDeleteJob?.running) {
          sendError(res, 409, 'A bulk soft-delete job is already running — wait or cancel it first');
          return;
        }
        if (activeSourceMutations > 0) {
          sendError(res, 409, 'Another soft-delete or restore operation is already in progress');
          return;
        }
        const deleteMode =
          body.deleteMode === 'recycle-bin' || body.deleteMode === 'quarantine'
            ? body.deleteMode
            : config.softDeleteMode;
        if (deleteMode === 'recycle-bin' && process.platform !== 'win32') {
          sendError(res, 400, 'Windows Recycle Bin soft-delete is only supported on Windows');
          return;
        }
        const plan = planBulkDuplicateSoftDelete(db, config.preferredFolders, {
          ...body,
          softDeleteMode: deleteMode,
        });
        if (plan.mode === 'folder-sets' && !(typeof body.expectedPlanToken === 'string' && body.expectedPlanToken.length > 0)) {
          sendError(res, 400, 'expectedPlanToken from a dry-run preview is required for folder-sets bulk soft-delete');
          return;
        }
        if (
          typeof body.expectedPlanToken === 'string' &&
          body.expectedPlanToken.length > 0 &&
          plan.planToken !== body.expectedPlanToken
        ) {
          sendError(res, 409, 'Library or settings changed since preview — please review the updated plan');
          return;
        }
        if (plan.fileCount === 0) {
          sendJson(res, 200, {
            started: false,
            fileCount: 0,
            message: 'No eligible duplicate files to soft-delete',
          });
          return;
        }
        const reason = `bulk-${plan.mode}`;
        const jobPromise = startBulkSoftDeleteJob({
          paths: plan.paths,
          expectedSha256ByPath: plan.expectedSha256ByPath,
          config,
          reason,
          mode: deleteMode,
          summaryLabel: plan.summaryLabel,
          totalBytes: plan.totalBytes,
        });
        if (parsedUrl.searchParams.get('wait') === 'true') {
          const result = await jobPromise;
          sendJson(res, 200, { started: true, ...result, activeDeleteJob });
          return;
        }
        jobPromise.catch(() => {});
        sendJson(res, 202, { started: true, activeDeleteJob });
        return;
      }

      if (method === 'GET' && pathname === '/api/soft-delete/status') {
        sendJson(res, 200, { activeDeleteJob });
        return;
      }

      if (method === 'POST' && pathname === '/api/soft-delete/cancel') {
        if (activeDeleteController && activeDeleteJob?.running) {
          activeDeleteJob.cancelling = true;
          activeDeleteController.abort();
          sendJson(res, 200, { cancelled: true });
          return;
        }
        sendJson(res, 200, { cancelled: false });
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
        const enrichedGroups = groups.map((group) => ({
          ...group,
          assets: group.assets.map((asset) => ({
            ...asset,
            isPreferred: asset.localPath
              ? config.preferredFolders.some((pref) => isPathInside(asset.localPath, pref))
              : false,
          })),
        }));
        sendJson(res, 200, { configured: true, groups: enrichedGroups });
        return;
      }

      if (method === 'POST' && pathname === '/api/soft-delete') {
        const config = await configStore.load();
        const body = await readJsonBody(req);
        if (isClosing) {
          sendError(res, 503, 'Server is shutting down');
          return;
        }
        if (isScanActiveForScope('source')) {
          sendError(res, 409, 'Cannot soft-delete files while a PC folder scan is running — wait or cancel the scan first');
          return;
        }
        if (activeDeleteJob?.running) {
          sendError(res, 409, 'A bulk soft-delete job is already running — wait or cancel it first');
          return;
        }
        const paths = Array.isArray(body.paths) ? body.paths : [];
        if (paths.length === 0) {
          sendError(res, 400, 'At least one file path is required');
          return;
        }
        activeSourceMutations += 1;
        let result;
        try {
          result = await trackMutation(() =>
            softDeleteFiles({
              db,
              paths,
              config,
              reason: typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : 'duplicate',
              mode: body.mode === 'recycle-bin' || body.mode === 'quarantine' ? body.mode : config.softDeleteMode,
              auditLogger,
            }),
          );
        } finally {
          activeSourceMutations = Math.max(0, activeSourceMutations - 1);
        }

        const immichScan =
          !isClosing && result.deleted.length > 0
            ? await triggerImmichRescanIfEnabled(config)
            : { immichScanTriggered: false, immichScanError: null };

        sendJson(res, 200, {
          ...result,
          removedFolderCount: (result.removedFolders || []).length,
          ...immichScan,
        });
        return;
      }

      if (method === 'GET' && pathname === '/api/quarantine') {
        const config = await configStore.load();
        const includeHistory = parsedUrl.searchParams.get('includeHistory') === 'true';
        const rawEntries = db.listSoftDeletes({ includeHistory });
        const visibleEntries = includeHistory
          ? rawEntries
          : rawEntries.filter((entry) => entry.mode === 'quarantine');
        const hasBackupEntries = visibleEntries.some((entry) => entry.scope === 'backup');
        const availableBackupRoots = [];
        if (hasBackupEntries) {
          const configuredRoots = (config.backupFolders || []).filter(Boolean);
          const realRoots = await resolveRealRoots(configuredRoots);
          for (let idx = 0; idx < configuredRoots.length; idx += 1) {
            const logicalRoot = configuredRoots[idx];
            const realRoot = realRoots[idx];
            if (
              (await pathExists(logicalRoot)) &&
              (await pathExists(path.join(logicalRoot, BACKUP_QUARANTINE_DIR_NAME)))
            ) {
              availableBackupRoots.push(logicalRoot);
              if (realRoot && normalizeComparePath(realRoot) !== normalizeComparePath(logicalRoot)) {
                availableBackupRoots.push(realRoot);
              }
            }
          }
        }
        const entries = visibleEntries.map((entry) => {
          const isBackup = entry.scope === 'backup';
          const backupAvailable = !isBackup
            ? true
            : Boolean(
                entry.quarantinePath &&
                  availableBackupRoots.some((root) => isPathInside(entry.quarantinePath, root)),
              );
          return {
            ...entry,
            backupAvailable,
            previewable: entry.quarantinePath ? isBrowserPreviewable(entry.quarantinePath) : false,
            mediaType: entry.quarantinePath ? classifyMediaType(entry.quarantinePath) : null,
          };
        });
        sendJson(res, 200, {
          entries,
          quarantineDir: config.quarantineDir,
          stats: db.getActiveQuarantineStats(),
        });
        return;
      }

      const restoreMatch = /^\/api\/quarantine\/([^/]+)\/restore$/.exec(pathname);
      if (method === 'POST' && restoreMatch) {
        const config = await configStore.load();
        if (isClosing) {
          sendError(res, 503, 'Server is shutting down');
          return;
        }
        const id = decodeUriSegment(restoreMatch[1]);
        const existingEntry = db.getSoftDeleteById(id);
        const entryScope = existingEntry?.scope === 'backup' ? 'backup' : 'source';
        if (entryScope === 'backup') {
          if (isScanActiveForScope('backup')) {
            sendError(res, 409, 'Cannot restore backup files while a backup folder scan is running — wait or cancel the scan first');
            return;
          }
          if (activeCopyJob?.running) {
            sendError(res, 409, 'Cannot restore backup files while a backup copy job is running — wait or cancel it first');
            return;
          }
        } else if (isScanActiveForScope('source')) {
          sendError(res, 409, 'Cannot restore files while a PC folder scan is running — wait or cancel the scan first');
          return;
        }
        if (activeDeleteJob?.running) {
          sendError(res, 409, 'Cannot restore files while a bulk delete job is running — wait or cancel it first');
          return;
        }
        if (entryScope === 'backup') {
          activeBackupMutations += 1;
        } else {
          activeSourceMutations += 1;
        }
        let restored;
        try {
          restored = await trackMutation(async () => {
            const resEntry = await restoreSoftDeleteEntry({
              db,
              id,
              backupFolders: config.backupFolders,
              auditLogger,
            });
            await reindexRestoredFile(resEntry.restoredPath, config, resEntry.sha256, resEntry.scope).catch(() => {});
            return resEntry;
          });
        } finally {
          if (entryScope === 'backup') {
            activeBackupMutations = Math.max(0, activeBackupMutations - 1);
          } else {
            activeSourceMutations = Math.max(0, activeSourceMutations - 1);
          }
        }
        const immichScan =
          !isClosing && restored.scope === 'source'
            ? await triggerImmichRescanIfEnabled(config)
            : { immichScanTriggered: false, immichScanError: null };
        sendJson(res, 200, { ...restored, ...immichScan });
        return;
      }

      if (method === 'POST' && pathname === '/api/quarantine/restore-batch') {
        const config = await configStore.load();
        const body = await readJsonBody(req);
        if (isClosing) {
          sendError(res, 503, 'Server is shutting down');
          return;
        }
        if (activeDeleteJob?.running) {
          sendError(res, 409, 'Cannot restore files while a bulk delete job is running — wait or cancel it first');
          return;
        }
        const batchId = typeof body.batchId === 'string' ? body.batchId : '';
        const active = db
          .listSoftDeletes({ includeHistory: false })
          .filter((item) => item.batchId === batchId && item.mode === 'quarantine');
        const hasSource = active.some((item) => (item.scope || 'source') === 'source');
        const hasBackup = active.some((item) => item.scope === 'backup');
        if (hasSource && isScanActiveForScope('source')) {
          sendError(res, 409, 'Cannot restore files while a PC folder scan is running — wait or cancel the scan first');
          return;
        }
        if (hasBackup && isScanActiveForScope('backup')) {
          sendError(res, 409, 'Cannot restore backup files while a backup folder scan is running — wait or cancel the scan first');
          return;
        }
        if (hasBackup && activeCopyJob?.running) {
          sendError(res, 409, 'Cannot restore backup files while a backup copy job is running — wait or cancel it first');
          return;
        }
        const restored = [];
        const errors = [];
        if (hasSource) {
          activeSourceMutations += 1;
        }
        if (hasBackup) {
          activeBackupMutations += 1;
        }
        try {
          await trackMutation(async () => {
            for (const item of active) {
              if (isClosing) {
                break;
              }
              try {
                const result = await restoreSoftDeleteEntry({
                  db,
                  id: item.id,
                  backupFolders: config.backupFolders,
                  auditLogger,
                });
                await reindexRestoredFile(result.restoredPath, config, result.sha256, result.scope).catch(() => {});
                restored.push(result);
              } catch (error) {
                errors.push({ id: item.id, message: error?.message ?? String(error) });
              }
            }
          });
        } finally {
          if (hasSource) {
            activeSourceMutations = Math.max(0, activeSourceMutations - 1);
          }
          if (hasBackup) {
            activeBackupMutations = Math.max(0, activeBackupMutations - 1);
          }
        }
        const restoredSource = restored.some((item) => (item.scope || 'source') === 'source');
        const immichScan =
          !isClosing && restoredSource
            ? await triggerImmichRescanIfEnabled(config)
            : { immichScanTriggered: false, immichScanError: null };
        sendJson(res, 200, { batchId, restored, errors, ...immichScan });
        return;
      }

      if (method === 'POST' && pathname === '/api/quarantine/purge-all') {
        const config = await configStore.load();
        if (isClosing) {
          sendError(res, 503, 'Server is shutting down');
          return;
        }
        const active = db
          .listSoftDeletes({ includeHistory: false })
          .filter((item) => item.mode === 'quarantine' && item.quarantinePath);
        const purged = [];
        const errors = [];
        await trackMutation(async () => {
          for (const item of active) {
            if (isClosing) {
              break;
            }
            try {
              purged.push(
                await purgeSoftDeleteEntry({ db, id: item.id, auditLogger, backupFolders: config.backupFolders }),
              );
            } catch (error) {
              errors.push({ id: item.id, message: error?.message ?? String(error) });
            }
          }
        });
        sendJson(res, 200, { purgedCount: purged.length, errors });
        return;
      }

      const purgeMatch = /^\/api\/quarantine\/([^/]+)$/.exec(pathname);
      if (method === 'DELETE' && purgeMatch) {
        const config = await configStore.load();
        if (isClosing) {
          sendError(res, 503, 'Server is shutting down');
          return;
        }
        const id = decodeUriSegment(purgeMatch[1]);
        const result = await trackMutation(() =>
          purgeSoftDeleteEntry({ db, id, auditLogger, backupFolders: config.backupFolders }),
        );
        sendJson(res, 200, result);
        return;
      }

      if (method === 'GET' && pathname === '/api/backup/validate') {
        const config = await configStore.load();
        const limit = parseClampedInt(parsedUrl.searchParams.get('limit'), 500, 1, 5000);
        const offset = parseClampedInt(parsedUrl.searchParams.get('offset'), 0, 0, 1_000_000);
        const missingOffsetParam = parsedUrl.searchParams.get('missingOffset');
        const relocatedOffsetParam = parsedUrl.searchParams.get('relocatedOffset');
        const missingOffset =
          missingOffsetParam !== null ? parseClampedInt(missingOffsetParam, offset, 0, 1_000_000) : offset;
        const relocatedOffset =
          relocatedOffsetParam !== null ? parseClampedInt(relocatedOffsetParam, offset, 0, 1_000_000) : offset;
        const report = await validateBackup({
          db,
          sourceFolders: config.sourceFolders,
          backupFolders: config.backupFolders,
          limit,
          offset,
          missingOffset,
          relocatedOffset,
        });
        sendJson(res, 200, report);
        return;
      }

      if (method === 'GET' && pathname === '/api/backup/mirror-plan') {
        const config = await configStore.load();
        const limit = parseClampedInt(parsedUrl.searchParams.get('limit'), 100, 1, 500);
        const exactOffset = parseClampedInt(parsedUrl.searchParams.get('exactOffset'), 0, 0, 1_000_000);
        const manualOffset = parseClampedInt(parsedUrl.searchParams.get('manualOffset'), 0, 0, 1_000_000);
        const report = await buildBackupMirrorReport({
          db,
          sourceFolders: config.sourceFolders,
          backupFolders: config.backupFolders,
          limit,
          exactOffset,
          manualOffset,
        });
        sendJson(res, 200, report);
        return;
      }

      if (method === 'POST' && pathname === '/api/backup/mirror-plan') {
        const config = await configStore.load();
        const body = await readJsonBody(req);
        const plan = await planBackupMirrorExecution({
          db,
          sourceFolders: config.sourceFolders,
          backupFolders: config.backupFolders,
          includeAllExact: Boolean(body.includeAllExact),
          excludedExactIntentIds: Array.isArray(body.excludedExactIntentIds) ? body.excludedExactIntentIds : [],
          selections: Array.isArray(body.selections) ? body.selections : [],
        });
        const { items: _items, ...publicPlan } = plan;
        sendJson(res, 200, publicPlan);
        return;
      }

      if (method === 'POST' && pathname === '/api/backup/mirror-delete') {
        const config = await configStore.load();
        const body = await readJsonBody(req);
        if (isClosing) {
          sendError(res, 503, 'Server is shutting down');
          return;
        }
        if (isScanActiveForScope('backup')) {
          sendError(res, 409, 'Cannot mirror-delete on backup while a backup scan is running — wait or cancel the scan first');
          return;
        }
        if (activeCopyJob?.running) {
          sendError(res, 409, 'Cannot mirror-delete on backup while a backup copy job is running — wait or cancel it first');
          return;
        }
        if (activeDeleteJob?.running) {
          sendError(res, 409, 'A bulk delete job is already running — wait or cancel it first');
          return;
        }
        if (activeBackupMutations > 0) {
          sendError(res, 409, 'Another backup mirror-delete or restore operation is already in progress');
          return;
        }

        const plan = await planBackupMirrorExecution({
          db,
          sourceFolders: config.sourceFolders,
          backupFolders: config.backupFolders,
          includeAllExact: Boolean(body.includeAllExact),
          excludedExactIntentIds: Array.isArray(body.excludedExactIntentIds) ? body.excludedExactIntentIds : [],
          selections: Array.isArray(body.selections) ? body.selections : [],
        });

        if (isClosing) {
          sendError(res, 503, 'Server is shutting down');
          return;
        }
        if (isScanActiveForScope('backup')) {
          sendError(res, 409, 'Cannot mirror-delete on backup while a backup scan is running — wait or cancel the scan first');
          return;
        }
        if (activeCopyJob?.running) {
          sendError(res, 409, 'Cannot mirror-delete on backup while a backup copy job is running — wait or cancel it first');
          return;
        }
        if (activeDeleteJob?.running) {
          sendError(res, 409, 'A bulk delete job is already running — wait or cancel it first');
          return;
        }
        if (activeBackupMutations > 0) {
          sendError(res, 409, 'Another backup mirror-delete or restore operation is already in progress');
          return;
        }

        if (
          typeof body.expectedPlanToken === 'string' &&
          body.expectedPlanToken.length > 0 &&
          plan.planToken !== body.expectedPlanToken
        ) {
          sendError(res, 409, 'Backup library or mirror selections changed since preview — please review the updated plan');
          return;
        }

        if (plan.fileCount === 0) {
          sendJson(res, 200, {
            started: false,
            fileCount: 0,
            message: 'No eligible backup files to mirror-delete',
          });
          return;
        }

        const summaryLabel = `Mirror-delete ${plan.fileCount.toLocaleString()} file(s) on External Backup`;
        const jobPromise = startBackupMirrorDeleteJob({
          items: plan.items,
          config,
          summaryLabel,
          totalBytes: plan.totalBytes,
        });

        if (parsedUrl.searchParams.get('wait') === 'true') {
          const result = await jobPromise;
          sendJson(res, 200, { started: true, ...result, activeDeleteJob });
          return;
        }
        jobPromise.catch(() => {});
        sendJson(res, 202, { started: true, activeDeleteJob });
        return;
      }

      if (method === 'POST' && pathname === '/api/backup/mirror-dismiss') {
        const config = await configStore.load();
        const body = await readJsonBody(req);
        if (isClosing) {
          sendError(res, 503, 'Server is shutting down');
          return;
        }
        if ((activeDeleteJob?.running && activeDeleteJob.scope === 'backup') || activeBackupMutations > 0) {
          sendError(res, 409, 'Cannot dismiss mirror-delete intents while a backup mirror-delete or restore is running');
          return;
        }
        const idsToDismiss = new Set();
        if (Array.isArray(body.intentIds)) {
          for (const id of body.intentIds) {
            if (typeof id === 'string' && id.trim()) {
              idsToDismiss.add(id.trim());
            }
          }
        }
        if (body.dismissAllManual === true) {
          const manualIds = await getMirrorIntentIdsByBucket({
            db,
            sourceFolders: config.sourceFolders,
            backupFolders: config.backupFolders,
            bucket: 'manual',
          });
          for (const id of manualIds) {
            idsToDismiss.add(id);
          }
        }
        if (body.dismissAllAbsent === true) {
          const absentIds = await getMirrorIntentIdsByBucket({
            db,
            sourceFolders: config.sourceFolders,
            backupFolders: config.backupFolders,
            bucket: 'absent',
          });
          for (const id of absentIds) {
            idsToDismiss.add(id);
          }
        }
        if (isClosing) {
          sendError(res, 503, 'Server is shutting down');
          return;
        }
        if ((activeDeleteJob?.running && activeDeleteJob.scope === 'backup') || activeBackupMutations > 0) {
          sendError(res, 409, 'Cannot dismiss mirror-delete intents while a backup mirror-delete or restore is running');
          return;
        }
        const dismissedCount = db.dismissMirrorDeletions([...idsToDismiss]);
        sendJson(res, 200, { dismissedCount });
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
          offset: 0,
        });

        if (format === 'csv') {
          res.writeHead(200, {
            ...BASE_SECURITY_HEADERS,
            'Content-Type': 'text/csv; charset=utf-8',
            'Content-Disposition': 'attachment; filename="backup-missing-report.csv"',
            'Cache-Control': 'no-store',
          });
          res.write('status,source_path,relative_path,size_bytes,sha256\n');
          for (const item of report.missingFromBackup) {
            res.write(
              ['MISSING_FROM_BACKUP', item.path, item.relativePath, item.size, item.sha256]
                .map(escapeCsvCell)
                .join(',') + '\n',
            );
          }
          res.end();
          return;
        }

        res.writeHead(200, {
          ...BASE_SECURITY_HEADERS,
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Disposition': 'attachment; filename="backup-validation-report.json"',
          'Cache-Control': 'no-store',
        });
        res.write('{\n');
        res.write(`  "summary": ${JSON.stringify(report.summary)},\n`);
        res.write(`  "sourceAvailability": ${JSON.stringify(report.sourceAvailability)},\n`);
        res.write(`  "backupAvailability": ${JSON.stringify(report.backupAvailability)},\n`);
        res.write(`  "backupOnlyFolderSummary": ${JSON.stringify(report.backupOnlyFolderSummary)},\n`);
        res.write('  "missingFromBackup": [\n');
        for (let i = 0; i < report.missingFromBackup.length; i += 1) {
          const comma = i + 1 < report.missingFromBackup.length ? ',' : '';
          res.write(`    ${JSON.stringify(report.missingFromBackup[i])}${comma}\n`);
        }
        res.write('  ],\n  "backedUpRelocated": [\n');
        for (let i = 0; i < report.backedUpRelocated.length; i += 1) {
          const comma = i + 1 < report.backedUpRelocated.length ? ',' : '';
          res.write(`    ${JSON.stringify(report.backedUpRelocated[i])}${comma}\n`);
        }
        res.write('  ]\n}\n');
        res.end();
        return;
      }

      if (method === 'POST' && pathname === '/api/backup/copy-missing') {
        const body = await readJsonBody(req);
        if (activeCopyJob?.running) {
          sendError(res, 409, 'A backup copy job is already running');
          return;
        }
        if (isScanActiveForScope('backup')) {
          sendError(res, 409, 'Cannot copy files to backup while a backup scan is running — wait or cancel the scan first');
          return;
        }
        if ((activeDeleteJob?.running && activeDeleteJob.scope === 'backup') || activeBackupMutations > 0) {
          sendError(res, 409, 'Cannot copy files to backup while a backup mirror-delete or restore is running');
          return;
        }
        const paths = Array.isArray(body.paths) ? body.paths : [];
        if (paths.length === 0) {
          sendError(res, 400, 'At least one file path is required');
          return;
        }

        const config = await configStore.load();
        let backupRoot =
          typeof body.backupRoot === 'string' && body.backupRoot.trim()
            ? path.resolve(body.backupRoot.trim())
            : null;
        if (!backupRoot) {
          const availability = await checkRootAvailability(config.backupFolders);
          const firstAvailable = availability.find((item) => item.available);
          backupRoot = firstAvailable ? firstAvailable.path : config.backupFolders[0];
        }
        if (!backupRoot) {
          sendError(res, 400, 'No backup folder configured');
          return;
        }
        if (!config.backupFolders.some((root) => isPathInside(backupRoot, root))) {
          sendError(res, 403, 'Target backup folder must be inside a configured backup folder');
          return;
        }

        let backupRootInfo;
        try {
          backupRootInfo = await stat(backupRoot);
        } catch (error) {
          sendError(
            res,
            400,
            `Backup destination ${backupRoot} is unavailable (${error?.code ?? 'not connected'}) — connect your backup drive and try again`,
          );
          return;
        }
        if (!backupRootInfo.isDirectory()) {
          sendError(res, 400, `Backup destination ${backupRoot} is not a directory`);
          return;
        }

        const realBackupRoot = await realpath(backupRoot);
        const validBackupFolders = config.backupFolders.filter(Boolean);
        const realConfiguredBackupRoots = await resolveRealRoots(validBackupFolders);
        const matchedBackupIndex = validBackupFolders.findIndex(
          (root, idx) =>
            isPathInside(backupRoot, root) && isPathInside(realBackupRoot, realConfiguredBackupRoots[idx]),
        );
        if (matchedBackupIndex === -1) {
          sendError(res, 403, 'Target backup folder resolves outside configured backup folders');
          return;
        }
        const configuredBackupRoot = validBackupFolders[matchedBackupIndex];
        const configuredRealBackupRoot = realConfiguredBackupRoots[matchedBackupIndex];

        const targetSubfolder =
          typeof body.targetSubfolder === 'string' ? body.targetSubfolder.trim() : 'SyncedFromPC';
        const resolvedSubfolder = targetSubfolder ? path.resolve(realBackupRoot, targetSubfolder) : realBackupRoot;
        if (!isPathInside(resolvedSubfolder, realBackupRoot)) {
          sendError(res, 403, 'Target subfolder must remain inside the configured backup folder');
          return;
        }
        await assertDestinationInsideRoot(resolvedSubfolder, realBackupRoot);

        if (isClosing) {
          sendError(res, 503, 'Server is shutting down');
          return;
        }
        if (activeCopyJob?.running) {
          sendError(res, 409, 'A backup copy job is already running');
          return;
        }
        if (isScanActiveForScope('backup')) {
          sendError(res, 409, 'Cannot copy files to backup while a backup scan is running — wait or cancel the scan first');
          return;
        }
        if ((activeDeleteJob?.running && activeDeleteJob.scope === 'backup') || activeBackupMutations > 0) {
          sendError(res, 409, 'Cannot copy files to backup while a backup mirror-delete or restore is running');
          return;
        }

        const jobPromise = startCopyJob({
          filePaths: paths,
          backupRoot: realBackupRoot,
          indexRootPath: configuredBackupRoot,
          indexRealRootPath: configuredRealBackupRoot,
          targetSubfolder,
          sourceFolders: config.sourceFolders,
        });

        if (body.async === true || parsedUrl.searchParams.get('async') === 'true') {
          jobPromise.catch(() => {});
          sendJson(res, 202, { status: 'started', total: paths.length, backupRoot: realBackupRoot, targetSubfolder });
          return;
        }

        const result = await jobPromise;
        sendJson(res, 200, result);
        return;
      }

      if (method === 'GET' && pathname === '/api/backup/copy-status') {
        sendJson(res, 200, { activeCopyJob });
        return;
      }

      if (method === 'POST' && pathname === '/api/backup/copy-cancel') {
        if (activeCopyController) {
          activeCopyController.abort();
          sendJson(res, 200, { cancelled: true });
          return;
        }
        sendJson(res, 200, { cancelled: false });
        return;
      }

      if (method === 'GET' && pathname === '/api/audit-logs') {
        const action = parsedUrl.searchParams.get('action') || 'all';
        const status = parsedUrl.searchParams.get('status') || 'all';
        const search = parsedUrl.searchParams.get('search') || '';
        const limit = parseClampedInt(parsedUrl.searchParams.get('limit'), 100, 1, 1000);
        const offset = parseClampedInt(parsedUrl.searchParams.get('offset'), 0, 0, 1_000_000);
        const listed = auditLogger.list({ action, status, search, limit, offset });
        sendJson(res, 200, {
          entries: listed.entries,
          totalCount: listed.totalCount,
          limit,
          offset,
          hasMore: offset + limit < listed.totalCount,
          summary: auditLogger.getSummary(),
          logFilePath: auditLogger.logFilePath,
        });
        return;
      }

      if (method === 'GET' && pathname === '/api/audit-logs/export') {
        const formatParam = parsedUrl.searchParams.get('format') || 'csv';
        const format = formatParam === 'json' || formatParam === 'jsonl' ? formatParam : 'csv';
        const action = parsedUrl.searchParams.get('action') || 'all';
        const status = parsedUrl.searchParams.get('status') || 'all';
        const search = parsedUrl.searchParams.get('search') || '';
        const listed = auditLogger.list({ action, status, search, limit: 100_000, offset: 0 });

        if (format === 'csv') {
          res.writeHead(200, {
            ...BASE_SECURITY_HEADERS,
            'Content-Type': 'text/csv; charset=utf-8',
            'Content-Disposition': 'attachment; filename="image-audit-logs.csv"',
            'Cache-Control': 'no-store',
          });
          res.write(
            'timestamp,action,status,source_path,destination_path,size_bytes,sha256,mode,batch_id,reason,error_message\n',
          );
          for (const item of listed.entries) {
            res.write(
              [
                item.timestamp,
                item.action,
                item.status,
                item.sourcePath ?? '',
                item.destinationPath ?? '',
                item.size,
                item.sha256 ?? '',
                item.mode ?? '',
                item.batchId ?? '',
                item.reason ?? '',
                item.errorMessage ?? '',
              ]
                .map(escapeCsvCell)
                .join(',') + '\n',
            );
          }
          res.end();
          return;
        }

        if (format === 'jsonl') {
          res.writeHead(200, {
            ...BASE_SECURITY_HEADERS,
            'Content-Type': 'application/x-ndjson; charset=utf-8',
            'Content-Disposition': 'attachment; filename="image-audit-logs.jsonl"',
            'Cache-Control': 'no-store',
          });
          for (const item of listed.entries) {
            res.write(JSON.stringify(item) + '\n');
          }
          res.end();
          return;
        }

        res.writeHead(200, {
          ...BASE_SECURITY_HEADERS,
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Disposition': 'attachment; filename="image-audit-logs.json"',
          'Cache-Control': 'no-store',
        });
        res.write('{\n');
        res.write(`  "summary": ${JSON.stringify(auditLogger.getSummary())},\n`);
        res.write(`  "totalCount": ${listed.totalCount},\n`);
        res.write('  "entries": [\n');
        for (let i = 0; i < listed.entries.length; i += 1) {
          const comma = i + 1 < listed.entries.length ? ',' : '';
          res.write(`    ${JSON.stringify(listed.entries[i])}${comma}\n`);
        }
        res.write('  ]\n}\n');
        res.end();
        return;
      }

      if (method === 'GET' && pathname === '/api/immich/status') {
        const config = await configStore.load();
        const client = new ImmichClient({ url: config.immichUrl, apiKey: config.immichApiKey, fetchImpl });
        sendJson(res, 200, await client.getStatus());
        return;
      }

      if (method === 'POST' && pathname === '/api/immich/test') {
        const config = await configStore.load();
        const body = await readJsonBody(req);
        const candidateUrl =
          typeof body.immichUrl === 'string' && body.immichUrl.trim()
            ? body.immichUrl.trim()
            : config.immichUrl;
        let parsedImmichUrl;
        try {
          parsedImmichUrl = new URL(candidateUrl);
        } catch {
          sendError(res, 400, 'Immich Server URL must start with http:// or https://');
          return;
        }
        if (parsedImmichUrl.protocol !== 'http:' && parsedImmichUrl.protocol !== 'https:') {
          sendError(res, 400, 'Immich Server URL must start with http:// or https://');
          return;
        }
        const savedOrigin = getUrlOrigin(config.immichUrl);
        const sameOrigin = Boolean(savedOrigin && parsedImmichUrl.origin === savedOrigin);
        const candidateKey =
          typeof body.immichApiKey === 'string' && body.immichApiKey.trim()
            ? body.immichApiKey.trim()
            : body.clearImmichApiKey === true || !sameOrigin
              ? ''
              : config.immichApiKey;
        const client = new ImmichClient({ url: candidateUrl, apiKey: candidateKey, fetchImpl });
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
        const sizeParam = parsedUrl.searchParams.get('size') === 'preview' ? 'preview' : 'thumbnail';
        const client = new ImmichClient({ url: config.immichUrl, apiKey: config.immichApiKey, fetchImpl });
        const { contentType, buffer } = await client.fetchThumbnail(decodeUriSegment(thumbMatch[1]), sizeParam);
        res.writeHead(200, {
          ...BASE_SECURITY_HEADERS,
          'Content-Security-Policy': "default-src 'none'; sandbox",
          'Content-Type': contentType,
          'Content-Length': buffer.length,
          'Cache-Control': 'private, max-age=300',
        });
        res.end(buffer);
        return;
      }

      if ((method === 'GET' || method === 'HEAD') && pathname === '/api/preview') {
        const targetPath = parsedUrl.searchParams.get('path');
        if (!targetPath) {
          sendError(res, 400, 'Missing path query parameter');
          return;
        }
        const config = await configStore.load();
        await servePreviewFile(req, res, targetPath, config, method === 'HEAD');
        return;
      }

      if (method === 'GET') {
        await serveStaticAsset(res, pathname);
        return;
      }

      sendError(res, 404, 'Not found');
    } catch (error) {
      const statusCode =
        error instanceof HttpError
          ? error.statusCode
          : Number.isInteger(error?.statusCode)
            ? error.statusCode
            : 500;
      const extra = error instanceof HttpError ? error.extra : null;
      if (!res.headersSent) {
        sendError(res, statusCode, error?.message ?? String(error), extra);
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });

  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;

  return {
    server,
    db,
    configStore,
    auditLogger,
    start(port = 3005, host = '127.0.0.1') {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.removeListener('error', reject);
          const address = server.address();
          boundPort = typeof address === 'object' && address ? address.port : port;
          resolve({
            host,
            port: boundPort,
          });
        });
      });
    },
    async close() {
      isClosing = true;
      if (activeScanController) {
        activeScanController.abort();
      }
      if (activeCopyController) {
        activeCopyController.abort();
      }
      if (activeDeleteController) {
        activeDeleteController.abort();
      }
      if (activeScanPromise) {
        await activeScanPromise.catch(() => {});
      }
      if (activeCopyPromise) {
        await activeCopyPromise.catch(() => {});
      }
      if (activeDeletePromise) {
        await activeDeletePromise.catch(() => {});
      }
      if (activeMutationPromises.size > 0) {
        await Promise.allSettled([...activeMutationPromises]);
      }
      await auditLogger.flush();
      await new Promise((resolve) => {
        server.close(() => {
          db.close();
          resolve();
        });
        server.closeIdleConnections?.();
        server.closeAllConnections?.();
      });
    },
  };
}
