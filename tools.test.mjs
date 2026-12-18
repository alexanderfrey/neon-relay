import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  deleteWorkspaceFile,
  editWorkspaceFile,
  executeToolCalls,
  fetchWebPage,
  findFiles,
  globToRegExp,
  groupToolCalls,
  htmlToReadableText,
  listDirectory,
  moveWorkspaceFile,
  multiEditWorkspaceFile,
  normalizeExtraDirs,
  planEditWorkspaceFile,
  readWorkspaceFile,
  resolveWorkspaceDirectory,
  searchFiles,
  writeWorkspaceFile,
} from './tools.mjs';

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

  // Large file (> 128 KiB): returns automatic opening preview with totalLines + note, and readable with targeted range
  const bigLines = Array.from({ length: 3000 }, (_, i) => `row-${String(i + 1).padStart(4, '0')}-${'x'.repeat(50)}\n`).join('');
  assert.ok(Buffer.byteLength(bigLines) > 131072);
  await writeFile(join(dir, 'big.log'), bigLines);

  const bigPreview = await readWorkspaceFile(dir, 'big.log');
  assert.equal(bigPreview.startLine, 1);
  assert.equal(bigPreview.endLine, 200);
  assert.equal(bigPreview.totalLines, 3000);
  assert.equal(bigPreview.partial, true);
  assert.equal(bigPreview.truncated, true);
  assert.match(bigPreview.note, /128 KiB.*3,000 lines/);
  assert.match(bigPreview.text, /^row-0001-/);
  const bigSlice = await readWorkspaceFile(dir, 'big.log', { startLine: 1500, endLine: 1502 });
  assert.equal(bigSlice.startLine, 1500);
  assert.equal(bigSlice.endLine, 1502);
  assert.equal(bigSlice.totalLines, 3000);
  assert.equal(bigSlice.partial, true);
  assert.match(bigSlice.text, /^row-1500-/);
  assert.match(bigSlice.text, /row-1502-/);
  await assert.rejects(readWorkspaceFile(dir, 'big.log', { startLine: 1, endLine: 3000 }), /Selected line range.*128 KiB/);

  // Inverted ranges normalize cleanly with a note instead of failing; outline ignores line bounds
  const inverted = await readWorkspaceFile(dir, 'sample.txt', { startLine: 4, endLine: 2 });
  assert.equal(inverted.startLine, 2);
  assert.equal(inverted.endLine, 4);
  assert.equal(inverted.text, 'line2\nline3\nline4\n');
  assert.match(inverted.note, /Normalized inverted range.*not a line count/i);

  const outlineWithBounds = await readWorkspaceFile(dir, 'sample.txt', { outline: true, startLine: 4, endLine: 2 });
  assert.equal(outlineWithBounds.outline, true);

  // Validation & protected paths
  await assert.rejects(readWorkspaceFile(dir, 'sample.txt', { startLine: 0 }), /positive integer/i);
  await assert.rejects(readWorkspaceFile(dir, 'sample.txt', { endLine: 1.5 }), /positive integer/i);
  await assert.rejects(readWorkspaceFile(dir, '.env', { startLine: 1, endLine: 1 }), /protected/i);
});

test('groups edit_file and write_file as sequential barriers between parallel read batches', () => {
  const calls = [
    { name: 'read_file', args: { path: 'a.txt' } },
    { name: 'search_files', args: { query: 'x' } },
    { name: 'edit_file', args: { path: 'a.txt', oldText: 'a', newText: 'b' } },
    { name: 'write_file', args: { path: 'c.txt', content: 'hi' } },
    { name: 'read_file', args: { path: 'a.txt' } },
    { name: 'read_file', args: { path: 'c.txt' } },
  ];
  const batches = groupToolCalls(calls);
  assert.deepEqual(batches.map(b => [b.parallel, b.items.map(i => i.index)]), [
    [true, [0, 1]],
    [false, [2]],
    [false, [3]],
    [true, [4, 5]],
  ]);
});

