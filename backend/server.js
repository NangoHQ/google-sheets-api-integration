/**
 * YourApp — backend for the Google Sheets API integration demo.
 *
 * A single Express server that:
 *   1. serves the static frontend in ../frontend
 *   2. exposes a small JSON API backed by Nango when a secret key is set, and by
 *      an in-memory demo store otherwise (so the UI runs without a Nango account)
 *
 * Real Google Sheets rows come from the Nango sync in
 * ../nango-integrations/google-sheet; the backend reads them via nango.listRecords.
 */

const fs = require('fs');
const path = require('path');
const express = require('express');
const { Nango } = require('@nangohq/node');
const { runAgent } = require('./agent');

const app = express();
const PORT = process.env.PORT || 3000;

loadLocalEnv(path.join(__dirname, '.env'));
loadLocalEnv(path.join(__dirname, '..', '.env'));
loadLocalEnv(path.join(__dirname, '..', 'nango-integrations', '.env'));

const NANGO_SECRET_KEY =
  process.env.NANGO_SECRET_KEY ||
  process.env.NANGO_SECRET_KEY_DEV ||
  process.env.NANGO_SECRET_KEY_PROD ||
  '';
const NANGO_HOST = process.env.NANGO_HOST || undefined;
const NANGO_INTEGRATION_ID = process.env.NANGO_INTEGRATION_ID || 'google-sheet';
const NANGO_SYNC_NAME = process.env.NANGO_SYNC_NAME || 'fetch-spreadsheet-rows';
const NANGO_MODEL = process.env.NANGO_MODEL || 'Lead';
const DEMO_USER_ID = process.env.DEMO_USER_ID || 'demo-user';
const DEMO_USER_EMAIL = process.env.DEMO_USER_EMAIL || 'alex.morgan@gmail.com';
const nangoEnabled = Boolean(NANGO_SECRET_KEY);

// The product agent (Claude) runs only when an Anthropic key is present. Without
// it, /api/assistant falls back to the canned demo replies.
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || '';
const agentEnabled = Boolean(ANTHROPIC_API_KEY);

app.use(express.json());
app.use(express.static(path.join(__dirname, '..', 'frontend')));

function loadLocalEnv(filePath) {
  if (!fs.existsSync(filePath)) return;

  for (const rawLine of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match || Object.prototype.hasOwnProperty.call(process.env, match[1])) continue;

    const quote = match[2][0];
    const quoted = (quote === '"' || quote === "'") && match[2].endsWith(quote);
    process.env[match[1]] = quoted ? match[2].slice(1, -1) : match[2].trim();
  }
}

// ---------------------------------------------------------------------------
// In-memory demo store
// ---------------------------------------------------------------------------
// Used only when no Nango secret key is set, so the UI runs without an account.
// None of this survives a restart, and that's fine. With Nango configured,
// connection state lives in Nango and the rows come from a Nango sync.

const FIVE_MINUTES = 5 * 60 * 1000;
const STATUSES = ['New', 'Contacted', 'Qualified', 'Proposal', 'Won', 'Lost'];
const DEMO_COLUMNS = ['Name', 'Email', 'Company', 'Status', 'Added'];

let nextId = 1;
function row(name, email, company, status, added) {
  return { id: nextId++, name, email, company, status, added };
}

function seedRows() {
  return [
    row('Sarah Chen',      'sarah.chen@acmecorp.com',  'Acme Corp',       'Qualified', '2026-05-28'),
    row('Marcus Johnson',  'm.johnson@brightlabs.io',  'Bright Labs',     'Contacted', '2026-05-30'),
    row('Elena Rodriguez', 'elena@nimbusdata.com',     'Nimbus Data',     'New',       '2026-06-01'),
    row('David Kim',       'dkim@stackforge.dev',      'StackForge',      'Proposal',  '2026-06-02'),
    row('Priya Patel',     'priya.patel@vela.co',      'Vela',            'Contacted', '2026-06-04'),
    row('James Wilson',    'jwilson@orbitalsys.com',   'Orbital Systems', 'Won',       '2026-06-05'),
    row('Aisha Okafor',    'aisha@lumenworks.ai',      'Lumen Works',     'New',       '2026-06-08'),
    row('Tom Becker',      'tom.becker@granitepm.com', 'Granite PM',      'Qualified', '2026-06-10'),
  ];
}

