// Pi (the `pi` coding agent) lines to breakdown events: sizes, offsets and targets, never transcript
// text. Pure: no Node built-ins. Pi writes a session header line, then one line per message; usage sits
// on assistant messages, tool results arrive as user-role messages with toolResult blocks. Where Pi
// has no signal (compaction, attachments, cwd changes mid-session) nothing is emitted.
import { EXPLAIN_MARKER } from './claude-events.mjs';
import {
  agentTarget, commandTarget, messagesTarget, pathTarget, searchTarget,
  toolTarget, webSearchTarget, webTarget,
} from './targets.mjs';

const SEEN_MAX = 5000;
const CALLS_MAX = 2000;
const MIN_YEAR = 2020;
const FILE_OPS = new Map([
  ['read', 'read'],
  ['edit', 'edit'],
  ['multi_edit', 'edit'],
  ['notebook_edit', 'edit'],
  ['write', 'write'],
]);
const encoder = new TextEncoder();

export function createPiEvents(ctx = {}, state = null) {
  const home = ctx?.home ?? '';
  const fallbackSession = ctx?.sessionId ?? '';
  let cwd = state?.cwd ?? '';
  let sessionId = state?.sessionId ?? '';
  const seen = new Set(state?.seen ?? []);
  const calls = new Map(state?.calls ?? []);

  function learn(obj, out) {
    const meta = {};
    if (nonBlank(obj.cwd) && obj.cwd !== cwd) {
      cwd = obj.cwd;
      meta.cwd = cwd;
    }
    if (nonBlank(obj.id) && !sessionId) {
      sessionId = obj.id;
      meta.sessionId = sessionId;
    }
    if (Object.keys(meta).length > 0) out.push({ t: 'meta', ...meta });
  }

  // Pi lines carry no message id, so a request's key is its stable content: copies of a transcript
  // (resumed sessions, moved files) replay the same line and count once.
  function assistant(obj, where, out) {
    const message = isObject(obj.message) ? obj.message : {};
    if (isObject(message.usage) && isTimestamp(obj.timestamp)) {
      const usage = piUsage(message.usage);
      const key = `pi:${sessionId || fallbackSession}:${obj.timestamp}:${message.model ?? ''}:${usage.input},${usage.output},${usage.cacheRead},${usage.cacheWrite}`;
      if (!seen.has(key)) {
        remember(key);
        out.push({ t: 'request', key, ts: obj.timestamp, model: nonBlank(message.model) ?? 'unknown', usage });
      }
    }
    for (const block of blocksOf(message.content)) {
      if (block.type === 'toolCall') call(block, out);
      else if (block.type === 'text' || block.type === 'thinking') out.push({ t: 'reply', chars: lengthOf(block.text ?? block.thinking) });
    }
  }

  function user(obj, where, out) {
    const message = isObject(obj.message) ? obj.message : {};
    const rest = [];
    for (const block of blocksOf(message.content)) {
      if (block.type !== 'toolResult') {
        rest.push(block);
        continue;
      }
      const id = nonBlank(block.toolCallId);
      const target = id ? (calls.get(id) ?? null) : null;
      out.push(arrival('tools', target, contentStats(block.content), where, id));
    }
    if (rest.length === 0) return;
    const event = arrival('messages', messagesTarget(), contentStats(rest), where);
    if (startsWithMarker(rest)) event.explain = true;
    out.push(event);
  }

  function call(block, out) {
    const id = nonBlank(block.toolCallId ?? block.id) ?? '';
    const { target, op } = toolUse(block);
    if (id) {
      calls.set(id, target);
      if (calls.size > CALLS_MAX) calls.delete(calls.keys().next().value);
    }
    out.push({ t: 'call', id, target, op });
  }

  function toolUse(block) {
    const name = typeof block.name === 'string' ? block.name.toLowerCase() : '';
    const input = parseArgs(block.arguments);
    if (FILE_OPS.has(name)) {
      const target = pathTarget(input.file_path ?? input.filePath ?? input.path, cwd, home);
      return target ? { target, op: FILE_OPS.get(name) } : { target: toolTarget(name), op: 'other' };
    }
    switch (name) {
      case 'bash':
      case 'shell':
      case 'exec':
        return { target: commandTarget(input.command ?? input.cmd ?? ''), op: 'shell' };
      case 'grep':
      case 'glob':
        return { target: searchTarget(input.path ?? input.pattern, cwd, home), op: 'search' };
      case 'web_fetch':
      case 'webfetch':
        return { target: webTarget(input.url), op: 'web' };
      case 'web_search':
      case 'websearch':
        return { target: webSearchTarget(), op: 'web' };
      case 'task':
      case 'agent':
      case 'subagent':
        return { target: agentTarget(input.agent_type ?? input.subagent_type ?? input.type), op: 'agent' };
      default:
        return { target: toolTarget(name), op: 'other' };
    }
  }

  function remember(key) {
    seen.add(key);
    if (seen.size > SEEN_MAX) seen.delete(seen.values().next().value);
  }

  return {
    push(line, offset, bytes = null) {
      const text = String(line);
      // Pi writes type first, so lines of other kinds skip parsing once cwd and session are known.
      if (cwd && sessionId) {
        const head = HEAD.exec(text.length > 64 ? text.slice(0, 64) : text);
        if (head && !HANDLED.has(head[1])) return [];
      }
      const obj = parseJson(text);
      if (!obj) return [];
      const where = {
        ts: typeof obj.timestamp === 'string' ? obj.timestamp : null,
        offset,
        bytes: bytes ?? encoder.encode(text).length,
      };
      const out = [];
      learn(obj, out);
      if (obj.type === 'session') return out;
      if (obj.type !== 'message') return out;
      const role = isObject(obj.message) ? obj.message.role : null;
      if (role === 'assistant') assistant(obj, where, out);
      else if (role === 'user') user(obj, where, out);
      return out;
    },
    state() {
      return { cwd, sessionId, seen: [...seen], calls: [...calls] };
    },
  };
}

function startsWithMarker(blocks) {
  const first = blocks.find((block) => typeof block?.text === 'string');
  return typeof first?.text === 'string' && first.text.trimStart().startsWith(EXPLAIN_MARKER);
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

// Pi usage fields map one-to-one; there is no 1-hour cache write split.
function piUsage(usage) {
  const n = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.round(Number(v)) : 0);
  return {
    input: n(usage.input),
    output: n(usage.output),
    cacheRead: n(usage.cacheRead),
    cacheWrite: n(usage.cacheWrite),
    cacheWrite1h: 0,
  };
}

function blocksOf(content) {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  return Array.isArray(content) ? content.filter(isObject) : [];
}

function contentStats(content) {
  const stats = { chars: 0, images: 0 };
  for (const block of blocksOf(content)) {
    if (block.type === 'image') stats.images += 1;
    else stats.chars += lengthOf(block.text);
  }
  return stats;
}

function parseArgs(value) {
  const parsed = typeof value === 'string' ? parseJson(value) : value;
  return isObject(parsed) ? parsed : {};
}

const HEAD = /^\{"type":"([^"\\]*)/;
const HANDLED = new Set(['session', 'message']);

function lengthOf(value) {
  return typeof value === 'string' ? value.length : 0;
}

function parseJson(text) {
  try {
    const value = JSON.parse(text);
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonBlank(value) {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function isTimestamp(value) {
  if (typeof value !== 'string') return false;
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) return false;
  const year = new Date(ms).getUTCFullYear();
  return year >= MIN_YEAR && year <= new Date().getUTCFullYear() + 1;
}
