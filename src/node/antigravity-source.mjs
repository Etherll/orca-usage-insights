import { fileURLToPath } from 'node:url';
import { createContextTimeline } from '../core/session-context.mjs';
import { RecordTable } from '../core/table.mjs';
import { homeDir, isTurnedOff, pathFor } from './paths.mjs';
import { sqliteFileKey } from './sqlite-files.mjs';

const DB_NAME = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\.db$/i;
const BLOB_LIMIT = 4 * 1024 * 1024;
const MIN_TIME = Date.UTC(2020, 0, 1);
const MAX_TIME = Date.UTC(2100, 0, 1);

export function createAntigravitySource({ platform, env, home, fs, names }) {
  const p = pathFor(platform);
  const dir = p.join(homeDir({ platform, env, home }), '.gemini', 'antigravity-cli', 'conversations');
  const cached = new Map();

  return { scan, reset: () => cached.clear() };

  async function scan({ disabled = [] } = {}) {
    const sources = [];
    let changed = false;
    let folder = null;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
        changed = cached.size > 0;
        cached.clear();
      } else {
        folder = status('warning', { message: 'Could not list Antigravity CLI conversations' });
      }
      return { sources, folder, changed };
    }
    if (isTurnedOff(dir, disabled, platform)) return { sources, folder: status('off'), changed };
    const files = entries.filter((entry) => entry.isFile() && DB_NAME.test(entry.name)).map((entry) => entry.name).sort();
    const found = new Set(files);
    for (const file of cached.keys()) if (!found.has(file)) changed = cached.delete(file) || changed;
    if (!files.length) return { sources, folder, changed };

    let DatabaseSync;
    try {
      ({ DatabaseSync } = await import('node:sqlite'));
    } catch {
      return { sources, folder: status('warning', { message: 'Antigravity CLI requires node:sqlite' }), changed };
    }
    let skipped = 0;
    let approximate = 0;
    let unreadable = 0;
    let records = 0;
    let latestAt = 0;
    for (const file of files) {
      const path = p.join(dir, file);
      let entry = cached.get(file);
      try {
        const stats = await fs.stat(path);
        if (!stats.isFile() || stats.size === 0) {
          changed = cached.delete(file) || changed;
          continue;
        }
        const key = await sqliteFileKey({ fs, path });
        if (key === null) {
          changed = cached.delete(file) || changed;
          continue;
        }
        if (!entry || entry.key !== key) {
          entry = { key, ...readConversation(DatabaseSync, path, names, platform, stats.mtimeMs, file.slice(0, -3).toLowerCase()) };
          cached.set(file, entry);
          changed = true;
        }
      } catch {
        unreadable++;
      }
      if (!entry) continue;
      skipped += entry.skipped;
      approximate += entry.approximate;
      latestAt = Math.max(latestAt, entry.latestAt);
      records += entry.table.length;
      sources.push({ id: path, table: entry.table, performance: entry.performance });
    }
    const messages = [];
    if (unreadable) messages.push(`${unreadable} Antigravity CLI databases could not be read`);
    if (skipped) messages.push(`${skipped} unsupported usage records skipped`);
    if (approximate) messages.push(`${approximate} usage timestamps are approximate`);
    folder = status(messages.length ? 'warning' : records ? 'ok' : 'empty', {
      files: sources.length, records, latestRecordAt: latestAt ? new Date(latestAt).toISOString() : null,
      ...(messages.length ? { message: messages.join('; ') } : {}),
    });
    return { sources, folder, changed };
  }

  function status(state, fields) {
    return { path: dir, kind: 'antigravity', source: 'default', state, files: 0, records: 0, latestRecordAt: null, ...fields };
  }
}

