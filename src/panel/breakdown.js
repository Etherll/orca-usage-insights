// Breakdown view, Sync dialog and price line: HTML builders from the worker's replies. No DOM
// access and no dollar math beyond formatting; panel.js owns events and requests.
import { esc, sparkline, PROVIDER_LABELS } from './charts.mjs'
import { t } from './i18n.js'

export const BUCKET_INFO = {
  startup: { label: 'Session start', tip: 'System prompt, tool definitions and memory files loaded before your first message.', color: 'var(--s4)' },
  tools: { label: 'Tool results', tip: 'File reads, command output and other tool results, paid for again on every turn they stay in context.', color: 'var(--s1)' },
  messages: { label: 'Your messages', tip: 'What you typed, kept in context.', color: 'var(--s3)' },
  injected: { label: 'Injected context', tip: 'Reminders, attachments and hook output the harness adds to the conversation.', color: 'var(--s5)' },
  replies: { label: 'Earlier replies', tip: "The model's own earlier answers, re-read on every turn.", color: 'var(--q4)' },
  compaction: { label: 'Compaction summaries', tip: 'Summaries written when a long session was compacted.', color: 'var(--s7)' },
  rebuilds: { label: 'Cache rebuilds', tip: 'Context written to the cache again after it expired, after a model switch, or after compaction.', color: 'var(--s2)' },
  output: { label: 'Output', tip: 'Tokens the model wrote: answers, tool calls and thinking.', color: 'var(--s6)' },
  unattributed: { label: 'Unattributed', tip: "Context growth the transcript doesn't explain.", color: 'var(--muted-fg)' },
}

function bucketInfo(key) {
  const base = BUCKET_INFO[key]
  if (!base) return { label: key, tip: '', color: 'var(--muted-fg)' }
  return { label: t(`bucket.${key}.label`), tip: t(`bucket.${key}.tip`), color: base.color }
}

export const REASON_INFO = {
  ssh: { label: 'On SSH hosts', next: 'Breakdown reads transcripts on this machine only. SSH usage still counts in the total.' },
  opencode: { label: 'OpenCode sessions', next: 'Breakdown reads Claude Code and Codex transcripts. OpenCode usage still counts in the total.' },
  antigravity: { label: 'Antigravity CLI sessions', next: 'Antigravity CLI usage still counts in the total.' },
  zstd: { label: 'Compressed Codex files', next: "This Orca's Node.js can't read .zst files. Updating Orca fixes it." },
  'too-large': { label: 'Files too large', next: 'Compressed transcripts over 64 MB are skipped.' },
  parse: { label: "Files that couldn't be read", next: 'See the This machine status above for which files failed.' },
  unmatched: { label: 'No transcript detail', next: 'Usage whose transcript lines are gone or trimmed, so it can be counted but not split.' },
  unpriced: { label: 'Unpriced models', next: 'Add their prices in price-overrides.json (see the README).' },
}

function reasonInfo(reason) {
  if (!REASON_INFO[reason]) return { label: reason, next: '' }
  return { label: t(`reason.${reason}.label`), next: t(`reason.${reason}.next`) }
}

export const FINDING_INFO = {
  'large-results': { title: 'Large tool result kept in context', what: 'Output from this target stayed in context and was paid for on later turns.' },
  'repeat-reads': { title: 'Same file read again', what: 'This file was read again with no edit in between.' },
  'cache-expired': { title: 'Cache expired after a break', what: 'After a pause longer than the cache lifetime, the whole context was written to the cache again.' },
}

function findingInfo(kind) {
  if (!FINDING_INFO[kind]) return { title: kind, what: '' }
  return { title: t(`finding.${kind}.title`), what: t(`finding.${kind}.what`) }
}

const SYNC_KEYS = new Set(['agree', 'disagree', 'single', 'flagged', 'new', 'removed', 'overridden'])
const FIELD_KEYS = new Set(['input', 'output', 'cacheRead', 'cacheWrite.5m', 'cacheWrite.1h', 'cacheWrite.default'])

function fieldLabel(field) {
  const whole = /^tier\.(\d+)$/.exec(field)
  if (whole) return t('field.tierWhole', { k: Number(whole[1]) / 1000 })
  const tier = /^tier\.(\d+)\.(.+)$/.exec(field)
  if (!tier) return FIELD_KEYS.has(field) ? t(`field.${field}`) : field
  const inner = FIELD_KEYS.has(tier[2]) ? t(`field.${tier[2]}`) : tier[2]
  return t('field.tierField', { field: inner, k: Number(tier[1]) / 1000 })
}

