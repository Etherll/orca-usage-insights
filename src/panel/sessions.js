import { compact, esc, tokenLabel, PROVIDER_LABELS } from './charts.mjs'
import { getLocale, t } from './i18n.js'

const SESSION_STORAGE_KEY = 'usage-insights.selected-session'
const sessionPicker = { key: null, summary: null, choices: [], offset: 0, previousOffset: null, nextOffset: null, busy: false, error: false }
let sessionRead = 0
let sessionSearchTimer

function sessionName(session) {
  return session.title || t('session.untitled')
}

function sessionContext({ provider, project }) {
  const agent = PROVIDER_LABELS[provider] || provider
  return `<span class="session-agent">${esc(agent)}</span>${project ? `<span class="muted">${esc(project)}</span>` : ''}`
}

function renderSessionUsage() {
  const { key, summary, busy, error } = sessionPicker
  $('session-choose').textContent = t(key ? 'session.change' : 'session.choose')
  $('session-title').textContent = summary ? sessionName(summary) : t('session.title')
  const context = $('session-context')
  context.hidden = !summary
  context.innerHTML = summary ? sessionContext(summary) : ''
  $('session-status').hidden = Boolean(summary) && !error
  $('session-status').textContent = t(error ? 'session.error' : !key ? 'session.hint' : busy ? 'session.loading' : 'session.unavailable')
  const el = $('session-summary')
  el.hidden = !summary
  if (!summary) {
    el.innerHTML = ''
    return
  }
  const estimate = summary.costUsd === null ? '—' : money(summary.costUsd) + (summary.hasUnpriced ? '+' : '')
  const costHint = summary.costUsd === null ? ` title="${esc(t('session.unpriced'))}" aria-label="${esc(t('session.unpriced'))}"` : ''
  const exact = (n) => n.toLocaleString(getLocale())
  const tokenKpi = (label, value) => `<div><dt>${esc(label)}</dt><dd title="${esc(exact(value))}">${esc(compact(value))}</dd></div>`
  const activity = summary.activity ? renderSessionActivity(summary.activity) : ''
  const modelsOpen = $('session-models')?.open ?? true
  const focused = document.activeElement?.id
  const models = (summary.byModel ?? []).map(({ model, total }) => `<li><div class="session-model"><span>${esc(model || t('chart.unknown'))}</span><strong title="${esc(exact(total))}">${esc(compact(total))}</strong></div></li>`).join('')
  el.innerHTML = `<div class="session-kpis">
      <dl class="session-kpi-row">
        ${tokenKpi(t('session.totalTokens'), summary.total)}
        <div><dt>${esc(t('tile.estCost'))}</dt><dd${costHint}>${esc(estimate)}</dd></div>
      </dl>
      <dl class="session-kpi-row session-token-row">
        ${['input', 'output', 'cacheRead'].map((field) => tokenKpi(tokenLabel(field), summary[field])).join('')}
      </dl>
    </div>
    ${renderContextUsage(summary.context)}
    ${renderSessionPerformance(summary.performance)}
    ${activity}
    ${models ? `<details class="session-section" id="session-models"${modelsOpen ? ' open' : ''}><summary id="session-model-toggle">${esc(t('session.modelRanking'))}</summary><ol class="session-models">${models}</ol></details>` : ''}`
  if (['session-model-toggle', 'session-context-turn-toggle', 'session-context-mix-toggle'].includes(focused)) $(focused)?.focus()
}

