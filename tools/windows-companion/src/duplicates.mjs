import { createHash } from 'node:crypto';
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

function hasPreferredDescendant(folderKey, compiledPreferred) {
  if (compiledPreferred.length === 0) {
    return false;
  }
  const withSep = folderKey.endsWith(path.sep) ? folderKey : folderKey + path.sep;
  return compiledPreferred.some((pref) => pref.normalized !== folderKey && pref.normalized.startsWith(withSep));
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

function hasSameFolderCopyPair(rawFiles) {
  const byDir = new Map();
  for (const file of rawFiles) {
    const dirKey = getDirKey(file);
    let state = byDir.get(dirKey);
    if (!state) {
      state = { hasClean: false, hasCopy: false };
      byDir.set(dirKey, state);
    }
    if (hasCopyLikeName(file.fileName)) {
      state.hasCopy = true;
    } else {
      state.hasClean = true;
    }
    if (state.hasClean && state.hasCopy) {
      return true;
    }
  }
  return false;
}

export function buildExactDuplicateReport(
  db,
  preferredFolders = [],
  {
    search = '',
    mediaType = 'all',
    onlyWithPreferred = false,
    onlyCrossFolder = false,
    onlySameFolderCopyNames = false,
    limit = 50,
    offset = 0,
  } = {},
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
    const isUnfiltered =
      !normalizedSearch && !onlyWithPreferred && !onlyCrossFolder && !onlySameFolderCopyNames && mediaType === 'all';
    const sqlPage = db.queryExactDuplicatePage('source', {
      mediaType,
      search: normalizedSearch,
      preferredPrefixes: compiledPreferred,
      onlyWithPreferred,
      onlyCrossFolder,
      onlySameFolderCopyNames,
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

    if (onlySameFolderCopyNames && !hasSameFolderCopyPair(rawFiles)) {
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

function withTrailingSep(dirKey) {
  return dirKey.endsWith(path.sep) ? dirKey : dirKey + path.sep;
}

function isDirInsideKey(dirKey, targetKey, targetWithSep) {
  return dirKey === targetKey || dirKey.startsWith(targetWithSep);
}

function collectAncestorFolders(dirPath, rootPath) {
  const rootKey = normalizeComparePath(rootPath);
  const rootWithSep = withTrailingSep(rootKey);
  const chain = [];
  let current = path.resolve(dirPath);
  for (let depth = 0; depth < 64; depth += 1) {
    const currentKey = normalizeComparePath(current);
    if (!isDirInsideKey(currentKey, rootKey, rootWithSep)) {
      break;
    }
    chain.push({ key: currentKey, displayPath: current });
    if (currentKey === rootKey) {
      break;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  if (chain.length === 0) {
    const fallback = path.resolve(dirPath);
    chain.push({ key: normalizeComparePath(fallback), displayPath: fallback });
  }
  return chain;
}

function pushSampleFile(samples, file) {
  const previewable = isBrowserPreviewable(file.path);
  const entry = {
    path: file.path,
    fileName: file.fileName,
    mediaType: file.mediaType,
    size: Number(file.size || 0),
    previewable,
  };
  if (samples.length < 4) {
    samples.push(entry);
    return;
  }
  if (previewable && entry.mediaType === 'image') {
    const replaceIdx = samples.findIndex((item) => !item.previewable || item.mediaType !== 'image');
    if (replaceIdx >= 0) {
      samples[replaceIdx] = entry;
    }
  }
}

export function buildDuplicateFoldersReport(
  db,
  preferredFolders = [],
  {
    includeSubtrees = false,
    onlyRedundant = false,
    search = '',
    pairSearch = '',
    sortBy = 'bytes',
    limit = 50,
    offset = 0,
    pairLimit = 50,
    pairOffset = 0,
  } = {},
) {
  const compiledPreferred = compilePreferredFolders(preferredFolders);
  const files = db.getFilesForFolderAnalysis('source');
  const normalizedSearch = String(search || '').trim().toLowerCase();
  const normalizedPairSearch = String(pairSearch || '').trim().toLowerCase();
  const safeOffset = Math.max(0, Number.isFinite(Number(offset)) ? Math.floor(Number(offset)) : 0);
  const safeLimit = Math.max(0, Number.isFinite(Number(limit)) ? Math.floor(Number(limit)) : 50);
  const safePairOffset = Math.max(0, Number.isFinite(Number(pairOffset)) ? Math.floor(Number(pairOffset)) : 0);
  const safePairLimit = Math.max(0, Number.isFinite(Number(pairLimit)) ? Math.floor(Number(pairLimit)) : 50);

  const hashTotalCounts = new Map();
  const directFolders = new Map();

  for (const file of files) {
    const sha = file.sha256;
    hashTotalCounts.set(sha, (hashTotalCounts.get(sha) ?? 0) + 1);
    const dirKey = getDirKey(file);
    let folder = directFolders.get(dirKey);
    if (!folder) {
      folder = {
        dirKey,
        folderPath: path.dirname(file.path),
        rootPath: file.rootPath,
        totalFiles: 0,
        totalBytes: 0,
      };
      directFolders.set(dirKey, folder);
    }
    folder.totalFiles += 1;
    folder.totalBytes += Number(file.size || 0);
  }

  const hashDirs = new Map();
  const duplicateFiles = [];
  for (const file of files) {
    if ((hashTotalCounts.get(file.sha256) ?? 0) <= 1) {
      continue;
    }
    duplicateFiles.push(file);
    let dirMap = hashDirs.get(file.sha256);
    if (!dirMap) {
      dirMap = new Map();
      hashDirs.set(file.sha256, dirMap);
    }
    const dirKey = getDirKey(file);
    const prev = dirMap.get(dirKey);
    if (prev) {
      prev.count += 1;
    } else {
      dirMap.set(dirKey, { count: 1, size: Number(file.size || 0) });
    }
  }

  const pairMap = new Map();
  for (const dirMap of hashDirs.values()) {
    if (dirMap.size < 2 || dirMap.size > 20) {
      continue;
    }
    const entries = [...dirMap.entries()];
    for (let i = 0; i < entries.length; i += 1) {
      const [dirA, infoA] = entries[i];
      for (let j = i + 1; j < entries.length; j += 1) {
        const [dirB, infoB] = entries[j];
        const ordered = dirA < dirB ? [dirA, infoA, dirB, infoB] : [dirB, infoB, dirA, infoA];
        const pairKey = `${ordered[0]}\0${ordered[2]}`;
        let bucket = pairMap.get(pairKey);
        if (!bucket) {
          bucket = {
            dirA: ordered[0],
            dirB: ordered[2],
            sharedUniqueHashes: 0,
            filesInA: 0,
            filesInB: 0,
            bytesInA: 0,
            bytesInB: 0,
          };
          pairMap.set(pairKey, bucket);
        }
        bucket.sharedUniqueHashes += 1;
        bucket.filesInA += ordered[1].count;
        bucket.filesInB += ordered[3].count;
        bucket.bytesInA += ordered[1].count * ordered[1].size;
        bucket.bytesInB += ordered[3].count * ordered[3].size;
      }
    }
  }

  const allPairs = [];
  for (const bucket of pairMap.values()) {
    const infoA = directFolders.get(bucket.dirA);
    const infoB = directFolders.get(bucket.dirB);
    if (!infoA || !infoB) {
      continue;
    }
    const rankA = getPreferredRankFromKey(bucket.dirA, compiledPreferred);
    const rankB = getPreferredRankFromKey(bucket.dirB, compiledPreferred);
    const shouldSwap =
      rankB < rankA ||
      (rankA === rankB &&
        (infoB.totalFiles > infoA.totalFiles ||
          (infoB.totalFiles === infoA.totalFiles && infoB.folderPath < infoA.folderPath)));

    const folderA = shouldSwap ? infoB : infoA;
    const folderB = shouldSwap ? infoA : infoB;
    const prefRankA = shouldSwap ? rankB : rankA;
    const prefRankB = shouldSwap ? rankA : rankB;
    const filesInA = shouldSwap ? bucket.filesInB : bucket.filesInA;
    const filesInB = shouldSwap ? bucket.filesInA : bucket.filesInB;
    const bytesInA = shouldSwap ? bucket.bytesInB : bucket.bytesInA;
    const bytesInB = shouldSwap ? bucket.bytesInA : bucket.bytesInB;

    allPairs.push({
      folderA: folderA.folderPath,
      folderB: folderB.folderPath,
      folderATotalFiles: folderA.totalFiles,
      folderBTotalFiles: folderB.totalFiles,
      folderAIsPreferred: Number.isFinite(prefRankA),
      folderBIsPreferred: Number.isFinite(prefRankB),
      folderAPreferredRank: Number.isFinite(prefRankA) ? prefRankA + 1 : null,
      folderBPreferredRank: Number.isFinite(prefRankB) ? prefRankB + 1 : null,
      sharedUniqueHashes: bucket.sharedUniqueHashes,
      filesInA,
      filesInB,
      bytesInA,
      bytesInB,
    });
  }

  allPairs.sort(
    (a, b) =>
      Math.max(b.bytesInA, b.bytesInB) - Math.max(a.bytesInA, a.bytesInB) ||
      b.sharedUniqueHashes - a.sharedUniqueHashes ||
      (a.folderA < b.folderA ? -1 : a.folderA > b.folderA ? 1 : a.folderB < b.folderB ? -1 : a.folderB > b.folderB ? 1 : 0),
  );

  const filteredPairs = normalizedPairSearch
    ? allPairs.filter(
        (pair) =>
          pair.folderA.toLowerCase().includes(normalizedPairSearch) ||
          pair.folderB.toLowerCase().includes(normalizedPairSearch),
      )
    : allPairs;

  const folderEntries = new Map();
  const parentSubtree = new Map();

  if (!includeSubtrees) {
    for (const file of duplicateFiles) {
      const dirMap = hashDirs.get(file.sha256);
      if (!dirMap || dirMap.size <= 1) {
        continue;
      }
      const dirKey = getDirKey(file);
      const base = directFolders.get(dirKey);
      let entry = folderEntries.get(dirKey);
      if (!entry) {
        entry = {
          folderKey: dirKey,
          folderPath: base.folderPath,
          totalFiles: base.totalFiles,
          totalBytes: base.totalBytes,
          subfolderCount: 1,
          duplicateFiles: 0,
          duplicateBytes: 0,
          seenHashes: new Set(),
          counterparts: new Map(),
          sampleFiles: [],
        };
        folderEntries.set(dirKey, entry);
      }
      entry.duplicateFiles += 1;
      entry.duplicateBytes += Number(file.size || 0);
      pushSampleFile(entry.sampleFiles, file);
      if (!entry.seenHashes.has(file.sha256)) {
        entry.seenHashes.add(file.sha256);
        if (dirMap.size <= 20) {
          for (const otherDirKey of dirMap.keys()) {
            if (otherDirKey !== dirKey) {
              entry.counterparts.set(otherDirKey, (entry.counterparts.get(otherDirKey) ?? 0) + 1);
            }
          }
        }
      }
    }
  } else {
    const ancestorCache = new Map();
    const subtreeTotals = new Map();
    const childSubtrees = new Map();

    for (const base of directFolders.values()) {
      const chain = collectAncestorFolders(base.folderPath, base.rootPath);
      ancestorCache.set(base.dirKey, chain);
      for (let i = 0; i < chain.length; i += 1) {
        const node = chain[i];
        let agg = subtreeTotals.get(node.key);
        if (!agg) {
          agg = {
            folderKey: node.key,
            folderPath: node.displayPath,
            withSep: withTrailingSep(node.key),
            totalFiles: 0,
            totalBytes: 0,
            subfolderCount: 0,
          };
          subtreeTotals.set(node.key, agg);
        }
        agg.totalFiles += base.totalFiles;
        agg.totalBytes += base.totalBytes;
        agg.subfolderCount += 1;
        if (i + 1 < chain.length) {
          const parentKey = chain[i + 1].key;
          parentSubtree.set(node.key, parentKey);
          let children = childSubtrees.get(parentKey);
          if (!children) {
            children = new Set();
            childSubtrees.set(parentKey, children);
          }
          children.add(node.key);
        }
      }
    }

    for (const file of duplicateFiles) {
      const dirMap = hashDirs.get(file.sha256);
      if (!dirMap || dirMap.size <= 1) {
        continue;
      }
      const dirKey = getDirKey(file);
      const chain = ancestorCache.get(dirKey) || [];
      for (const node of chain) {
        const agg = subtreeTotals.get(node.key);
        let hasExternal = false;
        for (const otherDirKey of dirMap.keys()) {
          if (!isDirInsideKey(otherDirKey, agg.folderKey, agg.withSep)) {
            hasExternal = true;
            break;
          }
        }
        if (!hasExternal) {
          continue;
        }
        let entry = folderEntries.get(agg.folderKey);
        if (!entry) {
          entry = {
            folderKey: agg.folderKey,
            folderPath: agg.folderPath,
            totalFiles: agg.totalFiles,
            totalBytes: agg.totalBytes,
            subfolderCount: agg.subfolderCount,
            duplicateFiles: 0,
            duplicateBytes: 0,
            seenHashes: new Set(),
            counterparts: new Map(),
            sampleFiles: [],
          };
          folderEntries.set(agg.folderKey, entry);
        }
        entry.duplicateFiles += 1;
        entry.duplicateBytes += Number(file.size || 0);
        pushSampleFile(entry.sampleFiles, file);
        if (!entry.seenHashes.has(file.sha256)) {
          entry.seenHashes.add(file.sha256);
          if (dirMap.size <= 20) {
            for (const otherDirKey of dirMap.keys()) {
              if (!isDirInsideKey(otherDirKey, agg.folderKey, agg.withSep)) {
                entry.counterparts.set(otherDirKey, (entry.counterparts.get(otherDirKey) ?? 0) + 1);
              }
            }
          }
        }
      }
    }

    const wrapperKeysToPrune = new Set();
    for (const [parentKey, entry] of folderEntries.entries()) {
      const children = childSubtrees.get(parentKey);
      if (!children || children.size !== 1) {
        continue;
      }
      const [onlyChildKey] = children;
      const childEntry = folderEntries.get(onlyChildKey);
      if (
        childEntry &&
        childEntry.totalFiles === entry.totalFiles &&
        childEntry.duplicateFiles === entry.duplicateFiles
      ) {
        wrapperKeysToPrune.add(parentKey);
      }
    }
    for (const key of wrapperKeysToPrune) {
      folderEntries.delete(key);
    }
  }

  const redundantKeySet = new Set();
  for (const entry of folderEntries.values()) {
    if (entry.totalFiles > 0 && entry.duplicateFiles === entry.totalFiles) {
      redundantKeySet.add(entry.folderKey);
    }
  }

  let totalRedundantFolders = 0;
  let totalFoldersWithDuplicates = 0;
  let totalRedundantBytes = 0;
  const folders = [];

  for (const entry of folderEntries.values()) {
    const uniqueFiles = Math.max(0, entry.totalFiles - entry.duplicateFiles);
    const isFullyRedundant = redundantKeySet.has(entry.folderKey);
    const duplicatePercent =
      entry.totalFiles > 0 ? Math.round((entry.duplicateFiles / entry.totalFiles) * 1000) / 10 : 0;
    const prefRank = getPreferredRankFromKey(entry.folderKey, compiledPreferred);
    const isPreferred = Number.isFinite(prefRank);
    const containsPreferred =
      Boolean(includeSubtrees) && !isPreferred && hasPreferredDescendant(entry.folderKey, compiledPreferred);

    totalFoldersWithDuplicates += 1;
    if (isFullyRedundant) {
      totalRedundantFolders += 1;
      let hasRedundantAncestor = false;
      if (includeSubtrees) {
        let cursor = parentSubtree.get(entry.folderKey);
        while (cursor) {
          if (redundantKeySet.has(cursor)) {
            hasRedundantAncestor = true;
            break;
          }
          cursor = parentSubtree.get(cursor);
        }
      }
      if (!hasRedundantAncestor) {
        totalRedundantBytes += entry.duplicateBytes;
      }
    }

    if (onlyRedundant && !isFullyRedundant) {
      continue;
    }
    if (normalizedSearch && !entry.folderPath.toLowerCase().includes(normalizedSearch)) {
      continue;
    }

    const topCounterpartFolders = [...entry.counterparts.entries()]
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      .slice(0, 3)
      .map(([otherKey, count]) => ({
        folderPath: directFolders.get(otherKey)?.folderPath || otherKey,
        sharedCount: count,
        isPreferred: Number.isFinite(getPreferredRankFromKey(otherKey, compiledPreferred)),
      }));

    folders.push({
      folderPath: entry.folderPath,
      includeSubtrees: Boolean(includeSubtrees),
      subfolderCount: entry.subfolderCount,
      totalFiles: entry.totalFiles,
      totalBytes: entry.totalBytes,
      duplicateFiles: entry.duplicateFiles,
      duplicateBytes: entry.duplicateBytes,
      uniqueFiles,
      duplicatePercent,
      isFullyRedundant,
      isPreferred,
      containsPreferred,
      preferredRank: isPreferred ? prefRank + 1 : null,
      topCounterpartFolders,
      sampleFiles: entry.sampleFiles,
    });
  }

  folders.sort((a, b) => {
    if (sortBy === 'size') {
      return (
        b.duplicateBytes - a.duplicateBytes ||
        b.duplicateFiles - a.duplicateFiles ||
        (a.folderPath < b.folderPath ? -1 : a.folderPath > b.folderPath ? 1 : 0)
      );
    }
    if (sortBy === 'percent') {
      return (
        b.duplicatePercent - a.duplicatePercent ||
        b.duplicateBytes - a.duplicateBytes ||
        b.duplicateFiles - a.duplicateFiles ||
        (a.folderPath < b.folderPath ? -1 : a.folderPath > b.folderPath ? 1 : 0)
      );
    }
    if (sortBy === 'count') {
      return (
        b.duplicateFiles - a.duplicateFiles ||
        b.duplicateBytes - a.duplicateBytes ||
        (a.folderPath < b.folderPath ? -1 : a.folderPath > b.folderPath ? 1 : 0)
      );
    }
    return (
      Number(b.isFullyRedundant) - Number(a.isFullyRedundant) ||
      Number(a.isPreferred || a.containsPreferred) - Number(b.isPreferred || b.containsPreferred) ||
      b.duplicateBytes - a.duplicateBytes ||
      b.duplicateFiles - a.duplicateFiles ||
      (a.folderPath < b.folderPath ? -1 : a.folderPath > b.folderPath ? 1 : 0)
    );
  });

  const pagedFolders = safeLimit === 0 ? [] : folders.slice(safeOffset, safeOffset + safeLimit);
  const pagedPairs =
    safePairLimit === 0 ? [] : filteredPairs.slice(safePairOffset, safePairOffset + safePairLimit);

  return {
    summary: {
      totalFoldersWithDuplicates,
      totalRedundantFolders,
      totalRedundantBytes,
      filteredFolders: folders.length,
      totalPairs: allPairs.length,
      filteredPairs: filteredPairs.length,
      includeSubtrees: Boolean(includeSubtrees),
      offset: safeOffset,
      limit: safeLimit,
      hasMore: safeLimit > 0 && safeOffset + safeLimit < folders.length,
      pairOffset: safePairOffset,
      pairLimit: safePairLimit,
      hasMorePairs: safePairLimit > 0 && safePairOffset + safePairLimit < filteredPairs.length,
    },
    folders: pagedFolders,
    pairs: pagedPairs,
  };
}

function createPlanError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

export function planBulkDuplicateSoftDelete(db, preferredFolders = [], request = {}) {
  const mode = typeof request.mode === 'string' ? request.mode : '';
  const compiledPreferred = compilePreferredFolders(preferredFolders);
  const candidateFiles = [];
  let summaryLabel = '';

  if (mode === 'folder') {
    const rawFolder = typeof request.folderPath === 'string' ? request.folderPath.trim() : '';
    if (!rawFolder) {
      throw createPlanError(400, 'folderPath is required for folder bulk soft-delete');
    }
    const includeSubtrees = Boolean(request.includeSubtrees);
    const targetKey = normalizeComparePath(rawFolder);
    const targetWithSep = withTrailingSep(targetKey);
    const files = db.getFilesForFolderAnalysis('source');
    const externalHashes = new Set();
    const insideFiles = [];

    for (const file of files) {
      const dirKey = getDirKey(file);
      const isInside = includeSubtrees ? isDirInsideKey(dirKey, targetKey, targetWithSep) : dirKey === targetKey;
      if (isInside) {
        insideFiles.push(file);
      } else {
        externalHashes.add(file.sha256);
      }
    }

    for (const file of insideFiles) {
      if (externalHashes.has(file.sha256)) {
        candidateFiles.push(file);
      }
    }
    summaryLabel = includeSubtrees
      ? `Duplicates inside folder tree "${rawFolder}" (copies exist outside)`
      : `Duplicates inside folder "${rawFolder}" (copies exist elsewhere)`;
  } else if (mode === 'folder-pair') {
    const rawKeep = typeof request.keepFolder === 'string' ? request.keepFolder.trim() : '';
    const rawDelete = typeof request.deleteFolder === 'string' ? request.deleteFolder.trim() : '';
    if (!rawKeep || !rawDelete) {
      throw createPlanError(400, 'keepFolder and deleteFolder are required for folder-pair bulk soft-delete');
    }
    const keepKey = normalizeComparePath(rawKeep);
    const deleteKey = normalizeComparePath(rawDelete);
    if (keepKey === deleteKey) {
      throw createPlanError(400, 'keepFolder and deleteFolder must be different folders');
    }
    const files = db.getFilesForFolderAnalysis('source');
    const keepHashes = new Set();
    const deleteDirFiles = [];

    for (const file of files) {
      const dirKey = getDirKey(file);
      if (dirKey === keepKey) {
        keepHashes.add(file.sha256);
      } else if (dirKey === deleteKey) {
        deleteDirFiles.push(file);
      }
    }

    for (const file of deleteDirFiles) {
      if (keepHashes.has(file.sha256)) {
        candidateFiles.push(file);
      }
    }
    summaryLabel = `Keep "${rawKeep}", soft-delete overlapping copies in "${rawDelete}"`;
  } else if (mode === 'all-matching') {
    const search = String(request.search || '').trim().toLowerCase();
    const mediaType = typeof request.mediaType === 'string' ? request.mediaType : 'all';
    const onlyWithPreferred = Boolean(request.onlyWithPreferred);
    const onlyCrossFolder = Boolean(request.onlyCrossFolder);
    const onlySameFolderCopyNames = Boolean(request.onlySameFolderCopyNames);
    const validMediaType = mediaType === 'all' || mediaType === 'image' || mediaType === 'video';

    if (validMediaType && !(onlyWithPreferred && compiledPreferred.length === 0)) {
      let groupedMap;
      const canUseSql = !onlyWithPreferred || compiledPreferred.length <= 100;
      if (canUseSql) {
        const matchingHashes = db.queryMatchingExactDuplicateHashes('source', {
          mediaType,
          search,
          preferredPrefixes: compiledPreferred,
          onlyWithPreferred,
          onlyCrossFolder,
          onlySameFolderCopyNames,
        });
        groupedMap = db.getFilesByScopeAndHashes('source', matchingHashes);
      } else {
        const allGroups = db.getDuplicateGroupsByScope('source');
        groupedMap = new Map();
        for (const [sha256, rawFiles] of allGroups.entries()) {
          if (rawFiles.length < 2) {
            continue;
          }
          if (mediaType !== 'all' && !rawFiles.some((f) => f.mediaType === mediaType)) {
            continue;
          }
          if (
            search &&
            !sha256.startsWith(search) &&
            !rawFiles.some((f) => f.path.toLowerCase().includes(search))
          ) {
            continue;
          }
          if (
            onlyWithPreferred &&
            !rawFiles.some((f) => Number.isFinite(getPreferredRankFromKey(getPathKey(f), compiledPreferred)))
          ) {
            continue;
          }
          if (onlyCrossFolder && !spansMultipleFoldersFast(rawFiles)) {
            continue;
          }
          if (onlySameFolderCopyNames && !hasSameFolderCopyPair(rawFiles)) {
            continue;
          }
          groupedMap.set(sha256, rawFiles);
        }
      }

      for (const rawFiles of groupedMap.values()) {
        if (rawFiles.length < 2) {
          continue;
        }
        if (onlySameFolderCopyNames) {
          const byDir = new Map();
          for (const file of rawFiles) {
            const dirKey = getDirKey(file);
            let list = byDir.get(dirKey);
            if (!list) {
              list = [];
              byDir.set(dirKey, list);
            }
            list.push(file);
          }
          for (const dirFiles of byDir.values()) {
            const hasClean = dirFiles.some((f) => !hasCopyLikeName(f.fileName));
            if (!hasClean) {
              continue;
            }
            for (const f of dirFiles) {
              if (hasCopyLikeName(f.fileName)) {
                candidateFiles.push(f);
              }
            }
          }
        } else if (onlyWithPreferred) {
          const hasPreferred = rawFiles.some((f) =>
            Number.isFinite(getPreferredRankFromKey(getPathKey(f), compiledPreferred)),
          );
          if (!hasPreferred) {
            continue;
          }
          for (const f of rawFiles) {
            if (!Number.isFinite(getPreferredRankFromKey(getPathKey(f), compiledPreferred))) {
              candidateFiles.push(f);
            }
          }
        } else {
          const sorted = [...rawFiles].sort((a, b) => compareKeepPriorityCompiled(a, b, compiledPreferred));
          for (let i = 1; i < sorted.length; i += 1) {
            candidateFiles.push(sorted[i]);
          }
        }
      }
    }

    if (onlySameFolderCopyNames) {
      summaryLabel = 'Same-folder copy-named duplicates (keeping clean-named originals in each folder)';
    } else if (onlyWithPreferred) {
      summaryLabel = 'Non-preferred copies across all matching groups (keeping all preferred copies)';
    } else {
      summaryLabel = 'Suggested extra copies across all matching duplicate groups (keeping best copy per group)';
    }
  } else {
    throw createPlanError(400, "mode must be 'folder', 'folder-pair', or 'all-matching'");
  }

  const touchedHashes = [...new Set(candidateFiles.map((f) => f.sha256))];
  const liveGroups = db.getFilesByScopeAndHashes('source', touchedHashes);
  const remainingByHash = new Map();
  for (const [sha256, rows] of liveGroups.entries()) {
    remainingByHash.set(sha256, rows.length);
  }

  const seenPaths = new Set();
  const safeFiles = [];
  const affectedGroups = new Set();
  const folderBuckets = new Map();
  let totalBytes = 0;
  let preferredFolderFileCount = 0;

  for (const file of candidateFiles) {
    const pathKey = getPathKey(file);
    if (seenPaths.has(pathKey)) {
      continue;
    }
    const remaining = remainingByHash.get(file.sha256) ?? 0;
    if (remaining <= 1) {
      continue;
    }
    seenPaths.add(pathKey);
    remainingByHash.set(file.sha256, remaining - 1);
    safeFiles.push(file);
    affectedGroups.add(file.sha256);

    const size = Number(file.size || 0);
    totalBytes += size;
    const isPreferred = Number.isFinite(getPreferredRankFromKey(pathKey, compiledPreferred));
    if (isPreferred) {
      preferredFolderFileCount += 1;
    }

    const dirKey = getDirKey(file);
    let bucket = folderBuckets.get(dirKey);
    if (!bucket) {
      bucket = {
        folderPath: path.dirname(file.path),
        fileCount: 0,
        bytes: 0,
        isPreferred: Number.isFinite(getPreferredRankFromKey(dirKey, compiledPreferred)),
      };
      folderBuckets.set(dirKey, bucket);
    }
    bucket.fileCount += 1;
    bucket.bytes += size;
  }

  const folderBreakdown = [...folderBuckets.values()]
    .sort((a, b) => b.bytes - a.bytes || b.fileCount - a.fileCount)
    .slice(0, 15);

  const warnings = [];
  if (preferredFolderFileCount > 0) {
    warnings.push(
      `${preferredFolderFileCount.toLocaleString()} targeted file(s) are inside your Preferred Folders — review carefully before approving.`,
    );
  }

  const softDeleteMode = request.softDeleteMode === 'recycle-bin' ? 'recycle-bin' : 'quarantine';
  const paths = safeFiles.map((f) => f.path);
  const expectedSha256ByPath = new Map();
  const planEntries = [];
  for (const file of safeFiles) {
    const resolvedPath = path.resolve(file.path);
    expectedSha256ByPath.set(resolvedPath, file.sha256);
    planEntries.push(`${resolvedPath}\0${file.sha256}`);
  }
  planEntries.sort();

  const planHasher = createHash('sha256');
  planHasher.update(
    JSON.stringify({
      mode,
      softDeleteMode,
      totalBytes,
      preferredFolderFileCount,
      count: planEntries.length,
    }),
  );
  for (const entry of planEntries) {
    planHasher.update('\n');
    planHasher.update(entry);
  }
  const planToken = planHasher.digest('hex');

  return {
    mode,
    summaryLabel,
    fileCount: paths.length,
    groupCount: affectedGroups.size,
    totalBytes,
    paths,
    expectedSha256ByPath,
    planToken,
    folderBreakdown,
    totalAffectedFolders: folderBuckets.size,
    preferredFolderFileCount,
    warnings,
    samplePaths: paths.slice(0, 8),
    keptSafeguard: 'Guaranteed (based on current scan index): at least 1 byte-identical copy of every file remains untouched.',
  };
}