test('writeWorkspaceFile creates nested files, overwrites, detects unchanged, and enforces workspace & protected guards', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-write-'));
  const outside = await mkdtemp(join(tmpdir(), 'neon-outside-'));
  t.after(() => Promise.all([
    rm(dir, { recursive: true, force: true }),
    rm(outside, { recursive: true, force: true }),
  ]));

  // Create new file with nested directories
  const added = await writeWorkspaceFile(dir, 'src/nested/hello.txt', 'line1\nline2\n');
  assert.equal(added.path, 'src/nested/hello.txt');
  assert.equal(added.change, 'added');
  assert.equal(added.created, true);
  assert.equal(added.lines, 2);
  assert.equal(await readFile(join(dir, 'src/nested/hello.txt'), 'utf8'), 'line1\nline2\n');

  // Unchanged write
  const same = await writeWorkspaceFile(dir, 'src/nested/hello.txt', 'line1\nline2\n');
  assert.equal(same.change, 'unchanged');
  assert.equal(same.created, false);

  // Overwrite existing file
  const modified = await writeWorkspaceFile(dir, 'src/nested/hello.txt', 'updated\n');
  assert.equal(modified.change, 'modified');
  assert.equal(modified.beforeText, 'line1\nline2\n');
  assert.equal(modified.afterText, 'updated\n');
  assert.equal(await readFile(join(dir, 'src/nested/hello.txt'), 'utf8'), 'updated\n');

  // Security guards: traversal, protected paths, symlink escapes, directory target
  await assert.rejects(writeWorkspaceFile(dir, '../escape.txt', 'x'), /outside|protected/i);
  await assert.rejects(writeWorkspaceFile(dir, '.env', 'SECRET=1'), /protected/i);
  await assert.rejects(writeWorkspaceFile(dir, 'sub/.env.local', 'SECRET=1'), /protected/i);
  await assert.rejects(writeWorkspaceFile(dir, 'src/nested', 'nope'), /regular file/i);
  await assert.rejects(writeWorkspaceFile(dir, 'src/nested/hello.txt/child.txt', 'nope'), /not a directory/i);

  await symlink(outside, join(dir, 'escape-dir'));
  await assert.rejects(writeWorkspaceFile(dir, 'escape-dir/sub/pwn.txt', 'x'), /outside|protected/i);

  await symlink(join(outside, 'dangling.txt'), join(dir, 'dangling-link.txt'));
  await assert.rejects(writeWorkspaceFile(dir, 'dangling-link.txt', 'x'), /symbolic link|outside/i);
});

test('editWorkspaceFile supports unique replace, replaceAll, literal $, CRLF preservation, and rejects invalid/ambiguous edits', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-edit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  await writeFile(join(dir, 'app.js'), 'const a = 1;\nconst b = 2;\nconst c = a + b;\n');
  await writeFile(join(dir, 'dup.txt'), 'foo\nbar\nfoo\n');
  await writeFile(join(dir, 'win.txt'), 'one\r\ntwo\r\nthree\r\n');
  await writeFile(join(dir, 'bin.dat'), Buffer.from([0, 1, 2, 3]));
  await writeFile(join(dir, '.env'), 'KEY=old\n');

  // Unique replacement including literal $& (must not be treated as RegExp backref)
  const r1 = await editWorkspaceFile(dir, 'app.js', {
    oldText: 'const b = 2;',
    newText: 'const b = "$&";',
  });
  assert.equal(r1.path, 'app.js');
  assert.equal(r1.replacements, 1);
  assert.equal(r1.startLine, 2);
  assert.equal(r1.endLine, 2);
  assert.equal(await readFile(join(dir, 'app.js'), 'utf8'), 'const a = 1;\nconst b = "$&";\nconst c = a + b;\n');

  // Ambiguous match rejected unless replaceAll: true
  await assert.rejects(
    editWorkspaceFile(dir, 'dup.txt', { oldText: 'foo', newText: 'baz' }),
    /matched 2 times/i,
  );
  const r2 = await editWorkspaceFile(dir, 'dup.txt', { oldText: 'foo', newText: 'baz', replaceAll: true });
  assert.equal(r2.replacements, 2);
  assert.equal(await readFile(join(dir, 'dup.txt'), 'utf8'), 'baz\nbar\nbaz\n');

  // CRLF preservation when oldText/newText use LF
  const r3 = await editWorkspaceFile(dir, 'win.txt', { oldText: 'one\ntwo', newText: 'ONE\nTWO' });
  assert.equal(r3.replacements, 1);
  assert.equal(await readFile(join(dir, 'win.txt'), 'utf8'), 'ONE\r\nTWO\r\nthree\r\n');

  // Validation & error guards
  await assert.rejects(editWorkspaceFile(dir, 'app.js', { oldText: 'missing', newText: 'x' }), /not found/i);
  await assert.rejects(editWorkspaceFile(dir, 'app.js', { oldText: 'const a = 1;', newText: 'const a = 1;' }), /must differ/i);
  await assert.rejects(editWorkspaceFile(dir, 'bin.dat', { oldText: 'a', newText: 'b' }), /binary/i);
  await assert.rejects(editWorkspaceFile(dir, '.env', { oldText: 'old', newText: 'new' }), /protected/i);
});

