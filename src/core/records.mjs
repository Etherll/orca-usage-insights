// Transcript parsers for Claude Code, Codex and Pi JSONL. Pure: no Node built-in or Orca imports.
// Parsers only consume complete lines. An unterminated trailing segment is ignored and the
// caller sends it again with the next chunk, so the scanner cuts chunks at the last LF byte.

import { decodeTable, encodeTable } from './table-codec.mjs';
import { ROLE_VERSION, ROLE_MARKS, claudeRole, createRoleNotes } from './roles.mjs';
import { NameDict, tableFromRecords } from './table.mjs';
import { timestampParser } from './time.mjs';

// Line markers. providers.mjs builds LINE_MARKERS from these, so records.mjs cannot import it.
const CLAUDE_MARKER = '"usage"';
export const CLAUDE_MARKERS = [CLAUDE_MARKER];
export const CODEX_MARKERS = ['token_count', 'turn_context', 'session_meta'];
// Pi keeps the project on a first session line and writes a `usage` object on every line that spent tokens:
// assistant and tool result messages, compaction and branch summaries, and `usage` entries.
export const PI_MARKERS = ['"type":"session"', '"usage":{'];
// Antigravity transcript.jsonl writes token counts directly on PLANNER_RESPONSE and CHECKPOINT lines.
export const ANTIGRAVITY_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const ANTIGRAVITY_TRANSCRIPT_MARKERS = ['"input_tokens"', '"output_tokens"', '"cache_read_tokens"', '"cache_write_tokens"', '"cache_creation_input_tokens"'];
const TOTAL_KEYS = ['input_tokens', 'cached_input_tokens', 'output_tokens', 'reasoning_output_tokens', 'total_tokens'];
const MIN_YEAR = 2020;

export function parseClaudeTranscript(text, ctx) {
  const parser = createClaudeParser(ctx);
  parser.push(`${text}\n`);
  return parser.records();
}

export function parseCodexTranscript(text, ctx) {
  const parser = createCodexParser(ctx);
  parser.push(`${text}\n`);
  return parser.records();
}

export function parsePiTranscript(text, ctx) {
  const parser = createPiParser(ctx);
  parser.push(`${text}\n`);
  return parser.records();
}

export function parseAntigravityTranscript(text, ctx) {
  const parser = createAntigravityTranscriptParser(ctx);
  parser.push(`${text}\n`);
  return parser.records();
}

// `state` is a value returned by an earlier parser's state(). A restored parser keeps every
// record it has seen, so table() always holds the full deduped set for the file. States from older
// versions are converted when the parser is restored, so an old cache carries over unread.
// Claude and Codex states carry `roles`, what the transcript shows about manager and worker (roles.mjs).
// noteLine() takes a parsed line that holds a role mark; the caller sends those before the usage lines around them.
// state() gives JSON-safe columns; state({ binary: true }) gives typed arrays for a thread message.
export function createClaudeParser(ctx, state, { names } = {}) {
  const { sessionId = '', project = '' } = ctx ?? {};
  const host = ctx?.host ?? 'local';
  const table = restoreTable(state, names);
  const parse = timestampParser();
  const inRange = yearCheck();
  const notes = createRoleNotes(state?.roles, (session, role) => {
    for (let i = 0; i < table.length; i++) {
      if (table.names[table.sessionId[i]] !== session) continue;
      if (table.role[i] >= 0 && table.names[table.role[i]] !== 'manager') continue;
      table.role[i] = table.dict.id(role);
      table.markReplaced(i);
    }
  });
  const sessionOf = (obj) => nonEmptyString(obj?.sessionId) ?? sessionId;
  const noteLine = (obj) => notes.claudeLine(obj, sessionOf(obj));
  let rowOf = null; // key -> row, built on the first keyed record
  const add = (obj) => {
    if (obj?.type !== 'assistant') return;
    const message = obj.message;
    const usage = message?.usage;
    if (!isObject(usage) || message.model === '<synthetic>') return;
    const ms = typeof obj.timestamp === 'string' ? parse(obj.timestamp) : NaN;
    if (!inRange(ms)) return;
    const key = claudeKey(obj);
    const model = nonEmptyString(message.model) ?? 'unknown';
    const recordProject = lastSegment(obj.cwd) || project;
    const recordSession = sessionOf(obj);
    const role = claudeRole(obj, recordSession, notes);
    const cwd = rawCwd(obj.cwd);
    const cacheWrite = count(usage.cache_creation_input_tokens);
    const input = count(usage.input_tokens);
    const output = count(usage.output_tokens);
    const cacheRead = count(usage.cache_read_input_tokens);
    const cacheWrite1h = Math.min(cacheWrite, count(usage.cache_creation?.ephemeral_1h_input_tokens));
    if (key === null) {
      table.push(undefined, ms, 'claude', model, recordProject, recordSession, cwd, host, input, output, cacheRead, cacheWrite, cacheWrite1h, role);
      return;
    }
    // A message written again (Claude Code writes one line per content block) replaces its row.
    if (rowOf === null) rowOf = keyRows(table);
    const at = rowOf.get(key);
    if (at === undefined) rowOf.set(key, table.push(key, ms, 'claude', model, recordProject, recordSession, cwd, host, input, output, cacheRead, cacheWrite, cacheWrite1h, role));
    else table.replace(at, ms, 'claude', model, recordProject, recordSession, cwd, host, input, output, cacheRead, cacheWrite, cacheWrite1h, role);
  };
  return {
    push(text) {
      const lines = completeLines(text);
      noteMarked(lines, noteLine);
      for (const line of lines) {
        if (line.includes(CLAUDE_MARKER)) add(parseClaudeLine(line));
      }
    },
    pushObject: add,
    noteLine,
    table: () => table,
    records: () => table.toRecords(),
    state: ({ binary = false } = {}) => ({ roleVersion: ROLE_VERSION, roles: notes.state(), table: encodeTable(table, { binary }) }),
  };
}

