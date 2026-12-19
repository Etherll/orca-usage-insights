// Pi (the `pi` coding agent) lines to breakdown events: sizes, offsets and targets, never transcript
// text. Pure: no Node built-ins. Pi writes a session header line, then one line per entry; assistant
// messages carry usage and toolCall blocks, each tool result is a message with the toolResult role, and a
// compaction entry holds the summary that replaced the context.
import { EXPLAIN_MARKER } from './claude-events.mjs';
import {
  agentTarget, commandTarget, messagesTarget, pathTarget, searchTarget, summaryTarget,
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
  let lastModel = state?.lastModel ?? 'unknown';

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

  // A request's key is what a copy of its line keeps (entry id, time, usage), so a replayed line counts once.
  function assistant(obj, where, out) {
    const message = isObject(obj.message) ? obj.message : {};
    // The records parser's time, so both file a request under the same day.
    const ts = isoTime(message.timestamp) ?? obj.timestamp;
    lastModel = nonBlank(message.model) ?? lastModel;
    if (isObject(message.usage) && isTimestamp(ts)) {
      const usage = piUsage(message.usage);
      const key = `pi:${sessionId || fallbackSession}:${obj.id ?? ''}:${ts}:${message.model ?? ''}:${usage.input},${usage.output},${usage.cacheRead},${usage.cacheWrite}`;
      // A failed request's all-zero usage is not a request: folding it would empty the context.
      if (usage.input + usage.output + usage.cacheRead + usage.cacheWrite > 0 && !seen.has(key)) {
        remember(key);
        out.push({ t: 'request', key, ts, model: nonBlank(message.model) ?? 'unknown', usage });
      }
    }
    for (const block of blocksOf(message.content)) {
      if (block.type === 'toolCall') call(block, out);
      else if (block.type === 'text' || block.type === 'thinking') out.push({ t: 'reply', chars: lengthOf(block.text ?? block.thinking) });
    }
  }

  function user(obj, where, out) {
    const message = isObject(obj.message) ? obj.message : {};
    const blocks = blocksOf(message.content);
    if (blocks.length === 0) return;
    const event = arrival('messages', messagesTarget(), contentStats(blocks), where);
    if (startsWithMarker(blocks)) event.explain = true;
    out.push(event);
  }

  function toolResult(obj, where, out) {
    const id = nonBlank(obj.message.toolCallId);
    const target = id ? (calls.get(id) ?? null) : null;
    spend(obj, obj.message.usage, 'unknown', 'unattributed', out);
    out.push(arrival('tools', target, contentStats(obj.message.content), where, id));
  }

  // Usage that is no request of the conversation; the records parser counts the same lines.
  function spend(obj, raw, model, bucket, out) {
    const ts = isoTime(obj.message?.timestamp) ?? obj.timestamp;
    if (!isObject(raw) || !isTimestamp(ts)) return;
    const usage = piUsage(raw);
    const key = `pi:${obj.id ?? ''}:${ts}`;
    if (usage.input + usage.output + usage.cacheRead + usage.cacheWrite === 0 || seen.has(key)) return;
    remember(key);
    out.push({ t: 'spend', ts, model, bucket, target: bucket === 'compaction' ? summaryTarget() : null, usage });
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
      case 'powershell':
      case 'shell':
      case 'exec':
        return { target: commandTarget(input.command ?? input.cmd ?? ''), op: 'shell' };
      case 'grep':
      case 'glob':
      case 'find':
      case 'ls':
        // Never input.pattern: it is what the agent searched for, not a path.
        return { target: searchTarget(input.path, cwd, home), op: 'search' };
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
      if (obj.type === 'session') {
        learn(obj, out);
      } else if (obj.type === 'usage') {
        spend(obj, obj.usage, nonBlank(obj.model) ?? 'unknown', 'unattributed', out);
      } else if (obj.type === 'branch_summary') {
        spend(obj, obj.usage, lastModel, 'compaction', out);
      } else if (obj.type === 'compaction') {
        spend(obj, obj.usage, lastModel, 'compaction', out);
        out.push({ t: 'reset' });
        out.push(arrival('compaction', summaryTarget(), { chars: lengthOf(obj.summary), images: 0 }, where));
      } else if (obj.type === 'message') {
        const role = isObject(obj.message) ? obj.message.role : null;
        if (role === 'assistant') assistant(obj, where, out);
        else if (role === 'toolResult') toolResult(obj, where, out);
        else if (role === 'user') user(obj, where, out);
      }
      return out;
    },
    state() {
      return { cwd, sessionId, lastModel, seen: [...seen], calls: [...calls] };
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

// cacheWrite1h is the part of cacheWrite with the 1-hour TTL.
function piUsage(usage) {
  const n = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.round(Number(v)) : 0);
  const cacheWrite = n(usage.cacheWrite);
  return {
    input: n(usage.input),
    output: n(usage.output),
    cacheRead: n(usage.cacheRead),
    cacheWrite,
    cacheWrite1h: Math.min(cacheWrite, n(usage.cacheWrite1h)),
  };
}

// An epoch-ms message time as ISO, else undefined.
function isoTime(ms) {
  const date = new Date(typeof ms === 'number' ? ms : NaN);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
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
const HANDLED = new Set(['session', 'message', 'compaction', 'branch_summary', 'usage']);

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
