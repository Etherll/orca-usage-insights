// OpenCode's stored messages to breakdown events: sizes, offsets and targets, never transcript text.
// Pure: no Node built-ins. Callers normalize SQLite rows (embedded message content, session_part rows,
// or pre-2 message/part tables) into the small message shapes below; only counts, paths and command
// families leave this module.
import { EXPLAIN_MARKER } from './claude-events.mjs';
import {
  agentTarget, commandTarget, injectedTarget, messagesTarget, pathTarget, searchTarget, summaryTarget,
  toolTarget, webSearchTarget, webTarget,
} from './targets.mjs';

const FILE_OPS = new Map([
  ['read', 'read'],
  ['edit', 'edit'],
  ['multi_edit', 'edit'],
  ['notebook_edit', 'edit'],
  ['write', 'write'],
  ['apply_patch', 'edit'],
  ['patch', 'edit'],
]);
const PATCH_FILE = /^\*\*\* (?:Update|Add) File: (.+?)\s*$/m;

// session: { id, cwd }; messages: [
//   { kind: 'user'|'system'|'synthetic', text, ts },
//   { kind: 'compaction', summary, ts },
//   { kind: 'assistant', id, ts, model, usage, cwd?, parts: [
//       { type: 'text'|'reasoning', text },
//       { type: 'tool', id, name, input, content?, output?, error?, hasResult },
//   ] },
// ]
export function buildOpencodeEvents(session = {}, messages = [], { home = '' } = {}) {
  const out = [];
  let cwd = typeof session.cwd === 'string' ? session.cwd : '';
  const sessionId = typeof session.id === 'string' ? session.id : '';
  const meta = {};
  if (cwd) meta.cwd = cwd;
  if (sessionId) meta.sessionId = sessionId;
  if (Object.keys(meta).length > 0) out.push({ t: 'meta', ...meta });

  for (const message of Array.isArray(messages) ? messages : []) {
    if (!isObject(message)) continue;
    if (nonBlank(message.cwd) && message.cwd !== cwd) {
      cwd = message.cwd;
      out.push({ t: 'meta', cwd });
    }
    const where = { ts: isoTime(message.ts), offset: number(message.offset), bytes: number(message.bytes) };
    if (message.kind === 'user') {
      const stats = textStats(message.text);
      if (stats.chars > 0 || stats.images > 0) {
        const event = arrival('messages', messagesTarget(), stats, where);
        if (startsWithMarker(message.text)) event.explain = true;
        out.push(event);
      }
    } else if (message.kind === 'system' || message.kind === 'synthetic') {
      const stats = textStats(message.text);
      if (stats.chars > 0 || stats.images > 0) out.push(arrival('injected', injectedTarget(), stats, where));
    } else if (message.kind === 'compaction') {
      out.push({ t: 'reset' });
      const summary = typeof message.summary === 'string' ? message.summary : '';
      if (summary !== '') out.push(arrival('compaction', summaryTarget(), { chars: summary.length, images: 0 }, where));
    } else if (message.kind === 'assistant') {
      if (isObject(message.usage)) {
        out.push({
          t: 'request',
          key: nonBlank(message.key) ?? `opencode:${message.id ?? ''}`,
          ts: where.ts,
          model: nonBlank(message.model) ?? 'unknown',
          usage: message.usage,
        });
      }
      for (const part of Array.isArray(message.parts) ? message.parts : []) {
        if (!isObject(part)) continue;
        if (part.type === 'text' || part.type === 'reasoning') {
          out.push({ t: 'reply', chars: lengthOf(part.text) });
        } else if (part.type === 'tool') {
          const id = nonBlank(part.id) ?? '';
          const { target, op } = toolUse(part.name, part.input, cwd, home);
          out.push({ t: 'call', id, target, op });
          if (part.hasResult) out.push(arrival('tools', target, resultStats(part), where, id));
        }
      }
    }
  }
  return out;
}

