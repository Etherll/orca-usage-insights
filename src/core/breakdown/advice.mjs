// Concrete suggestions for spending less, based only on the Breakdown view's buckets and findings.
// Pure: no Node built-ins, no network, and no transcript text.

const MIN_SHARE = 0.05;
const MAX_SUGGESTIONS = 4;

const BUCKET_ADVICE = {
  startup: {
    title: 'Session start loads every time',
    actions: [
      'Disable unused MCP servers, plugins and skills.',
      'Shorten CLAUDE.md / AGENTS.md files loaded at the start of every session.',
    ],
  },
  tools: {
    title: 'Tool results stay in context',
    actions: [
      'Filter command output before it enters context.',
      'Read file ranges instead of whole files.',
    ],
  },
  rebuilds: {
    title: 'Cache rebuilds rewrite context',
    actions: [
      'Start a new session after a long break.',
      'Start a new session when switching models or after compaction.',
    ],
  },
  replies: {
    title: 'Earlier replies are re-read',
    actions: [
      'Ask for shorter replies and keep long plans in files.',
      'Start a new session for a new task so old replies stop being re-read.',
    ],
  },
  output: {
    title: 'Output is paid per token',
    actions: [
      'Ask for concise answers and small focused edits.',
      'Use a lower reasoning or verbosity setting for routine work.',
    ],
  },
};

const FINDING_ADVICE = {
  'large-results': {
    title: 'Large tool results stay in context',
    actions: [
      'Filter command output before it enters context.',
      'Redirect long output to a file and read only the parts you need.',
    ],
  },
  'repeat-reads': {
    title: 'Repeated file reads add up',
    actions: [
      'Read each file once and keep the relevant lines in context.',
      'When you need it again, read only the changed range.',
    ],
  },
  'cache-expired': {
    title: 'Cache expires after a break',
    actions: [
      'Start a new session after a long break.',
      'Note where you left off so a new session can continue.',
    ],
  },
};

// Each suggestion reports what was spent on that item, never a predicted saving.
export function spendingAdvice(view) {
  const analysed = positive(view?.totals?.analysedUsd);
  if (!analysed) return [];

  const candidates = [];
  let order = 0;
  const add = (key, entry, usd, est) => {
    if (!(usd > 0)) return;
    const share = usd / analysed;
    if (!(share >= MIN_SHARE)) return;
    candidates.push({
      key,
      title: entry.title,
      usd,
      share,
      est: est === true,
      actions: [...entry.actions],
      order: order++,
    });
  };

  const buckets = new Map();
  for (const b of Array.isArray(view?.buckets) ? view.buckets : []) {
    if (b && typeof b.key === 'string' && BUCKET_ADVICE[b.key] && !buckets.has(b.key)) buckets.set(b.key, b);
  }
  for (const [key, entry] of Object.entries(BUCKET_ADVICE)) {
    const b = buckets.get(key);
    if (b) add(key, entry, positive(b.usd), b.est === true);
  }

  const byKind = new Map();
  for (const f of Array.isArray(view?.findings) ? view.findings : []) {
    if (!f || !FINDING_ADVICE[f.kind]) continue;
    const group = byKind.get(f.kind) ?? { usd: 0, est: false };
    group.usd += positive(f.usd);
    group.est = group.est || f.est === true;
    byKind.set(f.kind, group);
  }
  for (const kind of ['large-results', 'repeat-reads', 'cache-expired']) {
    // Each finding is part of a bucket's spend; when that bucket is listed, don't count the money twice.
    const parent = kind === 'cache-expired' ? 'rebuilds' : 'tools';
    if (candidates.some((c) => c.key === parent)) continue;
    const group = byKind.get(kind);
    if (group) add(kind, FINDING_ADVICE[kind], group.usd, group.est);
  }

  return candidates
    .sort((a, b) => b.usd - a.usd || a.order - b.order)
    .slice(0, MAX_SUGGESTIONS)
    .map(({ order: _order, ...suggestion }) => suggestion);
}

function positive(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}
