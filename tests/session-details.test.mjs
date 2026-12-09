import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSessionDetails } from '../src/node/session-details.mjs';
import { readOpenCodeContext } from '../src/node/session-context.mjs';
import { createSessionIndex, searchSessionChoices, sessionKey } from '../src/core/sessions.mjs';
import { asTable } from '../src/core/table.mjs';

const sqlite = await import('node:sqlite').catch(() => null);
const started = Date.UTC(2026, 10, 21, 13);

test('Codex indexes its historical titles and only uses completed turns for end-to-end TPS', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'usage-codex-details-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const id = 'bf6fd7f1-83e8-4808-a530-98e525bce86a';
  const sessionId = `rollout-2026-11-21T13-00-00-${id}`;
  const record = { provider: 'codex', model: 'gpt-6-sol', sessionId, host: 'local', ts: started, input: 20, output: 80 };
  const turnKey = (turn) => JSON.stringify(['codex', 't', turn, 'm', 'ts']);
  const completed = (turn_id, duration_ms, time_to_first_token_ms) => JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete', turn_id, duration_ms, time_to_first_token_ms } });
  const transcript = path.join(dir, `${sessionId}.jsonl`);
  await fs.writeFile(transcript, `${completed('done', 4_000, 600)}\n${completed('no-usage', 2_000, null)}\n`);
  await fs.writeFile(path.join(dir, 'session_index.jsonl'), `${JSON.stringify({ id, thread_name: 'Previous title' })}\n${JSON.stringify({ id, thread_name: 'Fix test reports' })}\n`);
  const table = asTable([
    { ...record, key: turnKey('done') }, { ...record, key: turnKey('done') }, { ...record, key: turnKey('working'), output: 900 },
  ]);
  const file = { id: transcript, table };
  const details = createSessionDetails();
  const titles = await details.titles([file], [{ kind: 'codex', state: 'ok', path: dir }]);
  const index = createSessionIndex();
  index.update([table]);
  const key = sessionKey('codex', 'local', id);
  const choices = searchSessionChoices(index.recent().map((meta) => ({ ...meta, title: titles.get(meta.key) })), new Map(), 'fix reports').choices;
  assert.equal(choices[0]?.title, 'Fix test reports');
  assert.equal(choices[0]?.open, false);
  const metrics = await details.performance(choices[0], index.parts(key), new Map([[table, file]]));
  assert.deepEqual(metrics, {
    kind: 'turn',
    sampleCount: 2,
    first: { value: 600, samples: 1 },
    speed: { value: 20, samples: 1 },
    duration: { value: 3_000, samples: 2 },
  });
});

test('Codex context uses per-request input, ignores repeated counts, and marks explicit compaction', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'usage-codex-context-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const transcript = path.join(dir, 'codex.jsonl');
  const row = (i, type, payload) => ({ timestamp: new Date(started + i * 1000).toISOString(), type, payload });
  const start = (i, turn_id) => row(i, 'event_msg', { type: 'task_started', turn_id, model_context_window: i === 0 ? 100_000 : undefined });
  const count = (i, input_tokens, total_tokens) => row(i, 'event_msg', {
    type: 'token_count', info: {
      last_token_usage: { input_tokens, cached_input_tokens: 5_000, output_tokens: 100 },
      total_token_usage: { total_tokens },
    },
  });
  const events = [
    start(0, 'a'), count(1, 20_000, 20_100), count(2, 99_000, 20_100),
    row(3, 'response_item', { type: 'function_call_output', output: 'fixture output' }),
    count(4, 40_000, 60_200), row(5, 'compacted', {}),
    count(6, 12_000, 72_300), start(7, 'b'), count(8, 10_000, 82_400),
  ];
  await fs.writeFile(transcript, events.map((event) => `${JSON.stringify(event)}\n`).join(''));
  const details = createSessionDetails();
  const table = asTable([]);
  const session = { id: 's1', provider: 'codex', host: 'local' };
  const parts = [{ table }];
  const files = new Map([[table, { id: transcript, table }]]);
  const context = await details.context(session, parts, files);
  assert.deepEqual(context.latest, { at: started + 8_000, tokens: 10_000, limit: null, estimated: false });
  assert.deepEqual(context.turns, [
    { number: 1, first: 20_000, peak: 40_000, compactions: 1 },
    { number: 2, first: 10_000, peak: 10_000, compactions: 0 },
  ]);
  assert.equal(context.compactions, 1);
  assert.equal(Object.values(context.composition).reduce((a, b) => a + b, 0), 10_000);
  await fs.appendFile(transcript, `${JSON.stringify(count(9, 13_000, 95_500))}\n`);
  assert.equal((await details.context(session, parts, files)).latest.tokens, 13_000);
});

