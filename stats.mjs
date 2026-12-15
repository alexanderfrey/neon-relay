import { Chalk, supportsColor } from 'chalk';
import { readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { formatCompactTokens, formatUsd } from './agent.mjs';
import { detectColorLevel } from './terminal.mjs';

const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const validMetrics = new Set(['tokens', 'calls', 'turns', 'cost']);

export function toDateKey(date = new Date(), { utc = false } = {}) {
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return null;
  const year = utc ? d.getUTCFullYear() : d.getFullYear();
  const month = (utc ? d.getUTCMonth() : d.getMonth()) + 1;
  const day = utc ? d.getUTCDate() : d.getDate();
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function parseDateKey(key) {
  const [y, m, d] = key.split('-').map(Number);
  return { year: y, month: m, day: d };
}

export function addDaysToKey(key, delta) {
  const { year, month, day } = parseDateKey(key);
  const d = new Date(Date.UTC(year, month - 1, day + delta));
  return `${String(d.getUTCFullYear()).padStart(4, '0')}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

function dayOfWeekOfKey(key) {
  const { year, month, day } = parseDateKey(key);
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
}

export function parseStatsArgs(argText = '') {
  const tokens = String(argText || '').trim().split(/\s+/).filter(Boolean);
  let weeks = null;
  let metric = 'tokens';
  let sawRange = false;
  let sawMetric = false;

  for (const raw of tokens) {
    const token = raw.toLowerCase();
    if (validMetrics.has(token)) {
      if (sawMetric) {
        throw Error('Use /stats [range: 30d|12w|6m|1y] [metric: tokens|calls|turns|cost].');
      }
      metric = token;
      sawMetric = true;
      continue;
    }

    const rangeMatch = token.match(/^(\d+)([dwmy])$/);
    if (rangeMatch && !sawRange) {
      const value = Number(rangeMatch[1]);
      const unit = rangeMatch[2];
      if (!Number.isSafeInteger(value) || value < 1) {
        throw Error('Range must be a positive duration (e.g. 30d, 12w, 6m, 1y).');
      }
      if (unit === 'd') weeks = Math.max(1, Math.min(53, Math.ceil(value / 7)));
      else if (unit === 'w') weeks = Math.max(1, Math.min(53, value));
      else if (unit === 'm') weeks = Math.max(1, Math.min(53, Math.ceil((value * 30.44) / 7)));
      else if (unit === 'y') weeks = Math.max(1, Math.min(53, value * 52));
      sawRange = true;
      continue;
    }

    throw Error('Use /stats [range: 30d|12w|6m|1y] [metric: tokens|calls|turns|cost].');
  }

  return { weeks, metric };
}

function createDayBucket(date) {
  return {
    date,
    sessions: new Set(),
    turns: 0,
    requests: 0,
    toolCalls: 0,
    inputTokens: 0,
    cachedTokens: 0,
    outputTokens: 0,
    thoughtTokens: 0,
    totalTokens: 0,
    costUsd: 0,
    hasCost: false,
    models: new Map(),
  };
}

function getOrCreateBucket(days, dateKey) {
  let bucket = days.get(dateKey);
  if (!bucket) {
    bucket = createDayBucket(dateKey);
    days.set(dateKey, bucket);
  }
  return bucket;
}

function recordModelBucket(dayBucket, modelName, { requests = 0, totalTokens = 0, costUsd = 0, hasCost = false }) {
  const key = modelName || 'unknown';
  let entry = dayBucket.models.get(key);
  if (!entry) {
    entry = { model: key, requests: 0, totalTokens: 0, costUsd: 0, hasCost: false };
    dayBucket.models.set(key, entry);
  }
  entry.requests += requests;
  entry.totalTokens += totalTokens;
  if (hasCost) {
    entry.costUsd += costUsd;
    entry.hasCost = true;
  }
}

function extractUsageNumbers(usage) {
  if (!usage || typeof usage !== 'object') {
    return { input: 0, cached: 0, output: 0, thoughts: 0, total: 0, costUsd: null };
  }
  const input = Number.isSafeInteger(usage.promptTokenCount) && usage.promptTokenCount > 0 ? usage.promptTokenCount : 0;
  const cached = Number.isSafeInteger(usage.cachedContentTokenCount) && usage.cachedContentTokenCount > 0 ? usage.cachedContentTokenCount : 0;
  const output = Number.isSafeInteger(usage.candidatesTokenCount) && usage.candidatesTokenCount > 0 ? usage.candidatesTokenCount : 0;
  const thoughts = Number.isSafeInteger(usage.thoughtsTokenCount) && usage.thoughtsTokenCount > 0 ? usage.thoughtsTokenCount : 0;
  const reportedTotal = Number.isSafeInteger(usage.totalTokenCount) && usage.totalTokenCount > 0 ? usage.totalTokenCount : 0;
  const total = reportedTotal || (input + output + thoughts);
  const costUsd = typeof usage.costUsd === 'number' && Number.isFinite(usage.costUsd) && usage.costUsd >= 0 ? usage.costUsd : null;
  return { input, cached, output, thoughts, total, costUsd };
}

function estimateCostFromPricing(delta, pricing) {
  if (!pricing) return null;
  const cached = Math.min(delta.cached, delta.input);
  const uncachedInput = Math.max(0, delta.input - cached);
  const billableOutput = delta.output + delta.thoughts;
  return (
    (uncachedInput * pricing.inputPerMillion +
      cached * pricing.cachedInputPerMillion +
      billableOutput * pricing.outputPerMillion) / 1_000_000
  );
}

const EDIT_TOOL_NAMES = new Set(['edit_file', 'multi_edit', 'write_file', 'delete_file', 'move_file']);

function emptyTrainingCounts() {
  return {
    trajectories: 0,
    completedTurns: 0,
    shellSteps: 0,
    editSteps: 0,
    preferencePairs: 0,
    annotations: 0,
    totalSamples: 0,
  };
}

function finalizeFileTrainingStats(fileState, training) {
  if (fileState.segmentHasActivity) {
    training.trajectories++;
    fileState.segmentHasActivity = false;
  }
  for (let i = 0; i < fileState.reviews.length - 1; i++) {
    const rev = fileState.reviews[i];
    if (rev.verdict !== 'issues' && rev.verdict !== 'suggestions') continue;
    const nextRev = fileState.reviews[i + 1];
    if (nextRev.verdict !== 'lgtm') continue;
    const rejectedId = rev.turnIds.at(-1);
    const chosenId = nextRev.turnIds.at(-1);
    if (rejectedId != null && chosenId != null && rejectedId !== chosenId && fileState.turns.has(rejectedId) && fileState.turns.has(chosenId)) {
      training.preferencePairs++;
    }
  }
  for (const turn of fileState.turns.values()) {
    for (const afterRound of turn.steerRounds) {
      const hasBefore = turn.rounds.some(r => r <= afterRound);
      const hasAfter = turn.rounds.some(r => r > afterRound);
      if (hasBefore && hasAfter) training.preferencePairs++;
    }
    if (turn.declinedRounds.length && turn.approvedRounds.length) {
      for (const dRound of turn.declinedRounds) {
        if (turn.approvedRounds.some(aRound => aRound > dRound)) {
          training.preferencePairs++;
        }
      }
    }
  }
  const turnList = [...fileState.turns.values()].sort((a, b) => a.turnId - b.turnId);
  for (const undoneTurnId of fileState.undos) {
    const undone = undoneTurnId != null ? fileState.turns.get(undoneTurnId) : null;
    if (!undone) continue;
    if (turnList.some(t => t.turnId > undone.turnId && t.status === 'completed')) {
      training.preferencePairs++;
    }
  }
}

export function formatTrainingSummary(training, { compact = false } = {}) {
  if (!training) return '';
  const total = training.totalSamples || 0;
  const parts = [];
  if (training.trajectories > 0) parts.push(`${training.trajectories.toLocaleString('en-US')} ${training.trajectories === 1 ? 'trajectory' : 'trajectories'}`);
  if (training.shellSteps > 0) parts.push(`${training.shellSteps.toLocaleString('en-US')} shell`);
  if (training.editSteps > 0) parts.push(`${training.editSteps.toLocaleString('en-US')} ${training.editSteps === 1 ? 'edit' : 'edits'}`);
  if (training.preferencePairs > 0) parts.push(`${training.preferencePairs.toLocaleString('en-US')} pref`);
  if (compact) {
    return `${total.toLocaleString('en-US')} ${total === 1 ? 'sample' : 'samples'}`;
  }
  if (!total) return '0 samples';
  const breakdown = parts.length ? ` (${parts.join(' · ')})` : '';
  const ann = training.annotations > 0 ? ` · ${training.annotations.toLocaleString('en-US')} tagged` : '';
  return `${total.toLocaleString('en-US')} ${total === 1 ? 'sample' : 'samples'}${breakdown}${ann}`;
}

export async function collectUsageStats({
  auditDirs = [],
  auditFiles = [],
  liveUsage = null,
  liveModel = null,
  includeLiveUsage = false,
  pricing = null,
  now = new Date(),
  utc = false,
} = {}) {
  const today = toDateKey(now, { utc });
  const candidateFiles = new Set();

  for (const file of auditFiles) {
    if (file) candidateFiles.add(resolve(file));
  }

  for (const dir of auditDirs) {
    if (!dir) continue;
    const resolvedDir = resolve(dir);
    let entries;
    try {
      entries = await readdir(resolvedDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isFile() && /\.(?:jsonl|ndjson)$/i.test(entry.name)) {
        candidateFiles.add(join(resolvedDir, entry.name));
      }
    }
  }

  const days = new Map();
  let filesScanned = 0;
  const training = emptyTrainingCounts();

  for (const filePath of [...candidateFiles].sort()) {
    let raw;
    try {
      raw = await readFile(filePath, 'utf8');
    } catch {
      continue;
    }

    const lines = raw.split(/\r?\n/);
    let checkedSchema = false;
    let isAuditFile = false;
    let currentModel = null;
    let fileSessionId = null;
    const fileState = {
      segmentHasActivity: false,
      turns: new Map(),
      reviews: [],
      undos: [],
    };
    const ensureTurn = turnId => {
      const id = turnId ?? 0;
      let t = fileState.turns.get(id);
      if (!t) {
        t = { turnId: id, rounds: [], steerRounds: [], declinedRounds: [], approvedRounds: [], status: 'in_progress' };
        fileState.turns.set(id, t);
      }
      return t;
    };

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      if (!event || typeof event !== 'object') continue;
      if (!checkedSchema) {
        checkedSchema = true;
        isAuditFile = String(event.schema || '').startsWith('neon.audit.');
        if (!isAuditFile) break;
        filesScanned++;
      }

      const data = event.data && typeof event.data === 'object' ? event.data : {};
      if (event.sessionId) fileSessionId = String(event.sessionId);

      if (event.type === 'session.start' && typeof data.model === 'string' && data.model) {
        currentModel = data.model;
      } else if (event.type === 'model.request' && typeof data.model === 'string' && data.model) {
        currentModel = data.model;
      } else if (event.type === 'session.reset' || event.type === 'session.resumed') {
        if (fileState.segmentHasActivity) {
          training.trajectories++;
          fileState.segmentHasActivity = false;
        }
      }

      if (event.type === 'turn.start') {
        fileState.segmentHasActivity = true;
        ensureTurn(event.turnId);
      } else if (event.type === 'turn.end') {
        const t = ensureTurn(event.turnId);
        t.status = data.status || 'completed';
        if (t.status === 'completed' || t.status === 'ok') training.completedTurns++;
      } else if (event.type === 'turn.steer') {
        const t = ensureTurn(event.turnId);
        const notes = Array.isArray(data.notes) ? data.notes : [];
        if (notes.length) t.steerRounds.push(event.round ?? t.rounds.length);
      } else if (event.type === 'turn.undo') {
        fileState.undos.push(data.undoneTurnId ?? event.turnId ?? null);
      } else if (event.type === 'turn.annotation') {
        training.annotations++;
      } else if (event.type === 'review.result') {
        fileState.reviews.push({
          verdict: data.verdict || null,
          turnIds: Array.isArray(data.turnIds) ? data.turnIds : [],
        });
      } else if (event.type === 'tool.approval') {
        const t = ensureTurn(event.turnId);
        const decision = String(data.decision || '').toLowerCase();
        const r = event.round ?? t.rounds.length;
        if (decision === 'declined' || decision === 'denied') t.declinedRounds.push(r);
        else if (decision === 'approved' || decision === 'approved_always' || decision === 'auto_approved' || decision === 'auto') t.approvedRounds.push(r);
      } else if (event.type === 'tool.result') {
        const toolName = String(data.tool || '');
        if (toolName === 'shell') training.shellSteps++;
        else if (EDIT_TOOL_NAMES.has(toolName)) training.editSteps++;
      } else if (event.type === 'model.response') {
        fileState.segmentHasActivity = true;
        const t = ensureTurn(event.turnId);
        if (event.round != null) t.rounds.push(event.round);
      }

      const dateKey = event.ts ? toDateKey(event.ts, { utc }) : null;
      if (!dateKey) continue;

      if (event.type === 'turn.start') {
        const bucket = getOrCreateBucket(days, dateKey);
        bucket.turns++;
        if (fileSessionId) bucket.sessions.add(fileSessionId);
      } else if (event.type === 'tool.call') {
        const bucket = getOrCreateBucket(days, dateKey);
        bucket.toolCalls++;
        if (fileSessionId) bucket.sessions.add(fileSessionId);
      } else if (event.type === 'model.response') {
        const bucket = getOrCreateBucket(days, dateKey);
        bucket.requests++;
        if (fileSessionId) bucket.sessions.add(fileSessionId);
        const delta = extractUsageNumbers(data.usage);
        bucket.inputTokens += delta.input;
        bucket.cachedTokens += delta.cached;
        bucket.outputTokens += delta.output;
        bucket.thoughtTokens += delta.thoughts;
        bucket.totalTokens += delta.total;
        const cost = delta.costUsd !== null ? delta.costUsd : estimateCostFromPricing(delta, pricing);
        const hasCost = cost !== null;
        if (hasCost) {
          bucket.costUsd += cost;
          bucket.hasCost = true;
        }
        recordModelBucket(bucket, currentModel, {
          requests: 1,
          totalTokens: delta.total,
          costUsd: cost ?? 0,
          hasCost,
        });
      }
    }

    if (isAuditFile) {
      finalizeFileTrainingStats(fileState, training);
    }
  }

  training.totalSamples = training.trajectories + training.shellSteps + training.editSteps + training.preferencePairs;

  if (includeLiveUsage && liveUsage && (liveUsage.requests > 0 || liveUsage.totalTokens > 0)) {
    const bucket = getOrCreateBucket(days, today);
    bucket.sessions.add('live-session');
    bucket.requests += liveUsage.requests || 0;
    bucket.inputTokens += liveUsage.inputTokens || 0;
    bucket.cachedTokens += liveUsage.cachedTokens || 0;
    bucket.outputTokens += liveUsage.outputTokens || 0;
    bucket.thoughtTokens += liveUsage.thoughtTokens || 0;
    bucket.totalTokens += liveUsage.totalTokens || 0;
    const hasCost = typeof liveUsage.costUsd === 'number' && Number.isFinite(liveUsage.costUsd);
    if (hasCost) {
      bucket.costUsd += liveUsage.costUsd;
      bucket.hasCost = true;
    }
    recordModelBucket(bucket, liveModel, {
      requests: liveUsage.requests || 0,
      totalTokens: liveUsage.totalTokens || 0,
      costUsd: hasCost ? liveUsage.costUsd : 0,
      hasCost,
    });
  }

  return { today, filesScanned, days, training };
}

function metricValueForBucket(bucket, metric) {
  if (!bucket) return 0;
  if (metric === 'calls') return bucket.requests;
  if (metric === 'turns') return bucket.turns;
  if (metric === 'cost') return bucket.hasCost ? bucket.costUsd : 0;
  return bucket.totalTokens;
}

function isDayActive(bucket, metric) {
  if (!bucket) return false;
  if (metricValueForBucket(bucket, metric) > 0) return true;
  if (metric === 'tokens') return bucket.requests > 0 || bucket.turns > 0;
  return false;
}

function computeLevel(value, bucket, metric, thresholds) {
  if (value <= 0) {
    return metric === 'tokens' && bucket && (bucket.requests > 0 || bucket.turns > 0) ? 1 : 0;
  }
  const { count, min, max, q1, q2, q3 } = thresholds;
  if (max <= 0) return 0;
  if (count === 1 || min === max) return 3;
  if (count < 4) {
    const ratio = value / max;
    if (ratio <= 0.25) return 1;
    if (ratio <= 0.5) return 2;
    if (ratio <= 0.75) return 3;
    return 4;
  }
  if (value <= q1) return 1;
  if (value <= q2) return 2;
  if (value <= q3) return 3;
  return 4;
}

export function summarizeUsageWindow(stats, { weeks = 52, metric = 'tokens' } = {}) {
  const safeWeeks = Math.max(1, Math.min(53, Math.round(weeks)));
  const today = stats.today;
  const todayDow = dayOfWeekOfKey(today);
  const endWeekSunday = addDaysToKey(today, -todayDow);
  const startDate = addDaysToKey(endWeekSunday, -(safeWeeks - 1) * 7);

  const positiveValues = [];
  const rawGrid = [];
  const windowSessions = new Set();
  const modelTotals = new Map();

  let activeDays = 0;
  let totalTurns = 0;
  let totalRequests = 0;
  let totalToolCalls = 0;
  let inputTokens = 0;
  let cachedTokens = 0;
  let outputTokens = 0;
  let thoughtTokens = 0;
  let totalTokens = 0;
  let costUsd = 0;
  let hasCost = false;
  let peakDay = null;
  let longestStreak = 0;
  let runningStreak = 0;

  for (let w = 0; w < safeWeeks; w++) {
    const column = [];
    for (let dow = 0; dow < 7; dow++) {
      const date = addDaysToKey(startDate, w * 7 + dow);
      const future = date > today;
      const bucket = future ? null : (stats.days.get(date) || null);
      const value = future ? 0 : metricValueForBucket(bucket, metric);
      const active = !future && isDayActive(bucket, metric);

      if (!future) {
        if (active) {
          activeDays++;
          runningStreak++;
          if (runningStreak > longestStreak) longestStreak = runningStreak;
        } else {
          runningStreak = 0;
        }
      }

      if (bucket) {
        for (const s of bucket.sessions) windowSessions.add(s);
        totalTurns += bucket.turns;
        totalRequests += bucket.requests;
        totalToolCalls += bucket.toolCalls;
        inputTokens += bucket.inputTokens;
        cachedTokens += bucket.cachedTokens;
        outputTokens += bucket.outputTokens;
        thoughtTokens += bucket.thoughtTokens;
        totalTokens += bucket.totalTokens;
        if (bucket.hasCost) {
          costUsd += bucket.costUsd;
          hasCost = true;
        }
        for (const [modelName, entry] of bucket.models.entries()) {
          let agg = modelTotals.get(modelName);
          if (!agg) {
            agg = { model: modelName, requests: 0, totalTokens: 0, costUsd: 0, hasCost: false };
            modelTotals.set(modelName, agg);
          }
          agg.requests += entry.requests;
          agg.totalTokens += entry.totalTokens;
          if (entry.hasCost) {
            agg.costUsd += entry.costUsd;
            agg.hasCost = true;
          }
        }
        if (value > 0) {
          positiveValues.push(value);
          if (!peakDay || value > peakDay.value) {
            peakDay = {
              date,
              value,
              totalTokens: bucket.totalTokens,
              requests: bucket.requests,
              turns: bucket.turns,
              costUsd: bucket.hasCost ? bucket.costUsd : null,
            };
          }
        }
      }

      column.push({ date, dow, future, bucket, value, level: 0 });
    }
    rawGrid.push(column);
  }

  positiveValues.sort((a, b) => a - b);
  const count = positiveValues.length;
  const thresholds = count > 0
    ? {
        count,
        min: positiveValues[0],
        max: positiveValues[count - 1],
        q1: positiveValues[Math.floor((count - 1) * 0.25)],
        q2: positiveValues[Math.floor((count - 1) * 0.5)],
        q3: positiveValues[Math.floor((count - 1) * 0.75)],
      }
    : { count: 0, min: 0, max: 0, q1: 0, q2: 0, q3: 0 };

  for (const column of rawGrid) {
    for (const cell of column) {
      if (!cell.future) {
        cell.level = computeLevel(cell.value, cell.bucket, metric, thresholds);
      }
    }
  }

  // Current streak: consecutive active days ending today, or ending yesterday if today has no activity yet.
  let currentStreak = 0;
  let cursor = isDayActive(stats.days.get(today), metric) ? today : addDaysToKey(today, -1);
  while (isDayActive(stats.days.get(cursor), metric)) {
    currentStreak++;
    cursor = addDaysToKey(cursor, -1);
  }

  const topModels = [...modelTotals.values()]
    .sort((a, b) => (b.totalTokens - a.totalTokens) || (b.requests - a.requests))
    .slice(0, 3);

  return {
    startDate,
    endDate: today,
    weeks: safeWeeks,
    metric,
    grid: rawGrid,
    activeDays,
    sessions: windowSessions.size,
    turns: totalTurns,
    requests: totalRequests,
    toolCalls: totalToolCalls,
    inputTokens,
    cachedTokens,
    outputTokens,
    thoughtTokens,
    totalTokens,
    costUsd: hasCost ? costUsd : null,
    peakDay,
    currentStreak,
    longestStreak: Math.max(longestStreak, currentStreak),
    topModels,
  };
}

function buildMonthHeader(grid, cellWidth) {
  const totalCols = grid.length * cellWidth;
  const chars = Array(totalCols + 3).fill(' ');
  let lastLabelEnd = -2;

  for (let w = 0; w < grid.length; w++) {
    const col = grid[w];
    let monthIdx = null;
    if (w === 0) {
      const first = parseDateKey(col[0].date);
      if (first.day <= 21 || grid.length <= 4) {
        monthIdx = first.month - 1;
      }
    } else {
      for (const cell of col) {
        if (cell.future) continue;
        const parsed = parseDateKey(cell.date);
        if (parsed.day === 1) {
          monthIdx = parsed.month - 1;
          break;
        }
      }
    }
    if (monthIdx === null) continue;
    const label = monthNames[monthIdx];
    const pos = w * cellWidth;
    if (pos >= lastLabelEnd + 1) {
      for (let i = 0; i < label.length; i++) {
        chars[pos + i] = label[i];
      }
      lastLabelEnd = pos + label.length;
    }
  }
  return chars.join('').trimEnd();
}

function formatMetricPeak(peakDay, metric) {
  if (!peakDay) return '';
  if (metric === 'calls') return `${peakDay.requests} ${peakDay.requests === 1 ? 'call' : 'calls'}`;
  if (metric === 'turns') return `${peakDay.turns} ${peakDay.turns === 1 ? 'turn' : 'turns'}`;
  if (metric === 'cost' && peakDay.costUsd !== null) return formatUsd(peakDay.costUsd);
  return `${formatCompactTokens(peakDay.totalTokens)} tok`;
}

function makePalette(level) {
  if (level <= 0) {
    return ['·', '░', '▒', '▓', '█'];
  }
  const c = new Chalk({ level });
  if (level === 1) {
    return [
      c.dim('·'),
      c.dim.green('■'),
      c.green('■'),
      c.greenBright('■'),
      c.bold.greenBright('■'),
    ];
  }
  return [
    c.hex('#334155')('■'),
    c.hex('#155e37')('■'),
    c.hex('#1b8a44')('■'),
    c.hex('#22c55e')('■'),
    c.hex('#4ade80')('■'),
  ];
}

export function renderUsageChart(stats, {
  width = 80,
  weeks = null,
  metric = 'tokens',
  color = true,
  colorLevel = null,
  output = null,
  compactCells = false,
  version = '',
} = {}) {
  const resolvedLevel = color === false
    ? 0
    : colorLevel !== null
      ? colorLevel
      : output
        ? detectColorLevel(output)
        : Math.max(1, supportsColor ? supportsColor.level : 2);

  const c = new Chalk({ level: resolvedLevel });
  const accent = text => (resolvedLevel > 0 ? c.bold.hex('#38BDF8')(text) : text);
  const muted = text => (resolvedLevel > 0 ? c.dim(text) : text);

  const safeWidth = Math.max(24, Number(width) || 80);
  const gutter = 6; // "  Mon "
  const maxSpacedWeeks = Math.max(4, Math.min(53, Math.floor((safeWidth - gutter) / 2)));
  const maxCompactWeeks = Math.max(4, Math.min(53, safeWidth - gutter));

  let resolvedWeeks;
  let spaced;
  if (weeks === null || weeks === undefined) {
    spaced = !compactCells;
    resolvedWeeks = Math.min(52, spaced ? maxSpacedWeeks : maxCompactWeeks);
  } else {
    const requested = Math.max(1, Math.min(53, Math.round(weeks)));
    if (!compactCells && requested <= maxSpacedWeeks) {
      spaced = true;
      resolvedWeeks = requested;
    } else {
      spaced = false;
      resolvedWeeks = Math.min(requested, maxCompactWeeks);
    }
  }

  const summary = summarizeUsageWindow(stats, { weeks: resolvedWeeks, metric });
  const cellWidth = spaced ? 2 : 1;
  const sep = spaced ? ' ' : '';
  const palette = makePalette(resolvedLevel);

  const headerParts = [
    `Last ${summary.weeks} ${summary.weeks === 1 ? 'week' : 'weeks'}`,
    ...(metric !== 'tokens' ? [metric] : []),
    `${summary.activeDays} active ${summary.activeDays === 1 ? 'day' : 'days'}`,
    `${formatCompactTokens(summary.totalTokens)} tokens`,
    `${summary.requests} ${summary.requests === 1 ? 'call' : 'calls'}`,
    `${summary.sessions} ${summary.sessions === 1 ? 'session' : 'sessions'}`,
    ...(summary.costUsd !== null ? [formatUsd(summary.costUsd)] : []),
  ];

  const verTag = version ? ' ' + muted(`v${String(version).replace(/^v/i, '')}`) : '';
  const lines = [
    '  ' + accent('Usage') + verTag + '  ' + muted(headerParts.join(' · ')),
    '',
  ];

  const monthHeader = buildMonthHeader(summary.grid, cellWidth);
  if (monthHeader) {
    lines.push('      ' + muted(monthHeader));
  }

  const dayLabels = ['    ', 'Mon ', '    ', 'Wed ', '    ', 'Fri ', '    '];
  for (let dow = 0; dow < 7; dow++) {
    const cells = summary.grid.map(col => {
      const cell = col[dow];
      if (cell.future) return ' ';
      return palette[cell.level];
    });
    lines.push('  ' + muted(dayLabels[dow]) + cells.join(sep));
  }

  const legendSquares = palette.join(sep);
  lines.push('');
  lines.push('      ' + muted('Less ') + legendSquares + muted(' More'));
  lines.push('');

  const outTotal = summary.outputTokens + summary.thoughtTokens;
  const tokenParts = [
    `↑${formatCompactTokens(summary.inputTokens)} in`,
    `↓${formatCompactTokens(outTotal)} out` + (summary.thoughtTokens ? ` (${formatCompactTokens(summary.thoughtTokens)} thoughts)` : ''),
    ...(summary.cachedTokens ? [`${formatCompactTokens(summary.cachedTokens)} cached`] : []),
    `${formatCompactTokens(summary.totalTokens)} total`,
    ...(summary.costUsd !== null ? [`~${formatUsd(summary.costUsd)}`] : []),
  ];
  lines.push('  ' + muted('Tokens   ') + tokenParts.join(' · '));

  const activityParts = [
    `${summary.turns} ${summary.turns === 1 ? 'turn' : 'turns'}`,
    `${summary.requests} ${summary.requests === 1 ? 'call' : 'calls'}`,
    `${summary.toolCalls} ${summary.toolCalls === 1 ? 'tool' : 'tools'}`,
    `streak ${summary.currentStreak}d (longest ${summary.longestStreak}d)`,
    ...(summary.peakDay ? [`peak ${summary.peakDay.date} (${formatMetricPeak(summary.peakDay, metric)})`] : []),
  ];
  lines.push('  ' + muted('Activity ') + activityParts.join(' · '));

  if (summary.topModels.length) {
    const modelStr = summary.topModels
      .map(m => `${m.model} (${formatCompactTokens(m.totalTokens)} · ${m.requests} ${m.requests === 1 ? 'call' : 'calls'})`)
      .join(' · ');
    lines.push('  ' + muted('Models   ') + modelStr);
  }

  if (stats.training) {
    lines.push('  ' + muted('Training ') + formatTrainingSummary(stats.training));
  }

  if (stats.filesScanned === 0 && summary.activeDays === 0) {
    lines.push('  ' + muted('No usage history found in audit logs yet.'));
  }

  return lines.join('\n');
}

export function renderMiniUsageChart(stats, {
  width = 80,
  rows = 24,
  weeks = 12,
  metric = 'tokens',
  output = process.stderr,
  color = null,
  colorLevel = null,
} = {}) {
  const cols = Math.max(36, Math.floor(width || 80));
  const termRows = Math.max(10, Math.floor(rows || 24));
  const resolvedLevel = color === false
    ? 0
    : colorLevel !== null
      ? Math.max(0, Math.min(3, colorLevel))
      : output
        ? detectColorLevel(output)
        : Math.max(1, supportsColor ? supportsColor.level : 2);
  const c = new Chalk({ level: resolvedLevel });
  const strong = text => (resolvedLevel > 0 ? c.bold(text) : text);
  const muted = text => (resolvedLevel > 0 ? c.dim(text) : text);
  const palette = makePalette(resolvedLevel);
  const cell = level => palette[Math.max(0, Math.min(4, level))];

  const labelWidth = 6; // '  Mon '
  const maxSpacedWeeks = Math.max(4, Math.floor((cols - labelWidth - 2) / 2));
  const resolvedWeeks = Math.max(4, Math.min(weeks, maxSpacedWeeks));
  const summary = summarizeUsageWindow(stats, { weeks: resolvedWeeks, metric });

  const metaParts = [
    `${summary.weeks}w`,
    `${summary.activeDays} active ${summary.activeDays === 1 ? 'day' : 'days'}`,
    summary.totalTokens > 0 ? `${formatCompactTokens(summary.totalTokens)} tok` : null,
    summary.costUsd !== null && summary.costUsd > 0 ? `~${formatUsd(summary.costUsd)}` : null,
    summary.currentStreak > 0 ? `${summary.currentStreak}d streak` : null,
    stats.training?.totalSamples > 0 ? `${stats.training.totalSamples.toLocaleString('en-US')} training ${stats.training.totalSamples === 1 ? 'sample' : 'samples'}` : null,
    '/stats',
  ].filter(Boolean);

  // Ultra-compact 1-row strip for very short terminals (< 22 rows)
  if (termRows < 22) {
    const allDays = [];
    for (const col of summary.grid) {
      for (const day of col) {
        if (!day.future) allDays.push(day);
      }
    }
    const stripCount = Math.max(7, Math.min(28, Math.floor((cols - 38) / 2)));
    const recent = allDays.slice(-stripCount);
    const strip = recent.map(d => cell(d.level)).join(' ');
    const shortMeta = [
      `${summary.activeDays}d`,
      summary.totalTokens > 0 ? `${formatCompactTokens(summary.totalTokens)} tok` : null,
      stats.training?.totalSamples > 0 ? formatTrainingSummary(stats.training, { compact: true }) : null,
      '/stats',
    ].filter(Boolean).join(' · ');
    return `  ${strong('Activity')}  ${strip}  ${muted(shortMeta)}`;
  }

  const lines = [];
  lines.push(`  ${strong('Activity')}  ${muted(metaParts.join(' · '))}`);

  const monthHeader = buildMonthHeader(summary.grid, 2);
  if (monthHeader) {
    lines.push('  ' + '    ' + muted(monthHeader));
  }

  const dayLabels = ['    ', 'Mon ', '    ', 'Wed ', '    ', 'Fri ', '    '];
  const legend = `${muted('Less')} ${[0, 1, 2, 3, 4].map(lvl => cell(lvl)).join(' ')} ${muted('More')}`;
  const gridWidth = labelWidth + (summary.grid.length * 2) - 1;
  const inlineLegend = gridWidth + 3 + 21 <= cols;

  for (let dow = 0; dow < 7; dow++) {
    const cells = summary.grid.map(col => (col[dow].future ? ' ' : cell(col[dow].level))).join(' ');
    const suffix = (dow === 6 && inlineLegend) ? '   ' + legend : '';
    lines.push('  ' + muted(dayLabels[dow]) + cells + suffix);
  }
  if (!inlineLegend) {
    lines.push('  ' + '    ' + legend);
  }

  return lines.join('\n');
}

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function renderTelegramUsageStats(stats, { weeks = null, metric = 'tokens', version = '' } = {}) {
  const resolvedWeeks = Math.max(1, Math.min(26, Math.round(weeks ?? 26)));
  const summary = summarizeUsageWindow(stats, { weeks: resolvedWeeks, metric });
  const blocks = ['·', '░', '▒', '▓', '█'];

  const gridLines = [];
  const monthHeader = buildMonthHeader(summary.grid, 1);
  if (monthHeader) gridLines.push('    ' + monthHeader);

  const dayLabels = ['    ', 'Mon ', '    ', 'Wed ', '    ', 'Fri ', '    '];
  for (let dow = 0; dow < 7; dow++) {
    const row = summary.grid.map(col => (col[dow].future ? ' ' : blocks[col[dow].level])).join('');
    gridLines.push(dayLabels[dow] + row);
  }
  gridLines.push('    Less ' + blocks.join('') + ' More');

  const outTotal = summary.outputTokens + summary.thoughtTokens;
  const headerMeta = [
    `Last ${summary.weeks}w`,
    ...(metric !== 'tokens' ? [metric] : []),
    `${summary.activeDays} active ${summary.activeDays === 1 ? 'day' : 'days'}`,
    `${summary.sessions} ${summary.sessions === 1 ? 'session' : 'sessions'}`,
  ].join(' · ');

  const tokenLine = [
    `↑${formatCompactTokens(summary.inputTokens)} in`,
    `↓${formatCompactTokens(outTotal)} out`,
    ...(summary.cachedTokens ? [`${formatCompactTokens(summary.cachedTokens)} cached`] : []),
    `${formatCompactTokens(summary.totalTokens)} total`,
    ...(summary.costUsd !== null ? [formatUsd(summary.costUsd)] : []),
  ].join(' · ');

  const streakParts = [
    `streak ${summary.currentStreak}d (longest ${summary.longestStreak}d)`,
    ...(summary.peakDay ? [`peak ${summary.peakDay.date} (${formatMetricPeak(summary.peakDay, metric)})`] : []),
  ].join(' · ');

  const verTag = version ? ` v${escapeHtml(String(version).replace(/^v/i, ''))}` : '';
  const lines = [
    `<b>Usage${verTag}</b> (${escapeHtml(headerMeta)})`,
    `<pre>${escapeHtml(gridLines.join('\n'))}</pre>`,
    `<b>Tokens:</b> ${escapeHtml(tokenLine)}`,
    `<b>Activity:</b> ${summary.turns} turns · ${summary.requests} calls · ${summary.toolCalls} tools`,
    `<b>Streaks:</b> ${escapeHtml(streakParts)}`,
  ];

  if (summary.topModels.length) {
    const modelStr = summary.topModels
      .map(m => `${m.model} (${formatCompactTokens(m.totalTokens)})`)
      .join(', ');
    lines.push(`<b>Models:</b> <code>${escapeHtml(modelStr)}</code>`);
  }
  if (stats.training) {
    lines.push(`<b>Training:</b> ${escapeHtml(formatTrainingSummary(stats.training))}`);
  }

  return lines.join('\n');
}
