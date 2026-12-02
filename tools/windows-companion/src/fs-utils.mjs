import { access, lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { isPathInside } from './config.mjs';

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

export async function validateRealFileInsideRoots(targetPath, allowedRoots, { excludedRoots = [] } = {}) {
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

  const realExcluded = await resolveRealRoots(validExcluded);
  if (realExcluded.some((root) => isPathInside(realTarget, root))) {
    return { ok: false, reason: 'excluded', message: 'Path resolves inside an excluded directory' };
  }

  const realAllowed = await resolveRealRoots(validAllowed);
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
