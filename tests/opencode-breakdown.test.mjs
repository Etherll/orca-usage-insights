import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDigestScanner } from '../src/node/digest-scan.mjs';
import { opencodeKey, readOpencodeDb } from '../src/node/opencode-db.mjs';
import { readOpencodeBreakdown } from '../src/node/opencode-breakdown.mjs';
import { analyzeBreakdown } from '../src/core/breakdown/analyze.mjs';
import { BUCKETS } from '../src/core/breakdown/fold.mjs';
import { ROW_WIDTH } from '../src/core/breakdown/digest-rows.mjs';
import { buildReport } from '../src/core/report.mjs';
import { DEFAULT_CATALOG } from '../src/core/pricing.mjs';

let DatabaseSync = null;
try {
  ({ DatabaseSync } = await import('node:sqlite'));
} catch {}
const sqliteTest = DatabaseSync
  ? test
  : (name, fn) => test(name, { skip: 'node:sqlite unavailable' }, fn);

// Local time, so the local-day grouping in analyzeBreakdown is the same in every time zone.
const T0 = new Date(2026, 10, 1, 10, 0, 0).getTime();
const NOW = new Date(2026, 10, 3, 15, 30, 0);
const MODEL = 'deepseek-v4.1-flash';
const PROVIDER = 'opencode-go';
const MODEL_KEY = `${PROVIDER}/${MODEL}`;

async function temp(t) {
  const base = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'usage-opencode-breakdown-')));
  t.after(() => fsp.rm(base, { recursive: true, force: true }));
  return base;
}

let bumps = 0;
async function bumpMtime(file) {
  const at = new Date(Date.now() + 3_600_000 + ++bumps * 1_000);
  await fsp.utimes(file, at, at);
}

function exec(db, sql, ...values) {
  db.prepare(sql).run(...values);
}

function createV2(file, { sessions = [], messages = [], parts = [] } = {}) {
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE session_v2 (
      id TEXT PRIMARY KEY, directory TEXT NOT NULL, parent_id TEXT, fork_session_id TEXT,
      time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, model TEXT
    );
    CREATE TABLE session_message (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL,
      time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL
    );
    CREATE TABLE session_part (
      message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL, type TEXT NOT NULL,
      call_id TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY (message_id, ordinal)
    );
  `);
  for (const s of sessions) {
    exec(db, 'INSERT INTO session_v2 (id, directory, parent_id, fork_session_id, time_created, time_updated, model) VALUES (?, ?, ?, ?, ?, ?, ?)',
      s.id, s.directory, s.parentId ?? null, s.forkSessionId ?? null, s.timeCreated ?? T0 - 10_000, s.timeUpdated ?? T0, null);
  }
  let seq = 0;
  for (const m of messages) {
    exec(db, 'INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)',
      m.id, m.sessionId, m.type ?? 'assistant', m.seq ?? seq++, m.timeCreated ?? T0, m.timeUpdated ?? T0, JSON.stringify(m.data));
  }
  for (const p of parts) {
    exec(db, 'INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      p.messageId, p.sessionId ?? 's1', p.ordinal ?? 0, p.type, p.callId ?? null, T0, T0, JSON.stringify(p.data));
  }
  db.close();
}

function createV1(file, { sessions = [], messages = [], parts = [] } = {}) {
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL);
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
    CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT NOT NULL, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
  `);
  for (const s of sessions) exec(db, 'INSERT INTO session (id, directory, time_created, time_updated) VALUES (?, ?, ?, ?)', s.id, s.directory, T0, T0);
  for (const m of messages) {
    exec(db, 'INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)',
      m.id, m.sessionId, m.timeCreated ?? T0, T0, JSON.stringify(m.data));
  }
  for (const p of parts) {
    exec(db, 'INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)',
      p.id, p.messageId, p.sessionId ?? 's1', p.timeCreated ?? T0, T0, JSON.stringify(p.data));
  }
  db.close();
}

