import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { cacheDir, homeDir, orcaUserDataDir, resolveRoots, rootSpecs } from '../src/node/paths.mjs';

const identity = async (value) => value;
const noAccounts = async () => [];

test('orcaUserDataDir follows each OS convention and respects ORCA_USER_DATA_PATH', () => {
  assert.equal(orcaUserDataDir({ platform: 'darwin', env: { HOME: '/Users/me' } }), '/Users/me/Library/Application Support/orca');
  assert.equal(orcaUserDataDir({ platform: 'linux', env: { HOME: '/home/me' } }), '/home/me/.config/orca');
  assert.equal(orcaUserDataDir({ platform: 'linux', env: { HOME: '/home/me', XDG_CONFIG_HOME: '/srv/cfg' } }), '/srv/cfg/orca');
  assert.equal(orcaUserDataDir({ platform: 'win32', env: { USERPROFILE: 'C:\\Users\\me', APPDATA: 'C:\\Users\\me\\AppData\\Roaming' } }), 'C:\\Users\\me\\AppData\\Roaming\\orca');
  assert.equal(orcaUserDataDir({ platform: 'darwin', env: { HOME: '/Users/me', ORCA_USER_DATA_PATH: '/custom/orca' } }), '/custom/orca');
});

test('home is USERPROFILE then HOME on win32, HOME elsewhere, then the fallback', () => {
  assert.equal(homeDir({ platform: 'win32', env: { USERPROFILE: 'C:\\Users\\me', HOME: 'C:\\h' }, home: 'X' }), 'C:\\Users\\me');
  assert.equal(homeDir({ platform: 'win32', env: { HOME: 'C:\\h' }, home: 'X' }), 'C:\\h');
  assert.equal(homeDir({ platform: 'darwin', env: { USERPROFILE: 'C:\\Users\\me' }, home: '/Users/me' }), '/Users/me');
  assert.equal(homeDir({ platform: 'linux', env: { HOME: '/home/me' }, home: '/x' }), '/home/me');
  assert.equal(homeDir({ platform: 'linux', env: {}, home: '/fallback' }), '/fallback');
});

test('win32 roots use backslash paths for the default Claude and Codex locations', async () => {
  const roots = await resolveRoots({ platform: 'win32', env: { USERPROFILE: 'C:\\Users\\me' }, readdir: noAccounts, realpath: identity });
  assert.deepEqual(roots, {
    claude: ['C:\\Users\\me\\.claude', 'C:\\Users\\me\\.config\\claude'],
    codex: ['C:\\Users\\me\\.codex'],
    pi: ['C:\\Users\\me\\.pi\\agent'],
  });
});

test('darwin and linux roots use HOME, and XDG_CONFIG_HOME moves the claude config root', async () => {
  assert.deepEqual(
    await resolveRoots({ platform: 'darwin', env: { HOME: '/Users/me' }, readdir: noAccounts, realpath: identity }),
    { claude: ['/Users/me/.claude', '/Users/me/.config/claude'], codex: ['/Users/me/.codex'], pi: ['/Users/me/.pi/agent'] },
  );
  assert.deepEqual(
    await resolveRoots({ platform: 'linux', env: { HOME: '/home/me', XDG_CONFIG_HOME: '/srv/cfg' }, readdir: noAccounts, realpath: identity }),
    { claude: ['/home/me/.claude', '/srv/cfg/claude'], codex: ['/home/me/.codex'], pi: ['/home/me/.pi/agent'] },
  );
});

test('CLAUDE_CONFIG_DIR supplements the default Claude roots, split on commas and trimmed', async () => {
  const roots = await resolveRoots({
    platform: 'linux',
    env: { HOME: '/home/me', CLAUDE_CONFIG_DIR: ' /a/one , ,/b/two ', CODEX_HOME: ' /c/codex ' },
    readdir: noAccounts, realpath: identity,
  });
  assert.deepEqual(roots, { claude: ['/home/me/.claude', '/home/me/.config/claude', '/a/one', '/b/two'], codex: ['/home/me/.codex', '/c/codex'], pi: ['/home/me/.pi/agent'] });
  const blank = await resolveRoots({ platform: 'linux', env: { HOME: '/home/me', CLAUDE_CONFIG_DIR: ' , ' }, readdir: noAccounts, realpath: identity });
  assert.deepEqual(blank.claude, ['/home/me/.claude', '/home/me/.config/claude']);
});

