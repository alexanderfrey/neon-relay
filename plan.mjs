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

export function buildPlanMilestonePrompt({ plan, milestone, stepNumber, totalSteps, relPath = defaultPlanRelPath } = {}) {
  return [
    `[AUTONOMOUS PLAN EXECUTION — Milestone ${stepNumber}/${totalSteps} (${plan.percent}% complete)]`,
    `Blueprint file: \`${relPath}\` ("${plan.title}")`,
    `Current milestone (line ${milestone.lineNumber}):`,
    `  ${milestone.text}`,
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
  onStateChange = () => {},
  onMilestoneComplete = () => {},
  onPlanFinished = () => {},
  onPlanPaused = () => {},
  maxSameMilestoneAttempts = 2,
} = {}) {
  let running = false;
  let paused = false;
  let chatId = null;
  let startedAt = 0;
  let completedInRun = 0;
  let lastPlan = null;
  let currentMilestone = null;
  let lastAttemptKey = '';
  let sameAttemptCount = 0;

  function snapshot() {
    const total = lastPlan?.total ?? 0;
    const done = lastPlan?.done ?? 0;
    const percent = lastPlan?.percent ?? 0;
    return {
      running,
      paused,
      chatId,
      relPath,
      title: lastPlan?.title || '',
      total,
      done,
      percent,
      completed: Boolean(lastPlan?.completed),
      currentMilestone,
      nextMilestone: lastPlan?.next || null,
      startedAt,
      completedInRun,
    };
  }

  function emitState() {
    onStateChange(snapshot());
  }

  async function refresh() {
    lastPlan = await readPlanFile(workspace, relPath);
    emitState();
    return lastPlan;
  }

  function enqueueNext(plan) {
    const next = plan.next;
    if (!next) return false;
    const attemptKey = `${next.index}:${next.text}`;
    if (attemptKey === lastAttemptKey) {
      sameAttemptCount++;
      if (sameAttemptCount > maxSameMilestoneAttempts) {
        running = false;
        paused = true;
        currentMilestone = null;
        emitState();
        onPlanPaused(snapshot(), `Milestone "${next.text}" was not checked off after ${maxSameMilestoneAttempts} attempts. Paused to prevent looping.`);
        return false;
      }
    } else {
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
    emitState();

    const prompt = buildPlanMilestonePrompt({
      plan,
      milestone: next,
      stepNumber,
      totalSteps: plan.total,
      relPath,
    });
    enqueueMilestone({
      chatId: chatId ?? undefined,
      label: `Plan [${stepNumber}/${plan.total}]: ${next.text}`,
      parts: [{ text: prompt }],
      inputSource: chatId ? 'telegram' : 'interactive',
      planMilestone: currentMilestone,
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

    running = true;
    paused = false;
    chatId = targetChatId ?? chatId;
    startedAt = Date.now();
    completedInRun = 0;
    lastAttemptKey = '';
    sameAttemptCount = 0;

    enqueueNext(plan);
    return { ok: true, snapshot: snapshot() };
  }

  function pause(reason = '') {
    const wasRunning = running;
    running = false;
    paused = true;
    currentMilestone = null;
    emitState();
    if (wasRunning && reason) {
      onPlanPaused(snapshot(), reason);
    }
    return wasRunning;
  }

  async function onMilestoneTurnComplete(item, result) {
    if (!item?.planMilestone) return;
    const prevDone = lastPlan?.done ?? 0;
    const updated = await readPlanFile(workspace, relPath);
    lastPlan = updated;

    if (!updated) {
      running = false;
      paused = false;
      currentMilestone = null;
      emitState();
      onPlanPaused(snapshot(), `Blueprint file ${relPath} was removed during execution.`);
      return;
    }

    if (updated.done > prevDone) {
      completedInRun += updated.done - prevDone;
    }

    const finishedMilestone = item.planMilestone;
    currentMilestone = null;
    emitState();

    await onMilestoneComplete(snapshot(), finishedMilestone, result);

    if (!running || paused) return;

    if (updated.completed) {
      running = false;
      paused = false;
      emitState();
      await onPlanFinished(snapshot(), result);
      return;
    }

    enqueueNext(updated);
  }

  function onMilestoneTurnCancelled(item) {
    if (!item?.planMilestone) return;
    if (!running) return;
    running = false;
    paused = true;
    currentMilestone = null;
    emitState();
    onPlanPaused(snapshot(), 'Plan execution paused (turn cancelled). Run /plan run to resume.');
  }

  function onMilestoneTurnError(error, item) {
    if (!item?.planMilestone) return;
    if (!running) return;
    running = false;
    paused = true;
    currentMilestone = null;
    emitState();
    onPlanPaused(snapshot(), `Plan execution paused after error: ${error?.message || 'Unknown error'}`);
  }

  return {
    start,
    pause,
    refresh,
    snapshot,
    onMilestoneTurnComplete,
    onMilestoneTurnCancelled,
    onMilestoneTurnError,
    get running() { return running; },
    get paused() { return paused; },
  };
}
