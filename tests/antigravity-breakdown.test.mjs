import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { buildCatalog } from '../src/core/catalog.mjs';
import { BUNDLED } from '../src/core/catalog-data.mjs';
import { NameDict } from '../src/core/table.mjs';
import { analyzeBreakdown } from '../src/core/breakdown/analyze.mjs';
import { EXPLAIN_MARKER } from '../src/core/breakdown/claude-events.mjs';
import { buildExplainPrompt } from '../src/core/breakdown/explain.mjs';
import { readAntigravityDb } from '../src/node/antigravity-db.mjs';
import { createDigestScanner } from '../src/node/digest-scan.mjs';

const encoder = new TextEncoder();
const bytes = (text) => encoder.encode(text);
const BASE_MS = Date.UTC(2026, 11, 19, 10, 0, 0);
const MODEL = 'gemini-4-neon';

const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
};
const varint = (value) => {
  const out = [];
  do {
    let b = value % 128;
    value = Math.floor(value / 128);
    if (value) b += 128;
    out.push(b);
  } while (value);
  return Uint8Array.from(out);
};
const field = (num, wire, value) => concat(varint(num * 8 + wire),
  wire === 2 ? concat(varint(value.length), value) : varint(value));
const str = (num, value) => field(num, 2, bytes(value));
const msg = (num, value) => field(num, 2, value);
const kv = (key, value) => concat(str(1, key), str(2, value));
const timestamp = (ms) => concat(field(1, 0, Math.floor(ms / 1000)), field(2, 0, ms % 1000 * 1e6));

function stepMetadata(createdAtMs, tool) {
  const fields = [msg(1, timestamp(createdAtMs))];
  if (tool) fields.push(msg(4, concat(str(1, tool.callId ?? ''), str(2, tool.toolName ?? ''), str(3, tool.argsJson ?? ''))));
  return concat(...fields);
}

function step(idx, step_type, tool = null, payload = bytes('private payload'), createdAtMs = BASE_MS + idx * 1000) {
  return { idx, step_type, metadata: stepMetadata(createdAtMs, tool), step_payload: payload };
}

function generation({ idx = 0, requestId = `request-${idx}`, stepIndices = [], timeMs = BASE_MS + idx * 1000,
  usage = [1_000_000, 100_000, 0, 0], sessionId = 'session-db' } = {}) {
  const usageBytes = concat(field(2, 0, usage[0]), field(3, 0, usage[1]), field(4, 0, usage[2]), field(5, 0, usage[3]));
  const stepIndex = stepIndices.length > 0 ? stepIndices[stepIndices.length - 1] : -1;
  const inner = [
    msg(4, usageBytes),
    str(19, MODEL),
    msg(9, msg(4, timestamp(timeMs))),
    msg(20, kv('cascade_id', sessionId)),
    msg(20, kv('request_id', requestId)),
    msg(20, kv('last_step_index', String(stepIndex))),
  ];
  return { idx, data: concat(msg(1, concat(...inner)), ...stepIndices.map((index) => field(2, 0, index))) };
}

function trajectory(sessionId) {
  return concat(
    msg(1, str(1, 'file:///work/private-project')),
    msg(2, timestamp(BASE_MS)),
    str(6, sessionId),
  );
}

function addGeneration(db, row) {
  db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(row.idx, row.data);
}

function addStep(db, row) {
  db.prepare('INSERT INTO steps (idx, step_type, metadata, step_payload) VALUES (?, ?, ?, ?)')
    .run(row.idx, row.step_type, row.metadata, row.step_payload);
}

