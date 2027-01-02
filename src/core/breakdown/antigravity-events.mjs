// Antigravity's SQLite steps and generation metadata to pure Breakdown events. Inputs may already be
// decoded or contain their original protobuf blobs. Payloads become sizes and sanitized targets only.
import {
  parseGenMetadata, parseStepMeta, parseStepTimestampMs, payloadHasExplainMarker,
} from '../antigravity-proto.mjs';
import {
  agentTarget, commandTarget, injectedTarget, mcpTarget, messagesTarget, pathTarget,
  summaryTarget, toolTarget, webSearchTarget,
} from './targets.mjs';

const MIN_YEAR = 2020;

export function antigravityEvents({ sessionId = '', cwd = '', home = '', fallbackMs = NaN, steps = [], generations = [] } = {}) {
  const out = [];
  const rows = [...generations].sort((a, b) => (a?.idx ?? 0) - (b?.idx ?? 0));
  const gens = rows.map((row) => row?.data instanceof Uint8Array ? parseGenMetadata(row.data) : row);
  const effectiveSessionId = gens.find((gen) => gen
    && gen.input + gen.output + gen.cacheRead + gen.cacheWrite !== 0 && gen.cascadeId)?.cascadeId || sessionId;
  if (cwd || effectiveSessionId) {
    out.push({ t: 'meta', ...(cwd ? { cwd } : {}), ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}) });
  }

  const stepRows = [...steps].filter((step) => step && Number.isInteger(step.idx))
    .sort((a, b) => a.idx - b.idx);
  const byIdx = new Map(stepRows.map((step) => [step.idx, step]));
  const stepMsCache = new Map();
  const stepMs = (idx) => {
    if (!Number.isInteger(idx) || idx < 0) return NaN;
    if (stepMsCache.has(idx)) return stepMsCache.get(idx);
    const step = byIdx.get(idx);
    const ms = step ? timestampOf(step.metadata) : NaN;
    stepMsCache.set(idx, ms);
    return ms;
  };

  let lastKnownMs = fallbackMs;
  const seen = new Set();
  const pending = new Map();
  const unmatched = [];
  for (let idx = 0; idx < rows.length; idx += 1) {
    const row = rows[idx];
    if (!row) continue;
    const gen = gens[idx];
    if (!gen || gen.input + gen.output + gen.cacheRead + gen.cacheWrite === 0) continue;
    const indices = Array.isArray(gen.stepIndices)
      ? gen.stepIndices.filter((index) => Number.isInteger(index) && index >= 0) : [];
    const attachIdx = indices.length > 0 ? Math.min(...indices)
      : Number.isInteger(gen.stepIndex) && gen.stepIndex >= 0 ? gen.stepIndex : -1;
    const sid = gen.cascadeId || effectiveSessionId;
    const key = `antigravity:${gen.requestId || `${sid}:${row.idx ?? idx}`}`;
    if (seen.has(key)) continue;
    seen.add(key);

    let ms = gen.timeMs;
    if (!plausible(ms)) ms = stepMs(gen.stepIndex);
    if (!plausible(ms) && attachIdx !== gen.stepIndex) ms = stepMs(attachIdx);
    if (!plausible(ms)) ms = lastKnownMs;
    if (!plausible(ms)) continue;
    lastKnownMs = ms;
    const event = {
      t: byIdx.get(attachIdx)?.step_type === 23 ? 'spend' : 'request',
      key,
      ts: new Date(ms).toISOString(),
      model: gen.model || 'unknown',
      usage: usageOf(gen),
    };
    if (event.t === 'spend') {
      event.bucket = 'compaction';
      event.target = summaryTarget();
    }
    if (byIdx.has(attachIdx)) {
      const attached = pending.get(attachIdx) ?? [];
      attached.push(event);
      pending.set(attachIdx, attached);
    } else unmatched.push(event);
  }

  for (const step of stepRows) {
    out.push(...(pending.get(step.idx) ?? []));
    const ts = isoTime(stepMs(step.idx));
    const payload = step.step_payload;
    const payloadLen = payload?.byteLength ?? step.payloadLen ?? 0;
    const where = { ts, offset: step.idx, bytes: payloadLen };
    if (step.step_type === 14) {
      out.push(arrival('messages', messagesTarget(), payloadLen, where,
        payloadHasExplainMarker(payload) ? { explain: true } : {}));
    } else if (step.step_type === 101 || step.step_type === 17) {
      out.push(arrival('injected', injectedTarget(), payloadLen, where));
    } else if (step.step_type === 132) {
      const tool = timestampMeta(step.metadata).toolCall;
      const { target, op } = toolTargetFor(tool, cwd, home);
      const callId = typeof tool?.callId === 'string' ? tool.callId : '';
      out.push({ t: 'call', id: callId, target, op });
      out.push(arrival('tools', target, payloadLen, where, callId ? { callId } : {}));
    } else if (step.step_type === 23) {
      out.push({ t: 'reset' });
      out.push(arrival('compaction', summaryTarget(), payloadLen, where));
    }
  }
  out.push(...unmatched);
  return out;
}

function toolTargetFor(tool, cwd, home) {
  const name = typeof tool?.toolName === 'string' ? tool.toolName : '';
  const args = parseArgs(tool?.argsJson);
  if (name === 'read_file' || name === 'edit_file' || name === 'write_file') {
    const target = pathTarget(args.Path, cwd, home);
    if (!target) return { target: toolTarget(name), op: 'other' };
    return { target, op: { read_file: 'read', edit_file: 'edit', write_file: 'write' }[name] };
  }
  if (name === 'run_command') return { target: commandTarget(args.CommandLine), op: 'shell' };
  if (name === 'call_mcp_tool') return { target: mcpTarget(args.ServerName), op: 'mcp' };
  if (name === 'search_web') return { target: webSearchTarget(), op: 'web' };
  if (name === 'invoke_subagent') return { target: agentTarget(args.TypeName || args.Role || 'subagent'), op: 'agent' };
  return { target: toolTarget(name), op: 'other' };
}

function parseArgs(value) {
  if (typeof value !== 'string') return {};
  try {
    const parsed = JSON.parse(value);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function timestampOf(metadata) {
  return isBytes(metadata) ? parseStepTimestampMs(toBytes(metadata)) : timestampMeta(metadata).createdAtMs;
}

function timestampMeta(metadata) {
  return isBytes(metadata) ? parseStepMeta(toBytes(metadata))
    : { createdAtMs: metadata?.createdAtMs ?? NaN, toolCall: metadata?.toolCall ?? null };
}

function isBytes(value) {
  return ArrayBuffer.isView(value) || value instanceof ArrayBuffer;
}

function toBytes(value) {
  return value instanceof ArrayBuffer ? new Uint8Array(value)
    : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
}

function usageOf(gen) {
  const cacheWrite = count(gen.cacheWrite);
  return {
    input: count(gen.input), output: count(gen.output), cacheRead: count(gen.cacheRead),
    cacheWrite, cacheWrite1h: Math.min(cacheWrite, count(gen.cacheWrite1h)),
  };
}

function arrival(bucket, target, chars, where, extra) {
  return { t: 'arrival', bucket, target, chars, images: 0, ...where, ...extra };
}

function isoTime(ms) {
  return plausible(ms) ? new Date(ms).toISOString() : null;
}

function plausible(ms) {
  const floor = Date.UTC(MIN_YEAR, 0, 1);
  const ceiling = Date.UTC(new Date().getUTCFullYear() + 2, 0, 1);
  return Number.isFinite(ms) && ms >= floor && ms < ceiling;
}

const count = (value) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0);