const store = {
  connection: {
    status: 'disconnected',   // 'disconnected' | 'connected'
    email: null,
    connectionId: null,       // Nango connection-id in real mode
    spreadsheetId: null,
    spreadsheetUrl: null,
    spreadsheetName: null,
    lastSyncedAt: null,       // epoch ms
    real: false,
  },
  rows: seedRows(),
};

function today() {
  return new Date().toISOString().slice(0, 10);
}

function getNango() {
  if (!nangoEnabled) return null;
  return new Nango({ secretKey: NANGO_SECRET_KEY, host: NANGO_HOST });
}

function resetConnection() {
  store.connection.status = 'disconnected';
  store.connection.email = null;
  store.connection.connectionId = null;
  store.connection.spreadsheetId = null;
  store.connection.spreadsheetUrl = null;
  store.connection.spreadsheetName = null;
  store.connection.lastSyncedAt = null;
  store.connection.real = false;
}

function connectDemo() {
  store.connection.status = 'connected';
  store.connection.email = DEMO_USER_EMAIL;
  store.connection.connectionId = 'conn_demo_alex_001';
  store.connection.real = false;
}

async function connectNango(connectionId) {
  const nango = getNango();
  if (!nango) {
    connectDemo();
    return;
  }

  const resolvedConnectionId = connectionId || await findLatestConnectionId(nango);
  if (!resolvedConnectionId) {
    throw new Error('Nango connected, but no connection ID was returned yet. Try again after the authorization window finishes.');
  }

  await nango.getConnection(NANGO_INTEGRATION_ID, resolvedConnectionId);

  store.connection.status = 'connected';
  store.connection.email = DEMO_USER_EMAIL;
  store.connection.connectionId = resolvedConnectionId;
  store.connection.real = true;

  await hydrateSpreadsheetFromMetadata(nango);
}

async function findLatestConnectionId(nango) {
  const response = await nango.listConnections({
    integrationId: NANGO_INTEGRATION_ID,
    tags: { end_user_id: DEMO_USER_ID },
    limit: 10,
  });
  const connections = Array.isArray(response) ? response : response.connections || response.data || [];
  const connection = connections.find((c) => c.provider_config_key === NANGO_INTEGRATION_ID || c.providerConfigKey === NANGO_INTEGRATION_ID) || connections[0];
  return connection?.connection_id || connection?.connectionId;
}

// The connection shape we expose to the client (no internal-only fields).
function publicConnection() {
  const c = store.connection;
  return {
    status: c.status,
    email: c.email,
    spreadsheetId: c.spreadsheetId,
    spreadsheetUrl: c.spreadsheetUrl,
    spreadsheetName: c.spreadsheetName,
    lastSyncedAt: c.lastSyncedAt,
    linked: Boolean(c.spreadsheetId),
    mode: c.real ? 'nango' : 'demo',
    authReady: nangoEnabled,
    syncName: NANGO_SYNC_NAME,
  };
}

function isRealLinkedConnection() {
  return nangoEnabled && store.connection.real && store.connection.connectionId && store.connection.spreadsheetId;
}

async function startRowsSync(metadata = {}) {
  const nango = getNango();
  if (!nango || !store.connection.connectionId || !store.connection.spreadsheetId) return;

  await nango.setMetadata(NANGO_INTEGRATION_ID, store.connection.connectionId, {
    ...metadata,
    spreadsheetId: store.connection.spreadsheetId,
  });
  await nango.startSync(NANGO_INTEGRATION_ID, [NANGO_SYNC_NAME], store.connection.connectionId);
}