export function createCodexParser(ctx, state, { names } = {}) {
  const { sessionId = '', project = '' } = ctx ?? {};
  const host = ctx?.host ?? 'local';
  let model = state?.model ?? 'codex';
  let currentProject = state?.project ?? project;
  let currentCwd = state?.cwd ?? '';
  const identity = createCodexIdentity(ctx, state);
  let metaSeen = state?.metaSeen === true;
  const table = restoreTable(state, names);
  const notes = createRoleNotes(state?.roles, () => {
    if (!table.length) return;
    table.role.fill(table.dict.id(notes.codexMark()), 0, table.length);
    for (let i = 0; i < table.length; i++) table.markReplaced(i);
  });
  const parse = timestampParser();
  const inRange = yearCheck();
  let ms = NaN;
  const timed = (ts) => {
    ms = typeof ts === 'string' ? parse(ts) : NaN;
    return inRange(ms);
  };
  const add = (obj) => {
    const payload = isObject(obj.payload) ? obj.payload : {};
    if (obj.type === 'turn_context') {
      model = nonEmptyString(payload.model) ?? model;
      identity.turnContext(payload);
    } else if (obj.type === 'session_meta') {
      identity.sessionMeta(payload);
      if (!metaSeen) notes.codexMeta(payload);
      metaSeen = true;
      currentProject = lastSegment(payload.cwd) || project;
      currentCwd = rawCwd(payload.cwd);
    } else if (obj.type === 'event_msg' && payload.type === 'token_count') {
      const event = identity.tokenCount(obj, payload, model, timed);
      if (!event) return;
      const { input, output, cacheRead, cacheWrite } = codexUsage(event.usage);
      table.push(event.key, ms, 'codex', model, currentProject, sessionId, currentCwd, host, input, output, cacheRead, cacheWrite, 0, notes.codexMark());
    }
  };
  return {
    push(text) {
      const lines = completeLines(text);
      noteMarked(lines, notes.codexLine);
      for (const line of lines) {
        if (!CODEX_MARKERS.some((marker) => line.includes(marker))) continue;
        const obj = parseJson(line);
        if (obj) add(obj);
      }
    },
    pushObject: add,
    noteLine: notes.codexLine,
    table: () => table,
    records: () => table.toRecords(),
    state: ({ binary = false } = {}) => ({ model, project: currentProject, cwd: currentCwd, ...identity.state(), roleVersion: ROLE_VERSION, roles: notes.state(), metaSeen, table: encodeTable(table, { binary }) }),
  };
}

