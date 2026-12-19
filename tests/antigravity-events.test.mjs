import assert from 'node:assert/strict';
import test from 'node:test';
import {
  iterFields, parseGenMetadata, parseStepMeta, payloadHasExplainMarker, readVarint,
} from '../src/core/antigravity-proto.mjs';
import { antigravityEvents } from '../src/core/breakdown/antigravity-events.mjs';
import { EXPLAIN_MARKER } from '../src/core/breakdown/claude-events.mjs';
import { createFold } from '../src/core/breakdown/fold.mjs';

const encoder = new TextEncoder();
const bytes = (text) => encoder.encode(text);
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
const STEP_MS = Date.UTC(2026, 11, 19, 10, 0, 1);
const LATER_MS = Date.UTC(2026, 11, 19, 10, 0, 2);
const step = (idx, step_type, tool = null, payload = bytes('private payload'), createdAtMs = STEP_MS + idx) => ({
  idx, step_type, metadata: stepMetadata(createdAtMs, tool), step_payload: payload,
});
function stepMetadata(createdAtMs, tool) {
  const fields = [msg(1, timestamp(createdAtMs))];
  if (tool) fields.push(msg(4, concat(str(1, tool.callId ?? ''), str(2, tool.toolName ?? ''), str(3, tool.argsJson ?? ''))));
  return concat(...fields);
}
const generationData = (options) => generation(options).data;
function generation({ idx = 0, requestId = `request-${idx}`, stepIndex = -1, stepIndices = [], timeMs = NaN, usage = [10, 2, 0, 0], packed = false } = {}) {
  const usageBytes = concat(field(2, 0, usage[0]), field(3, 0, usage[1]), field(4, 0, usage[2]), field(5, 0, usage[3]));
  const inner = [msg(4, usageBytes), str(19, 'gemini-test'), msg(20, kv('cascade_id', 'session-db'))];
  if (Number.isFinite(timeMs)) inner.push(msg(9, msg(4, timestamp(timeMs))));
  inner.push(msg(20, kv('request_id', requestId)), msg(20, kv('last_step_index', String(stepIndex))));
  const outer = [msg(1, concat(...inner))];
  if (packed) outer.push(msg(2, concat(...stepIndices.map((index) => varint(index)))));
  else outer.push(...stepIndices.map((index) => field(2, 0, index)));
  return { idx, data: concat(...outer) };
}

test('protobuf helpers decode packed, single and repeated generation step indices', () => {
  const packed = parseGenMetadata(generationData({ stepIndices: [1, 128, 3], packed: true }));
  assert.deepEqual(packed.stepIndices, [1, 128, 3]);
  assert.equal(packed.requestId, 'request-0');
  assert.equal(packed.model, 'gemini-test');
  assert.equal(packed.cascadeId, 'session-db');
  assert.deepEqual(parseGenMetadata(generationData({ stepIndices: [1, 2, 3] })).stepIndices, [1, 2, 3]);
  assert.deepEqual(parseGenMetadata(generationData({ stepIndices: [7] })).stepIndices, [7]);
  const malformedPacked = generation({ stepIndices: [1, 2], packed: true });
  malformedPacked.data = malformedPacked.data.slice(0, -1);
  assert.doesNotThrow(() => parseGenMetadata(malformedPacked.data));
});

test('wire helpers and step metadata tolerate truncated and corrupt blobs', () => {
  assert.equal(readVarint(Uint8Array.from([0x80]), 0), null);
  assert.deepEqual([...iterFields(Uint8Array.from([0x0a, 0x80]))], []);
  for (const value of [null, Uint8Array.of(0xff), Uint8Array.of(0x22, 5, 1), Uint8Array.of(0x0a, 20, 1)]) {
    assert.doesNotThrow(() => parseGenMetadata(value));
    assert.doesNotThrow(() => parseStepMeta(value));
    assert.doesNotThrow(() => payloadHasExplainMarker(value));
  }
  const tool = { callId: 'call-1', toolName: 'read_file', argsJson: '{"Path":"src/a.js"}' };
  const parsed = parseStepMeta(stepMetadata(STEP_MS, tool));
  assert.equal(parsed.createdAtMs, STEP_MS);
  assert.deepEqual(parsed.toolCall, tool);
  assert.equal(parseStepMeta(stepMetadata(STEP_MS)).toolCall, null);
  assert.equal(parseStepMeta(concat(field(1, 0, 4), msg(4, field(1, 0, 1)))).toolCall, null);
});

