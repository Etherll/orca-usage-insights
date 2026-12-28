import test from 'node:test'
import assert from 'node:assert/strict'
import { dayTicks, areaTrend, segmentBar, smoothPath, stackedBars, quarterHourBars, calendarHeatmap, punchCard, donut, hBars, sparkline, esc, levels } from '../src/panel/charts.mjs'
import { pixelBanner, paintScene, resample, skyFor } from '../src/panel/art.mjs'

const day = (d, v) => ({ day: d, input: v, output: v / 2, cacheRead: v * 4, cacheWrite: v / 4, total: v * 5.75, costUsd: 0 })
const wellFormed = (s) => {
  assert.match(s, /^<svg [^>]*>/)
  assert.ok(s.endsWith('</svg>'))
  assert.ok(!/NaN|undefined|Infinity/.test(s), 'no NaN/undefined in markup')
}

test('esc escapes markup', () => {
  assert.equal(esc(`<a href="x">'&`), '&lt;a href=&quot;x&quot;&gt;&#39;&amp;')
})

test('stackedBars renders one mark per day with tooltips and handles empty', () => {
  const s = stackedBars([day('2026-10-28', 100), day('2026-10-29', 0), day('2026-10-30', 300)])
  wellFormed(s)
  assert.equal((s.match(/class="mark"/g) || []).length, 3)
  assert.match(s, /Oct 28/)
  assert.match(stackedBars([]), /No usage yet/)
  assert.match(stackedBars([day('2026-10-28', 0)]), /No usage yet/)
})