function readConversation(DatabaseSync, path, names, platform, mtime, sessionId) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 200; PRAGMA trusted_schema = OFF');
    const tables = new Set(db.prepare("SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'table'").all().map(({ name }) => name));
    if (!tables.has('gen_metadata')) throw new Error('unsupported Antigravity database');
    const table = new RecordTable(0, names);
    const metadata = tables.has('trajectory_metadata_blob')
      ? fields(db.prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main' AND length(data) <= ?").get(BLOB_LIMIT)?.data)
      : null;
    const createdAt = timestamp(metadata?.get(2));
    const cwd = folderPath(text(fields(metadata?.get(1))?.get(1)), platform);
    const project = pathFor(platform).basename(cwd);
    const generations = [];
    let skipped = 0;
    for (const { idx, model, usage } of generationMetadata(db)) {
      const input = count(usage, 2);
      const output = count(usage, 3);
      const cacheWrite = count(usage, 4);
      const cacheRead = count(usage, 5);
      const thinking = count(usage, 9);
      const responseOutput = count(usage, 10);
      if (model && !model.has(4)) continue; // generation without measured usage
      if (![input, output, cacheWrite, cacheRead, thinking, responseOutput].every(Number.isFinite) || output !== thinking + responseOutput) {
        skipped++;
        continue;
      }
      if (input + output + cacheRead + cacheWrite === 0) continue;
      generations.push({
        idx, response: text(usage.get(11)), at: timestamp(fields(model.get(9))?.get(4)),
        model: modelName(text(model.get(21)), text(model.get(19))), input, output, cacheRead, cacheWrite,
        durationMs: duration(model.get(11)), firstMs: duration(model.get(12)),
      });
    }
    const needed = new Set(generations.filter((row) => row.response && (!row.at || !row.firstMs || !row.durationMs)).map(({ response }) => response));
    const stepTimes = new Map();
    if (needed.size && tables.has('steps')) {
      for (const { metadata } of db.prepare('SELECT metadata FROM steps WHERE length(metadata) <= ? ORDER BY idx').iterate(BLOB_LIMIT)) {
        const step = fields(metadata);
        const response = text(fields(step?.get(9))?.get(11));
        if (!needed.has(response)) continue;
        const at = timestamp(step.get(1));
        if (at === null) continue;
        const first = timestamp(step.get(6));
        const ended = timestamp(step.get(7));
        const prior = stepTimes.get(response);
        if (!prior || (ended !== null && ended - at > (prior.durationMs ?? 0))) {
          stepTimes.set(response, { at, firstMs: first > at ? first - at : null, durationMs: ended > at ? ended - at : null });
        }
      }
    }
    let latestAt = 0;
    let approximate = 0;
    const performance = new Map();
    for (const row of generations) {
      const step = stepTimes.get(row.response);
      const recordedAt = row.at ?? step?.at;
      const at = recordedAt ?? createdAt ?? (validTime(mtime) ? mtime : null);
      if (at === null) {
        skipped++;
        continue;
      }
      if (!recordedAt) approximate++;
      latestAt = Math.max(latestAt, at);
      const key = JSON.stringify(['antigravity', sessionId, row.response || row.idx]);
      table.push(key, at, 'antigravity', row.model, project, sessionId, cwd, 'local', row.input, row.output, row.cacheRead, row.cacheWrite, 0);
      const durationMs = row.durationMs ?? step?.durationMs;
      const firstMs = row.firstMs ?? step?.firstMs;
      const streamMs = firstMs > 0 && durationMs > firstMs ? durationMs - firstMs : null;
      if (!performance.has(key)) performance.set(key, { durationMs, firstMs, streamMs, tokens: row.output });
    }
    table.frozen = true;
    return { table, performance, skipped, approximate, latestAt };
  } finally {
    db.close();
  }
}

function* generationMetadata(db) {
  for (const { idx, data } of db.prepare('SELECT idx, CASE WHEN length(data) <= ? THEN data END AS data FROM gen_metadata ORDER BY idx').iterate(BLOB_LIMIT)) {
    const generation = fields(data);
    const model = fields(generation?.get(1));
    yield { idx, generation, model, usage: fields(model?.get(4)) };
  }
}

export function readAntigravityContext(db) {
  const timeline = createContextTimeline();
  const columns = new Set(db.prepare("SELECT name FROM pragma_table_info('steps')").all().map(({ name }) => name));
  const steps = new Map();
  const responses = new Map();
  const markers = [];
  // USER_INPUT=14, PLANNER_RESPONSE=15, CHECKPOINT=23 (DONE=3). The step payload is not needed.
  if (columns.has('step_type')) {
    const completed = columns.has('status') ? 'OR (step_type = 23 AND status = 3)' : '';
    for (const { idx, step_type, metadata } of db.prepare(`
      SELECT idx, step_type, CASE WHEN step_type = 15 AND length(metadata) <= ? THEN metadata END AS metadata
      FROM steps WHERE step_type IN (14, 15) ${completed} ORDER BY idx
    `).iterate(BLOB_LIMIT)) {
      if (step_type !== 15) {
        markers.push({ idx, compacted: step_type === 23 });
        continue;
      }
      const step = fields(metadata);
      const response = text(fields(step?.get(9))?.get(11));
      const at = timestamp(step?.get(1));
      steps.set(idx, { idx, at });
      if (response) responses.set(response, { idx, at });
    }
  }
  let next = 0;
  const seen = new Set();
  let lastStep = -1;
  let composition = null;
  function advance(before) {
    while (next < markers.length && markers[next].idx < before) {
      const marker = markers[next++];
      if (marker.compacted) timeline.compact();
      else timeline.start(marker.idx);
    }
  }
  for (const { generation, model, usage } of generationMetadata(db)) {
    const input = count(usage, 2);
    const output = count(usage, 3);
    const tokens = input + count(usage, 4) + count(usage, 5);
    if (!Number.isFinite(output) || output !== count(usage, 9) + count(usage, 10) || !(tokens > 0)) continue;
    const response = text(usage.get(11));
    if (response && seen.has(response)) continue;
    if (response) seen.add(response);
    const step = responses.get(response) ?? steps.get(firstStepIndex(generation.get(2)));
    const grouped = Boolean(step && step.idx >= lastStep);
    if (grouped) {
      advance(step.idx);
      lastStep = step.idx;
    }
    const started = fields(model.get(9));
    const window = fields(started?.get(10));
    const estimate = count(window, 1);
    const limit = count(window, 4);
    const estimated = estimate > 0;
    if (timeline.request(timestamp(started?.get(4)) ?? step?.at ?? 0, estimated ? estimate : tokens, limit, { grouped, estimated })) {
      composition = estimated ? contextBreakdown(window.get(3), estimate) : null;
    }
  }
  advance(Infinity);
  return timeline.result(composition);
}