test('EXPLAIN_MARKER detection returns a boolean without exposing payload text', () => {
  assert.equal(payloadHasExplainMarker(bytes(`  ${EXPLAIN_MARKER}\nsecret prompt`)), true);
  assert.equal(payloadHasExplainMarker(bytes('ordinary secret prompt')), false);
  assert.equal(payloadHasExplainMarker(msg(3, bytes(EXPLAIN_MARKER))), true);
  assert.equal(payloadHasExplainMarker(concat(bytes(EXPLAIN_MARKER), Uint8Array.of(0xff))), true);
});

test('adapter maps every step type and all named tools to sanitized targets', () => {
  const tools = [
    ['read_file', { Path: '/work/private.txt' }, 'file:private.txt', 'read'],
    ['edit_file', { Path: 'src/private.js' }, 'file:src/private.js', 'edit'],
    ['write_file', { Path: '/not/a/real/path' }, 'file:/not/a/real/path', 'write'],
    ['run_command', { CommandLine: 'git commit -m secret-message' }, 'command:$ git commit', 'shell'],
    ['call_mcp_tool', { ServerName: 'private-server', Input: 'private query' }, 'mcp:private-server', 'mcp'],
    ['search_web', { Query: 'private search query' }, 'web:(web search)', 'web'],
    ['invoke_subagent', { TypeName: 'reviewer', Prompt: 'private prompt' }, 'agent:reviewer', 'agent'],
    ['unknown_tool', { Secret: 'private' }, 'tool:unknown_tool', 'other'],
  ];
  const steps = [
    step(0, 14, null, bytes('private user prompt')),
    ...tools.map(([toolName, args], i) => step(i + 1, 132,
      { callId: `call-${i}`, toolName, argsJson: JSON.stringify(args) })),
    step(9, 101), step(10, 17), step(11, 15), step(12, 23),
  ];
  const events = antigravityEvents({ sessionId: 'session', cwd: '/work', home: '/home/user', steps });
  assert.equal(events[0].t, 'meta');
  assert.deepEqual(events[1], { t: 'arrival', bucket: 'messages', target: { key: 'messages', label: 'messages', kind: 'messages' }, chars: 19, images: 0, offset: 0, bytes: 19, ts: events[1].ts });
  const calls = events.filter((event) => event.t === 'call');
  assert.equal(calls.length, 8);
  tools.forEach(([, , key, op], i) => {
    assert.equal(calls[i].target.key, key);
    assert.equal(calls[i].op, op);
    assert.equal(events.find((event) => event.t === 'arrival' && event.callId === `call-${i}`).target.key, key);
  });
  assert.equal(events.filter((event) => event.bucket === 'injected').length, 2);
  assert.equal(events.filter((event) => event.t === 'reset').length, 1);
  assert.equal(events.find((event) => event.bucket === 'compaction').target.key, 'summary');
  for (const secret of ['private user prompt', 'private payload', 'secret-message', 'private search query', 'private prompt']) {
    assert.equal(JSON.stringify(events).includes(secret), false);
  }
});

test('missing read, edit and write paths use the other operation', () => {
  for (const toolName of ['read_file', 'edit_file', 'write_file']) {
    const events = antigravityEvents({ steps: [step(1, 132, { toolName, argsJson: '{bad json' })] });
    assert.equal(events[0].op, 'other');
    assert.equal(events[0].target.key, `tool:${toolName}`);
  }
});

test('generation attaches at its earliest step and leaves its tool results pending for the next request', () => {
  const steps = [step(1, 15), step(2, 132, { toolName: 'run_command', argsJson: '{"CommandLine":"pwd"}' }),
    step(3, 132, { toolName: 'read_file', argsJson: '{"Path":"x"}' }), step(5, 15)];
  const events = antigravityEvents({ sessionId: 'session', fallbackMs: STEP_MS, steps, generations: [
    generation({ idx: 0, stepIndex: 3, stepIndices: [1, 2, 3], timeMs: STEP_MS }),
    generation({ idx: 1, stepIndex: 5, stepIndices: [5], timeMs: LATER_MS, usage: [22, 2, 0, 0] }),
  ] });
  const requests = events.filter((event) => event.t === 'request');
  assert.deepEqual(requests.map((event) => event.ts), [new Date(STEP_MS).toISOString(), new Date(LATER_MS).toISOString()]);
  assert.deepEqual(events.map((event) => `${event.t}:${event.offset ?? event.key}`), [
    'meta:undefined', 'request:antigravity:request-0', 'call:undefined', 'arrival:2', 'call:undefined', 'arrival:3', 'request:antigravity:request-1',
  ]);
  const fold = createFold({ harness: 'antigravity' });
  for (const event of events) fold.add(event);
  const digest = fold.digest();
  const tokens = (row) => row.slice(7).reduce((sum, value) => sum + value, 0);
  assert.equal(digest.requests, 2);
  assert.ok(digest.rows.some((row) => row[3] === 1 && tokens(row) > 0), 'tool results fund the next request');
  assert.ok(digest.rows.some((row) => row[3] === 0 && tokens(row) > 0), 'the first request keeps startup usage');
});

