// Antigravity (`agy`) as a source of usage records next to the transcript roots and OpenCode.
// Reads local conversation SQLite databases (`conversations/<id>.db`) and local JSONL transcripts
// (`brain/<id>/.system_generated/logs/transcript.jsonl`, or standalone `.jsonl` in extra folders) across:
//   - `~/.gemini/antigravity-cli` (and `ANTIGRAVITY_APP_DATA_DIR` / `ANTIGRAVITY_CLI_DIR`)
//   - `~/.gemini/antigravity` (read-only, only when local `transcript.jsonl` files exist there)
//   - Orca's `agy-sessions/*` under Orca's userData directory
//   - User-configured `extraAntigravityFolders`
// Never makes network calls, never spawns `agy`, and never reads OAuth tokens or credentials.
// When both `<id>.db` and `brain/<id>/.system_generated/logs/transcript.jsonl` exist for the same
// conversation, the database is preferred (it includes workspace `cwd`, `cacheWrite`, and full turn
// history) and the transcript serves as an automatic fallback when the DB is absent, unreadable, or
// `node:sqlite` is unavailable — preventing double-counting.
import fsp from 'node:fs/promises';
import os from 'node:os';
import { ANTIGRAVITY_UUID as UUID_RE, ANTIGRAVITY_TRANSCRIPT_MARKERS, createAntigravityTranscriptParser } from '../core/records.mjs';
import { decodeTable, encodeTable } from '../core/table-codec.mjs';
import { NameDict, tableFromRecords } from '../core/table.mjs';
import { antigravityKey, readAntigravityDb } from './antigravity-db.mjs';
import { homeDir, isTurnedOff, orcaUserDataDir, pathFor, pathIdentity } from './paths.mjs';
import { inodeOf, readTranscript } from './transcript-files.mjs';

const CACHE_VERSION = 1;
const DB_FILE = /\.db$/i;
const SUMMARY_DB = /^conversation_summaries\.db$/i;
const JSONL_FILE = /\.jsonl$/i;
const TRANSCRIPT_MARKERS = ANTIGRAVITY_TRANSCRIPT_MARKERS.map((m) => Buffer.from(m));

