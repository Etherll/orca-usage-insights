import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { writeDemoHome } from '../scripts/demo-home.mjs'
import { createClaudeParser, createCodexParser } from '../src/core/records.mjs'
import { buildReport } from '../src/core/report.mjs'
import { decodeTable, encodeTable } from '../src/core/table-codec.mjs'
import { tableFromRecords } from '../src/core/table.mjs'
import { createRecordsConsumer } from '../src/node/lines.mjs'
import { createScanner } from '../src/node/scan.mjs'

const NOW = new Date(2026, 10, 3, 17, 40)
const T = new Date(2026, 10, 3, 10).toISOString()
const PROMPT = 'You are working inside Orca, a multi-agent IDE. You are a dispatched worker.\nYour coordinator\'s Orca session ID is: orca_session_id:00000000-0000-4000-8000-000000000001\nYour task ID is: task_demo\nYour Orca session ID is: orca_session_id:00000000-0000-4000-8000-000000000002\nDo the task.'
const PARENT = '00000000-0000-4000-8000-000000000001'

let seq = 0
const say = (content, extra = {}) => ({ type: 'user', sessionId: 's', timestamp: T, message: { role: 'user', content }, ...extra })
const turn = (content = [], extra = {}) => ({ type: 'assistant', sessionId: 's', timestamp: T, message: { role: 'assistant', id: `m${++seq}`, model: 'claude-opus-5-5', content, stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 20 } }, ...extra })
const bash = (command) => [{ type: 'tool_use', name: 'Bash', input: { command } }]
const meta = (payload = {}) => ({ type: 'session_meta', timestamp: T, payload: { id: 'c', cwd: '/w', source: 'cli', ...payload } })
const spent = () => ({ type: 'event_msg', timestamp: T, payload: { type: 'token_count', id: `e${++seq}`, info: { last_token_usage: { input_tokens: 110, cached_input_tokens: 100, output_tokens: 5 } } } })
const text = (lines) => lines.map((l) => `${JSON.stringify(l)}\n`).join('')

// The report for some files, each { kind, lines, session?, host? }, read as bytes like the scanner does.
function split(files, query = {}) {
  const records = files.flatMap(({ kind = 'claude', lines, session = 's', host }) => {
    const parser = createRecordsConsumer(kind, { sessionId: session, host })
    parser.pushBytes(Buffer.from(text(lines)))
    return parser.records()
  })
  return buildReport(records, { range: '7d', now: NOW, ...query }).byRole
}
const turns = (s) => [s.manager.turns, s.worker.turns, s.unknown.turns]

test('a Claude Code subagent is a worker and the session it belongs to the manager, earlier turns included', () => {
  const main = { lines: [say('hi'), turn(), turn()] }
  const sub = { session: 'agent-a1', lines: [turn([], { isSidechain: true, agentId: 'a1b2' })] }
  assert.deepEqual(turns(split([main])), [0, 0, 2])
  assert.deepEqual(turns(split([main, sub])), [2, 1, 0])
})

test("Claude Code's own side requests don't make a session a manager", () => {
  const own = ['acompact-1f', 'aprompt_suggestion-2e', 'aside_question-3d'].map((agentId) => turn([], { isSidechain: true, agentId }))
  assert.deepEqual(turns(split([{ lines: [turn(), ...own] }])), [0, 0, 4])
})

test('Orca: the dispatched session is a worker, also when it starts helpers; the one that starts it is a manager', () => {
  const start = turn(bash("cd /w && orca orchestration worker-start --spec 'x'"))
  assert.deepEqual(turns(split([{ lines: [say(PROMPT), turn(), start] }])), [0, 2, 0])
  assert.deepEqual(turns(split([{ lines: [say([{ type: 'text', text: PROMPT }]), turn()] }])), [0, 1, 0])
  assert.deepEqual(turns(split([{ lines: [turn(), start, turn()] }])), [3, 0, 0])
  assert.deepEqual(turns(split([{ lines: [turn(bash('orca orchestration dispatch --task t --to x'))] }])), [1, 0, 0])
})