const tokens = (input, output, reasoning = 0, read = 0, write = 0) => ({ input, output, reasoning, cache: { read, write } });
const assistant = ({ model = MODEL, provider = PROVIDER, usage, content = [] }) => ({
  agent: 'build',
  model: { id: model, providerID: provider, variant: 'high' },
  content,
  finish: 'stop',
  cost: 0,
  tokens: usage,
  time: { created: T0, completed: T0 + 1_000 },
});
const user = (text) => ({ text, time: { created: T0 } });
const text = (value) => ({ type: 'text', text: value });
const reasoning = (value) => ({ type: 'reasoning', text: value });
const tool = (id, name, input, content, status = 'completed') => ({
  type: 'tool',
  id,
  name,
  state: { status, input, content, metadata: {} },
});

const EMBEDDED_MESSAGES = [
  { id: 'u1', sessionId: 's1', type: 'user', seq: 0, timeCreated: T0 - 2_000, data: user('MARK_MSG_01 plan the change') },
  {
    id: 'a1', sessionId: 's1', type: 'assistant', seq: 1, timeCreated: T0,
    data: assistant({
      usage: tokens(100, 30, 10, 0, 500),
      content: [
        reasoning('MARK_REASON_01 think'),
        text('MARK_TEXT_01 answer'),
        tool('call-1', 'read', { path: '/home/dev/app/src/main.mjs' }, [text('MARK_RESULT_01 file body')]),
      ],
    }),
  },
  { id: 'u2', sessionId: 's1', type: 'user', seq: 2, timeCreated: T0 + 1_000, data: user('MARK_MSG_02 next step') },
  {
    id: 'a2', sessionId: 's1', type: 'assistant', seq: 3, timeCreated: T0 + 2_000,
    data: assistant({
      usage: tokens(50, 20, 5, 600, 100),
      content: [
        tool('call-2', 'shell', { command: 'git status --short MARK_ARG_01', workdir: '/home/dev/app' }, [text('MARK_CMD_01 output')]),
        tool('call-3', 'edit', { path: '/home/dev/app/src/main.mjs', oldString: 'MARK_OLD_01', newString: 'MARK_NEW_01' }, [text('MARK_EDIT_01 ok')]),
        text('MARK_TEXT_02 done'),
      ],
    }),
  },
  {
    id: 'a3', sessionId: 's1', type: 'assistant', seq: 4, timeCreated: T0 + 3_000,
    data: assistant({ usage: tokens(10, 5, 0, 850, 100), content: [text('MARK_TEXT_03 final')] }),
  },
];
const EMBEDDED_TOTAL = 100 + 30 + 10 + 500 + 50 + 20 + 5 + 600 + 100 + 10 + 5 + 850 + 100;

const rowValues = (digest) => (ArrayBuffer.isView(digest.rows)
  ? Array.from({ length: digest.rowCount }, (_, i) => Array.from(digest.rows.subarray(i * ROW_WIDTH, (i + 1) * ROW_WIDTH)))
  : digest.rows);
const sumRows = (digest) => rowValues(digest).reduce((total, row) => total + row[7] + row[8] + row[9] + row[10] + row[11], 0);
const bucketNames = (digest) => new Set(rowValues(digest).map((row) => BUCKETS[row[3]]));
const targetKeys = (digest) => digest.targets.map((t) => t[0]);

sqliteTest('an embedded-content OpenCode database becomes a pruned digest of the same usage', async (t) => {
  const base = await temp(t);
  const file = path.join(base, 'opencode.db');
  createV2(file, {
    sessions: [{ id: 's1', directory: '/home/dev/app' }],
    messages: EMBEDDED_MESSAGES,
  });

  const result = await readOpencodeBreakdown({ fs: fsp, path: file, home: '/home/dev' });
  assert.equal(result.status, 'ok');
  assert.equal(result.digests.length, 1);
  const [entry] = result.digests;
  assert.equal(entry.sessionId, 's1');
  const digest = entry.digest;
  assert.equal(digest.harness, 'opencode');
  assert.equal(digest.sessionId, 's1');
  assert.equal(digest.cwd, '/home/dev/app');
  assert.equal(digest.requests, 3);
  assert.equal(sumRows(digest), EMBEDDED_TOTAL);

  const buckets = bucketNames(digest);
  for (const name of ['startup', 'tools', 'messages', 'replies', 'output']) assert.ok(buckets.has(name), `${name} bucket`);
  const keys = targetKeys(digest);
  assert.ok(keys.includes('file:src/main.mjs'), keys.join(', '));
  assert.ok(keys.includes('command:$ git status'), keys.join(', '));
  assert.ok(keys.includes('messages'), keys.join(', '));

  const dump = JSON.stringify(result);
  for (const marker of ['MARK_MSG_01', 'MARK_MSG_02', 'MARK_REASON_01', 'MARK_TEXT_01', 'MARK_RESULT_01', 'MARK_CMD_01', 'MARK_ARG_01', 'MARK_EDIT_01', 'MARK_OLD_01', 'MARK_NEW_01', 'MARK_TEXT_02', 'MARK_TEXT_03']) {
    assert.ok(!dump.includes(marker), `digest leaks ${marker}`);
  }
});

