import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildTrajectories, createAuditLogger, parseAuditJsonl } from './audit.mjs';
import {
  buildReviewPrompt,
  createSessionReviewer,
  parseCodexJsonl,
  parseReviewAutoApply,
  parseReviewMaxRounds,
  parseReviewMode,
  parseReviewVerdict,
  parseReviewerBackend,
  resolveReviewerConfig,
  runCodexExec,
} from './reviewer.mjs';
import { createTelegramRelay } from './telegram.mjs';

test('resolveReviewerConfig parses CLI flags, env vars, defaults, and rejects invalid values', () => {
  assert.deepEqual(resolveReviewerConfig({ env: {}, localEnv: {} }), {
    backend: 'off',
    enabled: false,
    mode: 'changes',
    autoApply: true,
    autoApplyLevel: 'issues',
    maxAutoRounds: 3,
    model: '',
    codexBin: 'codex',
  });

  const fromEnv = resolveReviewerConfig({
    env: {
      NEON_REVIEWER: 'codex',
      NEON_REVIEW_MODE: 'always',
      NEON_REVIEW_AUTO_APPLY: '0',
      NEON_REVIEW_AUTO_APPLY_LEVEL: 'all',
      NEON_REVIEW_MAX_ROUNDS: '5',
      NEON_REVIEWER_MODEL: 'o3',
      NEON_CODEX_BIN: '/usr/local/bin/codex',
    },
  });
  assert.deepEqual(fromEnv, {
    backend: 'codex',
    enabled: true,
    mode: 'always',
    autoApply: false,
    autoApplyLevel: 'all',
    maxAutoRounds: 5,
    model: 'o3',
    codexBin: '/usr/local/bin/codex',
  });

  const override = resolveReviewerConfig({
    reviewerFlag: 'off',
    reviewModeFlag: 'manual',
    autoApplyFlag: true,
    maxAutoRoundsFlag: '2',
    env: { NEON_REVIEWER: 'codex', NEON_REVIEW_AUTO_APPLY: '0' },
  });
  assert.equal(override.enabled, false);
  assert.equal(override.mode, 'manual');
  assert.equal(override.autoApply, true);
  assert.equal(override.maxAutoRounds, 2);

  assert.throws(() => parseReviewerBackend('unknown'), /Invalid reviewer backend/);
  assert.throws(() => parseReviewMode('weekly'), /Invalid review mode/);
  assert.throws(() => parseReviewAutoApply('maybe'), /Invalid auto-apply value/);
  assert.throws(() => parseReviewMaxRounds('0'), /Invalid max auto-review rounds/);
  assert.throws(() => parseReviewMaxRounds('11'), /Invalid max auto-review rounds/);
});

test('parseCodexJsonl extracts thread_id, agent_message text, usage, and errors', () => {
  const stdout = [
    'not json noise',
    JSON.stringify({ type: 'thread.started', thread_id: 'thr_abc123' }),
    JSON.stringify({ type: 'item.completed', item: { type: 'reasoning', text: 'checking file' } }),
    JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'VERDICT: LGTM\nClean change.' } }),
    JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1200, output_tokens: 45 } }),
  ].join('\n');

  const parsed = parseCodexJsonl(stdout);
  assert.equal(parsed.threadId, 'thr_abc123');
  assert.equal(parsed.text, 'VERDICT: LGTM\nClean change.');
  assert.deepEqual(parsed.usage, { input_tokens: 1200, output_tokens: 45 });
  assert.deepEqual(parsed.errors, []);

  const failed = parseCodexJsonl(JSON.stringify({ type: 'turn.failed', error: { message: 'auth expired' } }));
  assert.deepEqual(failed.errors, ['auth expired']);
});

