import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { createStatusBar, formatShellCommand, statusLine, taskNotice, terminal } from './terminal.mjs';

test('reserves the bottom row and repaints after readline erases or the terminal resizes', t => {
  const term = process.env.TERM;
  process.env.TERM = 'xterm';
  t.after(() => {
    if (term === undefined) delete process.env.TERM;
    else process.env.TERM = term;
  });
  const output = Object.assign(new PassThrough(), { isTTY: true, rows: 24, columns: 80 });
  const footer = createStatusBar(output, { tokens: 10 });
  t.after(() => footer.close());
  const read = () => output.read()?.toString() || '';
  assert.match(read(), /\x1b\[1;23r[\s\S]*\x1b\[24;1H[\s\S]*Context/);

  footer.editorOutput.write('\x1b[0J');
  assert.match(read(), /^\x1b\[0J\x1b7\x1b\[24;1H/);
  footer.update({ tokens: 500 }, 'Replying');
  assert.match(read(), /500 \/ 400k.*Replying/);

  output.rows = 10;
  output.columns = 32;
  output.emit('resize');
  assert.equal(footer.editorOutput.columns, 32);
  assert.match(read(), /\x1b\[1;9r[\s\S]*\x1b\[10;1H[\s\S]*500 \/ 400k/);

  footer.close();
  assert.match(read(), /\x1b\[r\x1b\[10;1H\x1b\[2K/);
  output.emit('resize');
  footer.update({ tokens: 0 });
  assert.equal(read(), '');
});

test('shows model and effort level in the status bar and updates effort dynamically', t => {
  const term = process.env.TERM;
  process.env.TERM = 'xterm';
  t.after(() => {
    if (term === undefined) delete process.env.TERM;
    else process.env.TERM = term;
  });
  const output = Object.assign(new PassThrough(), { isTTY: true, rows: 24, columns: 80 });
  const footer = createStatusBar(output, { tokens: 500 }, { model: 'gemini-4-neon', effort: 'default' });
  t.after(() => footer.close());
  const read = () => output.read()?.toString() || '';
  assert.match(read(), /gemini-4-neon · effort: default · Context  500 \/ 400k · Ready/);

  footer.update({ tokens: 500 }, 'Ready · auto', { effort: 'high' });
  assert.match(read(), /gemini-4-neon · effort: high · Context  500 \/ 400k · Ready · auto/);
});

test('statusLine adapts gracefully across terminal widths', () => {
  const ctx = { tokens: 12345, estimated: false };
  const wide = statusLine(ctx, { model: 'gemini-4-neon', effort: 'medium', phase: 'Ready · auto', width: 119 });
  assert.ok(wide.length <= 119);
  assert.match(wide, /gemini-4-neon  ·  effort: medium  ·  Context  .*12,345 \/ 400k tokens · 3%  ·  Ready · auto/);

  const standard = statusLine(ctx, { model: 'gemini-4-neon', effort: 'medium', phase: 'Ready · auto', width: 79 });
  assert.ok(standard.length <= 79);
  assert.equal(standard, 'gemini-4-neon · effort: medium · Context  12,345 / 400k · Ready · auto');

  const narrow = statusLine(ctx, { model: 'gemini-4-neon', effort: 'medium', phase: 'Ready · auto', width: 49 });
  assert.ok(narrow.length <= 49);
  assert.equal(narrow, 'gemini-4-neon · effort: medium · 12,345 / 400k');

  const tiny = statusLine(ctx, { model: 'gemini-4-neon', effort: 'medium', phase: 'Ready · auto', width: 20 });
  assert.ok(tiny.length <= 20);
  assert.match(tiny, /12,345 \/ 400k/);
});

test('redirected output never reserves terminal rows', () => {
  const output = new PassThrough();
  assert.equal(createStatusBar(output, { tokens: 0 }), null);
  assert.equal(output.read(), null);
});

test('createLiveTerminal writes logs and streamed replies above an active prompt without losing user input', async t => {
  const { createInterface } = await import('node:readline/promises');
  const { createLiveTerminal } = await import('./terminal.mjs');
  const term = process.env.TERM;
  process.env.TERM = 'xterm';
  t.after(() => {
    if (term === undefined) delete process.env.TERM;
    else process.env.TERM = term;
  });

  const input = new PassThrough();
  const tty = Object.assign(new PassThrough(), { isTTY: true, rows: 24, columns: 40 });
  const footer = createStatusBar(tty, { tokens: 100 });
  const rl = createInterface({ input, output: footer.editorOutput, terminal: true });
  const live = createLiveTerminal({ stdout: tty, stderr: tty, footer, rl });
  t.after(() => {
    live.close();
    rl.close();
    footer.close();
  });

  const ac = new AbortController();
  const pendingPrompt = rl.question('you › ', { signal: ac.signal }).catch(() => {});
  live.setPromptVisible(true);
  rl.write('draft follow-up');
  // Drain initial output.
  while (tty.read() !== null) {}

  live.writeLog('  1/1  Read file  neon.mjs');
  const afterLog = tty.read()?.toString() || '';
  assert.match(afterLog, /\r\x1b\[0J/);
  assert.match(afterLog, /Read file  neon\.mjs\n/);
  assert.match(afterLog, /you › draft follow-up/);

  live.writeReply('Hello ');
  const chunk1 = tty.read()?.toString() || '';
  assert.match(chunk1, /Hello \n[\s\S]*you › draft follow-up/);

  live.writeReply('world!\nNext');
  const chunk2 = tty.read()?.toString() || '';
  // Moves up 1 row to erase previous partial "Hello " before writing completed line + new partial.
  assert.match(chunk2, /\x1b\[1A\r\x1b\[0J/);
  assert.match(chunk2, /Hello world!\nNext\n[\s\S]*you › draft follow-up/);

  live.writeLog('  done');
  const afterMidLog = tty.read()?.toString() || '';
  assert.match(afterMidLog, /Next\n  done\n[\s\S]*you › draft follow-up/);

  live.endReply();
  live.clearPrompt();
  assert.equal(live.promptVisible, false);
  ac.abort('done');
  await pendingPrompt;
});

test('createLiveTerminal keeps redirected stdout clean without duplicating partial chunks', async t => {
  const { createInterface } = await import('node:readline/promises');
  const { createLiveTerminal } = await import('./terminal.mjs');
  const term = process.env.TERM;
  process.env.TERM = 'xterm';
  t.after(() => {
    if (term === undefined) delete process.env.TERM;
    else process.env.TERM = term;
  });

  const input = new PassThrough();
  const stdout = new PassThrough(); // isTTY is undefined/falsy
  const stderr = Object.assign(new PassThrough(), { isTTY: true, rows: 24, columns: 80 });
  const rl = createInterface({ input, output: stderr, terminal: true });
  const live = createLiveTerminal({ stdout, stderr, rl });
  t.after(() => {
    live.close();
    rl.close();
  });

  const ac = new AbortController();
  const pendingPrompt = rl.question('you › ', { signal: ac.signal }).catch(() => {});
  live.setPromptVisible(true);

  live.writeReply('Hello ');
  live.writeReply('world!\n');
  live.endReply();

  assert.equal(stdout.read()?.toString(), 'Hello world!\n');
  ac.abort('done');
  await pendingPrompt;
});

test('taskNotice formats started, queued, and dequeued background task messages', () => {
  const plain = terminal(new PassThrough());
  assert.equal(
    taskNotice('started', { id: 1, label: 'fix the parser' }, plain),
    '  ▸ Background task #1 started · fix the parser',
  );
  assert.equal(
    taskNotice('queued', { id: 2, label: 'update README', position: 1 }, plain),
    '  ◌ Background task #2 queued (#1) · update README',
  );
  assert.equal(
    taskNotice('dequeued', { id: 2, label: 'update README' }, plain),
    '  ▸ Background task #2 started (from queue) · update README',
  );
  assert.equal(
    taskNotice('started', { id: 3 }, plain),
    '  ▸ Background task #3 started',
  );
});

test('formatShellCommand keeps short single-line commands inline and collapses multiline or long scripts', () => {
  const plain = terminal(new PassThrough());

  let expandCalls = 0;
  const short = formatShellCommand('node --test && node --check neon.mjs', {
    maxLength: 80,
    getExpandId: () => ++expandCalls,
    style: plain,
  });
  assert.equal(short.collapsed, false);
  assert.equal(short.text, '  node --test && node --check neon.mjs');
  assert.equal(expandCalls, 0);

  const script = "node -e '\nconst fs = require(\"node:fs\");\nconsole.log(1);\n'\n";
  const multi = formatShellCommand(script, {
    maxLength: 76,
    getExpandId: () => ++expandCalls,
    style: plain,
  });
  assert.equal(multi.collapsed, true);
  assert.equal(multi.lines, 4);
  assert.equal(multi.expandId, 1);
  assert.equal(expandCalls, 1);
  assert.match(multi.text, /^  ▸ node -e '  \(4 lines · \d+ B collapsed · \/expand 1\)$/);

  const longSingle = 'node -e "' + 'x'.repeat(120) + '"';
  const collapsedLong = formatShellCommand(longSingle, {
    maxLength: 76,
    expandId: 2,
    style: plain,
  });
  assert.equal(collapsedLong.collapsed, true);
  assert.equal(collapsedLong.lines, 1);
  assert.ok(collapsedLong.text.length <= 78);
  assert.match(collapsedLong.text, /chars collapsed · \/expand 2\)$/);
});

test('statusLine and createStatusBar show cumulative token usage and optional USD cost', async t => {
  const { createUsageTracker, formatUsageDetail, formatUsageStats, parseUsagePricing } = await import('./agent.mjs');

  const pricing = parseUsagePricing({
    NEON_INPUT_COST_PER_M: '2',
    NEON_OUTPUT_COST_PER_M: '10',
    NEON_CACHED_INPUT_COST_PER_M: '0.5',
  });
  assert.deepEqual(pricing, { inputPerMillion: 2, outputPerMillion: 10, cachedInputPerMillion: 0.5 });
  assert.equal(parseUsagePricing({}), null);

  const tracker = createUsageTracker(pricing);
  // 100k input (40k cached, 60k uncached) -> 60k*2 + 40k*0.5 = $0.14
  // 5k output + 5k thoughts = 10k billable output -> 10k*10 = $0.10 => total $0.24
  const snap = tracker.record({
    promptTokenCount: 100_000,
    cachedContentTokenCount: 40_000,
    candidatesTokenCount: 5_000,
    thoughtsTokenCount: 5_000,
  });
  assert.equal(snap.requests, 1);
  assert.equal(snap.inputTokens, 100_000);
  assert.equal(snap.outputTokens, 5_000);
  assert.equal(snap.thoughtTokens, 5_000);
  assert.ok(Math.abs(snap.costUsd - 0.24) < 1e-9);
  assert.equal(formatUsageStats(snap), '↑100k ↓10k · $0.240');
  assert.equal(formatUsageStats(snap, { compact: true }), '$0.240');
  assert.equal(formatUsageDetail(snap), '↑100k in · ↓10k out (5k thoughts) · 40k cached · 110k total · 1 call · ~$0.240');

  const noCostTracker = createUsageTracker(null);
  const tokOnly = noCostTracker.record({ promptTokenCount: 12_400, candidatesTokenCount: 3_100 });
  assert.equal(tokOnly.costUsd, null);
  assert.equal(formatUsageStats(tokOnly), '↑12.4k ↓3.1k');

  const ctx = { tokens: 12_400, estimated: false };
  const wideWithCost = statusLine(ctx, { model: 'gemini-4-neon', effort: 'default', usage: snap, phase: 'Ready · auto · tg', width: 140 });
  assert.ok(wideWithCost.length <= 140);
  assert.ok(wideWithCost.includes('↑100k ↓10k · $0.240'));
  assert.match(wideWithCost, /Ready · auto · tg/);

  const midWithTokens = statusLine(ctx, { model: 'gemini-4-neon', effort: 'default', usage: tokOnly, phase: 'Ready', width: 95 });
  assert.ok(midWithTokens.length <= 95);
  assert.ok(midWithTokens.includes('Context  12,400 / 400k'));

  const eightyWithTokens = statusLine(ctx, { model: 'gemini-4-neon', effort: 'default', usage: tokOnly, phase: 'Ready · auto · tg', width: 79 });
  assert.ok(eightyWithTokens.length <= 79);
  assert.ok(eightyWithTokens.includes('ctx 12,400 / 400k'));
  assert.ok(eightyWithTokens.includes('↑12.4k ↓3.1k'));
  assert.match(midWithTokens, /↑12.4k ↓3.1k/);

  const term = process.env.TERM;
  process.env.TERM = 'xterm';
  t.after(() => {
    if (term === undefined) delete process.env.TERM;
    else process.env.TERM = term;
  });
  const output = Object.assign(new PassThrough(), { isTTY: true, rows: 24, columns: 100 });
  const footer = createStatusBar(output, ctx, { model: 'gemini-4-neon', effort: 'default', usage: tokOnly });
  t.after(() => footer.close());
  const read = () => output.read()?.toString() || '';
  assert.match(read(), /↑12.4k ↓3.1k/);

  footer.update(ctx, 'Ready · tg', { usage: snap });
  assert.ok(read().includes('↑100k ↓10k · $0.240'));
});

test('renderMarkdown formats headings, inline styles, lists, quotes, syntax-colored code/diffs, and tables with Chalk', async () => {
  const { stripVTControlCharacters } = await import('node:util');
  const { createMarkdownTerminalRenderer, renderMarkdown } = await import('./terminal.mjs');

  const sample = [
    '# Title',
    '## Overview',
    '### Details',
    '',
    'Updated **`ask_user`** with *italic* text, ~~old~~, snake_case_var, and [Docs](https://example.com).',
    '',
    '- First item',
    '  - Nested item',
    '- [x] Completed task',
    '- [ ] Pending task',
    '1. Step one',
    '> Quoted note with **emphasis**',
    '---',
    '',
    '```js',
    '// comment with const 123',
    'const msg = "hello"; // trailing',
    'return 42;',
    '```',
    '',
    '```diff',
    '@@ -1,2 +1,2 @@',
    '-old line',
    '+new line',
    '```',
    '',
    '| Flag | Default |',
    '| --- | --- |',
    '| `--telegram` | off |',
    '| **--confirm** | off |',
    '',
  ].join('\n');

  // Truecolor (Chalk level 3) emits 24-bit RGB escape sequences
  const truecolor = renderMarkdown(sample, { width: 80, colorLevel: 3 });
  assert.match(truecolor, /\x1b\[38;2;\d+;\d+;\d+m/);
  // Plain stripped text preserves clean readable structure
  const stripped = stripVTControlCharacters(truecolor);
  assert.ok(stripped.includes('Title'));
  assert.ok(stripped.includes('Overview'));
  assert.ok(stripped.includes('Details'));
  assert.ok(stripped.includes('Updated ask_user with italic text, old, snake_case_var, and Docs (https://example.com).'));
  assert.ok(stripped.includes('• First item'));
  assert.ok(stripped.includes('  ◦ Nested item'));
  assert.ok(stripped.includes('✓ Completed task'));
  assert.ok(stripped.includes('☐ Pending task'));
  assert.ok(stripped.includes('1. Step one'));
  assert.ok(stripped.includes('│ Quoted note with emphasis'));
  assert.ok(stripped.includes('╭─ js '));
  assert.ok(stripped.includes('│ // comment with const 123'));
  assert.ok(stripped.includes('│ const msg = "hello"; // trailing'));
  assert.ok(stripped.includes('╭─ diff '));
  assert.ok(stripped.includes('│ +new line'));
  assert.ok(stripped.includes('│ -old line'));
  assert.ok(stripped.includes('╰────'));

  // 16-color fallback (Chalk level 1) omits 24-bit sequences while keeping ANSI styling
  const basic = renderMarkdown(sample, { width: 80, colorLevel: 1 });
  assert.doesNotMatch(basic, /\x1b\[38;2;/);
  assert.match(basic, /\x1b\[/);

  // Verify table columns align cleanly after stripping ANSI escape codes
  const plainLines = stripped.split('\n');
  const headerLine = plainLines.find(l => l.includes('Flag') && l.includes('Default'));
  const dividerLine = plainLines.find(l => l.includes('─┼─'));
  const row1 = plainLines.find(l => l.includes('--telegram'));
  const row2 = plainLines.find(l => l.includes('--confirm'));
  assert.ok(headerLine && dividerLine && row1 && row2);
  assert.equal(headerLine.indexOf('│'), row1.indexOf('│'));
  assert.equal(row1.indexOf('│'), row2.indexOf('│'));
  assert.equal(headerLine.indexOf('│'), dividerLine.indexOf('┼'));

  // Streaming in tiny 3-char chunks produces identical output to single-shot rendering
  let streamed = '';
  const streamRenderer = createMarkdownTerminalRenderer({ write: c => { streamed += c; }, width: 80, colorLevel: 3 });
  for (let i = 0; i < sample.length; i += 3) {
    streamRenderer.write(sample.slice(i, i + 3));
  }
  streamRenderer.finish();
  assert.equal(streamed, truecolor);

  // color: false passes raw markdown through untouched (for piped/redirected stdout & NO_COLOR)
  assert.equal(renderMarkdown(sample, { color: false }), sample);
});
