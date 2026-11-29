const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

function normalizeSessionKey(rawKey) {
  if (typeof rawKey !== 'string') return '';
  const trimmed = rawKey.trim();
  if (!trimmed) return '';
  const base = path.posix.basename(trimmed.replace(/\\/g, '/'));
  if (!base || base === '.' || base === '..') return '';
  return base;
}

function normalizeEvaluationEntry(entry) {
  if (!entry || typeof entry !== 'object') {
    throw new Error('Provide a valid AI evaluation payload to save.');
  }
  const sessionKey = normalizeSessionKey(entry.sessionKey || entry.sessionName);
  if (!sessionKey) throw new Error('Select a valid single session before saving its evaluation.');

  const model = typeof entry.model === 'string' ? entry.model.trim() : '';
  if (!model) throw new Error('AI model information is required to save the evaluation.');

  const responseText = typeof entry.responseText === 'string' ? entry.responseText.trim() : '';
  if (!responseText) throw new Error('Run an AI evaluation before saving.');

  const sessionName = typeof entry.sessionName === 'string' && entry.sessionName.trim()
    ? entry.sessionName.trim()
    : sessionKey;
  const provider = typeof entry.provider === 'string' && entry.provider.trim()
    ? entry.provider.trim()
    : 'unknown';
  const providerLabel = typeof entry.providerLabel === 'string'
    ? entry.providerLabel.trim()
    : '';
  const elapsedMs = Number.isFinite(Number(entry.elapsedMs)) && Number(entry.elapsedMs) >= 0
    ? Math.round(Number(entry.elapsedMs))
    : 0;
  const savedAtMs = Number.isFinite(Number(entry.savedAtMs)) && Number(entry.savedAtMs) > 0
    ? Math.round(Number(entry.savedAtMs))
    : Date.now();

  return {
    sessionKey,
    sessionName,
    provider,
    providerLabel,
    model,
    elapsedMs,
    responseText,
    savedAtMs
  };
}

function rowToRecord(row) {
  if (!row) return null;
  return {
    sessionKey: row.session_key,
    sessionName: row.session_name,
    provider: row.provider,
    providerLabel: row.provider_label,
    model: row.model,
    elapsedMs: row.elapsed_ms,
    responseText: row.response_text,
    savedAtMs: row.saved_at_ms
  };
}

function createSqliteEvaluationStore({ dbPath } = {}) {
  if (typeof dbPath !== 'string' || !dbPath.trim()) {
    throw new Error('A SQLite database path is required.');
  }
  let db = null;
  let stmtUpsert = null;
  let stmtSelect = null;
  let stmtDelete = null;

  function ensureDb() {
    if (db) return db;
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE IF NOT EXISTS ai_evaluations (
        session_key TEXT PRIMARY KEY,
        session_name TEXT NOT NULL,
        provider TEXT NOT NULL,
        provider_label TEXT NOT NULL DEFAULT '',
        model TEXT NOT NULL,
        elapsed_ms INTEGER NOT NULL DEFAULT 0,
        response_text TEXT NOT NULL,
        saved_at_ms INTEGER NOT NULL
      );
    `);
    stmtUpsert = db.prepare(`
      INSERT INTO ai_evaluations (
        session_key, session_name, provider, provider_label, model, elapsed_ms, response_text, saved_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_key) DO UPDATE SET
        session_name = excluded.session_name,
        provider = excluded.provider,
        provider_label = excluded.provider_label,
        model = excluded.model,
        elapsed_ms = excluded.elapsed_ms,
        response_text = excluded.response_text,
        saved_at_ms = excluded.saved_at_ms
    `);
    stmtSelect = db.prepare(`
      SELECT session_key, session_name, provider, provider_label, model, elapsed_ms, response_text, saved_at_ms
      FROM ai_evaluations
      WHERE session_key = ?
    `);
    stmtDelete = db.prepare(`
      DELETE FROM ai_evaluations
      WHERE session_key = ?
    `);
    return db;
  }

  function saveEvaluation(entry) {
    ensureDb();
    const record = normalizeEvaluationEntry(entry);
    stmtUpsert.run(
      record.sessionKey,
      record.sessionName,
      record.provider,
      record.providerLabel,
      record.model,
      record.elapsedMs,
      record.responseText,
      record.savedAtMs
    );
    return { ...record };
  }

  function getEvaluation(rawKey) {
    const key = normalizeSessionKey(rawKey);
    if (!key) return null;
    ensureDb();
    return rowToRecord(stmtSelect.get(key));
  }

  function deleteEvaluation(rawKey) {
    const key = normalizeSessionKey(rawKey);
    if (!key) return { deleted: false, sessionKey: '' };
    ensureDb();
    const info = stmtDelete.run(key);
    return { deleted: info.changes > 0, sessionKey: key };
  }

  function close() {
    if (!db) return;
    db.close();
    db = null;
    stmtUpsert = null;
    stmtSelect = null;
    stmtDelete = null;
  }

  return { saveEvaluation, getEvaluation, deleteEvaluation, close };
}

function createMemoryEvaluationStore(initialEntries = []) {
  const records = new Map();
  for (const item of initialEntries) {
    const normalized = normalizeEvaluationEntry(item);
    records.set(normalized.sessionKey, normalized);
  }
  return {
    saveEvaluation(entry) {
      const normalized = normalizeEvaluationEntry(entry);
      records.set(normalized.sessionKey, { ...normalized });
      return { ...normalized };
    },
    getEvaluation(rawKey) {
      const key = normalizeSessionKey(rawKey);
      if (!key) return null;
      const found = records.get(key);
      return found ? { ...found } : null;
    },
    deleteEvaluation(rawKey) {
      const key = normalizeSessionKey(rawKey);
      if (!key) return { deleted: false, sessionKey: '' };
      return { deleted: records.delete(key), sessionKey: key };
    },
    close() {
      records.clear();
    }
  };
}

function registerAiEvaluationStore(ipcMain, { store = null, dbPath = '' } = {}) {
  const activeStore = store || createSqliteEvaluationStore({ dbPath });
  ipcMain.handle('ai-save-evaluation', async (_, payload) => activeStore.saveEvaluation(payload));
  ipcMain.handle('ai-get-evaluation', async (_, sessionKey) => activeStore.getEvaluation(sessionKey));
  ipcMain.handle('ai-delete-evaluation', async (_, sessionKey) => activeStore.deleteEvaluation(sessionKey));
  return activeStore;
}

module.exports = {
  normalizeSessionKey,
  normalizeEvaluationEntry,
  createSqliteEvaluationStore,
  createMemoryEvaluationStore,
  registerAiEvaluationStore
};
