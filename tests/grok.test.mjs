import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createGrokSource, findGrokSessions, readGrokSession } from '../src/node/grok-source.mjs';
import { createScanner } from '../src/node/scan.mjs';
import { buildReport } from '../src/core/report.mjs';
import { analyzeBreakdown } from '../src/core/breakdown/analyze.mjs';
import { buildCatalog, requestCost, resolveModel } from '../src/core/catalog.mjs';
import { parseModelsDev } from '../src/core/price-sources.mjs';
import { PROVIDER_LABELS } from '../src/core/provider-names.mjs';
import { PROVIDER_COLORS } from '../src/panel/charts.mjs';

const T0 = '2026-12-05T21:45:51.284096600Z';
const T1 = '2026-12-06T01:02:03.400000000Z';
const CID = 'C:\\work\\alpha';

async function temp(t) {
  const base = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'usage-grok-')));
  t.after(() => fsp.rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }));
  return base;
}

async function writeSession(base, { group = 'C%3A%5Cwork%5Calpha', sid = 'sess-1', summary = {}, usage = null, extra = {} } = {}) {
  const dir = path.join(base, '.grok', 'sessions', group, sid);
  await fsp.mkdir(dir, { recursive: true });
  if (summary !== null) await fsp.writeFile(path.join(dir, 'summary.json'), JSON.stringify(summary));
  if (usage !== null) await fsp.writeFile(path.join(dir, 'usage.json'), typeof usage === 'string' ? usage : JSON.stringify(usage));
  for (const [name, text] of Object.entries(extra)) await fsp.writeFile(path.join(dir, name), text);
  return dir;
}

const summary = (over = {}) => ({
  info: { id: 'sess-1', cwd: CID },
  created_at: '2026-12-05T21:40:00.000000000Z',
  updated_at: T0,
  current_model_id: 'grok-4.6',
  ...over,
});

const usage = (over = {}) => ({
  updatedAt: T0,
  session: {
    inputTokens: 140,
    outputTokens: 30,
    cachedReadTokens: 310,
    cacheCreationTokens: 7,
    reasoningTokens: 5,
    totalTokens: 487,
    modelCalls: 3,
    primaryModelId: 'grok-4.6',
  },
  turns: [
    {
      turnNumber: 1,
      endedAt: T0,
      turnId: 'turn-a',
      primaryModelId: 'grok-4.6',
      modelUsage: {
        'grok-4.6': { inputTokens: 100, outputTokens: 20, cachedReadTokens: 300, cacheCreationTokens: 0, reasoningTokens: 5, totalTokens: 420, modelCalls: 2 },
        'grok-4.5': { inputTokens: 40, outputTokens: 10, cachedReadTokens: 60, cacheCreationTokens: 7, reasoningTokens: 0, totalTokens: 117, modelCalls: 1 },
      },
    },
    {
      turnNumber: 2,
      endedAt: T1,
      turnId: 'turn-b',
      primaryModelId: 'grok-4.6',
      modelUsage: { 'grok-4.6': { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, cacheCreationTokens: 0, totalTokens: 0, modelCalls: 0 } },
    },
    {
      turnNumber: 3,
      endedAt: T1,
      turnId: 'turn-c',
      primaryModelId: 'grok-4.7',
      inputTokens: 11,
      outputTokens: 2,
      cachedReadTokens: 3,
      cacheCreationTokens: 1,
    },
  ],
  ...over,
});