function renderContextUsage(context) {
  const heading = `<h3 id="session-context-heading">${esc(t('session.context'))}</h3>`
  if (!context) return `<section class="session-section" aria-labelledby="session-context-heading"><div class="session-section-header">${heading}<span class="muted">${esc(t('session.noContext'))}</span></div></section>`
  const { latest: { tokens, limit, estimated }, turns, compactions, composition } = context
  const groups = [
    ['session.contextInstructions', (composition?.startup ?? 0) + (composition?.injected ?? 0)],
    ['session.contextHistory', (composition?.messages ?? 0) + (composition?.replies ?? 0)],
    ['session.contextTools', composition?.tools ?? 0],
    ['session.contextSummary', composition?.compaction ?? 0],
    ['session.contextOther', composition?.unattributed ?? 0],
  ].map(([label, count], i) => ({ label: t(label), count, color: `var(--s${i === 4 ? 7 : i + 1})` })).filter(({ count }) => count > 0)
  const scale = Math.max(tokens, limit ?? 0)
  const segments = groups.length ? groups : [{ count: tokens, color: 'var(--s1)' }]
  const exact = (value) => value.toLocaleString(getLocale())
  const tokenValue = (value, approximate = false) => value === null ? '—' : `<span title="${esc(exact(value))}">${approximate ? '≈' : ''}${esc(compact(value))}</span>`
  const percent = limit ? (tokens / limit).toLocaleString(getLocale(), { style: 'percent', maximumFractionDigits: 1 }) : ''
  const mixOpen = $('session-context-mix')?.open
  const turnsOpen = $('session-context-turns')?.open
  const rows = [...turns].reverse().map(({ number, first, peak, firstEstimated, peakEstimated, compactions: count }) => `<tr>
      <th scope="row">${esc(t('session.contextTurn', { n: exact(number) }))}${count ? `<span class="session-context-marker">${esc(t('session.contextCompacted'))}${count > 1 ? ` ×${esc(exact(count))}` : ''}</span>` : ''}</th>
      <td>${tokenValue(first, firstEstimated)}</td><td>${tokenValue(peak, peakEstimated)}</td>
    </tr>`).join('')
  return `<section class="session-section" aria-labelledby="session-context-heading">
    <div class="session-section-header">${heading}${compactions ? `<span class="muted">${esc(t('session.contextCompactions', { n: exact(compactions) }))}</span>` : ''}</div>
    <dl class="session-context-reading">
      <dt>${esc(t('session.contextLatest'))}</dt>
      <dd><strong>${tokenValue(tokens, estimated)}</strong>${limit ? `<span class="muted"> / ${tokenValue(limit)}</span><span class="session-context-percent">${esc(percent)}</span>` : `<span class="muted"> Tokens</span>`}</dd>
    </dl>
    ${limit || groups.length ? `<div class="session-context-bar" aria-hidden="true">${segments.map(({ count, color }) => `<span style="width:${100 * count / scale}%;background:${color}"></span>`).join('')}</div>` : ''}
    ${groups.length ? `<details class="session-context-details" id="session-context-mix"${mixOpen ? ' open' : ''}><summary id="session-context-mix-toggle">${esc(t('session.contextMix'))}</summary>
      <dl class="session-context-mix">${groups.map(({ label, count, color }) => `<div><dt><i style="background:${color}" aria-hidden="true"></i>${esc(label)}</dt><dd>${tokenValue(count)}</dd></div>`).join('')}</dl>
    </details>` : ''}
    ${rows ? `<details class="session-context-details" id="session-context-turns"${turnsOpen ? ' open' : ''}><summary id="session-context-turn-toggle">${esc(t('session.contextTurns'))}</summary>
      <table class="session-context-table"><thead><tr><th scope="col">${esc(t('session.contextTurnLabel'))}</th><th scope="col">${esc(t('session.contextFirst'))}</th><th scope="col">${esc(t('session.peakBucket'))}</th></tr></thead><tbody>${rows}</tbody></table>
    </details>` : ''}
  </section>`
}

function renderSessionPerformance(performance) {
  const heading = `<h3 id="session-performance">${esc(t('session.performance'))}</h3>`
  const { first, duration, speed, kind, sampleCount } = performance ?? {}
  const number = (value, decimals) => value.toLocaleString(getLocale(), { maximumFractionDigits: decimals })
  const time = (ms) => ms >= 1000 ? t('session.seconds', { n: number(ms / 1000, 2) }) : t('session.millis', { n: number(ms, 0) })
  const item = (label, metric, format, hint = '') => `<div${hint ? ` title="${esc(hint)}"` : ''}><dt>${esc(t(label))}</dt><dd>${metric ? esc(format(metric.value)) : '—'}</dd></div>`
  const label = performance ? t('session.samples', { n: number(sampleCount, 0) }) : t('session.noPerformance')
  return `<section class="session-section" aria-labelledby="session-performance">
    <div class="session-section-header">${heading}<span class="muted">${esc(label)}</span></div>
    ${performance ? `<dl class="session-detail session-performance-grid">
      ${item('session.ttft', first, time)}
      ${item(kind === 'turn' ? 'session.turnTps' : 'session.generationTps', speed, (value) => t('session.tokPerSecond', { n: number(value, 1) }), kind === 'turn' ? t('session.turnTpsNote') : '')}
      ${item(kind === 'turn' ? 'session.turnDuration' : 'session.requestDuration', duration, time)}
    </dl>` : ''}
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
    <div class="session-section-header"><h3 id="session-activity">${esc(t('session.activity'))}</h3></div>
    <div class="session-activity-bars" aria-hidden="true" title="${esc(group)}" style="--bars:${buckets.length}">${bars}</div>
    <div class="session-activity-row muted" aria-hidden="true"><span>${esc(time(buckets[0].at))}</span>${buckets.length > 1 ? `<span>${esc(time(latest.at))}</span>` : ''}</div>
    <dl class="session-activity-reading">
      <div><dt>${esc(t('session.latestBucket'))}</dt><dd>${esc(compact(latest.total))}</dd></div>
      <div title="${esc(t('session.peak', { time: time(peak.at), total: compact(peak.total) }))}"><dt>${esc(t('session.peakBucket'))}</dt><dd>${esc(compact(peak.total))}</dd></div>
    </dl>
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
    <span class="session-context">${sessionContext(choice)}</span>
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