test('findFiles discovers files recursively by glob, skips ignored/protected paths, and batches in parallel', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-find-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  await mkdir(join(dir, 'src/nested'), { recursive: true });
  await mkdir(join(dir, 'node_modules/pkg'), { recursive: true });
  await writeFile(join(dir, 'src/app.mjs'), 'export const a = 1;\n');
  await writeFile(join(dir, 'src/nested/util.ts'), 'export const b = 2;\n');
  await writeFile(join(dir, 'src/nested/util.test.ts'), '// test\n');
  await writeFile(join(dir, 'README.md'), '# Hi\n');
  await writeFile(join(dir, '.env.local'), 'SECRET=1\n');
  await writeFile(join(dir, 'node_modules/pkg/index.mjs'), '// ignored\n');

  const all = await findFiles(dir, {});
  assert.deepEqual(all.files, ['README.md', 'src/app.mjs', 'src/nested/util.test.ts', 'src/nested/util.ts']);
  assert.equal(all.truncated, false);

  const braces = await findFiles(dir, { pattern: '*.{mjs,md}' });
  assert.deepEqual(braces.files, ['README.md', 'src/app.mjs']);

  const pathGlob = await findFiles(dir, { pattern: 'src/**/*.test.ts' });
  assert.deepEqual(pathGlob.files, ['src/nested/util.test.ts']);

  const capped = await findFiles(dir, { pattern: '*', maxResults: 2 });
  assert.equal(capped.files.length, 2);
  assert.equal(capped.totalMatches, 4);
  assert.equal(capped.truncated, true);

  // Parallel batching includes find_files alongside read_file/search_files
  const batches = groupToolCalls([
    { name: 'find_files', args: { pattern: '*.mjs' } },
    { name: 'read_file', args: { path: 'README.md' } },
    { name: 'edit_file', args: { path: 'README.md', oldText: 'Hi', newText: 'Hey' } },
  ]);
  assert.deepEqual(batches.map(b => [b.parallel, b.items.map(i => i.index)]), [
    [true, [0, 1]],
    [false, [2]],
  ]);
});

test('searchFiles supports regex, caseSensitive, glob filtering, and surrounding context lines', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-search-adv-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  await mkdir(join(dir, 'src'), { recursive: true });
  await writeFile(join(dir, 'src/app.mjs'), 'line1\nexport function fetchUser() {\n  return 42;\n}\nline5\n');
  await writeFile(join(dir, 'src/app.txt'), 'export function FETCHUSER() {}\n');

  // Regex + glob + context lines
  const res = await searchFiles(dir, {
    query: 'function\\s+fetch\\w+\\(',
    regex: true,
    glob: '*.mjs',
    context: 1,
  });
  assert.equal(res.totalMatches, 1);
  assert.equal(res.matches[0].path, 'src/app.mjs');
  assert.equal(res.matches[0].line, 2);
  assert.deepEqual(res.matches[0].before, ['line1']);
  assert.deepEqual(res.matches[0].after, ['  return 42;']);

  // Case-sensitive search
  const cs = await searchFiles(dir, { query: 'FETCHUSER', caseSensitive: true });
  assert.equal(cs.totalMatches, 1);
  assert.equal(cs.matches[0].path, 'src/app.txt');

  // Invalid regex rejected cleanly
  await assert.rejects(searchFiles(dir, { query: '[unclosed', regex: true }), /Invalid regular expression/i);
  assert.equal(globToRegExp('*.mjs').test('src/foo.mjs'), true);
  assert.equal(globToRegExp('*.mjs').test('src/foo.ts'), false);
});

