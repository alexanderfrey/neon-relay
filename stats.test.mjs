import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { stripVTControlCharacters } from 'node:util';
import { auditSchemaVersion, createAuditLogger } from './audit.mjs';
import {
  collectUsageStats,
  parseStatsArgs,
  renderMiniUsageChart,
  renderTelegramUsageStats,
  renderUsageChart,
  summarizeUsageWindow,
} from './stats.mjs';

test('parseStatsArgs parses ranges, metrics, combinations, and rejects invalid input', () => {
  assert.deepEqual(parseStatsArgs(''), { weeks: null, metric: 'tokens' });
  assert.deepEqual(parseStatsArgs('30d'), { weeks: 5, metric: 'tokens' });
  assert.deepEqual(parseStatsArgs('12w'), { weeks: 12, metric: 'tokens' });
  assert.deepEqual(parseStatsArgs('6m'), { weeks: 27, metric: 'tokens' });
  assert.deepEqual(parseStatsArgs('1y'), { weeks: 52, metric: 'tokens' });
  assert.deepEqual(parseStatsArgs('calls'), { weeks: null, metric: 'calls' });
  assert.deepEqual(parseStatsArgs('90d turns'), { weeks: 13, metric: 'turns' });
  assert.deepEqual(parseStatsArgs('cost 26w'), { weeks: 26, metric: 'cost' });

  assert.throws(() => parseStatsArgs('bogus'), /Use \/stats/);
  assert.throws(() => parseStatsArgs('0d'), /positive duration/);
  assert.throws(() => parseStatsArgs('tokens calls'), /Use \/stats/);
  assert.throws(() => parseStatsArgs('12w 30d'), /Use \/stats/);
});

test('collectUsageStats aggregates audit JSONL logs, skips non-audit/corrupt lines, and merges live usage when needed', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-stats-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const audit1 = join(dir, '2026-04-10_10-00-00Z_s1.jsonl');
  const events1 = [
    { schema: auditSchemaVersion, seq: 1, ts: '2026-04-10T10:00:00.000Z', sessionId: 's1', type: 'session.start', data: { model: 'gemini-4-neon' } },
    { schema: auditSchemaVersion, seq: 2, ts: '2026-04-10T10:00:01.000Z', sessionId: 's1', turnId: 1, type: 'turn.start', data: { parts: [{ text: 'hi' }] } },
    { schema: auditSchemaVersion, seq: 3, ts: '2026-04-10T10:00:02.000Z', sessionId: 's1', turnId: 1, round: 1, type: 'model.response', data: { usage: { promptTokenCount: 10000, cachedContentTokenCount: 2000, candidatesTokenCount: 1500, thoughtsTokenCount: 500 } } },
    { schema: auditSchemaVersion, seq: 4, ts: '2026-04-10T10:00:03.000Z', sessionId: 's1', turnId: 1, round: 1, type: 'tool.call', data: { tool: 'shell' } },
  ];
  await writeFile(audit1, events1.map(e => JSON.stringify(e)).join('\n') + '\n{corrupt trailing line\n');

  const audit2 = join(dir, '2026-04-12_15-00-00Z_s2.jsonl');
  const events2 = [
    { schema: auditSchemaVersion, seq: 1, ts: '2026-04-12T15:00:00.000Z', sessionId: 's2', type: 'session.start', data: { model: 'anthropic/claude-sonnet-4' } },
    { schema: auditSchemaVersion, seq: 2, ts: '2026-04-12T15:00:01.000Z', sessionId: 's2', turnId: 1, type: 'turn.start', data: { parts: [{ text: 'fix' }] } },
    { schema: auditSchemaVersion, seq: 3, ts: '2026-04-12T15:00:05.000Z', sessionId: 's2', turnId: 1, round: 1, type: 'model.response', data: { usage: { promptTokenCount: 50000, candidatesTokenCount: 5000, costUsd: 0.25 } } },
  ];
  await writeFile(audit2, events2.map(e => JSON.stringify(e)).join('\n') + '\n');

  // Non-audit exported training file must be skipped
  await writeFile(join(dir, 'exported.trajectories.jsonl'), JSON.stringify({ schema: 'neon.training.trajectory.v1', sessionId: 's1' }) + '\n');

  const now = new Date('2026-04-12T18:00:00.000Z');
  const pricing = { inputPerMillion: 2, cachedInputPerMillion: 0.5, outputPerMillion: 10 };
  const stats = await collectUsageStats({
    auditDirs: [dir, join(dir, 'does-not-exist')],
    pricing,
    now,
    utc: true,
  });

  assert.equal(stats.today, '2026-04-12');
  assert.equal(stats.filesScanned, 2);

  const day10 = stats.days.get('2026-04-10');
  assert.ok(day10);
  assert.equal(day10.turns, 1);
  assert.equal(day10.requests, 1);
  assert.equal(day10.toolCalls, 1);
  assert.equal(day10.inputTokens, 10000);
  assert.equal(day10.cachedTokens, 2000);
  assert.equal(day10.outputTokens, 1500);
  assert.equal(day10.thoughtTokens, 500);
  assert.equal(day10.totalTokens, 12000);
  // Estimated cost: (8000*2 + 2000*0.5 + 2000*10) / 1e6 = 0.037
  assert.ok(Math.abs(day10.costUsd - 0.037) < 1e-9);

  const day12 = stats.days.get('2026-04-12');
  assert.ok(day12);
  assert.equal(day12.totalTokens, 55000);
  assert.equal(day12.costUsd, 0.25);

  // Live usage is merged when includeLiveUsage is true (e.g. --no-audit)
  const withLive = await collectUsageStats({
    auditDirs: [join(dir, 'empty')],
    liveUsage: { requests: 2, inputTokens: 4000, cachedTokens: 0, outputTokens: 1000, thoughtTokens: 0, totalTokens: 5000, costUsd: 0.05 },
    liveModel: 'gemini-4-neon',
    includeLiveUsage: true,
    now,
    utc: true,
  });
  assert.equal(withLive.filesScanned, 0);
  assert.equal(withLive.days.get('2026-04-12')?.totalTokens, 5000);
  assert.equal(withLive.days.get('2026-04-12')?.requests, 2);
});

