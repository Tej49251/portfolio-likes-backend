/**
 * dashboard/dashboard.js
 *
 * Terminal-style analytics log viewer with:
 * - Real-time IP and text search/filtering
 * - Custom device & IP labeling (persisted to database + localStorage)
 * - Row selection & batch/individual deletion
 * - Star & protect logs from accidental deletion
 * - Click-to-filter by IP
 * All rendering uses textContent — never innerHTML. XSS-safe.
 */

'use strict';

// ── State ──────────────────────────────────────────────────────────────────
let allRows = [];
let ipLabels = {};
let starredItemKeys = new Set(); // Set of "TYPE:ID" (protected logs)
let selectedItemKeys = new Set(); // Set of "TYPE:ID"
let searchQuery = '';
let currentTypeFilter = 'all'; // 'all' | 'visit' | 'like' | 'section' | 'owner' | 'labeled' | 'starred'
let autoTimer = null;
let currentModalIp = null;
let pendingDeleteItems = null; // null or [{ type, id }] or { ip }

const LOCAL_LABELS_KEY  = 'portfolio_ip_labels_cache';
const LOCAL_STARRED_KEY = 'portfolio_starred_logs_cache';

// Load cached labels & stars on startup
try {
  const cachedLabels = localStorage.getItem(LOCAL_LABELS_KEY);
  if (cachedLabels) ipLabels = JSON.parse(cachedLabels) || {};

  const cachedStars = localStorage.getItem(LOCAL_STARRED_KEY);
  if (cachedStars) starredItemKeys = new Set(JSON.parse(cachedStars) || []);
} catch { /* silent */ }

// ── DOM refs ───────────────────────────────────────────────────────────────
const statusText       = document.getElementById('status-text');
const lastUpdated      = document.getElementById('last-updated');
const refreshBtn       = document.getElementById('refresh-btn');
const limitSelect      = document.getElementById('limit-select');
const autoCb           = document.getElementById('auto-cb');
const statBar          = document.getElementById('stat-bar');
const sectionsBar      = document.getElementById('sections-bar');
const stateLoading     = document.getElementById('state-loading');
const stateError       = document.getElementById('state-error');
const errMsg           = document.getElementById('err-msg');
const logFeed          = document.getElementById('log-feed');
const searchInput      = document.getElementById('log-search-input');
const searchClearBtn   = document.getElementById('search-clear-btn');
const searchStats      = document.getElementById('search-stats');
const batchBar         = document.getElementById('batch-bar');
const selectedCountEl  = document.getElementById('selected-count');
const selectAllCb      = document.getElementById('select-all-cb');

// Modals
const labelModal       = document.getElementById('label-modal');
const modalIpDisplay   = document.getElementById('modal-ip-display');
const modalLabelInput  = document.getElementById('modal-label-input');
const modalDeleteBtn   = document.getElementById('modal-delete-btn');
const deleteModal      = document.getElementById('delete-modal');
const deleteConfirmTxt = document.getElementById('delete-confirm-text');

// ── Data Loading ───────────────────────────────────────────────────────────
async function loadData() {
  const limit = limitSelect.value || '200';
  refreshBtn.disabled = true;
  setStatus('loading', 'fetching analytics...');
  stateLoading.style.display = 'flex';
  stateError.style.display   = 'none';

  try {
    const res = await fetch(`/proxy/analytics?limit=${encodeURIComponent(limit)}`);

    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try { const j = await res.json(); if (j.message) msg = j.message; } catch {}
      throw new Error(msg);
    }

    const data = await res.json();
    stateLoading.style.display = 'none';

    // Merge database labels with local cache
    if (data.ipLabels && typeof data.ipLabels === 'object') {
      ipLabels = { ...ipLabels, ...data.ipLabels };
      try {
        localStorage.setItem(LOCAL_LABELS_KEY, JSON.stringify(ipLabels));
      } catch { /* storage limit */ }
    }

    // Merge database starred logs with local cache
    if (Array.isArray(data.starredLogs)) {
      data.starredLogs.forEach(k => starredItemKeys.add(k));
      try {
        localStorage.setItem(LOCAL_STARRED_KEY, JSON.stringify([...starredItemKeys]));
      } catch { /* storage limit */ }
    }

    allRows = data.logFeed || [];

    renderStats(data.stats || {});
    renderTopSections(data.topSections || []);
    applyFilterAndRender();

    setStatus('ok', `loaded ${allRows.length} events`);
    lastUpdated.textContent = formatTS(new Date().toISOString());
  } catch (err) {
    stateLoading.style.display = 'none';
    stateError.style.display   = 'flex';
    errMsg.textContent          = err.message || 'connection failed';
    setStatus('error', 'error — see above');
  } finally {
    refreshBtn.disabled = false;
  }
}

