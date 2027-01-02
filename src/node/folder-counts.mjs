// Each scan keeps only the lists it visits. Aliases share counts even on the first scan.
export function createFolderCounter() {
  let last = new Map();
  return function beginScan() {
    const previous = last;
    const current = new Map();
    last = current;
    return function folderCounts(list) {
      if (!list.length) return { rows: 0, latest: -Infinity };
      // Codex lists sessions before archives. Check both ends so a private archive
      // rules out a match before we compare thousands of shared sessions.
      const first = list[0];
      const final = list.at(-1);
      if (!current.has(first)) current.set(first, new Map());
      const byLast = current.get(first);
      if (!byLast.has(final)) byLast.set(final, []);
      const bucket = byLast.get(final);
      const matches = (entry) => entry.tables.length === list.length && entry.tables.every(({ table, version, length }, i) =>
        table === list[i] && version === table.version && length === table.length);
      const shared = bucket.find(matches);
      if (shared) return shared.counts;

      const entry = previous.get(first)?.get(final)?.find(matches) ?? {
        tables: list.map((table) => ({ table, version: table.version, length: table.length })),
        counts: countRows(list),
      };
      bucket.push(entry);
      return entry.counts;
    };
  };
}

// The first occurrence of a key supplies its timestamp, so table order matters.
function countRows(list) {
  const keys = new Set();
  let rows = 0;
  let latest = -Infinity;
  for (const table of list) {
    for (let i = 0; i < table.length; i++) {
      const key = table.keys[i];
      if (key !== undefined) {
        if (keys.has(key)) continue;
        keys.add(key);
      }
      rows++;
      if (table.ms[i] > latest) latest = table.ms[i];
    }
  }
  return { rows, latest };
}
