const state = {
  activeTab: 'overview',
  config: null,
  exactGroups: [],
  exactSelections: new Map(),
  visualGroups: [],
  visualSelections: new Map(),
  backupReport: null,
  scanPollTimer: null,
};

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function formatBytes(bytes) {
  const num = Number(bytes || 0);
  if (num === 0) {
    return '0 B';
  }
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const index = Math.min(Math.floor(Math.log(num) / Math.log(1024)), units.length - 1);
  const scaled = num / 1024 ** index;
  return `${scaled.toFixed(index === 0 ? 0 : 2)} ${units[index]}`;
}

function formatDate(value) {
  if (!value) {
    return '-';
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '-' : date.toLocaleString();
}

function previewUrl(filePath) {
  return `/api/preview?path=${encodeURIComponent(filePath)}`;
}

async function api(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error || `Request failed (${response.status})`);
  }
  return data;
}

function showToast(message, actionLabel = null, onAction = null) {
  const container = document.getElementById('toast-container');
  const toast = document.createElement('div');
  toast.className = 'toast';
  const span = document.createElement('span');
  span.textContent = message;
  toast.appendChild(span);

  if (actionLabel && onAction) {
    const button = document.createElement('button');
    button.className = 'btn btn-secondary btn-sm';
    button.textContent = actionLabel;
    button.addEventListener('click', async () => {
      button.disabled = true;
      await onAction();
      toast.remove();
    });
    toast.appendChild(button);
  }

  container.appendChild(toast);
  setTimeout(() => toast.remove(), 7000);
}

function openLightbox(title, mediaUrl, isVideo) {
  const lightbox = document.getElementById('lightbox');
  const titleEl = document.getElementById('lightbox-title');
  const bodyEl = document.getElementById('lightbox-body');
  titleEl.textContent = title;
  bodyEl.innerHTML = isVideo
    ? `<video controls autoplay src="${escapeHtml(mediaUrl)}"></video>`
    : `<img src="${escapeHtml(mediaUrl)}" alt="${escapeHtml(title)}" />`;
  lightbox.classList.remove('hidden');
}

function closeLightbox() {
  document.getElementById('lightbox').classList.add('hidden');
  document.getElementById('lightbox-body').innerHTML = '';
}

function switchTab(tabName) {
  state.activeTab = tabName;
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === tabName);
  });
  document.querySelectorAll('.tab-panel').forEach((panel) => {
    panel.classList.toggle('active', panel.id === `tab-${tabName}`);
  });

  if (tabName === 'overview') {
    loadOverview();
  } else if (tabName === 'exact-duplicates') {
    loadExactDuplicates();
  } else if (tabName === 'visual-duplicates') {
    loadVisualDuplicates();
  } else if (tabName === 'backup') {
    loadBackupValidation();
  } else if (tabName === 'quarantine') {
    loadQuarantine();
  } else if (tabName === 'settings') {
    loadSettings();
  }
}

function updateScanBanner(activeScan) {
  const banner = document.getElementById('scan-banner');
  if (!activeScan || !activeScan.running) {
    banner.classList.add('hidden');
    if (state.scanPollTimer) {
      clearInterval(state.scanPollTimer);
      state.scanPollTimer = null;
      refreshActiveTab();
    }
    return;
  }

  banner.classList.remove('hidden');
  const p = activeScan.progress;
  document.getElementById('scan-banner-title').textContent = p
    ? `Scanning ${p.scope} folders... (${p.totalFiles} files indexed, ${p.hashedFiles} newly hashed, ${p.reusedFiles} cached)`
    : `Starting ${activeScan.requestedScope} scan...`;
  document.getElementById('scan-banner-detail').textContent = p?.currentPath || '';
}

function startScanPolling() {
  if (state.scanPollTimer) {
    return;
  }
  state.scanPollTimer = setInterval(async () => {
    try {
      const data = await api('/api/scan/status');
      updateScanBanner(data.activeScan);
    } catch {
      clearInterval(state.scanPollTimer);
      state.scanPollTimer = null;
    }
  }, 600);
}

async function triggerScan(scope) {
  try {
    await api('/api/scan', { method: 'POST', body: JSON.stringify({ scope }) });
    showToast(`Started ${scope} scan`);
    const status = await api('/api/scan/status');
    updateScanBanner(status.activeScan);
    startScanPolling();
  } catch (error) {
    showToast(error.message);
  }
}

function refreshActiveTab() {
  loadOverviewBadgesOnly();
  switchTab(state.activeTab);
}

async function loadOverviewBadgesOnly() {
  try {
    const data = await api('/api/overview');
    document.getElementById('nav-badge-exact').textContent = data.duplicateSummary.totalGroups;
    document.getElementById('nav-badge-quarantine').textContent = data.quarantine.activeCount;
    updateImmichSidebar(data.immich);
  } catch {}
}

function updateImmichSidebar(immich) {
  const dot = document.getElementById('sidebar-immich-dot');
  const label = document.getElementById('sidebar-immich-label');
  dot.className = 'dot';
  if (immich?.connected && immich?.authValid) {
    dot.classList.add('dot-green');
    label.textContent = `Immich v${immich.version || '?'} connected`;
  } else if (immich?.connected) {
    dot.classList.add('dot-yellow');
    label.textContent = 'Immich online (set API key)';
  } else {
    dot.classList.add('dot-red');
    label.textContent = 'Immich offline';
  }
}

