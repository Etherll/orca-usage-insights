import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { MESSAGES, getLocale, setLocale, toggleLocale, t } from '../src/panel/i18n.js'
import { stackedBars, donut } from '../src/panel/charts.mjs'
import { headline, findings, notAnalysed, priceLine } from '../src/panel/breakdown.js'

const placeholders = (s) => (typeof s === 'string' ? [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort() : [])

test('zh-CN dictionary matches every en key and placeholder', () => {
  const enKeys = Object.keys(MESSAGES.en).sort()
  const zhKeys = Object.keys(MESSAGES['zh-CN']).sort()
  assert.deepEqual(zhKeys, enKeys)
  for (const k of enKeys) {
    if (Array.isArray(MESSAGES.en[k])) {
      assert.ok(Array.isArray(MESSAGES['zh-CN'][k]), `${k} should be an array`)
      assert.equal(MESSAGES['zh-CN'][k].length, MESSAGES.en[k].length, `${k} length mismatch`)
    } else {
      assert.deepEqual(placeholders(MESSAGES['zh-CN'][k]), placeholders(MESSAGES.en[k]), `placeholders mismatch for ${k}`)
    }
  }
})

test('every data-i18n key in panel.html exists in MESSAGES', () => {
  const html = readFileSync(new URL('../src/panel/panel.html', import.meta.url), 'utf8')
  const keys = [...html.matchAll(/data-i18n(?:-[a-z-]+)?="([^"]+)"/g)].map((m) => m[1])
  assert.ok(keys.length > 0)
  for (const k of keys) {
    assert.ok(k in MESSAGES.en, `missing en key: ${k}`)
    assert.ok(k in MESSAGES['zh-CN'], `missing zh-CN key: ${k}`)
  }
})

test('setLocale, toggleLocale and t translate and fall back cleanly', () => {
  const prev = getLocale()
  try {
    setLocale('en', { persist: false })
    assert.equal(t('view.usage'), 'Usage')
    assert.equal(toggleLocale(), 'zh-CN')
    assert.equal(t('view.usage'), '用量')
    assert.equal(t('hero.updated', { time: '12:00' }), '更新于 12:00')
    assert.equal(t('nonexistent.key'), 'nonexistent.key')
  } finally {
    setLocale(prev, { persist: false })
  }
})

test('charts and breakdown builders render Chinese when locale is zh-CN', () => {
  const prev = getLocale()
  try {
    setLocale('zh-CN', { persist: false })
    assert.match(stackedBars([]), /暂无用量数据/)
    assert.match(donut([]), /tokens/)
    const view = {
      totals: { usageUsd: 10, analysedUsd: 8, notAnalysed: [{ reason: 'ssh', usd: 2, turns: 3 }], unpricedModels: [] },
      buckets: [{ key: 'tools', usd: 8, share: 1, est: false }],
      findings: [],
    }
    assert.match(headline(view), /总花费/)
    assert.match(headline(view), /工具返回/)
    assert.match(findings(view), /没有超过 \$1/)
    assert.match(notAnalysed(view), /未拆解部分/)
    assert.match(priceLine({ asOf: '2026-11-11', overlay: null, canUndo: false, overrides: null }), /内置版本/)
  } finally {
    setLocale(prev, { persist: false })
  }
})
