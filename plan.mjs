import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export const defaultPlanRelPath = '.neon/plan.md';
export const autoPlanModes = ['on', 'ask', 'off'];

export function normalizeAutoPlanMode(value, fallback = 'on') {
  const raw = String(value ?? '').trim().toLowerCase();
  if (!raw) return fallback;
  if (raw === 'on' || raw === 'auto' || raw === '1' || raw === 'true' || raw === 'yes') return 'on';
  if (raw === 'ask' || raw === 'prompt' || raw === 'confirm') return 'ask';
  if (raw === 'off' || raw === '0' || raw === 'false' || raw === 'no' || raw === 'disabled') return 'off';
  return fallback;
}

export function resolvePlanPath(workspace, relPath = defaultPlanRelPath) {
  return join(workspace, relPath);
}

export function parsePlanMarkdown(markdown) {
  const raw = String(markdown ?? '').replace(/\r\n?/g, '\n');
  const lines = raw.split('\n');
  let title = '';
  const milestones = [];
  let inFence = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;

    if (!title) {
      const h1 = line.match(/^#\s+(.+)$/);
      if (h1) {
        title = h1[1].replace(/^Plan:\s*/i, '').trim();
        continue;
      }
    }

    const checkbox = line.match(/^(\s*)[-*+]\s+\[([ xX~-])\]\s+(.+)$/);
    if (checkbox) {
      const mark = checkbox[2];
      const status = mark === 'x' || mark === 'X'
        ? 'done'
        : mark === '-'
          ? 'skipped'
          : mark === '~'
            ? 'in_progress'
            : 'pending';
      milestones.push({
        index: milestones.length,
        lineNumber: i + 1,
        indent: checkbox[1].length,
        status,
        text: checkbox[3].trim(),
        raw: line,
      });
    }
  }

  const total = milestones.length;
  const done = milestones.filter(m => m.status === 'done' || m.status === 'skipped').length;
  const skipped = milestones.filter(m => m.status === 'skipped').length;
  const pending = milestones.filter(m => m.status === 'pending' || m.status === 'in_progress');
  const next = pending[0] || null;
  const percent = total > 0 ? Math.round((100 * done) / total) : 0;
  const completed = total > 0 && pending.length === 0;

  return {
    title: title || 'Action Plan',
    milestones,
    total,
    done,
    skipped,
    pending,
    next,
    percent,
    completed,
  };
}

export async function readPlanFile(workspace, relPath = defaultPlanRelPath) {
  const filePath = resolvePlanPath(workspace, relPath);
  let raw;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
  return {
    path: filePath,
    relPath,
    raw,
    ...parsePlanMarkdown(raw),
  };
}

export function formatPlanMarkdown({ title = 'Action Plan', objective = '', guardrails = [], milestones = [] } = {}) {
  const cleanTitle = String(title || 'Action Plan').replace(/^Plan:\s*/i, '').trim() || 'Action Plan';
  const cleanObjective = String(objective || '').trim() || `Complete all milestones for ${cleanTitle}.`;
  const cleanGuardrails = Array.isArray(guardrails)
    ? guardrails.map(g => String(g || '').trim()).filter(Boolean)
    : [];
  const effectiveGuardrails = cleanGuardrails.length
    ? cleanGuardrails
    : [
        'Do not commit, push, or perform destructive actions unless explicitly requested.',
        'Verify each milestone with concrete checks before marking it [x].',
        'Work through milestones sequentially without pausing for routine confirmations.',
      ];

  const lines = [
    `# Plan: ${cleanTitle}`,
    '',
    '## Objective',
    cleanObjective,
    '',
    '## Guardrails',
    ...effectiveGuardrails.map(g => `- ${g}`),
    '',
    '## Milestones',
    '',
  ];

  milestones.forEach((m, idx) => {
    const step = typeof m === 'string' ? m.trim() : String(m?.step || '').trim();
    if (!step) return;
    const numbered = /^\d+\.\s+/.test(step) ? step : `${idx + 1}. ${step}`;
    lines.push(`- [ ] ${numbered}`);
    const verify = typeof m === 'object' && m?.verify ? String(m.verify).trim() : '';
    const ifBlocked = typeof m === 'object' && m?.ifBlocked ? String(m.ifBlocked).trim() : '';
    if (verify) lines.push(`  - Verify: ${verify}`);
    if (ifBlocked) lines.push(`  - If blocked: ${ifBlocked}`);
  });

  lines.push('', '## Progress Log', '- _Not started yet._', '');
  return lines.join('\n');
}

