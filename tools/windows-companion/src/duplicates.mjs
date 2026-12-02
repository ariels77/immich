import path from 'node:path';
import { isPathInside, normalizeComparePath } from './config.mjs';
import { isBrowserPreviewable } from './media.mjs';

const COPY_NAME_PATTERNS = [
  /\s*\(\d+\)\.[^.]+$/i,
  /\s*-\s*copy(?:\s*\(\d+\))?\.[^.]+$/i,
  /[_\-\s]copy(?:\d+)?\.[^.]+$/i,
  /^copy\s+of\s+/i,
  /\s*\[\d+\]\.[^.]+$/i,
];

export function hasCopyLikeName(fileName) {
  return COPY_NAME_PATTERNS.some((pattern) => pattern.test(fileName));
}

export function getPreferredRank(filePath, preferredFolders) {
  for (let index = 0; index < preferredFolders.length; index += 1) {
    if (isPathInside(filePath, preferredFolders[index])) {
      return index;
    }
  }
  return Number.POSITIVE_INFINITY;
}

export function compareKeepPriority(a, b, preferredFolders) {
  const rankA = getPreferredRank(a.path, preferredFolders);
  const rankB = getPreferredRank(b.path, preferredFolders);
  if (rankA !== rankB) {
    return rankA - rankB;
  }

  const copyA = hasCopyLikeName(a.fileName) ? 1 : 0;
  const copyB = hasCopyLikeName(b.fileName) ? 1 : 0;
  if (copyA !== copyB) {
    return copyA - copyB;
  }

  const depthA = a.path.split(/[\\/]/).length;
  const depthB = b.path.split(/[\\/]/).length;
  if (depthA !== depthB) {
    return depthA - depthB;
  }

  if (a.mtimeMs !== b.mtimeMs) {
    return a.mtimeMs - b.mtimeMs;
  }

  if (a.path.length !== b.path.length) {
    return a.path.length - b.path.length;
  }

  return a.path.localeCompare(b.path);
}

function buildKeepReason(file, preferredFolders) {
  const rank = getPreferredRank(file.path, preferredFolders);
  if (Number.isFinite(rank)) {
    return `Preferred folder (#${rank + 1}: ${path.basename(preferredFolders[rank]) || preferredFolders[rank]})`;
  }
  if (!hasCopyLikeName(file.fileName)) {
    return 'Clean filename & earliest/shortest path';
  }
  return 'Earliest/shortest path';
}

export function buildExactDuplicateReport(
  db,
  preferredFolders = [],
  { search = '', mediaType = 'all', onlyWithPreferred = false, onlyCrossFolder = false, limit = 200, offset = 0 } = {},
) {
  const groupedMap = db.getDuplicateGroupsByScope('source');
  const normalizedSearch = search.trim().toLowerCase();

  let totalGroupCount = 0;
  let totalDuplicateFiles = 0;
  let totalReclaimableBytes = 0;
  const groups = [];

  for (const [sha256, rawFiles] of groupedMap.entries()) {
    if (rawFiles.length < 2) {
      continue;
    }

    const sorted = [...rawFiles].sort((a, b) => compareKeepPriority(a, b, preferredFolders));
    const keeper = sorted[0];
    const distinctDirs = new Set(sorted.map((item) => normalizeComparePath(path.dirname(item.path))));
    const hasPreferred = Number.isFinite(getPreferredRank(keeper.path, preferredFolders));
    const fileSize = Number(keeper.size);
    const reclaimableBytes = fileSize * (sorted.length - 1);

    totalGroupCount += 1;
    totalDuplicateFiles += sorted.length - 1;
    totalReclaimableBytes += reclaimableBytes;

    if (mediaType !== 'all' && keeper.mediaType !== mediaType) {
      continue;
    }
    if (onlyWithPreferred && !hasPreferred) {
      continue;
    }
    if (onlyCrossFolder && distinctDirs.size < 2) {
      continue;
    }
    if (
      normalizedSearch &&
      !sorted.some(
        (file) =>
          file.path.toLowerCase().includes(normalizedSearch) ||
          file.fileName.toLowerCase().includes(normalizedSearch) ||
          sha256.startsWith(normalizedSearch),
      )
    ) {
      continue;
    }

    const files = sorted.map((file, idx) => {
      const preferredRank = getPreferredRank(file.path, preferredFolders);
      return {
        ...file,
        size: Number(file.size),
        mtimeMs: Number(file.mtimeMs),
        birthtimeMs: Number(file.birthtimeMs),
        isPreferred: Number.isFinite(preferredRank),
        preferredRank: Number.isFinite(preferredRank) ? preferredRank + 1 : null,
        hasCopyName: hasCopyLikeName(file.fileName),
        isSuggestedKeep: idx === 0,
        keepReason: idx === 0 ? buildKeepReason(file, preferredFolders) : null,
        previewable: isBrowserPreviewable(file.path),
      };
    });

    groups.push({
      sha256,
      mediaType: keeper.mediaType,
      fileSize,
      count: files.length,
      reclaimableBytes,
      hasPreferred,
      spansMultipleFolders: distinctDirs.size > 1,
      suggestedKeepPath: keeper.path,
      files,
    });
  }

  groups.sort((a, b) => b.reclaimableBytes - a.reclaimableBytes || b.count - a.count);
  const filteredExtraCopies = groups.reduce((sum, g) => sum + (g.count - 1), 0);
  const filteredReclaimableBytes = groups.reduce((sum, g) => sum + g.reclaimableBytes, 0);
  const safeOffset = Math.max(0, Number.isFinite(Number(offset)) ? Number(offset) : 0);
  const safeLimit = Math.max(0, Number.isFinite(Number(limit)) ? Number(limit) : 200);
  const sliced = safeLimit === 0 ? [] : groups.slice(safeOffset, safeOffset + safeLimit);

  return {
    summary: {
      totalGroups: totalGroupCount,
      filteredGroups: groups.length,
      totalExtraCopies: totalDuplicateFiles,
      totalReclaimableBytes,
      filteredExtraCopies,
      filteredReclaimableBytes,
      offset: safeOffset,
      limit: safeLimit,
      hasMore: safeLimit > 0 && safeOffset + safeLimit < groups.length,
    },
    groups: sliced,
  };
}
