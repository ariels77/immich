import path from 'node:path';

export function mapContainerPathToLocal(containerPath, pathMappings = []) {
  if (!containerPath) {
    return null;
  }
  const normalized = containerPath.replaceAll('\\', '/');
  const sortedMappings = [...pathMappings].sort(
    (a, b) => b.containerPrefix.length - a.containerPrefix.length,
  );

  for (const mapping of sortedMappings) {
    const prefix = mapping.containerPrefix.replaceAll('\\', '/').replace(/\/+$/, '');
    if (normalized === prefix) {
      return mapping.localPrefix;
    }
    if (normalized.startsWith(prefix + '/')) {
      const rest = normalized.slice(prefix.length + 1);
      return path.join(mapping.localPrefix, ...rest.split('/'));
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

  getHeaders(extra = {}) {
    const headers = { Accept: 'application/json', ...extra };
    if (this.apiKey) {
      headers['x-api-key'] = this.apiKey;
    }
    return headers;
  }

  async requestJson(endpoint, options = {}) {
    const { timeoutMs = 15_000, ...fetchOptions } = options;
    const response = await this.fetchImpl(`${this.baseUrl}/api${endpoint}`, {
      ...fetchOptions,
      signal: fetchOptions.signal ?? AbortSignal.timeout(timeoutMs),
      headers: this.getHeaders(fetchOptions.headers),
    });
    if (!response.ok) {
      const body = await response.text().catch(() => '');
      throw new Error(`Immich API ${endpoint} failed (${response.status}): ${body.slice(0, 200)}`);
    }
    if (response.status === 204) {
      return null;
    }
    return response.json();
  }

  async getStatus() {
    try {
      const [ping, version] = await Promise.all([
        this.requestJson('/server/ping', { timeoutMs: 5_000 }),
        this.requestJson('/server/version', { timeoutMs: 5_000 }).catch(() => null),
      ]);
      let libraries = [];
      let authValid = false;
      if (this.apiKey) {
        try {
          libraries = await this.requestJson('/libraries', { timeoutMs: 5_000 });
          authValid = true;
        } catch {
          authValid = false;
        }
      }
      return {
        connected: ping?.res === 'pong',
        authValid,
        version: version ? `${version.major}.${version.minor}.${version.patch}` : null,
        libraryCount: Array.isArray(libraries) ? libraries.length : 0,
        libraries: Array.isArray(libraries)
          ? libraries.map((lib) => ({
              id: lib.id,
              name: lib.name,
              assetCount: lib.assetCount ?? 0,
              importPaths: lib.importPaths ?? [],
              refreshedAt: lib.refreshedAt ?? null,
            }))
          : [],
      };
    } catch (error) {
      return {
        connected: false,
        authValid: false,
        version: null,
        libraryCount: 0,
        libraries: [],
        error: error?.message ?? String(error),
      };
    }
  }

  async getSupportedMediaExtensions() {
    const data = await this.requestJson('/server/media-types');
    return new Set([...(data.image ?? []), ...(data.video ?? [])].map((ext) => ext.toLowerCase()));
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
        return {
          id: asset.id,
          originalFileName: asset.originalFileName,
          originalPath: asset.originalPath,
          localPath,
          isExternal: Boolean(asset.libraryId),
          type: asset.type,
          fileCreatedAt: asset.fileCreatedAt,
          localDateTime: asset.localDateTime,
          fileSizeInByte: Number(asset.exifInfo?.fileSizeInByte ?? 0),
          width: asset.exifInfo?.exifImageWidth ?? null,
          height: asset.exifInfo?.exifImageHeight ?? null,
          city: asset.exifInfo?.city ?? null,
          country: asset.exifInfo?.country ?? null,
          make: asset.exifInfo?.make ?? null,
          model: asset.exifInfo?.model ?? null,
          isFavorite: Boolean(asset.isFavorite),
        };
      }),
    }));
  }

  async fetchThumbnail(assetId) {
    const response = await this.fetchImpl(
      `${this.baseUrl}/api/assets/${encodeURIComponent(assetId)}/thumbnail?size=thumbnail`,
      {
        headers: this.getHeaders({ Accept: 'image/*' }),
        signal: AbortSignal.timeout(15_000),
      },
    );
    if (!response.ok) {
      throw new Error(`Thumbnail fetch failed (${response.status})`);
    }
    const contentType = response.headers.get('content-type') || 'image/jpeg';
    const buffer = Buffer.from(await response.arrayBuffer());
    return { contentType, buffer };
  }
}