async function loadOverview() {
  try {
    const [overview, cfgRes] = await Promise.all([api('/api/overview'), api('/api/config')]);
    state.config = cfgRes.config;
    document.getElementById('open-immich-link').href = state.config.immichUrl || 'http://localhost:2283';

    document.getElementById('nav-badge-exact').textContent = overview.duplicateSummary.totalGroups;
    document.getElementById('nav-badge-quarantine').textContent = overview.quarantine.activeCount;
    updateImmichSidebar(overview.immich);
    updateScanBanner(overview.activeScan);
    if (overview.activeScan?.running) {
      startScanPolling();
    }

    document.getElementById('overview-kpis').innerHTML = `
      <div class="kpi-card">
        <div class="kpi-label">PC Media Indexed</div>
        <div class="kpi-value">${overview.sourceStats.totalFiles.toLocaleString()}</div>
        <div class="kpi-sub">${formatBytes(overview.sourceStats.totalBytes)} · ${overview.sourceStats.imageCount} photos, ${overview.sourceStats.videoCount} videos</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Exact Duplicate Groups</div>
        <div class="kpi-value">${overview.duplicateSummary.totalGroups.toLocaleString()}</div>
        <div class="kpi-sub">${overview.duplicateSummary.totalExtraCopies.toLocaleString()} extra copies · ${formatBytes(overview.duplicateSummary.totalReclaimableBytes)} reclaimable</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">External Backup Indexed</div>
        <div class="kpi-value">${overview.backupStats.totalFiles.toLocaleString()}</div>
        <div class="kpi-sub">${formatBytes(overview.backupStats.totalBytes)} · ${overview.backupStats.uniqueHashes.toLocaleString()} unique files</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Soft-Deleted Quarantine</div>
        <div class="kpi-value">${overview.quarantine.activeCount.toLocaleString()}</div>
        <div class="kpi-sub">${formatBytes(overview.quarantine.activeBytes)} awaiting review or purge</div>
      </div>
    `;

    const renderFolderRows = (label, list) => {
      if (!list || list.length === 0) {
        return `<p class="muted">No ${label} configured yet. Open Settings to add folders.</p>`;
      }
      return list
        .map(
          (item) => `
            <div style="display:flex;justify-content:space-between;align-items:center;padding:7px 0;border-bottom:1px solid var(--border);gap:10px;">
              <span class="mono" style="word-break:break-all;">${escapeHtml(item.path)}</span>
              <span class="pill ${item.available ? 'pill-green' : 'pill-red'}">${item.available ? 'Connected' : escapeHtml(item.reason || 'Unavailable')}</span>
            </div>
          `,
        )
        .join('');
    };

    document.getElementById('overview-folders').innerHTML = `
      <h3>PC Source Folders</h3>
      ${renderFolderRows('PC source folders', overview.sourceAvailability)}
      <h3 class="mt-md">External Backup Folders</h3>
      ${renderFolderRows('backup folders', overview.backupAvailability)}
    `;

    const immich = overview.immich;
    const librariesHtml =
      immich.libraries && immich.libraries.length > 0
        ? immich.libraries
            .map(
              (lib) =>
                `<div style="padding:6px 0;border-bottom:1px solid var(--border);font-size:13px;"><strong>${escapeHtml(lib.name)}</strong> · ${lib.assetCount} assets <div class="mono muted">${escapeHtml((lib.importPaths || []).join(', '))}</div></div>`,
            )
            .join('')
        : '<p class="muted">Add your Immich URL and API key in Settings to sync external libraries and load ML visual duplicates.</p>';

    document.getElementById('overview-immich').innerHTML = `
      <div style="margin-bottom:10px;">
        <span class="pill ${immich.connected && immich.authValid ? 'pill-green' : immich.connected ? 'pill-yellow' : 'pill-red'}">
          ${immich.connected && immich.authValid ? `Connected · v${escapeHtml(immich.version)}` : immich.connected ? 'Reachable · API Key Needed' : 'Not Reachable'}
        </span>
      </div>
      ${librariesHtml}
    `;

    if (overview.latestScans.length === 0) {
      document.getElementById('overview-scans').innerHTML =
        '<div class="empty-state">No scans run yet. Configure your folders in Settings, then click <strong>Scan All</strong>.</div>';
    } else {
      document.getElementById('overview-scans').innerHTML = `
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Scope</th>
                <th>Status</th>
                <th>Total Files</th>
                <th>Hashed</th>
                <th>Cached</th>
                <th>Removed</th>
                <th>Started</th>
              </tr>
            </thead>
            <tbody>
              ${overview.latestScans
                .map(
                  (scan) => `
                <tr>
                  <td><strong>${escapeHtml(scan.scope)}</strong></td>
                  <td><span class="pill ${scan.status === 'completed' ? 'pill-green' : scan.status === 'running' ? 'pill-yellow' : 'pill-red'}">${escapeHtml(scan.status)}</span></td>
                  <td>${scan.totalFiles}</td>
                  <td>${scan.hashedFiles}</td>
                  <td>${scan.reusedFiles}</td>
                  <td>${scan.removedFiles}</td>
                  <td>${escapeHtml(formatDate(scan.startedAt))}</td>
                </tr>`,
                )
                .join('')}
            </tbody>
          </table>
        </div>
      `;
    }
  } catch (error) {
    showToast(error.message);
  }
}

