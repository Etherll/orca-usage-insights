// Use case: usage records -> the Report the panel renders (contract in PLAN.md). Pure: no Node
// built-in or Orca imports. Days, hours and 15-minute slots bucket in local time. Records with a bad
// timestamp or a day after `now` belong to no window, so they are skipped. Each record is visited
// twice, once to normalize and once to aggregate.
import { ratesFor } from './catalog.mjs';
import { DEFAULT_CATALOG, tableCosts } from './pricing.mjs';
import { dayKey, selectRecords } from './filters.mjs';
import { normalizeQuery } from './query.mjs';

const CALENDAR_DAYS = 182;
const TOP_PROJECTS = 8;
const TOP_SESSIONS = 10;

// The query is { range, startDate?, endDate?, models?, includeCache? } (query.mjs). Without cache tokens,
// every total, share and chart counts input and output only; the cache fields still report what was used.
export function buildReport(records, { now = new Date(), providers, hosts, scope, catalog = DEFAULT_CATALOG, ...query } = {}) {
  const { range, startDate, endDate, models: selectedModels, includeCache } = normalizeQuery(query, now);
  const selected = selectRecords(records, { range, startDate, endDate, models: selectedModels, now, providers, hosts, scope });
  const { table, rows, days, slots, quarters, count, hostNames, today, startDay, endDay, allProviders, allHosts, allModels, rowProviders } = selected;
  const add = (b, input, output, cacheRead, cacheWrite, cost) => addTokens(b, input, output, cacheRead, cacheWrite, cost, includeCache);
  const { costs, entries } = tableCosts(table, catalog);
  const { names } = table;
  const nameOf = (id) => (id < 0 ? undefined : names[id]);

  // Pass 2: perDay covers every day (streak, calendar). The rest only count in-range records.
  const perDay = new Map();
  const perProviderDay = new Map(); // provider id -> day -> bucket, in-range records only
  const totals = { ...blank(), savingsUsd: 0 };
  const sessionsByProvider = new Map();
  const sessionsByModel = new Map();
  const sessionsByHost = new Map();
  const tokensByModel = new Map();
  const punchCard = new Array(168).fill(0);
  // Local wall-clock time of day, every day in range summed together; all-zero buckets keep costUsd 0.
  const byQuarterHour = Array.from({ length: 96 }, (_, q) => ({ ...blank(), minute: q * 15, label: quarterHourLabel(q) }));
  const models = new Map();
  const projects = new Map();
  const sessionBuckets = new Map(); // provider * sessionStride + sessionId + 1 -> session ranking bucket
  const providerBuckets = new Map();
  const hostBuckets = new Map();
  const unpricedByModel = new Map(); // model id -> { model, turns, tokens }, in-range records only
  const dayModels = new Map(); // day -> model id * (names + 1) + provider id + 1 -> bucket with its sessions
  const sessionStride = names.length + 1;
  const { provider: providerCol, model: modelCol, project: projectCol, sessionId: sessionCol, host: hostCol } = table;
  const { input: inputCol, output: outputCol, cacheRead: readCol, cacheWrite: writeCol } = table;
  for (let k = 0; k < count; k++) {
    const i = rows[k];
    const day = days[k];
    const usd = costs[i];
    const cost = Number.isNaN(usd) ? null : usd;
    const input = inputCol[i];
    const output = outputCol[i];
    const cacheRead = readCol[i];
    const cacheWrite = writeCol[i];
    add(bucket(perDay, day), input, output, cacheRead, cacheWrite, cost);
    if (day < startDay || day > endDay) continue;
    const tokens = input + output + (includeCache ? cacheRead + cacheWrite : 0);
    const provider = providerCol[i];
    const model = modelCol[i];
    const sessionId = sessionCol[i];
    const host = hostNames[hostCol[i] + 1];
    add(totals, input, output, cacheRead, cacheWrite, cost);
    if (cost === null) {
      const unpriced = getOrSet(unpricedByModel, model, () => ({ model: nameOf(model), turns: 0, tokens: 0 }));
      unpriced.turns += 1;
      unpriced.tokens += tokens;
    }
    // Saved against full input price at the rates the request paid (its long-prompt tier, if any).
    const entry = entries[model + 1];
    const price = entry && cacheRead > 0 ? ratesFor(entry, input, cacheRead, cacheWrite) : null;
    totals.savingsUsd += price ? (cacheRead * (price.input - price.cacheRead)) / 1e6 : 0;
    getOrSet(sessionsByProvider, provider, newSet).add(sessionId);
    getOrSet(getOrSet(sessionsByModel, model, newMap), provider, newSet).add(sessionId);
    getOrSet(getOrSet(sessionsByHost, host, newMap), provider, newSet).add(sessionId);
    const tokensByProvider = getOrSet(tokensByModel, model, newMap);
    const providerName = nameOf(provider);
    tokensByProvider.set(providerName, (tokensByProvider.get(providerName) ?? 0) + tokens);
    punchCard[slots[k]] += tokens;
    add(byQuarterHour[quarters[k]], input, output, cacheRead, cacheWrite, cost);
    add(bucket(models, model), input, output, cacheRead, cacheWrite, cost);
    add(bucket(projects, projectCol[i]), input, output, cacheRead, cacheWrite, cost);
    add(bucket(providerBuckets, provider), input, output, cacheRead, cacheWrite, cost);
    add(bucket(hostBuckets, host), input, output, cacheRead, cacheWrite, cost);
    add(bucket(getOrSet(perProviderDay, provider, newMap), day), input, output, cacheRead, cacheWrite, cost);
    const detail = getOrSet(getOrSet(dayModels, day, newMap), model * sessionStride + provider + 1, () => ({ ...blank(), day, model, provider, sessions: new Set() }));
    add(detail, input, output, cacheRead, cacheWrite, cost);
    detail.sessions.add(provider * sessionStride + sessionId + 1);
    const session = getOrSet(sessionBuckets, provider * sessionStride + sessionId + 1, () => ({
      ...blank(), provider, firstDay: day, projects: new Map(), models: new Map(),
    }));
    add(session, input, output, cacheRead, cacheWrite, cost);
    if (day < session.firstDay) session.firstDay = day;
    const fullTokens = input + output + cacheRead + cacheWrite;
    const sessionProject = getOrSet(session.projects, projectCol[i], newSessionPart);
    sessionProject.turns += 1;
    sessionProject.fullTokens += fullTokens;
    if (cost !== null) {
      sessionProject.pricedTurns += 1;
      sessionProject.costUsd += cost;
    }
    const sessionModel = getOrSet(session.models, model, newSessionPart);
    sessionModel.turns += 1;
    sessionModel.fullTokens += fullTokens;
    if (cost !== null) {
      sessionModel.pricedTurns += 1;
      sessionModel.costUsd += cost;
    }
  }
  const providerIds = new Map([...providerBuckets.keys(), ...perProviderDay.keys()].map((id) => [nameOf(id), id]));

  const dayOf = (day) => perDay.get(day) ?? blank();
  const share = (value) => (totals.total > 0 ? value / totals.total : 0);

  const daily = [];
  for (let day = startDay; day <= endDay; day++) {
    const b = dayOf(day);
    daily.push({ day: dayKey(day), input: b.input, output: b.output, cacheRead: b.cacheRead, cacheWrite: b.cacheWrite, total: b.total, costUsd: b.costUsd, hasUnpriced: b.unpricedTurns > 0 });
  }

  let peakDay = null;
  for (const d of daily) {
    if (d.total > 0 && (!peakDay || d.total > peakDay.total)) peakDay = { day: d.day, total: d.total };
  }

  const calendar = [];
  for (let day = today - CALENDAR_DAYS + 1; day <= today; day++) {
    calendar.push({ day: dayKey(day), total: dayOf(day).total });
  }

  // Streak runs over every day with usage. The current run must reach today, or yesterday
  // while today has no usage yet.
  const active = [...perDay].filter(([, b]) => b.total > 0).map(([day]) => day).sort((a, b) => a - b);
  let longest = 0;
  let run = 0;
  let prev = NaN;
  for (const day of active) {
    run = day === prev + 1 ? run + 1 : 1;
    longest = Math.max(longest, run);
    prev = day;
  }
  const current = prev >= today - 1 ? run : 0;

  const todayBucket = dayOf(today);
  const reads = totals.input + totals.cacheRead;
  const byTotal = (a, b) => b.total - a.total;

  // One series per provider present after the filter, zero-filled over the same days as `daily`.
  // Providers are sorted first, so the stable sort keeps alphabetical order among equal totals.
  const seriesByProvider = [...rowProviders]
    .sort()
    .map((provider) => {
      const byDay = perProviderDay.get(providerIds.get(provider)) ?? new Map();
      const series = [];
      let total = 0;
      for (let day = startDay; day <= endDay; day++) {
        const b = byDay.get(day) ?? blank();
        series.push({ day: dayKey(day), total: b.total, costUsd: b.costUsd });
        total += b.total;
      }
      return { entry: { provider, daily: series }, total };
    })
    .sort((a, b) => b.total - a.total)
    .map(({ entry }) => entry);

  return {
    generatedAt: now.toISOString(),
    range,
    startDate: dayKey(startDay),
    endDate: dayKey(endDay),
    includeCache,
    models: [...allModels].sort(),
    providers: [...allProviders].sort(),
    hosts: sortHosts(allHosts),
    scoped: Boolean(scope),
    prices: { version: catalog.version, asOf: newestAsOf(catalog) },
    totals: {
      input: totals.input,
      output: totals.output,
      cacheRead: totals.cacheRead,
      cacheWrite: totals.cacheWrite,
      total: totals.total,
      costUsd: totals.costUsd,
      cacheSavingsUsd: totals.savingsUsd,
      hasUnpriced: totals.unpricedTurns > 0,
      unpricedModels: [...unpricedByModel.values()].sort(
        (a, b) => b.tokens - a.tokens || (String(a.model) < String(b.model) ? -1 : String(a.model) > String(b.model) ? 1 : 0),
      ),
      sessions: countSessions(sessionsByProvider),
      turns: totals.pricedTurns + totals.unpricedTurns,
      cacheReuseRate: reads > 0 ? totals.cacheRead / reads : 0,
      // Stricter: cache writes are input that missed the cache, so they count in the denominator.
      cacheHitRate: reads + totals.cacheWrite > 0 ? totals.cacheRead / (reads + totals.cacheWrite) : 0,
    },
    today: { ...tokenFields(todayBucket), costUsd: costOf(todayBucket) },
    daily,
    seriesByProvider,
    calendar,
    punchCard,
    byQuarterHour: byQuarterHour.map((b) => ({ minute: b.minute, label: b.label, ...tokenFields(b), costUsd: b.costUsd, hasUnpriced: b.unpricedTurns > 0 })),
    // Date x model rows, newest day first, then provider and model.
    byDayModel: [...dayModels]
      .flatMap(([, byModel]) => [...byModel.values()])
      .map((b) => ({
        day: dayKey(b.day),
        provider: nameOf(b.provider),
        model: nameOf(b.model),
        ...tokenFields(b),
        costUsd: costOf(b),
        sessions: b.sessions.size,
        turns: b.pricedTurns + b.unpricedTurns,
      }))
      .sort((a, b) => compareText(b.day, a.day) || compareText(a.provider, b.provider) || compareText(a.model, b.model)),
    byModel: [...models]
      .map(([model, b]) => ({
        model: nameOf(model),
        ...tokenFields(b),
        costUsd: costOf(b),
        share: share(b.total),
        provider: topProvider(tokensByModel.get(model)),
        sessions: countSessions(sessionsByModel.get(model)),
      }))
      .sort(byTotal),
    byProject: [...projects]
      .map(([project, b]) => ({ project: nameOf(project), ...tokenFields(b), share: share(b.total) }))
      .sort(byTotal)
      .slice(0, TOP_PROJECTS),
    // The costliest sessions in range. Cache tokens change only the token totals; costs and order do not.
    topSessions: [...sessionBuckets.values()]
      .map((session) => sessionRow(session, nameOf))
      .sort(compareSessions)
      .slice(0, TOP_SESSIONS),
    byProvider: [...providerBuckets]
      .map(([provider, b]) => ({
        provider: nameOf(provider),
        ...tokenFields(b),
        costUsd: costOf(b),
        share: share(b.total),
        sessions: sessionsByProvider.get(provider).size,
        turns: b.pricedTurns + b.unpricedTurns,
      }))
      .sort(byTotal),
    byHost: [...hostBuckets]
      .map(([host, b]) => ({
        host,
        ...tokenFields(b),
        costUsd: costOf(b),
        share: share(b.total),
        sessions: countSessions(sessionsByHost.get(host)),
        turns: b.pricedTurns + b.unpricedTurns,
      }))
      .sort(byTotal),
    streak: { current, longest },
    peakDay,
  };
}

