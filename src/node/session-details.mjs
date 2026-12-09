import fs from 'node:fs/promises';
import { parseJson } from '../core/records.mjs';
import { sessionKey } from '../core/sessions.mjs';
import { summarizePerformance } from '../core/session-performance.mjs';
import { pathFor } from './paths.mjs';
import { sqliteFileKey } from './sqlite-files.mjs';
import { readTranscript } from './transcript-files.mjs';
import { readOpenCodeContext, readTranscriptContext } from './session-context.mjs';
import { readAntigravityContext } from './antigravity-source.mjs';

const TITLE_LIMIT = 16 << 20;
const TURN_MARKERS = ['"task_complete"', '"turn_complete"'].map((marker) => Buffer.from(marker));

export function createSessionDetails(platform = process.platform) {
  const paths = pathFor(platform);
  const indexes = new Map();
  const timing = new Map();
  const contexts = new Map();

  async function titles(files, folders) {
    const jobs = new Map();
    for (const { id, table } of files) {
      if (!table.length || !paths.isAbsolute(id)) continue;
      const provider = table.nameAt('provider', 0);
      if (provider === 'opencode') {
        jobs.set(id, { provider, read: () => titlesFromDb(id, ['session_v2', 'session'], 'id') });
      } else if (provider === 'antigravity' && /\.db$/i.test(id)) {
        const file = paths.join(paths.dirname(paths.dirname(id)), 'conversation_summaries.db');
        jobs.set(file, { provider, read: () => titlesFromDb(file, ['conversation_summaries'], 'conversation_id') });
      } else if (provider === 'claude') {
        const file = paths.join(paths.dirname(id), 'sessions-index.json');
        jobs.set(file, { provider, read: () => fileTitles(file, 'claude') });
      }
    }
    const codexRoots = folders.filter(({ kind, state, path }) => kind === 'codex' && state !== 'off' && paths.isAbsolute(path));
    await Promise.all(codexRoots.map(async ({ path }) => {
      const index = paths.join(path, 'session_index.jsonl');
      jobs.set(index, { provider: 'codex', read: () => fileTitles(index, 'codex') });
      const entries = await fs.readdir(path).catch(() => []);
      const db = entries.filter((name) => /^state_\d+\.sqlite$/.test(name)).sort((a, b) => Number(b.match(/\d+/)[0]) - Number(a.match(/\d+/)[0]))[0];
      if (db) {
        const file = paths.join(path, db);
        jobs.set(file, { provider: 'codex', read: () => titlesFromDb(file, ['threads'], 'id') });
      }
    }));
    const results = await Promise.all([...jobs.values()].map(async ({ provider, read }) => ({ provider, rows: await read() })));
    const labels = new Map();
    for (const { provider, rows } of results) {
      for (const [id, title] of rows ?? []) {
        const key = sessionKey(provider, 'local', id);
        if (!labels.has(key)) labels.set(key, title);
      }
    }
    for (const file of indexes.keys()) if (!jobs.has(file)) indexes.delete(file);
    return labels;
  }

  async function titlesFromDb(file, tables, idColumn) {
    return fromDb(indexes, file, file, (db) => {
      const titles = new Map();
      for (const table of tables) {
        const columns = new Set(db.prepare('SELECT name FROM pragma_table_info(?)').all(table).map(({ name }) => name));
        if (!columns.has(idColumn) || !columns.has('title')) continue;
        const title = table === 'threads' && columns.has('name') ? "coalesce(nullif(trim(name), ''), title)" : 'title';
        for (const row of db.prepare(`SELECT ${idColumn} AS id, ${title} AS title FROM ${table}`).iterate()) {
          if (!titles.has(row.id)) addTitle(titles, row.id, row.title);
        }
      }
      return titles;
    });
  }

  async function fileTitles(file, provider) {
    return fileMemo(indexes, file, async () => {
      const stats = await fs.stat(file);
      return stats.isFile() && stats.size <= TITLE_LIMIT ? `${stats.mtimeMs}:${stats.size}` : null;
    }, async () => {
      const text = await fs.readFile(file, 'utf8');
      const titles = new Map();
      if (provider === 'codex') {
        for (const line of text.split('\n')) {
          const row = parseJson(line);
          addTitle(titles, row?.id, row?.thread_name);
        }
      } else {
        const entries = parseJson(text)?.entries;
        for (const row of Array.isArray(entries) ? entries : []) addTitle(titles, row?.sessionId, row?.customTitle || row?.summary);
      }
      return titles;
    });
  }

  async function performance(summary, parts, files) {
    const { provider, host, id } = summary;
    const sourceFiles = new Set(parts.map(({ table }) => files.get(table)).filter(Boolean));
    const isTurn = provider === 'codex';
    const samples = new Map();
    if (host !== 'local') return null;
    if (provider === 'antigravity') {
      for (const file of sourceFiles) mergeSamples(samples, file.performance);
    } else if (provider === 'opencode') {
      for (const { id: file } of sourceFiles) {
        if (!paths.isAbsolute(file)) continue;
        mergeSamples(samples, await fromDb(timing, JSON.stringify([file, id]), file, (db) => readOpenCodeTimes(db, id)));
      }
    } else if (isTurn) {
      for (const { id: file } of sourceFiles) {
        if (!paths.isAbsolute(file) || !/\.jsonl(?:\.zst)?$/i.test(file)) continue;
        mergeSamples(samples, await fileMemo(timing, file, () => transcriptKey(file), () => readCodexTimes(file)));
      }
      const counted = new Set();
      for (const { table, rows } of parts) for (const i of rows) {
        const key = table.keys[i];
        if (!key?.startsWith('["codex","t",') || counted.has(key)) continue;
        counted.add(key);
        let turn;
        try { turn = samples.get(JSON.parse(key)[2]); } catch { continue; }
        if (turn) turn.tokens = (turn.tokens || 0) + (table.output[i] || 0);
      }
    }
    while (timing.size > 24) timing.delete(timing.keys().next().value);
    return summarizePerformance(samples.values(), isTurn ? 'turn' : 'generation');
  }

  async function context(summary, parts, files) {
    const { provider, host, id } = summary;
    if (host !== 'local') return null;
    const pathsOfSession = new Set(parts.map(({ table }) => files.get(table)?.id).filter((file) => file && paths.isAbsolute(file)));
    const reports = await Promise.all([...pathsOfSession].map((file) => {
      const key = JSON.stringify([file, id]);
      if (provider === 'opencode') return fromDb(contexts, key, file, (db) => readOpenCodeContext(db, id));
      if (provider === 'antigravity') return fromDb(contexts, key, file, readAntigravityContext);
      if ((provider === 'claude' || provider === 'codex') && /\.jsonl(?:\.zst)?$/i.test(file)) {
        return fileMemo(contexts, key, () => transcriptKey(file), () => readTranscriptContext(file, provider, id));
      }
      return null;
    }));
    while (contexts.size > 24) contexts.delete(contexts.keys().next().value);
    // Account copies can carry the same session. Prefer the freshest snapshot and its coherent history.
    return reports.filter(Boolean).sort((a, b) => b.latest.at - a.latest.at || b.turns.length - a.turns.length)[0] ?? null;
  }

  return { titles, performance, context };
}

