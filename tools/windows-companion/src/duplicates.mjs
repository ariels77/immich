import path from 'node:path';
import { normalizeComparePath } from './config.mjs';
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

function compilePreferredFolders(preferredFolders = []) {
  return preferredFolders.map((folder) => {
    const normalized = normalizeComparePath(folder);
    const withSep = normalized.endsWith(path.sep) ? normalized : normalized + path.sep;
    return {
      raw: folder,
      normalized,
      withSep,
      label: path.basename(folder) || folder,
    };
  });
}

function getPreferredRankFromKey(pathKey, compiledPreferred) {
  for (let index = 0; index < compiledPreferred.length; index += 1) {
    const pref = compiledPreferred[index];
    if (pathKey === pref.normalized || pathKey.startsWith(pref.withSep)) {
      return index;
    }
  }
  return Number.POSITIVE_INFINITY;
}

function getPathKey(file) {
  return typeof file.pathKey === 'string' && file.pathKey.length > 0 ? file.pathKey : normalizeComparePath(file.path);
}

function getDirKey(file) {
  return typeof file.dirKey === 'string' && file.dirKey.length > 0
    ? file.dirKey
    : normalizeComparePath(path.dirname(file.path));
}

function spansMultipleFoldersFast(rawFiles) {
  if (rawFiles.length < 2) {
    return false;
  }
  const firstDir = getDirKey(rawFiles[0]);
  for (let i = 1; i < rawFiles.length; i += 1) {
    if (getDirKey(rawFiles[i]) !== firstDir) {
      return true;
    }
  }
  return false;
}