test('summarizeUsageWindow aligns weeks Sun..Sat, computes quartiles, streaks, peak day, and top models', () => {
  const days = new Map();
  const makeDay = (date, tokens, requests = 1, model = 'gemini-4-neon') => {
    const models = new Map([[model, { model, requests, totalTokens: tokens, costUsd: 0, hasCost: false }]]);
    days.set(date, {
      date,
      sessions: new Set([`s-${date}`]),
      turns: requests,
      requests,
      toolCalls: 1,
      inputTokens: Math.floor(tokens * 0.8),
      cachedTokens: 0,
      outputTokens: Math.ceil(tokens * 0.2),
      thoughtTokens: 0,
      totalTokens: tokens,
      costUsd: 0,
      hasCost: false,
      models,
    });
  };

  // 2026-04-15 is a Wednesday (dow = 3), so Thu/Fri/Sat in the last week are future cells.
  makeDay('2026-04-01', 1000, 1, 'model-a');
  makeDay('2026-04-05', 2000, 2, 'model-a');
  makeDay('2026-04-12', 3000, 3, 'model-b');
  makeDay('2026-04-13', 4000, 4, 'model-b');
  makeDay('2026-04-14', 5000, 5, 'model-b'); // yesterday (active streak of 3 days: 12, 13, 14)

  const summary = summarizeUsageWindow({ today: '2026-04-15', filesScanned: 5, days }, { weeks: 4, metric: 'tokens' });
  assert.equal(summary.grid.length, 4);
  assert.equal(summary.grid[0].length, 7);
  // Last column: Sun(12)..Wed(15) not future; Thu(16)..Sat(18) future
  const lastCol = summary.grid[3];
  assert.equal(lastCol[0].date, '2026-04-12');
  assert.equal(lastCol[3].date, '2026-04-15');
  assert.equal(lastCol[3].future, false);
  assert.equal(lastCol[4].future, true);
  assert.equal(lastCol[6].future, true);

  // Quartile levels across [1000, 2000, 3000, 4000, 5000]
  const findCell = date => summary.grid.flat().find(c => c.date === date);
  assert.equal(findCell('2026-04-01').level, 1);
  assert.equal(findCell('2026-04-05').level, 1);
  assert.equal(findCell('2026-04-12').level, 2);
  assert.equal(findCell('2026-04-13').level, 3);
  assert.equal(findCell('2026-04-14').level, 4);
  assert.equal(findCell('2026-04-15').level, 0);

  assert.equal(summary.activeDays, 5);
  assert.equal(summary.currentStreak, 3);
  assert.equal(summary.longestStreak, 3);
  assert.equal(summary.peakDay.date, '2026-04-14');
  assert.equal(summary.peakDay.totalTokens, 5000);
  assert.equal(summary.topModels[0].model, 'model-b');
  assert.equal(summary.topModels[1].model, 'model-a');
});

