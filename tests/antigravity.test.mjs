import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createScanner } from '../src/node/scan.mjs';
import { createSessionIndex, sessionKey } from '../src/core/sessions.mjs';
import { createSessionDetails } from '../src/node/session-details.mjs';

const sqlite = await import('node:sqlite').catch(() => null);

test('Antigravity CLI reads usage metadata, skips invalid counts, and updates a changed conversation', { skip: !sqlite }, async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'usage-agy-'));
  const dir = path.join(home, '.gemini', 'antigravity-cli', 'conversations');
  await fs.mkdir(dir, { recursive: true });
  const id = 'e9d4881f-16c2-45cf-a930-d7b709acd99d';
  const file = path.join(dir, `${id}.db`);
  const db = new sqlite.DatabaseSync(file);
  t.after(async () => {
    db.close();
    await fs.rm(home, { recursive: true, force: true });
  });
  db.exec(`
    CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB);
    CREATE TABLE trajectory_metadata_blob(id TEXT PRIMARY KEY, data BLOB);
    CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB);
  `);
  const first = new Date(2026, 9, 1, 10).getTime();
  const next = new Date(2026, 9, 2, 11).getTime();
  const stamp = (ms) => wire([1, ms / 1000]);
  const cwd = path.join(home, 'example-project');
  db.prepare('INSERT INTO trajectory_metadata_blob VALUES (?, ?)').run('main', wire([1, wire([1, pathToFileURL(cwd).href])], [2, stamp(first)]));
  const usage = (id, output = 20) => wire([2, 100], [3, output], [4, 7], [5, 50], [9, 5], [10, 15], [11, id]);
  const generation = (usage, { id = 'gemini-4-hydrogen', at, window } = {}) => wire([1, wire(
    [4, usage],
    [19, id],
    ...(at ? [[9, wire([4, stamp(at)])], [11, wire([1, 5])], [12, wire([1, 1])]] : []),
    ...(window ? [[9, wire([10, window])]] : []),
  )]);
  const insert = db.prepare('INSERT INTO gen_metadata VALUES (?, ?)');
  insert.run(1, generation(usage('one'), { at: first }));
  insert.run(2, generation(usage('bad', 99), { at: first }));

  const scanner = createScanner({ home, env: process.platform === 'win32' ? { USERPROFILE: home } : {}, threads: 0 });
  const firstScan = await scanner.scan();
  assert.equal(firstScan.records.length, 1);
  assert.match(firstScan.folders.find(({ kind }) => kind === 'antigravity').message, /1 unsupported usage record/);
  assert.deepEqual(firstScan.records.recordAt(0), {
    key: JSON.stringify(['antigravity', id, 'one']), provider: 'antigravity', ts: new Date(first).toISOString(), model: 'gemini-4-hydrogen',
    project: 'example-project', sessionId: id, input: 100, output: 20, cacheRead: 50, cacheWrite: 7, cacheWrite1h: 0, cwd, host: 'local',
  });

  const category = (name, tokens) => wire([1, name], [4, tokens]);
  const mix = wire([1, category('System Prompt', 70)], [1, category('Chat Messages', 120)], [2, 190]);
  insert.run(3, generation(usage('two'), { id: 'gemini-4-neon', window: wire([1, 190], [3, mix], [4, 512_000]) }));
  const step = db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)');
  step.run(0, 14, 3, null, null);
  step.run(1, 15, 3, wire([1, stamp(first)], [9, usage('one')]), null);
  step.run(2, 23, 3, null, null);
  step.run(3, 14, 3, null, null);
  step.run(4, 15, 3, wire([1, stamp(next)], [6, stamp(next + 2_000)], [7, stamp(next + 4_000)], [9, usage('two')]), Buffer.from('not read'));
  step.run(5, 23, 6, null, null);
  await fs.utimes(file, new Date(), new Date(Date.now() + 1000));
  const refreshed = await scanner.scan({ force: true });
  assert.equal(refreshed.records.length, 2);
  const index = createSessionIndex();
  index.update(refreshed.sources.map(({ table }) => table));
  const summary = index.summarize(sessionKey('antigravity', 'local', id));
  assert.equal(summary.latestAt, next, 'step timestamp is joined by response ID');
  assert.equal(summary.total, 340);
  assert.equal(summary.records, 2);
  assert.equal(summary.activity.unit, 'day');
  assert.deepEqual(summary.activity.buckets.map(({ total }) => total), [170, 170]);
  assert.deepEqual(summary.byModel.map(({ model }) => model), ['gemini-4-hydrogen', 'gemini-4-neon']);
  const details = createSessionDetails();
  const samples = await details.performance(summary, index.parts(summary.key), new Map(refreshed.sources.map((file) => [file.table, file])));
  assert.deepEqual(samples.first, { value: 1_500, samples: 2 });
  assert.deepEqual(samples.duration, { value: 4_500, samples: 2 });
  assert.equal(samples.speed.value, 40 / 6);
  const context = await details.context(summary, index.parts(summary.key), new Map(refreshed.sources.map((file) => [file.table, file])));
  assert.deepEqual(context.latest, { at: next, tokens: 190, limit: 512_000, estimated: true });
  assert.deepEqual(context.composition, { injected: 70, messages: 120 });
  assert.equal(context.compactions, 1);
  assert.deepEqual(context.turns, [
    { number: 1, first: 157, peak: 157, compactions: 1 },
    { number: 2, first: 190, firstEstimated: true, peak: 190, peakEstimated: true, compactions: 0 },
  ]);

  scanner.setExtraRoots({ disabled: [dir] });
  const disabled = await scanner.scan();
  assert.equal(disabled.records.length, 0);
});

function varint(value) {
  let n = value;
  const bytes = [];
  while (n >= 128) {
    bytes.push((n % 128) + 128);
    n = Math.floor(n / 128);
  }
  return Buffer.from([...bytes, n]);
}

function wire(...fields) {
  return Buffer.concat(fields.flatMap(([id, value]) => {
    if (typeof value === 'number') return [varint(id * 8), varint(value)];
    const bytes = Buffer.from(value);
    return [varint(id * 8 + 2), varint(bytes.length), bytes];
  }));
}