test('Claude context includes fresh cache content and treats tool results and summaries as part of the same turn', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'usage-claude-context-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const transcript = path.join(dir, 'claude.jsonl');
  const request = (id, overrides = {}) => ({
    type: 'assistant', message: { id, model: 'claude-sonnet-4-5', usage: {
      input_tokens: 5, output_tokens: 10, cache_read_input_tokens: 50, cache_creation_input_tokens: 100, ...overrides,
    } },
  });
  const rows = [
    { type: 'user', uuid: 'u', message: { content: 'Please check the fixture' } },
    request('one'),
    { type: 'user', message: { content: [{ type: 'tool_result', content: 'fixture output' }] } },
    request('two', { cache_read_input_tokens: 50, cache_creation_input_tokens: 250 }),
    { type: 'system', subtype: 'compact_boundary' },
    { type: 'user', isCompactSummary: true, message: { content: 'Short summary of the fixture' } },
    request('three', { cache_creation_input_tokens: 10 }),
    { ...request('sidechain', { input_tokens: 20_000 }), isSidechain: true },
  ];
  await fs.writeFile(transcript, rows.map((row, i) => `${JSON.stringify({ ...row, sessionId: 's1', timestamp: new Date(started + i * 1000).toISOString() })}\n`).join(''));
  const table = asTable([]);
  const context = await createSessionDetails().context({ id: 's1', host: 'local', provider: 'claude' }, [{ table }], new Map([[table, { id: transcript }]]));
  assert.equal(context.latest.tokens, 65);
  assert.deepEqual(context.turns, [{ number: 1, first: 155, peak: 305, compactions: 1 }]);
  assert.ok(context.composition.compaction > 0);
  assert.equal(Object.values(context.composition).reduce((a, b) => a + b, 0), 65);
});

test('OpenCode reads titles and distinguishes first output, stream end and completion', { skip: !sqlite }, async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'usage-opencode-details-'));
  const file = path.join(dir, 'custom.sqlite');
  const db = new sqlite.DatabaseSync(file);
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  try {
    db.exec('CREATE TABLE session_v2 (id TEXT, title TEXT, time_created INTEGER, fork_session_id TEXT); CREATE TABLE session_message (id TEXT, session_id TEXT, type TEXT, time_created INTEGER, data TEXT, seq INTEGER);');
    db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, ?)').run('ses_1', 'Build sidebar', started, 'parent');
    const add = db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)');
    const data = (time, input) => JSON.stringify({ time, tokens: { input, output: 80, reasoning: 20, cache: { read: 60, write: 10 } } });
    add.run('copied', 'ses_1', 'assistant', started - 100, data({ firstToken: started + 50, streamed: started + 100, completed: started + 200 }, 10_000), 0);
    add.run('prompt', 'ses_1', 'user', started, '{}', 1);
    add.run('current', 'ses_1', 'assistant', started, data({ firstToken: started + 500, streamed: started + 2_500, completed: started + 3_000 }, 80), 2);
    add.run('compact', 'ses_1', 'compaction', started + 3_500, '{"status":"completed"}', 3);
    add.run('older-untimed', 'ses_1', 'assistant', started + 4_000, data({ streamed: started + 4_900, completed: started + 5_000 }, 40), 4);
  } finally {
    db.close();
  }
  const table = asTable([{ provider: 'opencode', sessionId: 'ses_1', ts: started, output: 80 }]);
  const source = { id: file, table };
  const details = createSessionDetails();
  assert.equal((await details.titles([source], [])).get(sessionKey('opencode', 'local', 'ses_1')), 'Build sidebar');
  const session = { id: 'ses_1', provider: 'opencode', host: 'local' };
  const parts = [{ table, rows: [0] }];
  const files = new Map([[table, source]]);
  const metrics = await details.performance(session, parts, files);
  assert.deepEqual(metrics, {
    kind: 'generation',
    sampleCount: 2,
    first: { value: 500, samples: 1 },
    speed: { value: 50, samples: 1 },
    duration: { value: 2_000, samples: 2 },
  });
  const context = await details.context(session, parts, files);
  assert.equal(context.latest.tokens, 110);
  assert.deepEqual(context.turns, [{ number: 1, first: 150, peak: 150, compactions: 1 }]);
});

test('legacy OpenCode keeps a compaction and its automatic follow-up in the human turn', { skip: !sqlite }, (t) => {
  const db = new sqlite.DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, data TEXT); CREATE TABLE part (message_id TEXT, session_id TEXT, data TEXT);');
  const add = db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)');
  const part = db.prepare('INSERT INTO part VALUES (?, ?, ?)');
  const rows = [
    ['prompt', { role: 'user' }],
    ['call', { role: 'assistant', tokens: { input: 345 } }],
    ['trigger', { role: 'user' }],
    ['summary', { role: 'assistant', summary: true, time: { completed: started + 4 }, tokens: { input: 789 } }],
    ['follow-up', { role: 'user' }],
    ['after', { role: 'assistant', tokens: { input: 123 } }],
  ];
  rows.forEach(([id, data], i) => add.run(id, 's1', started + i, JSON.stringify(data)));
  part.run('trigger', 's1', '{"type":"compaction"}');
  part.run('follow-up', 's1', '{"type":"text","metadata":{"compaction_continue":true}}');
  const context = readOpenCodeContext(db, 's1');
  assert.equal(context.latest.tokens, 123);
  assert.deepEqual(context.turns, [{ number: 1, first: 345, peak: 345, compactions: 1 }]);
});
