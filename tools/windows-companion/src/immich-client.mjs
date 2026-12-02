import path from 'node:path';
import { isPathInside } from './config.mjs';
import { isBrowserPreviewable } from './media.mjs';

const ALLOWED_THUMBNAIL_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/avif',
]);
const MAX_THUMBNAIL_BYTES = 10 * 1024 * 1024;
const SAFE_ASSET_ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;

export function mapContainerPathToLocal(containerPath, pathMappings = []) {
  if (!containerPath || typeof containerPath !== 'string') {
    return null;
  }
  const normalized = path.posix.normalize(containerPath.replaceAll('\\', '/'));
  const preparedMappings = pathMappings
    .filter((m) => m && typeof m.containerPrefix === 'string' && typeof m.localPrefix === 'string')
    .map((m) => ({
      prefix: path.posix.normalize(m.containerPrefix.replaceAll('\\', '/')).replace(/\/+$/, ''),
      localPrefix: path.resolve(m.localPrefix),
    }))
    .filter((m) => m.prefix.length > 0)
    .sort((a, b) => b.prefix.length - a.prefix.length);

  for (const mapping of preparedMappings) {
    if (normalized === mapping.prefix) {
      return mapping.localPrefix;
    }
    if (normalized.startsWith(mapping.prefix + '/')) {
      const rest = normalized.slice(mapping.prefix.length + 1);
      const mapped = path.resolve(mapping.localPrefix, ...rest.split('/'));
      if (!isPathInside(mapped, mapping.localPrefix)) {
        return null;
      }
      return mapped;
    }
  }
  return null;
}

export class ImmichClient {
  constructor({ url, apiKey, fetchImpl = fetch }) {
    this.baseUrl = (url || 'http://localhost:2283').replace(/\/+$/, '');
    this.apiKey = apiKey || '';
    this.fetchImpl = fetchImpl;
  }

  getHeaders(extra = {}, includeApiKey = true) {
    const headers = { Accept: 'application/json', ...extra };
    if (includeApiKey && this.apiKey) {
      headers['x-api-key'] = this.apiKey;
    }
    return headers;
  }

  async requestJson(endpoint, options = {}) {
    const { timeoutMs = 15_000, includeApiKey = true, ...fetchOptions } = options;
    const response = await this.fetchImpl(`${this.baseUrl}/api${endpoint}`, {
      ...fetchOptions,
      redirect: 'error',
      signal: fetchOptions.signal ?? AbortSignal.timeout(timeoutMs),
      headers: this.getHeaders(fetchOptions.headers, includeApiKey),
    });
    if (!response.ok) {
      const body = await response.text().catch(() => '');
      const error = new Error(`Immich API ${endpoint} failed (${response.status}): ${body.slice(0, 200)}`);
      error.upstreamStatus = response.status;
      error.statusCode = 502;
      throw error;
    }
    if (response.status === 204) {
      return null;
    }
    return response.json();
  }

  async getStatus() {
    try {
      const [ping, version] = await Promise.all([
        this.requestJson('/server/ping', { timeoutMs: 5_000, includeApiKey: false }),
        this.requestJson('/server/version', { timeoutMs: 5_000, includeApiKey: false }).catch(() => null),
      ]);
      let libraries = [];
      let authValid = false;
      let authStatus = this.apiKey ? 'unknown' : 'missing';
      let authError = null;
      if (this.apiKey) {
        try {
          libraries = await this.requestJson('/libraries', { timeoutMs: 5_000 });
          authValid = true;
          authStatus = 'valid';
        } catch (error) {
          authValid = false;
          if (error?.upstreamStatus === 403) {
            authStatus = 'forbidden';
            authError = 'API key lacks required permissions (needs library.read, library.scan, duplicate.read, asset.view)';
          } else if (error?.upstreamStatus === 401) {
            authStatus = 'unauthorized';
            authError = 'API key was rejected (HTTP 401)';
          } else {
            authStatus = 'error';
            authError = error?.message ?? 'Failed to authenticate with Immich';
          }
        }
      }
      return {
        connected: ping?.res === 'pong',
        authValid,
        authStatus,
        authError,
        version: version ? `${version.major}.${version.minor}.${version.patch}` : null,
        libraryCount: Array.isArray(libraries) ? libraries.length : 0,
        libraries: Array.isArray(libraries)
          ? libraries.map((lib) => ({
              id: lib.id,
              name: lib.name,
              assetCount: Number(lib.assetCount ?? 0),
              importPaths: Array.isArray(lib.importPaths) ? lib.importPaths : [],
              refreshedAt: lib.refreshedAt ?? null,
            }))
          : [],
      };
    } catch (error) {
      return {
        connected: false,
        authValid: false,
        authStatus: 'offline',
        authError: null,
        version: null,
        libraryCount: 0,
        libraries: [],
        error: error?.message ?? String(error),
      };
    }
  }