export function createAntigravitySource({
  platform = process.platform,
  env = process.env,
  home = os.homedir(),
  fs = fsp,
  names = new NameDict(),
  cacheFile = null,
} = {}) {
  const p = pathFor(platform);
  let dbs = new Map(); // db path -> { key, table, rows, cursor, size, gens, latest }
  let transcripts = new Map(); // jsonl path -> { key, offset, ctx, parser, table, latest }
  let rootSources = new Map(); // rootKey -> canonical paths, resolved against the latest tables
  let rootMembers = new Map(); // Includes the alternatives hidden by DB/transcript preference.
  let linkedFiles = new Map();
  let merged = new Map();
  let lastSources = null;
  let aliases = new Map();
  const togglePaths = (path) => aliases.get(pathIdentity(path, platform)) ?? [path];
  let loaded = false;
  let dirty = false;
  const partitions = new WeakMap();

  // Only mixed exports need copies. Cache the split until an append or replacement.
  function byConversation(table) {
    const cached = partitions.get(table);
    if (cached?.version === table.version) return cached.parts;
    const first = table.sessionId[0];
    let parts = [table];
    let i = 1;
    while (i < table.length && table.sessionId[i] === first) i++;
    if (i < table.length) {
      const groups = new Map();
      for (let r = 0; r < table.length; r++) {
        const id = table.sessionId[r];
        if (!groups.has(id)) groups.set(id, []);
        groups.get(id).push(table.recordAt(r));
      }
      parts = [...groups.values()].map((rows) => tableFromRecords(rows, table.dict));
    }
    partitions.set(table, { version: table.version, parts });
    return parts;
  }

  // A completed step beats a running snapshot, even if the partial copy was written later.
  function mergeCopies(key, candidates) {
    const parts = candidates.map(({ id, src, rank }) => {
      const entry = transcripts.get(id);
      return { id, rank, table: src.table, version: src.table.version, running: entry.parser.running, mtime: entry.mtime };
    });
    const prev = merged.get(key);
    if (prev && parts.length === prev.parts.length && parts.every((part, i) =>
      part.table === prev.parts[i].table && part.version === prev.parts[i].version &&
      part.rank === prev.parts[i].rank && part.mtime === prev.parts[i].mtime)) return prev;
    const rows = new Map();
    for (const part of [...parts].sort((a, b) => b.rank - a.rank || b.mtime - a.mtime || a.id.localeCompare(b.id))) {
      const { table, running } = part;
      for (let i = 0; i < table.length; i++) {
        const step = table.keys[i] ?? Symbol();
        const old = rows.get(step);
        if (!old || (old.running && !running.has(step))) rows.set(step, { table, i, running: running.has(step) });
      }
    }
    const records = [...rows.values()].map(({ table, i }) => table.recordAt(i));
    return { parts, src: { id: 'merged\u0000' + key, table: tableFromRecords(records, names) } };
  }

  return { scan, flush, reset, togglePaths };

  // `{ sources, folders, folder, files, errors, changed }`. `force` (Refresh) also drops deleted DB rows.
  // `extra` is `extraAntigravityFolders` from settings; `disabled` is `disabledFolders`.
  async function scan({ force = false, extra = [], disabled = [] } = {}) {
    const out = { sources: [], folders: [], folder: null, files: 0, errors: 0, changed: false };
    const roots = await discoverRoots({ fs, p, platform, env, home, extra });
    aliases = new Map();
    for (const root of roots) {
      const key = pathIdentity(root.displayPath, platform);
      aliases.set(key, [...(aliases.get(key) ?? []), ...root.disablePaths]);
    }
    const hasAnyExisting = roots.some((r) => !r.missing);
    // Load cache once at least one root exists, so a machine without Antigravity never opens the cache file.
    if (hasAnyExisting && !loaded) {
      loaded = true;
      await loadCache(roots);
    }

    const nextLinks = new Map();
    async function resolveFile(file) {
      if (!file || typeof fs.realpath !== 'function') return { path: file };
      try {
        const path = await fs.realpath(file);
        if (path !== file) nextLinks.set(file, path);
        return { path };
      } catch (error) {
        const prior = linkedFiles.get(file);
        if (!prior || error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { path: file };
        // The old target identifies a snapshot only. Never open it through a denied link.
        nextLinks.set(file, prior);
        return { path: prior, denied: true };
      }
    }
    const seen = new Set();
    const preserved = new Set();
    const refreshed = new Map();
    const selected = new Map();
    const retained = new Set();
    const standbyDbs = new Set();
    // A session may span several roots. Prefer a live DB, then a live transcript,
    // then the last good snapshot if neither source could be read.
    const consider = ({ id, table }, cached = false, standby = false) => {
      const fileSession = sessionIdFromPath(p, id);
      const rank = standby || !table.length ? 0 : (cached ? 0 : 2) + (dbs.has(id) ? 2 : 1);
      for (const part of byConversation(table)) {
        const declared = part.length ? part.nameAt('sessionId', 0) : null;
        const session = UUID_RE.test(declared) ? declared : fileSession;
        const partId = part === table ? id : id + '\u0000' + declared;
        const key = UUID_RE.test(session) ? session.toLowerCase() : partId.replace(/\.(jsonl|db)$/i, '');
        let group = selected.get(key);
        if (standby && !group) continue;
        if (!group) selected.set(key, (group = new Map()));
        if (!group.has(partId) || group.get(partId).rank < rank) {
          group.set(partId, { id, rank, cached, db: dbs.has(id), src: { id: partId, table: part } });
        }
      }
    };
    const nextRootSources = new Map();
    const nextRootMembers = new Map();

    for (const root of roots) {
      const rootKey = `${root.source}\u0000${pathIdentity(root.displayPath, platform)}`;
      const turnedOff = root.disablePaths.some((dp) => isTurnedOff(dp, disabled, platform));
      const previous = rootMembers.get(rootKey) ?? rootSources.get(rootKey) ?? [];
      if (turnedOff || root.error) {
        nextRootMembers.set(rootKey, previous);
        for (const id of previous) preserved.add(id);
      }
      if (turnedOff) {
        if (rootSources.has(rootKey)) nextRootSources.set(rootKey, rootSources.get(rootKey));
        out.folders.push(folder({ path: root.displayPath, source: root.source, state: 'off' }));
        continue;
      }

      if (root.error) {
        out.errors++;
        const kept = rootSources.get(rootKey) ?? [];
        nextRootSources.set(rootKey, kept);
        for (const id of kept) retained.add(id);
        for (const id of previous) if (dbs.has(id)) standbyDbs.add(id);
        out.folders.push(folder({ path: root.displayPath, source: root.source, state: 'warning', message: root.error }));
        continue;
      }

      if (root.missing) {
        out.folders.push(folder({
          path: root.displayPath,
          source: root.source,
          state: root.source === 'extra' ? 'warning' : 'empty',
          message: root.source === 'extra' ? 'Folder not found' : null,
        }));
        continue;
      }

      if (root.notDir) {
        out.folders.push(folder({ path: root.displayPath, source: root.source, state: 'warning', message: 'Not a folder' }));
        continue;
      }

      const listed = await listRootSessions({ fs, p, root });
      let state = listed.sessions.length === 0 ? 'empty' : 'ok';
      let message = null;
      const warn = (text) => {
        state = 'warning';
        message ??= text;
      };
      if (listed.listError) {
        out.errors++;
        warn(`Cannot list Antigravity data (${listed.listError?.code ?? 'error'})`);
      }

      let rootFiles = 0;
      let rootRecords = 0;
      let rootLatest = -Infinity;
      const rootEmitted = [];
      const members = new Set();
      if (listed.listError) {
        const affected = (file) => listed.failedDirs.some((dir) => file === dir || file.startsWith(dir + p.sep));
        const linked = new Set();
        for (const [file, target] of linkedFiles) if (affected(file)) linked.add(target);
        for (const id of previous) {
          if (listed.failedDirs.length && !affected(id) && !linked.has(id)) continue;
          members.add(id);
          preserved.add(id);
          if (dbs.has(id)) standbyDbs.add(id);
        }
        for (const id of rootSources.get(rootKey) ?? []) {
          if (!members.has(id)) continue;
          const entry = dbs.get(id) ?? transcripts.get(id);
          if (!entry?.table.length) continue;
          rootEmitted.push(id);
          retained.add(id);
          rootFiles++;
          rootRecords += entry.table.length;
          rootLatest = Math.max(rootLatest, entry.latest);
        }
      }

      for (const session of listed.sessions) {
        // Canonicalize paths so overlapping roots (e.g. ANTIGRAVITY_APP_DATA_DIR pointing inside agy-sessions)
        // never read or emit the same file twice.
        const { path: dbPath, denied: dbDenied } = await resolveFile(session.dbPath);
        const { path: trPath, denied: trDenied } = await resolveFile(session.transcriptPath);
        if (dbPath) members.add(dbPath);
        if (trPath) members.add(trPath);

        let cached = false;
        let chosenId = null;
        let chosenEntry = null;
        let dbProblem = null;

        // Primary: SQLite DB (contains workspace cwd, cacheWrite, requestId, full history).
        if (dbPath) {
          if (!dbDenied && !refreshed.has(dbPath)) refreshed.set(dbPath, await refreshDb(dbPath, force));
          const dbRes = dbDenied ? { status: 'error' } : refreshed.get(dbPath);
          if (dbRes.changed) out.changed = true;
          if (dbRes.status === 'ok' && dbRes.entry) {
            if (dbRes.entry.table.length > 0 || !trPath) {
              chosenId = dbPath;
              chosenEntry = dbRes.entry;
            }
          } else if (dbRes.status === 'unsupported') {
            dbProblem = { kind: 'unsupported', message: dbRes.error };
          } else if (dbRes.status === 'error') {
            dbProblem = { kind: 'error', message: 'Some Antigravity data could not be read' };
          }
        }

        // Fallback (or primary when no DB exists): local transcript.jsonl.
        if (!chosenEntry && trPath) {
          if (!trDenied && !refreshed.has(trPath)) {
            const resolved = sessionIdFromPath(p, trPath);
            const sessionId = UUID_RE.test(resolved) ? resolved : session.sessionId || resolved;
            const fileKey = UUID_RE.test(sessionId) ? undefined : trPath;
            refreshed.set(trPath, await refreshTranscript(trPath, { sessionId, fileKey }));
          }
          const trRes = trDenied ? { status: 'error' } : refreshed.get(trPath);
          if (trRes.changed) out.changed = true;
          if (trRes.status === 'ok' && trRes.entry && (trRes.entry.table.length || !dbProblem)) {
            if (dbProblem && dbs.has(dbPath)) standbyDbs.add(dbPath);
            chosenId = trPath;
            chosenEntry = trRes.entry;
            dbProblem = null; // Fallback succeeded cleanly; no user-facing warning needed.
          } else if (trRes.status === 'error') {
            out.errors++;
            warn('Some Antigravity data could not be read');
          }
        }

        // If DB failed and there was no successful transcript fallback, surface the DB problem.
        if (dbProblem) {
          if (dbProblem.kind === 'error') out.errors++;
          warn(dbProblem.message);
        }

        if (!chosenEntry) {
          chosenId = dbProblem && dbs.has(dbPath) ? dbPath : trPath;
          chosenEntry = dbs.get(chosenId) ?? transcripts.get(chosenId);
          cached = true;
        }
        if (!chosenEntry) continue;

        rootFiles++;
        rootRecords += chosenEntry.table.length;
        if (chosenEntry.latest > rootLatest) rootLatest = chosenEntry.latest;
        const src = { id: chosenId, table: chosenEntry.table };
        if (src.table.length) rootEmitted.push(chosenId);
        consider(src, cached);
      }

      const cachedFiles = [...members].filter((id) => dbs.has(id) || transcripts.has(id));
      for (const id of cachedFiles) seen.add(id);
      nextRootMembers.set(rootKey, cachedFiles);
      nextRootSources.set(rootKey, rootEmitted);
      out.folders.push(folder({
        path: root.displayPath,
        source: root.source,
        state,
        files: rootFiles,
        records: rootRecords,
        latestRecordAt: rootLatest > -Infinity ? new Date(rootLatest).toISOString() : null,
        message,
      }));
    }

    for (const id of retained) {
      const entry = dbs.get(id) ?? transcripts.get(id);
      if (entry?.table.length) consider({ id, table: entry.table }, true);
    }
    // A live SSH database can still select the DB format after local fallback.
    for (const id of standbyDbs) {
      const table = dbs.get(id)?.table;
      if (table?.length) consider({ id, table }, true, true);
    }
    const files = new Set();
    const nextMerged = new Map();
    for (const [key, group] of selected) {
      const copies = [...group.values()].sort((a, b) => b.rank - a.rank);
      const candidates = copies.filter((copy) => copy.db === copies[0].db);
      for (const { id } of candidates) files.add(id);
      const fallbackSession = !candidates[0].db && UUID_RE.test(key) ? key : null;
      const databaseCopies = fallbackSession && copies.length > candidates.length
        ? copies.filter((copy) => copy.db && copy.src.table.length).map((copy) => copy.src)
        : undefined;
      if (candidates.length > 1 && !candidates[0].db) {
        const copy = mergeCopies(key, candidates);
        nextMerged.set(key, copy);
        out.sources.push({ ...copy.src, fallbackSession, databaseCopies, stale: candidates[0].cached });
      } else {
        for (const { src, cached } of candidates) if (src.table.length) out.sources.push({ ...src, fallbackSession, databaseCopies, stale: cached });
      }
    }
    merged = nextMerged;
    out.files = files.size;

    if (lastSources && (lastSources.length !== out.sources.length || out.sources.some((src, i) => src.id !== lastSources[i].id || src.table !== lastSources[i].table || src.stale !== lastSources[i].stale))) out.changed = true;
    lastSources = out.sources;

    // Preserve cached files belonging to failed or turned-off roots; drop genuinely deleted files.
    for (const path of [...dbs.keys()]) {
      if (seen.has(path) || preserved.has(path)) continue;
      dbs.delete(path);
      out.changed = dirty = true;
    }
    for (const path of [...transcripts.keys()]) {
      if (seen.has(path) || preserved.has(path)) continue;
      transcripts.delete(path);
      out.changed = dirty = true;
    }

    for (const [file, target] of linkedFiles) {
      if (preserved.has(target) && !nextLinks.has(file)) nextLinks.set(file, target);
    }
    if (nextLinks.size !== linkedFiles.size || [...nextLinks].some(([file, target]) => linkedFiles.get(file) !== target)) dirty = true;
    linkedFiles = nextLinks;

    // A folder may start covering already cached files without changing their contents.
    if (cacheFile && !dirty) {
      const changed = (before, after) => {
        for (const [key, sources] of after) {
          const prior = before.get(key) ?? [];
          if (prior.length !== sources.length || sources.some((id, i) => id !== prior[i])) return true;
        }
        for (const [key, sources] of before) if (sources.length && !after.has(key)) return true;
        return false;
      };
      dirty = changed(rootSources, nextRootSources) || changed(rootMembers, nextRootMembers);
    }
    rootMembers = nextRootMembers;
    rootSources = nextRootSources;
    out.folder = out.folders[0] ?? null;
    return out;
  }

  async function refreshDb(dbPath, force) {
    let entry = dbs.get(dbPath);
    const failed = (status = 'error', error) => {
      // A lock can fail a forced read without changing either the DB or WAL stat key.
      if (entry && entry.key !== null) {
        entry.key = null;
        dirty = true;
      }
      return { status, error, changed: false };
    };
    let key;
    try {
      key = await antigravityKey({ fs, path: dbPath });
    } catch {
      return failed();
    }
    if (key === null) {
      const changed = dbs.delete(dbPath);
      if (changed) dirty = true;
      return { status: 'missing', changed };
    }
    let changed = false;
    if (!entry || entry.key !== key || force) {
      const before = entry?.table;
      const version = before?.version;
      const result = await readAntigravityDb({ fs, path: dbPath, key, names, prior: entry ?? null, reset: entry?.key === null, checkDeleted: force });
      if (result.status === 'ok') {
        if (result.table !== before || result.table.version !== version) {
          changed = true;
          entry = { key, table: result.table, rows: result.rows, cursor: result.cursor, size: result.size, gens: result.gens, latest: maxMs(result.table) };
        } else {
          entry = { ...entry, key, cursor: result.cursor, size: result.size, gens: result.gens };
        }
        dbs.set(dbPath, entry);
        dirty = true;
      } else if (result.status === 'missing') {
        changed = dbs.delete(dbPath);
        if (changed) dirty = true;
        return { status: 'missing', changed };
      } else {
        return failed(result.status, result.error);
      }
    }
    return { status: 'ok', entry, changed };
  }

  async function refreshTranscript(trPath, ctx) {
    const entry = transcripts.get(trPath);
    let stat;
    try {
      stat = await fs.stat(trPath);
    } catch (error) {
      if (error?.code !== 'ENOENT') return { status: 'error', changed: false };
      const changed = transcripts.delete(trPath);
      if (changed) dirty = true;
      return { status: 'missing', changed };
    }
    const fileId = inodeOf(stat);
    const sameIdentity = entry && entry.ctx.fileKey === ctx.fileKey && (ctx.fileKey || entry.ctx.sessionId === ctx.sessionId);
    const prior = sameIdentity && entry.fileId === fileId ? {
      key: entry.key,
      offset: entry.offset,
      // Without a reliable file ID, growth may be a replacement. Reuse unchanged keys only.
      consumer: fileId === null ? null : entry.parser,
      onAdvance: (offset) => { entry.offset = offset; },
    } : null;
    let result;
    try {
      result = await readTranscript({
        fs,
        stat,
        file: { path: trPath, kind: 'antigravity', ctx, compressed: false },
        prior,
        markers: TRANSCRIPT_MARKERS,
        open: (f, state) => createAntigravityTranscriptParser(f.ctx, state, { names }),
      });
    } catch {
      return { status: 'error', changed: false };
    }
    if (result.status === 'unchanged') {
      return { status: 'ok', entry, changed: false };
    }
    if (result.status === 'gone') {
      const changed = transcripts.delete(trPath);
      if (changed) dirty = true;
      return { status: 'missing', changed };
    }
    if (result.error) {
      if (entry && result.consumer === entry.parser) {
        entry.key = null;
        entry.latest = maxMs(entry.table);
        dirty = true;
        return { status: 'error', changed: true };
      }
      return { status: 'error', changed: false };
    }
    if (result.status === 'read') {
      const parser = result.consumer;
      const table = parser.table();
      const next = {
        key: result.key,
        offset: result.offset,
        fileId,
        mtime: stat.mtimeMs,
        ctx,
        parser,
        table,
        latest: maxMs(table),
      };
      transcripts.set(trPath, next);
      dirty = true;
      return { status: 'ok', entry: next, changed: true };
    }
    return { status: 'error', changed: false };
  }

  function reset() {
    if (dbs.size > 0 || transcripts.size > 0) dirty = true;
    dbs = new Map();
    transcripts = new Map();
    rootSources = new Map();
    lastSources = null;
    rootMembers.clear();
    linkedFiles.clear();
    merged.clear();
    loaded = true;
  }

  async function flush() {
    if (!cacheFile || !dirty) return;
    dirty = false;
    const outDbs = {};
    for (const [path, e] of dbs) outDbs[path] = { key: e.key, cursor: e.cursor, size: e.size, gens: e.gens, table: encodeTable(e.table) };
    const outTranscripts = {};
    for (const [path, e] of transcripts) outTranscripts[path] = { key: e.key, offset: e.offset, fileId: e.fileId, mtime: e.mtime, running: [...e.parser.running], ctx: e.ctx, table: encodeTable(e.table) };
    const roots = Object.fromEntries(rootSources);
    const links = Object.fromEntries(linkedFiles);
    const members = Object.fromEntries(rootMembers);
    const tmp = `${cacheFile}.${process.pid}.tmp`;
    try {
      await fs.mkdir(p.dirname(cacheFile), { recursive: true });
      await fs.writeFile(tmp, JSON.stringify({ version: CACHE_VERSION, dbs: outDbs, transcripts: outTranscripts, roots, links, members }));
      await fs.rename(tmp, cacheFile);
    } catch (error) {
      dirty = true;
      await fs.unlink(tmp).catch(() => {});
      throw error;
    }
  }

  async function loadCache(roots) {
    if (!cacheFile) return;
    let raw;
    try {
      raw = JSON.parse(await fs.readFile(cacheFile, 'utf8'));
    } catch {
      return;
    }
    if (raw?.version !== CACHE_VERSION || !isObject(raw.dbs)) return;
    for (const [path, e] of Object.entries(raw.dbs)) {
      if (!isObject(e) || (e.key !== null && typeof e.key !== 'string') || !Number.isFinite(e.cursor) || !Number.isFinite(e.size) || !Number.isFinite(e.gens)) continue;
      let table;
      try {
        table = decodeTable(e.table, names);
      } catch {
        continue;
      }
      const rows = new Map();
      for (let i = 0; i < table.length; i++) if (table.keys[i] !== undefined) rows.set(table.keys[i], i);
      // Before the root index, DB keys used the configured path even through a symlink.
      const id = isObject(raw.roots) ? path : await canonicalPath(fs, path);
      if (id !== path) linkedFiles.set(path, id);
      dbs.set(id, { key: e.key, table, rows, cursor: e.cursor, size: e.size, gens: e.gens, latest: maxMs(table) });
    }
    if (isObject(raw.transcripts)) {
      for (const [path, e] of Object.entries(raw.transcripts)) {
        if (!isObject(e) || (e.key !== null && typeof e.key !== 'string') || !Number.isSafeInteger(e.offset) || e.offset < 0 || !isObject(e.table)) continue;
        let parser;
        try {
          parser = createAntigravityTranscriptParser(isObject(e.ctx) ? e.ctx : {}, { table: e.table, running: e.running }, { names });
        } catch {
          continue;
        }
        const table = parser.table();
        transcripts.set(path, { key: Array.isArray(e.running) ? e.key : null, offset: e.offset, fileId: e.fileId, mtime: e.mtime ?? 0, ctx: isObject(e.ctx) ? e.ctx : {}, parser, table, latest: maxMs(table) });
      }
    }
    if (isObject(raw.links)) {
      for (const [file, target] of Object.entries(raw.links)) {
        if (dbs.has(target) || transcripts.has(target)) linkedFiles.set(file, target);
      }
    }
    // Preserve the DB or transcript actually selected for each root, without copying its table.
    if (isObject(raw.roots)) {
      for (const [key, ids] of Object.entries(raw.roots)) {
        if (!Array.isArray(ids)) continue;
        const sources = [];
        for (const id of ids) {
          const entry = dbs.get(id) ?? transcripts.get(id);
          if (entry?.table.length) sources.push(id);
        }
        rootSources.set(key, sources);
      }
    }
    if (isObject(raw.members)) {
      for (const [key, ids] of Object.entries(raw.members)) {
        if (Array.isArray(ids)) rootMembers.set(key, ids.filter((id) => dbs.has(id) || transcripts.has(id)));
      }
    }
    // Older caches lack membership, selection, or both. Recover only configured roots.
    if (!isObject(raw.members) || !isObject(raw.roots)) {
      const contains = (base, file) => {
        const rel = p.relative(base, file);
        return !p.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + p.sep);
      };
      for (const root of roots) {
        const key = root.source + '\u0000' + pathIdentity(root.displayPath, platform);
        const base = await canonicalPath(fs, root.base);
        const members = new Set(rootSources.get(key));
        for (const [file, target] of linkedFiles) if (contains(root.base, file)) members.add(target);
        const selected = new Map();
        for (const entries of [dbs, transcripts]) {
          for (const [id, entry] of entries) {
            if (!members.has(id) && !contains(base, id) && !contains(root.base, id)) continue;
            members.add(id);
            const session = sessionIdFromPath(p, id);
            if (entry.table.length && !selected.has(session)) selected.set(session, id);
          }
        }
        if (members.size && !rootMembers.has(key)) rootMembers.set(key, [...members]);
        if (selected.size && !isObject(raw.roots)) rootSources.set(key, [...selected.values()]);
      }
      if (rootMembers.size || rootSources.size) dirty = true;
    }
  }
}

