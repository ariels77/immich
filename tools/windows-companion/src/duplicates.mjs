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

function keyOrAncestorInSet(dirKey, keySet) {
  if (keySet.size === 0) {
    return false;
  }
  if (keySet.has(dirKey)) {
    return true;
  }
  let index = dirKey.indexOf(path.sep);
  while (index !== -1) {
    if (keySet.has(dirKey.slice(0, index)) || keySet.has(dirKey.slice(0, index + 1))) {
      return true;
    }
    index = dirKey.indexOf(path.sep, index + 1);
  }
  return false;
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
          hashStats: new Map(),
          counterparts: new Map(),
          sampleFiles: [],
        };
        folderEntries.set(dirKey, entry);
      }
      const fileSize = Number(file.size || 0);
      entry.duplicateFiles += 1;
      entry.duplicateBytes += fileSize;
      const prevHashStat = entry.hashStats.get(file.sha256);
      if (prevHashStat) {
        prevHashStat.count += 1;
        prevHashStat.bytes += fileSize;
      } else {
        entry.hashStats.set(file.sha256, { count: 1, bytes: fileSize });
      }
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
      const fileSize = Number(file.size || 0);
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
            hashStats: new Map(),
            counterparts: new Map(),
            sampleFiles: [],
          };
          folderEntries.set(agg.folderKey, entry);
        }
        entry.duplicateFiles += 1;
        entry.duplicateBytes += fileSize;
        const prevHashStat = entry.hashStats.get(file.sha256);
        if (prevHashStat) {
          prevHashStat.count += 1;
          prevHashStat.bytes += fileSize;
        } else {
          entry.hashStats.set(file.sha256, { count: 1, bytes: fileSize });
        }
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
  const allFolderMetaByKey = new Map();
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

    const topCounterpartFolders = [...entry.counterparts.entries()]
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      .slice(0, 3)
      .map(([otherKey, count]) => ({
        folderPath: directFolders.get(otherKey)?.folderPath || otherKey,
        sharedCount: count,
        isPreferred: Number.isFinite(getPreferredRankFromKey(otherKey, compiledPreferred)),
      }));

    const folderMeta = {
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
    };
    allFolderMetaByKey.set(entry.folderKey, folderMeta);

    if (onlyRedundant && !isFullyRedundant) {
      continue;
    }
    if (normalizedSearch && !entry.folderPath.toLowerCase().includes(normalizedSearch)) {
      continue;
    }

    folders.push(folderMeta);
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

  const folderSetsResult = buildFolderSets({
    folderEntries,
    allFolderMetaByKey,
    redundantKeySet,
    parentSubtree,
    includeSubtrees: Boolean(includeSubtrees),
    sortBy,
    onlyRedundant: Boolean(onlyRedundant),
    normalizedSearch,
  });

  const pagedFolders = safeLimit === 0 ? [] : folders.slice(safeOffset, safeOffset + safeLimit);
  const pagedFolderSets =
    safeLimit === 0 ? [] : folderSetsResult.filteredSets.slice(safeOffset, safeOffset + safeLimit);
  const pagedPairs =
    safePairLimit === 0 ? [] : filteredPairs.slice(safePairOffset, safePairOffset + safePairLimit);

  return {
    summary: {
      totalFoldersWithDuplicates,
      totalRedundantFolders,
      totalRedundantBytes,
      filteredFolders: folders.length,
      totalFolderSets: folderSetsResult.totalFolderSets,
      filteredFolderSets: folderSetsResult.filteredSets.length,
      competingSetCount: folderSetsResult.competingSetCount,
      totalPairs: allPairs.length,
      filteredPairs: filteredPairs.length,
      includeSubtrees: Boolean(includeSubtrees),
      offset: safeOffset,
      limit: safeLimit,
      hasMore: safeLimit > 0 && safeOffset + safeLimit < folders.length,
      hasMoreSets: safeLimit > 0 && safeOffset + safeLimit < folderSetsResult.filteredSets.length,
      pairOffset: safePairOffset,
      pairLimit: safePairLimit,
      hasMorePairs: safePairLimit > 0 && safePairOffset + safePairLimit < filteredPairs.length,
    },
    folders: pagedFolders,
    folderSets: pagedFolderSets,
    pairs: pagedPairs,
  };
}