export async function writePlanFile(workspace, markdown, relPath = defaultPlanRelPath) {
  const filePath = resolvePlanPath(workspace, relPath);
  await mkdir(dirname(filePath), { recursive: true });
  const text = String(markdown ?? '');
  await writeFile(filePath, text, 'utf8');
  return {
    path: filePath,
    relPath,
    raw: text,
    ...parsePlanMarkdown(text),
  };
}

export async function clearPlanFile(workspace, relPath = defaultPlanRelPath) {
  const filePath = resolvePlanPath(workspace, relPath);
  try {
    await unlink(filePath);
    return true;
  } catch (err) {
    if (err?.code === 'ENOENT') return false;
    throw err;
  }
}

export function planBar(planState, columns = 80) {
  if (!planState) return '';
  const total = Number(planState.total) || 0;
  const done = Number(planState.done) || 0;
  const pct = Number.isFinite(planState.percent)
    ? Math.min(100, Math.max(0, Math.round(planState.percent)))
    : (total > 0 ? Math.min(100, Math.max(0, Math.round((100 * done) / total))) : 0);
  const filled = Math.min(10, Math.max(0, Math.floor((10 * pct) / 100)));
  const bar = '━'.repeat(filled) + '─'.repeat(10 - filled);
  if (columns < 16) return `Plan ${pct}%`;
  if (columns < 52) return `Plan ${bar} ${pct}%`;
  return `Plan  ${bar} ${pct}%`;
}

export function buildPlanDraftPrompt({ goal, relPath = defaultPlanRelPath, existingPlan = null } = {}) {
  const existingNote = existingPlan
    ? `An existing plan is already at ${relPath} ("${existingPlan.title}", ${existingPlan.done}/${existingPlan.total} done). Inspect it first so you can refine or replace it appropriately.`
    : `No plan exists yet at ${relPath}.`;
  const goalBlock = goal
    ? `User goal:\n${goal}`
    : 'The user wants to draft a new action plan. Inspect the workspace and ask what goal they want to achieve.';

  return [
    `[PLANNING MODE — DO NOT EXECUTE YET]`,
    goalBlock,
    '',
    existingNote,
    '',
    `Instructions:`,
    `1. Inspect relevant workspace files, git status, or logs using read-only tools first. Do NOT edit project source files, run training jobs, or execute tasks yet.`,
    `2. If any critical detail is ambiguous (success criteria/metrics, GPU/time/cost guardrails, verification commands, fallback rules if blocked, or commit/branch policy), call ask_user ONCE with 2-4 concise questions (or clickable options) to clarify before writing the plan.`,
    `3. Write a clear, actionable Markdown blueprint to \`${relPath}\` using write_file with this structure:`,
    `   - \`# Plan: <concise title>\``,
    `   - \`## Objective\` (1-3 sentences)`,
    `   - \`## Guardrails\` (hard constraints: GPU/time limits, forbidden actions, commit policy, unattended autonomy rule)`,
    `   - \`## Milestones\` using top-level Markdown checkboxes (\`- [ ] 1. ...\`), each with concrete indented \`Verify:\` check and \`If blocked:\` fallback`,
    `   - \`## Progress Log\` (placeholder section where execution logs will be appended)`,
    `4. Keep milestones focused and verifiable (typically 3-7 milestones).`,
    `5. After saving \`${relPath}\`, present a concise summary and remind the user they can edit \`${relPath}\`, run \`/review\` for a Codex critique, or start execution with \`/plan run\`.`,
  ].join('\n');
}