// Pi session JSONL: a first `session` line holds the session id and cwd; a record is any later line that
// carries usage (see piUsageOf). `message.timestamp` is epoch ms, the envelope `timestamp` ISO, and either one
// sets the record.
export function createPiParser(ctx, state, { names } = {}) {
  const { sessionId = '', project = '' } = ctx ?? {};
  const host = ctx?.host ?? 'local';
  let currentSession = nonEmptyString(state?.session) ?? sessionId;
  let currentProject = state?.project ?? project;
  let currentCwd = state?.cwd ?? '';
  let lastModel = state?.model ?? 'unknown';
  const table = restoreTable(state, names);
  const parse = timestampParser();
  const inRange = yearCheck();
  let rowOf = null; // key -> row, built on the first keyed record
  const add = (obj) => {
    if (obj?.type === 'session') {
      currentSession = nonEmptyString(obj.id) ?? currentSession;
      currentProject = lastSegment(obj.cwd) || project;
      currentCwd = rawCwd(obj.cwd);
      return;
    }
    if (obj?.type === 'message' && obj.message?.role === 'assistant') lastModel = nonEmptyString(obj.message.model) ?? lastModel;
    const spent = piUsageOf(obj, lastModel);
    if (!spent) return;
    const { usage, model, at } = spent;
    const ms = typeof at === 'number' && Number.isFinite(at)
      ? at
      : typeof obj.timestamp === 'string'
        ? parse(obj.timestamp)
        : NaN;
    if (!inRange(ms)) return;
    const input = count(usage.input);
    const output = count(usage.output);
    const cacheRead = count(usage.cacheRead);
    const cacheWrite = count(usage.cacheWrite);
    // A failed or aborted request is written with all-zero usage: it spent nothing.
    if (input + output + cacheRead + cacheWrite === 0) return;
    const cacheWrite1h = Math.min(cacheWrite, count(usage.cacheWrite1h));
    const key = piKey(obj, ms);
    if (key === null) {
      table.push(undefined, ms, 'pi', model, currentProject, currentSession, currentCwd, host, input, output, cacheRead, cacheWrite, cacheWrite1h);
      return;
    }
    // A message written again (a replayed or copied line) replaces its row.
    if (rowOf === null) rowOf = keyRows(table);
    const row = rowOf.get(key);
    if (row === undefined) rowOf.set(key, table.push(key, ms, 'pi', model, currentProject, currentSession, currentCwd, host, input, output, cacheRead, cacheWrite, cacheWrite1h));
    else table.replace(row, ms, 'pi', model, currentProject, currentSession, currentCwd, host, input, output, cacheRead, cacheWrite, cacheWrite1h);
  };
  return {
    push(text) {
      for (const line of completeLines(text)) {
        if (!PI_MARKERS.some((marker) => line.includes(marker))) continue;
        const obj = parseJson(line);
        if (obj) add(obj);
      }
    },
    pushObject: add,
    table: () => table,
    records: () => table.toRecords(),
    state: ({ binary = false } = {}) => ({ session: currentSession, project: currentProject, cwd: currentCwd, model: lastModel, table: encodeTable(table, { binary }) }),
  };
}