// 'local' first, the other hosts sorted. The stable second sort keeps the sorted order of the rest.
function sortHosts(hosts) {
  return [...hosts].sort().sort((a, b) => (b === 'local') - (a === 'local'));
}

const newSet = () => new Set();
const newMap = () => new Map();

function countSessions(byProvider) {
  let n = 0;
  for (const ids of byProvider.values()) n += ids.size;
  return n;
}

function blank() {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, costUsd: 0, pricedTurns: 0, unpricedTurns: 0 };
}

const newSessionPart = () => ({ turns: 0, fullTokens: 0, pricedTurns: 0, costUsd: 0 });

function sessionRow(session, nameOf) {
  const models = [...session.models].map(([id, part]) => ({ id, ...part }));
  models.sort((a, b) => compareSessionPart(a, b, nameOf));
  const projects = [...session.projects].map(([id, part]) => ({ id, ...part }));
  projects.sort((a, b) => compareSessionPart(a, b, nameOf));
  const model = models[0];
  const project = projects[0];
  return {
    day: dayKey(session.firstDay),
    project: project ? nameOf(project.id) : undefined,
    provider: nameOf(session.provider),
    model: model ? nameOf(model.id) : undefined,
    extraModels: Math.max(0, models.length - 1),
    ...tokenFields(session),
    costUsd: costOf(session),
    hasUnpriced: session.unpricedTurns > 0,
    turns: session.pricedTurns + session.unpricedTurns,
  };
}