test('Grok usage.json is read per turn and per model, with session id, model, time and project', async (t) => {
  const base = await temp(t);
  await writeSession(base, { summary: summary(), usage: usage() });
  const source = createGrokSource({ home: base, env: {}, fs: fsp });
  const result = await source.scan();
  assert.equal(result.errors, 0);
  assert.equal(result.changed, true);
  assert.equal(result.files, 1);
  assert.equal(result.sources.length, 1);
  const folder = result.folder;
  assert.equal(folder.kind, 'grok');
  assert.equal(folder.source, 'default');
  assert.equal(folder.state, 'ok');
  assert.equal(folder.files, 1);
  assert.equal(folder.records, 3, 'zero-token aborted turn is skipped');
  assert.equal(folder.latestRecordAt, new Date(T1).toISOString());
  assert.equal(path.basename(folder.path), 'sessions');

  const records = result.sources[0].table.toRecords();
  assert.equal(records.length, 3);
  assert.deepEqual(records[0], {
    key: 'grok:turn-a:grok-4.5',
    provider: 'grok',
    ts: new Date(T0).toISOString(),
    model: 'grok-4.5',
    project: 'alpha',
    sessionId: 'sess-1',
    input: 40,
    output: 10,
    cacheRead: 60,
    cacheWrite: 7,
    cacheWrite1h: 0,
    cwd: CID,
    host: 'local',
  });
  assert.deepEqual(records[1], {
    key: 'grok:turn-a:grok-4.6',
    provider: 'grok',
    ts: new Date(T0).toISOString(),
    model: 'grok-4.6',
    project: 'alpha',
    sessionId: 'sess-1',
    input: 100,
    output: 20,
    cacheRead: 300,
    cacheWrite: 0,
    cacheWrite1h: 0,
    cwd: CID,
    host: 'local',
  });
  assert.deepEqual(records[2], {
    key: 'grok:turn-c:grok-4.7',
    provider: 'grok',
    ts: new Date(T1).toISOString(),
    model: 'grok-4.7',
    project: 'alpha',
    sessionId: 'sess-1',
    input: 11,
    output: 2,
    cacheRead: 3,
    cacheWrite: 1,
    cacheWrite1h: 0,
    cwd: CID,
    host: 'local',
  });
});

test('Grok reads only summary.json and usage.json, never auth.json or message files', async (t) => {
  const base = await temp(t);
  const dir = await writeSession(base, {
    summary: summary(),
    usage: usage(),
    extra: {
      'auth.json': '{"secret":"never read"}',
      'chat_history.jsonl': '{"content":"private message text"}',
      'updates.jsonl': '{"params":{}}\n',
      'signals.json': '{"contextTokensUsed":999}',
    },
  });
  await fsp.writeFile(path.join(base, '.grok', 'auth.json'), '{"secret":"never read"}');
  const reads = [];
  const fs = {
    ...fsp,
    async readFile(file, ...rest) {
      reads.push(path.basename(file));
      return fsp.readFile(file, ...rest);
    },
  };
  const source = createGrokSource({ home: base, env: {}, fs });
  const result = await source.scan();
  assert.equal(result.sources[0].table.length, 3);
  assert.ok(reads.length >= 2);
  assert.ok(reads.every((name) => name === 'usage.json' || name === 'summary.json'), `unexpected read: ${reads.join(', ')}`);
  assert.equal(path.basename(dir), 'sess-1');
});

