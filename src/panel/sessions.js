import { compact, esc, TOKEN_KEYS, tokenLabel, PROVIDER_LABELS } from './charts.mjs'
import { getLocale, t } from './i18n.js'

const SESSION_STORAGE_KEY = 'usage-insights.selected-session'
const sessionPicker = { key: null, summary: null, choices: [], offset: 0, previousOffset: null, nextOffset: null, busy: false, error: false }
let sessionRead = 0
let sessionSearchTimer

function sessionName(session) {
  return session.title || session.project || PROVIDER_LABELS[session.provider] || session.provider
}

function sessionMeta(session, { date = false } = {}) {
  const { provider, host, model, id, latestAt, open, project, title } = session
  return [
    open ? t('session.open') : '',
    PROVIDER_LABELS[provider] || provider, title && project !== title ? project : '', model,
    hostLabel(host), date ? new Date(latestAt).toLocaleString(getLocale()) : '',
    id.length > 16 ? `…${id.slice(-8)}` : id,
  ].filter(Boolean).join(' · ')
}

function renderSessionUsage() {
  const { key, summary, busy, error } = sessionPicker
  $('session-choose').textContent = t(key ? 'session.change' : 'session.choose')
  $('session-status').hidden = Boolean(summary) && !error
  $('session-status').textContent = t(error ? 'session.error' : !key ? 'session.hint' : busy ? 'session.loading' : 'session.unavailable')
  const el = $('session-summary')
  el.hidden = !summary
  if (!summary) {
    el.innerHTML = ''
    return
  }
  const estimate = summary.costUsd === null ? t('session.unpriced') : t('session.estimate', { cost: sessionCost(summary) })
  const exact = (n) => n.toLocaleString(getLocale())
  const activity = summary.activity ? renderSessionActivity(summary.activity) : ''
  const meta = summary.activity ? t('session.stats', {
    first: new Date(summary.firstAt).toLocaleString(getLocale(), { dateStyle: 'short', timeStyle: 'short' }),
    last: new Date(summary.latestAt).toLocaleString(getLocale(), { dateStyle: 'short', timeStyle: 'short' }),
    records: exact(summary.records),
  }) : ''
  const modelsOpen = $('session-models')?.open
  const tokensOpen = $('session-tokens')?.open
  const focused = ['session-model-toggle', 'session-token-toggle'].includes(document.activeElement?.id) ? document.activeElement.id : null
  const models = (summary.byModel ?? []).map((row) => `<div class="session-model"><dt>${esc(row.model || t('chart.unknown'))}</dt><dd>${esc(compact(row.total))} · ${esc(sessionCost(row))}</dd></div>`).join('')
  el.innerHTML = `<p class="session-name"><b>${esc(sessionName(summary))}</b></p>
    <p class="muted session-identity" title="${esc(summary.id)}">${esc(sessionMeta(summary))}</p>
    <p class="session-totals"><strong title="${esc(exact(summary.total))}">${esc(compact(summary.total))}</strong><span class="muted">${esc(t('session.tokensCost', { estimate }))}</span></p>
    ${meta ? `<p class="muted session-identity">${esc(meta)}</p>` : ''}
    ${activity}
    ${renderSessionPerformance(summary.performance)}
    ${models ? `<details class="session-section" id="session-models"${modelsOpen ? ' open' : ''}><summary id="session-model-toggle">${esc(t('session.byModel'))}</summary><dl class="session-models">${models}</dl></details>` : ''}
    <details class="session-section" id="session-tokens"${tokensOpen ? ' open' : ''}>
      <summary id="session-token-toggle">${esc(t('overview.tokensByType'))}</summary>
      <dl class="session-detail">${TOKEN_KEYS.map((field) => `<div><dt>${esc(tokenLabel(field))}</dt><dd title="${esc(exact(summary[field]))}">${esc(compact(summary[field]))}</dd></div>`).join('')}</dl>
    </details>`
  if (focused) $(focused)?.focus()
}