// Costliest part first (priced parts before unpriced), ties by fixed full token count, turns and name.
// fullTokens includes cache tokens on both sides, so the cache-token toggle never changes this choice.
function compareSessionPart(a, b, nameOf) {
  const aPriced = a.pricedTurns > 0;
  const bPriced = b.pricedTurns > 0;
  if (aPriced !== bPriced) return aPriced ? -1 : 1;
  if (aPriced && b.costUsd !== a.costUsd) return b.costUsd - a.costUsd;
  return b.fullTokens - a.fullTokens || b.turns - a.turns || compareText(nameOf(a.id), nameOf(b.id));
}

// Priced sessions first, costliest first. Unpriced sessions follow, ordered by full tokens, turns and day.
// Cache tokens do not decide order, so switching them off changes only the token column.
function compareSessions(a, b) {
  const aPriced = a.costUsd !== null;
  const bPriced = b.costUsd !== null;
  if (aPriced !== bPriced) return aPriced ? -1 : 1;
  if (aPriced && b.costUsd !== a.costUsd) return b.costUsd - a.costUsd;
  const aFull = a.input + a.output + a.cacheRead + a.cacheWrite;
  const bFull = b.input + b.output + b.cacheRead + b.cacheWrite;
  return bFull - aFull || b.turns - a.turns || compareText(b.day, a.day) || compareText(a.provider, b.provider) || compareText(a.project, b.project) || compareText(a.model, b.model);
}