function toolUse(name, rawInput, cwd, home) {
  const rawName = typeof name === 'string' ? name : '';
  const tool = rawName.toLowerCase();
  const input = parseArgs(rawInput);
  if (FILE_OPS.has(tool)) {
    let path = input.path ?? input.filePath ?? input.file_path ?? input.notebook_path;
    if (typeof path !== 'string' && typeof input.patchText === 'string') {
      path = PATCH_FILE.exec(input.patchText)?.[1];
    }
    const target = pathTarget(path, cwd, home);
    return target ? { target, op: FILE_OPS.get(tool) } : { target: toolTarget(rawName), op: 'other' };
  }
  switch (tool) {
    case 'shell':
    case 'bash':
    case 'powershell':
      return { target: commandTarget(input.command ?? input.cmd ?? input.script ?? ''), op: 'shell' };
    case 'grep':
    case 'glob':
    case 'find':
    case 'ls':
      // Never input.pattern: it is what the agent searched for, not a path.
      return { target: searchTarget(input.path, cwd, home), op: 'search' };
    case 'webfetch':
    case 'web_fetch':
      return { target: webTarget(input.url), op: 'web' };
    case 'websearch':
    case 'web_search':
      return { target: webSearchTarget(), op: 'web' };
    case 'subagent':
    case 'task':
    case 'agent':
      return { target: agentTarget(input.agent ?? input.subagent_type ?? input.agent_type ?? input.type), op: 'agent' };
    default:
      return { target: toolTarget(rawName), op: 'other' };
  }
}

function textStats(text) {
  return typeof text === 'string' ? { chars: text.length, images: 0 } : { chars: 0, images: 0 };
}

function resultStats(part) {
  const stats = { chars: 0, images: 0 };
  let seen = false;
  if (part.content !== undefined && part.content !== null) {
    addContent(part.content, stats);
    seen = true;
  }
  if (part.output !== undefined && part.output !== null) {
    addContent(part.output, stats);
    seen = true;
  }
  if (!seen && part.error !== undefined && part.error !== null) addContent(part.error, stats);
  return stats;
}

function addContent(content, stats) {
  if (typeof content === 'string') {
    stats.chars += content.length;
    return;
  }
  if (Array.isArray(content)) {
    for (const item of content) addContentItem(item, stats);
    return;
  }
  if (isObject(content)) {
    if (typeof content.text === 'string') stats.chars += content.text.length;
    else stats.chars += jsonLength(content);
  }
}

function addContentItem(item, stats) {
  if (typeof item === 'string') {
    stats.chars += item.length;
    return;
  }
  if (!isObject(item)) return;
  if (item.type === 'image' || item.type === 'input_image') {
    stats.images += 1;
    return;
  }
  if (item.type === 'file') {
    if (typeof item.mime === 'string' && item.mime.startsWith('image/')) stats.images += 1;
    else if (typeof item.uri === 'string') stats.chars += item.uri.length;
    else if (typeof item.text === 'string') stats.chars += item.text.length;
    return;
  }
  if (typeof item.text === 'string') stats.chars += item.text.length;
  else if (typeof item.content === 'string') stats.chars += item.content.length;
  else stats.chars += jsonLength(item);
}

function arrival(bucket, target, stats, where, callId) {
  return {
    t: 'arrival',
    ts: where.ts,
    bucket,
    target,
    chars: stats.chars,
    images: stats.images,
    offset: where.offset,
    bytes: where.bytes,
    ...(callId ? { callId } : {}),
  };
}

function startsWithMarker(text) {
  return typeof text === 'string' && text.trimStart().startsWith(EXPLAIN_MARKER);
}

function parseArgs(value) {
  if (isObject(value)) return value;
  if (typeof value !== 'string') return {};
  try {
    const parsed = JSON.parse(value);
    return isObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function isoTime(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  if (typeof value === 'string') {
    const ms = Date.parse(value);
    return Number.isNaN(ms) ? null : new Date(ms).toISOString();
  }
  return null;
}

function jsonLength(value) {
  try {
    return JSON.stringify(value)?.length ?? 0;
  } catch {
    return 0;
  }
}

function lengthOf(value) {
  return typeof value === 'string' ? value.length : 0;
}

function number(value) {
  return Number.isFinite(Number(value)) ? Number(value) : 0;
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonBlank(value) {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}
