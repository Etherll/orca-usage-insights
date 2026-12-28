import test from 'node:test';
import assert from 'node:assert/strict';
import { buildReport } from '../src/core/report.mjs';

// Fixed "now" is local 2026-11-03 15:30. Every timestamp is built from local parts, so these
// assertions hold in any TZ.
const NOW = new Date(2026, 10, 3, 15, 30);
const ago = (days, hour = 12, minute = 0) => new Date(2026, 10, 3 - days, hour, minute);
const pad = (n) => String(n).padStart(2, '0');
const keyOf = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

function rec(date, over = {}) {
  return {
    provider: 'claude', ts: date.toISOString(), model: 'claude-opus-5-5', project: 'alpha', sessionId: 's1',
    input: 0, output: 0, cacheRead: 0, cacheWrite: 0, ...over,
  };
}
const build = (records, range = '7d', extra = {}) => buildReport(records, { range, now: NOW, ...extra });
const round = (n) => Math.round(n * 1e6) / 1e6;

test('topSessions ranks the costliest sessions first and puts unpriced-only sessions last', () => {
  const r = build([
    rec(ago(0), { sessionId: 's-older', input: 250_000 }), // $1
    rec(ago(1), { sessionId: 's-top', input: 500_000 }), // $2
    rec(ago(2), { sessionId: 's-unpriced', provider: 'codex', model: 'gpt-5-codex', input: 10_000_000 }),
  ]);

  assert.ok(r.topSessions.every((s) => !Object.hasOwn(s, 'sessionId')), 'session ids are not exposed');
  const [top, second, unpriced] = r.topSessions;
  assert.deepEqual([top.project, top.provider, top.model, top.day, top.turns], ['alpha', 'claude', 'claude-opus-5-5', keyOf(ago(1)), 1]);
  assert.equal(round(top.costUsd), 2);
  assert.equal(top.hasUnpriced, false);
  assert.equal(round(second.costUsd), 1);
  assert.equal(second.day, keyOf(ago(0)));
  assert.equal(unpriced.costUsd, null);
  assert.equal(unpriced.hasUnpriced, true);
  assert.equal(unpriced.provider, 'codex');
  assert.equal(unpriced.model, 'gpt-5-codex');
  assert.equal(unpriced.total, 10_000_000);
});

test('topSessions sums turns, tokens and models per session and names the costliest model', () => {
  const r = build([
    rec(ago(2), { sessionId: 'multi', model: 'claude-sonnet-4-5', input: 100_000 }), // $0.30
    rec(ago(1), { sessionId: 'multi', model: 'claude-opus-5-5', input: 250_000, output: 10_000 }), // $1 + $0.20
    rec(ago(1), { sessionId: 'multi', model: 'claude-opus-5-5', input: 10_000, cacheRead: 5_000, cacheWrite: 1_000 }),
  ], '7d', { includeCache: true });
  assert.equal(r.topSessions.length, 1);
  const s = r.topSessions[0];
  assert.equal(s.day, keyOf(ago(2)), 'the date is the first in-range day of the session, in local time');
  assert.equal(s.project, 'alpha');
  assert.equal(s.provider, 'claude');
  assert.equal(s.model, 'claude-opus-5-5');
  assert.equal(s.extraModels, 1);
  assert.equal(s.turns, 3);
  assert.equal(s.input, 360_000);
  assert.equal(s.output, 10_000);
  assert.equal(s.cacheRead, 5_000);
  assert.equal(s.cacheWrite, 1_000);
  assert.equal(s.total, 376_000);
  assert.equal(round(s.costUsd), 1.546);
  assert.equal(s.hasUnpriced, false);
});

test('a session mixing priced and unpriced usage keeps its priced cost and flags the plus', () => {
  const r = build([
    rec(ago(0), { sessionId: 'mixed', model: 'claude-opus-5-5', input: 250_000 }), // $1
    rec(ago(0), { sessionId: 'mixed', model: 'custom-unpriced', input: 9_000_000 }),
  ]);
  const s = r.topSessions[0];
  assert.equal(round(s.costUsd), 1);
  assert.equal(s.hasUnpriced, true);
  assert.equal(s.model, 'claude-opus-5-5', 'a priced model is costlier than an unpriced one');
  assert.equal(s.extraModels, 1);
  assert.equal(s.turns, 2);
});

