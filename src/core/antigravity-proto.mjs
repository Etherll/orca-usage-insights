// Pure Antigravity protobuf helpers shared by database usage reads and Breakdown event attribution.
// Unknown, truncated and corrupt fields stop decoding cleanly; none of these helpers retain payload text.
import { EXPLAIN_MARKER } from './breakdown/claude-events.mjs';

const MIN_YEAR = 2020;
const utf8 = new TextDecoder('utf-8');

// Decodes one `gen_metadata.data` protobuf blob. Returns null when the blob has no usage payload.
// Wire layout verified against Antigravity CLI conversation databases:
//   top.1 (inner) ->
//     .4  (usage):  .2 = uncached input, .3 = total output (thinking + text), .4 = cache write,
//                   .5 = cache read, .9 = thinking output, .10 = text output
//     .9.4 (Timestamp): when the generation ran; newer builds leave it out
//     .19 (string): model id (e.g. "gemini-4-neon")
//     .20 (repeated {1: key, 2: value}): request_id, last_step_index, cascade_id
export function parseGenMetadata(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) return null;
  let inner = null;
  let stepIndices = [];
  for (const field of iterFields(bytes)) {
    if (field.num === 1 && field.wire === 2 && inner === null) {
      inner = field.value;
    } else if (field.num === 2) {
      if (field.wire === 2) {
        let valid = true;
        let offset = 0;
        while (offset < field.value.length) {
          const item = readVarint(field.value, offset);
          const index = item ? toNonNegInt(item.value) : null;
          if (index === null) {
            valid = false;
            break;
          }
          stepIndices.push(index);
          offset = item.next;
        }
        if (!valid) stepIndices = [];
      } else if (field.wire === 0) {
        const index = toNonNegInt(field.value);
        if (index !== null) stepIndices.push(index);
      }
    }
  }
  if (!inner) return null;

  let model = '';
  let usageBytes = null;
  let requestId = '';
  let cascadeId = '';
  let stepIndex = -1;
  let timeMs = NaN;

  for (const field of iterFields(inner)) {
    if (field.wire !== 2) continue;
    if (field.num === 9) {
      for (const sub of iterFields(field.value)) {
        if (sub.num === 4 && sub.wire === 2) timeMs = parseTimestampMsg(sub.value);
      }
    } else if (field.num === 4) {
      usageBytes = field.value;
    } else if (field.num === 19) {
      model = decodeUtf8(field.value).trim();
    } else if (field.num === 20) {
      const kv = parseKv(field.value);
      if (kv.key === 'request_id' && kv.value) requestId = kv.value;
      else if (kv.key === 'cascade_id' && kv.value) cascadeId = kv.value;
      else if (kv.key === 'last_step_index' && /^\d+$/.test(kv.value)) stepIndex = Number(kv.value);
    }
  }
  if (!usageBytes) return null;

  let input = 0;
  let output = 0;
  let cacheWrite = 0;
  let cacheRead = 0;
  let thinking = 0;
  let textOut = 0;
  for (const field of iterFields(usageBytes)) {
    if (field.wire !== 0) continue;
    if (field.num === 2) input = field.value;
    else if (field.num === 3) output = field.value;
    else if (field.num === 4) cacheWrite = field.value;
    else if (field.num === 5) cacheRead = field.value;
    else if (field.num === 9) thinking = field.value;
    else if (field.num === 10) textOut = field.value;
  }
  if (output === 0 && (thinking > 0 || textOut > 0)) output = thinking + textOut;

  return {
    model: model || 'unknown',
    input: count(input),
    output: count(output),
    cacheWrite: count(cacheWrite),
    cacheRead: count(cacheRead),
    requestId,
    cascadeId,
    stepIndex,
    ...(stepIndices.length > 0 ? { stepIndices } : {}),
    timeMs,
  };
}

// Decodes a `steps.metadata` protobuf blob and returns the first plausible protobuf Timestamp in ms.
// Step metadata stores google.protobuf.Timestamp messages (`1=seconds, 2=nanos`) at fields 1, 6, 7, 8.
export function parseStepTimestampMs(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) return NaN;
  const preferred = [1, 6, 7, 8];
  const found = new Map();
  for (const field of iterFields(bytes)) {
    if (field.wire !== 2) continue;
    const ms = parseTimestampMsg(field.value);
    if (plausible(ms)) {
      if (field.num === 1) return ms;
      if (!found.has(field.num)) found.set(field.num, ms);
    }
  }
  for (const num of preferred) {
    if (found.has(num)) return found.get(num);
  }
  for (const ms of found.values()) return ms;
  return NaN;
}

// Step creation time plus the optional GENERIC ToolCall. Tool arguments are only decoded here: the
// Breakdown adapter immediately reduces them to sanitized target labels and never emits the JSON.
export function parseStepMeta(bytes) {
  const toolCall = { callId: '', toolName: '', argsJson: '' };
  let hasToolCall = false;
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) return { createdAtMs: NaN, toolCall: null };
  for (const field of iterFields(bytes)) {
    if (field.num !== 4 || field.wire !== 2) continue;
    for (const sub of iterFields(field.value)) {
      if (sub.wire !== 2) continue;
      if (sub.num === 1) toolCall.callId = decodeUtf8(sub.value);
      else if (sub.num === 2) toolCall.toolName = decodeUtf8(sub.value);
      else if (sub.num === 3) toolCall.argsJson = decodeUtf8(sub.value);
    }
    hasToolCall = true;
  }
  const emptyToolCall = !toolCall.callId && !toolCall.toolName && !toolCall.argsJson;
  return { createdAtMs: parseStepTimestampMs(bytes), toolCall: hasToolCall && !emptyToolCall ? toolCall : null };
}

