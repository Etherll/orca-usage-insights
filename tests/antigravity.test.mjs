import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  antigravityKey,
  parseGenMetadata,
  parseStepTimestampMs,
  parseTrajectoryMeta,
  readAntigravityDb,
} from '../src/node/antigravity-db.mjs';
import { createAntigravitySource } from '../src/node/antigravity-source.mjs';
import { tableCosts } from '../src/core/pricing.mjs';
import { createScanner } from '../src/node/scan.mjs';
import { startWorker } from '../src/worker.mjs';
import { createAntigravityParser, createAntigravityTranscriptParser, parseAntigravityTranscript } from '../src/core/records.mjs';
import { buildReport } from '../src/core/report.mjs';
import { analyzeBreakdown } from '../src/core/breakdown/analyze.mjs';
import { createSshSource } from '../src/node/ssh-source.mjs';
import { createReadParser, readScript } from '../src/node/ssh-script.mjs';

const execFileAsync = promisify(execFile);

let DatabaseSync = null;
try {
  ({ DatabaseSync } = await import('node:sqlite'));
} catch {}
const sqliteTest = DatabaseSync
  ? test
  : (name, fn) => test(name, { skip: 'node:sqlite unavailable' }, fn);

// The SSH reader is a POSIX shell script.
const sshTest = process.platform === 'win32' ? (name, fn) => test(name, { skip: 'needs sh' }, fn) : sqliteTest;

const T0_SEC = Math.floor(Date.UTC(2026, 10, 26, 18, 0, 0) / 1000);
const T0_MS = T0_SEC * 1000;

async function temp(t) {
  const base = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'usage-antigravity-')));
  t.after(() => fsp.rm(base, { recursive: true, force: true }));
  return base;
}

let bumps = 0;
async function bumpMtime(file) {
  const at = new Date(Date.now() + 3_600_000 + ++bumps * 1_000);
  await fsp.utimes(file, at, at);
}

// Minimal protobuf encoder for building realistic test blobs.
function varint(n) {
  const out = [];
  let v = n;
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v = Math.floor(v / 128);
  }
  out.push(v & 0x7f);
  return Buffer.from(out);
}

function pbVarint(field, n) {
  return Buffer.concat([varint(field * 8), varint(n)]);
}

function pbBytes(field, buf) {
  const b = typeof buf === 'string' ? Buffer.from(buf, 'utf8') : buf;
  return Buffer.concat([varint(field * 8 + 2), varint(b.length), b]);
}

function pbKv(key, value) {
  return Buffer.concat([pbBytes(1, key), pbBytes(2, value)]);
}

function pbTimestamp(seconds, nanos = 0) {
  return Buffer.concat([pbVarint(1, seconds), ...(nanos ? [pbVarint(2, nanos)] : [])]);
}

function makeGenBlob({
  model = 'gemini-4-neon',
  input = 3245,
  output = 1702,
  cacheWrite = 0,
  cacheRead = 248979,
  atSec = 0,
  thinking = 1309,
  textOut = 393,
  requestId = 'req-1',
  cascadeId = 'conv-1',
  stepIndex = 2,
} = {}) {
  const usageParts = [pbVarint(1, 1532)];
  if (input) usageParts.push(pbVarint(2, input));
  if (output) usageParts.push(pbVarint(3, output));
  if (cacheWrite) usageParts.push(pbVarint(4, cacheWrite));
  if (cacheRead) usageParts.push(pbVarint(5, cacheRead));
  if (thinking) usageParts.push(pbVarint(9, thinking));
  if (textOut) usageParts.push(pbVarint(10, textOut));
  const innerParts = [pbBytes(4, Buffer.concat(usageParts))];
  if (atSec) innerParts.push(pbBytes(9, pbBytes(4, pbTimestamp(atSec))));
  if (model) innerParts.push(pbBytes(19, model));
  if (requestId) innerParts.push(pbBytes(20, pbKv('request_id', requestId)));
  if (cascadeId) innerParts.push(pbBytes(20, pbKv('cascade_id', cascadeId)));
  if (stepIndex >= 0) innerParts.push(pbBytes(20, pbKv('last_step_index', String(stepIndex))));
  return pbBytes(1, Buffer.concat(innerParts));
}

function makeStepMeta(seconds, nanos = 250_000_000) {
  return pbBytes(1, pbTimestamp(seconds, nanos));
}

function makeTrajMeta({ uri = 'file:///Users/alice/my%20project', createdSec = T0_SEC, cascadeId = 'conv-1' } = {}) {
  return Buffer.concat([
    pbBytes(1, pbBytes(1, uri)),
    pbBytes(2, pbTimestamp(createdSec, 0)),
    pbBytes(6, cascadeId),
  ]);
}