async function hydrateSpreadsheetFromMetadata(nango) {
  if (!store.connection.connectionId) return;

  const metadata = await nango.getMetadata(NANGO_INTEGRATION_ID, store.connection.connectionId).catch(() => null);
  if (!metadata?.spreadsheetId) return;

  store.connection.spreadsheetId = String(metadata.spreadsheetId);
  store.connection.spreadsheetUrl = `https://docs.google.com/spreadsheets/d/${store.connection.spreadsheetId}/edit`;
  store.connection.spreadsheetName = metadata.sheetTitle ? String(metadata.sheetTitle) : 'Linked Google Sheet';
  store.connection.lastSyncedAt = null;

  await startRowsSync(metadata);
}

async function fetchNangoRows() {
  const nango = getNango();
  if (!nango || !store.connection.connectionId) {
    return null;
  }

  const records = [];
  let cursor = null;

  do {
    const page = await nango.listRecords({
      providerConfigKey: NANGO_INTEGRATION_ID,
      connectionId: store.connection.connectionId,
      model: NANGO_MODEL,
      cursor,
      limit: 100,
    });
    records.push(...(page.records || []));
    cursor = page.next_cursor || null;
  } while (cursor);

  const activeRecords = records.filter((record) => {
    const metadata = record._nango_metadata || {};
    return metadata.deleted_at == null && metadata.last_action !== 'DELETED';
  });
  const currentSpreadsheetId = String(store.connection.spreadsheetId || '');
  const currentRecords = activeRecords.filter((record) => !currentSpreadsheetId || record.spreadsheet_id === currentSpreadsheetId);
  const sortedRecords = currentRecords.sort(compareSheetRecords);
  const columns = columnsFromRecords(sortedRecords);
  const rows = sortedRecords.map((record) => recordToSheetRow(record, columns));
  const latestModifiedAt = activeRecords
    .map((record) => record._nango_metadata?.last_modified_at)
    .filter(Boolean)
    .sort()
    .at(-1);

  if (latestModifiedAt) {
    store.connection.lastSyncedAt = Date.parse(latestModifiedAt);
  }

  return { columns, rows, lastSyncedAt: store.connection.lastSyncedAt };
}

async function getSyncStatus() {
  if (!isRealLinkedConnection()) {
    return demoSyncStatus();
  }

  const nango = getNango();
  const response = await nango.syncStatus(NANGO_INTEGRATION_ID, [NANGO_SYNC_NAME], store.connection.connectionId);
  const sync = (response.syncs || []).find((item) => item.name === NANGO_SYNC_NAME) || response.syncs?.[0];

  if (!sync) {
    return {
      mode: 'nango',
      state: 'starting',
      label: 'sync starting',
      detail: 'Nango is scheduling the hourly import.',
      frequency: 'every hour',
      recordCount: 0,
      latestResult: null,
      finishedAt: null,
      nextScheduledSyncAt: null,
      lastSyncedAt: store.connection.lastSyncedAt,
    };
  }

  return publicSyncStatus(sync);
}

function publicSyncStatus(sync) {
  const status = sync.jobStatus || sync.latestExecutionStatus || sync.status;
  const finishedAt = toEpoch(sync.finishedAt);
  const nextScheduledSyncAt = toEpoch(sync.nextScheduledSyncAt);
  const latestResult = modelResult(sync.latestResult);
  const recordCount = modelCount(sync.recordCount);
  const state = syncState(sync.status, status);

  if (finishedAt) {
    store.connection.lastSyncedAt = finishedAt;
  }

  return {
    mode: 'nango',
    state,
    label: syncLabel(state),
    detail: syncDetail(state, latestResult),
    frequency: sync.frequency || 'every hour',
    recordCount,
    latestResult,
    finishedAt,
    nextScheduledSyncAt,
    lastSyncedAt: store.connection.lastSyncedAt,
  };
}

function demoSyncStatus() {
  const linked = Boolean(store.connection.spreadsheetId);

  return {
    mode: 'demo',
    state: linked ? 'success' : 'idle',
    label: linked ? 'demo data ready' : 'sync idle',
    detail: linked ? 'Sample rows are loaded locally.' : 'Connect a sheet to start syncing.',
    frequency: 'every hour',
    recordCount: store.rows.length,
    latestResult: null,
    finishedAt: store.connection.lastSyncedAt,
    nextScheduledSyncAt: null,
    lastSyncedAt: store.connection.lastSyncedAt,
  };
}