test('calendarHeatmap places every day and uses quantile levels', () => {
  const cal = Array.from({ length: 182 }, (_, i) => ({ day: new Date(2026, 4, 5 + i).toLocaleDateString('en-CA'), total: i % 3 ? i : 0 }))
  const s = calendarHeatmap(cal)
  wellFormed(s)
  assert.equal((s.match(/class="mark cell/g) || []).length, 182)
  assert.deepEqual(levels([0, 1, 2, 3, 4]), [0, 1, 2, 3, 4])
  assert.deepEqual(levels([0, 0]), [0, 0])
})

test('punchCard draws 168 cells', () => {
  const grid = Array.from({ length: 168 }, (_, i) => i % 5)
  const s = punchCard(grid)
  wellFormed(s)
  assert.equal((s.match(/<circle/g) || []).length, 168)
  assert.match(punchCard([]), /No usage yet/)
})

test('donut skips zero segments and escapes labels', () => {
  const s = donut([{ label: '<b>', value: 3, color: 'red' }, { label: 'b', value: 0, color: 'blue' }, { label: 'c', value: 1, color: 'green' }])
  wellFormed(s)
  assert.equal((s.match(/class="mark"/g) || []).length, 2)
  assert.ok(!s.includes('<b>'))
  wellFormed(donut([]))
})

test('hBars truncates long labels and escapes', () => {
  const s = hBars([{ label: 'a-very-long-model-name-that-overflows', value: 10 }, { label: '<x>', value: 0 }])
  wellFormed(s)
  assert.match(s, /…/)
  assert.ok(!s.includes('<x>'))
})

test('sparkline handles short series', () => {
  wellFormed(sparkline([1]))
  wellFormed(sparkline([1, 4, 2]))
})

test('pixel banner is deterministic and follows the data', () => {
  const report = { generatedAt: new Date(2026, 10, 3, 22).toISOString(), range: '7d', daily: [1, 5, 2, 9, 3, 7, 4].map((v) => ({ total: v })), totals: { total: 100, output: 2, turns: 10 }, streak: { current: 3 }, today: { total: 4 }, peakDay: { total: 9 } }
  const a = pixelBanner(report)
  wellFormed(a)
  assert.equal(a, pixelBanner(report))
  const grid = paintScene(report)
  assert.equal(grid.length, 34)
  assert.equal(grid[0].length, 120)
  assert.ok(grid.every((row) => row.every((c) => /^#[0-9a-f]{6}$/.test(c))))
  wellFormed(pixelBanner({}))
  assert.deepEqual(resample([1, 2, 3, 4], 2), [3, 7])
  assert.equal(skyFor(12), 'day')
  assert.equal(skyFor(23), 'night')
})

test('areaTrend draws one smoothed line per provider with hover columns', () => {
  const mk = (p, vals) => ({ provider: p, daily: vals.map((v, i) => ({ day: `2026-10-2${i}`, total: v, costUsd: v / 10 })) })
  const s = areaTrend([mk('claude', [5, 9, 0, 3]), mk('codex', [1, 2, 8, 4])])
  wellFormed(s)
  assert.equal((s.match(/stroke-width="2"/g) || []).length, 2)
  assert.equal((s.match(/class="mark xhair"/g) || []).length, 4)
  wellFormed(areaTrend([mk('claude', [1])]))
  assert.match(areaTrend([mk('claude', [0, 0])]), /No usage yet/)
  assert.match(areaTrend([mk('claude', [5, 9])], { metric: 'costUsd', fmt: (v) => '$' + v }), /\$/)
})

test('smoothPath never dips below the lowest point (monotone)', () => {
  const pts = [[0, 100], [10, 100], [20, 0], [30, 100]]
  const ys = [...smoothPath(pts).matchAll(/-?\d+\.\d/g)].map((m) => Number(m[0]))
  assert.ok(Math.max(...ys) <= 100.05)
})

test('segmentBar gives tiny segments a visible minimum width and skips zeros', () => {
  const s = segmentBar([{ label: 'a', value: 1, color: 'red' }, { label: 'b', value: 0, color: 'x' }, { label: 'c', value: 1e6, color: 'blue' }])
  wellFormed(s)
  assert.equal((s.match(/class="mark"/g) || []).length, 2)
  assert.match(s, /width="4\.0"/)
  wellFormed(segmentBar([]))
})

test('dayTicks labels every day when there is room and always keeps the latest', () => {
  assert.deepEqual(dayTicks(7, 120), [0, 1, 2, 3, 4, 5, 6])
  assert.deepEqual(dayTicks(30, 10), [4, 9, 14, 19, 24, 29])
  assert.deepEqual(dayTicks(1, 300), [0])
})

const qhDay = () => Array.from({ length: 96 }, (_, i) => {
  const m = i * 15
  const hh = String(Math.floor(m / 60)).padStart(2, '0')
  const mm = String(m % 60).padStart(2, '0')
  return { minute: m, label: `${hh}:${mm}`, input: i === 10 ? 300 : i % 4 === 0 ? 40 : 0, output: i === 10 ? 100 : i % 5 === 0 ? 20 : 0, cacheRead: 0, cacheWrite: 0, total: i === 10 ? 400 : i % 4 === 0 ? 40 : 0, costUsd: i === 10 ? 1.5 : i % 4 === 0 ? 0.1 : 0 }
})
const tipsOf = (s) => [...s.matchAll(/data-tip="([^"]*)"/g)].map((m) => JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')))

test('quarterHourBars renders 96 hoverable marks with time labels, values and slot ranges', () => {
  const s = quarterHourBars(qhDay())
  wellFormed(s)
  assert.match(s, /^<svg class="chart" viewBox="0 0 720 190" role="img" aria-label="[^"]+" xmlns="http:\/\/www\.w3\.org\/2000\/svg">/)
  assert.equal((s.match(/<g class="mark"/g) || []).length, 96)
  assert.equal((s.match(/class="hit"/g) || []).length, 96)
  for (const t of ['00:00', '03:00', '06:00', '09:00', '12:00', '15:00', '18:00', '21:00']) assert.ok(s.includes(`>${t}</text>`), t)
  assert.ok(!s.includes('>22:30</text>'), 'only every third hour is labelled')
  const tips = tipsOf(s)
  assert.equal(tips.length, 96)
  assert.equal(tips[0].title, '00:00–00:15')
  assert.equal(tips[95].title, '23:45–24:00')
  assert.deepEqual(tips[10].rows, [['Input', 300], ['Output', 100], ['Cache read', 0], ['Cache write', 0]])
  assert.equal(tips[10].total, 400)
  assert.equal(tips[11].rows[0][1], 0)
  assert.match(s, /<line [^>]*class="axis"\/>/)
  assert.match(s, /<text x="0" y="11" class="t-muted">400<\/text>/)
})

test('quarterHourBars returns empty output for missing or all-zero buckets', () => {
  for (const input of [undefined, [], qhDay().map((b) => ({ ...b, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, costUsd: 0 }))]) {
    const s = quarterHourBars(input)
    wellFormed(s)
    assert.match(s, /No usage yet/)
    assert.match(s, /viewBox="0 0 720 190"/)
  }
  const narrow = quarterHourBars([], { width: 500, height: 120 })
  assert.match(narrow, /viewBox="0 0 500 120"/)
})

test('quarterHourBars stacks selected keys with their colors and rounds bar tops via clipPath', () => {
  const buckets = [
    { minute: 0, label: '00:00', input: 10, output: 20, cacheRead: 0, cacheWrite: 0, total: 30, costUsd: 0 },
    { minute: 15, label: '00:15', input: 5, output: 15, cacheRead: 0, cacheWrite: 0, total: 20, costUsd: 0 },
  ]
  const s = quarterHourBars(buckets, { width: 200 })
  wellFormed(s)
  assert.match(s, /<clipPath id="qh-c0">/)
  assert.match(s, /<clipPath id="qh-c1">/)
  assert.match(s, /clip-path="url\(#qh-c0\)"/)
  assert.match(s, /fill="var\(--s1\)"/)
  assert.match(s, /fill="var\(--s2\)"/)
  assert.ok(!s.includes('fill="var(--s3)"'), 'zero-valued keys are skipped')
  assert.equal((s.match(/fill="var\(--s1\)"/g) || []).length, 2)
  assert.equal((s.match(/fill="var\(--s2\)"/g) || []).length, 2)
  const tips = tipsOf(s)
  assert.equal(tips.length, 2)
  assert.equal(tips[1].title, '00:15–00:30')
  assert.equal(tips[1].total, 20)
  const custom = quarterHourBars(buckets, { keys: ['input'], colors: { input: 'tomato' }, labels: { input: 'In' }, id: 'day' })
  wellFormed(custom)
  assert.match(custom, /fill="tomato"/)
  assert.match(custom, /<clipPath id="day-c0">/)
  assert.ok(!tipsOf(custom)[0].hasOwnProperty('total'), 'single key omits total')
  assert.deepEqual(tipsOf(custom)[0].rows, [['In', 10]])
})

test('quarterHourBars cost mode formats values with fmt', () => {
  const money = (v) => `$${Number(v).toFixed(2)}`
  const s = quarterHourBars(qhDay(), { keys: ['costUsd'], colors: { costUsd: 'var(--s1)' }, labels: { costUsd: 'Cost' }, fmt: money })
  wellFormed(s)
  assert.equal((s.match(/<g class="mark"/g) || []).length, 96)
  const tips = tipsOf(s)
  assert.deepEqual(tips[10].rows, [['Cost', '$1.50']])
  assert.deepEqual(tips[12].rows, [['Cost', '$0.10']])
  assert.deepEqual(tips[1].rows, [['Cost', '$0.00']])
  assert.ok(!('total' in tips[10]))
  assert.match(s, />\$1\.50<\/text>/)
  assert.equal((s.match(/fill="var\(--s1\)"/g) || []).length, 25, 'only positive cost buckets draw a bar')
})

test('quarterHourBars escapes hostile labels and slot text', () => {
  const buckets = [
    { minute: 0, label: '<script>alert("x")</script>', input: 5, output: 0, cacheRead: 0, cacheWrite: 0, total: 5, costUsd: 0 },
    { minute: 15, label: '&<b>\'x\'</b>', input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, costUsd: 0 },
  ]
  const s = quarterHourBars(buckets, { labels: { input: '<img src=x onerror="hi">', output: "a&b'c", cacheRead: 'r', cacheWrite: 'w' } })
  wellFormed(s)
  assert.ok(!s.includes('<script>'))
  assert.ok(!s.includes('<img'))
  assert.ok(!s.includes('<b>'))
  assert.match(s, /&lt;script&gt;/)
  const tips = tipsOf(s)
  assert.equal(tips.length, 2)
  assert.equal(tips[0].rows[0][0], '<img src=x onerror="hi">')
  assert.equal(tips[0].rows[1][0], "a&b'c")
})

test('quarterHourBars falls back to index*15 for missing minutes and tolerates non-numeric values', () => {
  const buckets = [{ input: 'not-a-number' }, { input: '7', output: Infinity }, { minute: 1425, label: '23:45', input: 2 }]
  const s = quarterHourBars(buckets)
  wellFormed(s)
  const tips = tipsOf(s)
  assert.equal(tips[0].title, '00:00–00:15')
  assert.equal(tips[1].title, '00:15–00:30')
  assert.equal(tips[2].title, '23:45–24:00')
  assert.equal(tips[0].rows[0][1], 0)
  assert.equal(tips[1].rows[0][1], 7)
})

test('cost charts flag unpriced turns instead of showing them as free', () => {
  const money = (v) => `$${Number(v).toFixed(2)}`
  const cost = { keys: ['costUsd'], colors: { costUsd: 'var(--s1)' }, labels: { costUsd: 'Cost' }, fmt: money }
  const buckets = qhDay().map((b) => ({ ...b, hasUnpriced: false }))
  buckets[4] = { ...buckets[4], input: 1000, output: 0, total: 1000, costUsd: 1.5, hasUnpriced: true }
  buckets[5] = { ...buckets[5], input: 5000, output: 0, total: 5000, costUsd: 0, hasUnpriced: true }
  const s = quarterHourBars(buckets, cost)
  wellFormed(s)
  const tips = tipsOf(s)
  assert.deepEqual(tips[4].rows, [['Cost', '$1.50+']], 'priced and unpriced turns in one slot')
  assert.deepEqual(tips[5].rows, [['Cost', 'unpriced']], 'unpriced-only slot')
  assert.deepEqual(tipsOf(quarterHourBars(buckets))[4].rows[0], ['Input', 1000], 'tokens mode ignores the cost flag')

  const onlyUnpriced = quarterHourBars([buckets[5]], cost)
  wellFormed(onlyUnpriced)
  assert.match(onlyUnpriced, /No priced usage yet/)
  assert.doesNotMatch(onlyUnpriced, /No usage yet/)

  const daily = [
    { day: '2026-10-28', input: 1000, output: 0, cacheRead: 0, cacheWrite: 0, total: 1000, costUsd: 1.5, hasUnpriced: true },
    { day: '2026-10-29', input: 5000, output: 0, cacheRead: 0, cacheWrite: 0, total: 5000, costUsd: 0, hasUnpriced: true },
  ]
  const ds = stackedBars(daily, cost)
  wellFormed(ds)
  assert.deepEqual(tipsOf(ds).map((t) => t.rows), [[['Cost', '$1.50+']], [['Cost', 'unpriced']]])
  const dailyOnlyUnpriced = stackedBars([daily[1]], cost)
  wellFormed(dailyOnlyUnpriced)
  assert.match(dailyOnlyUnpriced, /No priced usage yet/)
  assert.doesNotMatch(dailyOnlyUnpriced, /No usage yet/)
  const dailyTokens = stackedBars(daily)
  wellFormed(dailyTokens)
  assert.deepEqual(tipsOf(dailyTokens)[1].rows[0], ['Input', 5000], 'tokens mode ignores the cost flag')

  // Tokens on $0-priced models are priced, just at zero: not unpriced, but no cost to chart.
  const freeSlot = { minute: 0, label: '00:00', input: 5000, output: 0, cacheRead: 0, cacheWrite: 0, total: 5000, costUsd: 0, hasUnpriced: false }
  const freeChart = quarterHourBars([freeSlot], cost)
  wellFormed(freeChart)
  assert.match(freeChart, /No cost in this range/)
  assert.doesNotMatch(freeChart, /No priced usage yet|No usage yet/)
  const freeDaily = stackedBars([{ day: '2026-10-28', ...freeSlot }], cost)
  wellFormed(freeDaily)
  assert.match(freeDaily, /No cost in this range/)
  assert.doesNotMatch(freeDaily, /No priced usage yet|No usage yet/)
})

test('stackedBars labels each of 7 days with its weekday', () => {
  const days = ['2026-10-28', '2026-10-29', '2026-10-30', '2026-10-31', '2026-11-01', '2026-11-02', '2026-11-03']
  const s = stackedBars(days.map((d, i) => day(d, i + 1)), { width: 900 })
  for (const d of ['Oct 28', 'Oct 29', 'Oct 30', 'Oct 31', 'Nov 1', 'Nov 2', 'Nov 3']) assert.ok(s.includes(`>${d}<`), d)
  assert.match(s, />Tue</)
})