// ── Stats & Top Sections ───────────────────────────────────────────────────
function renderStats(s) {
  setText('s-visits',  fmt(s.totalVisits));
  setText('s-unique',  fmt(s.uniqueVisitors));
  setText('s-likes',   fmt(s.totalLikes));
  setText('s-sections',fmt(s.totalSectionViews));
  setText('s-today',   `${fmt(s.todayVisits)}v / ${fmt(s.todayLikes)}l`);

  const rate = s.totalVisits > 0
    ? ((s.totalLikes / s.totalVisits) * 100).toFixed(1) + '%'
    : '0.0%';
  setText('s-rate', rate);
  statBar.style.display = 'flex';
}

function renderTopSections(sections) {
  const el = document.getElementById('top-sections-list');
  if (!el) return;
  el.textContent = '';

  sections.forEach((s) => {
    const span = document.createElement('span');
    span.className = 'section-tag';
    const name  = document.createTextNode(s.section);
    const count = document.createElement('span');
    count.className = 'section-count';
    count.textContent = `(${s.views})`;
    span.appendChild(name);
    span.appendChild(document.createTextNode(' '));
    span.appendChild(count);
    el.appendChild(span);
  });

  sectionsBar.style.display = sections.length ? 'block' : 'none';
}

// ── Filter & Search Logic ──────────────────────────────────────────────────
function getVisibleRows() {
  const q = searchQuery.trim().toLowerCase();
  const filterType = currentTypeFilter.toLowerCase();

  return allRows.filter((row) => {
    const type = (row.type || '').toLowerCase();
    const rawIp = (row.ip || row.ip_hash || '').toLowerCase();
    const labelObj = ipLabels[row.ip || row.ip_hash];
    const label = labelObj ? labelObj.label.toLowerCase() : '';
    const itemKey = `${(row.type || '').toUpperCase()}:${row.id}`;
    const isStarred = starredItemKeys.has(itemKey);

    // Filter pill check
    if (filterType === 'visit' && type !== 'visit') return false;
    if (filterType === 'like' && type !== 'like') return false;
    if (filterType === 'section' && type !== 'section') return false;
    if (filterType === 'owner' && !row.is_owner) return false;
    if (filterType === 'labeled' && !label) return false;
    if (filterType === 'starred' && !isStarred) return false;

    // Search query check
    if (!q) return true;

    if (rawIp.includes(q)) return true;
    if (label.includes(q)) return true;
    if (type.includes(q)) return true;
    if (row.is_owner && (q === 'you' || q === '[you]' || q === 'owner')) return true;
    if (row.browser && row.browser.toLowerCase().includes(q)) return true;
    if (row.os && row.os.toLowerCase().includes(q)) return true;
    if (row.screen && row.screen.toLowerCase().includes(q)) return true;
    if (row.referrer && row.referrer.toLowerCase().includes(q)) return true;
    if (row.section && row.section.toLowerCase().includes(q)) return true;
    if (row.timezone && row.timezone.toLowerCase().includes(q)) return true;

    return false;
  });
}

function applyFilterAndRender() {
  const visible = getVisibleRows();
  renderLogFeed(visible);

  // Update search stats indicator
  if (searchStats) {
    if (allRows.length === 0) {
      searchStats.textContent = '';
    } else if (visible.length === allRows.length) {
      searchStats.textContent = `${allRows.length} logs`;
    } else {
      searchStats.textContent = `${visible.length} of ${allRows.length} matching`;
    }
  }

  // Update select-all checkbox
  updateSelectAllCheckbox(visible);
  updateBatchBar();
}

function handleSearchInput() {
  searchQuery = searchInput.value;
  searchClearBtn.style.display = searchQuery ? 'inline-block' : 'none';
  applyFilterAndRender();
}

function clearSearch() {
  searchInput.value = '';
  searchQuery = '';
  searchClearBtn.style.display = 'none';
  applyFilterAndRender();
  searchInput.focus();
}

function setTypeFilter(type) {
  currentTypeFilter = type;
  document.querySelectorAll('.filter-pills .pill').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.filter === type);
  });
  applyFilterAndRender();
}

