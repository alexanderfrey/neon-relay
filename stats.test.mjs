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