test('parseReviewVerdict parses LGTM, SUGGESTIONS, ISSUES, and plain fallback', () => {
  assert.deepEqual(parseReviewVerdict('VERDICT: LGTM\nLooks solid and tests pass.'), {
    verdict: 'lgtm',
    body: 'Looks solid and tests pass.',
    raw: 'VERDICT: LGTM\nLooks solid and tests pass.',
  });

  const issues = parseReviewVerdict('**VERDICT: ISSUES**\n- `a.mjs:12` misses null check');
  assert.equal(issues.verdict, 'issues');
  assert.equal(issues.body, '- `a.mjs:12` misses null check');

  const suggestions = parseReviewVerdict('### VERDICT: SUGGESTIONS\n- Consider extracting helper');
  assert.equal(suggestions.verdict, 'suggestions');
  assert.equal(suggestions.body, '- Consider extracting helper');

  const plain = parseReviewVerdict('General commentary without a verdict line.');
  assert.equal(plain.verdict, 'comment');
  assert.equal(plain.body, 'General commentary without a verdict line.');
});

test('buildReviewPrompt frames initial vs incremental review prompts with diffs and focus', () => {
  const turn = {
    turnId: 2,
    userText: 'Fix off-by-one bug',
    steps: ['read_file src/app.mjs:10-20', 'shell `npm test` -> exit 0'],
    fileChanges: [{
      command: 'node -e "..."',
      files: [{ path: 'src/app.mjs', change: 'modified', diff: '--- a/src/app.mjs\n+++ b/src/app.mjs\n@@ -12,1 +12,1 @@\n-i <= n\n+i < n\n' }],
    }],
    finalReply: 'Fixed the loop condition.',
  };

  const initial = buildReviewPrompt({ workspace: '/repo', primaryModel: 'gemini-4-neon', turns: [turn], isInitial: true });
  assert.match(initial, /independent senior code reviewer/);
  assert.match(initial, /VERDICT: LGTM/);
  assert.match(initial, /### Turn #2/);
  assert.match(initial, /read_file src\/app\.mjs:10-20/);
  assert.match(initial, /-i <= n/);

  const followUp = buildReviewPrompt({ workspace: '/repo', turns: [turn], focus: 'check boundary conditions', isInitial: false });
  assert.equal(followUp.includes('independent senior code reviewer'), false);
  assert.match(followUp, /New activity since your last review/);
  assert.match(followUp, /check boundary conditions/);
});

test('runCodexExec invokes codex exec and codex exec resume with read-only sandbox, stdin prompt, and -o output', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-codex-bin-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const fakeBin = join(dir, 'fake-codex.mjs');
  await writeFile(fakeBin, `#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const stdin = readFileSync(0, 'utf8');
const outIdx = args.indexOf('-o');
const outFile = outIdx >= 0 ? args[outIdx + 1] : null;
const isResume = args[1] === 'resume';
const threadId = isResume ? args[args.length - 2] : 'thr_new_42';
const msg = 'VERDICT: LGTM\\nArgs: ' + JSON.stringify(args.filter((_, i) => i !== outIdx && i !== outIdx + 1)) + '\\nPromptLen: ' + stdin.length;
if (outFile) writeFileSync(outFile, msg, 'utf8');
console.log(JSON.stringify({ type: 'thread.started', thread_id: threadId }));
console.log(JSON.stringify({ type: 'item.started', item: { type: 'command_execution', command: 'git diff --stat' } }));
console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: msg } }));
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100, output_tokens: 20 } }));
`);
  await chmod(fakeBin, 0o755);

  const progress = [];
  const first = await runCodexExec({
    codexBin: fakeBin,
    workspace: dir,
    prompt: 'Review initial change',
    model: 'o3',
    onProgress: line => progress.push(line),
  });
  assert.equal(first.threadId, 'thr_new_42');
  assert.match(first.text, /"-s","read-only"/);
  assert.match(first.text, /"-m","o3"/);
  assert.match(first.text, /PromptLen: 21/);
  assert.deepEqual(first.usage, { input_tokens: 100, output_tokens: 20 });
  assert.ok(progress.some(p => p.type === 'tool' && p.detail.includes('git diff --stat')));

  const resumed = await runCodexExec({
    codexBin: fakeBin,
    workspace: dir,
    prompt: 'Review delta',
    threadId: first.threadId,
  });
  assert.equal(resumed.threadId, 'thr_new_42');
  assert.match(resumed.text, /"exec","resume"/);
  assert.match(resumed.text, /"sandbox_mode=\\"read-only\\""/);
  assert.match(resumed.text, /"thr_new_42","-"/);

  await assert.rejects(
    runCodexExec({ codexBin: join(dir, 'does-not-exist'), workspace: dir, prompt: 'hi' }),
    /not found in PATH/,
  );
});