test('sessions are distinct per provider and session id, like the session total', () => {
  const r = build([
    rec(ago(0), { sessionId: 'shared', input: 250_000 }), // claude $1
    rec(ago(0), { sessionId: 'shared', provider: 'codex', model: 'gpt-5-codex', input: 5_000_000 }),
  ]);
  assert.equal(r.totals.sessions, 2);
  assert.equal(r.topSessions.length, 2);
  assert.deepEqual(r.topSessions.map((s) => [s.provider, s.costUsd === null]), [['claude', false], ['codex', true]]);
});

test('topSessions follows the range, provider, model, host and scope filters', () => {
  const records = [
    rec(new Date(2026, 10, 1, 10), { sessionId: 'in-range', input: 250_000, model: 'claude-opus-5-5', host: 'ssh:box', cwd: '/w/app' }),
    rec(new Date(2026, 9, 20, 10), { sessionId: 'too-old', input: 5_000_000, model: 'claude-opus-5-5', host: 'ssh:box', cwd: '/w/app' }),
    rec(new Date(2026, 10, 1, 10), { sessionId: 'wrong-host', input: 2_500_000, model: 'claude-opus-5-5', host: 'local', cwd: '/w/app' }),
    rec(new Date(2026, 10, 1, 10), { sessionId: 'wrong-model', input: 2_500_000, model: 'claude-sonnet-4-5', host: 'ssh:box', cwd: '/w/app' }),
    rec(new Date(2026, 10, 1, 10), { sessionId: 'wrong-scope', input: 2_500_000, model: 'claude-opus-5-5', host: 'ssh:box', cwd: '/elsewhere' }),
    rec(new Date(2026, 10, 1, 10), { sessionId: 'wrong-provider', input: 2_500_000, provider: 'codex', model: 'claude-opus-5-5', host: 'ssh:box', cwd: '/w/app' }),
  ];
  const narrowed = build(records, '7d', {
    providers: ['claude'],
    models: ['claude-opus-5-5'],
    hosts: ['ssh:box'],
    scope: { roots: ['/w'] },
  });
  assert.deepEqual(narrowed.topSessions.map((s) => [s.day, round(s.costUsd)]), [['2026-11-01', 1]]);

  const custom = build(records, 'custom', { startDate: '2026-10-01', endDate: '2026-10-31' });
  assert.deepEqual(custom.topSessions.map((s) => [s.day, round(s.costUsd)]), [['2026-10-20', 20]]);

  assert.deepEqual(build(records, '7d', { providers: [] }).topSessions, []);
  assert.deepEqual(build([], '7d').topSessions, []);
});

test('cache-token toggle changes topSessions token counts only and keeps the same ranking', () => {
  const records = [
    rec(ago(0), { sessionId: 'a', input: 250_000, cacheRead: 4_000_000, cacheWrite: 100_000 }), // $1
    rec(ago(0), { sessionId: 'b', provider: 'codex', model: 'gpt-5-codex', input: 10, cacheRead: 9_000_000 }),
  ];
  const full = build(records, '7d', { includeCache: true });
  const lean = build(records, '7d', { includeCache: false });
  assert.deepEqual(lean.topSessions.map((s) => [s.provider, s.costUsd, s.turns]), full.topSessions.map((s) => [s.provider, s.costUsd, s.turns]));
  assert.equal(full.topSessions[0].total, 4_350_000);
  assert.equal(lean.topSessions[0].total, 250_000);
  assert.equal(full.topSessions[1].total, 9_000_010);
  assert.equal(lean.topSessions[1].total, 10);
  assert.equal(lean.topSessions[0].cacheRead, 4_000_000, 'raw token components stay as recorded');
  assert.equal(lean.topSessions[0].cacheWrite, 100_000);
});

test('topSessions keeps ten sessions and orders ties deterministically', () => {
  const records = Array.from({ length: 12 }, (_, i) => rec(ago(0), { sessionId: `s${i}`, input: 250_000 * (i + 1) }));
  const r = build(records);
  assert.equal(r.topSessions.length, 10);
  assert.deepEqual(r.topSessions.map((s) => round(s.costUsd)), Array.from({ length: 10 }, (_, i) => 12 - i));

  const tie = build([
    rec(ago(0), { sessionId: 'newer', input: 250_000 }),
    rec(ago(2), { sessionId: 'older', input: 250_000 }),
  ]);
  assert.deepEqual(tie.topSessions.map((s) => s.day), [keyOf(ago(0)), keyOf(ago(2))], 'equal-cost sessions put the more recent day first');
});