export function buildPlanEditPrompt({ note, relPath = defaultPlanRelPath } = {}) {
  return [
    `[PLAN EDIT MODE — DO NOT EXECUTE YET]`,
    `Read \`${relPath}\`, apply the user's requested changes below, and save the updated blueprint back to \`${relPath}\`.`,
    `Keep the Markdown checkbox structure (\`- [ ]\`, \`- [x]\`, \`- [-]\`) intact and do NOT execute any milestones yet.`,
    '',
    `Requested changes:\n${note}`,
  ].join('\n');
}

export function buildPlanMilestonePrompt({ plan, milestone, stepNumber, totalSteps, relPath = defaultPlanRelPath, retryCategory = '' } = {}) {
  const safeCategory = /^[a-z0-9_]+$/i.test(String(retryCategory || '').trim())
    ? String(retryCategory).trim()
    : '';
  const retryBlock = safeCategory
    ? [
        '',
        `Recovery note: A previous attempt on this milestone was interrupted by a transient error (${safeCategory}). Inspect existing workspace files, git diff, and \`${relPath}\` first, then continue from where it left off without redoing already-completed work.`,
      ]
    : [];
  return [
    `[AUTONOMOUS PLAN EXECUTION — Milestone ${stepNumber}/${totalSteps} (${plan.percent}% complete)]`,
    `Blueprint file: \`${relPath}\` ("${plan.title}")`,
    `Current milestone (line ${milestone.lineNumber}):`,
    `  ${milestone.text}`,
    ...retryBlock,
    '',
    `Instructions:`,
    `1. Read \`${relPath}\` to confirm all Guardrails, context, and this milestone's Verify / If blocked rules.`,
    `2. Execute ONLY this milestone thoroughly and run its verification check.`,
    `3. Unattended autonomy: the user may be away (e.g. overnight). Do NOT block waiting for user input. If a non-fatal issue occurs, follow the milestone's fallback rule, record the diagnosis/assumption, and continue safely.`,
    `4. Before finishing this turn, update \`${relPath}\`:`,
    `   - Mark line ${milestone.lineNumber} from \`- [ ]\` to \`- [x]\` when verified (or \`- [-]\` if skipped via fallback).`,
    `   - Append a concise timestamped bullet under \`## Progress Log\` with key results, metrics, or commits.`,
    `5. Finish with a concise milestone outcome summary (what was done, verification result, and any key numbers).`,
  ].join('\n');
}

export function parsePlanMaxRetries(value, defaultMax = 8) {
  if (value === undefined || value === null || String(value).trim() === '') return defaultMax;
  const normalized = String(value).trim().toLowerCase();
  if (normalized === 'infinite' || normalized === 'infinity' || normalized === 'forever' || normalized === '-1') {
    return Infinity;
  }
  if (normalized === '0' || normalized === 'off' || normalized === 'false' || normalized === 'no') {
    return 0;
  }
  const num = Number(normalized);
  if (Number.isInteger(num) && num > 0) return num;
  return defaultMax;
}

const TRANSIENT_PLAN_ERROR_CODES = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'EAI_NONAME',
  'EAI_FAIL',
  'EAI_NODATA',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ENETDOWN',
  'EHOSTDOWN',
  'ENETRESET',
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ETIMEDOUT',
  'EPIPE',
  'ERR_SOCKET_CLOSED',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_CLOSED',
]);

const TRANSIENT_PROVIDER_STATUSES = new Set([
  'UNAVAILABLE',
  'RESOURCE_EXHAUSTED',
  'DEADLINE_EXCEEDED',
  'INTERNAL',
  'ABORTED',
]);

const FATAL_PROVIDER_STATUSES = new Set([
  'INVALID_ARGUMENT',
  'UNAUTHENTICATED',
  'PERMISSION_DENIED',
  'NOT_FOUND',
  'FAILED_PRECONDITION',
]);

const TRANSIENT_PROVIDER_TYPES = new Set([
  'server_error',
  'rate_limit_error',
  'overloaded_error',
  'timeout_error',
  'api_connection_error',
]);

const FATAL_PROVIDER_TYPES = new Set([
  'invalid_request_error',
  'authentication_error',
  'permission_error',
  'not_found_error',
]);