test('createSessionReviewer auto-triggers on file changes, buffers prior Q&A turns, resumes Codex thread, self-heals resume failure, and audits reviews', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-reviewer-audit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const auditPath = join(dir, 'session.jsonl');
  const audit = createAuditLogger({ filePath: auditPath, sessionId: 'rev-sess' });
  audit.record('session.start', { model: 'gemini-4-neon', effort: 'default', systemInstruction: 'sys', tools: [] });

  const calls = [];
  const completed = [];
  let failNextResume = false;

  const reviewer = createSessionReviewer({
    workspace: dir,
    primaryModel: 'gemini-4-neon',
    backend: 'codex',
    mode: 'changes',
    audit,
    async runCodexImpl(opts) {
      calls.push({ threadId: opts.threadId, prompt: opts.prompt });
      if (opts.threadId && failNextResume) {
        failNextResume = false;
        throw Error('thread expired');
      }
      if (!opts.threadId) {
        return {
          threadId: `thr_${calls.length}`,
          text: 'VERDICT: ISSUES\n- `app.mjs:5` missing check',
          usage: { input_tokens: 200, output_tokens: 30 },
          durationMs: 120,
        };
      }
      return {
        threadId: opts.threadId,
        text: 'VERDICT: LGTM\nFix looks good.',
        usage: { input_tokens: 150, output_tokens: 15 },
        durationMs: 90,
      };
    },
    onReviewComplete(review) {
      completed.push(review);
    },
  });

  // Turn 1: Q&A only (no file changes) -> should NOT trigger auto-review yet, but stays buffered.
  audit.record('turn.start', { parts: [{ text: 'Explain app.mjs' }] }, { turnId: 1 });
  audit.record('model.response', { text: 'It handles routing.', toolCalls: [] }, { turnId: 1, round: 1 });
  audit.record('turn.end', { status: 'completed', rounds: 1 }, { turnId: 1 });
  reviewer.recordTurn({
    turnId: 1,
    userText: 'Explain app.mjs',
    steps: ['read_file app.mjs'],
    fileChanges: [],
    filesChangedCount: 0,
    finalReply: 'It handles routing.',
  });
  await reviewer.waitForIdle();
  assert.equal(calls.length, 0);
  assert.equal(reviewer.status().pendingTurns, 1);

  // Turn 2: modifies a file -> auto-triggers and sends BOTH Turn 1 and Turn 2!
  audit.record('turn.start', { parts: [{ text: 'Edit app.mjs' }] }, { turnId: 2 });
  audit.record('model.response', { text: 'Done.', toolCalls: [] }, { turnId: 2, round: 1 });
  audit.record('turn.end', { status: 'completed', rounds: 1 }, { turnId: 2 });
  reviewer.recordTurn({
    turnId: 2,
    userText: 'Edit app.mjs',
    steps: ['shell `edit` -> exit 0'],
    fileChanges: [{ command: 'edit', files: [{ path: 'app.mjs', change: 'modified', diff: '-a\n+b\n' }] }],
    filesChangedCount: 1,
    finalReply: 'Done.',
  });
  await reviewer.waitForIdle();

  assert.equal(calls.length, 1);
  assert.equal(calls[0].threadId, null);
  assert.match(calls[0].prompt, /### Turn #1/);
  assert.match(calls[0].prompt, /### Turn #2/);
  assert.equal(completed.length, 1);
  assert.equal(completed[0].verdict, 'issues');
  assert.equal(completed[0].threadId, 'thr_1');

  const applyPrompt = reviewer.buildApplyPrompt();
  assert.match(applyPrompt, /app\.mjs:5/);

  // Turn 3: modifies a file -> resumes thr_1 with ONLY Turn 3 delta!
  reviewer.recordTurn({
    turnId: 3,
    userText: 'Fix app.mjs:5',
    steps: ['shell `fix` -> exit 0'],
    fileChanges: [{ command: 'fix', files: [{ path: 'app.mjs', change: 'modified', diff: '-b\n+c\n' }] }],
    filesChangedCount: 1,
    finalReply: 'Fixed.',
  });
  await reviewer.waitForIdle();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].threadId, 'thr_1');
  assert.equal(calls[1].prompt.includes('### Turn #1'), false);
  assert.match(calls[1].prompt, /### Turn #3/);
  assert.equal(completed[1].verdict, 'lgtm');

  // If resume fails, automatically retries once on a fresh thread!
  failNextResume = true;
  const freshReview = await reviewer.reviewNow({ focus: 'recheck everything' });
  assert.equal(calls.length, 4); // failed resume + fresh retry
  assert.equal(calls[2].threadId, 'thr_1');
  assert.equal(calls[3].threadId, null);
  assert.equal(freshReview.resumed, false);
  assert.equal(freshReview.threadId, 'thr_4');

  await audit.close({ exitReason: 'normal' });
  const events = parseAuditJsonl(await readFile(auditPath, 'utf8'));
  assert.equal(events.filter(e => e.type === 'review.result').length, 3);
  const trajectories = buildTrajectories(events);
  assert.equal(trajectories[0].reviews.length, 3);
  assert.equal(trajectories[0].reviews[0].verdict, 'issues');
  assert.equal(trajectories[0].reviews[1].verdict, 'lgtm');
});