function createConversation(dbPath, { sessionId, steps = [], generations = [], wal = false, keepOpen = false }) {
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE trajectory_metadata_blob (data BLOB);
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB, step_payload BLOB)`);
  if (wal) {
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA wal_autocheckpoint = 0');
  }
  db.prepare('INSERT INTO trajectory_metadata_blob (data) VALUES (?)').run(trajectory(sessionId));
  for (const row of steps) addStep(db, row);
  for (const row of generations) addGeneration(db, row);
  if (keepOpen) return db;
  db.close();
  return null;
}

async function workspace(t) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'antigravity-breakdown-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const agDir = path.join(root, 'antigravity');
  const conversations = path.join(agDir, 'conversations');
  await fsp.mkdir(conversations, { recursive: true });
  return { root, home, agDir, conversations, cacheDir: path.join(root, 'digests') };
}

function makeScanner(t, w, loadSqlite = async () => ({ DatabaseSync })) {
  const scanner = createDigestScanner({
    cacheDir: w.cacheDir,
    home: w.home,
    env: { HOME: w.home, ANTIGRAVITY_APP_DATA_DIR: w.agDir },
    platform: 'linux',
    threads: 0,
    loadSqlite,
  });
  t.after(() => scanner.close());
  return scanner;
}

async function shardNames(cacheDir) {
  const names = await fsp.readdir(cacheDir).catch((error) => {
    if (error?.code === 'ENOENT') return [];
    throw error;
  });
  return names.filter((name) => name.endsWith('.json') && !name.endsWith('.state.json'));
}

async function shardText(cacheDir) {
  const names = await shardNames(cacheDir);
  const texts = await Promise.all(names.map((name) => fsp.readFile(path.join(cacheDir, name), 'utf8')));
  return texts.join('\n');
}

function rowsOf(digest) {
  if (Array.isArray(digest.rows)) return digest.rows;
  const rows = [];
  for (let at = 0; at < digest.rows.length; at += 12) rows.push(Array.from(digest.rows.slice(at, at + 12)));
  return rows;
}

async function breakdownFor(dbPath, scan) {
  const { status, table } = await readAntigravityDb({ fs: fsp, path: dbPath, names: new NameDict() });
  assert.equal(status, 'ok');
  return analyzeBreakdown({
    records: table,
    digests: scan.digests,
    files: scan.files,
    catalog: buildCatalog(BUNDLED),
    range: '7d',
    now: new Date(BASE_MS + 3600_000),
  });
}

function assertReconciled(view) {
  assert.ok(Math.abs(view.totals.analysedUsd - view.totals.usageUsd) < 1e-9);
  assert.ok(Math.abs(view.buckets.reduce((sum, bucket) => sum + bucket.usd, 0) - view.totals.usageUsd) < 1e-9);
  assert.deepEqual(view.totals.notAnalysed, []);
}

test('Antigravity Breakdown covers every bucket and tool with exact, privacy-safe reconciliation', async (t) => {
  const w = await workspace(t);
  const dbPath = path.join(w.conversations, 'session-a.db');
  const tools = [
    step(1, 132, { callId: 'read', toolName: 'read_file', argsJson: '{"Path":"src/read.js"}' }),
    step(5, 132, { callId: 'edit', toolName: 'edit_file', argsJson: '{"Path":"src/edit.js"}' }),
    step(6, 132, { callId: 'write', toolName: 'write_file', argsJson: '{"Path":"src/write.js"}' }),
    step(7, 132, { callId: 'shell', toolName: 'run_command', argsJson: '{"CommandLine":"git commit -m private-command-text"}' }),
    step(8, 132, { callId: 'mcp', toolName: 'call_mcp_tool', argsJson: '{"ServerName":"private-server","Input":"private query"}' }),
    step(9, 132, { callId: 'web', toolName: 'search_web', argsJson: '{"Query":"private search query"}' }),
    step(10, 132, { callId: 'agent', toolName: 'invoke_subagent', argsJson: '{"TypeName":"reviewer","Prompt":"private prompt"}' }),
    step(11, 132, { callId: 'unknown', toolName: 'unknown_tool', argsJson: '{"Secret":"private unknown"}' }),
  ];
  createConversation(dbPath, {
    sessionId: 'session-a',
    steps: [
      tools[0],
      step(2, 14, null, bytes('private user prompt')),
      step(3, 101, null, bytes('private injected payload')),
      step(4, 15),
      ...tools.slice(1),
      step(12, 15),
      step(13, 23, null, bytes('private compaction payload')),
    ],
    generations: [
      generation({ idx: 0, stepIndices: [1], sessionId: 'session-a', usage: [1_000_000, 100_000, 0, 0] }),
      generation({ idx: 1, stepIndices: [4], sessionId: 'session-a', usage: [100_000, 50_000, 0, 1_200_000] }),
      generation({ idx: 2, stepIndices: [12], sessionId: 'session-a', usage: [100_000, 50_000, 0, 1_400_000] }),
      generation({ idx: 3, stepIndices: [13], sessionId: 'session-a', usage: [200_000, 50_000, 0, 0] }),
    ],
  });

  const scan = await makeScanner(t, w).scan();
  assert.equal(scan.digests.length, 1);
  assert.equal(scan.files[0].state, 'ok');
  const digest = scan.digests[0].digest;
  const rows = rowsOf(digest);
  const toolTargets = new Set(rows.filter((row) => row[3] === 1).map((row) => digest.targets[row[4]][0]));
  assert.deepEqual([...toolTargets].sort(), [
    'agent:reviewer',
    'command:$ git commit',
    'file:src/edit.js',
    'file:src/read.js',
    'file:src/write.js',
    'mcp:private-server',
    'tool:unknown_tool',
    'web:(web search)',
  ]);

  const view = await breakdownFor(dbPath, scan);
  assertReconciled(view);
  assert.deepEqual(view.buckets.map((bucket) => bucket.key).sort(), [
    'compaction', 'injected', 'messages', 'output', 'replies', 'startup', 'tools',
  ]);

  const json = await shardText(w.cacheDir);
  assert.ok(json.length > 0);
  for (const secret of [
    'private user prompt', 'private payload', 'private injected payload', 'private compaction payload',
    'private-command-text', 'private query', 'private search query', 'private prompt', 'private unknown', EXPLAIN_MARKER,
  ]) {
    assert.equal(json.includes(secret), false, `shard leaked ${secret}`);
  }
});

test('subagent generation session ID wins over parent trajectory metadata', async (t) => {
  const w = await workspace(t);
  const parentPath = path.join(w.conversations, 'parent-session.db');
  const subagentPath = path.join(w.conversations, 'subagent-session.db');
  createConversation(parentPath, {
    sessionId: 'parent-session',
    steps: [step(1, 15)],
    generations: [generation({ idx: 0, stepIndices: [1], sessionId: 'parent-session' })],
  });
  createConversation(subagentPath, {
    sessionId: 'parent-session',
    steps: [step(1, 15)],
    generations: [generation({ idx: 0, stepIndices: [1], sessionId: 'subagent-session', requestId: 'subagent-request' })],
  });

  const scan = await makeScanner(t, w).scan();
  assert.equal(scan.digests.length, 2);
  assert.deepEqual(scan.digests.map((entry) => entry.sessionId).sort(), ['parent-session', 'subagent-session']);
  assert.equal(scan.digests.find((entry) => entry.sessionId === 'subagent-session').digest.sessionId, 'subagent-session');

  for (const dbPath of [parentPath, subagentPath]) {
    const ownDigests = scan.digests.filter((entry) => entry.path === dbPath);
    const view = await breakdownFor(dbPath, { ...scan, digests: ownDigests });
    assertReconciled(view);
    assert.equal(view.health.dedupeUsd, 0);
  }
});

test('repeat-reads clears a file after edit_file and large-results clears the USD threshold', async (t) => {
  const w = await workspace(t);
  const dbPath = path.join(w.conversations, 'findings.db');
  createConversation(dbPath, {
    sessionId: 'findings',
    steps: [
      step(1, 15),
      step(2, 132, { callId: 'a1', toolName: 'read_file', argsJson: '{"Path":"src/repeat.js"}' }),
      step(3, 132, { callId: 'a2', toolName: 'read_file', argsJson: '{"Path":"src/repeat.js"}' }, bytes('private large result '.repeat(2000))),
      step(4, 132, { callId: 'b1', toolName: 'read_file', argsJson: '{"Path":"src/edited.js"}' }),
      step(5, 132, { callId: 'b-edit', toolName: 'edit_file', argsJson: '{"Path":"src/edited.js"}' }),
      step(6, 132, { callId: 'b2', toolName: 'read_file', argsJson: '{"Path":"src/edited.js"}' }),
      step(7, 15),
    ],
    generations: [
      generation({ idx: 0, stepIndices: [1], sessionId: 'findings', usage: [5_000_000, 200_000, 0, 0] }),
      generation({ idx: 1, stepIndices: [7], sessionId: 'findings', usage: [1_000_000, 100_000, 0, 5_500_000] }),
    ],
  });

  const scan = await makeScanner(t, w).scan();
  const digest = scan.digests[0].digest;
  const repeated = new Set(rowsOf(digest).filter((row) => row[6] === 1).map((row) => digest.targets[row[4]][0]));
  assert.deepEqual([...repeated], ['file:src/repeat.js']);

  const view = await breakdownFor(dbPath, scan);
  assertReconciled(view);
  const repeats = view.findings.filter((finding) => finding.kind === 'repeat-reads');
  assert.equal(repeats.length, 1);
  assert.equal(repeats[0].harness, 'antigravity');
  assert.equal(repeats[0].where.key, 'file:src/repeat.js');
  const large = view.findings.find((finding) => finding.kind === 'large-results');
  assert.ok(large);
  assert.equal(large.harness, 'antigravity');
  assert.ok(large.usd >= Math.max(1, 0.005 * view.totals.analysedUsd));
  // A step index is not a byte offset into the database, so Explain must get no excerpt commands.
  for (const finding of [large, repeats[0]]) {
    assert.deepEqual(finding.evidence, []);
    const { prompt } = buildExplainPrompt(finding, { harnessLabel: 'Antigravity' });
    assert.ok(!prompt.includes('node -e'));
    assert.ok(!prompt.includes('findings.db'));
    assert.match(prompt, /There are no transcript excerpts/);
  }
});

test('protobuf-wrapped EXPLAIN_MARKER contributes health spend and suppresses findings', async (t) => {
  const w = await workspace(t);
  const dbPath = path.join(w.conversations, 'explain.db');
  createConversation(dbPath, {
    sessionId: 'explain',
    steps: [
      step(1, 14, null, msg(3, bytes(`${EXPLAIN_MARKER}\nprivate explain secret`))),
      step(2, 132, { callId: 'x1', toolName: 'read_file', argsJson: '{"Path":"src/repeat.js"}' }),
      step(3, 132, { callId: 'x2', toolName: 'read_file', argsJson: '{"Path":"src/repeat.js"}' }, bytes('private explain result '.repeat(2000))),
      step(4, 15),
    ],
    generations: [
      generation({ idx: 0, stepIndices: [1], sessionId: 'explain', usage: [4_000_000, 100_000, 0, 0] }),
      generation({ idx: 1, stepIndices: [4], sessionId: 'explain', usage: [1_000_000, 100_000, 0, 4_500_000] }),
    ],
  });

  const scan = await makeScanner(t, w).scan();
  assert.equal(scan.digests[0].digest.explain, true);
  const view = await breakdownFor(dbPath, scan);
  assertReconciled(view);
  assert.ok(view.health.explainUsd > 0);
  assert.ok(Math.abs(view.health.explainUsd - view.totals.analysedUsd) < 1e-9);
  assert.deepEqual(view.findings, []);
  const json = await shardText(w.cacheDir);
  assert.equal(json.includes(EXPLAIN_MARKER), false);
  assert.equal(json.includes('private explain secret'), false);
});

test('digest shards survive restart, invalidate on WAL appends, and survive a disabled folder', async (t) => {
  const w = await workspace(t);
  const dbPath = path.join(w.conversations, 'cache.db');
  const writer = createConversation(dbPath, {
    sessionId: 'cache',
    steps: [step(1, 15)],
    generations: [generation({ idx: 0, stepIndices: [1], sessionId: 'cache' })],
    wal: true,
    keepOpen: true,
  });
  t.after(() => writer.close());
  let sqliteLoads = 0;
  const loadSqlite = async () => {
    sqliteLoads++;
    return { DatabaseSync };
  };

  const firstScanner = makeScanner(t, w, loadSqlite);
  const first = await firstScanner.scan();
  assert.equal(first.digests[0].digest.requests, 1);
  assert.equal(sqliteLoads, 1);
  assert.equal((await shardNames(w.cacheDir)).length, 1);
  await firstScanner.close();

  const scanner = makeScanner(t, w, loadSqlite);
  const cached = await scanner.scan();
  assert.equal(sqliteLoads, 1, 'an unchanged shard must not reopen SQLite after restart');
  assert.deepEqual(cached.digests[0].digest, first.digests[0].digest);

  addStep(writer, step(2, 15));
  addGeneration(writer, generation({ idx: 1, stepIndices: [2], sessionId: 'cache', usage: [2_000_000, 200_000, 0, 0] }));
  assert.ok((await fsp.stat(`${dbPath}-wal`)).size > 0);
  const changed = await scanner.scan();
  assert.equal(sqliteLoads, 2, 'a WAL append must invalidate the old shard');
  assert.equal(changed.digests[0].digest.requests, 2);
  assert.ok(changed.digests[0].digest.totalTokens > first.digests[0].digest.totalTokens);

  const disabled = await scanner.scan({ extra: { disabled: [w.conversations] } });
  assert.deepEqual(disabled.digests, []);
  assert.deepEqual(disabled.files, []);
  assert.equal((await shardNames(w.cacheDir)).length, 1, 'disabling must retain the shard');

  const restored = await scanner.scan();
  assert.equal(sqliteLoads, 2, 're-enabling an unchanged database must reuse its shard');
  assert.equal(restored.digests[0].digest.requests, 2);
});

test('since skips old databases unless sessions explicitly selects them', async (t) => {
  const w = await workspace(t);
  const dbPath = path.join(w.conversations, 'selected.db');
  createConversation(dbPath, {
    sessionId: 'selected',
    steps: [step(1, 15)],
    generations: [generation({ idx: 0, stepIndices: [1], sessionId: 'selected' })],
  });
  let sqliteLoads = 0;
  const scanner = makeScanner(t, w, async () => {
    sqliteLoads++;
    return { DatabaseSync };
  });
  const since = Date.now() + 60_000;
  const old = await scanner.scan({ since });
  assert.deepEqual(old.digests, []);
  assert.equal(old.files[0].state, 'old');
  assert.equal(sqliteLoads, 0);

  const selected = await scanner.scan({ since, sessions: new Set(['selected']) });
  assert.equal(selected.files[0].state, 'ok');
  assert.equal(selected.digests.length, 1);
  assert.equal(sqliteLoads, 1);
});

test('zero-byte databases create no shard and vanished databases remove theirs', async (t) => {
  const w = await workspace(t);
  const dbPath = path.join(w.conversations, 'good.db');
  const emptyPath = path.join(w.conversations, 'empty.db');
  createConversation(dbPath, {
    sessionId: 'good',
    steps: [step(1, 15)],
    generations: [generation({ idx: 0, stepIndices: [1], sessionId: 'good' })],
  });
  await fsp.writeFile(emptyPath, '');

  const scanner = makeScanner(t, w);
  const first = await scanner.scan();
  assert.equal(first.digests.length, 1);
  assert.equal(first.files.find((file) => file.path === emptyPath).state, 'ok');
  assert.equal((await shardNames(w.cacheDir)).length, 1, 'the zero-byte database must not be persisted');

  await fsp.unlink(dbPath);
  const vanished = await scanner.scan();
  assert.deepEqual(vanished.digests, []);
  assert.equal(vanished.files.length, 1);
  assert.equal(vanished.files[0].path, emptyPath);
  assert.deepEqual(await shardNames(w.cacheDir), []);
});

test('unsupported SQLite leaves the session not analysed for the antigravity reason', async (t) => {
  const w = await workspace(t);
  const dbPath = path.join(w.conversations, 'unsupported.db');
  createConversation(dbPath, {
    sessionId: 'unsupported',
    steps: [step(1, 15)],
    generations: [generation({ idx: 0, stepIndices: [1], sessionId: 'unsupported' })],
  });
  const scanner = makeScanner(t, w, () => Promise.reject(new Error('no sqlite')));
  const scan = await scanner.scan();
  assert.deepEqual(scan.digests, []);
  assert.equal(scan.files.length, 1);
  assert.equal(scan.files[0].state, 'unsupported');

  const view = await breakdownFor(dbPath, scan);
  assert.equal(view.totals.usageUsd > 0, true);
  assert.equal(view.totals.analysedUsd, 0);
  assert.deepEqual(view.buckets, []);
  assert.equal(view.totals.notAnalysed.length, 1);
  assert.equal(view.totals.notAnalysed[0].reason, 'antigravity');
  assert.equal(view.totals.notAnalysed[0].turns, 1);
  assert.ok(Math.abs(view.totals.notAnalysed[0].usd - view.totals.usageUsd) < 1e-9);
});
