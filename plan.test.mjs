import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  buildPlanDraftPrompt,
  buildPlanMilestonePrompt,
  clearPlanFile,
  createPlanRunner,
  defaultPlanRelPath,
  formatPlanMarkdown,
  normalizeAutoPlanMode,
  parsePlanCommand,
  parsePlanMarkdown,
  planBar,
  readPlanFile,
  resolvePlanPath,
  writePlanFile,
} from './plan.mjs';

test('parsePlanMarkdown extracts title, milestone statuses, percent, and ignores fenced code blocks', () => {
  const md = [
    '# Plan: Overnight Training Sweep',
    '',
    '## Guardrails',
    '- GPU: 0 only',
    '',
    '```markdown',
    '- [ ] Not a real milestone inside code fence',
    '```',
    '',
    '## Milestones',
    '- [x] 1. Add gradient checkpointing',
    '- [-] 2. Skip optional warm-up',
    '- [ ] 3. Run 2h lr=1e-4 sweep',
    '- [ ] 4. Write morning summary',
  ].join('\n');

  const parsed = parsePlanMarkdown(md);
  assert.equal(parsed.title, 'Overnight Training Sweep');
  assert.equal(parsed.total, 4);
  assert.equal(parsed.done, 2);
  assert.equal(parsed.skipped, 1);
  assert.equal(parsed.percent, 50);
  assert.equal(parsed.completed, false);
  assert.equal(parsed.next.text, '3. Run 2h lr=1e-4 sweep');
  assert.equal(parsed.next.lineNumber, 13);
});

test('planBar formats progress across terminal widths and parsePlanCommand routes subcommands', () => {
  assert.equal(planBar({ done: 2, total: 5 }, 80), 'Plan  ━━━━────── 40%');
  assert.equal(planBar({ done: 2, total: 5 }, 40), 'Plan ━━━━────── 40%');
  assert.equal(planBar({ done: 2, total: 5 }, 12), 'Plan 40%');
  assert.equal(planBar({ done: 5, total: 5 }, 80), 'Plan  ━━━━━━━━━━ 100%');

  assert.deepEqual(parsePlanCommand(''), { action: 'status', arg: '' });
  assert.deepEqual(parsePlanCommand('status'), { action: 'status', arg: '' });
  assert.deepEqual(parsePlanCommand('run'), { action: 'run', arg: '' });
  assert.deepEqual(parsePlanCommand('pause'), { action: 'pause', arg: '' });
  assert.deepEqual(parsePlanCommand('clear'), { action: 'clear', arg: '' });
  assert.deepEqual(parsePlanCommand('edit add batch size cap'), { action: 'edit', arg: 'add batch size cap' });
  assert.deepEqual(parsePlanCommand('optimize dataloader overnight'), { action: 'draft', arg: 'optimize dataloader overnight' });

  const draft = buildPlanDraftPrompt({ goal: 'Stabilize training' });
  assert.match(draft, /PLANNING MODE — DO NOT EXECUTE YET/);
  assert.match(draft, /\.neon\/plan\.md/);
});