test('Telegram relay supports /review commands, review delivery with Apply button, and rev:apply callback', async () => {
  const sent = [];
  const callbacks = [];
  const enqueued = [];

  const api = {
    async sendMessage(chatId, text, extra = {}) {
      sent.push({ chatId, text, extra });
      return [{ message_id: sent.length }];
    },
    async editMessageReplyMarkup() {},
    async answerCallbackQuery(id, text) { callbacks.push({ id, text }); },
    async sendChatAction() {},
  };

  const session = {
    model: 'gemini-4-neon',
    provider: 'gemini',
    workspace: '/repo',
    getEffort: () => 'default',
    getAutoApprove: () => true,
    getContext: () => ({ tokens: 100, estimated: false }),
    resetContext() {},
  };

  const reviewer = createSessionReviewer({
    workspace: '/repo',
    backend: 'codex',
    mode: 'changes',
    async runCodexImpl() {
      return {
        threadId: 'thr_tg',
        text: 'VERDICT: ISSUES\n- `index.mjs:10` unhandled rejection',
        durationMs: 500,
      };
    },
    onReviewComplete(review) {
      if (review.chatId) relay.sendReviewResult(review.chatId, review);
    },
  });

  const externalQueue = {
    snapshot: () => ({ busy: false, active: null, pending: [], pendingCount: 0 }),
    enqueue(item) { enqueued.push(item); },
    cancelActive: () => ({ cancelledActive: false, clearedQueued: 0 }),
    waitForIdle: async () => {},
  };

  const relay = createTelegramRelay({
    api,
    session,
    reviewer,
    allowedUsers: new Set(['123']),
    externalQueue,
    log: () => {},
  });

  await relay.handleUpdate({
    message: { chat: { id: 99 }, from: { id: 123 }, text: '/review check error handling' },
  });
  await reviewer.waitForIdle();

  const reviewMsg = sent.find(m => m.text.includes('Reviewer (Codex): Issues found'));
  assert.ok(reviewMsg);
  assert.equal(reviewMsg.extra.reply_markup.inline_keyboard[0][0].callback_data, 'rev:apply:1');

  // Tap Apply button -> enqueues reviewer feedback to Neon
  await relay.handleUpdate({
    callback_query: {
      id: 'cb1',
      from: { id: 123 },
      data: 'rev:apply:1',
      message: { chat: { id: 99 }, message_id: 2 },
    },
  });
  assert.equal(enqueued.length, 1);
  assert.match(enqueued[0].parts[0].text, /index\.mjs:10/);
  assert.equal(callbacks.at(-1).text, 'Sent reviewer feedback to Neon');
});