test('readWorkspaceFile supports optional lineNumbers prefix for full and partial slices', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-read-ln-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const lines = Array.from({ length: 12 }, (_, i) => `row ${i + 1}\n`).join('');
  await writeFile(join(dir, 'nums.txt'), lines);

  const full = await readWorkspaceFile(dir, 'nums.txt', { lineNumbers: true });
  assert.equal(full.lineNumbers, true);
  assert.ok(full.text.startsWith(' 1|row 1\n 2|row 2\n'));
  assert.ok(full.text.includes('12|row 12\n'));

  const slice = await readWorkspaceFile(dir, 'nums.txt', { startLine: 9, endLine: 11, lineNumbers: true });
  assert.equal(slice.text, ' 9|row 9\n10|row 10\n11|row 11\n');
});

test('editWorkspaceFile reports exact line numbers on ambiguous matches and near-miss hints on whitespace drift', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-edit-diag-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  await writeFile(join(dir, 'diag.js'), [
    'const x = 1;',
    'function run() {',
    '    return computeValue(42);',
    '}',
    'const x = 1;',
  ].join('\n') + '\n');

  // Ambiguous match includes exact matching line numbers
  await assert.rejects(
    editWorkspaceFile(dir, 'diag.js', { oldText: 'const x = 1;', newText: 'const x = 2;' }),
    /matched 2 times.*at lines 1, 5/i,
  );

  // Indentation drift points directly to line 3 AND includes self-healing context snippet
  await assert.rejects(
    editWorkspaceFile(dir, 'diag.js', { oldText: '      return computeValue(42);', newText: '      return 0;' }),
    /similar line\(s\) found at line 3[\s\S]*Context around line 3:[\s\S]*3\|    return computeValue\(42\);/i,
  );
});

test('multiEditWorkspaceFile applies sequential edits atomically and rolls back on failure', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-multi-edit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const initial = 'const a = 1;\nconst b = 2;\nconst c = 3;\n';
  await writeFile(join(dir, 'mod.js'), initial);

  // Atomic rollback: edit #2 fails -> file remains completely untouched
  await assert.rejects(
    multiEditWorkspaceFile(dir, 'mod.js', {
      edits: [
        { oldText: 'const a = 1;', newText: 'const a = 10;' },
        { oldText: 'const missing = 99;', newText: 'const missing = 0;' },
      ],
    }),
    /Edit #2:.*not found/i,
  );
  assert.equal(await readFile(join(dir, 'mod.js'), 'utf8'), initial);

  // All edits succeed atomically in sequence
  const res = await multiEditWorkspaceFile(dir, 'mod.js', {
    edits: [
      { oldText: 'const a = 1;', newText: 'const a = 10;' },
      { oldText: 'const c = 3;', newText: 'const c = a + b;' },
    ],
  });
  assert.equal(res.editsCount, 2);
  assert.equal(res.replacements, 2);
  assert.equal(await readFile(join(dir, 'mod.js'), 'utf8'), 'const a = 10;\nconst b = 2;\nconst c = a + b;\n');
});

test('deleteWorkspaceFile and moveWorkspaceFile enforce workspace sandboxing, overwrite guards, and protected paths', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-del-move-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  await writeFile(join(dir, 'old.txt'), 'hello\n');
  await writeFile(join(dir, 'keep.txt'), 'keep\n');
  await writeFile(join(dir, '.env'), 'SECRET=1\n');

  // Move to nested dir
  const moved = await moveWorkspaceFile(dir, 'old.txt', 'sub/new.txt');
  assert.equal(moved.fromPath, 'old.txt');
  assert.equal(moved.toPath, 'sub/new.txt');
  assert.equal(moved.overwritten, false);
  assert.equal(await readFile(join(dir, 'sub/new.txt'), 'utf8'), 'hello\n');

  // Refuse overwrite unless overwrite: true
  await assert.rejects(moveWorkspaceFile(dir, 'sub/new.txt', 'keep.txt'), /already exists/i);
  const overwritten = await moveWorkspaceFile(dir, 'sub/new.txt', 'keep.txt', { overwrite: true });
  assert.equal(overwritten.overwritten, true);
  assert.equal(await readFile(join(dir, 'keep.txt'), 'utf8'), 'hello\n');

  // Delete file cleanly
  const deleted = await deleteWorkspaceFile(dir, 'keep.txt');
  assert.equal(deleted.path, 'keep.txt');
  assert.equal(deleted.change, 'deleted');
  assert.equal(deleted.beforeText, 'hello\n');

  // Protected & directory guards
  await assert.rejects(deleteWorkspaceFile(dir, '.env'), /protected/i);
  await assert.rejects(deleteWorkspaceFile(dir, 'sub'), /directory/i);
  await assert.rejects(moveWorkspaceFile(dir, '.env', 'leaked.txt'), /protected/i);
});

