import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

test('regenerating prices keeps retired models but replaces listed rates and rejects invalid listings', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'usage-prices-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, 'scripts'));
  mkdirSync(join(cwd, 'src/core'), { recursive: true });
  for (const path of ['scripts/prices.mjs', 'src/core/price-sources.mjs', 'src/core/bands.mjs']) {
    copyFileSync(new URL('../' + path, import.meta.url), join(cwd, path));
  }
  writeFileSync(join(cwd, 'lite.json'), '{}');
  function generate(feed) {
    writeFileSync(join(cwd, 'dev.json'), JSON.stringify(feed));
    execFileSync(process.execPath, ['scripts/prices.mjs', 'lite.json', 'dev.json', '--write'], { cwd });
  }
  const model = { cost: { input: 3, output: 15, cache_read: 0.15 } };
  generate({
    google: { models: { 'gemini-old': model, 'gemini-current': model, 'gemini-invalid': model } },
    mistral: { models: { 'mistral-old': model } },
    opencode: { models: { 'gemini-old': model } },
  });
  generate({ google: { models: { 'gemini-current': { cost: { ...model.cost, input: 2 } }, 'gemini-invalid': {} } } });
  const { BUNDLED } = await import(pathToFileURL(join(cwd, 'src/core/catalog-data.mjs')));
  assert.deepEqual(BUNDLED.map((e) => [e.id, e.input]), [
    ['gemini-current', 2], ['gemini-old', 3], ['mistral-old', 3], ['opencode/gemini-old', 3],
  ]);
});