function getEffectiveFolderHashCount(entry) {
  return Math.max(1, entry.seenHashes.size + Math.max(0, entry.totalFiles - entry.duplicateFiles));
}

function compareFolderKeepPriority(a, b) {
  const rankA = a.isPreferred ? a.preferredRank : a.containsPreferred ? 100_000 : Number.POSITIVE_INFINITY;
  const rankB = b.isPreferred ? b.preferredRank : b.containsPreferred ? 100_000 : Number.POSITIVE_INFINITY;
  if (rankA !== rankB) {
    return rankA - rankB;
  }
  if (b.uniqueFiles !== a.uniqueFiles) {
    return b.uniqueFiles - a.uniqueFiles;
  }
  if (b.totalFiles !== a.totalFiles) {
    return b.totalFiles - a.totalFiles;
  }
  if (a.folderPath.length !== b.folderPath.length) {
    return a.folderPath.length - b.folderPath.length;
  }
  return a.folderPath < b.folderPath ? -1 : a.folderPath > b.folderPath ? 1 : 0;
}

function makeFolderSetId(kind, includeSubtrees, folderKeys) {
  const hash = createHash('sha256');
  hash.update(`${kind}\0${includeSubtrees ? '1' : '0'}\0`);
  for (const key of [...folderKeys].sort()) {
    hash.update(key);
    hash.update('\n');
  }
  return `fset_${hash.digest('hex').slice(0, 16)}`;
}