test('groupToolCalls parallelizes distinct-path writes when parallelizeWrites is enabled and serializes overlapping paths', () => {
  const calls = [
    { name: 'edit_file', args: { path: 'a.mjs', oldText: '1', newText: '2' } },
    { name: 'write_file', args: { path: 'b.mjs', content: 'hi' } },
    { name: 'multi_edit', args: { path: 'a.mjs', edits: [] } },
    { name: 'delete_file', args: { path: 'c.mjs' } },
    { name: 'move_file', args: { from: 'c.mjs', to: 'd.mjs' } },
  ];
  const parallel = groupToolCalls(calls, { parallelizeWrites: true });
  assert.deepEqual(parallel.map(b => [b.parallel, b.items.map(i => i.index)]), [
    [true, [0, 1]],
    [true, [2, 3]],
    [true, [4]],
  ]);
});

test('readWorkspaceFile outline mode, searchFiles filesOnly/pagination, stale-file guard, post-edit snippet, and resolveWorkspaceDirectory', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-tools-next-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'sub'), { recursive: true });
  await writeFile(join(dir, 'mod.mjs'), [
    'import fs from "node:fs";',
    'export async function alpha(x) {',
    '  return x + 1;',
    '}',
    'export class Runner {',
    '  run() { return alpha(1); }',
    '}',
  ].join('\n') + '\n');
  await writeFile(join(dir, 'doc.md'), '# Title\nbody\n## Section\nalpha\n');
  await writeFile(join(dir, 'sub/other.js'), 'const v = alpha(2);\n');

  // Outline mode
  const jsOutline = await readWorkspaceFile(dir, 'mod.mjs', { outline: true });
  assert.equal(jsOutline.outline, true);
  assert.ok(jsOutline.matchedSymbols >= 2);
  assert.match(jsOutline.text, /2\|export async function alpha/);
  assert.match(jsOutline.text, /5\|export class Runner/);

  const mdOutline = await readWorkspaceFile(dir, 'doc.md', { outline: true });
  assert.match(mdOutline.text, /1\|# Title/);
  assert.match(mdOutline.text, /3\|## Section/);

  // searchFiles filesOnly + maxMatches + offset
  const filesRes = await searchFiles(dir, { query: 'alpha', filesOnly: true, maxMatches: 2 });
  assert.equal(filesRes.filesOnly, true);
  assert.equal(filesRes.files.length, 2);
  assert.equal(filesRes.totalMatches, 3);
  assert.equal(filesRes.truncated, true);
  const page2 = await searchFiles(dir, { query: 'alpha', filesOnly: true, maxMatches: 2, offset: 2 });
  assert.equal(page2.files.length, 1);
  assert.equal(page2.offset, 2);

  // Stale-file guard blocks editing when file changed externally after read
  const readRes = await readWorkspaceFile(dir, 'mod.mjs');
  assert.ok(readRes.fileState?.sha256);
  await writeFile(join(dir, 'mod.mjs'), 'export async function alpha(x) {\n  return x + 99;\n}\n');
  await assert.rejects(
    planEditWorkspaceFile(dir, 'mod.mjs', {
      oldText: 'return x + 99;',
      newText: 'return x + 100;',
      expectedState: readRes.fileState,
    }),
    /changed on disk since you last read it/i,
  );

  // Post-edit numbered snippet returned on edit
  const edited = await editWorkspaceFile(dir, 'mod.mjs', {
    oldText: 'return x + 99;',
    newText: 'return x + 100;',
  });
  assert.match(edited.snippet, /2\|  return x \+ 100;/);

  // resolveWorkspaceDirectory allows subdirs and rejects files / traversal
  const subDir = await resolveWorkspaceDirectory(dir, 'sub');
  assert.equal(subDir.local, 'sub');
  await assert.rejects(resolveWorkspaceDirectory(dir, 'mod.mjs'), /Expected a directory/i);
  await assert.rejects(resolveWorkspaceDirectory(dir, '..'), /outside the workspace/i);
});

