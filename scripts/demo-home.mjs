// Writes a made-up home folder with Claude Code, Codex and Pi transcripts, for `preview.mjs --demo` and the tests.
// Nothing here comes from real transcripts. Returns every turn written with the role it was given, so a test can
// check the plugin's answer against what was put in.
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const CODE = '/Users/sam/code'
const DAYS = 40
const WORKER_PROMPT = 'You are working inside Orca, a multi-agent IDE. You are a dispatched worker.\nYour coordinator\'s Orca session ID is: orca_session_id:00000000-0000-4000-8000-000000000001\nYour task ID is: task_demo\nYour Orca session ID is: orca_session_id:00000000-0000-4000-8000-000000000002\nDo the task.'
const START_WORKER = "orca orchestration worker-start --spec 'update the demo' --worktree current"
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

export function writeDemoHome(home, now = new Date()) {
  const turns = []
  let seq = 0
  const save = (path, lines) => {
    const file = join(home, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`)
  }
  // Turn times: a few minutes apart, on the given day before `now`'s clock time.
  const times = (day, count, offset) => {
    const at = new Date(now)
    at.setDate(at.getDate() - day)
    return Array.from({ length: count }, (_, i) => new Date(at.getTime() - (offset + (count - i) * 4) * 60_000).toISOString())
  }
  const keep = (role, reason, provider, ts, t) => turns.push({ role, ...(reason ? { reason } : {}), provider, ts, ...t })
  // Managers run longer, so they read more from the cache per fresh token.
  const spend = (i, scale, role) => ({ input: 40 + ((seq * 13) % 90), output: Math.round((300 + ((seq * 37) % 900)) * scale), cacheRead: Math.round((18_000 + i * 3_500) * scale * (role === 'manager' ? 2.2 : 1)), cacheWrite: Math.round(1_200 * scale) })

  const claude = ({ session, file, project, role, reason, day, offset, count, scale, model = 'claude-opus-5-5', agentId, prompt = 'Work on the demo.', commands = [] }) => {
    const base = { isSidechain: Boolean(agentId), ...(agentId ? { agentId } : {}), cwd: `${CODE}/${project}`, sessionId: session }
    const at = times(day, count, offset)
    const lines = [{ ...base, type: 'user', timestamp: at[0], message: { role: 'user', content: prompt } }]
    at.forEach((timestamp, i) => {
      const t = spend(i, scale, role)
      const n = ++seq
      const content = commands[i] ? [{ type: 'tool_use', id: `tool_${n}`, name: 'Bash', input: { command: commands[i] } }] : [{ type: 'text', text: 'Done.' }]
      lines.push({ ...base, message: { model, id: `msg_demo_${n}`, type: 'message', role: 'assistant', content, stop_reason: 'end_turn', usage: { input_tokens: t.input, cache_creation_input_tokens: t.cacheWrite, cache_read_input_tokens: t.cacheRead, output_tokens: t.output } }, requestId: `req_demo_${n}`, type: 'assistant', timestamp })
      keep(role, reason, 'claude', timestamp, t)
    })
    save(`.claude/projects/-Users-sam-code-${project}/${file ?? session}.jsonl`, lines)
  }

  const codex = ({ id, project, role, reason, day, offset, count, scale, prompt = 'Work on the demo.', source = 'cli' }) => {
    const at = times(day, count, offset)
    const line = (timestamp, type, payload) => ({ timestamp, type, payload })
    const lines = [
      line(at[0], 'session_meta', { id, cwd: `${CODE}/${project}`, source }),
      line(at[0], 'response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: prompt }] }),
    ]
    const total = { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 0 }
    at.forEach((timestamp, i) => {
      const t = { ...spend(i, scale, role), cacheWrite: 0 }
      const n = ++seq
      const last = { input_tokens: t.input + t.cacheRead, cached_input_tokens: t.cacheRead, output_tokens: t.output, reasoning_output_tokens: 0, total_tokens: t.input + t.cacheRead + t.output }
      for (const key of Object.keys(total)) total[key] += last[key]
      lines.push(line(timestamp, 'turn_context', { turn_id: `turn-demo-${n}`, model: 'gpt-6-sol' }))
      lines.push(line(timestamp, 'event_msg', { type: 'token_count', info: { total_token_usage: { ...total }, last_token_usage: last } }))
      keep(role, reason, 'codex', timestamp, t)
    })
    save(`.codex/sessions/rollout-${at[0].slice(0, 19).replaceAll(':', '-')}-${id}.jsonl`, lines)
  }

  const pi = ({ id, project, day, offset, count, scale }) => {
    const at = times(day, count, offset)
    const lines = [{ type: 'session', id, cwd: `${CODE}/${project}`, timestamp: at[0] }]
    at.forEach((timestamp, i) => {
      const t = { ...spend(i, scale), cacheWrite: 0 }
      lines.push({ type: 'message', id: `pi${++seq}`, timestamp, message: { role: 'assistant', model: 'mistral-large-4', content: [], timestamp: Date.parse(timestamp), usage: { input: t.input, output: t.output, cacheRead: t.cacheRead, cacheWrite: 0 } } })
      keep('unknown', 'unsupported', 'pi', timestamp, t)
    })
    save(`.pi/agent/sessions/demo/${at[0].replace(/[:.]/g, '-')}_${id}.jsonl`, lines)
  }

  for (let day = 0; day < DAYS; day++) {
    const n = day * 10
    const size = 1 + (day % 4) * 0.35
    // A Claude Code session that starts two subagents.
    const parent = uuid(n + 1)
    claude({ session: parent, project: 'atlas-web', role: 'manager', day, offset: 5, count: 7, scale: 1.4 * size })
    for (const k of [1, 2]) claude({ session: parent, file: `${parent}/subagents/agent-ademo${day}${k}`, agentId: `ademo${day}${k}`, project: 'atlas-web', role: 'worker', day, offset: 6 + k, count: 4, scale: 0.7 * size, model: 'claude-sonnet-5-5' })
    if (day % 2 === 0) {
      // A session that has Orca start a Claude Code worker and a Codex worker.
      claude({ session: uuid(n + 2), project: 'billing-api', role: 'manager', day, offset: 40, count: 5, scale: size, commands: [null, START_WORKER] })
      claude({ session: uuid(n + 3), project: 'billing-api', role: 'worker', day, offset: 42, count: 8, scale: 1.2 * size, prompt: WORKER_PROMPT })
      codex({ id: uuid(n + 4), project: 'billing-api', role: 'worker', day, offset: 43, count: 6, scale: size, prompt: WORKER_PROMPT })
    } else {
      // A Codex session that starts a subagent.
      codex({ id: uuid(n + 5), project: 'data-pipeline', role: 'manager', day, offset: 70, count: 5, scale: size })
      codex({ id: uuid(n + 6), project: 'data-pipeline', role: 'worker', day, offset: 72, count: 4, scale: 0.8 * size, source: { subagent: { thread_spawn: { parent_thread_id: uuid(n + 5), depth: 1 } } } })
    }
    // A partial spawn record cannot identify a worker or its parent.
    if (day % 4 === 0) codex({ id: uuid(n + 9), project: 'data-pipeline', role: 'unknown', reason: 'ambiguous', day, offset: 92, count: 2, scale: size, source: { subagent: { thread_spawn: {} } } })
    // Sessions that show neither.
    if (day % 3 === 0) claude({ session: uuid(n + 7), project: 'docs-site', role: 'unknown', reason: 'unmarked', day, offset: 100, count: 5, scale: size })
    if (day % 5 === 0) pi({ id: uuid(n + 8), project: 'cli-tools', day, offset: 130, count: 4, scale: size })
  }
  return turns
}
