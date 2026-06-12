/* YourApp — frontend logic. One page, three states, talking to /api/* on the backend. */

const $ = (sel) => document.querySelector(sel);
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const FAST_POLL_MS = 3000;
const STEADY_POLL_MS = 15000;

// Tiny fetch helper: JSON in, JSON out, throws on non-2xx.
async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

let conn = null;          // last-known connection state
let assistantReady = false;
let syncPollTimer = null;
let syncPollInFlight = false;
let currentColumns = [];
let currentSyncState = 'idle';
let latestRowCount = 0;
let currentSpreadsheetId = null;
let editingRow = null;
let currentSheetTitleValue = null;

// ───────── Boot ─────────
(async function boot() {
  wireHandlers();
  conn = await api('/api/connection');
  routeState();
})();

// Decide which of the three states to show based on the connection.
function routeState() {
  showState(
    conn.status !== 'connected' ? 'disconnected'
    : !conn.linked ? 'connect-sheet'
    : 'linked'
  );

  if (conn.status === 'connected' && !conn.linked) {
    $('#connected-email').textContent = conn.email || '';
  }
  if (conn.linked) {
    enterLinked();
  } else {
    stopSyncPolling();
  }
}

function showState(name) {
  ['disconnected', 'connect-sheet', 'linked'].forEach((s) => {
    $('#state-' + s).classList.toggle('hidden', s !== name);
  });
  $('#account').classList.toggle('hidden', name !== 'linked');
}

// ───────── State 3: linked ─────────
function enterLinked() {
  // Header
  $('#account-email').textContent = conn.email || '';
  $('#account-avatar').textContent = (conn.email || '?')[0].toUpperCase();
  $('#account-sheet-name').textContent = conn.spreadsheetName || 'Spreadsheet';

  if (currentSpreadsheetId !== conn.spreadsheetId) {
    currentSpreadsheetId = conn.spreadsheetId;
    latestRowCount = 0;
  }

  setAddRowEnabled(true);
  renderSyncStatus({
    state: conn.mode === 'nango' ? 'starting' : 'idle',
    label: conn.mode === 'nango' ? 'sync starting' : 'sync idle',
    frequency: 'every hour',
    recordCount: latestRowCount,
  });
  startSyncPolling({ immediate: true });
}

async function loadRows() {
  const { columns, rows, lastSyncedAt } = await api('/api/rows');
  renderRows(rows, columns);
  updateSynced(lastSyncedAt);
  return { columns, rows, lastSyncedAt };
}

async function loadSyncStatus() {
  const status = await api('/api/sync-status');
  renderSyncStatus(status);
  return status;
}

function renderSyncStatus(status) {
  const state = status.state || 'idle';
  currentSyncState = state;
  const count = latestRowCount;

  $('#sync-status').className = 'sync-state sync-state--' + state;
  $('#sync-status').title = status.detail || '';
  $('#sync-status-label').textContent = status.label || 'sync idle';
  $('#sync-frequency').textContent = status.frequency || 'every hour';
  $('#sync-records').textContent = `${count} row${count === 1 ? '' : 's'} cached`;
  $('#sync-next').textContent = status.nextScheduledSyncAt ? relativeFuture(status.nextScheduledSyncAt) : nextSyncLabel(state);

  if (status.lastSyncedAt) updateSynced(status.lastSyncedAt);
}

function startSyncPolling(options = {}) {
  scheduleSyncPolling({ immediate: true, ...options });
}

function scheduleSyncPolling({ immediate = false, status } = {}) {
  stopSyncPolling();
  if (!conn?.linked) return;

  syncPollTimer = setTimeout(pollLinkedData, immediate ? 0 : pollDelay(status));
}

function stopSyncPolling() {
  if (syncPollTimer) clearTimeout(syncPollTimer);
  syncPollTimer = null;
}

