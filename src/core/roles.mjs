// Evidence is resolved across all local rows before filtering. Keep only labels and
// thread identifiers in the cache, never prompt text or shell arguments.
export const ROLE_MARKS = ['You are a dispatched worker', 'orchestration'];
export const ROLE_VERSION = 5;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const validId = (id) => typeof id === 'string' && UUID.test(id);
const CLAUDE_OWN_REQUEST = /^a(?:compact|prompt_suggestion|side_question)\b/;

function dispatched(text) {
  if (typeof text !== 'string') return false;
  const [intro, coordinator, task, worker] = text.split(/\r?\n/, 4);
  const parent = coordinator?.match(/^Your coordinator's Orca session ID is: orca_session_id:(\S+)$/)?.[1];
  const child = worker?.match(/^Your Orca session ID is: orca_session_id:(\S+)$/)?.[1];
  return intro === 'You are working inside Orca, a multi-agent IDE. You are a dispatched worker.'
    && validId(parent) && validId(child) && parent !== child && /^Your task ID is: task_[\w-]+$/.test(task);
}

// Recognize a direct launch or one after a simple cd. Avoid matching quoted examples,
// heredocs, command output, help and arbitrary tool arguments.
function startsWorker(command) {
  if (typeof command !== 'string') return false;
  const match = command.trim().match(/^(?:cd [\w./-]+\s*(?:&&|;|\n)\s*)?orca orchestration (worker-start|dispatch)\s+([^\n]+)$/);
  if (!match || /(?:^|\s)(?:--help|-h|--dry-run)(?:\s|$)/.test(match[2])) return false;
  return match[1] === 'worker-start' ? /(?:^|\s)--spec(?:-file)?[ =]\S/.test(match[2]) : /(?:^|\s)--task(?:-id)?[ =]\S/.test(match[2]);
}

function launched(payload) {
  if (payload.type === 'custom_tool_call' && payload.name === 'exec') {
    if (typeof payload.input !== 'string') return false;
    const call = payload.input.match(/^\s*await tools\.exec_command\(\{\s*cmd:\s*(["'`])(.+?)\1\s*\}\)\s*;?\s*$/);
    return startsWorker(call?.[2] ?? payload.input);
  }
  if (payload.type !== 'function_call' || !['exec_command', 'shell', 'shell_command'].includes(payload.name)) return false;
  let args;
  try { args = JSON.parse(payload.arguments); } catch { return false; }
  const cmd = args?.cmd ?? args?.command;
  if (!Array.isArray(cmd)) return startsWorker(cmd);
  if (cmd[0] === 'orca' && cmd.every((word) => typeof word === 'string')) return startsWorker(cmd.join(' '));
  return cmd.length === 3 && /^(?:\/bin\/)?(?:bash|zsh|sh)$/.test(cmd[0]) && /^-l?c$/.test(cmd[1]) && startsWorker(cmd[2]);
}

// A worker can start helpers. Its origin takes precedence over a launch.
export function createRoleNotes(saved, onChange) {
  const notes = new Map(Array.isArray(saved) ? saved : []);
  const codexMark = () => {
    const role = notes.get('');
    const thread = notes.get('thread');
    return thread && (role === 'manager' || role === 'worker') ? thread + ':' + role : role;
  };
  const rank = (role) => !role ? 0 : role.startsWith('thread:') ? 1 : role === 'manager' ? 2 : role === 'worker' ? 3 : 4;
  const set = (session, role) => {
    if (rank(role) <= rank(notes.get(session))) return;
    notes.set(session, role);
    onChange?.(session, role);
  };
  return {
    of: (session) => notes.get(session),
    codexMark,
    state: () => [...notes],
    claudeLine(obj, session) {
      if (obj?.isSidechain === true || obj?.message?.role !== obj?.type) return;
      const content = obj?.message?.content;
      const blocks = Array.isArray(content) ? content : [];
      if (obj?.type === 'user') {
        if (dispatched(content) || (blocks[0]?.type === 'text' && dispatched(blocks[0].text))) set(session, 'worker');
      } else if (obj?.type === 'assistant') {
        if (blocks.some((b) => b?.type === 'tool_use' && b.name === 'Bash' && startsWorker(b.input?.command))) set(session, 'manager');
      }
    },
    codexLine(obj) {
      const p = obj?.payload;
      if (obj?.type === 'event_msg' && p?.type === 'user_message') {
        if (dispatched(p.message)) set('', 'worker');
      } else if (obj?.type === 'response_item' && p) {
        if (p.type === 'message' && p.role === 'user' && p.content?.[0]?.type === 'input_text' && dispatched(p.content[0].text)) set('', 'worker');
        else if (launched(p)) set('', 'manager');
      }
    },
    // A fork can contain copies of earlier metadata. Only the first session_meta owns this file.
    codexMeta(payload) {
      const sub = payload.source?.subagent;
      const spawn = sub?.thread_spawn;
      const parent = payload.parent_thread_id ?? spawn?.parent_thread_id;
      if (sub === 'memory_consolidation') return set('', 'internal');
      if (sub !== undefined || payload.thread_source === 'subagent') {
        const conflict = spawn?.parent_thread_id != null && spawn.parent_thread_id !== parent;
        if (parent != null && (!validId(parent) || parent === payload.id || conflict)) return set('', 'ambiguous');
        if (spawn && typeof spawn === 'object' && !Array.isArray(spawn) && validId(parent)) return set('', 'spawn:' + parent);
        if (sub === 'review' || (payload.thread_source === 'subagent' && sub === undefined)) return set('', validId(parent) ? 'spawn:' + parent : 'subagent');
        return set('', 'ambiguous');
      }
      if (validId(payload.id)) {
        const thread = 'thread:' + payload.id;
        notes.set('thread', thread);
        if (notes.has('')) onChange?.('', notes.get(''));
        else set('', thread);
      }
    },
  };
}

export function claudeRole(obj, session, notes) {
  if (obj.isSidechain !== true) return notes.of(session);
  if (typeof obj.agentId !== 'string' || !obj.agentId.trim()) return 'ambiguous';
  return CLAUDE_OWN_REQUEST.test(obj.agentId) ? 'internal' : 'side';
}

export const ROLE_REASONS = {
  manager: ['orcaLaunch', 'claudeParent', 'codexParent'],
  worker: ['orcaDispatch', 'claudeAgent', 'codexAgent'],
  unknown: ['unmarked', 'unsupported', 'remote', 'ambiguous', 'internal'],
};

// Filtering changes which rows contribute, but the evidence belongs to the entire snapshot.
const roleMemo = new WeakMap();
export function resolveRoles(table, hostNames) {
  if (table.frozen && roleMemo.has(table)) return roleMemo.get(table);
  const { names, length, provider, sessionId, host, role } = table;
  const claude = new Map();
  const codex = new Map();
  const threads = new Map();
  const parents = new Set();
  const launches = new Map();
  const noteThread = (mark) => {
    const [, id, role] = mark.split(':');
    if (role === 'worker') launches.set(id, 'orcaDispatch');
    else if (role === 'manager' && !launches.has(id)) launches.set(id, 'orcaLaunch');
    return id;
  };
  const noteClaude = (session, mark) => {
    if (mark === 'worker') claude.set(session, 'orcaDispatch');
    else if (mark === 'manager' && claude.get(session) !== 'orcaDispatch') claude.set(session, 'orcaLaunch');
    else if (mark === 'side' && !claude.has(session)) claude.set(session, 'claudeParent');
  };
  for (const [session, marks] of table.copiedClaude ?? []) for (const mark of marks) noteClaude(session, mark);
  for (const mark of table.copiedThreads ?? []) {
    if (mark.startsWith('spawn:')) parents.add(mark.slice(6));
    else noteThread(mark);
  }
  for (let i = 0; i < length; i++) {
    const key = role[i];
    if (key < 0 || hostNames[host[i] + 1] !== 'local' || !names[sessionId[i]]) continue;
    const mark = names[key];
    if (names[provider[i]] === 'claude') {
      noteClaude(sessionId[i], mark);
    } else if (names[provider[i]] === 'codex' && !codex.has(key)) {
      let reason = 'unmarked';
      if (mark.startsWith('thread:')) threads.set(key, noteThread(mark));
      else if (mark.startsWith('spawn:')) {
        parents.add(mark.slice(6));
        reason = 'codexAgent';
      } else if (mark === 'subagent') reason = 'codexAgent';
      else if (mark === 'manager') reason = 'orcaLaunch';
      else if (mark === 'worker') reason = 'orcaDispatch';
      codex.set(key, reason);
    }
  }
  for (const [key, id] of threads) codex.set(key, launches.get(id) ?? (parents.has(id) ? 'codexParent' : 'unmarked'));
  const roleOf = (i) => {
    if (hostNames[host[i] + 1] !== 'local') return 'remote';
    const name = names[provider[i]];
    if (name !== 'claude' && name !== 'codex') return 'unsupported';
    const mark = names[role[i]];
    if (name === 'claude' && mark === 'side') return 'claudeAgent';
    if (!names[sessionId[i]] || mark === 'ambiguous') return 'ambiguous';
    if (mark === 'internal') return 'internal';
    return (name === 'codex' ? codex.get(role[i]) : claude.get(sessionId[i])) ?? 'unmarked';
  };
  if (table.frozen) roleMemo.set(table, roleOf);
  return roleOf;
}