test('createSessionReviewer runs automatic Neon <-> Codex loop for issues/suggestions, stops on LGTM or no-edit decline, respects max rounds, and skips when superseded by user', async () => {
  const responses = [
    'VERDICT: ISSUES\n- `src/app.mjs:12` missing null check',
    'VERDICT: SUGGESTIONS\n- `src/app.mjs:18` simplify helper',
    'VERDICT: LGTM\nLooks good now.',
  ];
  let idx = 0;
  const completed = [];
  const applied = [];

  const reviewer = createSessionReviewer({
    workspace: '/repo',
    backend: 'codex',
    mode: 'changes',
    autoApply: true,
    autoApplyLevel: 'all',
    maxAutoRounds: 3,
    async runCodexImpl() {
      const text = responses[idx++] || 'VERDICT: LGTM\nDone.';
      return { threadId: 'thr_team', text, durationMs: 120 };
    },
    onReviewComplete(review) {
      completed.push({
        verdict: review.verdict,
        autoApplied: review.autoApplied,
        autoRound: review.autoRound,
        autoLimitReached: review.autoLimitReached,
      });
    },
    onAutoApply(review, prompt) {
      applied.push({ reviewId: review.reviewId, round: review.autoRound, prompt });
      return true;
    },
  });

  // 1. User turn edits file -> Codex returns ISSUES -> auto-handoff round 1/3
  reviewer.recordTurn({ turnId: 1, prompt: 'Add parser', filesChangedCount: 1 }, { inputSource: 'interactive' });
  await reviewer.waitForIdle();
  assert.equal(applied.length, 1);
  assert.equal(applied[0].round, 1);
  assert.match(applied[0].prompt, /auto-review round 1\/3/);
  assert.match(applied[0].prompt, /Evaluate each point critically/);
  assert.equal(completed[0].autoApplied, true);

  // 2. Neon fixes issue (filesChangedCount: 1) -> Codex returns SUGGESTIONS -> auto-handoff round 2/3
  reviewer.recordTurn({ turnId: 2, prompt: applied[0].prompt, filesChangedCount: 1 }, { inputSource: 'reviewer' });
  await reviewer.waitForIdle();
  assert.equal(applied.length, 2);
  assert.equal(applied[1].round, 2);
  assert.equal(completed[1].verdict, 'suggestions');
  assert.equal(completed[1].autoApplied, true);

  // 3. Neon applies suggestion -> Codex returns LGTM -> loop ends & round resets
  reviewer.recordTurn({ turnId: 3, prompt: applied[1].prompt, filesChangedCount: 1 }, { inputSource: 'reviewer' });
  await reviewer.waitForIdle();
  assert.equal(applied.length, 2);
  assert.equal(completed[2].verdict, 'lgtm');
  assert.equal(completed[2].autoApplied, false);
  assert.equal(reviewer.status().autoRound, 0);

  // 4. If Neon evaluates feedback and declines (no file changes), loop stops cleanly even in always mode!
  reviewer.setMode('always');
  const codexCallsBefore = idx;
  reviewer.recordTurn({ turnId: 4, prompt: 'Declining nitpick', filesChangedCount: 0, finalReply: 'Skipped nitpick.' }, { inputSource: 'reviewer' });
  await reviewer.waitForIdle();
  assert.equal(idx, codexCallsBefore);
  assert.equal(reviewer.status().autoRound, 0);
});