async function pollLinkedData() {
  if (!conn?.linked) return;

  if (syncPollInFlight) {
    scheduleSyncPolling();
    return;
  }

  syncPollInFlight = true;
  let status = null;

  try {
    try {
      status = await loadSyncStatus();
    } catch (ex) {
      status = null;
    }

    try {
      await loadRows();
    } catch (ex) {
      if (status === null) {
        renderSyncStatus({
          state: 'error',
          label: 'sync needs attention',
          detail: ex.message,
          frequency: $('#sync-frequency').textContent,
          recordCount: latestRowCount,
        });
      }
    }
  } finally {
    syncPollInFlight = false;
    scheduleSyncPolling({ status });
  }
}

function pollDelay(status) {
  const state = status?.state || currentSyncState;
  const shouldPollFast = conn?.mode === 'nango' && (latestRowCount === 0 || state === 'starting' || state === 'running');
  return shouldPollFast ? FAST_POLL_MS : STEADY_POLL_MS;
}

function setAddRowEnabled(enabled) {
  const form = $('#form-add');
  form.classList.toggle('is-disabled', !enabled);
  Array.from(form.elements).forEach((el) => {
    el.disabled = !enabled;
  });
}

function renderRows(rows, columnsOrNewId, maybeNewId) {
  const hasColumns = Array.isArray(columnsOrNewId);
  renderSheetRows(rows, hasColumns ? columnsOrNewId : undefined, hasColumns ? maybeNewId : columnsOrNewId);
}

function renderSheetRows(rows, columns, newId) {
  const tableColumns = normalizeColumns(columns, rows);
  currentColumns = tableColumns;
  latestRowCount = rows.length;
  updateRenderedRowCount(latestRowCount);
  renderAddFields(tableColumns);
  currentSheetTitleValue = rows.find((r) => r.sheetTitle)?.sheetTitle || currentSheetTitleValue;

  // A background poll must not wipe out a row the user is editing right now.
  if (editingRow) return;

  $('#column-headings').innerHTML = tableColumns.map((column) => `<th>${esc(column)}</th>`).join('');

  const tbody = $('#rows');

  // Snapshot what's currently shown so we can flash only the cells that change.
  const prevValuesById = new Map();
  for (const prevRow of tbody.querySelectorAll('tr[data-id]')) {
    prevValuesById.set(prevRow.dataset.id, rowValues(prevRow));
  }
  const isFirstRender = prevValuesById.size === 0;

  if (rows.length === 0) {
    tbody.innerHTML = `<tr class="empty-row"><td colspan="${Math.max(tableColumns.length, 1)}">${esc(emptyRowsMessage())}</td></tr>`;
    return;
  }

  tbody.innerHTML = rows.map((r) => {
    const id = String(r.id ?? '');
    const values = tableColumns.map((column, index) => String(cellValue(r, column, index) ?? ''));
    const prior = prevValuesById.get(id);
    const isNewRow = !isFirstRender && !prevValuesById.has(id);
    const attrs = [
      r.id === newId ? 'class="row-new"' : '',
      `data-id="${esc(r.id ?? '')}"`,
      `data-row-number="${esc(r.rowNumber ?? '')}"`,
      `data-sheet-title="${esc(r.sheetTitle ?? '')}"`,
      `data-values='${esc(JSON.stringify(values))}'`,
      'title="Double-click to edit this row"',
    ].filter(Boolean).join(' ');
    const cells = tableColumns.map((column, index) => {
      const changed = isNewRow || (prior ? prior[index] !== values[index] : false);
      return sheetCell(r, column, index, changed);
    }).join('');
    return `<tr ${attrs}>${cells}</tr>`;
  }).join('');
}

function updateRenderedRowCount(count) {
  $('#sync-records').textContent = `${count} row${count === 1 ? '' : 's'} cached`;
}

// Build one add-row input per live sheet column. Guard on a signature so a
// background poll doesn't wipe what the user is typing into the add fields.
function renderAddFields(columns) {
  const wrap = $('#add-fields');
  if (!wrap) return;

  const signature = columns.join('');
  if (wrap.dataset.signature === signature) return;

  wrap.dataset.signature = signature;
  wrap.style.setProperty('--add-cols', String(columns.length || 1));
  wrap.innerHTML = columns
    .map((column) => `<input class="add-field" placeholder="${esc(column)}" aria-label="${esc(column)}" autocomplete="off" />`)
    .join('');
}