function sessionCost({ costUsd, hasUnpriced }) {
  return costUsd === null ? t('session.unpriced') : money(costUsd) + (hasUnpriced ? '+' : '')
}

function renderSessionPerformance(performance) {
  const heading = `<h3 id="session-performance">${esc(t('session.performance'))}</h3>`
  if (!performance) return `<section class="session-section" aria-labelledby="session-performance">${heading}<p class="muted session-identity">${esc(t('session.noPerformance'))}</p></section>`
  const { first, duration, speed, kind } = performance
  const number = (value, decimals) => value.toLocaleString(getLocale(), { maximumFractionDigits: decimals })
  const time = (ms) => ms >= 1000 ? t('session.seconds', { n: number(ms / 1000, 2) }) : t('session.millis', { n: number(ms, 0) })
  const item = (label, metric, format) => `<div><dt>${esc(t(label))}</dt><dd>${metric ? `${esc(format(metric.value))}<span class="muted session-identity">${esc(t('session.samples', { n: number(metric.samples, 0) }))}</span>` : '—'}</dd></div>`
  return `<section class="session-section" aria-labelledby="session-performance">${heading}
    <dl class="session-detail session-performance-grid">
      ${item('session.ttft', first, time)}
      ${item(kind === 'turn' ? 'session.turnTps' : 'session.generationTps', speed, (value) => t('session.tokPerSecond', { n: number(value, 1) }))}
      ${item(kind === 'turn' ? 'session.turnDuration' : 'session.requestDuration', duration, time)}
    </dl>
    ${kind === 'turn' && speed ? `<p class="muted session-identity">${esc(t('session.turnTpsNote'))}</p>` : ''}
  </section>`
}

function renderSessionActivity({ unit, width, buckets }) {
  if (!buckets.length) return ''
  const latest = buckets.at(-1)
  const peak = buckets.reduce((highest, bucket) => bucket.total > highest.total ? bucket : highest, latest)
  const time = (at) => unit === 'minute'
    ? new Date(at).toLocaleTimeString(getLocale(), { hour: '2-digit', minute: '2-digit' })
    : prettyDay(at)
  const group = t(unit === 'minute' ? 'session.byMinute' : 'session.byDay', { n: width })
  const label = (bucket) => `${time(bucket.at)} · ${t('hero.tokensTitle', { count: bucket.total.toLocaleString(getLocale()) })}`
  const bars = buckets.map((bucket) => `<i${bucket === latest ? ' class="recent"' : ''} style="--height:${peak.total ? (100 * bucket.total / peak.total).toFixed(1) : 0}%" title="${esc(label(bucket))}"></i>`).join('')
  return `<section class="session-section" aria-labelledby="session-activity">
    <div class="session-activity-row"><h3 id="session-activity">${esc(t('session.activity'))}</h3><span class="muted">${esc(group)}</span></div>
    <div class="session-activity-bars" aria-hidden="true" style="--bars:${buckets.length}">${bars}</div>
    <div class="session-activity-row muted" aria-hidden="true"><span>${esc(time(buckets[0].at))}</span>${buckets.length > 1 ? `<span>${esc(time(latest.at))}</span>` : ''}</div>
    <p class="session-activity-reading">${esc(t('session.recent', { total: compact(latest.total) }))} <span class="muted">· ${esc(t('session.peak', { time: time(peak.at), total: compact(peak.total) }))}</span></p>
  </section>`
}

