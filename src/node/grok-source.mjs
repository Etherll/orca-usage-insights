// Grok CLI as a source of usage records next to the transcript roots.
// Grok keeps each session under `~/.grok/sessions/<encoded-cwd>/<session-id>/`: `summary.json`
// records the session id, project folder, model and timestamps; `usage.json` records the real
// per-turn token totals, with per-model `modelUsage` when a turn used more than one model.
// Only those two JSON files are read: never auth.json, chat history or message text.
// `GROK_HOME` overrides `~/.grok` like the CLI does.
import fsp from 'node:fs/promises';
import os from 'node:os';
import { decodeTable, encodeTable } from '../core/table-codec.mjs';
import { NameDict, RecordTable } from '../core/table.mjs';
import { timestampParser } from '../core/time.mjs';
import { homeDir, isTurnedOff, pathFor } from './paths.mjs';

const CACHE_VERSION = 1;
const MIN_YEAR = 2020;

// `{ dir, source, sessions, missing, unreadable }`: the sessions folder and every session folder
// inside a worktree group folder. `GROK_HOME` overrides the `~/.grok` base.
export async function findGrokSessions({ fs, platform = process.platform, env = process.env, home = os.homedir() } = {}) {
  const p = pathFor(platform);
  const baseHome = homeDir({ platform, env, home });
  const override = nonEmpty(env.GROK_HOME);
  const base = override
    ? override.replace(/^~(?=$|[\\/])/, () => baseHome)
    : p.join(baseHome, '.grok');
  const source = override ? 'environment' : 'default';
  const dir = p.join(base, 'sessions');
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { dir, source, sessions: [], missing: true, unreadable: 0 };
    throw error;
  }
  const sessions = [];
  let unreadable = 0;
  const groups = entries
    .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));
  for (const group of groups) {
    const groupDir = p.join(dir, group);
    let children;
    try {
      children = await fs.readdir(groupDir, { withFileTypes: true });
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') continue;
      unreadable++;
      continue;
    }
    for (const entry of children.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      sessions.push({ dir: p.join(groupDir, entry.name), group, name: entry.name, source });
    }
  }
  return { dir, source, sessions, missing: false, unreadable };
}

// Stat key for a session: usage.json is required, summary.json is optional but part of the key
// so a changed cwd, id or model re-reads the small session. Null when usage.json is missing.
export async function grokKey({ fs, dir, platform = process.platform }) {
  const p = pathFor(platform);
  return grokKeyFor({ fs, p, dir });
}

async function grokKeyFor({ fs, p, dir }) {
  let usage;
  try {
    const st = await fs.stat(p.join(dir, 'usage.json'));
    usage = `${st.mtimeMs}:${st.size}`;
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null;
    throw error;
  }
  let summary = '';
  try {
    const st = await fs.stat(p.join(dir, 'summary.json'));
    summary = `${st.mtimeMs}:${st.size}`;
  } catch (error) {
    if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
  }
  return `u:${usage}|s:${summary}`;
}