// Discovers all local Antigravity roots (default CLI, standalone ~/.gemini/antigravity when local
// transcripts exist there, environment overrides, Orca agy-sessions, and user extraAntigravityFolders).
async function discoverRoots({ fs, p, platform, env, home, extra }) {
  const baseHome = homeDir({ platform, env, home });
  const envDirs = [...new Set([nonEmpty(env.ANTIGRAVITY_APP_DATA_DIR), nonEmpty(env.ANTIGRAVITY_CLI_DIR)].filter(Boolean))];
  const cliBase = p.join(baseHome, '.gemini', 'antigravity-cli');
  const agyBase = p.join(baseHome, '.gemini', 'antigravity');
  const orcaAgy = p.join(orcaUserDataDir({ platform, env, home }), 'agy-sessions');

  const roots = [];
  const seenBase = new Set();
  const markBase = (dir) => {
    const id = pathIdentity(dir, platform);
    if (seenBase.has(id)) return false;
    seenBase.add(id);
    return true;
  };

  const addAppDataRoot = async (dir, source, optional = false) => {
    if (!markBase(dir)) return;
    const status = await checkRootDir(fs, dir);
    if (optional && status.missing) return;
    const convDir = p.join(dir, 'conversations');
    roots.push({
      base: dir,
      displayPath: convDir,
      disablePaths: [convDir, dir],
      source,
      layout: 'app-data',
      ...status,
    });
  };
  for (const dir of envDirs) await addAppDataRoot(dir, 'environment');
  await addAppDataRoot(cliBase, 'default', envDirs.length > 0);

  // 2. Standalone ~/.gemini/antigravity: check read-only ONLY if local transcript.jsonl files exist there.
  if (markBase(agyBase) && (await existingPath(fs, agyBase)) !== null) {
    const brain = await checkLocalBrainTranscripts({ fs, p, dir: agyBase });
    if (brain.found || brain.error) {
      const convDir = p.join(agyBase, 'conversations');
      roots.push({
        base: agyBase,
        displayPath: agyBase,
        error: brain.error ? `Cannot list Antigravity data (${brain.error.code ?? 'error'})` : null,
        disablePaths: [agyBase, convDir],
        source: 'default',
        layout: 'app-data',
        missing: false,
        notDir: false,
      });
    }
  }

  // 3. Orca's agy-sessions container (macOS ~/Library/Application Support/orca/agy-sessions, Linux/Windows equivalents).
  if (markBase(orcaAgy)) {
    const status = await checkRootDir(fs, orcaAgy);
    if (!status.missing) {
      roots.push({
        base: orcaAgy,
        displayPath: orcaAgy,
        disablePaths: [orcaAgy],
        source: 'orca',
        layout: 'sessions-container',
        ...status,
      });
    }
  }

  // 4. Extra folders from extraAntigravityFolders setting.
  for (const dir of extra ?? []) {
    if (typeof dir !== 'string' || dir.trim() === '') continue;
    const res = await statCheck(fs, dir);
    if (res.error) {
      roots.push({
        base: dir,
        displayPath: dir,
        disablePaths: [dir],
        source: 'extra',
        layout: 'auto',
        error: `Cannot open folder (${res.error.code ?? 'error'})`,
      });
    } else if (!res.stat) {
      roots.push({
        base: dir,
        displayPath: dir,
        disablePaths: [dir],
        source: 'extra',
        layout: 'auto',
        missing: true,
        notDir: false,
      });
    } else if (!res.stat.isDirectory()) {
      roots.push({
        base: dir,
        displayPath: dir,
        disablePaths: [dir],
        source: 'extra',
        layout: 'auto',
        missing: false,
        notDir: true,
      });
    } else {
      roots.push({
        base: dir,
        displayPath: dir,
        disablePaths: [dir, p.join(dir, 'conversations')],
        source: 'extra',
        layout: 'auto',
        missing: false,
        notDir: false,
      });
    }
  }

  return roots;
}