  async scanAllLibraries() {
    const libraries = await this.requestJson('/libraries');
    const scanned = [];
    for (const library of libraries) {
      await this.requestJson(`/libraries/${encodeURIComponent(library.id)}/scan`, { method: 'POST' });
      scanned.push({ id: library.id, name: library.name });
    }
    return scanned;
  }

  async getVisualDuplicates(pathMappings = []) {
    const groups = await this.requestJson('/duplicates');
    return groups.map((group) => ({
      duplicateId: group.duplicateId,
      suggestedKeepAssetIds: group.suggestedKeepAssetIds ?? [],
      assets: (group.assets ?? []).map((asset) => {
        const localPath = mapContainerPathToLocal(asset.originalPath, pathMappings);
        const width = Number(asset.exifInfo?.exifImageWidth);
        const height = Number(asset.exifInfo?.exifImageHeight);
        return {
          id: asset.id,
          originalFileName: asset.originalFileName,
          originalPath: asset.originalPath,
          localPath,
          localPreviewable: localPath ? isBrowserPreviewable(localPath) : false,
          isExternal: Boolean(asset.libraryId),
          type: asset.type,
          fileCreatedAt: asset.fileCreatedAt,
          localDateTime: asset.localDateTime,
          fileSizeInByte: Number(asset.exifInfo?.fileSizeInByte ?? 0),
          width: Number.isFinite(width) && width > 0 ? width : null,
          height: Number.isFinite(height) && height > 0 ? height : null,
          city: asset.exifInfo?.city ?? null,
          country: asset.exifInfo?.country ?? null,
          make: asset.exifInfo?.make ?? null,
          model: asset.exifInfo?.model ?? null,
          isFavorite: Boolean(asset.isFavorite),
        };
      }),
    }));
  }

  async fetchThumbnail(assetId, size = 'thumbnail') {
    if (typeof assetId !== 'string' || !SAFE_ASSET_ID_PATTERN.test(assetId)) {
      const error = new Error('Invalid Immich asset ID');
      error.statusCode = 400;
      throw error;
    }
    const safeSize = size === 'preview' ? 'preview' : 'thumbnail';
    const response = await this.fetchImpl(
      `${this.baseUrl}/api/assets/${encodeURIComponent(assetId)}/thumbnail?size=${safeSize}`,
      {
        redirect: 'error',
        headers: this.getHeaders({ Accept: 'image/*' }),
        signal: AbortSignal.timeout(15_000),
      },
    );
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      const error = new Error(`Thumbnail fetch failed (${response.status})`);
      error.statusCode = response.status === 404 ? 404 : 502;
      throw error;
    }

    const rawContentType = (response.headers.get('content-type') || 'image/jpeg').split(';')[0].trim().toLowerCase();
    if (!ALLOWED_THUMBNAIL_MIME_TYPES.has(rawContentType)) {
      await response.body?.cancel().catch(() => {});
      const error = new Error(`Unsupported thumbnail media type: ${rawContentType}`);
      error.statusCode = 502;
      throw error;
    }

    const contentLengthHeader = Number.parseInt(response.headers.get('content-length') || '', 10);
    if (Number.isFinite(contentLengthHeader) && contentLengthHeader > MAX_THUMBNAIL_BYTES) {
      await response.body?.cancel().catch(() => {});
      const error = new Error('Thumbnail response exceeds maximum allowed size');
      error.statusCode = 502;
      throw error;
    }

    const chunks = [];
    let totalBytes = 0;
    if (response.body) {
      for await (const chunk of response.body) {
        totalBytes += chunk.byteLength;
        if (totalBytes > MAX_THUMBNAIL_BYTES) {
          await response.body.cancel().catch(() => {});
          const error = new Error('Thumbnail response exceeds maximum allowed size');
          error.statusCode = 502;
          throw error;
        }
        chunks.push(Buffer.from(chunk));
      }
      return { contentType: rawContentType, buffer: Buffer.concat(chunks) };
    }

    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > MAX_THUMBNAIL_BYTES) {
      const error = new Error('Thumbnail response exceeds maximum allowed size');
      error.statusCode = 502;
      throw error;
    }
    return { contentType: rawContentType, buffer };
  }
}