// Reads one session's usage.json and summary.json into a RecordTable. `prior` is not needed because
// Grok rewrites usage.json as a whole; its stat key makes unchanged sessions free across restarts.
export async function readGrokSession({ fs, platform = process.platform, dir, key, names, summaryHint = null, host = 'local' } = {}) {
  const p = pathFor(platform);
  const usagePath = p.join(dir, 'usage.json');
  const summaryPath = p.join(dir, 'summary.json');
  key ??= await grokKeyFor({ fs, p, dir });
  if (key === null) return { status: 'missing', key };

  let usageText;
  try {
    usageText = await fs.readFile(usagePath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { status: 'missing', key };
    return { status: 'error', key, error: String(error?.message ?? error) };
  }
  let usage;
  try {
    usage = JSON.parse(usageText);
  } catch {
    return { status: 'error', key, error: 'invalid usage.json' };
  }
  if (!isObject(usage)) return { status: 'error', key, error: 'usage.json is not an object' };

  let summary = null;
  try {
    const parsed = JSON.parse(await fs.readFile(summaryPath, 'utf8'));
    if (isObject(parsed)) summary = parsed;
  } catch {
    // summary.json is optional metadata; usage.json still has the real token counts.
  }

  let fallbackMs = NaN;
  try {
    fallbackMs = (await fs.stat(usagePath)).mtimeMs;
  } catch {}

  const table = new RecordTable(0, names ?? new NameDict());
  parseGrokUsage(table, {
    usage,
    summary,
    sessionId: summaryHint?.name ?? p.basename(dir),
    group: summaryHint?.group ?? p.basename(p.dirname(dir)),
    host,
    fallbackMs,
  });
  return { status: 'ok', key, table };
}

// Turns persisted usage into records. Token fields follow Grok's policy: inputTokens is uncached
// input, cachedReadTokens is cache hits, cacheCreationTokens is cache writes, and outputTokens
// already includes reasoning tokens (`totalTokens` does not add reasoning a second time).
export function parseGrokUsage(table, { usage, summary = null, sessionId = '', group = '', host = 'local', fallbackMs = NaN } = {}) {
  if (!isObject(usage)) return table;
  const parse = timestampParser();
  const info = isObject(summary?.info) ? summary.info : {};
  const sid = nonEmptyString(info.id) ?? nonEmptyString(usage.sessionId) ?? nonEmptyString(sessionId) ?? 'unknown';
  const cwd = typeof info.cwd === 'string' ? info.cwd : decodeGroup(group);
  const project = lastSegment(cwd);
  const fallbackModel = nonEmptyString(summary?.current_model_id) ?? nonEmptyString(usage.currentModelId) ?? 'unknown';
  const sessionUsage = isObject(usage.session) ? usage.session : isObject(usage.sessionUsageSummary) ? usage.sessionUsageSummary : null;
  const sessionTime = firstPlausible(parse, [summary?.updated_at, usage.updatedAt, summary?.last_active_at, summary?.created_at], fallbackMs);

  const rows = new Map();
  const add = (key, ms, model, tokens) => {
    const input = count(tokens.inputTokens ?? tokens.input_tokens);
    const output = count(tokens.outputTokens ?? tokens.output_tokens);
    const cacheRead = count(tokens.cachedReadTokens ?? tokens.cacheReadTokens ?? tokens.cacheReadInputTokens ?? tokens.cache_read_input_tokens);
    const cacheWrite = count(tokens.cacheCreationTokens ?? tokens.cacheWriteTokens ?? tokens.cachedWriteTokens ?? tokens.cacheWriteInputTokens ?? tokens.cache_creation_input_tokens);
    if (input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0) return false;
    const args = [
      key,
      ms,
      'grok',
      nonEmptyString(model) ?? 'unknown',
      project,
      sid,
      cwd,
      host,
      input,
      output,
      cacheRead,
      cacheWrite,
      0,
    ];
    const at = rows.get(key);
    if (at === undefined) rows.set(key, table.push(...args));
    else table.replace(at, ...args.slice(1));
    return true;
  };

  let added = 0;
  const turns = Array.isArray(usage.turns) ? usage.turns.filter(isObject) : [];
  for (let index = 0; index < turns.length; index++) {
    const raw = turns[index];
    // The real file flattens usage onto the turn; accept a nested `usage` object too.
    const nested = isObject(raw.usage) && !isObject(raw.modelUsage) && !hasTurnTokens(raw) ? raw.usage : null;
    const turn = nested === null ? raw : { ...nested, ...raw, ...(isObject(nested.modelUsage) ? { modelUsage: nested.modelUsage } : {}) };
    const ms = firstPlausible(parse, [raw.endedAt, raw.ended_at, raw.timestamp, turn.endedAt], sessionTime);
    if (!Number.isFinite(ms)) continue;
    const turnNumber = Number.isFinite(turn.turnNumber) ? String(turn.turnNumber) : Number.isFinite(turn.turn_number) ? String(turn.turn_number) : String(index + 1);
    const turnId = nonEmptyString(turn.turnId) ?? nonEmptyString(turn.turn_id) ?? `${sid}:${turnNumber}`;
    const turnModel = nonEmptyString(turn.primaryModelId) ?? nonEmptyString(turn.model) ?? nonEmptyString(turn.modelId) ?? fallbackModel;
    const modelUsage = isObject(turn.modelUsage) ? turn.modelUsage : null;
    let produced = 0;
    if (modelUsage !== null) {
      for (const model of Object.keys(modelUsage).sort((a, b) => a.localeCompare(b))) {
        const tokens = modelUsage[model];
        if (!isObject(tokens)) continue;
        if (add(`grok:${turnId}:${model}`, ms, model, tokens)) produced++;
      }
    }
    if (produced === 0 && (modelUsage === null || hasTurnTokens(turn))) {
      const key = `grok:${turnId}:${turnModel}`;
      if (add(key, ms, turnModel, turn)) produced++;
    }
    added += produced;
  }

  // Older or reduced usage files may carry only the session summary and no turns array.
  if (added === 0 && sessionUsage !== null && Number.isFinite(sessionTime)) {
    const modelUsage = isObject(sessionUsage.modelUsage) ? sessionUsage.modelUsage : null;
    const baseModel = nonEmptyString(sessionUsage.primaryModelId) ?? fallbackModel;
    if (modelUsage !== null) {
      for (const model of Object.keys(modelUsage).sort((a, b) => a.localeCompare(b))) {
        const tokens = modelUsage[model];
        if (isObject(tokens)) add(`grok:${sid}:session:${model}`, sessionTime, model, tokens);
      }
    } else {
      add(`grok:${sid}:session:${baseModel}`, sessionTime, baseModel, sessionUsage);
    }
  }
  return table;
}

export function createGrokSource({
  platform = process.platform,
  env = process.env,
  home = os.homedir(),
  fs = fsp,
  names = new NameDict(),
  cacheFile = null,
} = {}) {
  const p = pathFor(platform);
  let sessions = new Map(); // session dir -> { key, table, latest }
  let loaded = false;
  let dirty = false;
  let rootDir = null; // sessions folder at the last successful listing

  return { scan, flush, reset };

  // `{ sources, folder, files, errors, changed }`. `force` (Refresh) re-reads every usage file so
  // turns deleted from it leave the totals. A turned-off sessions folder keeps its tables in memory.
  async function scan({ force = false, disabled = [] } = {}) {
    const out = { sources: [], folder: null, files: 0, errors: 0, changed: false };
    let found;
    try {
      found = await findGrokSessions({ fs, platform, env, home });
    } catch (error) {
      out.errors++;
      if (sessions.size > 0 && (rootDir === null || !isTurnedOff(rootDir, disabled, platform))) {
        for (const [dir, entry] of sessions) if (entry.table.length > 0) out.sources.push({ id: dir, table: entry.table });
      }
      out.folder = folder({ path: rootDir ?? 'grok', state: 'warning', message: `Cannot list Grok data (${error?.code ?? 'error'})` });
      return out;
    }
    rootDir = found.dir;
    if (found.missing) {
      out.folder = folder({ path: found.dir, source: found.source, state: 'empty' });
      return out;
    }
    // Loaded once a sessions folder exists, so a machine without Grok never opens the cache file.
    if (!loaded) {
      loaded = true;
      await loadCache();
    }
    if (isTurnedOff(found.dir, disabled, platform)) {
      out.folder = folder({ path: found.dir, source: found.source, state: 'off' });
      return out;
    }
    const seen = new Set();
    const counted = new Set();
    let records = 0;
    let latest = -Infinity;
    let state = 'ok';
    let message = null;
    const warn = (text) => {
      state = 'warning';
      message ??= text;
    };
    if (found.unreadable > 0) {
      out.errors += found.unreadable;
      warn('Some Grok data could not be read');
    }
    for (const session of found.sessions) {
      const dir = session.dir;
      let key;
      try {
        key = await grokKeyFor({ fs, p, dir });
      } catch {
        out.errors++;
        warn('Some Grok data could not be read');
        continue;
      }
      if (key === null) {
        if (sessions.delete(dir)) out.changed = dirty = true;
        continue;
      }
      seen.add(dir);
      let entry = sessions.get(dir);
      if (!entry || entry.key !== key || force) {
        const before = entry?.table;
        const version = before?.version;
        const result = await readGrokSession({ fs, platform, dir, key, names, summaryHint: session });
        if (result.status === 'ok') {
          if (result.table !== before || result.table.version !== version) {
            out.changed = true;
            entry = { key, table: result.table, latest: maxMs(result.table) };
          } else {
            entry = { ...entry, key, latest: maxMs(entry.table) };
          }
          sessions.set(dir, entry);
          dirty = true;
        } else if (result.status === 'missing') {
          if (sessions.delete(dir)) out.changed = dirty = true;
          continue;
        } else {
          out.errors++;
          warn('Some Grok data could not be read');
        }
      }
      if (!entry) continue;
      if (entry.table.length > 0) out.sources.push({ id: dir, table: entry.table });
      out.files++;
      for (let i = 0; i < entry.table.length; i++) {
        const rowKey = entry.table.keys[i];
        if (rowKey !== undefined) {
          if (counted.has(rowKey)) continue;
          counted.add(rowKey);
        }
        records++;
      }
      if (entry.latest > latest) latest = entry.latest;
    }
    for (const dir of [...sessions.keys()]) {
      if (seen.has(dir)) continue;
      sessions.delete(dir);
      out.changed = dirty = true;
    }
    if (out.files === 0 && state !== 'warning') state = 'empty';
    out.folder = folder({
      path: found.dir,
      source: found.source,
      state,
      files: out.files,
      records,
      latestRecordAt: latest > -Infinity ? new Date(latest).toISOString() : null,
      message,
    });
    return out;
  }

  function reset() {
    if (sessions.size > 0) dirty = true;
    sessions = new Map();
    loaded = true;
  }

  async function flush() {
    if (!cacheFile || !dirty) return;
    dirty = false;
    const out = {};
    for (const [dir, entry] of sessions) out[dir] = { key: entry.key, table: encodeTable(entry.table) };
    const tmp = `${cacheFile}.${process.pid}.tmp`;
    try {
      await fs.mkdir(p.dirname(cacheFile), { recursive: true });
      await fs.writeFile(tmp, JSON.stringify({ version: CACHE_VERSION, sessions: out }));
      await fs.rename(tmp, cacheFile);
    } catch (error) {
      dirty = true;
      await fs.unlink(tmp).catch(() => {});
      throw error;
    }
  }

  async function loadCache() {
    if (!cacheFile) return;
    let raw;
    try {
      raw = JSON.parse(await fs.readFile(cacheFile, 'utf8'));
    } catch {
      return;
    }
    if (raw?.version !== CACHE_VERSION || !isObject(raw.sessions)) return;
    for (const [dir, entry] of Object.entries(raw.sessions)) {
      if (!isObject(entry) || typeof entry.key !== 'string') continue;
      let table;
      try {
        table = decodeTable(entry.table, names);
      } catch {
        continue;
      }
      sessions.set(dir, { key: entry.key, table, latest: maxMs(table) });
    }
  }
}

function folder({ path, source = 'default', state, files = 0, records = 0, latestRecordAt = null, message = null }) {
  return { path, kind: 'grok', source, state, files, records, latestRecordAt, ...(message ? { message } : {}) };
}

function hasTurnTokens(turn) {
  return ['inputTokens', 'outputTokens', 'cachedReadTokens', 'cacheCreationTokens', 'cacheReadTokens', 'cacheWriteTokens', 'cachedWriteTokens', 'cacheReadInputTokens', 'cacheWriteInputTokens', 'input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']
    .some((key) => count(turn[key]) > 0);
}

function maxMs(table) {
  let max = -Infinity;
  for (let i = 0; i < table.length; i++) if (table.ms[i] > max) max = table.ms[i];
  return max;
}

function firstPlausible(parse, values, fallback = NaN) {
  for (const value of values) {
    if (value === undefined || value === null) continue;
    const ms = typeof value === 'string' ? parse(value) : typeof value === 'number' ? value : NaN;
    if (plausible(ms)) return ms;
  }
  if (plausible(fallback)) return fallback;
  return NaN;
}

function plausible(ms) {
  const floor = Date.UTC(MIN_YEAR, 0, 1);
  const ceiling = Date.UTC(new Date().getUTCFullYear() + 2, 0, 1);
  return Number.isFinite(ms) && ms >= floor && ms < ceiling;
}

function decodeGroup(group) {
  if (typeof group !== 'string' || group === '') return '';
  try {
    return decodeURIComponent(group);
  } catch {
    return group;
  }
}

function lastSegment(value) {
  if (typeof value !== 'string') return '';
  const parts = value.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? '';
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function count(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

function nonEmpty(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}