test('createSessionReviewer enforces maxAutoRounds cap and skips auto-handoff when user moves on', async () => {
  let reviewGate = null;
  let codexCall = 0;
  const applied = [];
  const completed = [];

  const reviewer = createSessionReviewer({
    workspace: '/repo',
    backend: 'codex',
    mode: 'changes',
    autoApply: true,
    maxAutoRounds: 2,
    async runCodexImpl() {
      codexCall += 1;
      if (reviewGate) {
        const wait = reviewGate;
        reviewGate = null;
        await wait;
      }
      return {
        threadId: 'thr_cap',
        text: 'VERDICT: ISSUES\n- Issue #' + codexCall,
        durationMs: 50,
      };
    },
    onReviewComplete(review) { completed.push(review); },
    onAutoApply(review, prompt) { applied.push({ round: review.autoRound, prompt }); return true; },
  });

  // Round 1 -> autoApplied
  reviewer.recordTurn({ turnId: 1, prompt: 'Edit', filesChangedCount: 1 }, { inputSource: 'interactive' });
  await reviewer.waitForIdle();
  assert.equal(applied.length, 1);
  assert.equal(completed.at(-1).autoApplied, true);

  // Round 2 -> autoApplied
  reviewer.recordTurn({ turnId: 2, prompt: 'Fix 1', filesChangedCount: 1 }, { inputSource: 'reviewer' });
  await reviewer.waitForIdle();
  assert.equal(applied.length, 2);
  assert.equal(completed.at(-1).autoApplied, true);

  // Round 3 -> maxAutoRounds (2) reached! Does NOT auto-apply, flags autoLimitReached
  reviewer.recordTurn({ turnId: 3, prompt: 'Fix 2', filesChangedCount: 1 }, { inputSource: 'reviewer' });
  await reviewer.waitForIdle();
  assert.equal(applied.length, 2);
  assert.equal(completed.at(-1).autoApplied, false);
  assert.equal(completed.at(-1).autoLimitReached, true);

  // Superseded test: if user sends a new prompt while Codex is reviewing, skip auto-handoff
  const gate = Promise.withResolvers();
  reviewGate = gate.promise;
  reviewer.recordTurn({ turnId: 4, prompt: 'New user task', filesChangedCount: 1 }, { inputSource: 'interactive' });
  await new Promise(r => setTimeout(r, 10));
  reviewer.notifyUserActivity();
  gate.resolve();
  await reviewer.waitForIdle();
  assert.equal(applied.length, 2);
  assert.equal(completed.at(-1).autoApplied, false);

  // Toggle autoApply off -> skips auto-handoff
  reviewer.setAutoApply(false);
  assert.equal(reviewer.status().autoApply, false);
  reviewer.recordTurn({ turnId: 5, prompt: 'Another edit', filesChangedCount: 1 }, { inputSource: 'interactive' });
  await reviewer.waitForIdle();
  assert.equal(applied.length, 2);
  assert.equal(completed.at(-1).autoApplied, false);
});