sqliteTest('session_part rows are read when message content is empty, with the same targets', async (t) => {
  const base = await temp(t);
  const file = path.join(base, 'opencode.db');
  createV2(file, {
    sessions: [{ id: 's1', directory: '/home/dev/app2' }],
    messages: [
      { id: 'u1', sessionId: 's1', type: 'user', seq: 0, data: user('MARK_PART_MSG_01') },
      {
        id: 'a1', sessionId: 's1', type: 'assistant', seq: 1,
        data: assistant({ usage: tokens(40, 12, 0, 0, 300), content: [] }),
      },
      {
        id: 'a2', sessionId: 's1', type: 'assistant', seq: 2, timeCreated: T0 + 1_000,
        data: assistant({ usage: tokens(5, 1, 0, 340, 100), content: [] }),
      },
    ],
    parts: [
      { messageId: 'a1', sessionId: 's1', ordinal: 0, type: 'reasoning', data: reasoning('MARK_PART_REASON_01') },
      {
        messageId: 'a1', sessionId: 's1', ordinal: 1, type: 'tool', callId: 'call-1',
        data: {
          type: 'tool', id: 'call-1', name: 'write',
          state: { status: 'completed', input: { path: '/home/dev/app2/out/result.txt' }, content: [text('MARK_PART_TOOL_01 body')] },
        },
      },
      { messageId: 'a1', sessionId: 's1', ordinal: 2, type: 'text', data: text('MARK_PART_TEXT_01') },
    ],
  });

  const result = await readOpencodeBreakdown({ fs: fsp, path: file, home: '/home/dev' });
  const [entry] = result.digests;
  assert.ok(entry);
  assert.equal(sumRows(entry.digest), 40 + 12 + 300 + 5 + 1 + 0 + 340 + 100);
  assert.ok(bucketNames(entry.digest).has('tools'));
  assert.ok(targetKeys(entry.digest).includes('file:out/result.txt'), targetKeys(entry.digest).join(', '));
  const dump = JSON.stringify(result);
  for (const marker of ['MARK_PART_MSG_01', 'MARK_PART_REASON_01', 'MARK_PART_TOOL_01', 'MARK_PART_TEXT_01']) {
    assert.ok(!dump.includes(marker), `digest leaks ${marker}`);
  }
});

sqliteTest('a forked OpenCode session ignores copied history before the fork point', async (t) => {
  const base = await temp(t);
  const file = path.join(base, 'opencode.db');
  const forkAt = T0 + 5_000;
  createV2(file, {
    sessions: [
      { id: 'parent', directory: '/w/p' },
      { id: 'child', directory: '/w/p', forkSessionId: 'parent', timeCreated: forkAt },
    ],
    messages: [
      { id: 'parent-turn', sessionId: 'parent', type: 'assistant', seq: 0, timeCreated: T0, data: assistant({ usage: tokens(10, 1, 0, 0, 100) }) },
      { id: 'old', sessionId: 'child', type: 'assistant', seq: 0, timeCreated: forkAt - 1, data: assistant({ usage: tokens(20, 2, 0, 0, 200) }) },
      { id: 'new', sessionId: 'child', type: 'assistant', seq: 1, timeCreated: forkAt + 1, data: assistant({ usage: tokens(30, 3, 0, 0, 300) }) },
    ],
  });

  const result = await readOpencodeBreakdown({ fs: fsp, path: file, home: '/home/dev' });
  const byId = Object.fromEntries(result.digests.map((d) => [d.sessionId, d.digest]));
  assert.equal(sumRows(byId.parent), 111);
  assert.equal(sumRows(byId.child), 333);
  assert.equal(byId.child.requests, 1);

  const records = (await readOpencodeDb({ fs: fsp, path: file })).table.toRecords();
  assert.deepEqual(records.map((r) => r.key).sort(), ['opencode:new', 'opencode:parent-turn']);
});