test('Grok falls back to the session summary when usage.json has no turns, and to summary time when endedAt is missing', async (t) => {
  const base = await temp(t);
  await writeSession(base, {
    sid: 'no-turns',
    summary: summary({ info: { id: 'no-turns', cwd: CID }, updated_at: T0 }),
    usage: {
      updatedAt: T0,
      session: {
        inputTokens: 100,
        outputTokens: 20,
        cachedReadTokens: 300,
        cacheCreationTokens: 0,
        primaryModelId: 'grok-4.6',
        modelUsage: {
          'grok-4.6': { inputTokens: 100, outputTokens: 20, cachedReadTokens: 300, cacheCreationTokens: 0 },
          'grok-4.5': { inputTokens: 5, outputTokens: 1, cachedReadTokens: 0, cacheCreationTokens: 0 },
        },
      },
      turns: [],
    },
  });
  await writeSession(base, {
    sid: 'no-ended',
    summary: summary({ info: { id: 'no-ended', cwd: CID }, updated_at: T0, current_model_id: 'grok-4.6' }),
    usage: {
      updatedAt: T0,
      session: {},
      turns: [{ turnNumber: 4, turnId: 'turn-d', primaryModelId: 'grok-4.6', inputTokens: 7, outputTokens: 3 }],
    },
  });
  const source = createGrokSource({ home: base, env: {}, fs: fsp });
  const result = await source.scan();
  const records = result.sources.flatMap((s) => s.table.toRecords());
  const byKey = Object.fromEntries(records.map((r) => [r.key, r]));
  assert.ok(byKey['grok:no-turns:session:grok-4.6']);
  assert.equal(byKey['grok:no-turns:session:grok-4.6'].input, 100);
  assert.ok(byKey['grok:no-turns:session:grok-4.5']);
  assert.ok(byKey['grok:turn-d:grok-4.6']);
  assert.equal(byKey['grok:turn-d:grok-4.6'].ts, new Date(T0).toISOString());
  assert.equal(byKey['grok:turn-d:grok-4.6'].input, 7);
});

test('GROK_HOME overrides ~/.grok, and a missing Grok folder is an empty source', async (t) => {
  const base = await temp(t);
  const custom = path.join(base, 'custom-grok');
  const dir = path.join(custom, 'sessions', 'C%3A%5Cwork%5Calpha', 's-h');
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(path.join(dir, 'summary.json'), JSON.stringify(summary({ info: { id: 's-h', cwd: CID } })));
  await fsp.writeFile(path.join(dir, 'usage.json'), JSON.stringify(usage()));

  const found = await findGrokSessions({ env: { GROK_HOME: custom }, home: base, fs: fsp });
  assert.equal(found.source, 'environment');
  assert.equal(found.missing, false);
  assert.equal(found.sessions.length, 1);
  const source = createGrokSource({ env: { GROK_HOME: custom }, home: base, fs: fsp });
  const result = await source.scan();
  assert.equal(result.sources[0].table.length, 3);
  assert.equal(result.folder.source, 'environment');
  assert.equal(result.folder.state, 'ok');

  const empty = createGrokSource({ env: { GROK_HOME: path.join(base, 'nope') }, home: base, fs: fsp });
  const none = await empty.scan();
  assert.equal(none.sources.length, 0);
  assert.equal(none.folder.state, 'empty');
  assert.equal(none.files, 0);
});

test('Grok caches unchanged sessions across restarts, honors disabledFolders, and drops deleted usage', async (t) => {
  const base = await temp(t);
  const dir = await writeSession(base, { summary: summary(), usage: usage() });
  const usageFile = path.join(dir, 'usage.json');
  const summaryFile = path.join(dir, 'summary.json');
  const stamp = new Date(Date.UTC(2026, 11, 5, 21, 45, 51));
  await fsp.utimes(usageFile, stamp, stamp);
  await fsp.utimes(summaryFile, stamp, stamp);

  const cacheFile = path.join(base, 'cache', 'grok-cache-v1.json');
  const source1 = createGrokSource({ home: base, env: {}, fs: fsp, cacheFile });
  const run1 = await source1.scan();
  assert.equal(run1.sources[0].table.length, 3);
  await source1.flush();
  assert.ok(await fsp.stat(cacheFile));

  const sessionsDir = path.join(base, '.grok', 'sessions');
  const offRun = await source1.scan({ force: true, disabled: [sessionsDir] });
  assert.equal(offRun.sources.length, 0);
  assert.equal(offRun.folder.state, 'off');
  const onRun = await source1.scan({ force: true });
  assert.equal(onRun.sources[0].table.length, 3);

  // A fresh source with the same cache does not re-read an unchanged session.
  const reads = [];
  const fs = {
    ...fsp,
    async readFile(file, ...rest) {
      reads.push(path.basename(file));
      return fsp.readFile(file, ...rest);
    },
  };
  const { size } = await fsp.stat(usageFile);
  await fsp.writeFile(usageFile, Buffer.alloc(size, 1));
  await fsp.utimes(usageFile, stamp, stamp);
  await fsp.utimes(summaryFile, stamp, stamp);
  const source2 = createGrokSource({ home: base, env: {}, fs, cacheFile });
  const run2 = await source2.scan();
  assert.equal(run2.sources[0].table.length, 3);
  assert.equal(run2.errors, 0);
  assert.deepEqual(reads.filter((name) => name === 'usage.json' || name === 'summary.json'), []);

  await fsp.rm(usageFile);
  const source3 = createGrokSource({ home: base, env: {}, fs: fsp, cacheFile });
  const run3 = await source3.scan();
  assert.equal(run3.records ?? 0, 0);
  assert.equal(run3.sources.length, 0);
  assert.equal(run3.folder.state, 'empty');
});