test('Telegram relay auto-handoff delivers review without redundant Apply button and supports /review auto and /review rounds', async () => {
  const sent = [];
  const enqueued = [];

  const api = {
    async sendMessage(chatId, text, extra = {}) {
      sent.push({ chatId, text, extra });
      return [{ message_id: sent.length }];
    },
    async editMessageReplyMarkup() {},
    async answerCallbackQuery() {},
    async sendChatAction() {},
  };

  const session = {
    model: 'gemini-4-neon',
    provider: 'gemini',
    workspace: '/repo',
    getEffort: () => 'default',
    getAutoApprove: () => true,
    getContext: () => ({ tokens: 100, estimated: false }),
    resetContext() {},
  };

  const externalQueue = {
    snapshot: () => ({ busy: false, active: null, pending: [], pendingCount: 0 }),
    enqueue(item) { enqueued.push(item); },
    cancelActive: () => ({ cancelledActive: false, clearedQueued: 0 }),
    waitForIdle: async () => {},
  };

  let relay = null;
  const reviewer = createSessionReviewer({
    workspace: '/repo',
    backend: 'codex',
    mode: 'changes',
    autoApply: true,
    autoApplyLevel: 'all',
    maxAutoRounds: 3,
    async runCodexImpl() {
      return {
        threadId: 'thr_tg_auto',
        text: 'VERDICT: SUGGESTIONS\n- `app.mjs:5` guard empty array',
        durationMs: 250,
      };
    },
    async onReviewComplete(review) {
      if (review.chatId) await relay.sendReviewResult(review.chatId, review);
    },
    canAutoApply(review) {
      return Boolean(review.chatId && relay?.isIdle());
    },
    onAutoApply(review, prompt) {
      return Boolean(relay?.enqueueAutoApply({
        chatId: review.chatId,
        label: 'Address Codex review (round ' + review.autoRound + '/' + review.maxAutoRounds + ')',
        prompt,
      }));
    },
  });

  relay = createTelegramRelay({
    api,
    session,
    reviewer,
    allowedUsers: new Set(['123']),
    externalQueue,
    log: () => {},
  });

  reviewer.recordTurn({ turnId: 1, prompt: 'Update app', filesChangedCount: 1 }, { chatId: 77, inputSource: 'telegram' });
  await reviewer.waitForIdle();

  const reviewMsg = sent.find(m => m.text.includes('Reviewer (Codex): Suggestions'));
  assert.ok(reviewMsg);
  assert.match(reviewMsg.text, /Sent to Neon \(auto-review round 1\/3\)/);
  assert.equal(reviewMsg.extra.reply_markup, undefined);

  assert.equal(enqueued.length, 1);
  assert.equal(enqueued[0].chatId, 77);
  assert.equal(enqueued[0].inputSource, 'reviewer');
  assert.match(enqueued[0].parts[0].text, /app\.mjs:5/);

  await relay.handleUpdate({ message: { chat: { id: 77 }, from: { id: 123 }, text: '/review auto off' } });
  assert.equal(reviewer.status().autoApply, false);
  await relay.handleUpdate({ message: { chat: { id: 77 }, from: { id: 123 }, text: '/review rounds 2' } });
  assert.equal(reviewer.status().maxAutoRounds, 2);
  await relay.handleUpdate({ message: { chat: { id: 77 }, from: { id: 123 }, text: '/review auto on' } });
  assert.equal(reviewer.status().autoApply, true);
  await relay.handleUpdate({ message: { chat: { id: 77 }, from: { id: 123 }, text: '/review auto issues' } });
  assert.equal(reviewer.status().autoApplyLevel, 'issues');
});

test('createSessionReviewer defaults auto-apply to issues-only, includes shell outputs in prompts, and supports API backend', async () => {
  const seenPrompts = [];
  const applied = [];
  const completed = [];
  let call = 0;

  const reviewer = createSessionReviewer({
    workspace: '/repo',
    backend: 'api',
    mode: 'changes',
    autoApply: true,
    // Default autoApplyLevel is 'issues'
    async runApiReviewImpl({ prompt }) {
      seenPrompts.push(prompt);
      call++;
      if (call === 1) {
        return { text: 'VERDICT: SUGGESTIONS\n- Minor naming nitpick.', usage: { promptTokenCount: 100, candidatesTokenCount: 20 } };
      }
      return { text: 'VERDICT: ISSUES\n- Real null bug in parser.mjs:10', usage: { promptTokenCount: 120, candidatesTokenCount: 25 } };
    },
    onReviewComplete(review) { completed.push(review); },
    onAutoApply(review, prompt) { applied.push({ review, prompt }); return true; },
  });

  // 1. SUGGESTIONS should NOT trigger auto-apply under default 'issues' level
  reviewer.recordTurn({
    turnId: 1,
    userText: 'Add helper',
    filesChangedCount: 1,
    shellOutputs: [{ command: 'npm test', exitCode: 0, output: 'pass 42\nfail 0' }],
  }, { inputSource: 'interactive' });
  await reviewer.waitForIdle();
  assert.equal(completed[0].backend, 'api');
  assert.equal(completed[0].verdict, 'suggestions');
  assert.equal(completed[0].autoApplied, false);
  assert.equal(applied.length, 0);
  // Verification shell output was included in the review prompt
  assert.match(seenPrompts[0], /Verification \/ shell outputs:/);
  assert.match(seenPrompts[0], /pass 42/);

  // 2. ISSUES triggers auto-apply automatically
  reviewer.recordTurn({ turnId: 2, userText: 'Edit parser', filesChangedCount: 1 }, { inputSource: 'interactive' });
  await reviewer.waitForIdle();
  assert.equal(completed[1].verdict, 'issues');
  assert.equal(completed[1].autoApplied, true);
  assert.equal(applied.length, 1);
  assert.match(applied[0].prompt, /API reviewer/);
});