// Dollars: ≈ when estimated, + when some usage is unpriced, — when the value can't be measured.
export function usd(n, { est = false, plus = false } = {}) {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return '—'
  const v = Number(n)
  if (v > 0 && v < 0.0001) return `${est ? '≈' : ''}<$0.0001`
  const text = v >= 1000 ? Math.round(v).toLocaleString('en-US') : v >= 0.995 || v === 0 ? v.toFixed(2) : v.toFixed(v < 0.01 ? 4 : 3)
  return `${est ? '≈' : ''}$${text}${plus ? '+' : ''}`
}

function share(x) {
  const v = (Number(x) || 0) * 100
  return v > 0 && v < 0.1 ? '<0.1%' : `${v.toFixed(1)}%`
}

function tipAttr(title, rows) {
  return `data-tip="${esc(JSON.stringify({ title, rows }))}"`
}

export function headline(view) {
  const tot = view.totals
  const unpriced = (tot.unpricedModels || []).length > 0
  const rest = tot.usageUsd - tot.analysedUsd
  const buckets = view.buckets || []
  const bar = buckets.length
    ? `<div class="stack" role="img" aria-label="${esc(t('bd.spendByBucket'))}">${buckets
        .map((b) => {
          const info = bucketInfo(b.key)
          return `<span style="flex-grow:${Math.max(b.share, 0.004)};background:${info.color}" ${tipAttr(info.label, [[t('token.cost'), usd(b.usd, { est: b.est })], [t('token.share'), share(b.share)], ['', info.tip]])}></span>`
        })
        .join('')}</div>`
    : ''
  const list = buckets
    .map((b) => {
      const info = bucketInfo(b.key)
      return `<li title="${esc(info.tip)}"><span class="sw" style="background:${info.color}"></span><span class="name">${esc(info.label)}</span><span class="amt">${esc(usd(b.usd, { est: b.est }))}</span><span class="pct">${esc(share(b.share))}</span></li>`
    })
    .join('')
  const sub = rest > 0.005
    ? t('bd.brokenDownPartial', { analysed: usd(tot.analysedUsd), rest: usd(rest) })
    : t('bd.brokenDownAll')
  return `<div class="bd-head"><div><span class="label">${esc(t('bd.spent'))}</span><strong class="bd-total">${esc(usd(tot.usageUsd, { plus: unpriced }))}</strong><p class="muted">${esc(sub)}</p></div></div>${bar}<ul class="bucket-list">${list}</ul>`
}

const OWN_TARGET_KEYS = new Set(['startup', 'replies', 'output', 'unattributed', 'other', 'rebuild:idle', 'rebuild:model', 'rebuild:compaction', 'rebuild:other'])

export function tree(view) {
  const path = view.path || []
  const crumbs = [`<button class="crumb" data-depth="0"${path.length === 0 ? ' aria-current="page"' : ''}>${esc(t('bd.allProjects'))}</button>`]
  path.forEach((key, i) => {
    const label = i === 0 ? lastSegment(key) : key
    crumbs.push(`<span class="sep" aria-hidden="true">›</span><button class="crumb" data-depth="${i + 1}"${i === path.length - 1 ? ' aria-current="page"' : ''} title="${esc(key)}">${esc(label)}</button>`)
  })
  const nodes = view.nodes || []
  const top = Math.max(0, ...nodes.map((n) => n.usd))
  const rows = nodes
    .map((n) => {
      const width = top > 0 ? Math.max(1.5, (n.usd / top) * 100) : 0
      const label = n.kind === 'bucket' ? (OWN_TARGET_KEYS.has(n.key) ? t(`own.${n.key}`) : n.label) : n.label || n.key
      const name = `<span class="nm"><span class="txt">${esc(label)}</span>${n.kind === 'folder' || n.kind === 'group' || n.kind === 'project' ? '' : `<small>${esc(kindLabel(n.kind))}</small>`}</span><span class="share-line" style="width:${width.toFixed(1)}%"></span>`
      const cells = `<span class="amt">${esc(usd(n.usd, { est: n.est }))}</span><span class="pct">${esc(share(n.share))}</span>`
      return n.children
        ? `<li><button class="node" data-key="${esc(n.key)}" title="${esc(n.key)}"><span class="cell-name">${name}</span>${cells}<span class="chev" aria-hidden="true">›</span></button></li>`
        : `<li><div class="node leaf" title="${esc(n.key)}"><span class="cell-name">${name}</span>${cells}<span class="chev" aria-hidden="true"></span></div></li>`
    })
    .join('')
  const more = view.more ? `<li class="more muted">${esc(t('bd.moreRows', { count: view.more.count, usd: usd(view.more.usd) }))}</li>` : ''
  const empty = nodes.length ? '' : `<li class="muted empty">${esc(t('bd.nothingAnalysed'))}</li>`
  return { crumbs: crumbs.join(''), rows: `<ul class="nodes">${rows}${more}${empty}</ul>` }
}