const TRANSIENT_PROVIDER_CODE_STRINGS = new Set([
  'rate_limit_exceeded',
  'server_error',
  'service_unavailable',
  'overloaded',
  'timeout',
  'request_timeout',
  'temporarily_unavailable',
]);

const FATAL_PROVIDER_CODE_STRINGS = new Set([
  'invalid_api_key',
  'authentication_error',
  'insufficient_quota',
  'invalid_request_error',
  'model_not_found',
]);

function extractHttpStatus(cur) {
  for (const raw of [cur.status, cur.statusCode, cur.providerCode]) {
    const n = Number(raw);
    if (Number.isInteger(n) && n >= 400 && n <= 599) return n;
  }
  const msg = String(cur.message || '');
  const httpMatch = msg.match(/\bHTTP\s+(\d{3})\b/i);
  if (httpMatch) {
    const n = Number(httpMatch[1]);
    if (Number.isInteger(n) && n >= 400 && n <= 599) return n;
  }
  return null;
}

export function isTransientPlanError(error) {
  if (!error || typeof error !== 'object') return false;
  if (error.name === 'CancelledError' || error.name === 'AbortError') return false;

  const queue = [error];
  const seen = new Set();
  while (queue.length) {
    const cur = queue.shift();
    if (!cur || typeof cur !== 'object' || seen.has(cur)) continue;
    seen.add(cur);
    if (cur.name === 'CancelledError' || cur.name === 'AbortError') return false;
    const httpStatus = extractHttpStatus(cur);
    const providerStatus = String(cur.providerStatus || '').trim().toUpperCase();
    const providerType = String(cur.providerType || '').trim().toLowerCase();
    const providerCodeStr = typeof cur.providerCode === 'string' ? cur.providerCode.trim().toLowerCase() : '';

    // Fatal HTTP 4xx (except 408/429) and fatal provider codes/statuses/types always take precedence.
    if (httpStatus !== null && httpStatus >= 400 && httpStatus < 500 && httpStatus !== 408 && httpStatus !== 429) {
      return false;
    }
    if (providerStatus && FATAL_PROVIDER_STATUSES.has(providerStatus)) return false;
    if (providerCodeStr && FATAL_PROVIDER_CODE_STRINGS.has(providerCodeStr)) return false;
    if (providerType && FATAL_PROVIDER_TYPES.has(providerType)) return false;

    if (cur.name === 'TimeoutError' || Boolean(cur.timeoutKind)) return true;
    if (httpStatus !== null && (httpStatus === 408 || httpStatus === 429 || (httpStatus >= 500 && httpStatus <= 599))) {
      return true;
    }
    if (providerStatus && TRANSIENT_PROVIDER_STATUSES.has(providerStatus)) return true;
    if (providerCodeStr && TRANSIENT_PROVIDER_CODE_STRINGS.has(providerCodeStr)) return true;
    if (providerType && TRANSIENT_PROVIDER_TYPES.has(providerType)) return true;

    const code = String(cur.code || '');
    if (code && TRANSIENT_PLAN_ERROR_CODES.has(code)) return true;

    const msg = String(cur.message || '');
    if (/\b(?:timed out|stream stalled|timeout|fetch failed|socket hang up|terminated|network error|other side closed|offline|connection reset|connection closed|stream ended before the response was complete|stream ended during an event|overloaded|rate limit|temporarily unavailable|service unavailable|bad gateway|gateway timeout|internal error|returned no content|empty stream)\b/i.test(msg)) {
      return true;
    }
    if (cur.cause) queue.push(cur.cause);
    if (Array.isArray(cur.errors)) {
      for (const nested of cur.errors) queue.push(nested);
    }
  }
  return false;
}

