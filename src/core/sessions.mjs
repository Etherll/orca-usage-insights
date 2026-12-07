import { DEFAULT_CATALOG, estimateCostUsd } from './pricing.mjs';
import { providerLabel } from './provider-names.mjs';

const SESSION_PAGE_SIZE = 12;

// Codex's cached rows use the rollout filename stem; Orca names the same session by its UUID.
export function sessionIdFor(provider, id) {
  if (provider !== 'codex') return id;
  return /^(?:rollout-.+-)?([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})$/i.exec(id)?.[1].toLowerCase() ?? id;
}

export function sessionKey(provider, host, id) {
  return JSON.stringify([provider, host, sessionIdFor(provider, id)]);
}

// Sources must be the enabled, pre-merge tables. A copied Codex turn can appear under two session
// IDs; the global merge keeps just one of those rows, while both sessions can show that turn.
export function createSessionIndex() {
  let snapshot = [];
  let sessions = new Map();
  let recent = [];

  function update(tables) {
    if (snapshot.length === tables.length && snapshot.every(([table, version], i) => table === tables[i] && table.version === version)) return;
    snapshot = tables.map((table) => [table, table.version]);
    sessions = new Map();
    for (const table of tables) {
      const { provider, host, sessionId } = table;
      let previousProvider;
      let previousHost;
      let previousId;
      let session;
      let rows;
      for (let i = 0; i < table.length; i++) {
        const ms = table.ms[i];
        if (!Number.isFinite(ms)) continue;
        if (provider[i] !== previousProvider || host[i] !== previousHost || sessionId[i] !== previousId) {
          previousProvider = provider[i];
          previousHost = host[i];
          previousId = sessionId[i];
          const kind = table.nameAt('provider', i);
          const machine = table.nameAt('host', i) || 'local';
          const rawId = table.nameAt('sessionId', i);
          session = null;
          if (!rawId || !kind) continue;
          const key = sessionKey(kind, machine, rawId);
          session = sessions.get(key);
          if (!session) {
            const meta = { key, id: sessionIdFor(kind, rawId), provider: kind, host: machine, latestAt: -Infinity, project: '', model: '' };
            session = { meta, parts: [], catalog: null, totals: null };
            sessions.set(key, session);
          }
          rows = [];
          session.parts.push({ table, rows });
        }
        if (!session) continue;
        rows.push(i);
        if (ms > session.meta.latestAt) {
          session.meta.latestAt = ms;
          session.meta.project = table.nameAt('project', i) || '';
          session.meta.model = table.nameAt('model', i) || '';
        }
      }
    }
    recent = [...sessions.values()].map(({ meta }) => meta).sort((a, b) => b.latestAt - a.latestAt || a.key.localeCompare(b.key));
  }

  function summarize(key, catalog = DEFAULT_CATALOG) {
    const session = sessions.get(key);
    if (!session) return null;
    if (session.catalog !== catalog) {
      session.totals = totalsFor(session.parts, catalog);
      session.catalog = catalog;
    }
    return { ...session.meta, ...session.totals };
  }

  return { update, recent: () => recent, summarize };
}

export function searchSessionChoices(recent, annotations, query = '', offset = 0) {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const matches = [];
  let skipped = 0;
  const previousOffset = offset > 0 ? Math.max(0, offset - SESSION_PAGE_SIZE) : null;
  // Open agents in the active workspace come first; each group is sorted by last recorded usage.
  for (const open of [true, false]) {
    for (const meta of recent) {
      const label = annotations.get(meta.key);
      if (Boolean(label) !== open) continue;
      const title = label?.title || '';
      if (words.length) {
        const haystack = [title, meta.id, meta.project, meta.model, meta.host, meta.provider, providerLabel(meta.provider)].join(' ').toLowerCase();
        if (!words.every((word) => haystack.includes(word))) continue;
      }
      if (skipped < offset) {
        skipped++;
        continue;
      }
      if (matches.length === SESSION_PAGE_SIZE) return { choices: matches, previousOffset, nextOffset: offset + matches.length };
      matches.push({ ...meta, title, open });
    }
  }
  return { choices: matches, previousOffset, nextOffset: null };
}

function totalsFor(parts, catalog) {
  const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, costUsd: null, hasUnpriced: false };
  const unique = new Map();
  for (const { table, rows } of parts) {
    for (const i of rows) {
      const key = table.keys[i];
      if (key === undefined) {
        add(table, i);
        continue;
      }
      const previous = unique.get(key);
      if (!previous || table.ms[i] < previous.table.ms[previous.i]) unique.set(key, { table, i });
    }
  }
  for (const { table, i } of unique.values()) add(table, i);
  totals.total = totals.input + totals.output + totals.cacheRead + totals.cacheWrite;
  return totals;

  function add(table, i) {
    const record = table.recordAt(i);
    totals.input += record.input || 0;
    totals.output += record.output || 0;
    totals.cacheRead += record.cacheRead || 0;
    totals.cacheWrite += record.cacheWrite || 0;
    const cost = estimateCostUsd(record, catalog);
    if (cost === null) totals.hasUnpriced = true;
    else totals.costUsd = (totals.costUsd ?? 0) + cost;
  }
}