function syncState(scheduleStatus, executionStatus) {
  if (executionStatus === 'RUNNING' || scheduleStatus === 'RUNNING') return 'running';
  if (executionStatus === 'ERROR' || scheduleStatus === 'ERROR') return 'error';
  if (scheduleStatus === 'PAUSED' || scheduleStatus === 'STOPPED') return 'paused';
  if (executionStatus === 'SUCCESS' || scheduleStatus === 'SUCCESS') return 'success';
  return 'idle';
}

function syncLabel(state) {
  return {
    running: 'sync running',
    error: 'sync needs attention',
    paused: 'sync paused',
    starting: 'sync starting',
    success: 'sync healthy',
    idle: 'sync idle',
  }[state] || 'sync idle';
}

function syncDetail(state, latestResult) {
  if (state === 'running') return 'Pulling the latest rows from Google Sheets.';
  if (state === 'error') return 'Open Nango logs to inspect the last run.';
  if (state === 'paused') return 'The hourly schedule is not active.';

  const changes = resultTotal(latestResult);
  return changes > 0 ? `${changes} row change${changes === 1 ? '' : 's'} in the latest run.` : 'Watching for sheet changes each hour.';
}

function modelResult(results) {
  if (!results || typeof results !== 'object') return null;
  return results[NANGO_MODEL] || Object.values(results)[0] || null;
}

function modelCount(counts) {
  if (!counts || typeof counts !== 'object') return 0;
  if (typeof counts[NANGO_MODEL] === 'number') return counts[NANGO_MODEL];
  return Object.values(counts).reduce((total, count) => total + (typeof count === 'number' ? count : 0), 0);
}

function resultTotal(result) {
  if (!result || typeof result !== 'object') return 0;
  return ['added', 'updated', 'deleted'].reduce((total, key) => total + (Number(result[key]) || 0), 0);
}

function toEpoch(value) {
  if (!value) return null;
  const time = value instanceof Date ? value.getTime() : Date.parse(String(value));
  return Number.isFinite(time) ? time : null;
}

function demoRowsPayload() {
  return {
    columns: DEMO_COLUMNS,
    rows: store.rows.map((record) => ({
      id: record.id,
      rowNumber: record.id,
      values: [record.name, record.email, record.company, record.status, record.added],
      data: {
        Name: record.name,
        Email: record.email,
        Company: record.company,
        Status: record.status,
        Added: record.added,
      },
    })),
    lastSyncedAt: store.connection.lastSyncedAt,
  };
}

function compareSheetRecords(left, right) {
  const leftSheet = String(left.sheet_title || '');
  const rightSheet = String(right.sheet_title || '');
  if (leftSheet !== rightSheet) {
    return leftSheet.localeCompare(rightSheet);
  }

  const leftRow = Number(left.row_number);
  const rightRow = Number(right.row_number);
  if (Number.isFinite(leftRow) && Number.isFinite(rightRow) && leftRow !== rightRow) {
    return leftRow - rightRow;
  }

  return String(left.id).localeCompare(String(right.id));
}

function columnsFromRecords(records) {
  const columns = [];
  const seen = new Set();

  for (const record of records) {
    if (record.data && typeof record.data === 'object') {
      for (const column of Object.keys(record.data)) {
        if (!seen.has(column)) {
          seen.add(column);
          columns.push(column);
        }
      }
    }
  }

  if (columns.length > 0) {
    return columns;
  }

  const maxValues = records.reduce((max, record) => Math.max(max, Array.isArray(record.values) ? record.values.length : 0), 0);
  return Array.from({ length: maxValues }, (_, index) => `Column ${index + 1}`);
}

