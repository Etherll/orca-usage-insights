// Dev only: renders the built panel with real local usage, through the worker's own handlers,
// so it can be opened or screenshotted outside Orca. With --demo it reads a made-up home folder instead, and
// nothing of yours: every other environment variable is dropped, so no setting can point back at real folders.
// Usage: node scripts/preview.mjs [out.html] [--demo] [--light] [--cost] [--breakdown] [--sync] [--codex dir] [--ssh host,...] [--folders a,b] [--worktrees a,b]
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { createScanner } from '../src/node/scan.mjs'
import { startWorker } from '../src/worker.mjs'
import { writeDemoHome } from './demo-home.mjs'

const args = process.argv.slice(2)
const flag = (name) => {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : undefined
}
const demo = args.includes('--demo')
if (demo && ['--ssh', '--folders', '--worktrees', '--codex', '--sync'].some((name) => args.includes(name))) {
  console.error('--demo only shows made-up data; leave out --ssh, --folders, --worktrees, --codex and --sync.')
  process.exit(1)
}
const light = args.includes('--light')
const cost = args.includes('--cost')
const showBreakdown = args.includes('--breakdown')
const out = args.find((a, i) => !a.startsWith('--') && !(i > 0 && args[i - 1].startsWith('--') && ['--ssh', '--folders', '--worktrees', '--codex'].includes(args[i - 1]))) || join(tmpdir(), demo ? 'usage-insights-demo.html' : 'usage-insights-preview.html')
const list = (v) => (v ? v.split(',').map((s) => s.trim()).filter(Boolean) : [])
const settings = { extraClaudeFolders: list(flag('--folders')).join('\n'), extraCodexFolders: list(flag('--codex')).join('\n'), sshHosts: list(flag('--ssh')).join('\n') }
const worktrees = list(flag('--worktrees')).map((path) => ({ id: path, kind: 'worktree', name: path, path, branch: null, hostId: null }))

const dir = demo ? mkdtempSync(join(tmpdir(), 'usage-insights-demo-')) : join(tmpdir(), 'usage-insights-preview')
if (demo) {
  const home = join(dir, 'home')
  for (const name of Object.keys(process.env)) if (!/^(path|tmpdir|temp|tmp|systemroot|tz)$/i.test(name)) delete process.env[name]
  process.env.HOME = process.env.USERPROFILE = home
  writeDemoHome(home)
}
const home = homedir()

const handlers = new Map()
const orca = {
  panels: { handle: (n, f) => handlers.set(n, f), post() {} },
  host: { call: async (m) => (m === 'settings.get' ? { settings } : m === 'workspace.list' ? { workspaces: worktrees, truncated: false } : {}) },
  log() {},
}
const scanner = createScanner({ home, cacheFile: join(dir, 'scan-cache-v4.json') })
const worker = startWorker(orca, scanner, { home, pollMs: 3_600_000, sshCacheDir: dir, priceDir: dir, sshWaitMs: 180_000, breakdownWaitMs: 3_600_000 })
await worker.ready

const reports = {}
for (const range of ['1d', '7d', '30d', '90d', 'all']) {
  for (const scope of ['all', 'worktrees']) {
    const base = { range, ...(scope === 'all' ? {} : { scope }) }
    const { providers } = (reports[JSON.stringify([range, scope, 'all', true])] = await handlers.get('usage.report')(base, {}))
    for (const provider of ['all', ...providers]) {
      for (const includeCache of [true, false]) {
        const input = { ...base, includeCache, ...(provider === 'all' ? {} : { providers: [provider] }) }
        reports[JSON.stringify([range, scope, provider, includeCache])] ??= await handlers.get('usage.report')(input, {})
      }
    }
  }
}
const views = {}
const explains = {}
const t0 = Date.now()
for (const range of ['1d', '7d', '30d', '90d', 'all']) {
  const top = await handlers.get('usage.breakdown')({ range }, {})
  views[JSON.stringify([range, []])] = top
  for (const node of top.nodes || []) views[JSON.stringify([range, [node.key]])] = await handlers.get('usage.breakdown')({ range, path: [node.key] }, {})
  for (const f of top.findings || []) explains[f.id] = await handlers.get('usage.explain')({ range, findingId: f.id }, {})
  if (range === '7d') console.log(`breakdown ready in ${Date.now() - t0} ms`)
}
const prices = await handlers.get('prices.status')(undefined, {})
const sync = args.includes('--sync') ? await handlers.get('prices.sync')(undefined, {}) : null
await worker.stop()
if (demo) rmSync(dir, { recursive: true, force: true })
const shim = `<script>window.__USAGE_PREVIEW__ = (() => { const R = ${JSON.stringify(reports)}; const V = ${JSON.stringify(views)}; const E = ${JSON.stringify(explains)}; const P = ${JSON.stringify(prices)}; const S = ${JSON.stringify(sync)}; return async (name, input = {}) => {
  if (name === 'prices.status') return P
  if (name === 'prices.sync' && S) return S
  if (name === 'usage.explain') return E[input.findingId] || { prompt: 'Not captured in this preview.', estTokens: 0 }
  if (name === 'usage.breakdown') return V[JSON.stringify([input.range, input.path || []])] || V[JSON.stringify([input.range, []])]
  if (name.startsWith('prices.')) throw new Error('Not available in the preview')
  const report = !input.models && !input.hosts && R[JSON.stringify([input.range, input.scope || 'all', input.providers?.[0] || 'all', input.includeCache !== false])]
  if (!report) throw new Error('This preview only has the preset ranges, and the worktree, provider and cache token filters.')
  return report } })()</script>`
const html = readFileSync(new URL('../panel/index.html', import.meta.url), 'utf8')
  .replace('<html lang="en">', `<html lang="en" class="${light ? 'light' : 'dark'}">`)
  .replace('<script>', `${shim}<script>`)
const click = cost ? `<script>setTimeout(() => document.querySelector('[data-metric=cost]')?.click(), 300)</script>` : showBreakdown ? `<script>setTimeout(() => document.querySelector('[data-view=breakdown]')?.click(), 300)</script>` : ''
const label = demo ? '<p class="notice">Demo with made-up data. Nothing here was read from your machine.</p>' : ''
writeFileSync(out, html.replace('</body>', `${click}</body>`).replace('<section class="hero">', () => `${label}<section class="hero">`))
console.log(`Wrote ${out}`)
process.exit(0)