// The tokens one Pi line spent, or null. Pi names no model for a summary (made with the session's model)
// or for a tool's own model calls, which may have used any model.
function piUsageOf(obj, lastModel) {
  if (obj?.type === 'message') {
    const message = obj.message;
    if (!isObject(message?.usage) || (message.role !== 'assistant' && message.role !== 'toolResult')) return null;
    const model = message.role === 'assistant' ? nonEmptyString(message.model) ?? 'unknown' : 'unknown';
    return { usage: message.usage, model, at: message.timestamp };
  }
  if (!isObject(obj?.usage)) return null;
  if (obj.type === 'usage') return { usage: obj.usage, model: nonEmptyString(obj.model) ?? 'unknown' };
  if (obj.type === 'compaction' || obj.type === 'branch_summary') return { usage: obj.usage, model: lastModel };
  return null;
}
// Which Codex token_count lines are usage, and their keys. The records parser and the Breakdown adapter
// share it, so both count the same events. A key identifies an event across copies of a transcript:
// Orca account homes, migrations and resumed sessions replay the same turns under a new file name or
// session id, but a turn keeps its turn_id (root_turn_id is shared by independent subagents, so it is
// not used). Logs without turn ids fall back to the session_meta id.
export function createCodexIdentity(ctx, state) {
  let session = nonEmptyString(state?.session) ?? ctx?.sessionId ?? '';
  let turn = nonEmptyString(state?.turn);
  let lastTotal = totalOf(state?.lastTotal);
  let lastScope = typeof state?.lastScope === 'string' ? state.lastScope : '';
  let lastEventId = nonEmptyString(state?.lastEventId);
  const occurrences = new Map(Array.isArray(state?.occurrences) ? state.occurrences : []);
  return {
    turnContext(payload) {
      turn = nonEmptyString(payload.turn_id);
    },
    sessionMeta(payload) {
      const next = nonEmptyString(payload.id) ?? session;
      if (next !== session) turn = null;
      session = next;
    },
    // { key, usage } for a usage event; null for a repeat, no usage or a timestamp `timed` rejects.
    tokenCount(obj, payload, model, timed) {
      const info = isObject(payload.info) ? payload.info : {};
      const total = totalOf(info.total_token_usage);
      const eventId = nonEmptyString(obj.id) ?? nonEmptyString(payload.id);
      // Codex repeats a token_count whose running total has not moved, also after midnight or a model
      // switch. A repeat adds no usage, unless a new explicit event id says it is a separate event.
      if (total) {
        if (lastTotal && lastScope === session && sameTotal(lastTotal, total) && (!eventId || eventId === lastEventId)) return null;
        lastTotal = total;
        lastScope = session;
        lastEventId = eventId;
      }
      const usage = info.last_token_usage;
      if (!isObject(usage) || !timed(obj.timestamp)) return null;
      const id = [turn ? 't' : 's', turn ?? session, model, obj.timestamp, totalKey(total), totalKey(totalOf(usage))];
      if (eventId) return { key: JSON.stringify(['codex', ...id, eventId]), usage };
      if (total) return { key: JSON.stringify(['codex', ...id]), usage };
      // No running total and no event id: equal events in one millisecond may both be real. Their
      // occurrence number is the same in an exact copy of the file, so copies still dedupe.
      const at = JSON.stringify(id);
      const occurrence = occurrences.get(at) ?? 0;
      occurrences.set(at, occurrence + 1);
      return { key: JSON.stringify(['codex', ...id, occurrence]), usage };
    },
    state: () => ({ lastTotal, session, turn, lastScope, lastEventId, occurrences: [...occurrences] }),
  };
}

export function createAntigravityParser(ctx, state, { names } = {}) {
  const { sessionId = '', project = '' } = ctx ?? {};
  const host = ctx?.host ?? 'local';
  const table = restoreTable(state, names);
  const inRange = yearCheck();
  let rowOf = null;
  const add = (obj) => {
    if (obj?.type !== 'antigravity_usage') return;
    const ms = typeof obj.ms === 'number' && Number.isFinite(obj.ms) ? obj.ms : NaN;
    if (!inRange(ms)) return;
    const input = count(obj.input);
    const output = count(obj.output);
    const cacheRead = count(obj.cacheRead);
    const cacheWrite = count(obj.cacheWrite);
    if (input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0) return;
    const model = nonEmptyString(obj.model) ?? 'unknown';
    const cwd = rawCwd(obj.cwd);
    const recordProject = lastSegment(cwd) || project;
    const recordSession = nonEmptyString(obj.sessionId) ?? sessionId;
    const key = nonEmptyString(obj.key) ?? null;
    if (key === null) {
      table.push(undefined, ms, 'antigravity', model, recordProject, recordSession, cwd, host, input, output, cacheRead, cacheWrite, 0);
      return;
    }
    if (rowOf === null) rowOf = keyRows(table);
    const at = rowOf.get(key);
    if (at === undefined) rowOf.set(key, table.push(key, ms, 'antigravity', model, recordProject, recordSession, cwd, host, input, output, cacheRead, cacheWrite, 0));
    else table.replace(at, ms, 'antigravity', model, recordProject, recordSession, cwd, host, input, output, cacheRead, cacheWrite, 0);
  };
  return {
    push(text) {
      for (const line of completeLines(text)) {
        const obj = parseJson(line);
        if (obj) add(obj);
      }
    },
    pushObject: add,
    table: () => table,
    records: () => table.toRecords(),
    state: ({ binary = false } = {}) => ({ table: encodeTable(table, { binary }) }),
  };
}