function renderSessionPicker() {
  if (!$('session-picker').open) return
  const { key, choices, previousOffset, nextOffset, busy, error } = sessionPicker
  const msg = error ? 'session.error' : busy ? 'session.loading' : !choices.length ? ($('session-search').value.trim() ? 'session.noMatches' : 'session.empty') : ''
  $('session-picker-status').hidden = !msg
  $('session-picker-status').textContent = msg ? t(msg) : ''
  $('session-clear').hidden = !key
  $('session-prev').disabled = busy || previousOffset === null
  $('session-next').disabled = busy || nextOffset === null
  const results = $('session-results')
  const focused = document.activeElement?.dataset?.sessionKey
  results.innerHTML = choices.map((choice) => `<button type="button" class="session-choice" data-session-key="${esc(choice.key)}" aria-pressed="${choice.key === key}">
    <b class="session-name">${esc(sessionName(choice))}</b>
    <span class="muted session-identity" title="${esc(choice.id)}">${esc(sessionMeta(choice, { date: true }))}</span>
  </button>`).join('')
  if (focused) {
    const button = [...results.querySelectorAll('button')].find((el) => el.dataset.sessionKey === focused)
    const target = button || $('session-search')
    target.focus()
  }
}

async function loadSessions() {
  const list = $('session-picker').open
  const { key, offset } = sessionPicker
  if (!list && !key) return
  clearTimeout(sessionSearchTimer)
  const read = ++sessionRead
  const input = list ? { query: $('session-search').value, offset } : {}
  if (key) input.selected = key
  sessionPicker.busy = true
  sessionPicker.error = false
  renderSessionUsage()
  renderSessionPicker()
  try {
    const reply = await request('usage.sessions', input)
    if (read !== sessionRead) return
    sessionPicker.summary = reply.selected ?? null
    if (list) {
      sessionPicker.choices = reply.choices ?? []
      sessionPicker.previousOffset = reply.previousOffset ?? null
      sessionPicker.nextOffset = reply.nextOffset ?? null
    }
  } catch {
    if (read === sessionRead) sessionPicker.error = true
  } finally {
    if (read === sessionRead) {
      sessionPicker.busy = false
      renderSessionUsage()
      renderSessionPicker()
    }
  }
}

function selectSession(key) {
  ++sessionRead
  clearTimeout(sessionSearchTimer)
  Object.assign(sessionPicker, { key, summary: null, busy: false, error: false })
  try {
    if (key) globalThis.localStorage?.setItem(SESSION_STORAGE_KEY, key)
    else globalThis.localStorage?.removeItem(SESSION_STORAGE_KEY)
  } catch {}
  $('session-picker').close()
  if (key) loadSessions()
  else renderSessionUsage()
}

function bindSessions() {
  try { sessionPicker.key = globalThis.localStorage?.getItem(SESSION_STORAGE_KEY) || null } catch {}
  sessionPicker.busy = Boolean(sessionPicker.key)
  renderSessionUsage()
  const picker = $('session-picker')
  const search = $('session-search')
  $('session-choose').addEventListener('click', () => {
    search.value = ''
    Object.assign(sessionPicker, { offset: 0, choices: [], previousOffset: null, nextOffset: null })
    picker.showModal()
    search.focus()
    loadSessions()
  })
  picker.addEventListener('close', () => $('session-choose').focus())
  search.addEventListener('input', () => {
    clearTimeout(sessionSearchTimer)
    ++sessionRead
    Object.assign(sessionPicker, { offset: 0, choices: [], previousOffset: null, nextOffset: null, busy: true, error: false })
    renderSessionPicker()
    sessionSearchTimer = setTimeout(loadSessions, 140)
  })
  search.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowDown' && event.key !== 'Enter') return
    const first = $('session-results').querySelector('button')
    if (!first || sessionPicker.busy) return
    event.preventDefault()
    if (event.key === 'Enter') selectSession(first.dataset.sessionKey)
    else first.focus()
  })
  $('session-results').addEventListener('click', (event) => {
    const key = event.target.closest('button[data-session-key]')?.dataset.sessionKey
    if (key) selectSession(key)
  })
  $('session-clear').addEventListener('click', () => selectSession(null))
  for (const [button, field] of [['session-prev', 'previousOffset'], ['session-next', 'nextOffset']]) {
    $(button).addEventListener('click', () => {
      if (sessionPicker[field] === null || sessionPicker.busy) return
      sessionPicker.offset = sessionPicker[field]
      sessionPicker.choices = []
      $('session-results').scrollTop = 0
      search.focus()
      loadSessions()
    })
  }
}
