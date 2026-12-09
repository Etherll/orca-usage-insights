import fs from 'node:fs/promises';
import { createClaudeEvents } from '../core/breakdown/claude-events.mjs';
import { createCodexEvents } from '../core/breakdown/codex-events.mjs';
import { createFold } from '../core/breakdown/fold.mjs';
import { parseJson } from '../core/records.mjs';
import { createContextTimeline } from '../core/session-context.mjs';
import { readTranscript } from './transcript-files.mjs';

const MARKERS = {
  codex: ['"session_meta"', '"turn_context"', '"task_started"', '"turn_started"', '"token_count"', '"response_item"', '"compacted"'],
  claude: ['"user"', '"assistant"', '"attachment"', '"compact_boundary"'],
};

export async function readTranscriptContext(path, provider, id) {
  const timeline = createContextTimeline();
  const fold = createFold({ harness: provider }, null, { contextOnly: true });
  const isCodex = provider === 'codex';
  const adapter = isCodex ? createCodexEvents({ sessionId: id }) : createClaudeEvents({ sessionId: id });
  const markers = MARKERS[provider].map((value) => Buffer.from(value));
  let turnId;
  let windowSize;
  const result = await readTranscript({
    fs,
    file: { path, compressed: /\.zst$/i.test(path) },
    markers,
    open: () => ({
      push(text) {
        for (const line of text.split('\n')) {
          const row = parseJson(line);
          if (!row) continue;
          if (isCodex) {
            const event = row.payload;
            const start = row.type === 'event_msg' && ['task_started', 'turn_started'].includes(event?.type);
            if ((start || row.type === 'turn_context') && event?.turn_id && event.turn_id !== turnId) {
              turnId = event.turn_id;
              windowSize = null;
              timeline.start(turnId);
            }
            if (start) windowSize = event.model_context_window ?? windowSize;
          } else {
            if ((row.sessionId && row.sessionId !== id) || row.isSidechain) continue;
            if (isClaudePrompt(row)) timeline.start(row.uuid || Symbol());
          }
          for (const event of adapter.push(line, 0, null, row)) {
            if (event.t === 'reset') timeline.compact();
            if (event.t === 'request') {
              const { input, cacheRead, cacheWrite } = event.usage;
              // Codex's input_tokens is the full prompt, including cached tokens.
              const tokens = isCodex ? row.payload.info.last_token_usage.input_tokens : input + cacheRead + cacheWrite;
              const limit = isCodex ? row.payload.info.model_context_window ?? windowSize : null;
              if (!timeline.request(Date.parse(event.ts), tokens, limit)) continue;
              if (isCodex) {
                const cached = Math.min(cacheRead, tokens);
                event.usage = { ...event.usage, input: tokens - cached, cacheRead: cached, cacheWrite: 0 };
              }
            }
            fold.add(event);
          }
        }
      },
    }),
  });
  return result.status === 'read' && !result.error ? timeline.result(fold.contextComposition()) : null;
}

function isClaudePrompt(row) {
  if (row.type !== 'user' || row.isMeta || row.isCompactSummary || row.isVisibleInTranscriptOnly) return false;
  const content = row.message?.content;
  return typeof content === 'string' ? Boolean(content.trim()) : Array.isArray(content)
    && content.some((block) => block?.type === 'text' || block?.type === 'image' || block?.type === 'document')
    && !content.some((block) => block?.type === 'tool_result');
}

export function readOpenCodeContext(db, id) {
  const tables = new Set(db.prepare("SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'table'").all().map(({ name }) => name));
  const v2 = tables.has('session_message') && tables.has('session_v2');
  if (!v2 && !tables.has('message')) return null;
  const source = v2 ? 'session_message AS m JOIN session_v2 AS s ON s.id = m.session_id' : 'message AS m';
  const role = v2 ? 'm.type' : "json_extract(m.data, '$.role')";
  const fork = v2 ? 'AND (s.fork_session_id IS NULL OR m.time_created >= s.time_created)' : '';
  const columns = v2 ? db.prepare("SELECT name FROM pragma_table_info('session_message')").all() : [];
  const order = columns.some(({ name }) => name === 'seq') ? 'm.seq, m.id' : 'm.time_created, m.id';
  // Legacy OpenCode represents its compaction trigger and automatic continuation as user messages.
  const generatedPrompt = !v2 && tables.has('part') ? `EXISTS (
      SELECT 1 FROM part AS p WHERE p.message_id = m.id AND p.session_id = m.session_id
      AND (json_extract(p.data, '$.type') = 'compaction' OR json_extract(p.data, '$.metadata.compaction_continue') = 1)
    )` : '0';
  const rows = db.prepare(`
    SELECT m.id, m.time_created AS at, ${role} AS role,
           CASE WHEN ${role} = 'user' THEN ${generatedPrompt} ELSE 0 END AS generated,
           json_extract(m.data, '$.status') AS status,
           json_extract(m.data, '$.summary') = 1 AS summary,
           json_extract(m.data, '$.time.completed') AS completed,
           json_extract(m.data, '$.error') IS NOT NULL AS failed,
           json_extract(m.data, '$.tokens.input') AS input,
           json_extract(m.data, '$.tokens.cache.read') AS cacheRead,
           json_extract(m.data, '$.tokens.cache.write') AS cacheWrite
    FROM ${source} WHERE m.session_id = ? ${fork}
    AND ${role} IN ('user', 'assistant', 'compaction')
    ORDER BY ${order}
  `).iterate(id);
  const timeline = createContextTimeline();
  for (const row of rows) {
    if (row.role === 'user' && !row.generated) timeline.start(row.id);
    else if (row.role === 'compaction' && row.status === 'completed') timeline.compact();
    else if (row.role === 'assistant' && !row.failed) {
      if (!v2 && row.summary && row.completed) timeline.compact();
      else if ((v2 || !row.summary) && row.input !== null) {
        timeline.request(row.at, (row.input ?? 0) + (row.cacheRead ?? 0) + (row.cacheWrite ?? 0));
      }
    }
  }
  return timeline.result();
}