sqliteTest('v1 OpenCode tables produce a digest with the channel model and cwd from the row', async (t) => {
  const base = await temp(t);
  const file = path.join(base, 'opencode.db');
  createV1(file, {
    sessions: [{ id: 's1', directory: '/w/beta' }],
    messages: [
      {
        id: 'm1', sessionId: 's1', timeCreated: T0,
        data: {
          role: 'assistant', modelID: MODEL, providerID: PROVIDER,
          path: { cwd: '/w/beta/sub' },
          tokens: { input: 7, output: 3, reasoning: 2, cache: { read: 4, write: 0 } },
        },
      },
      {
        id: 'm2', sessionId: 's1', timeCreated: T0 + 1_000,
        data: {
          role: 'assistant', modelID: MODEL, providerID: PROVIDER,
          path: { cwd: '/w/beta/sub' },
          tokens: { input: 3, output: 1, reasoning: 0, cache: { read: 10, write: 5 } },
        },
      },
    ],
    parts: [
      {
        id: 'p1', messageId: 'm1', type: 'tool',
        data: {
          type: 'tool', tool: 'read', callID: 'c1',
          state: { status: 'completed', input: { filePath: '/w/beta/sub/x.mjs' }, output: 'MARK_V1_OUT' },
        },
      },
    ],
  });

  const result = await readOpencodeBreakdown({ fs: fsp, path: file, home: '/home/dev' });
  const [entry] = result.digests;
  assert.equal(entry.sessionId, 's1');
  assert.equal(entry.digest.cwd, '/w/beta/sub');
  assert.equal(entry.digest.models[0], MODEL_KEY);
  assert.equal(sumRows(entry.digest), 7 + 3 + 2 + 4 + 3 + 1 + 10 + 5);
  assert.ok(targetKeys(entry.digest).includes('file:x.mjs'), targetKeys(entry.digest).join(', '));
  assert.ok(!JSON.stringify(result).includes('MARK_V1_OUT'));
});

sqliteTest('Breakdown matches the Usage total and cents for OpenCode and leaves Antigravity not analysed', async (t) => {
  const base = await temp(t);
  const file = path.join(base, 'opencode.db');
  createV2(file, {
    sessions: [{ id: 's1', directory: '/home/dev/app' }],
    messages: EMBEDDED_MESSAGES,
  });

  const scan = await createDigestScanner({
    cacheDir: path.join(base, 'digests'),
    home: base,
    env: { XDG_DATA_HOME: base },
    platform: process.platform,
    threads: 0,
  });
  // XDG_DATA_HOME resolves to <base>/opencode; move the fixture there for the scanner.
  const ocDir = path.join(base, 'opencode');
  await fsp.mkdir(ocDir, { recursive: true });
  await fsp.rename(file, path.join(ocDir, 'opencode.db'));
  try {
    const result = await scan.scan();
    const digests = result.digests.filter((d) => d.digest.harness === 'opencode');
    assert.equal(digests.length, 1);
    assert.ok(result.files.some((f) => f.provider === 'opencode' && f.state === 'ok'));

    const usage = await readOpencodeDb({ fs: fsp, path: path.join(ocDir, 'opencode.db') });
    const records = usage.table.toRecords();
    const agg = records.map((r) => ({ ...r, provider: 'antigravity', ts: new Date(T0 + 1_000).toISOString(), key: `${r.key}:ag` }));
    const view = analyzeBreakdown({
      records: [...records, ...agg],
      digests: result.digests,
      files: result.files,
      catalog: DEFAULT_CATALOG,
      range: '7d',
      now: NOW,
    });
    const usageTotal = buildReport([...records, ...agg], { range: '7d', now: NOW, catalog: DEFAULT_CATALOG }).totals.costUsd;
    assert.ok(Math.abs(view.totals.usageUsd - usageTotal) < 1e-9);
    const ocNot = view.totals.notAnalysed.find((r) => r.reason === 'opencode');
    assert.equal(ocNot, undefined);
    const ag = view.totals.notAnalysed.find((r) => r.reason === 'antigravity');
    assert.ok(ag && ag.usd > 0 && ag.turns === 3);
    assert.ok(Math.abs(view.totals.analysedUsd + view.totals.notAnalysed.reduce((s, r) => s + (r.usd ?? 0), 0) - view.totals.usageUsd) < 1e-9);
    assert.ok(Math.abs(view.buckets.reduce((s, b) => s + b.usd, 0) - view.totals.analysedUsd) < 1e-9);
    assert.equal(view.totals.unpricedModels.length, 0);
    // The OpenCode part is fully analysed: its cost equals the OpenCode records' cost.
    const ocCost = buildReport(records, { range: '7d', now: NOW, catalog: DEFAULT_CATALOG }).totals.costUsd;
    assert.ok(Math.abs(view.totals.analysedUsd - ocCost) < 1e-9);
  } finally {
    await scan.close();
  }
});