export function classifyPlanRecoveryCategory(error) {
  if (!error || typeof error !== 'object') return 'transient_error';
  const queue = [error];
  const seen = new Set();
  while (queue.length) {
    const cur = queue.shift();
    if (!cur || typeof cur !== 'object' || seen.has(cur)) continue;
    seen.add(cur);
    if (cur.timeoutKind === 'headers') return 'headers_timeout';
    if (cur.timeoutKind === 'stream_progress') return 'stream_progress_timeout';
    if (cur.timeoutKind === 'stream_idle') return 'stream_idle_timeout';
    if (cur.name === 'TimeoutError') return 'timeout';
    const providerStatus = String(cur.providerStatus || '').trim().toUpperCase();
    if (providerStatus === 'RESOURCE_EXHAUSTED') return 'provider_rate_limit';
    if (providerStatus === 'UNAVAILABLE' || providerStatus === 'INTERNAL' || providerStatus === 'DEADLINE_EXCEEDED') {
      return 'provider_server_error';
    }
    const providerType = String(cur.providerType || '').trim().toLowerCase();
    const providerCodeStr = typeof cur.providerCode === 'string' ? cur.providerCode.trim().toLowerCase() : '';
    if (providerType === 'rate_limit_error' || providerCodeStr === 'rate_limit_exceeded') return 'provider_rate_limit';
    if (providerType === 'server_error' || providerType === 'overloaded_error' || providerCodeStr === 'server_error' || providerCodeStr === 'service_unavailable' || providerCodeStr === 'overloaded') {
      return 'provider_server_error';
    }
    if (providerType === 'timeout_error' || providerCodeStr === 'timeout' || providerCodeStr === 'request_timeout') return 'timeout';
    const status = extractHttpStatus(cur);
    if (status === 429) return 'provider_rate_limit';
    if (status === 408) return 'headers_timeout';
    if (status !== null && status >= 500) return 'provider_server_error';
    const code = String(cur.code || '');
    if (code === 'UND_ERR_HEADERS_TIMEOUT') return 'headers_timeout';
    if (code === 'UND_ERR_BODY_TIMEOUT') return 'stream_idle_timeout';
    if (code && TRANSIENT_PLAN_ERROR_CODES.has(code)) return 'network_disconnect';
    const msg = String(cur.message || '');
    if (/\b(?:stream stalled|timed out|timeout)\b/i.test(msg)) return 'timeout';
    if (/\b(?:rate limit|overloaded)\b/i.test(msg)) return 'provider_rate_limit';
    if (/\b(?:stream ended|empty stream|returned no content)\b/i.test(msg)) return 'stream_interrupted';
    if (/\b(?:fetch failed|socket hang up|network error|connection reset|connection closed|offline)\b/i.test(msg)) {
      return 'network_disconnect';
    }
    if (cur.cause) queue.push(cur.cause);
    if (Array.isArray(cur.errors)) {
      for (const nested of cur.errors) queue.push(nested);
    }
  }
  return 'transient_error';
}

export function parsePlanCommand(rawArg = '') {
  const trimmed = String(rawArg || '').trim();
  if (!trimmed) return { action: 'status', arg: '' };
  const match = trimmed.match(/^(\S+)(?:\s+([\s\S]+))?$/);
  const first = (match?.[1] || '').toLowerCase();
  const rest = (match?.[2] || '').trim();
  if (first === 'status' || first === 'show') return { action: 'status', arg: rest };
  if (first === 'run' || first === 'start' || first === 'resume' || first === 'go') return { action: 'run', arg: rest };
  if (first === 'pause' || first === 'stop') return { action: 'pause', arg: rest };
  if (first === 'edit' || first === 'update') return { action: 'edit', arg: rest };
  if (first === 'clear' || first === 'delete' || first === 'rm') return { action: 'clear', arg: rest };
  if (first === 'auto' || first === 'auto-plan') return { action: 'auto', arg: rest };
  if (first === 'new' || first === 'create' || first === 'draft') return { action: 'draft', arg: rest };
  return { action: 'draft', arg: trimmed };
}

