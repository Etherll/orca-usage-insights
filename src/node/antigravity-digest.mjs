// Reads one Antigravity conversation database into a privacy-safe Breakdown digest. SQLite is loaded
// lazily so older Node versions keep usage reporting and fall back to an unanalysed Antigravity reason.
import fsp from 'node:fs/promises';
import os from 'node:os';
import { asUint8Array } from '../core/antigravity-proto.mjs';
import { antigravityEvents } from '../core/breakdown/antigravity-events.mjs';
import { createFold } from '../core/breakdown/fold.mjs';
import { antigravityKey, parseTrajectoryMeta } from './antigravity-db.mjs';

const MIN_YEAR = 2020;
const UNSUPPORTED = 'node:sqlite is not available (Node 22.5 or newer is needed)';

export async function readAntigravityDigest({
  fs = fsp,
  path,
  key,
  home = os.homedir(),
  host = 'local',
  loadSqlite = () => import('node:sqlite'),
} = {}) {
  try {
    key ??= await antigravityKey({ fs, path });
  } catch (error) {
    return { status: 'error', key: key ?? null, error: String(error?.message ?? error) };
  }
  if (key === null) return { status: 'missing', key };

  let DatabaseSync;
  try {
    ({ DatabaseSync } = await loadSqlite());
  } catch {
    return { status: 'unsupported', key, error: UNSUPPORTED };
  }

  let db;
  try {
    const st = await fs.stat(path);
    const fallbackSessionId = sessionIdFromPath(path);
    // agy creates the file before writing it; opening it then can block that write.
    if (st.size === 0) return { status: 'ok', key, sessionId: fallbackSessionId, digest: null };

    db = new DatabaseSync(path, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 2000');
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name));
    if (!tables.has('gen_metadata')) {
      return { status: 'ok', key, sessionId: fallbackSessionId, digest: null };
    }

    let cwd = '';
    let fallbackMs = st.mtimeMs;
    let sessionId = fallbackSessionId;
    if (tables.has('trajectory_metadata_blob')) {
      try {
        const row = db.prepare('SELECT data FROM trajectory_metadata_blob LIMIT 1').get();
        if (row?.data) {
          const meta = parseTrajectoryMeta(asUint8Array(row.data));
          if (meta.cwd) cwd = meta.cwd;
          if (plausible(meta.createdMs)) fallbackMs = meta.createdMs;
          if (meta.cascadeId) sessionId = meta.cascadeId;
        }
      } catch {
        // Malformed optional trajectory metadata must not hide otherwise usable generations.
      }
    }

    const generations = db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx ASC').all();
    const steps = tables.has('steps') ? db.prepare(
      'SELECT idx, step_type, metadata, COALESCE(length(step_payload), 0) AS payloadLen, '
      + 'CASE WHEN step_type = 14 THEN step_payload ELSE NULL END AS step_payload FROM steps ORDER BY idx ASC',
    ).all() : [];
    const events = antigravityEvents({ sessionId, cwd, home, fallbackMs, steps, generations });
    const fold = createFold({ harness: 'antigravity', host }, null, { adopt: true });
    for (const event of events) fold.add(event);
    const digest = fold.digest();
    return { status: 'ok', key, sessionId: digest.sessionId || sessionId, digest };
  } catch (error) {
    return { status: 'error', key, error: String(error?.message ?? error) };
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

function sessionIdFromPath(filePath) {
  const parts = String(filePath ?? '').split(/[\\/]+/).filter(Boolean);
  return (parts[parts.length - 1] ?? '').replace(/\.db$/i, '');
}

function plausible(ms) {
  const floor = Date.UTC(MIN_YEAR, 0, 1);
  const ceiling = Date.UTC(new Date().getUTCFullYear() + 2, 0, 1);
  return Number.isFinite(ms) && ms >= floor && ms < ceiling;
}