function filterByIp(ip) {
  if (!ip) return;
  searchInput.value = ip;
  searchQuery = ip;
  searchClearBtn.style.display = 'inline-block';
  setTypeFilter('all');
  applyFilterAndRender();
}

// ── Log Feed Rendering ─────────────────────────────────────────────────────
function renderLogFeed(rows) {
  logFeed.innerHTML = '';

  if (rows.length === 0) {
    const p = document.createElement('p');
    p.className = 'log-empty';
    p.textContent = searchQuery || currentTypeFilter !== 'all'
      ? 'no logs match current search / filter criteria'
      : 'no events recorded yet — visit the portfolio to generate data';
    logFeed.appendChild(p);
    return;
  }

  const frag = document.createDocumentFragment();
  rows.forEach(row => frag.appendChild(buildLogLine(row)));
  logFeed.appendChild(frag);
}

function buildLogLine(row) {
  const type = (row.type || '').toUpperCase();
  const rawIp = row.ip || row.ip_hash || 'unknown';
  const itemKey = `${type}:${row.id}`;
  const isSelected = selectedItemKeys.has(itemKey);
  const isStarred = starredItemKeys.has(itemKey);

  const line = document.createElement('div');
  line.className = `log-line type-${type.toLowerCase()}${isSelected ? ' selected' : ''}${isStarred ? ' is-starred' : ''}`;
  line.dataset.key = itemKey;

  // 1. Checkbox column (disabled if log is starred to protect it from deletion)
  const cbCol = document.createElement('span');
  cbCol.className = 'col-select';
  const cb = document.createElement('input');
  cb.type = 'checkbox';
  cb.className = 'log-cb';
  cb.checked = isSelected;

  if (isStarred) {
    cb.disabled = true;
    cb.title = '★ Starred log is locked and protected from deletion.';
  } else {
    cb.title = 'Select log entry for deletion';
    cb.onchange = (e) => {
      toggleRowSelect(itemKey, e.target.checked);
      line.classList.toggle('selected', e.target.checked);
    };
  }
  cbCol.appendChild(cb);
  line.appendChild(cbCol);

  // 2. Star button column
  const starCol = document.createElement('span');
  starCol.className = 'col-star';
  const starBtn = document.createElement('button');
  starBtn.className = `star-btn${isStarred ? ' is-starred' : ''}`;
  starBtn.textContent = '★';
  starBtn.title = isStarred ? 'Starred log (protected from deletion). Click to unstar.' : 'Click to star & protect this log from deletion.';
  starBtn.onclick = (e) => {
    e.stopPropagation();
    toggleStar(itemKey, !isStarred);
  };
  starCol.appendChild(starBtn);
  line.appendChild(starCol);

  // 3. Timestamp column
  const ts = document.createElement('span');
  ts.className = 'log-ts col-ts';
  ts.textContent = formatTS(row.ts);
  line.appendChild(ts);

  // 4. Type column
  const badge = document.createElement('span');
  badge.className = 'log-type col-type';
  badge.textContent = `[${padR(type, 7)}]`;
  line.appendChild(badge);

  // 5. IP / Device Column
  const ipCol = document.createElement('span');
  ipCol.className = 'col-ip';

  const ipBadge = document.createElement('span');
  ipBadge.className = 'log-ip-badge';
  ipBadge.textContent = rawIp;
  ipBadge.title = `Click to filter logs by IP: ${rawIp}`;
  ipBadge.onclick = (e) => {
    e.stopPropagation();
    filterByIp(rawIp);
  };
  ipCol.appendChild(ipBadge);

  // Tag button on hover
  const tagBtn = document.createElement('button');
  tagBtn.className = 'tag-btn-inline';
  tagBtn.textContent = '+label';
  tagBtn.title = `Label IP ${rawIp}`;
  tagBtn.onclick = (e) => {
    e.stopPropagation();
    openLabelModal(rawIp);
  };
  ipCol.appendChild(tagBtn);

  line.appendChild(ipCol);

  // 6. Details column (Owner & Label badges + data)
  const data = document.createElement('span');
  data.className = 'log-data col-details';

  // Starred badge
  if (isStarred) {
    const starBadge = document.createElement('span');
    starBadge.className = 'log-owner';
    starBadge.style.color = '#fbbf24';
    starBadge.style.background = 'rgba(251, 191, 36, 0.2)';
    starBadge.style.borderColor = '#fbbf24';
    starBadge.textContent = '★ STARRED';
    starBadge.title = 'Protected log';
    data.appendChild(starBadge);
  }

  // Owner badge
  if (row.is_owner) {
    const ownerEl = document.createElement('span');
    ownerEl.className = 'log-owner';
    ownerEl.textContent = '[YOU]';
    ownerEl.title = 'Marked as portfolio owner device';
    data.appendChild(ownerEl);
  }

  // Custom IP Label badge
  const labelObj = ipLabels[rawIp];
  if (labelObj && labelObj.label) {
    const labelEl = document.createElement('span');
    labelEl.className = 'log-label';
    const color = labelObj.color || '#fbbf24';
    labelEl.style.color = color;
    labelEl.style.background = `${color}22`;
    labelEl.style.border = `1px solid ${color}66`;
    labelEl.textContent = `[🏷️ ${labelObj.label}]`;
    labelEl.title = `Device labeled "${labelObj.label}". Click to edit.`;
    labelEl.onclick = (e) => {
      e.stopPropagation();
      openLabelModal(rawIp);
    };
    data.appendChild(labelEl);
  }

  // Row data attributes
  if (type === 'VISIT') {
    if (row.browser) data.appendChild(kv('browser', row.browser, true));
    if (row.os)      data.appendChild(kv('os', row.os));
    if (row.screen)  data.appendChild(kv('screen', row.screen));
    if (row.referrer)data.appendChild(kv('ref', row.referrer));
    if (row.timezone)data.appendChild(kv('tz', row.timezone));
  } else if (type === 'SECTION') {
    if (row.section) data.appendChild(kv('section', row.section, true));
  } else if (type === 'LIKE') {
    data.appendChild(kv('event', '❤️ liked'));
  }

  line.appendChild(data);

  // 7. Action column (Delete single row on hover — disabled if starred)
  const actCol = document.createElement('span');
  actCol.className = 'col-actions';
  const delBtn = document.createElement('button');

  if (isStarred) {
    delBtn.className = 'del-row-btn';
    delBtn.textContent = '🔒';
    delBtn.title = 'Starred log is locked. Unstar it to allow deletion.';
    delBtn.style.opacity = '0.35';
    delBtn.onclick = (e) => {
      e.stopPropagation();
      alert('This log is starred and protected from accidental deletion. Please unstar it first if you wish to delete it.');
    };
  } else {
    delBtn.className = 'del-row-btn';
    delBtn.textContent = '🗑';
    delBtn.title = 'Delete this log entry';
    delBtn.onclick = (e) => {
      e.stopPropagation();
      promptDeleteSingleRow(type, row.id, rawIp);
    };
  }
  actCol.appendChild(delBtn);
  line.appendChild(actCol);

  return line;
}

