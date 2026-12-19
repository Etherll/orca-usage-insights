// Google Gemini ids are bare in models.dev and prefixed with `gemini/` in LiteLLM. Both sources omit a
// cache-write rate because Google bills no cache write; an omitted cache-read rate still means unknown.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BUNDLED } from '../src/core/catalog-data.mjs';
import { buildCatalog, requestCost } from '../src/core/catalog.mjs';
import { diffCatalog } from '../src/core/price-diff.mjs';
import { normalizeModelId, parseLiteLLM, parseModelsDev } from '../src/core/price-sources.mjs';

const DATE = '2026-12-19';
const RATES = {
  'gemini-4-neon': [3, 15, 0.15],
  'gemini-4-hydrogen': [1.5, 7.5, 0.075],
  'gemini-4-carbon': [4, 20, 0.2],
  'gemini-4-argon': [4, 20, 0.2],
  'gemini-3.1-pro-preview': [2, 12, 0.2],
  'gemini-3-flash-preview': [0.5, 3, 0.05],
  'gemini-3.5-flash': [1.5, 9, 0.15],
  'gemini-3.6-flash': [0.75, 3.75, 0.075],
  'gemini-3.7-flash': [0.75, 3.75, 0.075],
  'gemini-3.8-flash': [0.75, 3.75, 0.075],
};
const TIER = ['gemini-3.1-pro-preview', 200000, [4, 18, 0.4]];
const MODELSDEV = {
  google: {
    models: {
      ...Object.fromEntries(Object.entries(RATES).map(([id, rates]) => [id, { cost: devCost(...rates) }])),
      'no-cache-read-listed': { cost: { input: 1, output: 2 } },
    },
  },
};
MODELSDEV.google.models[TIER[0]].cost.tiers = [{ ...devCost(...TIER[2]), tier: { type: 'context', size: TIER[1] } }];

const LITELLM = Object.fromEntries([
  ...Object.entries(RATES).map(([id, rates]) => [`gemini/${id}`, liteRow(...rates)]),
  ['gemini/no-cache-read-listed', { litellm_provider: 'gemini', input_cost_per_token: 1e-6, output_cost_per_token: 2e-6 }],
  ['gemini/a/b', liteRow(1, 2, 0.1)],
  ['gemini/other/gemini-4-neon', liteRow(1, 2, 0.1)],
]);
Object.assign(LITELLM[`gemini/${TIER[0]}`], {
  input_cost_per_token_above_200k_tokens: TIER[2][0] / 1e6,
  output_cost_per_token_above_200k_tokens: TIER[2][1] / 1e6,
  cache_read_input_token_cost_above_200k_tokens: TIER[2][2] / 1e6,
});
// Other modalities have their own rates; they do not make the text-token rates incomplete or uncertain.
Object.assign(LITELLM['gemini/gemini-3-flash-preview'], {
  input_cost_per_audio_token: 1e-6,
  cache_read_input_audio_token_cost: 1e-7,
  output_cost_per_reasoning_token: 3e-6,
});

function devCost(input, output, cacheRead) {
  return { input, output, cache_read: cacheRead };
}

function liteRow(input, output, cacheRead) {
  return {
    litellm_provider: 'gemini',
    input_cost_per_token: input / 1e6,
    output_cost_per_token: output / 1e6,
    cache_read_input_token_cost: cacheRead / 1e6,
  };
}

function parsedSources() {
  return {
    litellm: parseLiteLLM(LITELLM, { asOf: DATE }),
    modelsdev: parseModelsDev(MODELSDEV, { asOf: DATE, providers: ['google'] }),
  };
}

test('parseModelsDev reads Google Gemini rates and fills only the free cache write with zero', () => {
  const { entries, errors } = parseModelsDev(MODELSDEV, { asOf: DATE, providers: ['google'] });
  assert.deepEqual(errors, [{ id: 'no-cache-read-listed', provider: 'google', reason: 'missing cacheRead' }]);
  assert.deepEqual(entries.map((entry) => entry.id), Object.keys(RATES));
  for (const entry of entries) {
    assert.equal(entry.provider, 'google');
    assert.deepEqual([entry.input, entry.output, entry.cacheRead], RATES[entry.id]);
    assert.deepEqual(entry.cacheWrite, { default: 0 });
  }
});

test('parseLiteLLM maps gemini/<bareId> to Google and ignores nested slashes', () => {
  const { entries, errors, unknownFields } = parseLiteLLM(LITELLM, { asOf: DATE });
  assert.deepEqual(errors, [{ id: 'no-cache-read-listed', provider: 'google', reason: 'missing cacheRead' }]);
  assert.deepEqual(entries.map((entry) => entry.id), Object.keys(RATES));
  assert.ok(entries.every((entry) => entry.provider === 'google'));
  assert.ok(entries.every((entry) => entry.cacheWrite.default === 0));
  assert.equal(entries.some((entry) => entry.id.includes('/')), false);
  assert.equal(unknownFields['gemini-3-flash-preview'], undefined);
});

