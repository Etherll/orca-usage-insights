import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSessionDetails } from '../src/node/session-details.mjs';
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

test('OpenCode reads titles and distinguishes first output, stream end and completion', { skip: !sqlite }, async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'usage-opencode-details-'));
  const file = path.join(dir, 'custom.sqlite');
  const db = new sqlite.DatabaseSync(file);
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  try {
    db.exec('CREATE TABLE session_v2 (id TEXT, title TEXT, time_created INTEGER, fork_session_id TEXT); CREATE TABLE session_message (id TEXT, session_id TEXT, type TEXT, time_created INTEGER, data TEXT);');
    db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, ?)').run('ses_1', 'Build sidebar', started, 'parent');
    const add = db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?)');
    const data = (time) => JSON.stringify({ time, tokens: { output: 80, reasoning: 20 } });
    add.run('current', 'ses_1', 'assistant', started, data({ firstToken: started + 500, streamed: started + 2_500, completed: started + 3_000 }));
    add.run('older-untimed', 'ses_1', 'assistant', started + 4_000, data({ streamed: started + 4_900, completed: started + 5_000 }));
    add.run('copied', 'ses_1', 'assistant', started - 100, data({ firstToken: started + 50, streamed: started + 100, completed: started + 200 }));
  } finally {
    db.close();
  }
  const table = asTable([{ provider: 'opencode', sessionId: 'ses_1', ts: started, output: 80 }]);
  const source = { id: file, table };
  const details = createSessionDetails();
  assert.equal((await details.titles([source], [])).get(sessionKey('opencode', 'local', 'ses_1')), 'Build sidebar');
  const metrics = await details.performance({ id: 'ses_1', provider: 'opencode', host: 'local' }, [{ table, rows: [0] }], new Map([[table, source]]));
  assert.deepEqual(metrics, {
    kind: 'generation',
    sampleCount: 2,
    first: { value: 500, samples: 1 },
    speed: { value: 50, samples: 1 },
    duration: { value: 2_000, samples: 2 },
  });
});