// ── Star / Protection Logic ────────────────────────────────────────────────
async function toggleStar(itemKey, isStarred) {
  if (isStarred) {
    starredItemKeys.add(itemKey);
    selectedItemKeys.delete(itemKey); // Deselect if selected
  } else {
    starredItemKeys.delete(itemKey);
  }

  try {
    localStorage.setItem(LOCAL_STARRED_KEY, JSON.stringify([...starredItemKeys]));
  } catch { /* storage limit */ }

  applyFilterAndRender();
  setStatus('ok', isStarred ? `★ Protected log ${itemKey}` : `☆ Unstarred log ${itemKey}`);

  // Persist to database via proxy
  try {
    await fetch('/proxy/star-log', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ itemKey, isStarred }),
    });
  } catch (err) {
    console.warn('Backend star sync warning:', err);
  }
}

// ── Selection Logic ────────────────────────────────────────────────────────
function toggleRowSelect(itemKey, checked) {
  if (starredItemKeys.has(itemKey)) return; // Never select starred items

  if (checked) {
    selectedItemKeys.add(itemKey);
  } else {
    selectedItemKeys.delete(itemKey);
  }
  updateBatchBar();
  updateSelectAllCheckbox(getVisibleRows());
}

function toggleSelectAll(checked) {
  const visible = getVisibleRows();
  visible.forEach((row) => {
    const key = `${(row.type || '').toUpperCase()}:${row.id}`;
    if (starredItemKeys.has(key)) return; // Skip starred items

    if (checked) {
      selectedItemKeys.add(key);
    } else {
      selectedItemKeys.delete(key);
    }
  });
  applyFilterAndRender();
}

function selectAllMatching() {
  const visible = getVisibleRows();
  visible.forEach((row) => {
    const key = `${(row.type || '').toUpperCase()}:${row.id}`;
    if (!starredItemKeys.has(key)) {
      selectedItemKeys.add(key);
    }
  });
  applyFilterAndRender();
}