sqliteTest('the digest scanner caches an OpenCode database, honours disabled folders and keeps text out of the cache', async (t) => {
  const base = await temp(t);
  const ocDir = path.join(base, 'opencode');
  await fsp.mkdir(ocDir, { recursive: true });
  const file = path.join(ocDir, 'opencode.db');
  createV2(file, {
    sessions: [{ id: 's1', directory: '/home/dev/app' }],
    messages: EMBEDDED_MESSAGES,
  });
  const cacheDir = path.join(base, 'digests');
  const opts = { cacheDir, home: base, env: { XDG_DATA_HOME: base }, platform: process.platform, threads: 0 };
  const scanner = createDigestScanner(opts);
  try {
    const first = await scanner.scan();
    const firstOc = first.digests.find((d) => d.digest.harness === 'opencode');
    assert.ok(firstOc);
    assert.equal(sumRows(firstOc.digest), EMBEDDED_TOTAL);

    const second = await scanner.scan();
    assert.equal(second.digests.find((d) => d.digest.harness === 'opencode').digest, firstOc.digest, 'unchanged database reuses the cached digest');

    const files = await fsp.readdir(cacheDir);
    const body = (await Promise.all(files.map((f) => fsp.readFile(path.join(cacheDir, f), 'utf8')))).join('\n');
    for (const marker of ['MARK_MSG_01', 'MARK_RESULT_01', 'MARK_ARG_01', 'MARK_EDIT_01']) {
      assert.ok(!body.includes(marker), `cache leaks ${marker}`);
    }
    assert.ok(body.includes('command:$ git status'), 'command family is kept');
    assert.ok(body.includes('src/main.mjs'), 'relative path is kept');

    const off = await scanner.scan({ extra: { disabled: [ocDir] } });
    assert.equal(off.digests.some((d) => d.digest.harness === 'opencode'), false);

    const on = await scanner.scan({ extra: { disabled: [] } });
    const cached = on.digests.find((d) => d.digest.harness === 'opencode');
    assert.ok(cached);
    assert.equal(cached.digest, firstOc.digest, 'turning it back on reuses the digest');
  } finally {
    await scanner.close();
  }

  // A new message changes the stat key and is read again.
  const db = new DatabaseSync(file);
  exec(db, 'INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)',
    'a4', 's1', 'assistant', 9, T0 + 9_000, T0 + 9_000, JSON.stringify(assistant({ usage: tokens(1, 2, 0, 0, 3) })));
  db.close();
  await bumpMtime(file);
  const again = createDigestScanner(opts);
  try {
    const result = await again.scan();
    const entry = result.digests.find((d) => d.digest.harness === 'opencode');
    assert.equal(sumRows(entry.digest), EMBEDDED_TOTAL + 1 + 2 + 3);
  } finally {
    await again.close();
  }
});