test('renderUsageChart renders truecolor GitHub chart, plain block chart, and adapts to terminal width', () => {
  const days = new Map();
  days.set('2026-04-14', {
    date: '2026-04-14',
    sessions: new Set(['s1']),
    turns: 3,
    requests: 6,
    toolCalls: 4,
    inputTokens: 80000,
    cachedTokens: 20000,
    outputTokens: 15000,
    thoughtTokens: 5000,
    totalTokens: 100000,
    costUsd: 0.42,
    hasCost: true,
    models: new Map([['gemini-4-neon', { model: 'gemini-4-neon', requests: 6, totalTokens: 100000, costUsd: 0.42, hasCost: true }]]),
  });
  const stats = { today: '2026-04-15', filesScanned: 1, days };

  const truecolor = renderUsageChart(stats, { width: 100, weeks: 12, colorLevel: 3 });
  assert.match(truecolor, /\x1b\[38;2;\d+;\d+;\d+m/);
  const stripped = stripVTControlCharacters(truecolor);
  assert.match(stripped, /Usage\s+Last 12 weeks · 1 active day · 100k tokens · 6 calls · 1 session · \$0\.420/);
  assert.match(stripped, /Mon\s+■/);
  assert.match(stripped, /Wed\s+■/);
  assert.match(stripped, /Fri\s+■/);
  assert.match(stripped, /Less ■ ■ ■ ■ ■ More/);
  assert.match(stripped, /Tokens\s+↑80k in · ↓20k out \(5k thoughts\) · 20k cached · 100k total · ~\$0\.420/);
  assert.match(stripped, /Models\s+gemini-4-neon \(100k · 6 calls\)/);

  // Plain / NO_COLOR uses ASCII/Unicode shading blocks instead of ANSI escapes
  const plain = renderUsageChart(stats, { width: 80, weeks: 12, color: false });
  assert.doesNotMatch(plain, /\x1b\[/);
  assert.match(plain, /Less · ░ ▒ ▓ █ More/);

  // Explicit 1y on an 80-col terminal switches to compact 1-char cells so 52 weeks fit without wrapping
  const compactYear = renderUsageChart(stats, { width: 80, weeks: 52, color: false });
  const monLine = compactYear.split('\n').find(l => l.includes('Mon '));
  assert.ok(monLine);
  assert.ok(monLine.length <= 80);
  assert.match(compactYear, /Last 52 weeks/);

  // Telegram HTML chart renders compact <pre> block
  const tgHtml = renderTelegramUsageStats(stats, { weeks: 16 });
  assert.match(tgHtml, /<b>Usage<\/b>/);
  assert.match(tgHtml, /<pre>[\s\S]*Mon [\s\S]*Less ·░▒▓█ More<\/pre>/);
  assert.match(tgHtml, /<b>Models:<\/b> <code>gemini-4-neon \(100k\)<\/code>/);

  // Optional version renders cleanly in both terminal and Telegram headers
  const versionedCli = renderUsageChart(stats, { width: 80, weeks: 12, color: false, version: '0.1.27' });
  assert.match(versionedCli, /Usage v0\.1\.27\s+Last 12 weeks/);
  const versionedTg = renderTelegramUsageStats(stats, { weeks: 16, version: 'v0.1.27' });
  assert.match(versionedTg, /<b>Usage v0\.1\.27<\/b>/);
});

test('collectUsageStats works end-to-end with createAuditLogger output', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-stats-e2e-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const filePath = join(dir, 'session.jsonl');
  const logger = createAuditLogger({ filePath, sessionId: 'sess-xyz' });
  logger.record('session.start', { model: 'gemini-4-neon' });
  logger.record('turn.start', { parts: [{ text: 'hello' }] }, { turnId: 1 });
  logger.record('model.response', { usage: { promptTokenCount: 1200, candidatesTokenCount: 300 } }, { turnId: 1, round: 1 });
  await logger.flush();

  const stats = await collectUsageStats({ auditDirs: [dir] });
  assert.equal(stats.filesScanned, 1);
  const todayBucket = stats.days.get(stats.today);
  assert.ok(todayBucket);
  assert.equal(todayBucket.totalTokens, 1500);
  assert.equal(todayBucket.requests, 1);
  await logger.close({ exitReason: 'normal' });
});

test('renderMiniUsageChart renders compact 12-week grid and single-line strip for short terminals', async () => {
  const { stripVTControlCharacters } = await import('node:util');
  const { welcome } = await import('./terminal.mjs');

  const today = new Date(2026, 2, 15, 12, 0, 0);
  const todayKey = '2026-03-15';
  const days = new Map([
    [todayKey, {
      date: todayKey,
      inputTokens: 12000,
      cachedTokens: 2000,
      outputTokens: 3000,
      thoughtTokens: 500,
      totalTokens: 15000,
      requests: 4,
      turns: 2,
      toolCalls: 6,
      costUsd: 0.05,
      hasCost: true,
      sessions: new Set(['s1']),
      models: new Map([['gemini-4-neon', { model: 'gemini-4-neon', totalTokens: 15000, requests: 4 }]]),
    }],
  ]);
  const stats = {
    days,
    models: new Map([['gemini-4-neon', { model: 'gemini-4-neon', totalTokens: 15000, requests: 4 }]]),
    filesScanned: 1,
    today: todayKey,
    now: today,
  };

  // Standard 24-row terminal -> compact 7-row mini grid with inline legend
  const mini = renderMiniUsageChart(stats, { width: 80, rows: 24, color: true, colorLevel: 3 });
  const cleanMini = stripVTControlCharacters(mini);
  assert.match(cleanMini, /Activity\s+12w · 1 active day · 15k tok · ~\$0\.050 · 1d streak · \/stats/);
  assert.match(cleanMini, /Mon\s+■/);
  assert.match(cleanMini, /Less ■ ■ ■ ■ ■ More/);
  assert.ok(cleanMini.split('\n').length <= 10);

  // Short terminal (< 22 rows) -> single-row heatmap strip
  const strip = renderMiniUsageChart(stats, { width: 80, rows: 16, color: false });
  assert.equal(strip.split('\n').length, 1);
  assert.match(strip, /Activity\s+.*1d · 15k tok · \/stats/);

  // Welcome banner includes Neon version tag
  const banner = stripVTControlCharacters(welcome('gemini-4-neon', '/tmp/repo', true, 'medium', '', '', '', '', '0.1.6'));
  assert.match(banner, /◆ Neon v0\.1\.6\s+gemini-4-neon · effort: medium\s+auto-approve/);
});

test('collectUsageStats counts agentic training samples and renders them in CLI, startup mini chart, and Telegram stats', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-training-stats-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const auditFile = join(dir, 'session-train.jsonl');
  const lines = [
    { schema: auditSchemaVersion, sessionId: 's-train', ts: '2026-03-15T10:00:00.000Z', type: 'session.start', data: { model: 'gemini-4-neon' } },
    { schema: auditSchemaVersion, sessionId: 's-train', ts: '2026-03-15T10:00:01.000Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Fix bug' }] } },
    { schema: auditSchemaVersion, sessionId: 's-train', ts: '2026-03-15T10:00:02.000Z', type: 'model.response', turnId: 1, round: 1, data: { usage: { promptTokenCount: 500, candidatesTokenCount: 100 } } },
    { schema: auditSchemaVersion, sessionId: 's-train', ts: '2026-03-15T10:00:03.000Z', type: 'tool.result', turnId: 1, round: 1, data: { tool: 'shell', result: { exitCode: 0 } } },
    { schema: auditSchemaVersion, sessionId: 's-train', ts: '2026-03-15T10:00:04.000Z', type: 'turn.steer', turnId: 1, round: 1, data: { notes: ['Also update test'] } },
    { schema: auditSchemaVersion, sessionId: 's-train', ts: '2026-03-15T10:00:05.000Z', type: 'model.response', turnId: 1, round: 2, data: { usage: { promptTokenCount: 700, candidatesTokenCount: 150 } } },
    { schema: auditSchemaVersion, sessionId: 's-train', ts: '2026-03-15T10:00:06.000Z', type: 'tool.result', turnId: 1, round: 2, data: { tool: 'edit_file', result: { ok: true } } },
    { schema: auditSchemaVersion, sessionId: 's-train', ts: '2026-03-15T10:00:07.000Z', type: 'tool.result', turnId: 1, round: 2, data: { tool: 'write_file', result: { ok: true } } },
    { schema: auditSchemaVersion, sessionId: 's-train', ts: '2026-03-15T10:00:08.000Z', type: 'turn.end', turnId: 1, data: { status: 'completed' } },
    { schema: auditSchemaVersion, sessionId: 's-train', ts: '2026-03-15T10:00:09.000Z', type: 'turn.annotation', turnId: 1, data: { label: 'good' } },
  ].map(e => JSON.stringify(e)).join('\n') + '\n';
  await writeFile(auditFile, lines, 'utf8');

  const stats = await collectUsageStats({ auditDirs: [dir], now: new Date('2026-03-15T12:00:00.000Z'), utc: true });
  assert.equal(stats.training.trajectories, 1);
  assert.equal(stats.training.shellSteps, 1);
  assert.equal(stats.training.editSteps, 2);
  assert.equal(stats.training.preferencePairs, 1); // human steer with rounds before & after
  assert.equal(stats.training.annotations, 1);
  assert.equal(stats.training.totalSamples, 5);

  const cli = stripVTControlCharacters(renderUsageChart(stats, { width: 100, color: false }));
  assert.match(cli, /Training 5 samples \(1 trajectory · 1 shell · 2 edits · 1 pref\) · 1 tagged/);

  const mini = stripVTControlCharacters(renderMiniUsageChart(stats, { width: 100, rows: 24, color: false }));
  assert.match(mini, /5 training samples/);

  const tg = renderTelegramUsageStats(stats, { weeks: 12 });
  assert.match(tg, /<b>Training:<\/b> 5 samples \(1 trajectory · 1 shell · 2 edits · 1 pref\) · 1 tagged/);
});