async function loadExactDuplicates() {
  const params = new URLSearchParams({
    search: document.getElementById('exact-search').value.trim(),
    mediaType: document.getElementById('exact-media-type').value,
    onlyWithPreferred: String(document.getElementById('exact-only-preferred').checked),
    onlyCrossFolder: String(document.getElementById('exact-only-cross').checked),
  });

  try {
    const data = await api(`/api/duplicates/exact?${params.toString()}`);
    state.exactGroups = data.groups;
    state.exactSelections.clear();

    for (const group of data.groups) {
      const keepSet = new Set([group.suggestedKeepPath]);
      state.exactSelections.set(group.sha256, keepSet);
    }

    document.getElementById('nav-badge-exact').textContent = data.summary.totalGroups;
    document.getElementById('exact-summary-bar').textContent =
      `Showing ${data.groups.length} of ${data.summary.totalGroups} exact duplicate groups · ${data.summary.totalExtraCopies} extra copies · ${formatBytes(data.summary.totalReclaimableBytes)} reclaimable`;

    renderExactGroups();
  } catch (error) {
    showToast(error.message);
  }
}

function renderExactGroups() {
  const container = document.getElementById('exact-groups-list');
  if (state.exactGroups.length === 0) {
    container.innerHTML =
      '<div class="card empty-state">No exact byte-duplicate groups match the current filters. Run a PC folder scan if you have not yet indexed your files.</div>';
    return;
  }

  container.innerHTML = state.exactGroups
    .map((group) => {
      const keepSet = state.exactSelections.get(group.sha256) || new Set();
      const deleteCount = group.files.filter((f) => !keepSet.has(f.path)).length;
      return `
        <div class="dup-group" data-sha="${escapeHtml(group.sha256)}">
          <div class="dup-group-header">
            <div>
              <strong>${group.count} identical copies</strong>
              <span class="muted"> · ${formatBytes(group.fileSize)} each · ${formatBytes(group.reclaimableBytes)} reclaimable · SHA-256 <code>${escapeHtml(group.sha256.slice(0, 12))}</code></span>
            </div>
            <button class="btn btn-danger btn-sm btn-resolve-group" data-sha="${escapeHtml(group.sha256)}" ${deleteCount === 0 ? 'disabled' : ''}>
              Soft-Delete ${deleteCount} Unchecked
            </button>
          </div>
          <div class="dup-cards-grid">
            ${group.files
              .map((file) => {
                const isKeep = keepSet.has(file.path);
                const pUrl = previewUrl(file.path);
                const thumbHtml = file.previewable
                  ? file.mediaType === 'video'
                    ? `<video src="${escapeHtml(pUrl)}" muted preload="metadata"></video>`
                    : `<img src="${escapeHtml(pUrl)}" loading="lazy" alt="${escapeHtml(file.fileName)}" />`
                  : `<span class="muted">${escapeHtml(file.ext.toUpperCase())}</span>`;
                return `
                  <div class="dup-card ${isKeep ? 'state-keep' : 'state-delete'}">
                    <div class="dup-thumb-wrap" data-preview-url="${escapeHtml(pUrl)}" data-preview-title="${escapeHtml(file.path)}" data-preview-video="${file.mediaType === 'video'}">
                      ${thumbHtml}
                      ${file.isPreferred ? `<span class="chip-pref">Preferred #${file.preferredRank}</span>` : ''}
                      <span class="dup-state-chip ${isKeep ? 'chip-keep' : 'chip-delete'}">${isKeep ? 'KEEP' : 'SOFT DELETE'}</span>
                    </div>
                    <div class="dup-card-body">
                      <div class="dup-path mono">${escapeHtml(file.path)}</div>
                      <div class="dup-meta">
                        <span>${formatBytes(file.size)}</span>
                        <span>${escapeHtml(formatDate(file.mtimeMs))}</span>
                      </div>
                      ${file.keepReason ? `<div class="muted">Suggested: ${escapeHtml(file.keepReason)}</div>` : ''}
                    </div>
                    <div class="dup-card-footer">
                      <label class="checkbox-label">
                        <input type="checkbox" class="exact-keep-toggle" data-sha="${escapeHtml(group.sha256)}" data-path="${escapeHtml(file.path)}" ${isKeep ? 'checked' : ''} />
                        <span>Keep this file</span>
                      </label>
                    </div>
                  </div>
                `;
              })
              .join('')}
          </div>
        </div>
      `;
    })
    .join('');
}

