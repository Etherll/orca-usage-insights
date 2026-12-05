import test from 'node:test';
import assert from 'node:assert/strict';
import { createPiEvents } from '../src/core/breakdown/pi-events.mjs';
import { createDigestConsumer } from '../src/node/digest-consumer.mjs';
import { BUCKETS } from '../src/core/breakdown/fold.mjs';

const ENCODER = new TextEncoder();
const CTX = { home: '/home/dev', sessionId: 'file-sess' };
const at = (hms) => `2026-11-01T${hms}.000Z`;

// Synthetic Pi lines (no real transcript text): a session header, assistant messages with usage and
// toolCall blocks, and user-role messages carrying toolResult blocks or plain text.
const LINES = [
  JSON.stringify({ type: 'session', id: 'sess-1', cwd: '/home/dev/app' }),
  JSON.stringify({
    type: 'message',
    timestamp: at('10:00:01'),
    message: {
      role: 'assistant', provider: 'mistral', model: 'mistral-large',
      usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 100, totalTokens: 115 },
      timestamp: 1760000000000,
      content: [
        { type: 'text', text: 'MARK_TEXT_01 hello' },
        { type: 'toolCall', toolCallId: 'call-1', name: 'read', arguments: { file_path: '/home/dev/app/src/main.mjs' } },
        { type: 'toolCall', toolCallId: 'call-2', name: 'bash', arguments: { command: 'git status --short' } },
      ],
    },
  }),
  JSON.stringify({
    type: 'message',
    timestamp: at('10:00:02'),
    message: {
      role: 'user',
      content: [
        { type: 'toolResult', toolName: 'read', toolCallId: 'call-1', content: [{ type: 'text', text: 'MARK_RESULT_01 file body' }] },
        { type: 'toolResult', toolName: 'bash', toolCallId: 'call-2', content: [{ type: 'text', text: 'MARK_CMD_01 clean tree' }] },
      ],
    },
  }),
  JSON.stringify({ type: 'message', timestamp: at('10:00:03'), message: { role: 'user', content: [{ type: 'text', text: 'MARK_MSG_01 what next' }] } }),
  JSON.stringify({
    type: 'message',
    timestamp: at('10:00:04'),
    message: {
      role: 'assistant', provider: 'mistral', model: 'mistral-large',
      usage: { input: 20, output: 8, cacheRead: 100, cacheWrite: 0, totalTokens: 128 },
      timestamp: 1760000000001,
      content: [
        { type: 'thinking', thinking: 'MARK_THINK_01 reasoning' },
        { type: 'text', text: 'MARK_TEXT_02 done' },
      ],
    },
  }),
];

const FILE = { key: 'file:src/main.mjs', label: 'src/main.mjs', kind: 'file' };
const GIT = { key: 'command:$ git status', label: '$ git status', kind: 'command' };
const MESSAGES = { key: 'messages', label: 'messages', kind: 'messages' };

function rowsOf(lines) {
  let offset = 0;
  return lines.map((line) => {
    const row = { line, offset, bytes: ENCODER.encode(line).length };
    offset += row.bytes + 1;
    return row;
  });
}

function run(adapter, rows) {
  return rows.map((row) => adapter.push(row.line, row.offset, row.bytes));
}

function view(events) {
  return events.map((event) => {
    if (event.t !== 'arrival') return event;
    const { ts, offset, bytes, ...rest } = event;
    return rest;
  });
}

test('Pi lines give the expected events, line by line', () => {
  const rows = rowsOf(LINES);
  const events = run(createPiEvents(CTX), rows);
  assert.equal(events.length, 5);
  assert.deepEqual(view(events[0]), [{ t: 'meta', cwd: '/home/dev/app', sessionId: 'sess-1' }]);
  const [req, reply, callRead, callBash] = view(events[1]);
  assert.equal(req.t, 'request');
  assert.equal(req.ts, at('10:00:01'));
  assert.equal(req.model, 'mistral-large');
  assert.deepEqual(req.usage, { input: 10, output: 5, cacheRead: 0, cacheWrite: 100, cacheWrite1h: 0 });
  assert.ok(req.key.startsWith('pi:sess-1:'), req.key);
  assert.deepEqual(reply, { t: 'reply', chars: 18 });
  assert.deepEqual(callRead, { t: 'call', id: 'call-1', target: FILE, op: 'read' });
  assert.deepEqual(callBash, { t: 'call', id: 'call-2', target: GIT, op: 'shell' });
  assert.deepEqual(view(events[2]), [
    { t: 'arrival', bucket: 'tools', target: FILE, chars: 24, images: 0, callId: 'call-1' },
    { t: 'arrival', bucket: 'tools', target: GIT, chars: 22, images: 0, callId: 'call-2' },
  ]);
  assert.deepEqual(view(events[3]), [{ t: 'arrival', bucket: 'messages', target: MESSAGES, chars: 21, images: 0 }]);
  const [req2, think, done] = view(events[4]);
  assert.equal(req2.t, 'request');
  assert.deepEqual(req2.usage, { input: 20, output: 8, cacheRead: 100, cacheWrite: 0, cacheWrite1h: 0 });
  assert.deepEqual(think, { t: 'reply', chars: 23 });
  assert.deepEqual(done, { t: 'reply', chars: 17 });
});