test('createPlanRunner executes milestones sequentially, tracks progress, and pauses on stuck milestones', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-plan-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const planPath = resolvePlanPath(dir);
  await mkdir(join(dir, '.neon'), { recursive: true });
  await writeFile(planPath, [
    '# Plan: Nightly Benchmarks',
    '',
    '## Milestones',
    '- [ ] 1. Run baseline',
    '- [ ] 2. Run tuned config',
  ].join('\n'));

  const queued = [];
  const completedMilestones = [];
  let finishedSnap = null;
  const states = [];

  const runner = createPlanRunner({
    workspace: dir,
    enqueueMilestone: item => queued.push(item),
    onStateChange: snap => states.push(snap),
    onMilestoneComplete: (snap, m) => completedMilestones.push({ done: snap.done, pct: snap.percent, text: m.text }),
    onPlanFinished: snap => { finishedSnap = snap; },
  });

  const startRes = await runner.start();
  assert.equal(startRes.ok, true);
  assert.equal(runner.running, true);
  assert.equal(queued.length, 1);
  assert.equal(queued[0].planAutonomous, true);
  assert.match(queued[0].label, /Plan \[1\/2\]: 1\. Run baseline/);

  // Simulate milestone 1 checking itself off in .neon/plan.md
  await writeFile(planPath, [
    '# Plan: Nightly Benchmarks',
    '',
    '## Milestones',
    '- [x] 1. Run baseline',
    '- [ ] 2. Run tuned config',
  ].join('\n'));
  await runner.onMilestoneTurnComplete(queued[0], { replyText: 'Baseline done' });
  assert.equal(completedMilestones.length, 1);
  assert.equal(completedMilestones[0].pct, 50);
  assert.equal(queued.length, 2);
  assert.match(queued[1].label, /Plan \[2\/2\]: 2\. Run tuned config/);

  // Simulate milestone 2 checking itself off
  await writeFile(planPath, [
    '# Plan: Nightly Benchmarks',
    '',
    '## Milestones',
    '- [x] 1. Run baseline',
    '- [x] 2. Run tuned config',
  ].join('\n'));
  await runner.onMilestoneTurnComplete(queued[1], { replyText: 'Tuned done' });
  assert.equal(runner.running, false);
  assert.ok(finishedSnap);
  assert.equal(finishedSnap.percent, 100);
  assert.equal(finishedSnap.done, 2);

  // Guard against infinite loop if a milestone is never checked off
  await writeFile(planPath, '# Plan: Loop Test\n\n- [ ] 1. Unchecked step\n');
  const stuckQueue = [];
  let pausedReason = '';
  const runner2 = createPlanRunner({
    workspace: dir,
    enqueueMilestone: item => stuckQueue.push(item),
    onPlanPaused: (_snap, reason) => { pausedReason = reason; },
    maxSameMilestoneAttempts: 2,
  });
  await runner2.start();
  // Even if lines are inserted above the unchecked milestone, shifting its line number, loop guard still triggers
  await writeFile(planPath, '# Plan: Loop Test\n\nExtra note\n\n- [ ] 1. Unchecked step\n');
  await runner2.onMilestoneTurnComplete(stuckQueue[0], {});
  assert.equal(runner2.running, true);
  assert.equal(stuckQueue.length, 2);
  await writeFile(planPath, '# Plan: Loop Test\n\nExtra note\nAnother note\n\n- [ ] 1. Unchecked step\n');
  await runner2.onMilestoneTurnComplete(stuckQueue[1], {});
  assert.equal(runner2.running, false);
  assert.equal(runner2.paused, true);
  assert.match(pausedReason, /not checked off after 2 attempts/i);

  assert.equal(await clearPlanFile(dir), true);
  assert.equal(await readPlanFile(dir), null);
  assert.equal(await clearPlanFile(dir), false);

  const mp = buildPlanMilestonePrompt({
    plan: { title: 'Demo', percent: 25 },
    milestone: { lineNumber: 4, text: '1. Do work' },
    stepNumber: 1,
    totalSteps: 4,
    relPath: defaultPlanRelPath,
  });
  assert.match(mp, /AUTONOMOUS PLAN EXECUTION — Milestone 1\/4 \(25% complete\)/);
});

test('normalizeAutoPlanMode, parsePlanCommand auto, formatPlanMarkdown, and writePlanFile round-trip cleanly', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-plan-fmt-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  assert.equal(normalizeAutoPlanMode('on'), 'on');
  assert.equal(normalizeAutoPlanMode('1'), 'on');
  assert.equal(normalizeAutoPlanMode('ask'), 'ask');
  assert.equal(normalizeAutoPlanMode('confirm'), 'ask');
  assert.equal(normalizeAutoPlanMode('off'), 'off');
  assert.equal(normalizeAutoPlanMode('0'), 'off');
  assert.equal(normalizeAutoPlanMode('bogus', null), null);
  assert.deepEqual(parsePlanCommand('auto ask'), { action: 'auto', arg: 'ask' });
  assert.deepEqual(parsePlanCommand('auto'), { action: 'auto', arg: '' });

  const md = formatPlanMarkdown({
    title: 'Refactor API',
    objective: 'Clean up handlers and add tests.',
    guardrails: ['Leave uncommitted', 'Run npm test'],
    milestones: [
      { step: 'Split router', verify: 'npm run check', ifBlocked: 'Log blockers' },
      { step: 'Add unit tests', verify: 'npm test' },
    ],
  });
  const written = await writePlanFile(dir, md);
  assert.equal(written.title, 'Refactor API');
  assert.equal(written.total, 2);
  assert.equal(written.done, 0);
  assert.equal(written.milestones[0].text, '1. Split router');
  assert.equal(written.milestones[1].text, '2. Add unit tests');

  const reread = await readPlanFile(dir);
  assert.equal(reread.title, 'Refactor API');
  assert.equal(reread.total, 2);
});
