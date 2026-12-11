const DISMISSED_RESUME_STORAGE_KEY = 'immichCompanion.dismissedResumeKey';
const SHOW_EXACT_PREVIEWS_STORAGE_KEY = 'immichCompanion.showExactPreviews';
const EXACT_PAGE_SIZE_STORAGE_KEY = 'immichCompanion.exactPageSize';
const VALID_EXACT_PAGE_SIZES = new Set([25, 50, 100]);

function loadDismissedResumeKey() {
  try {
    return window.localStorage.getItem(DISMISSED_RESUME_STORAGE_KEY) || null;
  } catch {
    return null;
  }
}

function saveDismissedResumeKey(key) {
  try {
    if (key) {
      window.localStorage.setItem(DISMISSED_RESUME_STORAGE_KEY, key);
    } else {
      window.localStorage.removeItem(DISMISSED_RESUME_STORAGE_KEY);
    }
  } catch {}
}

function loadShowExactPreviews() {
  try {
    return window.localStorage.getItem(SHOW_EXACT_PREVIEWS_STORAGE_KEY) !== 'false';
  } catch {
    return true;
  }
}

function saveShowExactPreviews(enabled) {
  try {
    window.localStorage.setItem(SHOW_EXACT_PREVIEWS_STORAGE_KEY, enabled ? 'true' : 'false');
  } catch {}
}

function loadExactPageSize() {
  try {
    const parsed = Number.parseInt(window.localStorage.getItem(EXACT_PAGE_SIZE_STORAGE_KEY) || '', 10);
    return VALID_EXACT_PAGE_SIZES.has(parsed) ? parsed : 50;
  } catch {
    return 50;
  }
}

function saveExactPageSize(size) {
  try {
    window.localStorage.setItem(EXACT_PAGE_SIZE_STORAGE_KEY, String(size));
  } catch {}
}