function recordToSheetRow(record, columns) {
  const sourceData = record.data && typeof record.data === 'object' ? record.data : {};
  const sourceValues = Array.isArray(record.values) ? record.values.map((value) => String(value ?? '')) : [];
  const values = columns.map((column, index) => String(sourceData[column] ?? sourceValues[index] ?? ''));

  return {
    id: record.id,
    rowNumber: record.row_number ?? null,
    sheetTitle: record.sheet_title || '',
    values,
    data: columns.reduce((row, column, index) => {
      row[column] = values[index] ?? '';
      return row;
    }, {}),
  };
}

function normalizeStatus(status) {
  const value = String(status || 'New').trim();
  return STATUSES.includes(value) ? value : 'New';
}

function nangoError(res, error) {
  const message = error?.response?.data?.error?.message || error?.response?.data?.message || error.message || 'Nango request failed.';
  return res.status(502).json({ error: message });
}

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------

// GET /api/connection — current connection status + the connected account.
app.get('/api/connection', (req, res) => {
  res.json(publicConnection());
});

// POST /api/connect/session — create a short-lived Nango Connect session.
app.post('/api/connect/session', async (req, res) => {
  const nango = getNango();
  if (!nango) {
    return res.json({ demo: true });
  }

  try {
    const { data } = await nango.createConnectSession({
      tags: {
        end_user_id: DEMO_USER_ID,
        end_user_email: DEMO_USER_EMAIL,
        end_user_display_name: 'Demo user',
      },
      allowed_integrations: [NANGO_INTEGRATION_ID],
    });

    res.json({
      demo: false,
      sessionToken: data.token,
      connectLink: data.connect_link,
      expiresAt: data.expires_at,
      integrationId: NANGO_INTEGRATION_ID,
    });
  } catch (error) {
    nangoError(res, error);
  }
});

// POST /api/connect — persist a completed Nango connection, or enter demo mode.
app.post('/api/connect', async (req, res) => {
  try {
    if (nangoEnabled) {
      await connectNango(String(req.body?.connectionId || '').trim() || null);
    } else {
      connectDemo();
    }
    res.json(publicConnection());
  } catch (error) {
    nangoError(res, error);
  }
});

// POST /api/disconnect — tear down the connection.
app.post('/api/disconnect', async (req, res) => {
  const nango = getNango();
  const connectionId = store.connection.real ? store.connection.connectionId : null;

  try {
    if (nango && connectionId) {
      await nango.deleteConnection(NANGO_INTEGRATION_ID, connectionId);
    }
    resetConnection();
    res.json(publicConnection());
  } catch (error) {
    nangoError(res, error);
  }
});

// POST /api/spreadsheet — save the pasted Google Sheets URL and start the sync.
app.post('/api/spreadsheet', async (req, res) => {
  const url = String(req.body?.url || '').trim();
  if (!url) {
    return res.status(400).json({ error: 'Paste a Google Sheets URL to continue.' });
  }

  const spreadsheetId = extractSpreadsheetId(url);
  if (!spreadsheetId && nangoEnabled) {
    return res.status(400).json({ error: 'That does not look like a Google Sheets URL.' });
  }

  store.connection.spreadsheetId = spreadsheetId || '1DemoSheetPlaceholderId';
  store.connection.spreadsheetUrl = url;
  store.connection.spreadsheetName = store.connection.real ? 'Linked Google Sheet' : 'Leads — Q2 2026';
  store.connection.lastSyncedAt = store.connection.real ? null : Date.now() - FIVE_MINUTES;

  try {
    if (store.connection.real) {
      await startRowsSync();
    }
    res.json(publicConnection());
  } catch (error) {
    nangoError(res, error);
  }
});

function extractSpreadsheetId(url) {
  const match = /\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/.exec(url);
  return match ? match[1] : null;
}

// GET /api/rows — the synced rows.
app.get('/api/rows', async (req, res) => {
  try {
    if (isRealLinkedConnection()) {
      const result = await fetchNangoRows();
      return res.json(result);
    }

    res.json(demoRowsPayload());
  } catch (error) {
    nangoError(res, error);
  }
});

// GET /api/sync-status - current hourly import status.
app.get('/api/sync-status', async (req, res) => {
  try {
    res.json(await getSyncStatus());
  } catch (error) {
    nangoError(res, error);
  }
});