// The native categories are only useful when they describe this exact snapshot.
function contextBreakdown(value, tokens) {
  const breakdown = fields(value, 1);
  if (count(breakdown, 2) !== tokens) return null;
  const groups = { 'system prompt': 'injected', 'tools': 'tools', 'chat messages': 'messages' };
  const composition = {};
  let total = 0;
  const categories = breakdown.get(1);
  if (!Array.isArray(categories)) return null;
  for (const blob of categories) {
    const category = fields(blob);
    const name = text(category?.get(1)).toLowerCase();
    const countTokens = count(category, 4);
    if (!name || !Number.isFinite(countTokens)) return null;
    const group = Object.hasOwn(groups, name) ? groups[name] : 'unattributed';
    composition[group] = (composition[group] ?? 0) + countTokens;
    total += countTokens;
  }
  return total === tokens ? composition : null;
}

// step_indices is a packed uint32 array; the first index is normally the planner step.
function firstStepIndex(value) {
  if (typeof value === 'bigint') return value <= 0xffff_ffffn ? Number(value) : null;
  if (!(value instanceof Uint8Array)) return null;
  let index = 0;
  for (let i = 0; i < Math.min(5, value.length); i++) {
    const byte = value[i];
    index += (byte & 127) * 128 ** i;
    if (byte < 128) return index <= 0xffff_ffff ? index : null;
  }
  return null;
}

// Private protobuf layout cross-checked against agy 1.5.25 and
// https://github.com/miiiiiiich/agent-walker/blob/master/docs/agy.md.
// Only the metadata columns above are queried. The conversation's step payloads are not loaded.
function fields(blob, repeatedField) {
  if (!(blob instanceof Uint8Array)) return null;
  const values = new Map();
  let at = 0;
  function varint() {
    let result = 0n;
    for (let shift = 0n; shift <= 63n && at < blob.length; shift += 7n) {
      const byte = blob[at++];
      result |= BigInt(byte & 127) << shift;
      if (byte < 128 && (shift < 63n || byte <= 1)) return result;
    }
    throw new Error('invalid varint');
  }
  try {
    while (at < blob.length) {
      const key = Number(varint());
      const field = Math.floor(key / 8);
      if (field < 1 || field >= 2 ** 29) return null;
      switch (key % 8) {
        case 0: values.set(field, varint()); break;
        case 1: at += 8; break;
        case 2: {
          const length = Number(varint());
          if (length > blob.length - at) return null;
          const fieldValue = blob.subarray(at, at + length);
          if (field === repeatedField) {
            if (!values.has(field)) values.set(field, []);
            const repeated = values.get(field);
            if (!Array.isArray(repeated)) return null;
            repeated.push(fieldValue);
          } else values.set(field, fieldValue);
          at += length;
          break;
        }
        case 5: at += 4; break;
        default: return null;
      }
    }
    return at === blob.length ? values : null;
  } catch {
    return null;
  }
}

function count(message, field) {
  if (!message) return NaN;
  const value = message.get(field) ?? 0n;
  return typeof value === 'bigint' && value <= 0xffff_ffffn ? Number(value) : NaN;
}

const decoder = new TextDecoder('utf-8', { fatal: true });

function text(value) {
  if (!(value instanceof Uint8Array) || value.length > 4096) return '';
  try { return decoder.decode(value); } catch { return ''; }
}

function timestamp(value) {
  const stamp = fields(value);
  const seconds = count(stamp, 1);
  const nanos = count(stamp, 2);
  const at = seconds * 1000 + Math.floor(nanos / 1e6);
  return nanos < 1e9 && validTime(at) ? at : null;
}

function duration(value) {
  const stamp = fields(value);
  const seconds = count(stamp, 1);
  const nanos = count(stamp, 2);
  const ms = seconds * 1000 + nanos / 1e6;
  return nanos < 1e9 && ms > 0 && ms < 86_400_000 ? ms : null;
}

function validTime(at) {
  return at >= MIN_TIME && at < MAX_TIME;
}

function folderPath(uri, platform) {
  try { return fileURLToPath(uri, { windows: platform === 'win32' }); } catch { return ''; }
}

function modelName(display, id) {
  const name = display.trim();
  if (/^[\w .()/-]{1,120}$/.test(name)) return name.toLowerCase().replace(/ +\([^()]+\)$/, '').replace(/ +/g, '-');
  return /^[\w./-]{1,120}$/.test(id) ? id : 'antigravity';
}