test('createScanner merges Grok and dedupes copied turns by turn id across sessions', async (t) => {
  const base = await temp(t);
  await writeSession(base, { sid: 'parent', summary: summary({ info: { id: 'parent', cwd: CID } }), usage: usage() });
  // A forked session repeats the same turn id with the same real usage.
  await writeSession(base, {
    sid: 'child',
    summary: summary({ info: { id: 'child', cwd: CID } }),
    usage: usage({
      turns: [
        {
          turnNumber: 1,
          endedAt: T0,
          turnId: 'turn-a',
          primaryModelId: 'grok-4.6',
          modelUsage: {
            'grok-4.6': { inputTokens: 100, outputTokens: 20, cachedReadTokens: 300, cacheCreationTokens: 0, reasoningTokens: 5, totalTokens: 420, modelCalls: 2 },
            'grok-4.5': { inputTokens: 40, outputTokens: 10, cachedReadTokens: 60, cacheCreationTokens: 7, reasoningTokens: 0, totalTokens: 117, modelCalls: 1 },
          },
        },
      ],
    }),
  });
  const cacheFile = path.join(base, 'cache', 'scan-cache.json');
  const scanner = createScanner({ home: base, env: {}, cacheFile, threads: 0 });
  const run = await scanner.scan();
  const records = run.records.toRecords();
  assert.equal(records.length, 3, 'copied turn ids count once');
  assert.equal(records.every((r) => r.provider === 'grok'), true);
  assert.deepEqual(records.map((r) => r.key).sort(), ['grok:turn-a:grok-4.5', 'grok:turn-a:grok-4.6', 'grok:turn-c:grok-4.7']);
  const folder = run.folders.find((f) => f.kind === 'grok');
  assert.equal(folder?.state, 'ok');
  assert.equal(folder?.records, 3);
  assert.equal(run.files, 2);

  scanner.setExtraRoots({ disabled: [path.join(base, '.grok', 'sessions')] });
  const off = await scanner.scan({ force: true });
  assert.equal(off.records.length, 0);
  assert.equal(off.folders.find((f) => f.kind === 'grok')?.state, 'off');
  await scanner.flush();
});

