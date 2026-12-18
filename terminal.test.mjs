import assert from 'node:assert/strict';
import { PassThrough, Writable } from 'node:stream';
import test from 'node:test';
import { stripVTControlCharacters } from 'node:util';
import { createActivityPanel, createStatusBar, formatReviewCard, formatShellCommand, statusLine, taskNotice, terminal } from './terminal.mjs';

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
  footer.update({ tokens: 200_000 }, 'Replying');
  assert.match(stripVTControlCharacters(read()), /━━━━━─────.*Replying/);

  output.rows = 10;
  output.columns = 32;
  output.emit('resize');
  assert.equal(footer.editorOutput.columns, 32);
  const resized = read();
  assert.match(resized, /\x1b\[1;9r[\s\S]*\x1b\[10;1H/);
  assert.match(stripVTControlCharacters(resized), /━━━━━─────/);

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
  const output = Object.assign(new PassThrough(), { isTTY: true, rows: 24, columns: 80, getColorDepth: () => 24 });
  const footer = createStatusBar(output, { tokens: 500 }, { model: 'gemini-4-neon', effort: 'default' });
  t.after(() => footer.close());
  const read = () => output.read()?.toString() || '';
  const initial = read();
  assert.match(stripVTControlCharacters(initial), /gemini-4-neon\s+·\s+effort: default\s+·\s+Context  ──────────\s+·\s+Ready/);
  // Model sky blue (#38BDF8), Ready green (#22C55E)
  assert.match(initial, /\x1b\[38;2;56;189;248mgemini-4-neon/);
  assert.match(initial, /\x1b\[38;2;34;197;94mReady/);

  footer.update({ tokens: 120_000 }, 'Ready · auto', { effort: 'high' });
  const updated = read();
  assert.match(stripVTControlCharacters(updated), /gemini-4-neon\s+·\s+effort: high\s+·\s+Context  ━━━───────\s+·\s+Ready · auto/);
  // High effort amber (#F59E0B) and low context fill green (#22C55E)
  assert.match(updated, /\x1b\[38;2;245;158;11mhigh/);
  assert.match(updated, /\x1b\[38;2;34;197;94m━━━/);

  // High context fill (>= 80%) turns red (#EF4444) and busy phase turns amber (#F59E0B)
  footer.update({ tokens: 360_000 }, 'Thinking', { effort: 'high' });
  const critical = read();
  assert.match(critical, /\x1b\[38;2;239;68;68m━━━━━━━━━/);
  assert.match(critical, /\x1b\[38;2;245;158;11mThinking/);
});

test('statusLine adapts gracefully across terminal widths', () => {
  const ctx = { tokens: 120_000, estimated: false };
  const wide = statusLine(ctx, { model: 'gemini-4-neon', effort: 'medium', phase: 'Ready · auto', width: 119 });
  assert.ok(wide.length <= 119);
  assert.equal(wide, 'gemini-4-neon  ·  effort: medium  ·  Context  ━━━───────  ·  Ready · auto');
  assert.equal(wide.includes('%'), false);
  assert.equal(wide.includes('tokens'), false);
  assert.equal(wide.includes('400k'), false);

  const standard = statusLine(ctx, { model: 'gemini-4-neon', effort: 'medium', phase: 'Ready · auto', width: 79 });
  assert.ok(standard.length <= 79);
  assert.equal(standard, 'gemini-4-neon  ·  effort: medium  ·  Context  ━━━───────  ·  Ready · auto');

  const narrow = statusLine(ctx, { model: 'gemini-4-neon', effort: 'medium', phase: 'Ready · auto', width: 49 });
  assert.ok(narrow.length <= 49);
  assert.equal(narrow, 'gemini-4-neon · effort: medium · ctx ━━━───────');

  const tiny = statusLine(ctx, { model: 'gemini-4-neon', effort: 'medium', phase: 'Ready · auto', width: 20 });
  assert.ok(tiny.length <= 20);
  assert.equal(tiny, 'ctx ━━━───────');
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
  assert.ok(!afterLog.includes('\x1b[0J'));
  assert.match(afterLog, /\r  1\/1  Read file  neon\.mjs\x1b\[K\n/);
  assert.match(afterLog, /you › draft follow-up/);

  live.writeReply('Hello ');
  const chunk1 = tty.read()?.toString() || '';
  assert.match(chunk1, /Hello \x1b\[K\n[\s\S]*you › draft follow-up/);

  live.writeReply('world!\nNext');
  const chunk2 = tty.read()?.toString() || '';
  // Moves up 1 row to overwrite previous partial "Hello " in-place without \x1b[0J wiping footer.
  assert.ok(!chunk2.includes('\x1b[0J'));
  assert.match(chunk2, /\x1b\[1A\r/);
  assert.match(chunk2, /Hello world!\x1b\[K\nNext\x1b\[K\n[\s\S]*you › draft follow-up/);

  live.writeLog('  done');
  const afterMidLog = tty.read()?.toString() || '';
  assert.match(afterMidLog, /Next\x1b\[K\n  done\x1b\[K\n[\s\S]*you › draft follow-up/);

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
    '  ▸ #1  fix the parser',
  );
  assert.equal(
    taskNotice('started', { id: 42, label: 'what are we working on?', source: 'telegram' }, plain),
    '  ➤ #42  what are we working on?',
  );
  assert.equal(
    taskNotice('queued', { id: 2, label: 'update README', position: 1 }, plain),
    '  ◌ #2 queued (#1) · update README',
  );
  assert.equal(
    taskNotice('queued', { id: 45, label: 'follow up', position: 1, source: 'telegram' }, plain),
    '  ◌ #45 queued (#1) ➤ · follow up',
  );
  assert.equal(
    taskNotice('dequeued', { id: 2, label: 'update README' }, plain),
    '  ▸ #2 (from queue)  update README',
  );
  assert.equal(
    taskNotice('started', { id: 3 }, plain),
    '  ▸ #3',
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
  assert.ok(midWithTokens.includes('Context  ──────────'));

  const eightyWithTokens = statusLine(ctx, { model: 'gemini-4-neon', effort: 'default', usage: tokOnly, phase: 'Ready · auto · tg', width: 79 });
  assert.ok(eightyWithTokens.length <= 79);
  assert.ok(eightyWithTokens.includes('ctx ──────────'));
  assert.ok(eightyWithTokens.includes('↑12.4k ↓3.1k'));
  assert.match(midWithTokens, /↑12.4k ↓3.1k/);

  const term = process.env.TERM;
  process.env.TERM = 'xterm';
  t.after(() => {
    if (term === undefined) delete process.env.TERM;
    else process.env.TERM = term;
  });
  const output = Object.assign(new PassThrough(), { isTTY: true, rows: 24, columns: 100, getColorDepth: () => 24 });
  const footer = createStatusBar(output, ctx, { model: 'gemini-4-neon', effort: 'default', usage: tokOnly });
  t.after(() => footer.close());
  const read = () => output.read()?.toString() || '';
  assert.match(stripVTControlCharacters(read()), /↑12\.4k ↓3\.1k/);

  footer.update(ctx, 'Ready · tg', { usage: snap });
  const withCost = read();
  assert.ok(stripVTControlCharacters(withCost).includes('↑100k ↓10k · $0.240'));
  assert.match(withCost, /\x1b\[38;2;52;211;153m\$0\.240/);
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

test('createChatInput triggers onEscape for standalone Esc while preserving draft text and ignoring ANSI sequences', async t => {
  const { setTimeout: delay } = await import('node:timers/promises');
  const { createChatInput } = await import('./terminal.mjs');
  const { createTurnQueue } = await import('./queue.mjs');
  const term = process.env.TERM;
  process.env.TERM = 'xterm';
  t.after(() => {
    if (term === undefined) delete process.env.TERM;
    else process.env.TERM = term;
  });

  const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {} });
  const output = Object.assign(new PassThrough(), { isTTY: true, rows: 24, columns: 80 });
  let escapeCount = 0;

  let turnQueue;
  const rl = createChatInput(input, output, {
    escapeCodeTimeout: 20,
    onEscape() {
      escapeCount++;
      turnQueue?.cancelActive({ clearQueue: false });
    },
  });
  t.after(() => rl.close());

  const ac = new AbortController();
  const promptDone = rl.question('you › ', { signal: ac.signal }).catch(() => {});

  // Type a draft, press arrow key, Alt+x, and bracketed paste — none should fire onEscape.
  input.write('hello');
  input.write('\x1b[A');
  input.write('\x1bx');
  input.write('\x1b[200~ world\x1b[201~');
  await delay(40);
  assert.equal(escapeCount, 0);
  assert.equal(rl.line, 'hello world');

  // Start an active background request and enqueue a second request.
  const cancelledIds = [];
  const completedIds = [];
  const startedFirst = Promise.withResolvers();
  turnQueue = createTurnQueue({
    async run(item, signal) {
      if (item.id === 1) {
        startedFirst.resolve();
        await new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      }
      completedIds.push(item.id);
    },
    onCancel(_err, item) {
      cancelledIds.push(item.id);
    },
  });

  turnQueue.enqueue({ label: 'first', parts: [{ text: 'first' }] });
  turnQueue.enqueue({ label: 'second', parts: [{ text: 'second' }] });
  await startedFirst.promise;

  // Press standalone ESC: cancels only the active request (#1), keeps draft text, lets #2 finish.
  input.write('\x1b');
  await delay(50);
  await turnQueue.waitForIdle();

  assert.equal(escapeCount, 1);
  assert.deepEqual(cancelledIds, [1]);
  assert.deepEqual(completedIds, [2]);
  assert.equal(rl.line, 'hello world');

  // While input is paused (e.g. during /voice), ESC does not fire onEscape.
  rl.pauseInput();
  input.write('\x1b');
  await delay(40);
  assert.equal(escapeCount, 1);
  rl.resumeInput();

  ac.abort('done');
  await promptDone;
});

test('createLiveTerminal updates a live block in-place above an active prompt and commits it cleanly', async t => {
  const { createInterface } = await import('node:readline/promises');
  const { createLiveTerminal } = await import('./terminal.mjs');
  const term = process.env.TERM;
  process.env.TERM = 'xterm';
  t.after(() => {
    if (term === undefined) delete process.env.TERM;
    else process.env.TERM = term;
  });

  const input = new PassThrough();
  const tty = Object.assign(new PassThrough(), { isTTY: true, rows: 24, columns: 80 });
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
  rl.write('next msg');
  while (tty.read() !== null) {}

  // Set 3-line live block above active prompt (in-place overwrite, no \x1b[0J)
  live.setLiveBlock(['  ╭─ Working', '  │ ▸ Read a.mjs', '  ╰────']);
  const out1 = tty.read()?.toString() || '';
  assert.ok(!out1.includes('\x1b[0J'));
  assert.match(out1, /╭─ Working\x1b\[K\n  │ ▸ Read a\.mjs\x1b\[K\n  ╰────\x1b\[K\n/);
  assert.match(out1, /you › next msg/);
  assert.equal(live.hasLiveBlock, true);

  // Update in-place: moves up 3 rows to overwrite previous block without wiping footer
  live.setLiveBlock(['  ╭─ Working · r2', '  │ ✓ read 2 files', '  ╰────']);
  const out2 = tty.read()?.toString() || '';
  assert.ok(!out2.includes('\x1b[0J'));
  assert.match(out2, /\x1b\[3A\r/);
  assert.match(out2, /✓ read 2 files/);
  assert.match(out2, /you › next msg/);

  // Commit collapses 3-line block into 1 permanent summary line and clears leftover rows with \x1b[2K
  live.commitLiveBlock(['  ✓ 2 steps · read 2 files · 0.4s']);
  const out3 = tty.read()?.toString() || '';
  assert.ok(!out3.includes('\x1b[0J'));
  assert.match(out3, /\x1b\[3A\r/);
  assert.match(out3, /✓ 2 steps · read 2 files · 0\.4s\x1b\[K\n/);
  assert.match(out3, /\x1b\[2K/);
  assert.match(out3, /you › next msg/);
  assert.equal(live.hasLiveBlock, false);

  ac.abort('done');
  await pendingPrompt;
});

test('createActivityPanel groups repetitive tool calls in-place and collapses into a single expandable summary', async () => {
  const { stripVTControlCharacters } = await import('node:util');
  const plain = terminal(new PassThrough());
  const snapshots = [];
  let committed = null;
  let cleared = 0;

  const mockLive = {
    canLiveRender: true,
    setLiveBlock(lines) { snapshots.push(lines.map(stripVTControlCharacters)); },
    commitLiveBlock(lines) { committed = lines.map(stripVTControlCharacters); },
    clearLiveBlock() { cleared++; },
  };
  const stored = [];
  const panel = createActivityPanel({
    live: mockLive,
    output: { columns: 90 },
    style: plain,
    taskId: 1,
    animate: true,
    rememberCollapsed(title, content) {
      stored.push({ id: stored.length + 1, title, content });
      return stored.length;
    },
  });

  panel.setPhase('Thinking', { round: 1 });
  const r1 = panel.startTool({ tool: 'read_file', path: 'a.mjs' });
  const r2 = panel.startTool({ tool: 'read_file', path: 'b.mjs', startLine: 10, endLine: 25 });
  const r3 = panel.startTool({ tool: 'read_file', path: 'c.mjs' });
  // Parallel in-flight tools collapse to 1 active line
  assert.ok(snapshots.at(-1).some(l => /Running 3 tools/.test(l)));

  panel.finishTool(r1, { tool: 'read_file', status: 'ok', path: 'a.mjs', bytes: 100, partial: false, startLine: 1, endLine: 5, durationMs: 4 });
  panel.finishTool(r2, { tool: 'read_file', status: 'ok', path: 'b.mjs', bytes: 200, partial: true, startLine: 10, endLine: 25, durationMs: 5 });
  panel.finishTool(r3, { tool: 'read_file', status: 'ok', path: 'c.mjs', bytes: 300, partial: false, startLine: 1, endLine: 12, durationMs: 6 });

  const s1 = panel.startTool({ tool: 'search_files', query: 'audit' });
  panel.finishTool(s1, { tool: 'search_files', status: 'ok', path: '.', query: 'audit', totalMatches: 8, filesScanned: 3, durationMs: 12 });

  const sh1 = panel.startTool({ tool: 'shell', command: 'npm test' });
  assert.ok(snapshots.at(-1).some(l => /3 reads · 1 search/.test(l)));
  assert.ok(snapshots.at(-1).some(l => /▸ Shell · npm test/.test(l)));
  panel.finishTool(sh1, { tool: 'shell', status: 'ok', command: 'npm test', exitCode: 0, durationMs: 400, filesChanged: 2 });

  // Pause & resume around interactive approval
  panel.pause();
  assert.equal(cleared, 1);
  panel.resume();

  // Collapse into a single summary line with /expand 1
  const res = panel.collapse({ status: 'ok' });
  assert.equal(res.expandId, 1);
  assert.equal(committed.length, 1);
  assert.match(committed[0], /✓ 5 steps · read 3 files · 1 search · 1 shell \(2 files changed\) · .* · \/expand 1/);
  assert.equal(stored.length, 1);
  assert.match(stored[0].content, /1\. \[read\]  a\.mjs/);
  assert.match(stored[0].content, /2\. \[read\]  b\.mjs:10-25/);
  assert.match(stored[0].content, /5\. \[shell: exit 0 · 2 files changed/);

  // Zero-step turn clears cleanly with no clutter
  let zeroCleared = 0;
  const zeroPanel = createActivityPanel({
    live: { canLiveRender: true, setLiveBlock() {}, commitLiveBlock() { throw Error('should not commit'); }, clearLiveBlock() { zeroCleared++; } },
    output: { columns: 80 },
    style: plain,
    animate: true,
  });
  zeroPanel.setPhase('Thinking');
  zeroPanel.collapse({ status: 'ok' });
  assert.equal(zeroCleared, 1);
});

test('formatReviewCard renders compact bordered cards for LGTM and issues with apply hint', async () => {
  const { stripVTControlCharacters } = await import('node:util');
  const out = new PassThrough();

  const lgtm = stripVTControlCharacters(formatReviewCard({
    verdict: 'lgtm',
    turnIds: [1],
    durationMs: 1800,
    body: 'Changes are clean.',
  }, { output: out, width: 80, color: false, showApplyHint: true }));
  assert.match(lgtm, /╭─ ◆ Reviewer  ✓ LGTM  codex · turn #1 · 1\.8s/);
  assert.match(lgtm, /│ Changes are clean\./);
  assert.equal(lgtm.includes('/review apply'), false);

  const issues = stripVTControlCharacters(formatReviewCard({
    verdict: 'issues',
    turnIds: [2, 3],
    durationMs: 4200,
    body: '- `app.mjs:10` edge case',
  }, { output: out, width: 80, color: false, showApplyHint: true }));
  assert.match(issues, /╭─ ◆ Reviewer  ⚠ Issues found  codex · turns #2-#3 · 4\.2s/);
  assert.match(issues, /Run \/review apply/);

  const autoApplied = stripVTControlCharacters(formatReviewCard({
    verdict: 'suggestions',
    turnIds: [4],
    durationMs: 1200,
    body: '- Consider caching',
    autoApplied: true,
    autoRound: 1,
    maxAutoRounds: 3,
  }, { output: out, width: 80, color: false, showApplyHint: true }));
  assert.match(autoApplied, /↻ Sent to Neon \(auto-review round 1\/3\)/);
  assert.equal(autoApplied.includes('Run /review apply'), false);

  const capped = stripVTControlCharacters(formatReviewCard({
    verdict: 'issues',
    turnIds: [5],
    durationMs: 1500,
    body: '- Still failing',
    autoApplied: false,
    autoLimitReached: true,
    autoRound: 3,
    maxAutoRounds: 3,
  }, { output: out, width: 80, color: false, showApplyHint: true }));
  assert.match(capped, /Auto-review limit reached \(3\/3\)\. Run \/review apply to continue\./);
});

test('createActivityPanel renders a slim borderless live block that adapts cleanly on resize', async () => {
  const { EventEmitter } = await import('node:events');
  const { stripVTControlCharacters } = await import('node:util');
  const plain = terminal(new PassThrough());
  const snapshots = [];
  const output = Object.assign(new EventEmitter(), { columns: 160 });

  const mockLive = {
    canLiveRender: true,
    setLiveBlock(lines) { snapshots.push(lines.map(stripVTControlCharacters)); },
    commitLiveBlock() {},
    clearLiveBlock() {},
  };

  const panel = createActivityPanel({
    live: mockLive,
    output,
    style: plain,
    taskId: 1,
    animate: true,
  });

  panel.setPhase('Thinking', { round: 3 });
  panel.finishTool(null, { tool: 'read_file', status: 'ok', path: 'docs/guide/destination-agent.md', bytes: 1200, partial: false, startLine: 1, endLine: 40, durationMs: 4 });
  panel.finishTool(null, { tool: 'search_files', status: 'ok', path: '.', query: 'calendar', totalMatches: 5, filesScanned: 2, durationMs: 8 });
  panel.finishTool(null, { tool: 'search_files', status: 'ok', path: '.', query: 'youtube', totalMatches: 3, filesScanned: 2, durationMs: 8 });
  panel.finishTool(null, { tool: 'list_directory', status: 'ok', path: '.', total: 12, durationMs: 2 });
  panel.finishTool(null, { tool: 'list_directory', status: 'ok', path: 'frontend/features/calendar', total: 8, durationMs: 2 });

  const wideLines = snapshots.at(-1);
  // Slim borderless layout: 1 status line + 1 breathing spacer line above prompt (no ╭─│╰ box chrome)
  assert.equal(wideLines.length, 2);
  assert.equal(wideLines[1], '');
  assert.match(wideLines[0], /#1 · Thinking · r3 · .*\(1 read · 2 searches · 2 lists\)/);
  assert.ok(!wideLines[0].includes('╭─') && !wideLines[0].includes('╰'));
  assert.ok(wideLines[0].length <= 158);

  // Active tool adds a single ▸ line and stays within width on resize down to 50 cols
  const activeKey = panel.startTool({ tool: 'read_file', path: 'frontend/features/calendar/very-long-component-name-for-resize-check.tsx' });
  assert.equal(snapshots.at(-1).length, 3);
  assert.ok(snapshots.at(-1)[1].includes('frontend/features/calendar'));

  output.columns = 50;
  output.emit('resize');
  const narrowLines = snapshots.at(-1);
  assert.equal(narrowLines.length, 3);
  for (const line of narrowLines) {
    assert.ok(line.length <= 50, `Expected <= 50 cols, got ${line.length}: ${line}`);
  }

  panel.finishTool(activeKey, { tool: 'read_file', status: 'ok', path: 'frontend/features/calendar/very-long-component-name-for-resize-check.tsx', bytes: 200, partial: false, startLine: 1, endLine: 10, durationMs: 3 });
  panel.collapse({ status: 'ok' });
  assert.equal(output.listenerCount('resize'), 0);
});

test('formatReviewCard uses full width, closes borders on every row, and wraps long ANSI-styled markdown cleanly', async () => {
  const { stripVTControlCharacters } = await import('node:util');
  const tty = Object.assign(new PassThrough(), { isTTY: true, columns: 150, getColorDepth: () => 24 });

  // Wide terminal (uses output.columns when width omitted)
  const wideCard = stripVTControlCharacters(formatReviewCard({
    verdict: 'suggestions',
    turnIds: [1, 2],
    durationMs: 3200,
    body: 'Short clean review note.',
  }, { output: tty, color: true, showApplyHint: true }));
  const wideLines = wideCard.split('\n');
  assert.equal(wideLines[0].length, 148);
  assert.ok(wideLines[0].startsWith('  ╭─ ') && wideLines[0].endsWith('╮'));
  assert.ok(wideLines.at(-1).startsWith('  ╰') && wideLines.at(-1).endsWith('╯'));
  for (const line of wideLines) {
    assert.equal(line.length, 148);
  }

  // Narrow width wraps long styled markdown lines inside closed borders without leaking ANSI styles
  const rawNarrow = formatReviewCard({
    verdict: 'issues',
    turnIds: [4],
    durationMs: 2100,
    body: 'This is a **very long bold review finding** that must wrap cleanly across multiple lines inside the box border.',
  }, { output: tty, width: 54, color: true, showApplyHint: true });
  const narrowLines = rawNarrow.split('\n');
  assert.ok(narrowLines.length >= 5);
  for (const line of narrowLines) {
    const plain = stripVTControlCharacters(line);
    assert.equal(plain.length, 52);
  }
  assert.ok(stripVTControlCharacters(narrowLines[0]).endsWith('╮'));
  assert.ok(stripVTControlCharacters(narrowLines.at(-1)).endsWith('╯'));
  for (const bodyLine of narrowLines.slice(1, -1)) {
    assert.ok(stripVTControlCharacters(bodyLine).endsWith(' │'));
  }
});

test('renderMarkdown scales code block borders and horizontal rules to terminal width', async () => {
  const { stripVTControlCharacters } = await import('node:util');
  const { renderMarkdown } = await import('./terminal.mjs');
  const out = Object.assign(new PassThrough(), { isTTY: true, columns: 140, getColorDepth: () => 24 });

  const rendered = stripVTControlCharacters(renderMarkdown('```js\nconst a = 1;\n```\n---', { output: out, colorLevel: 3 }));
  const lines = rendered.split('\n').filter(Boolean);
  assert.ok(lines[0].startsWith('╭─ js '));
  assert.equal(lines[0].length, 137);
  assert.equal(lines[2].length, 137);
  assert.equal(lines[3].length, 136);
});

test('status bar renders a coloured reviewer icon when activated and highlights it while actively reviewing', async t => {
  const { stripVTControlCharacters } = await import('node:util');
  const term = process.env.TERM;
  process.env.TERM = 'xterm-256color';
  t.after(() => {
    if (term === undefined) delete process.env.TERM;
    else process.env.TERM = term;
  });

  const output = Object.assign(new PassThrough(), {
    isTTY: true,
    rows: 24,
    columns: 100,
    getColorDepth: () => 24,
  });
  const footer = createStatusBar(output, { tokens: 500 }, {
    model: 'gemini-4-neon',
    effort: 'default',
    reviewer: '◈ codex',
    reviewerActive: false,
  });
  t.after(() => footer.close());
  const read = () => output.read()?.toString() || '';

  const initial = read();
  assert.match(stripVTControlCharacters(initial), /◈ codex/);
  // Vivid purple truecolor ANSI escape (#C084FC -> 192;132;252) on the icon
  assert.match(initial, /\x1b\[38;2;192;132;252m◈/);

  // Actively reviewing -> bold purple badge
  footer.update({ tokens: 500 }, 'Ready · auto', { reviewer: '◈ reviewing…', reviewerActive: true });
  const active = read();
  assert.match(stripVTControlCharacters(active), /◈ reviewing…/);
  assert.match(active, /\x1b\[1m\x1b\[38;2;192;132;252m◈ reviewing…/);

  // Disabled -> badge disappears cleanly
  footer.update({ tokens: 500 }, 'Ready · auto', { reviewer: '', reviewerActive: false });
  const off = read();
  assert.equal(stripVTControlCharacters(off).includes('◈'), false);
});

test('status bar renders a coloured Telegram icon alongside reviewer and highlights it when active', async t => {
  const { stripVTControlCharacters } = await import('node:util');
  const term = process.env.TERM;
  process.env.TERM = 'xterm-256color';
  t.after(() => {
    if (term === undefined) delete process.env.TERM;
    else process.env.TERM = term;
  });

  const output = Object.assign(new PassThrough(), {
    isTTY: true,
    rows: 24,
    columns: 110,
    getColorDepth: () => 24,
  });
  const footer = createStatusBar(output, { tokens: 500 }, {
    model: 'gemini-4-neon',
    effort: 'default',
    telegram: '➤ tg',
    telegramActive: false,
    reviewer: '◈ codex',
    reviewerActive: false,
  });
  t.after(() => footer.close());
  const read = () => output.read()?.toString() || '';

  const initial = read();
  assert.match(stripVTControlCharacters(initial), /➤ tg\s+·\s+◈ codex/);
  // Vivid Telegram blue truecolor ANSI escape (#2AABEE -> 42;171;238) on icon & label
  assert.match(initial, /\x1b\[38;2;42;171;238m➤/);
  // Reviewer purple (#C084FC -> 192;132;252) stays styled independently on the same bar
  assert.match(initial, /\x1b\[38;2;192;132;252m◈/);

  // Active Telegram turn -> bold Telegram blue badge
  footer.update({ tokens: 500 }, 'Telegram', { telegram: '➤ tg', telegramActive: true });
  const active = read();
  assert.match(active, /\x1b\[1m\x1b\[38;2;42;171;238m➤ tg/);

  // Disabled -> Telegram badge disappears while reviewer stays
  footer.update({ tokens: 500 }, 'Ready · auto', { telegram: '', telegramActive: false });
  const off = read();
  assert.equal(stripVTControlCharacters(off).includes('➤ tg'), false);
  assert.match(stripVTControlCharacters(off), /◈ codex/);

  // Executing plan -> coloured Plan progress bar with % appears on the status bar and disappears when stopped
  footer.update({ tokens: 500 }, 'Thinking', {
    plan: { running: true, done: 2, total: 5, percent: 40 },
  });
  const withPlan = read();
  assert.match(stripVTControlCharacters(withPlan), /Plan\s+━━━━────── 40%/);
  // Mint green (#34D399 -> 52;211;153) on filled plan bar & percentage
  assert.match(withPlan, /\x1b\[38;2;52;211;153m━━━━/);
  assert.match(withPlan, /\x1b\[38;2;52;211;153m40%/);

  footer.update({ tokens: 500 }, 'Ready · auto', { plan: null });
  const planOff = read();
  assert.equal(stripVTControlCharacters(planOff).includes('Plan'), false);
});

test('formatDiffPreview highlights unified diffs and truncates long diffs cleanly', async () => {
  const { stripVTControlCharacters } = await import('node:util');
  const { formatDiffPreview } = await import('./terminal.mjs');
  const tty = Object.assign(new PassThrough(), { isTTY: true, columns: 100, getColorDepth: () => 24 });

  const sample = [
    '--- a/app.js',
    '+++ b/app.js',
    '@@ -1,3 +1,3 @@',
    ' const a = 1;',
    '-const b = 2;',
    '+const b = 3;',
    ' const c = 4;',
  ].join('\n');

  const full = formatDiffPreview(sample, { maxLines: 20, output: tty });
  assert.equal(full.truncated, false);
  assert.equal(full.totalLines, 7);
  assert.match(full.text, /\x1b\[38;2;74;222;128m\+const b = 3;/);
  assert.match(full.text, /\x1b\[38;2;248;113;113m-const b = 2;/);

  const short = formatDiffPreview(sample, { maxLines: 4, output: tty });
  assert.equal(short.truncated, true);
  assert.match(stripVTControlCharacters(short.text), /\+3 more lines; press v to view full diff/);
});

test('createActivityPanel renders edit_file and write_file steps in live box and collapsed summary', async t => {
  const term = process.env.TERM;
  process.env.TERM = 'xterm-256color';
  t.after(() => { if (term === undefined) delete process.env.TERM; else process.env.TERM = term; });
  const { stripVTControlCharacters } = await import('node:util');
  const output = Object.assign(new PassThrough(), { isTTY: true, columns: 100, getColorDepth: () => 24 });
  const snapshots = [];
  const committed = [];
  const collapsedEntries = [];
  const fakeLive = {
    canLiveRender: true,
    setLiveBlock(lines) { snapshots.push(lines.map(l => stripVTControlCharacters(l))); },
    clearLiveBlock() {},
    commitLiveBlock(lines) { committed.push(lines.map(l => stripVTControlCharacters(l))); },
  };
  const panel = createActivityPanel({
    live: fakeLive,
    output,
    taskId: 7,
    label: 'Refactor helper',
    animate: true,
    rememberCollapsed(title, content) {
      collapsedEntries.push({ title, content });
      return collapsedEntries.length;
    },
  });

  const k1 = panel.startTool({ tool: 'write_file', path: 'src/util.mjs' });
  assert.ok(snapshots.at(-1).some(l => l.includes('Write · src/util.mjs')));
  panel.finishTool(k1, { tool: 'write_file', status: 'ok', path: 'src/util.mjs', change: 'added', lines: 12, durationMs: 5 });

  const k2 = panel.startTool({ tool: 'edit_file', path: 'src/app.mjs' });
  assert.ok(snapshots.at(-1).some(l => l.includes('Edit · src/app.mjs')));
  panel.finishTool(k2, { tool: 'edit_file', status: 'ok', path: 'src/app.mjs', change: 'modified', additions: 3, deletions: 1, replacements: 1, durationMs: 4 });

  panel.collapse({ status: 'ok' });
  assert.equal(committed.length, 1);
  assert.match(committed[0][0], /edited 1 file · wrote 1 file/);
  assert.match(collapsedEntries[0].content, /\[write\]  src\/util\.mjs \(added · 12 lines/);
  assert.match(collapsedEntries[0].content, /\[edit\]  src\/app\.mjs \(\+3\/-1/);
});

test('structured terminal replies indent and wrap prose/lists cleanly, and render turn dividers and thought summaries', async () => {
  const { stripVTControlCharacters } = await import('node:util');
  const { formatThoughtSummary, formatTurnDivider, renderMarkdown } = await import('./terminal.mjs');
  const plain = terminal(new PassThrough());

  // Turn divider scales cleanly to width
  const divider = stripVTControlCharacters(formatTurnDivider(new PassThrough(), { width: 62 }));
  assert.equal(divider, '─'.repeat(60));

  // Thought summary formats duration & tokens
  assert.equal(stripVTControlCharacters(formatThoughtSummary({ durationMs: 17000, thoughtTokens: 729, style: plain })), '▸ Thought for 17s, 729 tokens');
  assert.equal(stripVTControlCharacters(formatThoughtSummary({ durationMs: 3200, thoughtTokens: null, style: plain })), '▸ Thought for 3.2s');
  assert.equal(stripVTControlCharacters(formatThoughtSummary({ durationMs: 75000, thoughtTokens: 1420, style: plain })), '▸ Thought for 1m 15s, 1,420 tokens');

  // Zero-step activity panel emits thought summary when thinkingMs/thoughtTokens are supplied
  let committed = null;
  const panel = createActivityPanel({
    live: { canLiveRender: true, setLiveBlock() {}, commitLiveBlock(lines) { committed = lines.map(stripVTControlCharacters); }, clearLiveBlock() {} },
    output: { columns: 80 },
    style: plain,
    animate: true,
  });
  panel.setPhase('Thinking');
  const collapsed = panel.collapse({ status: 'ok', thinkingMs: 17000, thoughtTokens: 729 });
  assert.equal(collapsed.lines.length, 1);
  assert.deepEqual(committed, ['▸ Thought for 17s, 729 tokens']);

  // Indented + wrapped markdown keeps prose, hanging lists, headings, and code aligned at column 2
  const sample = [
    'No — we do not strictly need s10 right now because coexist_chain already validates the stack cleanly.',
    '## Why skipping makes sense',
    '',
    '1. First long numbered item that definitely wraps across multiple lines in a narrow sixty column terminal window.',
    '- Bullet item that also wraps across multiple lines so we verify hanging alignment.',
    '',
    '```js',
    'const ok = true;',
    '```',
  ].join('\n') + '\n';

  const rendered = stripVTControlCharacters(renderMarkdown(sample, {
    width: 60,
    colorLevel: 3,
    indent: '  ',
    wrap: true,
  }));
  const lines = rendered.split('\n');

  // Every non-empty line is indented by at least 2 spaces (column 2 answer margin)
  for (const l of lines) {
    if (l.length > 0) assert.ok(l.startsWith('  '), `Expected 2-space indent on: ${JSON.stringify(l)}`);
  }
  // Heading received automatic blank line separation from preceding paragraph
  const headingIdx = lines.findIndex(l => l.includes('Why skipping makes sense'));
  assert.ok(headingIdx > 0 && lines[headingIdx - 1] === '');
  // Numbered list wrapped continuation uses hanging indent ('     ')
  const numIdx = lines.findIndex(l => l.startsWith('  1. '));
  assert.ok(numIdx >= 0 && lines[numIdx + 1].startsWith('     '));
  // Bullet list wrapped continuation uses hanging indent ('    ')
  const bulletIdx = lines.findIndex(l => l.startsWith('  • '));
  assert.ok(bulletIdx >= 0 && lines[bulletIdx + 1].startsWith('    '));
  // Code block border indented at column 2
  assert.ok(lines.some(l => l.startsWith('  ╭─ js ')));
  assert.ok(lines.some(l => l.startsWith('  │ const ok = true;')));

  // NO_COLOR mode with explicit indent/wrap still structures text cleanly without ANSI codes
  const noColor = renderMarkdown('Hello world\n1. Item one\n', { width: 60, color: false, indent: '  ', wrap: true });
  assert.doesNotMatch(noColor, /\x1b\[/);
  assert.ok(noColor.includes('  Hello world\n  1. Item one\n'));

  // Wide terminal caps prose wrapping (~96 cols) while code blocks keep full width
  const { formatReplyHeader } = await import('./terminal.mjs');
  assert.equal(stripVTControlCharacters(formatReplyHeader(new PassThrough())), '◆ Neon');
  const wideSample = [
    'This is a long narrative paragraph designed to exceed one hundred and forty characters so that on an ultrawide two hundred column terminal it wraps at a comfortable reading measure.',
    '',
    '```js',
    'const wide = "' + 'x'.repeat(130) + '";',
    '```',
  ].join('\n') + '\n';
  const wideRendered = stripVTControlCharacters(renderMarkdown(wideSample, {
    width: 200,
    colorLevel: 3,
    indent: '  ',
    wrap: true,
  }));
  const wideLines = wideRendered.split('\n');
  const proseLines = wideLines.filter(l => l.includes('narrative') || l.includes('ultrawide') || l.includes('comfortable'));
  assert.ok(proseLines.length >= 2, 'Expected long prose to wrap on 200-col terminal');
  for (const pl of proseLines) {
    assert.ok(pl.length <= 98, `Expected prose line <= 98 cols, got ${pl.length}: ${pl}`);
  }
  const wideCodeLine = wideLines.find(l => l.includes('const wide ='));
  assert.ok(wideCodeLine && wideCodeLine.length > 130, 'Expected code block to keep full width without prose cap');
});

test('createStatusBar displays live background process rows below a divider and createActivityPanel renders live plan checklists', async t => {
  const term = process.env.TERM;
  process.env.TERM = 'xterm';
  t.after(() => { if (term === undefined) delete process.env.TERM; else process.env.TERM = term; });

  const { stripVTControlCharacters } = await import('node:util');
  const { formatBackgroundJobLine, formatElapsedClock, summarizeBackgroundCommand } = await import('./terminal.mjs');
  const plain = terminal(new PassThrough());

  assert.equal(formatElapsedClock(35981000), '09:59:41');
  assert.equal(
    summarizeBackgroundCommand(
      'CUDA_VISIBLE_DEVICES=0 PYTHONPATH=/media/alexander/Tank3/hope-experiments/hnet/venv2/lib/python3.13/site-packages /media/alexander/Tank3/hope-experiments/hnet/venv2/bin/python3 -u /media/alexander/Tank3/hope-experiments/hnet/train_sleep.py --lr 1e-4',
    ),
    'hnet/train_sleep.py --lr 1e-4 (gpu:0)',
  );
  assert.equal(
    summarizeBackgroundCommand('export HNET=/home/alex/hnet && python train.py --seed 9'),
    'train.py --seed 9',
  );
  assert.equal(
    summarizeBackgroundCommand('.venv/bin/python -u -m benchmarks.av_brain.run_phase3 --arms aco_dream_sleep --seeds 271'),
    'run_phase3 --arms aco_dream_sleep --seeds 271',
  );
  assert.equal(
    summarizeBackgroundCommand('.venv/bin/python -c "print(123)"'),
    'python -c "print(123)"',
  );

  const now = Date.now();
  const formatted = stripVTControlCharacters(formatBackgroundJobLine({
    id: 'bg-1',
    command: 'export HNET=/home/alex/hnet && python train.py --seed 9',
    startedAt: now - 35981000,
    status: 'running',
  }, { width: 70, style: plain, now }));
  assert.equal(formatted, '  ● bg-1 [09:59:41] train.py --seed 9');

  const failedFormatted = stripVTControlCharacters(formatBackgroundJobLine({
    id: 'bg-2',
    command: '.venv/bin/python -u -m benchmarks.av_brain.run_phase3 --seeds 42',
    startedAt: now - 120000,
    endedAt: now,
    status: 'failed',
    exitCode: 1,
  }, { width: 70, style: plain, now }));
  assert.ok(failedFormatted.startsWith('  ! bg-2 [00:02:00] run_phase3 --seeds 42'));
  assert.ok(failedFormatted.endsWith('exit 1'));
  assert.equal(failedFormatted.length, 70);

  // Status bar expands reservedRows for running jobs, caps at 3 bg rows, omits noisy "finished" count, and hides clean exited jobs during active runs
  let written = '';
  const tty = Object.assign(new PassThrough(), { isTTY: true, rows: 24, columns: 90 });
  tty.on('data', chunk => { written += chunk.toString('utf8'); });
  const bar = createStatusBar(tty, { tokens: 1000, estimated: false }, { model: 'gemini-4-neon', handleSigint: false });
  assert.equal(bar.reservedRows, 1);

  written = '';
  bar.update({ tokens: 1000, estimated: false }, 'Ready', {
    backgroundJobs: [
      { id: 'bg-1', pid: 101, command: 'python train_v7.py', startedAt: now - 125000, status: 'running' },
      { id: 'bg-2', pid: 102, command: 'python eval_v6.py', startedAt: now - 60000, status: 'running' },
      { id: 'bg-0', pid: 99, command: 'python old_stopped.py', startedAt: now - 7200000, endedAt: now - 3600000, status: 'stopped' },
    ],
  });
  // Old stopped job is excluded from tray rows -> 1 labelled divider + 2 running jobs + 1 status bar = 4 reserved rows
  assert.equal(bar.reservedRows, 4);
  assert.ok(written.includes('\x1b[1;20r'));
  const cleanOut = stripVTControlCharacters(written);
  assert.ok(cleanOut.includes('background · 2 running (/bg · Ctrl+O)'));
  assert.equal(cleanOut.includes('finished'), false);
  assert.ok(cleanOut.includes('● bg-1 [00:02:05] train_v7.py'));
  assert.ok(cleanOut.includes('● bg-2 [00:01:00] eval_v6.py'));
  assert.equal(cleanOut.includes('old_stopped.py'), false);

  // 6 running jobs cap to 2 shown rows + 1 overflow row (total 5 reserved rows instead of 8)
  written = '';
  bar.update({ tokens: 1000, estimated: false }, 'Ready', {
    backgroundJobs: Array.from({ length: 6 }, (_, i) => ({
      id: `bg-${105 - i}`,
      pid: 200 + i,
      command: `.venv/bin/python -u -m benchmarks.av_brain.run_phase3 --seeds ${42 + i}`,
      startedAt: now - 300000,
      status: 'running',
    })),
  });
  assert.equal(bar.reservedRows, 5);
  const cleanMany = stripVTControlCharacters(written);
  assert.ok(cleanMany.includes('background · 6 running (/bg · Ctrl+O)'));
  assert.ok(cleanMany.includes('bg-105'));
  assert.ok(cleanMany.includes('bg-104'));
  assert.equal(cleanMany.includes('bg-103'), false);
  assert.ok(cleanMany.includes('… +4 more running (/bg · Ctrl+O)'));

  // When only old finished jobs remain, tray collapses back to 1 status bar row
  written = '';
  bar.update({ tokens: 1000, estimated: false }, 'Ready', {
    backgroundJobs: [
      { id: 'bg-0', pid: 99, command: 'python old_stopped.py', startedAt: now - 7200000, endedAt: now - 3600000, status: 'stopped' },
    ],
  });
  assert.equal(bar.reservedRows, 1);
  assert.ok(written.includes('\x1b[1;23r'));
  bar.close();

  // Activity panel renders compact 1-line live plan progress with active step + spacer
  const snapshots = [];
  const panel = createActivityPanel({
    live: { canLiveRender: true, setLiveBlock(lines) { snapshots.push(lines.map(stripVTControlCharacters)); }, commitLiveBlock() {}, clearLiveBlock() {} },
    output: { columns: 80 },
    style: plain,
    animate: true,
    plan: [
      { step: 'Inspect real-book data', status: 'done' },
      { step: 'Build V8 continuous encoder', status: 'in_progress' },
      { step: 'Launch V8 training', status: 'pending' },
    ],
  });
  panel.setPhase('Thinking');
  const latest = snapshots.at(-1);
  assert.equal(latest.length, 3); // header + 1 compact plan line + breathing spacer
  assert.ok(latest[1].includes('⎿  Plan 1/3 · ● Build V8 continuous encoder'));
  assert.equal(latest[2], '');
  panel.collapse({ status: 'ok' });
});

test('createChatInput supports Shift+Enter newlines across Kitty CSI u, xterm modifyOtherKeys, Alt+Enter, Ctrl+J, and multiline cursor navigation', async t => {
  const { setTimeout: delay } = await import('node:timers/promises');
  const { createChatInput } = await import('./terminal.mjs');
  const term = process.env.TERM;
  process.env.TERM = 'xterm-256color';
  t.after(() => {
    if (term === undefined) delete process.env.TERM;
    else process.env.TERM = term;
  });

  const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {} });
  let outputText = '';
  const output = Object.assign(new Writable({
    decodeStrings: false,
    write(chunk, _enc, done) { outputText += chunk; done(); },
  }), { isTTY: true, rows: 24, columns: 80 });

  let escapeCount = 0;
  let sigintCount = 0;
  const rl = createChatInput(input, output, {
    escapeCodeTimeout: 20,
    onEscape() { escapeCount++; },
  });
  rl.on('SIGINT', () => { sigintCount++; });
  t.after(() => rl.close());

  // Enables bracketed paste, xterm modifyOtherKeys=1, and Kitty keyboard protocol flag 1
  assert.ok(outputText.includes('\x1b[?2004h'));
  assert.ok(outputText.includes('\x1b[>4;1m'));
  assert.ok(outputText.includes('\x1b[>1u'));

  // 1. Kitty CSI u Shift+Enter (\x1b[13;2u), split-chunk xterm modifyOtherKeys (\x1b[27;2;13~),
  //    Kitty event-type press + ignored release (\x1b[13;2:1u / \x1b[13;2:3u), Alt+Enter (\x1b\r), Ctrl+J (\n)
  const firstPrompt = rl.question('› ');
  input.write('line1');
  input.write('\x1b[13;2u'); // Kitty Shift+Enter
  input.write('line2');
  input.write('\x1b[27;2;'); // split-chunk xterm modifyOtherKeys Shift+Enter
  input.write('13~');
  input.write('line3');
  input.write('\x1b[13;2:1u\x1b[13;2:3u'); // Kitty Shift+Enter press + release (release ignored)
  input.write('line4');
  input.write('\x1b\r'); // Alt/Option+Enter
  input.write('line5');
  input.write('\n'); // Ctrl+J
  input.write('line6');
  await delay(30);
  assert.equal(rl.line, 'line1\nline2\nline3\nline4\nline5\nline6');
  assert.equal(escapeCount, 0);

  // Submit multiline message with Kitty plain Enter (\x1b[13u)
  input.write('\x1b[13u');
  const submitted1 = await firstPrompt;
  assert.equal(submitted1, 'line1\nline2\nline3\nline4\nline5\nline6');

  // 2. Mid-line Shift+Enter insertion + Up/Down vertical cursor navigation inside multiline draft
  const secondPrompt = rl.question('› ');
  input.write('alpha');
  input.write('\x1b[13;2u');
  input.write('beta');
  await delay(20);
  assert.equal(rl.line, 'alpha\nbeta');
  // Move up from end of "beta" (col 4) -> col 4 of "alpha" (before 'a'), insert '!'
  input.write('\x1b[A');
  input.write('!');
  // Move down back to "beta" -> insert '?'
  input.write('\x1b[B');
  input.write('?');
  await delay(20);
  assert.equal(rl.line, 'alph!a\nbeta?');

  // 3. Kitty Esc (\x1b[27u) fires onEscape immediately without fusing with following chars,
  //    and Kitty Ctrl+C (\x1b[99;5u) emits SIGINT cleanly!
  input.write('\x1b[27u');
  input.write('Z');
  input.write('\x1b[99;5u');
  await delay(20);
  assert.equal(escapeCount, 1);
  assert.equal(sigintCount, 1);
  assert.equal(rl.line, 'alph!a\nbeta?Z');

  // Submit with plain \r
  input.write('\r');
  const submitted2 = await secondPrompt;
  assert.equal(submitted2, 'alph!a\nbeta?Z');

  // 4. Closing cleanly disables Kitty protocol, modifyOtherKeys, and bracketed paste
  outputText = '';
  rl.close();
  assert.ok(outputText.includes('\x1b[<u'));
  assert.ok(outputText.includes('\x1b[>4;0m'));
  assert.ok(outputText.includes('\x1b[?2004l'));
});

test('renderTerminalBufferLines emulates tqdm carriage returns, preserves safe SGR colors, and handles backspaces', async () => {
  const { renderTerminalBufferLines } = await import('./terminal.mjs');
  const { sanitizeBackgroundDisplayChunk } = await import('./agent.mjs');

  // tqdm-style progress bar overwriting in place, including trailing \r without blanking active bar
  const tqdm = 'Starting train.py\nEpoch 1:  10%|#         |\rEpoch 1:  50%|#####     |\rEpoch 1: 100%|##########|\r';
  assert.deepEqual(renderTerminalBufferLines(tqdm, { preserveAnsi: false }), [
    'Starting train.py',
    'Epoch 1: 100%|##########|',
  ]);

  // Next update after \r replaces previous bar, then \n finalizes it and starts Epoch 2
  const multiEpoch = 'Epoch 1: 10%\rEpoch 1: 100% loss=0.42\nEpoch 2: 25% loss=0.31';
  assert.deepEqual(renderTerminalBufferLines(multiEpoch, { preserveAnsi: false }), [
    'Epoch 1: 100% loss=0.42',
    'Epoch 2: 25% loss=0.31',
  ]);

  // SGR colors preserved and terminated cleanly while cursor/OSC escapes are stripped
  const raw = '\x1b[2J\x1b]0;title\x07\x1b[32mEpoch 1\x1b[0m\r\x1b[32mEpoch 1: loss=0.19\r\nDone\x07';
  const sanitized = sanitizeBackgroundDisplayChunk(raw);
  assert.ok(!sanitized.includes('\x1b[2J'));
  assert.ok(!sanitized.includes('title'));
  assert.ok(!sanitized.includes('\x07'));
  const rendered = renderTerminalBufferLines(sanitized, { preserveAnsi: true });
  assert.equal(rendered.length, 2);
  assert.equal(rendered[0], '\x1b[32mEpoch 1: loss=0.19\x1b[0m');
  assert.equal(rendered[1], 'Done');

  // Backspace and tab handling
  assert.deepEqual(renderTerminalBufferLines('abc\bd\te'), ['abd    e']);
});

test('createStatusBar pins live background output tail, suspends/resumes cleanly, and createLiveTerminal buffers output while suspended', async t => {
  const { stripVTControlCharacters } = await import('node:util');
  const { createLiveTerminal } = await import('./terminal.mjs');
  const term = process.env.TERM;
  process.env.TERM = 'xterm-256color';
  t.after(() => { if (term === undefined) delete process.env.TERM; else process.env.TERM = term; });

  let written = '';
  const tty = Object.assign(new PassThrough(), { isTTY: true, rows: 24, columns: 90 });
  tty.on('data', chunk => { written += chunk.toString('utf8'); });
  const bar = createStatusBar(tty, { tokens: 1000, estimated: false }, { model: 'gemini-4-neon', handleSigint: false });
  t.after(() => bar.close());

  const now = Date.now();
  const job = { id: 'bg-1', pid: 4242, command: 'python train.py --epochs 10', startedAt: now - 5000, status: 'running' };
  written = '';
  bar.update({ tokens: 1000, estimated: false }, 'Ready', {
    backgroundJobs: [job],
    pinnedBgOutput: {
      job,
      maxLines: 4,
      lines: [
        'Epoch 1/10 loss=0.812',
        'Epoch 2/10 loss=0.534',
        'Epoch 3/10:  64%|██████    | 64/100 [00:05<00:03]',
      ],
    },
  });
  // 1 pinned divider + 3 preview lines + 1 status bar = 5 reserved rows
  assert.equal(bar.reservedRows, 5);
  const cleanPinned = stripVTControlCharacters(written);
  assert.ok(cleanPinned.includes('bg-1'));
  assert.ok(cleanPinned.includes('Epoch 3/10:  64%'));
  assert.ok(cleanPinned.includes('Ctrl+O watch'));

  // Suspending display releases scroll region and suppresses updates until resumed
  written = '';
  bar.suspendDisplay();
  assert.equal(bar.pinned, false);
  assert.equal(bar.reservedRows, 0);
  written = '';
  bar.update({ tokens: 200_000, estimated: false }, 'Thinking');
  assert.equal(written, '');
  bar.resumeDisplay();
  assert.equal(bar.pinned, true);
  assert.equal(bar.reservedRows, 5);
  assert.ok(stripVTControlCharacters(written).includes('Thinking'));
  assert.ok(stripVTControlCharacters(written).includes('━━━━━─────'));

  // Unpinning collapses back to standard background summary row (divider + 1 job + status bar = 3)
  bar.update({ tokens: 2000, estimated: false }, 'Ready', {
    backgroundJobs: [job],
    pinnedBgOutput: null,
  });
  assert.equal(bar.reservedRows, 3);

  // createLiveTerminal buffers writes while suspended (so alt-screen watch mode is never scribbled on)
  let outBuf = '';
  let errBuf = '';
  const fakeOut = Object.assign(new Writable({ decodeStrings: false, write(c, _e, d) { outBuf += c; d(); } }), { isTTY: true, rows: 24, columns: 80 });
  const fakeErr = Object.assign(new Writable({ decodeStrings: false, write(c, _e, d) { errBuf += c; d(); } }), { isTTY: true, rows: 24, columns: 80 });
  const live = createLiveTerminal({ stdout: fakeOut, stderr: fakeErr });
  t.after(() => live.close());
  live.suspend();
  assert.equal(live.suspended, true);
  live.writeLog('deferred log line');
  live.writeReply('deferred reply');
  assert.equal(errBuf, '');
  assert.equal(outBuf, '');
  live.resume();
  assert.equal(live.suspended, false);
  assert.ok(errBuf.includes('deferred log line'));
  assert.ok(outBuf.includes('deferred reply'));
});

test('createChatInput triggers onBgWatch on Ctrl+O (raw and Kitty CSI u) without corrupting draft', async t => {
  const { setTimeout: delay } = await import('node:timers/promises');
  const { createChatInput } = await import('./terminal.mjs');
  const term = process.env.TERM;
  process.env.TERM = 'xterm-256color';
  t.after(() => { if (term === undefined) delete process.env.TERM; else process.env.TERM = term; });

  const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {} });
  const output = Object.assign(new Writable({ decodeStrings: false, write(_c, _e, d) { d(); } }), { isTTY: true, rows: 24, columns: 80 });
  let watchCount = 0;
  const rl = createChatInput(input, output, {
    escapeCodeTimeout: 20,
    onBgWatch() { watchCount++; return true; },
  });
  t.after(() => rl.close());

  const q = rl.question('› ');
  input.write('draft text');
  input.write('\x0f'); // Ctrl+O raw
  input.write('\x1b[111;5u'); // Kitty Ctrl+O
  await delay(25);
  assert.equal(watchCount, 2);
  assert.equal(rl.line, 'draft text');
  input.write('\r');
  assert.equal(await q, 'draft text');
});

test('openBackgroundWatchView streams live updates, scrolls, switches jobs, pins, confirms stop, and restores screen on exit', async t => {
  const { stripVTControlCharacters } = await import('node:util');
  const { setTimeout: delay } = await import('node:timers/promises');
  const { openBackgroundWatchView } = await import('./terminal.mjs');
  const term = process.env.TERM;
  process.env.TERM = 'xterm-256color';
  t.after(() => { if (term === undefined) delete process.env.TERM; else process.env.TERM = term; });

  const input = Object.assign(new PassThrough(), { isTTY: true, isRaw: false, setRawMode(m) { this.isRaw = m; } });
  let screen = '';
  const output = Object.assign(new Writable({
    decodeStrings: false,
    write(chunk, _e, done) { screen += chunk; done(); },
  }), { isTTY: true, rows: 12, columns: 84 });

  const now = Date.now();
  const jobs = [
    { id: 'bg-1', pid: 1001, command: 'python train.py --lr 3e-4', startedAt: now - 10000, endedAt: null, status: 'running', managed: true, logFile: null },
    { id: 'bg-2', pid: 1002, command: 'python eval.py', startedAt: now - 5000, endedAt: null, status: 'running', managed: true, logFile: null },
  ];
  const outputs = {
    'bg-1': Array.from({ length: 15 }, (_, i) => `Step ${i + 1}: loss=${(1 / (i + 1)).toFixed(3)}`).join('\n') + '\nEpoch 1: 40%\rEpoch 1: 80%\r',
    'bg-2': 'Eval accuracy: 91.2%\n',
  };
  let pinnedId = null;
  let stoppedIds = [];
  let subListener = null;

  const viewer = openBackgroundWatchView({
    input,
    output,
    getJobs: () => jobs,
    getOutput: id => ({ ...jobs.find(j => j.id === id), output: outputs[id] || '', outputTruncated: false, source: 'pipe' }),
    subscribe: (_ref, fn) => { subListener = fn; return () => { subListener = null; }; },
    stopJob: id => {
      stoppedIds.push(id);
      const j = jobs.find(x => x.id === id);
      if (j) { j.status = 'stopped'; j.endedAt = Date.now(); }
      subListener?.({ event: 'status', job: j });
    },
    initialJobId: 'bg-1',
    isPinned: id => pinnedId === id,
    onTogglePin: id => { pinnedId = pinnedId === id ? null : id; },
    escapeCodeTimeout: 20,
  });

  // Entered alternate screen and rendered initial live progress bar
  assert.ok(screen.includes('\x1b[?1049h'));
  assert.ok(screen.includes('\x1b[?25l'));
  assert.ok(stripVTControlCharacters(screen).includes('Epoch 1: 80%'));
  assert.ok(stripVTControlCharacters(screen).includes('LIVE'));

  // Live output update streams in smoothly
  screen = '';
  outputs['bg-1'] += 'Epoch 1: 100% done!\n';
  subListener?.({ event: 'output', job: jobs[0] });
  await delay(50);
  assert.ok(stripVTControlCharacters(screen).includes('Epoch 1: 100% done!'));

  // Scrolling up switches to PAUSED; pressing 'f' returns to LIVE
  screen = '';
  input.write('k');
  await delay(20);
  assert.ok(stripVTControlCharacters(screen).includes('PAUSED'));
  screen = '';
  input.write('f');
  await delay(20);
  assert.ok(stripVTControlCharacters(screen).includes('LIVE'));

  // Pressing 'p' pins the active job
  screen = '';
  input.write('p');
  await delay(20);
  assert.equal(pinnedId, 'bg-1');
  assert.ok(stripVTControlCharacters(screen).includes('[pinned]'));

  // Pressing Tab switches to bg-2
  screen = '';
  input.write('\t');
  await delay(20);
  assert.ok(stripVTControlCharacters(screen).includes('bg-2'));
  assert.ok(stripVTControlCharacters(screen).includes('Eval accuracy: 91.2%'));

  // Pressing 'K' asks for confirmation; 'n' cancels; 'K' then 'y' stops bg-2
  screen = '';
  input.write('K');
  await delay(20);
  assert.ok(stripVTControlCharacters(screen).includes('Stop bg-2'));
  input.write('n');
  await delay(20);
  assert.deepEqual(stoppedIds, []);
  input.write('K');
  await delay(20);
  input.write('y');
  await delay(20);
  assert.deepEqual(stoppedIds, ['bg-2']);

  // Pressing 'q' exits watch mode and restores cursor + main screen
  screen = '';
  input.write('q');
  const res = await viewer.promise;
  assert.equal(res.jobId, 'bg-2');
  assert.equal(res.reason, 'user');
  assert.ok(screen.includes('\x1b[?25h\x1b[?1049l'));
  assert.equal(subListener, null);
});

test('statusLine and createStatusBar show compacted repo path across widths and createLiveTerminal.clearScreen clears and repaints footer', async t => {
  const { homedir } = await import('node:os');
  const { stripVTControlCharacters } = await import('node:util');
  const { createLiveTerminal } = await import('./terminal.mjs');
  const term = process.env.TERM;
  process.env.TERM = 'xterm-256color';
  t.after(() => { if (term === undefined) delete process.env.TERM; else process.env.TERM = term; });

  const repoPath = `${homedir()}/projects/deep/gemini-neon`;
  const ctx = { tokens: 12345, estimated: false };

  const wide = statusLine(ctx, { workspace: repoPath, model: 'gemini-4-neon', effort: 'medium', phase: 'Ready', width: 130 });
  assert.ok(wide.length <= 130);
  assert.ok(wide.startsWith('~/projects/deep/gemini-neon'));
  assert.ok(wide.includes('gemini-4-neon'));
  assert.ok(wide.includes('Ready'));

  const standard = statusLine(ctx, { workspace: repoPath, model: 'gemini-4-neon', effort: 'medium', phase: 'Ready', width: 80 });
  assert.ok(standard.length <= 80);
  assert.ok(standard.includes('gemini-neon'));
  assert.ok(standard.includes('gemini-4-neon'));

  const narrow = statusLine(ctx, { workspace: repoPath, model: 'gemini-4-neon', effort: 'medium', phase: 'Ready', width: 46 });
  assert.ok(narrow.length <= 46);
  assert.ok(narrow.includes('gemini-neon'));
  assert.ok(narrow.includes('──────────'));

  let written = '';
  const tty = Object.assign(new PassThrough(), { isTTY: true, rows: 24, columns: 120 });
  tty.on('data', chunk => { written += chunk.toString('utf8'); });
  const bar = createStatusBar(tty, ctx, { model: 'gemini-4-neon', workspace: repoPath, handleSigint: false });
  t.after(() => bar.close());
  assert.ok(stripVTControlCharacters(written).includes('~/projects/deep/gemini-neon'));

  // clearScreen clears viewport, resets live block, and repaints status bar footer
  const live = createLiveTerminal({ stdout: tty, stderr: tty, footer: bar });
  t.after(() => live.close());
  live.setLiveBlock(['ephemeral progress']);
  assert.equal(live.hasLiveBlock, true);
  written = '';
  live.clearScreen();
  assert.equal(live.hasLiveBlock, false);
  assert.ok(written.includes('\x1b[2J\x1b[H'));
  assert.ok(stripVTControlCharacters(written).includes('~/projects/deep/gemini-neon'));
});

test('SSH flicker prevention: single atomic write per live redraw, identical frame dedup, and coalesced editorOutput repaint', async t => {
  const { createInterface } = await import('node:readline/promises');
  const { createLiveTerminal, isSshSession } = await import('./terminal.mjs');
  const term = process.env.TERM;
  process.env.TERM = 'xterm-256color';
  t.after(() => { if (term === undefined) delete process.env.TERM; else process.env.TERM = term; });

  assert.equal(isSshSession({}), false);
  assert.equal(isSshSession({ SSH_CONNECTION: '1.2.3.4 5555 5.6.7.8 22' }), true);
  assert.equal(isSshSession({ SSH_TTY: '/dev/pts/0' }), true);

  const writes = [];
  const tty = Object.assign(new Writable({
    decodeStrings: false,
    write(chunk, _enc, done) { writes.push(chunk); done(); },
  }), { isTTY: true, rows: 24, columns: 80 });
  const input = new PassThrough();
  const footer = createStatusBar(tty, { tokens: 100 }, { model: 'gemini-4-neon', handleSigint: false });
  const rl = createInterface({ input, output: footer.editorOutput, terminal: true });
  const live = createLiveTerminal({ stdout: tty, stderr: tty, footer, rl });
  t.after(() => { live.close(); rl.close(); footer.close(); });

  const ac = new AbortController();
  const q = rl.question('you › ', { signal: ac.signal }).catch(() => {});
  live.setPromptVisible(true);
  rl.write('abc');

  // 1. Live block update emits ONE single atomic write with zero \x1b[0J
  writes.length = 0;
  live.setLiveBlock(['  ╭─ Thinking', '  │ step 1', '  ╰────']);
  assert.equal(writes.length, 1);
  assert.ok(writes[0].startsWith('\x1b[?2026h'));
  assert.ok(writes[0].endsWith('\x1b[?2026l'));
  assert.ok(!writes[0].includes('\x1b[0J'));

  // 2. Identical live block update is skipped completely (zero bytes over SSH)
  writes.length = 0;
  live.setLiveBlock(['  ╭─ Thinking', '  │ step 1', '  ╰────']);
  assert.equal(writes.length, 0);

  // 3. Shrinking live block emits ONE single write and clears extra rows with \x1b[2K (never \x1b[0J)
  writes.length = 0;
  live.setLiveBlock(['  ╭─ Done']);
  assert.equal(writes.length, 1);
  assert.ok(!writes[0].includes('\x1b[0J'));
  assert.ok(writes[0].includes('\x1b[2K'));

  // 4. Direct readline \x1b[0J on editorOutput coalesces with footer repaint into ONE single write
  writes.length = 0;
  footer.editorOutput.write('\x1b[0J');
  assert.equal(writes.length, 1);
  assert.match(writes[0], /^\x1b\[0J\x1b7\x1b\[24;1H/);

  ac.abort('done');
  await q;
});

test('createChatInput onTab toggles steer/queue prompt mode via refreshPrompt without losing draft text', async t => {
  const { setTimeout: delay } = await import('node:timers/promises');
  const { createChatInput, createLiveTerminal } = await import('./terminal.mjs');
  const term = process.env.TERM;
  process.env.TERM = 'xterm-256color';
  t.after(() => { if (term === undefined) delete process.env.TERM; else process.env.TERM = term; });

  const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {} });
  let written = '';
  const tty = Object.assign(new Writable({
    decodeStrings: false,
    write(chunk, _enc, done) { written += chunk; done(); },
  }), { isTTY: true, rows: 24, columns: 80 });
  const footer = createStatusBar(tty, { tokens: 100 }, { model: 'gemini-4-neon', handleSigint: false });

  let mode = 'steer';
  let live = null;
  let rl = null;
  rl = createChatInput(input, tty, {
    editorOutput: footer.editorOutput,
    escapeCodeTimeout: 20,
    onTab() {
      mode = mode === 'steer' ? 'queue' : 'steer';
      rl.setPrompt(mode === 'queue' ? 'queue › ' : 'steer › ');
      live.refreshPrompt();
      return true;
    },
  });
  live = createLiveTerminal({ stdout: tty, stderr: tty, footer, rl });
  t.after(() => { live.close(); rl.close(); footer.close(); });

  const q = rl.question('steer › ');
  live.setPromptVisible(true);
  input.write('add unit tests');
  await delay(15);
  assert.equal(rl.line, 'add unit tests');

  // Press Tab -> toggles to queue › in-place without inserting a tab character
  written = '';
  input.write('\t');
  await delay(15);
  assert.equal(mode, 'queue');
  assert.equal(rl.line, 'add unit tests');
  assert.ok(written.includes('queue › add unit tests'));
  assert.ok(!written.includes('\x1b[0J'));

  // Press Kitty Tab -> toggles back to steer ›
  written = '';
  input.write('\x1b[9u');
  await delay(15);
  assert.equal(mode, 'steer');
  assert.equal(rl.line, 'add unit tests');
  assert.ok(written.includes('steer › add unit tests'));

  // Press Tab + Enter -> submits in queue mode with intact text
  input.write('\t\r');
  assert.equal(await q, 'add unit tests');
  assert.equal(mode, 'queue');
});

test('persistent prompt history saves/loads newest-first with secret filtering, and notifyTerminal emits OSC 9 or BEL', async t => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const {
    appendPromptHistory,
    createChatInput,
    defaultHistoryPath,
    loadPromptHistory,
    notifyTerminal,
  } = await import('./terminal.mjs');

  // 1. defaultHistoryPath respects env overrides and opt-outs
  assert.equal(defaultHistoryPath({ NEON_HISTORY_FILE: 'off' }), null);
  assert.equal(defaultHistoryPath({ NEON_HISTORY_FILE: '0' }), null);
  assert.ok(defaultHistoryPath({}).endsWith('/.neon/history'));

  // 2. Persist multiline + single-line entries, deduplicate adjacent, skip secrets, newest-first order
  const dir = await mkdtemp(join(tmpdir(), 'neon-hist-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const histPath = join(dir, 'history');

  assert.equal(appendPromptHistory(histPath, 'first prompt'), true);
  assert.equal(appendPromptHistory(histPath, 'first prompt'), true); // adjacent dup ignored
  assert.equal(appendPromptHistory(histPath, 'line 1\nline 2'), true);
  assert.equal(appendPromptHistory(histPath, 'GEMINI_API_KEY=sk-secret-123'), false); // secret skipped
  assert.equal(appendPromptHistory(histPath, 'my token secret', { redact: s => s.replace('secret', '[redacted]') }), false);

  const loaded = loadPromptHistory(histPath);
  assert.deepEqual(loaded, ['line 1\nline 2', 'first prompt']);

  // createChatInput loads persisted history into readline
  const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {} });
  const output = Object.assign(new Writable({ decodeStrings: false, write(_c, _e, d) { d(); } }), { isTTY: true, rows: 24, columns: 80 });
  const rl = createChatInput(input, output, { history: loaded });
  t.after(() => rl.close());
  assert.deepEqual(rl.history, ['line 1\nline 2', 'first prompt']);

  // 3. notifyTerminal emits OSC 9 on direct Ghostty/iTerm2, plain BEL in tmux/SSH, no-op when disabled
  let out = '';
  const tty = Object.assign(new Writable({ decodeStrings: false, write(c, _e, d) { out += c; d(); } }), { isTTY: true });
  assert.equal(notifyTerminal(tty, 'Neon: bg-1 done', { enabled: true, env: { TERM_PROGRAM: 'ghostty' } }), true);
  assert.equal(out, '\x1b]9;Neon: bg-1 done\x07');

  out = '';
  assert.equal(notifyTerminal(tty, 'Neon: bg-1 done', { enabled: true, env: { TERM_PROGRAM: 'ghostty', TMUX: '/tmp/tmux-1000/default,1,0' } }), true);
  assert.equal(out, '\x07');

  out = '';
  assert.equal(notifyTerminal(tty, 'Neon: bg-1 done', { enabled: false, env: { TERM_PROGRAM: 'ghostty' } }), false);
  assert.equal(out, '');
});

test('createLiveTerminal clears prompt text on every streamed stdout line when stdout !== stderr and preserves liveRows across refreshPrompt', async t => {
  const { createInterface } = await import('node:readline/promises');
  const { createLiveTerminal } = await import('./terminal.mjs');
  const term = process.env.TERM;
  process.env.TERM = 'xterm-256color';
  t.after(() => { if (term === undefined) delete process.env.TERM; else process.env.TERM = term; });

  // Minimal cell-accurate virtual TTY buffer shared by distinct stdout & stderr streams
  const screen = [''];
  let row = 0;
  let col = 0;
  let saved = { row: 0, col: 0 };
  const ensureRow = r => { while (screen.length <= r) screen.push(''); };
  const feed = chunk => {
    const s = String(chunk);
    for (let i = 0; i < s.length; ) {
      if (s[i] === '\x1b') {
        if (s[i + 1] === '7') { saved = { row, col }; i += 2; continue; }
        if (s[i + 1] === '8') { row = saved.row; col = saved.col; ensureRow(row); i += 2; continue; }
        const csi = s.slice(i).match(/^\x1b\[(\??)([0-9;]*)([A-Za-z])/);
        if (csi) {
          const [, priv, params, cmd] = csi;
          const n = Number(params.split(';')[0]) || 0;
          if (!priv) {
            if (cmd === 'A') { row = Math.max(0, row - (n || 1)); }
            else if (cmd === 'B') { row += (n || 1); ensureRow(row); }
            else if (cmd === 'G') { col = Math.max(0, (n || 1) - 1); }
            else if (cmd === 'H') {
              const [rStr, cStr] = params.split(';');
              row = Math.max(0, (Number(rStr) || 1) - 1);
              col = Math.max(0, (Number(cStr) || 1) - 1);
              ensureRow(row);
            } else if (cmd === 'K') {
              ensureRow(row);
              if (n === 2) screen[row] = '';
              else if (n === 0) screen[row] = screen[row].slice(0, col);
            } else if (cmd === 'J') {
              ensureRow(row);
              if (n === 0) {
                screen[row] = screen[row].slice(0, col);
                for (let r = row + 1; r < screen.length; r++) screen[r] = '';
              }
            }
          }
          i += csi[0].length;
          continue;
        }
        i += 2;
        continue;
      }
      if (s[i] === '\r') { col = 0; i++; continue; }
      if (s[i] === '\n') { row++; col = 0; ensureRow(row); i++; continue; }
      ensureRow(row);
      const line = screen[row];
      const padded = col > line.length ? line + ' '.repeat(col - line.length) : line;
      screen[row] = padded.slice(0, col) + s[i] + padded.slice(col + 1);
      col++;
      i++;
    }
  };

  const makeStream = () => Object.assign(new Writable({
    decodeStrings: false,
    write(c, _e, d) { feed(c); d(); },
  }), { isTTY: true, rows: 24, columns: 80 });

  const fakeStdout = makeStream();
  const fakeStderr = makeStream();
  const input = new PassThrough();
  const footer = createStatusBar(fakeStderr, { tokens: 100 }, { model: 'gemini-4-neon', handleSigint: false });
  const rl = createInterface({ input, output: footer.editorOutput, terminal: true });
  const live = createLiveTerminal({ stdout: fakeStdout, stderr: fakeStderr, footer, rl });
  t.after(() => {
    live.close();
    rl.close();
    footer.close();
  });

  // Start with a visible prompt + user draft on screen
  rl.setPrompt('steer › ');
  rl.line = 'my draft';
  rl.cursor = rl.line.length;
  rl.prompt(true);
  live.setPromptVisible(true);

  // Stream lines including blank lines and short lines (< prompt length) via separate stdout
  live.writeReply('Hello world\n');
  live.writeReply('\n');
  live.writeReply('Hi\n');
  live.writeReply('\n');
  live.writeReply('Done.\n');
  live.endReply();

  const visibleAboveFooter = screen.slice(0, 23).map(l => l.trimEnd());
  const promptOccurrences = visibleAboveFooter.filter(l => l.includes('steer ›'));
  assert.equal(promptOccurrences.length, 1, `Expected prompt once, got: ${JSON.stringify(visibleAboveFooter)}`);
  assert.deepEqual(visibleAboveFooter.slice(0, 6), [
    'Hello world',
    '',
    'Hi',
    '',
    'Done.',
    'steer › my draft',
  ]);

  // Live block + refreshPrompt() (e.g. Tab toggle) must NOT orphan the live block above the prompt
  live.setLiveBlock(['╭─ Thinking ─╮', '│ step 1     │', '╰────────────╯']);
  rl.setPrompt('queue › ');
  live.refreshPrompt();
  live.commitLiveBlock(['✓ Done (1 step)']);

  const afterCommit = screen.slice(0, 23).map(l => l.trimEnd());
  assert.equal(afterCommit.some(l => l.includes('Thinking')), false, `Orphaned live block found: ${JSON.stringify(afterCommit)}`);
  assert.equal(afterCommit.filter(l => l.includes('queue ›')).length, 1);
  assert.deepEqual(afterCommit.slice(0, 7), [
    'Hello world',
    '',
    'Hi',
    '',
    'Done.',
    '✓ Done (1 step)',
    'queue › my draft',
  ]);

  // Submitting a queued message while a 4-row ActivityPanel is visible lifts the prompt & notice cleanly ABOVE the single panel
  rl.line = '';
  rl.cursor = 0;
  live.setLiveBlock([
    '  ╭─ ⠹ #22 · Thinking · round 3 ─╮',
    '  │ ✓ edited 3 files             │',
    '  │ ✓ shell (ok): npm test       │',
    '  ╰──────────────────────────────╯',
  ]);
  const qPromise = rl.question('queue › ');
  live.setPromptVisible(true);
  input.write('test 123\r');
  const submitted = await qPromise;
  assert.equal(submitted, 'test 123');
  live.onPromptSubmitted(submitted);
  live.writeLog('  ◌ #23 queued (#1) · test 123');
  live.setLiveBlock([
    '  ╭─ ⠸ #22 · Receiving · r3 ─╮',
    '  │ ✓ edited 3 files         │',
    '  │ ✓ shell (ok): npm test   │',
    '  ╰──────────────────────────╯',
  ]);
  rl.setPrompt('steer › ');
  rl.prompt(true);
  live.setPromptVisible(true);

  const afterQueue = screen.slice(0, 23).map(l => l.trimEnd());
  assert.equal(afterQueue.filter(l => l.includes('╭─')).length, 1, `Expected single ActivityPanel, got: ${JSON.stringify(afterQueue)}`);
  assert.equal(afterQueue.filter(l => l.includes('╰─')).length, 1, `Expected single bottom border, got: ${JSON.stringify(afterQueue)}`);
  const queuedIdx = afterQueue.findIndex(l => l.includes('◌ #23 queued (#1) · test 123'));
  const panelTopIdx = afterQueue.findIndex(l => l.includes('╭─ ⠸ #22 · Receiving'));
  const steerIdx = afterQueue.findIndex(l => l.includes('steer ›'));
  assert.ok(queuedIdx >= 0 && panelTopIdx > queuedIdx && steerIdx > panelTopIdx, `Bad ordering: ${JSON.stringify(afterQueue)}`);
});

test('completeSlashCommand and formatSlashSuggestionsLine autocomplete commands, subcommands, and dynamic /bg job IDs', async () => {
  const { completeSlashCommand, formatSlashSuggestionsLine } = await import('./terminal.mjs');
  const plain = terminal(new PassThrough());

  // Unique command match adds trailing space if command takes arguments, none otherwise
  const planMatch = completeSlashCommand('/pl');
  assert.equal(planMatch.kind, 'command');
  assert.equal(planMatch.candidates.length, 1);
  assert.equal(planMatch.candidates[0].value, '/plan ');

  const clearMatch = completeSlashCommand('/cl');
  assert.equal(clearMatch.candidates.length, 1);
  assert.equal(clearMatch.candidates[0].value, '/clear');

  // Ambiguous prefix returns LCP and all matching candidates
  const revMatch = completeSlashCommand('/r');
  assert.equal(revMatch.lcp, '/re');
  assert.deepEqual(revMatch.candidates.map(c => c.label), ['/review', '/resume']);

  // Subcommand completion (including trailing space for subcommands that expect an argument)
  const planRun = completeSlashCommand('/plan r');
  assert.equal(planRun.kind, 'subcommand');
  assert.equal(planRun.candidates[0].value, '/plan run');

  const planEdit = completeSlashCommand('/plan e');
  assert.equal(planEdit.candidates[0].value, '/plan edit ');

  // 3rd-token static & dynamic argument completion
  const revAuto = completeSlashCommand('/review auto ');
  assert.equal(revAuto.kind, 'arg');
  assert.deepEqual(revAuto.candidates.map(c => c.label), ['on', 'off', 'issues', 'all']);

  // /telegram command & subcommand completion
  const tgCmd = completeSlashCommand('/te');
  assert.equal(tgCmd.kind, 'command');
  assert.equal(tgCmd.candidates.length, 1);
  assert.equal(tgCmd.candidates[0].value, '/telegram ');
  const tgSub = completeSlashCommand('/telegram o');
  assert.equal(tgSub.kind, 'subcommand');
  assert.deepEqual(tgSub.candidates.map(c => c.label), ['on', 'off']);

  const bgWatch = completeSlashCommand('/bg watch bg-', {
    getDynamicArgs: (cmd, sub) => (cmd === '/bg' && sub === 'watch' ? ['bg-12', 'bg-47'] : []),
  });
  assert.equal(bgWatch.kind, 'arg');
  assert.deepEqual(bgWatch.candidates.map(c => c.value), ['/bg watch bg-12', '/bg watch bg-47']);

  // Non-slash lines return null
  assert.equal(completeSlashCommand('hello world'), null);

  // Suggestions bar formats compactly within width
  const bar = stripVTControlCharacters(formatSlashSuggestionsLine(revMatch.candidates, 1, { width: 80, style: plain }));
  assert.match(bar, /\/review · \/resume/);
  assert.match(bar, /\(Tab\)/);
});

test('inputBackgroundCode picks subtle theme-aware backgrounds by color level and COLORFGBG', async () => {
  const { inputBackgroundCode } = await import('./terminal.mjs');
  const fakeTty = { isTTY: true };

  assert.equal(inputBackgroundCode(fakeTty, { colorLevel: 3, env: {} }), '\x1b[48;2;42;48;60m');
  assert.equal(inputBackgroundCode(fakeTty, { colorLevel: 2, env: {} }), '\x1b[48;5;236m');
  assert.equal(inputBackgroundCode(fakeTty, { colorLevel: 1, env: {} }), '');
  assert.equal(inputBackgroundCode(fakeTty, { colorLevel: 0, env: {} }), '');

  // Light terminal themes via COLORFGBG (bg 7 or 15)
  assert.equal(inputBackgroundCode(fakeTty, { colorLevel: 3, env: { COLORFGBG: '0;15' } }), '\x1b[48;2;238;242;247m');
  assert.equal(inputBackgroundCode(fakeTty, { colorLevel: 2, env: { COLORFGBG: '0;7' } }), '\x1b[48;5;254m');
  assert.equal(inputBackgroundCode(fakeTty, { colorLevel: 3, env: { COLORFGBG: '15;0' } }), '\x1b[48;2;42;48;60m');
});

test('createChatInput paints full-width subtle input background without bleeding into screen, live blocks, or status bar', async t => {
  const { setTimeout: delay } = await import('node:timers/promises');
  const { createChatInput, createLiveTerminal } = await import('./terminal.mjs');
  const term = process.env.TERM;
  process.env.TERM = 'xterm-256color';
  t.after(() => { if (term === undefined) delete process.env.TERM; else process.env.TERM = term; });

  const COLS = 20;
  const ROWS = 10;
  const BG = '48;2;42;48;60';
  const BG_SEQ = `\x1b[${BG}m`;

  // Cell + background-attribute virtual terminal emulator (including BCE and pending-wrap semantics)
  const makeRow = () => Array.from({ length: COLS }, () => ({ ch: ' ', bg: '' }));
  const grid = Array.from({ length: ROWS }, makeRow);
  let row = 0;
  let col = 0;
  let pendingWrap = false;
  let activeBg = '';
  let saved = { row: 0, col: 0, bg: '' };

  const applySgr = params => {
    const parts = params === '' ? ['0'] : params.split(';');
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i] === '' ? 0 : Number(parts[i]);
      if (p === 0 || p === 49) activeBg = '';
      else if ((p >= 40 && p <= 47) || (p >= 100 && p <= 107)) activeBg = String(p);
      else if (p === 38) {
        const mode = Number(parts[i + 1]);
        i += mode === 2 ? 4 : mode === 5 ? 2 : 0;
      } else if (p === 48) {
        const mode = Number(parts[i + 1]);
        if (mode === 5) { activeBg = `48;5;${parts[i + 2]}`; i += 2; }
        else if (mode === 2) { activeBg = `48;2;${parts[i + 2]};${parts[i + 3]};${parts[i + 4]}`; i += 4; }
      }
    }
  };
  const ensureRow = r => { while (grid.length <= r) grid.push(makeRow()); };
  const feed = chunk => {
    const s = String(chunk);
    for (let i = 0; i < s.length; ) {
      if (s[i] === '\x1b') {
        if (s[i + 1] === '7') { saved = { row, col, bg: activeBg }; i += 2; continue; }
        if (s[i + 1] === '8') { row = saved.row; col = saved.col; activeBg = saved.bg; pendingWrap = false; i += 2; continue; }
        if (s[i + 1] === 'D') { row = Math.min(ROWS - 1, row + 1); pendingWrap = false; i += 2; continue; }
        const csi = s.slice(i).match(/^\x1b\[([?>=<]?)([0-9;]*)([A-Za-z~])/);
        if (csi) {
          const [, priv, params, cmd] = csi;
          const n = Number(params.split(';')[0]) || 0;
          if (!priv) {
            if (cmd === 'm') { applySgr(params); }
            else if (cmd === 'A') { row = Math.max(0, row - (n || 1)); pendingWrap = false; }
            else if (cmd === 'B') { row = Math.min(ROWS - 1, row + (n || 1)); pendingWrap = false; }
            else if (cmd === 'C') { col = Math.min(COLS - 1, col + (n || 1)); pendingWrap = false; }
            else if (cmd === 'D') { col = Math.max(0, col - (n || 1)); pendingWrap = false; }
            else if (cmd === 'G') { col = Math.max(0, Math.min(COLS - 1, (n || 1) - 1)); pendingWrap = false; }
            else if (cmd === 'H') {
              const [rStr, cStr] = params.split(';');
              row = Math.max(0, Math.min(ROWS - 1, (Number(rStr) || 1) - 1));
              col = Math.max(0, Math.min(COLS - 1, (Number(cStr) || 1) - 1));
              pendingWrap = false;
            } else if (cmd === 'K') {
              ensureRow(row);
              const start = n === 2 ? 0 : col;
              // Simulate a NON-BCE terminal (Apple Terminal / tmux / screen): EL always uses default bg ''.
              // Input rows must still paint full window width via explicit padded spaces!
              for (let c = start; c < COLS; c++) grid[row][c] = { ch: ' ', bg: '' };
              pendingWrap = false;
            } else if (cmd === 'J') {
              ensureRow(row);
              if (n === 0) {
                for (let c = col; c < COLS; c++) grid[row][c] = { ch: ' ', bg: '' };
                for (let r = row + 1; r < ROWS; r++) {
                  for (let c = 0; c < COLS; c++) grid[r][c] = { ch: ' ', bg: '' };
                }
              }
              pendingWrap = false;
            }
          }
          i += csi[0].length;
          continue;
        }
        i += 2;
        continue;
      }
      if (s[i] === '\r') { col = 0; pendingWrap = false; i++; continue; }
      if (s[i] === '\n') { row = Math.min(ROWS - 1, row + 1); col = 0; pendingWrap = false; i++; continue; }
      if (pendingWrap) { row = Math.min(ROWS - 1, row + 1); col = 0; pendingWrap = false; }
      ensureRow(row);
      grid[row][col] = { ch: s[i], bg: activeBg };
      if (col === COLS - 1) pendingWrap = true;
      else col++;
      i++;
    }
  };
  const rowText = r => grid[r].map(cell => cell.ch).join('').trimEnd();
  const rowAllBg = (r, expected) => grid[r].every(cell => cell.bg === expected);

  const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {} });
  const tty = Object.assign(new Writable({
    decodeStrings: false,
    write(chunk, _enc, done) { feed(chunk); done(); },
  }), { isTTY: true, rows: ROWS, columns: COLS });

  const footer = createStatusBar(tty, { tokens: 100 }, { model: 'neon', handleSigint: false });
  const rl = createChatInput(input, tty, {
    editorOutput: footer.editorOutput,
    inputBackground: BG_SEQ,
    escapeCodeTimeout: 20,
  });
  const live = createLiveTerminal({ stdout: tty, stderr: tty, footer, rl });
  t.after(() => { live.close(); rl.close(); footer.close(); });

  assert.equal(rl.inputBackground, BG_SEQ);

  // 1. Prompt with an embedded \x1b[0m and an RGB fg containing 0 & 49 still tints the entire row
  const q1 = rl.question('\x1b[38;2;0;49;255m›\x1b[0m ');
  live.setPromptVisible(true);
  assert.equal(activeBg, '', 'terminal bg must reset immediately after prompt render');
  assert.equal(rowText(0), '›');
  assert.equal(rowAllBg(0, BG), true, 'prompt row should be tinted full-width');
  assert.equal(rowAllBg(1, ''), true, 'rows below prompt must stay default background');
  assert.equal(rowAllBg(ROWS - 1, ''), true, 'pinned status bar must stay default background');

  // 2. Typing across exact column boundary (20 chars total) preserves col 20 char & tints wrapped row
  input.write('123456789012345678'); // "› " (2) + 18 = 20 exact!
  await delay(15);
  assert.equal(activeBg, '');
  assert.equal(rowText(0), '› 123456789012345678', 'exact-column char at col 20 must not be erased by EL');
  assert.equal(rowAllBg(0, BG), true);
  assert.equal(rowAllBg(1, BG), true, 'wrapped continuation row should be tinted full-width');
  assert.equal(rowAllBg(2, ''), true);

  // Continue typing on row 2 (fast path)
  input.write('xy');
  await delay(15);
  assert.equal(activeBg, '');
  assert.equal(rowText(1), 'xy');
  assert.equal(rowAllBg(1, BG), true);

  // 3. Live block rendered above prompt has default bg, prompt below remains tinted, no bleed
  live.setLiveBlock(['  working...']);
  assert.equal(activeBg, '');
  assert.equal(rowText(0), '  working...');
  assert.equal(rowAllBg(0, ''), true, 'live block must stay default background');
  assert.equal(rowText(1), '› 123456789012345678');
  assert.equal(rowAllBg(1, BG), true);
  assert.equal(rowText(2), 'xy');
  assert.equal(rowAllBg(2, BG), true);
  assert.equal(rowAllBg(3, ''), true);

  // 4. Submit while live block is active: lifted submitted prompt keeps subtle bg, live block stays default bg
  input.write('\r');
  const submitted1 = await q1;
  assert.equal(submitted1, '123456789012345678xy');
  live.onPromptSubmitted(submitted1);
  assert.equal(activeBg, '');
  assert.equal(rowText(0), '› 123456789012345678');
  assert.equal(rowAllBg(0, BG), true);
  assert.equal(rowText(1), 'xy');
  assert.equal(rowAllBg(1, BG), true);
  assert.equal(rowText(2), '  working...');
  assert.equal(rowAllBg(2, ''), true);

  // 5. Clear prompt wipes tinted row cleanly back to default background
  live.clearLiveBlock();
  const ac = new AbortController();
  const q2 = rl.question('› ', { signal: ac.signal }).catch(() => {});
  live.setPromptVisible(true);
  input.write('alpha\x1b[13;2ubeta'); // Shift+Enter multiline
  await delay(15);
  assert.equal(rowText(2), '› alpha');
  assert.equal(rowAllBg(2, BG), true);
  assert.equal(rowText(3), 'beta');
  assert.equal(rowAllBg(3, BG), true);

  live.clearPrompt();
  assert.equal(activeBg, '');
  assert.equal(rowAllBg(2, ''), true, 'cleared prompt row 1 must return to default background');
  assert.equal(rowAllBg(3, ''), true, 'cleared prompt row 2 must return to default background');
  ac.abort('done');
  await q2;
});

test('createChatInput respects inputBackground: false opt-out', async t => {
  const { createChatInput } = await import('./terminal.mjs');
  const term = process.env.TERM;
  process.env.TERM = 'xterm-256color';
  t.after(() => { if (term === undefined) delete process.env.TERM; else process.env.TERM = term; });

  const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {} });
  let out = '';
  const output = Object.assign(new Writable({
    decodeStrings: false,
    write(chunk, _enc, done) { out += chunk; done(); },
  }), { isTTY: true, rows: 24, columns: 80 });

  const rl = createChatInput(input, output, { inputBackground: false });
  t.after(() => rl.close());
  assert.equal(rl.inputBackground, '');
  const q = rl.question('› ');
  input.write('hello\r');
  assert.equal(await q, 'hello');
  assert.ok(!out.includes('\x1b[48;'), 'disabled inputBackground must not emit background SGR codes');
});

test('createChatInput handles multi-chunk multiline refresh (Bun / Node 26+ "| " continuation lines) without duplicating rows on delete', async t => {
  const { createChatInput, createLiveTerminal } = await import('./terminal.mjs');
  const term = process.env.TERM;
  process.env.TERM = 'xterm-256color';
  t.after(() => { if (term === undefined) delete process.env.TERM; else process.env.TERM = term; });

  const COLS = 20;
  const ROWS = 14;
  const BG = '48;2;42;48;60';
  const BG_SEQ = `\x1b[${BG}m`;

  const grid = Array.from({ length: ROWS }, () => Array.from({ length: COLS }, () => ({ ch: ' ', bg: '' })));
  let row = 0;
  let col = 0;
  let saved = { row: 0, col: 0 };
  let activeBg = '';
  let pendingWrap = false;
  let scrollTop = 0;
  let scrollBot = ROWS - 1;
  const scrollUp = () => {
    for (let r = scrollTop; r < scrollBot; r++) grid[r] = grid[r + 1];
    grid[scrollBot] = Array.from({ length: COLS }, () => ({ ch: ' ', bg: '' }));
  };
  const newline = () => {
    if (row === scrollBot) scrollUp();
    else row = Math.min(ROWS - 1, row + 1);
    pendingWrap = false;
  };
  const feed = chunk => {
    const s = String(chunk);
    let i = 0;
    while (i < s.length) {
      if (s[i] === '\x1b') {
        if (s[i + 1] === '7') { saved = { row, col }; i += 2; continue; }
        if (s[i + 1] === '8') { row = saved.row; col = saved.col; pendingWrap = false; i += 2; continue; }
        if (s[i + 1] === 'D') { newline(); i += 2; continue; }
        if (s[i + 1] === '[') {
          const m = s.slice(i + 2).match(/^([0-9;?]*)([A-Za-z])/);
          if (m) {
            const [, params, cmd] = m;
            const nums = params ? params.split(';').map(Number) : [];
            if (cmd === 'm') {
              const parts = params ? params.split(';') : ['0'];
              for (let j = 0; j < parts.length; j++) {
                const p = parts[j] === '' ? 0 : Number(parts[j]);
                if (p === 48 && parts[j + 1] === '2') { activeBg = parts.slice(j, j + 5).join(';'); j += 4; }
                else if (p === 38 && parts[j + 1] === '2') { j += 4; }
                else if (p === 0 || p === 49) activeBg = '';
              }
            } else if (cmd === 'r') {
              scrollTop = params ? (nums[0] || 1) - 1 : 0;
              scrollBot = params ? (nums[1] || ROWS) - 1 : ROWS - 1;
              row = 0; col = 0; pendingWrap = false;
            } else if (cmd === 'H') {
              row = Math.max(0, Math.min(ROWS - 1, (nums[0] || 1) - 1));
              col = Math.max(0, Math.min(COLS - 1, (nums[1] || 1) - 1));
              pendingWrap = false;
            } else if (cmd === 'G') {
              col = Math.max(0, Math.min(COLS - 1, (nums[0] || 1) - 1));
              pendingWrap = false;
            } else if (cmd === 'A') {
              row = Math.max(scrollTop, row - (nums[0] || 1));
              pendingWrap = false;
            } else if (cmd === 'B') {
              row = Math.min(scrollBot, row + (nums[0] || 1));
              pendingWrap = false;
            } else if (cmd === 'K') {
              const start = (nums[0] || 0) === 2 ? 0 : col;
              for (let c = start; c < COLS; c++) grid[row][c] = { ch: ' ', bg: '' };
              pendingWrap = false;
            } else if (cmd === 'J' && (nums[0] || 0) === 0) {
              for (let c = col; c < COLS; c++) grid[row][c] = { ch: ' ', bg: '' };
              for (let r = row + 1; r < ROWS; r++) {
                for (let c = 0; c < COLS; c++) grid[r][c] = { ch: ' ', bg: '' };
              }
              pendingWrap = false;
            }
            i += 2 + m[0].length;
            continue;
          }
        }
        i++;
        continue;
      }
      if (s[i] === '\r') { col = 0; pendingWrap = false; i++; continue; }
      if (s[i] === '\n') { newline(); i++; continue; }
      if (pendingWrap) { col = 0; newline(); }
      grid[row][col] = { ch: s[i], bg: activeBg };
      if (col === COLS - 1) pendingWrap = true;
      else col++;
      i++;
    }
  };
  const rowText = r => grid[r].map(cell => cell.ch).join('').trimEnd();
  const rowAllBg = (r, expected) => grid[r].every(cell => cell.bg === expected);

  const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {} });
  const tty = Object.assign(new Writable({
    decodeStrings: false,
    write(chunk, _enc, done) { feed(chunk); done(); },
  }), { isTTY: true, rows: ROWS, columns: COLS });

  const footer = createStatusBar(tty, { tokens: 100 }, { model: 'neon', handleSigint: false });
  const rl = createChatInput(input, tty, {
    editorOutput: footer.editorOutput,
    inputBackground: BG_SEQ,
    escapeCodeTimeout: 20,
  });
  const live = createLiveTerminal({ stdout: tty, stderr: tty, footer, rl });
  t.after(() => { live.close(); rl.close(); footer.close(); });

  const prompt = '▎ › ';
  let prevRows = 0;
  // Simulate Bun / Node 26+ readline [kRefreshLine]() for multiline input:
  // writes "<prompt><line0>" then "\n| <line_i>" per continuation line, plus " " when lineCols === 0.
  const bunRefresh = (line, cursorRowOverride = null, cursorColOverride = null) => {
    const lines = line.split('\n');
    let lineRows = Math.ceil((prompt.length + lines[0].length) / COLS) || 1;
    for (let i = 1; i < lines.length; i++) {
      const w = 2 + lines[i].length;
      if (i < lines.length - 1) lineRows += Math.ceil(w / COLS) || 1;
      else lineRows += Math.floor(w / COLS);
    }
    const lastW = 2 + lines[lines.length - 1].length;
    const lineCols = lastW % COLS;
    const targetRow = cursorRowOverride ?? lineRows;
    const targetCol = cursorColOverride ?? lineCols;

    if (prevRows > 0) rl.output.write(`\x1b[${prevRows}A`);
    rl.output.write('\x1b[1G');
    rl.output.write('\x1b[0J');
    rl.output.write(prompt + lines[0]);
    for (let i = 1; i < lines.length; i++) {
      rl.output.write(`\n| ${lines[i]}`);
    }
    if (lineCols === 0) rl.output.write(' ');
    rl.output.write(`\x1b[${targetCol + 1}G`);
    const diff = lineRows - targetRow;
    if (diff > 0) rl.output.write(`\x1b[${diff}A`);
    prevRows = targetRow;
    rl.prevRows = targetRow;
  };

  const p1 = 'first paragraph wrapping across two full rows!!';
  let p3 = 'second para crossing 20col boundary!';
  bunRefresh(`${p1}\n\n${p3}`);
  assert.equal(rl.getMultilinePrefix(), '| ');

  // Repeatedly delete characters (crossing exact 20-col boundary as p3 shrinks)
  for (let k = 0; k < 20; k++) {
    p3 = p3.slice(0, -1);
    bunRefresh(`${p1}\n\n${p3}`);
  }

  assert.equal(activeBg, '', 'background SGR must reset after every multiline refresh');
  assert.equal(rowText(0), '▎ › first paragraph');
  assert.equal(rowText(1), 'wrapping across two');
  assert.equal(rowText(2), 'full rows!!');
  assert.equal(rowText(3), '|');
  assert.equal(rowText(4), `| ${p3}`);
  assert.equal(rowText(5), '', 'no stale or duplicated prompt lines below last row');
  for (let r = 0; r <= 4; r++) {
    assert.equal(rowAllBg(r, BG), true, `row ${r} should be tinted full-width`);
  }
  assert.equal(rowAllBg(5, ''), true, 'row below prompt must keep default background');
  assert.equal(row, 4);

  // Exact-column-width last continuation line triggers wrap-space padding cleanly
  const exactP3 = '123456789012345678'; // "| " (2) + 18 = 20 exact!
  bunRefresh(`${p1}\n\n${exactP3}`);
  assert.equal(rowText(4), `| ${exactP3}`);
  assert.equal(rowAllBg(4, BG), true);
  assert.equal(rowAllBg(5, BG), true, 'exact-width continuation wrap row must be tinted full-width');
  assert.equal(rowAllBg(6, ''), true);
  assert.equal(row, 5);
  assert.equal(col, 0);

  // Live terminal clearPrompt accounts for "| " continuation width when wiping rows
  rl.setPrompt(prompt);
  rl.line = `${p1}\n\n${exactP3}`;
  live.setPromptVisible(true);
  live.clearPrompt();
  for (let r = 0; r <= 5; r++) {
    assert.equal(rowText(r), '', `cleared row ${r} must be empty`);
    assert.equal(rowAllBg(r, ''), true, `cleared row ${r} must have default background`);
  }
});

test('createActivityPanel shows Telegram source badge and in-flight background_job wait status', async () => {
  const plain = terminal(new PassThrough());
  const snapshots = [];
  const stored = [];
  const panel = createActivityPanel({
    live: {
      canLiveRender: true,
      setLiveBlock(lines) { snapshots.push(lines.map(stripVTControlCharacters)); },
      commitLiveBlock() {},
      clearLiveBlock() {},
    },
    output: { columns: 100 },
    style: plain,
    taskId: 56,
    label: 'yes',
    source: 'telegram',
    animate: true,
    rememberCollapsed(title, content) {
      stored.push({ title, content });
      return stored.length;
    },
  });

  panel.setPhase('Thinking · round 21', { round: 21 });
  assert.ok(snapshots.at(-1)[0].includes('#56 · ➤ tg · Thinking · round 21'));

  const bgKey = panel.startTool({ tool: 'background_job', action: 'wait', jobId: 'bg-18', matchRegex: 'done' });
  assert.ok(snapshots.at(-1).some(l => l.includes('▸ Bg · wait bg-18 (/done/)')));
  panel.finishTool(bgKey, { tool: 'background_job', status: 'ok', action: 'wait', jobId: 'bg-18', durationMs: 75000 });
  panel.collapse({ status: 'ok' });

  assert.equal(stored.length, 1);
  assert.match(stored[0].content, /1\. \[bg: wait bg-18\] \(1m 15s\)/);
});

test('formatResumedPreview displays the last lines from a resumed session cleanly', async () => {
  const { formatResumedPreview } = await import('./terminal.mjs');
  const out = new PassThrough();
  out.columns = 80;

  // 1. Long reply is sliced to its trailing lines with an omitted-lines hint
  const manyLines = Array.from({ length: 20 }, (_, i) => `Line ${i + 1}: progress update`).join('\n');
  const longPreview = stripVTControlCharacters(formatResumedPreview({
    recentTurns: [
      { userText: 'older prompt', reply: 'older reply', status: 'completed', actionCount: 1 },
      { userText: 'check training run', reply: manyLines, status: 'completed', actionCount: 2 },
    ],
  }, { output: out, width: 80, maxLines: 14 }));

  assert.match(longPreview, /── Previous session ─+/);
  assert.match(longPreview, /▎ › check training run/);
  assert.match(longPreview, /◆ Neon/);
  assert.match(longPreview, /… \(\d+ earlier lines\)/);
  assert.match(longPreview, /Line 20: progress update/);
  assert.doesNotMatch(longPreview, /Line 1: progress update/);

  // 2. Short latest turn leaves room to also show the previous exchange
  const shortPreview = stripVTControlCharacters(formatResumedPreview({
    recentTurns: [
      { userText: 'first ask', reply: 'first answer', status: 'completed', actionCount: 0 },
      { userText: 'second ask', reply: 'second answer', status: 'completed', actionCount: 0 },
    ],
  }, { output: out, width: 80, maxLines: 16 }));

  assert.match(shortPreview, /▎ › first ask/);
  assert.match(shortPreview, /first answer/);
  assert.match(shortPreview, /▎ › second ask/);
  assert.match(shortPreview, /second answer/);

  // 3. Summary-only resumed session falls back to summary tail
  const summaryPreview = stripVTControlCharacters(formatResumedPreview({
    recentTurns: [],
    summaryPreview: 'Summary intro\nFinal conclusion from earlier work.',
  }, { output: out, width: 80 }));

  assert.match(summaryPreview, /── Previous session \(summary\)/);
  assert.match(summaryPreview, /Final conclusion from earlier work\./);
});

test('renderSparkline, formatTrainingSparklineLine, and createStatusBar activate a 1-line sparkline during training runs', async t => {
  const { renderSparkline, formatTrainingSparklineLine } = await import('./terminal.mjs');
  const term = process.env.TERM;
  process.env.TERM = 'xterm-256color';
  t.after(() => { if (term === undefined) delete process.env.TERM; else process.env.TERM = term; });

  assert.equal(renderSparkline([3.0, 2.5, 2.0, 1.5, 1.0], 10), '█▆▅▃▁');
  assert.equal(renderSparkline([1.5, 1.5, 1.5], 10), '▄▄▄');
  assert.equal(renderSparkline([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 5).length, 5);

  const plain = terminal(new PassThrough());
  const training = {
    active: true,
    primary: {
      key: 'loss',
      label: 'loss',
      values: [2.8, 2.4, 2.1, 1.85, 1.62, 1.48, 1.423],
      current: 1.423,
      first: 2.8,
      min: 1.381,
      max: 2.8,
      count: 42,
      lowerIsBetter: true,
      isPercent: false,
      diverged: false,
    },
    secondary: {
      key: 'val_loss',
      label: 'val',
      values: [2.9, 2.5, 2.1, 1.75, 1.582],
      current: 1.582,
      first: 2.9,
      min: 1.55,
      max: 2.9,
      count: 5,
      lowerIsBetter: true,
      isPercent: false,
      diverged: false,
    },
    progress: { kind: 'step', current: 420, total: 1000, percent: 42 },
    lr: '1.2e-4',
    rate: '4.8k tok/s',
  };

  // Wide, medium, and narrow widths all fit cleanly on a single line
  const wide = stripVTControlCharacters(formatTrainingSparklineLine(training, { width: 140, style: plain }));
  assert.match(wide, /loss 1\.423 ↓ [▁▂▃▄▅▆▇█]+/);
  assert.match(wide, /step 420\/1000 [━─]+ 42%/);
  assert.match(wide, /val 1\.582 [▁▂▃▄▅▆▇█]+/);
  assert.match(wide, /\(min 1\.381\)/);
  assert.match(wide, /lr 1\.2e-4/);
  assert.match(wide, /4\.8k tok\/s/);
  assert.ok(wide.length <= 140);

  const narrow = stripVTControlCharacters(formatTrainingSparklineLine(training, { width: 52, style: plain }));
  assert.match(narrow, /loss 1\.423 ↓ [▁▂▃▄▅▆▇█]+/);
  assert.ok(narrow.length <= 52, `narrow sparkline overflowed 52 cols: "${narrow}" (${narrow.length})`);

  // Status bar reserves +1 row for active training job sparkline right beneath the job line
  const out = new PassThrough();
  out.isTTY = true;
  out.rows = 24;
  out.columns = 120;
  let captured = '';
  out.on('data', chunk => { captured += chunk.toString('utf8'); });

  const now = Date.now();
  const bar = createStatusBar(out, { tokens: 1000 }, {
    model: 'gemini-4-neon',
    handleSigint: false,
    backgroundJobs: [
      { id: 'bg-18', status: 'running', command: 'torchrun train.py', startedAt: now - 5000, training },
    ],
  });
  t.after(() => bar.close());

  // 1 divider + 1 job row + 1 sparkline row + 1 status bar row = 4 reserved rows -> scroll region 1..20
  assert.match(captured, /\x1b\[1;20r/);
  const plainFrame = stripVTControlCharacters(captured);
  assert.match(plainFrame, /bg-18/);
  assert.match(plainFrame, /loss 1\.423 ↓/);
  assert.match(plainFrame, /420\/1000/);
});

test('formatQueuedItemLine and createStatusBar pile queued and steer messages at the bottom alongside background trays', async t => {
  const term = process.env.TERM;
  process.env.TERM = 'xterm-256color';
  t.after(() => { if (term === undefined) delete process.env.TERM; else process.env.TERM = term; });

  const { stripVTControlCharacters } = await import('node:util');
  const { formatQueuedItemLine, createLiveTerminal, createChatInput } = await import('./terminal.mjs');
  const plain = terminal(new PassThrough());

  // 1. formatQueuedItemLine handles queue, telegram, steer, multiline collapsing, and width truncation
  const qLine = stripVTControlCharacters(formatQueuedItemLine({
    kind: 'queue',
    id: 2,
    label: 'Add unit tests\nfor queued tray',
    source: 'local',
  }, { width: 60, style: plain }));
  assert.equal(qLine, '  ◌ #2  Add unit tests for queued tray');

  const tgLine = stripVTControlCharacters(formatQueuedItemLine({
    kind: 'queue',
    id: 3,
    label: '[tg] Check deploy logs on staging server right now please',
    source: 'telegram',
  }, { width: 34, style: plain }));
  assert.ok(tgLine.startsWith('  ◌ #3 ➤  Check deploy'));
  assert.ok(tgLine.endsWith('…'));
  assert.ok(tgLine.length <= 34);

  const steerLine = stripVTControlCharacters(formatQueuedItemLine({
    kind: 'steer',
    label: 'Focus on edge cases first',
  }, { width: 60, style: plain }));
  assert.equal(steerLine, '  ↳ steer  Focus on edge cases first');

  // 2. createStatusBar piles queued & steer items at the bottom and expands/shrinks reservedRows
  let written = '';
  const tty = Object.assign(new PassThrough(), { isTTY: true, rows: 24, columns: 90 });
  tty.on('data', chunk => { written += chunk.toString('utf8'); });
  const bar = createStatusBar(tty, { tokens: 1000, estimated: false }, { model: 'gemini-4-neon', handleSigint: false });
  t.after(() => bar.close());

  assert.equal(bar.reservedRows, 1);
  assert.equal(bar.canShowQueuedTray, true);

  written = '';
  bar.update({ tokens: 1000, estimated: false }, '#1 · Thinking · 2 queued', {
    queuedItems: [
      { kind: 'steer', label: 'Keep diff minimal' },
      { kind: 'queue', id: 2, label: 'Add unit tests' },
      { kind: 'queue', id: 3, label: 'Update README', source: 'telegram' },
    ],
  });
  // 1 queued divider + 3 item rows + 1 status bar = 5 reserved rows -> scroll region 1..19
  assert.equal(bar.reservedRows, 5);
  assert.ok(written.includes('\x1b[1;19r'));
  const cleanPile = stripVTControlCharacters(written);
  assert.ok(cleanPile.includes('queued · 1 steer · 2 waiting (/queue clear)'));
  assert.ok(cleanPile.includes('↳ steer  Keep diff minimal'));
  assert.ok(cleanPile.includes('◌ #2  Add unit tests'));
  assert.ok(cleanPile.includes('◌ #3 ➤  Update README'));
  // Ensure FIFO piling order: steer above #2 above #3
  assert.ok(cleanPile.indexOf('Keep diff minimal') < cleanPile.indexOf('Add unit tests'));
  assert.ok(cleanPile.indexOf('Add unit tests') < cleanPile.indexOf('Update README'));

  // 3. Coexists cleanly with active background jobs without shrinking scrolling pane below 6 rows
  const now = Date.now();
  written = '';
  bar.update({ tokens: 1000, estimated: false }, '#1 · Thinking · 2 queued', {
    backgroundJobs: [
      { id: 'bg-1', pid: 101, command: 'python train.py', startedAt: now - 30000, status: 'running' },
    ],
    queuedItems: [
      { kind: 'queue', id: 2, label: 'Add unit tests' },
      { kind: 'queue', id: 3, label: 'Update README' },
    ],
  });
  // queued (1 divider + 2 rows = 3) + bg (1 divider + 1 job = 2) + status bar (1) = 6 reserved rows
  assert.equal(bar.reservedRows, 6);
  assert.ok(written.includes('\x1b[1;18r'));
  const cleanBoth = stripVTControlCharacters(written);
  assert.ok(cleanBoth.includes('queued · 2 waiting (/queue clear)'));
  assert.ok(cleanBoth.includes('background · 1 running'));
  // Queued tray renders above background tray
  assert.ok(cleanBoth.indexOf('Add unit tests') < cleanBoth.indexOf('bg-1'));

  // 4. Overflow indicator when > 6 items are queued
  written = '';
  bar.update({ tokens: 1000, estimated: false }, '#1 · Thinking · 8 queued', {
    backgroundJobs: [],
    queuedItems: Array.from({ length: 8 }, (_, i) => ({ kind: 'queue', id: i + 2, label: `Follow-up ${i + 1}` })),
  });
  // 1 divider + 5 shown items + 1 overflow row + 1 status bar = 8 reserved rows
  assert.equal(bar.reservedRows, 8);
  const cleanOverflow = stripVTControlCharacters(written);
  assert.ok(cleanOverflow.includes('Follow-up 1'));
  assert.ok(cleanOverflow.includes('Follow-up 5'));
  assert.equal(cleanOverflow.includes('Follow-up 6'), false);
  assert.ok(cleanOverflow.includes('… +3 more queued (/queue)'));

  // 5. Draining the queue collapses back to 1 status bar row
  written = '';
  bar.update({ tokens: 1000, estimated: false }, 'Ready', { queuedItems: [] });
  assert.equal(bar.reservedRows, 1);
  assert.ok(written.includes('\x1b[1;23r'));

  // 6. Small terminal (rows = 8) disables queued tray cleanly to preserve >= 6 scrolling rows
  const tinyTty = Object.assign(new PassThrough(), { isTTY: true, rows: 8, columns: 80 });
  const tinyBar = createStatusBar(tinyTty, { tokens: 100 }, {
    model: 'neon',
    handleSigint: false,
    queuedItems: [{ kind: 'queue', id: 2, label: 'Queued on tiny screen' }],
  });
  t.after(() => tinyBar.close());
  assert.equal(tinyBar.canShowQueuedTray, false);
  assert.equal(tinyBar.reservedRows, 1);

  // 7. createLiveTerminal.onPromptSubmitted({ echo: false }) clears submitted queued prompt without echoing above live block
  let liveWritten = '';
  const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {} });
  const liveTty = Object.assign(new Writable({
    decodeStrings: false,
    write(chunk, _enc, done) { liveWritten += chunk; done(); },
  }), { isTTY: true, rows: 24, columns: 80 });
  const liveFooter = createStatusBar(liveTty, { tokens: 100 }, { model: 'neon', handleSigint: false });
  const rl = createChatInput(input, liveTty, { editorOutput: liveFooter.editorOutput, inputBackground: false, escapeCodeTimeout: 20 });
  const live = createLiveTerminal({ stdout: liveTty, stderr: liveTty, footer: liveFooter, rl });
  t.after(() => { live.close(); rl.close(); liveFooter.close(); });

  const q = rl.question('▎ queue › ');
  live.setPromptVisible(true);
  live.setLiveBlock(['  ╭─ Working ─╮', '  ╰───────────╯']);
  liveWritten = '';
  input.write('queued follow-up\r');
  const submitted = await q;
  assert.equal(submitted, 'queued follow-up');
  liveWritten = '';
  live.onPromptSubmitted(submitted, { echo: false });
  const afterSubmit = stripVTControlCharacters(liveWritten);
  assert.equal(afterSubmit.includes('queued follow-up'), false, 'suppressed echo should not lift queued prompt above live block');
  assert.ok(afterSubmit.includes('Working'), 'live block should remain intact');
});

test('renderMarkdown and renderLatexMath render inline and display LaTeX math into clean Unicode while preserving code, currency, and shell variables', async () => {
  const { renderMarkdown, renderLatexMath, displayWidth } = await import('./terminal.mjs');

  // 1. User-reported group-theory / ML bullet snippet renders crisply with bold \mathbf values
  const snippet = [
    '- Abelian U(1) can only represent 1D characters ($\\mathbb{Z}_2$ parity, 2 states) $\\Rightarrow 2 / 24 = \\mathbf{8.3\\%}$ forever — literally what abelian_u1_lock_c8 hit (8.4 / 9.4 / 8.2%).',
    '  - A 2D U(2) block\'s unique 2D linear irrep of $S_4$ factors through $S_4 / V_4 \\cong S_3$ (6 states) $\\Rightarrow 6 / 24 = \\mathbf{25.0\\%}$ forever — literally what wave_u2_lock_c8',
  ].join('\n');
  const rendered = renderMarkdown(snippet, { width: 120, colorLevel: 3, wrap: true, indent: '  ' });
  const plain = stripVTControlCharacters(rendered);
  const flat = plain.replace(/\s+/g, ' ');
  assert.ok(flat.includes('(ℤ₂ parity, 2 states)'), `expected ℤ₂ in:\n${plain}`);
  assert.ok(flat.includes('⇒ 2 / 24 = 8.3%'), `expected ⇒ 2 / 24 = 8.3% in:\n${plain}`);
  assert.ok(flat.includes('irrep of S₄ factors through S₄ / V₄ ≅ S₃'), `expected S₄ / V₄ ≅ S₃ in:\n${plain}`);
  assert.ok(flat.includes('⇒ 6 / 24 = 25.0%'), `expected ⇒ 6 / 24 = 25.0% in:\n${plain}`);
  assert.equal(plain.includes('\\mathbb'), false);
  assert.equal(plain.includes('\\Rightarrow'), false);
  assert.equal(plain.includes('\\mathbf'), false);
  assert.equal(plain.includes('$'), false);
  // \mathbf should emit bold ANSI codes around 8.3% and 25.0%
  assert.match(rendered, /\x1b\[1m8\.3%\x1b\[22m/);
  assert.match(rendered, /\x1b\[1m25\.0%\x1b\[22m/);

  // 2. Direct math constructs: fractions, roots, binomials, blackboard/mathcal/mathfrak, accents, negations, scripts
  assert.equal(
    renderLatexMath('\\mathcal{L}(\\theta) = -\\frac{1}{N} \\sum_{i=1}^{N} y_i \\log \\hat{p}_i'),
    'ℒ(θ) = -1/N ∑ᵢ₌₁ᴺ yᵢ log p̂ᵢ',
  );
  assert.equal(
    renderLatexMath('A^{\\dagger} A = I, \\quad x^{-1}, \\quad \\sqrt{a^2 + b^2}, \\quad \\sqrt[3]{x}'),
    'A† A = I,  x⁻¹,  √(a² + b²),  ³√x',
  );
  assert.equal(
    renderLatexMath('\\mathfrak{su}(2) \\cong \\mathfrak{so}(3), \\quad \\text{SO}(3) \\rtimes \\mathbb{R}^3'),
    '𝔰𝔲(2) ≅ 𝔰𝔬(3),  SO(3) ⋊ ℝ³',
  );
  assert.equal(
    renderLatexMath('\\frac{a + b}{c - d}, \\quad \\binom{n}{k}, \\quad x \\not\\in \\emptyset'),
    '(a + b)/(c - d),  C(n, k),  x ∉ ∅',
  );
  // Combining accents have 0 terminal column width so table alignment stays exact
  assert.equal(displayWidth('p̂'), 1);
  assert.equal(displayWidth('v⃗'), 1);

  // 3. Explicit \(...\) inline math, single-line and multi-line display blocks ($$...$$ and \[...\])
  const displayDoc = [
    'Inline \\(\\alpha + \\beta = \\gamma\\) and **$S_4$** bold math.',
    '',
    '$$\\mathbb{Z}_2 \\times \\mathbb{Z}_2 \\cong V_4$$',
    '',
    '$$',
    'S_4 / V_4 \\cong S_3 \\Rightarrow \\frac{6}{24} = \\mathbf{25.0\\%}',
    '$$',
    '',
    '\\[',
    'e^{i\\pi} + 1 = 0',
    '\\]',
  ].join('\n');
  const displayPlain = stripVTControlCharacters(renderMarkdown(displayDoc, { width: 100, colorLevel: 3 }));
  assert.ok(displayPlain.includes('Inline α + β = γ and S₄ bold math.'), displayPlain);
  assert.ok(displayPlain.includes('│ ℤ₂ × ℤ₂ ≅ V₄'), displayPlain);
  assert.ok(displayPlain.includes('│ S₄ / V₄ ≅ S₃ ⇒ 6/24 = 25.0%'), displayPlain);
  assert.ok(displayPlain.includes('│ e^(iπ) + 1 = 0'), displayPlain);

  // 4. Math inside Markdown tables renders cleanly with aligned borders
  const tableDoc = [
    '| Group | Quotient | Acc |',
    '| --- | --- | --- |',
    '| $S_4$ | $S_4 / V_4 \\cong S_3$ | $\\mathbf{25.0\\%}$ |',
    '| $\\hat{p}$ | $\\mathbb{Z}_2$ | $\\mathbf{8.3\\%}$ |',
  ].join('\n');
  const tablePlain = stripVTControlCharacters(renderMarkdown(tableDoc, { width: 100, colorLevel: 3 }));
  assert.ok(tablePlain.includes('S₄ / V₄ ≅ S₃'), tablePlain);
  assert.ok(tablePlain.includes('ℤ₂'), tablePlain);
  assert.ok(tablePlain.includes('p̂'), tablePlain);
  const tableLines = tablePlain.split('\n').filter(l => l.trim().length > 0);
  const widths = new Set(tableLines.map(l => displayWidth(l)));
  assert.equal(widths.size, 1, `table rows must stay pixel-aligned even with accented math:\n${tablePlain}`);

  // 5. Currency, shell variables, inline code spans, and fenced code blocks must NEVER be altered
  const safeDoc = [
    'Costs $5 to $10 per month (prices: $5, $10, $25; total $5+$10=$15).',
    'Shell vars: $HOME/$USER and $host:$port stay literal.',
    'Inline code `$\\mathbb{Z}_2$` stays raw.',
    '```latex',
    '$$\\mathbb{Z}_2$$',
    '```',
  ].join('\n');
  const safePlain = stripVTControlCharacters(renderMarkdown(safeDoc, { width: 100, colorLevel: 3 }));
  assert.ok(safePlain.includes('Costs $5 to $10 per month (prices: $5, $10, $25; total $5+$10=$15).'), safePlain);
  assert.ok(safePlain.includes('Shell vars: $HOME/$USER and $host:$port stay literal.'), safePlain);
  assert.ok(safePlain.includes('Inline code $\\mathbb{Z}_2$ stays raw.'), safePlain);
  assert.ok(safePlain.includes('$$\\mathbb{Z}_2$$'), safePlain);

  // 6. Codex cross-check regressions: placeholder $' amplification, ANSI-aware unicode transforms,
  //    shell-var / decimal-currency safety, display-math state transitions, and math parser edge cases.
  const { Chalk } = await import('chalk');
  const { createMarkdownTerminalRenderer } = await import('./terminal.mjs');
  const c3 = new Chalk({ level: 3 });

  // No `$'` / `$&` placeholder amplification
  const ampInput = "`$'` ".repeat(16) + 'A'.repeat(100);
  assert.equal(stripVTControlCharacters(renderMarkdown(ampInput, { colorLevel: 3, width: 5000 })), "$' ".repeat(16) + 'A'.repeat(100));

  // ANSI-aware Unicode transforms preserve SGR sequences
  assert.equal(renderLatexMath('\\mathbb{\\mathbf{A}}', c3), '\x1b[1m𝔸\x1b[22m');
  assert.equal(stripVTControlCharacters(renderLatexMath('\\hat{\\mathbf{x}}', c3)), 'x\u0302');
  assert.equal(stripVTControlCharacters(renderLatexMath('x^{\\mathbf{1}}', c3)), 'x¹');
  assert.equal(stripVTControlCharacters(renderLatexMath('x^{n+\\mathbf{1}}', c3)), 'xⁿ⁺¹');

  // Shell-variable paths/braces and leading-dot decimal currency remain literal
  for (const shellOrCurrency of [
    'export PATH=$HOME/bin:$PATH',
    '${HOME}/${USER}',
    '$HOME$USER',
    '$HOME/.local/bin:$PATH',
    'Costs $.50-$.50 today.',
  ]) {
    assert.equal(
      stripVTControlCharacters(renderMarkdown(shellOrCurrency, { colorLevel: 3, width: 200 })),
      shellOrCurrency,
      `should not treat shell/currency as math: ${shellOrCurrency}`,
    );
  }

  // Display math edge cases: multiple inline `$$`, closing `$$.`, unclosed `$$` before fence, reused renderer after finish()
  assert.equal(stripVTControlCharacters(renderMarkdown('$$x$$ and $$y$$', { colorLevel: 3, width: 200 })), 'x and y');
  const closePunct = stripVTControlCharacters(renderMarkdown('$$\nx^2\n$$.\nNext paragraph', { colorLevel: 3, width: 200 }));
  assert.ok(closePunct.includes('│ x²') && closePunct.includes('Next paragraph') && !closePunct.includes('│ Next paragraph'));
  const unclosedFence = stripVTControlCharacters(renderMarkdown('$$\nx^2\n```js\nconst a = 1;\n```', { colorLevel: 3, width: 200 }));
  assert.ok(unclosedFence.includes('│ x²') && unclosedFence.includes('const a = 1;'));
  let reusedOut = '';
  const reused = createMarkdownTerminalRenderer({ write: s => { reusedOut += s; }, colorLevel: 3, width: 200 });
  reused.write('$$\nx^2');
  reused.finish();
  reused.write('\nNormal text\n');
  reused.finish();
  const reusedPlain = stripVTControlCharacters(reusedOut);
  assert.ok(reusedPlain.includes('│ x²') && reusedPlain.includes('Normal text') && !reusedPlain.includes('│ Normal text'));

  // Math parser edge cases: nested \text{...$y$...}, fractions, roots, literal braces, astral accents, prototype safety,
  // multiline \frac, link labels, escaped \| in table cells, and nested bold emphasis.
  assert.equal(stripVTControlCharacters(renderMarkdown('$x + \\text{for $y$}$', { colorLevel: 3, width: 200 })), 'x + for $y$');
  assert.equal(renderLatexMath('\\frac{(a)+(b)}{c}'), '((a)+(b))/c');
  assert.equal(renderLatexMath('\\frac{a}{b}^2'), '(a/b)²');
  assert.equal(renderLatexMath('\\sqrt[q]{x}'), '^(q)√x');
  assert.equal(renderLatexMath('\\text{\\{x\\}}'), '{x}');
  assert.equal(renderLatexMath('\\hat𝔸'), '𝔸\u0302');
  assert.equal(renderLatexMath('\\not\\toString'), '¬toString');
  assert.equal(stripVTControlCharacters(renderMarkdown('$$\n\\frac{1}\n{x+1}\n$$', { colorLevel: 3, width: 200 })).trim(), '│ 1/(x+1)');
  assert.equal(stripVTControlCharacters(renderMarkdown('[$x_1$](https://example.com)', { colorLevel: 3, width: 200 })), 'x₁ (https://example.com)');
  assert.ok(stripVTControlCharacters(renderMarkdown('| Norm |\n| --- |\n| $\\|x\\|$ |', { colorLevel: 3, width: 200 })).includes('‖x‖'));
  const nestedBold = renderMarkdown('**$\\mathbf{x} + y$**', { colorLevel: 3, width: 200 });
  assert.ok(nestedBold.includes('\x1b[1mx\x1b[1m + y\x1b[22m'), `nested bold reset must re-open bold: ${JSON.stringify(nestedBold)}`);
});

test('renderMarkdown wraps wide tables to terminal width, supports code pipes, <br>, alignment, emojis, unpiped tables, and card fallback', async () => {
  const { stripVTControlCharacters } = await import('node:util');
  const { createMarkdownTerminalRenderer, displayWidth, renderMarkdown } = await import('./terminal.mjs');

  // 1. Grapheme-aware displayWidth accurately measures emojis, variation selectors, ZWJ clusters, accents, and CJK
  assert.equal(displayWidth('✅'), 2);
  assert.equal(displayWidth('❌'), 2);
  assert.equal(displayWidth('⚡'), 2);
  assert.equal(displayWidth('⚠️'), 2);
  assert.equal(displayWidth('⚠\uFE0E'), 1);
  assert.equal(displayWidth('🖼️'), 2);
  assert.equal(displayWidth('👨‍👩‍👧‍👦'), 2);
  assert.equal(displayWidth('👍🏽'), 2);
  assert.equal(displayWidth('1️⃣'), 2);
  assert.equal(displayWidth('🇺🇸'), 2);
  assert.equal(displayWidth('✓'), 1);
  assert.equal(displayWidth('☐'), 1);
  assert.equal(displayWidth('中'), 2);
  assert.equal(displayWidth('p̂'), 1);

  // 2. Wide table wraps cleanly inside 80 columns while keeping narrow columns unwrapped,
  //    preserving pipes inside inline code spans, splitting <br>, and aligning emoji borders.
  const wideTable = [
    '| File | Status | Type | Notes |',
    '| :--- | :---: | :--- | :--- |',
    '| `terminal.mjs` | ✅ Done | `string | number` | Wraps wide cells cleanly inside the terminal width budget so borders never scramble.<br>Also keeps `<br>` literal in code. |',
    '| `stats.mjs` | ⚠️ Warn | `Map<string, any>` | Short terminals collapse automatically to a single-line heatmap strip. |',
    '| `neon.mjs` | ❌ Todo | `boolean | null` | Streams **bold multi-word wrapped text** across terminal columns cleanly. |',
  ].join('\n');

  const rendered80 = renderMarkdown(wideTable, { width: 80, colorLevel: 3 });
  const plain80 = stripVTControlCharacters(rendered80);
  const lines80 = plain80.split('\n').filter(Boolean);
  assert.ok(lines80.length > 6, `expected wrapped multi-line rows:\n${plain80}`);
  for (const line of lines80) {
    assert.ok(displayWidth(line) <= 80, `line overflowed 80 cols (${displayWidth(line)}): ${line}`);
  }
  // All rows (content + dividers) must share identical visual width and separator column offsets
  const widthSet80 = new Set(lines80.map(l => displayWidth(l)));
  assert.equal(widthSet80.size, 1, `all table rows must have exact equal display width:\n${plain80}`);
  const sepOffsets = line => {
    const out = [];
    let col = 0;
    for (const { segment } of new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(line)) {
      if (segment === '│' || segment === '┼') out.push(col);
      col += displayWidth(segment);
    }
    return out.join(',');
  };
  const offsetSet = new Set(lines80.map(sepOffsets));
  assert.equal(offsetSet.size, 1, `all │/┼ column borders must align vertically:\n${plain80}`);
  assert.ok(plain80.includes('string | number'), 'pipe inside backticks must stay inside single cell');
  assert.ok(plain80.includes('boolean | null'), 'pipe inside backticks must stay inside single cell');
  assert.ok(plain80.includes('Also keeps <br> literal'), 'inline code `<br>` must stay literal');
  assert.ok(!plain80.includes('scramble.<br>'), 'raw <br> outside code must split onto a new line');

  // 3. Column alignments (:---, :---:, ---:) and unpiped GFM tables
  const unpiped = [
    'Metric | Baseline | Center | Delta',
    ':--- | ---: | :---: | ---:',
    'Accuracy | 81.2% | ok | +13.4%',
    'Latency | 420ms | fast | -225ms',
  ].join('\n');
  const unpipedPlain = stripVTControlCharacters(renderMarkdown(unpiped, { width: 80, colorLevel: 3 }));
  const unpipedLines = unpipedPlain.split('\n').filter(Boolean);
  assert.equal(unpipedLines.length, 4);
  assert.ok(unpipedLines[1].includes('─┼─'));
  // Right-aligned column pads on the left
  assert.match(unpipedLines[2], /│\s+81\.2% │/);
  // Center-aligned column ("ok" inside 6-char "Center": 2 spaces each side + 1 separator space each side)
  assert.match(unpipedLines[2], /│   ok   │/);

  // 4. Prose containing a pipe right before a real table must not swallow or break the table
  const proseBeforeTable = [
    'Choose option A | option B below:',
    '| Key | Value |',
    '| --- | --- |',
    '| foo | bar |',
  ].join('\n');
  const proseTablePlain = stripVTControlCharacters(renderMarkdown(proseBeforeTable, { width: 80, colorLevel: 3 }));
  assert.ok(proseTablePlain.includes('Choose option A | option B below:'));
  assert.ok(proseTablePlain.includes('Key │ Value'));
  assert.ok(proseTablePlain.includes('foo │ bar'));

  // 5. Many-column / narrow-terminal automatic card fallback never overflows or crushes columns
  const sixCol = [
    '| Model | Provider | Context | Cost/1M | Speed | Best For |',
    '| --- | --- | --- | --- | --- | --- |',
    '| Gemini 4 Neon | Google AI | 400k tokens | $1.25 / $5.00 | Fast | Agentic coding & multi-file edits |',
    '| GPT-5.4 Codex | OpenAI | 256k tokens | $2.00 / $8.00 | Medium | Deep code review & architecture |',
  ].join('\n');
  const cardOut = renderMarkdown(sixCol, { width: 72, colorLevel: 3 });
  const cardPlain = stripVTControlCharacters(cardOut);
  assert.ok(cardPlain.includes('▪ Model: Gemini 4 Neon'), cardPlain);
  assert.ok(cardPlain.includes('Best For: Agentic coding & multi-file edits'), cardPlain);
  assert.ok(cardPlain.includes('▪ Model: GPT-5.4 Codex'), cardPlain);
  assert.ok(!cardPlain.includes('─┼─'), 'wide 6-col table at 72 cols should switch to card layout');
  for (const line of cardPlain.split('\n')) {
    assert.ok(displayWidth(line) <= 72, `card line overflowed 72 cols (${displayWidth(line)}): ${line}`);
  }

  // 6. Streaming in tiny 3-char chunks matches single-shot rendering for wrapped, unpiped, and card tables
  const combined = `${wideTable}\n\n${unpiped}\n\n${sixCol}\n`;
  const singleShot = renderMarkdown(combined, { width: 80, colorLevel: 3 });
  let streamed = '';
  const streamRenderer = createMarkdownTerminalRenderer({ write: c => { streamed += c; }, width: 80, colorLevel: 3 });
  for (let i = 0; i < combined.length; i += 3) {
    streamRenderer.write(combined.slice(i, i + 3));
  }
  streamRenderer.finish();
  assert.equal(streamed, singleShot);

  // 7. Codex 6.3 cross-check regressions:
  // 7a. Equal floor/budget allocation with wide CJK columns never overflows terminal width
  const cjkBudget = `| A | B | C |\n| --- | --- | --- |\n| ${'中'.repeat(7)} | ${'中'.repeat(7)} | ${'x'.repeat(400)} |`;
  const cjkLines = stripVTControlCharacters(renderMarkdown(cjkBudget, { width: 47, colorLevel: 3 })).split('\n').filter(Boolean);
  for (const line of cjkLines) {
    assert.ok(displayWidth(line) <= 47, `CJK table overflowed 47 cols (${displayWidth(line)}): ${line}`);
  }
  assert.equal(new Set(cjkLines.map(displayWidth)).size, 1);

  // 7b. Tabs inside table cells expand deterministically without overflowing or shifting borders
  const tabTable = '|1234567\t1234567890123456789|X|\n|---|---|\n|1234567\t1234567890123456789|Y|';
  const tabLines = stripVTControlCharacters(renderMarkdown(tabTable, { width: 24, colorLevel: 3 })).split('\n').filter(Boolean);
  for (const line of tabLines) {
    assert.ok(displayWidth(line) <= 24, `tab table overflowed 24 cols (${displayWidth(line)}): ${line}`);
  }

  // 7c. Mixed outer pipes (GFM Example 199) render body rows inside the table
  const mixedPipes = '| abc | defghi |\n:-: | -----------:\nbar | baz';
  const mixedPlain = stripVTControlCharacters(renderMarkdown(mixedPipes, { width: 80, colorLevel: 3 }));
  assert.ok(mixedPlain.includes('─┼─') && /bar │\s+baz/.test(mixedPlain), mixedPlain);

  // 7d. ANSI boundary inside multi-codepoint grapheme (`**⚠**\uFE0F`) does not split grapheme or overflow width
  const ansiEmojiTable = `| H | X |\n| --- | --- |\n| ${'**⚠**\uFE0F'.repeat(12)} | ok |`;
  const ansiEmojiLines = stripVTControlCharacters(renderMarkdown(ansiEmojiTable, { width: 24, colorLevel: 3 })).split('\n').filter(Boolean);
  for (const line of ansiEmojiLines) {
    assert.ok(displayWidth(line) <= 24, `ANSI-split emoji overflowed 24 cols (${displayWidth(line)}): ${line}`);
  }

  // 7e. Halfwidth voiced Katakana (U+FF9E/U+FF9F) count as 2 columns (matching Node readline)
  assert.equal(displayWidth('ｶﾞ'), 2);
  assert.equal(displayWidth('ﾊﾟ'), 2);

  // 7f. GFM schema validation: header/divider mismatch is not a table, excess body cells are ignored
  const mismatch = '| A | B |\n| --- |\n| 1 | 2 |';
  assert.ok(!stripVTControlCharacters(renderMarkdown(mismatch, { width: 80, colorLevel: 3 })).includes('─┼─'));
  const rogueBody = `| A | B |\n| --- | --- |\n| 1 | 2 |\n|${'x|'.repeat(600)}`;
  const roguePlain = stripVTControlCharacters(renderMarkdown(rogueBody, { width: 80, colorLevel: 3 }));
  for (const line of roguePlain.split('\n').filter(Boolean)) {
    assert.ok(displayWidth(line) <= 12, `excess body cells should be ignored per GFM: ${line}`);
  }

  // 7g. Narrow width (20) and large indent (20 at width 32) never exceed terminal width
  const tinyTable = '| Col A | Col B |\n| --- | --- |\n| hello world | foo bar |';
  for (const line of stripVTControlCharacters(renderMarkdown(tinyTable, { width: 20, colorLevel: 3 })).split('\n')) {
    assert.ok(displayWidth(line) <= 20, `width-20 overflow (${displayWidth(line)}): ${line}`);
  }
  for (const line of stripVTControlCharacters(renderMarkdown(tinyTable, { width: 32, indent: ' '.repeat(20), colorLevel: 3 })).split('\n')) {
    assert.ok(displayWidth(line) <= 32, `indented width-32 overflow (${displayWidth(line)}): ${line}`);
  }

  // 7h. <br> preserves enclosing inline formatting (`**alpha<br>beta**`) and closes SGR before borders
  const brStyleRaw = renderMarkdown('| Col | Next |\n| --- | --- |\n| **alpha<br>beta** | ok |\n| \x1b[31mred<br>still red\x1b[0m | clean |', { width: 80, colorLevel: 3 });
  assert.ok(!stripVTControlCharacters(brStyleRaw).includes('**'), 'bold markers across <br> must be formatted, not literal');
  assert.match(brStyleRaw, /\x1b\[1malpha\x1b\[0m/);
  assert.match(brStyleRaw, /\x1b\[1mbeta\x1b\[22m/);
  assert.match(brStyleRaw, /\x1b\[31mred\x1b\[0m\s+\x1b\[2m│/);
  assert.match(brStyleRaw, /\x1b\[31mstill red\x1b\[0m\s+\x1b\[2m│/);

  // 7i. Multi-backtick inline code spans match table parsing and strip CommonMark outer padding spaces
  const multiTickPlain = stripVTControlCharacters(renderMarkdown('| Code | Val |\n| --- | --- |\n| `` a | `b` `` | ok |', { width: 80, colorLevel: 3 }));
  assert.ok(multiTickPlain.includes('a | `b` │ ok'), multiTickPlain);

  // 8. Codex 6.3 round-2 hardening regressions:
  // 8a. Water-fill never locks a column if doing so would starve remaining columns' minimums (width 66)
  const waterfillTable = `| A | B | C | D |\n| --- | --- | --- | --- |\n| ${'a'.repeat(13)} | ${'中'.repeat(12)} | ${'中'.repeat(12)} | ${'x'.repeat(800)} |`;
  const wfLines = stripVTControlCharacters(renderMarkdown(waterfillTable, { width: 66, colorLevel: 3 })).split('\n').filter(Boolean);
  for (const line of wfLines) {
    assert.ok(displayWidth(line) <= 66, `water-fill overflowed 66 cols (${displayWidth(line)}): ${line}`);
  }
  assert.equal(new Set(wfLines.map(displayWidth)).size, 1);
  const wfColWidths = wfLines[1].trim().split('─┼─').map(s => s.length);
  assert.deepEqual(wfColWidths, [12, 14, 14, 14], `each column must preserve its minimum readable width: ${wfLines[1]}`);

  // 8b. Sparse 400-column x 400-row table takes early sparse card path without quadratic allocation
  const sparseHeader = '| ' + Array.from({ length: 400 }, (_, i) => `C${i}`).join(' | ') + ' |';
  const sparseDivider = '| ' + Array.from({ length: 400 }, () => '---').join(' | ') + ' |';
  const sparseRows = Array.from({ length: 400 }, (_, i) => `| row${i} |`).join('\n');
  const sparseStart = performance.now();
  const sparseOut = stripVTControlCharacters(renderMarkdown(`${sparseHeader}\n${sparseDivider}\n${sparseRows}`, { width: 80, colorLevel: 3 }));
  const sparseMs = performance.now() - sparseStart;
  assert.ok(sparseMs < 1000, `sparse 400x400 table should render linearly, took ${sparseMs.toFixed(1)}ms`);
  assert.ok(sparseOut.includes('▪ C0: row0') && sparseOut.includes('▪ C0: row399'));

  // 8c. Single-backtick span containing triple backticks and a pipe does not close early (CommonMark §6.1)
  const tripleInsideSingle = '| Code | Tail |\n| --- | --- |\n| `a ``` | b` | kept |';
  const triplePlain = stripVTControlCharacters(renderMarkdown(tripleInsideSingle, { width: 80, colorLevel: 3 }));
  assert.ok(triplePlain.includes('a ``` | b │ kept'), triplePlain);

  // 8d. Inverse (ESC[7m) and conceal (ESC[8m) SGR codes are isolated per cell and never bleed into borders
  const invRaw = renderMarkdown('| A | B |\n| --- | --- |\n| \x1b[7minv<br>line2 | \x1b[8mhid |', { width: 80, colorLevel: 3 });
  assert.match(invRaw, /\x1b\[7minv\x1b\[0m\s+\x1b\[2m│/);
  assert.match(invRaw, /\x1b\[7mline2\x1b\[0m\s+\x1b\[2m│/);
  assert.match(invRaw, /\x1b\[8mhid\x1b\[0m/);

  // 8e. Card fallback stays strictly within width 20 even with huge indents (ASCII & CJK)
  const tightAscii = '| ColA | ColB | ColC |\n| --- | --- | --- |\n| hello | world | test |';
  for (const line of stripVTControlCharacters(renderMarkdown(tightAscii, { width: 20, indent: ' '.repeat(18), colorLevel: 3 })).split('\n')) {
    assert.ok(displayWidth(line) <= 20, `tight ASCII card overflow (${displayWidth(line)}): ${line}`);
  }
  const tightCjk = '| 甲 | 乙 | 丙 |\n| --- | --- | --- |\n| 中文 | 测试 | 表格 |';
  for (const line of stripVTControlCharacters(renderMarkdown(tightCjk, { width: 20, indent: ' '.repeat(17), colorLevel: 3 })).split('\n')) {
    assert.ok(displayWidth(line) <= 20, `tight CJK card overflow (${displayWidth(line)}): ${line}`);
  }

  // 8f. GFM Example 202 (pipeless body row) and GFM Example 200 (escaped \| inside inline code in table cell)
  const gfm202 = '| abc | def |\n| --- | --- |\n| bar |\nbar\n| baz | qux |';
  const gfm202Plain = stripVTControlCharacters(renderMarkdown(gfm202, { width: 80, colorLevel: 3 }));
  const gfm202Lines = gfm202Plain.split('\n').filter(Boolean);
  assert.equal(gfm202Lines.length, 5, gfm202Plain);
  assert.ok(gfm202Lines[3].includes('bar │'), gfm202Plain);
  assert.ok(gfm202Lines[4].includes('baz │ qux'), gfm202Plain);

  const gfm200 = '| Expr | Ok |\n| --- | --- |\n| `a\\|b` | yes |';
  const gfm200Plain = stripVTControlCharacters(renderMarkdown(gfm200, { width: 80, colorLevel: 3 }));
  assert.ok(gfm200Plain.includes('a|b  │ yes'), gfm200Plain);

  // 8g. Round-3 regressions: tilde fence terminates table, colon SGR isolated, single-col CJK indent clamped,
  //     escaped opening backtick consistent, and all-space code spans preserved.
  const tildeAfterTable = '| A | B |\n| --- | --- |\n| 1 | 2 |\n~~~sh\ncat f | grep word | sort\n~~~';
  const tildePlain = stripVTControlCharacters(renderMarkdown(tildeAfterTable, { width: 80, colorLevel: 3 }));
  assert.ok(tildePlain.includes('cat f | grep word | sort'), tildePlain);

  const colonSgrRaw = renderMarkdown('| A | B |\n| --- | --- |\n| \x1b[8;4:3mhidden | visible |', { width: 80, colorLevel: 3 });
  assert.match(colonSgrRaw, /\x1b\[8;4:3mhidden\x1b\[0m\s+\x1b\[2m│/);

  const singleColCjk = '| 甲 |\n| --- |\n| 中文 |';
  for (const line of stripVTControlCharacters(renderMarkdown(singleColCjk, { width: 20, indent: ' '.repeat(19), colorLevel: 3 })).split('\n')) {
    assert.ok(displayWidth(line) <= 20, `single-col CJK overflow (${displayWidth(line)}): ${line}`);
  }

  const escapedTick = '| Expr | Ok |\n| --- | --- |\n| \\``a | b` | yes |';
  const escapedTickPlain = stripVTControlCharacters(renderMarkdown(escapedTick, { width: 80, colorLevel: 3 }));
  assert.ok(escapedTickPlain.includes('`a | b │ yes'), escapedTickPlain);

  const spaceCodeRaw = renderMarkdown('| S | V |\n| --- | --- |\n| `   ` | x |', { width: 80, colorLevel: 3 });
  assert.match(spaceCodeRaw, /\x1b\[38;2;103;232;249m   \x1b\[39m/);
});

test('interactive neon.mjs startup under a PTY initializes cleanly and handles /status, /telegram status, and /exit', async t => {
  const { execFileSync } = await import('node:child_process');
  try {
    execFileSync('python3', ['--version'], { stdio: 'ignore' });
  } catch {
    t.skip('python3 not available for PTY smoke test');
    return;
  }

  const pyScript = [
    'import os, pty, select, subprocess, sys, time',
    'master, slave = pty.openpty()',
    'env = os.environ.copy()',
    'env["GEMINI_API_KEY"] = "test-smoke-key-123456"',
    'env["TERM"] = "xterm-256color"',
    'env.pop("TELEGRAM_BOT_TOKEN", None)',
    'p = subprocess.Popen([sys.executable, "-c", "import os, sys; os.execv(sys.argv[1], sys.argv[1:])", os.environ["NODE_BIN"], "neon.mjs", "--no-audit"], stdin=slave, stdout=slave, stderr=slave, env=env, close_fds=True)',
    'os.close(slave)',
    'out = bytearray()',
    'stage = 0',
    'deadline = time.time() + 10',
    'while time.time() < deadline:',
    '    r, _, _ = select.select([master], [], [], 0.1)',
    '    if r:',
    '        try:',
    '            chunk = os.read(master, 4096)',
    '            if not chunk: break',
    '            out.extend(chunk)',
    '        except OSError:',
    '            break',
    '    if stage == 0 and "›".encode() in out:',
    '        os.write(master, b"/status\\r")',
    '        stage = 1',
    '    elif stage == 1 and b"Telegram: off" in out:',
    '        os.write(master, b"/telegram status\\r")',
    '        stage = 2',
    '    elif stage == 2 and (b"TELEGRAM_BOT_TOKEN" in out or b"token configured" in out):',
    '        os.write(master, b"/exit\\r")',
    '        stage = 3',
    '    if p.poll() is not None:',
    '        break',
    'if p.poll() is None:',
    '    p.terminate()',
    'rc = p.wait(timeout=5)',
    'os.close(master)',
    'sys.stdout.buffer.write(f"RC={rc}\\nSTAGE={stage}\\n".encode())',
    'sys.stdout.buffer.write(out)',
  ].join('\n');

  const raw = execFileSync('python3', ['-c', pyScript], {
    env: { ...process.env, NODE_BIN: process.execPath },
    encoding: 'utf8',
    timeout: 15000,
  });
  const plain = stripVTControlCharacters(raw);
  assert.match(plain, /^RC=0\nSTAGE=3\n/, plain);
  assert.match(plain, /Session\s+v\d+\.\d+\.\d+/, plain);
  assert.match(plain, /Telegram: off/, plain);
});

test('createBackgroundExitCoalescer batches rapid clean exits, formats ID ranges, and emits failures immediately', async () => {
  const { setTimeout: delay } = await import('node:timers/promises');
  const { createBackgroundExitCoalescer, formatBackgroundIdRange } = await import('./terminal.mjs');

  // ID range formatting
  assert.equal(formatBackgroundIdRange(['bg-92']), 'bg-92');
  assert.equal(
    formatBackgroundIdRange(['bg-92', 'bg-93', 'bg-91', 'bg-90', 'bg-99', 'bg-97', 'bg-98', 'bg-95', 'bg-94', 'bg-96']),
    'bg-90..bg-99',
  );
  assert.equal(formatBackgroundIdRange(['bg-2', 'bg-5']), 'bg-2, bg-5');
  assert.equal(formatBackgroundIdRange(['bg-1', 'bg-2', 'bg-3', 'bg-7']), 'bg-1..bg-3, bg-7');

  const emitted = [];
  const coalescer = createBackgroundExitCoalescer({
    windowMs: 60,
    onEmit(batch) { emitted.push(batch); },
  });

  // Stopped jobs are ignored
  coalescer.push({ jobId: 'bg-0', status: 'stopped' });
  assert.equal(emitted.length, 0);

  // Failures emit immediately without waiting for the batch window
  coalescer.push({ jobId: 'bg-1', status: 'failed', exitCode: 1 });
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].length, 1);
  assert.equal(emitted[0][0].jobId, 'bg-1');

  // Rapid clean exits coalesce into a single batch
  for (let i = 90; i <= 99; i++) {
    coalescer.push({ jobId: `bg-${i}`, status: 'exited', exitCode: 0 });
  }
  assert.equal(emitted.length, 1);
  await delay(100);
  assert.equal(emitted.length, 2);
  assert.equal(emitted[1].length, 10);
  assert.equal(formatBackgroundIdRange(emitted[1].map(x => x.jobId)), 'bg-90..bg-99');

  // Clear cancels any pending batch
  coalescer.push({ jobId: 'bg-100', status: 'exited', exitCode: 0 });
  coalescer.clear();
  await delay(100);
  assert.equal(emitted.length, 2);

  // Fixed window does not starve under continuous arrivals, and maxBatch flushes immediately
  const fixedBatches = [];
  const fixed = createBackgroundExitCoalescer({
    windowMs: 70,
    maxBatch: 4,
    onEmit(batch) { fixedBatches.push(batch); },
  });
  fixed.push({ jobId: 'bg-1', status: 'exited', exitCode: 0 });
  await delay(40);
  fixed.push({ jobId: 'bg-2', status: 'exited', exitCode: 0 });
  await delay(50);
  assert.equal(fixedBatches.length, 1);
  assert.equal(fixedBatches[0].length, 2);

  for (let i = 10; i < 14; i++) fixed.push({ jobId: `bg-${i}`, status: 'exited', exitCode: 0 });
  assert.equal(fixedBatches.length, 2);
  assert.equal(fixedBatches[1].length, 4);
});

test('createLiveTerminal counts blank live-block spacer rows accurately and always resets to column 1 to prevent scrollback seams', async t => {
  const term = process.env.TERM;
  process.env.TERM = 'xterm-256color';
  t.after(() => { if (term === undefined) delete process.env.TERM; else process.env.TERM = term; });

  const { createChatInput, createLiveTerminal } = await import('./terminal.mjs');
  let rawOut = '';
  const tty = Object.assign(new PassThrough(), { isTTY: true, rows: 24, columns: 80 });
  tty.on('data', chunk => { rawOut += chunk.toString('utf8'); });

  const rl = {
    line: '',
    prevRows: 0,
    getPrompt() { return '▎ steer › '; },
    prompt() { tty.write('▎ steer › '); },
  };
  const live = createLiveTerminal({ stdout: tty, stderr: tty, rl });
  t.after(() => live.close());

  // 1. Even with promptVisible=false and liveRows=0, setLiveBlock starts with \r so it never appends mid-line
  rawOut = '';
  live.setLiveBlock(['  ⠦ #43 · Thinking · 1s', '']);
  assert.ok(rawOut.startsWith('\x1b[?2026h\r'), `Expected leading CR, got: ${JSON.stringify(rawOut)}`);

  // 2. Subsequent update moves up 2 rows (1 text line + 1 blank spacer line) — NOT 1 row!
  rawOut = '';
  live.setLiveBlock(['  ⠧ #43 · Thinking · 2s', '']);
  assert.ok(rawOut.includes('\x1b[2A\r'), `Expected move up 2 rows for blank spacer, got: ${JSON.stringify(rawOut)}`);

  // 3. writeLog when no prompt/live is active still resets to column 1 with \r\x1b[K
  live.clearLiveBlock();
  rawOut = '';
  live.writeLog('  ✓ bg-92 done [00:01:00] · run_phase3');
  assert.ok(rawOut.startsWith('\r\x1b[K'), `Expected leading CR+EL on TTY writeLog, got: ${JSON.stringify(rawOut)}`);

  // 4. Oversized live block + multiline prompt in a 6-row scroll region trims live lines to fit <= 6 rows and clamps submission up-move
  const tightTty = Object.assign(new PassThrough(), { isTTY: true, rows: 11, columns: 40 });
  const tightInput = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {} });
  let tightOut = '';
  tightTty.on('data', chunk => { tightOut += chunk.toString('utf8'); });
  const tightFooter = createStatusBar(tightTty, { tokens: 10 }, {
    handleSigint: false,
    backgroundJobs: [1, 2, 3].map(i => ({ id: `bg-${i}`, status: 'running', command: 'sleep 10', startedAt: Date.now() })),
  });
  const tightRl = createChatInput(tightInput, tightTty, { editorOutput: tightFooter.editorOutput, inputBackground: false });
  const tightLive = createLiveTerminal({ stdout: tightTty, stderr: tightTty, footer: tightFooter, rl: tightRl });
  t.after(() => { tightRl.close(); tightLive.close(); tightFooter.close(); });

  assert.equal(tightFooter.reservedRows, 5); // 11 - 5 = 6 scroll rows
  tightLive.setLiveBlock(['THINKING', 'tool', 'plan', '']);
  const p1 = tightRl.question('steer> ');
  tightLive.setPromptVisible(true);
  tightRl.line = 'a\nb\nc';
  tightRl.cursor = 5;
  tightRl.prompt(true);
  tightOut = '';
  tightLive.setLiveBlock(['THINKING2', 'tool', 'plan', '']);
  // Spacer line is dropped so 3 live rows + 3 prompt rows = 6 <= scrollRows (no extra scrolling)
  assert.ok(tightOut.includes('THINKING2') && tightOut.includes('plan'));
  assert.equal(tightOut.includes('plan\x1b[K\n\x1b[K\n'), false);

  // Enlarging terminal after a trimmed live block recalculates liveRows from actually rendered lines (3), NOT untrimmed (4)
  tightTty.rows = 24;
  tightTty.emit('resize');
  tightOut = '';
  tightLive.setLiveBlock(['THINKING3', 'tool', 'plan', '']);
  // oldPromptCursorRow (2) + oldLive (3 rendered) = 5A (NOT 6A!)
  assert.ok(tightOut.includes('\x1b[5A\r'), `Expected 5A after resize from trimmed live block, got: ${JSON.stringify(tightOut)}`);

  // Shrink back to 11 rows so submission tests scroll-region clamping
  tightTty.rows = 11;
  tightTty.emit('resize');
  tightRl.write(null, { name: 'return' });
  const submitted1 = await p1;
  tightOut = '';
  tightLive.onPromptSubmitted(submitted1, { echo: false });
  // Clamped to scrollRows - 1 = 5 (not 6 or 7)
  assert.ok(tightOut.includes('\x1b[5A\r'), `Expected clamped 5A move, got: ${JSON.stringify(tightOut)}`);

  // 5. Exact-width submitted prompt (40 cols at width 40) moves up liveRows + 2 (accounting for readline wrap)
  const exactTty = Object.assign(new PassThrough(), { isTTY: true, rows: 24, columns: 40 });
  const exactInput = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {} });
  let exactOut = '';
  exactTty.on('data', chunk => { exactOut += chunk.toString('utf8'); });
  const exactRl = createChatInput(exactInput, exactTty, { inputBackground: false });
  const exactLive = createLiveTerminal({ stdout: exactTty, stderr: exactTty, rl: exactRl });
  t.after(() => { exactRl.close(); exactLive.close(); });

  exactLive.setLiveBlock(['THINKING', '']);
  const p2 = exactRl.question('steer> ');
  exactLive.setPromptVisible(true);
  exactRl.line = 'x'.repeat(33); // 7 + 33 = 40 exact columns
  exactRl.cursor = 33;
  exactRl.prompt(true);
  exactRl.write(null, { name: 'return' });
  const submitted2 = await p2;
  exactOut = '';
  exactLive.onPromptSubmitted(submitted2, { echo: false });
  // 2 live rows + 2 screen rows for exact-width prompt = 4A (not 3A)
  assert.ok(exactOut.includes('\x1b[4A\r'), `Expected 4A for exact-width prompt, got: ${JSON.stringify(exactOut)}`);
});

test('background tray overflow label distinguishes mixed running/failed jobs and narrow 24-col compact plan stays within width', async t => {
  const term = process.env.TERM;
  process.env.TERM = 'xterm-256color';
  t.after(() => { if (term === undefined) delete process.env.TERM; else process.env.TERM = term; });

  const { displayWidth } = await import('./terminal.mjs');
  const plain = terminal(new PassThrough());
  const now = Date.now();
  let written = '';
  const tty = Object.assign(new PassThrough(), { isTTY: true, rows: 24, columns: 90 });
  tty.on('data', chunk => { written += chunk.toString('utf8'); });
  const bar = createStatusBar(tty, { tokens: 100 }, { model: 'neon', handleSigint: false });
  t.after(() => bar.close());

  // 3 running + 1 recent failure -> 2 shown, 2 hidden (1 running + 1 failed) -> "+2 more active" (not "+2 more running")
  written = '';
  bar.update({ tokens: 100 }, 'Ready', {
    backgroundJobs: [
      { id: 'bg-1', command: 'train.py', startedAt: now - 5000, status: 'running' },
      { id: 'bg-2', command: 'train.py', startedAt: now - 5000, status: 'running' },
      { id: 'bg-3', command: 'train.py', startedAt: now - 5000, status: 'running' },
      { id: 'bg-4', command: 'eval.py', startedAt: now - 5000, endedAt: now - 1000, status: 'failed', exitCode: 1 },
    ],
  });
  const cleanMixed = stripVTControlCharacters(written);
  assert.ok(cleanMixed.includes('3 running · 1 failed'), cleanMixed);
  assert.ok(cleanMixed.includes('… +2 more active (/bg · Ctrl+O)'), cleanMixed);
  assert.equal(cleanMixed.includes('+2 more running'), false);

  // Narrow 24-col compact plan (both active and all-done) stays strictly <= 24 cols
  const snaps = [];
  const panel = createActivityPanel({
    live: { canLiveRender: true, setLiveBlock(lines) { snaps.push(lines.map(stripVTControlCharacters)); }, commitLiveBlock() {}, clearLiveBlock() {} },
    output: { columns: 24 },
    style: plain,
    animate: true,
    plan: [
      { step: 'Very long step title that must truncate', status: 'in_progress' },
      { step: 'Second step', status: 'pending' },
    ],
  });
  panel.setPhase('Thinking');
  for (const line of snaps.at(-1)) {
    assert.ok(displayWidth(line) <= 24, `Active 24-col plan overflowed (${displayWidth(line)}): ${line}`);
  }
  panel.setPlan([
    { step: 'Step 1', status: 'done' },
    { step: 'Step 2', status: 'done' },
  ]);
  for (const line of snaps.at(-1)) {
    assert.ok(displayWidth(line) <= 24, `Completed 24-col plan overflowed (${displayWidth(line)}): ${line}`);
  }
  panel.collapse({ status: 'ok' });
});

test('M6: createActivityPanel renders rolling 3-line recent-step trail, live background_job wait command+tail, and per-round vs total elapsed timing', async () => {
  const { EventEmitter } = await import('node:events');
  const { stripVTControlCharacters } = await import('node:util');
  const { displayWidth } = await import('./terminal.mjs');
  const plain = terminal(new PassThrough());
  const snapshots = [];
  const stored = [];
  let clockMs = 1000;
  const output = Object.assign(new EventEmitter(), { columns: 100, rows: 30 });

  const panel = createActivityPanel({
    live: {
      canLiveRender: true,
      setLiveBlock(lines) { snapshots.push(lines.map(stripVTControlCharacters)); },
      commitLiveBlock() {},
      clearLiveBlock() {},
    },
    output,
    style: plain,
    taskId: 9,
    label: 'Train and validate model',
    maxRecentSteps: 3,
    updateThrottleMs: 0,
    animate: true,
    now: () => clockMs,
    plan: [
      { step: 'Prepare dataset', status: 'done' },
      { step: 'Monitor training run', status: 'in_progress' },
    ],
    rememberCollapsed(title, content) {
      stored.push({ title, content });
      return stored.length;
    },
  });

  // Round 1: single elapsed clock
  clockMs = 6000;
  panel.setPhase('Thinking', { round: 1 });
  assert.ok(snapshots.at(-1)[0].includes('#9 · Thinking · 5.0s'), snapshots.at(-1)[0]);
  assert.equal(snapshots.at(-1)[0].includes('total'), false);

  // Finish 5 steps -> rolling trail retains ONLY the last 3 completed steps in chronological order
  panel.finishTool(null, { tool: 'read_file', status: 'ok', path: 'old-step-1.mjs', durationMs: 10 });
  panel.finishTool(null, { tool: 'search_files', status: 'ok', query: 'old-step-2', totalMatches: 4, durationMs: 12 });
  panel.finishTool(null, { tool: 'edit_file', status: 'ok', path: 'train.py', additions: 14, deletions: 3, durationMs: 45 });
  panel.finishTool(null, { tool: 'shell', status: 'error', command: 'pytest -q', exitCode: 1, durationMs: 1200 });
  panel.finishTool(null, { tool: 'shell', status: 'ok', command: 'pytest -q', exitCode: 0, filesChanged: 1, durationMs: 1500 });

  const trailSnap = snapshots.at(-1);
  const trailLines = trailSnap.filter(l => /^\s+[✓!–]\s/.test(l));
  assert.equal(trailLines.length, 3, `Expected rolling 3-line trail, got:\n${trailSnap.join('\n')}`);
  assert.equal(trailSnap.some(l => l.includes('old-step-1') || l.includes('old-step-2')), false, 'older steps must roll off the 3-line trail');
  assert.match(trailLines[0], /✓ Edit train\.py \(\+14\/-3\) · 45ms/);
  assert.match(trailLines[1], /! Shell pytest -q · exit 1 · 1\.2s/);
  assert.match(trailLines[2], /✓ Shell pytest -q · 1 file · 1\.5s/);

  // Round 2 after 30s elapsed -> shows split round vs total timing on wide and compact terminals
  clockMs = 31000;
  panel.setPhase('Thinking · round 2', { round: 2 });
  clockMs = 35000; // 4.0s into round 2, 34s total
  panel.setPhase('Thinking · round 2', { round: 2 });
  assert.ok(snapshots.at(-1)[0].includes('4.0s (total 34s)'), `Expected wide split timing, got: ${snapshots.at(-1)[0]}`);

  // Start background_job wait with command label + live tail output
  const bgKey = panel.startTool({
    tool: 'background_job',
    action: 'wait',
    jobId: 'bg-4',
    command: 'CUDA_VISIBLE_DEVICES=0 python train.py --epochs 10',
    matchRegex: 'Epoch 5',
    outputLine: 'Epoch 1/10 loss=0.92',
  });
  let bgSnap = snapshots.at(-1);
  assert.ok(bgSnap.some(l => l.includes('▸ Bg · wait bg-4 · train.py --epochs 10 (gpu:0) (/Epoch 5/)')), bgSnap.join('\n'));
  assert.ok(bgSnap.some(l => l.includes('↳ Epoch 1/10 loss=0.92')), bgSnap.join('\n'));

  // Live tail updates in-place as new output streams in
  clockMs = 45000; // 10s elapsed on bg tool
  panel.updateTool(bgKey, { outputLine: 'Epoch 3/10 loss=0.41 acc=0.89' });
  bgSnap = snapshots.at(-1);
  assert.ok(bgSnap.some(l => l.includes('↳ Epoch 3/10 loss=0.41 acc=0.89')), bgSnap.join('\n'));
  assert.ok(bgSnap.some(l => /▸ Bg · wait bg-4 .* · 10s/.test(l)), bgSnap.join('\n'));

  // Compact width (cols=56) switches to compact round/total timing and keeps every line strictly <= 56 cols
  output.columns = 56;
  output.emit('resize');
  const midSnap = snapshots.at(-1);
  assert.ok(midSnap[0].includes('14s/44s'), `Expected compact split timing, got: ${midSnap[0]}`);
  for (const line of midSnap) {
    assert.ok(displayWidth(line) <= 56, `Line exceeded 56 cols (${displayWidth(line)}): ${line}`);
  }

  // Short & narrow terminal (28 cols x 12 rows) clamps recent trail height to 1 and width strictly <= 28 cols
  output.columns = 28;
  output.rows = 12;
  output.emit('resize');
  const tinySnap = snapshots.at(-1);
  const tinyTrail = tinySnap.filter(l => /^\s+[✓!–]\s/.test(l));
  assert.equal(tinyTrail.length, 1, 'short terminal (12 rows) must clamp recent trail to 1 line');
  for (const line of tinySnap) {
    assert.ok(displayWidth(line) <= 28, `Line exceeded 28 cols (${displayWidth(line)}): ${line}`);
  }

  // Ultra-short terminal (8 rows) drops recent trail completely to avoid vertical overflow
  output.rows = 8;
  output.emit('resize');
  assert.equal(snapshots.at(-1).filter(l => /^\s+[✓!–]\s/.test(l)).length, 0);

  // Finish background_job wait and verify transcript preserves command label
  output.columns = 100;
  output.rows = 30;
  panel.finishTool(bgKey, {
    tool: 'background_job',
    status: 'ok',
    action: 'wait',
    jobId: 'bg-4',
    command: 'CUDA_VISIBLE_DEVICES=0 python train.py --epochs 10',
    durationMs: 10000,
  });
  assert.ok(snapshots.at(-1).some(l => /✓ Bg wait bg-4 · train\.py --epochs 10/.test(l)), snapshots.at(-1).join('\n'));
  panel.collapse({ status: 'ok' });
  assert.equal(stored.length, 1);
  assert.match(stored[0].content, /\[bg: wait bg-4\]  train\.py --epochs 10 \(gpu:0\) \(10s\)/);

  // #17: Raw VT escape sequences in rejected/errored tool args must NEVER survive into the rendered live block
  const rawSnaps = [];
  const secPanel = createActivityPanel({
    live: {
      canLiveRender: true,
      setLiveBlock(lines) { rawSnaps.push(lines); },
      commitLiveBlock() {},
      clearLiveBlock() {},
    },
    output: Object.assign(new EventEmitter(), { columns: 80, rows: 24 }),
    style: plain,
    maxRecentSteps: 3,
    updateThrottleMs: 0,
  });
  secPanel.finishTool(null, { tool: 'shell', status: 'error', command: 'echo \x1b[2J\x1b[Hboom', error: 'bad \x1b]0;title\x07cmd' });
  const renderedRaw = rawSnaps.at(-1).join('\n');
  assert.equal(renderedRaw.includes('\x1b[2J'), false, 'escape sequence \\x1b[2J must be stripped from activity trail');
  assert.equal(renderedRaw.includes('\x1b]0;'), false, 'OSC escape sequence must be stripped from activity trail');
  secPanel.collapse({ status: 'ok' });
});

