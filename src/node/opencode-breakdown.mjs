// OpenCode's SQLite database to Breakdown digests. Reads the database read-only (never writes it),
// mirrors the token rows the usage source counts, and keeps only token counts, paths and command
// families in the resulting digests: no message text, tool output, command arguments or file bodies.
// `node:sqlite` is loaded lazily, so an older Node keeps the rest of the plugin working.
import fsp from 'node:fs/promises';
import { buildOpencodeEvents } from '../core/breakdown/opencode-events.mjs';
import { createFold } from '../core/breakdown/fold.mjs';
import { modelKey, opencodeKey } from './opencode-db.mjs';

const MIN_YEAR = 2020;
const HANDLED_MESSAGES = new Set(['user', 'system', 'synthetic', 'compaction', 'assistant']);
const ZERO = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 };

// `key` defaults to the database stat key (database + WAL), like the usage source.
export async function readOpencodeBreakdown({ fs = fsp, path, key = null, home = '' } = {}) {
  key ??= await opencodeKey({ fs, path });
  if (key === null) return { status: 'missing', key };
  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import('node:sqlite'));
  } catch {
    return { status: 'unsupported', key, error: 'node:sqlite is not available (Node 22.5 or newer is needed)' };
  }
  let db;
  try {
    const st = await fs.stat(path);
    if (st.size === 0) return { status: 'ok', key, digests: [] };
    db = new DatabaseSync(path, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 2000');
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name));
    const digests = tables.has('session_v2') && tables.has('session_message')
      ? readV2Digests(db, tables, home)
      : tables.has('session') && tables.has('message')
        ? readV1Digests(db, tables, home)
        : [];
    return { status: 'ok', key, digests };
  } catch (error) {
    return { status: 'error', key, error: String(error?.message ?? error) };
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

function readV2Digests(db, tables, home) {
  const sessionCols = columnsOf(db, 'session_v2');
  const select = [
    'id',
    sessionCols.has('directory') ? 'directory' : "'' AS directory",
    sessionCols.has('fork_session_id') ? 'fork_session_id AS forkSessionId' : 'NULL AS forkSessionId',
    sessionCols.has('time_created') ? 'time_created AS timeCreated' : '-1 AS timeCreated',
  ].join(', ');
  const sessions = db.prepare(`SELECT ${select} FROM session_v2`).all();

  const messageCols = columnsOf(db, 'session_message');
  const order = ['session_id', ...(messageCols.has('seq') ? ['seq'] : []), ...(messageCols.has('time_created') ? ['time_created'] : []), ...(messageCols.has('id') ? ['id'] : []), 'rowid'].join(', ');
  const rows = db.prepare(`SELECT id, session_id AS sessionId, type, time_created AS ms, data FROM session_message ORDER BY ${order}`).all();
  const bySession = new Map();
  for (const row of rows) {
    if (!HANDLED_MESSAGES.has(row.type)) continue;
    let list = bySession.get(row.sessionId);
    if (list === undefined) bySession.set(row.sessionId, (list = []));
    list.push(row);
  }

  const partsByMessage = new Map();
  if (tables.has('session_part')) {
    const cols = columnsOf(db, 'session_part');
    const callExpr = cols.has('call_id') ? 'call_id AS callId' : 'NULL AS callId';
    const typeExpr = cols.has('type') ? 'type AS partType' : 'NULL AS partType';
    const order = cols.has('ordinal') ? 'message_id, ordinal' : 'message_id, rowid';
    const partRows = db.prepare(`SELECT message_id AS messageId, ${callExpr}, ${typeExpr}, data FROM session_part ORDER BY ${order}`).all();
    for (const part of partRows) {
      let list = partsByMessage.get(part.messageId);
      if (list === undefined) partsByMessage.set(part.messageId, (list = []));
      list.push(part);
    }
  }

  const digests = [];
  for (const session of sessions) {
    const rawMessages = bySession.get(session.id) ?? [];
    if (rawMessages.length === 0) continue;
    const messages = [];
    for (const row of rawMessages) {
      if (session.forkSessionId && Number.isFinite(session.timeCreated) && row.ms < session.timeCreated) continue;
      const data = parseJson(row.data);
      if (!data) continue;
      const ts = firstFinite(data.time?.created, row.ms);
      if (row.type === 'user') {
        messages.push({ kind: 'user', text: typeof data.text === 'string' ? data.text : '', ts });
      } else if (row.type === 'system' || row.type === 'synthetic') {
        messages.push({ kind: row.type, text: typeof data.text === 'string' ? data.text : '', ts });
      } else if (row.type === 'compaction') {
        messages.push({ kind: 'compaction', summary: typeof data.summary === 'string' ? data.summary : '', ts });
      } else if (row.type === 'assistant') {
        const usage = usageOf(data.tokens);
        if (!usage || !plausible(row.ms)) continue;
        const rawParts = partsByMessage.get(row.id);
        const content = rawParts?.length
          ? rawParts.map((part) => normalizeToolAwarePart(parseJson(part.data), part)).filter(Boolean)
          : (Array.isArray(data.content) ? data.content.filter(isObject).map((part) => normalizeToolAwarePart(part, null)).filter(Boolean) : []);
        messages.push({
          kind: 'assistant',
          id: row.id,
          key: `opencode:${row.id}`,
          ts: row.ms,
          model: modelKey(data.model?.providerID, data.model?.id),
          usage,
          parts: content,
        });
      }
    }
    const entry = digestSession(session, messages, home);
    if (entry) digests.push(entry);
  }
  return digests;
}

function readV1Digests(db, tables, home) {
  const sessionCols = columnsOf(db, 'session');
  const sessions = db.prepare(`SELECT id, ${sessionCols.has('directory') ? 'directory' : "'' AS directory"} AS directory FROM session`).all();
  const messages = db.prepare('SELECT id, session_id AS sessionId, time_created AS ms, data FROM message ORDER BY session_id, time_created, rowid').all();
  const bySession = new Map();
  for (const row of messages) {
    let list = bySession.get(row.sessionId);
    if (list === undefined) bySession.set(row.sessionId, (list = []));
    list.push(row);
  }
  const partsByMessage = new Map();
  if (tables.has('part')) {
    const cols = columnsOf(db, 'part');
    const order = [
      'message_id',
      cols.has('time_created') ? 'time_created' : null,
      cols.has('id') ? 'id' : 'rowid',
    ].filter(Boolean).join(', ');
    for (const part of db.prepare(`SELECT message_id AS messageId, data FROM part ORDER BY ${order}`).all()) {
      let list = partsByMessage.get(part.messageId);
      if (list === undefined) partsByMessage.set(part.messageId, (list = []));
      list.push(part.data);
    }
  }

  const digests = [];
  for (const session of sessions) {
    const rows = bySession.get(session.id) ?? [];
    if (rows.length === 0) continue;
    const parsedRows = rows.map((row) => ({ ...row, data: parseJson(row.data) })).filter((row) => isObject(row.data));
    const firstAssistant = parsedRows.find((row) => row.data.role === 'assistant' && nonBlank(row.data.path?.cwd));
    const fallbackCwd = firstAssistant?.data.path?.cwd ?? session.directory ?? '';
    const initialCwd = nonBlank(fallbackCwd) ?? '';
    const messages = [];
    for (const row of parsedRows) {
      const data = row.data;
      if (data.role === 'user') {
        const parts = legacyParts(partsByMessage.get(row.id), row.id);
        const text = parts.filter((part) => part.type === 'text').map((part) => part.text).join('');
        if (text !== '') messages.push({ kind: 'user', text, ts: row.ms });
      } else if (data.role === 'assistant') {
        const usage = usageOf(data.tokens);
        if (!usage || !plausible(row.ms)) continue;
        const cwd = nonBlank(data.path?.cwd) ?? nonBlank(session.directory) ?? '';
        messages.push({
          kind: 'assistant',
          id: row.id,
          key: `opencode:${row.id}`,
          ts: row.ms,
          model: modelKey(data.providerID, data.modelID),
          usage,
          ...(cwd && cwd !== initialCwd ? { cwd } : {}),
          parts: legacyParts(partsByMessage.get(row.id), row.id),
        });
      }
    }
    const entry = digestSession({ id: session.id, directory: initialCwd }, messages, home);
    if (entry) digests.push(entry);
  }
  return digests;
}

function digestSession(session, messages, home) {
  if (messages.length === 0) return null;
  const events = buildOpencodeEvents({ id: session.id, cwd: session.directory || '' }, messages, { home });
  const fold = createFold({ harness: 'opencode', host: 'local' });
  for (const event of events) fold.add(event);
  const digest = fold.digest();
  if (digest.requests === 0 && digest.rows.length === 0) return null;
  digest.db = true;
  return { sessionId: digest.sessionId ?? session.id, cwd: digest.cwd ?? session.directory ?? '', digest };
}

function legacyParts(rawParts, messageId) {
  if (!rawParts?.length) return [];
  return rawParts.map((raw) => normalizeToolAwarePart(parseJson(raw), null, messageId)).filter(Boolean);
}

function normalizeToolAwarePart(data, row, messageId = null) {
  if (!isObject(data)) return null;
  const type = data.type ?? row?.partType;
  if (type === 'text' || type === 'reasoning') {
    return { type, text: typeof data.text === 'string' ? data.text : '' };
  }
  if (type !== 'tool') return null;
  const state = isObject(data.state) ? data.state : {};
  const content = state.content;
  const output = state.output;
  const error = state.error;
  const hasResult = content !== undefined && content !== null
    || output !== undefined && output !== null
    || error !== undefined && error !== null;
  return {
    type: 'tool',
    id: nonBlank(data.id) ?? nonBlank(data.callID) ?? nonBlank(row?.callId) ?? '',
    name: typeof data.name === 'string' ? data.name : typeof data.tool === 'string' ? data.tool : '',
    input: state.input ?? data.input,
    content,
    output,
    error,
    hasResult,
  };
}

// Matches opencode-db's row filter: all token fields null means the message is not a usage row.
function usageOf(tokens) {
  if (!isObject(tokens)) return null;
  const cache = isObject(tokens.cache) ? tokens.cache : {};
  const values = [tokens.input, tokens.output, tokens.reasoning, cache.read, cache.write];
  if (values.every((value) => value === undefined || value === null)) return null;
  const count = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
  return {
    ...ZERO,
    input: count(tokens.input),
    output: count(tokens.output) + count(tokens.reasoning),
    cacheRead: count(cache.read),
    cacheWrite: count(cache.write),
  };
}

function columnsOf(db, table) {
  return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name));
}

function firstFinite(...values) {
  for (const value of values) if (typeof value === 'number' && Number.isFinite(value)) return value;
  return null;
}

function plausible(ms) {
  const floor = Date.UTC(MIN_YEAR, 0, 1);
  const ceiling = Date.UTC(new Date().getUTCFullYear() + 2, 0, 1);
  return Number.isFinite(ms) && ms >= floor && ms < ceiling;
}

function parseJson(text) {
  if (typeof text !== 'string') return null;
  try {
    const value = JSON.parse(text);
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonBlank(value) {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}