// POST /api/rows — append a row. Nango mode triggers the append-row action and
// re-runs the import so the new row flows back into the synced cache.
app.post('/api/rows', async (req, res) => {
  const values = normalizeValues(req.body?.values);
  const sheetTitle = cleanString(req.body?.sheetTitle);

  if (values.length === 0 || values.every((value) => value === '')) {
    return res.status(400).json({ error: 'Enter at least one value to add a row.' });
  }

  try {
    if (isRealLinkedConnection()) {
      const nango = getNango();
      await nango.triggerAction(NANGO_INTEGRATION_ID, store.connection.connectionId, 'append-row', {
        spreadsheetId: store.connection.spreadsheetId,
        ...(sheetTitle && { sheetTitle }),
        values,
      });
      await nango.triggerSync(NANGO_INTEGRATION_ID, [NANGO_SYNC_NAME], store.connection.connectionId);
      return res.status(201).json({ ok: true, syncing: true });
    }

    const created = rowFromValues(values);
    store.rows.push(created);
    res.status(201).json(created);
  } catch (error) {
    nangoError(res, error);
  }
});

// POST /api/rows/update — overwrite an existing row. Nango mode triggers the
// update-row action (by sheet row number) and re-runs the import.
app.post('/api/rows/update', async (req, res) => {
  const values = normalizeValues(req.body?.values);
  const sheetTitle = cleanString(req.body?.sheetTitle);
  const rowNumber = Number(req.body?.rowNumber);

  if (values.length === 0) {
    return res.status(400).json({ error: 'No values to save.' });
  }

  try {
    if (isRealLinkedConnection()) {
      if (!Number.isInteger(rowNumber) || rowNumber < 1) {
        return res.status(400).json({ error: 'A valid rowNumber is required to update a row.' });
      }
      const nango = getNango();
      await nango.triggerAction(NANGO_INTEGRATION_ID, store.connection.connectionId, 'update-row', {
        spreadsheetId: store.connection.spreadsheetId,
        ...(sheetTitle && { sheetTitle }),
        rowNumber,
        values,
      });
      await nango.triggerSync(NANGO_INTEGRATION_ID, [NANGO_SYNC_NAME], store.connection.connectionId);
      return res.json({ ok: true, syncing: true });
    }

    const target = store.rows.find((record) => String(record.id) === String(req.body?.id));
    if (!target) {
      return res.status(404).json({ error: 'Row not found.' });
    }
    applyValuesToDemoRow(target, values);
    res.json({ ok: true, row: target });
  } catch (error) {
    nangoError(res, error);
  }
});

function normalizeValues(values) {
  if (!Array.isArray(values)) return [];
  return values.map((value) => String(value ?? '').trim());
}

function cleanString(value) {
  const text = String(value ?? '').trim();
  return text || null;
}

// Demo store has fixed columns: Name, Email, Company, Status, Added.
function rowFromValues(values) {
  const [name = '', email = '', company = '', status = '', added = ''] = values;
  return row(name || 'New Lead', email, company || '—', normalizeStatus(status), added || today());
}

function applyValuesToDemoRow(target, values) {
  const [name, email, company, status, added] = values;
  if (name !== undefined) target.name = name;
  if (email !== undefined) target.email = email;
  if (company !== undefined) target.company = company;
  if (status !== undefined) target.status = normalizeStatus(status);
  if (added !== undefined) target.added = added;
}

// POST /api/refresh — trigger a fresh sync run.
app.post('/api/refresh', async (req, res) => {
  try {
    if (isRealLinkedConnection()) {
      const nango = getNango();
      await nango.triggerSync(NANGO_INTEGRATION_ID, [NANGO_SYNC_NAME], store.connection.connectionId);
      const result = await fetchNangoRows();
      return res.json({ ...result, refreshing: true });
    }

    store.connection.lastSyncedAt = Date.now();
    res.json(demoRowsPayload());
  } catch (error) {
    nangoError(res, error);
  }
});