test('roots that cannot be resolved are dropped', async () => {
  const realpath = async (value) => {
    if (value.includes('missing') || !value.startsWith('/x/')) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    return value;
  };
  const roots = await resolveRoots({
    platform: 'linux',
    env: { CLAUDE_CONFIG_DIR: '/x/missing,/x/here', CODEX_HOME: '/x/missing-codex' },
    readdir: noAccounts,
    realpath,
  });
  assert.deepEqual(roots, { claude: ['/x/here'], codex: [], pi: [] });
});

test('roots are deduped by realpath, case-insensitively only on win32', async () => {
  const win = await resolveRoots({
    platform: 'win32',
    env: { USERPROFILE: 'C:\\Users\\Me', CLAUDE_CONFIG_DIR: 'C:\\Users\\Me\\.claude, c:\\users\\me\\.claude' },
    readdir: noAccounts, realpath: identity,
  });
  assert.deepEqual(win.claude, ['C:\\Users\\Me\\.claude', 'C:\\Users\\Me\\.config\\claude']);

  const posix = await resolveRoots({ platform: 'linux', home: '/fixture', env: { CLAUDE_CONFIG_DIR: '/x/A, /x/a' }, readdir: noAccounts, realpath: identity });
  assert.deepEqual(posix.claude, ['/fixture/.claude', '/fixture/.config/claude', '/x/A', '/x/a']);
});

test('a symlinked root resolves to its target and is counted once', async (t) => {
  const base = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'usage-paths-')));
  t.after(() => fsp.rm(base, { recursive: true, force: true }));
  const real = path.join(base, 'real');
  const link = path.join(base, 'link');
  await fsp.mkdir(real);
  try {
    await fsp.symlink(real, link, 'dir');
  } catch (error) {
    t.skip(`symlinks unavailable: ${error.code}`);
    return;
  }
  const roots = await resolveRoots({
    platform: process.platform,
    env: { CLAUDE_CONFIG_DIR: `${real},${link}` },
    home: base,
  });
  assert.deepEqual(roots.claude, [await fsp.realpath(real)]);
});

