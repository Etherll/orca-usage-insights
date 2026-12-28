import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spendingAdvice } from '../src/core/breakdown/advice.mjs';

const bucket = (key, usd, est = false) => ({ key, usd, share: 0, est });
const makeView = (buckets = [], findings = [], analysedUsd = 100) => ({
  totals: { analysedUsd },
  buckets,
  findings,
});

test('advice is empty when there is no analysed cost or no relevant item', () => {
  assert.deepEqual(spendingAdvice(null), []);
  assert.deepEqual(spendingAdvice({}), []);
  assert.deepEqual(spendingAdvice(makeView([], [], 0)), []);
  assert.deepEqual(spendingAdvice(makeView([bucket('messages', 90)])), []);
});

test('advice takes the biggest buckets first and keeps at most four', () => {
  const suggestions = spendingAdvice(makeView([
    bucket('startup', 40),
    bucket('tools', 30),
    bucket('rebuilds', 20),
    bucket('replies', 10),
    bucket('output', 5),
  ]));
  assert.deepEqual(suggestions.map((s) => s.key), ['startup', 'tools', 'rebuilds', 'replies']);
  assert.ok(suggestions.every((s) => s.usd > 0 && s.title && s.actions.length >= 1 && s.actions.length <= 2));
  assert.match(suggestions[0].actions.join(' '), /unused MCP servers, plugins and skills/);
  assert.match(suggestions[0].actions.join(' '), /CLAUDE\.md.*AGENTS\.md/);
  assert.match(suggestions[1].actions.join(' '), /Filter command output/);
  assert.match(suggestions[1].actions.join(' '), /file ranges/);
  assert.match(suggestions[2].actions.join(' '), /Start a new session after a long break/);
});

test('advice keeps items at 5% or more and drops anything below', () => {
  assert.deepEqual(spendingAdvice(makeView([bucket('output', 5)])).map((s) => s.key), ['output']);
  assert.deepEqual(spendingAdvice(makeView([bucket('output', 4.99)])), []);
});

test('advice keeps estimated splits marked and reports share of analysed cost', () => {
  const [suggestion] = spendingAdvice(makeView([bucket('startup', 7.5, true)], [], 50));
  assert.equal(suggestion.est, true);
  assert.equal(suggestion.usd, 7.5);
  assert.equal(suggestion.share, 0.15);
});

test('advice aggregates findings by kind and sorts them with buckets by spend', () => {
  const suggestions = spendingAdvice(makeView(
    [bucket('startup', 40)],
    [
      { kind: 'large-results', usd: 12, est: true },
      { kind: 'large-results', usd: 8, est: false },
      { kind: 'repeat-reads', usd: 6, est: false },
      { kind: 'repeat-reads', usd: 4, est: false },
      { kind: 'cache-expired', usd: 9, est: false },
      { kind: 'other', usd: 80, est: false },
    ],
  ));
  assert.deepEqual(suggestions.map((s) => s.key), ['startup', 'large-results', 'repeat-reads', 'cache-expired']);
  const large = suggestions.find((s) => s.key === 'large-results');
  assert.equal(large.usd, 20);
  assert.equal(large.share, 0.2);
  assert.equal(large.est, true);
  assert.match(large.actions.join(' '), /Filter command output/);
  assert.match(suggestions.find((s) => s.key === 'repeat-reads').actions.join(' '), /Read each file once/);
  assert.match(suggestions.find((s) => s.key === 'cache-expired').actions.join(' '), /Start a new session after a long break/);
});

test('cache-expired findings are folded into the cache rebuilds suggestion when that bucket qualifies', () => {
  const suggestions = spendingAdvice(makeView(
    [bucket('rebuilds', 15)],
    [{ kind: 'cache-expired', usd: 9, est: false }],
  ));
  assert.deepEqual(suggestions.map((s) => s.key), ['rebuilds']);
  assert.match(suggestions[0].actions.join(' '), /Start a new session after a long break/);
});

test('advice copy says what was spent and never promises a savings figure', () => {
  const suggestions = spendingAdvice(makeView([
    bucket('startup', 60),
    bucket('tools', 50),
    bucket('rebuilds', 40),
    bucket('replies', 30),
    bucket('output', 20),
  ], [
    { kind: 'large-results', usd: 15, est: false },
    { kind: 'repeat-reads', usd: 10, est: false },
    { kind: 'cache-expired', usd: 5, est: false },
  ]));
  const copy = JSON.stringify(suggestions);
  assert.doesNotMatch(copy, /\b(save|saves|saved|saving|savings)\b/i);
});

test('the advice module is pure and uses no Node built-ins', () => {
  const source = readFileSync(new URL('../src/core/breakdown/advice.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /^\s*import\s/m);
  assert.doesNotMatch(source, /\brequire\s*\(/);
  assert.doesNotMatch(source, /['"]node:/);
});

test('tool-result findings are folded into the tool results suggestion when that bucket qualifies', () => {
  const suggestions = spendingAdvice(makeView(
    [bucket('tools', 30)],
    [{ kind: 'large-results', usd: 20 }, { kind: 'repeat-reads', usd: 8 }],
  ));
  assert.deepEqual(suggestions.map((s) => s.key), ['tools']);
});