export function createPlanRunner({
  workspace,
  relPath = defaultPlanRelPath,
  enqueueMilestone,
  removeQueuedMilestones = null,
  onStateChange = () => {},
  onMilestoneComplete = () => {},
  onPlanFinished = () => {},
  onPlanPaused = () => {},
  onPlanRetry = () => {},
  maxSameMilestoneAttempts = 2,
  maxTransientRetries = 8,
  transientRetryInitialMs = 15_000,
  transientRetryMaxMs = 5 * 60 * 1000,
} = {}) {
  let running = false;
  let paused = false;
  let runGeneration = 0;
  let chatId = null;
  let startedAt = 0;
  let completedInRun = 0;
  let lastPlan = null;
  let currentMilestone = null;
  let lastAttemptKey = '';
  let sameAttemptCount = 0;
  let transientErrorKey = '';
  let transientErrorCount = 0;
  let retryTimer = null;
  let retrying = null;

  function safeNotify(fn, ...args) {
    try {
      const res = fn?.(...args);
      if (res && typeof res.then === 'function') res.catch(() => {});
    } catch {}
  }

  function clearRetryTimer() {
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    retrying = null;
  }

  function snapshot() {
    const total = lastPlan?.total ?? 0;
    const done = lastPlan?.done ?? 0;
    const percent = lastPlan?.percent ?? 0;
    return {
      running,
      paused,
      runId: runGeneration,
      chatId,
      relPath,
      title: lastPlan?.title || '',
      total,
      done,
      percent,
      completed: Boolean(lastPlan?.completed),
      currentMilestone,
      nextMilestone: lastPlan?.next || null,
      retrying: retrying ? { ...retrying } : null,
      startedAt,
      completedInRun,
    };
  }

  function emitState() {
    safeNotify(onStateChange, snapshot());
  }

  function isMilestoneItemCurrent(item) {
    if (!item?.planMilestone) return true;
    if (!running || paused) return false;
    if (item.planRunId !== undefined && item.planRunId !== runGeneration) return false;
    return true;
  }

  async function refresh() {
    lastPlan = await readPlanFile(workspace, relPath);
    emitState();
    return lastPlan;
  }

  function enqueueNext(plan, { isErrorRetry = false, retryCategory = '' } = {}) {
    const next = plan?.next;
    if (!next) {
      runGeneration++;
      clearRetryTimer();
      running = false;
      paused = true;
      currentMilestone = null;
      emitState();
      safeNotify(onPlanPaused, snapshot(), `Blueprint file ${relPath} has no actionable checkbox milestones.`);
      return false;
    }
    const attemptKey = `${next.index}:${next.text}`;
    if (!isErrorRetry) {
      if (attemptKey === lastAttemptKey) {
        sameAttemptCount++;
        if (sameAttemptCount > maxSameMilestoneAttempts) {
          runGeneration++;
          clearRetryTimer();
          running = false;
          paused = true;
          currentMilestone = null;
          emitState();
          safeNotify(onPlanPaused, snapshot(), `Milestone "${next.text}" was not checked off after ${maxSameMilestoneAttempts} attempts. Paused to prevent looping.`);
          return false;
        }
      } else {
        lastAttemptKey = attemptKey;
        sameAttemptCount = 1;
        transientErrorKey = '';
        transientErrorCount = 0;
      }
    } else if (attemptKey !== lastAttemptKey) {
      lastAttemptKey = attemptKey;
      sameAttemptCount = 1;
    }

    const stepNumber = plan.done + 1;
    currentMilestone = {
      index: next.index,
      lineNumber: next.lineNumber,
      text: next.text,
      stepNumber,
      totalSteps: plan.total,
    };
    const activeRunId = runGeneration;
    emitState();

    const prompt = buildPlanMilestonePrompt({
      plan,
      milestone: next,
      stepNumber,
      totalSteps: plan.total,
      relPath,
      retryCategory,
    });
    enqueueMilestone({
      chatId: chatId ?? undefined,
      label: `Plan [${stepNumber}/${plan.total}]: ${next.text}`,
      parts: [{ text: prompt }],
      inputSource: chatId ? 'telegram' : 'interactive',
      planMilestone: currentMilestone,
      planRunId: activeRunId,
      planAutonomous: true,
    });
    return true;
  }

  async function start({ chatId: targetChatId = null } = {}) {
    if (running) {
      return { ok: false, reason: 'already_running', snapshot: snapshot() };
    }
    const plan = await readPlanFile(workspace, relPath);
    lastPlan = plan;
    if (!plan) {
      emitState();
      return { ok: false, reason: 'missing', snapshot: snapshot() };
    }
    if (plan.total === 0) {
      emitState();
      return { ok: false, reason: 'empty', snapshot: snapshot() };
    }
    if (plan.completed) {
      emitState();
      return { ok: false, reason: 'completed', snapshot: snapshot() };
    }

    runGeneration++;
    clearRetryTimer();
    running = true;
    paused = false;
    chatId = targetChatId ?? chatId;
    startedAt = Date.now();
    completedInRun = 0;
    lastAttemptKey = '';
    sameAttemptCount = 0;
    transientErrorKey = '';
    transientErrorCount = 0;

    enqueueNext(plan);
    return { ok: true, snapshot: snapshot() };
  }

  function pause(reason = '') {
    const wasRunning = running;
    runGeneration++;
    clearRetryTimer();
    running = false;
    paused = true;
    currentMilestone = null;
    try { removeQueuedMilestones?.(); } catch {}
    emitState();
    if (wasRunning && reason) {
      safeNotify(onPlanPaused, snapshot(), reason);
    }
    return wasRunning;
  }

  function onQueuedMilestoneDropped(item, reason = 'clear') {
    if (!item?.planMilestone) return false;
    if (!running || paused) return false;
    if (item.planRunId !== undefined && item.planRunId !== runGeneration) return false;
    const msg = reason === 'cancel'
      ? 'Plan execution paused (queued milestone cancelled). Run /plan run to resume.'
      : 'Plan execution paused (queued milestone was cleared). Run /plan run to resume.';
    return pause(msg);
  }

  async function onMilestoneTurnComplete(item, result) {
    if (!item?.planMilestone) return;
    if (item.planRunId !== undefined && item.planRunId !== runGeneration) return;
    const gen = runGeneration;
    const prevDone = lastPlan?.done ?? 0;
    const updated = await readPlanFile(workspace, relPath);
    if (gen !== runGeneration) return;
    clearRetryTimer();
    lastPlan = updated;

    if (!updated) {
      runGeneration++;
      running = false;
      paused = false;
      currentMilestone = null;
      emitState();
      safeNotify(onPlanPaused, snapshot(), `Blueprint file ${relPath} was removed during execution.`);
      return;
    }

    if (updated.done > prevDone) {
      completedInRun += updated.done - prevDone;
    }
    const nextKey = updated.next ? `${updated.next.index}:${updated.next.text}` : '';
    if (updated.done > prevDone || !nextKey || nextKey !== transientErrorKey) {
      transientErrorKey = '';
      transientErrorCount = 0;
    }

    const finishedMilestone = item.planMilestone;
    currentMilestone = null;
    emitState();

    await onMilestoneComplete(snapshot(), finishedMilestone, result);

    if (gen !== runGeneration || !running || paused) return;

    if (updated.completed) {
      runGeneration++;
      running = false;
      paused = false;
      emitState();
      await onPlanFinished(snapshot(), result);
      return;
    }

    if (updated.total === 0 || !updated.next) {
      runGeneration++;
      running = false;
      paused = true;
      currentMilestone = null;
      emitState();
      safeNotify(onPlanPaused, snapshot(), `Blueprint file ${relPath} has no actionable checkbox milestones.`);
      return;
    }

    enqueueNext(updated);
  }

  function onMilestoneTurnCancelled(item) {
    if (!item?.planMilestone) return;
    if (!running) return;
    if (item.planRunId !== undefined && item.planRunId !== runGeneration) return;
    runGeneration++;
    clearRetryTimer();
    running = false;
    paused = true;
    currentMilestone = null;
    try { removeQueuedMilestones?.(); } catch {}
    emitState();
    safeNotify(onPlanPaused, snapshot(), 'Plan execution paused (turn cancelled). Run /plan run to resume.');
  }

  function onMilestoneTurnError(error, item) {
    if (!item?.planMilestone) return { retrying: false };
    if (!running || paused) return { retrying: false };
    if (item.planRunId !== undefined && item.planRunId !== runGeneration) return { retrying: false };
    const maxRetries = Number.isFinite(maxTransientRetries)
      ? Math.max(0, maxTransientRetries)
      : (maxTransientRetries === Infinity ? Infinity : 8);

    const failedMilestone = item.planMilestone;
    const failedKey = `${failedMilestone.index}:${failedMilestone.text}`;
    if (failedKey !== transientErrorKey) {
      transientErrorKey = failedKey;
      transientErrorCount = 0;
    }

    if (maxRetries > 0 && isTransientPlanError(error) && transientErrorCount < maxRetries) {
      transientErrorCount++;
      const exp = Math.min(Math.max(0, transientErrorCount - 1), 5);
      const waitMs = Math.min(transientRetryMaxMs, Math.max(10, Math.round(transientRetryInitialMs * (2 ** exp))));
      const category = classifyPlanRecoveryCategory(error);
      const gen = runGeneration;
      clearRetryTimer();
      currentMilestone = null;
      retrying = {
        attempt: transientErrorCount,
        maxAttempts: maxRetries,
        waitMs,
        retryAt: Date.now() + waitMs,
        category,
        milestone: failedMilestone,
      };
      // Install timer BEFORE notifying observers so observer errors can never strand the runner.
      retryTimer = setTimeout(async () => {
        if (gen !== runGeneration || !running || paused) return;
        retryTimer = null;
        if (retrying) retrying = { ...retrying, preparing: true };
        try {
          const updated = await readPlanFile(workspace, relPath);
          if (gen !== runGeneration || !running || paused) return;
          retrying = null;
          lastPlan = updated;
          if (!updated) {
            runGeneration++;
            running = false;
            paused = false;
            currentMilestone = null;
            emitState();
            safeNotify(onPlanPaused, snapshot(), `Blueprint file ${relPath} was removed during execution.`);
            return;
          }
          if (updated.completed) {
            runGeneration++;
            running = false;
            paused = false;
            currentMilestone = null;
            emitState();
            await Promise.resolve(onPlanFinished(snapshot(), null)).catch(() => {});
            return;
          }
          if (updated.total === 0 || !updated.next) {
            runGeneration++;
            running = false;
            paused = true;
            currentMilestone = null;
            emitState();
            safeNotify(onPlanPaused, snapshot(), `Blueprint file ${relPath} has no actionable checkbox milestones.`);
            return;
          }
          const nextKey = `${updated.next.index}:${updated.next.text}`;
          if (nextKey !== failedKey) {
            // Previous milestone was already checked off before the error; advance cleanly with fresh budget.
            transientErrorKey = '';
            transientErrorCount = 0;
            enqueueNext(updated, { isErrorRetry: false, retryCategory: '' });
          } else {
            enqueueNext(updated, { isErrorRetry: true, retryCategory: category });
          }
        } catch (retryErr) {
          if (gen !== runGeneration) return;
          retrying = null;
          runGeneration++;
          running = false;
          paused = true;
          currentMilestone = null;
          emitState();
          safeNotify(onPlanPaused, snapshot(), `Plan execution paused after retry failure: ${retryErr?.message || 'Unknown error'}`);
        }
      }, waitMs);
      emitState();
      safeNotify(onPlanRetry, snapshot(), {
        error,
        category,
        attempt: transientErrorCount,
        maxAttempts: maxRetries,
        waitMs,
        milestone: failedMilestone,
      });
      return { retrying: true, attempt: transientErrorCount, maxAttempts: maxRetries, waitMs, category };
    }

    runGeneration++;
    clearRetryTimer();
    running = false;
    paused = true;
    currentMilestone = null;
    try { removeQueuedMilestones?.(); } catch {}
    emitState();
    const suffix = transientErrorCount > 0
      ? ` (exhausted ${transientErrorCount} automatic retries)`
      : '';
    safeNotify(onPlanPaused, snapshot(), `Plan execution paused after error: ${error?.message || 'Unknown error'}${suffix}`);
    return { retrying: false };
  }

  return {
    start,
    pause,
    refresh,
    snapshot,
    isMilestoneItemCurrent,
    onQueuedMilestoneDropped,
    onMilestoneTurnComplete,
    onMilestoneTurnCancelled,
    onMilestoneTurnError,
    get running() { return running; },
    get paused() { return paused; },
  };
}
