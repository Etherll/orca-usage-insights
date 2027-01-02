import test from 'node:test';
import assert from 'node:assert/strict';
import { createFolderCounter } from '../src/node/folder-counts.mjs';

function table(...rows) {
  const result = { keys: [], ms: [], length: 0, version: 0, reads: 0, append };
  function append(key, ms) {
    Object.defineProperty(result.keys, result.length++, {
      get() {
        result.reads++;
        return key;
      },
    });
    result.ms.push(ms);
  }
  for (const [key, ms] of rows) append(key, ms);
  return result;
}

test('14 shared homes read each key once cold and after append, and none on a quiet scan', () => {
  const beginScan = createFolderCounter();
  const shared = table();
  for (let i = 1; i <= 1000; i++) shared.append(i, i);
  function scan(rows, reads) {
    const count = beginScan();
    shared.reads = 0;
    for (let i = 0; i < 14; i++) assert.deepEqual(count([shared]), { rows, latest: rows });
    assert.equal(shared.reads, reads);
  }
  scan(1000, 1000);
  scan(1000, 0);
  shared.append(1001, 1001);
  shared.version++;
  scan(1001, 1001);
});

test('private Codex archives do not force repeated comparisons of shared sessions', () => {
  const beginScan = createFolderCounter();
  const session = table(['shared', 1]);
  let checks = 0;
  Object.defineProperty(session, 'version', { get() { checks++; return 1; } });
  const homes = Array.from({ length: 14 }, (_, i) => [session, table(['private', i + 2])]);
  homes.forEach(beginScan());
  checks = 0;
  const quiet = beginScan();
  homes.forEach((list, i) => assert.deepEqual(quiet(list), { rows: 2, latest: i + 2 }));
  assert.equal(checks, homes.length);
});

test('version and length independently invalidate a snapshot of a later table', () => {
  const beginScan = createFolderCounter();
  const first = table(['a', 1]);
  const tail = table(['b', 2]);
  assert.deepEqual(beginScan()([first, tail]), { rows: 2, latest: 2 });
  tail.ms[0] = 3;
  tail.version++;
  assert.deepEqual(beginScan()([first, tail]), { rows: 2, latest: 3 });
  assert.equal(tail.reads, 2);
  tail.append('c', 4);
  assert.deepEqual(beginScan()([first, tail]), { rows: 3, latest: 4 });
  assert.equal(tail.reads, 4);
});

test('replacement tables with equal version and length stay distinct in the same bucket', () => {
  const beginScan = createFolderCounter();
  const first = table(['a', 1]);
  const original = table(['a', 2]);
  const replacement = table(['b', 3]);
  const last = table(['a', 4]);
  beginScan()([first, original, last]);
  const count = beginScan();
  assert.deepEqual(count([first, replacement, last]), { rows: 2, latest: 3 });
  assert.deepEqual(count([first, original, last]), { rows: 1, latest: 1 });
  assert.deepEqual(count([first, replacement, last]), { rows: 2, latest: 3 });
  assert.equal(first.reads, 2);
  assert.equal(original.reads, 1);
  assert.equal(replacement.reads, 1);
});

test('a matching prefix and final table cannot hide extra rows', () => {
  const count = createFolderCounter()();
  const first = table(['a', 1]);
  const last = table(['b', 2]);
  assert.deepEqual(count([first, last]), { rows: 2, latest: 2 });
  assert.deepEqual(count([first, last, table(['c', 3]), last]), { rows: 3, latest: 3 });
});

test('ordered lists keep the first duplicate timestamp and count every keyless row', () => {
  const count = createFolderCounter()();
  const first = table([undefined, 1], [undefined, 2]);
  const early = table(['same', 3]);
  const late = table(['same', 4]);
  assert.deepEqual(count([first, early, late]), { rows: 3, latest: 3 });
  assert.deepEqual(count([first, late, early]), { rows: 3, latest: 4 });
  assert.equal(first.reads, 4);
});

test('a list expires after one scan without its roots', () => {
  const beginScan = createFolderCounter();
  const shared = table(['a', 1]);
  beginScan()([shared]);
  assert.deepEqual(beginScan()([]), { rows: 0, latest: -Infinity });
  assert.deepEqual(beginScan()([shared]), { rows: 1, latest: 1 });
  assert.equal(shared.reads, 2);
});