test('executeToolCalls skips remaining sequential tool batches when mid-turn steer interrupts', async () => {
  let steered = false;
  const ran = [];
  const calls = [
    { name: 'shell', args: { command: 'echo first' } },
    { name: 'edit_file', args: { path: 'a.mjs', oldText: '1', newText: '2' } },
    { name: 'shell', args: { command: 'echo third' } },
  ];
  const results = await executeToolCalls(
    calls,
    async call => {
      ran.push(call.name);
      steered = true;
      return { ok: true };
    },
    { shouldInterrupt: () => steered },
  );
  assert.deepEqual(ran, ['shell']);
  assert.deepEqual(results[0], { ok: true });
  assert.equal(results[1].skipped, true);
  assert.match(results[1].reason, /steering guidance/i);
  assert.equal(results[2].skipped, true);
});

test('planEditWorkspaceFile chooses distinctive anchor line and window when first line of oldText is common', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-edit-hint-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const fileText = [
    'function first() {',
    '  if (ok) {',
    '    return 1;',
    '  }',
    '}',
    'function second() {',
    '  if (ok) {',
    '    return 2;',
    '  }',
    '}',
    'function targetTrainLoop() {',
    '  if (ok) {',
    '    const learningRate = 3e-4;',
    '    return learningRate * 2;',
    '  }',
    '}',
  ].join('\n') + '\n';
  await writeFile(join(dir, 'train.js'), fileText, 'utf8');

  // oldText starts with common "if (ok) {" and has wrong whitespace on line 2
  await assert.rejects(
    () => planEditWorkspaceFile(dir, 'train.js', {
      oldText: '  if (ok) {\n      const learningRate = 3e-4;\n    return learningRate * 999;',
      newText: '  if (ok) {\n    const learningRate = 1e-4;',
    }),
    err => {
      assert.match(err.message, /line 13/);
      assert.match(err.message, /11\|function targetTrainLoop/);
      assert.match(err.message, /13\|    const learningRate = 3e-4;/);
      return true;
    },
  );
});

test('deleteWorkspaceFile unlinks a workspace symlink without deleting its target file, and globToRegExp reports invalid ranges cleanly', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-tools-symlink-del-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  await writeFile(join(dir, 'real.txt'), 'keep me\n');
  await symlink(join(dir, 'real.txt'), join(dir, 'link.txt'));

  const res = await deleteWorkspaceFile(dir, 'link.txt');
  assert.equal(res.path, 'link.txt');
  assert.equal(res.change, 'deleted');
  // Target file must still exist intact!
  assert.equal(await readFile(join(dir, 'real.txt'), 'utf8'), 'keep me\n');
  await assert.rejects(() => readFile(join(dir, 'link.txt'), 'utf8'));

  // Invalid character class range throws a clean glob error
  assert.throws(() => globToRegExp('[z-a].js'), /Invalid glob pattern/);
});