test('mentions of the prompt or the command are not evidence', () => {
  const lines = [
    say([{ type: 'tool_result', content: PROMPT }]),
    say('Why does it say "You are a dispatched worker"?'),
    turn([{ type: 'text', text: 'Run orca orchestration worker-start.' }]),
    ...['orca orchestration worker-start --help', 'orca orchestration dispatch-show --task t', "rg 'orca orchestration worker-start' src", 'echo use orca orchestration dispatch'].map((c) => turn(bash(c))),
  ]
  assert.deepEqual(turns(split([{ lines }])), [0, 0, 5])
})

test('Codex: a spawned thread is a worker and its parent thread the manager', () => {
  const parent = { kind: 'codex', session: `rollout-2026-11-03T10-00-00-${PARENT}`, lines: [meta({ id: PARENT }), spent()] }
  // The child's file repeats the parent's session_meta after its own.
  const child = { kind: 'codex', session: 'rollout-child', lines: [meta({ source: { subagent: { thread_spawn: { parent_thread_id: PARENT, depth: 1 } } } }), meta({ id: PARENT }), spent()] }
  assert.deepEqual(turns(split([parent])), [0, 0, 1])
  assert.deepEqual(turns(split([parent, child])), [1, 1, 0])
  const review = { kind: 'codex', session: 'r', lines: [meta({ source: { subagent: 'review' } }), spent()] }
  const memory = { kind: 'codex', session: 'mem', lines: [meta({ source: { subagent: 'memory_consolidation' } }), spent()] }
  assert.deepEqual(turns(split([review, memory])), [0, 1, 1])
})

test('Codex: Orca prompts and worker commands count in every form Codex writes them', () => {
  const item = (payload) => ({ type: 'response_item', timestamp: T, payload })
  const file = (line) => [{ kind: 'codex', lines: [meta(), line, spent()] }]
  assert.deepEqual(turns(split(file(item({ type: 'message', role: 'user', content: [{ type: 'input_text', text: PROMPT }] })))), [0, 1, 0])
  assert.deepEqual(turns(split(file({ type: 'event_msg', timestamp: T, payload: { type: 'user_message', message: PROMPT } }))), [0, 1, 0])
  assert.deepEqual(turns(split(file(item({ type: 'function_call_output', output: PROMPT })))), [0, 0, 1])
  const command = 'orca orchestration worker-start --spec x'
  for (const payload of [
    { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd: command }) },
    { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd: `cd /w\n${command}` }) },
    { type: 'function_call', name: 'shell', arguments: JSON.stringify({ command: ['bash', '-lc', command] }) },
    { type: 'custom_tool_call', name: 'exec', input: command },
    { type: 'custom_tool_call', name: 'exec', input: 'orca orchestration dispatch --task x' },
    { type: 'custom_tool_call', name: 'exec', input: `await tools.exec_command({ cmd: "${command}" })` },
  ]) assert.deepEqual(turns(split(file(item(payload)))), [1, 0, 0], JSON.stringify(payload))
})