async function performSoftDelete(paths, reason) {
  const result = await api('/api/soft-delete', {
    method: 'POST',
    body: JSON.stringify({ paths, reason }),
  });

  const count = result.deleted.length;
  const errCount = result.errors.length;
  const msg =
    errCount > 0
      ? `Soft-deleted ${count} file(s), ${errCount} error(s).`
      : `Soft-deleted ${count} file(s) to ${result.mode === 'recycle-bin' ? 'Recycle Bin' : 'Quarantine'}${result.immichScanTriggered ? ' & triggered Immich scan' : ''}.`;

  if (result.mode === 'quarantine' && count > 0) {
    showToast(msg, 'Undo Batch', async () => {
      await api('/api/quarantine/restore-batch', {
        method: 'POST',
        body: JSON.stringify({ batchId: result.batchId }),
      });
      showToast('Batch restored to original paths');
      refreshActiveTab();
    });
  } else {
    showToast(msg);
  }
  return result;
}

async function loadVisualDuplicates() {
  const container = document.getElementById('visual-groups-list');
  container.innerHTML = '<div class="card empty-state">Loading ML visual duplicates from Immich...</div>';
  try {
    const data = await api('/api/duplicates/visual');
    if (!data.configured) {
      container.innerHTML = `<div class="card empty-state">${escapeHtml(data.message)}</div>`;
      return;
    }
    state.visualGroups = data.groups || [];
    state.visualSelections.clear();
    for (const group of state.visualGroups) {
      const keepIds = new Set(group.suggestedKeepAssetIds || []);
      if (keepIds.size === 0 && group.assets.length > 0) {
        keepIds.add(group.assets[0].id);
      }
      state.visualSelections.set(group.duplicateId, keepIds);
    }
    document.getElementById('nav-badge-visual').textContent = state.visualGroups.length;
    renderVisualGroups();
  } catch (error) {
    container.innerHTML = `<div class="card empty-state">Could not load visual duplicates from Immich: ${escapeHtml(error.message)}</div>`;
  }
}

function renderVisualGroups() {
  const container = document.getElementById('visual-groups-list');
  if (state.visualGroups.length === 0) {
    container.innerHTML = '<div class="card empty-state">No visual duplicates reported by Immich.</div>';
    return;
  }

  container.innerHTML = state.visualGroups
    .map((group) => {
      const keepSet = state.visualSelections.get(group.duplicateId) || new Set();
      const softDeletablePaths = group.assets
        .filter((asset) => !keepSet.has(asset.id) && asset.localPath)
        .map((asset) => asset.localPath);

      return `
        <div class="dup-group">
          <div class="dup-group-header">
            <div>
              <strong>${group.assets.length} visually similar assets</strong>
              <span class="muted"> · Group ${escapeHtml(group.duplicateId.slice(0, 8))}</span>
            </div>
            <button class="btn btn-danger btn-sm btn-resolve-visual" data-group-id="${escapeHtml(group.duplicateId)}" ${softDeletablePaths.length === 0 ? 'disabled' : ''}>
              Soft-Delete ${softDeletablePaths.length} Mapped Local File(s)
            </button>
          </div>
          <div class="dup-cards-grid">
            ${group.assets
              .map((asset) => {
                const isKeep = keepSet.has(asset.id);
                const thumbUrl = `/api/immich/thumbnail/${encodeURIComponent(asset.id)}`;
                const dims = asset.width && asset.height ? `${asset.width}×${asset.height}` : '-';
                return `
                  <div class="dup-card ${isKeep ? 'state-keep' : 'state-delete'}">
                    <div class="dup-thumb-wrap" data-preview-url="${escapeHtml(thumbUrl)}" data-preview-title="${escapeHtml(asset.localPath || asset.originalPath)}" data-preview-video="false">
                      <img src="${escapeHtml(thumbUrl)}" loading="lazy" alt="${escapeHtml(asset.originalFileName)}" />
                      <span class="dup-state-chip ${isKeep ? 'chip-keep' : 'chip-delete'}">${isKeep ? 'KEEP' : 'SOFT DELETE'}</span>
                    </div>
                    <div class="dup-card-body">
                      <div class="dup-path mono">${escapeHtml(asset.localPath || asset.originalPath)}</div>
                      ${asset.localPath ? '<span class="pill pill-green">Mapped to Windows</span>' : '<span class="pill pill-yellow">Unmapped path — add mapping in Settings</span>'}
                      <div class="dup-meta">
                        <span>${formatBytes(asset.fileSizeInByte)} · ${dims}</span>
                        <span>${escapeHtml(formatDate(asset.localDateTime))}</span>
                      </div>
                    </div>
                    <div class="dup-card-footer">
                      <label class="checkbox-label">
                        <input type="checkbox" class="visual-keep-toggle" data-group-id="${escapeHtml(group.duplicateId)}" data-asset-id="${escapeHtml(asset.id)}" ${isKeep ? 'checked' : ''} />
                        <span>Keep this asset</span>
                      </label>
                    </div>
                  </div>
                `;
              })
              .join('')}
          </div>
        </div>
      `;
    })
    .join('');
}