// Checks whether `<dir>/brain/<id>/.system_generated/logs/transcript.jsonl` has at least one file (read-only).
async function checkLocalBrainTranscripts({ fs, p, dir }) {
  const brainDir = p.join(dir, 'brain');
  let entries;
  try {
    entries = await fs.readdir(brainDir, { withFileTypes: true });
  } catch (error) {
    return error?.code === 'ENOENT' || error?.code === 'ENOTDIR' ? { found: false } : { error };
  }
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const candidate = p.join(brainDir, entry.name, '.system_generated', 'logs', 'transcript.jsonl');
    if ((await existingPath(fs, candidate)) !== null) return { found: true };
  }
  return { found: false };
}

// Lists conversation pairs `{ sessionId, containerId, dbPath, transcriptPath }` for one root.
// Never opens or stats credential/token files; only inspects `conversations/`, `brain/`, and (for extra
// folders) direct `.db` / `.jsonl` files.
async function listRootSessions({ fs, p, root }) {
  const sessions = [];
  const failedDirs = [];
  let listError = null;
  const noteErr = (error) => {
    if (error && error.code !== 'ENOENT') listError ??= error;
  };

  if (root.layout === 'app-data') {
    const res = await listAppDataDir({ fs, p, failedDirs, dir: root.base });
    noteErr(res.error);
    sessions.push(...res.sessions);
    return { sessions, listError, failedDirs };
  }

  if (root.layout === 'sessions-container') {
    let entries;
    try {
      entries = await fs.readdir(root.base, { withFileTypes: true });
    } catch (error) {
      noteErr(error);
      return { sessions, listError, failedDirs };
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const child = p.join(root.base, entry.name);
      const res = await listAppDataDir({ fs, p, failedDirs, dir: child });
      noteErr(res.error);
      sessions.push(...res.sessions);
    }
    return { sessions, listError, failedDirs };
  }

  // `layout === 'auto'` for `extraAntigravityFolders`: supports app-data dirs, agy-sessions containers,
  // direct `conversations/` or `brain/` folders, single `brain/<uuid>` folders, or folders of `.jsonl` / `.db` files.
  const probe = async (file) => {
    const { stat, error } = await statCheck(fs, file);
    if (error) {
      noteErr(error);
      failedDirs.push(file, await canonicalPath(fs, file));
    }
    return stat;
  };
  const hasConv = (await probe(p.join(root.base, 'conversations')))?.isDirectory() ?? false;
  const hasBrain = (await probe(p.join(root.base, 'brain')))?.isDirectory() ?? false;
  if (hasConv || hasBrain) {
    const res = await listAppDataDir({ fs, p, failedDirs, dir: root.base });
    noteErr(res.error);
    sessions.push(...res.sessions);
    return { sessions, listError, failedDirs };
  }

  // Single `brain/<uuid>` folder containing `.system_generated/logs/transcript.jsonl`
  const directBrainTranscript = p.join(root.base, '.system_generated', 'logs', 'transcript.jsonl');
  if ((await probe(directBrainTranscript))?.isFile()) {
    sessions.push({
      sessionId: p.basename(root.base),
      containerId: p.dirname(root.base),
      dbPath: null,
      transcriptPath: directBrainTranscript,
    });
    return { sessions, listError, failedDirs };
  }

  let entries;
  try {
    entries = await fs.readdir(root.base, { withFileTypes: true });
  } catch (error) {
    noteErr(error);
    // Failure to list the root supersedes any narrower probe failures.
    return { sessions, listError, failedDirs: [] };
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));

  const bySession = new Map();
  const upsert = (containerId, sessionId, patch) => {
    const key = `${containerId}\u0000${sessionId}`;
    const cur = bySession.get(key) ?? { sessionId, containerId, dbPath: null, transcriptPath: null };
    if (patch.dbPath) cur.dbPath = patch.dbPath;
    if (patch.transcriptPath) cur.transcriptPath = patch.transcriptPath;
    bySession.set(key, cur);
  };

  for (const entry of entries) {
    const full = p.join(root.base, entry.name);
    const target = entry.isSymbolicLink() ? await probe(full) : entry;
    if (target?.isFile()) {
      if (DB_FILE.test(entry.name) && !SUMMARY_DB.test(entry.name)) {
        upsert(root.base, entry.name.replace(DB_FILE, ''), { dbPath: full });
      } else if (JSONL_FILE.test(entry.name)) {
        // A standalone export may contain other conversations alongside its namesake DB.
        sessions.push({ sessionId: sessionIdFromPath(p, full), transcriptPath: full });
      }
    } else if (target?.isDirectory()) {
      // Could be a `brain/` folder (`<uuid>/.system_generated/logs/transcript.jsonl`)
      const tr = p.join(full, '.system_generated', 'logs', 'transcript.jsonl');
      if ((await probe(tr))?.isFile()) {
        upsert(root.base, entry.name, { transcriptPath: tr });
        continue;
      }
      // Or an `agy-sessions/` container (`<hash>/conversations/*.db` + `<hash>/brain/*/.../transcript.jsonl`)
      const childHasConv = (await probe(p.join(full, 'conversations')))?.isDirectory() ?? false;
      const childHasBrain = (await probe(p.join(full, 'brain')))?.isDirectory() ?? false;
      if (childHasConv || childHasBrain) {
        const res = await listAppDataDir({ fs, p, failedDirs, dir: full });
        noteErr(res.error);
        sessions.push(...res.sessions);
      }
    }
  }
  sessions.push(...bySession.values());
  return { sessions, listError, failedDirs };
}