// POST /api/assistant — the chat assistant.
// In Nango mode with an Anthropic key set, this runs a real Claude agent loop
// (see agent.js) that invokes the google-sheet tools through Nango's hosted MCP
// server, scoped to the connection. Otherwise it falls back to scripted demo replies.
app.post('/api/assistant', async (req, res) => {
  const message = String(req.body?.message || '').trim();
  if (!message) {
    return res.status(400).json({ error: 'Say something to the assistant.' });
  }

  if (agentEnabled && isRealLinkedConnection()) {
    try {
      const result = await runAgent({
        message,
        apiKey: ANTHROPIC_API_KEY,
        secretKey: NANGO_SECRET_KEY,
        connectionId: store.connection.connectionId,
        providerConfigKey: NANGO_INTEGRATION_ID,
        spreadsheetId: store.connection.spreadsheetId,
        sheetName: store.connection.spreadsheetName,
        columns: await currentSheetColumns(),
        today: today(),
      });

      // Writes land in Google Sheets immediately; re-run the import so the cached
      // table catches up. The frontend polls and the change appears shortly after.
      if (result.didWrite) {
        await getNango()
          .triggerSync(NANGO_INTEGRATION_ID, [NANGO_SYNC_NAME], store.connection.connectionId)
          .catch(() => {});
      }

      return res.json({ mode: 'agent', steps: result.steps, reply: result.reply, refreshed: result.didWrite });
    } catch (error) {
      return nangoError(res, error);
    }
  }

  return demoAssistant(message, res);
});

async function currentSheetColumns() {
  try {
    const result = await fetchNangoRows();
    return result?.columns || [];
  } catch {
    return [];
  }
}

// Scripted demo assistant — used when there is no Anthropic key or no real
// connection. The real agent loop lives in agent.js.
function demoAssistant(message, res) {
  const lower = message.toLowerCase();

  // "add"/"append" -> render an append-row tool-call card and append to the demo
  // store, so the table visibly changes (mirrors what the real append-row action does).
  if (lower.includes('add') || lower.includes('append')) {
    const lead = leadFromMessage(message);
    const created = row(lead.name, lead.email, lead.company, lead.status, today());
    store.rows.push(created);

    return res.json({
      toolCall: {
        tool: 'append-row',
        args: {
          connectionId: store.connection.connectionId || 'conn_demo_alex_001',
          spreadsheetId: store.connection.spreadsheetId,
          values: [created.name, created.email, created.company, created.status],
        },
        status: 'done',
      },
      reply: 'Added the row to your sheet.',
    });
  }

  // A couple of canned answers so the suggested prompt chips feel alive.
  if (lower.includes('how many')) {
    const status = STATUSES.find((s) => lower.includes(s.toLowerCase()));
    if (status) {
      const n = store.rows.filter((r) => r.status === status).length;
      return res.json({ reply: `You have ${n} lead${n === 1 ? '' : 's'} in status “${status}”.` });
    }
    return res.json({ reply: `You have ${store.rows.length} leads in total.` });
  }

  return res.json({
    reply: 'I can add rows and count them by status. Try “Add a lead named Jordan Avery at Initech”.',
  });
}

// Best-effort parse of "add a lead named Jordan Avery at Initech" for the demo
// fallback. The real agent (agent.js) extracts these fields with the model instead.
function leadFromMessage(message) {
  const nameMatch = /named?\s+([A-Z][a-zA-Z]+(?:\s+[A-Z][a-zA-Z]+)?)/.exec(message);
  const companyMatch = /\bat\s+([A-Z][\w&.\- ]+?)(?:[.,]|$)/.exec(message);
  const name = (nameMatch && nameMatch[1].trim()) || 'New Lead';
  const company = (companyMatch && companyMatch[1].trim()) || 'Unknown Co.';
  const email = `${name.toLowerCase().replace(/\s+/g, '.')}@${slug(company)}.com`;
  return { name, email, company, status: 'New' };
}

function slug(s) {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '') || 'example';
}

app.listen(PORT, () => {
  console.log(`\n  YourApp running → http://localhost:${PORT}\n`);
});