test('compaction spend precedes reset and unmatched or duplicate generations reconcile in index order', () => {
  const steps = [step(1, 15), step(2, 23)];
  const generations = [
    generation({ idx: 0, requestId: 'first', stepIndices: [1], timeMs: STEP_MS }),
    generation({ idx: 1, requestId: 'duplicate', stepIndices: [1], timeMs: STEP_MS }),
    generation({ idx: 2, requestId: 'duplicate', stepIndices: [1], timeMs: STEP_MS }),
    generation({ idx: 3, requestId: 'compact', stepIndices: [2], timeMs: LATER_MS }),
    generation({ idx: 4, requestId: 'unmatched', stepIndices: [99], timeMs: LATER_MS + 1 }),
    generation({ idx: 5, requestId: 'zero', stepIndices: [1], usage: [0, 0, 0, 0] }),
  ];
  const events = antigravityEvents({ sessionId: 'session', steps, generations });
  assert.deepEqual(events.map((event) => event.t), ['meta', 'request', 'request', 'spend', 'reset', 'arrival', 'request']);
  assert.deepEqual(events.filter((event) => event.key).map((event) => event.key),
    ['antigravity:first', 'antigravity:duplicate', 'antigravity:compact', 'antigravity:unmatched']);
  assert.equal(events.find((event) => event.key === 'antigravity:compact').bucket, 'compaction');
});

test('timestamps match database fallback, attach-step rescue, and implausible-row skipping', () => {
  const old = Date.UTC(2026, 0, 1);
  const steps = [{ idx: 1, step_type: 15, metadata: { createdAtMs: old + 100 }, step_payload: bytes('') },
    { idx: 2, step_type: 15, metadata: { createdAtMs: old + 200 }, step_payload: bytes('') },
    { idx: 3, step_type: 15, metadata: { createdAtMs: old + 300 }, step_payload: bytes('') }];
  const generations = [
    generation({ idx: 0, requestId: 'last-index', stepIndex: 1, stepIndices: [2] }),
    generation({ idx: 1, requestId: 'attach-index', stepIndex: 99, stepIndices: [3] }),
    generation({ idx: 2, requestId: 'last-known', stepIndex: 99, stepIndices: [] }),
  ];
  const events = antigravityEvents({ fallbackMs: old, steps, generations });
  assert.deepEqual(events.filter((event) => event.t === 'request').map((event) => event.ts),
    [new Date(old + 100).toISOString(), new Date(old + 300).toISOString(), new Date(old + 300).toISOString()]);
  const invalid = antigravityEvents({ fallbackMs: NaN, generations: [generation({ idx: 4, stepIndices: [88] })] });
  assert.deepEqual(invalid, [{ t: 'meta', sessionId: 'session-db' }]);
});

test('EXPLAIN marker sets only the flag and tool arguments never leak into serialized events', () => {
  const secret = 'DO-NOT-RETAIN-THIS-PROMPT-OR-QUERY';
  const steps = [step(1, 14, null, bytes(`${EXPLAIN_MARKER}\n${secret}`)),
    step(2, 132, { callId: 'c', toolName: 'search_web', argsJson: JSON.stringify({ Query: secret }) }, bytes(secret))];
  const events = antigravityEvents({ steps });
  assert.equal(events[0].explain, true);
  assert.equal(events[0].chars, bytes(`${EXPLAIN_MARKER}\n${secret}`).length);
  assert.equal(JSON.stringify(events).includes(secret), false);
  assert.equal(JSON.stringify(events).includes(EXPLAIN_MARKER), false);
});