const state = {
  activeTab: 'overview',
  exactView: 'groups',
  config: null,
  meta: null,
  exactGroups: [],
  exactSummary: null,
  exactOffset: 0,
  exactLimit: loadExactPageSize(),
  exactLoading: false,
  exactDeleting: false,
  exactDeletingLabel: '',
  exactError: null,
  exactShowPreviews: loadShowExactPreviews(),
  exactRequestSeq: 0,
  exactSearchTimer: null,
  exactSelections: new Map(),
  foldersData: [],
  foldersSummary: null,
  foldersPairs: [],
  folderSetChoices: new Map(),
  folderSetQueued: new Set(),
  pairChoices: new Map(),
  foldersOffset: 0,
  foldersLimit: 50,
  foldersLoading: false,
  foldersError: null,
  foldersRequestSeq: 0,
  foldersSearchTimer: null,
  pairsOffset: 0,
  pairsLimit: 50,
  pairsLoading: false,
  pairsRequestSeq: 0,
  pairsSearchTimer: null,
  bulkDeletePollTimer: null,
  bulkDeletePollingActive: false,
  bulkDeletePollSeq: 0,
  bulkDeletePollFailures: 0,
  bulkDeleteRunning: false,
  bulkDeleteCancelRequested: false,
  bulkDeleteCancelHadFocus: false,
  bulkDeleteMode: 'quarantine',
  bulkDeleteScope: 'source',
  bulkDeletePlanning: false,
  lastHandledDeleteJobFinishedAt: null,
  visualGroups: [],
  visualPageSize: 50,
  visualRenderedCount: 0,
  visualRequestSeq: 0,
  visualDeleting: false,
  visualSelections: new Map(),
  visualDeletedPaths: new Set(),
  backupView: 'missing',
  backupReport: null,
  backupMissingItems: [],
  backupRelocatedItems: [],
  backupUncheckedMissing: new Set(),
  backupMissingOffset: 0,
  backupRelocatedOffset: 0,
  backupLimit: 500,
  backupMirrorReport: null,
  backupMirrorExactItems: [],
  backupMirrorManualItems: [],
  backupMirrorIncludeAllExact: true,
  backupMirrorExcludedExact: new Set(),
  backupMirrorIncludedExact: new Map(),
  backupMirrorManualSelections: new Map(),
  backupMirrorExactOffset: 0,
  backupMirrorManualOffset: 0,
  backupMirrorLimit: 100,
  backupMirrorLoading: false,
  backupMirrorRequestSeq: 0,
  backupMirrorPlanning: false,
  backupMirrorDismissing: false,
  quarantineEntries: [],
  quarantineStats: { activeCount: 0, activeBytes: 0, recycleBinCount: 0 },
  quarantineDir: '',
  auditEntries: [],
  auditOffset: 0,
  auditLimit: 100,
  auditRequestSeq: 0,
  auditSearchTimer: null,
  overviewRequestSeq: 0,
  scanPollTimer: null,
  scanPollingActive: false,
  scanPollSeq: 0,
  scanPollFailures: 0,
  copyPollTimer: null,
  isScanning: false,
  scanStarting: false,
  scanCancelRequested: false,
  resumableScan: null,
  dismissedResumeKey: loadDismissedResumeKey(),
  lastScanFinishedAt: null,
  lastFocusedElement: null,
  confirmResolve: null,
  folderPicker: {
    targetInputId: null,
    mode: 'multi',
    platform: null,
    currentPath: '',
    parentPath: null,
    breadcrumbs: [],
    roots: [],
    shortcuts: [],
    directories: [],
    totalDirectories: 0,
    truncated: false,
    selected: new Map(),
    hadInitialSelection: false,
    requestSeq: 0,
    abortController: null,
  },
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
  const num = Number(bytes);
  if (!Number.isFinite(num) || num <= 0) {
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

function splitFilePath(fullPath) {
  const str = String(fullPath || '');
  const lastSep = Math.max(str.lastIndexOf('\\'), str.lastIndexOf('/'));
  if (lastSep < 0) {
    return { name: str, dir: '' };
  }
  return {
    name: str.slice(lastSep + 1),
    dir: str.slice(0, lastSep),
  };
}

function joinPathDisplay(rootPath, subPath) {
  if (!rootPath) {
    return subPath || '';
  }
  if (!subPath) {
    return rootPath;
  }
  const sep = rootPath.includes('\\') ? '\\' : '/';
  const trimmedRoot = rootPath.replace(/[\\/]+$/, '');
  const trimmedSub = subPath.replace(/^[\\/]+/, '').replaceAll(sep === '\\' ? '/' : '\\', sep);
  return `${trimmedRoot}${sep}${trimmedSub}`;
}

function formatErrorDetails(errors) {
  if (!Array.isArray(errors) || errors.length === 0) {
    return '';
  }
  const firstMsg = errors[0]?.message || 'Unknown error';
  const more = errors.length > 1 ? ' See Audit Log for full details.' : '';
  return ` — ${firstMsg}.${more}`;
}

function formatCopyJobSummary(job) {
  if (job?.error) {
    return `Backup copy failed: ${job.error}`;
  }
  const res = job?.result;
  if (!res) {
    return null;
  }
  const skippedText = res.skipped?.length ? `, ${res.skipped.length} already backed up` : '';
  const cancelledText = res.cancelled ? ' (cancelled)' : '';
  const errCount = res.errors?.length || 0;
  const errDetails = formatErrorDetails(res.errors);
  return `Copied ${res.copied.length} file(s) with SHA-256 verification${skippedText}, ${errCount} error(s)${cancelledText}${errDetails}`;
}

function previewUrl(filePath) {
  return `/api/preview?path=${encodeURIComponent(filePath)}`;
}

async function api(url, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (options.body !== undefined && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }
  const response = await fetch(url, {
    ...options,
    headers,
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
  toast.setAttribute('role', 'status');

  const span = document.createElement('span');
  span.textContent = message;
  toast.appendChild(span);

  const actionsWrap = document.createElement('div');
  actionsWrap.className = 'toast-actions';
  const ttl = actionLabel ? 12000 : 7000;
  let dismissTimer = setTimeout(() => toast.remove(), ttl);

  if (actionLabel && onAction) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn btn-secondary btn-sm toast-action-btn';
    button.textContent = actionLabel;
    button.addEventListener('click', async () => {
      if (dismissTimer) {
        clearTimeout(dismissTimer);
        dismissTimer = null;
      }
      const prevText = button.textContent;
      button.disabled = true;
      button.textContent = /undo|restore/i.test(actionLabel) ? 'Restoring…' : 'Working…';
      try {
        await onAction();
        toast.remove();
      } catch (error) {
        showToast(error?.message || 'Action failed');
        button.disabled = false;
        button.textContent = prevText;
        dismissTimer = setTimeout(() => toast.remove(), 8000);
      }
    });
    actionsWrap.appendChild(button);
  }

  const dismissBtn = document.createElement('button');
  dismissBtn.type = 'button';
  dismissBtn.className = 'btn btn-ghost btn-xs';
  dismissBtn.setAttribute('aria-label', 'Dismiss notification');
  dismissBtn.textContent = '✕';
  dismissBtn.addEventListener('click', () => {
    if (dismissTimer) {
      clearTimeout(dismissTimer);
      dismissTimer = null;
    }
    toast.remove();
  });
  actionsWrap.appendChild(dismissBtn);

  toast.appendChild(actionsWrap);
  container.appendChild(toast);
}

function openConfirmDialog({
  title,
  message,
  warning = '',
  detail = '',
  confirmLabel = 'Confirm',
  confirmVariant = 'danger',
  triggerElement = null,
}) {
  const modal = document.getElementById('confirm-modal');
  const titleEl = document.getElementById('confirm-modal-title');
  const warningEl = document.getElementById('confirm-modal-warning');
  const msgEl = document.getElementById('confirm-modal-message');
  const detailEl = document.getElementById('confirm-modal-detail');
  const okBtn = document.getElementById('confirm-modal-ok');
  const cancelBtn = document.getElementById('confirm-modal-cancel');

  state.lastFocusedElement = triggerElement || document.activeElement;
  titleEl.textContent = title;
  if (warningEl) {
    if (warning) {
      warningEl.textContent = warning;
      warningEl.classList.remove('hidden');
    } else {
      warningEl.textContent = '';
      warningEl.classList.add('hidden');
    }
  }
  msgEl.textContent = message;
  if (detail) {
    detailEl.textContent = detail;
    detailEl.classList.remove('hidden');
  } else {
    detailEl.textContent = '';
    detailEl.classList.add('hidden');
  }
  okBtn.textContent = confirmLabel;
  okBtn.className = `btn ${confirmVariant === 'primary' ? 'btn-primary' : 'btn-danger'}`;
  modal.classList.remove('hidden');
  if (confirmVariant === 'danger') {
    cancelBtn.focus();
  } else {
    okBtn.focus();
  }

  return new Promise((resolve) => {
    state.confirmResolve = resolve;
  });
}

function closeConfirmDialog(accepted) {
  const modal = document.getElementById('confirm-modal');
  if (modal.classList.contains('hidden')) {
    return;
  }
  modal.classList.add('hidden');
  const resolve = state.confirmResolve;
  state.confirmResolve = null;
  if (state.lastFocusedElement && typeof state.lastFocusedElement.focus === 'function') {
    state.lastFocusedElement.focus();
  }
  if (resolve) {
    resolve(Boolean(accepted));
  }
}

function openLightbox(title, mediaUrl, isVideo) {
  const lightbox = document.getElementById('lightbox');
  const titleEl = document.getElementById('lightbox-title');
  const bodyEl = document.getElementById('lightbox-body');
  state.lastFocusedElement = document.activeElement;
  titleEl.textContent = title;
  bodyEl.innerHTML = isVideo
    ? `<video controls autoplay src="${escapeHtml(mediaUrl)}"></video>`
    : `<img src="${escapeHtml(mediaUrl)}" alt="${escapeHtml(title)}" />`;
  lightbox.classList.remove('hidden');
  document.getElementById('lightbox-close').focus();
}

function closeLightbox() {
  const lightbox = document.getElementById('lightbox');
  if (lightbox.classList.contains('hidden')) {
    return;
  }
  const bodyEl = document.getElementById('lightbox-body');
  const videoEl = bodyEl.querySelector('video');
  if (videoEl) {
    videoEl.pause();
    videoEl.removeAttribute('src');
    videoEl.load();
  }
  lightbox.classList.add('hidden');
  bodyEl.innerHTML = '';
  if (state.lastFocusedElement && typeof state.lastFocusedElement.focus === 'function') {
    state.lastFocusedElement.focus();
  }
}

function stripOuterQuotes(rawPath) {
  const trimmed = String(rawPath || '').trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function normalizeFolderKey(rawPath) {
  let cleaned = stripOuterQuotes(rawPath);
  if (!cleaned) {
    return '';
  }
  const isWin = (state.folderPicker.platform || state.meta?.platform) === 'win32';
  if (isWin) {
    cleaned = cleaned.replaceAll('/', '\\');
    const isUnc = cleaned.startsWith('\\\\');
    cleaned = isUnc
      ? `\\\\${cleaned.slice(2).replace(/\\+/g, '\\')}`
      : cleaned.replace(/\\+/g, '\\');
    if (/^[a-zA-Z]:\\*$/.test(cleaned)) {
      return `${cleaned[0].toLowerCase()}:\\`;
    }
    cleaned = cleaned.replace(/\\+$/, '');
    return cleaned.toLowerCase();
  }
  cleaned = cleaned.replace(/\/+/g, '/');
  if (cleaned === '/') {
    return '/';
  }
  return cleaned.replace(/\/+$/, '');
}

function formatChipPath(fullPath, maxLength = 48) {
  const text = String(fullPath || '');
  if (text.length <= maxLength) {
    return text;
  }
  const middleFallback = () => {
    const keepStart = Math.max(8, Math.floor((maxLength - 1) / 2));
    const keepEnd = Math.max(8, maxLength - 1 - keepStart);
    return `${text.slice(0, keepStart)}…${text.slice(-keepEnd)}`;
  };
  const sep = text.includes('\\') ? '\\' : '/';
  const parts = text.split(/[\\/]+/).filter(Boolean);
  if (parts.length <= 2) {
    return middleFallback();
  }
  const prefix = text.startsWith('\\\\')
    ? `\\\\${parts[0]}${sep}`
    : text.startsWith('/')
      ? `/${parts[0]}${sep}`
      : `${parts[0]}${sep}`;
  const tail = parts.slice(-2).join(sep);
  const candidate = `${prefix}…${sep}${tail}`;
  if (candidate.length <= maxLength) {
    return candidate;
  }
  const lastSegment = parts[parts.length - 1];
  const shortCandidate = `${prefix}…${sep}${lastSegment}`;
  if (shortCandidate.length <= maxLength) {
    return shortCandidate;
  }
  const remaining = maxLength - prefix.length - 2;
  if (remaining < 8) {
    return middleFallback();
  }
  return `${prefix}…${sep}${lastSegment.slice(-remaining)}`;
}

function setFolderPickerError(message = '') {
  const errorEl = document.getElementById('folder-picker-error');
  if (!message) {
    errorEl.textContent = '';
    errorEl.classList.add('hidden');
    return;
  }
  errorEl.textContent = message;
  errorEl.classList.remove('hidden');
}

function setFolderPickerNotice(message = '') {
  const noticeEl = document.getElementById('folder-picker-notice');
  if (!message) {
    noticeEl.textContent = '';
    noticeEl.classList.add('hidden');
    return;
  }
  noticeEl.textContent = message;
  noticeEl.classList.remove('hidden');
}

function syncFolderPickerListSelection() {
  const fp = state.folderPicker;
  const rows = document.querySelectorAll('#folder-picker-list .folder-picker-row');
  rows.forEach((row) => {
    const input = row.querySelector('.folder-picker-check');
    if (!input) {
      return;
    }
    const key = normalizeFolderKey(input.dataset.folderSelectPath || '');
    const isSelected = Boolean(key && fp.selected.has(key));
    input.checked = isSelected;
    row.classList.toggle('selected', isSelected);
  });
}

function renderFolderPickerSelection() {
  const fp = state.folderPicker;
  const chipsEl = document.getElementById('folder-picker-chips');
  const labelEl = document.getElementById('folder-picker-selected-label');
  const clearBtn = document.getElementById('folder-picker-clear-all');
  const applyBtn = document.getElementById('folder-picker-apply');
  const selectCurrentBtn = document.getElementById('folder-picker-select-current');

  const selectedValues = [...fp.selected.values()];
  const count = selectedValues.length;
  labelEl.textContent =
    fp.mode === 'single' ? (count > 0 ? 'Selected Folder' : 'No folder selected') : `Selected (${count})`;

  clearBtn.classList.toggle('hidden', fp.mode === 'single' || count === 0);

  if (fp.mode === 'single') {
    applyBtn.textContent = 'Use Selected Folder';
    applyBtn.disabled = count === 0;
  } else if (count > 0) {
    applyBtn.textContent = `Use Selected Folders (${count})`;
    applyBtn.disabled = false;
  } else if (fp.hadInitialSelection) {
    applyBtn.textContent = 'Clear Selection';
    applyBtn.disabled = false;
  } else {
    applyBtn.textContent = 'Use Selected Folders';
    applyBtn.disabled = true;
  }

  const currentKey = fp.currentPath ? normalizeFolderKey(fp.currentPath) : '';
  const currentSelected = Boolean(currentKey && fp.selected.has(currentKey));
  selectCurrentBtn.disabled = !fp.currentPath || (fp.mode === 'single' && currentSelected);
  selectCurrentBtn.setAttribute('aria-pressed', currentSelected ? 'true' : 'false');
  selectCurrentBtn.textContent = currentSelected ? '✓ Current Selected' : 'Select Current';

  if (count === 0) {
    const emptyHint =
      fp.mode === 'single'
        ? 'No folder selected yet. Choose a folder above or click "Select Current".'
        : 'No folders selected yet. Check folders above or click "Select Current".';
    chipsEl.innerHTML = `<span class="muted">${emptyHint}</span>`;
    return;
  }

  chipsEl.innerHTML = selectedValues
    .map(
      (folderPath) => `
      <span class="folder-chip" title="${escapeHtml(folderPath)}">
        <span class="folder-chip-text mono">${escapeHtml(formatChipPath(folderPath))}</span>
        <button
          type="button"
          class="folder-chip-remove"
          data-folder-remove-path="${escapeHtml(folderPath)}"
          aria-label="Remove ${escapeHtml(folderPath)}"
        >✕</button>
      </span>
    `,
    )
    .join('');
}

function renderFolderPickerQuickBar() {
  const fp = state.folderPicker;
  const quickEl = document.getElementById('folder-picker-quick');
  const currentKey = fp.currentPath ? normalizeFolderKey(fp.currentPath) : '';
  const items = [...fp.roots, ...fp.shortcuts];
  const seen = new Set();
  const deduped = [];
  for (const item of items) {
    const key = normalizeFolderKey(item.path);
    if (!seen.has(key)) {
      seen.add(key);
      deduped.push(item);
    }
  }
  quickEl.innerHTML = deduped
    .map((item) => {
      const active = normalizeFolderKey(item.path) === currentKey ? ' active' : '';
      return `<button type="button" class="folder-quick-btn${active}" data-folder-jump-path="${escapeHtml(item.path)}" title="${escapeHtml(item.path)}">${escapeHtml(item.label)}</button>`;
    })
    .join('');
}

function renderFolderPickerBreadcrumbs() {
  const fp = state.folderPicker;
  const el = document.getElementById('folder-picker-breadcrumbs');
  if (!fp.breadcrumbs.length) {
    el.innerHTML = '';
    return;
  }
  el.innerHTML = fp.breadcrumbs
    .map((crumb, idx) => {
      const isLast = idx === fp.breadcrumbs.length - 1;
      const sep = idx > 0 ? '<span class="folder-crumb-sep" aria-hidden="true">›</span>' : '';
      const currentAttr = isLast ? ' aria-current="location"' : '';
      return `${sep}<button type="button" class="folder-crumb-btn${isLast ? ' current' : ''}" data-folder-jump-path="${escapeHtml(crumb.path)}"${currentAttr}>${escapeHtml(crumb.label)}</button>`;
    })
    .join('');
}

function renderFolderPickerList() {
  const fp = state.folderPicker;
  const listEl = document.getElementById('folder-picker-list');
  const filterText = document.getElementById('folder-picker-filter').value.trim().toLowerCase();
  const visible = filterText
    ? fp.directories.filter((dir) => dir.name.toLowerCase().includes(filterText))
    : fp.directories;
  const truncNote = fp.truncated
    ? `<div class="muted mt-sm">Showing first ${fp.directories.length} of ${Number(fp.totalDirectories)} folders. Type a path above to jump directly.</div>`
    : '';

  if (visible.length === 0) {
    let emptyText;
    if (!fp.currentPath) {
      emptyText = 'Enter a valid folder path above or select a drive to browse.';
    } else if (filterText) {
      emptyText = fp.truncated
        ? `No matches in the first ${fp.directories.length} subfolders.`
        : 'No subfolders match your filter.';
    } else {
      emptyText = 'No subfolders in this directory. Click "Select Current" to pick this folder.';
    }
    listEl.innerHTML = `<div class="empty-state">${emptyText}</div>${truncNote}`;
    return;
  }

  const inputType = fp.mode === 'single' ? 'radio' : 'checkbox';
  const rowsHtml = visible
    .map((dir) => {
      const key = normalizeFolderKey(dir.path);
      const checked = fp.selected.has(key);
      return `
        <div class="folder-picker-row${checked ? ' selected' : ''}">
          <div class="folder-picker-row-main">
            <input
              type="${inputType}"
              name="folder-picker-selection"
              class="folder-picker-check"
              data-folder-select-path="${escapeHtml(dir.path)}"
              aria-label="Select ${escapeHtml(dir.name)}"
              ${checked ? 'checked' : ''}
            />
            <button
              type="button"
              class="folder-picker-open-btn"
              data-folder-open-path="${escapeHtml(dir.path)}"
              title="Open ${escapeHtml(dir.path)}"
            >📁 ${escapeHtml(dir.name)}</button>
          </div>
          <button
            type="button"
            class="btn btn-ghost btn-xs"
            data-folder-open-path="${escapeHtml(dir.path)}"
            tabindex="-1"
            aria-hidden="true"
          >Open →</button>
        </div>
      `;
    })
    .join('');

  listEl.innerHTML = rowsHtml + truncNote;
}

function toggleFolderPickerPath(folderPath) {
  const fp = state.folderPicker;
  const cleaned = stripOuterQuotes(folderPath);
  const key = normalizeFolderKey(cleaned);
  if (!key) {
    return;
  }
  if (fp.mode === 'single') {
    fp.selected.clear();
    fp.selected.set(key, cleaned);
  } else if (fp.selected.has(key)) {
    fp.selected.delete(key);
  } else {
    fp.selected.set(key, cleaned);
  }
  syncFolderPickerListSelection();
  renderFolderPickerSelection();
}

function ensureFocusInsideFolderPicker() {
  const modal = document.getElementById('folder-picker-modal');
  if (modal.classList.contains('hidden')) {
    return;
  }
  const active = document.activeElement;
  if (!active || !modal.contains(active) || active.disabled || active.closest('.hidden') || active.offsetParent === null) {
    document.getElementById('folder-picker-path').focus();
  }
}

async function browseFolderPicker(
  targetPath = '',
  { fallbackToDefault = false, includeRoots = false, refreshRoots = false, keepNotice = false } = {},
) {
  const fp = state.folderPicker;
  if (fp.abortController) {
    fp.abortController.abort();
  }
  const controller = new AbortController();
  fp.abortController = controller;
  const reqId = (fp.requestSeq += 1);
  const showHidden = document.getElementById('folder-picker-show-hidden').checked;
  const listEl = document.getElementById('folder-picker-list');
  setFolderPickerError('');
  if (!keepNotice) {
    setFolderPickerNotice('');
  }
  listEl.innerHTML = '<div class="empty-state">Loading folders...</div>';

  const shouldIncludeRoots = includeRoots || refreshRoots || (fp.roots.length === 0 && fp.shortcuts.length === 0);
  const params = new URLSearchParams();
  if (targetPath) {
    params.set('path', targetPath);
  }
  if (showHidden) {
    params.set('showHidden', 'true');
  }
  if (!shouldIncludeRoots) {
    params.set('includeRoots', 'false');
  }
  if (refreshRoots) {
    params.set('refreshRoots', 'true');
  }

  try {
    const data = await api(`/api/fs/browse?${params.toString()}`, { signal: controller.signal });
    if (reqId !== fp.requestSeq) {
      return;
    }
    if (data.platform && data.platform !== fp.platform) {
      fp.platform = data.platform;
      const rekeyed = new Map();
      for (const value of fp.selected.values()) {
        const key = normalizeFolderKey(value);
        if (key && !rekeyed.has(key)) {
          rekeyed.set(key, value);
        }
      }
      fp.selected = rekeyed;
    }
    fp.currentPath = data.currentPath || '';
    fp.parentPath = data.parentPath || null;
    fp.breadcrumbs = data.breadcrumbs || [];
    if (Array.isArray(data.roots)) {
      fp.roots = data.roots;
    }
    if (Array.isArray(data.shortcuts)) {
      fp.shortcuts = data.shortcuts;
    }
    fp.directories = data.directories || [];
    fp.totalDirectories = data.totalDirectories || 0;
    fp.truncated = Boolean(data.truncated);

    document.getElementById('folder-picker-path').value = fp.currentPath;
    document.getElementById('folder-picker-up').disabled = !fp.parentPath;
    document.getElementById('folder-picker-filter').value = '';

    renderFolderPickerQuickBar();
    renderFolderPickerBreadcrumbs();
    renderFolderPickerList();
    renderFolderPickerSelection();
    ensureFocusInsideFolderPicker();
  } catch (error) {
    if (error?.name === 'AbortError' || reqId !== fp.requestSeq) {
      return;
    }
    if (fallbackToDefault && targetPath) {
      setFolderPickerNotice(`Folder unavailable (${targetPath}) — showing default folder instead.`);
      await browseFolderPicker('', {
        fallbackToDefault: false,
        includeRoots: true,
        refreshRoots,
        keepNotice: true,
      });
      return;
    }
    const stillViewing = fp.currentPath ? ` — still viewing ${fp.currentPath}` : '';
    setFolderPickerError(`${error.message}${stillViewing}`);
    renderFolderPickerList();
    renderFolderPickerSelection();
    ensureFocusInsideFolderPicker();
  } finally {
    if (fp.abortController === controller) {
      fp.abortController = null;
    }
  }
}

function openFolderPicker({ targetInputId, mode = 'multi', title = 'Select Folders', triggerElement = null }) {
  const targetEl = document.getElementById(targetInputId);
  if (!targetEl) {
    return;
  }
  const fp = state.folderPicker;
  if (fp.abortController) {
    fp.abortController.abort();
    fp.abortController = null;
  }
  state.lastFocusedElement = triggerElement || document.activeElement;
  fp.targetInputId = targetInputId;
  fp.mode = mode === 'single' ? 'single' : 'multi';
  fp.platform = state.meta?.platform || fp.platform;
  fp.currentPath = '';
  fp.parentPath = null;
  fp.breadcrumbs = [];
  fp.roots = [];
  fp.shortcuts = [];
  fp.directories = [];
  fp.totalDirectories = 0;
  fp.truncated = false;
  fp.selected.clear();

  const existingPaths = fp.mode === 'single' ? [targetEl.value.trim()].filter(Boolean) : parseLines(targetEl.value);
  for (const rawPath of existingPaths) {
    const cleaned = stripOuterQuotes(rawPath);
    const key = normalizeFolderKey(cleaned);
    if (key && !fp.selected.has(key)) {
      fp.selected.set(key, cleaned);
    }
  }
  fp.hadInitialSelection = fp.selected.size > 0;

  document.getElementById('folder-picker-title').textContent = title;
  document.getElementById('folder-picker-path').value = '';
  document.getElementById('folder-picker-up').disabled = true;
  document.getElementById('folder-picker-quick').innerHTML = '';
  document.getElementById('folder-picker-breadcrumbs').innerHTML = '';
  document.getElementById('folder-picker-filter').value = '';
  document.getElementById('folder-picker-show-hidden').checked = false;
  setFolderPickerNotice('');
  setFolderPickerError('');
  renderFolderPickerSelection();

  const modal = document.getElementById('folder-picker-modal');
  modal.classList.remove('hidden');
  document.getElementById('folder-picker-path').focus();

  const startPath = existingPaths[0] ? stripOuterQuotes(existingPaths[0]) : '';
  browseFolderPicker(startPath, { fallbackToDefault: Boolean(startPath), includeRoots: true });
}

function closeFolderPicker() {
  const modal = document.getElementById('folder-picker-modal');
  if (modal.classList.contains('hidden')) {
    return;
  }
  modal.classList.add('hidden');
  if (state.folderPicker.abortController) {
    state.folderPicker.abortController.abort();
    state.folderPicker.abortController = null;
  }
  state.folderPicker.requestSeq += 1;
  if (state.lastFocusedElement && typeof state.lastFocusedElement.focus === 'function') {
    state.lastFocusedElement.focus();
  }
}

function applyFolderPicker() {
  const fp = state.folderPicker;
  const targetEl = fp.targetInputId ? document.getElementById(fp.targetInputId) : null;
  if (!targetEl) {
    closeFolderPicker();
    return;
  }
  const chosen = [...fp.selected.values()];
  if (fp.mode === 'single') {
    targetEl.value = chosen[0] || '';
  } else {
    targetEl.value = chosen.join('\n');
  }
  targetEl.dispatchEvent(new Event('input', { bubbles: true }));
  closeFolderPicker();
  showToast(
    chosen.length > 0
      ? `Selected ${chosen.length} folder(s) — click Save Settings to persist`
      : 'Cleared folder selection — click Save Settings to persist',
  );
}

function copyTextToClipboard(text) {
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    navigator.clipboard
      .writeText(text)
      .then(() => showToast('Path copied to clipboard'))
      .catch(() => showToast(text));
    return;
  }
  showToast(text);
}

function switchExactView(viewName, { load = true } = {}) {
  const nextView = viewName === 'folders' || viewName === 'pairs' ? viewName : 'groups';
  state.exactView = nextView;
  document.querySelectorAll('.exact-subtab').forEach((btn) => {
    const active = btn.dataset.exactView === nextView;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
    btn.setAttribute('tabindex', active ? '0' : '-1');
  });
  document.querySelectorAll('.exact-view').forEach((panel) => {
    panel.classList.toggle('active', panel.id === `exact-view-${nextView}`);
  });
  const isGroupsView = nextView === 'groups';
  document.getElementById('btn-soft-delete-all-suggested')?.classList.toggle('hidden', !isGroupsView);
  document.getElementById('btn-bulk-clean-matching')?.classList.toggle('hidden', !isGroupsView);
  if (load && state.activeTab === 'exact-duplicates') {
    if (nextView === 'groups') {
      loadExactDuplicates(false);
    } else {
      loadDuplicateFolders(false);
    }
  }
}

function switchBackupView(viewName, { load = false } = {}) {
  const validViews = new Set(['missing', 'relocated', 'backup-only', 'mirror']);
  const nextView = validViews.has(viewName) ? viewName : 'missing';
  state.backupView = nextView;
  document.querySelectorAll('.subtab[data-backup-view]').forEach((btn) => {
    const active = btn.dataset.backupView === nextView;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
    btn.setAttribute('tabindex', active ? '0' : '-1');
  });
  document.querySelectorAll('.backup-view').forEach((panel) => {
    panel.classList.toggle('active', panel.id === `backup-view-${nextView}`);
  });
  if (load && state.activeTab === 'backup' && nextView === 'mirror') {
    loadBackupMirrorPlan('reset');
  }
}

function switchTab(tabName, { preserveQueue = false } = {}) {
  const tabChanged = state.activeTab !== tabName;
  state.activeTab = tabName;
  if (tabChanged) {
    window.scrollTo(0, 0);
  }
  document.querySelectorAll('.nav-item').forEach((btn) => {
    const active = btn.dataset.tab === tabName;
    btn.classList.toggle('active', active);
    if (active) {
      btn.setAttribute('aria-current', 'page');
    } else {
      btn.removeAttribute('aria-current');
    }
  });
  document.querySelectorAll('.tab-panel').forEach((panel) => {
    panel.classList.toggle('active', panel.id === `tab-${tabName}`);
  });

  if (tabName === 'overview') {
    loadOverview();
  } else if (tabName === 'exact-duplicates') {
    if (state.exactView === 'groups') {
      loadExactDuplicates(false);
      loadDuplicateFolders(false, { silent: true });
    } else if (!(preserveQueue && state.folderSetQueued.size > 0 && state.foldersData.length > 0)) {
      loadDuplicateFolders(false);
    }
  } else if (tabName === 'visual-duplicates') {
    loadVisualDuplicates();
  } else if (tabName === 'backup') {
    loadBackupValidation('reset');
    loadBackupMirrorPlan('reset');
  } else if (tabName === 'quarantine') {
    loadQuarantine();
  } else if (tabName === 'audit') {
    loadAuditLogs(false);
  } else if (tabName === 'settings') {
    loadSettings();
  }
}

function formatDuration(ms) {
  const totalSec = Math.max(0, Math.floor(Number(ms || 0) / 1000));
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hours > 0) {
    return `${hours}h ${String(mins).padStart(2, '0')}m`;
  }
  if (mins > 0) {
    return `${mins}m ${String(secs).padStart(2, '0')}s`;
  }
  return `${secs}s`;
}

function formatScopeLabel(scope) {
  if (scope === 'source') {
    return 'PC folders';
  }
  if (scope === 'backup') {
    return 'Backup folders';
  }
  return 'PC & Backup folders';
}

function getResumableScanKey(resumable) {
  if (!resumable) {
    return null;
  }
  return `${resumable.scope}:${resumable.status}:${resumable.startedAt || ''}:${resumable.finishedAt || ''}`;
}

function updateScanButtonsState() {
  const busy = Boolean(state.isScanning || state.scanStarting);
  const hasSource = (state.config?.sourceFolders || []).length > 0;
  const hasBackup = (state.config?.backupFolders || []).length > 0;
  const btnSource = document.getElementById('btn-scan-source');
  const btnBackup = document.getElementById('btn-scan-backup');
  const btnAll = document.getElementById('btn-scan-all');
  const btnBackupRescan = document.getElementById('btn-backup-rescan');
  const btnResume = document.getElementById('btn-resume-scan');

  if (btnSource) {
    btnSource.disabled = busy || !hasSource;
  }
  if (btnBackup) {
    btnBackup.disabled = busy || !hasBackup;
  }
  if (btnAll) {
    btnAll.disabled = busy || (!hasSource && !hasBackup);
  }
  if (btnBackupRescan) {
    btnBackupRescan.disabled = busy || (!hasSource && !hasBackup);
  }
  if (btnResume) {
    btnResume.disabled = busy;
  }
  syncBulkDeleteButtonsDisabled();
}

function renderScanStats(parts) {
  const statsEl = document.getElementById('scan-banner-stats');
  if (!statsEl) {
    return;
  }
  statsEl.innerHTML = parts.map((part) => `<span class="scan-stat">${escapeHtml(part)}</span>`).join('');
}

function stopScanPolling() {
  if (state.scanPollTimer) {
    clearTimeout(state.scanPollTimer);
    state.scanPollTimer = null;
  }
  state.scanPollingActive = false;
  state.scanPollSeq += 1;
  state.scanPollFailures = 0;
}

function moveFocusToActiveTabFallback(preferredElement = null) {
  if (preferredElement && !preferredElement.disabled && !preferredElement.closest('.hidden') && preferredElement.offsetParent !== null) {
    preferredElement.focus();
    return;
  }
  const activePanel = document.querySelector('.tab-panel.active');
  const fallback =
    activePanel?.querySelector('button:not(:disabled), [href], input:not(:disabled)') ||
    document.querySelector('.nav-item.active');
  if (fallback && typeof fallback.focus === 'function') {
    fallback.focus();
  }
}

function updateResumeBanner(resumableScan, activeScan) {
  const banner = document.getElementById('scan-resume-banner');
  if (!banner) {
    return;
  }
  const key = getResumableScanKey(resumableScan);
  if (activeScan?.running || !resumableScan || (key && state.dismissedResumeKey === key)) {
    const focusInside = banner.contains(document.activeElement);
    banner.classList.add('hidden');
    if (focusInside) {
      const cancelBtn = activeScan?.running ? document.getElementById('btn-cancel-scan') : null;
      moveFocusToActiveTabFallback(cancelBtn);
    }
    return;
  }

  const scopeLabel = formatScopeLabel(resumableScan.scope);
  const statusVerb =
    resumableScan.status === 'cancelled'
      ? 'was cancelled'
      : resumableScan.status === 'interrupted'
        ? 'was interrupted'
        : resumableScan.status === 'unavailable'
          ? 'could not reach configured folder(s)'
          : 'stopped with an error';

  document.getElementById('scan-resume-title').textContent = `Previous ${scopeLabel} scan ${statusVerb}`;
  if (resumableScan.status === 'unavailable' && !resumableScan.indexedSoFar && !resumableScan.discoveredFiles) {
    document.getElementById('scan-resume-detail').textContent =
      'Configured folder(s) were disconnected or unavailable. Reconnect your drive and click Resume Scan — existing cache was preserved.';
  } else {
    const progressPart =
      resumableScan.discoveredFiles > 0
        ? `${Number(resumableScan.indexedSoFar).toLocaleString()} / ${Number(resumableScan.discoveredFiles).toLocaleString()} files indexed`
        : `${Number(resumableScan.indexedSoFar).toLocaleString()} files indexed`;
    const cachePart =
      resumableScan.hashedFiles > 0
        ? `${Number(resumableScan.hashedFiles).toLocaleString()} newly hashed saved to cache`
        : 'existing cache preserved';
    document.getElementById('scan-resume-detail').textContent =
      `${progressPart} (${cachePart}). Resume to finish without re-hashing cached files.`;
  }
  banner.classList.remove('hidden');
}

function showScanCompletionToast(activeScan) {
  if (!activeScan) {
    return;
  }
  if (activeScan.error) {
    showToast(`Scan failed: ${activeScan.error}`);
    return;
  }
  const results = Array.isArray(activeScan.results) ? activeScan.results : [];
  if (results.length === 0) {
    return;
  }
  const anyCancelled = results.some((r) => r.status === 'cancelled');
  const allUnavailable = results.every((r) => r.status === 'unavailable');
  const anyUnavailable = results.some((r) => r.status === 'unavailable' || (r.unavailableRoots?.length || 0) > 0);
  const totalIndexed = results.reduce((sum, r) => sum + Number(r.totalFiles || 0), 0);
  const totalHashed = results.reduce((sum, r) => sum + Number(r.hashedFiles || 0), 0);
  const totalReused = results.reduce((sum, r) => sum + Number(r.reusedFiles || 0), 0);
  const totalErrors = results.reduce((sum, r) => sum + (r.errors?.length || 0), 0);

  if (anyCancelled) {
    showToast(
      `Scan stopped — ${totalHashed.toLocaleString()} new hash(es) saved to cache (${totalReused.toLocaleString()} cached). Click Resume Scan anytime to continue.`,
    );
    return;
  }
  if (allUnavailable) {
    showToast('Scan skipped — configured folder(s) are currently unavailable. Existing cache was preserved.');
    return;
  }
  if (anyUnavailable) {
    showToast(
      `Scan finished with unavailable folder(s): ${totalIndexed.toLocaleString()} files indexed (${totalHashed.toLocaleString()} newly hashed, ${totalReused.toLocaleString()} cached).`,
    );
    return;
  }
  if (totalErrors > 0) {
    showToast(`Scan finished with ${totalErrors} read error(s) — see Recent Scan History.`);
    return;
  }
  showToast(
    `Scan complete: ${totalIndexed.toLocaleString()} files (${totalHashed.toLocaleString()} newly hashed, ${totalReused.toLocaleString()} reused from cache)`,
  );
}

function updateScanBanner(activeScan, resumableScan = undefined) {
  const banner = document.getElementById('scan-banner');
  const progressBar = document.getElementById('scan-progress-bar');
  const percentEl = document.getElementById('scan-banner-percent');
  const fileProgressEl = document.getElementById('scan-banner-file-progress');
  const detailEl = document.getElementById('scan-banner-detail');
  const cancelBtn = document.getElementById('btn-cancel-scan');

  state.isScanning = Boolean(activeScan?.running);
  if (resumableScan !== undefined) {
    state.resumableScan = resumableScan;
  }
  updateScanButtonsState();

  if (!activeScan || !activeScan.running) {
    const focusInsideScanBanner = banner.contains(document.activeElement);
    state.scanCancelRequested = false;
    banner.classList.add('hidden');
    banner.classList.remove('scan-banner-paused');
    if (fileProgressEl) {
      fileProgressEl.textContent = '';
      fileProgressEl.classList.add('hidden');
    }
    if (cancelBtn) {
      cancelBtn.disabled = false;
      cancelBtn.textContent = 'Cancel & Save Progress';
    }
    updateResumeBanner(state.resumableScan, activeScan);
    if (focusInsideScanBanner) {
      moveFocusToActiveTabFallback(document.getElementById('btn-resume-scan'));
    }
    const hadPoller = Boolean(state.scanPollingActive || state.scanPollTimer);
    stopScanPolling();
    const finishedKey = activeScan?.finishedAt || null;
    if (hadPoller && finishedKey && finishedKey !== state.lastScanFinishedAt) {
      state.lastScanFinishedAt = finishedKey;
      showScanCompletionToast(activeScan);
      refreshActiveTab();
    }
    return;
  }

  banner.classList.remove('hidden');
  banner.classList.remove('scan-banner-paused');
  if (cancelBtn) {
    const cancelling = Boolean(activeScan.cancelling || state.scanCancelRequested);
    cancelBtn.disabled = cancelling;
    cancelBtn.textContent = cancelling ? 'Stopping & Saving…' : 'Cancel & Save Progress';
  }
  updateResumeBanner(state.resumableScan, activeScan);

  const p = activeScan.progress;
  const scopeStep =
    activeScan.scopeCount > 1 ? `Step ${Math.min(activeScan.scopeIndex + 1, activeScan.scopeCount)}/${activeScan.scopeCount}: ` : '';
  const verbPrefix = activeScan.resumed ? 'Resuming' : 'Scanning';
  const currentScopeKey = p?.scope || activeScan.scopesToRun?.[activeScan.scopeIndex] || activeScan.requestedScope;
  const scopeLabel = formatScopeLabel(currentScopeKey);

  if (!p) {
    document.getElementById('scan-banner-title').textContent = `${scopeStep}Starting ${scopeLabel} scan...`;
    progressBar.removeAttribute('value');
    percentEl.textContent = 'Starting…';
    renderScanStats(['Preparing scan...']);
    if (fileProgressEl) {
      fileProgressEl.textContent = '';
      fileProgressEl.classList.add('hidden');
    }
    detailEl.textContent = '';
    detailEl.title = '';
    return;
  }

  const elapsedMs =
    typeof p.elapsedMs === 'number' && Number.isFinite(p.elapsedMs)
      ? Math.max(0, p.elapsedMs)
      : Math.max(0, Date.now() - Date.parse(activeScan.startedAt || p.lastUpdatedAt || new Date().toISOString()));
  const staleSec = p.lastUpdatedAt ? Math.max(0, Math.floor((Date.now() - Date.parse(p.lastUpdatedAt)) / 1000)) : 0;
  const activityText = staleSec <= 2 ? 'Active' : `Updated ${staleSec}s ago`;

  if (p.phase === 'discovering') {
    document.getElementById('scan-banner-title').textContent =
      `${scopeStep}Discovering ${scopeLabel}... (${Number(p.discoveredFiles || 0).toLocaleString()} files · ${formatBytes(p.totalBytes || 0)})`;
    progressBar.removeAttribute('value');
    percentEl.textContent = 'Discovering…';
    renderScanStats([`Elapsed: ${formatDuration(elapsedMs)}`, `Errors: ${Number(p.errorCount || 0)}`, activityText]);
    if (fileProgressEl) {
      fileProgressEl.textContent = '';
      fileProgressEl.classList.add('hidden');
    }
    detailEl.textContent = p.currentPath || '';
    detailEl.title = p.currentPath || '';
    return;
  }

  const pct = typeof p.percent === 'number' && Number.isFinite(p.percent) ? Math.max(0, Math.min(100, p.percent)) : 0;
  progressBar.setAttribute('value', String(pct));
  const displayPct = p.phase === 'scanning' && pct < 100 ? Math.min(99, Math.floor(pct)) : Math.round(pct);
  percentEl.textContent = `${displayPct}%`;

  if (p.phase === 'finalizing') {
    document.getElementById('scan-banner-title').textContent = `${scopeStep}Finalizing ${scopeLabel} index...`;
  } else {
    const fileCountText =
      p.discoveredFiles > 0
        ? `${Number(p.processedFiles || p.totalFiles || 0).toLocaleString()} / ${Number(p.discoveredFiles).toLocaleString()} files`
        : `${Number(p.totalFiles || 0).toLocaleString()} files`;
    const byteText =
      p.totalBytes > 0 ? ` · ${formatBytes(p.processedBytes || 0)} / ${formatBytes(p.totalBytes)}` : '';
    document.getElementById('scan-banner-title').textContent = `${scopeStep}${verbPrefix} ${scopeLabel} (${fileCountText}${byteText})`;
  }

  const statParts = [
    `Newly hashed: ${Number(p.hashedFiles || 0).toLocaleString()}`,
    `Cached: ${Number(p.reusedFiles || 0).toLocaleString()}`,
  ];
  if (p.filesPerSec > 0) {
    statParts.push(`Rate: ${p.filesPerSec} files/s`);
  }
  if (p.bytesPerSec > 0) {
    statParts.push(`Hash speed: ${formatBytes(p.bytesPerSec)}/s`);
  }
  statParts.push(`Elapsed: ${formatDuration(elapsedMs)}`);
  if (typeof p.etaMs === 'number' && Number.isFinite(p.etaMs) && p.etaMs > 0 && pct < 100) {
    statParts.push(`ETA: ~${formatDuration(p.etaMs)}`);
  }
  if (p.errorCount > 0) {
    statParts.push(`Errors: ${Number(p.errorCount).toLocaleString()}`);
  }
  statParts.push(activityText);
  renderScanStats(statParts);

  if (fileProgressEl) {
    if (p.phase === 'scanning' && p.currentFileSize >= 1024 * 1024 && p.currentFileBytes > 0) {
      fileProgressEl.textContent = `${formatBytes(p.currentFileBytes)} / ${formatBytes(p.currentFileSize)}`;
      fileProgressEl.classList.remove('hidden');
    } else {
      fileProgressEl.textContent = '';
      fileProgressEl.classList.add('hidden');
    }
  }
  detailEl.textContent = p.currentPath || '';
  detailEl.title = p.currentPath || '';
}

function startScanPolling() {
  if (state.scanPollingActive) {
    return;
  }
  state.scanPollingActive = true;
  state.scanPollFailures = 0;
  const pollSeq = ++state.scanPollSeq;

  const scheduleNext = (delayMs) => {
    if (!state.scanPollingActive || pollSeq !== state.scanPollSeq) {
      return;
    }
    state.scanPollTimer = setTimeout(pollOnce, delayMs);
  };

  const pollOnce = async () => {
    state.scanPollTimer = null;
    if (!state.scanPollingActive || pollSeq !== state.scanPollSeq) {
      return;
    }
    try {
      const data = await api('/api/scan/status');
      if (!state.scanPollingActive || pollSeq !== state.scanPollSeq) {
        return;
      }
      state.scanPollFailures = 0;
      updateScanBanner(data.activeScan, data.resumableScan);
      if (data.activeScan?.running && state.scanPollingActive && pollSeq === state.scanPollSeq) {
        scheduleNext(350);
      }
    } catch {
      if (!state.scanPollingActive || pollSeq !== state.scanPollSeq) {
        return;
      }
      state.scanPollFailures += 1;
      const banner = document.getElementById('scan-banner');
      if (state.scanPollFailures >= 5) {
        const focusInsideScanBanner = Boolean(banner?.contains(document.activeElement));
        stopScanPolling();
        state.isScanning = false;
        state.scanCancelRequested = false;
        if (banner) {
          banner.classList.add('hidden');
          banner.classList.remove('scan-banner-paused');
        }
        updateScanButtonsState();
        if (focusInsideScanBanner) {
          moveFocusToActiveTabFallback();
        }
        showToast('Lost connection to companion server while polling scan progress.');
        return;
      }
      if (state.scanPollFailures >= 2 && banner) {
        banner.classList.add('scan-banner-paused');
        renderScanStats(['Connection lost — retrying…']);
      }
      scheduleNext(state.scanPollFailures >= 2 ? 1000 : 600);
    }
  };

  scheduleNext(350);
}

function updateCopyBanner(activeCopyJob) {
  const banner = document.getElementById('copy-banner');
  const copyBtn = document.getElementById('btn-copy-missing');
  if (!activeCopyJob || !activeCopyJob.running) {
    banner.classList.add('hidden');
    if (copyBtn) {
      const hasBackup = state.backupReport?.backupAvailability?.some((item) => item.available);
      const hasMissing = (state.backupReport?.summary?.missingCount || 0) > 0;
      copyBtn.disabled = Boolean(state.bulkDeleteRunning || (state.backupReport && (!hasBackup || !hasMissing)));
    }
    if (state.copyPollTimer) {
      clearInterval(state.copyPollTimer);
      state.copyPollTimer = null;
      const summaryMsg = formatCopyJobSummary(activeCopyJob);
      if (summaryMsg) {
        showToast(summaryMsg);
      }
      refreshActiveTab();
    }
    if (typeof updateBackupMirrorActionButton === 'function') {
      updateBackupMirrorActionButton();
    }
    return;
  }

  banner.classList.remove('hidden');
  if (copyBtn) {
    copyBtn.disabled = true;
  }
  const p = activeCopyJob.progress || {};
  document.getElementById('copy-banner-title').textContent =
    `Copying missing files to backup... (${p.processed || 0}/${p.total || 0} processed, ${p.copiedCount || 0} copied, ${p.errorCount || 0} errors)`;
  document.getElementById('copy-banner-detail').textContent = p.currentPath || '';
  if (typeof updateBackupMirrorActionButton === 'function') {
    updateBackupMirrorActionButton();
  }
}

function startCopyPolling() {
  if (state.copyPollTimer) {
    return;
  }
  state.copyPollTimer = setInterval(async () => {
    try {
      const data = await api('/api/backup/copy-status');
      updateCopyBanner(data.activeCopyJob);
    } catch {
      clearInterval(state.copyPollTimer);
      state.copyPollTimer = null;
      if (typeof updateBackupMirrorActionButton === 'function') {
        updateBackupMirrorActionButton();
      }
    }
  }, 500);
  if (typeof updateBackupMirrorActionButton === 'function') {
    updateBackupMirrorActionButton();
  }
}

function showBulkDeleteCompletionToast(job) {
  if (!job) {
    return;
  }
  const isBackupScope = job.scope === 'backup' || job.result?.scope === 'backup';
  if (job.error) {
    showToast(`${isBackupScope ? 'Backup mirror-delete' : 'Bulk soft-delete'} failed: ${job.error}`);
    return;
  }
  const result = job.result;
  if (!result) {
    return;
  }
  const count = Number(result.deletedCount || 0);
  const removedFolderCount = Number(result.removedFolderCount || 0);
  const errCount = Number(result.errorCount || 0);
  const folderNote =
    removedFolderCount > 0 ? ` and removed ${removedFolderCount.toLocaleString()} empty folder(s)` : '';
  const cancelNote = result.cancelled ? ' (cancelled early)' : '';
  const errDetails = errCount > 0 ? formatErrorDetails(result.errors) : '';
  const immichNote = result.immichScanTriggered
    ? ' & triggered Immich scan'
    : result.immichScanError
      ? ` (Immich rescan failed: ${result.immichScanError})`
      : '';
  let msg;
  if (isBackupScope) {
    msg =
      errCount > 0
        ? `Quarantined ${count.toLocaleString()} file(s) on external backup drive (.immich-companion-quarantine)${folderNote}, ${errCount.toLocaleString()} error(s)${cancelNote}${errDetails}`
        : `Quarantined ${count.toLocaleString()} file(s) on external backup drive (.immich-companion-quarantine)${folderNote}${cancelNote}.`;
  } else {
    const targetLabel = result.mode === 'recycle-bin' ? 'Recycle Bin' : 'Quarantine';
    msg =
      errCount > 0
        ? `Bulk soft-deleted ${count.toLocaleString()} file(s)${folderNote}, ${errCount.toLocaleString()} error(s)${cancelNote}${immichNote}${errDetails}`
        : `Bulk soft-deleted ${count.toLocaleString()} file(s) to ${targetLabel}${folderNote}${cancelNote}${immichNote}.`;
  }

  if (result.mode === 'quarantine' && count > 0 && result.batchId) {
    showToast(msg, 'Undo Batch', async () => {
      const res = await api('/api/quarantine/restore-batch', {
        method: 'POST',
        body: JSON.stringify({ batchId: result.batchId }),
      });
      for (const item of res.restored || []) {
        state.visualDeletedPaths.delete(item.originalPath);
      }
      const errNote = res.errors?.length ? `, ${res.errors.length} error(s)${formatErrorDetails(res.errors)}` : '';
      showToast(`Restored ${res.restored.length.toLocaleString()} file(s) to original paths${errNote}`);
      refreshActiveTab();
    });
  } else {
    showToast(msg);
  }
}

function syncBulkDeleteButtonsDisabled() {
  const busy = state.bulkDeleteRunning || state.bulkDeletePlanning || state.exactDeleting;
  const bulkMatchBtn = document.getElementById('btn-bulk-clean-matching');
  if (bulkMatchBtn) {
    const filteredGroups = Number(state.exactSummary?.filteredGroups || 0);
    bulkMatchBtn.disabled = busy || state.exactLoading || state.isScanning || filteredGroups === 0;
  }
  document.querySelectorAll('.btn-clean-folder, .btn-clean-pair, .btn-folder-choice, .btn-pair-choice').forEach((btn) => {
    btn.disabled = busy || state.isScanning;
  });
  document.querySelectorAll('.btn-clean-folder-set').forEach((btn) => {
    btn.disabled = busy || state.isScanning || btn.dataset.hasDeletions !== 'true';
  });
  document.querySelectorAll('.folder-set-queue-cb').forEach((cb) => {
    cb.disabled = busy || state.isScanning || cb.dataset.hasDeletions !== 'true';
  });
  if (typeof updateFolderBatchActionBar === 'function') {
    updateFolderBatchActionBar();
  }
  const copyBtn = document.getElementById('btn-copy-missing');
  if (copyBtn) {
    const hasBackup = state.backupReport?.backupAvailability?.some((item) => item.available);
    const hasMissing = (state.backupReport?.summary?.missingCount || 0) > 0;
    copyBtn.disabled = Boolean(
      state.bulkDeleteRunning || state.copyPollTimer || (state.backupReport && (!hasBackup || !hasMissing)),
    );
  }
  updateBulkExactButton();
  setExactResolveButtonsDisabled(state.exactDeleting || state.bulkDeleteRunning);
  if (typeof updateBackupMirrorActionButton === 'function') {
    updateBackupMirrorActionButton();
  }
}

function stopBulkDeletePolling() {
  if (state.bulkDeletePollTimer) {
    clearTimeout(state.bulkDeletePollTimer);
    state.bulkDeletePollTimer = null;
  }
  state.bulkDeletePollingActive = false;
  state.bulkDeletePollSeq += 1;
  state.bulkDeletePollFailures = 0;
}

function updateBulkDeleteBanner(activeDeleteJob) {
  const banner = document.getElementById('bulk-delete-banner');
  const titleEl = document.getElementById('bulk-delete-banner-title');
  const progressBar = document.getElementById('bulk-delete-progress-bar');
  const detailEl = document.getElementById('bulk-delete-banner-detail');
  const cancelBtn = document.getElementById('btn-cancel-bulk-delete');
  if (!banner) {
    return;
  }

  if (!activeDeleteJob || !activeDeleteJob.running) {
    const bannerHadFocus = banner.contains(document.activeElement) || state.bulkDeleteCancelHadFocus;
    const wasRunning = state.bulkDeleteRunning;
    state.bulkDeleteRunning = false;
    state.bulkDeleteCancelRequested = false;
    state.bulkDeleteCancelHadFocus = false;
    banner.classList.add('hidden');
    banner.classList.remove('scan-banner-paused');
    if (cancelBtn) {
      cancelBtn.disabled = false;
      cancelBtn.textContent = 'Cancel';
    }
    stopBulkDeletePolling();
    syncBulkDeleteButtonsDisabled();
    if (bannerHadFocus) {
      const stableTarget =
        state.activeTab === 'exact-duplicates'
          ? document.querySelector('.exact-subtab.active')
          : state.activeTab === 'backup'
            ? document.querySelector('.subtab[data-backup-view].active')
            : null;
      moveFocusToActiveTabFallback(stableTarget);
    }
    if (
      wasRunning &&
      activeDeleteJob?.finishedAt &&
      activeDeleteJob.finishedAt !== state.lastHandledDeleteJobFinishedAt
    ) {
      state.lastHandledDeleteJobFinishedAt = activeDeleteJob.finishedAt;
      showBulkDeleteCompletionToast(activeDeleteJob);
      refreshActiveTab();
    }
    return;
  }

  state.bulkDeleteRunning = true;
  state.bulkDeleteMode = activeDeleteJob.mode || state.config?.softDeleteMode || 'quarantine';
  state.bulkDeleteScope = activeDeleteJob.scope === 'backup' ? 'backup' : 'source';
  const isBackupScope = state.bulkDeleteScope === 'backup';
  banner.classList.remove('hidden');
  banner.classList.remove('scan-banner-paused');
  const p = activeDeleteJob.progress || {};
  const processed = Number(p.processedFiles || 0);
  const total = Math.max(1, Number(p.totalFiles || activeDeleteJob.totalFiles || 1));
  const deleted = Number(p.deletedFiles || 0);
  const errors = Number(p.errorCount || 0);
  const completedBytes = Number(p.completedBytes || 0);
  const totalBytes = Number(activeDeleteJob.totalBytes || 0);
  const pct = Math.min(100, Math.round((processed / total) * 100));

  if (progressBar) {
    progressBar.max = total;
    progressBar.value = Math.min(total, processed);
  }
  const errSuffix = errors > 0 ? `, ${errors.toLocaleString()} errors` : '';
  if (isBackupScope) {
    titleEl.textContent = activeDeleteJob.cancelling
      ? `Stopping backup mirror-delete… (${deleted.toLocaleString()} / ${total.toLocaleString()} moved)`
      : `Mirror-deleting on external backup drive (${pct}% · ${processed.toLocaleString()} / ${total.toLocaleString()} files · ${formatBytes(completedBytes)} / ${formatBytes(totalBytes)}${errSuffix})`;
  } else {
    titleEl.textContent = activeDeleteJob.cancelling
      ? `Stopping bulk soft-delete… (${deleted.toLocaleString()} / ${total.toLocaleString()} moved)`
      : `Bulk soft-deleting duplicates (${pct}% · ${processed.toLocaleString()} / ${total.toLocaleString()} files · ${formatBytes(completedBytes)} / ${formatBytes(totalBytes)}${errSuffix})`;
  }
  const detailText = p.currentFile ? splitFilePath(p.currentFile).name : activeDeleteJob.summaryLabel || '';
  detailEl.textContent = detailText;
  detailEl.title = p.currentFile || activeDeleteJob.summaryLabel || '';
  if (cancelBtn) {
    cancelBtn.disabled = Boolean(activeDeleteJob.cancelling || state.bulkDeleteCancelRequested);
    cancelBtn.textContent = activeDeleteJob.cancelling || state.bulkDeleteCancelRequested ? 'Stopping…' : 'Cancel';
  }
  syncBulkDeleteButtonsDisabled();
}

function startBulkDeletePolling() {
  if (state.bulkDeletePollingActive) {
    return;
  }
  state.bulkDeletePollingActive = true;
  state.bulkDeletePollFailures = 0;
  const pollSeq = ++state.bulkDeletePollSeq;

  const scheduleNext = (delayMs) => {
    if (!state.bulkDeletePollingActive || pollSeq !== state.bulkDeletePollSeq) {
      return;
    }
    state.bulkDeletePollTimer = setTimeout(tick, delayMs);
  };

  const tick = async () => {
    state.bulkDeletePollTimer = null;
    if (!state.bulkDeletePollingActive || pollSeq !== state.bulkDeletePollSeq) {
      return;
    }
    try {
      const data = await api('/api/soft-delete/status');
      if (!state.bulkDeletePollingActive || pollSeq !== state.bulkDeletePollSeq) {
        return;
      }
      state.bulkDeletePollFailures = 0;
      updateBulkDeleteBanner(data.activeDeleteJob);
      if (data.activeDeleteJob?.running && state.bulkDeletePollingActive && pollSeq === state.bulkDeletePollSeq) {
        scheduleNext(350);
      }
    } catch {
      if (!state.bulkDeletePollingActive || pollSeq !== state.bulkDeletePollSeq) {
        return;
      }
      state.bulkDeletePollFailures += 1;
      const banner = document.getElementById('bulk-delete-banner');
      const detailEl = document.getElementById('bulk-delete-banner-detail');
      const cancelBtn = document.getElementById('btn-cancel-bulk-delete');
      if (state.bulkDeletePollFailures >= 5) {
        const bannerHadFocus = Boolean(banner?.contains(document.activeElement) || state.bulkDeleteCancelHadFocus);
        const lostScope = state.bulkDeleteScope;
        stopBulkDeletePolling();
        state.bulkDeleteRunning = false;
        state.bulkDeleteCancelRequested = false;
        state.bulkDeleteCancelHadFocus = false;
        if (banner) {
          banner.classList.add('hidden');
          banner.classList.remove('scan-banner-paused');
        }
        if (cancelBtn) {
          cancelBtn.disabled = false;
          cancelBtn.textContent = 'Cancel';
        }
        syncBulkDeleteButtonsDisabled();
        if (bannerHadFocus) {
          const stableTarget =
            state.activeTab === 'exact-duplicates'
              ? document.querySelector('.exact-subtab.active')
              : state.activeTab === 'backup'
                ? document.querySelector('.subtab[data-backup-view].active')
                : null;
          moveFocusToActiveTabFallback(stableTarget);
        }
        showToast(
          lostScope === 'backup'
            ? 'Lost connection to companion server while polling backup mirror-delete progress.'
            : 'Lost connection to companion server while polling bulk soft-delete progress.',
        );
        return;
      }
      if (state.bulkDeletePollFailures >= 2 && banner) {
        banner.classList.add('scan-banner-paused');
        if (detailEl) {
          detailEl.textContent = 'Connection lost — retrying…';
        }
      }
      scheduleNext(state.bulkDeletePollFailures >= 2 ? 1000 : 600);
    }
  };

  scheduleNext(250);
}

async function triggerScan(scope, { resume = false } = {}) {
  if (state.scanStarting || state.isScanning) {
    return;
  }
  const startedFromResume = Boolean(document.getElementById('scan-resume-banner')?.contains(document.activeElement));
  let triggerFailed = false;
  state.scanStarting = true;
  state.scanCancelRequested = false;
  updateScanButtonsState();
  try {
    const payload = resume ? (scope ? { scope, resume: true } : { resume: true }) : { scope };
    const started = await api('/api/scan', { method: 'POST', body: JSON.stringify(payload) });
    state.dismissedResumeKey = null;
    saveDismissedResumeKey(null);
    const activeScopeLabel = formatScopeLabel(started.scope || scope);
    const status = await api('/api/scan/status');
    updateScanBanner(status.activeScan, status.resumableScan);
    if (status.activeScan?.running) {
      if (startedFromResume) {
        moveFocusToActiveTabFallback(document.getElementById('btn-cancel-scan'));
      }
      showToast(resume ? `Resuming ${activeScopeLabel} scan (reusing cached hashes)` : `Started ${activeScopeLabel} scan`);
      startScanPolling();
    } else {
      if (startedFromResume) {
        moveFocusToActiveTabFallback();
      }
      if (status.activeScan?.finishedAt && status.activeScan.finishedAt !== state.lastScanFinishedAt) {
        state.lastScanFinishedAt = status.activeScan.finishedAt;
        showScanCompletionToast(status.activeScan);
      }
      refreshActiveTab();
    }
  } catch (error) {
    triggerFailed = true;
    showToast(error.message);
    if (resume) {
      try {
        const status = await api('/api/scan/status');
        updateScanBanner(status.activeScan, status.resumableScan);
      } catch {}
    }
  } finally {
    state.scanStarting = false;
    updateScanButtonsState();
    if (startedFromResume && triggerFailed) {
      moveFocusToActiveTabFallback(document.getElementById('btn-resume-scan'));
    }
  }
}

function refreshActiveTab() {
  loadBadgesOnly();
  if (state.activeTab === 'settings') {
    return;
  }
  switchTab(state.activeTab);
}

function applyBadges(badges) {
  document.getElementById('nav-badge-exact').textContent = String(badges.exactGroups ?? 0);
  document.getElementById('nav-badge-quarantine').textContent = String(badges.quarantineActiveCount ?? 0);
  document.getElementById('nav-badge-audit').textContent = String(badges.auditTotalCount ?? 0);
  const backupBadge = document.getElementById('nav-badge-backup');
  if (!badges.totalSourceFiles) {
    backupBadge.textContent = '-';
  } else {
    backupBadge.textContent = badges.missingBackupCount === 0 ? 'OK' : String(badges.missingBackupCount);
  }
  const mirrorBadge = document.getElementById('backup-mirror-badge');
  if (mirrorBadge && typeof badges.pendingMirrorCount === 'number') {
    mirrorBadge.textContent = String(badges.pendingMirrorCount);
  }
}

async function loadBadgesOnly() {
  try {
    const badges = await api('/api/badges');
    applyBadges(badges);
  } catch {}
}

function updateImmichSidebar(immich) {
  const dot = document.getElementById('sidebar-immich-dot');
  const label = document.getElementById('sidebar-immich-label');
  dot.className = 'dot';
  if (immich?.connected && immich?.authValid) {
    dot.classList.add('dot-green');
    label.textContent = `Immich v${immich.version || '?'} connected`;
  } else if (immich?.connected && immich?.authStatus === 'forbidden') {
    dot.classList.add('dot-yellow');
    label.textContent = 'Immich online (API key lacks scopes)';
  } else if (immich?.connected && immich?.authStatus === 'unauthorized') {
    dot.classList.add('dot-yellow');
    label.textContent = 'Immich online (invalid API key)';
  } else if (immich?.connected) {
    dot.classList.add('dot-yellow');
    label.textContent = 'Immich online (set API key)';
  } else {
    dot.classList.add('dot-red');
    label.textContent = 'Immich offline';
  }
}

async function loadOverview() {
  const reqId = ++state.overviewRequestSeq;
  try {
    const [overview, cfgRes] = await Promise.all([api('/api/overview'), api('/api/config')]);
    if (reqId !== state.overviewRequestSeq) {
      return;
    }
    state.config = cfgRes.config;
    state.meta = cfgRes.meta;
    document.getElementById('open-immich-link').href = state.config.immichUrl || 'http://localhost:2283';

    applyBadges({
      exactGroups: overview.duplicateSummary.totalGroups,
      quarantineActiveCount: overview.quarantine.activeCount,
      missingBackupCount: overview.missingBackupCount,
      totalSourceFiles: overview.sourceStats.totalFiles,
      auditTotalCount: overview.auditSummary?.totalCount ?? 0,
      pendingMirrorCount: overview.pendingMirrorCount ?? 0,
    });
    updateImmichSidebar(overview.immich);
    if (!state.scanStarting && !state.scanPollingActive) {
      updateScanBanner(overview.activeScan, overview.resumableScan ?? null);
      if (overview.activeScan?.running) {
        startScanPolling();
      }
    }
    if (!state.copyPollTimer) {
      updateCopyBanner(overview.activeCopyJob);
      if (overview.activeCopyJob?.running) {
        startCopyPolling();
      }
    }
    if (!state.bulkDeletePollingActive) {
      updateBulkDeleteBanner(overview.activeDeleteJob);
      if (overview.activeDeleteJob?.running) {
        startBulkDeletePolling();
      }
    }

    const hasSource = (state.config.sourceFolders || []).length > 0;
    updateScanButtonsState();

    const onboardingEl = document.getElementById('overview-onboarding');
    if (!hasSource) {
      onboardingEl.className = 'status-banner status-info onboarding-banner';
      onboardingEl.innerHTML = `
        <div>
          <strong>Welcome! Add your PC photo folders to get started.</strong>
          <div class="muted">Configure folders like <code>${escapeHtml(state.meta?.defaultPicturesDir || 'C:\\Users\\You\\Pictures')}</code> and your external backup drive.</div>
        </div>
        <div class="inline-controls">
          <button type="button" class="btn btn-primary btn-sm" id="btn-quick-add-pictures">Add Default Pictures Folder</button>
          <button type="button" class="btn btn-secondary btn-sm" data-goto="settings">Open Settings</button>
        </div>
      `;
    } else {
      onboardingEl.className = 'hidden';
      onboardingEl.innerHTML = '';
    }

    const recycleNote =
      overview.quarantine.recycleBinCount > 0
        ? ` · ${overview.quarantine.recycleBinCount} sent to Windows Recycle Bin`
        : '';
    const mirrorNote =
      Number(overview.pendingMirrorCount || 0) > 0
        ? ` · ${Number(overview.pendingMirrorCount).toLocaleString()} PC deletion(s) pending mirror`
        : '';

    document.getElementById('overview-kpis').innerHTML = `
      <div class="kpi-card">
        <div class="kpi-label">PC Media Indexed</div>
        <div class="kpi-value" id="kpi-pc-media">${Number(overview.sourceStats.totalFiles).toLocaleString()}</div>
        <div class="kpi-sub">${formatBytes(overview.sourceStats.totalBytes)} · ${Number(overview.sourceStats.imageCount).toLocaleString()} photos, ${Number(overview.sourceStats.videoCount).toLocaleString()} videos</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Exact Duplicate Groups</div>
        <div class="kpi-value" id="kpi-exact-groups">${Number(overview.duplicateSummary.totalGroups).toLocaleString()}</div>
        <div class="kpi-sub">${Number(overview.duplicateSummary.totalExtraCopies).toLocaleString()} extra copies · ${formatBytes(overview.duplicateSummary.totalReclaimableBytes)} reclaimable</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">External Backup Indexed</div>
        <div class="kpi-value" id="kpi-backup-media">${Number(overview.backupStats.totalFiles).toLocaleString()}</div>
        <div class="kpi-sub">${formatBytes(overview.backupStats.totalBytes)} · ${Number(overview.backupStats.uniqueHashes).toLocaleString()} unique files${escapeHtml(mirrorNote)}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Soft-Deleted Quarantine</div>
        <div class="kpi-value" id="kpi-quarantine-active">${Number(overview.quarantine.activeCount).toLocaleString()}</div>
        <div class="kpi-sub">${formatBytes(overview.quarantine.activeBytes)} awaiting review or purge${escapeHtml(recycleNote)}</div>
      </div>
    `;

    const renderFolderRows = (label, list) => {
      if (!list || list.length === 0) {
        return `<p class="muted">No ${escapeHtml(label)} configured yet. Open Settings to add folders.</p>`;
      }
      return list
        .map(
          (item) => `
            <div class="folder-row">
              <span class="mono break-all">${escapeHtml(item.path)}</span>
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
                `<div class="immich-lib-row"><strong>${escapeHtml(lib.name)}</strong> · ${escapeHtml(String(Number(lib.assetCount || 0)))} assets <div class="mono muted">${escapeHtml((lib.importPaths || []).join(', '))}</div></div>`,
            )
            .join('')
        : immich.authError
          ? `<p class="muted">${escapeHtml(immich.authError)}</p>`
          : '<p class="muted">Add your Immich URL and API key in Settings to sync external libraries and load ML visual duplicates.</p>';

    const immichStatusText =
      immich.connected && immich.authValid
        ? `Connected · v${escapeHtml(immich.version)}`
        : immich.connected && immich.authStatus === 'forbidden'
          ? 'Reachable · API Key Lacks Permissions (403)'
          : immich.connected && immich.authStatus === 'unauthorized'
            ? 'Reachable · Invalid API Key (401)'
            : immich.connected
              ? 'Reachable · API Key Needed'
              : 'Not Reachable';

    document.getElementById('overview-immich').innerHTML = `
      <div class="immich-status-head">
        <span class="pill ${immich.connected && immich.authValid ? 'pill-green' : immich.connected ? 'pill-yellow' : 'pill-red'}">
          ${immichStatusText}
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
                <th>Progress</th>
                <th>Hashed</th>
                <th>Cached</th>
                <th>Removed</th>
                <th>Errors</th>
                <th>Started</th>
              </tr>
            </thead>
            <tbody>
              ${overview.latestScans
                .map((scan) => {
                  const errCount = Number(scan.errorCount || 0);
                  const statusClass =
                    scan.status === 'completed' && errCount === 0
                      ? 'pill-green'
                      : scan.status === 'running'
                        ? 'pill-blue'
                        : scan.status === 'cancelled' ||
                            scan.status === 'interrupted' ||
                            scan.status === 'unavailable' ||
                            (scan.status === 'completed' && errCount > 0)
                          ? 'pill-yellow'
                          : 'pill-red';
                  const indexed = Number(scan.totalFiles || 0);
                  const discovered = Number(scan.discoveredFiles || 0);
                  const progressCell =
                    discovered > 0 && discovered !== indexed
                      ? `${indexed.toLocaleString()} / ${discovered.toLocaleString()}`
                      : indexed.toLocaleString();
                  const errCell =
                    errCount > 0 && Array.isArray(scan.errors) && scan.errors.length > 0
                      ? `<details class="error-details"><summary>${errCount} error(s)</summary><ul class="error-list">${scan.errors
                          .slice(0, 10)
                          .map((e) => `<li class="mono break-all">${escapeHtml(e.path)}: ${escapeHtml(e.message)}</li>`)
                          .join('')}</ul></details>`
                      : String(errCount);
                  return `
                <tr>
                  <td><strong>${escapeHtml(scan.scope)}</strong></td>
                  <td><span class="pill ${statusClass}">${escapeHtml(scan.status)}</span></td>
                  <td>${progressCell}</td>
                  <td>${Number(scan.hashedFiles || 0).toLocaleString()}</td>
                  <td>${Number(scan.reusedFiles || 0).toLocaleString()}</td>
                  <td>${Number(scan.removedFiles || 0).toLocaleString()}</td>
                  <td>${errCell}</td>
                  <td>${escapeHtml(formatDate(scan.startedAt))}</td>
                </tr>`;
                })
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

function getBulkExactSelectionStats() {
  const paths = [];
  let totalBytes = 0;
  let emptyKeepGroups = 0;
  let affectedGroups = 0;
  for (const group of state.exactGroups) {
    const keepSet = state.exactSelections.has(group.sha256)
      ? state.exactSelections.get(group.sha256)
      : new Set([group.suggestedKeepPath]);
    if (keepSet.size === 0) {
      emptyKeepGroups += 1;
    }
    let groupDeleteCount = 0;
    for (const file of group.files) {
      if (!keepSet.has(file.path)) {
        paths.push(file.path);
        totalBytes += Number(file.size || 0);
        groupDeleteCount += 1;
      }
    }
    if (groupDeleteCount > 0) {
      affectedGroups += 1;
    }
  }
  return { paths, totalBytes, emptyKeepGroups, affectedGroups };
}

function updateBulkExactButton() {
  const btn = document.getElementById('btn-soft-delete-all-suggested');
  const bulkMatchBtn = document.getElementById('btn-bulk-clean-matching');
  if (bulkMatchBtn) {
    const filteredGroups = Number(state.exactSummary?.filteredGroups || 0);
    bulkMatchBtn.disabled =
      state.bulkDeleteRunning ||
      state.bulkDeletePlanning ||
      state.exactDeleting ||
      state.exactLoading ||
      state.isScanning ||
      filteredGroups === 0;
    if (!state.bulkDeletePlanning) {
      bulkMatchBtn.textContent =
        filteredGroups > 0
          ? `Bulk Clean All ${filteredGroups.toLocaleString()} Matching…`
          : 'Bulk Clean All Matching…';
    }
  }
  if (!btn) {
    return;
  }
  if (state.exactDeleting) {
    btn.disabled = true;
    if (state.exactDeletingLabel) {
      btn.textContent = state.exactDeletingLabel;
    }
    return;
  }
  const { paths, totalBytes } = getBulkExactSelectionStats();
  const filteredGroups = Number(state.exactSummary?.filteredGroups || 0);
  const isPaginated = filteredGroups > state.exactGroups.length;
  btn.disabled = state.exactLoading || state.bulkDeleteRunning || state.bulkDeletePlanning || paths.length === 0;
  btn.textContent =
    paths.length > 0
      ? isPaginated
        ? `Soft-Delete ${paths.length.toLocaleString()} Loaded Unchecked (${formatBytes(totalBytes)})`
        : `Soft-Delete ${paths.length.toLocaleString()} Unchecked (${formatBytes(totalBytes)})`
      : 'Soft-Delete Unchecked Extras';
}

function setExactResolveButtonsDisabled(disabled) {
  document.querySelectorAll('#exact-groups-list .btn-resolve-group').forEach((btn) => {
    if (disabled) {
      btn.disabled = true;
    } else {
      const sha = btn.dataset.sha;
      const group = state.exactGroups.find((g) => g.sha256 === sha);
      const keepSet = state.exactSelections.get(sha) || new Set();
      const deleteCount = group ? group.files.filter((f) => !keepSet.has(f.path)).length : 0;
      btn.disabled = deleteCount === 0;
    }
  });
}

function renderExactSummaryBar() {
  const summaryBar = document.getElementById('exact-summary-bar');
  const summary = state.exactSummary;
  if (!summary) {
    if (summaryBar) {
      summaryBar.textContent = '';
    }
    return;
  }
  const navBadge = document.getElementById('nav-badge-exact');
  if (navBadge) {
    navBadge.textContent = String(summary.totalGroups);
  }
  const totalGroups = Number(summary.totalGroups || 0);
  const filteredGroups = Number(summary.filteredGroups || 0);
  const isFiltered = filteredGroups !== totalGroups;
  const filteredText = isFiltered
    ? `${filteredGroups.toLocaleString()} matching (${totalGroups.toLocaleString()} total)`
    : `${totalGroups.toLocaleString()} total`;
  const extraCopies = Number(
    isFiltered ? (summary.filteredExtraCopies ?? summary.totalExtraCopies) : summary.totalExtraCopies,
  );
  const reclaimable = isFiltered
    ? (summary.filteredReclaimableBytes ?? summary.totalReclaimableBytes)
    : summary.totalReclaimableBytes;
  if (summaryBar) {
    summaryBar.textContent = `Showing ${state.exactGroups.length.toLocaleString()} of ${filteredText} exact duplicate groups · ${extraCopies.toLocaleString()} extra copies · ${formatBytes(reclaimable)} reclaimable`;
  }
}

function updateExactPaginationControls() {
  const pagination = document.getElementById('exact-pagination');
  const loadMoreBtn = document.getElementById('btn-exact-load-more');
  const summary = state.exactSummary;
  const remaining = summary ? Math.max(0, Number(summary.filteredGroups || 0) - state.exactOffset) : 0;
  const hasMore = Boolean(summary?.hasMore && remaining > 0);
  pagination.classList.toggle('hidden', !hasMore);
  if (loadMoreBtn) {
    loadMoreBtn.disabled = state.exactLoading || state.exactDeleting || state.bulkDeleteRunning;
    const nextBatch = Math.min(state.exactLimit, remaining);
    loadMoreBtn.textContent = state.exactLoading
      ? 'Loading…'
      : `Load ${nextBatch.toLocaleString()} More (${remaining.toLocaleString()} remaining)`;
  }
}

function focusFirstAppendedGroup(container, firstNewSelector, fallbackId) {
  const targetGroup = firstNewSelector ? container.querySelector(firstNewSelector) : null;
  const focusable =
    targetGroup?.querySelector('button:not([disabled]), input:not([disabled])') ||
    document.getElementById(fallbackId);
  if (focusable && typeof focusable.focus === 'function') {
    focusable.focus();
  }
}

async function loadExactDuplicates(append = false) {
  if (append && (state.exactLoading || state.exactDeleting || state.bulkDeleteRunning)) {
    return;
  }
  if (!append) {
    clearTimeout(state.exactSearchTimer);
    state.exactGroups = [];
    state.exactSummary = null;
    state.exactOffset = 0;
    state.exactError = null;
    state.exactSelections.clear();
  }
  const reqId = ++state.exactRequestSeq;
  const nextOffset = append ? state.exactOffset : 0;
  const paginationEl = document.getElementById('exact-pagination');
  const paginationHadFocus = append && Boolean(paginationEl && paginationEl.contains(document.activeElement));
  state.exactLoading = true;
  const refreshBtn = document.getElementById('btn-refresh-exact');
  if (refreshBtn) {
    refreshBtn.disabled = true;
  }
  updateBulkExactButton();
  updateExactPaginationControls();

  if (!append) {
    document.getElementById('exact-summary-bar').textContent = 'Loading exact duplicate groups...';
    document.getElementById('exact-groups-list').innerHTML =
      '<div class="card empty-state">Loading duplicate groups...</div>';
  }

  const params = new URLSearchParams({
    search: document.getElementById('exact-search').value.trim(),
    mediaType: document.getElementById('exact-media-type').value,
    onlyWithPreferred: String(document.getElementById('exact-only-preferred').checked),
    onlyCrossFolder: String(document.getElementById('exact-only-cross').checked),
    onlySameFolderCopyNames: String(Boolean(document.getElementById('exact-only-copy-names')?.checked)),
    limit: String(state.exactLimit),
    offset: String(nextOffset),
  });

  try {
    const data = await api(`/api/duplicates/exact?${params.toString()}`);
    if (reqId !== state.exactRequestSeq) {
      return;
    }

    state.exactError = null;
    state.exactSummary = data.summary;
    const newGroups = Array.isArray(data.groups) ? data.groups : [];
    state.exactOffset = nextOffset + newGroups.length;
    let firstAppendedSha = null;
    if (append) {
      const existingShas = new Set(state.exactGroups.map((g) => g.sha256));
      const uniqueNewGroups = newGroups.filter((g) => !existingShas.has(g.sha256));
      firstAppendedSha = uniqueNewGroups[0]?.sha256 || null;
      state.exactGroups = [...state.exactGroups, ...uniqueNewGroups];
      for (const group of uniqueNewGroups) {
        if (!state.exactSelections.has(group.sha256)) {
          state.exactSelections.set(group.sha256, new Set([group.suggestedKeepPath]));
        }
      }
      renderExactGroups({ append: true, newGroups: uniqueNewGroups });
    } else {
      state.exactGroups = newGroups;
      state.exactSelections.clear();
      for (const group of newGroups) {
        state.exactSelections.set(group.sha256, new Set([group.suggestedKeepPath]));
      }
      renderExactGroups({ append: false });
    }

    renderExactSummaryBar();
    const remainingAfter = Math.max(0, Number(data.summary.filteredGroups || 0) - state.exactOffset);
    if (paginationHadFocus && (!data.summary.hasMore || remainingAfter <= 0)) {
      const container = document.getElementById('exact-groups-list');
      const selector = firstAppendedSha ? `.dup-group[data-sha="${CSS.escape(firstAppendedSha)}"]` : '';
      focusFirstAppendedGroup(container, selector, 'btn-refresh-exact');
    }
  } catch (error) {
    if (reqId === state.exactRequestSeq) {
      if (!append) {
        state.exactError = error.message || 'Unknown error';
        state.exactGroups = [];
        state.exactSummary = null;
        state.exactOffset = 0;
        state.exactSelections.clear();
        document.getElementById('exact-summary-bar').textContent = '';
        document.getElementById('exact-groups-list').innerHTML =
          `<div class="card empty-state">Could not load exact duplicates: ${escapeHtml(error.message)}</div>`;
      }
      showToast(error.message);
    }
  } finally {
    if (reqId === state.exactRequestSeq) {
      state.exactLoading = false;
      if (refreshBtn && !state.foldersLoading) {
        refreshBtn.disabled = false;
      }
      updateBulkExactButton();
      updateExactPaginationControls();
    }
  }
}

function getFolderShortName(folderPath) {
  const parts = String(folderPath || '')
    .split(/[\\/]+/)
    .filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : String(folderPath || '');
}

function getFolderSetChoice(set) {
  let choice = state.folderSetChoices.get(set.setId);
  if (!choice) {
    choice = {
      keepFolders: new Set(Array.isArray(set.defaultKeepFolders) ? set.defaultKeepFolders : []),
      deleteFolders: new Set(Array.isArray(set.defaultDeleteFolders) ? set.defaultDeleteFolders : []),
    };
    state.folderSetChoices.set(set.setId, choice);
  }
  return choice;
}

function estimateFolderSetDeletion(set, choice) {
  let deleteFiles = 0;
  let deleteBytes = 0;
  let uniqueKeptCount = 0;
  let targetsPreferred = false;
  for (const folder of set.folders) {
    if (choice.deleteFolders.has(folder.folderPath)) {
      deleteFiles += Number(set.kind === 'competing' ? folder.sharedInSetFiles : folder.duplicateFiles || 0);
      deleteBytes += Number(set.kind === 'competing' ? folder.sharedInSetBytes : folder.duplicateBytes || 0);
      uniqueKeptCount += Number(folder.uniqueFiles || 0);
      if (folder.isPreferred || folder.containsPreferred) {
        targetsPreferred = true;
      }
    }
  }
  return {
    deleteFiles,
    deleteBytes,
    deleteFolderCount: choice.deleteFolders.size,
    keepFolderCount: choice.keepFolders.size,
    uniqueKeptCount,
    targetsPreferred,
  };
}

function buildFolderSetSelectionPayload(set, choice) {
  const deleteFolders = [...choice.deleteFolders];
  if (deleteFolders.length === 0) {
    return null;
  }
  const keepFolders = set.kind === 'competing' ? [...choice.keepFolders] : [];
  if (set.kind === 'competing' && keepFolders.length === 0) {
    return null;
  }
  return {
    keepFolders,
    deleteFolders,
    includeSubtrees: Boolean(set.includeSubtrees),
  };
}

function updateFolderBatchActionBar() {
  const bar = document.getElementById('folders-batch-bar');
  const summaryEl = document.getElementById('folders-batch-summary');
  const queueRecBtn = document.getElementById('btn-folders-queue-recommended');
  const clearBtn = document.getElementById('btn-folders-clear-queue');
  const applyBtn = document.getElementById('btn-folders-apply-batch');
  if (!bar) {
    return;
  }
  if (state.foldersData.length === 0) {
    bar.classList.add('hidden');
    return;
  }
  bar.classList.remove('hidden');

  const busy = state.bulkDeleteRunning || state.bulkDeletePlanning || state.exactDeleting || state.isScanning;
  let recommendedCount = 0;
  let queuedSetCount = 0;
  let queuedFiles = 0;
  let queuedBytes = 0;
  let queuedDeleteFolders = 0;

  for (const set of state.foldersData) {
    const choice = getFolderSetChoice(set);
    const est = estimateFolderSetDeletion(set, choice);
    if (est.deleteFolderCount > 0 && !est.targetsPreferred) {
      recommendedCount += 1;
    }
    if (state.folderSetQueued.has(set.setId) && est.deleteFolderCount > 0) {
      queuedSetCount += 1;
      queuedFiles += est.deleteFiles;
      queuedBytes += est.deleteBytes;
      queuedDeleteFolders += est.deleteFolderCount;
    }
  }

  if (summaryEl) {
    if (queuedSetCount > 0) {
      summaryEl.textContent = `${queuedSetCount.toLocaleString()} folder set(s) queued (${queuedDeleteFolders.toLocaleString()} target folder(s), ~${queuedFiles.toLocaleString()} duplicate file(s), ${formatBytes(queuedBytes)} reclaimable) — dry-run preview shown before moving anything.`;
    } else {
      summaryEl.textContent =
        'Choose Keep (green) or Delete (red) on each folder, then apply one card or queue multiple cards into a single batch.';
    }
  }

  if (queueRecBtn) {
    queueRecBtn.disabled = busy || state.foldersLoading || recommendedCount === 0;
    queueRecBtn.textContent = `Queue Recommended (${recommendedCount.toLocaleString()})`;
  }
  if (clearBtn) {
    clearBtn.disabled = busy || state.foldersLoading || queuedSetCount === 0;
  }
  if (applyBtn) {
    applyBtn.disabled = busy || state.foldersLoading || queuedSetCount === 0;
    applyBtn.textContent =
      queuedSetCount > 0
        ? `Apply Queued Batch (${queuedSetCount.toLocaleString()} Set${queuedSetCount === 1 ? '' : 's'} · ~${queuedFiles.toLocaleString()} Files · ${formatBytes(queuedBytes)})`
        : 'Apply Queued Batch (0)';
  }
}

function updateFoldersPaginationControls() {
  const pagination = document.getElementById('folders-pagination');
  const loadMoreBtn = document.getElementById('btn-folders-load-more');
  if (!pagination) {
    return;
  }
  const summary = state.foldersSummary;
  const totalFiltered = Number(summary?.filteredFolderSets ?? summary?.filteredFolders ?? 0);
  const remaining = summary ? Math.max(0, totalFiltered - state.foldersOffset) : 0;
  const hasMore = Boolean((summary?.hasMoreSets ?? summary?.hasMore) && remaining > 0);
  pagination.classList.toggle('hidden', !hasMore);
  if (loadMoreBtn) {
    loadMoreBtn.disabled = state.foldersLoading || state.bulkDeleteRunning;
    const nextBatch = Math.min(state.foldersLimit, remaining);
    loadMoreBtn.textContent = state.foldersLoading
      ? 'Loading…'
      : `Load ${nextBatch.toLocaleString()} More (${remaining.toLocaleString()} remaining)`;
  }
}

function renderFolderSampleStripHtml(sampleFiles) {
  if (!state.exactShowPreviews || !Array.isArray(sampleFiles) || sampleFiles.length === 0) {
    return '';
  }
  return `<div class="folder-sample-strip">${sampleFiles
    .map((sample) => {
      const pUrl = previewUrl(sample.path);
      if (sample.previewable && sample.mediaType === 'video') {
        return `<button type="button" class="folder-sample-thumb" data-preview-url="${escapeHtml(pUrl)}" data-preview-title="${escapeHtml(sample.path)}" data-preview-video="true" aria-label="Preview video ${escapeHtml(sample.fileName)}">▶ VID</button>`;
      }
      if (sample.previewable) {
        return `<button type="button" class="folder-sample-thumb" data-preview-url="${escapeHtml(pUrl)}" data-preview-title="${escapeHtml(sample.path)}" data-preview-video="false" aria-label="Preview ${escapeHtml(sample.fileName)}"><img src="${escapeHtml(pUrl)}" loading="lazy" decoding="async" alt="${escapeHtml(sample.fileName)}" /></button>`;
      }
      const extMatch = /\.([^.]+)$/.exec(sample.fileName || '');
      const extLabel = extMatch ? extMatch[1].toUpperCase().slice(0, 6) : 'FILE';
      return `<span class="folder-sample-thumb" title="${escapeHtml(sample.fileName)}">${escapeHtml(extLabel)}</span>`;
    })
    .join('')}</div>`;
}

function renderDuplicateFolderCardHtml(set) {
  const busy = state.bulkDeleteRunning || state.bulkDeletePlanning || state.exactDeleting || state.isScanning;
  const choice = getFolderSetChoice(set);
  const est = estimateFolderSetDeletion(set, choice);
  const hasDeletions = est.deleteFolderCount > 0 && (set.kind !== 'competing' || est.keepFolderCount > 0);
  const isQueued = hasDeletions && state.folderSetQueued.has(set.setId);
  const isCompeting = set.kind === 'competing';

  const headerTitle = isCompeting
    ? `${set.folders.length.toLocaleString()} Competing Folders · ${Number(set.sharedUniqueHashes || 0).toLocaleString()} Shared File(s)`
    : 'Redundant Folder (Copies Spread Across Other Folders)';

  const statusPill = set.hasFullyRedundant
    ? '<span class="pill pill-blue">100% Redundant Copy</span>'
    : `<span class="pill pill-blue">${Number(set.maxDuplicatePercent || 0)}% Duplicated</span>`;

  const treePill =
    set.includeSubtrees && set.folders.some((f) => f.subfolderCount > 1)
      ? '<span class="pill pill-blue">Tree Rollup</span>'
      : '';

  let actionLabel = 'No Folders Marked to Delete';
  if (hasDeletions) {
    const dupWord = est.deleteFiles === 1 ? 'Duplicate' : 'Duplicates';
    if (isCompeting) {
      const upTo = set.folders.length > 2 ? 'up to ' : '';
      actionLabel = `Keep ${est.keepFolderCount} · Soft-Delete ${upTo}${est.deleteFiles.toLocaleString()} ${dupWord} in ${est.deleteFolderCount} Folder${est.deleteFolderCount === 1 ? '' : 's'} (${formatBytes(est.deleteBytes)})`;
    } else if (est.uniqueKeptCount > 0) {
      actionLabel = `Soft-Delete ${est.deleteFiles.toLocaleString()} ${dupWord} · Keep ${est.uniqueKeptCount.toLocaleString()} Unique`;
    } else {
      actionLabel = `Soft-Delete All ${est.deleteFiles.toLocaleString()} ${dupWord} (${formatBytes(est.deleteBytes)})`;
    }
  } else if (set.kind === 'redundant-folder') {
    actionLabel = 'Marked to Keep';
  }

  const rowsHtml = set.folders
    .map((folder) => {
      const isDelete = choice.deleteFolders.has(folder.folderPath);
      const rowStateClass = isDelete ? 'is-delete' : 'is-keep';
      const roleBadge = isDelete
        ? '<span class="pill pill-red">WILL DELETE</span>'
        : '<span class="pill pill-green">KEEP</span>';
      const prefPill = folder.isPreferred
        ? `<span class="pill pill-yellow">Preferred #${Number(folder.preferredRank)}</span>`
        : folder.containsPreferred
          ? '<span class="pill pill-yellow">Contains Preferred</span>'
          : '';
      const redundantPill = folder.isFullyRedundant
        ? '<span class="pill pill-blue">100% Redundant</span>'
        : `<span class="pill pill-blue">${folder.duplicatePercent}% Duplicated · ${folder.uniqueFiles.toLocaleString()} unique kept</span>`;
      const subfolderPill =
        folder.includeSubtrees && folder.subfolderCount > 1
          ? `<span class="pill pill-blue">${folder.subfolderCount.toLocaleString()} folders in tree</span>`
          : '';

      const targetFileCount = isCompeting ? Number(folder.sharedInSetFiles || 0) : Number(folder.duplicateFiles || 0);
      const targetByteCount = isCompeting ? Number(folder.sharedInSetBytes || 0) : Number(folder.duplicateBytes || 0);
      const rowDetail = isDelete
        ? folder.uniqueFiles > 0
          ? `${targetFileCount.toLocaleString()} duplicate file(s) will be soft-deleted (${formatBytes(targetByteCount)}) · ${folder.uniqueFiles.toLocaleString()} unique file(s) stay untouched`
          : `All ${targetFileCount.toLocaleString()} duplicate file(s) will be soft-deleted (${formatBytes(targetByteCount)}) · 0 unique files`
        : `${folder.totalFiles.toLocaleString()} total file(s) (${folder.duplicateFiles.toLocaleString()} shared · ${folder.uniqueFiles.toLocaleString()} unique) · Remains untouched`;

      const shortName = getFolderShortName(folder.folderPath);

      return `
        <div class="folder-choice-row ${rowStateClass}" data-folder-path="${escapeHtml(folder.folderPath)}">
          <div class="folder-choice-info">
            <div class="dup-pills">
              ${roleBadge}
              ${prefPill}
              ${redundantPill}
              ${subfolderPill}
            </div>
            <div class="folder-dup-path mono">${escapeHtml(folder.folderPath)}</div>
            <div class="muted">${rowDetail}</div>
          </div>
          <div class="folder-choice-toggle" role="group" aria-label="Choose keep or delete for ${escapeHtml(shortName)}">
            <button type="button" class="btn-folder-choice" data-set-id="${escapeHtml(set.setId)}" data-folder-path="${escapeHtml(folder.folderPath)}" data-choice="keep" aria-pressed="${!isDelete ? 'true' : 'false'}" ${busy ? 'disabled' : ''}>Keep</button>
            <button type="button" class="btn-folder-choice" title="Only duplicate files are soft-deleted. Unique files stay; folders left empty are removed." data-set-id="${escapeHtml(set.setId)}" data-folder-path="${escapeHtml(folder.folderPath)}" data-choice="delete" aria-pressed="${isDelete ? 'true' : 'false'}" ${busy ? 'disabled' : ''}>Delete</button>
          </div>
        </div>
      `;
    })
    .join('');

  const keptRefsHtml =
    !isCompeting && Array.isArray(set.counterpartFolders) && set.counterpartFolders.length > 0
      ? `<div class="folder-kept-refs">
          <div class="folder-kept-refs-title">Copies safely kept in ${Number(set.counterpartFolderCount || set.counterpartFolders.length).toLocaleString()} other folder(s):</div>
          <div class="mono">${set.counterpartFolders
            .map(
              (item) =>
                `${escapeHtml(item.folderPath)} (${item.sharedCount.toLocaleString()}${item.isPreferred ? ', Preferred' : ''})`,
            )
            .join(' · ')}</div>
        </div>`
      : '';

  const sampleStrip = renderFolderSampleStripHtml(set.sampleFiles);
  const cardStateClass = [
    est.targetsPreferred ? 'has-preferred' : '',
    isQueued ? 'is-queued' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return `
    <div class="folder-dup-card ${cardStateClass}" data-set-id="${escapeHtml(set.setId)}">
      <div class="folder-dup-head">
        <div class="folder-set-header-left">
          <div class="folder-set-header-top">
            <label class="checkbox-label folder-set-queue-label">
              <input type="checkbox" class="folder-set-queue-cb" data-set-id="${escapeHtml(set.setId)}" data-has-deletions="${hasDeletions ? 'true' : 'false'}" ${isQueued ? 'checked' : ''} ${busy || !hasDeletions ? 'disabled' : ''} />
              <span>Include in batch</span>
            </label>
            <strong>${headerTitle}</strong>
          </div>
          <div class="dup-pills">
            ${statusPill}
            ${treePill}
          </div>
        </div>
        <button type="button" class="btn btn-danger btn-sm btn-clean-folder-set" data-set-id="${escapeHtml(set.setId)}" data-has-deletions="${hasDeletions ? 'true' : 'false'}" ${busy || !hasDeletions ? 'disabled' : ''}>
          ${actionLabel}
        </button>
      </div>
      <div class="folder-choice-list">
        ${rowsHtml}
      </div>
      ${keptRefsHtml}
      ${sampleStrip}
    </div>
  `;
}

function rerenderFolderSetCardInPlace(setId, focusSelector = '') {
  const set = state.foldersData.find((item) => item.setId === setId);
  const existing = document.querySelector(`.folder-dup-card[data-set-id="${CSS.escape(setId)}"]`);
  if (!set || !existing) {
    return;
  }
  const wrapper = document.createElement('div');
  wrapper.innerHTML = renderDuplicateFolderCardHtml(set).trim();
  const replacement = wrapper.firstElementChild;
  if (!replacement) {
    return;
  }
  existing.replaceWith(replacement);
  if (focusSelector) {
    const focusEl = replacement.querySelector(focusSelector);
    if (focusEl && typeof focusEl.focus === 'function') {
      focusEl.focus();
    }
  }
  updateFolderBatchActionBar();
}

function renderDuplicateFolders({ append = false, newFolders = [] } = {}) {
  const container = document.getElementById('folders-list');
  if (!container) {
    return;
  }
  if (state.foldersData.length === 0) {
    const onlyRedundant = Boolean(document.getElementById('folders-only-redundant')?.checked);
    const total = Number(state.foldersSummary?.totalFolderSets ?? state.foldersSummary?.totalFoldersWithDuplicates ?? 0);
    if (total > 0 && onlyRedundant) {
      container.innerHTML = `<div class="card empty-state">
        <div>No 100% redundant folder sets match your filters. Uncheck "100% redundant only" to see partially duplicated folders.</div>
        <div class="empty-state-actions">
          <button type="button" class="btn btn-secondary btn-sm btn-clear-folder-filters">Clear Filters</button>
        </div>
      </div>`;
    } else if (total > 0) {
      container.innerHTML = `<div class="card empty-state">
        <div>0 of ${total.toLocaleString()} duplicate folder set(s) match your search filter.</div>
        <div class="empty-state-actions">
          <button type="button" class="btn btn-secondary btn-sm btn-clear-folder-filters">Clear Filters</button>
        </div>
      </div>`;
    } else {
      container.innerHTML =
        '<div class="card empty-state">No folders with cross-folder duplicates found. Files duplicated only inside the same folder can be cleaned with "Same-folder copy names" under Individual Groups.</div>';
    }
    updateFolderBatchActionBar();
    return;
  }
  if (append) {
    if (newFolders.length > 0) {
      container.insertAdjacentHTML('beforeend', newFolders.map(renderDuplicateFolderCardHtml).join(''));
    }
    updateFolderBatchActionBar();
    return;
  }
  container.innerHTML = state.foldersData.map(renderDuplicateFolderCardHtml).join('');
  updateFolderBatchActionBar();
}

function updatePairsPaginationControls() {
  const pagination = document.getElementById('pairs-pagination');
  const loadMoreBtn = document.getElementById('btn-pairs-load-more');
  if (!pagination) {
    return;
  }
  const summary = state.foldersSummary;
  const filteredTotal = Number(summary?.filteredPairs ?? summary?.totalPairs ?? 0);
  const remaining = summary ? Math.max(0, filteredTotal - state.pairsOffset) : 0;
  const hasMore = Boolean(summary?.hasMorePairs && remaining > 0);
  pagination.classList.toggle('hidden', !hasMore);
  if (loadMoreBtn) {
    loadMoreBtn.disabled = state.pairsLoading || state.foldersLoading || state.bulkDeleteRunning;
    const nextBatch = Math.min(state.pairsLimit, remaining);
    loadMoreBtn.textContent =
      state.pairsLoading || state.foldersLoading
        ? 'Loading…'
        : `Load ${nextBatch.toLocaleString()} More (${remaining.toLocaleString()} remaining)`;
  }
}

function getPairKey(pair) {
  return JSON.stringify([pair.folderA, pair.folderB]);
}

function renderFolderPairCardHtml(pair) {
  const busy = state.bulkDeleteRunning || state.bulkDeletePlanning || state.exactDeleting || state.isScanning;
  const pairKey = getPairKey(pair);
  const keepSide = state.pairChoices.get(pairKey) === 'B' ? 'B' : 'A';
  const keepFolder = keepSide === 'A' ? pair.folderA : pair.folderB;
  const deleteFolder = keepSide === 'A' ? pair.folderB : pair.folderA;
  const deleteFiles = keepSide === 'A' ? pair.filesInB : pair.filesInA;
  const deleteBytes = keepSide === 'A' ? pair.bytesInB : pair.bytesInA;
  const keepName = getFolderShortName(keepFolder);
  const deleteName = getFolderShortName(deleteFolder);

  return `
    <div class="folder-dup-card" data-pair-key="${escapeHtml(pairKey)}">
      <div class="folder-dup-head">
        <strong>${pair.sharedUniqueHashes.toLocaleString()} shared identical file(s)</strong>
        <span class="muted">${formatBytes(Math.max(pair.bytesInA, pair.bytesInB))} overlapping · choose which folder to keep</span>
      </div>
      <div class="folder-pair-grid">
        <div class="folder-pair-side ${keepSide === 'A' ? 'is-keep' : 'is-delete'}">
          <div class="folder-pair-side-top">
            <div class="dup-pills">
              <span class="pill ${keepSide === 'A' ? 'pill-green' : 'pill-red'}">${keepSide === 'A' ? 'KEEP' : 'WILL DELETE'}</span>
              ${pair.folderAIsPreferred ? `<span class="pill pill-yellow">Preferred #${Number(pair.folderAPreferredRank)}</span>` : ''}
            </div>
            <div class="folder-choice-toggle" role="group" aria-label="Choose keep or delete for ${escapeHtml(getFolderShortName(pair.folderA))}">
              <button type="button" class="btn-pair-choice" data-pair-key="${escapeHtml(pairKey)}" data-side="A" data-choice="keep" aria-pressed="${keepSide === 'A' ? 'true' : 'false'}" ${busy ? 'disabled' : ''}>Keep</button>
              <button type="button" class="btn-pair-choice" data-pair-key="${escapeHtml(pairKey)}" data-side="A" data-choice="delete" aria-pressed="${keepSide === 'B' ? 'true' : 'false'}" ${busy ? 'disabled' : ''}>Delete</button>
            </div>
          </div>
          <div class="folder-dup-path mono">${escapeHtml(pair.folderA)}</div>
          <div class="muted">${pair.filesInA.toLocaleString()} shared copy(ies) (${formatBytes(pair.bytesInA)}) · ${pair.folderATotalFiles.toLocaleString()} total files</div>
        </div>
        <div class="folder-pair-side ${keepSide === 'B' ? 'is-keep' : 'is-delete'}">
          <div class="folder-pair-side-top">
            <div class="dup-pills">
              <span class="pill ${keepSide === 'B' ? 'pill-green' : 'pill-red'}">${keepSide === 'B' ? 'KEEP' : 'WILL DELETE'}</span>
              ${pair.folderBIsPreferred ? `<span class="pill pill-yellow">Preferred #${Number(pair.folderBPreferredRank)}</span>` : ''}
            </div>
            <div class="folder-choice-toggle" role="group" aria-label="Choose keep or delete for ${escapeHtml(getFolderShortName(pair.folderB))}">
              <button type="button" class="btn-pair-choice" data-pair-key="${escapeHtml(pairKey)}" data-side="B" data-choice="keep" aria-pressed="${keepSide === 'B' ? 'true' : 'false'}" ${busy ? 'disabled' : ''}>Keep</button>
              <button type="button" class="btn-pair-choice" data-pair-key="${escapeHtml(pairKey)}" data-side="B" data-choice="delete" aria-pressed="${keepSide === 'A' ? 'true' : 'false'}" ${busy ? 'disabled' : ''}>Delete</button>
            </div>
          </div>
          <div class="folder-dup-path mono">${escapeHtml(pair.folderB)}</div>
          <div class="muted">${pair.filesInB.toLocaleString()} shared copy(ies) (${formatBytes(pair.bytesInB)}) · ${pair.folderBTotalFiles.toLocaleString()} total files</div>
        </div>
      </div>
      <div class="folder-pair-actions">
        <button type="button" class="btn btn-danger btn-sm btn-clean-pair" data-keep-folder="${escapeHtml(keepFolder)}" data-delete-folder="${escapeHtml(deleteFolder)}" ${busy ? 'disabled' : ''}>
          Keep "${escapeHtml(keepName)}" · Soft-Delete ${deleteFiles.toLocaleString()} Shared in "${escapeHtml(deleteName)}" (${formatBytes(deleteBytes)})
        </button>
      </div>
    </div>
  `;
}

function rerenderFolderPairCardInPlace(pairKey, focusSelector = '') {
  const pair = state.foldersPairs.find((item) => getPairKey(item) === pairKey);
  const existing = document.querySelector(`.folder-dup-card[data-pair-key="${CSS.escape(pairKey)}"]`);
  if (!pair || !existing) {
    return;
  }
  const wrapper = document.createElement('div');
  wrapper.innerHTML = renderFolderPairCardHtml(pair).trim();
  const replacement = wrapper.firstElementChild;
  if (!replacement) {
    return;
  }
  existing.replaceWith(replacement);
  if (focusSelector) {
    const focusEl = replacement.querySelector(focusSelector);
    if (focusEl && typeof focusEl.focus === 'function') {
      focusEl.focus();
    }
  }
}

function renderFolderPairs({ append = false, newPairs = [] } = {}) {
  const container = document.getElementById('pairs-list');
  const summaryBar = document.getElementById('pairs-summary-bar');
  if (!container) {
    return;
  }
  const totalPairs = Number(state.foldersSummary?.totalPairs || 0);
  const filteredPairs = Number(state.foldersSummary?.filteredPairs ?? totalPairs);
  const isFiltered = filteredPairs !== totalPairs;
  if (summaryBar) {
    if (totalPairs === 0) {
      summaryBar.textContent = 'No overlapping folder pairs found.';
    } else if (isFiltered) {
      summaryBar.textContent = `Showing ${state.foldersPairs.length.toLocaleString()} of ${filteredPairs.toLocaleString()} matching overlapping folder pair(s) (${totalPairs.toLocaleString()} total) ranked by shared bytes`;
    } else {
      summaryBar.textContent = `Showing ${state.foldersPairs.length.toLocaleString()} of ${totalPairs.toLocaleString()} overlapping folder pair(s) ranked by shared bytes`;
    }
  }
  if (state.foldersPairs.length === 0) {
    if (totalPairs > 0) {
      container.innerHTML = `<div class="card empty-state">
        <div>0 of ${totalPairs.toLocaleString()} overlapping folder pair(s) match your search filter.</div>
        <div class="empty-state-actions">
          <button type="button" class="btn btn-secondary btn-sm btn-clear-pair-filters">Clear Filter</button>
        </div>
      </div>`;
    } else {
      container.innerHTML =
        '<div class="card empty-state">No overlapping folder pairs found across your indexed PC folders.</div>';
    }
    return;
  }
  if (append) {
    if (newPairs.length > 0) {
      container.insertAdjacentHTML('beforeend', newPairs.map(renderFolderPairCardHtml).join(''));
    }
    return;
  }
  container.innerHTML = state.foldersPairs.map(renderFolderPairCardHtml).join('');
}

async function loadFolderPairs(append = false) {
  if (append && (state.pairsLoading || state.foldersLoading || state.bulkDeleteRunning)) {
    return;
  }
  if (!append) {
    clearTimeout(state.pairsSearchTimer);
    state.foldersPairs = [];
    state.pairChoices.clear();
    state.pairsOffset = 0;
  }
  const reqId = ++state.pairsRequestSeq;
  const nextOffset = append ? state.pairsOffset : 0;
  const paginationEl = document.getElementById('pairs-pagination');
  const paginationHadFocus = append && Boolean(paginationEl && paginationEl.contains(document.activeElement));
  state.pairsLoading = true;
  updatePairsPaginationControls();

  if (!append) {
    const sumEl = document.getElementById('pairs-summary-bar');
    const listEl = document.getElementById('pairs-list');
    if (sumEl) {
      sumEl.textContent = 'Analyzing overlapping folder pairs...';
    }
    if (listEl) {
      listEl.innerHTML = '<div class="card empty-state">Analyzing overlapping folder pairs...</div>';
    }
  }

  const params = new URLSearchParams({
    pairSearch: (document.getElementById('pairs-search')?.value || '').trim(),
    pairLimit: String(state.pairsLimit),
    pairOffset: String(nextOffset),
    limit: '1',
    offset: '0',
  });

  try {
    const data = await api(`/api/duplicates/folders?${params.toString()}`);
    if (reqId !== state.pairsRequestSeq) {
      return;
    }
    const newPairs = Array.isArray(data.pairs) ? data.pairs : [];
    state.pairsOffset = nextOffset + newPairs.length;
    state.foldersSummary = {
      ...(state.foldersSummary || data.summary),
      totalPairs: data.summary.totalPairs,
      filteredPairs: data.summary.filteredPairs,
      pairOffset: data.summary.pairOffset,
      pairLimit: data.summary.pairLimit,
      hasMorePairs: data.summary.hasMorePairs,
    };

    const pairsBadge = document.getElementById('exact-pairs-badge');
    if (pairsBadge) {
      pairsBadge.textContent = String(data.summary.totalPairs ?? 0);
    }

    let firstAppendedKey = null;
    if (append) {
      const existing = new Set(state.foldersPairs.map(getPairKey));
      const uniqueNew = newPairs.filter((p) => !existing.has(getPairKey(p)));
      firstAppendedKey = uniqueNew[0] ? getPairKey(uniqueNew[0]) : null;
      state.foldersPairs = [...state.foldersPairs, ...uniqueNew];
      renderFolderPairs({ append: true, newPairs: uniqueNew });
    } else {
      state.foldersPairs = newPairs;
      renderFolderPairs({ append: false });
    }

    const remainingAfter = Math.max(0, Number(data.summary.filteredPairs ?? data.summary.totalPairs ?? 0) - state.pairsOffset);
    if (paginationHadFocus && (!data.summary.hasMorePairs || remainingAfter <= 0)) {
      const container = document.getElementById('pairs-list');
      const selector = firstAppendedKey ? `.folder-dup-card[data-pair-key="${CSS.escape(firstAppendedKey)}"]` : '';
      focusFirstAppendedGroup(container, selector, 'btn-refresh-exact');
    }
  } catch (error) {
    if (reqId === state.pairsRequestSeq) {
      if (!append) {
        state.foldersPairs = [];
        state.pairsOffset = 0;
        const sumEl = document.getElementById('pairs-summary-bar');
        const listEl = document.getElementById('pairs-list');
        if (sumEl) {
          sumEl.textContent = '';
        }
        if (listEl) {
          listEl.innerHTML = `<div class="card empty-state">Could not analyze overlapping folder pairs: ${escapeHtml(error.message)}</div>`;
        }
      }
      showToast(error.message);
    }
  } finally {
    if (reqId === state.pairsRequestSeq) {
      state.pairsLoading = false;
      updatePairsPaginationControls();
    }
  }
}

async function loadDuplicateFolders(append = false, { silent = false } = {}) {
  if (append && (state.foldersLoading || state.bulkDeleteRunning)) {
    return;
  }
  let pairsReqId = null;
  if (!append) {
    clearTimeout(state.foldersSearchTimer);
    clearTimeout(state.pairsSearchTimer);
    state.foldersData = [];
    state.foldersSummary = null;
    if (!silent) {
      state.folderSetChoices.clear();
      state.folderSetQueued.clear();
    }
    state.foldersOffset = 0;
    state.pairsOffset = 0;
    state.foldersError = null;
    pairsReqId = ++state.pairsRequestSeq;
  }
  const reqId = ++state.foldersRequestSeq;
  const nextOffset = append ? state.foldersOffset : 0;
  const paginationEl = document.getElementById('folders-pagination');
  const paginationHadFocus = append && Boolean(paginationEl && paginationEl.contains(document.activeElement));
  state.foldersLoading = true;
  const refreshBtn = document.getElementById('btn-refresh-exact');
  if (refreshBtn && !silent) {
    refreshBtn.disabled = true;
  }
  updateFoldersPaginationControls();
  updatePairsPaginationControls();
  updateFolderBatchActionBar();

  if (!append && !silent) {
    const sumEl = document.getElementById('folders-summary-bar');
    const listEl = document.getElementById('folders-list');
    const pairsSumEl = document.getElementById('pairs-summary-bar');
    const pairsEl = document.getElementById('pairs-list');
    if (sumEl) {
      sumEl.textContent = 'Analyzing duplicate folders...';
    }
    if (listEl) {
      listEl.innerHTML = '<div class="card empty-state">Analyzing duplicate folders...</div>';
    }
    if (pairsSumEl && state.exactView === 'pairs') {
      pairsSumEl.textContent = 'Analyzing overlapping folder pairs...';
    }
    if (pairsEl && state.exactView === 'pairs') {
      pairsEl.innerHTML = '<div class="card empty-state">Analyzing overlapping folder pairs...</div>';
    }
  }

  const params = new URLSearchParams({
    includeSubtrees: String(Boolean(document.getElementById('folders-include-subtrees')?.checked)),
    onlyRedundant: String(Boolean(document.getElementById('folders-only-redundant')?.checked)),
    search: (document.getElementById('folders-search')?.value || '').trim(),
    pairSearch: (document.getElementById('pairs-search')?.value || '').trim(),
    sortBy: document.getElementById('folders-sort')?.value || 'bytes',
    limit: String(state.foldersLimit),
    offset: String(nextOffset),
    pairLimit: String(state.pairsLimit),
    pairOffset: '0',
  });

  try {
    const data = await api(`/api/duplicates/folders?${params.toString()}`);
    if (reqId !== state.foldersRequestSeq) {
      return;
    }
    const ownsPairs = !append && pairsReqId === state.pairsRequestSeq;
    state.foldersError = null;
    if (ownsPairs) {
      state.foldersSummary = data.summary;
      const newPairs = Array.isArray(data.pairs) ? data.pairs : [];
      state.foldersPairs = newPairs;
      state.pairChoices.clear();
      state.pairsOffset = newPairs.length;
    } else {
      const prevPairsSummary = state.foldersSummary;
      state.foldersSummary = prevPairsSummary
        ? {
            ...data.summary,
            totalPairs: prevPairsSummary.totalPairs,
            filteredPairs: prevPairsSummary.filteredPairs,
            pairOffset: prevPairsSummary.pairOffset,
            pairLimit: prevPairsSummary.pairLimit,
            hasMorePairs: prevPairsSummary.hasMorePairs,
          }
        : data.summary;
    }
    const newSets = Array.isArray(data.folderSets) ? data.folderSets : [];
    state.foldersOffset = nextOffset + newSets.length;

    const foldersBadge = document.getElementById('exact-folders-badge');
    const pairsBadge = document.getElementById('exact-pairs-badge');
    if (foldersBadge) {
      foldersBadge.textContent = String(data.summary.totalFolderSets ?? data.summary.totalFoldersWithDuplicates ?? 0);
    }
    if (pairsBadge && ownsPairs) {
      pairsBadge.textContent = String(data.summary.totalPairs ?? 0);
    }

    let firstAppendedSetId = null;
    if (append) {
      const existing = new Set(state.foldersData.map((item) => item.setId));
      const uniqueNew = newSets.filter((item) => !existing.has(item.setId));
      firstAppendedSetId = uniqueNew[0]?.setId || null;
      state.foldersData = [...state.foldersData, ...uniqueNew];
      renderDuplicateFolders({ append: true, newFolders: uniqueNew });
    } else {
      state.foldersData = newSets;
      renderDuplicateFolders({ append: false });
      if (ownsPairs) {
        renderFolderPairs({ append: false });
      }
    }

    const sumEl = document.getElementById('folders-summary-bar');
    if (sumEl) {
      const s = data.summary;
      const filteredSets = Number(s.filteredFolderSets ?? s.filteredFolders ?? 0);
      const competingCount = Number(s.competingSetCount || 0);
      const competingNote = competingCount > 0 ? ` (${competingCount.toLocaleString()} competing copy group(s))` : '';
      sumEl.textContent = `Showing ${state.foldersData.length.toLocaleString()} of ${filteredSets.toLocaleString()} duplicate folder set(s)${competingNote} · ${Number(s.totalRedundantFolders || 0).toLocaleString()} 100% redundant folder(s) (${formatBytes(s.totalRedundantBytes || 0)} reclaimable)`;
    }
    const remainingAfter = Math.max(0, Number(data.summary.filteredFolderSets ?? data.summary.filteredFolders ?? 0) - state.foldersOffset);
    if (paginationHadFocus && (!(data.summary.hasMoreSets ?? data.summary.hasMore) || remainingAfter <= 0)) {
      const container = document.getElementById('folders-list');
      const selector = firstAppendedSetId ? `.folder-dup-card[data-set-id="${CSS.escape(firstAppendedSetId)}"]` : '';
      focusFirstAppendedGroup(container, selector, 'btn-refresh-exact');
    }
  } catch (error) {
    if (reqId === state.foldersRequestSeq) {
      if (!append && !silent) {
        const ownsPairs = pairsReqId === state.pairsRequestSeq;
        state.foldersError = error.message || 'Unknown error';
        state.foldersData = [];
        state.folderSetChoices.clear();
        state.folderSetQueued.clear();
        state.foldersOffset = 0;
        if (ownsPairs) {
          state.foldersPairs = [];
          state.pairChoices.clear();
          state.foldersSummary = null;
          state.pairsOffset = 0;
        }
        const sumEl = document.getElementById('folders-summary-bar');
        const listEl = document.getElementById('folders-list');
        if (sumEl) {
          sumEl.textContent = '';
        }
        if (listEl) {
          listEl.innerHTML = `<div class="card empty-state">Could not analyze duplicate folders: ${escapeHtml(error.message)}</div>`;
        }
        if (ownsPairs) {
          const pairsSumEl = document.getElementById('pairs-summary-bar');
          const pairsEl = document.getElementById('pairs-list');
          if (pairsSumEl) {
            pairsSumEl.textContent = '';
          }
          if (pairsEl) {
            pairsEl.innerHTML = `<div class="card empty-state">Could not analyze overlapping folder pairs: ${escapeHtml(error.message)}</div>`;
          }
        }
        updateFolderBatchActionBar();
        showToast(error.message);
      } else if (append) {
        showToast(error.message);
      }
    }
  } finally {
    if (reqId === state.foldersRequestSeq) {
      state.foldersLoading = false;
      if (refreshBtn && !state.exactLoading) {
        refreshBtn.disabled = false;
      }
      updateFoldersPaginationControls();
      updatePairsPaginationControls();
      updateFolderBatchActionBar();
    }
  }
}

async function runBulkPlanAndExecute(planPayload, triggerBtn = null) {
  if (state.bulkDeletePlanning || state.bulkDeleteRunning || state.exactDeleting || state.isScanning) {
    return;
  }
  state.bulkDeletePlanning = true;
  let restoreTriggerFocus = false;
  const prevLabel = triggerBtn ? triggerBtn.textContent : '';
  if (triggerBtn) {
    triggerBtn.textContent = 'Calculating…';
  }
  syncBulkDeleteButtonsDisabled();

  try {
    const plan = await api('/api/duplicates/bulk-plan', {
      method: 'POST',
      body: JSON.stringify(planPayload),
    });

    if (triggerBtn && triggerBtn.isConnected) {
      triggerBtn.textContent = prevLabel;
    }

    if (!plan || plan.fileCount === 0) {
      restoreTriggerFocus = true;
      showToast('No eligible duplicate files match this rule (all remaining files are unique or already clean).');
      return;
    }

    const modeLabel =
      plan.softDeleteMode === 'recycle-bin'
        ? 'Windows Recycle Bin (no in-app undo)'
        : 'Quarantine (1-click batch undo)';
    const warningBannerText = plan.warnings?.length ? plan.warnings.join(' ') : '';
    const autoRulesNote =
      planPayload.mode === 'all-matching' ? ' Uses automatic keep rules (not manual card checkboxes).' : '';
    const folderLines = (plan.folderBreakdown || []).map(
      (item) =>
        `${item.folderPath} — ${item.fileCount.toLocaleString()} file(s) (${formatBytes(item.bytes)})${item.isPreferred ? ' [PREFERRED]' : ''}`,
    );
    const moreFolders =
      plan.totalAffectedFolders > folderLines.length
        ? [`…and ${(plan.totalAffectedFolders - folderLines.length).toLocaleString()} more folder(s)`]
        : [];
    const sampleLines = (plan.samplePaths || []).slice(0, 5);
    const moreFiles =
      plan.fileCount > sampleLines.length
        ? [`…and ${(plan.fileCount - sampleLines.length).toLocaleString()} more file(s)`]
        : [];
    const detail = [
      'Folders to clean:',
      ...folderLines,
      ...moreFolders,
      '',
      'Sample files:',
      ...sampleLines,
      ...moreFiles,
    ].join('\n');

    const confirmed = await openConfirmDialog({
      title:
        plan.preferredFolderFileCount > 0
          ? 'Preferred Folder Files Included — Confirm Bulk Soft-Delete'
          : 'Preview & Confirm Bulk Soft-Delete',
      warning: warningBannerText,
      message: `${plan.summaryLabel}.${autoRulesNote} Soft-delete ${plan.fileCount.toLocaleString()} file(s) (${formatBytes(plan.totalBytes)}) across ${plan.groupCount.toLocaleString()} duplicate group(s) to ${modeLabel}? ${plan.keptSafeguard}`,
      detail,
      confirmLabel: `Soft-Delete ${plan.fileCount.toLocaleString()} File(s)`,
      triggerElement: triggerBtn,
    });
    if (!confirmed) {
      restoreTriggerFocus = true;
      return;
    }

    const started = await api('/api/duplicates/bulk-soft-delete', {
      method: 'POST',
      body: JSON.stringify({
        ...planPayload,
        expectedPlanToken: plan.planToken,
      }),
    });
    if (!started.started) {
      restoreTriggerFocus = true;
      showToast(started.message || 'No eligible duplicate files to soft-delete.');
      refreshActiveTab();
      return;
    }
    updateBulkDeleteBanner(started.activeDeleteJob);
    if (started.activeDeleteJob?.running) {
      startBulkDeletePolling();
    } else if (started.activeDeleteJob?.finishedAt) {
      state.lastHandledDeleteJobFinishedAt = started.activeDeleteJob.finishedAt;
      showBulkDeleteCompletionToast(started.activeDeleteJob);
      refreshActiveTab();
    }
  } catch (error) {
    restoreTriggerFocus = true;
    showToast(error.message);
  } finally {
    state.bulkDeletePlanning = false;
    if (triggerBtn && triggerBtn.isConnected) {
      triggerBtn.textContent = prevLabel;
    }
    syncBulkDeleteButtonsDisabled();
    if (restoreTriggerFocus && triggerBtn && triggerBtn.isConnected && !triggerBtn.disabled) {
      triggerBtn.focus();
    }
  }
}

function renderExactGroupHtml(group) {
  const keepSet = state.exactSelections.get(group.sha256) || new Set();
  const deleteCount = group.files.filter((f) => !keepSet.has(f.path)).length;
  const showPreviews = state.exactShowPreviews;
  return `
    <div class="dup-group" data-sha="${escapeHtml(group.sha256)}">
      <div class="dup-group-header">
        <div>
          <strong>${group.count} identical copies</strong>
          <span class="muted"> · ${formatBytes(group.fileSize)} each · ${formatBytes(group.reclaimableBytes)} reclaimable · SHA-256 <code>${escapeHtml(group.sha256.slice(0, 12))}</code></span>
        </div>
        <button type="button" class="btn btn-danger btn-sm btn-resolve-group" data-sha="${escapeHtml(group.sha256)}" ${deleteCount === 0 || state.exactDeleting || state.bulkDeleteRunning ? 'disabled' : ''}>
          Soft-Delete ${deleteCount} Unchecked
        </button>
      </div>
      <div class="dup-cards-grid">
        ${group.files
          .map((file) => {
            const isKeep = keepSet.has(file.path);
            const pUrl = previewUrl(file.path);
            const parts = splitFilePath(file.path);
            let mediaHeader = '';
            if (showPreviews) {
              if (file.previewable && file.mediaType === 'video') {
                mediaHeader = `<button type="button" class="dup-thumb-wrap video-placeholder" data-preview-url="${escapeHtml(pUrl)}" data-preview-title="${escapeHtml(file.path)}" data-preview-video="true" aria-label="Preview video ${escapeHtml(file.fileName)}">
                  <span class="dup-video-play" aria-hidden="true">▶</span>
                  <span class="muted">Click to preview video</span>
                  <span class="chip-video">VIDEO</span>
                  ${file.isPreferred ? `<span class="chip-pref">Preferred #${Number(file.preferredRank)}</span>` : ''}
                  <span class="dup-state-chip ${isKeep ? 'chip-keep' : 'chip-delete'}">${isKeep ? 'KEEP' : 'SOFT DELETE'}</span>
                </button>`;
              } else if (file.previewable) {
                mediaHeader = `<button type="button" class="dup-thumb-wrap" data-preview-url="${escapeHtml(pUrl)}" data-preview-title="${escapeHtml(file.path)}" data-preview-video="false" aria-label="Preview ${escapeHtml(file.fileName)}">
                  <img src="${escapeHtml(pUrl)}" loading="lazy" decoding="async" alt="${escapeHtml(file.fileName)}" />
                  ${file.isPreferred ? `<span class="chip-pref">Preferred #${Number(file.preferredRank)}</span>` : ''}
                  <span class="dup-state-chip ${isKeep ? 'chip-keep' : 'chip-delete'}">${isKeep ? 'KEEP' : 'SOFT DELETE'}</span>
                </button>`;
              } else {
                mediaHeader = `<div class="dup-thumb-wrap non-previewable">
                  <span class="pill pill-blue">${escapeHtml(file.ext.toUpperCase() || 'MEDIA')}</span>
                  <span class="muted">Browser preview unavailable</span>
                  ${file.isPreferred ? `<span class="chip-pref">Preferred #${Number(file.preferredRank)}</span>` : ''}
                  <span class="dup-state-chip ${isKeep ? 'chip-keep' : 'chip-delete'}">${isKeep ? 'KEEP' : 'SOFT DELETE'}</span>
                </div>`;
              }
            } else {
              mediaHeader = `<div class="dup-card-compact-head">
                <div class="dup-pills">
                  ${file.isPreferred ? `<span class="pill pill-blue">Preferred #${Number(file.preferredRank)}</span>` : ''}
                  ${file.mediaType === 'video' ? '<span class="pill pill-blue">VIDEO</span>' : ''}
                </div>
                <span class="dup-state-chip ${isKeep ? 'chip-keep' : 'chip-delete'}">${isKeep ? 'KEEP' : 'SOFT DELETE'}</span>
              </div>`;
            }

            const compactPreviewBtn =
              !showPreviews && file.previewable
                ? `<button type="button" class="btn btn-ghost btn-xs" data-preview-url="${escapeHtml(pUrl)}" data-preview-title="${escapeHtml(file.path)}" data-preview-video="${file.mediaType === 'video'}" aria-label="Preview ${file.mediaType === 'video' ? 'video ' : ''}${escapeHtml(file.fileName)}">Preview</button>`
                : '';

            return `
              <div class="dup-card ${isKeep ? 'state-keep' : 'state-delete'}" data-card-path="${escapeHtml(file.path)}">
                ${mediaHeader}
                <div class="dup-card-body">
                  <div class="dup-filename">${escapeHtml(parts.name)}</div>
                  <div class="dup-path mono">${escapeHtml(parts.dir || file.path)}</div>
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
                  <div class="dup-card-compact-actions">
                    ${compactPreviewBtn}
                    <button type="button" class="btn btn-ghost btn-xs btn-copy-path" data-copy-path="${escapeHtml(file.path)}">Copy Path</button>
                  </div>
                </div>
              </div>
            `;
          })
          .join('')}
      </div>
    </div>
  `;
}

function buildExactEmptyStateHtml() {
  const onlyPreferred = Boolean(document.getElementById('exact-only-preferred')?.checked);
  const preferredCount = state.config?.preferredFolders?.length || 0;
  const totalGroups = Number(state.exactSummary?.totalGroups || 0);
  if (onlyPreferred && preferredCount === 0) {
    return `<div class="card empty-state">
      <div>No preferred folders are configured yet, so "Has copy in preferred folder" matched 0 groups.</div>
      <div class="empty-state-actions">
        <button type="button" class="btn btn-primary btn-sm" data-goto="settings">Configure Preferred Folders</button>
        <button type="button" class="btn btn-secondary btn-sm btn-clear-exact-filters">Clear Filters</button>
      </div>
    </div>`;
  }
  if (totalGroups > 0) {
    return `<div class="card empty-state">
      <div>0 of ${totalGroups.toLocaleString()} exact duplicate group(s) match your current filters.</div>
      <div class="empty-state-actions">
        <button type="button" class="btn btn-secondary btn-sm btn-clear-exact-filters">Clear Filters</button>
      </div>
    </div>`;
  }
  return '<div class="card empty-state">No exact byte-duplicate groups found. Run a PC folder scan if you have not yet indexed your files.</div>';
}

function renderExactGroups({ append = false, newGroups = [] } = {}) {
  const container = document.getElementById('exact-groups-list');
  updateBulkExactButton();

  if (state.exactGroups.length === 0) {
    container.innerHTML = buildExactEmptyStateHtml();
    return;
  }

  if (append) {
    if (newGroups.length > 0) {
      container.insertAdjacentHTML('beforeend', newGroups.map(renderExactGroupHtml).join(''));
    }
    return;
  }

  container.innerHTML = state.exactGroups.map(renderExactGroupHtml).join('');
}

function sortsAfterGroup(candidate, reference) {
  if (candidate.reclaimableBytes !== reference.reclaimableBytes) {
    return candidate.reclaimableBytes < reference.reclaimableBytes;
  }
  if (candidate.count !== reference.count) {
    return candidate.count < reference.count;
  }
  return candidate.sha256 > reference.sha256;
}

async function applyExactGroupSoftDeleteInPlace(sha, deletedPaths, { restoreFocus = false } = {}) {
  const deletedSet = new Set(deletedPaths);
  if (deletedSet.size === 0) {
    return;
  }
  const groupIdx = state.exactGroups.findIndex((g) => g.sha256 === sha);
  if (groupIdx === -1) {
    return;
  }
  const group = state.exactGroups[groupIdx];
  const oldCount = group.files.length;
  const oldExtra = Math.max(0, oldCount - 1);
  const oldReclaimable = Number(group.fileSize || 0) * oldExtra;
  const remainingFiles = group.files.filter((f) => !deletedSet.has(f.path));
  const keepSet = state.exactSelections.get(sha) || new Set();
  for (const deletedPath of deletedSet) {
    keepSet.delete(deletedPath);
  }

  const container = document.getElementById('exact-groups-list');
  const groupEl = container?.querySelector(`.dup-group[data-sha="${CSS.escape(sha)}"]`) || null;
  const hadFocus = restoreFocus || Boolean(groupEl && groupEl.contains(document.activeElement));
  const summary = state.exactSummary;

  const isWin32 = state.meta?.platform === 'win32';
  const distinctDirs = new Set(
    remainingFiles.map((f) => {
      const dir = splitFilePath(f.path).dir;
      return isWin32 ? dir.toLowerCase() : dir;
    }),
  );
  const activeOnlyPreferred = Boolean(document.getElementById('exact-only-preferred')?.checked);
  const activeOnlyCross = Boolean(document.getElementById('exact-only-cross')?.checked);
  const activeOnlyCopyNames = Boolean(document.getElementById('exact-only-copy-names')?.checked);
  const activeMediaType = document.getElementById('exact-media-type')?.value || 'all';
  const activeSearch = String(document.getElementById('exact-search')?.value || '').trim().toLowerCase();
  const matchesSearch =
    !activeSearch ||
    sha.startsWith(activeSearch) ||
    remainingFiles.some((f) => String(f.path || '').toLowerCase().includes(activeSearch));
  let matchesSameFolderCopy = true;
  if (activeOnlyCopyNames) {
    const dirCopyState = new Map();
    matchesSameFolderCopy = false;
    for (const f of remainingFiles) {
      const dir = splitFilePath(f.path).dir;
      const key = isWin32 ? dir.toLowerCase() : dir;
      let st = dirCopyState.get(key);
      if (!st) {
        st = { clean: false, copy: false };
        dirCopyState.set(key, st);
      }
      if (f.hasCopyName) {
        st.copy = true;
      } else {
        st.clean = true;
      }
      if (st.clean && st.copy) {
        matchesSameFolderCopy = true;
        break;
      }
    }
  }
  const stillMatchesFilters =
    matchesSearch &&
    matchesSameFolderCopy &&
    (!activeOnlyPreferred || remainingFiles.some((f) => f.isPreferred)) &&
    (!activeOnlyCross || distinctDirs.size > 1) &&
    (activeMediaType === 'all' || remainingFiles.some((f) => f.mediaType === activeMediaType));

  if (remainingFiles.length < 2) {
    const neighborTarget =
      groupEl?.nextElementSibling?.querySelector('.btn-resolve-group:not([disabled]), input:not([disabled])') ||
      groupEl?.previousElementSibling?.querySelector('.btn-resolve-group:not([disabled]), input:not([disabled])') ||
      document.getElementById('btn-refresh-exact');
    state.exactGroups.splice(groupIdx, 1);
    state.exactSelections.delete(sha);
    state.exactOffset = Math.max(0, state.exactOffset - 1);
    if (groupEl) {
      groupEl.remove();
    }
    if (summary) {
      summary.totalGroups = Math.max(0, Number(summary.totalGroups || 0) - 1);
      summary.filteredGroups = Math.max(0, Number(summary.filteredGroups || 0) - 1);
      summary.totalExtraCopies = Math.max(0, Number(summary.totalExtraCopies || 0) - oldExtra);
      summary.filteredExtraCopies = Math.max(0, Number(summary.filteredExtraCopies || 0) - oldExtra);
      summary.totalReclaimableBytes = Math.max(0, Number(summary.totalReclaimableBytes || 0) - oldReclaimable);
      summary.filteredReclaimableBytes = Math.max(0, Number(summary.filteredReclaimableBytes || 0) - oldReclaimable);
      summary.hasMore = state.exactOffset < summary.filteredGroups;
    }
    if (hadFocus && neighborTarget && typeof neighborTarget.focus === 'function') {
      neighborTarget.focus();
    }
  } else {
    const lastLoadedGroup = state.exactGroups[state.exactGroups.length - 1];
    group.files = remainingFiles;
    group.count = remainingFiles.length;
    const newExtra = group.count - 1;
    group.reclaimableBytes = Number(group.fileSize || 0) * newExtra;
    group.spansMultipleFolders = distinctDirs.size > 1;
    const deltaExtra = Math.max(0, oldExtra - newExtra);
    const deltaBytes = Math.max(0, oldReclaimable - group.reclaimableBytes);
    if (summary) {
      summary.totalExtraCopies = Math.max(0, Number(summary.totalExtraCopies || 0) - deltaExtra);
      summary.totalReclaimableBytes = Math.max(0, Number(summary.totalReclaimableBytes || 0) - deltaBytes);
    }
    if (stillMatchesFilters) {
      if (summary?.hasMore && lastLoadedGroup && lastLoadedGroup !== group && sortsAfterGroup(group, lastLoadedGroup)) {
        state.exactOffset = Math.max(0, state.exactOffset - 1);
      }
      if (summary) {
        summary.filteredExtraCopies = Math.max(0, Number(summary.filteredExtraCopies || 0) - deltaExtra);
        summary.filteredReclaimableBytes = Math.max(0, Number(summary.filteredReclaimableBytes || 0) - deltaBytes);
        summary.hasMore = state.exactOffset < summary.filteredGroups;
      }
      if (groupEl) {
        groupEl.outerHTML = renderExactGroupHtml(group);
        if (hadFocus) {
          const updatedEl = container?.querySelector(`.dup-group[data-sha="${CSS.escape(sha)}"]`);
          const focusEl =
            updatedEl?.querySelector('.btn-resolve-group:not([disabled]), input:not([disabled])') ||
            document.getElementById('btn-refresh-exact');
          if (focusEl && typeof focusEl.focus === 'function') {
            focusEl.focus();
          }
        }
      }
    } else {
      const neighborTarget =
        groupEl?.nextElementSibling?.querySelector('.btn-resolve-group:not([disabled]), input:not([disabled])') ||
        groupEl?.previousElementSibling?.querySelector('.btn-resolve-group:not([disabled]), input:not([disabled])') ||
        document.getElementById('btn-refresh-exact');
      state.exactGroups.splice(groupIdx, 1);
      state.exactSelections.delete(sha);
      state.exactOffset = Math.max(0, state.exactOffset - 1);
      if (groupEl) {
        groupEl.remove();
      }
      if (summary) {
        summary.filteredGroups = Math.max(0, Number(summary.filteredGroups || 0) - 1);
        summary.filteredExtraCopies = Math.max(0, Number(summary.filteredExtraCopies || 0) - oldExtra);
        summary.filteredReclaimableBytes = Math.max(0, Number(summary.filteredReclaimableBytes || 0) - oldReclaimable);
        summary.hasMore = state.exactOffset < summary.filteredGroups;
      }
      if (hadFocus && neighborTarget && typeof neighborTarget.focus === 'function') {
        neighborTarget.focus();
      }
    }
  }

  renderExactSummaryBar();
  updateBulkExactButton();
  updateExactPaginationControls();

  if (state.exactGroups.length === 0) {
    if (summary?.hasMore) {
      await loadExactDuplicates(false);
    } else {
      renderExactGroups({ append: false });
    }
  }
}

function updateExactCardStateInPlace(checkbox) {
  const sha = checkbox.dataset.sha;
  const group = state.exactGroups.find((g) => g.sha256 === sha);
  const keepSet = state.exactSelections.get(sha) || new Set();
  const isKeep = checkbox.checked;
  const card = checkbox.closest('.dup-card');
  if (card) {
    card.classList.toggle('state-keep', isKeep);
    card.classList.toggle('state-delete', !isKeep);
    const chip = card.querySelector('.dup-state-chip');
    if (chip) {
      chip.className = `dup-state-chip ${isKeep ? 'chip-keep' : 'chip-delete'}`;
      chip.textContent = isKeep ? 'KEEP' : 'SOFT DELETE';
    }
  }
  const groupEl = checkbox.closest('.dup-group');
  if (groupEl && group) {
    const deleteCount = group.files.filter((f) => !keepSet.has(f.path)).length;
    const btn = groupEl.querySelector('.btn-resolve-group');
    if (btn) {
      btn.disabled = deleteCount === 0 || state.exactDeleting || state.bulkDeleteRunning;
      btn.textContent = `Soft-Delete ${deleteCount} Unchecked`;
    }
  }
  updateBulkExactButton();
}

function updateVisualCardStateInPlace(checkbox) {
  const groupId = checkbox.dataset.groupId;
  const group = state.visualGroups.find((g) => g.duplicateId === groupId);
  const keepSet = state.visualSelections.get(groupId) || new Set();
  const isKeep = checkbox.checked;
  const card = checkbox.closest('.dup-card');
  if (card) {
    card.classList.toggle('state-keep', isKeep);
    card.classList.toggle('state-delete', !isKeep);
    const chip = card.querySelector('.dup-state-chip');
    if (chip) {
      chip.className = `dup-state-chip ${isKeep ? 'chip-keep' : 'chip-delete'}`;
      chip.textContent = isKeep ? 'KEEP' : 'SOFT DELETE';
    }
  }
  const groupEl = checkbox.closest('.dup-group');
  if (groupEl && group) {
    const softDeletableCount = group.assets.filter(
      (asset) => !keepSet.has(asset.id) && asset.localPath && !state.visualDeletedPaths.has(asset.localPath),
    ).length;
    const btn = groupEl.querySelector('.btn-resolve-visual');
    if (btn) {
      btn.disabled = softDeletableCount === 0 || state.visualDeleting;
      btn.textContent = `Soft-Delete ${softDeletableCount} Mapped Local File(s)`;
    }
  }
}

async function performSoftDelete(paths, reason) {
  const result = await api('/api/soft-delete', {
    method: 'POST',
    body: JSON.stringify({ paths, reason }),
  });

  const count = result.deleted.length;
  const removedFolderCount = Number(result.removedFolderCount ?? (result.removedFolders || []).length);
  const folderNote =
    removedFolderCount > 0 ? ` and removed ${removedFolderCount.toLocaleString()} empty folder(s)` : '';
  const errCount = result.errors.length;
  const immichNote = result.immichScanTriggered
    ? ' & triggered Immich scan'
    : result.immichScanError
      ? ` (Immich rescan failed: ${result.immichScanError})`
      : '';
  const msg =
    errCount > 0
      ? `Soft-deleted ${count} file(s)${folderNote}, ${errCount} error(s)${immichNote}${formatErrorDetails(result.errors)}`
      : `Soft-deleted ${count} file(s) to ${result.mode === 'recycle-bin' ? 'Recycle Bin' : 'Quarantine'}${folderNote}${immichNote}.`;

  if (result.mode === 'quarantine' && count > 0) {
    showToast(msg, 'Undo Batch', async () => {
      const res = await api('/api/quarantine/restore-batch', {
        method: 'POST',
        body: JSON.stringify({ batchId: result.batchId }),
      });
      for (const item of res.restored || []) {
        state.visualDeletedPaths.delete(item.originalPath);
      }
      const errNote = res.errors?.length ? `, ${res.errors.length} error(s)${formatErrorDetails(res.errors)}` : '';
      showToast(`Restored ${res.restored.length} file(s) to original paths${errNote}`);
      refreshActiveTab();
    });
  } else {
    showToast(msg);
  }
  return result;
}

async function loadVisualDuplicates() {
  const reqId = ++state.visualRequestSeq;
  const container = document.getElementById('visual-groups-list');
  const summaryBar = document.getElementById('visual-summary-bar');
  const pagination = document.getElementById('visual-pagination');
  const refreshBtn = document.getElementById('btn-refresh-visual');
  if (refreshBtn) {
    refreshBtn.disabled = true;
  }
  if (summaryBar) {
    summaryBar.textContent = 'Loading ML visual duplicate groups...';
  }
  if (pagination) {
    pagination.classList.add('hidden');
  }
  container.innerHTML = '<div class="card empty-state">Loading ML visual duplicates from Immich...</div>';
  try {
    const data = await api('/api/duplicates/visual');
    if (reqId !== state.visualRequestSeq) {
      return;
    }
    if (!data.configured) {
      state.visualGroups = [];
      state.visualRenderedCount = 0;
      if (summaryBar) {
        summaryBar.textContent = '';
      }
      container.innerHTML = `<div class="card empty-state">${escapeHtml(data.message)}</div>`;
      return;
    }
    state.visualGroups = data.groups || [];
    state.visualRenderedCount = 0;
    state.visualDeletedPaths.clear();
    state.visualSelections.clear();
    for (const group of state.visualGroups) {
      const keepIds = new Set(group.suggestedKeepAssetIds || []);
      if (keepIds.size === 0 && group.assets.length > 0) {
        keepIds.add(group.assets[0].id);
      }
      state.visualSelections.set(group.duplicateId, keepIds);
    }
    document.getElementById('nav-badge-visual').textContent = String(state.visualGroups.length);
    renderVisualGroups({ reset: true });
  } catch (error) {
    if (reqId === state.visualRequestSeq) {
      state.visualGroups = [];
      state.visualRenderedCount = 0;
      if (summaryBar) {
        summaryBar.textContent = '';
      }
      container.innerHTML = `<div class="card empty-state">Could not load visual duplicates from Immich: ${escapeHtml(error.message)}</div>`;
    }
  } finally {
    if (reqId === state.visualRequestSeq && refreshBtn) {
      refreshBtn.disabled = false;
    }
  }
}

function renderVisualGroupHtml(group) {
  const keepSet = state.visualSelections.get(group.duplicateId) || new Set();
  const softDeletablePaths = group.assets
    .filter((asset) => !keepSet.has(asset.id) && asset.localPath && !state.visualDeletedPaths.has(asset.localPath))
    .map((asset) => asset.localPath);

  return `
    <div class="dup-group" data-group-id="${escapeHtml(group.duplicateId)}">
      <div class="dup-group-header">
        <div>
          <strong>${group.assets.length} visually similar assets</strong>
          <span class="muted"> · Group ${escapeHtml(group.duplicateId.slice(0, 8))}</span>
        </div>
        <button type="button" class="btn btn-danger btn-sm btn-resolve-visual" data-group-id="${escapeHtml(group.duplicateId)}" ${softDeletablePaths.length === 0 || state.visualDeleting ? 'disabled' : ''}>
          Soft-Delete ${softDeletablePaths.length} Mapped Local File(s)
        </button>
      </div>
      <div class="dup-cards-grid">
        ${group.assets
          .map((asset) => {
            const isDeleted = Boolean(asset.localPath && state.visualDeletedPaths.has(asset.localPath));
            const isKeep = keepSet.has(asset.id);
            const thumbUrl = `/api/immich/thumbnail/${encodeURIComponent(asset.id)}`;
            const isVideoAsset = String(asset.type || '').toUpperCase() === 'VIDEO';
            const lightboxUrl =
              asset.localPath && asset.localPreviewable
                ? previewUrl(asset.localPath)
                : `/api/immich/thumbnail/${encodeURIComponent(asset.id)}?size=preview`;
            const lightboxIsVideo = Boolean(asset.localPath && asset.localPreviewable && isVideoAsset);
            const widthNum = Number(asset.width);
            const heightNum = Number(asset.height);
            const dims =
              Number.isFinite(widthNum) && widthNum > 0 && Number.isFinite(heightNum) && heightNum > 0
                ? `${widthNum}×${heightNum}`
                : '-';
            const camera = [asset.make, asset.model].filter(Boolean).join(' ');
            const displayPath = asset.localPath || asset.originalPath || '';
            const parts = splitFilePath(displayPath);
            const cardStateClass = isDeleted ? 'state-deleted' : isKeep ? 'state-keep' : 'state-delete';
            const chipClass = isDeleted ? 'chip-deleted' : isKeep ? 'chip-keep' : 'chip-delete';
            const chipText = isDeleted ? 'SOFT-DELETED' : isKeep ? 'KEEP' : 'SOFT DELETE';

            return `
              <div class="dup-card ${cardStateClass}">
                <button type="button" class="dup-thumb-wrap" data-preview-url="${escapeHtml(lightboxUrl)}" data-preview-title="${escapeHtml(displayPath)}" data-preview-video="${lightboxIsVideo}" aria-label="Preview ${escapeHtml(asset.originalFileName)}">
                  <img src="${escapeHtml(thumbUrl)}" loading="lazy" decoding="async" alt="${escapeHtml(asset.originalFileName)}" />
                  ${asset.isPreferred ? '<span class="chip-pref">Preferred Folder</span>' : ''}
                  ${asset.isFavorite ? '<span class="chip-fav">★ Favorite</span>' : ''}
                  ${isVideoAsset ? '<span class="chip-video">VIDEO</span>' : ''}
                  <span class="dup-state-chip ${chipClass}">${chipText}</span>
                </button>
                <div class="dup-card-body">
                  <div class="dup-filename">${escapeHtml(parts.name || asset.originalFileName)}</div>
                  <div class="dup-path mono">${escapeHtml(parts.dir || displayPath)}</div>
                  <div class="dup-pills">
                    ${
                      isDeleted
                        ? '<span class="pill pill-yellow">Soft-deleted — awaiting Immich rescan</span>'
                        : asset.localPath
                          ? '<span class="pill pill-green">Mapped to Windows</span>'
                          : '<span class="pill pill-yellow">Unmapped path — add mapping in Settings</span>'
                    }
                    ${camera ? `<span class="pill pill-blue">${escapeHtml(camera)}</span>` : ''}
                  </div>
                  <div class="dup-meta">
                    <span>${formatBytes(asset.fileSizeInByte)} · ${escapeHtml(dims)}</span>
                    <span>${escapeHtml(formatDate(asset.localDateTime))}</span>
                  </div>
                </div>
                <div class="dup-card-footer">
                  <label class="checkbox-label">
                    <input type="checkbox" class="visual-keep-toggle" data-group-id="${escapeHtml(group.duplicateId)}" data-asset-id="${escapeHtml(asset.id)}" ${isKeep ? 'checked' : ''} ${isDeleted ? 'disabled' : ''} />
                    <span>Keep this asset</span>
                  </label>
                  ${
                    asset.localPath
                      ? `<button type="button" class="btn btn-ghost btn-xs btn-copy-path" data-copy-path="${escapeHtml(asset.localPath)}">Copy Path</button>`
                      : ''
                  }
                </div>
              </div>
            `;
          })
          .join('')}
      </div>
    </div>
  `;
}

function updateVisualPaginationControls() {
  const summaryBar = document.getElementById('visual-summary-bar');
  const pagination = document.getElementById('visual-pagination');
  const loadMoreBtn = document.getElementById('btn-visual-load-more');
  const total = state.visualGroups.length;
  const shown = Math.min(state.visualRenderedCount, total);
  const remaining = Math.max(0, total - shown);
  if (summaryBar) {
    summaryBar.textContent =
      total > 0 ? `Showing ${shown.toLocaleString()} of ${total.toLocaleString()} visual duplicate groups` : '';
  }
  if (pagination) {
    pagination.classList.toggle('hidden', remaining === 0);
  }
  if (loadMoreBtn && remaining > 0) {
    const nextBatch = Math.min(state.visualPageSize, remaining);
    loadMoreBtn.textContent = `Load ${nextBatch.toLocaleString()} More (${remaining.toLocaleString()} remaining)`;
  }
}

function renderVisualGroups({ append = false, reset = false } = {}) {
  const container = document.getElementById('visual-groups-list');
  if (state.visualGroups.length === 0) {
    state.visualRenderedCount = 0;
    updateVisualPaginationControls();
    container.innerHTML = '<div class="card empty-state">No visual duplicates reported by Immich.</div>';
    return;
  }

  if (append) {
    const paginationEl = document.getElementById('visual-pagination');
    const paginationHadFocus = Boolean(paginationEl && paginationEl.contains(document.activeElement));
    const start = state.visualRenderedCount;
    const end = Math.min(state.visualGroups.length, start + state.visualPageSize);
    const slice = state.visualGroups.slice(start, end);
    if (slice.length > 0) {
      container.insertAdjacentHTML('beforeend', slice.map(renderVisualGroupHtml).join(''));
      state.visualRenderedCount = end;
    }
    updateVisualPaginationControls();
    if (paginationHadFocus && state.visualRenderedCount >= state.visualGroups.length && slice[0]) {
      const selector = `.dup-group[data-group-id="${CSS.escape(slice[0].duplicateId)}"]`;
      focusFirstAppendedGroup(container, selector, 'btn-refresh-visual');
    }
    return;
  }

  const targetCount = reset
    ? Math.min(state.visualGroups.length, state.visualPageSize)
    : Math.min(state.visualGroups.length, Math.max(state.visualRenderedCount, state.visualPageSize));
  state.visualRenderedCount = targetCount;
  container.innerHTML = state.visualGroups.slice(0, targetCount).map(renderVisualGroupHtml).join('');
  updateVisualPaginationControls();
}

async function loadBackupValidation(mode = 'reset') {
  if (mode === 'reset') {
    state.backupMissingOffset = 0;
    state.backupRelocatedOffset = 0;
    state.backupUncheckedMissing.clear();
  }
  try {
    const params = new URLSearchParams({
      limit: String(state.backupLimit),
      missingOffset: String(state.backupMissingOffset),
      relocatedOffset: String(state.backupRelocatedOffset),
    });
    const report = await api(`/api/backup/validate?${params.toString()}`);
    state.backupReport = report;
    updateScanButtonsState();
    if (mode === 'append-missing') {
      state.backupMissingItems = [...state.backupMissingItems, ...report.missingFromBackup];
    } else if (mode === 'append-relocated') {
      state.backupRelocatedItems = [...state.backupRelocatedItems, ...report.backedUpRelocated];
    } else {
      state.backupMissingItems = [...report.missingFromBackup];
      state.backupRelocatedItems = [...report.backedUpRelocated];
    }

    const s = report.summary;
    const backupBadge = document.getElementById('nav-badge-backup');
    if (s.totalSourceFiles === 0) {
      backupBadge.textContent = '-';
    } else {
      backupBadge.textContent = s.missingCount === 0 ? 'OK' : String(s.missingCount);
    }

    const backupDisconnected =
      report.backupAvailability.length === 0 || report.backupAvailability.every((item) => !item.available);

    const banner = document.getElementById('backup-status-banner');
    if (s.totalSourceFiles === 0) {
      banner.innerHTML =
        '<div class="status-banner status-info"><strong>No PC files indexed yet.</strong> Configure your PC folders in Settings and run a scan to validate backup coverage.</div>';
    } else if (backupDisconnected) {
      banner.innerHTML =
        '<div class="status-banner status-warn"><strong>External backup drive not connected (or not configured).</strong> Showing results from last cached scan. Plug in your drive and click <strong>Scan &amp; Validate</strong>.</div>';
    } else if (s.missingCount === 0) {
      banner.innerHTML = `<div class="status-banner status-ok"><strong>Backup Verified (100% covered):</strong> Every single file on your PC (${s.totalSourceFiles.toLocaleString()} files) exists on your external backup drive (${s.exactMatchCount.toLocaleString()} exact path matches, ${s.relocatedMatchCount.toLocaleString()} relocated matches, plus ${s.backupOnlyCount.toLocaleString()} backup-only historical files).</div>`;
    } else {
      banner.innerHTML = `<div class="status-banner status-err"><strong>${s.missingCount.toLocaleString()} PC file(s) (${formatBytes(s.missingBytes)}) are NOT found anywhere on your external backup drive.</strong></div>`;
    }

    const rootSelect = document.getElementById('backup-target-root');
    const availableBackups = report.backupAvailability.filter((item) => item.available);
    if (availableBackups.length > 1) {
      rootSelect.innerHTML = availableBackups
        .map((item) => `<option value="${escapeHtml(item.path)}">${escapeHtml(item.path)}</option>`)
        .join('');
      rootSelect.classList.remove('hidden');
    } else {
      rootSelect.innerHTML = '';
      rootSelect.classList.add('hidden');
    }

    const copyBtn = document.getElementById('btn-copy-missing');
    if (copyBtn && !state.copyPollTimer) {
      copyBtn.disabled = availableBackups.length === 0 || s.missingCount === 0;
    }

    const coverageText = s.coveragePercent === null || s.coveragePercent === undefined ? '—' : `${s.coveragePercent}%`;

    document.getElementById('backup-kpis').innerHTML = `
      <div class="kpi-card">
        <div class="kpi-label">PC Coverage</div>
        <div class="kpi-value">${coverageText}</div>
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

    const missingNotice = document.getElementById('backup-missing-notice');
    if (s.missingCount > state.backupMissingItems.length) {
      missingNotice.textContent = `Showing ${state.backupMissingItems.length} of ${s.missingCount.toLocaleString()} missing files. Load more or export CSV for the full list.`;
      missingNotice.classList.remove('hidden');
    } else {
      missingNotice.classList.add('hidden');
    }
    document.getElementById('backup-missing-pagination').classList.toggle('hidden', !s.hasMoreMissing);

    const missingContainer = document.getElementById('backup-missing-list');
    if (s.totalSourceFiles === 0) {
      missingContainer.innerHTML = '<div class="empty-state">No PC media files have been scanned yet.</div>';
    } else if (state.backupMissingItems.length === 0) {
      missingContainer.innerHTML = '<div class="empty-state">Zero missing files! Your external backup covers all indexed PC files.</div>';
    } else {
      const allChecked = state.backupMissingItems.every((file) => !state.backupUncheckedMissing.has(file.path));
      missingContainer.innerHTML = `
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th><input type="checkbox" id="missing-select-all" aria-label="Select all missing files" ${allChecked ? 'checked' : ''} /></th>
                <th>Preview</th>
                <th>PC File Path</th>
                <th>Size</th>
                <th>Modified</th>
              </tr>
            </thead>
            <tbody>
              ${state.backupMissingItems
                .map((file) => {
                  const isChecked = !state.backupUncheckedMissing.has(file.path);
                  const pUrl = previewUrl(file.path);
                  const previewCell = file.previewable
                    ? file.mediaType === 'video'
                      ? `<button type="button" class="thumb-btn" data-preview-url="${escapeHtml(pUrl)}" data-preview-title="${escapeHtml(file.path)}" data-preview-video="true" aria-label="Preview video ${escapeHtml(file.fileName)}"><span class="thumb-video-mini">▶ VID</span></button>`
                      : `<button type="button" class="thumb-btn" data-preview-url="${escapeHtml(pUrl)}" data-preview-title="${escapeHtml(file.path)}" data-preview-video="false" aria-label="Preview ${escapeHtml(file.fileName)}"><img class="thumb-mini" src="${escapeHtml(pUrl)}" loading="lazy" alt="${escapeHtml(file.fileName)}" /></button>`
                    : `<span class="muted">${escapeHtml(file.ext)}</span>`;
                  return `
                    <tr>
                      <td><input type="checkbox" class="missing-file-cb" value="${escapeHtml(file.path)}" data-size="${Number(file.size || 0)}" aria-label="Select ${escapeHtml(file.fileName)}" ${isChecked ? 'checked' : ''} /></td>
                      <td>${previewCell}</td>
                      <td class="mono break-all">${escapeHtml(file.path)}</td>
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

    const relocatedNotice = document.getElementById('backup-relocated-notice');
    if (s.relocatedMatchCount > state.backupRelocatedItems.length) {
      relocatedNotice.textContent = `Showing ${state.backupRelocatedItems.length} of ${s.relocatedMatchCount.toLocaleString()} relocated matches.`;
      relocatedNotice.classList.remove('hidden');
    } else {
      relocatedNotice.classList.add('hidden');
    }
    document.getElementById('backup-relocated-pagination').classList.toggle('hidden', !s.hasMoreRelocated);

    const relocatedContainer = document.getElementById('backup-relocated-list');
    if (state.backupRelocatedItems.length === 0) {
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
              ${state.backupRelocatedItems
                .map(
                  (item) => `
                <tr>
                  <td class="mono break-all">${escapeHtml(item.sourcePath)}</td>
                  <td class="mono break-all">${item.backupPaths.map((p) => escapeHtml(p)).join('<br/>')}</td>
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
                  <td>${Number(row.count).toLocaleString()}</td>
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

function getBackupMirrorSelectionPayload() {
  const manualSelections = [...state.backupMirrorManualSelections.entries()].map(([intentId, info]) => ({
    intentId,
    backupPath: info.backupPath,
  }));
  const exactManualSelections = state.backupMirrorIncludeAllExact
    ? []
    : [...state.backupMirrorIncludedExact.entries()].map(([intentId, info]) => ({
        intentId,
        backupPath: info.backupPath,
      }));
  return {
    includeAllExact: state.backupMirrorIncludeAllExact,
    excludedExactIntentIds: state.backupMirrorIncludeAllExact ? [...state.backupMirrorExcludedExact] : [],
    selections: [...exactManualSelections, ...manualSelections],
  };
}

function getBackupMirrorSelectedCount() {
  const s = state.backupMirrorReport?.summary;
  const availableExactTotal = Number(s?.availableExactCount ?? s?.exactMatchCount ?? 0);
  const loadedUnavailableExcluded = [...state.backupMirrorExcludedExact].filter((id) => {
    const found = state.backupMirrorExactItems.find((item) => item.intentId === id);
    return Boolean(found && !found.backupAvailable);
  }).length;
  const effectiveExcludedCount = Math.max(0, state.backupMirrorExcludedExact.size - loadedUnavailableExcluded);
  const exactSelected = state.backupMirrorIncludeAllExact
    ? Math.max(0, availableExactTotal - effectiveExcludedCount)
    : state.backupMirrorIncludedExact.size;
  const manualSelected = state.backupMirrorManualSelections.size;
  return {
    exactSelected,
    manualSelected,
    totalSelected: exactSelected + manualSelected,
  };
}

function syncMirrorExactSelectAllState() {
  const selectAll = document.getElementById('mirror-exact-select-all');
  if (!selectAll) {
    return;
  }
  const s = state.backupMirrorReport?.summary;
  const availableTotal = Number(s?.availableExactCount ?? s?.exactMatchCount ?? 0);
  const { exactSelected } = getBackupMirrorSelectedCount();
  selectAll.disabled = availableTotal === 0;
  selectAll.checked = availableTotal > 0 && exactSelected >= availableTotal;
  selectAll.indeterminate = availableTotal > 0 && exactSelected > 0 && exactSelected < availableTotal;
}

function updateBackupMirrorPaginationControls() {
  const s = state.backupMirrorReport?.summary;
  const busy = state.backupMirrorLoading || state.bulkDeleteRunning;

  const exactPagination = document.getElementById('backup-mirror-exact-pagination');
  const exactBtn = document.getElementById('btn-backup-mirror-exact-load-more');
  const exactRemaining = s ? Math.max(0, Number(s.exactMatchCount || 0) - state.backupMirrorExactItems.length) : 0;
  const hasMoreExact = Boolean(s?.hasMoreExact && exactRemaining > 0);
  if (exactPagination) {
    exactPagination.classList.toggle('hidden', !hasMoreExact);
  }
  if (exactBtn) {
    exactBtn.disabled = busy;
    const nextBatch = Math.min(state.backupMirrorLimit, exactRemaining);
    exactBtn.textContent = state.backupMirrorLoading
      ? 'Loading…'
      : `Load ${nextBatch.toLocaleString()} More (${exactRemaining.toLocaleString()} remaining)`;
  }

  const manualPagination = document.getElementById('backup-mirror-manual-pagination');
  const manualBtn = document.getElementById('btn-backup-mirror-manual-load-more');
  const manualRemaining = s ? Math.max(0, Number(s.manualReviewCount || 0) - state.backupMirrorManualItems.length) : 0;
  const hasMoreManual = Boolean(s?.hasMoreManual && manualRemaining > 0);
  if (manualPagination) {
    manualPagination.classList.toggle('hidden', !hasMoreManual);
  }
  if (manualBtn) {
    manualBtn.disabled = busy;
    const nextBatch = Math.min(state.backupMirrorLimit, manualRemaining);
    manualBtn.textContent = state.backupMirrorLoading
      ? 'Loading…'
      : `Load ${nextBatch.toLocaleString()} More (${manualRemaining.toLocaleString()} remaining)`;
  }
}

function updateBackupMirrorActionButton() {
  const applyBtn = document.getElementById('btn-apply-backup-mirror');
  const dismissManualBtn = document.getElementById('btn-mirror-dismiss-all-manual');
  const dismissAbsentBtn = document.getElementById('btn-mirror-dismiss-absent');
  const busy =
    state.bulkDeleteRunning ||
    state.bulkDeletePlanning ||
    state.backupMirrorPlanning ||
    state.backupMirrorDismissing ||
    Boolean(state.copyPollTimer) ||
    state.isScanning;
  const s = state.backupMirrorReport?.summary;
  const hasAvailableBackup = Boolean(s?.hasAvailableBackup);
  const { totalSelected } = getBackupMirrorSelectedCount();
  if (applyBtn) {
    applyBtn.disabled = busy || state.backupMirrorLoading || !hasAvailableBackup || totalSelected === 0;
    applyBtn.textContent = state.backupMirrorPlanning
      ? 'Calculating…'
      : `Apply Mirror-Delete (${totalSelected.toLocaleString()} Selected)`;
  }
  if (dismissManualBtn) {
    const manualCount = Number(s?.manualReviewCount || 0);
    dismissManualBtn.classList.toggle('hidden', manualCount === 0);
    dismissManualBtn.disabled = busy || state.backupMirrorLoading || manualCount === 0;
    dismissManualBtn.textContent = `Dismiss All Manual Review (${manualCount.toLocaleString()})`;
  }
  if (dismissAbsentBtn) {
    const absentCount = s?.hasIndexedBackup ? Number(s?.alreadyAbsentCount || 0) : 0;
    dismissAbsentBtn.classList.toggle('hidden', absentCount === 0);
    dismissAbsentBtn.disabled = busy || state.backupMirrorLoading || absentCount === 0;
    dismissAbsentBtn.textContent = `Dismiss Already-Absent (${absentCount.toLocaleString()})`;
  }
  document.querySelectorAll('.btn-mirror-dismiss').forEach((btn) => {
    btn.disabled = busy || state.backupMirrorLoading;
  });
  updateBackupMirrorPaginationControls();
}

function formatMirrorManualReason(reason) {
  if (reason === 'no-source-copy') {
    return { label: 'No Copy Left on PC', pillClass: 'pill-red' };
  }
  if (reason === 'unmapped-source-folder') {
    return { label: 'Unmapped Source Folder', pillClass: 'pill-yellow' };
  }
  return { label: 'Relocated on Backup', pillClass: 'pill-yellow' };
}

function renderBackupMirrorSummary() {
  const summaryEl = document.getElementById('backup-mirror-summary');
  const badgeEl = document.getElementById('backup-mirror-badge');
  const bannerEl = document.getElementById('backup-mirror-banner');
  const s = state.backupMirrorReport?.summary;
  if (!s) {
    if (summaryEl) {
      summaryEl.textContent = '';
    }
    if (bannerEl) {
      bannerEl.className = 'hidden';
      bannerEl.innerHTML = '';
    }
    return;
  }
  const actionableCount = Number(s.exactMatchCount || 0) + Number(s.manualReviewCount || 0);
  if (badgeEl) {
    badgeEl.textContent = String(actionableCount);
  }
  if (bannerEl) {
    if (!s.hasIndexedBackup) {
      bannerEl.className = 'status-banner status-warn';
      bannerEl.innerHTML =
        '<strong>External backup drive not scanned yet.</strong> Connect your external backup drive and click <strong>Scan &amp; Validate</strong> to match your remembered PC deletions against backup copies.';
    } else if (!s.hasAvailableBackup && actionableCount > 0) {
      bannerEl.className = 'status-banner status-warn';
      bannerEl.innerHTML =
        '<strong>External backup drive is disconnected.</strong> Showing cached matches — reconnect your backup drive before applying mirror-deletes.';
    } else {
      bannerEl.className = 'hidden';
      bannerEl.innerHTML = '';
    }
  }
  if (summaryEl) {
    if (!s.hasIndexedBackup) {
      summaryEl.textContent = `${Number(s.pendingIntentsCount || 0).toLocaleString()} remembered PC deletion(s) waiting for an initial external backup scan`;
      return;
    }
    const parts = [
      `${Number(s.exactMatchCount || 0).toLocaleString()} exact match(es) ready (${formatBytes(s.exactMatchBytes || 0)})`,
      `${Number(s.manualReviewCount || 0).toLocaleString()} needing manual review`,
    ];
    if (Number(s.protectedOnlyCopyCount || 0) > 0) {
      parts.push(`${Number(s.protectedOnlyCopyCount).toLocaleString()} protected (only copy on backup)`);
    }
    if (Number(s.alreadyAbsentCount || 0) > 0) {
      parts.push(`${Number(s.alreadyAbsentCount).toLocaleString()} already absent on backup`);
    }
    if (!s.hasAvailableBackup && actionableCount > 0) {
      parts.push('External backup drive disconnected — connect drive before applying');
    }
    summaryEl.textContent = parts.join(' · ');
  }
}

function renderBackupMirrorExact() {
  const container = document.getElementById('backup-mirror-exact-list');
  const notice = document.getElementById('backup-mirror-exact-notice');
  const s = state.backupMirrorReport?.summary;
  if (!container || !s) {
    return;
  }
  if (Number(s.exactMatchCount || 0) > state.backupMirrorExactItems.length) {
    notice.textContent = `Showing ${state.backupMirrorExactItems.length.toLocaleString()} of ${Number(s.exactMatchCount).toLocaleString()} exact match(es). All connected exact matches remain pre-checked unless unchecked.`;
    notice.classList.remove('hidden');
  } else {
    notice.classList.add('hidden');
  }

  if (state.backupMirrorExactItems.length === 0) {
    container.innerHTML = !s.hasIndexedBackup
      ? '<div class="empty-state">No external backup files indexed yet. Connect your backup drive and click <strong>Scan &amp; Validate</strong> to see exact mirror-delete matches.</div>'
      : '<div class="empty-state">No exact-path backup matches pending mirror-delete. Soft-deleted PC duplicates with matching backup paths and SHA-256 will appear here automatically.</div>';
    updateBackupMirrorPaginationControls();
    return;
  }

  container.innerHTML = `
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th><input type="checkbox" id="mirror-exact-select-all" aria-label="Select all exact backup matches" /></th>
            <th>Preview</th>
            <th>Backup Path &amp; Original PC Deletion</th>
            <th>Size</th>
            <th>Safety Check</th>
            <th>Action</th>
          </tr>
        </thead>
        <tbody>
          ${state.backupMirrorExactItems
            .map((item) => {
              const isSelected = state.backupMirrorIncludeAllExact
                ? !state.backupMirrorExcludedExact.has(item.intentId)
                : state.backupMirrorIncludedExact.has(item.intentId);
              const isChecked = item.backupAvailable && isSelected;
              const pUrl = previewUrl(item.backupPath);
              const previewCell =
                item.backupAvailable && item.previewable
                  ? item.mediaType === 'video'
                    ? `<button type="button" class="thumb-btn" data-preview-url="${escapeHtml(pUrl)}" data-preview-title="${escapeHtml(item.backupPath)}" data-preview-video="true" aria-label="Preview video ${escapeHtml(item.fileName)}"><span class="thumb-video-mini">▶ VID</span></button>`
                    : `<button type="button" class="thumb-btn" data-preview-url="${escapeHtml(pUrl)}" data-preview-title="${escapeHtml(item.backupPath)}" data-preview-video="false" aria-label="Preview ${escapeHtml(item.fileName)}"><img class="thumb-mini" src="${escapeHtml(pUrl)}" loading="lazy" alt="${escapeHtml(item.fileName)}" /></button>`
                  : item.backupAvailable && item.ext
                    ? `<span class="muted">${escapeHtml(item.ext)}</span>`
                    : '<span class="muted">-</span>';
              const availPill = item.backupAvailable
                ? `<span class="pill pill-green">${Number(item.remainingBackupCopiesAfter)} copy(ies) kept on Backup</span>`
                : '<span class="pill pill-red">Drive Disconnected</span>';
              return `
                <tr data-intent-id="${escapeHtml(item.intentId)}">
                  <td><input type="checkbox" class="mirror-exact-cb" data-intent-id="${escapeHtml(item.intentId)}" data-backup-path="${escapeHtml(item.backupPath)}" data-size="${Number(item.size || 0)}" aria-label="Mirror-delete ${escapeHtml(item.fileName)}" ${isChecked ? 'checked' : ''} ${item.backupAvailable ? '' : 'disabled'} /></td>
                  <td>${previewCell}</td>
                  <td>
                    <div class="mono break-all">${escapeHtml(item.backupPath)}</div>
                    <div class="mirror-subpath mono">PC deleted: ${escapeHtml(item.sourcePath)} · PC copies remaining: ${Number(item.sourceCopyCount || 0)}</div>
                  </td>
                  <td>${formatBytes(item.size)}</td>
                  <td>${availPill}</td>
                  <td><button type="button" class="btn btn-ghost btn-xs btn-mirror-dismiss" data-intent-id="${escapeHtml(item.intentId)}" aria-label="Dismiss mirror-delete for ${escapeHtml(item.fileName)}">Dismiss</button></td>
                </tr>
              `;
            })
            .join('')}
        </tbody>
      </table>
    </div>
  `;
  syncMirrorExactSelectAllState();
  updateBackupMirrorPaginationControls();
}

function renderBackupMirrorManual() {
  const container = document.getElementById('backup-mirror-manual-list');
  const notice = document.getElementById('backup-mirror-manual-notice');
  const s = state.backupMirrorReport?.summary;
  if (!container || !s) {
    return;
  }
  if (Number(s.manualReviewCount || 0) > state.backupMirrorManualItems.length) {
    notice.textContent = `Showing ${state.backupMirrorManualItems.length.toLocaleString()} of ${Number(s.manualReviewCount).toLocaleString()} manual review item(s).`;
    notice.classList.remove('hidden');
  } else {
    notice.classList.add('hidden');
  }

  if (state.backupMirrorManualItems.length === 0) {
    container.innerHTML = !s.hasIndexedBackup
      ? '<div class="empty-state">Scan your external backup drive to check for relocated or ambiguous backup copies.</div>'
      : '<div class="empty-state">No relocated or ambiguous backup copies need manual review.</div>';
    updateBackupMirrorPaginationControls();
    return;
  }

  container.innerHTML = state.backupMirrorManualItems
    .map((item) => {
      const reasonInfo = formatMirrorManualReason(item.reason);
      const selected = state.backupMirrorManualSelections.get(item.intentId);
      const pcCopyText =
        Number(item.sourceCopyCount || 0) > 0
          ? `${Number(item.sourceCopyCount)} copy(ies) on PC`
          : '0 copies indexed on PC';
      const sourceFileName = splitFilePath(item.sourcePath).name || item.sourcePath;
      return `
        <div class="mirror-manual-card" data-intent-id="${escapeHtml(item.intentId)}" data-sha="${escapeHtml(item.sha256)}" data-max-deletable="${Number(item.maxDeletable || 0)}">
          <div class="mirror-manual-head">
            <div class="mirror-manual-title">
              <div class="dup-pills">
                <span class="pill ${reasonInfo.pillClass}">${escapeHtml(reasonInfo.label)}</span>
                <span class="pill pill-blue">${Number(item.backupCopyCount)} backup copies · select up to 1 · at least 1 kept on Backup</span>
                <span class="muted">${escapeHtml(pcCopyText)} · ${formatBytes(item.size)}</span>
              </div>
              <div class="mono break-all">PC deleted: ${escapeHtml(item.sourcePath)}</div>
            </div>
            <button type="button" class="btn btn-secondary btn-xs btn-mirror-dismiss" data-intent-id="${escapeHtml(item.intentId)}" aria-label="Dismiss mirror-delete for ${escapeHtml(sourceFileName)}">Dismiss</button>
          </div>
          <div class="mirror-candidates-list">
            ${(item.candidates || [])
              .map((cand) => {
                const isSelected = Boolean(cand.backupAvailable && selected && selected.backupPath === cand.backupPath);
                const pUrl = previewUrl(cand.backupPath);
                const previewBtn =
                  cand.backupAvailable && cand.previewable
                    ? cand.mediaType === 'video'
                      ? `<button type="button" class="thumb-btn" data-preview-url="${escapeHtml(pUrl)}" data-preview-title="${escapeHtml(cand.backupPath)}" data-preview-video="true" aria-label="Preview video ${escapeHtml(cand.fileName)}"><span class="thumb-video-mini">▶ VID</span></button>`
                      : `<button type="button" class="thumb-btn" data-preview-url="${escapeHtml(pUrl)}" data-preview-title="${escapeHtml(cand.backupPath)}" data-preview-video="false" aria-label="Preview ${escapeHtml(cand.fileName)}"><img class="thumb-mini" src="${escapeHtml(pUrl)}" loading="lazy" alt="${escapeHtml(cand.fileName)}" /></button>`
                    : '';
                return `
                  <div class="mirror-candidate-row ${isSelected ? 'is-selected' : ''}">
                    <div class="mirror-candidate-main">
                      ${previewBtn}
                      <label class="mirror-candidate-label">
                        <input type="checkbox" class="mirror-manual-cb" data-intent-id="${escapeHtml(item.intentId)}" data-backup-path="${escapeHtml(cand.backupPath)}" data-sha="${escapeHtml(item.sha256)}" data-size="${Number(cand.size || 0)}" data-max-deletable="${Number(item.maxDeletable || 0)}" aria-label="Select backup copy ${escapeHtml(cand.backupPath)}" ${isSelected ? 'checked' : ''} ${cand.backupAvailable ? '' : 'disabled'} />
                        <div class="mirror-candidate-info">
                          <div class="mono break-all">${escapeHtml(cand.backupPath)}</div>
                          <div class="muted">${formatBytes(cand.size)}${cand.exactPathMatch ? ' · Same relative path' : ''}</div>
                        </div>
                      </label>
                    </div>
                    ${cand.backupAvailable ? '<span class="pill pill-green">Connected</span>' : '<span class="pill pill-red">Drive Disconnected</span>'}
                  </div>
                `;
              })
              .join('')}
          </div>
        </div>
      `;
    })
    .join('');
  updateBackupMirrorPaginationControls();
}

async function loadBackupMirrorPlan(mode = 'reset', { preserveSelections = false, prunedIntentIds = [] } = {}) {
  if (mode !== 'reset' && (state.backupMirrorLoading || state.bulkDeleteRunning)) {
    return;
  }
  const exactPaginationEl = document.getElementById('backup-mirror-exact-pagination');
  const manualPaginationEl = document.getElementById('backup-mirror-manual-pagination');
  const exactPaginationHadFocus =
    mode === 'append-exact' && Boolean(exactPaginationEl && exactPaginationEl.contains(document.activeElement));
  const manualPaginationHadFocus =
    mode === 'append-manual' && Boolean(manualPaginationEl && manualPaginationEl.contains(document.activeElement));

  const nextExactOffset = mode === 'append-exact' ? state.backupMirrorExactItems.length : 0;
  const nextManualOffset = mode === 'append-manual' ? state.backupMirrorManualItems.length : 0;
  const nextLimit =
    mode === 'reset' && preserveSelections
      ? Math.min(500, Math.max(state.backupMirrorLimit, state.backupMirrorExactItems.length, state.backupMirrorManualItems.length))
      : state.backupMirrorLimit;

  if (mode === 'reset') {
    if (preserveSelections) {
      for (const id of prunedIntentIds) {
        state.backupMirrorExcludedExact.delete(id);
        state.backupMirrorIncludedExact.delete(id);
        state.backupMirrorManualSelections.delete(id);
      }
    } else {
      state.backupMirrorIncludeAllExact = true;
      state.backupMirrorExcludedExact.clear();
      state.backupMirrorIncludedExact.clear();
      state.backupMirrorManualSelections.clear();
      const exactList = document.getElementById('backup-mirror-exact-list');
      const manualList = document.getElementById('backup-mirror-manual-list');
      if (exactList && state.backupMirrorReport === null) {
        exactList.innerHTML = '<div class="empty-state">Checking remembered PC deletions against external backup...</div>';
      }
      if (manualList && state.backupMirrorReport === null) {
        manualList.innerHTML = '<div class="empty-state">Loading manual review items...</div>';
      }
    }
  }

  const reqId = ++state.backupMirrorRequestSeq;
  state.backupMirrorLoading = true;
  updateBackupMirrorActionButton();
  try {
    const params = new URLSearchParams({
      limit: String(nextLimit),
      exactOffset: String(nextExactOffset),
      manualOffset: String(nextManualOffset),
    });
    const report = await api(`/api/backup/mirror-plan?${params.toString()}`);
    if (reqId !== state.backupMirrorRequestSeq) {
      return;
    }
    state.backupMirrorReport = report;
    let firstAppendedExactId = null;
    let firstAppendedManualId = null;

    if (mode === 'append-exact') {
      const seen = new Set(state.backupMirrorExactItems.map((i) => i.intentId));
      const uniqueNew = (report.exactMatches || []).filter((i) => !seen.has(i.intentId));
      firstAppendedExactId = uniqueNew[0]?.intentId || null;
      state.backupMirrorExactItems = [...state.backupMirrorExactItems, ...uniqueNew];
      state.backupMirrorExactOffset = state.backupMirrorExactItems.length;
    } else if (mode === 'reset') {
      state.backupMirrorExactItems = report.exactMatches || [];
      state.backupMirrorExactOffset = state.backupMirrorExactItems.length;
    }

    if (mode === 'append-manual') {
      const seen = new Set(state.backupMirrorManualItems.map((i) => i.intentId));
      const uniqueNew = (report.needsManualReview || []).filter((i) => !seen.has(i.intentId));
      firstAppendedManualId = uniqueNew[0]?.intentId || null;
      state.backupMirrorManualItems = [...state.backupMirrorManualItems, ...uniqueNew];
      state.backupMirrorManualOffset = state.backupMirrorManualItems.length;
    } else if (mode === 'reset') {
      state.backupMirrorManualItems = report.needsManualReview || [];
      state.backupMirrorManualOffset = state.backupMirrorManualItems.length;
    }

    if (preserveSelections) {
      const activeExactIds = new Set(state.backupMirrorExactItems.map((i) => i.intentId));
      const activeManualIds = new Set(state.backupMirrorManualItems.map((i) => i.intentId));
      if (!report.summary.hasMoreExact) {
        for (const id of [...state.backupMirrorExcludedExact]) {
          if (!activeExactIds.has(id)) {
            state.backupMirrorExcludedExact.delete(id);
          }
        }
        for (const id of [...state.backupMirrorIncludedExact.keys()]) {
          if (!activeExactIds.has(id)) {
            state.backupMirrorIncludedExact.delete(id);
          }
        }
      }
      if (!report.summary.hasMoreManual) {
        for (const id of [...state.backupMirrorManualSelections.keys()]) {
          if (!activeManualIds.has(id)) {
            state.backupMirrorManualSelections.delete(id);
          }
        }
      }
    }

    renderBackupMirrorSummary();
    if (mode === 'append-exact') {
      renderBackupMirrorExact();
      if (exactPaginationHadFocus && !report.summary.hasMoreExact && firstAppendedExactId) {
        const container = document.getElementById('backup-mirror-exact-list');
        focusFirstAppendedGroup(
          container,
          `tr[data-intent-id="${CSS.escape(firstAppendedExactId)}"]`,
          'backup-subtab-mirror',
        );
      }
    } else if (mode === 'append-manual') {
      renderBackupMirrorManual();
      if (manualPaginationHadFocus && !report.summary.hasMoreManual && firstAppendedManualId) {
        const container = document.getElementById('backup-mirror-manual-list');
        focusFirstAppendedGroup(
          container,
          `.mirror-manual-card[data-intent-id="${CSS.escape(firstAppendedManualId)}"]`,
          'backup-subtab-mirror',
        );
      }
    } else {
      renderBackupMirrorExact();
      renderBackupMirrorManual();
    }
  } catch (error) {
    if (reqId === state.backupMirrorRequestSeq) {
      if (mode === 'reset') {
        const exactList = document.getElementById('backup-mirror-exact-list');
        const manualList = document.getElementById('backup-mirror-manual-list');
        if (exactList) {
          exactList.innerHTML = `<div class="empty-state">Could not load backup mirror plan: ${escapeHtml(error.message)}</div>`;
        }
        if (manualList) {
          manualList.innerHTML = `<div class="empty-state">Could not load manual review items: ${escapeHtml(error.message)}</div>`;
        }
      }
      showToast(error.message);
    }
  } finally {
    if (reqId === state.backupMirrorRequestSeq) {
      state.backupMirrorLoading = false;
      updateBackupMirrorActionButton();
    }
  }
}

async function runBackupMirrorPlanAndExecute(triggerBtn = null) {
  if (
    state.backupMirrorPlanning ||
    state.bulkDeleteRunning ||
    state.bulkDeletePlanning ||
    Boolean(state.copyPollTimer) ||
    state.isScanning
  ) {
    return;
  }
  const payload = getBackupMirrorSelectionPayload();
  const { totalSelected } = getBackupMirrorSelectedCount();
  if (totalSelected === 0) {
    showToast('Select at least one backup file to mirror-delete.');
    return;
  }

  state.backupMirrorPlanning = true;
  updateBackupMirrorActionButton();
  let restoreFocus = false;

  try {
    const plan = await api('/api/backup/mirror-plan', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    if (!plan || plan.fileCount === 0) {
      restoreFocus = true;
      const warnMsg = plan?.warnings?.length
        ? plan.warnings.join(' ')
        : 'No eligible backup files to mirror-delete (files may be protected as the last copy or on a disconnected drive).';
      showToast(warnMsg);
      return;
    }

    const folderLines = (plan.folderBreakdown || []).map(
      (item) => `${item.folderPath} — ${item.fileCount.toLocaleString()} file(s) (${formatBytes(item.bytes)})`,
    );
    const moreFolders =
      plan.totalAffectedFolders > folderLines.length
        ? [`…and ${(plan.totalAffectedFolders - folderLines.length).toLocaleString()} more folder(s)`]
        : [];
    const sampleLines = (plan.samplePaths || []).slice(0, 5);
    const moreFiles =
      plan.fileCount > sampleLines.length
        ? [`…and ${(plan.fileCount - sampleLines.length).toLocaleString()} more file(s)`]
        : [];
    const detail = [
      'Backup folders affected:',
      ...folderLines,
      ...moreFolders,
      '',
      'Sample backup files to quarantine:',
      ...sampleLines,
      ...moreFiles,
    ].join('\n');

    const confirmed = await openConfirmDialog({
      title: 'Preview & Confirm External Backup Mirror-Delete',
      warning: plan.warnings?.length ? plan.warnings.join(' ') : '',
      message: `Quarantine ${plan.fileCount.toLocaleString()} file(s) (${formatBytes(plan.totalBytes)} · ${plan.exactCount.toLocaleString()} exact, ${plan.manualCount.toLocaleString()} manual review) into ${plan.quarantineDirName} on the same external backup drive? ${plan.keptSafeguard}`,
      detail,
      confirmLabel: `Mirror-Delete ${plan.fileCount.toLocaleString()} File(s)`,
      triggerElement: triggerBtn,
    });
    if (!confirmed) {
      restoreFocus = true;
      return;
    }

    const started = await api('/api/backup/mirror-delete', {
      method: 'POST',
      body: JSON.stringify({
        ...payload,
        expectedPlanToken: plan.planToken,
      }),
    });
    if (!started.started) {
      restoreFocus = true;
      showToast(started.message || 'No eligible backup files to mirror-delete.');
      await loadBackupMirrorPlan('reset');
      loadBadgesOnly();
      return;
    }
    updateBulkDeleteBanner(started.activeDeleteJob);
    if (started.activeDeleteJob?.running) {
      startBulkDeletePolling();
    } else if (started.activeDeleteJob?.finishedAt) {
      state.lastHandledDeleteJobFinishedAt = started.activeDeleteJob.finishedAt;
      showBulkDeleteCompletionToast(started.activeDeleteJob);
      refreshActiveTab();
    }
  } catch (error) {
    restoreFocus = true;
    showToast(error.message);
  } finally {
    state.backupMirrorPlanning = false;
    updateBackupMirrorActionButton();
    if (restoreFocus && triggerBtn && triggerBtn.isConnected && !triggerBtn.disabled) {
      triggerBtn.focus();
    }
  }
}

async function dismissBackupMirrorIntents(payload, { triggerElement = null } = {}) {
  if (state.backupMirrorDismissing || state.bulkDeleteRunning || Boolean(state.copyPollTimer)) {
    return;
  }
  const triggerWasInsideMirror = Boolean(
    triggerElement && document.getElementById('backup-view-mirror')?.contains(triggerElement),
  );
  const triggerListId = triggerElement?.closest('#backup-mirror-exact-list')
    ? 'backup-mirror-exact-list'
    : triggerElement?.closest('#backup-mirror-manual-list')
      ? 'backup-mirror-manual-list'
      : null;

  state.backupMirrorDismissing = true;
  updateBackupMirrorActionButton();
  let dismissSucceeded = false;
  try {
    const res = await api('/api/backup/mirror-dismiss', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    const count = Number(res.dismissedCount || 0);
    showToast(
      count > 0
        ? `Dismissed ${count.toLocaleString()} mirror-delete item(s) — backup files left untouched.`
        : 'No pending mirror-delete items to dismiss.',
    );
    const prunedIds = Array.isArray(payload.intentIds) ? payload.intentIds : [];
    if (payload.dismissAllManual) {
      state.backupMirrorManualSelections.clear();
    }
    await loadBackupMirrorPlan('reset', { preserveSelections: true, prunedIntentIds: prunedIds });
    loadBadgesOnly();
    dismissSucceeded = true;
  } catch (error) {
    showToast(error.message);
  } finally {
    state.backupMirrorDismissing = false;
    updateBackupMirrorActionButton();
    if (dismissSucceeded && triggerWasInsideMirror) {
      const container = triggerListId ? document.getElementById(triggerListId) : null;
      const nextFocus =
        container?.querySelector('.btn-mirror-dismiss:not([disabled])') ||
        document.getElementById('backup-subtab-mirror');
      if (nextFocus && typeof nextFocus.focus === 'function') {
        nextFocus.focus();
      }
    }
  }
}

function renderQuarantineTable() {
  const container = document.getElementById('quarantine-list');
  const filter = document.getElementById('quarantine-search').value.trim().toLowerCase();
  const entries = filter
    ? state.quarantineEntries.filter(
        (e) =>
          String(e.originalPath || '').toLowerCase().includes(filter) ||
          String(e.quarantinePath || '').toLowerCase().includes(filter) ||
          String(e.reason || '').toLowerCase().includes(filter) ||
          String(e.scope || '').toLowerCase().includes(filter) ||
          String(e.batchId || '').toLowerCase().includes(filter),
      )
    : state.quarantineEntries;

  const purgeAllBtn = document.getElementById('btn-purge-all');
  purgeAllBtn.disabled = state.quarantineStats.activeCount === 0;
  purgeAllBtn.textContent =
    state.quarantineStats.activeCount > 0
      ? `Permanently Purge Active (${state.quarantineStats.activeCount})`
      : 'Permanently Purge Active';

  if (entries.length === 0) {
    container.innerHTML = filter
      ? '<div class="card empty-state">No quarantined entries match your filter.</div>'
      : '<div class="card empty-state">Quarantine is empty. Soft-deleted duplicates will appear here with 1-click Restore.</div>';
    return;
  }

  const totalActiveByBatch = new Map();
  const batchHasBackup = new Map();
  for (const item of state.quarantineEntries) {
    if (!item.restoredAt && !item.purgedAt && item.mode === 'quarantine') {
      totalActiveByBatch.set(item.batchId, (totalActiveByBatch.get(item.batchId) || 0) + 1);
      if (item.scope === 'backup') {
        batchHasBackup.set(item.batchId, true);
      }
    }
  }
  const visibleBatchIds = new Set(
    entries
      .filter((item) => !item.restoredAt && !item.purgedAt && item.mode === 'quarantine')
      .map((item) => item.batchId),
  );

  const batchBarHtml = [...visibleBatchIds]
    .map((batchId) => {
      const totalCount = totalActiveByBatch.get(batchId) || 0;
      const suffix = filter ? ' total files' : ' files';
      const labelPrefix = batchHasBackup.get(batchId) ? 'Undo Backup Batch' : 'Undo Batch';
      return `<button type="button" class="btn btn-secondary btn-sm btn-restore-batch" data-batch-id="${escapeHtml(batchId)}">${labelPrefix} ${escapeHtml(batchId.slice(0, 15))} (${totalCount}${suffix})</button>`;
    })
    .join(' ');

  container.innerHTML = `
    ${batchBarHtml ? `<div class="card"><div class="inline-controls">${batchBarHtml}</div></div>` : ''}
    <div class="card table-wrap">
      <table>
        <thead>
          <tr>
            <th>Preview</th>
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
              const isBackup = entry.scope === 'backup';
              const isBackupDisconnected = isBackup && entry.backupAvailable === false && !isClosed;
              const statusBadge = entry.restoredAt
                ? '<span class="pill pill-green">Restored</span>'
                : entry.purgedAt
                  ? '<span class="pill pill-red">Purged</span>'
                  : entry.mode === 'recycle-bin'
                    ? '<span class="pill pill-blue">Windows Recycle Bin</span>'
                    : '<span class="pill pill-yellow">Quarantined</span>';
              const scopeBadge = isBackup ? '<span class="pill pill-blue">Backup Drive</span>' : '';
              const disconnectedBadge = isBackupDisconnected
                ? '<span class="pill pill-red">Drive Disconnected</span>'
                : '';
              const canPreview =
                !isClosed &&
                !isBackupDisconnected &&
                entry.mode === 'quarantine' &&
                entry.quarantinePath &&
                entry.previewable;
              const qUrl = canPreview ? previewUrl(entry.quarantinePath) : '';
              const previewCell = canPreview
                ? entry.mediaType === 'video'
                  ? `<button type="button" class="thumb-btn" data-preview-url="${escapeHtml(qUrl)}" data-preview-title="${escapeHtml(entry.originalPath)}" data-preview-video="true" aria-label="Preview video"><span class="thumb-video-mini">▶ VID</span></button>`
                  : `<button type="button" class="thumb-btn" data-preview-url="${escapeHtml(qUrl)}" data-preview-title="${escapeHtml(entry.originalPath)}" data-preview-video="false" aria-label="Preview quarantined image"><img class="thumb-mini" src="${escapeHtml(qUrl)}" loading="lazy" alt="Quarantined preview" /></button>`
                : '<span class="muted">-</span>';
              const actionsCell =
                !isClosed && entry.mode === 'quarantine'
                  ? `<div class="inline-controls">
                       <button type="button" class="btn btn-success btn-sm btn-restore-one" data-id="${escapeHtml(entry.id)}">Restore</button>
                       <button type="button" class="btn btn-danger btn-sm btn-purge-one" data-id="${escapeHtml(entry.id)}" data-path="${escapeHtml(entry.originalPath)}" data-size="${Number(entry.size || 0)}" data-scope="${isBackup ? 'backup' : 'source'}">Purge</button>
                     </div>`
                  : entry.mode === 'recycle-bin'
                    ? '<span class="muted">Manage in Windows Recycle Bin</span>'
                    : '-';
              const backupLocationNote =
                isBackup && entry.quarantinePath && !isClosed
                  ? `<div class="mirror-subpath mono">Stored in: ${escapeHtml(entry.quarantinePath)}</div>`
                  : '';
              return `
                <tr>
                  <td>${previewCell}</td>
                  <td>
                    <div class="mono break-all">${escapeHtml(entry.originalPath)}</div>
                    ${backupLocationNote}
                  </td>
                  <td><div class="quarantine-status-stack">${scopeBadge}${disconnectedBadge}${statusBadge}</div></td>
                  <td>${escapeHtml(entry.reason)}</td>
                  <td>${formatBytes(entry.size)}</td>
                  <td>${escapeHtml(formatDate(entry.deletedAt))}</td>
                  <td>${actionsCell}</td>
                </tr>
              `;
            })
            .join('')}
        </tbody>
      </table>
    </div>
  `;
}

async function loadQuarantine() {
  const includeHistory = document.getElementById('quarantine-show-history').checked;
  try {
    const data = await api(`/api/quarantine?includeHistory=${includeHistory}`);
    state.quarantineEntries = data.entries || [];
    state.quarantineStats = data.stats || { activeCount: 0, activeBytes: 0, recycleBinCount: 0 };
    state.quarantineDir = data.quarantineDir || '';
    const hasBackupEntries = state.quarantineEntries.some((entry) => entry.scope === 'backup');
    const dirParts = [];
    if (state.quarantineDir) {
      dirParts.push(`PC quarantine directory: ${state.quarantineDir}`);
    }
    if (hasBackupEntries) {
      dirParts.push('Backup Drive quarantine: <backup-root>/.immich-companion-quarantine');
    }
    document.getElementById('quarantine-dir-label').textContent = dirParts.join(' · ');
    document.getElementById('nav-badge-quarantine').textContent = String(state.quarantineStats.activeCount);
    renderQuarantineTable();
  } catch (error) {
    showToast(error.message);
  }
}

function updateAuditExportLinks() {
  const action = document.getElementById('audit-action-filter').value;
  const status = document.getElementById('audit-status-filter').value;
  const search = document.getElementById('audit-search').value.trim();
  const baseParams = new URLSearchParams({ action, status, search });
  document.getElementById('btn-export-audit-csv').href = `/api/audit-logs/export?format=csv&${baseParams.toString()}`;
  document.getElementById('btn-export-audit-json').href = `/api/audit-logs/export?format=json&${baseParams.toString()}`;
  document.getElementById('btn-export-audit-jsonl').href = `/api/audit-logs/export?format=jsonl&${baseParams.toString()}`;
}

async function loadAuditLogs(append = false) {
  const reqId = ++state.auditRequestSeq;
  if (!append) {
    state.auditOffset = 0;
  }
  updateAuditExportLinks();

  const actionFilter = document.getElementById('audit-action-filter').value;
  const statusFilter = document.getElementById('audit-status-filter').value;
  const searchFilter = document.getElementById('audit-search').value.trim();

  const params = new URLSearchParams({
    action: actionFilter,
    status: statusFilter,
    search: searchFilter,
    limit: String(state.auditLimit),
    offset: String(state.auditOffset),
  });

  try {
    const data = await api(`/api/audit-logs?${params.toString()}`);
    if (reqId !== state.auditRequestSeq) {
      return;
    }

    if (append) {
      state.auditEntries = [...state.auditEntries, ...(data.entries || [])];
    } else {
      state.auditEntries = data.entries || [];
    }

    const s = data.summary || {};
    document.getElementById('nav-badge-audit').textContent = String(s.totalCount ?? 0);
    document.getElementById('audit-log-path-label').textContent = data.logFilePath
      ? `Append-only log file: ${data.logFilePath}`
      : '';

    const skippedKpiNote = Number(s.skippedCount || 0) > 0 ? ` · ${Number(s.skippedCount).toLocaleString()} skipped` : '';
    const mirrorDeleteNote =
      Number(s.backupMirrorDeleteCount || 0) > 0
        ? ` · ${Number(s.backupMirrorDeleteCount).toLocaleString()} mirror-deleted`
        : '';
    document.getElementById('audit-kpis').innerHTML = `
      <div class="kpi-card">
        <div class="kpi-label">Total Image Events</div>
        <div class="kpi-value">${Number(s.totalCount || 0).toLocaleString()}</div>
        <div class="kpi-sub">${Number(s.successCount || 0).toLocaleString()} succeeded${skippedKpiNote} · ${Number(s.errorCount || 0).toLocaleString()} errors</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Soft-Deleted</div>
        <div class="kpi-value">${Number(s.softDeleteCount || 0).toLocaleString()}</div>
        <div class="kpi-sub">Moved to Quarantine or Recycle Bin</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Restored / Purged</div>
        <div class="kpi-value">${Number(s.restoreCount || 0).toLocaleString()} / ${Number(s.purgeCount || 0).toLocaleString()}</div>
        <div class="kpi-sub">Restored back vs permanently purged</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Backed Up Copies</div>
        <div class="kpi-value">${Number(s.backupCopyCount || 0).toLocaleString()}</div>
        <div class="kpi-sub">${Number(s.skippedCount || 0).toLocaleString()} already present skipped${escapeHtml(mirrorDeleteNote)}</div>
      </div>
    `;

    document.getElementById('audit-summary-bar').textContent =
      `Showing ${state.auditEntries.length} of ${Number(data.totalCount || 0).toLocaleString()} matching audit log entries`;
    document.getElementById('audit-pagination').classList.toggle('hidden', !data.hasMore);

    const container = document.getElementById('audit-list');
    if (state.auditEntries.length === 0) {
      const hasActiveFilters = actionFilter !== 'all' || statusFilter !== 'all' || searchFilter !== '';
      container.innerHTML =
        hasActiveFilters && Number(s.totalCount || 0) > 0
          ? '<div class="card empty-state">No audit log entries match your current filters.</div>'
          : '<div class="card empty-state">No image change audit entries recorded yet. Soft-deletes, restores, purges, and backup copies will be logged here automatically.</div>';
      return;
    }

    container.innerHTML = `
      <div class="card table-wrap">
        <table>
          <thead>
            <tr>
              <th>Timestamp</th>
              <th>Action</th>
              <th>Status</th>
              <th>Source Path</th>
              <th>Destination Path</th>
              <th>Size</th>
              <th>Details</th>
            </tr>
          </thead>
          <tbody>
            ${state.auditEntries
              .map((entry) => {
                const statusPill =
                  entry.status === 'success'
                    ? '<span class="pill pill-green">success</span>'
                    : entry.status === 'skipped'
                      ? '<span class="pill pill-yellow">skipped</span>'
                      : '<span class="pill pill-red">error</span>';
                const actionLabel = entry.action.replaceAll('_', ' ');
                const details = [
                  entry.mode ? `mode: ${entry.mode}` : '',
                  entry.batchId ? `batch: ${entry.batchId}` : '',
                  entry.reason ? `reason: ${entry.reason}` : '',
                  entry.sha256 ? `sha256: ${entry.sha256.slice(0, 12)}` : '',
                  entry.errorMessage ? `error: ${entry.errorMessage}` : '',
                ]
                  .filter(Boolean)
                  .join(' · ');
                return `
                  <tr>
                    <td>${escapeHtml(formatDate(entry.timestamp))}</td>
                    <td><span class="pill pill-blue">${escapeHtml(actionLabel)}</span></td>
                    <td>${statusPill}</td>
                    <td class="mono break-all">${escapeHtml(entry.sourcePath || '-')}</td>
                    <td class="mono break-all">${escapeHtml(entry.destinationPath || '-')}</td>
                    <td>${formatBytes(entry.size)}</td>
                    <td class="muted break-all">${escapeHtml(details || '-')}</td>
                  </tr>
                `;
              })
              .join('')}
          </tbody>
        </table>
      </div>
    `;
  } catch (error) {
    if (reqId === state.auditRequestSeq) {
      showToast(error.message);
    }
  }
}

function renderSettingsFeedback(errors = [], warnings = []) {
  const el = document.getElementById('settings-feedback');
  if (errors.length === 0 && warnings.length === 0) {
    el.className = 'hidden';
    el.innerHTML = '';
    return;
  }
  const parts = [];
  if (errors.length > 0) {
    parts.push(
      `<div class="status-banner status-err"><strong>Could not save settings:</strong><ul class="error-list">${errors
        .map((e) => `<li>${escapeHtml(e)}</li>`)
        .join('')}</ul></div>`,
    );
  }
  if (warnings.length > 0) {
    parts.push(
      `<div class="status-banner status-warn"><strong>Folder Warnings:</strong><ul class="error-list">${warnings
        .map((w) => `<li>${escapeHtml(w)}</li>`)
        .join('')}</ul></div>`,
    );
  }
  el.className = '';
  el.innerHTML = parts.join('');
}

async function loadSettings() {
  renderSettingsFeedback([], []);
  const testResultEl = document.getElementById('immich-test-result');
  testResultEl.className = 'hidden';
  testResultEl.textContent = '';
  try {
    const data = await api('/api/config');
    state.config = data.config;
    state.meta = data.meta;
    const c = data.config;
    document.getElementById('settings-data-dir').textContent = state.meta?.dataDir
      ? `Config & SQLite data directory: ${state.meta.dataDir}`
      : '';
    document.getElementById('cfg-source-folders').value = (c.sourceFolders || []).join('\n');
    document.getElementById('cfg-preferred-folders').value = (c.preferredFolders || []).join('\n');
    document.getElementById('cfg-backup-folders').value = (c.backupFolders || []).join('\n');

    const recycleOpt = document.getElementById('opt-recycle-bin');
    if (state.meta?.platform && state.meta.platform !== 'win32') {
      recycleOpt.disabled = true;
      recycleOpt.textContent = 'Windows Recycle Bin (Unavailable on this OS)';
    } else {
      recycleOpt.disabled = false;
      recycleOpt.textContent = 'Windows Recycle Bin (Windows only)';
    }

    document.getElementById('cfg-soft-delete-mode').value = c.softDeleteMode || 'quarantine';
    document.getElementById('cfg-quarantine-dir').value = c.quarantineDir || '';
    document.getElementById('cfg-exclude-dirs').value = (c.excludeDirNames || []).join('\n');
    document.getElementById('cfg-immich-url').value = c.immichUrl || 'http://localhost:2283';
    document.getElementById('cfg-immich-key').value = '';
    document.getElementById('cfg-clear-immich-key').checked = false;

    const keyStatus = document.getElementById('cfg-immich-key-status');
    const clearWrap = document.getElementById('cfg-clear-key-wrap');
    if (c.hasImmichApiKey) {
      keyStatus.textContent = 'API key is saved locally — leave blank to keep current key.';
      clearWrap.classList.remove('hidden');
    } else {
      keyStatus.textContent = 'No API key saved yet.';
      clearWrap.classList.add('hidden');
    }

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

function parseMappingsStrict(text) {
  const valid = [];
  const invalid = [];
  for (const line of parseLines(text)) {
    const parts = line.split('=>');
    if (parts.length !== 2) {
      invalid.push(line);
      continue;
    }
    const left = parts[0].trim();
    const right = parts[1].trim();
    if (!left || !right) {
      invalid.push(line);
      continue;
    }
    valid.push({ containerPrefix: left, localPrefix: right });
  }
  return { valid, invalid };
}

async function saveSettings() {
  const parsedMappings = parseMappingsStrict(document.getElementById('cfg-path-mappings').value);
  const payload = {
    sourceFolders: parseLines(document.getElementById('cfg-source-folders').value),
    preferredFolders: parseLines(document.getElementById('cfg-preferred-folders').value),
    backupFolders: parseLines(document.getElementById('cfg-backup-folders').value),
    softDeleteMode: document.getElementById('cfg-soft-delete-mode').value,
    quarantineDir: document.getElementById('cfg-quarantine-dir').value.trim(),
    excludeDirNames: parseLines(document.getElementById('cfg-exclude-dirs').value),
    immichUrl: document.getElementById('cfg-immich-url').value.trim(),
    immichApiKey: document.getElementById('cfg-immich-key').value.trim(),
    clearImmichApiKey: document.getElementById('cfg-clear-immich-key').checked,
    autoScanImmichAfterDelete: document.getElementById('cfg-auto-scan-immich').checked,
    pathMappings: parsedMappings.valid,
    invalidPathMappingLines: parsedMappings.invalid,
  };

  try {
    const res = await api('/api/config', { method: 'PUT', body: JSON.stringify(payload) });
    state.config = res.config;
    updateScanButtonsState();
    document.getElementById('open-immich-link').href = state.config.immichUrl || 'http://localhost:2283';
    document.getElementById('cfg-immich-key').value = '';
    document.getElementById('cfg-clear-immich-key').checked = false;
    const keyStatus = document.getElementById('cfg-immich-key-status');
    const clearWrap = document.getElementById('cfg-clear-key-wrap');
    if (res.config.hasImmichApiKey) {
      keyStatus.textContent = 'API key is saved locally — leave blank to keep current key.';
      clearWrap.classList.remove('hidden');
    } else {
      keyStatus.textContent = 'No API key saved yet.';
      clearWrap.classList.add('hidden');
    }
    renderSettingsFeedback([], res.warnings || []);
    showToast(res.warnings?.length ? `Settings saved with ${res.warnings.length} warning(s)` : 'Settings saved');
    loadBadgesOnly();
    if (!state.scanStarting && !state.scanPollingActive) {
      try {
        const scanStatus = await api('/api/scan/status');
        if (!state.scanStarting && !state.scanPollingActive) {
          updateScanBanner(scanStatus.activeScan, scanStatus.resumableScan);
        }
      } catch {}
    }
  } catch (error) {
    renderSettingsFeedback([error.message], []);
    showToast(error.message);
  }
}

async function testImmichConnection(autoFillMappings = false) {
  const resultEl = document.getElementById('immich-test-result');
  resultEl.className = 'status-banner status-info';
  resultEl.textContent = 'Testing connection to Immich...';
  try {
    const data = await api('/api/immich/test', {
      method: 'POST',
      body: JSON.stringify({
        immichUrl: document.getElementById('cfg-immich-url').value.trim(),
        immichApiKey: document.getElementById('cfg-immich-key').value.trim(),
        clearImmichApiKey: document.getElementById('cfg-clear-immich-key').checked,
      }),
    });
    if (data.connected && data.authValid) {
      resultEl.className = 'status-banner status-ok';
      resultEl.textContent = `Connected to Immich v${data.version || '?'} (${data.libraryCount} library(ies) found).`;
      if (autoFillMappings && Array.isArray(data.libraries)) {
        const currentLines = parseLines(document.getElementById('cfg-path-mappings').value);
        const existingPrefixes = new Set(currentLines.map((line) => line.split('=>')[0].trim()));
        const defaultLocal = state.meta?.defaultPicturesDir || 'C:\\Users\\You\\Pictures';
        let added = 0;
        for (const lib of data.libraries) {
          for (const importPath of lib.importPaths || []) {
            if (!existingPrefixes.has(importPath)) {
              currentLines.push(`${importPath} => ${defaultLocal}`);
              existingPrefixes.add(importPath);
              added += 1;
            }
          }
        }
        if (added > 0) {
          document.getElementById('cfg-path-mappings').value = currentLines.join('\n');
          showToast(`Added ${added} path mapping template(s) — verify local folders and click Save Settings`);
        } else {
          showToast('All Immich library import paths are already listed in Path Mappings');
        }
      }
    } else if (data.connected) {
      resultEl.className = 'status-banner status-warn';
      resultEl.textContent = data.authError || 'Immich is reachable, but a valid API key is required.';
    } else {
      resultEl.className = 'status-banner status-err';
      resultEl.textContent = `Could not reach Immich: ${data.error || 'Connection failed'}`;
    }
  } catch (error) {
    resultEl.className = 'status-banner status-err';
    resultEl.textContent = error.message;
  }
}

function attachEventListeners() {
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab, { preserveQueue: true }));
  });

  document.body.addEventListener('click', async (event) => {
    const gotoTarget = event.target.closest('[data-goto]');
    if (gotoTarget) {
      switchTab(gotoTarget.dataset.goto);
      return;
    }

    const quickAddBtn = event.target.closest('#btn-quick-add-pictures');
    if (quickAddBtn && state.meta?.defaultPicturesDir) {
      quickAddBtn.disabled = true;
      try {
        const nextFolders = [state.meta.defaultPicturesDir];
        const res = await api('/api/config', {
          method: 'PUT',
          body: JSON.stringify({
            ...(state.config || {}),
            sourceFolders: nextFolders,
            preferredFolders: nextFolders,
          }),
        });
        state.config = res.config;
        const warnText = res.warnings?.length ? ` (${res.warnings[0]})` : ' — ready to scan!';
        showToast(`Added ${state.meta.defaultPicturesDir}${warnText}`);
        await loadOverview();
      } catch (error) {
        showToast(error.message);
      } finally {
        quickAddBtn.disabled = false;
      }
      return;
    }

    const copyPathBtn = event.target.closest('.btn-copy-path');
    if (copyPathBtn) {
      copyTextToClipboard(copyPathBtn.dataset.copyPath || '');
      return;
    }

    const previewTarget = event.target.closest('[data-preview-url]');
    if (previewTarget) {
      openLightbox(
        previewTarget.dataset.previewTitle || '',
        previewTarget.dataset.previewUrl,
        previewTarget.dataset.previewVideo === 'true',
      );
      return;
    }

    const clearExactFiltersBtn = event.target.closest('.btn-clear-exact-filters');
    if (clearExactFiltersBtn) {
      document.getElementById('exact-search').value = '';
      document.getElementById('exact-media-type').value = 'all';
      document.getElementById('exact-only-preferred').checked = false;
      document.getElementById('exact-only-cross').checked = false;
      const copyNamesEl = document.getElementById('exact-only-copy-names');
      if (copyNamesEl) {
        copyNamesEl.checked = false;
      }
      loadExactDuplicates(false);
      return;
    }

    const clearFolderFiltersBtn = event.target.closest('.btn-clear-folder-filters');
    if (clearFolderFiltersBtn) {
      const searchEl = document.getElementById('folders-search');
      const onlyRedundantEl = document.getElementById('folders-only-redundant');
      if (searchEl) {
        searchEl.value = '';
      }
      if (onlyRedundantEl) {
        onlyRedundantEl.checked = false;
      }
      loadDuplicateFolders(false);
      return;
    }

    const clearPairFiltersBtn = event.target.closest('.btn-clear-pair-filters');
    if (clearPairFiltersBtn) {
      const pairSearchEl = document.getElementById('pairs-search');
      if (pairSearchEl) {
        pairSearchEl.value = '';
      }
      loadFolderPairs(false);
      return;
    }

    const folderChoiceBtn = event.target.closest('.btn-folder-choice');
    if (folderChoiceBtn) {
      if (state.bulkDeleteRunning || state.bulkDeletePlanning || state.exactDeleting || state.isScanning) {
        return;
      }
      const setId = folderChoiceBtn.dataset.setId || '';
      const folderPath = folderChoiceBtn.dataset.folderPath || '';
      const targetChoice = folderChoiceBtn.dataset.choice === 'delete' ? 'delete' : 'keep';
      const set = state.foldersData.find((item) => item.setId === setId);
      if (!set || !folderPath) {
        return;
      }
      const choice = getFolderSetChoice(set);
      if (set.kind === 'competing' && set.folders.length === 2) {
        const other = set.folders.find((f) => f.folderPath !== folderPath);
        if (other) {
          if (targetChoice === 'keep') {
            choice.keepFolders.clear();
            choice.deleteFolders.clear();
            choice.keepFolders.add(folderPath);
            choice.deleteFolders.add(other.folderPath);
          } else {
            choice.keepFolders.clear();
            choice.deleteFolders.clear();
            choice.deleteFolders.add(folderPath);
            choice.keepFolders.add(other.folderPath);
          }
        }
      } else if (set.kind === 'competing') {
        if (targetChoice === 'keep') {
          choice.deleteFolders.delete(folderPath);
          choice.keepFolders.add(folderPath);
        } else {
          if (choice.keepFolders.has(folderPath) && choice.keepFolders.size <= 1) {
            showToast('At least 1 folder must remain as Keep — click Keep on another folder first.');
            return;
          }
          choice.keepFolders.delete(folderPath);
          choice.deleteFolders.add(folderPath);
        }
      } else if (targetChoice === 'keep') {
        choice.deleteFolders.delete(folderPath);
        choice.keepFolders.add(folderPath);
      } else {
        choice.keepFolders.delete(folderPath);
        choice.deleteFolders.add(folderPath);
      }
      if (choice.deleteFolders.size === 0) {
        state.folderSetQueued.delete(setId);
      }
      const focusSelector = `.btn-folder-choice[data-folder-path="${CSS.escape(folderPath)}"][data-choice="${targetChoice}"]`;
      rerenderFolderSetCardInPlace(setId, focusSelector);
      return;
    }

    const cleanFolderSetBtn = event.target.closest('.btn-clean-folder-set');
    if (cleanFolderSetBtn) {
      const setId = cleanFolderSetBtn.dataset.setId || '';
      const set = state.foldersData.find((item) => item.setId === setId);
      if (!set) {
        return;
      }
      const choice = getFolderSetChoice(set);
      const selection = buildFolderSetSelectionPayload(set, choice);
      if (!selection) {
        showToast('Mark at least 1 folder to Delete before applying.');
        return;
      }
      await runBulkPlanAndExecute(
        {
          mode: 'folder-sets',
          selections: [selection],
        },
        cleanFolderSetBtn,
      );
      return;
    }

    const cleanFolderBtn = event.target.closest('.btn-clean-folder');
    if (cleanFolderBtn) {
      await runBulkPlanAndExecute(
        {
          mode: 'folder',
          folderPath: cleanFolderBtn.dataset.folderPath || '',
          includeSubtrees: cleanFolderBtn.dataset.includeSubtrees === 'true',
        },
        cleanFolderBtn,
      );
      return;
    }

    const pairChoiceBtn = event.target.closest('.btn-pair-choice');
    if (pairChoiceBtn) {
      if (state.bulkDeleteRunning || state.bulkDeletePlanning || state.exactDeleting || state.isScanning) {
        return;
      }
      const pairKey = pairChoiceBtn.dataset.pairKey || '';
      const side = pairChoiceBtn.dataset.side === 'B' ? 'B' : 'A';
      const targetChoice = pairChoiceBtn.dataset.choice === 'delete' ? 'delete' : 'keep';
      const nextKeepSide = targetChoice === 'keep' ? side : side === 'A' ? 'B' : 'A';
      state.pairChoices.set(pairKey, nextKeepSide);
      const focusSelector = `.btn-pair-choice[data-side="${side}"][data-choice="${targetChoice}"]`;
      rerenderFolderPairCardInPlace(pairKey, focusSelector);
      return;
    }

    const cleanPairBtn = event.target.closest('.btn-clean-pair');
    if (cleanPairBtn) {
      await runBulkPlanAndExecute(
        {
          mode: 'folder-pair',
          keepFolder: cleanPairBtn.dataset.keepFolder || '',
          deleteFolder: cleanPairBtn.dataset.deleteFolder || '',
        },
        cleanPairBtn,
      );
      return;
    }

    const resolveGroupBtn = event.target.closest('.btn-resolve-group');
    if (resolveGroupBtn) {
      if (state.exactDeleting || state.bulkDeleteRunning) {
        return;
      }
      const sha = resolveGroupBtn.dataset.sha;
      const group = state.exactGroups.find((g) => g.sha256 === sha);
      const keepSet = state.exactSelections.get(sha) || new Set();
      if (!group) {
        return;
      }
      const toDelete = group.files.filter((f) => !keepSet.has(f.path)).map((f) => f.path);
      if (toDelete.length === 0) {
        return;
      }
      const totalBytes = group.fileSize * toDelete.length;
      const modeLabel =
        state.config?.softDeleteMode === 'recycle-bin'
          ? 'Windows Recycle Bin (no in-app undo)'
          : 'Quarantine (1-click undo)';
      const isAllUnchecked = keepSet.size === 0;
      const confirmed = await openConfirmDialog({
        title: isAllUnchecked ? 'Delete ALL Copies in Group?' : 'Confirm Exact Duplicate Soft-Delete',
        message: isAllUnchecked
          ? `WARNING: You unchecked EVERY copy (${toDelete.length} files, ${formatBytes(totalBytes)}) in this group. Soft-delete all copies to ${modeLabel}?`
          : `Soft-delete ${toDelete.length} unchecked duplicate copy(ies) (${formatBytes(totalBytes)}) to ${modeLabel}?`,
        detail: toDelete.slice(0, 5).join('\n') + (toDelete.length > 5 ? `\n…and ${toDelete.length - 5} more` : ''),
        confirmLabel: isAllUnchecked ? 'Soft-Delete All Copies' : `Soft-Delete ${toDelete.length} File(s)`,
      });
      if (!confirmed) {
        return;
      }
      const prevLabel = resolveGroupBtn.textContent;
      const groupHadFocus = Boolean(resolveGroupBtn.closest('.dup-group')?.contains(document.activeElement));
      const reqSeqBeforeDelete = state.exactRequestSeq;
      state.exactDeleting = true;
      state.exactDeletingLabel = '';
      resolveGroupBtn.textContent = 'Soft-Deleting…';
      setExactResolveButtonsDisabled(true);
      updateBulkExactButton();
      updateExactPaginationControls();
      try {
        const result = await performSoftDelete(toDelete, `exact-duplicate:${sha.slice(0, 12)}`);
        const deletedPaths = (result.deleted || []).map((item) => item.originalPath);
        state.exactDeleting = false;
        state.exactDeletingLabel = '';
        setExactResolveButtonsDisabled(false);
        if (state.exactRequestSeq !== reqSeqBeforeDelete) {
          await loadExactDuplicates(false);
        } else if (deletedPaths.length > 0) {
          await applyExactGroupSoftDeleteInPlace(sha, deletedPaths, { restoreFocus: groupHadFocus });
        } else if (resolveGroupBtn.isConnected) {
          resolveGroupBtn.textContent = prevLabel;
        }
        loadBadgesOnly();
      } catch (error) {
        showToast(error.message);
        if (resolveGroupBtn.isConnected) {
          resolveGroupBtn.textContent = prevLabel;
        }
      } finally {
        state.exactDeleting = false;
        state.exactDeletingLabel = '';
        if (resolveGroupBtn.isConnected && resolveGroupBtn.textContent === 'Soft-Deleting…') {
          resolveGroupBtn.textContent = prevLabel;
        }
        setExactResolveButtonsDisabled(false);
        updateBulkExactButton();
        updateExactPaginationControls();
      }
      return;
    }

    const resolveVisualBtn = event.target.closest('.btn-resolve-visual');
    if (resolveVisualBtn) {
      if (state.visualDeleting) {
        return;
      }
      const groupId = resolveVisualBtn.dataset.groupId;
      const group = state.visualGroups.find((g) => g.duplicateId === groupId);
      const keepSet = state.visualSelections.get(groupId) || new Set();
      if (!group) {
        return;
      }
      const candidates = group.assets.filter(
        (asset) => !keepSet.has(asset.id) && asset.localPath && !state.visualDeletedPaths.has(asset.localPath),
      );
      const toDelete = candidates.map((asset) => asset.localPath);
      if (toDelete.length === 0) {
        return;
      }
      const totalBytes = candidates.reduce((sum, asset) => sum + Number(asset.fileSizeInByte || 0), 0);
      const modeLabel =
        state.config?.softDeleteMode === 'recycle-bin'
          ? 'Windows Recycle Bin (no in-app undo)'
          : 'Quarantine (1-click restore in Soft-Deleted tab)';
      const warningPrefix =
        keepSet.size === 0
          ? 'WARNING: You unchecked ALL assets in this visual duplicate group! '
          : 'Visual duplicates are near-matches (not byte-identical). ';
      const confirmed = await openConfirmDialog({
        title: keepSet.size === 0 ? 'Delete ALL Visual Duplicates in Group?' : 'Confirm Visual Duplicate Soft-Delete',
        message: `${warningPrefix}Soft-delete ${toDelete.length} mapped local file(s) (${formatBytes(totalBytes)}) to ${modeLabel}?`,
        detail: toDelete.slice(0, 5).join('\n') + (toDelete.length > 5 ? `\n…and ${toDelete.length - 5} more` : ''),
        confirmLabel: `Soft-Delete ${toDelete.length} File(s)`,
      });
      if (!confirmed) {
        return;
      }

      const prevLabel = resolveVisualBtn.textContent;
      state.visualDeleting = true;
      resolveVisualBtn.disabled = true;
      resolveVisualBtn.textContent = 'Soft-Deleting…';
      try {
        const result = await performSoftDelete(toDelete, `visual-duplicate:${groupId.slice(0, 12)}`);
        const deleted = result.deleted || [];
        for (const item of deleted) {
          state.visualDeletedPaths.add(item.originalPath);
        }
        state.visualDeleting = false;
        if (deleted.length > 0) {
          const groupEl = document
            .getElementById('visual-groups-list')
            ?.querySelector(`.dup-group[data-group-id="${CSS.escape(groupId)}"]`);
          if (groupEl) {
            groupEl.outerHTML = renderVisualGroupHtml(group);
          } else {
            renderVisualGroups();
          }
        } else if (resolveVisualBtn.isConnected) {
          resolveVisualBtn.textContent = prevLabel;
        }
        loadBadgesOnly();
      } catch (error) {
        showToast(error.message);
        if (resolveVisualBtn.isConnected) {
          resolveVisualBtn.textContent = prevLabel;
        }
      } finally {
        state.visualDeleting = false;
        if (resolveVisualBtn.isConnected && resolveVisualBtn.textContent === 'Soft-Deleting…') {
          resolveVisualBtn.textContent = prevLabel;
        }
        const currentBtn = document
          .getElementById('visual-groups-list')
          ?.querySelector(`.btn-resolve-visual[data-group-id="${CSS.escape(groupId)}"]`);
        if (currentBtn) {
          const remainingCount = group.assets.filter(
            (asset) => !keepSet.has(asset.id) && asset.localPath && !state.visualDeletedPaths.has(asset.localPath),
          ).length;
          currentBtn.disabled = remainingCount === 0;
        }
      }
      return;
    }

    const restoreOneBtn = event.target.closest('.btn-restore-one');
    if (restoreOneBtn) {
      restoreOneBtn.disabled = true;
      try {
        const res = await api(`/api/quarantine/${encodeURIComponent(restoreOneBtn.dataset.id)}/restore`, {
          method: 'POST',
        });
        state.visualDeletedPaths.delete(res.originalPath);
        const suffix = res.collisionRenamed ? ' (renamed to avoid overwriting existing file)' : '';
        showToast(`Restored to ${res.restoredPath}${suffix}`);
        await loadQuarantine();
        loadBadgesOnly();
      } catch (error) {
        showToast(error.message);
      } finally {
        restoreOneBtn.disabled = false;
      }
      return;
    }

    const restoreBatchBtn = event.target.closest('.btn-restore-batch');
    if (restoreBatchBtn) {
      restoreBatchBtn.disabled = true;
      try {
        const res = await api('/api/quarantine/restore-batch', {
          method: 'POST',
          body: JSON.stringify({ batchId: restoreBatchBtn.dataset.batchId }),
        });
        for (const item of res.restored || []) {
          state.visualDeletedPaths.delete(item.originalPath);
        }
        const errNote = res.errors?.length ? `, ${res.errors.length} error(s)${formatErrorDetails(res.errors)}` : '';
        showToast(`Restored ${res.restored.length} file(s) from batch${errNote}`);
        await loadQuarantine();
        loadBadgesOnly();
      } catch (error) {
        showToast(error.message);
      } finally {
        restoreBatchBtn.disabled = false;
      }
      return;
    }

    const purgeOneBtn = event.target.closest('.btn-purge-one');
    if (purgeOneBtn) {
      const isBackupEntry = purgeOneBtn.dataset.scope === 'backup';
      const scopeHint = isBackupEntry
        ? ' from your external backup drive (.immich-companion-quarantine)'
        : ' from PC Quarantine';
      const confirmed = await openConfirmDialog({
        title: isBackupEntry
          ? 'Permanently Delete Backup Quarantined File?'
          : 'Permanently Delete Quarantined File?',
        message: `Permanently delete this quarantined file (${formatBytes(purgeOneBtn.dataset.size)})${scopeHint}? This cannot be undone.`,
        detail: purgeOneBtn.dataset.path || '',
        confirmLabel: 'Permanently Purge',
      });
      if (!confirmed) {
        return;
      }
      purgeOneBtn.disabled = true;
      try {
        await api(`/api/quarantine/${encodeURIComponent(purgeOneBtn.dataset.id)}`, { method: 'DELETE' });
        showToast('File permanently purged');
        await loadQuarantine();
        loadBadgesOnly();
      } catch (error) {
        showToast(error.message);
      } finally {
        purgeOneBtn.disabled = false;
      }
      return;
    }

    const dismissMirrorBtn = event.target.closest('.btn-mirror-dismiss');
    if (dismissMirrorBtn) {
      const intentId = dismissMirrorBtn.dataset.intentId || '';
      if (intentId) {
        await dismissBackupMirrorIntents({ intentIds: [intentId] }, { triggerElement: dismissMirrorBtn });
      }
    }
  });

  document.body.addEventListener('change', (event) => {
    if (event.target.classList.contains('folder-set-queue-cb')) {
      const setId = event.target.dataset.setId || '';
      const set = state.foldersData.find((item) => item.setId === setId);
      if (!set) {
        return;
      }
      const choice = getFolderSetChoice(set);
      const selection = buildFolderSetSelectionPayload(set, choice);
      if (event.target.checked && !selection) {
        event.target.checked = false;
        showToast('Mark at least 1 folder to Delete on this card before adding it to the batch.');
        return;
      }
      if (event.target.checked) {
        state.folderSetQueued.add(setId);
      } else {
        state.folderSetQueued.delete(setId);
      }
      const card = event.target.closest('.folder-dup-card');
      if (card) {
        card.classList.toggle('is-queued', event.target.checked);
      }
      updateFolderBatchActionBar();
      return;
    }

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
      updateExactCardStateInPlace(event.target);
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
      updateVisualCardStateInPlace(event.target);
      return;
    }

    if (event.target.id === 'missing-select-all') {
      const checked = event.target.checked;
      document.querySelectorAll('.missing-file-cb').forEach((cb) => {
        cb.checked = checked;
        if (checked) {
          state.backupUncheckedMissing.delete(cb.value);
        } else {
          state.backupUncheckedMissing.add(cb.value);
        }
      });
      return;
    }

    if (event.target.classList.contains('missing-file-cb')) {
      if (event.target.checked) {
        state.backupUncheckedMissing.delete(event.target.value);
      } else {
        state.backupUncheckedMissing.add(event.target.value);
      }
      const selectAll = document.getElementById('missing-select-all');
      if (selectAll) {
        const allCbs = [...document.querySelectorAll('.missing-file-cb')];
        selectAll.checked = allCbs.length > 0 && allCbs.every((cb) => cb.checked);
      }
      return;
    }

    if (event.target.id === 'mirror-exact-select-all') {
      const checked = event.target.checked;
      state.backupMirrorIncludeAllExact = checked;
      state.backupMirrorExcludedExact.clear();
      state.backupMirrorIncludedExact.clear();
      document.querySelectorAll('.mirror-exact-cb:not(:disabled)').forEach((cb) => {
        cb.checked = checked;
      });
      syncMirrorExactSelectAllState();
      updateBackupMirrorActionButton();
      return;
    }

    if (event.target.classList.contains('mirror-exact-cb')) {
      const intentId = event.target.dataset.intentId || '';
      const backupPath = event.target.dataset.backupPath || '';
      const size = Number(event.target.dataset.size || 0);
      if (state.backupMirrorIncludeAllExact) {
        if (event.target.checked) {
          state.backupMirrorExcludedExact.delete(intentId);
        } else {
          state.backupMirrorExcludedExact.add(intentId);
        }
      } else if (event.target.checked) {
        state.backupMirrorIncludedExact.set(intentId, { backupPath, size });
        const availableTotal = Number(
          state.backupMirrorReport?.summary?.availableExactCount ??
            state.backupMirrorReport?.summary?.exactMatchCount ??
            0,
        );
        if (availableTotal > 0 && state.backupMirrorIncludedExact.size >= availableTotal) {
          state.backupMirrorIncludeAllExact = true;
          state.backupMirrorIncludedExact.clear();
          state.backupMirrorExcludedExact.clear();
        }
      } else {
        state.backupMirrorIncludedExact.delete(intentId);
      }
      syncMirrorExactSelectAllState();
      updateBackupMirrorActionButton();
      return;
    }

    if (event.target.classList.contains('mirror-manual-cb')) {
      const cb = event.target;
      const intentId = cb.dataset.intentId || '';
      const backupPath = cb.dataset.backupPath || '';
      const sha = cb.dataset.sha || '';
      const size = Number(cb.dataset.size || 0);
      const maxDeletable = Number(cb.dataset.maxDeletable || 0);
      const card = cb.closest('.mirror-manual-card');

      if (!cb.checked) {
        state.backupMirrorManualSelections.delete(intentId);
        cb.closest('.mirror-candidate-row')?.classList.remove('is-selected');
        updateBackupMirrorActionButton();
        return;
      }

      for (const [otherIntentId, info] of state.backupMirrorManualSelections.entries()) {
        if (otherIntentId !== intentId && info.backupPath === backupPath) {
          cb.checked = false;
          showToast('That backup copy is already selected under another item.');
          return;
        }
      }

      let selectedForHash = 0;
      for (const [otherIntentId, info] of state.backupMirrorManualSelections.entries()) {
        if (otherIntentId !== intentId && info.sha256 === sha) {
          selectedForHash += 1;
        }
      }
      if (selectedForHash + 1 > maxDeletable) {
        cb.checked = false;
        showToast('At least 1 copy must remain on your external backup drive.');
        return;
      }

      if (card) {
        card.querySelectorAll('.mirror-manual-cb').forEach((otherCb) => {
          if (otherCb !== cb) {
            otherCb.checked = false;
            otherCb.closest('.mirror-candidate-row')?.classList.remove('is-selected');
          }
        });
      }
      state.backupMirrorManualSelections.set(intentId, { backupPath, sha256: sha, size });
      cb.closest('.mirror-candidate-row')?.classList.add('is-selected');
      updateBackupMirrorActionButton();
    }
  });

  document.getElementById('btn-scan-source').addEventListener('click', () => triggerScan('source'));
  document.getElementById('btn-scan-backup').addEventListener('click', () => triggerScan('backup'));
  document.getElementById('btn-scan-all').addEventListener('click', () => triggerScan('all'));
  document.getElementById('btn-backup-rescan').addEventListener('click', () => triggerScan('all'));

  document.getElementById('btn-resume-scan').addEventListener('click', () => {
    const scope = state.resumableScan?.scope || null;
    triggerScan(scope, { resume: true });
  });

  document.getElementById('btn-dismiss-resume').addEventListener('click', () => {
    state.dismissedResumeKey = getResumableScanKey(state.resumableScan);
    saveDismissedResumeKey(state.dismissedResumeKey);
    updateResumeBanner(state.resumableScan, null);
  });

  document.getElementById('btn-cancel-scan').addEventListener('click', async () => {
    if (state.scanCancelRequested) {
      return;
    }
    const cancelBtn = document.getElementById('btn-cancel-scan');
    state.scanCancelRequested = true;
    cancelBtn.disabled = true;
    cancelBtn.textContent = 'Stopping & Saving…';
    try {
      await api('/api/scan/cancel', { method: 'POST' });
      showToast('Stopping scan and saving completed hashes to cache...');
    } catch (error) {
      state.scanCancelRequested = false;
      cancelBtn.disabled = false;
      cancelBtn.textContent = 'Cancel & Save Progress';
      showToast(error.message);
    }
  });

  document.getElementById('btn-cancel-copy').addEventListener('click', async () => {
    try {
      await api('/api/backup/copy-cancel', { method: 'POST' });
      showToast('Cancelling backup copy...');
    } catch (error) {
      showToast(error.message);
    }
  });

  document.getElementById('btn-cancel-bulk-delete').addEventListener('click', async () => {
    if (state.bulkDeleteCancelRequested) {
      return;
    }
    const cancelBtn = document.getElementById('btn-cancel-bulk-delete');
    state.bulkDeleteCancelRequested = true;
    state.bulkDeleteCancelHadFocus = true;
    cancelBtn.disabled = true;
    cancelBtn.textContent = 'Stopping…';
    try {
      await api('/api/soft-delete/cancel', { method: 'POST' });
      const targetText =
        state.bulkDeleteMode === 'recycle-bin'
          ? 'Stopping bulk soft-delete (already moved files stay in Windows Recycle Bin)...'
          : 'Stopping bulk delete (already moved files stay safely in Quarantine)...';
      showToast(targetText);
    } catch (error) {
      state.bulkDeleteCancelRequested = false;
      state.bulkDeleteCancelHadFocus = false;
      cancelBtn.disabled = false;
      cancelBtn.textContent = 'Cancel';
      showToast(error.message);
    }
  });

  document.getElementById('btn-immich-rescan').addEventListener('click', async () => {
    try {
      const res = await api('/api/immich/scan-libraries', { method: 'POST' });
      showToast(`Triggered Immich scan for ${res.scanned.length} external library(ies)`);
    } catch (error) {
      showToast(error.message);
    }
  });

  const exactSubtabs = [...document.querySelectorAll('.exact-subtab[data-exact-view]')];
  exactSubtabs.forEach((btn) => {
    btn.addEventListener('click', () => switchExactView(btn.dataset.exactView));
  });
  document.getElementById('exact-subtabs-list')?.addEventListener('keydown', (event) => {
    const currentIdx = exactSubtabs.indexOf(document.activeElement);
    if (currentIdx === -1) {
      return;
    }
    let nextIdx = -1;
    if (event.key === 'ArrowRight') {
      nextIdx = (currentIdx + 1) % exactSubtabs.length;
    } else if (event.key === 'ArrowLeft') {
      nextIdx = (currentIdx - 1 + exactSubtabs.length) % exactSubtabs.length;
    } else if (event.key === 'Home') {
      nextIdx = 0;
    } else if (event.key === 'End') {
      nextIdx = exactSubtabs.length - 1;
    }
    if (nextIdx >= 0) {
      event.preventDefault();
      const targetBtn = exactSubtabs[nextIdx];
      switchExactView(targetBtn.dataset.exactView);
      targetBtn.focus();
    }
  });

  document.getElementById('btn-refresh-exact').addEventListener('click', () => {
    if (state.exactView === 'groups') {
      loadExactDuplicates(false);
      loadDuplicateFolders(false, { silent: true });
    } else {
      loadDuplicateFolders(false);
    }
  });

  document.getElementById('btn-bulk-clean-matching').addEventListener('click', async (event) => {
    await runBulkPlanAndExecute(
      {
        mode: 'all-matching',
        search: document.getElementById('exact-search').value.trim(),
        mediaType: document.getElementById('exact-media-type').value,
        onlyWithPreferred: document.getElementById('exact-only-preferred').checked,
        onlyCrossFolder: document.getElementById('exact-only-cross').checked,
        onlySameFolderCopyNames: Boolean(document.getElementById('exact-only-copy-names')?.checked),
      },
      event.currentTarget,
    );
  });

  document.getElementById('exact-search').addEventListener('input', () => {
    clearTimeout(state.exactSearchTimer);
    state.exactSearchTimer = setTimeout(() => loadExactDuplicates(false), 250);
  });
  document.getElementById('exact-media-type').addEventListener('change', () => loadExactDuplicates(false));
  const pageSizeSelect = document.getElementById('exact-page-size');
  pageSizeSelect.value = String(state.exactLimit);
  pageSizeSelect.addEventListener('change', (event) => {
    const parsed = Number.parseInt(event.target.value, 10);
    state.exactLimit = VALID_EXACT_PAGE_SIZES.has(parsed) ? parsed : 50;
    pageSizeSelect.value = String(state.exactLimit);
    saveExactPageSize(state.exactLimit);
    loadExactDuplicates(false);
  });
  document.getElementById('exact-only-preferred').addEventListener('change', () => loadExactDuplicates(false));
  document.getElementById('exact-only-cross').addEventListener('change', () => loadExactDuplicates(false));
  document.getElementById('exact-only-copy-names').addEventListener('change', () => loadExactDuplicates(false));
  const showPreviewsToggle = document.getElementById('exact-show-previews');
  showPreviewsToggle.checked = state.exactShowPreviews;
  showPreviewsToggle.addEventListener('change', (event) => {
    state.exactShowPreviews = Boolean(event.target.checked);
    saveShowExactPreviews(state.exactShowPreviews);
    if (!state.exactLoading && !state.exactError && state.exactSummary !== null && state.exactGroups.length > 0) {
      renderExactGroups({ append: false });
    }
    if (!state.foldersLoading && !state.foldersError && state.foldersSummary !== null && state.foldersData.length > 0) {
      renderDuplicateFolders({ append: false });
    }
  });
  document.getElementById('btn-exact-load-more').addEventListener('click', () => {
    loadExactDuplicates(true);
  });

  document.getElementById('folders-search').addEventListener('input', () => {
    clearTimeout(state.foldersSearchTimer);
    state.foldersSearchTimer = setTimeout(() => loadDuplicateFolders(false), 250);
  });
  document.getElementById('folders-sort').addEventListener('change', () => loadDuplicateFolders(false));
  document.getElementById('folders-include-subtrees').addEventListener('change', () => loadDuplicateFolders(false));
  document.getElementById('folders-only-redundant').addEventListener('change', () => loadDuplicateFolders(false));
  document.getElementById('btn-folders-load-more').addEventListener('click', () => {
    loadDuplicateFolders(true);
  });
  document.getElementById('btn-folders-queue-recommended')?.addEventListener('click', () => {
    if (state.bulkDeleteRunning || state.bulkDeletePlanning || state.exactDeleting || state.isScanning) {
      return;
    }
    let added = 0;
    for (const set of state.foldersData) {
      const choice = getFolderSetChoice(set);
      const est = estimateFolderSetDeletion(set, choice);
      const selection = buildFolderSetSelectionPayload(set, choice);
      if (selection && !est.targetsPreferred) {
        state.folderSetQueued.add(set.setId);
        const card = document.querySelector(`.folder-dup-card[data-set-id="${CSS.escape(set.setId)}"]`);
        if (card) {
          card.classList.add('is-queued');
          const cb = card.querySelector('.folder-set-queue-cb');
          if (cb) {
            cb.checked = true;
          }
        }
        added += 1;
      }
    }
    updateFolderBatchActionBar();
    if (added === 0) {
      showToast('No non-preferred duplicate folder sets are currently loaded to queue.');
    }
  });
  document.getElementById('btn-folders-clear-queue')?.addEventListener('click', () => {
    state.folderSetQueued.clear();
    document.querySelectorAll('#folders-list .folder-dup-card.is-queued').forEach((card) => {
      card.classList.remove('is-queued');
    });
    document.querySelectorAll('#folders-list .folder-set-queue-cb').forEach((cb) => {
      cb.checked = false;
    });
    updateFolderBatchActionBar();
  });
  document.getElementById('btn-folders-apply-batch')?.addEventListener('click', async (event) => {
    const selections = [];
    for (const set of state.foldersData) {
      if (!state.folderSetQueued.has(set.setId)) {
        continue;
      }
      const choice = getFolderSetChoice(set);
      const selection = buildFolderSetSelectionPayload(set, choice);
      if (selection) {
        selections.push(selection);
      }
    }
    if (selections.length === 0) {
      showToast('Queue at least 1 duplicate folder set before applying a batch.');
      return;
    }
    if (selections.length > 500) {
      showToast('A single batch supports up to 500 folder sets — please apply in smaller batches.');
      return;
    }
    await runBulkPlanAndExecute(
      {
        mode: 'folder-sets',
        selections,
      },
      event.currentTarget,
    );
  });

  document.getElementById('pairs-search')?.addEventListener('input', () => {
    clearTimeout(state.pairsSearchTimer);
    state.pairsSearchTimer = setTimeout(() => loadFolderPairs(false), 250);
  });
  document.getElementById('btn-pairs-load-more')?.addEventListener('click', () => {
    loadFolderPairs(true);
  });

  document.getElementById('btn-soft-delete-all-suggested').addEventListener('click', async () => {
    if (state.exactDeleting || state.exactLoading || state.bulkDeleteRunning || state.bulkDeletePlanning) {
      return;
    }
    const { paths, totalBytes, emptyKeepGroups, affectedGroups } = getBulkExactSelectionStats();
    if (paths.length === 0) {
      showToast('No duplicate files selected for soft-delete');
      return;
    }
    const modeLabel =
      state.config?.softDeleteMode === 'recycle-bin'
        ? 'Windows Recycle Bin (no in-app undo)'
        : 'Quarantine (1-click undo)';
    const remainingUnloaded = Math.max(0, Number(state.exactSummary?.filteredGroups || 0) - state.exactGroups.length);
    const unloadedNote =
      remainingUnloaded > 0 ? ` (${remainingUnloaded.toLocaleString()} unloaded group(s) will not be affected)` : '';
    const allCopiesWarning =
      emptyKeepGroups > 0
        ? `WARNING: ${emptyKeepGroups} group(s) have NO kept copy checked — all copies in those group(s) will be deleted! `
        : '';
    const detail =
      paths.slice(0, 5).join('\n') +
      (paths.length > 5 ? `\n…and ${(paths.length - 5).toLocaleString()} more` : '');
    const confirmed = await openConfirmDialog({
      title: emptyKeepGroups > 0 ? 'Delete All Copies in Selected Groups?' : 'Confirm Bulk Soft-Delete',
      message: `${allCopiesWarning}Soft-delete ${paths.length.toLocaleString()} unchecked file(s) (${formatBytes(totalBytes)}) from ${affectedGroups.toLocaleString()} of ${state.exactGroups.length.toLocaleString()} loaded group(s)${unloadedNote} to ${modeLabel}?`,
      detail,
      confirmLabel: `Soft-Delete ${paths.length.toLocaleString()} File(s)`,
    });
    if (!confirmed) {
      return;
    }
    state.exactDeleting = true;
    state.exactDeletingLabel = `Soft-Deleting ${paths.length.toLocaleString()} file(s)…`;
    setExactResolveButtonsDisabled(true);
    updateBulkExactButton();
    updateExactPaginationControls();
    try {
      await performSoftDelete(paths, 'bulk-exact-duplicates');
      state.exactDeleting = false;
      state.exactDeletingLabel = '';
      await loadExactDuplicates(false);
      loadDuplicateFolders(false, { silent: true });
      loadBadgesOnly();
    } catch (error) {
      showToast(error.message);
    } finally {
      state.exactDeleting = false;
      state.exactDeletingLabel = '';
      setExactResolveButtonsDisabled(false);
      updateBulkExactButton();
      updateExactPaginationControls();
    }
  });

  document.getElementById('btn-refresh-visual').addEventListener('click', loadVisualDuplicates);
  document.getElementById('btn-visual-load-more').addEventListener('click', () => renderVisualGroups({ append: true }));

  const backupSubtabs = [...document.querySelectorAll('.subtab[data-backup-view]')];
  backupSubtabs.forEach((btn) => {
    btn.addEventListener('click', () => switchBackupView(btn.dataset.backupView));
  });
  document.getElementById('backup-subtabs-list')?.addEventListener('keydown', (event) => {
    const currentIdx = backupSubtabs.indexOf(document.activeElement);
    if (currentIdx === -1) {
      return;
    }
    let nextIdx = -1;
    if (event.key === 'ArrowRight') {
      nextIdx = (currentIdx + 1) % backupSubtabs.length;
    } else if (event.key === 'ArrowLeft') {
      nextIdx = (currentIdx - 1 + backupSubtabs.length) % backupSubtabs.length;
    } else if (event.key === 'Home') {
      nextIdx = 0;
    } else if (event.key === 'End') {
      nextIdx = backupSubtabs.length - 1;
    }
    if (nextIdx >= 0) {
      event.preventDefault();
      const targetBtn = backupSubtabs[nextIdx];
      switchBackupView(targetBtn.dataset.backupView);
      targetBtn.focus();
    }
  });

  document.getElementById('btn-apply-backup-mirror')?.addEventListener('click', (event) => {
    runBackupMirrorPlanAndExecute(event.currentTarget);
  });

  document.getElementById('btn-mirror-dismiss-all-manual')?.addEventListener('click', async (event) => {
    const count = Number(state.backupMirrorReport?.summary?.manualReviewCount || 0);
    if (count === 0) {
      return;
    }
    const triggerEl = event.currentTarget;
    const confirmed = await openConfirmDialog({
      title: 'Dismiss All Manual Review Items?',
      message: `Dismiss all ${count.toLocaleString()} item(s) in Needs Manual Review? Your external backup files will be left untouched.`,
      confirmLabel: `Dismiss ${count.toLocaleString()} Item(s)`,
      confirmVariant: 'primary',
      triggerElement: triggerEl,
    });
    if (!confirmed) {
      return;
    }
    await dismissBackupMirrorIntents({ dismissAllManual: true }, { triggerElement: triggerEl });
  });

  document.getElementById('btn-mirror-dismiss-absent')?.addEventListener('click', async (event) => {
    await dismissBackupMirrorIntents({ dismissAllAbsent: true }, { triggerElement: event.currentTarget });
  });

  document.getElementById('btn-backup-mirror-exact-load-more')?.addEventListener('click', () => {
    loadBackupMirrorPlan('append-exact');
  });

  document.getElementById('btn-backup-mirror-manual-load-more')?.addEventListener('click', () => {
    loadBackupMirrorPlan('append-manual');
  });

  document.getElementById('btn-backup-load-more').addEventListener('click', () => {
    state.backupMissingOffset += state.backupLimit;
    loadBackupValidation('append-missing');
  });

  document.getElementById('btn-backup-relocated-load-more').addEventListener('click', () => {
    state.backupRelocatedOffset += state.backupLimit;
    loadBackupValidation('append-relocated');
  });

  document.getElementById('btn-copy-missing').addEventListener('click', async () => {
    const copyBtn = document.getElementById('btn-copy-missing');
    const selectedCbs = [...document.querySelectorAll('.missing-file-cb:checked')];
    const selectedPaths = selectedCbs.map((cb) => cb.value);
    if (selectedPaths.length === 0) {
      showToast('Select at least one missing file to copy');
      return;
    }
    const selectedBytes = selectedCbs.reduce((sum, cb) => sum + Number(cb.dataset.size || 0), 0);
    const rootSelect = document.getElementById('backup-target-root');
    const backupRoot =
      !rootSelect.classList.contains('hidden') && rootSelect.value
        ? rootSelect.value
        : state.backupReport?.backupAvailability?.find((item) => item.available)?.path ||
          state.config?.backupFolders?.[0] ||
          '';
    const targetSubfolder = document.getElementById('backup-target-subfolder').value.trim();
    const destLabel = joinPathDisplay(backupRoot, targetSubfolder);

    const confirmed = await openConfirmDialog({
      title: 'Copy Missing Files to Backup',
      message: `Copy ${selectedPaths.length} missing file(s) (${formatBytes(selectedBytes)}) with SHA-256 verification?`,
      detail: destLabel ? `Destination: ${destLabel}` : '',
      confirmLabel: 'Start Backup Copy',
      confirmVariant: 'primary',
    });
    if (!confirmed) {
      return;
    }

    copyBtn.disabled = true;
    try {
      await api('/api/backup/copy-missing', {
        method: 'POST',
        body: JSON.stringify({
          paths: selectedPaths,
          backupRoot: backupRoot || undefined,
          targetSubfolder,
          async: true,
        }),
      });
      const status = await api('/api/backup/copy-status');
      updateCopyBanner(status.activeCopyJob);
      if (status.activeCopyJob?.running) {
        startCopyPolling();
      } else {
        const summaryMsg = formatCopyJobSummary(status.activeCopyJob);
        if (summaryMsg) {
          showToast(summaryMsg);
        }
        await loadBackupValidation('reset');
        await loadBackupMirrorPlan('reset');
        loadBadgesOnly();
      }
    } catch (error) {
      showToast(error.message);
      copyBtn.disabled = false;
    }
  });

  document.getElementById('btn-refresh-quarantine').addEventListener('click', loadQuarantine);
  document.getElementById('quarantine-show-history').addEventListener('change', loadQuarantine);
  document.getElementById('quarantine-search').addEventListener('input', renderQuarantineTable);

  document.getElementById('btn-purge-all').addEventListener('click', async () => {
    const btn = document.getElementById('btn-purge-all');
    const count = state.quarantineStats.activeCount;
    const bytes = state.quarantineStats.activeBytes;
    if (count === 0) {
      return;
    }
    const activeVisible = state.quarantineEntries.filter(
      (entry) => !entry.restoredAt && !entry.purgedAt && entry.mode === 'quarantine',
    );
    const activePc = activeVisible.filter((entry) => entry.scope !== 'backup');
    const activeBackup = activeVisible.filter((entry) => entry.scope === 'backup');
    const pcBytes = activePc.reduce((sum, entry) => sum + Number(entry.size || 0), 0);
    const backupBytes = activeBackup.reduce((sum, entry) => sum + Number(entry.size || 0), 0);
    const breakdownLines = [];
    if (activePc.length > 0 && state.quarantineDir) {
      breakdownLines.push(
        `PC Quarantine (${activePc.length} file(s), ${formatBytes(pcBytes)}): ${state.quarantineDir}`,
      );
    } else if (state.quarantineDir && activeBackup.length === 0) {
      breakdownLines.push(`Quarantine folder: ${state.quarantineDir}`);
    }
    if (activeBackup.length > 0) {
      breakdownLines.push(
        `External Backup Drive (${activeBackup.length} file(s), ${formatBytes(backupBytes)}): <backup-root>/.immich-companion-quarantine`,
      );
    }
    const scopeWarning =
      activeBackup.length > 0
        ? ` This includes ${activeBackup.length} file(s) (${formatBytes(backupBytes)}) on your External Backup Drive.`
        : '';
    const confirmed = await openConfirmDialog({
      title: 'Permanently Purge All Quarantined Files?',
      message: `Permanently delete ALL ${count} active quarantined file(s) (${formatBytes(bytes)}) from disk?${scopeWarning} This cannot be undone.`,
      detail: breakdownLines.join('\n'),
      confirmLabel: `Purge ${count} File(s)`,
    });
    if (!confirmed) {
      return;
    }
    btn.disabled = true;
    try {
      const res = await api('/api/quarantine/purge-all', { method: 'POST' });
      const errNote = res.errors?.length ? `, ${res.errors.length} error(s)${formatErrorDetails(res.errors)}` : '';
      showToast(`Permanently purged ${res.purgedCount} file(s)${errNote}`);
      await loadQuarantine();
      loadBadgesOnly();
    } catch (error) {
      showToast(error.message);
    } finally {
      btn.disabled = state.quarantineStats.activeCount === 0;
    }
  });

  document.getElementById('btn-refresh-audit').addEventListener('click', () => loadAuditLogs(false));
  document.getElementById('audit-action-filter').addEventListener('change', () => loadAuditLogs(false));
  document.getElementById('audit-status-filter').addEventListener('change', () => loadAuditLogs(false));
  document.getElementById('audit-search').addEventListener('input', () => {
    clearTimeout(state.auditSearchTimer);
    state.auditSearchTimer = setTimeout(() => loadAuditLogs(false), 250);
  });
  document.getElementById('btn-audit-load-more').addEventListener('click', () => {
    state.auditOffset += state.auditLimit;
    loadAuditLogs(true);
  });

  document.getElementById('btn-save-settings').addEventListener('click', saveSettings);
  document.getElementById('settings-form').addEventListener('submit', (event) => {
    event.preventDefault();
    saveSettings();
  });
  document.getElementById('btn-test-immich').addEventListener('click', () => testImmichConnection(false));
  document.getElementById('btn-autofill-mappings').addEventListener('click', () => testImmichConnection(true));

  document.querySelectorAll('.btn-browse-folders').forEach((btn) => {
    btn.addEventListener('click', () => {
      openFolderPicker({
        targetInputId: btn.dataset.targetInput,
        mode: btn.dataset.pickerMode || 'multi',
        title: btn.dataset.pickerTitle || 'Select Folders',
        triggerElement: btn,
      });
    });
  });

  document.getElementById('folder-picker-close').addEventListener('click', closeFolderPicker);
  document.getElementById('folder-picker-cancel').addEventListener('click', closeFolderPicker);
  document.getElementById('folder-picker-backdrop').addEventListener('click', closeFolderPicker);
  document.getElementById('folder-picker-apply').addEventListener('click', applyFolderPicker);
  document.getElementById('folder-picker-up').addEventListener('click', () => {
    if (state.folderPicker.parentPath) {
      browseFolderPicker(state.folderPicker.parentPath);
    }
  });
  document.getElementById('folder-picker-go').addEventListener('click', () => {
    browseFolderPicker(document.getElementById('folder-picker-path').value.trim());
  });
  document.getElementById('folder-picker-path').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      browseFolderPicker(event.target.value.trim());
    }
  });
  document.getElementById('folder-picker-select-current').addEventListener('click', () => {
    if (state.folderPicker.currentPath) {
      toggleFolderPickerPath(state.folderPicker.currentPath);
      ensureFocusInsideFolderPicker();
    }
  });
  document.getElementById('folder-picker-refresh-roots').addEventListener('click', () => {
    browseFolderPicker(state.folderPicker.currentPath, {
      fallbackToDefault: Boolean(state.folderPicker.currentPath),
      includeRoots: true,
      refreshRoots: true,
    });
  });
  document.getElementById('folder-picker-filter').addEventListener('input', renderFolderPickerList);
  document.getElementById('folder-picker-show-hidden').addEventListener('change', () => {
    browseFolderPicker(state.folderPicker.currentPath);
  });
  document.getElementById('folder-picker-clear-all').addEventListener('click', () => {
    state.folderPicker.selected.clear();
    syncFolderPickerListSelection();
    renderFolderPickerSelection();
    ensureFocusInsideFolderPicker();
  });

  const folderPickerModal = document.getElementById('folder-picker-modal');
  folderPickerModal.addEventListener('click', (event) => {
    const jumpBtn = event.target.closest('[data-folder-jump-path]');
    if (jumpBtn) {
      browseFolderPicker(jumpBtn.dataset.folderJumpPath);
      return;
    }
    const openBtn = event.target.closest('[data-folder-open-path]');
    if (openBtn) {
      browseFolderPicker(openBtn.dataset.folderOpenPath);
      return;
    }
    const removeBtn = event.target.closest('[data-folder-remove-path]');
    if (removeBtn) {
      const key = normalizeFolderKey(removeBtn.dataset.folderRemovePath);
      state.folderPicker.selected.delete(key);
      syncFolderPickerListSelection();
      renderFolderPickerSelection();
      const nextChipBtn = folderPickerModal.querySelector('.folder-chip-remove');
      if (nextChipBtn) {
        nextChipBtn.focus();
      } else {
        ensureFocusInsideFolderPicker();
      }
    }
  });
  folderPickerModal.addEventListener('change', (event) => {
    const check = event.target.closest('.folder-picker-check');
    if (check) {
      toggleFolderPickerPath(check.dataset.folderSelectPath);
    }
  });

  document.getElementById('lightbox-close').addEventListener('click', closeLightbox);
  document.querySelector('#lightbox .lightbox-backdrop').addEventListener('click', closeLightbox);

  document.getElementById('confirm-modal-ok').addEventListener('click', () => closeConfirmDialog(true));
  document.getElementById('confirm-modal-cancel').addEventListener('click', () => closeConfirmDialog(false));
  document.getElementById('confirm-modal-close').addEventListener('click', () => closeConfirmDialog(false));
  document.getElementById('confirm-modal-backdrop').addEventListener('click', () => closeConfirmDialog(false));

  document.addEventListener('keydown', (event) => {
    const confirmModal = document.getElementById('confirm-modal');
    const pickerModal = document.getElementById('folder-picker-modal');
    const lightbox = document.getElementById('lightbox');
    const activeModal = !confirmModal.classList.contains('hidden')
      ? confirmModal
      : !pickerModal.classList.contains('hidden')
        ? pickerModal
        : !lightbox.classList.contains('hidden')
          ? lightbox
          : null;

    if (event.key === 'Escape' && activeModal) {
      if (activeModal === confirmModal) {
        closeConfirmDialog(false);
      } else if (activeModal === pickerModal) {
        closeFolderPicker();
      } else {
        closeLightbox();
      }
      return;
    }

    if (event.key === 'Tab' && activeModal) {
      const focusables = [
        ...activeModal.querySelectorAll(
          'button:not(:disabled):not([tabindex="-1"]), [href]:not([tabindex="-1"]), input:not(:disabled):not([tabindex="-1"]), [tabindex]:not([tabindex="-1"])',
        ),
      ].filter((el) => !el.closest('.hidden') && el.offsetParent !== null);
      if (focusables.length === 0) {
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (!activeModal.contains(document.activeElement)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
        return;
      }
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }
  });
}

attachEventListeners();
loadOverview();