function clearSelection() {
  selectedItemKeys.clear();
  applyFilterAndRender();
}

function updateBatchBar() {
  const count = selectedItemKeys.size;
  if (count > 0) {
    selectedCountEl.textContent = count;
    batchBar.style.display = 'flex';
  } else {
    batchBar.style.display = 'none';
  }
}

function updateSelectAllCheckbox(visibleRows) {
  if (!selectAllCb) return;

  const selectableVisible = visibleRows.filter(r => !starredItemKeys.has(`${(r.type || '').toUpperCase()}:${r.id}`));

  if (selectableVisible.length === 0) {
    selectAllCb.checked = false;
    selectAllCb.indeterminate = false;
    return;
  }
  let selectedVisibleCount = 0;
  selectableVisible.forEach((row) => {
    if (selectedItemKeys.has(`${(row.type || '').toUpperCase()}:${row.id}`)) {
      selectedVisibleCount++;
    }
  });

  if (selectedVisibleCount === 0) {
    selectAllCb.checked = false;
    selectAllCb.indeterminate = false;
  } else if (selectedVisibleCount === selectableVisible.length) {
    selectAllCb.checked = true;
    selectAllCb.indeterminate = false;
  } else {
    selectAllCb.checked = false;
    selectAllCb.indeterminate = true;
  }
}

// ── Label IP Modal & Logic ─────────────────────────────────────────────────
function openLabelModal(ip) {
  currentModalIp = ip;
  modalIpDisplay.textContent = ip;
  const existing = ipLabels[ip];

  if (existing) {
    modalLabelInput.value = existing.label || '';
    modalDeleteBtn.style.display = 'inline-block';
    // Match color radio
    const radios = document.querySelectorAll('input[name="label-color"]');
    radios.forEach(r => { r.checked = (r.value === existing.color); });
  } else {
    modalLabelInput.value = '';
    modalDeleteBtn.style.display = 'none';
  }

  labelModal.style.display = 'flex';
  setTimeout(() => modalLabelInput.focus(), 50);
}

function closeLabelModal(e) {
  if (e && e.target !== labelModal && !e.target.classList.contains('modal-close')) return;
  labelModal.style.display = 'none';
  currentModalIp = null;
}

function setPresetLabel(text) {
  modalLabelInput.value = text;
  modalLabelInput.focus();
}

async function saveCurrentIpLabel() {
  const label = modalLabelInput.value.trim();
  if (!currentModalIp || !label) {
    alert('Please enter a label for this IP.');
    return;
  }

  const selectedColor = document.querySelector('input[name="label-color"]:checked')?.value || '#fbbf24';

  // 1. Update local cache immediately
  ipLabels[currentModalIp] = { label, color: selectedColor };
  try {
    localStorage.setItem(LOCAL_LABELS_KEY, JSON.stringify(ipLabels));
  } catch { /* storage limit */ }

  labelModal.style.display = 'none';
  applyFilterAndRender();
  setStatus('ok', `saved label for ${currentModalIp}`);

  // 2. Persist to backend database via proxy
  try {
    await fetch('/proxy/ip-label', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ip: currentModalIp, label, color: selectedColor }),
    });
  } catch (err) {
    console.warn('Backend label sync warning:', err);
  }
}

async function removeCurrentIpLabel() {
  if (!currentModalIp) return;
  const targetIp = currentModalIp;

  delete ipLabels[targetIp];
  try {
    localStorage.setItem(LOCAL_LABELS_KEY, JSON.stringify(ipLabels));
  } catch { /* storage limit */ }

  labelModal.style.display = 'none';
  applyFilterAndRender();
  setStatus('ok', `removed label for ${targetIp}`);

  // Sync delete to backend
  try {
    await fetch(`/proxy/ip-label/${encodeURIComponent(targetIp)}`, {
      method: 'DELETE',
    });
  } catch (err) {
    console.warn('Backend label remove warning:', err);
  }
}

// ── Delete Logs Modal & Logic ──────────────────────────────────────────────
function promptDeleteSingleRow(type, id, ip) {
  const itemKey = `${type}:${id}`;
  if (starredItemKeys.has(itemKey)) {
    alert('This log is starred and protected from deletion. Please unstar it first.');
    return;
  }

  pendingDeleteItems = [{ type, id }];
  deleteConfirmTxt.textContent = `Delete this 1 [${type}] log entry for ${ip}?`;
  deleteModal.style.display = 'flex';
}

