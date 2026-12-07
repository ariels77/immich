import { constants as fsConstants } from 'node:fs';
import { access, lstat, readdir, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { getDefaultPicturesDir, isPathInside, normalizeRawFolderPath } from './config.mjs';

export async function pathExists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

export async function resolveCollisionFreePath(targetPath) {
  if (!(await pathExists(targetPath))) {
    return targetPath;
  }
  const parsed = path.parse(targetPath);
  for (let counter = 1; counter < 10_000; counter += 1) {
    const candidate = path.join(parsed.dir, `${parsed.name}_${counter}${parsed.ext}`);
    if (!(await pathExists(candidate))) {
      return candidate;
    }
  }
  return path.join(parsed.dir, `${parsed.name}_${Date.now()}${parsed.ext}`);
}

export async function resolveRealRoots(roots) {
  const realRoots = [];
  for (const root of roots.filter(Boolean)) {
    try {
      realRoots.push(await realpath(path.resolve(root)));
    } catch {
      realRoots.push(path.resolve(root));
    }
  }
  return realRoots;
}

export async function resolveNearestExistingRealPath(targetPath) {
  const resolved = path.resolve(targetPath);
  let cursor = resolved;
  const trailingSegments = [];

  while (true) {
    try {
      const realAncestor = await realpath(cursor);
      return trailingSegments.length > 0
        ? path.join(realAncestor, ...trailingSegments.reverse())
        : realAncestor;
    } catch (error) {
      if (!error || error.code !== 'ENOENT') {
        throw error;
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return resolved;
      }
      trailingSegments.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

export async function validateRealFileInsideRoots(
  targetPath,
  allowedRoots,
  { excludedRoots = [], realAllowedRoots = null, realExcludedRoots = null } = {},
) {
  const resolved = path.resolve(targetPath);
  const validAllowed = allowedRoots.filter(Boolean);
  const validExcluded = excludedRoots.filter(Boolean);

  if (validExcluded.some((root) => isPathInside(resolved, root))) {
    return { ok: false, reason: 'excluded', message: 'Path is inside an excluded directory' };
  }
  if (!validAllowed.some((root) => isPathInside(resolved, root))) {
    return { ok: false, reason: 'outside', message: 'Path is outside configured folders' };
  }

  let info;
  try {
    info = await lstat(resolved);
  } catch (error) {
    return { ok: false, reason: 'missing', message: error?.message ?? 'File not found' };
  }

  if (info.isSymbolicLink()) {
    return { ok: false, reason: 'symlink', message: 'Symbolic links are not allowed' };
  }
  if (!info.isFile()) {
    return { ok: false, reason: 'not-file', message: 'Path is not a file' };
  }

  let realTarget;
  try {
    realTarget = await realpath(resolved);
  } catch (error) {
    return { ok: false, reason: 'missing', message: error?.message ?? 'File not found' };
  }

  const realExcluded = Array.isArray(realExcludedRoots) ? realExcludedRoots : await resolveRealRoots(validExcluded);
  if (realExcluded.some((root) => isPathInside(realTarget, root))) {
    return { ok: false, reason: 'excluded', message: 'Path resolves inside an excluded directory' };
  }

  const realAllowed =
    Array.isArray(realAllowedRoots) && realAllowedRoots.length === validAllowed.length
      ? realAllowedRoots
      : await resolveRealRoots(validAllowed);
  const matchingIndex = realAllowed.findIndex((root) => isPathInside(realTarget, root));
  if (matchingIndex === -1) {
    return { ok: false, reason: 'symlink-escape', message: 'Path resolves outside configured folders' };
  }

  return {
    ok: true,
    resolved,
    realPath: realTarget,
    info,
    matchingRoot: validAllowed[matchingIndex],
    matchingRealRoot: realAllowed[matchingIndex],
  };
}

export async function assertDestinationInsideRoot(destinationPath, rootDir) {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedDest = path.resolve(destinationPath);
  if (!isPathInside(resolvedDest, resolvedRoot)) {
    const error = new Error('Destination path must remain inside configured root folder');
    error.statusCode = 403;
    throw error;
  }

  let realRoot;
  try {
    realRoot = await realpath(resolvedRoot);
  } catch (error) {
    const wrapped = new Error(
      `Destination root ${resolvedRoot} is unavailable (${error?.code ?? error?.message ?? 'missing'})`,
    );
    wrapped.statusCode = 400;
    throw wrapped;
  }
  const realDest = await resolveNearestExistingRealPath(resolvedDest);
  if (!isPathInside(realDest, realRoot)) {
    const error = new Error('Destination resolves outside configured root folder via symbolic link');
    error.statusCode = 403;
    throw error;
  }
  return { realRoot, realDest };
}

const HIDDEN_SYSTEM_DIR_NAMES = new Set(['$recycle.bin', 'system volume information', 'recovery']);
const MAX_BROWSE_DIRECTORIES = 2000;
const ROOT_PROBE_TIMEOUT_MS = 750;
const ROOTS_CACHE_TTL_MS = 15_000;
const DIRECTORY_NAME_COLLATOR = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });

let cachedBrowseRoots = null;
let cachedBrowseRootsExpiresAt = 0;

function createFsDomainError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

export function buildPathBreadcrumbs(targetPath, pathModule = path) {
  const parsed = pathModule.parse(targetPath);
  const breadcrumbs = parsed.root ? [{ label: parsed.root, path: parsed.root }] : [];
  const remainder = parsed.root ? targetPath.slice(parsed.root.length) : targetPath;
  const splitRegex = pathModule === path.win32 ? /[\\/]+/ : /\/+/;
  const segments = remainder.split(splitRegex).filter(Boolean);
  let cursor = parsed.root || '';
  for (const segment of segments) {
    cursor = cursor ? pathModule.join(cursor, segment) : segment;
    breadcrumbs.push({ label: segment, path: cursor });
  }
  return breadcrumbs;
}

async function probeReadableDirectory(
  targetPath,
  { accessImpl = access, statImpl = stat, timeoutMs = ROOT_PROBE_TIMEOUT_MS } = {},
) {
  let timer = null;
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
    timer.unref?.();
  });

  const probePromise = (async () => {
    try {
      await accessImpl(targetPath, fsConstants.R_OK);
      const info = await statImpl(targetPath);
      return Boolean(info && typeof info.isDirectory === 'function' && info.isDirectory());
    } catch {
      return false;
    }
  })();

  try {
    return await Promise.race([probePromise, timeoutPromise]);
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }
}

