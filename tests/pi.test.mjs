import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createPiParser, parsePiTranscript } from '../src/core/records.mjs';
import { mergeTables } from '../src/core/record-store.mjs';
import { tableFromRecords } from '../src/core/table.mjs';
import { createScanner } from '../src/node/scan.mjs';

const T = '2026-10-01T10:00:00.000Z';
const EPOCH = Date.parse(T);
const lines = (...items) => items.join('\n') + '\n';

const sessionLine = ({ id = 'sess-1', cwd = '/w/demo', ts = T } = {}) =>
  JSON.stringify({ type: 'session', version: 3, id, timestamp: ts, cwd });

// A usage line as Pi writes it: epoch ms inside message, ISO on the envelope. `usage: null` drops the
// field; `epoch: null` drops message.timestamp, leaving only the envelope time.
function piLine({ id = 'm1', role = 'assistant', model = 'deepseek-v4-1-flash-1017', usage = { input: 10717, output: 377, cacheRead: 0, cacheWrite: 0 }, ts = T, epoch = EPOCH } = {}) {
  return JSON.stringify({
    type: 'message',
    ...(id === null ? {} : { id }),
    timestamp: ts,
    message: { role, ...(model === null ? {} : { model }), ...(usage === null ? {} : { usage }), ...(epoch === null ? {} : { timestamp: epoch }) },
  });
}

test('pi transcript parses usage lines and takes project and session from the session line', () => {
  const text = lines(
    sessionLine({ id: 's-uuid', cwd: '/home/me/work/demo' }),
    JSON.stringify({ type: 'model_change', id: 'mc1', timestamp: T, provider: 'mistral', modelId: 'deepseek-v4-1-flash-1017' }),
    JSON.stringify({ type: 'message', id: 'u1', timestamp: T, message: { role: 'user', content: 'hello' } }),
    JSON.stringify({ type: 'message', id: 't1', timestamp: T, message: { role: 'toolResult', content: 'output' } }),
    JSON.stringify({ type: 'custom', id: 'c1', timestamp: T, customType: 'note' }),
    piLine({ id: 'a1' }),
    JSON.stringify({ type: 'compaction', id: 'k1', timestamp: T, summary: 'summary' }),
  );
  assert.deepEqual(parsePiTranscript(text, { sessionId: 'file-name', project: 'ctx-project' }), [
    {
      key: `pi:a1:${EPOCH}`,
      provider: 'pi',
      ts: T,
      model: 'deepseek-v4-1-flash-1017',
      project: 'demo',
      sessionId: 's-uuid',
      input: 10717,
      output: 377,
      cacheRead: 0,
      cacheWrite: 0,
      cacheWrite1h: 0,
      cwd: '/home/me/work/demo',
      host: 'local',
    },
  ]);
});

test('a repeated pi message id is deduped, the last line wins, and dedupe holds across pushes', () => {
  const text = lines(sessionLine(), piLine({ id: 'a1', usage: { input: 10, output: 1 } }), piLine({ id: 'a1', usage: { input: 20, output: 2 } }), piLine({ id: 'a2', usage: { input: 30, output: 3 } }));
  const records = parsePiTranscript(text, {});
  assert.deepEqual(records.map((r) => r.key), [`pi:a1:${EPOCH}`, `pi:a2:${EPOCH}`]);
  assert.deepEqual(records.map((r) => r.output), [2, 3]);

  const parser = createPiParser({});
  parser.push(lines(piLine({ id: 'a1', usage: { input: 10, output: 1 } })));
  parser.push(lines(piLine({ id: 'a1', usage: { input: 20, output: 2 } })));
  assert.deepEqual(parser.records().map((r) => r.output), [2]);
});

test('pi records fall back to context project and session without a session line', () => {
  const [record] = parsePiTranscript(lines(piLine({ id: 'a1' })), { sessionId: 'file-session', project: 'ctx-project' });
  assert.equal(record.project, 'ctx-project');
  assert.equal(record.sessionId, 'file-session');
  assert.equal(record.cwd, '');
});

test('a pi line without a message id is kept and never deduped', () => {
  const records = parsePiTranscript(lines(piLine({ id: null }), piLine({ id: null })), {});
  assert.equal(records.length, 2);
  assert.ok(records.every((r) => !('key' in r)));
});

test('epoch ms inside message set the record time, and the envelope ISO is the fallback', () => {
  const [fromEpoch] = parsePiTranscript(lines(piLine({ id: 'a1', epoch: Date.parse('2026-10-02T08:30:00.000Z'), ts: '' })), {});
  assert.equal(fromEpoch.ts, '2026-10-02T08:30:00.000Z');
  const [fromEnvelope] = parsePiTranscript(lines(piLine({ id: 'a2', epoch: null, ts: '2026-10-03T09:00:00.000Z' })), {});
  assert.equal(fromEnvelope.ts, '2026-10-03T09:00:00.000Z');
  // A timestamp outside the sane year range is bad data, not a record.
  assert.deepEqual(parsePiTranscript(lines(piLine({ id: 'a3', epoch: null, ts: '2019-01-01T00:00:00.000Z' })), {}), []);
});