// Lists one Antigravity app-data folder (`<dir>/conversations/*.db` paired with
// `<dir>/brain/<id>/.system_generated/logs/transcript.jsonl` by session id).
async function listAppDataDir({ fs, p, failedDirs, dir }) {
  const byId = new Map();
  let error = null;
  const containerId = await canonicalPath(fs, dir);
  const ensure = (id) => {
    let item = byId.get(id);
    if (!item) byId.set(id, (item = { sessionId: id, containerId, dbPath: null, transcriptPath: null }));
    return item;
  };

  // 1. conversations/*.db
  const convDir = p.join(dir, 'conversations');
  try {
    const entries = await fs.readdir(convDir, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if ((entry.isFile() || entry.isSymbolicLink()) && DB_FILE.test(entry.name) && !SUMMARY_DB.test(entry.name)) {
        const id = entry.name.replace(DB_FILE, '');
        ensure(id).dbPath = p.join(convDir, entry.name);
      }
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      failedDirs.push(convDir, await canonicalPath(fs, convDir));
      error ??= err;
    }
  }

  // 2. brain/<id>/.system_generated/logs/transcript.jsonl
  const brainDir = p.join(dir, 'brain');
  if ((await existingPath(fs, brainDir)) !== null) {
    try {
      const entries = await fs.readdir(brainDir, { withFileTypes: true });
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
        const trPath = p.join(brainDir, entry.name, '.system_generated', 'logs', 'transcript.jsonl');
        if ((await existingPath(fs, trPath)) !== null) {
          ensure(entry.name).transcriptPath = trPath;
        }
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        failedDirs.push(brainDir, await canonicalPath(fs, brainDir));
        error ??= err;
      }
    }
  }

  return { sessions: [...byId.values()], error };
}