export async function getBrowseRoots({
  platform = process.platform,
  homedir = os.homedir(),
  defaultPicturesDir = getDefaultPicturesDir(),
  oneDriveDir = process.env.OneDrive || '',
  accessImpl = access,
  statImpl = stat,
  timeoutMs = ROOT_PROBE_TIMEOUT_MS,
  refreshRoots = false,
} = {}) {
  const isDefaultCacheTarget =
    platform === process.platform &&
    homedir === os.homedir() &&
    defaultPicturesDir === getDefaultPicturesDir() &&
    oneDriveDir === (process.env.OneDrive || '') &&
    accessImpl === access &&
    statImpl === stat &&
    timeoutMs === ROOT_PROBE_TIMEOUT_MS;

  if (isDefaultCacheTarget && !refreshRoots && cachedBrowseRoots && Date.now() < cachedBrowseRootsExpiresAt) {
    return cachedBrowseRoots;
  }

  const pathModule = platform === 'win32' ? path.win32 : path.posix;
  const normalizeKey = (value) => (platform === 'win32' ? value.toLowerCase() : value);

  const candidateShortcuts = [
    { label: 'Pictures', path: defaultPicturesDir },
    { label: 'Home', path: homedir },
    { label: 'Desktop', path: pathModule.join(homedir, 'Desktop') },
    { label: 'Documents', path: pathModule.join(homedir, 'Documents') },
    { label: 'Downloads', path: pathModule.join(homedir, 'Downloads') },
  ];

  if (platform === 'win32') {
    const resolvedOneDrive = oneDriveDir || pathModule.join(homedir, 'OneDrive');
    candidateShortcuts.push(
      { label: 'OneDrive Pictures', path: pathModule.join(resolvedOneDrive, 'Pictures') },
      { label: 'OneDrive', path: resolvedOneDrive },
    );
  }

  const filteredShortcuts = candidateShortcuts.filter((item) => item.path);

  const shortcutChecks = await Promise.all(
    filteredShortcuts.map(async (item) => {
      const ok = await probeReadableDirectory(item.path, { accessImpl, statImpl, timeoutMs });
      return ok ? item : null;
    }),
  );

  const seenShortcuts = new Set();
  const shortcuts = [];
  for (const item of shortcutChecks) {
    if (!item) {
      continue;
    }
    const key = normalizeKey(item.path);
    if (!seenShortcuts.has(key)) {
      seenShortcuts.add(key);
      shortcuts.push(item);
    }
  }

  let candidateRoots;
  if (platform === 'win32') {
    candidateRoots = [];
    for (let code = 65; code <= 90; code += 1) {
      const drive = `${String.fromCharCode(code)}:\\`;
      candidateRoots.push({ label: drive, path: drive });
    }
  } else {
    candidateRoots = [
      { label: '/', path: '/' },
      { label: '/mnt', path: '/mnt' },
      { label: '/media', path: '/media' },
      { label: '/Volumes', path: '/Volumes' },
    ];
  }

  const rootChecks = await Promise.all(
    candidateRoots.map(async (item) => {
      const ok = await probeReadableDirectory(item.path, { accessImpl, statImpl, timeoutMs });
      return ok ? item : null;
    }),
  );

  const roots = rootChecks.filter(Boolean);
  const result = { roots, shortcuts };
  if (isDefaultCacheTarget) {
    cachedBrowseRoots = result;
    cachedBrowseRootsExpiresAt = Date.now() + ROOTS_CACHE_TTL_MS;
  }
  return result;
}