// USER_INPUT payload protobufs are searched in place. Only the marker decision escapes this function.
export function payloadHasExplainMarker(bytes) {
  return decodeUtf8(asUint8Array(bytes)).includes(EXPLAIN_MARKER);
}

// Decodes `trajectory_metadata_blob.data` for workspace directory, creation timestamp, and cascade id.
//   .1 -> .1: workspace URI (e.g. "file:///Users/name/repo")
//   .2 -> google.protobuf.Timestamp (createdAt)
//   .6 -> cascade_id string
export function parseTrajectoryMeta(bytes) {
  let cwd = '';
  let createdMs = NaN;
  let cascadeId = '';
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) return { cwd, createdMs, cascadeId };
  for (const field of iterFields(bytes)) {
    if (field.wire !== 2) continue;
    if (field.num === 1 && !cwd) {
      for (const sub of iterFields(field.value)) {
        if (sub.num === 1 && sub.wire === 2) {
          cwd = uriToPath(decodeUtf8(sub.value));
          break;
        }
      }
    } else if (field.num === 2 && !plausible(createdMs)) {
      createdMs = parseTimestampMsg(field.value);
    } else if (field.num === 6 && !cascadeId) {
      cascadeId = decodeUtf8(field.value).trim();
    }
  }
  return { cwd, createdMs, cascadeId };
}

function parseTimestampMsg(bytes) {
  let seconds = 0;
  let nanos = 0;
  let hasSeconds = false;
  for (const field of iterFields(bytes)) {
    if (field.wire !== 0) return NaN;
    if (field.num === 1) {
      seconds = field.value;
      hasSeconds = true;
    } else if (field.num === 2) {
      nanos = field.value;
    } else {
      return NaN;
    }
  }
  if (!hasSeconds || seconds < 1_577_836_800 || seconds > 2_524_608_000) return NaN;
  return seconds * 1000 + Math.floor(nanos / 1e6);
}

function parseKv(bytes) {
  let key = '';
  let value = '';
  for (const field of iterFields(bytes)) {
    if (field.wire !== 2) continue;
    if (field.num === 1) key = decodeUtf8(field.value);
    else if (field.num === 2) value = decodeUtf8(field.value);
  }
  return { key, value };
}

// Minimal protobuf wire-format iterator (varint, 64-bit, length-delimited, 32-bit).
// Truncated or unknown wire types stop cleanly instead of throwing.
export function* iterFields(buf) {
  let i = 0;
  const n = buf.length;
  while (i < n) {
    const tagRes = readVarint(buf, i);
    if (!tagRes) return;
    i = tagRes.next;
    const num = Math.floor(tagRes.value / 8);
    const wire = tagRes.value % 8;
    if (num <= 0) return;
    if (wire === 0) {
      const valRes = readVarint(buf, i);
      if (!valRes) return;
      i = valRes.next;
      yield { num, wire, value: valRes.value };
    } else if (wire === 1) {
      if (i + 8 > n) return;
      yield { num, wire, value: buf.subarray(i, i + 8) };
      i += 8;
    } else if (wire === 2) {
      const lenRes = readVarint(buf, i);
      if (!lenRes || lenRes.value < 0 || i > n) return;
      i = lenRes.next;
      if (i + lenRes.value > n) return;
      yield { num, wire, value: buf.subarray(i, i + lenRes.value) };
      i += lenRes.value;
    } else if (wire === 5) {
      if (i + 4 > n) return;
      yield { num, wire, value: buf.subarray(i, i + 4) };
      i += 4;
    } else {
      return;
    }
  }
}

export function readVarint(buf, start) {
  let value = 0;
  let mul = 1;
  let i = start;
  const limit = Math.min(buf.length, start + 10);
  while (i < limit) {
    const b = buf[i++];
    value += (b & 0x7f) * mul;
    if ((b & 0x80) === 0) return { value, next: i };
    mul *= 128;
  }
  return null;
}

export function decodeUtf8(bytes) {
  return utf8.decode(bytes);
}

export function asUint8Array(value) {
  if (value instanceof Uint8Array) return value;
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  return new Uint8Array(0);
}

function uriToPath(uri) {
  const trimmed = String(uri ?? '').trim();
  if (!trimmed) return '';
  if (!trimmed.startsWith('file://')) return trimmed;
  let path = trimmed.slice('file://'.length);
  try {
    path = decodeURIComponent(path);
  } catch {}
  // Windows file URIs look like file:///C:/Users/...
  if (/^\/[A-Za-z]:\//.test(path)) path = path.slice(1);
  return path;
}

function plausible(ms) {
  const floor = Date.UTC(MIN_YEAR, 0, 1);
  const ceiling = Date.UTC(new Date().getUTCFullYear() + 2, 0, 1);
  return Number.isFinite(ms) && ms >= floor && ms < ceiling;
}

function toNonNegInt(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

const count = (value) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0);