const KIND_KEYS = new Set(['file', 'command', 'agent', 'web', 'mcp', 'tool', 'messages', 'injected', 'summary'])
function kindLabel(kind) {
  return KIND_KEYS.has(kind) ? t(`kind.${kind}`) : ''
}

function lastSegment(path) {
  const parts = String(path).split(/[\\/]+/).filter(Boolean)
  return parts[parts.length - 1] || String(path)
}

// They overlap, so no total is shown.
export function findings(view) {
  const list = view.findings || []
  if (!list.length) return `<p class="muted empty">${esc(t('finding.none'))}</p>`
  return list
    .map((f) => {
      const info = findingInfo(f.kind)
      const where = f.kind === 'cache-expired' ? lastSegment(f.where.project) : `${f.where.label} · ${lastSegment(f.where.project)}`
      const spark = (f.daily || []).length > 1 ? `<span class="spark-wrap" aria-hidden="true">${sparkline(f.daily.map((d) => d[1]), { width: 80, height: 22 })}</span>` : ''
      const sc = f.facts?.sessions ?? 0
      const sessText = t(sc === 1 ? 'finding.sessionOne' : 'finding.sessionMany', { count: sc })
      const facts = [sessText, f.lastSeen ? t('finding.lastSeen', { date: f.lastSeen }) : ''].filter(Boolean).join(' · ')
      return `<article class="finding"><header><span class="tag">${esc(PROVIDER_LABELS[f.harness] ?? f.harness ?? t('chart.unknown'))}</span><h3>${esc(info.title)}</h3></header>
<p class="where" title="${esc(f.where.key)}">${esc(where)}</p>
<div class="fig"><div><span class="label">${esc(t('finding.costLabel'))}</span><strong>${esc(usd(f.usd, { est: f.est }))}</strong></div>${spark}</div>
<p class="muted">${esc(info.what)} ${esc(facts)}.</p>
<footer><button class="btn" data-explain="${esc(f.id)}">${esc(t('finding.explain'))}</button></footer></article>`
    })
    .join('')
}

export function notAnalysed(view) {
  const rows = view.totals.notAnalysed || []
  if (!rows.length) return ''
  const models = (view.totals.unpricedModels || []).map((m) => m.model).filter(Boolean)
  const items = rows
    .map((r) => {
      const info = reasonInfo(r.reason)
      const extra = r.reason === 'unpriced' && models.length ? t('reason.unpricedModels', { models: models.slice(0, 6).join(', '), ellipsis: models.length > 6 ? '…' : '' }) : ''
      return `<li><div class="row"><span class="name">${esc(info.label)}</span><span class="amt">${esc(usd(r.usd))}</span><span class="pct muted">${esc(t('bd.turns', { count: r.turns.toLocaleString() }))}</span></div><p class="muted">${esc(info.next + extra)}</p></li>`
    })
    .join('')
  return `<header><h2>${esc(t('bd.notAnalysedTitle'))}</h2></header><ul class="reasons">${items}</ul>`
}

export function legend(view) {
  const h = view.health || {}
  const parts = [t('legend.est', { share: share(h.splitShare) }), t('legend.unpriced'), t('legend.unmeasurable')]
  if (h.dedupeUsd > 0.005) parts.push(t('legend.dedupe', { usd: usd(h.dedupeUsd) }))
  if (h.explainUsd > 0.005) parts.push(t('legend.explain', { usd: usd(h.explainUsd) }))
  return parts.join(' · ')
}