test('cache dir follows each OS convention and falls back to tmpdir', () => {
  assert.equal(
    cacheDir({ platform: 'win32', env: { LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' }, home: 'C:\\Users\\me', tmpdir: 'C:\\Temp' }),
    'C:\\Users\\me\\AppData\\Local\\orca-usage-insights',
  );
  assert.equal(
    cacheDir({ platform: 'win32', env: {}, home: 'C:\\Users\\me', tmpdir: 'C:\\Temp' }),
    'C:\\Temp\\orca-usage-insights',
  );
  assert.equal(
    cacheDir({ platform: 'darwin', env: { HOME: '/Users/me' }, home: '/x', tmpdir: '/tmp' }),
    '/Users/me/Library/Caches/orca-usage-insights',
  );
  assert.equal(
    cacheDir({ platform: 'linux', env: { XDG_CACHE_HOME: '/srv/cache' }, home: '/home/me', tmpdir: '/tmp' }),
    '/srv/cache/orca-usage-insights',
  );
  assert.equal(
    cacheDir({ platform: 'linux', env: {}, home: '/home/me', tmpdir: '/tmp' }),
    '/home/me/.cache/orca-usage-insights',
  );
  assert.equal(
    cacheDir({ platform: 'linux', env: {}, home: '', tmpdir: '/var/tmp' }),
    '/var/tmp/orca-usage-insights',
  );
});

test('scanner modules import only node:path, node:os, node:fs/promises and local files', async () => {
  const allowed = new Set(['node:path', 'node:os', 'node:fs/promises']);
  for (const name of ['paths.mjs', 'scan.mjs']) {
    const source = await fsp.readFile(new URL(`../src/node/${name}`, import.meta.url), 'utf8');
    const specifiers = [...source.matchAll(/^\s*import[^'"]*['"]([^'"]+)['"]/gm)].map((match) => match[1]);
    for (const specifier of specifiers) {
      const ok = specifier.startsWith('node:') ? allowed.has(specifier) : specifier.startsWith('.');
      assert.ok(ok, `${name} imports ${specifier}`);
    }
    assert.doesNotMatch(source, /['"`][/~]/, `${name} has a hardcoded path literal`);
  }
});

test('Orca account roots follow each OS convention and an explicit user-data override', async () => {
  for (const [platform, env, expected] of [
    ['darwin', {}, '/fixture/Library/Application Support/orca'],
    ['linux', { XDG_CONFIG_HOME: '/cfg' }, '/cfg/orca'],
    ['win32', { APPDATA: 'C:\\Roaming' }, 'C:\\Roaming\\orca'],
    ['linux', { ORCA_USER_DATA_PATH: '/custom-orca' }, '/custom-orca'],
  ]) {
    const seen = [];
    const specs = await rootSpecs({ platform, env, home: '/fixture', readdir: async (dir) => {
      seen.push(dir);
      return [{ name: 'account-a', isDirectory: () => true, isSymbolicLink: () => false }];
    } });
    const p = platform === 'win32' ? path.win32 : path.posix;
    assert.deepEqual(seen, [p.join(expected, 'claude-profiles'), p.join(expected, 'codex-accounts')]);
    assert.deepEqual(specs.filter((s) => s.source === 'orca').map((s) => s.path), seen.map((dir) => p.join(dir, 'account-a', 'home')));
  }
});

test('account discovery failures remain visible and do not block the other provider', async () => {
  const specs = await rootSpecs({ home: '/fixture', env: {}, readdir: async (dir) => {
    if (dir.endsWith('claude-profiles')) throw Object.assign(new Error('denied'), { code: 'EACCES' });
    return [{ name: 'ok', isDirectory: () => true }];
  } });
  assert.match(specs.find((s) => s.path.endsWith('claude-profiles')).message, /EACCES/);
  assert.ok(specs.some((s) => s.kind === 'codex' && s.source === 'orca'));
});

test('Linux discovers real accounts under the lowercase Electron application name', async (t) => {
  const base = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'usage-linux-roots-')));
  t.after(() => fsp.rm(base, { recursive: true, force: true }));
  const account = path.join(base, '.config', 'orca', 'codex-accounts', 'one', 'home');
  await fsp.mkdir(account, { recursive: true });
  const roots = await resolveRoots({ platform: 'linux', env: {}, home: base });
  assert.deepEqual(roots.codex, [account]);
});

test('CODEX_HOME is one directory even when its name includes a comma', async () => {
  const roots = await resolveRoots({ platform: 'linux', home: '/fixture', env: { CODEX_HOME: ' /homes/with,comma ' }, readdir: noAccounts, realpath: identity });
  assert.deepEqual(roots.codex, ['/fixture/.codex', '/homes/with,comma']);
});

test('PI_CODING_AGENT_DIR names the Pi agent dir and supplements the default root', async () => {
  const roots = await resolveRoots({ platform: 'linux', home: '/fixture', env: { PI_CODING_AGENT_DIR: ' /pi/dir ' }, readdir: noAccounts, realpath: identity });
  assert.deepEqual(roots.pi, ['/fixture/.pi/agent', '/pi/dir']);
  const tilde = await resolveRoots({ platform: 'linux', home: '/fixture', env: { PI_CODING_AGENT_DIR: '~/other' }, readdir: noAccounts, realpath: identity });
  assert.deepEqual(tilde.pi, ['/fixture/.pi/agent', '/fixture/other']);
});