function sessionIdFromPath(p, filePath) {
  const base = p.basename(filePath);
  if (base.toLowerCase() === 'transcript.jsonl') {
    const logs = p.dirname(filePath);
    const sysGen = p.dirname(logs);
    const brainSession = p.basename(p.dirname(sysGen));
    if (p.basename(logs) === 'logs' && p.basename(sysGen) === '.system_generated' && brainSession) return brainSession;
  }
  return base.replace(/\.(jsonl|db)$/i, '');
}

async function canonicalPath(fs, file) {
  if (typeof fs.realpath !== 'function') return file;
  try {
    return await fs.realpath(file);
  } catch {
    return file;
  }
}

async function existingPath(fs, file) {
  try {
    return typeof fs.realpath === 'function' ? await fs.realpath(file) : (await fs.stat(file), file);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null;
    return file;
  }
}

async function checkRootDir(fs, dir) {
  // Windows can report ENOENT for children of a regular file. Check the root itself.
  if (typeof fs.realpath === 'function' && (await existingPath(fs, dir)) === null) return { missing: true };
  const { stat, error } = await statCheck(fs, dir);
  if (error) return { error: `Cannot list Antigravity data (${error.code ?? 'error'})` };
  return stat ? { notDir: !stat.isDirectory() } : { missing: true };
}

async function statCheck(fs, file) {
  try {
    return { stat: await fs.stat(file), error: null };
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { stat: null, error: null };
    return { stat: null, error };
  }
}

function folder({ path, source = 'default', state, files = 0, records = 0, latestRecordAt = null, message = null }) {
  return { path, kind: 'antigravity', source, state, files, records, latestRecordAt, ...(message ? { message } : {}) };
}

function maxMs(table) {
  let max = -Infinity;
  for (let i = 0; i < table.length; i++) if (table.ms[i] > max) max = table.ms[i];
  return max;
}

function nonEmpty(value) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
