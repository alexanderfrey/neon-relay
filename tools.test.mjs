import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { executeToolCalls, groupToolCalls, readWorkspaceFile, searchFiles } from './tools.mjs';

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

test('readWorkspaceFile supports full reads, 1-based line ranges, large-file slices, and validates bounds', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-read-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  await writeFile(join(dir, 'sample.txt'), 'line1\nline2\nline3\nline4\nline5\n');
  await writeFile(join(dir, 'crlf.txt'), 'a\r\nb\r\nc');
  await writeFile(join(dir, 'empty.txt'), '');
  await writeFile(join(dir, '.env'), 'SECRET=1\n');

  // Full file read
  const full = await readWorkspaceFile(dir, 'sample.txt');
  assert.equal(full.path, 'sample.txt');
  assert.equal(full.totalLines, 5);
  assert.equal(full.startLine, 1);
  assert.equal(full.endLine, 5);
  assert.equal(full.partial, false);
  assert.equal(full.text, 'line1\nline2\nline3\nline4\nline5\n');
  assert.equal(full.bytes, full.fileBytes);

  // Explicit slice
  const slice = await readWorkspaceFile(dir, 'sample.txt', { startLine: 2, endLine: 4 });
  assert.equal(slice.text, 'line2\nline3\nline4\n');
  assert.equal(slice.startLine, 2);
  assert.equal(slice.endLine, 4);
  assert.equal(slice.totalLines, 5);
  assert.equal(slice.partial, true);
  assert.equal(slice.bytes, Buffer.byteLength('line2\nline3\nline4\n'));
  assert.equal(slice.fileBytes, full.fileBytes);

  // startLine only & endLine only
  const tail = await readWorkspaceFile(dir, 'sample.txt', { startLine: 4 });
  assert.equal(tail.text, 'line4\nline5\n');
  assert.equal(tail.startLine, 4);
  assert.equal(tail.endLine, 5);
  assert.equal(tail.partial, true);

  const head = await readWorkspaceFile(dir, 'sample.txt', { endLine: 2 });
  assert.equal(head.text, 'line1\nline2\n');
  assert.equal(head.startLine, 1);
  assert.equal(head.endLine, 2);
  assert.equal(head.partial, true);

  // Clamp endLine past EOF and handle startLine past EOF
  const clamped = await readWorkspaceFile(dir, 'sample.txt', { startLine: 3, endLine: 99 });
  assert.equal(clamped.text, 'line3\nline4\nline5\n');
  assert.equal(clamped.endLine, 5);

  const pastEof = await readWorkspaceFile(dir, 'sample.txt', { startLine: 20, endLine: 30 });
  assert.equal(pastEof.text, '');
  assert.equal(pastEof.bytes, 0);
  assert.equal(pastEof.startLine, null);
  assert.equal(pastEof.endLine, null);
  assert.equal(pastEof.totalLines, 5);
  assert.equal(pastEof.partial, true);

  // Preserves CRLF and missing trailing newline
  const crlfSlice = await readWorkspaceFile(dir, 'crlf.txt', { startLine: 2, endLine: 3 });
  assert.equal(crlfSlice.text, 'b\r\nc');
  assert.equal(crlfSlice.totalLines, 3);

  // Empty file
  const empty = await readWorkspaceFile(dir, 'empty.txt');
  assert.equal(empty.totalLines, 0);
  assert.equal(empty.startLine, null);
  assert.equal(empty.endLine, null);
  assert.equal(empty.partial, false);

  // Large file (> 128 KiB): rejected without range, readable with targeted range
  const bigLines = Array.from({ length: 3000 }, (_, i) => `row-${String(i + 1).padStart(4, '0')}-${'x'.repeat(50)}\n`).join('');
  assert.ok(Buffer.byteLength(bigLines) > 131072);
  await writeFile(join(dir, 'big.log'), bigLines);

  await assert.rejects(readWorkspaceFile(dir, 'big.log'), /128 KiB/);
  const bigSlice = await readWorkspaceFile(dir, 'big.log', { startLine: 1500, endLine: 1502 });
  assert.equal(bigSlice.startLine, 1500);
  assert.equal(bigSlice.endLine, 1502);
  assert.equal(bigSlice.totalLines, 3000);
  assert.equal(bigSlice.partial, true);
  assert.match(bigSlice.text, /^row-1500-/);
  assert.match(bigSlice.text, /row-1502-/);
  await assert.rejects(readWorkspaceFile(dir, 'big.log', { startLine: 1, endLine: 3000 }), /Selected line range.*128 KiB/);

  // Validation & protected paths
  await assert.rejects(readWorkspaceFile(dir, 'sample.txt', { startLine: 0 }), /positive integer/i);
  await assert.rejects(readWorkspaceFile(dir, 'sample.txt', { startLine: 4, endLine: 2 }), /greater than or equal/i);
  await assert.rejects(readWorkspaceFile(dir, 'sample.txt', { endLine: 1.5 }), /positive integer/i);
  await assert.rejects(readWorkspaceFile(dir, '.env', { startLine: 1, endLine: 1 }), /protected/i);
});
