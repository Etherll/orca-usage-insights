// Recent writes can exist only in SQLite's write-ahead log. The shared-memory file is coordination state.
export async function sqliteFileKey({ fs, path }) {
  const parts = [];
  for (const suffix of ['', '-wal']) {
    try {
      const st = await fs.stat(path + suffix);
      parts.push(`${st.mtimeMs}:${st.size}`);
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
      if (suffix === '') return null;
      parts.push('');
    }
  }
  return parts.join('|');
}