function currentSheetTitle() {
  return currentSheetTitleValue || undefined;
}

// ───────── Inline row editing ─────────
function enterRowEdit(tr) {
  if (!tr || tr.classList.contains('empty-row') || tr.classList.contains('editing')) return;
  if (editingRow && editingRow !== tr) saveRowEdit(editingRow);

  const values = rowValues(tr);
  tr.classList.add('editing');
  tr.innerHTML = currentColumns
    .map((column, index) => `<td><input class="cell-input" data-index="${index}" aria-label="${esc(column)}" value="${esc(values[index] ?? '')}" /></td>`)
    .join('');

  editingRow = tr;
  tr.addEventListener('focusout', onRowFocusOut);
  tr.addEventListener('keydown', onRowKeydown);

  const first = tr.querySelector('input');
  if (first) {
    first.focus();
    first.select();
  }
}

function onRowFocusOut(e) {
  const tr = e.currentTarget;
  // Defer so moving focus between inputs in the same row doesn't trigger a save.
  setTimeout(() => {
    if (tr === editingRow && !tr.contains(document.activeElement)) saveRowEdit(tr);
  }, 0);
}

function onRowKeydown(e) {
  if (e.key === 'Enter') {
    e.preventDefault();
    e.target.blur();                 // commit via focusout
  } else if (e.key === 'Escape') {
    e.preventDefault();
    cancelRowEdit(e.currentTarget);
  }
}

async function saveRowEdit(tr) {
  if (tr !== editingRow) return;

  const newValues = Array.from(tr.querySelectorAll('input.cell-input')).map((el) => el.value.trim());
  const original = rowValues(tr);
  cleanupRowEdit(tr);
  editingRow = null;

  const changed = newValues.length !== original.length || newValues.some((value, index) => value !== (original[index] ?? ''));
  if (!changed) {
    renderRowCells(tr, original);
    return;
  }

  renderRowCells(tr, newValues, original);       // optimistic; flash the changed cells
  tr.dataset.values = JSON.stringify(newValues);

  try {
    await api('/api/rows/update', {
      method: 'POST',
      body: {
        id: tr.dataset.id,
        rowNumber: Number(tr.dataset.rowNumber) || undefined,
        sheetTitle: tr.dataset.sheetTitle || undefined,
        values: newValues,
      },
    });

    if (conn?.mode === 'nango') {
      toast('Saving to sheet', 'Writing the row to Google Sheets and re-syncing.');
      startSyncPolling({ immediate: true });
    } else {
      await loadRows();
    }
  } catch (ex) {
    toast('Update failed', esc(ex.message));
    renderRowCells(tr, original);                // revert
    tr.dataset.values = JSON.stringify(original);
  }
}

function cancelRowEdit(tr) {
  const original = rowValues(tr);
  cleanupRowEdit(tr);
  editingRow = null;
  renderRowCells(tr, original);
}

function cleanupRowEdit(tr) {
  tr.classList.remove('editing');
  tr.removeEventListener('focusout', onRowFocusOut);
  tr.removeEventListener('keydown', onRowKeydown);
}

function rowValues(tr) {
  try {
    return JSON.parse(tr.dataset.values || '[]');
  } catch {
    return [];
  }
}

function renderRowCells(tr, values, prevValues) {
  tr.innerHTML = currentColumns
    .map((column, index) => sheetCell({ values }, column, index, prevValues ? prevValues[index] !== values[index] : false))
    .join('');
}

function emptyRowsMessage() {
  if (conn?.mode === 'nango' && currentSyncState !== 'error') {
    return 'Waiting for synced rows...';
  }

  return 'No rows synced yet';
}

function normalizeColumns(columns, rows) {
  if (Array.isArray(columns) && columns.length > 0) {
    return columns.map(String);
  }

  const fromData = rows.find((row) => row.data && typeof row.data === 'object');
  if (fromData) {
    return Object.keys(fromData.data);
  }

  const maxValues = rows.reduce((max, row) => Math.max(max, Array.isArray(row.values) ? row.values.length : 0), 0);
  if (maxValues > 0) {
    return Array.from({ length: maxValues }, (_, index) => `Column ${index + 1}`);
  }

  return currentColumns.length > 0 ? currentColumns : ['Name', 'Email', 'Company', 'Status', 'Added'];
}