test('readWorkspaceFile reads local images (PNG/GIF/JPEG/WebP), PDFs, and audio as multimodal inlineData with dimensions', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-tools-media-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // Minimal valid PNG header with IHDR chunk (320x240)
  const png = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
  png.writeUInt32BE(13, 8);
  png.write('IHDR', 12, 'ascii');
  png.writeUInt32BE(320, 16);
  png.writeUInt32BE(240, 20);
  await writeFile(join(dir, 'loss.png'), png);

  // Extensionless file with PNG magic bytes
  await writeFile(join(dir, 'chart_blob'), png);

  // Minimal GIF89a header (640x480)
  const gif = Buffer.alloc(10);
  gif.write('GIF89a', 0, 'ascii');
  gif.writeUInt16LE(640, 6);
  gif.writeUInt16LE(480, 8);
  await writeFile(join(dir, 'anim.gif'), gif);

  // Minimal PDF header
  const pdf = Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n');
  await writeFile(join(dir, 'paper.pdf'), pdf);

  // Plain UTF-8 text starting with "BM" must NOT be misidentified as BMP
  await writeFile(join(dir, 'notes.txt'), 'BM25 retrieval score = 0.88\n');

  // Unsupported random binary file still throws a clear error
  await writeFile(join(dir, 'weights.bin'), Buffer.from([0xff, 0xfe, 0x00, 0x01, 0x80, 0x81]));

  const pngRes = await readWorkspaceFile(dir, 'loss.png');
  assert.equal(pngRes.media, true);
  assert.equal(pngRes.mimeType, 'image/png');
  assert.equal(pngRes.width, 320);
  assert.equal(pngRes.height, 240);
  assert.equal(pngRes.bytes, png.length);
  assert.equal(pngRes.inlineData.mimeType, 'image/png');
  assert.equal(pngRes.inlineData.data, png.toString('base64'));
  assert.equal(pngRes.note, undefined);

  // Passing outline/startLine on media ignores them gracefully with a note
  const pngWithRange = await readWorkspaceFile(dir, 'loss.png', { startLine: 1, endLine: 10 });
  assert.equal(pngWithRange.media, true);
  assert.match(pngWithRange.note, /ignored startLine\/endLine/i);

  // Extensionless PNG sniffed via magic bytes
  const sniffedRes = await readWorkspaceFile(dir, 'chart_blob');
  assert.equal(sniffedRes.media, true);
  assert.equal(sniffedRes.mimeType, 'image/png');
  assert.equal(sniffedRes.width, 320);

  // GIF dimensions
  const gifRes = await readWorkspaceFile(dir, 'anim.gif');
  assert.equal(gifRes.media, true);
  assert.equal(gifRes.mimeType, 'image/gif');
  assert.equal(gifRes.width, 640);
  assert.equal(gifRes.height, 480);

  // PDF media
  const pdfRes = await readWorkspaceFile(dir, 'paper.pdf');
  assert.equal(pdfRes.media, true);
  assert.equal(pdfRes.mimeType, 'application/pdf');
  assert.equal(pdfRes.inlineData.data, pdf.toString('base64'));

  // "BM25..." text file remains normal UTF-8 text
  const bmText = await readWorkspaceFile(dir, 'notes.txt');
  assert.equal(bmText.media, undefined);
  assert.match(bmText.text, /BM25/);

  // Unsupported binary rejects cleanly
  await assert.rejects(() => readWorkspaceFile(dir, 'weights.bin'), /not valid UTF-8 text or a supported media format/i);
});

test('extraDirs (--add-dir) enables read-only access via list/read/find/search while blocking writes and protected files', async t => {
  const ws = await mkdtemp(join(tmpdir(), 'neon-ws-main-'));
  const ext = await mkdtemp(join(tmpdir(), 'neon-ws-ext-'));
  t.after(() => Promise.all([
    rm(ws, { recursive: true, force: true }),
    rm(ext, { recursive: true, force: true }),
  ]));

  await writeFile(join(ws, 'app.js'), 'console.log("main");\n');
  await mkdir(join(ext, 'runs'), { recursive: true });
  await writeFile(join(ext, 'runs', 'train.log'), 'epoch 1 loss=1.42\nepoch 2 OOM detected\n');
  await writeFile(join(ext, '.env'), 'SECRET=topsecret\n');

  const extraDirs = await normalizeExtraDirs([ext, ext, ws], ws);
  assert.equal(extraDirs.length, 1);

  // Without extraDirs, external read is rejected
  await assert.rejects(() => readWorkspaceFile(ws, join(ext, 'runs', 'train.log')), /outside the workspace/i);

  // With extraDirs, list/read/find/search all work on external absolute paths
  const listed = await listDirectory(ws, ext, { extraDirs });
  assert.ok(listed.entries.includes('runs/'));
  assert.equal(listed.entries.includes('.env'), false);

  const readRes = await readWorkspaceFile(ws, join(ext, 'runs', 'train.log'), { extraDirs });
  assert.match(readRes.text, /OOM detected/);

  const found = await findFiles(ws, { path: ext, pattern: '*.log' }, { extraDirs });
  assert.equal(found.totalMatches, 1);
  assert.ok(found.files[0].endsWith('/runs/train.log'));

  const searched = await searchFiles(ws, { path: ext, query: 'OOM' }, { extraDirs });
  assert.equal(searched.totalMatches, 1);
  assert.ok(searched.matches[0].path.endsWith('/runs/train.log'));

  // Protected files inside extraDirs are still blocked
  await assert.rejects(() => readWorkspaceFile(ws, join(ext, '.env'), { extraDirs }), /protected/i);

  // Writes to extraDirs remain strictly blocked (read-only mount)
  await assert.rejects(() => writeWorkspaceFile(ws, join(ext, 'runs', 'new.txt'), 'nope'), /outside the workspace/i);
  await assert.rejects(() => editWorkspaceFile(ws, join(ext, 'runs', 'train.log'), { oldText: 'OOM', newText: 'OK' }), /outside the workspace/i);
});