async function loadBackupValidation() {
  try {
    const report = await api('/api/backup/validate');
    state.backupReport = report;
    const s = report.summary;
    document.getElementById('nav-badge-backup').textContent = s.missingCount === 0 ? 'OK' : String(s.missingCount);

    const backupDisconnected =
      report.backupAvailability.length === 0 || report.backupAvailability.every((item) => !item.available);

    const banner = document.getElementById('backup-status-banner');
    if (backupDisconnected) {
      banner.innerHTML =
        '<div class="status-banner status-warn"><strong>External backup drive not connected (or not configured).</strong> Showing results from last cached scan. Plug in your drive and click <strong>Scan &amp; Validate</strong>.</div>';
    } else if (s.missingCount === 0 && s.totalSourceFiles > 0) {
      banner.innerHTML = `<div class="status-banner status-ok"><strong>Backup Verified (100% covered):</strong> Every single file on your PC (${s.totalSourceFiles.toLocaleString()} files) exists on your external backup drive (${s.exactMatchCount.toLocaleString()} exact path matches, ${s.relocatedMatchCount.toLocaleString()} relocated matches, plus ${s.backupOnlyCount.toLocaleString()} backup-only historical files).</div>`;
    } else {
      banner.innerHTML = `<div class="status-banner status-err"><strong>${s.missingCount.toLocaleString()} PC file(s) (${formatBytes(s.missingBytes)}) are NOT found anywhere on your external backup drive.</strong></div>`;
    }

    document.getElementById('backup-kpis').innerHTML = `
      <div class="kpi-card">
        <div class="kpi-label">PC Coverage</div>
        <div class="kpi-value">${s.coveragePercent}%</div>
        <div class="kpi-sub">${s.totalSourceFiles.toLocaleString()} PC files checked</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Missing from Backup</div>
        <div class="kpi-value">${s.missingCount.toLocaleString()}</div>
        <div class="kpi-sub">${formatBytes(s.missingBytes)} at risk</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Backed Up (Exact / Relocated)</div>
        <div class="kpi-value">${(s.exactMatchCount + s.relocatedMatchCount).toLocaleString()}</div>
        <div class="kpi-sub">${s.exactMatchCount.toLocaleString()} exact · ${s.relocatedMatchCount.toLocaleString()} moved/renamed</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Backup-Only Extras</div>
        <div class="kpi-value">${s.backupOnlyCount.toLocaleString()}</div>
        <div class="kpi-sub">${formatBytes(s.backupOnlyBytes)} only on external drive</div>
      </div>
    `;

    const missingContainer = document.getElementById('backup-missing-list');
    if (report.missingFromBackup.length === 0) {
      missingContainer.innerHTML = '<div class="empty-state">Zero missing files! Your external backup covers all indexed PC files.</div>';
    } else {
      missingContainer.innerHTML = `
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th><input type="checkbox" id="missing-select-all" checked /></th>
                <th>Preview</th>
                <th>PC File Path</th>
                <th>Size</th>
                <th>Modified</th>
              </tr>
            </thead>
            <tbody>
              ${report.missingFromBackup
                .map((file) => {
                  const pUrl = previewUrl(file.path);
                  const previewCell = file.previewable && file.mediaType === 'image'
                    ? `<img class="thumb-mini" src="${escapeHtml(pUrl)}" loading="lazy" data-preview-url="${escapeHtml(pUrl)}" data-preview-title="${escapeHtml(file.path)}" data-preview-video="false" />`
                    : `<span class="muted">${escapeHtml(file.ext)}</span>`;
                  return `
                    <tr>
                      <td><input type="checkbox" class="missing-file-cb" value="${escapeHtml(file.path)}" checked /></td>
                      <td>${previewCell}</td>
                      <td class="mono" style="word-break:break-all;">${escapeHtml(file.path)}</td>
                      <td>${formatBytes(file.size)}</td>
                      <td>${escapeHtml(formatDate(file.mtimeMs))}</td>
                    </tr>
                  `;
                })
                .join('')}
            </tbody>
          </table>
        </div>
      `;
    }

    const relocatedContainer = document.getElementById('backup-relocated-list');
    if (report.backedUpRelocated.length === 0) {
      relocatedContainer.innerHTML = '<div class="empty-state">No relocated matches found.</div>';
    } else {
      relocatedContainer.innerHTML = `
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>PC Path</th>
                <th>Backup Path(s) with Identical Content</th>
                <th>Size</th>
              </tr>
            </thead>
            <tbody>
              ${report.backedUpRelocated
                .map(
                  (item) => `
                <tr>
                  <td class="mono" style="word-break:break-all;">${escapeHtml(item.sourcePath)}</td>
                  <td class="mono" style="word-break:break-all;">${item.backupPaths.map((p) => escapeHtml(p)).join('<br/>')}</td>
                  <td>${formatBytes(item.size)}</td>
                </tr>`,
                )
                .join('')}
            </tbody>
          </table>
        </div>
      `;
    }

    const backupOnlyContainer = document.getElementById('backup-only-summary');
    if (report.backupOnlyFolderSummary.length === 0) {
      backupOnlyContainer.innerHTML = '<div class="empty-state">No extra backup-only files detected.</div>';
    } else {
      backupOnlyContainer.innerHTML = `
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Top-Level Backup Folder</th>
                <th>Extra Files</th>
                <th>Total Size</th>
              </tr>
            </thead>
            <tbody>
              ${report.backupOnlyFolderSummary
                .map(
                  (row) => `
                <tr>
                  <td class="mono">${escapeHtml(row.folder)}</td>
                  <td>${row.count.toLocaleString()}</td>
                  <td>${formatBytes(row.bytes)}</td>
                </tr>`,
                )
                .join('')}
            </tbody>
          </table>
        </div>
      `;
    }
  } catch (error) {
    showToast(error.message);
  }
}