function addTitle(titles, id, title) {
  if (typeof id !== 'string' || !id || typeof title !== 'string') return;
  const clean = title.trim().replace(/\s+/g, ' ').slice(0, 200);
  if (clean) titles.set(id, clean);
}

function mergeSamples(into, from) {
  for (const [id, row] of from ?? []) if (!into.has(id)) into.set(id, { ...row });
}

function fromDb(cache, key, file, read) {
  return fileMemo(cache, key, () => sqliteFileKey({ fs, path: file }), async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout = 200; PRAGMA trusted_schema = OFF');
      return read(db);
    } finally {
      db.close();
    }
  });
}

async function transcriptKey(file) {
  const stats = await fs.stat(file);
  return stats.isFile() ? `${stats.mtimeMs}:${stats.size}` : null;
}

async function fileMemo(cache, key, stat, read) {
  try {
    const version = await stat();
    if (version === null) {
      cache.delete(key);
      return null;
    }
    let entry = cache.get(key);
    if (entry?.version !== version) {
      entry = { version, result: Promise.resolve().then(read) };
      cache.set(key, entry);
    }
    return await entry.result;
  } catch {
    cache.delete(key);
    return null;
  }
}

function readOpenCodeTimes(db, sessionId) {
  const tables = new Set(db.prepare("SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'table'").all().map(({ name }) => name));
  const source = tables.has('session_message') && tables.has('session_v2')
    ? `session_message AS m JOIN session_v2 AS s ON s.id = m.session_id
       WHERE m.type = 'assistant' AND (s.fork_session_id IS NULL OR m.time_created >= s.time_created)`
    : tables.has('message') && tables.has('session')
      ? "message AS m WHERE json_extract(m.data, '$.role') = 'assistant'"
      : null;
  const samples = new Map();
  if (!source) return samples;
  const sql = `
    SELECT m.id, m.time_created AS started,
           json_extract(m.data, '$.time.firstToken') AS first,
           json_extract(m.data, '$.time.streamed') AS streamed,
           json_extract(m.data, '$.time.completed') AS completed,
           json_extract(m.data, '$.tokens.output') AS output,
           json_extract(m.data, '$.tokens.reasoning') AS reasoning
    FROM ${source} AND m.session_id = ?
      AND json_extract(m.data, '$.error') IS NULL
    ORDER BY m.time_created
  `;
  for (const row of db.prepare(sql).iterate(sessionId)) {
    if (!Number.isFinite(row.started) || !Number.isFinite(row.completed) || row.completed <= row.started || !Number.isFinite(row.output)) continue;
    const measuredFirst = Number.isFinite(row.first) && row.first > row.started && row.first <= row.completed;
    const ended = Number.isFinite(row.streamed) && row.streamed <= row.completed ? row.streamed : null;
    samples.set(row.id, {
      firstMs: measuredFirst ? row.first - row.started : null,
      durationMs: row.completed - row.started,
      streamMs: measuredFirst && ended > row.first ? ended - row.first : null,
      tokens: row.output + (Number.isFinite(row.reasoning) ? row.reasoning : 0),
    });
  }
  return samples;
}

async function readCodexTimes(path) {
  const samples = new Map();
  const result = await readTranscript({
    fs,
    file: { path, compressed: /\.zst$/i.test(path) },
    markers: TURN_MARKERS,
    open: () => ({
      push(text) {
        for (const line of text.split('\n')) {
          const row = parseJson(line);
          const event = row?.payload;
          if (row?.type !== 'event_msg' || !['task_complete', 'turn_complete'].includes(event?.type) || !event.turn_id || event.error) continue;
          const durationMs = event.duration_ms;
          samples.set(event.turn_id, { firstMs: event.time_to_first_token_ms, durationMs, streamMs: durationMs });
        }
      },
    }),
  });
  return result.status === 'read' && !result.error ? samples : null;
}