function sheetCell(row, column, index, flash) {
  const value = cellValue(row, column, index);
  const normalized = normalizeColumn(column);
  const classes = ['sheet-cell'];

  if (index === 0) classes.push('sheet-cell--primary');
  if (isNumericValue(value)) classes.push('sheet-cell--number');
  if (isDateLike(value)) classes.push('sheet-cell--nowrap');
  if (flash) classes.push('cell-flash');

  const content = normalized === 'status' ? statusPill(value) : esc(value);
  return `<td class="${classes.join(' ')}">${content}</td>`;
}

function cellValue(row, column, index) {
  if (row.data && Object.prototype.hasOwnProperty.call(row.data, column)) {
    return row.data[column] ?? '';
  }

  if (Array.isArray(row.values)) {
    return row.values[index] ?? '';
  }

  return row[column] ?? '';
}

function statusPill(status) {
  const cls = 'status status--' + String(status).toLowerCase();
  return `<span class="${cls}">${esc(status)}</span>`;
}

function normalizeColumn(column) {
  return String(column).trim().toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ');
}

function isNumericValue(value) {
  const text = String(value || '').trim();
  return text !== '' && /^-?\d+(?:,\d{3})*(?:\.\d+)?$/.test(text);
}

function isDateLike(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(value || '').trim());
}

function updateSynced(ts) {
  $('#synced-label').textContent = ts ? 'last synced ' + relativeTime(ts) : (conn?.mode === 'nango' ? 'waiting for first sync' : 'last synced just now');
}

function relativeTime(ts) {
  if (!ts) return 'just now';
  const mins = Math.round((Date.now() - ts) / 60000);
  if (mins < 1) return 'just now';
  if (mins === 1) return '1 minute ago';
  if (mins < 60) return `${mins} minutes ago`;
  const hrs = Math.round(mins / 60);
  return hrs === 1 ? '1 hour ago' : `${hrs} hours ago`;
}

function relativeFuture(ts) {
  const mins = Math.max(0, Math.round((ts - Date.now()) / 60000));
  if (mins < 1) return 'next run soon';
  if (mins === 1) return 'next run in 1 minute';
  if (mins < 60) return `next run in ${mins} minutes`;
  const hrs = Math.round(mins / 60);
  return hrs === 1 ? 'next run in 1 hour' : `next run in ${hrs} hours`;
}

function nextSyncLabel(state) {
  if (state === 'running') return 'running now';
  if (state === 'paused') return 'schedule paused';
  if (state === 'error') return 'check logs';
  return 'next run pending';
}