async function loadQuarantine() {
  const includeHistory = document.getElementById('quarantine-show-history').checked;
  const container = document.getElementById('quarantine-list');
  try {
    const data = await api(`/api/quarantine?includeHistory=${includeHistory}`);
    const entries = data.entries || [];
    const activeCount = entries.filter((e) => !e.restoredAt && !e.purgedAt).length;
    if (!includeHistory) {
      document.getElementById('nav-badge-quarantine').textContent = activeCount;
    }

    if (entries.length === 0) {
      container.innerHTML = '<div class="card empty-state">Quarantine is empty. Soft-deleted duplicates will appear here with 1-click Restore.</div>';
      return;
    }

    const batchCounts = new Map();
    for (const item of entries) {
      if (!item.restoredAt && !item.purgedAt && item.mode === 'quarantine') {
        batchCounts.set(item.batchId, (batchCounts.get(item.batchId) || 0) + 1);
      }
    }

    const batchBarHtml = [...batchCounts.entries()]
      .map(
        ([batchId, count]) =>
          `<button class="btn btn-secondary btn-sm btn-restore-batch" data-batch-id="${escapeHtml(batchId)}">Undo Batch ${escapeHtml(batchId.slice(0, 19))} (${count} files)</button>`,
      )
      .join(' ');

    container.innerHTML = `
      ${batchBarHtml ? `<div class="card"><div class="inline-controls">${batchBarHtml}</div></div>` : ''}
      <div class="card table-wrap">
        <table>
          <thead>
            <tr>
              <th>Original Path</th>
              <th>Status</th>
              <th>Reason</th>
              <th>Size</th>
              <th>Deleted At</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            ${entries
              .map((entry) => {
                const isClosed = Boolean(entry.restoredAt || entry.purgedAt);
                const statusBadge = entry.restoredAt
                  ? '<span class="pill pill-green">Restored</span>'
                  : entry.purgedAt
                    ? '<span class="pill pill-red">Purged</span>'
                    : entry.mode === 'recycle-bin'
                      ? '<span class="pill pill-yellow">Recycle Bin</span>'
                      : '<span class="pill pill-yellow">Quarantined</span>';
                return `
                  <tr>
                    <td class="mono" style="word-break:break-all;">${escapeHtml(entry.originalPath)}</td>
                    <td>${statusBadge}</td>
                    <td>${escapeHtml(entry.reason)}</td>
                    <td>${formatBytes(entry.size)}</td>
                    <td>${escapeHtml(formatDate(entry.deletedAt))}</td>
                    <td>
                      ${
                        !isClosed && entry.mode === 'quarantine'
                          ? `<button class="btn btn-success btn-sm btn-restore-one" data-id="${escapeHtml(entry.id)}">Restore</button>
                             <button class="btn btn-danger btn-sm btn-purge-one" data-id="${escapeHtml(entry.id)}">Purge</button>`
                          : '-'
                      }
                    </td>
                  </tr>
                `;
              })
              .join('')}
          </tbody>
        </table>
      </div>
    `;
  } catch (error) {
    showToast(error.message);
  }
}

async function loadSettings() {
  try {
    const data = await api('/api/config');
    state.config = data.config;
    const c = data.config;
    document.getElementById('cfg-source-folders').value = (c.sourceFolders || []).join('\n');
    document.getElementById('cfg-preferred-folders').value = (c.preferredFolders || []).join('\n');
    document.getElementById('cfg-backup-folders').value = (c.backupFolders || []).join('\n');
    document.getElementById('cfg-soft-delete-mode').value = c.softDeleteMode || 'quarantine';
    document.getElementById('cfg-quarantine-dir').value = c.quarantineDir || '';
    document.getElementById('cfg-exclude-dirs').value = (c.excludeDirNames || []).join('\n');
    document.getElementById('cfg-immich-url').value = c.immichUrl || 'http://localhost:2283';
    document.getElementById('cfg-immich-key').value = c.immichApiKey || '';
    document.getElementById('cfg-auto-scan-immich').checked = c.autoScanImmichAfterDelete !== false;
    document.getElementById('cfg-path-mappings').value = (c.pathMappings || [])
      .map((m) => `${m.containerPrefix} => ${m.localPrefix}`)
      .join('\n');
  } catch (error) {
    showToast(error.message);
  }
}