test('shares are of known usage, with and without cache tokens; unknown has its own share of everything', () => {
  const records = [
    { role: 'manager', sessionId: 'm', input: 10, output: 20, cacheRead: 60, cacheWrite: 10 },
    { role: 'worker', sessionId: 'w', input: 50, output: 40, cacheRead: 200, cacheWrite: 10 },
    { sessionId: 'u', input: 30, output: 50, cacheRead: 20, cacheWrite: 0 },
    { sessionId: 'p', provider: 'pi', input: 10, output: 10, cacheRead: 80, cacheWrite: 0 },
    { sessionId: 'm', role: 'manager', host: 'ssh:box', input: 100, output: 0, cacheRead: 0, cacheWrite: 0 },
  ].map((r, i) => ({ key: `k${i}`, ts: T, provider: 'claude', model: 'claude-opus-5-5', project: 'p', host: 'local', ...r }))
  for (const includeCache of [true, false]) {
    const { manager, worker, unknown } = buildReport(records, { range: '7d', now: NOW, includeCache }).byRole
    assert.deepEqual([manager.withCache, manager.fresh, manager.withCacheShare, manager.freshShare], [100, 30, 0.25, 0.25])
    assert.deepEqual([worker.withCache, worker.fresh, worker.withCacheShare, worker.freshShare], [300, 90, 0.75, 0.75])
    assert.deepEqual([unknown.withCache, unknown.fresh, unknown.withCacheShare], [300, 200, 300 / 700])
    assert.deepEqual(unknown.reasons, [
      { reason: 'unmarked', withCache: 100, fresh: 80, turns: 1 },
      { reason: 'unsupported', withCache: 100, fresh: 20, turns: 1 },
      { reason: 'remote', withCache: 100, fresh: 100, turns: 1 },
    ])
  }
  const none = buildReport([], { range: '7d', now: NOW }).byRole
  assert.deepEqual([none.manager.withCacheShare, none.worker.freshShare, none.unknown.withCacheShare], [null, null, null])
})

test('filters choose the turns, not the evidence: a manager stays one when its workers are filtered out', () => {
  const old = new Date(2026, 9, 1, 10).toISOString()
  const files = [{ lines: [turn(), turn([], { isSidechain: true, agentId: 'a1', timestamp: old })] }]
  assert.deepEqual(turns(split(files)), [1, 0, 0])
  assert.deepEqual(turns(split(files, { range: 'all' })), [1, 1, 0])
})

test('evidence survives saved state, and a table without roles still decodes', () => {
  for (const [make, before, after] of [
    [createClaudeParser, [say(PROMPT)], turn()],
    [createCodexParser, [meta({ source: { subagent: 'review' } })], spent()],
  ]) {
    const first = make({ sessionId: 's' })
    first.push(text(before))
    const second = make({ sessionId: 's' }, JSON.parse(JSON.stringify(first.state())))
    second.push(text([after]))
    assert.equal(second.records()[0].role, make === createClaudeParser ? 'worker' : 'subagent')
  }
  const plain = tableFromRecords([{ ts: T, provider: 'claude', input: 1 }])
  assert.equal('role' in encodeTable(plain), false)
  assert.deepEqual(decodeTable(encodeTable(plain)).toRecords(), plain.toRecords())
  const marked = tableFromRecords([{ ts: T, provider: 'claude', input: 1, role: 'side' }, { ts: T, provider: 'claude', input: 1 }])
  assert.deepEqual(decodeTable(JSON.parse(JSON.stringify(encodeTable(marked)))).toRecords(), marked.toRecords())
})

const sum = (list, key) => list.reduce((n, t) => n + t.input + t.output + (key === 'fresh' ? 0 : t.cacheRead + t.cacheWrite), 0)

test('a scan of the demo home gives back every role that was put in, cold, from cache and from a cache with obsolete role rules', async (t) => {
  const base = await fsp.mkdtemp(path.join(os.tmpdir(), 'usage-roles-'))
  t.after(() => fsp.rm(base, { recursive: true, force: true }))
  const now = new Date()
  const written = writeDemoHome(base, now)
  const cacheFile = path.join(base, 'cache', 'scan.json')
  const scan = async () => {
    const scanner = createScanner({ env: {}, home: base, cacheFile })
    const result = await scanner.scan()
    await scanner.flush()
    await scanner.close()
    return result
  }
  const check = ({ records }, label) => {
    const { byRole } = buildReport(records, { range: 'all', now })
    for (const role of ['manager', 'worker', 'unknown']) {
      const want = written.filter((w) => w.role === role)
      assert.ok(want.length > 0)
      assert.deepEqual([byRole[role].turns, byRole[role].withCache, byRole[role].fresh], [want.length, sum(want), sum(want, 'fresh')], `${label}: ${role}`)
    }
    assert.deepEqual(byRole.unknown.reasons.map((r) => r.reason), ['unmarked', 'unsupported', 'ambiguous'])
  }
  check(await scan(), 'cold')
  const warm = await scan()
  assert.equal(warm.changed, false)
  check(warm, 'warm')

  const cache = JSON.parse(await fsp.readFile(cacheFile, 'utf8'))
  for (const { state } of Object.values(cache.files)) {
    delete state.roleVersion
    delete state.table.role
  }
  await fsp.writeFile(cacheFile, JSON.stringify(cache))
  check(await scan(), 'cache with stale evidence rules')
})

