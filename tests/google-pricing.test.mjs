import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildCatalog, requestCost } from '../src/core/catalog.mjs';
import { parseModelsDev } from '../src/core/price-sources.mjs';

const parse = (models) => parseModelsDev({ google: { models } }, { providers: ['google'] });

test('a Google model without a cache-read rate stays unpriced', () => {
  const { entries, errors } = parse({ 'gemini-no-read': { cost: { input: 1, output: 2 } } });
  assert.deepEqual(entries, []);
  assert.deepEqual(errors, [{ id: 'gemini-no-read', provider: 'google', reason: 'missing cacheRead' }]);
});

test('a Google long-prompt tier applies above 200k, with free cache writes', () => {
  const { entries } = parse({
    'gemini-tiered': {
      cost: {
        input: 2, output: 12, cache_read: 0.2,
        tiers: [{ input: 4, output: 18, cache_read: 0.4, tier: { type: 'context', size: 200_000 } }],
      },
    },
  });
  const catalog = buildCatalog(entries);
  assert.equal(requestCost({ model: 'gemini-tiered', input: 200_000 }, catalog), 0.4);
  assert.equal(requestCost({ model: 'gemini-tiered', input: 200_001 }, catalog), 0.800004);
  assert.deepEqual(entries[0].tiers[0].cacheWrite, { default: 0 });
});

test('a new gemini-* override defaults to the Google provider', () => {
  const catalog = buildCatalog([], null, {
    models: { 'gemini-custom': { input: 1, output: 2, cacheRead: 0.1, cacheWrite: { default: 0 } } },
  });
  assert.deepEqual(catalog.problems, []);
  assert.equal(catalog.entries.get('gemini-custom').provider, 'google');
});