// Entry ids are 8 hex characters, unique only within their session, so the key adds the entry's time.
test('two sessions that drew the same entry id both count; a copied line counts once', () => {
  const table = (...items) => tableFromRecords(parsePiTranscript(lines(...items), {}));
  const one = table(piLine({ id: 'deadbeef' }));
  const copy = table(sessionLine({ id: 'fork' }), piLine({ id: 'deadbeef' }));
  const other = table(piLine({ id: 'deadbeef', epoch: EPOCH + 1 }));
  assert.equal(mergeTables([one, copy]).length, 1);
  assert.equal(mergeTables([one, other]).length, 2);
});

test('pi counts every line that spent tokens: tool results, summaries and usage entries', () => {
  const usage = (output, extra = {}) => ({ input: 1, output, cacheRead: 0, cacheWrite: 0, ...extra });
  const entry = (type, id, extra) => JSON.stringify({ type, id, timestamp: T, ...extra });
  const records = parsePiTranscript(lines(
    sessionLine(),
    piLine({ id: 'a1', model: 'main', usage: usage(2, { cacheWrite: 10, cacheWrite1h: 4 }) }),
    piLine({ id: 't1', role: 'toolResult', model: null, usage: usage(3) }),
    entry('compaction', 'c1', { summary: 's', usage: usage(4) }),
    entry('branch_summary', 'b1', { summary: 's', usage: usage(5) }),
    entry('usage', 'w1', { kind: 'cache_warm', model: 'warm', usage: usage(6) }),
    entry('custom', 'x1', { usage: usage(7) }),
    piLine({ id: 'a2', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }),
  ), {});
  assert.deepEqual(records.map((r) => [r.output, r.model, r.cacheWrite1h]), [
    [2, 'main', 4], [3, 'unknown', 0], [4, 'main', 0], [5, 'main', 0], [6, 'warm', 0],
  ]);
});

test('a pi line without usage, and user messages, produce no record', () => {
  const text = lines(
    piLine({ id: 'a1', usage: null }),
    piLine({ id: 'u1', role: 'user' }),
    piLine({ id: 't1', role: 'toolResult', usage: null }),
    'not json',
    JSON.stringify({ type: 'message', id: 'x1', timestamp: T, message: { role: 'assistant', usage: 'not an object' } }),
  );
  assert.deepEqual(parsePiTranscript(text, {}), []);
});

test('pi parser state is JSON-safe, restorable, and keeps project, session and dedupe', () => {
  const first = createPiParser({ sessionId: 'file', project: 'ctx' });
  first.push(lines(sessionLine({ id: 's-uuid', cwd: '/w/demo' })));
  const saved = JSON.parse(JSON.stringify(first.state()));
  const resumed = createPiParser({ sessionId: 'file', project: 'ctx' }, saved);
  resumed.push(lines(piLine({ id: 'a1', usage: { input: 5, output: 6 } }), piLine({ id: 'a2' })));
  assert.deepEqual(resumed.records(), [
    { key: `pi:a1:${EPOCH}`, provider: 'pi', ts: T, model: 'deepseek-v4-1-flash-1017', project: 'demo', sessionId: 's-uuid', input: 5, output: 6, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, cwd: '/w/demo', host: 'local' },
    { key: `pi:a2:${EPOCH}`, provider: 'pi', ts: T, model: 'deepseek-v4-1-flash-1017', project: 'demo', sessionId: 's-uuid', input: 10717, output: 377, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, cwd: '/w/demo', host: 'local' },
  ]);
});

test('an unterminated trailing pi line is ignored until it arrives with its newline', () => {
  const parser = createPiParser({});
  parser.push(piLine({ id: 'a1' }).slice(0, -1));
  assert.equal(parser.records().length, 0);
  parser.push(`${piLine({ id: 'a1' })}\n`);
  assert.equal(parser.records().length, 1);
});

async function fixture(t) {
  const base = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'usage-pi-')));
  t.after(() => fsp.rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const agent = path.join(base, 'pi-agent');
  await fsp.mkdir(path.join(agent, 'sessions', '--w-demo'), { recursive: true });
  return { base, agent, file: (...parts) => path.join(agent, 'sessions', '--w-demo', ...parts) };
}