test('parseLiteLLM accepts Gemini only under its explicit one-level namespace', () => {
  const row = liteRow(1, 2, 0.1);
  const { entries, errors } = parseLiteLLM({
    'gemini-4-neon': row,
    'google/gemini-4-neon': row,
    'gemini/gemini-4-neon': { ...row, litellm_provider: 'google' },
  });
  assert.deepEqual(entries, []);
  assert.deepEqual(errors, []);
});

test('Gemini normalization strips only the explicit provider prefixes', () => {
  assert.equal(normalizeModelId('gemini/gemini-4-neon'), 'gemini-4-neon');
  assert.equal(normalizeModelId('google/gemini-4-neon'), 'gemini-4-neon');
  assert.equal(normalizeModelId('gemini-4-neon-20261219'), 'gemini-4-neon');
  assert.equal(normalizeModelId('gemini-4-neon-latest'), 'gemini-4-neon-latest');
});

test('both adapters read the 200k prompt tier for gemini-3.1-pro-preview', () => {
  const { litellm, modelsdev } = parsedSources();
  const expected = [{ above: 200000, input: 4, output: 18, cacheRead: 0.4, cacheWrite: { default: 0 } }];
  for (const source of [litellm, modelsdev]) {
    const entry = source.entries.find((entry) => entry.id === 'gemini-3.1-pro-preview');
    assert.deepEqual(entry.tiers, expected);
    const catalog = buildCatalog([entry]);
    assert.equal(requestCost({ model: entry.id, input: 200_000 }, catalog), 0.4);
    assert.equal(requestCost({ model: entry.id, input: 200_001 }, catalog), 0.800004);
  }
});

test('a Gemini request charges no extra for cache writes', () => {
  const { modelsdev } = parsedSources();
  const catalog = buildCatalog(modelsdev.entries);
  const record = { model: 'gemini-4-neon', input: 1_000_000, output: 1_000_000, cacheRead: 1_000_000 };
  assert.equal(requestCost({ ...record, cacheWrite: 0 }, catalog), 18.15);
  assert.equal(requestCost({ ...record, cacheWrite: 1_000_000 }, catalog), 18.15);
});

test('entries without a cache-read rate stay unpriced in both sources', () => {
  const { litellm, modelsdev } = parsedSources();
  for (const source of [litellm, modelsdev]) {
    assert.equal(source.entries.some((entry) => entry.id === 'no-cache-read-listed'), false);
    assert.equal(buildCatalog(source.entries).entries.has('no-cache-read-listed'), false);
  }
});

test('LiteLLM and models.dev agree and pre-tick every requested Gemini rate', () => {
  const { litellm, modelsdev } = parsedSources();
  const { rows } = diffCatalog(buildCatalog(modelsdev.entries), { litellm, modelsdev }, Object.keys(RATES));
  const expected = Object.keys(RATES).flatMap((id) => ['input', 'output', 'cacheRead', 'cacheWrite.default'].map((field) => `${id}.${field}`));
  expected.push(...['input', 'output', 'cacheRead', 'cacheWrite.default'].map((field) => `gemini-3.1-pro-preview.tier.200000.${field}`));
  assert.deepEqual(rows.map((row) => row.key).sort(), expected.sort());
  for (const row of rows) {
    assert.equal(row.status, 'agree', row.key);
    assert.equal(row.ticked, true, row.key);
  }
});

test('the regenerated bundle carries each requested Gemini price once', () => {
  const ids = BUNDLED.map((entry) => entry.id);
  assert.equal(new Set(ids).size, ids.length);
  const catalog = buildCatalog(BUNDLED);
  assert.deepEqual(catalog.problems, []);
  for (const [id, expected] of Object.entries(RATES)) {
    const entry = catalog.entries.get(id);
    assert.ok(entry, `${id} is bundled`);
    assert.equal(entry.provider, 'google');
    assert.deepEqual([entry.input, entry.output, entry.cacheRead], expected);
    assert.deepEqual(entry.cacheWrite, { default: 0 });
  }
  assert.deepEqual(catalog.entries.get(TIER[0]).tiers, [
    { above: TIER[1], input: TIER[2][0], output: TIER[2][1], cacheRead: TIER[2][2], cacheWrite: { default: 0 } },
  ]);
});

test('a new gemini-* override defaults to the Google provider', () => {
  const catalog = buildCatalog([], null, {
    models: {
      'gemini-custom': { input: 1, output: 2, cacheRead: 0.1, cacheWrite: { default: 0 } },
    },
  });
  assert.deepEqual(catalog.problems, []);
  assert.equal(catalog.entries.get('gemini-custom').provider, 'google');
});
