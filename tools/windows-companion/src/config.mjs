import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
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

export function normalizeRawFolderPath(raw, platform = process.platform) {
  if (typeof raw !== 'string') {
    return '';
  }
  let cleaned = raw.trim();
  if (
    (cleaned.startsWith('"') && cleaned.endsWith('"') && cleaned.length >= 2) ||
    (cleaned.startsWith("'") && cleaned.endsWith("'") && cleaned.length >= 2)
  ) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  if (!cleaned) {
    return '';
  }
  const pathModule = platform === 'win32' ? path.win32 : path.posix;
  if (platform === 'win32' && /^[a-zA-Z]:$/.test(cleaned)) {
    cleaned = `${cleaned}\\`;
  }
  return pathModule.resolve(cleaned);
}

function normalizeFolderList(list) {
  if (!Array.isArray(list)) {
    return [];
  }
  const seen = new Set();
  const result = [];
  for (const raw of list) {
    const resolved = normalizeRawFolderPath(raw);
    if (!resolved) {
      continue;
    }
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
    const localPrefix = normalizeRawFolderPath(item.localPrefix);
    if (containerPrefix && localPrefix) {
      result.push({
        containerPrefix: containerPrefix.replaceAll('\\', '/').replace(/\/+$/, ''),
        localPrefix,
      });
    }
  }
  return result;
}

export function sanitizeConfig(raw, dataDir = getDefaultDataDir()) {
  const defaults = createDefaultConfig(dataDir);
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};

  const softDeleteMode = input.softDeleteMode === 'recycle-bin' ? 'recycle-bin' : 'quarantine';
  const normalizedQuarantine = normalizeRawFolderPath(input.quarantineDir);
  const quarantineDir = normalizedQuarantine || defaults.quarantineDir;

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

export function validateConfigInput(raw, dataDir = getDefaultDataDir()) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      valid: false,
      errors: ['Configuration payload must be a JSON object'],
      warnings: [],
      config: null,
    };
  }

  const errors = [];
  const warnings = [];

  if (typeof raw.immichUrl === 'string' && raw.immichUrl.trim()) {
    const candidate = raw.immichUrl.trim();
    let validUrl = false;
    try {
      const parsed = new URL(candidate);
      validUrl = parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch {
      validUrl = false;
    }
    if (!validUrl) {
      errors.push('Immich Server URL must start with http:// or https:// (for example http://localhost:2283)');
    }
  }

  if (Array.isArray(raw.invalidPathMappingLines) && raw.invalidPathMappingLines.length > 0) {
    errors.push(
      `Invalid path mapping format (expected "/container/path => C:\\Local\\Path"): ${raw.invalidPathMappingLines.slice(0, 3).join('; ')}`,
    );
  }

  const config = sanitizeConfig(raw, dataDir);

  for (const sourceFolder of config.sourceFolders) {
    if (isPathInside(sourceFolder, config.quarantineDir)) {
      errors.push(
        `Quarantine directory (${config.quarantineDir}) cannot equal or contain PC source folder (${sourceFolder})`,
      );
    }
  }

  for (const sourceFolder of config.sourceFolders) {
    for (const backupFolder of config.backupFolders) {
      if (isPathInside(sourceFolder, backupFolder) || isPathInside(backupFolder, sourceFolder)) {
        warnings.push(
          `PC folder (${sourceFolder}) overlaps with Backup folder (${backupFolder}) — overlapping backup folders can create misleading duplicate matches`,
        );
      }
    }
  }

  for (let i = 0; i < config.sourceFolders.length; i += 1) {
    for (let j = i + 1; j < config.sourceFolders.length; j += 1) {
      if (
        isPathInside(config.sourceFolders[i], config.sourceFolders[j]) ||
        isPathInside(config.sourceFolders[j], config.sourceFolders[i])
      ) {
        warnings.push(
          `Nested PC source folders detected (${config.sourceFolders[i]} and ${config.sourceFolders[j]}) — keeping only the parent folder avoids redundant scanning`,
        );
      }
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    config,
  };
}

export function redactConfig(config) {
  return {
    ...config,
    immichApiKey: '',
    hasImmichApiKey: Boolean(config.immichApiKey),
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
    const tempPath = `${this.configPath}.tmp-${randomUUID()}`;
    const serialized = JSON.stringify(sanitized, null, 2) + '\n';
    try {
      await writeFile(tempPath, serialized, { encoding: 'utf8', mode: 0o600 });
      await chmod(tempPath, 0o600).catch(() => {});
      await rename(tempPath, this.configPath);
      await chmod(this.configPath, 0o600).catch(() => {});
    } catch (error) {
      await unlink(tempPath).catch(() => {});
      throw error;
    }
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