function buildFolderSets({
  folderEntries,
  allFolderMetaByKey,
  redundantKeySet,
  parentSubtree,
  includeSubtrees,
  sortBy,
  onlyRedundant,
  normalizedSearch,
}) {
  const MAX_SET_FOLDERS = 8;
  const keys = [...folderEntries.keys()];
  if (keys.length === 0) {
    return { totalFolderSets: 0, competingSetCount: 0, filteredSets: [] };
  }

  const withSepByKey = new Map();
  if (includeSubtrees) {
    for (const key of keys) {
      withSepByKey.set(key, withTrailingSep(key));
    }
  }

  const isAncestorOrDescendant = (keyA, keyB) => {
    if (!includeSubtrees) {
      return false;
    }
    return isDirInsideKey(keyA, keyB, withSepByKey.get(keyB)) || isDirInsideKey(keyB, keyA, withSepByKey.get(keyA));
  };

  const hashToFolderKeys = new Map();
  for (const [folderKey, entry] of folderEntries.entries()) {
    for (const sha of entry.seenHashes) {
      let list = hashToFolderKeys.get(sha);
      if (!list) {
        list = [];
        hashToFolderKeys.set(sha, list);
      }
      list.push(folderKey);
    }
  }

  const edgeMap = new Map();
  const neighborsByKey = new Map();
  const addNeighbor = (from, to, edge) => {
    let map = neighborsByKey.get(from);
    if (!map) {
      map = new Map();
      neighborsByKey.set(from, map);
    }
    map.set(to, edge);
  };

  for (const [sha, folderKeys] of hashToFolderKeys.entries()) {
    if (folderKeys.length < 2 || folderKeys.length > 20) {
      continue;
    }
    for (let i = 0; i < folderKeys.length; i += 1) {
      const kA = folderKeys[i];
      for (let j = i + 1; j < folderKeys.length; j += 1) {
        const kB = folderKeys[j];
        if (isAncestorOrDescendant(kA, kB)) {
          continue;
        }
        const first = kA < kB ? kA : kB;
        const second = kA < kB ? kB : kA;
        const pairKey = `${first}\0${second}`;
        let edge = edgeMap.get(pairKey);
        if (!edge) {
          edge = { keyA: first, keyB: second, sharedHashes: 0, sharedBytes: 0 };
          edgeMap.set(pairKey, edge);
          addNeighbor(first, second, edge);
          addNeighbor(second, first, edge);
        }
        const statA = folderEntries.get(first).hashStats.get(sha);
        const statB = folderEntries.get(second).hashStats.get(sha);
        const unitBytes = Math.max(Number(statA?.bytes || 0), Number(statB?.bytes || 0));
        edge.sharedHashes += 1;
        edge.sharedBytes += unitBytes;
      }
    }
  }

  const preferredKeys = keys.filter((key) => {
    const meta = allFolderMetaByKey.get(key);
    return Boolean(meta && (meta.isPreferred || meta.containsPreferred));
  });

  const isShadowedByPreferred = (keyA, keyB, sharedHashes) => {
    if (preferredKeys.length === 0) {
      return false;
    }
    const metaA = allFolderMetaByKey.get(keyA);
    const metaB = allFolderMetaByKey.get(keyB);
    if (metaA.isPreferred || metaA.containsPreferred || metaB.isPreferred || metaB.containsPreferred) {
      return false;
    }
    const neighA = neighborsByKey.get(keyA);
    const neighB = neighborsByKey.get(keyB);
    if (!neighA || !neighB) {
      return false;
    }
    for (const prefKey of preferredKeys) {
      const edgePA = neighA.get(prefKey);
      const edgePB = neighB.get(prefKey);
      if (edgePA && edgePB && edgePA.sharedHashes >= sharedHashes && edgePB.sharedHashes >= sharedHashes) {
        return true;
      }
    }
    return false;
  };

  const parent = new Map();
  const membersByRoot = new Map();
  for (const key of keys) {
    parent.set(key, key);
    membersByRoot.set(key, [key]);
  }
  const findRoot = (key) => {
    let cur = key;
    while (parent.get(cur) !== cur) {
      cur = parent.get(cur);
    }
    let node = key;
    while (node !== cur) {
      const next = parent.get(node);
      parent.set(node, cur);
      node = next;
    }
    return cur;
  };
  const tryUnion = (keyA, keyB) => {
    const rootA = findRoot(keyA);
    const rootB = findRoot(keyB);
    if (rootA === rootB) {
      return true;
    }
    const membersA = membersByRoot.get(rootA);
    const membersB = membersByRoot.get(rootB);
    if (membersA.length + membersB.length > MAX_SET_FOLDERS) {
      return false;
    }
    if (includeSubtrees) {
      for (const mA of membersA) {
        for (const mB of membersB) {
          if (isAncestorOrDescendant(mA, mB)) {
            return false;
          }
        }
      }
    }
    parent.set(rootB, rootA);
    membersByRoot.set(rootA, [...membersA, ...membersB]);
    membersByRoot.delete(rootB);
    return true;
  };

  const bidirectionalEdges = [];
  for (const edge of edgeMap.values()) {
    const entryA = folderEntries.get(edge.keyA);
    const entryB = folderEntries.get(edge.keyB);
    const effA = getEffectiveFolderHashCount(entryA);
    const effB = getEffectiveFolderHashCount(entryB);
    if (edge.sharedHashes / effA >= 0.5 && edge.sharedHashes / effB >= 0.5) {
      if (!isShadowedByPreferred(edge.keyA, edge.keyB, edge.sharedHashes)) {
        const unionSize = Math.max(1, effA + effB - edge.sharedHashes);
        bidirectionalEdges.push({
          ...edge,
          jaccard: edge.sharedHashes / unionSize,
        });
      }
    }
  }

  bidirectionalEdges.sort(
    (a, b) =>
      b.sharedBytes - a.sharedBytes ||
      b.jaccard - a.jaccard ||
      b.sharedHashes - a.sharedHashes ||
      (a.keyA < b.keyA ? -1 : a.keyA > b.keyA ? 1 : a.keyB < b.keyB ? -1 : a.keyB > b.keyB ? 1 : 0),
  );

  for (const edge of bidirectionalEdges) {
    tryUnion(edge.keyA, edge.keyB);
  }

  const unclaimedKeys = keys.filter((key) => membersByRoot.get(findRoot(key)).length === 1);
  const unclaimedSet = new Set(unclaimedKeys);
  const hubSubsetCounts = new Map();
  for (const xKey of unclaimedKeys) {
    const entryX = folderEntries.get(xKey);
    const xDupHashes = Math.max(1, entryX.seenHashes.size);
    const neighbors = neighborsByKey.get(xKey);
    if (!neighbors) {
      continue;
    }
    for (const [hKey, edge] of neighbors.entries()) {
      if (!unclaimedSet.has(hKey)) {
        continue;
      }
      const entryH = folderEntries.get(hKey);
      const effH = getEffectiveFolderHashCount(entryH);
      if (edge.sharedHashes / xDupHashes >= 0.5 && edge.sharedHashes / effH < 0.5) {
        hubSubsetCounts.set(hKey, (hubSubsetCounts.get(hKey) ?? 0) + 1);
      }
    }
  }
  const scatteredHubKeys = new Set();
  for (const [hKey, count] of hubSubsetCounts.entries()) {
    if (count >= 3) {
      scatteredHubKeys.add(hKey);
    }
  }

  const orderedUnclaimed = [...unclaimedKeys].sort(
    (a, b) =>
      folderEntries.get(b).duplicateBytes - folderEntries.get(a).duplicateBytes || (a < b ? -1 : a > b ? 1 : 0),
  );
  for (const xKey of orderedUnclaimed) {
    if (scatteredHubKeys.has(xKey) || membersByRoot.get(findRoot(xKey)).length > 1) {
      continue;
    }
    const entryX = folderEntries.get(xKey);
    const xDupHashes = Math.max(1, entryX.seenHashes.size);
    const neighbors = neighborsByKey.get(xKey);
    if (!neighbors) {
      continue;
    }
    let bestCandidate = null;
    for (const [yKey, edge] of neighbors.entries()) {
      if (!unclaimedSet.has(yKey) || scatteredHubKeys.has(yKey)) {
        continue;
      }
      if (membersByRoot.get(findRoot(yKey)).length >= MAX_SET_FOLDERS) {
        continue;
      }
      if (edge.sharedHashes / xDupHashes < 0.5) {
        continue;
      }
      if (isShadowedByPreferred(xKey, yKey, edge.sharedHashes)) {
        continue;
      }
      const metaY = allFolderMetaByKey.get(yKey);
      const candidate = {
        key: yKey,
        prefScore: metaY.isPreferred ? 2 : metaY.containsPreferred ? 1 : 0,
        sharedBytes: edge.sharedBytes,
        sharedHashes: edge.sharedHashes,
        totalFiles: metaY.totalFiles,
      };
      if (
        !bestCandidate ||
        candidate.prefScore > bestCandidate.prefScore ||
        (candidate.prefScore === bestCandidate.prefScore && candidate.sharedBytes > bestCandidate.sharedBytes) ||
        (candidate.prefScore === bestCandidate.prefScore &&
          candidate.sharedBytes === bestCandidate.sharedBytes &&
          candidate.sharedHashes > bestCandidate.sharedHashes) ||
        (candidate.prefScore === bestCandidate.prefScore &&
          candidate.sharedBytes === bestCandidate.sharedBytes &&
          candidate.sharedHashes === bestCandidate.sharedHashes &&
          candidate.totalFiles > bestCandidate.totalFiles)
      ) {
        bestCandidate = candidate;
      }
    }
    if (bestCandidate) {
      tryUnion(xKey, bestCandidate.key);
    }
  }

  const competingRootByKey = new Map();
  for (const [rootKey, memberKeys] of membersByRoot.entries()) {
    if (memberKeys.length >= 2) {
      for (const mk of memberKeys) {
        competingRootByKey.set(mk, rootKey);
      }
    }
  }

  const suppressedRoots = new Set();
  if (includeSubtrees) {
    for (const [rootKey, memberKeys] of membersByRoot.entries()) {
      if (memberKeys.length < 2) {
        continue;
      }
      let commonParentRoot = null;
      let allSubsumed = true;
      for (const mk of memberKeys) {
        let cursor = parentSubtree.get(mk);
        let foundParentRoot = null;
        while (cursor) {
          if (redundantKeySet.has(cursor) && competingRootByKey.has(cursor)) {
            const pRoot = competingRootByKey.get(cursor);
            if (pRoot !== rootKey) {
              foundParentRoot = pRoot;
              break;
            }
          }
          cursor = parentSubtree.get(cursor);
        }
        if (!foundParentRoot) {
          allSubsumed = false;
          break;
        }
        if (commonParentRoot === null) {
          commonParentRoot = foundParentRoot;
        } else if (commonParentRoot !== foundParentRoot) {
          allSubsumed = false;
          break;
        }
      }
      if (allSubsumed && commonParentRoot !== null) {
        suppressedRoots.add(rootKey);
      }
    }
  }

  const allSets = [];
  let competingSetCount = 0;

  for (const [rootKey, memberKeys] of membersByRoot.entries()) {
    if (suppressedRoots.has(rootKey)) {
      continue;
    }

    if (memberKeys.length >= 2) {
      competingSetCount += 1;
      const hashPresenceCount = new Map();
      for (const mk of memberKeys) {
        const entry = folderEntries.get(mk);
        for (const sha of entry.seenHashes) {
          hashPresenceCount.set(sha, (hashPresenceCount.get(sha) ?? 0) + 1);
        }
      }
      let sharedUniqueHashes = 0;
      for (const count of hashPresenceCount.values()) {
        if (count >= 2) {
          sharedUniqueHashes += 1;
        }
      }

      const memberItems = memberKeys
        .map((mk) => {
          const entry = folderEntries.get(mk);
          const meta = allFolderMetaByKey.get(mk);
          let sharedInSetFiles = 0;
          let sharedInSetBytes = 0;
          for (const [sha, stat] of entry.hashStats.entries()) {
            if ((hashPresenceCount.get(sha) ?? 0) >= 2) {
              sharedInSetFiles += stat.count;
              sharedInSetBytes += stat.bytes;
            }
          }
          return {
            ...meta,
            sharedInSetFiles,
            sharedInSetBytes,
          };
        })
        .sort(compareFolderKeepPriority);

      const defaultKeepFolders = [];
      const defaultDeleteFolders = [];
      for (let i = 0; i < memberItems.length; i += 1) {
        const item = memberItems[i];
        if (i === 0 || item.isPreferred || item.containsPreferred) {
          defaultKeepFolders.push(item.folderPath);
        } else {
          defaultDeleteFolders.push(item.folderPath);
        }
      }

      const keepKeySet = new Set(defaultKeepFolders.map((fp) => normalizeComparePath(fp)));
      const keptHashes = new Set();
      for (const mk of memberKeys) {
        if (keepKeySet.has(mk)) {
          for (const sha of folderEntries.get(mk).seenHashes) {
            keptHashes.add(sha);
          }
        }
      }

      let reclaimableFiles = 0;
      let reclaimableBytes = 0;
      for (const item of memberItems) {
        if (!keepKeySet.has(normalizeComparePath(item.folderPath))) {
          const entry = folderEntries.get(normalizeComparePath(item.folderPath));
          for (const [sha, stat] of entry.hashStats.entries()) {
            if (keptHashes.has(sha)) {
              reclaimableFiles += stat.count;
              reclaimableBytes += stat.bytes;
            }
          }
        }
      }
      if (defaultDeleteFolders.length === 0) {
        for (let i = 1; i < memberItems.length; i += 1) {
          if (memberItems[i].sharedInSetBytes > reclaimableBytes) {
            reclaimableBytes = memberItems[i].sharedInSetBytes;
            reclaimableFiles = memberItems[i].sharedInSetFiles;
          }
        }
      }

      const sampleFiles = [];
      const seenSamplePaths = new Set();
      for (const item of memberItems) {
        for (const sample of item.sampleFiles) {
          if (sampleFiles.length >= 4) {
            break;
          }
          if (!seenSamplePaths.has(sample.path)) {
            seenSamplePaths.add(sample.path);
            sampleFiles.push(sample);
          }
        }
        if (sampleFiles.length >= 4) {
          break;
        }
      }

      allSets.push({
        setId: makeFolderSetId('competing', includeSubtrees, memberKeys),
        kind: 'competing',
        includeSubtrees,
        sharedUniqueHashes,
        reclaimableFiles,
        reclaimableBytes,
        hasFullyRedundant: memberItems.some((item) => item.isFullyRedundant),
        maxDuplicatePercent: Math.max(...memberItems.map((item) => item.duplicatePercent)),
        folders: memberItems,
        defaultKeepFolders,
        defaultDeleteFolders,
        counterpartFolders: [],
        counterpartFolderCount: 0,
        sampleFiles,
      });
    } else {
      const onlyKey = memberKeys[0];
      const entry = folderEntries.get(onlyKey);
      const meta = allFolderMetaByKey.get(onlyKey);
      const defaultIsKeep = Boolean(meta.isPreferred || meta.containsPreferred || scatteredHubKeys.has(onlyKey));
      const item = {
        ...meta,
        sharedInSetFiles: meta.duplicateFiles,
        sharedInSetBytes: meta.duplicateBytes,
      };
      allSets.push({
        setId: makeFolderSetId('redundant-folder', includeSubtrees, [onlyKey]),
        kind: 'redundant-folder',
        includeSubtrees,
        sharedUniqueHashes: entry.seenHashes.size,
        reclaimableFiles: meta.duplicateFiles,
        reclaimableBytes: meta.duplicateBytes,
        hasFullyRedundant: meta.isFullyRedundant,
        maxDuplicatePercent: meta.duplicatePercent,
        folders: [item],
        defaultKeepFolders: defaultIsKeep ? [meta.folderPath] : [],
        defaultDeleteFolders: defaultIsKeep ? [] : [meta.folderPath],
        counterpartFolders: meta.topCounterpartFolders,
        counterpartFolderCount: entry.counterparts.size,
        sampleFiles: meta.sampleFiles,
      });
    }
  }

  const filteredSets = allSets.filter((set) => {
    if (onlyRedundant && !set.hasFullyRedundant) {
      return false;
    }
    if (normalizedSearch) {
      const inMembers = set.folders.some((f) => f.folderPath.toLowerCase().includes(normalizedSearch));
      const inCounterparts = set.counterpartFolders.some((c) => c.folderPath.toLowerCase().includes(normalizedSearch));
      if (!inMembers && !inCounterparts) {
        return false;
      }
    }
    return true;
  });

  filteredSets.sort((a, b) => {
    if (sortBy === 'size') {
      return (
        b.reclaimableBytes - a.reclaimableBytes ||
        b.reclaimableFiles - a.reclaimableFiles ||
        (a.setId < b.setId ? -1 : a.setId > b.setId ? 1 : 0)
      );
    }
    if (sortBy === 'percent') {
      return (
        b.maxDuplicatePercent - a.maxDuplicatePercent ||
        b.reclaimableBytes - a.reclaimableBytes ||
        b.reclaimableFiles - a.reclaimableFiles ||
        (a.setId < b.setId ? -1 : a.setId > b.setId ? 1 : 0)
      );
    }
    if (sortBy === 'count') {
      return (
        b.reclaimableFiles - a.reclaimableFiles ||
        b.reclaimableBytes - a.reclaimableBytes ||
        (a.setId < b.setId ? -1 : a.setId > b.setId ? 1 : 0)
      );
    }
    return (
      Number(b.hasFullyRedundant) - Number(a.hasFullyRedundant) ||
      Number(b.defaultDeleteFolders.length > 0) - Number(a.defaultDeleteFolders.length > 0) ||
      Number(b.kind === 'competing') - Number(a.kind === 'competing') ||
      b.reclaimableBytes - a.reclaimableBytes ||
      b.reclaimableFiles - a.reclaimableFiles ||
      (a.setId < b.setId ? -1 : a.setId > b.setId ? 1 : 0)
    );
  });

  return {
    totalFolderSets: allSets.length,
    competingSetCount,
    filteredSets,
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
  } else if (mode === 'folder-sets') {
    const rawSelections = Array.isArray(request.selections) ? request.selections : [];
    if (rawSelections.length === 0) {
      throw createPlanError(400, 'selections must be a non-empty array for folder-sets bulk soft-delete');
    }
    if (rawSelections.length > 500) {
      throw createPlanError(400, 'selections cannot exceed 500 folder sets in a single request');
    }

    const parsedSelections = [];
    const globalKeepTargets = [];
    const globalDeleteTargets = [];

    for (const rawSel of rawSelections) {
      if (!rawSel || typeof rawSel !== 'object' || Array.isArray(rawSel)) {
        throw createPlanError(400, 'Each folder-set selection must be an object');
      }
      const includeSubtrees = Boolean(rawSel.includeSubtrees);
      const rawDelete = Array.isArray(rawSel.deleteFolders)
        ? rawSel.deleteFolders.map((p) => (typeof p === 'string' ? p.trim() : '')).filter(Boolean)
        : [];
      const rawKeep = Array.isArray(rawSel.keepFolders)
        ? rawSel.keepFolders.map((p) => (typeof p === 'string' ? p.trim() : '')).filter(Boolean)
        : [];

      if (rawDelete.length === 0) {
        throw createPlanError(400, 'Each folder-set selection must specify at least one folder in deleteFolders');
      }
      if (rawDelete.length > 100 || rawKeep.length > 100) {
        throw createPlanError(400, 'A folder-set selection cannot exceed 100 keep or 100 delete folders');
      }

      const deleteTargets = [];
      const seenDel = new Set();
      for (const folderPath of rawDelete) {
        const key = normalizeComparePath(folderPath);
        if (!seenDel.has(key)) {
          seenDel.add(key);
          const target = { folderPath, key, withSep: withTrailingSep(key), includeSubtrees };
          deleteTargets.push(target);
          globalDeleteTargets.push(target);
        }
      }

      const keepTargets = [];
      const seenKeep = new Set();
      for (const folderPath of rawKeep) {
        const key = normalizeComparePath(folderPath);
        if (!seenKeep.has(key)) {
          seenKeep.add(key);
          const target = { folderPath, key, withSep: withTrailingSep(key), includeSubtrees };
          keepTargets.push(target);
          globalKeepTargets.push(target);
        }
      }

      parsedSelections.push({
        includeSubtrees,
        keepTargets,
        deleteTargets,
        keepKeySet: new Set(keepTargets.map((t) => t.key)),
        deleteKeySet: new Set(deleteTargets.map((t) => t.key)),
      });
    }

    const deleteKeys = new Set(globalDeleteTargets.map((t) => t.key));
    const deleteSubtreeKeys = new Set(globalDeleteTargets.filter((t) => t.includeSubtrees).map((t) => t.key));
    const keepSubtreeKeys = new Set(globalKeepTargets.filter((t) => t.includeSubtrees).map((t) => t.key));
    const hasOverlap =
      globalKeepTargets.some((k) => deleteKeys.has(k.key) || keyOrAncestorInSet(k.key, deleteSubtreeKeys)) ||
      globalDeleteTargets.some((d) => keyOrAncestorInSet(d.key, keepSubtreeKeys));
    if (hasOverlap) {
      for (const keepTarget of globalKeepTargets) {
        for (const delTarget of globalDeleteTargets) {
          const overlaps =
            keepTarget.key === delTarget.key ||
            (delTarget.includeSubtrees && isDirInsideKey(keepTarget.key, delTarget.key, delTarget.withSep)) ||
            (keepTarget.includeSubtrees && isDirInsideKey(delTarget.key, keepTarget.key, keepTarget.withSep));
          if (overlaps) {
            throw createPlanError(
              400,
              `keepFolders and deleteFolders must not overlap in folder-sets bulk soft-delete: keep "${keepTarget.folderPath}" conflicts with delete "${delTarget.folderPath}"`,
            );
          }
        }
      }
    }

    const exactDeleteKeys = new Set(
      parsedSelections.filter((s) => !s.includeSubtrees).flatMap((s) => s.deleteTargets.map((t) => t.key)),
    );
    const isDeletedBySomeSelection = (dirKey) =>
      exactDeleteKeys.has(dirKey) || keyOrAncestorInSet(dirKey, deleteSubtreeKeys);

    const files = db.getFilesForFolderAnalysis('source');
    const filesByDirKey = new Map();
    for (const file of files) {
      const dirKey = getDirKey(file);
      let list = filesByDirKey.get(dirKey);
      if (!list) {
        list = [];
        filesByDirKey.set(dirKey, list);
      }
      list.push(file);
    }

    for (const sel of parsedSelections) {
      const keptHashes = new Set();
      const deleteDirFiles = [];
      const hasExplicitKeep = sel.keepTargets.length > 0;

      if (!sel.includeSubtrees && hasExplicitKeep) {
        for (const target of sel.keepTargets) {
          const dirFiles = filesByDirKey.get(target.key);
          if (dirFiles) {
            for (const file of dirFiles) {
              keptHashes.add(file.sha256);
            }
          }
        }
        for (const target of sel.deleteTargets) {
          const dirFiles = filesByDirKey.get(target.key);
          if (dirFiles) {
            for (const file of dirFiles) {
              deleteDirFiles.push(file);
            }
          }
        }
      } else {
        for (const [dirKey, dirFiles] of filesByDirKey.entries()) {
          const inDelete = sel.includeSubtrees ? keyOrAncestorInSet(dirKey, sel.deleteKeySet) : sel.deleteKeySet.has(dirKey);
          if (inDelete) {
            for (const file of dirFiles) {
              deleteDirFiles.push(file);
            }
          } else if (
            (!hasExplicitKeep ||
              (sel.includeSubtrees ? keyOrAncestorInSet(dirKey, sel.keepKeySet) : sel.keepKeySet.has(dirKey))) &&
            !isDeletedBySomeSelection(dirKey)
          ) {
            for (const file of dirFiles) {
              keptHashes.add(file.sha256);
            }
          }
        }
      }

      for (const file of deleteDirFiles) {
        if (keptHashes.has(file.sha256)) {
          candidateFiles.push(file);
        }
      }
    }

    if (parsedSelections.length === 1) {
      const only = parsedSelections[0];
      if (only.keepTargets.length === 1 && only.deleteTargets.length === 1) {
        summaryLabel = `Keep "${only.keepTargets[0].folderPath}", soft-delete duplicates in "${only.deleteTargets[0].folderPath}"`;
      } else if (only.keepTargets.length > 0) {
        summaryLabel = `Keep ${only.keepTargets.length} folder(s), soft-delete duplicates in ${only.deleteTargets.length} folder(s)`;
      } else if (only.deleteTargets.length === 1) {
        summaryLabel = only.includeSubtrees
          ? `Duplicates inside folder tree "${only.deleteTargets[0].folderPath}" (copies exist outside)`
          : `Duplicates inside folder "${only.deleteTargets[0].folderPath}" (copies exist elsewhere)`;
      } else {
        summaryLabel = `Duplicates inside ${only.deleteTargets.length} folders (copies exist elsewhere)`;
      }
    } else {
      const uniqueDelCount = new Set(globalDeleteTargets.map((t) => t.key)).size;
      summaryLabel = `Apply ${parsedSelections.length} duplicate folder set choices (${uniqueDelCount} target folder(s))`;
    }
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
    throw createPlanError(400, "mode must be 'folder', 'folder-pair', 'folder-sets', or 'all-matching'");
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
