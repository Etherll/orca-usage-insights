// Use case: usage records -> the Report the panel renders (contract in PLAN.md). Pure: no Node
// built-in or Orca imports. Days and hours bucket in local time. Records with a bad timestamp or
// a day after `now` belong to no window, so they are skipped. Role evidence is resolved across sessions
// before aggregating the filtered rows.
import { ratesFor } from './catalog.mjs';
import { ROLE_REASONS, resolveRoles } from './roles.mjs';
import { DEFAULT_CATALOG, tableCosts } from './pricing.mjs';
import { dayKey, selectRecords } from './filters.mjs';
import { localDay, normalizeQuery } from './query.mjs';

const CALENDAR_DAYS = 182;
const TOP_PROJECTS = 8;

// The query is { range, startDate?, endDate?, models?, includeCache? } (query.mjs). Without cache tokens,
// every total, share and chart counts input and output only; the cache fields still report what was used.
export function buildReport(records, { now = new Date(), providers, hosts, scope, catalog = DEFAULT_CATALOG, ...query } = {}) {
  const { range, startDate, endDate, models: selectedModels, includeCache } = normalizeQuery(query, now);
  const selected = selectRecords(records, { range, startDate, endDate, models: selectedModels, now, providers, hosts, scope });
  const { table, rows, days, slots, count, hostNames, today, startDay, endDay, allProviders, allHosts, allModels, rowProviders } = selected;
  const add = (b, input, output, cacheRead, cacheWrite, cost) => addTokens(b, input, output, cacheRead, cacheWrite, cost, includeCache);
  const { costs, entries } = tableCosts(table, catalog);
  const { names } = table;
  const nameOf = (id) => (id < 0 ? undefined : names[id]);
  // 'all' has no earlier period. Orca lists only the worktrees that still exist, so under a scope the
  // earlier period would be missing the removed ones and every comparison would read as a rise.
  const earlier = range === 'all' || scope ? null : earlierPeriod(table, { startDay, endDay, today, now });

  // Pass 2: perDay covers every day (streak, calendar). The rest only count in-range records.
  const roleOf = resolveRoles(table, hostNames);
  const roles = Object.fromEntries(Object.values(ROLE_REASONS).flat().map((reason) => [reason, blank()]));
  const perDay = new Map();
  const perProviderDay = new Map(); // provider id -> day -> bucket, in-range records only
  const totals = { ...blank(), savingsUsd: 0 };
  const sessionsByProvider = new Map();
  const sessionsByModel = new Map();
  const sessionsByHost = new Map();
  const tokensByModel = new Map();
  const punchCard = new Array(168).fill(0);
  const models = new Map();
  const projects = new Map();
  const providerBuckets = new Map();
  const hostBuckets = new Map();
  const unpricedByModel = new Map(); // model id -> { model, turns, tokens }, in-range records only
  const dayModels = new Map(); // day -> model id * (names + 1) + provider id + 1 -> bucket with its sessions
  const sessionStride = names.length + 1;
  const { provider: providerCol, model: modelCol, project: projectCol, sessionId: sessionCol, host: hostCol } = table;
  const { input: inputCol, output: outputCol, cacheRead: readCol, cacheWrite: writeCol } = table;
  // Adjacent turns often share all their groupings. Resolve the buckets and register the
  // session once per run, but still price and sum each turn in its original order.
  let group;
  let dayBucket;
  let bucketDay;
  for (let k = 0; k < count; k++) {
    const i = rows[k];
    const day = days[k];
    const usd = costs[i];
    const cost = Number.isNaN(usd) ? null : usd;
    const input = inputCol[i];
    const output = outputCol[i];
    const cacheRead = readCol[i];
    const cacheWrite = writeCol[i];
    if (day !== bucketDay) {
      dayBucket = bucket(perDay, day);
      bucketDay = day;
    }
    add(dayBucket, input, output, cacheRead, cacheWrite, cost);
    const side = earlier?.sideOf(i, day);
    if (side) add(side, input, output, cacheRead, cacheWrite, cost);
    if (day < startDay || day > endDay) continue;
    const tokens = input + output + (includeCache ? cacheRead + cacheWrite : 0);
    const provider = providerCol[i];
    const model = modelCol[i];
    const sessionId = sessionCol[i];
    const project = projectCol[i];
    const hostId = hostCol[i];
    const mark = table.role[i];
    if (
      !group || day !== group.day || sessionId !== group.sessionId || model !== group.model ||
      provider !== group.provider || hostId !== group.hostId || project !== group.project || mark !== group.mark
    ) {
      const host = hostNames[hostId + 1];
      getOrSet(sessionsByProvider, provider, newSet).add(sessionId);
      getOrSet(getOrSet(sessionsByModel, model, newMap), provider, newSet).add(sessionId);
      getOrSet(getOrSet(sessionsByHost, host, newMap), provider, newSet).add(sessionId);
      const tokensByProvider = getOrSet(tokensByModel, model, newMap);
      const dayRows = getOrSet(dayModels, day, newMap);
      const detail = getOrSet(dayRows, model * sessionStride + provider + 1, () => ({ ...blank(), day, model, provider, sessions: new Set() }));
      detail.sessions.add(provider * sessionStride + sessionId + 1);
      group = {
        day, sessionId, model, provider, hostId, project, mark, detail,
        providerTokens: getOrSet(tokensByProvider, nameOf(provider), () => ({ total: 0 })),
        byRole: roles[roleOf(i)],
        byModel: bucket(models, model),
        byProject: bucket(projects, project),
        byProvider: bucket(providerBuckets, provider),
        byHost: bucket(hostBuckets, host),
        byProviderDay: bucket(getOrSet(perProviderDay, provider, newMap), day),
      };
    }
    add(totals, input, output, cacheRead, cacheWrite, cost);
    add(group.byRole, input, output, cacheRead, cacheWrite, cost);
    if (cost === null) {
      const unpriced = getOrSet(unpricedByModel, model, () => ({ model: nameOf(model), turns: 0, tokens: 0 }));
      unpriced.turns += 1;
      unpriced.tokens += tokens;
    }
    // Saved against full input price at the rates the request paid (its long-prompt tier, if any).
    const entry = entries[model + 1];
    const price = entry && cacheRead > 0 ? ratesFor(entry, input, cacheRead, cacheWrite) : null;
    totals.savingsUsd += price ? (cacheRead * (price.input - price.cacheRead)) / 1e6 : 0;
    group.providerTokens.total += tokens;
    punchCard[slots[k]] += tokens;
    add(group.byModel, input, output, cacheRead, cacheWrite, cost);
    add(group.byProject, input, output, cacheRead, cacheWrite, cost);
    add(group.byProvider, input, output, cacheRead, cacheWrite, cost);
    add(group.byHost, input, output, cacheRead, cacheWrite, cost);
    add(group.byProviderDay, input, output, cacheRead, cacheWrite, cost);
    add(group.detail, input, output, cacheRead, cacheWrite, cost);
  }
  const providerIds = new Map([...providerBuckets.keys(), ...perProviderDay.keys()].map((id) => [nameOf(id), id]));

  const dayOf = (day) => perDay.get(day) ?? blank();
  const share = (value) => (totals.total > 0 ? value / totals.total : 0);

  const daily = [];
  for (let day = startDay; day <= endDay; day++) {
    const b = dayOf(day);
    daily.push({ day: dayKey(day), input: b.input, output: b.output, cacheRead: b.cacheRead, cacheWrite: b.cacheWrite, total: b.total, costUsd: b.costUsd });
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
    comparison: earlier ? earlier.result({ nameOf, hostNames }) : null,
    daily,
    seriesByProvider,
    calendar,
    punchCard,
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
    byRole: roleSplit(roles),
    streak: { current, longest },
    peakDay,
  };
}