// ───────── Event wiring (done once; elements exist even while hidden) ─────────
function wireHandlers() {
  // State 1 → connect
  $('#btn-connect').addEventListener('click', async () => {
    const button = $('#btn-connect');
    button.disabled = true;

    try {
      const session = await api('/api/connect/session', { method: 'POST' });

      if (!session.demo) {
        const connectionId = await openNangoConnect(session);
        conn = await api('/api/connect', { method: 'POST', body: { connectionId } });
      } else {
        conn = await api('/api/connect', { method: 'POST' });
      }

      routeState();
    } catch (ex) {
      toast('Connection needed', esc(ex.message));
    } finally {
      button.disabled = false;
    }
  });

  // State 2 → link spreadsheet
  $('#form-spreadsheet').addEventListener('submit', async (e) => {
    e.preventDefault();
    const button = e.target.querySelector('button[type="submit"]');
    const url = $('#input-url').value.trim();
    const err = $('#url-error');
    button.disabled = true;

    try {
      conn = await api('/api/spreadsheet', { method: 'POST', body: { url } });
      err.classList.add('hidden');
      routeState();
      toast(conn.mode === 'nango' ? 'Sync started' : 'Spreadsheet linked', conn.mode === 'nango' ? 'Nango is importing rows from your sheet.' : 'Loaded the sample rows.');
    } catch (ex) {
      err.textContent = ex.message;
      err.classList.remove('hidden');
    } finally {
      button.disabled = false;
    }
  });

  // Disconnect (appears in states 2 & 3)
  document.querySelectorAll('.js-disconnect').forEach((el) =>
    el.addEventListener('click', async () => {
      conn = await api('/api/disconnect', { method: 'POST' });
      assistantReady = false;
      $('#messages').innerHTML = '';
      routeState();
    })
  );

  // Refresh
  $('#btn-refresh').addEventListener('click', async () => {
    const button = $('#btn-refresh');
    button.disabled = true;
    renderSyncStatus({
      state: 'running',
      label: 'sync running',
      frequency: $('#sync-frequency').textContent,
      recordCount: $('#rows').children.length,
    });

    try {
      const { columns, rows, lastSyncedAt, refreshing } = await api('/api/refresh', { method: 'POST' });
      renderSheetRows(rows, columns);
      updateSynced(lastSyncedAt);
      await loadSyncStatus().catch(() => {});
      startSyncPolling({ immediate: true });
      toast(refreshing ? 'Sync started' : 'Sync complete', refreshing ? 'Nango is pulling the latest rows from your sheet.' : 'Pulled the latest rows from your sheet.');
    } catch (ex) {
      toast('Refresh failed', esc(ex.message));
      await loadSyncStatus().catch(() => {});
    } finally {
      button.disabled = false;
    }
  });

  // Add row — one input per live sheet column, sent as ordered values.
  $('#form-add').addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.target;
    const inputs = Array.from(form.querySelectorAll('#add-fields input'));
    const values = inputs.map((el) => el.value.trim());
    if (values.every((value) => value === '')) return;

    const button = form.querySelector('button[type="submit"]');
    button.disabled = true;

    try {
      const created = await api('/api/rows', { method: 'POST', body: { values, sheetTitle: currentSheetTitle() } });
      inputs.forEach((el) => { el.value = ''; });
      inputs[0]?.focus();

      if (conn?.mode === 'nango') {
        toast('Row added', 'Appending to your sheet and re-syncing.');
        startSyncPolling({ immediate: true });
      } else {
        const { columns, rows } = await api('/api/rows');
        renderSheetRows(rows, columns, created.id);
      }
    } catch (ex) {
      toast('Action unavailable', esc(ex.message));
    } finally {
      button.disabled = false;
    }
  });

  // Double-click a row to edit it inline; it saves when focus leaves the row.
  $('#rows').addEventListener('dblclick', (e) => {
    const tr = e.target.closest('tr');
    if (tr && !tr.classList.contains('empty-row')) enterRowEdit(tr);
  });

  // Assistant chat
  $('#form-chat').addEventListener('submit', (e) => {
    e.preventDefault();
    const text = $('#chat-text').value.trim();
    if (!text) return;
    $('#chat-text').value = '';
    sendAssistant(text);
  });

  // Suggested prompt chips → send immediately
  $('#suggestions').addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (chip) sendAssistant(chip.textContent.trim());
  });
}

async function openNangoConnect(session) {
  try {
    const { default: Nango } = await import('https://esm.sh/@nangohq/frontend@0.70.6');
    const nango = new Nango();

    return await new Promise((resolve, reject) => {
      let connected = false;
      nango.openConnectUI({
        sessionToken: session.sessionToken,
        onEvent: (event) => {
          if (event.type === 'connect') {
            connected = true;
            resolve(connectionIdFromEvent(event));
          }
          if (event.type === 'close' && !connected) {
            reject(new Error('The authorization window closed before Google Sheets connected.'));
          }
        },
      });
    });
  } catch (ex) {
    if (!session.connectLink) throw ex;

    const popup = window.open(session.connectLink, '_blank', 'noopener');
    if (!popup) {
      window.location.href = session.connectLink;
      return null;
    }

    await waitForPopupClosed(popup);
    return null;
  }
}

function connectionIdFromEvent(event) {
  return (
    event.connectionId ||
    event.connection_id ||
    event.payload?.connectionId ||
    event.payload?.connection_id ||
    event.detail?.connectionId ||
    event.detail?.connection_id ||
    event.data?.connectionId ||
    event.data?.connection_id ||
    null
  );
}

