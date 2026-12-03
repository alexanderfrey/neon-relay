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
    model: '',
    codexBin: 'codex',
  });

  const fromEnv = resolveReviewerConfig({
    env: {
      NEON_REVIEWER: 'codex',
      NEON_REVIEW_MODE: 'always',
      NEON_REVIEWER_MODEL: 'o3',
      NEON_CODEX_BIN: '/usr/local/bin/codex',
    },
  });
  assert.deepEqual(fromEnv, {
    backend: 'codex',
    enabled: true,
    mode: 'always',
    model: 'o3',
    codexBin: '/usr/local/bin/codex',
  });

  const override = resolveReviewerConfig({
    reviewerFlag: 'off',
    reviewModeFlag: 'manual',
    env: { NEON_REVIEWER: 'codex' },
  });
  assert.equal(override.enabled, false);
  assert.equal(override.mode, 'manual');

  assert.throws(() => parseReviewerBackend('unknown'), /Invalid reviewer backend/);
  assert.throws(() => parseReviewMode('weekly'), /Invalid review mode/);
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
console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: msg } }));
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100, output_tokens: 20 } }));
`);
  await chmod(fakeBin, 0o755);

  const first = await runCodexExec({
    codexBin: fakeBin,
    workspace: dir,
    prompt: 'Review initial change',
    model: 'o3',
  });
  assert.equal(first.threadId, 'thr_new_42');
  assert.match(first.text, /"-s","read-only"/);
  assert.match(first.text, /"-m","o3"/);
  assert.match(first.text, /PromptLen: 21/);
  assert.deepEqual(first.usage, { input_tokens: 100, output_tokens: 20 });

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
