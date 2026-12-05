// Pi's model ids are the bare provider ids its subscription lists (zai-glm-5-3, mistral-large-4, ...).
// models.dev carries them under the `mistral` provider with no cache_write rate, because Mistral bills no
// cache write. These tests pin that parsing and the cost it gives a Pi record.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildCatalog, requestCost, resolveModel } from '../src/core/catalog.mjs';
import { parseModelsDev } from '../src/core/price-sources.mjs';

const DATE = '2026-01-01';
const MODELSDEV = {
  mistral: {
    models: {
      'deepseek-v4-1-flash-1017': { cost: { input: 0.3, output: 1.2, cache_read: 0.007 } },
      'mistral-large-4': { cost: { input: 0.7, output: 2.1, cache_read: 0.07 } },
      'zai-glm-5-3': { cost: { input: 1.4, output: 4.4, cache_read: 0.14 } },
      'zai-glm-5-3-flash': { cost: { input: 0.15, output: 0.5, cache_read: 0.03 } },
      'no-price-listed': { cost: { input: 1 } },
    },
  },
};
const RATES = {
  'deepseek-v4-1-flash-1017': [0.3, 1.2, 0.007],
  'mistral-large-4': [0.7, 2.1, 0.07],
  'zai-glm-5-3': [1.4, 4.4, 0.14],
  'zai-glm-5-3-flash': [0.15, 0.5, 0.03],
};

function catalogOf(json) {
  const parsed = parseModelsDev(json, { asOf: DATE, providers: ['mistral'] });
  return { parsed, catalog: buildCatalog(parsed.entries) };
}

test('every Pi Mistral model id resolves at its models.dev rate, with a zero cache write', () => {
  const { parsed, catalog } = catalogOf(MODELSDEV);
  assert.deepEqual(parsed.errors.map((e) => e.id), ['no-price-listed']); // an incomplete entry stays out
  for (const [id, [input, output, cacheRead]] of Object.entries(RATES)) {
    const entry = resolveModel(id, catalog);
    assert.ok(entry, `${id} resolves`);
    assert.equal(entry.provider, 'mistral');
    assert.equal(entry.input, input);
    assert.equal(entry.output, output);
    assert.equal(entry.cacheRead, cacheRead);
    assert.deepEqual(entry.cacheWrite, { default: 0 });
  }
});

test('a Pi record costs list rates, and cache writes add nothing on top', () => {
  const { catalog } = catalogOf(MODELSDEV);
  const record = { model: 'zai-glm-5-3', input: 1_000_000, output: 1_000_000, cacheRead: 1_000_000, cacheWrite: 1_000_000 };
  assert.equal(requestCost(record, catalog), 1.4 + 4.4 + 0.14);
  const noWrites = { ...record, cacheWrite: 0 };
  assert.equal(requestCost(noWrites, catalog), 1.4 + 4.4 + 0.14);
});

test('a model neither source prices stays unpriced instead of costing zero', () => {
  const { catalog } = catalogOf(MODELSDEV);
  assert.equal(resolveModel('some-unknown-pi-model', catalog), null);
  assert.equal(requestCost({ model: 'some-unknown-pi-model', input: 10, output: 10 }, catalog), null);
});