// Local Antigravity transcript JSONL (`brain/<id>/.system_generated/logs/transcript.jsonl`).
// Each model turn or checkpoint carries `step_index`, `created_at`, optional `model`, and token counts.
// Keyed by `(sessionId, step_index)` so replayed or updated steps replace in place and never double-count.
export function createAntigravityTranscriptParser(ctx, state, { names } = {}) {
  const { sessionId = '', project = '', cwd: defaultCwd = '' } = ctx ?? {};
  const host = ctx?.host ?? 'local';
  const table = restoreTable(state, names);
  const parse = timestampParser();
  const inRange = yearCheck();
  const running = new Set(Array.isArray(state?.running) ? state.running : []);
  let rowOf = null;
  const add = (obj) => {
    if (!isObject(obj)) return;
    const input = nonNegCount(obj.input_tokens);
    const output = nonNegCount(obj.output_tokens);
    const cacheRead = nonNegCount(obj.cache_read_tokens);
    const cacheWrite = nonNegCount(obj.cache_write_tokens ?? obj.cache_creation_input_tokens);
    if (input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0) return;
    const rawTs = typeof obj.created_at === 'string' ? obj.created_at : typeof obj.timestamp === 'string' ? obj.timestamp : null;
    const ms = rawTs ? parse(rawTs) : NaN;
    if (!inRange(ms)) return;
    const model = nonEmptyString(obj.model) ?? 'unknown';
    const cwd = rawCwd(obj.cwd) || rawCwd(defaultCwd);
    const recordProject = lastSegment(cwd) || project;
    const explicit = nonEmptyString(obj.session_id) ?? nonEmptyString(obj.sessionId) ?? nonEmptyString(obj.cascade_id);
    const rawSession = explicit ?? sessionId;
    const recordSession = ANTIGRAVITY_UUID.test(rawSession) ? rawSession.toLowerCase() : rawSession;
    const identity = explicit ? recordSession : ctx?.fileKey ?? recordSession;
    const step = Number.isInteger(obj.step_index) && obj.step_index >= 0 ? obj.step_index : null;
    const key = step === null ? null : identity ? `antigravity-step:${identity}:${step}` : `antigravity-step::${step}:${ms}`;
    if (key === null) {
      table.push(undefined, ms, 'antigravity', model, recordProject, recordSession, cwd, host, input, output, cacheRead, cacheWrite, 0);
      return;
    }
    if (rowOf === null) rowOf = keyRows(table);
    const at = rowOf.get(key);
    if (obj.status === 'RUNNING') {
      if (at !== undefined && !running.has(key)) return;
      running.add(key);
    } else running.delete(key);
    if (at === undefined) rowOf.set(key, table.push(key, ms, 'antigravity', model, recordProject, recordSession, cwd, host, input, output, cacheRead, cacheWrite, 0));
    else table.replace(at, ms, 'antigravity', model, recordProject, recordSession, cwd, host, input, output, cacheRead, cacheWrite, 0);
  };
  return {
    push(text) {
      for (const line of completeLines(text)) {
        if (!ANTIGRAVITY_TRANSCRIPT_MARKERS.some((marker) => line.includes(marker))) continue;
        const obj = parseJson(line);
        if (obj) add(obj);
      }
    },
    pushObject: add,
    table: () => table,
    records: () => table.toRecords(),
    running,
    state: ({ binary = false } = {}) => ({ running: [...running], table: encodeTable(table, { binary }) }),
  };
}

function restoreTable(state, names = new NameDict()) {
  if (state?.table) return decodeTable(state.table, names);
  const table = tableFromRecords(state?.packed ? unpackRecords(state.packed) : Array.isArray(state?.records) ? state.records : [], names);
  table.frozen = false;
  return table;
}

function keyRows(table) {
  const rows = new Map();
  for (let i = 0; i < table.length; i++) if (table.keys[i] !== undefined) rows.set(table.keys[i], i);
  return rows;
}

// Years before MIN_YEAR or past next year are bad data. The upper bound follows the clock (rechecked hourly).
function yearCheck() {
  const floor = Date.UTC(MIN_YEAR, 0, 1);
  let ceiling = -Infinity;
  let recheckAt = -Infinity;
  return (ms) => {
    if (Number.isNaN(ms)) return false;
    const now = Date.now();
    if (now >= recheckAt) {
      ceiling = Date.UTC(new Date(now).getUTCFullYear() + 2, 0, 1);
      recheckAt = now + 3_600_000;
    }
    return ms >= floor && ms < ceiling;
  };
}

const RECORD_FIELDS = ['key', 'provider', 'ts', 'model', 'project', 'sessionId', 'input', 'output', 'cacheRead', 'cacheWrite', 'cacheWrite1h', 'cwd', 'host'];
const STRING_FIELD = RECORD_FIELDS.map((field) => !['input', 'output', 'cacheRead', 'cacheWrite', 'cacheWrite1h'].includes(field));
const WIDTH = RECORD_FIELDS.length;