test('Grok records flow through totals, rankings, filters and status bar inputs; provider name and color exist', async (t) => {
  const base = await temp(t);
  await writeSession(base, { summary: summary(), usage: usage() });
  const source = createGrokSource({ home: base, env: {}, fs: fsp });
  const run = await source.scan();
  const records = run.records ?? run.sources.flatMap((s) => s.table.toRecords());
  const now = new Date(2026, 11, 10, 12, 0, 0);
  const report = buildReport(records, { range: 'all', now });
  assert.equal(report.totals.turns, 3);
  assert.equal(report.totals.input, 151);
  assert.equal(report.totals.output, 32);
  assert.equal(report.totals.cacheRead, 363);
  assert.equal(report.totals.cacheWrite, 8);
  assert.equal(report.totals.sessions, 1);
  assert.deepEqual(report.providers, ['grok']);
  assert.equal(report.byProvider[0].provider, 'grok');
  assert.equal(report.byProvider[0].turns, 3);
  assert.ok(report.byModel.some((m) => m.model === 'grok-4.6'));
  assert.ok(report.byProject.some((p) => p.project === 'alpha'));
  assert.ok(report.seriesByProvider.some((s) => s.provider === 'grok'));
  assert.ok(report.byDayModel.every((r) => r.provider === 'grok'));
  assert.ok(report.totals.costUsd > 0, 'priced from the public xAI list');
  assert.equal(report.totals.hasUnpriced, false);

  const filtered = buildReport(records, { range: 'all', now, providers: ['grok'] });
  assert.equal(filtered.totals.turns, 3);
  const other = buildReport(records, { range: 'all', now, providers: ['claude'] });
  assert.equal(other.totals.turns, 0);
  assert.deepEqual(other.providers, ['grok'], 'filter list still names providers present');
  assert.equal(PROVIDER_LABELS.grok, 'Grok');
  assert.ok(PROVIDER_COLORS.grok);

  const catalog = buildCatalog((await import('../src/core/catalog-data.mjs')).BUNDLED);
  const view = analyzeBreakdown({ records, catalog, range: 'all', now });
  assert.ok(view.totals.notAnalysed.some((r) => r.reason === 'grok'));
});

test('xAI prices come from models.dev, never guessed', async () => {
  const json = {
    xai: {
      models: {
        'grok-4.6': {
          cost: {
            input: 2,
            output: 6,
            cache_read: 0.5,
            tiers: [{ input: 4, output: 12, cache_read: 1, tier: { type: 'context', size: 200000 } }],
          },
        },
        'grok-image': {},
      },
    },
  };
  const { entries, errors } = parseModelsDev(json, { asOf: '2026-12-28', providers: ['xai'] });
  assert.deepEqual(errors, [{ id: 'grok-image', provider: 'xai', reason: 'no cost' }]);
  assert.equal(entries.length, 1);
  const entry = entries[0];
  assert.equal(entry.id, 'grok-4.6');
  assert.equal(entry.provider, 'xai');
  assert.equal(entry.input, 2);
  assert.equal(entry.output, 6);
  assert.equal(entry.cacheRead, 0.5);
  assert.deepEqual(entry.cacheWrite, { default: 0 });
  assert.deepEqual(entry.tiers, [{ above: 200000, input: 4, output: 12, cacheRead: 1, cacheWrite: { default: 0 } }]);
  const catalog = buildCatalog(entries);
  assert.equal(resolveModel('grok-4.6', catalog).provider, 'xai');
  assert.deepEqual(entry.cacheWrite, { default: 0 });
  assert.ok(Math.abs(requestCost({ model: 'grok-4.6', input: 1_000, output: 1_000, cacheRead: 1_000, cacheWrite: 0 }, catalog) - 0.0085) < 1e-9);
  // Over 200k input+cache tokens the models.dev tier applies.
  assert.ok(Math.abs(requestCost({ model: 'grok-4.6', input: 200_001, output: 0, cacheRead: 0, cacheWrite: 0 }, catalog) - 0.800004) < 1e-9);
  // xAI lists no cache-write rate, so models.dev's omission is priced as no charge (not an unknown gap).
  assert.deepEqual(entry.tiers, [{ above: 200000, input: 4, output: 12, cacheRead: 1, cacheWrite: { default: 0 } }]);
  assert.ok(Math.abs(requestCost({ model: 'grok-4.6', input: 0, output: 0, cacheRead: 0, cacheWrite: 1_000_000 }, catalog)) < 1e-9);

  const bundled = buildCatalog((await import('../src/core/catalog-data.mjs')).BUNDLED);
  for (const model of ['grok-4.5', 'grok-4.6', 'grok-4.7']) {
    const found = resolveModel(model, bundled);
    assert.ok(found, `${model} is bundled`);
    assert.equal(found.provider, 'xai');
  }
});
