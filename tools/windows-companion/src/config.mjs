import { mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export function getDefaultDataDir() {
  if (process.env.IMMICH_COMPANION_DATA_DIR) {
    return path.resolve(process.env.IMMICH_COMPANION_DATA_DIR);
  }
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    return path.join(process.env.LOCALAPPDATA, 'immich-windows-companion');
  }
  return path.join(os.homedir(), '.immich-windows-companion');
}

export function getDefaultPicturesDir() {
  return path.join(os.homedir(), 'Pictures');
}

export function createDefaultConfig(dataDir = getDefaultDataDir()) {
  const defaultPictures = getDefaultPicturesDir();
  return {
    sourceFolders: [],
    preferredFolders: [defaultPictures],
    backupFolders: [],
    quarantineDir: path.join(dataDir, 'quarantine'),
    softDeleteMode: 'quarantine',
    excludeDirNames: [],
    immichUrl: 'http://localhost:2283',
    immichApiKey: '',
    pathMappings: [],
    autoScanImmichAfterDelete: true,
  };
}

function normalizeFolderList(list) {
  if (!Array.isArray(list)) {
    return [];
  }
  const seen = new Set();
  const result = [];
  for (const raw of list) {
    if (typeof raw !== 'string') {
      continue;
    }
    const trimmed = raw.trim();
    if (!trimmed) {
      continue;
    }
    const resolved = path.resolve(trimmed);
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (!seen.has(key)) {
      seen.add(key);
      result.push(resolved);
    }
  }
  return result;
}

function normalizePathMappings(mappings) {
  if (!Array.isArray(mappings)) {
    return [];
  }
  const result = [];
  for (const item of mappings) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const containerPrefix = typeof item.containerPrefix === 'string' ? item.containerPrefix.trim() : '';
    const localPrefix = typeof item.localPrefix === 'string' ? item.localPrefix.trim() : '';
    if (containerPrefix && localPrefix) {
      result.push({
        containerPrefix: containerPrefix.replaceAll('\\', '/').replace(/\/+$/, ''),
        localPrefix: path.resolve(localPrefix),
      });
    }
  }
  return result;
}

export function sanitizeConfig(raw, dataDir = getDefaultDataDir()) {
  const defaults = createDefaultConfig(dataDir);
  const input = raw && typeof raw === 'object' ? raw : {};

  const softDeleteMode = input.softDeleteMode === 'recycle-bin' ? 'recycle-bin' : 'quarantine';
  const quarantineDir =
    typeof input.quarantineDir === 'string' && input.quarantineDir.trim()
      ? path.resolve(input.quarantineDir.trim())
      : defaults.quarantineDir;

  const excludeDirNames = Array.isArray(input.excludeDirNames)
    ? [...new Set(input.excludeDirNames.map((name) => String(name).trim().toLowerCase()).filter(Boolean))]
    : [];

  let immichUrl = defaults.immichUrl;
  if (typeof input.immichUrl === 'string' && input.immichUrl.trim()) {
    const candidate = input.immichUrl.trim().replace(/\/+$/, '');
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        immichUrl = candidate;
      }
    } catch {}
  }

  const immichApiKey = typeof input.immichApiKey === 'string' ? input.immichApiKey.trim() : '';

  return {
    sourceFolders: normalizeFolderList(input.sourceFolders),
    preferredFolders: normalizeFolderList(input.preferredFolders),
    backupFolders: normalizeFolderList(input.backupFolders),
    quarantineDir,
    softDeleteMode,
    excludeDirNames,
    immichUrl,
    immichApiKey,
    pathMappings: normalizePathMappings(input.pathMappings),
    autoScanImmichAfterDelete: input.autoScanImmichAfterDelete !== false,
  };
}

export class ConfigStore {
  constructor(dataDir = getDefaultDataDir()) {
    this.dataDir = path.resolve(dataDir);
    this.configPath = path.join(this.dataDir, 'config.json');
  }

  async load() {
    try {
      const content = await readFile(this.configPath, 'utf8');
      return sanitizeConfig(JSON.parse(content), this.dataDir);
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        return createDefaultConfig(this.dataDir);
      }
      throw error;
    }
  }

  async save(nextConfig) {
    const sanitized = sanitizeConfig(nextConfig, this.dataDir);
    await mkdir(this.dataDir, { recursive: true });
    await writeFile(this.configPath, JSON.stringify(sanitized, null, 2) + '\n', 'utf8');
    return sanitized;
  }
}

export function normalizeComparePath(filePath) {
  const resolved = path.resolve(filePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function isPathInside(targetPath, parentDir) {
  const normalizedTarget = normalizeComparePath(targetPath);
  const normalizedParent = normalizeComparePath(parentDir);
  if (normalizedTarget === normalizedParent) {
    return true;
  }
  const withSep = normalizedParent.endsWith(path.sep) ? normalizedParent : normalizedParent + path.sep;
  return normalizedTarget.startsWith(withSep);
}