// The range against the equally long period just before it. When the range runs to today, the earlier
// period stops at the same local clock time on its last day, so a part day is never set against a full one.
// A source (provider and machine) counts only when its history reaches the start of the earlier period:
// Claude Code deletes old transcripts, and a history that starts halfway would read as a rise. A source
// left out is left out of both sides and listed in `omitted`. `comparable` is false when that leaves less
// than half of the range's tokens, because the change would describe the smaller part of the total shown.
function earlierPeriod(table, { startDay, endDay, today, now }) {
  const length = endDay - startDay + 1;
  const from = startDay - length;
  const to = startDay - 1;
  const until = endDay === today ? shiftDays(now, -length).getTime() : Infinity;
  const { provider, host, ms } = table;
  const stride = table.names.length + 1;
  const sources = new Map(); // provider id and host id -> its first record and its two sides
  let lastKey = -1;
  let source;
  const sourceOf = (i) => {
    const key = (provider[i] + 1) * stride + host[i] + 1;
    if (key !== lastKey) {
      source = getOrSet(sources, key, () => ({ provider: provider[i], host: host[i], first: Infinity, current: blank(), previous: blank() }));
      lastKey = key;
    }
    return source;
  };
  // Every record counts here, whatever the filters: a model first used this week is not a short history.
  for (let i = 0; i < table.length; i++) {
    const s = sourceOf(i);
    if (ms[i] < s.first) s.first = ms[i];
  }
  return {
    // The bucket a record belongs to, or null outside both periods.
    sideOf(i, day) {
      if (day >= startDay && day <= endDay) return sourceOf(i).current;
      return day >= from && day <= to && ms[i] <= until ? sourceOf(i).previous : null;
    },
    result({ nameOf, hostNames }) {
      const used = [...sources.values()].filter((s) => turnsOf(s.current) + turnsOf(s.previous) > 0);
      const reaches = (s) => localDay(new Date(s.first)) <= from;
      const compared = used.filter(reaches);
      const tokensNow = (list) => list.reduce((n, s) => n + s.current.total, 0);
      const sum = (side) => {
        const b = compared.reduce((acc, s) => mergeBucket(acc, s[side]), blank());
        return { total: b.total, costUsd: costOf(b), turns: turnsOf(b), hasUnpriced: b.unpricedTurns > 0 };
      };
      return {
        startDate: dayKey(from),
        endDate: dayKey(to),
        days: length,
        until: until === Infinity ? null : new Date(until).toISOString(),
        comparable: compared.length > 0 && tokensNow(compared) * 2 >= tokensNow(used),
        current: sum('current'),
        previous: sum('previous'),
        omitted: used
          .filter((s) => !reaches(s))
          .map((s) => ({ provider: nameOf(s.provider), host: hostNames[s.host + 1], since: dayKey(localDay(new Date(s.first))) }))
          .sort((a, b) => compareText(a.provider, b.provider) || compareText(a.host, b.host)),
      };
    },
  };
}