function createConvDb(file, { trajMeta = makeTrajMeta(), steps = [], gens = [] } = {}) {
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE trajectory_metadata_blob (id INTEGER PRIMARY KEY, data BLOB);
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER);
  `);
  if (trajMeta) db.prepare('INSERT INTO trajectory_metadata_blob (id, data) VALUES (1, ?)').run(trajMeta);
  for (const s of steps) db.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)').run(s.idx, s.metadata);
  for (const g of gens) db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(g.idx, g.data, g.data.length);
  db.close();
}

test('protobuf decoders extract usage, timestamps, and workspace URI and ignore truncated blobs', () => {
  const gen = parseGenMetadata(makeGenBlob({
    model: 'gemini-4-carbon',
    input: 2513,
    output: 0,
    thinking: 300,
    textOut: 99,
    cacheWrite: 71,
    cacheRead: 465076,
    atSec: T0_SEC + 3,
    requestId: 'r-42',
    cascadeId: 'c-9',
    stepIndex: 14,
  }));
  assert.deepEqual(gen, {
    model: 'gemini-4-carbon',
    input: 2513,
    output: 399,
    cacheWrite: 71,
    cacheRead: 465076,
    requestId: 'r-42',
    cascadeId: 'c-9',
    stepIndex: 14,
    timeMs: T0_MS + 3000,
  });

  assert.equal(parseStepTimestampMs(makeStepMeta(T0_SEC, 500_000_000)), T0_MS + 500);

  const traj = parseTrajectoryMeta(makeTrajMeta({ uri: 'file:///Users/alice/my%20repo', createdSec: T0_SEC, cascadeId: 'cid-1' }));
  assert.deepEqual(traj, { cwd: '/Users/alice/my repo', createdMs: T0_MS, cascadeId: 'cid-1' });

  // Truncated/garbage bytes never throw
  assert.equal(parseGenMetadata(new Uint8Array([0x0a, 0xff, 0xff])), null);
  assert.ok(Number.isNaN(parseStepTimestampMs(new Uint8Array([0x0a, 0x05, 0x01]))));
});

sqliteTest('readAntigravityDb skips 0-token aborts, reads later and late-filled generations, and keys on the WAL', async (t) => {
  const base = await temp(t);
  const file = path.join(base, 'conv-1.db');
  createConvDb(file, {
    steps: [
      { idx: 2, metadata: makeStepMeta(T0_SEC + 10, 0) },
      { idx: 4, metadata: makeStepMeta(T0_SEC + 25, 0) },
    ],
    gens: [
      { idx: 0, data: makeGenBlob({ input: 1000, output: 200, cacheRead: 50_000, requestId: 'req-0', stepIndex: 2 }) },
      // Aborted/cancelled generation with zero tokens -> skipped
      { idx: 1, data: makeGenBlob({ model: '', input: 0, output: 0, cacheRead: 0, thinking: 0, textOut: 0, requestId: 'req-abort', stepIndex: 3 }) },
    ],
  });

  // Writes of a running agy sit in the WAL: the database file is unchanged, the key is not.
  const writer = new DatabaseSync(file);
  writer.exec('PRAGMA journal_mode = WAL');
  const before = await antigravityKey({ fs: fsp, path: file });
  writer.exec('CREATE TABLE probe (x); DROP TABLE probe');
  assert.notEqual(await antigravityKey({ fs: fsp, path: file }), before);
  writer.close();

  const first = await readAntigravityDb({ fs: fsp, path: file });
  assert.equal(first.status, 'ok');
  assert.equal(first.table.length, 1);
  assert.deepEqual(first.table.toRecords()[0], {
    key: 'antigravity:req-0',
    provider: 'antigravity',
    ts: new Date((T0_SEC + 10) * 1000).toISOString(),
    model: 'gemini-4-neon',
    project: 'my project',
    sessionId: 'conv-1',
    input: 1000,
    output: 200,
    cacheRead: 50_000,
    cacheWrite: 0,
    cacheWrite1h: 0,
    cwd: '/Users/alice/my project',
    host: 'local',
  });

  // The trailing row gets its usage and a generation follows; the next read picks up both.
  const db = new DatabaseSync(file);
  const late = makeGenBlob({ input: 300, requestId: 'req-late', stepIndex: 4 });
  db.prepare('UPDATE gen_metadata SET data = ? WHERE idx = 1').run(late);
  const blob2 = makeGenBlob({ model: 'gemini-4-carbon', input: 500, output: 120, cacheRead: 80_000, requestId: 'req-2', stepIndex: 4 });
  db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(2, blob2, blob2.length);
  db.close();
  await bumpMtime(file);

  const key2 = await antigravityKey({ fs: fsp, path: file });
  assert.notEqual(key2, first.key);
  const second = await readAntigravityDb({ fs: fsp, path: file, key: key2, prior: first });
  assert.equal(second.status, 'ok');
  assert.deepEqual(second.table.toRecords().map((r) => [r.input, r.model]), [[1000, 'gemini-4-neon'], [300, 'gemini-4-neon'], [500, 'gemini-4-carbon']]);
  assert.equal(second.table.toRecords()[2].ts, new Date((T0_SEC + 25) * 1000).toISOString());
});

sqliteTest('a turn with no time of its own is dated by the turn before it, on full and partial reads', async (t) => {
  const file = path.join(await temp(t), 'conv-1.db');
  createConvDb(file, { gens: [{ idx: 0, data: makeGenBlob({ atSec: T0_SEC + 86_400, requestId: 'a', stepIndex: -1 }) }] });
  const first = await readAntigravityDb({ fs: fsp, path: file });
  const db = new DatabaseSync(file);
  const blob = makeGenBlob({ requestId: 'b', stepIndex: -1 });
  db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (1, ?, ?)').run(blob, blob.length);
  db.close();
  await bumpMtime(file);

  const partial = await readAntigravityDb({ fs: fsp, path: file, prior: first });
  const full = await readAntigravityDb({ fs: fsp, path: file });
  const times = (result) => result.table.toRecords().map((r) => Date.parse(r.ts));
  assert.deepEqual(times(partial), [T0_MS + 86_400_000, T0_MS + 86_400_000]);
  assert.deepEqual(times(full), times(partial));
});

sqliteTest('Refresh drops a deleted turn even when zero-token rows keep the row count up', async (t) => {
  const file = path.join(await temp(t), 'conv-1.db');
  const empty = makeGenBlob({ input: 0, output: 0, cacheRead: 0, thinking: 0, textOut: 0, requestId: 'none' });
  createConvDb(file, { gens: [{ idx: 0, data: makeGenBlob({ requestId: 'a' }) }, { idx: 1, data: empty }] });
  const first = await readAntigravityDb({ fs: fsp, path: file });
  const db = new DatabaseSync(file);
  db.exec('DELETE FROM gen_metadata WHERE idx = 0');
  db.close();

  const refreshed = await readAntigravityDb({ fs: fsp, path: file, prior: first, checkDeleted: true });
  assert.equal(refreshed.table.length, 0);
});

sshTest('SSH keeps the pulled turns while a changed conversation cannot be read', async (t) => {
  const base = await temp(t);
  const convDir = path.join(base, '.gemini', 'antigravity-cli', 'conversations');
  await fsp.mkdir(convDir, { recursive: true });
  const file = path.join(convDir, 'conv-1.db');
  createConvDb(file, { trajMeta: null, gens: [{ idx: 0, data: makeGenBlob({ atSec: T0_SEC, cacheWrite: 7, requestId: 'a', stepIndex: -1 }) }] });
  const source = createSshSource({
    host: 'box',
    command: () => ['sh', ['-s']],
    env: { ...process.env, HOME: base, CLAUDE_CONFIG_DIR: '', CODEX_HOME: '', ANTIGRAVITY_APP_DATA_DIR: '', ANTIGRAVITY_CLI_DIR: '' },
  });
  t.after(() => source.close());

  const read = async (stale = false) => {
    const result = await source.scan({ force: true });
    assert.equal(!!result.sources.find((src) => src.id === file)?.stale, stale);
    return result.records.toRecords();
  };
  const before = await read();
  assert.equal(before.length, 1);
  assert.equal(before[0].cacheWrite, 7);
  assert.equal(before[0].project, '');

  const good = await fsp.readFile(file);
  await fsp.writeFile(file, 'not a database');
  await bumpMtime(file);
  assert.deepEqual(await read(true), before);

  await fsp.writeFile(file, good);
  await bumpMtime(file);
  assert.deepEqual(await read(), before);
});

sshTest('a remote python3 without sqlite3 still reads the other transcripts', async (t) => {
  const base = await temp(t);
  await fsp.writeFile(path.join(base, 'sqlite3.py'), 'raise ImportError("no sqlite3")\n');
  await fsp.writeFile(path.join(base, 'a.jsonl'), '{"usage":1}\n');
  const size = (await fsp.stat(path.join(base, 'a.jsonl'))).size;
  const script = readScript([
    { kind: 'antigravity', path: path.join(base, 'x.db'), offset: 0, size: 0 },
    { kind: 'claude', path: path.join(base, 'a.jsonl'), offset: 0, size },
  ]);
  const { stdout } = await execFileAsync('sh', ['-c', script], { cwd: base, env: { ...process.env, PYTHONPATH: base } });
  const done = [];
  const reader = createReadParser({ onLines: () => {}, onDone: (p, bytes) => done.push(bytes) });
  reader.push(stdout);
  assert.equal(reader.end(), true);
  assert.deepEqual(done, [-1, size]);
});

sqliteTest('turns already read stay counted while the conversations folder cannot be listed', async (t) => {
  const base = await temp(t);
  const convDir = path.join(base, '.gemini', 'antigravity-cli', 'conversations');
  await fsp.mkdir(convDir, { recursive: true });
  createConvDb(path.join(convDir, 'conv-1.db'), { gens: [{ idx: 0, data: makeGenBlob() }] });
  let denied = false;
  const readdir = async (...args) => {
    if (denied) throw Object.assign(new Error('denied'), { code: 'EACCES' });
    return fsp.readdir(...args);
  };
  const source = createAntigravitySource({ home: base, env: {}, fs: { ...fsp, readdir } });
  assert.equal((await source.scan()).sources[0].table.length, 1);

  denied = true;
  const failed = await source.scan();
  assert.equal(failed.sources[0].table.length, 1);
  assert.equal(failed.folder.state, 'warning');
});

sqliteTest('createAntigravitySource and createScanner cache across restarts and honor disabledFolders', async (t) => {
  const base = await temp(t);
  const convDir = path.join(base, '.gemini', 'antigravity-cli', 'conversations');
  await fsp.mkdir(convDir, { recursive: true });
  const dbFile = path.join(convDir, 'conv-1.db');
  createConvDb(dbFile, {
    steps: [{ idx: 2, metadata: makeStepMeta(T0_SEC + 5, 0) }],
    gens: [{ idx: 0, data: makeGenBlob({ input: 400, output: 80, cacheRead: 10_000, requestId: 'r1', stepIndex: 2 }) }],
  });

  // A whole-second mtime, so it can be restored exactly below.
  const stamp = new Date(T0_MS);
  await fsp.utimes(dbFile, stamp, stamp);

  const cacheFile = path.join(base, 'cache', 'scan-cache.json');
  const scanner1 = createScanner({ home: base, env: {}, cacheFile, threads: 0 });
  const run1 = await scanner1.scan();
  const recs1 = run1.records.toRecords();
  assert.equal(recs1.length, 1);
  assert.equal(recs1[0].provider, 'antigravity');
  assert.equal(recs1[0].input, 400);
  assert.equal(tableCosts(run1.records).costs[0], (400 * 3 + 80 * 15 + 10_000 * 0.15) / 1e6);
  const agFolder = run1.folders.find((f) => f.kind === 'antigravity');
  assert.equal(agFolder?.state, 'ok');
  assert.equal(agFolder?.records, 1);
  await scanner1.flush();

  // Turning off the folder leaves its records out without losing the cache
  scanner1.setExtraRoots({ disabled: [convDir] });
  const runOff = await scanner1.scan({ force: true });
  assert.equal(runOff.records.length, 0);
  assert.equal(runOff.folders.find((f) => f.kind === 'antigravity')?.state, 'off');

  // A fresh scanner does not open an unchanged database: same size and mtime, unreadable content.
  const { size } = await fsp.stat(dbFile);
  await fsp.writeFile(dbFile, Buffer.alloc(size, 1));
  await fsp.utimes(dbFile, stamp, stamp);
  const scanner2 = createScanner({ home: base, env: {}, cacheFile, threads: 0 });
  const run2 = await scanner2.scan();
  const recs2 = run2.records.toRecords();
  assert.equal(recs2.length, 1);
  assert.equal(recs2[0].key, 'antigravity:r1');
  assert.equal(run2.errors, 0);
});

sshTest('SSH readScript decodes Antigravity SQLite DB via python3 and parses into records', async (t) => {
  const base = await temp(t);
  const dbFile = path.join(base, 'remote-conv.db');
  createConvDb(dbFile, {
    trajMeta: makeTrajMeta({ uri: 'file:///srv/work/alpha', createdSec: T0_SEC, cascadeId: 'remote-1' }),
    steps: [{ idx: 2, metadata: makeStepMeta(T0_SEC + 30, 0) }],
    gens: [{ idx: 0, data: makeGenBlob({ model: 'gemini-4-carbon', input: 222, output: 111, cacheWrite: 33, cacheRead: 9999, requestId: 'rem-r1', cascadeId: 'remote-1', stepIndex: 2 }) }],
  });

  const st = await fsp.stat(dbFile);
  const script = readScript([{ kind: 'antigravity', path: dbFile, offset: 0, size: st.size }]);
  const { stdout } = await execFileAsync('sh', ['-c', script]);

  const parser = createAntigravityParser({ sessionId: 'remote-conv', project: 'conversations', host: 'ssh:iriscore' });
  let doneBytes = null;
  const reader = createReadParser({
    onLines: (_p, text) => parser.push(text),
    onDone: (_p, bytes) => { doneBytes = bytes; },
  });
  reader.push(stdout);
  assert.equal(reader.end(), true);
  assert.ok(doneBytes > 0);

  const recs = parser.records();
  assert.equal(recs.length, 1);
  assert.deepEqual(recs[0], {
    key: 'antigravity:rem-r1',
    provider: 'antigravity',
    ts: new Date((T0_SEC + 30) * 1000).toISOString(),
    model: 'gemini-4-carbon',
    project: 'alpha',
    sessionId: 'remote-1',
    input: 222,
    output: 111,
    cacheRead: 9999,
    cacheWrite: 33,
    cacheWrite1h: 0,
    cwd: '/srv/work/alpha',
    host: 'ssh:iriscore',
  });
});

function transcriptLine(fields = {}) {
  return JSON.stringify({
    step_index: 1,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: new Date(T0_MS).toISOString(),
    model: 'gemini-4-neon-high',
    input_tokens: 1000,
    output_tokens: 250,
    cache_read_tokens: 5000,
    ...fields,
  });
}

test('Antigravity transcript.jsonl parser parses turns, dedupes steps, and handles malformed or truncated lines', () => {
  const input = [
    // Non-usage steps are skipped
    JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: new Date(T0_MS).toISOString(), content: 'hello' }),
    JSON.stringify({ step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: new Date(T0_MS + 1000).toISOString(), content: 'tool output' }),
    // Step 1 written as RUNNING then updated to DONE -> must NOT double-count
    transcriptLine({ step_index: 1, status: 'RUNNING', input_tokens: 100, output_tokens: 10, cache_read_tokens: 0 }),
    transcriptLine({ step_index: 1, status: 'DONE', input_tokens: 1200, output_tokens: 300, cache_read_tokens: 4000 }),
    // Checkpoint without model -> recorded with model 'unknown'
    JSON.stringify({ step_index: 3, source: 'SYSTEM', type: 'CHECKPOINT', status: 'DONE', created_at: new Date(T0_MS + 5000).toISOString(), input_tokens: 500, output_tokens: 80, cache_read_tokens: 9000 }),
    // Null / negative / zero token fields are safely sanitized
    JSON.stringify({ step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: new Date(T0_MS + 6000).toISOString(), model: 'gemini-4-neon-high', input_tokens: null, output_tokens: -5, cache_read_tokens: 0 }),
    JSON.stringify({ step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'CANCELED', created_at: new Date(T0_MS + 7000).toISOString(), model: 'gemini-4-neon-medium', input_tokens: 300, output_tokens: null, cache_read_tokens: 1500 }),
    // Malformed JSON line is skipped without throwing
    '{not valid json "input_tokens": 999',
  ].join('\n');

  const records = parseAntigravityTranscript(input, { sessionId: 'sess-syn-1' });
  assert.equal(records.length, 3);
  assert.deepEqual(records[0], {
    key: 'antigravity-step:sess-syn-1:1',
    provider: 'antigravity',
    ts: new Date(T0_MS).toISOString(),
    model: 'gemini-4-neon-high',
    project: '',
    sessionId: 'sess-syn-1',
    input: 1200,
    output: 300,
    cacheRead: 4000,
    cacheWrite: 0,
    cacheWrite1h: 0,
    cwd: '',
    host: 'local',
  });
  assert.equal(records[1].model, 'unknown');
  assert.equal(records[1].input, 500);
  assert.equal(records[1].output, 80);
  assert.equal(records[1].cacheRead, 9000);
  assert.equal(records[2].model, 'gemini-4-neon-medium');
  assert.equal(records[2].input, 300);
  assert.equal(records[2].output, 0);
  assert.equal(records[2].cacheRead, 1500);

  // Truncated trailing line without LF is ignored until completed on a subsequent push.
  const parser = createAntigravityTranscriptParser({ sessionId: 'sess-syn-2' });
  const partial = transcriptLine({ step_index: 7, input_tokens: 777, output_tokens: 11, cache_read_tokens: 0 });
  parser.push(partial.slice(0, 40));
  assert.equal(parser.records().length, 0);
  parser.push(`${partial}\n`);
  assert.equal(parser.records().length, 1);
  assert.equal(parser.records()[0].input, 777);
});

test('scanner discovers Orca agy-sessions transcripts, tails appends, caches across restarts, and honors disabledFolders', async (t) => {
  const base = await temp(t);
  const orcaData = path.join(base, 'orca-data');
  const sessionId = '11111111-2222-4333-8444-555555555555';
  const trDir = path.join(orcaData, 'agy-sessions', 'sessionhash001', 'brain', sessionId, '.system_generated', 'logs');
  await fsp.mkdir(trDir, { recursive: true });
  const trFile = path.join(trDir, 'transcript.jsonl');
  await fsp.writeFile(trFile, `${transcriptLine({ step_index: 1, input_tokens: 1000, output_tokens: 200, cache_read_tokens: 3000 })}\n`);

  const cacheFile = path.join(base, 'cache', 'scan-cache.json');
  const env = { ORCA_USER_DATA_PATH: orcaData };
  const scanner1 = createScanner({ home: base, env, cacheFile, threads: 0 });
  const run1 = await scanner1.scan();
  const recs1 = run1.records.toRecords();
  assert.equal(recs1.length, 1);
  assert.equal(recs1[0].provider, 'antigravity');
  assert.equal(recs1[0].sessionId, sessionId);
  assert.equal(recs1[0].input, 1000);
  assert.equal(recs1[0].cacheRead, 3000);
  const orcaFolder = run1.folders.find((f) => f.kind === 'antigravity' && f.source === 'orca');
  assert.equal(orcaFolder?.state, 'ok');
  assert.equal(orcaFolder?.records, 1);

  // Append a new step and confirm tail read picks it up without double-counting step 1.
  await fsp.appendFile(trFile, `${transcriptLine({ step_index: 3, input_tokens: 500, output_tokens: 100, cache_read_tokens: 4200, created_at: new Date(T0_MS + 10_000).toISOString() })}\n`);
  await bumpMtime(trFile);
  const run2 = await scanner1.scan({ force: true });
  assert.equal(run2.records.length, 2);
  await scanner1.flush();

  // Turn off Orca agy-sessions via disabledFolders.
  scanner1.setExtraRoots({ disabled: [path.join(orcaData, 'agy-sessions')] });
  const runOff = await scanner1.scan({ force: true });
  assert.equal(runOff.records.length, 0);
  assert.equal(runOff.folders.find((f) => f.kind === 'antigravity' && f.source === 'orca')?.state, 'off');

  // Fresh scanner loads persisted transcript cache across restart.
  const scanner2 = createScanner({ home: base, env, cacheFile, threads: 0 });
  const run3 = await scanner2.scan();
  assert.equal(run3.records.length, 2);
  assert.equal(run3.errors, 0);
});

test('~/.gemini/antigravity is checked only when local transcript.jsonl files exist there', async (t) => {
  const base = await temp(t);
  const agyDir = path.join(base, '.gemini', 'antigravity');
  await fsp.mkdir(agyDir, { recursive: true });
  // Only unrelated non-transcript files -> ~/.gemini/antigravity is not listed or read
  await fsp.writeFile(path.join(agyDir, 'onboarding.json'), '{"done":true}\n');
  const scanner1 = createScanner({ home: base, env: {}, threads: 0 });
  const run1 = await scanner1.scan();
  assert.equal(run1.folders.filter((f) => f.kind === 'antigravity' && f.path === agyDir).length, 0);
  assert.equal(run1.records.length, 0);

  // Once a local transcript.jsonl exists under ~/.gemini/antigravity/brain/<id>/..., it is picked up.
  const sid = '22222222-3333-4444-8555-666666666666';
  const trDir = path.join(agyDir, 'brain', sid, '.system_generated', 'logs');
  await fsp.mkdir(trDir, { recursive: true });
  await fsp.writeFile(path.join(trDir, 'transcript.jsonl'), `${transcriptLine({ step_index: 1, input_tokens: 450, output_tokens: 50, cache_read_tokens: 1000 })}\n`);
  const run2 = await scanner1.scan({ force: true });
  assert.equal(run2.records.length, 1);
  assert.equal(run2.records.toRecords()[0].sessionId, sid);
  assert.equal(run2.folders.find((f) => f.kind === 'antigravity' && f.path === agyDir)?.state, 'ok');
});

sqliteTest('DB and transcript.jsonl for the same conversation never double-count, and corrupted DB falls back to transcript.jsonl', async (t) => {
  const base = await temp(t);
  const orcaData = path.join(base, 'orca-data');
  const sessionRoot = path.join(orcaData, 'agy-sessions', 'hash-pair');
  const sid = '33333333-4444-4555-8666-777777777777';
  const convDir = path.join(sessionRoot, 'conversations');
  const trDir = path.join(sessionRoot, 'brain', sid, '.system_generated', 'logs');
  await fsp.mkdir(convDir, { recursive: true });
  await fsp.mkdir(trDir, { recursive: true });

  const dbFile = path.join(convDir, `${sid}.db`);
  createConvDb(dbFile, {
    trajMeta: makeTrajMeta({ uri: 'file:///work/synth-repo', createdSec: T0_SEC, cascadeId: sid }),
    steps: [{ idx: 1, metadata: makeStepMeta(T0_SEC, 0) }],
    gens: [{ idx: 0, data: makeGenBlob({ model: 'gemini-4-neon', input: 1000, output: 200, cacheRead: 5000, cacheWrite: 40, requestId: 'syn-req-1', cascadeId: sid, stepIndex: 1 }) }],
  });
  await fsp.writeFile(path.join(trDir, 'transcript.jsonl'), `${transcriptLine({ step_index: 1, input_tokens: 1000, output_tokens: 200, cache_read_tokens: 5000 })}\n`);

  // Even if ANTIGRAVITY_APP_DATA_DIR also points to this same session root, it counts ONCE!
  const env = { ORCA_USER_DATA_PATH: orcaData, ANTIGRAVITY_APP_DATA_DIR: sessionRoot };
  const scanner = createScanner({ home: base, env, threads: 0 });
  const run1 = await scanner.scan();
  const recs1 = run1.records.toRecords();
  assert.equal(recs1.length, 1);
  assert.equal(recs1[0].cwd, '/work/synth-repo');
  assert.equal(recs1[0].cacheWrite, 40);
  assert.equal(recs1[0].input, 1000);

  // If the DB becomes corrupted/unreadable, the scanner automatically falls back to transcript.jsonl without error.
  await fsp.writeFile(dbFile, 'not a sqlite db');
  await bumpMtime(dbFile);
  const run2 = await scanner.scan({ force: true });
  const recs2 = run2.records.toRecords();
  assert.equal(recs2.length, 1);
  assert.equal(recs2[0].input, 1000);
  assert.equal(recs2[0].output, 200);
  assert.equal(recs2[0].cacheRead, 5000);
  assert.equal(run2.errors, 0);
});

test('extraAntigravityFolders reads standalone transcripts and reports missing or invalid folders', async (t) => {
  const base = await temp(t);
  const extraDir = path.join(base, 'extra-agy');
  const notADir = path.join(base, 'plain-file.txt');
  await fsp.mkdir(extraDir, { recursive: true });
  await fsp.writeFile(path.join(extraDir, 'custom-session.jsonl'), `${transcriptLine({ step_index: 1, input_tokens: 800, output_tokens: 150, cache_read_tokens: 2000 })}\n`);
  await fsp.writeFile(notADir, 'hello');

  const missingDir = path.join(base, 'does-not-exist');
  const scanner = createScanner({ home: base, env: {}, threads: 0 });
  scanner.setExtraRoots({ antigravity: [extraDir, missingDir, notADir] });
  const run = await scanner.scan();

  assert.equal(run.records.length, 1);
  assert.equal(run.records.toRecords()[0].sessionId, 'custom-session');
  assert.equal(run.folders.find((f) => f.path === extraDir)?.state, 'ok');
  assert.equal(run.folders.find((f) => f.path === missingDir)?.state, 'warning');
  assert.equal(run.folders.find((f) => f.path === missingDir)?.message, 'Folder not found');
  assert.equal(run.folders.find((f) => f.path === notADir)?.state, 'warning');
  assert.equal(run.folders.find((f) => f.path === notADir)?.message, 'Not a folder');
});

test('Antigravity unpriced models aggregate cleanly in buildReport and Breakdown without inventing prices', () => {
  const records = parseAntigravityTranscript([
    transcriptLine({ step_index: 1, model: 'gemini-4-neon-high', input_tokens: 2000, output_tokens: 400, cache_read_tokens: 10000 }),
    JSON.stringify({ step_index: 2, source: 'SYSTEM', type: 'CHECKPOINT', status: 'DONE', created_at: new Date(T0_MS + 1000).toISOString(), input_tokens: 500, output_tokens: 100, cache_read_tokens: 0 }),
  ].join('\n'), { sessionId: '44444444-5555-4666-8777-888888888888' });

  const report = buildReport(records, { range: '7d', now: new Date(T0_MS + 3_600_000), providers: ['antigravity'] });
  assert.equal(report.totals.turns, 2);
  assert.equal(report.totals.total, 13_000);
  assert.equal(report.totals.hasUnpriced, true);
  assert.equal(report.totals.costUsd, 0);
  assert.deepEqual(report.providers, ['antigravity']);
  assert.equal(report.byModel.every((m) => m.costUsd === null), true);

  const bd = analyzeBreakdown({ records, digests: [], files: [], range: '7d', now: new Date(T0_MS + 3_600_000), providers: ['antigravity'] });
  assert.ok(bd.totals.notAnalysed.some((r) => r.reason === 'unpriced' && r.turns === 2));
  assert.deepEqual(bd.totals.unpricedModels.map((m) => m.model), ['gemini-4-neon-high', 'unknown']);
});

test('a regular file in place of an Antigravity directory is reported as a warning', async (t) => {
  const home = await temp(t);
  const root = path.join(home, 'agy-sessions');
  await fsp.writeFile(root, '');
  const source = createAntigravitySource({ home, env: { ORCA_USER_DATA_PATH: home, ANTIGRAVITY_APP_DATA_DIR: root } });
  const { folders } = await source.scan();
  const override = folders.find((f) => f.source === 'environment');
  assert.equal(override?.state, 'warning');
  assert.equal(override.message, 'Not a folder');
  const orca = createAntigravitySource({ home, env: { ORCA_USER_DATA_PATH: home } });
  const container = (await orca.scan()).folders.find((f) => f.source === 'orca');
  assert.equal(container?.state, 'warning');
  assert.equal(container.message, 'Not a folder');

  const cli = path.join(home, '.gemini', 'antigravity-cli');
  await fsp.mkdir(path.dirname(cli), { recursive: true });
  await fsp.writeFile(cli, '');
  const fallback = (await source.scan()).folders.find((f) => f.source === 'default');
  assert.equal(fallback?.state, 'warning');
  assert.equal(fallback.message, 'Not a folder');
});

test('cache creation alone is enough to retain an Antigravity transcript turn', async (t) => {
  const home = await temp(t);
  const line = transcriptLine({ input_tokens: undefined, output_tokens: undefined, cache_read_tokens: undefined, cache_creation_input_tokens: 42 });
  await fsp.writeFile(path.join(home, 'session.jsonl'), line + '\n');
  const source = createAntigravitySource({ home, env: {} });
  const { sources } = await source.scan({ extra: [home] });
  assert.equal(sources[0]?.table.cacheWrite[0], 42);
  assert.equal(parseAntigravityTranscript(line, { sessionId: 'session' })[0]?.cacheWrite, 42);
});

test('a failed Orca listing after restart retains the previous choice until a successful scan', async (t) => {
  const home = await temp(t);
  const root = path.join(home, 'agy-sessions');
  const logs = path.join(root, 'hash', 'brain', 'session', '.system_generated', 'logs');
  await fsp.mkdir(logs, { recursive: true });
  const file = path.join(logs, 'transcript.jsonl');
  await fsp.writeFile(file, transcriptLine() + '\n');
  const opts = { home, env: { ORCA_USER_DATA_PATH: home }, cacheFile: path.join(home, 'cache.json') };
  const first = createAntigravitySource(opts);
  assert.equal((await first.scan()).sources.length, 1);
  await first.flush();

  const saved = JSON.parse(await fsp.readFile(opts.cacheFile, 'utf8'));
  let blocked = true;
  const fs = { ...fsp, async readdir(dir, options) {
    if (blocked && dir === root) throw Object.assign(new Error('busy'), { code: 'EIO' });
    return fsp.readdir(dir, options);
  } };
  const restarted = createAntigravitySource({ ...opts, fs });
  assert.equal((await restarted.scan({ disabled: [root] })).sources.length, 0);
  const failed = await restarted.scan();
  assert.equal(failed.errors, 1);
  assert.equal(failed.sources[0]?.table.input[0], 1000);
  delete saved.roots; // Earlier version 1 caches have no root index.
  await fsp.writeFile(opts.cacheFile, JSON.stringify(saved));
  const upgraded = createAntigravitySource({ ...opts, fs });
  assert.equal((await upgraded.scan()).sources[0]?.table.input[0], 1000);
  blocked = false;
  await fsp.unlink(file);
  assert.equal((await restarted.scan()).sources.length, 0);
});

async function writeTranscript(dir, input = 100) {
  await fsp.mkdir(dir, { recursive: true });
  const file = path.join(dir, 'transcript.jsonl');
  await fsp.writeFile(file, transcriptLine({ input_tokens: input }) + '\n');
  return file;
}

sqliteTest('separate brain and conversations roots prefer the populated DB in either order', async (t) => {
  const home = await temp(t);
  const sid = '33333333-4444-4555-8666-777777777777';
  const brain = path.join(home, 'brain');
  const conv = path.join(home, 'conversations');
  await writeTranscript(path.join(brain, sid, '.system_generated', 'logs'));
  await fsp.mkdir(conv);
  const db = path.join(conv, sid + '.db');
  createConvDb(db, { gens: [{ idx: 0, data: makeGenBlob({ requestId: 'one', cacheWrite: 40, cascadeId: sid }) }] });
  for (const extra of [[brain, conv], [conv, brain]]) {
    const source = createAntigravitySource({ home, env: {} });
    const { sources } = await source.scan({ extra });
    assert.deepEqual(sources.map((s) => s.table.cacheWrite[0]), [40]);
  }
  await fsp.writeFile(db, 'unreadable');
  const fallback = await createAntigravitySource({ home, env: {} }).scan({ extra: [conv, brain] });
  assert.deepEqual(fallback.sources.map((s) => s.table.input[0]), [100]);
});

sqliteTest('a failed DB reread retains prior usage until the file is deleted', async (t) => {
  const home = await temp(t);
  const db = path.join(home, 'a.db');
  createConvDb(db, { gens: [{ idx: 0, data: makeGenBlob({ requestId: 'one', input: 222 }) }] });
  const source = createAntigravitySource({ home, env: {} });
  const scan = () => source.scan({ extra: [home], force: true });
  assert.equal((await scan()).sources.length, 1);
  await fsp.writeFile(db, 'broken');
  const failed = await scan();
  assert.equal(failed.errors, 1);
  assert.equal(failed.sources[0]?.table.input[0], 222);
  await fsp.unlink(db);
  assert.equal((await scan()).sources.length, 0);
});

sqliteTest('a live SSH DB keeps unique cached local requests while the paired transcript is available', async (t) => {
  const home = await temp(t);
  const app = path.join(home, 'app');
  const conv = path.join(app, 'conversations');
  await fsp.mkdir(conv, { recursive: true });
  const sessionId = 'a3333333-4444-4555-8666-777777777777';
  const db = path.join(conv, sessionId + '.db');
  const gens = [100, 200].map((input, idx) => ({ idx, data: makeGenBlob({
    input, requestId: 'req-' + idx, cascadeId: sessionId, atSec: T0_SEC,
  }) }));
  createConvDb(db, { gens });
  const settings = { sshHosts: 'box' };
  const handlers = new Map();
  const orca = {
    host: { call: async () => ({ settings }) },
    panels: { handle: (name, fn) => handlers.set(name, fn), post() {} },
    log() {},
  };
  const status = () => ({ id: 'ssh:box', kind: 'ssh', state: 'ok' });
  const records = [{ key: 'antigravity:req-0', provider: 'antigravity', sessionId, ts: new Date(T0_MS).toISOString(), input: 100, output: 0, cacheRead: 0, cacheWrite: 0 }];
  const makeSshSource = () => ({ status, scan: async () => ({ records, status: status() }), close() {}, flush() {} });
  const scanner = createScanner({ home, env: { ANTIGRAVITY_APP_DATA_DIR: app }, threads: 0 });
  const worker = startWorker(orca, scanner, { now: () => new Date(T0_MS + 3600000), pollMs: 60000, home, makeSshSource });
  try {
    await worker.ready;
    const total = async () => (await handlers.get('usage.refresh')({ range: 'all' })).totals.input;
    assert.equal(await total(), 300);
    const writer = new DatabaseSync(db);
    try {
      writer.exec('BEGIN EXCLUSIVE');
      const file = await writeTranscript(path.join(app, 'brain', sessionId, '.system_generated', 'logs'), 125);
      assert.equal(await total(), 300);
      settings.sshHosts = '';
      assert.equal(await total(), 125);
      settings.sshHosts = 'box';
      assert.equal(await total(), 300);
      await fsp.unlink(file);
      assert.equal(await total(), 300);
    } finally {
      writer.close();
    }
    assert.equal(await total(), 300);
  } finally {
    await worker.stop();
  }
});

sqliteTest('a locked database with a cached snapshot skips the two-second busy wait', async (t) => {
  const home = await temp(t);
  const file = path.join(home, 'one.db');
  createConvDb(file, { gens: [{ idx: 0, data: makeGenBlob({ requestId: 'one', input: 222 }) }] });
  const source = createAntigravitySource({ home, env: {} });
  const scan = (force) => source.scan({ extra: [home], force });
  assert.equal((await scan(false)).sources[0].table.input[0], 222);
  const writer = new DatabaseSync(file);
  try {
    writer.exec('BEGIN EXCLUSIVE');
    const start = performance.now();
    for (const force of [true, false]) {
      const locked = await scan(force);
      assert.equal(locked.errors, 1);
      assert.equal(locked.sources[0].table.input[0], 222);
    }
    assert.ok(performance.now() - start < 2000, 'both scans should finish before one busy timeout');
  } finally {
    writer.close();
  }
  assert.equal((await scan(false)).errors, 0);
});

sqliteTest('a failed forced database read retries an unchanged key until recovery, even after restart', async (t) => {
  const home = await temp(t);
  const app = path.join(home, 'app');
  const conv = path.join(app, 'conversations');
  await fsp.mkdir(conv, { recursive: true });
  const sid = '33333333-4444-4555-8666-777777777777';
  const db = path.join(conv, sid + '.db');
  createConvDb(db, { gens: [{ idx: 0, data: makeGenBlob({ requestId: 'one', input: 100, cascadeId: sid }) }] });
  const file = await writeTranscript(path.join(app, 'brain', sid, '.system_generated', 'logs'), 300);
  const stamp = new Date(T0_MS);
  await fsp.utimes(db, stamp, stamp);
  const good = await fsp.readFile(db);
  const opts = { home, env: { ANTIGRAVITY_APP_DATA_DIR: app }, cacheFile: path.join(home, 'cache.json') };
  const source = createAntigravitySource(opts);
  const input = async (scanner, force = false) => (await scanner.scan({ force })).sources[0]?.table.input[0];
  assert.equal(await input(source), 100);
  await source.flush();
  await fsp.writeFile(db, Buffer.alloc(good.length, 1));
  await fsp.utimes(db, stamp, stamp);
  assert.equal(await input(source, true), 300);
  assert.equal(await input(source), 300);
  await source.flush();
  const restarted = createAntigravitySource(opts);
  assert.equal(await input(restarted), 300);
  await fsp.unlink(file);
  const failed = await restarted.scan();
  assert.equal(failed.errors, 1);
  assert.equal(failed.sources[0]?.table.input[0], 100);
  await fsp.writeFile(db, good);
  await fsp.utimes(db, stamp, stamp);
  const recovered = await restarted.scan();
  assert.equal(recovered.errors, 0);
  assert.equal(recovered.sources[0]?.table.input[0], 100);
});

sqliteTest('a listing failure preserves the unselected DB without displacing the last transcript', async (t) => {
  const home = await temp(t);
  const root = path.join(home, 'agy-sessions');
  const app = path.join(root, 'app');
  const conv = path.join(app, 'conversations');
  const sid = '33333333-4444-4555-8666-777777777777';
  await fsp.mkdir(conv, { recursive: true });
  const db = path.join(conv, sid + '.db');
  createConvDb(db, { gens: [{ idx: 0, data: makeGenBlob({ requestId: 'one', input: 222, cascadeId: sid }) }] });
  const file = await writeTranscript(path.join(app, 'brain', sid, '.system_generated', 'logs'));
  let blocked = false;
  const fs = { ...fsp, async readdir(dir, options) {
    if (blocked && dir === root) throw Object.assign(new Error('busy'), { code: 'EIO' });
    return fsp.readdir(dir, options);
  } };
  const opts = { home, env: { ORCA_USER_DATA_PATH: home }, fs, cacheFile: path.join(home, 'cache.json') };
  const source = createAntigravitySource(opts);
  const inputs = async (scanner) => (await scanner.scan()).sources.map((src) => src.table.input[0]);
  assert.deepEqual(await inputs(source), [222]);
  await fsp.writeFile(db, 'broken');
  assert.deepEqual(await inputs(source), [100]);
  await source.flush();
  assert.deepEqual((await source.scan({ disabled: [root] })).sources, []);
  await source.flush();
  const saved = JSON.parse(await fsp.readFile(opts.cacheFile, 'utf8'));
  assert.ok(saved.dbs[db]);
  delete saved.members;
  await fsp.writeFile(opts.cacheFile, JSON.stringify(saved));
  blocked = true;
  const offline = createAntigravitySource(opts);
  assert.deepEqual(await inputs(offline), [100]);
  await offline.flush();
  blocked = false;
  await fsp.unlink(file);
  const recovered = createAntigravitySource(opts);
  assert.deepEqual(await inputs(recovered), [222]);
  await fsp.unlink(db);
  assert.deepEqual(await inputs(recovered), []);
});

test('a partial Orca listing keeps only the failed subtree across restart', async (t) => {
  const home = await temp(t);
  const brain = (child) => path.join(home, 'agy-sessions', child, 'brain');
  const logs = (child) => path.join(brain(child), child, '.system_generated', 'logs');
  const first = await writeTranscript(logs('a'));
  await writeTranscript(logs('b'), 200);
  const removed = await writeTranscript(logs('c'), 300);
  let blocked = false;
  const fs = { ...fsp, async readdir(dir, options) {
    if (blocked && dir === brain('a')) throw Object.assign(new Error('busy'), { code: 'EIO' });
    return fsp.readdir(dir, options);
  } };
  const opts = { home, env: { ORCA_USER_DATA_PATH: home }, fs, cacheFile: path.join(home, 'cache.json') };
  const source = createAntigravitySource(opts);
  assert.equal((await source.scan()).sources.length, 3);
  blocked = true;
  await fsp.unlink(removed);
  await writeTranscript(logs('b'), 2222);
  const failed = await source.scan();
  assert.equal(failed.errors, 1);
  assert.deepEqual(failed.sources.map((s) => s.table.input[0]).sort(), [100, 2222]);
  await source.flush();
  const restarted = createAntigravitySource(opts);
  assert.equal((await restarted.scan()).sources.length, 2);
  blocked = false;
  await fsp.unlink(first);
  assert.equal((await restarted.scan()).sources.length, 1);
});

async function checkReplacement(t, fs) {
  const home = await temp(t);
  const file = await writeTranscript(home);
  const opts = { home, fs, env: {}, cacheFile: path.join(home, 'cache.json') };
  const source = createAntigravitySource(opts);
  await source.scan({ extra: [home] });
  await source.flush();
  await fsp.writeFile(file + '.new', transcriptLine({ input_tokens: 999 }) + '\n' + transcriptLine({ step_index: 2, input_tokens: 200 }) + '\n');
  await bumpMtime(file + '.new');
  await fsp.rename(file + '.new', file);
  const run = await createAntigravitySource(opts).scan({ extra: [home] });
  assert.deepEqual(run.sources[0].table.toRecords().map((r) => r.input), [999, 200]);
}

test('a larger replacement after restart rereads the revised prefix', (t) => checkReplacement(t, fsp));

test('a larger replacement rereads the prefix when the file ID is not reliable', async (t) => {
  const fs = { ...fsp, async stat(file, options) {
    const stat = await fsp.stat(file, options);
    if (file.endsWith('transcript.jsonl')) stat.ino = Number.MAX_SAFE_INTEGER + 1;
    return stat;
  } };
  await checkReplacement(t, fs);
});

test('a failed tail probe reports a warning and retries without losing previous usage', async (t) => {
  const home = await temp(t);
  const file = await writeTranscript(home);
  let blocked = false;
  const fs = { ...fsp, async open(...args) {
    const handle = await fsp.open(...args);
    if (blocked) handle.read = async () => { throw Object.assign(new Error('busy'), { code: 'EIO' }); };
    return handle;
  } };
  const source = createAntigravitySource({ home, env: {}, fs });
  const scan = () => source.scan({ extra: [home] });
  await scan();
  await fsp.appendFile(file, transcriptLine({ step_index: 2 }) + '\n');
  blocked = true;
  const failed = await scan();
  assert.equal(failed.errors, 1);
  assert.equal(failed.sources[0]?.table.length, 1);
  blocked = false;
  assert.equal((await scan()).sources[0].table.length, 2);
});

test('overlapping Codex and Antigravity folders do not reuse a source id', async (t) => {
  const home = await temp(t);
  const extra = path.join(home, 'backup', 'agy');
  await writeTranscript(extra);
  const scanner = createScanner({ home, env: {}, threads: 0 });
  scanner.setExtraRoots({ codex: [path.dirname(extra)], antigravity: [extra] });
  assert.equal((await scanner.scan()).records.length, 1);
});

test('unrelated standalone transcripts with the same filename retain both first steps', async (t) => {
  const home = await temp(t);
  const extra = ['a', 'b'].map((name) => path.join(home, name));
  await writeTranscript(extra[0]);
  await writeTranscript(extra[1], 200);
  const scanner = createScanner({ home, env: {}, threads: 0 });
  scanner.setExtraRoots({ antigravity: extra });
  assert.deepEqual((await scanner.scan()).records.toRecords().map((r) => r.input).sort(), [100, 200]);
});

test('a standalone brain listing error keeps the last report without enabling DB-only discovery', async (t) => {
  const home = await temp(t);
  const brain = path.join(home, '.gemini', 'antigravity', 'brain');
  await writeTranscript(path.join(brain, 'session', '.system_generated', 'logs'));
  let blocked = false;
  const fs = { ...fsp, async readdir(dir, options) {
    if (blocked && dir === brain) throw Object.assign(new Error('busy'), { code: 'EIO' });
    return fsp.readdir(dir, options);
  } };
  const source = createAntigravitySource({ home, env: {}, fs });
  assert.equal((await source.scan()).sources.length, 1);
  blocked = true;
  const failed = await source.scan();
  assert.equal(failed.errors, 1);
  assert.equal(failed.sources.length, 1);
});

sqliteTest('a renamed export yields to its declared conversation DB without losing other sessions', async (t) => {
  const home = await temp(t);
  const sid = '33333333-4444-4555-8666-777777777777';
  const other = '44444444-5555-4666-8777-888888888888';
  const db = path.join(home, sid + '.db');
  createConvDb(db, { gens: [{ idx: 0, data: makeGenBlob({ requestId: 'one', input: 111, cascadeId: sid }) }] });
  const file = path.join(home, 'export.jsonl');
  await fsp.writeFile(file, transcriptLine({ session_id: sid }) + '\n');
  const source = createAntigravitySource({ home, env: {} });
  const inputs = async () => (await source.scan({ extra: [home] })).sources.flatMap((s) => s.table.toRecords().map((r) => r.input)).sort();
  assert.deepEqual(await inputs(), [111]);
  await fsp.appendFile(file, transcriptLine({ session_id: other, input_tokens: 222 }) + '\n');
  assert.deepEqual(await inputs(), [111, 222]);
  await fsp.rename(file, path.join(home, sid + '.jsonl'));
  assert.deepEqual(await inputs(), [111, 222]);
  await fsp.unlink(db);
  assert.deepEqual(await inputs(), [1000, 222]);
});

test('a failed extra brain transcript stat retains its rows across restart until confirmed deletion', async (t) => {
  const home = await temp(t);
  const brain = path.join(home, 'brain');
  const file = await writeTranscript(path.join(brain, 'one', '.system_generated', 'logs'));
  let blocked = false;
  const fs = { ...fsp, async stat(name) {
    if (blocked && name === file) throw Object.assign(new Error('busy'), { code: 'EIO' });
    return fsp.stat(name);
  } };
  const opts = { home, env: {}, fs, cacheFile: path.join(home, 'cache.json') };
  const source = createAntigravitySource(opts);
  const extra = [brain];
  assert.equal((await source.scan({ extra })).sources.length, 1);
  blocked = true;
  const failed = await source.scan({ extra });
  assert.equal(failed.errors, 1);
  assert.equal(failed.sources.length, 1);
  assert.equal(failed.folders.find((f) => f.path === brain).state, 'warning');
  await source.flush();
  const restarted = createAntigravitySource(opts);
  assert.equal((await restarted.scan({ extra })).sources.length, 1);
  blocked = false;
  await fsp.unlink(file);
  assert.equal((await restarted.scan({ extra })).sources.length, 0);
});

test('a failed tail data read survives restart and retries the complete transcript', async (t) => {
  const home = await temp(t);
  const file = await writeTranscript(home);
  let blocked = false;
  const fs = { ...fsp, async open(...args) {
    const handle = await fsp.open(...args);
    const read = handle.read.bind(handle);
    handle.read = async (...params) => {
      if (blocked && params[2] !== 1) throw Object.assign(new Error('busy'), { code: 'EIO' });
      return read(...params);
    };
    return handle;
  } };
  const opts = { home, env: {}, fs, cacheFile: path.join(home, 'cache.json') };
  const extra = [home];
  const source = createAntigravitySource(opts);
  await source.scan({ extra });
  await fsp.appendFile(file, transcriptLine({ step_index: 2 }) + '\n');
  blocked = true;
  assert.equal((await source.scan({ extra })).sources[0]?.table.length, 1);
  await source.flush();
  const restarted = createAntigravitySource(opts);
  assert.equal((await restarted.scan({ extra })).sources[0]?.table.length, 1);
  blocked = false;
  assert.equal((await restarted.scan({ extra })).sources[0]?.table.length, 2);
});

test('an unreadable extra root keeps direct files even if layout probes also fail', async (t) => {
  const home = await temp(t);
  const dir = path.join(home, 'exports');
  const file = await writeTranscript(dir);
  let blocked = false;
  const deny = () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); };
  const fs = { ...fsp,
    stat: async (name) => blocked && name.startsWith(dir + path.sep) ? deny() : fsp.stat(name),
    readdir: async (name, opts) => blocked && name === dir ? deny() : fsp.readdir(name, opts),
  };
  const opts = { home, env: {}, fs, cacheFile: path.join(home, 'cache.json') };
  const extra = [dir];
  const source = createAntigravitySource(opts);
  await source.scan({ extra });
  blocked = true;
  const failed = await source.scan({ extra });
  assert.equal(failed.errors, 1);
  assert.equal(failed.sources.length, 1);
  await source.flush();
  const restarted = createAntigravitySource(opts);
  assert.equal((await restarted.scan({ extra })).sources.length, 1);
  blocked = false;
  await fsp.unlink(file);
  assert.equal((await restarted.scan({ extra })).sources.length, 0);
});

test('overlapping exports retain unique steps and later appends in either folder order', async (t) => {
  const home = await temp(t);
  const dirs = ['a', 'b'].map((name) => path.join(home, name));
  const sid = '33333333-4444-4555-8666-777777777777';
  const line = (step) => transcriptLine({ session_id: sid, step_index: step, input_tokens: step * 100 }) + '\n';
  for (const dir of dirs) await fsp.mkdir(dir);
  await fsp.writeFile(path.join(dirs[0], 'first.jsonl'), line(1));
  const second = path.join(dirs[1], 'second.jsonl');
  await fsp.writeFile(second, line(1) + line(2));
  const scanner = createScanner({ home, env: {}, threads: 0 });
  const inputs = async (antigravity) => {
    scanner.setExtraRoots({ antigravity });
    return (await scanner.scan({ force: true })).records.toRecords().map((r) => r.input).sort();
  };
  assert.deepEqual(await inputs(dirs), [100, 200]);
  assert.deepEqual(await inputs([...dirs].reverse()), [100, 200]);
  await fsp.appendFile(second, line(3));
  assert.deepEqual(await inputs(dirs), [100, 200, 300]);
});

sqliteTest('overlapping database snapshots contribute every unique request in either order', async (t) => {
  const home = await temp(t);
  const dirs = ['a', 'b'].map((name) => path.join(home, name));
  const sid = '33333333-4444-4555-8666-777777777777';
  const row = (idx) => ({ idx, data: makeGenBlob({ requestId: 'req-' + idx, cascadeId: sid, input: 100 * idx }) });
  const file = (dir) => path.join(dir, sid + '.db');
  for (const dir of dirs) await fsp.mkdir(dir);
  createConvDb(file(dirs[0]), { gens: [row(1)] });
  createConvDb(file(dirs[1]), { gens: [row(1), row(2)] });
  const scanner = createScanner({ home, env: {}, threads: 0 });
  const inputs = async (antigravity) => {
    scanner.setExtraRoots({ antigravity });
    return (await scanner.scan({ force: true })).records.toRecords().map((r) => r.input).sort();
  };
  assert.deepEqual(await inputs(dirs), [100, 200]);
  assert.deepEqual(await inputs([...dirs].reverse()), [100, 200]);
  const db = new DatabaseSync(file(dirs[1]));
  const { idx, data } = row(3);
  db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(idx, data, data.length);
  db.close();
  assert.deepEqual(await inputs(dirs), [100, 200, 300]);
});

const linkDir = (target, link) => fsp.symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir');

sqliteTest('a legacy cache under a linked app directory survives an unreadable database on upgrade', async (t) => {
  const home = await temp(t);
  const app = path.join(home, 'app');
  const target = path.join(home, 'target');
  const conv = path.join(target, 'conversations');
  await fsp.mkdir(conv, { recursive: true });
  await linkDir(target, app);
  const db = path.join(conv, 'one.db');
  const alias = path.join(app, 'conversations', 'one.db');
  createConvDb(db, { gens: [{ idx: 0, data: makeGenBlob({ requestId: 'one', input: 100 }) }] });
  const opts = { home, env: { ANTIGRAVITY_APP_DATA_DIR: app }, cacheFile: path.join(home, 'cache.json') };
  const initial = createAntigravitySource(opts);
  await initial.scan();
  await initial.flush();
  const { version, dbs } = JSON.parse(await fsp.readFile(opts.cacheFile, 'utf8'));
  await fsp.writeFile(opts.cacheFile, JSON.stringify({ version, dbs: { [alias]: dbs[db] } }));
  await fsp.writeFile(db, 'broken');
  const upgraded = createAntigravitySource(opts);
  const failed = await upgraded.scan();
  assert.equal(failed.errors, 1);
  assert.equal(failed.sources[0]?.table.input[0], 100);
  await upgraded.flush();
  assert.deepEqual(Object.keys(JSON.parse(await fsp.readFile(opts.cacheFile, 'utf8')).dbs), [db]);
  const restarted = createAntigravitySource(opts);
  assert.equal((await restarted.scan()).sources[0]?.table.input[0], 100);
  await fsp.unlink(db);
  assert.equal((await restarted.scan()).sources.length, 0);
});

sqliteTest('failed linked brain and conversations listings retain their resolved sources across restart', async (t) => {
  const home = await temp(t);
  const root = path.join(home, 'app');
  const brain = path.join(home, 'external-brain');
  const conv = path.join(home, 'external-conversations');
  await fsp.mkdir(root);
  await fsp.mkdir(conv);
  await writeTranscript(path.join(brain, 'one', '.system_generated', 'logs'));
  createConvDb(path.join(conv, 'two.db'), { gens: [{ idx: 0, data: makeGenBlob({ requestId: 'two' }) }] });
  await linkDir(brain, path.join(root, 'brain'));
  await linkDir(conv, path.join(root, 'conversations'));
  let blocked = false;
  const fs = { ...fsp, async readdir(dir, opts) {
    if (blocked && path.dirname(dir) === root) throw Object.assign(new Error('busy'), { code: 'EIO' });
    return fsp.readdir(dir, opts);
  } };
  const opts = { home, env: { ANTIGRAVITY_APP_DATA_DIR: root }, fs, cacheFile: path.join(home, 'cache.json') };
  const source = createAntigravitySource(opts);
  assert.equal((await source.scan()).sources.length, 2);
  blocked = true;
  const failed = await source.scan();
  assert.equal(failed.errors, 1);
  assert.equal(failed.sources.length, 2);
  await source.flush();
  assert.equal((await createAntigravitySource(opts).scan()).sources.length, 2);
});

test('extra roots discover linked session and app-data children without counting a direct alias twice', async (t) => {
  const home = await temp(t);
  const brain = path.join(home, 'exports');
  const direct = path.join(home, 'external');
  const app = path.join(home, 'app');
  await fsp.mkdir(brain);
  await writeTranscript(path.join(direct, '.system_generated', 'logs'));
  await writeTranscript(path.join(app, 'brain', 'two', '.system_generated', 'logs'), 200);
  await linkDir(direct, path.join(brain, 'one'));
  await linkDir(app, path.join(brain, 'hash'));
  const source = createAntigravitySource({ home, env: {} });
  assert.equal((await source.scan({ extra: [brain] })).sources.length, 2);
  assert.equal((await source.scan({ extra: [direct, brain] })).sources.length, 2);
});

test('denied traversal of a linked session keeps its snapshot through restart until deletion', async (t) => {
  const home = await temp(t);
  const app = path.join(home, 'app');
  const brain = path.join(app, 'brain');
  const target = path.join(home, 'target');
  const link = path.join(brain, 'a3333333-4444-4555-8666-777777777777');
  await fsp.mkdir(brain, { recursive: true });
  const file = await writeTranscript(path.join(target, '.system_generated', 'logs'));
  await linkDir(target, link);
  let blocked = false;
  const guard = (fn) => async (name, ...args) => {
    if (blocked && name.startsWith(link + path.sep)) throw Object.assign(new Error('denied'), { code: 'EACCES' });
    return fn(name, ...args);
  };
  const fs = { ...fsp, realpath: guard(fsp.realpath), stat: guard(fsp.stat) };
  const opts = { home, env: { ANTIGRAVITY_APP_DATA_DIR: app }, fs, cacheFile: path.join(home, 'cache.json') };
  const source = createAntigravitySource(opts);
  assert.equal((await source.scan()).sources[0].id, file);
  await source.flush();
  blocked = true;
  await fsp.writeFile(file, transcriptLine({ input_tokens: 999 }) + '\n');
  await bumpMtime(file);
  const failed = await source.scan();
  assert.equal(failed.errors, 1);
  assert.equal(failed.sources[0]?.table.input[0], 100);
  await source.flush();
  const restarted = createAntigravitySource(opts);
  assert.equal((await restarted.scan()).sources[0]?.table.input[0], 100);
  blocked = false;
  assert.equal((await restarted.scan()).sources[0]?.table.input[0], 999);
  await fsp.unlink(file);
  assert.equal((await restarted.scan()).sources.length, 0);
});

test('a non-usage append updates which finished transcript copy is newest', async (t) => {
  const home = await temp(t);
  const session_id = 'a3333333-4444-4555-8666-777777777777';
  const a = path.join(home, 'a.jsonl');
  const b = path.join(home, 'b.jsonl');
  await fsp.writeFile(a, transcriptLine({ session_id, input_tokens: 100 }) + '\n');
  await fsp.writeFile(b, transcriptLine({ session_id, input_tokens: 999 }) + '\n');
  await bumpMtime(a);
  const opts = { home, env: {}, cacheFile: path.join(home, 'cache.json') };
  const input = async (source) => (await source.scan({ extra: [home] })).sources[0]?.table.input[0];
  const source = createAntigravitySource(opts);
  assert.equal(await input(source), 100);
  await fsp.appendFile(b, '{}\n');
  await bumpMtime(b);
  assert.equal(await input(source), 999);
  await source.flush();
  assert.equal(await input(createAntigravitySource(opts)), 999);
});

test('a renamed transcript link shares the resolved session UUID with its backup', async (t) => {
  const home = await temp(t);
  const sid = 'a3333333-4444-4555-8666-777777777777';
  const file = await writeTranscript(path.join(home, 'brain', sid, '.system_generated', 'logs'));
  const alias = path.join(home, 'exports');
  const backup = path.join(home, 'backup');
  await fsp.mkdir(alias);
  await fsp.mkdir(backup);
  try {
    await fsp.symlink(file, path.join(alias, 'export.jsonl'), 'file');
  } catch (error) {
    if (error.code === 'EPERM') return t.skip('file symlinks unavailable');
    throw error;
  }
  await fsp.copyFile(file, path.join(backup, sid + '.jsonl'));
  const opts = { home, env: {}, threads: 0, cacheFile: path.join(home, 'cache.json') };
  for (const antigravity of [[alias, backup], [backup, alias]]) {
    const scanner = createScanner(opts);
    scanner.setExtraRoots({ antigravity });
    const result = await scanner.scan();
    assert.deepEqual(result.records.toRecords().map((row) => [row.sessionId, row.input]), [[sid, 100]]);
    await scanner.flush();
  }
});

test('completed steps win across transcript copies in either order and after restart', async (t) => {
  const home = await temp(t);
  const dirs = ['a', 'b'].map((name) => path.join(home, name));
  const sid = 'a3333333-4444-4555-8666-777777777777';
  const line = (step_index, status, input_tokens) => transcriptLine({ session_id: sid, step_index, status, input_tokens }) + '\n';
  for (const dir of dirs) await fsp.mkdir(dir);
  const file = (dir) => path.join(dir, 'export.jsonl');
  await fsp.writeFile(file(dirs[0]), line(1, 'RUNNING', 100) + line(2, 'DONE', 222));
  await fsp.writeFile(file(dirs[1]), line(1, 'RUNNING', 100) + line(2, 'RUNNING', 200));
  const opts = { home, env: {}, threads: 0, cacheFile: path.join(home, 'cache.json') };
  const inputs = async (scanner, antigravity) => {
    scanner.setExtraRoots({ antigravity });
    return (await scanner.scan({ force: true })).records.toRecords().map((r) => r.input).sort();
  };
  const scanner = createScanner(opts);
  assert.deepEqual(await inputs(scanner, dirs), [100, 222]);
  await fsp.appendFile(file(dirs[1]), line(1, 'DONE', 999));
  assert.deepEqual(await inputs(scanner, dirs), [222, 999]);
  assert.deepEqual(await inputs(scanner, [...dirs].reverse()), [222, 999]);
  await scanner.flush();
  assert.deepEqual(await inputs(createScanner(opts), dirs), [222, 999]);
});

test('transcript step identity ignores UUID case', () => {
  const sid = 'a3333333-4444-4555-8666-777777777777';
  const rows = parseAntigravityTranscript([sid, sid.toUpperCase()].map((session_id) => transcriptLine({ session_id })).join('\n'));
  assert.equal(rows.length, 1);
});

test('an overlapping refresh also replaces the snapshot of a root that cannot list', async (t) => {
  const home = await temp(t);
  const root = path.join(home, 'agy-sessions');
  const session = path.join(root, 'hash', 'brain', 'one');
  const file = await writeTranscript(path.join(session, '.system_generated', 'logs'));
  let blocked = false;
  const fs = { ...fsp, async readdir(dir, options) {
    if (blocked && dir === root) throw Object.assign(new Error('busy'), { code: 'EIO' });
    return fsp.readdir(dir, options);
  } };
  const source = createAntigravitySource({ home, env: { ORCA_USER_DATA_PATH: home }, fs });
  const inputs = async (extra) => (await source.scan({ extra })).sources.map((s) => s.table.input[0]);
  assert.deepEqual(await inputs([]), [100]);
  blocked = true;
  await fsp.writeFile(file, transcriptLine({ input_tokens: 999 }) + '\n');
  await bumpMtime(file);
  assert.deepEqual(await inputs([session]), [999]);
  assert.deepEqual(await inputs([]), [999]);
});

test('an unreadable copy retains its unique steps alongside a live export', async (t) => {
  const home = await temp(t);
  const dirs = ['a', 'b'].map((name) => path.join(home, name));
  const sid = 'a3333333-4444-4555-8666-777777777777';
  let blocked = false;
  const fs = { ...fsp, async readdir(dir, options) {
    if (blocked && dir === dirs[1]) throw Object.assign(new Error('busy'), { code: 'EIO' });
    return fsp.readdir(dir, options);
  } };
  for (const [i, dir] of dirs.entries()) {
    await fsp.mkdir(dir);
    await fsp.writeFile(path.join(dir, 'export.jsonl'), transcriptLine({ session_id: sid, step_index: i }) + '\n');
  }
  const source = createAntigravitySource({ home, env: {}, fs });
  const count = async () => (await source.scan({ extra: dirs })).sources.reduce((n, src) => n + src.table.length, 0);
  assert.equal(await count(), 2);
  blocked = true;
  assert.equal(await count(), 2);
});