test('preview --demo shows made-up data only, whatever the environment points at, and cleans up', async (t) => {
  const base = await fsp.mkdtemp(path.join(os.tmpdir(), 'usage-demo-'))
  t.after(() => fsp.rm(base, { recursive: true, force: true }))
  const real = path.join(base, 'real')
  await fsp.mkdir(path.join(real, 'projects', 'x'), { recursive: true })
  await fsp.writeFile(path.join(real, 'projects', 'x', 's.jsonl'), text([turn([], { cwd: '/w/private-project' })]))
  const out = path.join(base, 'demo.html')
  const script = fileURLToPath(new URL('../scripts/preview.mjs', import.meta.url))
  const env = { ...process.env, TMPDIR: base, TEMP: base, TMP: base, CLAUDE_CONFIG_DIR: real }
  execFileSync(process.execPath, [script, out, '--demo'], { env, stdio: 'ignore' })
  const html = await fsp.readFile(out, 'utf8')
  assert.match(html, /Demo with made-up data/)
  assert.match(html, /"byRole":\{"manager":/)
  assert.ok(!html.includes('private-project'))
  assert.deepEqual((await fsp.readdir(base)).sort(), ['demo.html', 'real'])
  assert.throws(() => execFileSync(process.execPath, [script, out, '--demo', '--folders', real], { env, stdio: 'ignore' }))
})

test('quoted, truncated and self-referencing dispatch headers cannot establish a worker', () => {
  for (const prompt of ['Example:\n' + PROMPT, PROMPT.split('\n')[0], PROMPT.replace('000002', '000001')]) {
    const report = split([{ lines: [say(prompt), turn()] }])
    assert.deepEqual(turns(report), [0, 0, 1])
    assert.equal(report.unknown.reasons[0].reason, 'unmarked')
  }
})

test('tool names, argument shape and command context matter', () => {
  const cmd = 'orca orchestration worker-start --spec x'
  const lines = [
    turn([{ type: 'tool_use', name: 'Write', input: { command: cmd } }]),
    turn(bash("echo 'example; " + cmd + "'")),
    turn(bash("cat <<EOF\n" + cmd + "\nEOF")),
    turn(bash(cmd + ' --dry-run')),
    turn(bash('orca orchestration worker-start')),
  ]
  const calls = [
    { name: 'write', arguments: JSON.stringify({ cmd }) },
    { name: 'shell', arguments: JSON.stringify({ command: ['echo', cmd] }) },
    { name: 'exec_command', arguments: JSON.stringify({ cmd: 'echo "example; ' + cmd + '"' }) },
  ].map((p) => ({ type: 'response_item', payload: { type: 'function_call', ...p } }))
  for (const input of [`echo "${cmd}"`, cmd + ' --dry-run', `cat <<EOF\n${cmd}\nEOF`]) {
    calls.push({ type: 'response_item', payload: { type: 'custom_tool_call', name: 'exec', input } })
  }
  assert.deepEqual(turns(split([{ lines }, { kind: 'codex', lines: [meta(), ...calls, spent()] }])), [0, 0, 6])
})

test('only the first structured thread ID can match a Codex parent, regardless of filename', () => {
  const parent = { kind: 'codex', session: 'renamed', lines: [meta({ id: PARENT }), spent()] }
  const decoy = { kind: 'codex', session: 'copy-' + PARENT, lines: [meta(), meta({ id: PARENT }), spent()] }
  const child = { kind: 'codex', session: 'child', lines: [meta({ thread_source: 'subagent', parent_thread_id: PARENT }), spent()] }
  const report = split([decoy, child, parent])
  assert.deepEqual(turns(report), [1, 1, 1])
  assert.deepEqual(report.manager.reasons, [{ reason: 'codexParent', withCache: 115, fresh: 15, turns: 1 }])
  assert.equal(report.worker.reasons[0].reason, 'codexAgent')
  assert.deepEqual(turns(split([parent, { ...child, host: 'ssh:box' }])), [0, 0, 2])
})

test('ambiguous and internal rows stay separate even beside strong evidence', () => {
  const lines = [turn(), turn([], { isSidechain: true }), turn([], { isSidechain: true, agentId: 'acompact-1' }), turn([], { isSidechain: true, agentId: 'a1' })]
  const malformed = [
    { source: { subagent: null } },
    { source: { subagent: { thread_spawn: {} } } },
    { id: PARENT, thread_source: 'subagent', parent_thread_id: PARENT },
    { parent_thread_id: PARENT, source: { subagent: { thread_spawn: { parent_thread_id: PARENT.replace(/1$/, '2') } } } },
  ].map((payload, i) => ({ kind: 'codex', session: 'bad' + i, lines: [meta(payload), spent()] }))
  const report = split([{ lines }, ...malformed])
  assert.deepEqual(turns(report), [1, 1, 6])
  assert.deepEqual(report.unknown.reasons.map((r) => [r.reason, r.turns]), [['ambiguous', 5], ['internal', 1]])
  assert.equal(report.manager.reasons[0].reason, 'claudeParent')
  assert.equal(report.worker.reasons[0].reason, 'claudeAgent')
  assert.ok(!JSON.stringify(report).includes(PARENT))
})

test('range changes reuse frozen role evidence even as the shared dictionary grows', () => {
  const table = tableFromRecords([{ ts: T, provider: 'claude', sessionId: 'manager', role: 'manager', input: 5 }])
  const report = (range) => buildReport(table, { now: NOW, range }).byRole
  assert.deepEqual(turns(report('7d')), [1, 0, 0])
  table.dict.id('another session')
  assert.deepEqual(turns(report('all')), [1, 0, 0])
})

const launch = (command) => ({ type: 'response_item', timestamp: T, payload: {
  type: 'function_call', name: 'shell', arguments: JSON.stringify({ command }),
} })

test('a launch after the last usage row updates the merged table and survives restart', async () => {
  const { createRecordStore } = await import('../src/core/record-store.mjs')
  const store = createRecordStore()
  const ctx = { sessionId: 'renamed' }
  const parser = createRecordsConsumer('codex', ctx)
  const report = (p) => turns(buildReport(store.update([{ id: 'file', table: p.table() }]), { range: '7d', now: NOW }).byRole)
  parser.pushBytes(Buffer.from(text([meta({ id: PARENT }), spent()])))
  assert.deepEqual(report(parser), [0, 0, 1])
  parser.pushBytes(Buffer.from(text([launch('orca orchestration worker-start --spec x')])))
  assert.deepEqual(report(parser), [1, 0, 0])
  assert.deepEqual(report(createRecordsConsumer('codex', ctx, parser.state())), [1, 0, 0])
})

test('direct argv launches pass both line filters without counting quoted commands', () => {
  for (const argv of [['worker-start', '--spec', 'x'], ['dispatch', '--task', 'x']]) {
    const lines = [meta(), launch(['orca', 'orchestration', ...argv]), spent()]
    assert.deepEqual(turns(split([{ kind: 'codex', lines }])), [1, 0, 0])
    const parser = createCodexParser({ sessionId: 's' })
    parser.push(text(lines))
    assert.equal(parser.records()[0].role, 'manager')
    assert.deepEqual(turns(split([{ kind: 'codex', lines: [meta(), launch(['echo', 'orca', 'orchestration', ...argv]), spent()] }])), [0, 0, 1])
  }
})

test('distinct Codex threads with identical filenames keep their own roles', () => {
  const file = (payload) => ({ kind: 'codex', session: 'session', lines: [meta(payload), spent()] })
  const worker = file({ id: PARENT.replace(/1$/, '2'), source: { subagent: { thread_spawn: { parent_thread_id: PARENT } } } })
  const other = file({ id: PARENT.replace(/1$/, '3') })
  assert.deepEqual(turns(split([worker, other])), [0, 1, 1])
  assert.deepEqual(turns(split([file({ id: PARENT }), other, worker])), [1, 1, 1])
})

test('a late Claude dispatch only reclassifies main turns for that session', () => {
  const parser = createClaudeParser({ sessionId: 's' })
  parser.push(text([turn(), turn([], { isSidechain: true, agentId: 'agent' }), turn([], { sessionId: 'other' })]))
  parser.push(text([say(PROMPT)]))
  assert.deepEqual(turns(buildReport(parser.records(), { now: NOW, range: '7d' }).byRole), [0, 2, 1])
})

test('a continued copy supplies launch evidence even when its earlier turns are deduplicated', async (t) => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'usage-copies-'))
  t.after(() => fsp.rm(home, { recursive: true, force: true }))
  const dir = path.join(home, '.codex', 'sessions')
  await fsp.mkdir(dir, { recursive: true })
  const initial = [meta({ id: PARENT }), spent()]
  const original = path.join(dir, 'a.jsonl')
  const copy = path.join(dir, 'b.jsonl')
  await fsp.writeFile(original, text(initial))
  await fsp.writeFile(copy, text([...initial, launch('orca orchestration worker-start --spec x'), spent()]))
  const cacheFile = path.join(home, 'cache.json')
  const scan = async () => {
    const scanner = createScanner({ home, env: {}, cacheFile, threads: 0 })
    const { records } = await scanner.scan()
    await scanner.flush()
    await scanner.close()
    return turns(buildReport(records, { range: 'all', now: NOW }).byRole)
  }
  assert.deepEqual(await scan(), [2, 0, 0])
  assert.deepEqual(await scan(), [2, 0, 0])
  await fsp.writeFile(copy, text([...initial, launch('orca orchestration worker-start --spec x')]))
  assert.deepEqual(await scan(), [1, 0, 0])
  await fsp.unlink(copy)
  assert.deepEqual(await scan(), [0, 0, 1])
})

test('a deduplicated Claude message keeps launch and dispatch evidence only while its copy exists', async (t) => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'usage-claude-copies-'))
  t.after(() => fsp.rm(home, { recursive: true, force: true }))
  const dir = path.join(home, '.claude', 'projects', 'project')
  await fsp.mkdir(dir, { recursive: true })
  const initial = turn([], { requestId: 'same-request' })
  const launched = { ...initial, message: { ...initial.message, content: bash('orca orchestration worker-start --spec x') } }
  const copy = path.join(dir, 'b.jsonl')
  await fsp.writeFile(path.join(dir, 'a.jsonl'), text([initial]))
  await fsp.writeFile(copy, text([initial, launched]))
  const scanner = createScanner({ home, env: {}, threads: 0 })
  t.after(() => scanner.close())
  const scan = async () => turns(buildReport((await scanner.scan({ force: true })).records, { range: 'all', now: NOW }).byRole)
  assert.deepEqual(await scan(), [1, 0, 0])
  await fsp.appendFile(copy, text([say(PROMPT)]))
  assert.deepEqual(await scan(), [0, 1, 0])
  await fsp.unlink(copy)
  assert.deepEqual(await scan(), [0, 0, 1])
})