test('the scanner reads a Pi agent root from PI_CODING_AGENT_DIR and the default home location', async (t) => {
  const fx = await fixture(t);
  await fsp.writeFile(fx.file('2026-10-01T10-00-00-000Z_s1.jsonl'), lines(sessionLine({ id: 's1', cwd: '/w/demo' }), piLine({ id: 'a1' })));
  let clock = 1_000_000;

  const fromEnv = await createScanner({ env: { PI_CODING_AGENT_DIR: fx.agent }, home: fx.base, now: () => clock }).scan();
  assert.equal(fromEnv.records.length, 1);
  const [record] = fromEnv.records.toRecords();
  assert.equal(record.provider, 'pi');
  assert.equal(record.project, 'demo');
  assert.equal(record.sessionId, 's1');
  const envFolder = fromEnv.folders.find((f) => f.path === fx.agent);
  assert.deepEqual([envFolder.kind, envFolder.source, envFolder.state, envFolder.files, envFolder.records], ['pi', 'environment', 'ok', 1, 1]);

  // The default location, ~/.pi/agent/sessions, is walked too, and only sessions.
  const home = path.join(fx.base, '.pi', 'agent');
  await fsp.mkdir(path.join(home, 'sessions', '--w-other'), { recursive: true });
  await fsp.writeFile(path.join(home, 'sessions', '--w-other', 's2.jsonl'), lines(sessionLine({ id: 's2', cwd: '/w/other' }), piLine({ id: 'a2' })));
  await fsp.writeFile(path.join(home, 'stray.jsonl'), lines(piLine({ id: 'stray' })));
  const fromHome = await createScanner({ env: {}, home: fx.base, now: () => clock }).scan();
  const pi = fromHome.records.toRecords().filter((r) => r.provider === 'pi');
  assert.deepEqual(pi.map((r) => r.sessionId), ['s2'], 'only sessions/ is walked, not stray files');
  const defaultFolder = fromHome.folders.find((f) => f.path === home);
  assert.deepEqual([defaultFolder.kind, defaultFolder.source, defaultFolder.files], ['pi', 'default', 1]);
});

test('a grown pi session is tailed and a repeated message id stays deduped', async (t) => {
  const fx = await fixture(t);
  const file = fx.file('s1.jsonl');
  const first = lines(sessionLine({ id: 's1', cwd: '/w/demo' }), piLine({ id: 'a1', usage: { input: 10, output: 1 } }));
  await fsp.writeFile(file, first);
  let clock = 1_000_000;
  const scanner = createScanner({ env: { PI_CODING_AGENT_DIR: fx.agent }, home: fx.base, cacheFile: path.join(fx.base, 'cache', 'scan-cache.json'), now: () => clock });
  assert.equal((await scanner.scan()).records.length, 1);
  await scanner.flush();

  await fsp.appendFile(file, lines(piLine({ id: 'a1', usage: { input: 20, output: 2 } }), piLine({ id: 'a2', usage: { input: 30, output: 3 } })));
  clock += 6_000;
  const restarted = createScanner({ env: { PI_CODING_AGENT_DIR: fx.agent }, home: fx.base, cacheFile: path.join(fx.base, 'cache', 'scan-cache.json'), now: () => clock });
  const result = await restarted.scan();
  assert.deepEqual(result.records.toRecords().map((r) => [r.key, r.output]), [[`pi:a1:${EPOCH}`, 2], [`pi:a2:${EPOCH}`, 3]]);
});

test('an extra Pi folder with sessions is read through sessions only; one without is walked whole', async (t) => {
  const fx = await fixture(t);
  await fsp.writeFile(fx.file('s1.jsonl'), lines(sessionLine({ id: 's1', cwd: '/w/demo' }), piLine({ id: 'a1' })));

  // Like a root: only its sessions directory is read, not its loose files.
  const withSessions = path.join(fx.base, 'pi-backup');
  await fsp.mkdir(path.join(withSessions, 'sessions'), { recursive: true });
  await fsp.writeFile(path.join(withSessions, 'sessions', 'old.jsonl'), lines(sessionLine({ id: 'old', cwd: '/w/old' }), piLine({ id: 'b1' })));
  await fsp.writeFile(path.join(withSessions, 'stray.jsonl'), lines(piLine({ id: 'stray' })));

  // No sessions directory: every transcript under it is read.
  const whole = path.join(fx.base, 'pi-loose');
  await fsp.mkdir(path.join(whole, 'deep'), { recursive: true });
  await fsp.writeFile(path.join(whole, 'deep', 'loose.jsonl'), lines(piLine({ id: 'loose' })));

  const scanner = createScanner({ env: { PI_CODING_AGENT_DIR: fx.agent }, home: fx.base });
  scanner.setExtraRoots({ claude: [], codex: [], pi: [withSessions, whole] });
  const result = await scanner.scan();
  assert.deepEqual(result.records.toRecords().map((r) => r.key).sort(), [`pi:a1:${EPOCH}`, `pi:b1:${EPOCH}`, `pi:loose:${EPOCH}`]);
  const extras = result.folders.filter((f) => f.source === 'extra');
  assert.deepEqual(extras.map((f) => [f.kind, f.state, f.files, f.records]), [
    ['pi', 'ok', 1, 1],
    ['pi', 'ok', 1, 1],
  ]);
});