test('fetchWebPage converts HTML to readable text, pretty-prints JSON, follows public redirects, and blocks private/SSRF targets', async () => {
  const htmlParsed = htmlToReadableText(
    '<html><head><title>PyTorch &amp; Docs</title><style>body{color:red}</style></head>' +
    '<body><h1>Overview</h1><script>alert(1)</script><p>Use <code>torch.compile()</code> via <a href="https://pytorch.org/docs">the docs</a>.</p>' +
    '<ul><li>Fast</li><li>Clean</li></ul><pre>x = 1 &lt; 2</pre></body></html>',
  );
  assert.equal(htmlParsed.title, 'PyTorch & Docs');
  assert.match(htmlParsed.text, /# Overview/);
  assert.match(htmlParsed.text, /`torch\.compile\(\)`/);
  assert.match(htmlParsed.text, /the docs \(https:\/\/pytorch\.org\/docs\)/);
  assert.match(htmlParsed.text, /- Fast/);
  assert.match(htmlParsed.text, /x = 1 < 2/);
  assert.equal(htmlParsed.text.includes('alert(1)'), false);
  assert.equal(htmlParsed.text.includes('color:red'), false);

  // Redirect + HTML conversion + maxChars truncation
  const seenUrls = [];
  const mockFetch = async url => {
    seenUrls.push(url);
    if (url === 'https://example.com/start') {
      return new Response('', { status: 302, headers: { location: '/docs/page' } });
    }
    if (url === 'https://example.com/docs/page') {
      return new Response('<html><head><title>API Guide</title></head><body><h2>Intro</h2><p>' + 'hello '.repeat(400) + '</p></body></html>', {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    }
    if (url === 'https://example.com/data.json') {
      return new Response('{"version":"1.2.3","ok":true}', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url === 'https://example.com/redir-ssrf') {
      return new Response('', { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data/' } });
    }
    if (url === 'https://example.com/archive.zip') {
      return new Response(new Uint8Array([0x50, 0x4b, 0x03, 0x04]), {
        status: 200,
        headers: { 'content-type': 'application/zip' },
      });
    }
    return new Response('not found', { status: 404 });
  };

  const page = await fetchWebPage('https://example.com/start', { maxChars: 1000, fetchImpl: mockFetch });
  assert.deepEqual(seenUrls, ['https://example.com/start', 'https://example.com/docs/page']);
  assert.equal(page.status, 200);
  assert.equal(page.title, 'API Guide');
  assert.equal(page.truncated, true);
  assert.equal(page.chars, 1000);
  assert.match(page.content, /## Intro/);

  const jsonRes = await fetchWebPage('https://example.com/data.json', { fetchImpl: mockFetch });
  assert.match(jsonRes.content, /"version": "1\.2\.3"/);

  // SSRF & scheme guards
  await assert.rejects(() => fetchWebPage('file:///etc/passwd', { fetchImpl: mockFetch }), /Only http: and https:/i);
  await assert.rejects(() => fetchWebPage('http://localhost:8080/secret', { fetchImpl: mockFetch }), /Blocked private\/local host/i);
  await assert.rejects(() => fetchWebPage('http://127.0.0.1:9000/', { fetchImpl: mockFetch }), /Blocked private\/local IP/i);
  await assert.rejects(() => fetchWebPage('http://169.254.169.254/latest', { fetchImpl: mockFetch }), /Blocked private\/local IP/i);
  await assert.rejects(() => fetchWebPage('https://example.com/redir-ssrf', { fetchImpl: mockFetch }), /Blocked private\/local IP/i);
  await assert.rejects(() => fetchWebPage('https://example.com/archive.zip', { fetchImpl: mockFetch }), /Unsupported content-type/i);
});

test('executeToolCalls invokes onCancelled before rethrowing cancellation error', async () => {
  const cancelledEvents = [];
  const abortErr = Object.assign(new Error('Aborted by user'), { name: 'AbortError' });
  await assert.rejects(
    executeToolCalls(
      [{ name: 'read_file', args: { path: 'a.txt' } }],
      async () => { throw abortErr; },
      {
        isCancelled: err => err?.name === 'AbortError',
        onCancelled: (err, call, index) => cancelledEvents.push({ message: err.message, name: call.name, index }),
      },
    ),
    /Aborted by user/,
  );
  assert.deepEqual(cancelledEvents, [{ message: 'Aborted by user', name: 'read_file', index: 0 }]);
});