test('collectUsageStats counts declined_approval preference pairs when follow-up decision is approved_always or auto_approved', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-approval-pref-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const auditFile = join(dir, 'session-approval.jsonl');
  const lines = [
    { schema: auditSchemaVersion, sessionId: 's-app', ts: '2026-03-16T10:00:00.000Z', type: 'session.start', data: { model: 'gemini-4-neon' } },
    { schema: auditSchemaVersion, sessionId: 's-app', ts: '2026-03-16T10:00:01.000Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Run cmd' }] } },
    { schema: auditSchemaVersion, sessionId: 's-app', ts: '2026-03-16T10:00:02.000Z', type: 'model.response', turnId: 1, round: 1, data: {} },
    { schema: auditSchemaVersion, sessionId: 's-app', ts: '2026-03-16T10:00:03.000Z', type: 'tool.approval', turnId: 1, round: 1, data: { decision: 'declined' } },
    { schema: auditSchemaVersion, sessionId: 's-app', ts: '2026-03-16T10:00:04.000Z', type: 'model.response', turnId: 1, round: 2, data: {} },
    { schema: auditSchemaVersion, sessionId: 's-app', ts: '2026-03-16T10:00:05.000Z', type: 'tool.approval', turnId: 1, round: 2, data: { decision: 'approved_always' } },
    { schema: auditSchemaVersion, sessionId: 's-app', ts: '2026-03-16T10:00:06.000Z', type: 'turn.end', turnId: 1, data: { status: 'completed' } },
  ].map(e => JSON.stringify(e)).join('\n') + '\n';
  await writeFile(auditFile, lines, 'utf8');

  const stats = await collectUsageStats({ auditDirs: [dir], now: new Date('2026-03-16T12:00:00.000Z'), utc: true });
  assert.equal(stats.training.preferencePairs, 1);
});