function bucket(map, key) {
  return getOrSet(map, key, blank);
}

function getOrSet(map, key, make) {
  let value = map.get(key);
  if (value === undefined) map.set(key, (value = make()));
  return value;
}

function addTokens(b, input, output, cacheRead, cacheWrite, cost, includeCache) {
  b.input += input;
  b.output += output;
  b.cacheRead += cacheRead;
  b.cacheWrite += cacheWrite;
  b.total += input + output + (includeCache ? cacheRead + cacheWrite : 0);
  if (cost === null) {
    b.unpricedTurns += 1;
  } else {
    b.pricedTurns += 1;
    b.costUsd += cost;
  }
}

function tokenFields(b) {
  return { input: b.input, output: b.output, cacheRead: b.cacheRead, cacheWrite: b.cacheWrite, total: b.total };
}

// Local slot start as zero-padded 24h time: slot 0 is '00:00', slot 95 is '23:45'.
function quarterHourLabel(q) {
  const hour = Math.floor(q / 4);
  const minute = (q % 4) * 15;
  return `${hour < 10 ? '0' : ''}${hour}:${minute < 10 ? '0' : ''}${minute}`;
}

function compareText(a, b) {
  const x = String(a ?? '');
  const y = String(b ?? '');
  return x < y ? -1 : x > y ? 1 : 0;
}

// null when every record in the bucket is unpriced; otherwise the sum of the priced records.
function costOf(b) {
  return b.pricedTurns > 0 ? b.costUsd : null;
}

export function newestAsOf(catalog) {
  let newest = null;
  for (const entry of catalog.entries.values()) {
    if (entry.asOf && (newest === null || entry.asOf > newest)) newest = entry.asOf;
  }
  return newest;
}

// The provider with the most tokens for a model; ties go to the name sorted first.
function topProvider(tokensByProvider) {
  let best = null;
  for (const [provider, tokens] of tokensByProvider) {
    const top = best === null ? -Infinity : tokensByProvider.get(best);
    if (tokens > top || (tokens === top && provider < best)) best = provider;
  }
  return best;
}