function confirmDeleteSelected() {
  const count = selectedItemKeys.size;
  if (count === 0) return;

  const items = [];
  selectedItemKeys.forEach((key) => {
    if (!starredItemKeys.has(key)) {
      const [type, id] = key.split(':');
      items.push({ type, id: parseInt(id, 10) });
    }
  });

  if (items.length === 0) {
    alert('Selected items are all starred / protected. Unstar them first to delete.');
    return;
  }

  pendingDeleteItems = items;
  deleteConfirmTxt.textContent = `Are you sure you want to permanently delete ${items.length} selected log entries from Neon database?`;
  deleteModal.style.display = 'flex';
}

function closeDeleteModal(e) {
  if (e && e.target !== deleteModal && !e.target.classList.contains('modal-close')) return;
  deleteModal.style.display = 'none';
  pendingDeleteItems = null;
}

async function executeDeleteLogs() {
  if (!pendingDeleteItems || pendingDeleteItems.length === 0) {
    closeDeleteModal();
    return;
  }

  const itemsToDelete = pendingDeleteItems;
  deleteModal.style.display = 'none';
  setStatus('loading', `deleting ${itemsToDelete.length} logs from Neon database...`);

  try {
    const res = await fetch('/proxy/delete-logs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: itemsToDelete }),
    });

    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try { const j = await res.json(); if (j.message) msg = j.message; } catch {}

      if (res.status === 404) {
        msg += ' — Local admin server needs to be restarted: stop (Ctrl+C) and run "node local-admin-server/server.js"';
      }
      throw new Error(msg);
    }

    const data = await res.json();

    // Remove deleted items from memory
    const deletedSet = new Set(itemsToDelete.map(it => `${it.type}:${it.id}`));
    allRows = allRows.filter(r => !deletedSet.has(`${(r.type || '').toUpperCase()}:${r.id}`));
    itemsToDelete.forEach(it => selectedItemKeys.delete(`${it.type}:${it.id}`));

    applyFilterAndRender();
    setStatus('ok', `successfully deleted ${data.deletedCount || itemsToDelete.length} logs from PostgreSQL`);
  } catch (err) {
    alert(`Could not delete from database:\n\n${err.message}\n\nPlease check your terminal running local-admin-server.`);
    setStatus('error', `delete error: ${err.message}`);
    // Reload to stay in sync with server truth
    setTimeout(loadData, 2000);
  }
}

// ── Helpers ────────────────────────────────────────────────────────────────
function kv(key, val, highlight = false) {
  const span = document.createElement('span');
  span.className = 'kv';
  const k = document.createElement('span');
  k.className = 'k';
  k.textContent = key + '=';
  const v = document.createElement('span');
  v.className = highlight ? 'v hi' : 'v';
  v.textContent = val;
  span.appendChild(k);
  span.appendChild(v);
  return span;
}

function setStatus(type, msg) {
  statusText.className = `status-${type}`;
  statusText.textContent = msg;
}

function setText(id, val) {
  const el = document.getElementById(id);
  if (el) el.textContent = val;
}

function fmt(n) {
  if (n === undefined || n === null) return '0';
  return Number(n).toLocaleString();
}

function padR(str, len) {
  return str.padEnd(len, ' ');
}

function formatTS(iso) {
  if (!iso) return '—';
  try {
    const d = new Date(iso);
    const options = {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: 'short',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: true,
    };
    return new Intl.DateTimeFormat('en-IN', options).format(d) + ' IST';
  } catch { return iso; }
}

// ── Auto-refresh ───────────────────────────────────────────────────────────
function toggleAuto() {
  clearInterval(autoTimer);
  if (autoCb.checked) autoTimer = setInterval(loadData, 30_000);
}

// ── Keyboard shortcuts ─────────────────────────────────────────────────────
document.addEventListener('keydown', (e) => {
  // Press '/' to search
  if (e.key === '/' && document.activeElement !== searchInput && document.activeElement !== modalLabelInput) {
    e.preventDefault();
    searchInput.focus();
    searchInput.select();
  }
  // Press 'Esc' to clear search or close modals
  if (e.key === 'Escape') {
    if (labelModal.style.display === 'flex') {
      closeLabelModal();
    } else if (deleteModal.style.display === 'flex') {
      closeDeleteModal();
    } else if (searchInput === document.activeElement || searchQuery) {
      clearSearch();
    }
  }
});

// ── Boot ───────────────────────────────────────────────────────────────────
loadData();