function waitForPopupClosed(popup) {
  return new Promise((resolve) => {
    const timer = setInterval(() => {
      if (popup.closed) {
        clearInterval(timer);
        resolve();
      }
    }, 500);
  });
}

// ───────── Assistant ─────────
async function sendAssistant(text) {
  appendUserMsg(text);
  const typing = appendTyping();

  let data;
  try {
    data = await api('/api/assistant', { method: 'POST', body: { message: text } });
  } catch (ex) {
    typing.remove();
    appendBotMsg('⚠️ ' + ex.message);
    return;
  }
  typing.remove();

  // Real Claude agent: a list of tool steps (run through the Nango MCP server)
  // plus a final reply. Animate each step as a tool-call card.
  if (Array.isArray(data.steps)) {
    for (const step of data.steps) {
      const card = appendToolCall({ tool: step.tool, args: step.input });
      await delay(500);
      if (step.status === 'error') setToolCallError(card);
      else setToolCallDone(card);
    }
    if (data.reply) appendBotMsg(data.reply);
    if (data.refreshed) {
      await loadRows().catch(() => {});  // show the change now
      startSyncPolling({ immediate: true });  // and reconcile as the sync catches up
    }
    return;
  }

  // Canned demo: a single optional tool-call card + reply.
  if (data.toolCall) {
    const card = appendToolCall(data.toolCall);
    await delay(1000);
    setToolCallDone(card);
    appendBotMsg(data.reply);
    await loadRows();
  } else {
    appendBotMsg(data.reply);
  }
}

function appendTyping() {
  const el = document.createElement('div');
  el.className = 'msg bot';
  el.innerHTML = '<div class="msg-bubble typing"><span></span><span></span><span></span></div>';
  $('#messages').appendChild(el);
  scrollMessages();
  return el;
}

function appendUserMsg(text) {
  addMessage('user', `<div class="msg-bubble">${esc(text)}</div>`);
}
function appendBotMsg(text) {
  addMessage('bot', `<div class="msg-bubble">${esc(text)}</div>`);
}

function appendToolCall(tc) {
  const el = document.createElement('div');
  el.className = 'toolcall';
  el.innerHTML = `
    <div class="toolcall-head">
      <span class="toolcall-icon">
        <svg viewBox="0 0 24 24" width="15" height="15"><path fill="currentColor" d="M21.7 18.6 14 10.9a6 6 0 1 0-3.1 3.1l7.7 7.7a1.5 1.5 0 0 0 2.1 0l1-1a1.5 1.5 0 0 0 0-2.1ZM5 8a3 3 0 1 1 6 0 3 3 0 0 1-6 0Z"/></svg>
      </span>
      <span class="toolcall-name">${esc(tc.tool)}</span>
      <span class="toolcall-chip running"><span class="spinner"></span> running</span>
    </div>
    <details>
      <summary>arguments</summary>
      <pre>${esc(JSON.stringify(tc.args, null, 2))}</pre>
    </details>`;
  $('#messages').appendChild(el);
  scrollMessages();
  return el;
}

function setToolCallDone(card) {
  const chip = card.querySelector('.toolcall-chip');
  chip.className = 'toolcall-chip done';
  chip.innerHTML = '✓ done';
}

function setToolCallError(card) {
  const chip = card.querySelector('.toolcall-chip');
  chip.className = 'toolcall-chip error';
  chip.innerHTML = '⚠ error';
}

function addMessage(role, html) {
  const el = document.createElement('div');
  el.className = 'msg ' + role;
  el.innerHTML = html;
  $('#messages').appendChild(el);
  scrollMessages();
}

function scrollMessages() {
  const m = $('#messages');
  m.scrollTop = m.scrollHeight;
}

// ───────── Toast ─────────
let toastTimer;
function toast(title, bodyHtml) {
  const t = $('#toast');
  t.innerHTML = `
    <span class="toast-check">✓</span>
    <div class="toast-body"><div class="toast-title">${esc(title)}</div>${bodyHtml}</div>`;
  t.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), 6000);
}

// ───────── Util ─────────
function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}
