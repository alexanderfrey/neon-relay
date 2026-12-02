import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { executeToolCalls, groupToolCalls, searchFiles } from './tools.mjs';

test('groups consecutive read-only calls into parallel batches with shell as a barrier', () => {
  const calls = [
    { name: 'read_file', args: { path: 'a.txt' } },
    { name: 'list_directory', args: { path: '.' } },
    { name: 'search_files', args: { query: 'hi' } },
    { name: 'shell', args: { command: 'echo 1' } },
    { name: 'shell', args: { command: 'echo 2' } },
    { name: 'read_file', args: { path: 'b.txt' } },
    { name: 'read_file', args: { path: 'c.txt' } },
  ];
  const batches = groupToolCalls(calls);
  assert.equal(batches.length, 4);
  assert.deepEqual(batches.map(b => [b.parallel, b.items.map(i => i.index)]), [
    [true, [0, 1, 2]],
    [false, [3]],
    [false, [4]],
    [true, [5, 6]],
  ]);
});

test('executes read-only batches concurrently while preserving result and log order around shell barriers', async () => {
  const events = [];
  const logs = [];
  let inFlight = 0;
  let maxInFlight = 0;

  const calls = [
    { name: 'read_file', args: { path: 'slow' } },
    { name: 'read_file', args: { path: 'fast' } },
    { name: 'shell', args: { command: 'mutate' } },
    { name: 'search_files', args: { query: 'after' } },
  ];

  const results = await executeToolCalls(
    calls,
    async (call, index, { emit }) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      events.push(`start:${index}`);
      try {
        if (call.args?.path === 'slow') await delay(30);
        if (call.args?.path === 'fast') await delay(5);
        emit(`log:${index}`);
        events.push(`end:${index}`);
        return { ok: index };
      } finally {
        inFlight--;
      }
    },
    { log: line => logs.push(line) },
  );

  assert.equal(maxInFlight, 2);
  assert.deepEqual(results, [{ ok: 0 }, { ok: 1 }, { ok: 2 }, { ok: 3 }]);
  assert.deepEqual(logs, ['log:0', 'log:1', 'log:2', 'log:3']);
  // Fast read finishes before slow read, but shell starts only after both finish.
  assert.ok(events.indexOf('end:1') < events.indexOf('end:0'));
  assert.ok(events.indexOf('end:0') < events.indexOf('start:2'));
  assert.ok(events.indexOf('end:2') < events.indexOf('start:3'));
});

test('isolates non-cancellation errors within a parallel batch', async () => {
  const logs = [];
  const calls = [
    { name: 'read_file', args: { path: 'ok' } },
    { name: 'read_file', args: { path: 'missing' } },
    { name: 'list_directory', args: { path: '.' } },
  ];
  const results = await executeToolCalls(
    calls,
    async (call, index, { emit }) => {
      if (call.args.path === 'missing') throw Error('ENOENT');
      emit(`ok:${index}`);
      return { idx: index };
    },
    {
      log: line => logs.push(line),
      onError(error, _call, index, emit) {
        emit(`err:${index}:${error.message}`);
        return { error: error.message };
      },
    },
  );
  assert.deepEqual(results, [{ idx: 0 }, { error: 'ENOENT' }, { idx: 2 }]);
  assert.deepEqual(logs, ['ok:0', 'err:1:ENOENT', 'ok:2']);
});

test('searchFiles finds case-insensitive matches, skips protected/ignored/binary files, and blocks traversal', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-search-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  await mkdir(join(dir, 'src'));
  await mkdir(join(dir, 'node_modules'));
  await writeFile(join(dir, 'src/a.mjs'), 'const hello = "World";\nexport const needle = 1;\n');
  await writeFile(join(dir, 'src/b.mjs'), '// NEEDLE here too\n');
  await writeFile(join(dir, '.env'), 'SECRET=needle\n');
  await writeFile(join(dir, 'node_modules/pkg.js'), 'const needle = 2;\n');
  await writeFile(join(dir, 'src/bin.dat'), Buffer.from([0, 1, 2, ...Buffer.from('needle')]));

  const all = await searchFiles(dir, { query: 'needle' });
  assert.equal(all.totalMatches, 2);
  assert.deepEqual(all.matches, [
    { path: 'src/a.mjs', line: 2, text: 'export const needle = 1;' },
    { path: 'src/b.mjs', line: 1, text: '// NEEDLE here too' },
  ]);
  assert.equal(all.filesScanned, 2);
  assert.equal(all.truncated, false);

  const single = await searchFiles(dir, { query: 'world', path: 'src/a.mjs' });
  assert.equal(single.totalMatches, 1);
  assert.equal(single.matches[0].line, 1);

  await assert.rejects(searchFiles(dir, { query: 'secret', path: '.env' }), /protected/i);
  await assert.rejects(searchFiles(dir, { query: 'a', path: '..' }), /outside the workspace/i);

  // Symlink pointing outside workspace must not be searched.
  const outside = await mkdtemp(join(tmpdir(), 'neon-outside-'));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await writeFile(join(outside, 'leak.txt'), 'needle leaked\n');
  await symlink(join(outside, 'leak.txt'), join(dir, 'src/link.txt'));
  const afterLink = await searchFiles(dir, { query: 'needle' });
  assert.equal(afterLink.totalMatches, 2);
});