export async function browseDirectory(
  requestedPath = '',
  {
    showHidden = false,
    includeRoots = true,
    refreshRoots = false,
    platform = process.platform,
    homedir = os.homedir(),
    defaultPicturesDir = getDefaultPicturesDir(),
    oneDriveDir = process.env.OneDrive || '',
    accessImpl = access,
    readdirImpl = readdir,
    statImpl = stat,
    timeoutMs = ROOT_PROBE_TIMEOUT_MS,
  } = {},
) {
  const pathModule = platform === 'win32' ? path.win32 : path.posix;
  const normalizedInput = typeof requestedPath === 'string' ? normalizeRawFolderPath(requestedPath, platform) : '';
  const shouldFetchRoots = includeRoots || !normalizedInput;

  const { roots, shortcuts } = shouldFetchRoots
    ? await getBrowseRoots({
        platform,
        homedir,
        defaultPicturesDir,
        oneDriveDir,
        accessImpl,
        statImpl,
        timeoutMs,
        refreshRoots,
      })
    : { roots: null, shortcuts: null };

  const target =
    normalizedInput || shortcuts?.[0]?.path || roots?.[0]?.path || pathModule.resolve('.');

  let info;
  try {
    info = await statImpl(target);
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw createFsDomainError(404, `Folder not found: ${target}`);
    }
    if (error?.code === 'EACCES' || error?.code === 'EPERM') {
      throw createFsDomainError(403, `Permission denied reading folder: ${target}`);
    }
    throw createFsDomainError(400, `Unable to open folder ${target}: ${error?.message ?? 'unknown error'}`);
  }

  if (!info.isDirectory()) {
    throw createFsDomainError(400, `Path is not a folder: ${target}`);
  }

  let entries;
  try {
    entries = await readdirImpl(target, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'EACCES' || error?.code === 'EPERM') {
      throw createFsDomainError(403, `Permission denied reading folder: ${target}`);
    }
    throw createFsDomainError(400, `Unable to list folder ${target}: ${error?.message ?? 'unknown error'}`);
  }

  const dirs = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    const lowerName = entry.name.toLowerCase();
    if (!showHidden && (entry.name.startsWith('.') || HIDDEN_SYSTEM_DIR_NAMES.has(lowerName))) {
      continue;
    }
    dirs.push({
      name: entry.name,
      path: pathModule.join(target, entry.name),
    });
  }

  dirs.sort((a, b) => DIRECTORY_NAME_COLLATOR.compare(a.name, b.name));

  const totalDirectories = dirs.length;
  const truncated = totalDirectories > MAX_BROWSE_DIRECTORIES;
  const directories = truncated ? dirs.slice(0, MAX_BROWSE_DIRECTORIES) : dirs;
  const parent = pathModule.dirname(target);
  const parentPath = parent !== target ? parent : null;
  const breadcrumbs = buildPathBreadcrumbs(target, pathModule);

  return {
    platform,
    currentPath: target,
    parentPath,
    breadcrumbs,
    roots,
    shortcuts,
    directories,
    totalDirectories,
    truncated,
  };
}