export function priceLine(status) {
  if (!status) return ''
  const from = status.overlay
    ? t('price.synced', { date: String(status.overlay.appliedAt || '').slice(0, 10), from: status.overlay.sources?.length ? t('price.syncedFrom', { sources: status.overlay.sources.join(' + ') }) : '' })
    : t('price.bundled', { date: status.asOf || '' })
  const o = status.overrides
  const mText = o ? t(o.models === 1 ? 'price.modelOne' : 'price.modelMany', { count: o.models }) : ''
  const aText = o?.aliases ? `, ${t(o.aliases === 1 ? 'price.aliasOne' : 'price.aliasMany', { count: o.aliases })}` : ''
  const own = o ? ` · <span title="${esc(o.file)}">+ ${esc(t('price.overrides', { models: mText, aliases: aText }))}</span>` : ''
  const problems = o?.problems?.length ? `<p class="warn">${esc(t('price.overridesProblems', { problems: o.problems.slice(0, 3).join('; '), ellipsis: o.problems.length > 3 ? '…' : '' }))}</p>` : ''
  const actions = [
    `<button class="link-btn" data-price="sync">${esc(t('price.syncBtn'))}</button>`,
    status.canUndo ? `<button class="link-btn" data-price="undo">${esc(t('price.undoBtn'))}</button>` : '',
    status.overlay ? `<button class="link-btn" data-price="reset">${esc(t('price.resetBtn'))}</button>` : '',
  ].join('')
  return `<span class="muted">${esc(from)}${own}</span>${actions}${problems}`
}

// A row whose sources give exactly the price in use changes nothing, so it is counted, not listed.
export function changedSyncRows(rows = []) {
  return rows.filter((r) => {
    const values = [r.litellm, r.modelsdev].filter((v) => v !== null && v !== undefined)
    return r.status === 'removed' || r.current === null || r.current === undefined || values.some((v) => Math.abs(v - r.current) > 1e-9)
  })
}

export function syncBody(result) {
  const sources = (result.sources || [])
    .map((s) => `<li class="${s.ok ? 'ok' : 'bad'}">${esc(s.name === 'litellm' ? 'LiteLLM' : s.name)}: ${s.ok ? esc(t('sync.sourceOk', { rows: s.rows })) : esc(s.error || t('sync.sourceFailed'))}</li>`)
    .join('')
  const all = result.rows || []
  const rows = changedSyncRows(all)
  const same = all.length - rows.length
  const impact = result.impact
    ? `<p class="impact">${t('sync.impact', { before: esc(usd(result.impact.beforeUsd)), after: esc(usd(result.impact.afterUsd)) })}</p>`
    : ''
  const fmt = (v) => (v === null || v === undefined ? '—' : `$${Number(v)}`)
  // The price a ticked row applies (LiteLLM's, else models.dev's); the other source's follows when it differs.
  const proposed = (r) => {
    if (r.status === 'removed') return esc(t('sync.remove'))
    const first = r.litellm ?? r.modelsdev
    const other = r.litellm !== null && r.litellm !== undefined && r.modelsdev !== null && r.modelsdev !== undefined && Math.abs(r.litellm - r.modelsdev) > 1e-9
      ? `<span class="muted small">models.dev ${esc(fmt(r.modelsdev))}</span>`
      : ''
    return `${esc(fmt(first))}${other}`
  }
  const table = rows.length
    ? `<div class="table-wrap"><table class="bd sync"><thead><tr><th></th><th>${esc(t('sync.colPrice'))}</th><th>${esc(t('sync.colNow'))}</th><th>${esc(t('sync.colNew'))}</th></tr></thead><tbody>${rows
        .map((r) => {
          const id = `sync-${esc(r.key)}`
          const disabled = r.status === 'overridden' ? ' disabled' : ''
          const field = fieldLabel(r.field)
          const statusText = SYNC_KEYS.has(r.status) ? t(`syncStatus.${r.status}`) : r.status
          return `<tr class="${esc(r.status)}"><td><input type="checkbox" id="${id}" data-key="${esc(r.key)}"${r.ticked ? ' checked' : ''}${disabled} aria-label="${esc(t('sync.applyAria', { model: r.model, field }))}"></td><td class="name"><label for="${id}">${esc(r.model)}</label><span class="sub">${esc(field)} <span class="chip-s ${esc(r.status)}">${esc(statusText)}</span></span></td><td>${esc(fmt(r.current))}</td><td class="new">${proposed(r)}</td></tr>`
        })
        .join('')}</tbody></table></div>`
    : `<p class="muted">${esc(t('sync.allMatch'))}</p>`
  const matching = same > 0 && rows.length ? `<p class="muted small">${esc(t(same === 1 ? 'sync.matchingOne' : 'sync.matchingMany', { count: same }))}</p>` : ''
  const note = rows.some((r) => r.status === 'flagged')
    ? `<p class="muted small">${esc(t('sync.flaggedNote'))}</p>`
    : ''
  return `${impact}<ul class="src-list">${sources}</ul>${table}${matching}${note}`
}
