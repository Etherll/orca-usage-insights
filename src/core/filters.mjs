// Pure: no Node built-in or Orca imports. Records with a bad timestamp or a day after `now` belong to no window.

import { RANGE_DAYS, dayKey, localDay, parseDateDay } from './query.mjs';
import { asTable } from './table.mjs';
import { localClock, timeZone } from './time.mjs';

export { dayKey };

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

// For small histories a fresh pass costs less than initializing the time zone lookup.
const MIN_CACHED_ROWS = 4096;
const unfiltered = new WeakMap();

// Treat the returned columns and sets as read-only.
// `slots` is the local hour of the week (0 is Sunday 00:00). `hostNames[id + 1]` is 'local' for no host.
// `allProviders` and `allHosts` are before filtering; `allModels` is after every filter but `models`.
// Rows run to today whatever the range, so streaks and the calendar see every day; the range is
// startDay..endDay. For 'all', `startDay` is the earliest kept day, or today. 'custom' takes
// inclusive local `startDate` and `endDate` (YYYY-MM-DD).
export function selectRecords(records, { range, startDate, endDate, models, now = new Date(), providers, hosts, scope } = {}) {
  if (range !== 'all' && range !== 'custom' && !RANGE_DAYS.has(range)) throw new RangeError(`Unknown range: ${range}`);
  const table = asTable(records);
  const today = localDay(now);
  // All ranges need the same history for streaks and the calendar. Keep one unfiltered
  // selection per immutable snapshot, rebuilding when the local day or time zone changes.
  const cacheable = table.frozen && table.length >= MIN_CACHED_ROWS && !providers && !hosts && !models && !scope;
  const zone = cacheable ? timeZone() : '';
  let selected = zone ? unfiltered.get(table) : undefined;
  if (!selected || selected.data.today !== today || selected.zone !== zone) {
    selected = selectRows(table, { today, providers, hosts, models, scope });
    if (zone) unfiltered.set(table, { ...selected, zone });
  }
  const startDay = range === 'custom' ? parseDateDay(startDate) : range === 'all' ? selected.earliest : today - (RANGE_DAYS.get(range) - 1);
  const endDay = range === 'custom' ? parseDateDay(endDate) : today;
  return { ...selected.data, startDay, endDay };
}

function selectRows(table, { today, providers, hosts, models, scope }) {
  const { names, length } = table;
  const toLocal = localClock();

  // Decisions per name id, made once: index id + 1, so -1 (no value) is slot 0.
  const nameOf = (id) => (id < 0 ? undefined : names[id]);
  const hostNames = new Array(names.length + 1);
  for (let id = -1; id < names.length; id++) hostNames[id + 1] = hostOf({ host: nameOf(id) });
  const allowed = providers ? new Set(providers) : null;
  const allowedHosts = hosts ? new Set(hosts) : null;
  const allowedModels = models ? new Set(models) : null;
  const providerOk = new Uint8Array(names.length + 1);
  const hostOk = new Uint8Array(names.length + 1);
  const modelOk = new Uint8Array(names.length + 1);
  for (let id = -1; id < names.length; id++) {
    providerOk[id + 1] = !allowed || allowed.has(nameOf(id)) ? 1 : 0;
    hostOk[id + 1] = !allowedHosts || allowedHosts.has(hostNames[id + 1]) ? 1 : 0;
    modelOk[id + 1] = !allowedModels || allowedModels.has(nameOf(id)) ? 1 : 0;
  }
  const matchesScope = scopeMatcher(scope);
  const cwdOk = new Int8Array(names.length + 1).fill(-1); // -1: not decided yet

  const providerSeen = new Uint8Array(names.length + 1);
  const hostSeen = new Uint8Array(names.length + 1);
  const keptProvider = new Uint8Array(names.length + 1);
  const modelSeen = new Uint8Array(names.length + 1);
  const allModels = new Set();
  const allProviders = new Set();
  const allHosts = new Set();
  const rowProviders = new Set();
  const rows = new Int32Array(length);
  const days = new Int32Array(length);
  const slots = new Uint8Array(length);
  const { provider, host, cwd, ms, model } = table;
  let count = 0;
  let earliest = today;
  for (let i = 0; i < length; i++) {
    const p = provider[i] + 1;
    const h = host[i] + 1;
    if (providerSeen[p] === 0) {
      providerSeen[p] = 1;
      allProviders.add(nameOf(p - 1));
    }
    if (hostSeen[h] === 0) {
      hostSeen[h] = 1;
      allHosts.add(hostNames[h]);
    }
    if (providerOk[p] === 0 || hostOk[h] === 0) continue;
    const c = cwd[i] + 1;
    let inScope = cwdOk[c];
    if (inScope === -1) inScope = cwdOk[c] = matchesScope(nameOf(c - 1)) ? 1 : 0;
    if (inScope === 0) continue;
    const at = ms[i];
    if (Number.isNaN(at)) continue;
    const local = toLocal(at);
    const day = Math.floor(local / DAY_MS);
    if (day > today) continue;
    const m = model[i] + 1;
    if (modelSeen[m] === 0) {
      modelSeen[m] = 1;
      if (m > 0) allModels.add(names[m - 1]);
    }
    if (modelOk[m] === 0) continue;
    if (day < earliest) earliest = day;
    if (keptProvider[p] === 0) {
      keptProvider[p] = 1;
      rowProviders.add(nameOf(p - 1));
    }
    // Day 0 (1970-01-01) was a Thursday.
    rows[count] = i;
    days[count] = day;
    slots[count] = (((day + 4) % 7) + 7) % 7 * 24 + Math.floor((local - day * DAY_MS) / HOUR_MS);
    count++;
  }
  return { earliest, data: { table, rows, days, slots, count, hostNames, today, allProviders, allHosts, allModels, rowProviders } };
}

// At a segment boundary ('/a/b' is not under '/a/bc'). Empty cwds never match; with no scope every cwd is in.
export function inScope(cwd, scope) {
  return scopeMatcher(scope)(cwd);
}

function hostOf(record) {
  return record.host || 'local';
}

function scopeMatcher(scope) {
  if (!scope) return () => true;
  const fold = Boolean(scope.caseInsensitive);
  const roots = (scope.roots ?? []).map((root) => normalizePath(root, fold));
  return (cwd) => {
    if (!cwd) return false;
    const path = normalizePath(cwd, fold);
    return roots.some((root) => path === root || path.startsWith(`${root}/`));
  };
}

function normalizePath(path, fold) {
  const slashed = path.replaceAll('\\', '/').replace(/\/+$/, '');
  return fold ? slashed.toLowerCase() : slashed;
}