function compareKeepPriorityCompiled(a, b, compiledPreferred) {
  const rankA = getPreferredRankFromKey(getPathKey(a), compiledPreferred);
  const rankB = getPreferredRankFromKey(getPathKey(b), compiledPreferred);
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

export function compareKeepPriority(a, b, preferredFolders) {
  return compareKeepPriorityCompiled(a, b, compilePreferredFolders(preferredFolders));
}

function buildKeepReasonFromRank(file, rank, compiledPreferred) {
  if (Number.isFinite(rank)) {
    return `Preferred folder (#${rank + 1}: ${compiledPreferred[rank].label})`;
  }
  if (!hasCopyLikeName(file.fileName)) {
    return 'Clean filename & earliest/shortest path';
  }
  return 'Earliest/shortest path';
}

function enrichDuplicateGroup(sha256, rawFiles, compiledPreferred) {
  const sorted = [...rawFiles].sort((a, b) => compareKeepPriorityCompiled(a, b, compiledPreferred));
  const keeper = sorted[0];
  const keeperRank = getPreferredRankFromKey(getPathKey(keeper), compiledPreferred);
  const hasPreferred = Number.isFinite(keeperRank);
  const fileSize = Number(keeper.size);
  const reclaimableBytes = fileSize * (sorted.length - 1);
  const spansMultipleFolders = spansMultipleFoldersFast(sorted);
  const distinctTypes = new Set(sorted.map((file) => file.mediaType));
  const groupMediaType = distinctTypes.size > 1 ? 'mixed' : keeper.mediaType;

  const files = sorted.map((file, idx) => {
    const preferredRank = idx === 0 ? keeperRank : getPreferredRankFromKey(getPathKey(file), compiledPreferred);
    const { pathKey: _pathKey, dirKey: _dirKey, ...publicFile } = file;
    return {
      ...publicFile,
      size: Number(file.size),
      mtimeMs: Number(file.mtimeMs),
      birthtimeMs: Number(file.birthtimeMs),
      isPreferred: Number.isFinite(preferredRank),
      preferredRank: Number.isFinite(preferredRank) ? preferredRank + 1 : null,
      hasCopyName: hasCopyLikeName(file.fileName),
      isSuggestedKeep: idx === 0,
      keepReason: idx === 0 ? buildKeepReasonFromRank(file, preferredRank, compiledPreferred) : null,
      previewable: isBrowserPreviewable(file.path),
    };
  });

  return {
    sha256,
    mediaType: groupMediaType,
    fileSize,
    count: files.length,
    reclaimableBytes,
    hasPreferred,
    spansMultipleFolders,
    suggestedKeepPath: keeper.path,
    files,
  };
}

export function buildExactDuplicateReport(
  db,
  preferredFolders = [],
  { search = '', mediaType = 'all', onlyWithPreferred = false, onlyCrossFolder = false, limit = 50, offset = 0 } = {},
) {
  const normalizedSearch = String(search || '').trim().toLowerCase();
  const safeOffset = Math.max(0, Number.isFinite(Number(offset)) ? Math.floor(Number(offset)) : 0);
  const safeLimit = Math.max(0, Number.isFinite(Number(limit)) ? Math.floor(Number(limit)) : 50);
  const compiledPreferred = compilePreferredFolders(preferredFolders);
  const validMediaType = mediaType === 'all' || mediaType === 'image' || mediaType === 'video';

  if (!validMediaType || (onlyWithPreferred && compiledPreferred.length === 0)) {
    const totalSummary = db.getExactDuplicateSummary('source');
    return {
      summary: {
        totalGroups: totalSummary.totalGroups,
        filteredGroups: 0,
        totalExtraCopies: totalSummary.totalExtraCopies,
        totalReclaimableBytes: totalSummary.totalReclaimableBytes,
        filteredExtraCopies: 0,
        filteredReclaimableBytes: 0,
        offset: safeOffset,
        limit: safeLimit,
        hasMore: false,
      },
      groups: [],
    };
  }

  const canUseFastSqlPath = !onlyWithPreferred || compiledPreferred.length <= 100;

  if (canUseFastSqlPath) {
    const isUnfiltered = !normalizedSearch && !onlyWithPreferred && !onlyCrossFolder && mediaType === 'all';
    const sqlPage = db.queryExactDuplicatePage('source', {
      mediaType,
      search: normalizedSearch,
      preferredPrefixes: compiledPreferred,
      onlyWithPreferred,
      onlyCrossFolder,
      limit: safeLimit,
      offset: safeOffset,
    });
    const totalSummary = isUnfiltered
      ? {
          totalGroups: sqlPage.filteredGroups,
          totalExtraCopies: sqlPage.filteredExtraCopies,
          totalReclaimableBytes: sqlPage.filteredReclaimableBytes,
        }
      : db.getExactDuplicateSummary('source');

    const groupedMap = db.getFilesByScopeAndHashes('source', sqlPage.pageHashes);
    const groups = [];
    for (const sha256 of sqlPage.pageHashes) {
      const rawFiles = groupedMap.get(sha256);
      if (rawFiles && rawFiles.length >= 2) {
        groups.push(enrichDuplicateGroup(sha256, rawFiles, compiledPreferred));
      }
    }

    return {
      summary: {
        totalGroups: totalSummary.totalGroups,
        filteredGroups: sqlPage.filteredGroups,
        totalExtraCopies: totalSummary.totalExtraCopies,
        totalReclaimableBytes: totalSummary.totalReclaimableBytes,
        filteredExtraCopies: sqlPage.filteredExtraCopies,
        filteredReclaimableBytes: sqlPage.filteredReclaimableBytes,
        offset: safeOffset,
        limit: safeLimit,
        hasMore: safeLimit > 0 && safeOffset + safeLimit < sqlPage.filteredGroups,
      },
      groups,
    };
  }

  const groupedMap = db.getDuplicateGroupsByScope('source');
  const matched = [];
  let totalGroups = 0;
  let totalExtraCopies = 0;
  let totalReclaimableBytes = 0;
  let filteredExtraCopies = 0;
  let filteredReclaimableBytes = 0;

  for (const [sha256, rawFiles] of groupedMap.entries()) {
    if (rawFiles.length < 2) {
      continue;
    }

    const fileSize = Number(rawFiles[0].size);
    const count = rawFiles.length;
    const extraCopies = count - 1;
    const reclaimableBytes = fileSize * extraCopies;
    totalGroups += 1;
    totalExtraCopies += extraCopies;
    totalReclaimableBytes += reclaimableBytes;

    if (mediaType !== 'all' && !rawFiles.some((file) => file.mediaType === mediaType)) {
      continue;
    }

    if (
      normalizedSearch &&
      !sha256.startsWith(normalizedSearch) &&
      !rawFiles.some((file) => file.path.toLowerCase().includes(normalizedSearch))
    ) {
      continue;
    }

    if (
      onlyWithPreferred &&
      !rawFiles.some((file) => Number.isFinite(getPreferredRankFromKey(getPathKey(file), compiledPreferred)))
    ) {
      continue;
    }

    if (onlyCrossFolder && !spansMultipleFoldersFast(rawFiles)) {
      continue;
    }

    filteredExtraCopies += extraCopies;
    filteredReclaimableBytes += reclaimableBytes;
    matched.push({ sha256, rawFiles, count, reclaimableBytes });
  }

  matched.sort(
    (a, b) =>
      b.reclaimableBytes - a.reclaimableBytes ||
      b.count - a.count ||
      (a.sha256 < b.sha256 ? -1 : a.sha256 > b.sha256 ? 1 : 0),
  );
  const pageItems = safeLimit === 0 ? [] : matched.slice(safeOffset, safeOffset + safeLimit);
  const sliced = pageItems.map((item) => enrichDuplicateGroup(item.sha256, item.rawFiles, compiledPreferred));

  return {
    summary: {
      totalGroups,
      filteredGroups: matched.length,
      totalExtraCopies,
      totalReclaimableBytes,
      filteredExtraCopies,
      filteredReclaimableBytes,
      offset: safeOffset,
      limit: safeLimit,
      hasMore: safeLimit > 0 && safeOffset + safeLimit < matched.length,
    },
    groups: sliced,
  };
}