// The same local clock time some days away, across a DST change too.
function shiftDays(date, days) {
  const out = new Date(date);
  out.setDate(out.getDate() + days);
  return out;
}

function turnsOf(b) {
  return b.pricedTurns + b.unpricedTurns;
}

function mergeBucket(a, b) {
  for (const key of Object.keys(a)) a[key] += b[key];
  return a;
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
  let top = -Infinity;
  for (const [provider, { total }] of tokensByProvider) {
    if (total > top || (total === top && provider < best)) {
      best = provider;
      top = total;
    }
  }
  return best;
}

// Manager and worker, with and without cache tokens whatever `includeCache` says. Their shares are of the usage
// known to be one or the other, so they add up to 1; unknown usage has its share of everything instead.
// A share is null when there is nothing to divide by.
function roleSplit(buckets) {
  const turnsOf = (b) => b.pricedTurns + b.unpricedTurns;
  const mergeBucket = (a, b) => {
    for (const key of Object.keys(a)) a[key] += b[key];
    return a;
  };
  const total = (role) => ROLE_REASONS[role].reduce((sum, reason) => mergeBucket(sum, buckets[reason]), blank());
  const manager = total('manager');
  const worker = total('worker');
  const withCache = (b) => b.input + b.output + b.cacheRead + b.cacheWrite;
  const fresh = (b) => b.input + b.output;
  const known = mergeBucket(mergeBucket(blank(), manager), worker);
  const unknown = total('unknown');
  const all = mergeBucket(mergeBucket(blank(), known), unknown);
  const part = (value, whole) => (whole > 0 ? value / whole : null);
  const side = (b, whole) => ({
    withCache: withCache(b),
    fresh: fresh(b),
    withCacheShare: part(withCache(b), withCache(whole)),
    freshShare: part(fresh(b), fresh(whole)),
    costUsd: costOf(b),
    hasUnpriced: b.unpricedTurns > 0,
    turns: turnsOf(b),
  });
  const explain = (role, bucket, whole) => ({
    ...side(bucket, whole),
    reasons: ROLE_REASONS[role].map((reason) => {
      const b = buckets[reason];
      return { reason, withCache: withCache(b), fresh: fresh(b), turns: turnsOf(b) };
    }).filter((r) => r.turns > 0),
  });
  return {
    manager: explain('manager', manager, known),
    worker: explain('worker', worker, known),
    unknown: explain('unknown', unknown, all),
  };
}