// Older caches' records: { s: [strings], r: [WIDTH numbers per record] }, a string field its index in s or -1.
export function unpackRecords(packed) {
  const strings = Array.isArray(packed?.s) ? packed.s : [];
  const rows = Array.isArray(packed?.r) ? packed.r : [];
  const out = [];
  for (let at = 0; at + WIDTH <= rows.length; at += WIDTH) {
    const record = {};
    for (let f = 0; f < WIDTH; f++) {
      const value = rows[at + f];
      if (!STRING_FIELD[f]) record[RECORD_FIELDS[f]] = value;
      else if (value >= 0 && value < strings.length) record[RECORD_FIELDS[f]] = strings[value];
    }
    out.push(record);
  }
  return out;
}

// Message id + request id, null without a message id, so a message copied into a resumed session counts once.
export function claudeKey(obj) {
  const id = nonEmptyString(obj?.message?.id);
  if (!id) return null;
  return `${id}:${nonEmptyString(obj.requestId) ?? ''}`;
}

// Forked and copied sessions keep an entry's id and time, so a copy counts once. The id alone is 8 hex
// characters, unique only within its session, so two sessions can share one. Null without an id.
export function piKey(obj, ms) {
  const id = nonEmptyString(obj?.id);
  return id === null ? null : `pi:${id}:${ms}`;
}

// cacheWrite1h is the part of cacheWrite with the 1-hour TTL; 0 when usage has no cache_creation split.
export function claudeUsage(usage) {
  const cacheWrite = count(usage.cache_creation_input_tokens);
  return {
    input: count(usage.input_tokens),
    output: count(usage.output_tokens),
    cacheRead: count(usage.cache_read_input_tokens),
    cacheWrite,
    cacheWrite1h: Math.min(cacheWrite, count(usage.cache_creation?.ephemeral_1h_input_tokens)),
  };
}

// Codex counts cached input inside input_tokens, so input is the uncached part. No 1-hour write split.
export function codexUsage(last) {
  const cacheRead = count(last.cached_input_tokens);
  return {
    input: Math.max(0, count(last.input_tokens) - cacheRead),
    output: count(last.output_tokens),
    cacheRead,
    cacheWrite: count(last.cache_write_input_tokens),
    cacheWrite1h: 0,
  };
}

// Assistant lines are mostly message.content (text, thinking, tool calls), which no field we
// keep comes from. Claude Code writes message keys in a fixed order: model, id, type, role,
// content, ..., stop_reason, ..., usage. So the line is parsed with content emptied out:
// everything from the first `"content":[` to the `"stop_reason":` just before the last
// `"usage":{`. Any line that doesn't fit that shape, or doesn't parse after the cut, falls back
// to parsing the whole line, so the result is always the same as a full JSON.parse.
export const SLIM_MIN = 1024;
function parseClaudeLine(line) {
  if (line.length >= SLIM_MIN) {
    const content = line.indexOf('"content":[');
    const usage = line.lastIndexOf('"usage":{');
    const stop = usage > 0 ? line.lastIndexOf('"stop_reason":', usage) : -1;
    if (content > 0 && stop > content) {
      const slim = parseJson(`${line.slice(0, content)}"content":[],${line.slice(stop)}`);
      if (isObject(slim?.message) && isObject(slim.message.usage)) return slim;
    }
  }
  return parseJson(line);
}

// Normalized running total from payload.info.total_token_usage, or null when there is none.
function totalOf(value) {
  if (!isObject(value) || !TOTAL_KEYS.some((key) => typeof value[key] === 'number')) return null;
  return Object.fromEntries(TOTAL_KEYS.map((key) => [key, count(value[key])]));
}

function totalKey(total) {
  return total ? TOTAL_KEYS.map((key) => total[key]).join(',') : '';
}

function sameTotal(a, b) {
  return TOTAL_KEYS.every((key) => a[key] === b[key]);
}

function noteMarked(lines, noteLine) {
  for (const line of lines) if (ROLE_MARKS.some((mark) => line.includes(mark))) noteLine(parseJson(line));
}

function completeLines(text) {
  const lines = String(text).split(/\r?\n/);
  lines.pop();
  return lines;
}

export function parseJson(line) {
  try {
    const value = JSON.parse(line);
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function count(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function nonNegCount(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

// The cwd exactly as the transcript wrote it, or '' when there is none.
function rawCwd(value) {
  return typeof value === 'string' ? value : '';
}

// Last path segment. Splits on both separators so a Windows cwd parses on any OS.
function lastSegment(path) {
  if (typeof path !== 'string') return '';
  const parts = path.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? '';
}