function parseLines(text) {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function parseMappings(text) {
  return parseLines(text)
    .map((line) => {
      const [left, right] = line.split('=>').map((part) => part.trim());
      return left && right ? { containerPrefix: left, localPrefix: right } : null;
    })
    .filter(Boolean);
}

async function saveSettings() {
  const payload = {
    sourceFolders: parseLines(document.getElementById('cfg-source-folders').value),
    preferredFolders: parseLines(document.getElementById('cfg-preferred-folders').value),
    backupFolders: parseLines(document.getElementById('cfg-backup-folders').value),
    softDeleteMode: document.getElementById('cfg-soft-delete-mode').value,
    quarantineDir: document.getElementById('cfg-quarantine-dir').value.trim(),
    excludeDirNames: parseLines(document.getElementById('cfg-exclude-dirs').value),
    immichUrl: document.getElementById('cfg-immich-url').value.trim(),
    immichApiKey: document.getElementById('cfg-immich-key').value.trim(),
    autoScanImmichAfterDelete: document.getElementById('cfg-auto-scan-immich').checked,
    pathMappings: parseMappings(document.getElementById('cfg-path-mappings').value),
  };

  try {
    const res = await api('/api/config', { method: 'PUT', body: JSON.stringify(payload) });
    state.config = res.config;
    document.getElementById('open-immich-link').href = state.config.immichUrl || 'http://localhost:2283';
    showToast('Settings saved');
    loadOverviewBadgesOnly();
  } catch (error) {
    showToast(error.message);
  }
}

function attachEventListeners() {
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  document.body.addEventListener('click', async (event) => {
    const gotoTarget = event.target.closest('[data-goto]');
    if (gotoTarget) {
      switchTab(gotoTarget.dataset.goto);
      return;
    }

    const previewTarget = event.target.closest('[data-preview-url]');
    if (previewTarget && !event.target.closest('input, button')) {
      openLightbox(
        previewTarget.dataset.previewTitle || '',
        previewTarget.dataset.previewUrl,
        previewTarget.dataset.previewVideo === 'true',
      );
      return;
    }

    const resolveGroupBtn = event.target.closest('.btn-resolve-group');
    if (resolveGroupBtn) {
      const sha = resolveGroupBtn.dataset.sha;
      const group = state.exactGroups.find((g) => g.sha256 === sha);
      const keepSet = state.exactSelections.get(sha) || new Set();
      if (!group) {
        return;
      }
      if (keepSet.size === 0 && !confirm('You unchecked ALL copies in this group. Soft-delete every copy?')) {
        return;
      }
      const toDelete = group.files.filter((f) => !keepSet.has(f.path)).map((f) => f.path);
      if (toDelete.length === 0) {
        return;
      }
      resolveGroupBtn.disabled = true;
      try {
        await performSoftDelete(toDelete, `exact-duplicate:${sha.slice(0, 12)}`);
        await loadExactDuplicates();
        loadOverviewBadgesOnly();
      } catch (error) {
        showToast(error.message);
      }
      return;
    }

    const resolveVisualBtn = event.target.closest('.btn-resolve-visual');
    if (resolveVisualBtn) {
      const groupId = resolveVisualBtn.dataset.groupId;
      const group = state.visualGroups.find((g) => g.duplicateId === groupId);
      const keepSet = state.visualSelections.get(groupId) || new Set();
      if (!group) {
        return;
      }
      const toDelete = group.assets
        .filter((asset) => !keepSet.has(asset.id) && asset.localPath)
        .map((asset) => asset.localPath);
      if (toDelete.length === 0) {
        return;
      }
      resolveVisualBtn.disabled = true;
      try {
        await performSoftDelete(toDelete, `visual-duplicate:${groupId.slice(0, 12)}`);
        await loadVisualDuplicates();
        loadOverviewBadgesOnly();
      } catch (error) {
        showToast(error.message);
      }
      return;
    }

    const restoreOneBtn = event.target.closest('.btn-restore-one');
    if (restoreOneBtn) {
      try {
        const res = await api(`/api/quarantine/${encodeURIComponent(restoreOneBtn.dataset.id)}/restore`, {
          method: 'POST',
        });
        showToast(`Restored to ${res.restoredPath}`);
        loadQuarantine();
        loadOverviewBadgesOnly();
      } catch (error) {
        showToast(error.message);
      }
      return;
    }

    const restoreBatchBtn = event.target.closest('.btn-restore-batch');
    if (restoreBatchBtn) {
      try {
        const res = await api('/api/quarantine/restore-batch', {
          method: 'POST',
          body: JSON.stringify({ batchId: restoreBatchBtn.dataset.batchId }),
        });
        showToast(`Restored ${res.restored.length} file(s) from batch`);
        loadQuarantine();
        loadOverviewBadgesOnly();
      } catch (error) {
        showToast(error.message);
      }
      return;
    }

    const purgeOneBtn = event.target.closest('.btn-purge-one');
    if (purgeOneBtn) {
      if (!confirm('Permanently delete this quarantined file from disk? This cannot be undone.')) {
        return;
      }
      try {
        await api(`/api/quarantine/${encodeURIComponent(purgeOneBtn.dataset.id)}`, { method: 'DELETE' });
        showToast('File permanently purged');
        loadQuarantine();
        loadOverviewBadgesOnly();
      } catch (error) {
        showToast(error.message);
      }
    }
  });

  document.body.addEventListener('change', (event) => {
    if (event.target.classList.contains('exact-keep-toggle')) {
      const sha = event.target.dataset.sha;
      const filePath = event.target.dataset.path;
      const keepSet = state.exactSelections.get(sha) || new Set();
      if (event.target.checked) {
        keepSet.add(filePath);
      } else {
        keepSet.delete(filePath);
      }
      state.exactSelections.set(sha, keepSet);
      renderExactGroups();
      return;
    }

    if (event.target.classList.contains('visual-keep-toggle')) {
      const groupId = event.target.dataset.groupId;
      const assetId = event.target.dataset.assetId;
      const keepSet = state.visualSelections.get(groupId) || new Set();
      if (event.target.checked) {
        keepSet.add(assetId);
      } else {
        keepSet.delete(assetId);
      }
      state.visualSelections.set(groupId, keepSet);
      renderVisualGroups();
      return;
    }

    if (event.target.id === 'missing-select-all') {
      const checked = event.target.checked;
      document.querySelectorAll('.missing-file-cb').forEach((cb) => {
        cb.checked = checked;
      });
    }
  });

  document.getElementById('btn-scan-source').addEventListener('click', () => triggerScan('source'));
  document.getElementById('btn-scan-backup').addEventListener('click', () => triggerScan('backup'));
  document.getElementById('btn-scan-all').addEventListener('click', () => triggerScan('all'));
  document.getElementById('btn-backup-rescan').addEventListener('click', () => triggerScan('all'));

  document.getElementById('btn-cancel-scan').addEventListener('click', async () => {
    await api('/api/scan/cancel', { method: 'POST' });
    showToast('Cancelling scan...');
  });

  document.getElementById('btn-immich-rescan').addEventListener('click', async () => {
    try {
      const res = await api('/api/immich/scan-libraries', { method: 'POST' });
      showToast(`Triggered Immich scan for ${res.scanned.length} external library(ies)`);
    } catch (error) {
      showToast(error.message);
    }
  });

  document.getElementById('btn-refresh-exact').addEventListener('click', loadExactDuplicates);
  document.getElementById('exact-search').addEventListener('input', loadExactDuplicates);
  document.getElementById('exact-media-type').addEventListener('change', loadExactDuplicates);
  document.getElementById('exact-only-preferred').addEventListener('change', loadExactDuplicates);
  document.getElementById('exact-only-cross').addEventListener('change', loadExactDuplicates);

  document.getElementById('btn-soft-delete-all-suggested').addEventListener('click', async () => {
    const paths = [];
    for (const group of state.exactGroups) {
      const keepSet = state.exactSelections.get(group.sha256) || new Set([group.suggestedKeepPath]);
      for (const file of group.files) {
        if (!keepSet.has(file.path)) {
          paths.push(file.path);
        }
      }
    }
    if (paths.length === 0) {
      showToast('No duplicate files selected for soft-delete');
      return;
    }
    if (!confirm(`Soft-delete ${paths.length} duplicate file(s) across ${state.exactGroups.length} visible group(s)?`)) {
      return;
    }
    try {
      await performSoftDelete(paths, 'bulk-exact-duplicates');
      await loadExactDuplicates();
      loadOverviewBadgesOnly();
    } catch (error) {
      showToast(error.message);
    }
  });

  document.getElementById('btn-refresh-visual').addEventListener('click', loadVisualDuplicates);

  document.querySelectorAll('.subtab').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.backupView;
      document.querySelectorAll('.subtab').forEach((b) => b.classList.toggle('active', b === btn));
      document.querySelectorAll('.backup-view').forEach((v) => v.classList.toggle('active', v.id === `backup-view-${target}`));
    });
  });

  document.getElementById('btn-copy-missing').addEventListener('click', async () => {
    const selectedPaths = [...document.querySelectorAll('.missing-file-cb:checked')].map((cb) => cb.value);
    if (selectedPaths.length === 0) {
      showToast('Select at least one missing file to copy');
      return;
    }
    const targetSubfolder = document.getElementById('backup-target-subfolder').value.trim();
    if (!confirm(`Copy ${selectedPaths.length} missing file(s) to your external backup drive?`)) {
      return;
    }
    try {
      const res = await api('/api/backup/copy-missing', {
        method: 'POST',
        body: JSON.stringify({ paths: selectedPaths, targetSubfolder }),
      });
      showToast(`Copied ${res.copied.length} file(s) with SHA-256 verification (${res.errors.length} error(s))`);
      await loadBackupValidation();
    } catch (error) {
      showToast(error.message);
    }
  });

  document.getElementById('btn-refresh-quarantine').addEventListener('click', loadQuarantine);
  document.getElementById('quarantine-show-history').addEventListener('change', loadQuarantine);
  document.getElementById('btn-purge-all').addEventListener('click', async () => {
    if (!confirm('Permanently delete ALL active quarantined files from disk? This cannot be undone.')) {
      return;
    }
    try {
      const res = await api('/api/quarantine/purge-all', { method: 'POST' });
      showToast(`Permanently purged ${res.purgedCount} file(s)`);
      loadQuarantine();
      loadOverviewBadgesOnly();
    } catch (error) {
      showToast(error.message);
    }
  });

  document.getElementById('btn-save-settings').addEventListener('click', saveSettings);
  document.getElementById('lightbox-close').addEventListener('click', closeLightbox);
  document.querySelector('.lightbox-backdrop').addEventListener('click', closeLightbox);
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      closeLightbox();
    }
  });
}

attachEventListeners();
loadOverview();