test('a repeated assistant line is one request, and an unknown tool result has no target', () => {
  const adapter = createPiEvents(CTX);
  const rows = rowsOf(LINES);
  adapter.push(rows[1].line, rows[1].offset, rows[1].bytes);
  // Like the Claude adapter, the usage counts once per key but the content blocks still give events.
  const again = adapter.push(rows[1].line, rows[1].offset + 500, rows[1].bytes);
  assert.equal(again.filter((e) => e.t === 'request').length, 0, 'the same usage counts once');
  assert.ok(again.some((e) => e.t === 'call'), 'content blocks still emit');
  const orphan = JSON.stringify({
    type: 'message', timestamp: at('10:00:09'),
    message: { role: 'user', content: [{ type: 'toolResult', toolName: 'read', toolCallId: 'call-unknown', content: 'x' }] },
  });
  const [event] = adapter.push(orphan, 900, ENCODER.encode(orphan).length);
  assert.equal(event.t, 'arrival');
  assert.equal(event.bucket, 'tools');
  assert.equal(event.target, null);
  assert.equal(event.callId, 'call-unknown');
});

test('an Explain prompt marks the session', () => {
  const adapter = createPiEvents(CTX);
  const line = JSON.stringify({
    type: 'message', timestamp: at('10:00:05'),
    message: { role: 'user', content: [{ type: 'text', text: '<!-- usage-insights explain v1 --> MARK_EXPLAIN_01 look' }] },
  });
  const [event] = adapter.push(line, 0, ENCODER.encode(line).length);
  assert.equal(event.t, 'arrival');
  assert.equal(event.bucket, 'messages');
  assert.equal(event.explain, true);
});

test('lines of other kinds are skipped once cwd and session are known', () => {
  const adapter = createPiEvents(CTX);
  adapter.push(LINES[0], 0, LINES[0].length);
  const other = JSON.stringify({ type: 'compaction', timestamp: at('10:00:06'), summary: 'MARK_OTHER_01' });
  assert.deepEqual(adapter.push(other, 100, ENCODER.encode(other).length), []);
  assert.deepEqual(adapter.push('not json', 200, 8), []);
});

test('state restart mid-file continues the same events', () => {
  const rows = rowsOf(LINES);
  const whole = run(createPiEvents(CTX), rows);
  const head = createPiEvents(CTX);
  const headEvents = run(head, rows.slice(0, 3));
  const state = JSON.parse(JSON.stringify(head.state()));
  assert.deepEqual(state, head.state(), 'state is plain JSON');
  const tail = createPiEvents(CTX, state);
  const tailEvents = run(tail, rows.slice(3));
  assert.deepEqual([...headEvents, ...tailEvents], whole);
  const wholeAdapter = createPiEvents(CTX);
  run(wholeAdapter, rows);
  assert.deepEqual(tail.state(), wholeAdapter.state());
});

test('a pi consumer folds into a digest whose rows equal the requests\' usage', () => {
  const consumer = createDigestConsumer({ kind: 'pi', ctx: { sessionId: 'file-sess', home: '/home/dev' } });
  consumer.push(LINES.join('\n') + '\n');
  const want = 10 + 5 + 0 + 100 + 20 + 8 + 100 + 0;
  const digest = consumer.digest();
  assert.equal(digest.harness, 'pi');
  assert.equal(digest.sessionId, 'sess-1');
  assert.equal(digest.cwd, '/home/dev/app');
  assert.equal(digest.requests, 2);
  assert.equal(digest.totalTokens, want);
  const got = digest.rows.reduce((sum, row) => sum + row[7] + row[8] + row[9] + row[10] + row[11], 0);
  assert.equal(got, want, 'rows add up exactly to the usage');
  const bucketNames = new Set(digest.rows.map((row) => BUCKETS[row[3]]));
  for (const bucket of ['startup', 'tools', 'messages', 'replies', 'output']) assert.ok(bucketNames.has(bucket), bucket);
  const keys = digest.targets.map((t) => t[0]);
  assert.ok(keys.includes('file:src/main.mjs'), keys.join(', '));
  assert.ok(keys.includes('command:$ git status'), keys.join(', '));
  assert.ok(keys.includes('messages'), keys.join(', '));
});

test('no synthetic marker text appears in any event, digest or state', () => {
  const adapter = createPiEvents(CTX);
  const events = run(adapter, rowsOf(LINES)).flat();
  const digestConsumer = createDigestConsumer({ kind: 'pi', ctx: CTX });
  digestConsumer.push(LINES.join('\n') + '\n');
  const dump = JSON.stringify({ events, state: adapter.state(), digest: digestConsumer.digest() });
  for (const marker of String(LINES.join('\n')).match(/MARK_[A-Z]+_\d+/g)) {
    assert.ok(!dump.includes(marker), `leaks ${marker}`);
  }
});
