import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { link, mkdir, mkdtemp, readFile, rm, symlink, unlink, utimes, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { buildShellEnv, buildWorkspaceSystemInstruction, createAgentSession, executeShellCommand, loadWorkspaceContext } from './agent.mjs';
import {
  auditSanitizationVersion,
  auditSchemaVersion,
  buildEditSteps,
  buildPreferencePairs,
  buildShellSteps,
  buildTrajectories,
  captureEnvironment,
  captureWorkspaceBaseline,
  captureWorkspaceSnapshot,
  compareSemver,
  createAuditLogger,
  createUnifiedDiff,
  defaultAuditDir,
  diffWorkspaceSnapshots,
  defaultExportPath,
  editStepSchemaVersion,
  exportAuditFile,
  formatRelativeTime,
  listAuditSessions,
  loadAuditSessionContext,
  parseAuditJsonl,
  parseSemver,
  preferencePairSchemaVersion,
  resolveAuditTarget,
  sanitizeValue,
  shellStepSchemaVersion,
  trajectorySchemaVersion,
  truncateAuditStream,
} from './audit.mjs';

const execFileAsync = promisify(execFile);

test('resolveAuditTarget handles defaults, explicit files, directories, env vars, and opt-outs', () => {
  const fixedNow = new Date('2026-03-04T05:06:07Z');
  const sessionId = '12345678-abcd-ef00-1234-567890abcdef';

  const disabledFlag = resolveAuditTarget({ noAudit: true, sessionId, now: fixedNow });
  assert.equal(disabledFlag.enabled, false);
  assert.equal(disabledFlag.filePath, null);

  const disabledAuditOff = resolveAuditTarget({ auditFlag: 'off', sessionId, now: fixedNow });
  assert.equal(disabledAuditOff.enabled, false);

  const disabledEnv = resolveAuditTarget({ env: { NEON_AUDIT: '0' }, sessionId, now: fixedNow });
  assert.equal(disabledEnv.enabled, false);

  const explicitFile = resolveAuditTarget({ auditFlag: '/tmp/custom.jsonl', sessionId, now: fixedNow });
  assert.equal(explicitFile.enabled, true);
  assert.equal(explicitFile.filePath, resolve('/tmp/custom.jsonl'));

  const explicitDir = resolveAuditTarget({ auditFlag: '/tmp/audit-dir', sessionId, now: fixedNow });
  assert.equal(explicitDir.enabled, true);
  assert.equal(explicitDir.filePath, join(resolve('/tmp/audit-dir'), '2026-03-04_05-06-07Z_12345678.jsonl'));

  const envFile = resolveAuditTarget({ env: { NEON_AUDIT_FILE: '/tmp/from-env.jsonl' }, sessionId, now: fixedNow });
  assert.equal(envFile.enabled, true);
  assert.equal(envFile.filePath, resolve('/tmp/from-env.jsonl'));

  const envDir = resolveAuditTarget({ env: { NEON_AUDIT_DIR: '/tmp/env-dir' }, sessionId, now: fixedNow });
  assert.equal(envDir.enabled, true);
  assert.equal(envDir.filePath, join(resolve('/tmp/env-dir'), '2026-03-04_05-06-07Z_12345678.jsonl'));
});

test('sanitizeValue redacts API keys, tokens, and omits large binary/signature blobs', () => {
  const secret = 'SUPER_SECRET_KEY_VALUE';
  const redact = s => s.replaceAll(secret, '[redacted]');
  const fakeGoogleKey = 'AIza' + 'A'.repeat(35);
  const fakeGithubToken = 'ghp_' + 'B'.repeat(36);
  const fakeSignature = 'S'.repeat(120);
  const audioB64 = Buffer.from('fake-flac-bytes').toString('base64');

  const input = {
    command: `curl -H "Authorization: Bearer ${'x'.repeat(28)}" -H "x-goog-api-key: ${secret}" https://example.com`,
    nested: [fakeGoogleKey, fakeGithubToken],
    thoughtSignature: fakeSignature,
    parts: [
      { text: 'run command' },
      { inlineData: { mimeType: 'audio/flac', data: audioB64 } },
    ],
  };

  const sanitized = sanitizeValue(input, redact);
  assert.equal(sanitized.command.includes(secret), false);
  assert.equal(sanitized.command.includes('x'.repeat(20)), false);
  assert.match(sanitized.command, /Authorization: Bearer \[redacted\]/);
  assert.match(sanitized.command, /x-goog-api-key: \[redacted\]/);
  assert.deepEqual(sanitized.nested, ['[redacted]', '[redacted]']);
  assert.equal(sanitized.thoughtSignature.omitted, true);
  assert.equal(sanitized.thoughtSignature.bytes, 120);
  assert.match(sanitized.thoughtSignature.sha256, /^[0-9a-f]{64}$/);
  assert.equal(sanitized.parts[1].inlineData.mimeType, 'audio/flac');
  assert.equal(sanitized.parts[1].inlineData.omitted, true);
  assert.equal(sanitized.parts[1].inlineData.bytes, Buffer.byteLength('fake-flac-bytes'));
  assert.match(sanitized.parts[1].inlineData.sha256, /^[0-9a-f]{64}$/);
});

test('truncateAuditStream preserves small text and bounds large outputs with head and tail', () => {
  const small = truncateAuditStream('hello\n', 100);
  assert.deepEqual(small, { text: 'hello\n', bytes: 6, truncated: false });

  const large = truncateAuditStream('A'.repeat(500) + 'B'.repeat(500), 200);
  assert.equal(large.truncated, true);
  assert.equal(large.bytes, 1000);
  assert.ok(Buffer.byteLength(large.text, 'utf8') <= 200);
  assert.ok(large.text.startsWith('A'.repeat(70)));
  assert.ok(large.text.endsWith('B'.repeat(70)));
  assert.match(large.text, /audit truncated; total 1000 bytes/);

  // Multi-byte UTF-8 (CJK & emoji) must stay strictly within maxBytes without overlapping head/tail
  const cjk = '漢'.repeat(23000); // 69,000 UTF-8 bytes
  const cjkTrunc = truncateAuditStream(cjk, 65536);
  assert.equal(cjkTrunc.truncated, true);
  assert.equal(cjkTrunc.bytes, 69000);
  assert.ok(Buffer.byteLength(cjkTrunc.text, 'utf8') <= 65536, `got ${Buffer.byteLength(cjkTrunc.text, 'utf8')} bytes`);
  assert.ok(!cjkTrunc.text.includes('\uFFFD'));

  const emoji = '🚀'.repeat(400); // 1,600 UTF-8 bytes
  const emojiTrunc = truncateAuditStream(emoji, 300);
  assert.equal(emojiTrunc.truncated, true);
  assert.ok(Buffer.byteLength(emojiTrunc.text, 'utf8') <= 300);
  assert.ok(!emojiTrunc.text.includes('\uFFFD'));
});

test('createAuditLogger writes ordered JSONL events, supports pause/resume, and closes cleanly', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-audit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const filePath = join(dir, 'nested', 'session.jsonl');

  const logger = createAuditLogger({
    filePath,
    sessionId: 'sess-001',
    redact: s => s.replaceAll('MY_KEY', '[redacted]'),
  });

  logger.record('session.start', { model: 'gemini-4-neon', token: 'MY_KEY' });
  logger.record('turn.start', { parts: [{ text: 'list files' }] }, { turnId: 1 });
  assert.equal(logger.pause(), true);
  assert.equal(logger.pause(), false);
  // Ignored while paused
  assert.equal(logger.record('tool.call', { tool: 'shell', args: { command: 'secret' } }, { turnId: 1 }), null);
  assert.equal(logger.resume(), true);
  logger.record('tool.call', { tool: 'shell', args: { command: 'ls -la' } }, { turnId: 1, round: 1, callIndex: 0 });
  logger.record('tool.result', { tool: 'shell', command: 'ls -la', status: 'ok', exitCode: 0, stdout: 'a.txt\n', stderr: '' }, { turnId: 1, round: 1, callIndex: 0 });
  logger.record('turn.annotation', { turnId: 1, label: 'good', note: 'clean command' }, { turnId: 1 });

  await logger.close({ exitReason: 'exit_command' });
  // Closing twice is idempotent.
  await logger.close({ exitReason: 'duplicate' });

  const events = parseAuditJsonl(await readFile(filePath, 'utf8'));
  assert.deepEqual(events.map(e => e.type), [
    'session.start',
    'turn.start',
    'audit.paused',
    'audit.resumed',
    'tool.call',
    'tool.result',
    'turn.annotation',
    'session.end',
  ]);
  assert.deepEqual(events.map(e => e.seq), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(events[0].schema, auditSchemaVersion);
  assert.equal(events[0].data.token, '[redacted]');
  assert.equal(events.at(-1).data.exitReason, 'exit_command');
  assert.equal(events.at(-1).data.totals.shellCommands, 1);
  assert.equal(events.at(-1).data.totals.shellSucceeded, 1);
  assert.equal(logger.stats().annotations, 1);
});

test('buildTrajectories and buildShellSteps construct SFT/RL datasets across rounds, resets, and annotations', () => {
  const env = { os: 'linux', arch: 'x64', release: '6.8.0', shell: '/bin/sh', workspace: '/repo', git: null };
  const events = [
    {
      schema: auditSchemaVersion, seq: 1, ts: '2026-03-04T00:00:00.000Z', sessionId: 's1', type: 'session.start',
      data: {
        model: 'gemini-4-neon', effort: 'medium', autoApprove: true,
        environment: env,
        systemInstruction: 'You are a Linux assistant.',
        tools: [{ name: 'shell' }],
      },
    },
    {
      schema: auditSchemaVersion, seq: 2, ts: '2026-03-04T00:00:01.000Z', sessionId: 's1', turnId: 1, type: 'turn.start',
      data: { parts: [{ text: 'Count lines in *.log files' }] },
    },
    {
      schema: auditSchemaVersion, seq: 3, ts: '2026-03-04T00:00:02.000Z', sessionId: 's1', turnId: 1, round: 1, type: 'model.response',
      data: {
        thoughts: 'I should use find and wc -l.',
        text: '',
        toolCalls: [{ id: 'c1', name: 'shell', args: { command: 'find . -name "*.log" -exec wc -l {} +' } }],
      },
    },
    {
      schema: auditSchemaVersion, seq: 4, ts: '2026-03-04T00:00:02.100Z', sessionId: 's1', turnId: 1, round: 1, callIndex: 0, type: 'tool.approval',
      data: { tool: 'shell', callId: 'c1', command: 'find . -name "*.log" -exec wc -l {} +', decision: 'auto_approved', revealed: true, durationMs: 0 },
    },
    {
      schema: auditSchemaVersion, seq: 5, ts: '2026-03-04T00:00:02.200Z', sessionId: 's1', turnId: 1, round: 1, callIndex: 0, type: 'tool.result',
      data: { tool: 'shell', callId: 'c1', command: 'find . -name "*.log" -exec wc -l {} +', cwd: '/repo', status: 'ok', exitCode: 0, signal: null, stdout: '42 ./app.log\n', stderr: '', durationMs: 18 },
    },
    {
      schema: auditSchemaVersion, seq: 6, ts: '2026-03-04T00:00:03.000Z', sessionId: 's1', turnId: 1, round: 2, type: 'model.response',
      data: {
        thoughts: 'Let me also check disk usage.',
        text: '',
        toolCalls: [{ id: null, name: 'shell', args: { command: 'du -sh *.log' } }],
      },
    },
    {
      schema: auditSchemaVersion, seq: 7, ts: '2026-03-04T00:00:03.100Z', sessionId: 's1', turnId: 1, round: 2, callIndex: 0, type: 'tool.approval',
      data: { tool: 'shell', callId: null, command: 'du -sh *.log', decision: 'approved', revealed: true, durationMs: 420 },
    },
    {
      schema: auditSchemaVersion, seq: 8, ts: '2026-03-04T00:00:03.200Z', sessionId: 's1', turnId: 1, round: 2, callIndex: 0, type: 'tool.result',
      data: { tool: 'shell', callId: null, command: 'du -sh *.log', cwd: '/repo', status: 'error', exitCode: 1, signal: null, stdout: '', stderr: 'du: *.log: No such file', durationMs: 9 },
    },
    {
      schema: auditSchemaVersion, seq: 9, ts: '2026-03-04T00:00:04.000Z', sessionId: 's1', turnId: 1, round: 3, type: 'model.response',
      data: { thoughts: '', text: 'There are 42 lines in ./app.log.', toolCalls: [] },
    },
    {
      schema: auditSchemaVersion, seq: 10, ts: '2026-03-04T00:00:04.100Z', sessionId: 's1', turnId: 1, type: 'turn.end',
      data: { status: 'completed', rounds: 3, toolCalls: 2, shellCommands: 2 },
    },
    {
      schema: auditSchemaVersion, seq: 11, ts: '2026-03-04T00:00:05.000Z', sessionId: 's1', turnId: 1, type: 'turn.annotation',
      data: { turnId: 1, label: 'good', note: 'handled glob failure' },
    },
    {
      schema: auditSchemaVersion, seq: 12, ts: '2026-03-04T00:00:06.000Z', sessionId: 's1', type: 'session.reset',
      data: { previousTokens: 500, hadSummary: false },
    },
    {
      schema: auditSchemaVersion, seq: 13, ts: '2026-03-04T00:00:07.000Z', sessionId: 's1', turnId: 2, type: 'turn.start',
      data: { parts: [{ text: 'Show kernel version' }] },
    },
    {
      schema: auditSchemaVersion, seq: 14, ts: '2026-03-04T00:00:08.000Z', sessionId: 's1', turnId: 2, round: 1, type: 'model.response',
      data: { thoughts: '', text: 'Use uname -r.', toolCalls: [] },
    },
    {
      schema: auditSchemaVersion, seq: 15, ts: '2026-03-04T00:00:08.100Z', sessionId: 's1', turnId: 2, type: 'turn.end',
      data: { status: 'completed', rounds: 1, toolCalls: 0, shellCommands: 0 },
    },
  ];

  const trajectories = buildTrajectories(events);
  assert.equal(trajectories.length, 2);
  assert.equal(trajectories[0].schema, trajectorySchemaVersion);
  assert.equal(trajectories[0].segmentIndex, 0);
  assert.deepEqual(trajectories[0].turnIds, [1]);
  assert.equal(trajectories[0].stats.shellCalls, 2);
  assert.equal(trajectories[0].stats.shellSuccesses, 1);
  assert.equal(trajectories[0].stats.shellFailures, 1);
  assert.equal(trajectories[0].annotations.length, 1);
  assert.equal(trajectories[0].annotations[0].label, 'good');
  assert.deepEqual(trajectories[0].messages.map(m => m.role), [
    'system', 'user', 'assistant', 'tool', 'assistant', 'tool', 'assistant',
  ]);
  assert.equal(trajectories[0].messages[2].reasoning, 'I should use find and wc -l.');
  assert.equal(trajectories[0].messages[2].tool_calls[0].id, 'c1');
  assert.equal(trajectories[0].messages[3].tool_call_id, 'c1');
  // Synthetic call ID links round 2 assistant tool_call and tool response when Gemini omits call.id
  assert.equal(trajectories[0].messages[4].tool_calls[0].id, 'call_1_2_0');
  assert.equal(trajectories[0].messages[5].tool_call_id, 'call_1_2_0');

  assert.equal(trajectories[1].segmentIndex, 1);
  assert.deepEqual(trajectories[1].turnIds, [2]);
  assert.deepEqual(trajectories[1].messages.map(m => m.role), ['system', 'user', 'assistant']);

  const shellSteps = buildShellSteps(events);
  assert.equal(shellSteps.length, 2);
  assert.equal(shellSteps[0].schema, shellStepSchemaVersion);
  assert.equal(shellSteps[0].userGoal, 'Count lines in *.log files');
  assert.equal(shellSteps[0].reasoning, 'I should use find and wc -l.');
  assert.deepEqual(shellSteps[0].priorCommands, []);
  assert.equal(shellSteps[0].approval, 'auto_approved');
  assert.equal(shellSteps[0].succeeded, true);
  assert.equal(shellSteps[0].annotations[0].label, 'good');

  assert.equal(shellSteps[1].approval, 'approved');
  assert.equal(shellSteps[1].approvalDurationMs, 420);
  assert.equal(shellSteps[1].exitCode, 1);
  assert.equal(shellSteps[1].succeeded, false);
  assert.deepEqual(shellSteps[1].priorCommands, [
    { command: 'find . -name "*.log" -exec wc -l {} +', exitCode: 0, status: 'ok' },
  ]);
});

test('exportAuditFile exports directories while skipping already-exported training files, and works via CLI', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-export-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const auditPath = join(dir, '2026-03-04_00-00-00Z_abc12345.jsonl');
  const logger = createAuditLogger({ filePath: auditPath, sessionId: 'abc12345' });
  logger.record('session.start', { model: 'gemini-4-neon', effort: 'default', environment: await captureEnvironment(dir, { includeGit: false }), systemInstruction: 'sys', tools: [] });
  logger.record('turn.start', { parts: [{ text: 'Check uptime' }] }, { turnId: 1 });
  logger.record('model.response', { thoughts: 'Run uptime', text: '', toolCalls: [{ id: 't1', name: 'shell', args: { command: 'uptime' } }] }, { turnId: 1, round: 1 });
  logger.record('tool.approval', { tool: 'shell', callId: 't1', command: 'uptime', decision: 'auto_approved', revealed: true, durationMs: 0 }, { turnId: 1, round: 1, callIndex: 0 });
  logger.record('tool.result', { tool: 'shell', callId: 't1', command: 'uptime', cwd: dir, status: 'ok', exitCode: 0, signal: null, stdout: 'up 1 day\n', stderr: '', durationMs: 5 }, { turnId: 1, round: 1, callIndex: 0 });
  logger.record('model.response', { thoughts: '', text: 'System has been up 1 day.', toolCalls: [] }, { turnId: 1, round: 2 });
  logger.record('turn.end', { status: 'completed', rounds: 2, toolCalls: 1, shellCommands: 1 }, { turnId: 1 });
  await logger.close({ exitReason: 'normal' });

  const outTraj = defaultExportPath(auditPath, 'trajectories');
  const exportedTraj = await exportAuditFile(auditPath, { format: 'trajectories', outputPath: outTraj });
  assert.equal(exportedTraj.count, 1);

  // Exporting the directory must skip the newly written trajectories file and only process the raw audit log.
  const outShell = join(dir, 'shell-dataset.jsonl');
  const { stderr } = await execFileAsync(process.execPath, [
    'neon.mjs',
    '--export-audit', dir,
    '--export-format', 'shell',
    '--export-out', outShell,
  ]);
  assert.match(stderr, /Exported 1 shell record from 1 file/);

  const lines = parseAuditJsonl(await readFile(outShell, 'utf8'));
  assert.equal(lines.length, 1);
  assert.equal(lines[0].schema, shellStepSchemaVersion);
  assert.equal(lines[0].command, 'uptime');
  assert.equal(lines[0].succeeded, true);

  // Non-audit JSONL file in directory is also ignored.
  await writeFile(join(dir, 'other.jsonl'), JSON.stringify({ schema: 'other.v1' }) + '\n');
  const dirResult = await exportAuditFile(dir, { format: 'trajectories' });
  assert.equal(dirResult.inputFiles.length, 1);
  assert.equal(dirResult.count, 1);
});

test('createUnifiedDiff produces standard unified diffs for added, deleted, modified, multi-hunk, and truncated changes', () => {
  const added = createUnifiedDiff(null, 'hello\nworld\n', { path: 'new.txt' });
  assert.equal(added.additions, 2);
  assert.equal(added.deletions, 0);
  assert.equal(added.truncated, false);
  assert.match(added.diff, /--- \/dev\/null\n\+\+\+ b\/new\.txt\n@@ -0,0 \+1,2 @@\n\+hello\n\+world\n/);

  const deleted = createUnifiedDiff('old1\nold2\n', null, { path: 'gone.txt' });
  assert.equal(deleted.additions, 0);
  assert.equal(deleted.deletions, 2);
  assert.match(deleted.diff, /--- a\/gone\.txt\n\+\+\+ \/dev\/null\n@@ -1,2 \+0,0 @@\n-old1\n-old2\n/);

  const beforeLines = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`);
  const afterLines = [...beforeLines];
  afterLines[1] = 'line 2 edited';
  afterLines[17] = 'line 18 edited';
  const multi = createUnifiedDiff(beforeLines.join('\n') + '\n', afterLines.join('\n') + '\n', { path: 'app.js' });
  assert.equal(multi.additions, 2);
  assert.equal(multi.deletions, 2);
  // Two separate hunks
  assert.equal((multi.diff.match(/^@@ /gm) || []).length, 2);
  assert.match(multi.diff, /-line 2\n\+line 2 edited/);
  assert.match(multi.diff, /-line 18\n\+line 18 edited/);

  // Identical text yields empty diff
  const same = createUnifiedDiff('abc\n', 'abc\n', { path: 'same.txt' });
  assert.equal(same.diff, '');

  // Trailing newline change is captured
  const nlChange = createUnifiedDiff('abc', 'abc\n', { path: 'nl.txt' });
  assert.match(nlChange.diff, /No newline at end of file/);

  // Truncation bound
  const big = createUnifiedDiff(null, 'x'.repeat(500) + '\n', { path: 'big.txt', maxBytes: 120 });
  assert.equal(big.truncated, true);
  assert.match(big.diff, /audit truncated/);
});

async function initTempGitRepo(t) {
  const dir = await mkdtemp(join(tmpdir(), 'neon-git-audit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await execFileAsync('git', ['init', '-b', 'main'], { cwd: dir });
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  await writeFile(join(dir, 'a.txt'), 'alpha\nbeta\ngamma\n');
  await mkdir(join(dir, 'sub'));
  await writeFile(join(dir, 'sub/b.txt'), 'one\ntwo\n');
  await execFileAsync('git', ['add', '.'], { cwd: dir });
  await execFileAsync('git', ['commit', '-m', 'initial'], { cwd: dir });
  return dir;
}

test('captureWorkspaceBaseline and per-step diffWorkspaceSnapshots track exact git deltas, commits, binaries, protected files, and subdirs', async t => {
  const dir = await initTempGitRepo(t);

  // Clean baseline
  const cleanBase = await captureWorkspaceBaseline(dir);
  assert.equal(cleanBase.mode, 'git');
  assert.equal(cleanBase.git.branch, 'main');
  assert.equal(cleanBase.git.dirty, false);
  assert.deepEqual(cleanBase.files, []);

  // Step 1: edit a.txt -> exact diff
  const snap0 = await captureWorkspaceSnapshot(dir);
  await writeFile(join(dir, 'a.txt'), 'alpha\nbeta-1\ngamma\n');
  const snap1 = await captureWorkspaceSnapshot(dir);
  const diff1 = await diffWorkspaceSnapshots(snap0, snap1);
  assert.equal(diff1.hasChanges, true);
  assert.equal(diff1.summary.total, 1);
  assert.equal(diff1.summary.modified, 1);
  assert.equal(diff1.files[0].path, 'a.txt');
  assert.match(diff1.files[0].diff, /-beta\n\+beta-1/);

  // Dirty baseline captures pre-existing tracked edit + untracked file + redacts .env
  await writeFile(join(dir, 'untracked.txt'), 'fresh\n');
  await writeFile(join(dir, '.env'), 'TOP_SECRET=should_never_leak\n');
  const dirtyBase = await captureWorkspaceBaseline(dir);
  assert.equal(dirtyBase.git.dirty, true);
  assert.equal(dirtyBase.summary.total, 3);
  const envEntry = dirtyBase.files.find(f => f.path === '.env');
  assert.equal(envEntry.redacted, true);
  assert.equal(envEntry.diff, null);
  assert.ok(envEntry.afterSha256);
  const untrackedEntry = dirtyBase.files.find(f => f.path === 'untracked.txt');
  assert.equal(untrackedEntry.change, 'added');
  assert.match(untrackedEntry.diff, /\+fresh/);
  await unlink(join(dir, 'untracked.txt'));
  await unlink(join(dir, '.env'));

  // Step 2: consecutive edit to the SAME dirty file only diffs the second edit!
  const snap2a = await captureWorkspaceSnapshot(dir);
  await writeFile(join(dir, 'a.txt'), 'alpha\nbeta-1\ngamma-2\n');
  const snap2b = await captureWorkspaceSnapshot(dir);
  const diff2 = await diffWorkspaceSnapshots(snap2a, snap2b);
  assert.equal(diff2.hasChanges, true);
  assert.equal(diff2.files.length, 1);
  assert.match(diff2.files[0].diff, /-gamma\n\+gamma-2/);
  assert.equal(diff2.files[0].diff.includes('-beta\n'), false);

  // Step 3: read-only command on dirty repo produces hasChanges === false
  const snap3a = await captureWorkspaceSnapshot(dir);
  const snap3b = await captureWorkspaceSnapshot(dir);
  const diff3 = await diffWorkspaceSnapshots(snap3a, snap3b);
  assert.equal(diff3.hasChanges, false);
  assert.equal(diff3.summary.total, 0);

  // Step 4: pure git commit of already-dirty file records commitChanged without duplicating file diff
  const snap4a = await captureWorkspaceSnapshot(dir);
  await execFileAsync('git', ['add', 'a.txt'], { cwd: dir });
  await execFileAsync('git', ['commit', '-m', 'commit a'], { cwd: dir });
  const snap4b = await captureWorkspaceSnapshot(dir);
  const diff4 = await diffWorkspaceSnapshots(snap4a, snap4b);
  assert.equal(diff4.hasChanges, true);
  assert.equal(diff4.git.commitChanged, true);
  assert.equal(diff4.files.length, 0);

  // Step 5: edit + git commit in one step captures BOTH commitChanged AND exact file diff
  const snap5a = await captureWorkspaceSnapshot(dir);
  await writeFile(join(dir, 'sub/b.txt'), 'one\ntwo-committed\n');
  await execFileAsync('git', ['add', 'sub/b.txt'], { cwd: dir });
  await execFileAsync('git', ['commit', '-m', 'edit and commit b'], { cwd: dir });
  const snap5b = await captureWorkspaceSnapshot(dir);
  const diff5 = await diffWorkspaceSnapshots(snap5a, snap5b);
  assert.equal(diff5.hasChanges, true);
  assert.equal(diff5.git.commitChanged, true);
  assert.equal(diff5.files.length, 1);
  assert.equal(diff5.files[0].path, 'sub/b.txt');
  assert.match(diff5.files[0].diff, /-two\n\+two-committed/);

  // Step 6: binary file + deletion
  const snap6a = await captureWorkspaceSnapshot(dir);
  await writeFile(join(dir, 'img.bin'), Buffer.from([0, 1, 2, 3, 255]));
  const snap6b = await captureWorkspaceSnapshot(dir);
  const diff6 = await diffWorkspaceSnapshots(snap6a, snap6b);
  assert.equal(diff6.files[0].path, 'img.bin');
  assert.equal(diff6.files[0].change, 'added');
  assert.equal(diff6.files[0].binary, true);
  assert.equal(diff6.files[0].diff, null);
  assert.match(diff6.files[0].afterSha256, /^[0-9a-f]{64}$/);

  const snap7a = await captureWorkspaceSnapshot(dir);
  await unlink(join(dir, 'img.bin'));
  const snap7b = await captureWorkspaceSnapshot(dir);
  const diff7 = await diffWorkspaceSnapshots(snap7a, snap7b);
  assert.equal(diff7.files[0].change, 'deleted');

  // Step 7: subdirectory workspace scoping
  const subDir = join(dir, 'sub');
  const subSnapA = await captureWorkspaceSnapshot(subDir);
  await writeFile(join(subDir, 'b.txt'), 'one\ntwo-sub\n');
  const subSnapB = await captureWorkspaceSnapshot(subDir);
  const subDiff = await diffWorkspaceSnapshots(subSnapA, subSnapB);
  assert.equal(subDiff.files.length, 1);
  assert.equal(subDiff.files[0].path, 'b.txt');
  assert.match(subDiff.files[0].diff, /-two-committed\n\+two-sub/);
});

test('captureWorkspaceSnapshot and diffWorkspaceSnapshots fall back cleanly in non-git workspaces', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-nogit-audit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'note.txt'), 'first\n');

  const before = await captureWorkspaceSnapshot(dir);
  assert.equal(before.mode, 'fs');
  await writeFile(join(dir, 'note.txt'), 'first\nsecond\n');
  await writeFile(join(dir, 'added.txt'), 'new file\n');
  const after = await captureWorkspaceSnapshot(dir);

  const diff = await diffWorkspaceSnapshots(before, after);
  assert.equal(diff.mode, 'fs');
  assert.equal(diff.hasChanges, true);
  assert.equal(diff.summary.added, 1);
  assert.equal(diff.summary.modified, 1);
  const mod = diff.files.find(f => f.path === 'note.txt');
  assert.match(mod.diff, /\+second/);
  const add = diff.files.find(f => f.path === 'added.txt');
  assert.match(add.diff, /\+new file/);
});

test('createAgentSession audits structured read_file line ranges and per-shell file.changes end-to-end', async t => {
  const dir = await initTempGitRepo(t);
  const auditDir = await mkdtemp(join(tmpdir(), 'neon-e2e-audit-'));
  t.after(() => rm(auditDir, { recursive: true, force: true }));
  const auditPath = join(auditDir, 'session.jsonl');
  const audit = createAuditLogger({ filePath: auditPath, sessionId: 'e2e-1' });

  const baseline = await captureWorkspaceBaseline(dir);
  audit.record('session.start', { model: 'gemini-4-neon', effort: 'default', environment: await captureEnvironment(dir), systemInstruction: 'sys', tools: [] });
  audit.record('workspace.baseline', baseline);

  function sseResponse(payloads) {
    const body = payloads.map(p => `data: ${JSON.stringify(p)}\n\n`).join('');
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  }

  let callCount = 0;
  const fetchImpl = async () => {
    callCount++;
    if (callCount === 1) {
      return sseResponse([{
        candidates: [{
          content: {
            role: 'model',
            parts: [
              { thought: true, text: 'Read lines 2-3 of a.txt first.' },
              { functionCall: { id: 'r1', name: 'read_file', args: { path: 'a.txt', startLine: 2, endLine: 3 } } },
            ],
          },
          finishReason: 'STOP',
        }],
      }]);
    }
    if (callCount === 2) {
      return sseResponse([{
        candidates: [{
          content: {
            role: 'model',
            parts: [
              { thought: true, text: 'Update beta to BETA in a.txt.' },
              { functionCall: { id: 's1', name: 'shell', args: { command: 'printf "alpha\\nBETA\\ngamma\\n" > a.txt' } } },
            ],
          },
          finishReason: 'STOP',
        }],
      }]);
    }
    return sseResponse([{
      candidates: [{
        content: { role: 'model', parts: [{ text: 'Updated line 2 of a.txt.' }] },
        finishReason: 'STOP',
      }],
    }]);
  };

  const session = createAgentSession({
    workspace: dir,
    key: 'test-key',
    audit,
    initialAutoApprove: true,
    fetchImpl,
  });

  const turnRes = await session.turn([{ text: 'Inspect lines 2-3 of a.txt and uppercase beta' }]);
  assert.equal(turnRes.replyText, 'Updated line 2 of a.txt.');
  await audit.close({ exitReason: 'normal' });

  const events = parseAuditJsonl(await readFile(auditPath, 'utf8'));
  const readResult = events.find(e => e.type === 'tool.result' && e.data.tool === 'read_file');
  assert.ok(readResult);
  assert.equal(readResult.data.path, 'a.txt');
  assert.equal(readResult.data.startLine, 2);
  assert.equal(readResult.data.endLine, 3);
  assert.equal(readResult.data.totalLines, 3);
  assert.equal(readResult.data.partial, true);
  assert.equal(readResult.data.result.text, 'beta\ngamma\n');

  const fileChangesEvent = events.find(e => e.type === 'file.changes');
  assert.ok(fileChangesEvent);
  assert.equal(fileChangesEvent.turnId, 1);
  assert.equal(fileChangesEvent.round, 2);
  assert.equal(fileChangesEvent.callIndex, 0);
  assert.equal(fileChangesEvent.data.files.length, 1);
  assert.equal(fileChangesEvent.data.files[0].path, 'a.txt');
  assert.equal(fileChangesEvent.data.files[0].change, 'modified');
  assert.match(fileChangesEvent.data.files[0].diff, /-beta\n\+BETA/);

  // Exported trajectories and shell steps include baseline and fileChanges
  const trajectories = buildTrajectories(events);
  assert.equal(trajectories.length, 1);
  assert.equal(trajectories[0].baseline.mode, 'git');
  assert.equal(trajectories[0].stats.fileChangeEvents, 1);
  assert.equal(trajectories[0].stats.filesChanged, 1);
  assert.equal(trajectories[0].fileChanges.length, 1);
  assert.equal(trajectories[0].fileChanges[0].files[0].path, 'a.txt');

  const shellSteps = buildShellSteps(events);
  assert.equal(shellSteps.length, 1);
  assert.ok(shellSteps[0].fileChanges);
  assert.equal(shellSteps[0].fileChanges.summary.modified, 1);
  assert.match(shellSteps[0].fileChanges.files[0].diff, /-beta\n\+BETA/);
});

test('createAgentSession executes write_file and edit_file with audit file.changes, turnSummary, and confirm approval', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-file-tools-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const auditPath = join(dir, 'audit.jsonl');
  const audit = createAuditLogger({ filePath: auditPath, redact: s => s });
  audit.record('session.start', { model: 'gemini-4-neon', effort: 'default', workspace: dir });
  function sseResponse(payloads) {
    const body = payloads.map(p => `data: ${JSON.stringify(p)}\n\n`).join('');
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  }

  let callCount = 0;
  const fetchImpl = async () => {
    callCount++;
    if (callCount === 1) {
      return sseResponse([{
        candidates: [{
          content: {
            role: 'model',
            parts: [{ functionCall: { id: 'w1', name: 'write_file', args: { path: 'src/greeter.js', content: 'export function hi() {\n  return "hello";\n}\n' } } }],
          },
          finishReason: 'STOP',
        }],
      }]);
    }
    if (callCount === 2) {
      return sseResponse([{
        candidates: [{
          content: {
            role: 'model',
            parts: [{ functionCall: { id: 'e1', name: 'edit_file', args: { path: 'src/greeter.js', oldText: 'return "hello";', newText: 'return "hi there";' } } }],
          },
          finishReason: 'STOP',
        }],
      }]);
    }
    if (callCount === 3) {
      return sseResponse([{
        candidates: [{
          content: { role: 'model', parts: [{ text: 'Created and updated src/greeter.js.' }] },
          finishReason: 'STOP',
        }],
      }]);
    }
    if (callCount === 4) {
      return sseResponse([{
        candidates: [{
          content: {
            role: 'model',
            parts: [{ functionCall: { id: 'e2', name: 'edit_file', args: { path: 'src/greeter.js', oldText: 'hi there', newText: 'declined' } } }],
          },
          finishReason: 'STOP',
        }],
      }]);
    }
    return sseResponse([{
      candidates: [{
        content: { role: 'model', parts: [{ text: 'Understood, left file unchanged.' }] },
        finishReason: 'STOP',
      }],
    }]);
  };

  const session = createAgentSession({
    workspace: dir,
    key: 'test-key',
    audit,
    initialAutoApprove: true,
    fetchImpl,
  });

  const turn1 = await session.turn([{ text: 'Create greeter and update greeting' }]);
  assert.equal(turn1.replyText, 'Created and updated src/greeter.js.');
  assert.equal(turn1.turnSummary.filesChangedCount, 2);
  assert.ok(turn1.turnSummary.steps.some(s => s.startsWith('write_file src/greeter.js (added')));
  assert.ok(turn1.turnSummary.steps.some(s => s.startsWith('edit_file src/greeter.js (+1/-1)')));
  assert.equal(await readFile(join(dir, 'src/greeter.js'), 'utf8'), 'export function hi() {\n  return "hi there";\n}\n');

  // Confirm mode decline leaves file untouched
  session.setAutoApprove(false);
  const approvalSeen = [];
  const turn2 = await session.turn([{ text: 'Change greeting again' }], undefined, {}, {
    requestFileApproval: async req => {
      approvalSeen.push(req);
      return { decision: 'declined', revealed: true };
    },
  });
  assert.equal(turn2.replyText, 'Understood, left file unchanged.');
  assert.equal(turn2.turnSummary.filesChangedCount, 0);
  assert.equal(approvalSeen.length, 1);
  assert.equal(approvalSeen[0].tool, 'edit_file');
  assert.match(approvalSeen[0].diff, /-  return "hi there";\n\+  return "declined";/);
  assert.equal(await readFile(join(dir, 'src/greeter.js'), 'utf8'), 'export function hi() {\n  return "hi there";\n}\n');

  await audit.close({ exitReason: 'normal' });
  const events = parseAuditJsonl(await readFile(auditPath, 'utf8'));
  const fileChangeEvents = events.filter(e => e.type === 'file.changes');
  assert.equal(fileChangeEvents.length, 2);
  assert.equal(fileChangeEvents[0].data.tool, 'write_file');
  assert.equal(fileChangeEvents[0].data.files[0].change, 'added');
  assert.equal(fileChangeEvents[1].data.tool, 'edit_file');
  assert.match(fileChangeEvents[1].data.files[0].diff, /-  return "hello";\n\+  return "hi there";/);

  const declinedResult = events.find(e => e.type === 'tool.result' && e.data.tool === 'edit_file' && e.data.status === 'declined');
  assert.ok(declinedResult);

  // Trajectories include file changes; shell-only exporter stays empty
  const trajectories = buildTrajectories(events);
  assert.equal(trajectories[0].stats.fileChangeEvents, 2);
  assert.equal(trajectories[0].stats.filesChanged, 2);
  const shellSteps = buildShellSteps(events);
  assert.equal(shellSteps.length, 0);
});

test('loadWorkspaceContext loads project instructions, deduplicates symlinks, caps size, and builds system prompt', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-ws-ctx-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  await writeFile(join(dir, 'AGENTS.md'), 'Always run npm test after edits.\n');
  await symlink(join(dir, 'AGENTS.md'), join(dir, 'CLAUDE.md'));
  await writeFile(join(dir, 'NEON.md'), 'Use strict ESM.\n');

  const ctx = await loadWorkspaceContext(dir);
  assert.deepEqual(ctx.instructionFiles.map(f => f.path), ['NEON.md', 'AGENTS.md']);
  const prompt = buildWorkspaceSystemInstruction('Base prompt.', ctx);
  assert.match(prompt, /Base prompt\./);
  assert.match(prompt, /Workspace environment:/);
  assert.match(prompt, /Project instructions from NEON\.md:\nUse strict ESM\./);
  assert.match(prompt, /Project instructions from AGENTS\.md:\nAlways run npm test after edits\./);
  assert.equal(prompt.includes('CLAUDE.md'), false);

  // Byte cap truncates cleanly
  const capped = await loadWorkspaceContext(dir, { maxInstructionBytes: 20 });
  assert.equal(capped.instructionFiles.length, 2);
  assert.equal(capped.instructionFiles[1].truncated, true);
  assert.match(capped.instructionsText, /truncated AGENTS\.md/);
});

test('executeShellCommand preserves head+tail on large output without maxBuffer crash and honors timeoutSeconds', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-shell-smart-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // Large >200 KiB output: preserves FIRST_MARKER and LAST_MARKER without maxBuffer error
  const bigRes = await executeShellCommand(
    'node -e "console.log(\\"FIRST_ERROR_MARKER\\"); for (let i = 0; i < 6000; i++) console.log(\\"noise-line-\\" + i + \\"-xxxxxxxxxxxxxxxxxxxxxxxx\\"); console.log(\\"FINAL_SUMMARY_MARKER\\");"',
    dir,
  );
  assert.equal(bigRes.modelResult.exitCode, 0);
  assert.ok(bigRes.modelResult.stdout.includes('FIRST_ERROR_MARKER'));
  assert.ok(bigRes.modelResult.stdout.includes('FINAL_SUMMARY_MARKER'));
  assert.ok(bigRes.modelResult.stdout.includes('truncated'));
  assert.ok(bigRes.auditDetail.stdoutBytes > 200_000);
  assert.equal(bigRes.auditDetail.stdoutTruncated, true);

  // Configurable short timeout
  const timedRes = await executeShellCommand('sleep 5', dir, undefined, { timeoutSeconds: 1 });
  assert.equal(timedRes.modelResult.timedOut, true);
  assert.equal(timedRes.auditDetail.timedOut, true);
  assert.equal(timedRes.auditDetail.timeoutSeconds, 1);
  assert.match(timedRes.modelResult.error, /timed out after 1s/i);
});

test('createAgentSession runs find_files, numbered read_file, and regex search_files in a parallel batch', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-batch-new-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'src'), { recursive: true });
  await writeFile(join(dir, 'src/index.mjs'), 'const alpha = 1;\nexport const beta = 2;\n');

  let round = 0;
  const fetchImpl = async () => {
    round++;
    if (round === 1) {
      const body = `data: ${JSON.stringify({
        candidates: [{
          content: {
            role: 'model',
            parts: [
              { functionCall: { id: 'f1', name: 'find_files', args: { pattern: '*.mjs' } } },
              { functionCall: { id: 'r1', name: 'read_file', args: { path: 'src/index.mjs', lineNumbers: true } } },
              { functionCall: { id: 's1', name: 'search_files', args: { query: 'export\\s+const', regex: true, glob: '*.mjs', context: 1 } } },
            ],
          },
          finishReason: 'STOP',
        }],
      })}\n\n`;
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    const body = `data: ${JSON.stringify({
      candidates: [{
        content: { role: 'model', parts: [{ text: 'Inspected src/index.mjs.' }] },
        finishReason: 'STOP',
      }],
    })}\n\n`;
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };

  const session = createAgentSession({ workspace: dir, key: 'k', fetchImpl });
  const res = await session.turn([{ text: 'Find and inspect mjs files' }]);
  assert.equal(res.replyText, 'Inspected src/index.mjs.');
  assert.equal(res.toolCalls, 3);
  assert.ok(res.turnSummary.steps.some(s => s.includes('find_files "*.mjs" -> 1 files')));

  const toolMsg = session.getContext().contents.find(m => m.role === 'user' && m.parts.some(p => p.functionResponse));
  const readResp = toolMsg.parts.find(p => p.functionResponse?.name === 'read_file').functionResponse.response;
  assert.equal(readResp.text, '1|const alpha = 1;\n2|export const beta = 2;\n');
  const searchResp = toolMsg.parts.find(p => p.functionResponse?.name === 'search_files').functionResponse.response;
  assert.equal(searchResp.totalMatches, 1);
  assert.deepEqual(searchResp.matches[0].before, ['const alpha = 1;']);
});

test('createAgentSession requests Gemini includeThoughts when auditing is active and falls back cleanly on HTTP 400', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-gemini-thoughts-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const auditPath = join(dir, 'session.jsonl');
  const audit = createAuditLogger({ filePath: auditPath, sessionId: 'thoughts-1' });

  const seenBodies = [];
  const sse = parts => new Response(
    `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP' }] })}\n\n`,
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  );

  const fetchImpl = async (_url, init) => {
    seenBodies.push(JSON.parse(init.body));
    return sse([
      { thought: true, text: 'Consider the answer. ' },
      { thought: true, text: 'Keep it brief.' },
      { text: 'Hello!' },
    ]);
  };

  const session = createAgentSession({
    workspace: dir,
    key: 'test-key',
    audit,
    fetchImpl,
  });

  // 1. Default effort with active audit -> sends includeThoughts: true
  const streamed = [];
  const res1 = await session.turn([{ text: 'hi' }], undefined, {}, { onStreamText: chunk => streamed.push(chunk) });
  assert.equal(res1.replyText, 'Hello!');
  assert.equal(streamed.join(''), 'Hello!\n');
  assert.deepEqual(seenBodies[0].generationConfig, { thinkingConfig: { includeThoughts: true } });

  // 2. Non-default effort with active audit -> merges includeThoughts and thinkingLevel
  session.setEffort('high');
  await session.turn([{ text: 'hi again' }]);
  assert.deepEqual(seenBodies[1].generationConfig, { thinkingConfig: { includeThoughts: true, thinkingLevel: 'HIGH' } });

  // 3. Paused audit -> omits includeThoughts (keeps thinkingLevel only)
  audit.pause();
  await session.turn([{ text: 'paused turn' }]);
  assert.deepEqual(seenBodies[2].generationConfig, { thinkingConfig: { thinkingLevel: 'HIGH' } });

  session.setEffort('default');
  await session.turn([{ text: 'paused default' }]);
  assert.equal(seenBodies[3].generationConfig, undefined);

  await audit.close({ exitReason: 'normal' });
  const events = parseAuditJsonl(await readFile(auditPath, 'utf8'));
  const modelResponses = events.filter(e => e.type === 'model.response');
  assert.equal(modelResponses.length, 2);
  assert.equal(modelResponses[0].data.thoughts, 'Consider the answer. Keep it brief.');
  assert.equal(modelResponses[0].data.text, 'Hello!');

  // 4. HTTP 400 fallback when a Gemini model rejects includeThoughts
  const fallbackAuditPath = join(dir, 'fallback.jsonl');
  const fallbackAudit = createAuditLogger({ filePath: fallbackAuditPath, sessionId: 'thoughts-2' });
  const fallbackBodies = [];
  const fallbackFetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    fallbackBodies.push(body);
    if (body.generationConfig?.thinkingConfig?.includeThoughts) {
      return new Response(
        JSON.stringify({ error: { message: 'Thinking is not supported by this model (includeThoughts).' } }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      );
    }
    return sse([{ text: 'Fallback ok.' }]);
  };
  const fallbackSession = createAgentSession({
    workspace: dir,
    key: 'test-key',
    audit: fallbackAudit,
    fetchImpl: fallbackFetch,
  });
  const fb1 = await fallbackSession.turn([{ text: 'first' }]);
  assert.equal(fb1.replyText, 'Fallback ok.');
  assert.equal(fallbackBodies.length, 2);
  assert.deepEqual(fallbackBodies[0].generationConfig, { thinkingConfig: { includeThoughts: true } });
  assert.equal(fallbackBodies[1].generationConfig, undefined);

  // Subsequent turn remembers fallback and does not resend includeThoughts
  await fallbackSession.turn([{ text: 'second' }]);
  assert.equal(fallbackBodies.length, 3);
  assert.equal(fallbackBodies[2].generationConfig, undefined);
  await fallbackAudit.close({ exitReason: 'normal' });
});

test('buildShellEnv preserves developer toolchain env vars while stripping secrets', () => {
  const env = buildShellEnv({
    PATH: '/usr/bin',
    HOME: '/home/dev',
    VIRTUAL_ENV: '/home/dev/.venv',
    GOPATH: '/home/dev/go',
    SSH_AUTH_SOCK: '/tmp/ssh-agent.sock',
    HTTP_PROXY: 'http://proxy.internal:8080',
    GEMINI_API_KEY: 'AIzaSySecret123',
    OPENROUTER_API_KEY: 'sk-or-v1-secret',
    TELEGRAM_BOT_TOKEN: '123456:ABC',
    AWS_SECRET_ACCESS_KEY: 'aws-secret',
    MY_CUSTOM_PASSWORD: 'pw',
    CUSTOM_VAR_WITH_LEAKED_VAL: 'prefix-supersecretvalue-suffix',
  }, ['supersecretvalue']);

  assert.equal(env.PATH, '/usr/bin');
  assert.equal(env.VIRTUAL_ENV, '/home/dev/.venv');
  assert.equal(env.GOPATH, '/home/dev/go');
  assert.equal(env.SSH_AUTH_SOCK, '/tmp/ssh-agent.sock');
  assert.equal(env.HTTP_PROXY, 'http://proxy.internal:8080');
  assert.equal(env.GEMINI_API_KEY, undefined);
  assert.equal(env.OPENROUTER_API_KEY, undefined);
  assert.equal(env.TELEGRAM_BOT_TOKEN, undefined);
  assert.equal(env.AWS_SECRET_ACCESS_KEY, undefined);
  assert.equal(env.MY_CUSTOM_PASSWORD, undefined);
  assert.equal(env.CUSTOM_VAR_WITH_LEAKED_VAL, undefined);
});

test('createAgentSession supports multi_edit, delete_file, move_file, mid-turn steering, partial-turn preservation, and audit resume', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-agent-next-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'src.js'), 'const a = 1;\nconst b = 2;\n');
  await writeFile(join(dir, 'temp.txt'), 'remove me\n');

  const auditPath = join(dir, 'session.jsonl');
  const audit = createAuditLogger({ filePath: auditPath, sessionId: 'resume-sess-1' });
  audit.record('session.start', {
    model: 'gemini-4-neon',
    environment: { workspace: dir },
  });

  const sse = parts => {
    const body =
      `data: ${JSON.stringify({ candidates: [{ content: { parts }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20 } })}\n\n`;
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };

  let round = 0;
  let session;
  const seenRequests = [];
  session = createAgentSession({
    workspace: dir,
    key: 'test-key',
    audit,
    fetchImpl: async (_url, init) => {
      round++;
      const body = JSON.parse(init.body);
      seenRequests.push(body);
      if (round === 1) {
        // Queue a mid-turn steering note while round 1 tool batch runs
        session.steer('Also rename src.js to app.js');
        return sse([
          { functionCall: { id: 'm1', name: 'multi_edit', args: { path: 'src.js', edits: [{ oldText: 'const a = 1;', newText: 'const a = 10;' }, { oldText: 'const b = 2;', newText: 'const b = 20;' }] } } },
          { functionCall: { id: 'd1', name: 'delete_file', args: { path: 'temp.txt' } } },
        ]);
      }
      if (round === 2) {
        return sse([
          { functionCall: { id: 'mv1', name: 'move_file', args: { from: 'src.js', to: 'app.js' } } },
        ]);
      }
      return sse([{ text: 'Updated, deleted temp.txt, and moved src.js to app.js.' }]);
    },
  });

  const appliedSteers = [];
  const res = await session.turn([{ text: 'Update src.js and remove temp.txt' }], undefined, {}, {
    onSteerApplied: notes => appliedSteers.push(...notes),
  });
  assert.equal(res.rounds, 3);
  assert.equal(appliedSteers.length, 1);
  assert.equal(await readFile(join(dir, 'app.js'), 'utf8'), 'const a = 10;\nconst b = 20;\n');
  // Verify steering text was injected into round 2 request
  assert.match(JSON.stringify(seenRequests[1].contents.at(-1)), /Also rename src\.js to app\.js/);

  // Partial-turn preservation: if round 2 errors after round 1 tool call completed, context preserves round 1!
  let failCall = 0;
  const preserveSession = createAgentSession({
    workspace: dir,
    key: 'test-key',
    fetchImpl: async () => {
      failCall++;
      if (failCall === 1) {
        return sse([{ functionCall: { id: 'r1', name: 'read_file', args: { path: 'app.js' } } }]);
      }
      return new Response(JSON.stringify({ error: { message: 'Fatal 400' } }), { status: 400 });
    },
  });
  await assert.rejects(preserveSession.turn([{ text: 'Inspect app.js' }]), /Fatal 400/);
  const preservedCtx = preserveSession.getContext();
  assert.ok(preservedCtx.contents.length >= 4);
  assert.match(preservedCtx.contents.at(-1).parts[0].text, /Previous turn stopped after an error/);

  // Audit session resume reconstructs conversation turns from JSONL log
  await audit.close({ exitReason: 'normal' });
  const loaded = await loadAuditSessionContext(auditPath);
  assert.equal(loaded.sessionId, 'resume-sess-1');
  assert.equal(loaded.turnsRestored, 1);
  assert.equal(loaded.context.contents.length, 2);
  assert.match(loaded.context.contents[0].parts[0].text, /Update src\.js/);
  assert.match(loaded.context.contents[1].parts[0].text, /moved src\.js to app\.js/);
});

test('createAgentSession supports shell cwd + ANSI stripping, post-edit syntax diagnostics, loop guard, update_plan, delegate_explore, and /undo', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-agentic-v2-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'pkg'), { recursive: true });
  await writeFile(join(dir, 'pkg/calc.mjs'), 'export const val = 1;\n');

  const auditPath = join(dir, 'audit.jsonl');
  const audit = createAuditLogger({ filePath: auditPath, sessionId: 'agentic-v2' });
  audit.record('session.start', { model: 'gemini-4-neon', environment: { workspace: dir } });

  const sse = parts => {
    const body = `data: ${JSON.stringify({ candidates: [{ content: { parts }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 15 } })}\n\n`;
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };

  let callNum = 0;
  const seenToolResponses = [];
  const session = createAgentSession({
    workspace: dir,
    key: 'test-key',
    audit,
    fetchImpl: async (_url, init) => {
      callNum++;
      const body = JSON.parse(init.body);
      const lastMsg = body.contents?.at(-1);
      if (lastMsg?.role === 'user' && lastMsg.parts?.some(p => p.functionResponse)) {
        seenToolResponses.push(...lastMsg.parts.map(p => p.functionResponse).filter(Boolean));
      }
      // Sub-agent delegate_explore call (identified by read-only researcher system instruction)
      if (String(body.systemInstruction?.parts?.[0]?.text || '').includes('read-only codebase researcher')) {
        return sse([{ text: 'Found export `val` at pkg/calc.mjs:1.' }]);
      }
      if (callNum === 1) {
        return sse([
          { functionCall: { id: 'p1', name: 'update_plan', args: { steps: [{ step: 'Check pkg', status: 'in_progress' }, { step: 'Edit calc.mjs', status: 'pending' }] } } },
          { functionCall: { id: 'e1', name: 'delegate_explore', args: { question: 'Where is val defined?', path: 'pkg' } } },
          { functionCall: { id: 's1', name: 'shell', args: { command: 'printf "\\033[32mOK\\033[0m from $(basename "$PWD")\\n"', cwd: 'pkg' } } },
        ]);
      }
      if (callNum === 3) {
        // Edit with intentional JS syntax error -> triggers post-edit node --check diagnostics!
        // Also trigger a failing read_file twice across rounds 3 & 4 to test loop guard.
        return sse([
          { functionCall: { id: 'ed1', name: 'edit_file', args: { path: 'pkg/calc.mjs', oldText: 'export const val = 1;', newText: 'export const val = ;' } } },
          { functionCall: { id: 'rf1', name: 'read_file', args: { path: 'missing.txt' } } },
        ]);
      }
      if (callNum === 4) {
        return sse([
          { functionCall: { id: 'ed2', name: 'edit_file', args: { path: 'pkg/calc.mjs', oldText: 'export const val = ;', newText: 'export const val = 42;' } } },
          { functionCall: { id: 'rf2', name: 'read_file', args: { path: 'missing.txt' } } },
        ]);
      }
      return sse([{ text: 'Updated pkg/calc.mjs to 42.' }]);
    },
  });

  const res = await session.turn([{ text: 'Update val in pkg/calc.mjs' }]);
  assert.equal(res.replyText, 'Updated pkg/calc.mjs to 42.');
  assert.equal(await readFile(join(dir, 'pkg/calc.mjs'), 'utf8'), 'export const val = 42;\n');
  assert.equal(session.getPlan().length, 2);

  // Verify ANSI stripping & cwd in shell response
  const shellResp = seenToolResponses.find(r => r.name === 'shell')?.response;
  assert.equal(shellResp.stdout, 'OK from pkg\n');

  // Verify delegate_explore returned sub-agent answer
  const exploreResp = seenToolResponses.find(r => r.name === 'delegate_explore')?.response;
  assert.match(exploreResp.answer, /pkg\/calc\.mjs:1/);

  // Verify post-edit syntax diagnostics caught the broken JS edit on round 3
  const brokenEditResp = seenToolResponses.find(r => r.id === 'ed1')?.response;
  assert.equal(brokenEditResp.diagnostics?.checker, 'node --check');
  assert.match(brokenEditResp.diagnostics?.error || '', /SyntaxError|Unexpected/i);

  // Verify loopGuard fired on the second identical failing read_file
  const loopResp = seenToolResponses.find(r => r.id === 'rf2')?.response;
  assert.match(loopResp.loopGuard || '', /already tried this exact read_file call 2 times/i);

  // Verify /undo restores pkg/calc.mjs to original pre-turn content
  assert.equal(session.canUndo(), true);
  const undone = await session.undoLastTurn();
  assert.equal(undone.undone, true);
  assert.equal(await readFile(join(dir, 'pkg/calc.mjs'), 'utf8'), 'export const val = 1;\n');

  // Close audit and verify resume restores plan + diffs, and net patch was logged
  await audit.close({ exitReason: 'normal' });
  const events = parseAuditJsonl(await readFile(auditPath, 'utf8'));
  assert.ok(events.some(e => e.type === 'turn.patch'));
  assert.ok(events.some(e => e.type === 'turn.undo'));
  const resumed = await loadAuditSessionContext(auditPath);
  assert.equal(resumed.plan.length, 2);
});

test('buildTrajectories signals, contextMode=exact, buildEditSteps, buildPreferencePairs, and exportAuditFile filters', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-train-export-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const auditPath = join(dir, 'train.jsonl');
  const audit = createAuditLogger({ filePath: auditPath, sessionId: 'train-1' });

  audit.record('session.start', { model: 'gemini-4-neon', systemInstruction: 'sys', environment: { workspace: dir } });
  // Turn 1: fails edit once, then succeeds, gets reviewed as ISSUES, gets a mid-turn steer
  audit.record('turn.start', { parts: [{ text: 'Fix parser bug' }] }, { turnId: 1 });
  audit.record('model.response', { text: '', thoughts: 'trying edit', toolCalls: [{ id: 'e1', name: 'edit_file', args: { path: 'p.js' } }] }, { turnId: 1, round: 1 });
  audit.record('tool.call', { tool: 'edit_file', callId: 'e1', args: { path: 'p.js' } }, { turnId: 1, round: 1, callIndex: 0 });
  audit.record('tool.approval', { tool: 'edit_file', callId: 'e1', path: 'p.js', decision: 'declined' }, { turnId: 1, round: 1, callIndex: 0 });
  audit.record('tool.result', { tool: 'edit_file', callId: 'e1', path: 'p.js', status: 'declined', error: 'User declined edit.' }, { turnId: 1, round: 1, callIndex: 0 });
  audit.record('turn.steer', { notes: ['Keep it minimal'] }, { turnId: 1, round: 1 });
  audit.record('model.response', { text: '', thoughts: 'minimal edit', toolCalls: [{ id: 'e2', name: 'edit_file', args: { path: 'p.js' } }] }, { turnId: 1, round: 2 });
  audit.record('tool.call', { tool: 'edit_file', callId: 'e2', args: { path: 'p.js' } }, { turnId: 1, round: 2, callIndex: 0 });
  audit.record('tool.approval', { tool: 'edit_file', callId: 'e2', path: 'p.js', decision: 'approved' }, { turnId: 1, round: 2, callIndex: 0 });
  audit.record('tool.result', { tool: 'edit_file', callId: 'e2', path: 'p.js', status: 'ok', result: { path: 'p.js' } }, { turnId: 1, round: 2, callIndex: 0 });
  audit.record('file.changes', { tool: 'edit_file', callId: 'e2', summary: { total: 1 }, files: [{ path: 'p.js', diff: '-a\n+b\n' }] }, { turnId: 1, round: 2, callIndex: 0 });
  audit.record('model.response', { text: 'Applied initial fix.', toolCalls: [] }, { turnId: 1, round: 3 });
  audit.record('turn.end', { status: 'completed', finalReply: 'Applied initial fix.' }, { turnId: 1 });
  audit.record('review.result', { reviewId: 1, turnIds: [1], backend: 'codex', threadId: 'thr_resume_99', verdict: 'issues', text: 'VERDICT: ISSUES\n- handle null' });

  // Turn 2: fixes review issue + runs npm test -> exit 0 + reviewed as LGTM
  audit.record('turn.start', { parts: [{ text: 'Handle null from review' }] }, { turnId: 2 });
  audit.record('model.response', { text: '', toolCalls: [{ id: 'e3', name: 'edit_file', args: { path: 'p.js' } }] }, { turnId: 2, round: 1 });
  audit.record('tool.call', { tool: 'edit_file', callId: 'e3', args: { path: 'p.js' } }, { turnId: 2, round: 1, callIndex: 0 });
  audit.record('tool.result', { tool: 'edit_file', callId: 'e3', path: 'p.js', status: 'ok', result: { path: 'p.js' } }, { turnId: 2, round: 1, callIndex: 0 });
  audit.record('file.changes', { tool: 'edit_file', callId: 'e3', summary: { total: 1 }, files: [{ path: 'p.js', diff: '-b\n+c\n' }] }, { turnId: 2, round: 1, callIndex: 0 });
  audit.record('model.response', { text: '', toolCalls: [{ id: 's1', name: 'shell', args: { command: 'npm test' } }] }, { turnId: 2, round: 2 });
  audit.record('tool.result', { tool: 'shell', callId: 's1', command: 'npm test', status: 'ok', exitCode: 0, stdout: 'ok', stderr: '' }, { turnId: 2, round: 2, callIndex: 0 });
  audit.record('model.response', { text: 'Handled null and tests pass.', toolCalls: [] }, { turnId: 2, round: 3 });
  audit.record('turn.end', { status: 'completed', finalReply: 'Handled null and tests pass.' }, { turnId: 2 });
  audit.record('review.result', { reviewId: 2, turnIds: [2], backend: 'codex', threadId: 'thr_resume_99', verdict: 'lgtm', text: 'VERDICT: LGTM' });
  await audit.close({ exitReason: 'normal' });

  const events = parseAuditJsonl(await readFile(auditPath, 'utf8'));

  // 1. Trajectories: declined non-shell edit preserved, turn.steer preserved, signals computed
  const trajs = buildTrajectories(events);
  assert.equal(trajs.length, 1);
  const t0 = trajs[0];
  const declinedToolMsg = t0.messages.find(m => m.role === 'tool' && m.tool_call_id === 'e1');
  assert.match(declinedToolMsg.content, /User declined edit/);
  assert.ok(t0.messages.some(m => m.role === 'user' && m.steered === true && m.content.includes('Keep it minimal')));
  assert.equal(t0.signals.verifiedAfterLastEdit, true);
  assert.equal(t0.signals.resolvedByReview, true);
  assert.equal(t0.signals.finalReviewVerdict, 'lgtm');
  assert.equal(t0.signals.hadSteer, true);
  assert.equal(t0.signals.hadDeclinedTool, true);

  // 2. Edit steps exporter tracks firstTry & diffs
  const editSteps = buildEditSteps(events);
  assert.equal(editSteps.length, 3);
  assert.equal(editSteps[0].schema, editStepSchemaVersion);
  assert.equal(editSteps[0].succeeded, false);
  assert.equal(editSteps[1].firstTry, false); // second attempt on p.js in turn 1
  assert.equal(editSteps[2].firstTry, true);  // first attempt on p.js in turn 2
  assert.equal(editSteps[2].fileChanges.files[0].diff, '-b\n+c\n');

  // 3. Preference pairs exporter extracts reviewer_loop, human_steer, and declined_approval
  const pairs = buildPreferencePairs(events);
  assert.ok(pairs.every(p => p.schema === preferencePairSchemaVersion));
  assert.ok(pairs.some(p => p.source === 'reviewer_loop' && p.critiqueVerdict === 'issues'));
  assert.ok(pairs.some(p => p.source === 'human_steer' && p.critique.includes('Keep it minimal')));
  assert.ok(pairs.some(p => p.source === 'declined_approval' && p.rejected.tool === 'edit_file'));

  // 4. exportAuditFile supports new formats & filters
  const filtered = await exportAuditFile(auditPath, { format: 'trajectories', verifiedOnly: true, verdict: 'lgtm' });
  assert.equal(filtered.count, 1);
  assert.equal(filtered.summary.verifiedCount, 1);
  const mismatch = await exportAuditFile(auditPath, { format: 'trajectories', verdict: 'issues' });
  assert.equal(mismatch.count, 0);
  assert.equal(mismatch.summary.filteredOut, 1);
  const prefOut = await exportAuditFile(auditPath, { format: 'preference' });
  assert.equal(prefOut.count, pairs.length);

  // 5. Resume restores Codex reviewer threadId and recent file diffs
  const resumed = await loadAuditSessionContext(auditPath);
  assert.equal(resumed.reviewerThreadId, 'thr_resume_99');
  assert.match(JSON.stringify(resumed.context.contents), /Recent file diffs/);
});

test('createAgentSession manages background shell jobs (start, list, logs, stop) and auto-detects detached background processes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-bg-jobs-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const sse = parts => {
    const body = `data: ${JSON.stringify({ candidates: [{ content: { parts }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 10 } })}\n\n`;
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };

  let call = 0;
  const seenToolResponses = [];
  let stateChanges = 0;
  const session = createAgentSession({
    workspace: dir,
    key: 'test-key',
    onStateChange: () => { stateChanges++; },
    fetchImpl: async (_url, init) => {
      call++;
      const body = JSON.parse(init.body);
      const last = body.contents?.at(-1);
      if (last?.role === 'user' && last.parts?.some(p => p.functionResponse)) {
        seenToolResponses.push(...last.parts.map(p => p.functionResponse).filter(Boolean));
      }
      if (call === 1) {
        return sse([
          { functionCall: { id: 'b1', name: 'shell', args: { command: 'echo "bg-hello"; sleep 30', background: true } } },
        ]);
      }
      if (call === 2) {
        // Give the background job a moment to flush stdout
        await new Promise(r => setTimeout(r, 80));
        return sse([
          { functionCall: { id: 'b2', name: 'background_job', args: { action: 'list' } } },
          { functionCall: { id: 'b3', name: 'background_job', args: { action: 'logs', jobId: 'bg-1' } } },
        ]);
      }
      if (call === 3) {
        return sse([
          { functionCall: { id: 'b4', name: 'background_job', args: { action: 'stop', jobId: 'bg-1' } } },
          // Also launch a classic detached `nohup ... &` command without background:true to test auto-detection!
          { functionCall: { id: 'b5', name: 'shell', args: { command: 'nohup sleep 30 >/dev/null 2>&1 &' } } },
        ]);
      }
      return sse([{ text: 'Managed and tracked background jobs.' }]);
    },
  });
  t.after(() => {
    for (const j of session.getBackgroundJobs({ includeFinished: false })) {
      try { session.stopBackgroundJob(j.id); } catch {}
    }
    session.detachBackgroundJobs();
  });

  const res = await session.turn([{ text: 'Run background jobs' }]);
  assert.equal(res.replyText, 'Managed and tracked background jobs.');
  assert.ok(stateChanges > 0);

  const startResp = seenToolResponses.find(r => r.id === 'b1')?.response;
  assert.equal(startResp.jobId, 'bg-1');
  assert.equal(startResp.status, 'running');

  const listResp = seenToolResponses.find(r => r.id === 'b2')?.response;
  assert.equal(listResp.running, 1);

  const logsResp = seenToolResponses.find(r => r.id === 'b3')?.response;
  assert.match(logsResp.output, /bg-hello/);

  const stopResp = seenToolResponses.find(r => r.id === 'b4')?.response;
  assert.equal(stopResp.status, 'stopped');

  // Verify the detached `nohup sleep 30 &` was automatically detected and tracked!
  const allJobs = session.getBackgroundJobs();
  assert.ok(allJobs.some(j => j.status === 'running' && j.command.includes('nohup sleep 30')));
});

test('audit captures subagent traces, background exits, loopGuard, turn usage, normalized tools, exactContext assistant role, expanded redaction, and user_undo DPO context', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-train-quality-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 1. Expanded secret redaction catches AWS, HF, Slack, Stripe, and PEM keys
  const sanitized = sanitizeValue({
    aws: 'AKIAIOSFODNN7EXAMPLE',
    hf: 'hf_abcdefghijklmnopqrstuvwxyz123456',
    slack: 'xoxb-1234567890-abcdefghijk',
    stripe: 'rk_live_1234567890abcdef1234',
    pem: '-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEAtest\n-----END RSA PRIVATE KEY-----',
  });
  assert.equal(sanitized.aws, '[redacted]');
  assert.equal(sanitized.hf, '[redacted]');
  assert.equal(sanitized.slack, '[redacted]');
  assert.equal(sanitized.stripe, '[redacted]');
  assert.equal(sanitized.pem, '[redacted-private-key]');

  // 2. End-to-end session recording: delegate_explore subagent.trace, background.exit, loop_guard, turn.end usage
  await writeFile(join(dir, 'app.js'), 'export const v = 1;\n', 'utf8');
  const auditPath = join(dir, 'session.jsonl');
  const audit = createAuditLogger({ filePath: auditPath, sessionId: 'train-q-1' });
  audit.record('session.start', {
    provider: 'gemini',
    model: 'gemini-4-neon',
    systemInstruction: 'sys',
    resumedFrom: { sessionId: 'prev-1', turnsRestored: 2 },
    tools: [{ name: 'shell', description: 'Run shell', parameters: { type: 'OBJECT', properties: { command: { type: 'STRING' } }, required: ['command'] } }],
  });

  const sse = (parts, usage = { promptTokenCount: 100, candidatesTokenCount: 25, thoughtsTokenCount: 10 }) =>
    new Response(`data: ${JSON.stringify({ candidates: [{ content: { parts }, finishReason: 'STOP' }], usageMetadata: usage })}\n\n`, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });

  let call = 0;
  const session = createAgentSession({
    workspace: dir,
    key: 'test-key',
    audit,
    fetchImpl: async (_url, init) => {
      call++;
      const body = JSON.parse(init.body);
      const sysText = body.systemInstruction?.parts?.[0]?.text || '';
      if (sysText.includes('read-only codebase researcher')) {
        if (!body.contents.some(m => m.parts?.some(p => p.functionResponse))) {
          return sse([{ functionCall: { id: 'sub1', name: 'read_file', args: { path: 'app.js' } } }]);
        }
        return sse([{ text: 'app.js exports v = 1.' }]);
      }
      if (call === 1) {
        return sse([
          { functionCall: { id: 'c1', name: 'delegate_explore', args: { question: 'What does app.js export?' } } },
          { functionCall: { id: 'c2', name: 'shell', args: { command: 'echo bg-ok', background: true } } },
        ]);
      }
      if (call === 4) {
        return sse([{ functionCall: { id: 'c3', name: 'edit_file', args: { path: 'app.js', oldText: 'MISSING', newText: 'X' } } }]);
      }
      if (call === 5) {
        return sse([{ functionCall: { id: 'c4', name: 'edit_file', args: { path: 'app.js', oldText: 'MISSING', newText: 'X' } } }]);
      }
      return sse([{ text: 'Finished audit check.' }]);
    },
  });

  await session.turn([{ text: 'Explore and run background job' }]);
  // Wait briefly for `echo bg-ok` background job to exit and emit background.exit
  await new Promise(r => setTimeout(r, 120));
  session.detachBackgroundJobs();
  await audit.close({ exitReason: 'normal', usage: session.getUsage() });

  const events = parseAuditJsonl(await readFile(auditPath, 'utf8'));
  const subTrace = events.find(e => e.type === 'subagent.trace');
  assert.ok(subTrace, 'expected subagent.trace event from delegate_explore');
  assert.ok(subTrace.data.messages.length >= 4);
  assert.ok(events.some(e => e.type === 'background.exit' && e.data.status === 'exited'));
  assert.ok(events.some(e => e.type === 'tool.loop_guard'));
  const turnEnd = events.find(e => e.type === 'turn.end');
  assert.ok(turnEnd.data.usage.inputTokens >= 100);

  // 3. Trajectory export checks
  const [traj] = buildTrajectories(events);
  assert.equal(traj.provider, 'gemini');
  assert.deepEqual(traj.resumedFrom, { sessionId: 'prev-1', turnsRestored: 2 });
  // Normalized OpenAI JSON Schema tools (lowercase types)
  assert.equal(traj.tools[0].type, 'function');
  assert.equal(traj.tools[0].function.parameters.type, 'object');
  assert.equal(traj.tools[0].function.parameters.properties.command.type, 'string');
  // Background shell launch preserved exact payload & counted as shellSuccess (not failure)
  assert.equal(traj.stats.backgroundShellCalls, 1);
  assert.equal(traj.stats.shellSuccesses, 1);
  assert.equal(traj.stats.shellFailures, 0);
  const bgToolMsg = traj.messages.find(m => m.role === 'tool' && m.name === 'shell');
  assert.equal(JSON.parse(bgToolMsg.content).background, true);
  assert.equal(JSON.parse(bgToolMsg.content).jobId, 'bg-1');
  // loopGuard merged directly into tool message content
  const guardedToolMsg = traj.messages.filter(m => m.role === 'tool' && m.name === 'edit_file').at(-1);
  assert.match(JSON.parse(guardedToolMsg.content).loopGuard, /tried this exact edit_file call 2 times/i);
  assert.equal(traj.signals.hadLoopGuard, true);
  assert.equal(traj.subagentTraces.length, 1);
  assert.ok(traj.backgroundEvents.length >= 1);
  assert.ok(traj.usage.inputTokens >= 300);

  // 4. exactContext emits role: 'assistant' (not 'model'), and truncation disqualifies gold tier
  const synthetic = [
    { type: 'session.start', sessionId: 's2', data: { model: 'm', systemInstruction: 'sys', tools: [] } },
    { type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Old turn' }] } },
    { type: 'model.response', turnId: 1, round: 1, data: { text: 'Old reply', toolCalls: [] } },
    { type: 'turn.end', turnId: 1, data: { status: 'completed' } },
    { type: 'context.compressed', data: { mode: 'manual', summary: 'Earlier summary' } },
    { type: 'turn.start', turnId: 2, data: { parts: [{ text: 'New turn' }] } },
    { type: 'model.response', turnId: 2, round: 1, data: { text: 'Cut off...', truncated: true, finishReason: 'MAX_TOKENS', toolCalls: [] } },
    { type: 'turn.end', turnId: 2, data: { status: 'completed' } },
    { type: 'turn.undo', turnId: 2, data: { undoneTurnId: 1, files: [{ path: 'a.js', action: 'restored' }] } },
    { type: 'turn.start', turnId: 3, data: { parts: [{ text: 'Try again cleanly' }] } },
    { type: 'model.response', turnId: 3, round: 1, data: { text: 'Clean reply', toolCalls: [] } },
    { type: 'turn.end', turnId: 3, data: { status: 'completed' } },
  ];
  const [exactTraj] = buildTrajectories(synthetic, { contextMode: 'exact' });
  assert.equal(exactTraj.messages[2].role, 'assistant');
  assert.equal(exactTraj.signals.hadTruncation, true);
  assert.notEqual(exactTraj.signals.tier, 'gold');

  // 5. buildPreferencePairs emits user_undo pairs with full contextMessages
  const prefs = buildPreferencePairs(synthetic);
  const undoPair = prefs.find(p => p.source === 'user_undo');
  assert.ok(undoPair, 'expected user_undo preference pair');
  assert.ok(Array.isArray(undoPair.contextMessages) && undoPair.contextMessages.length >= 2);
  assert.equal(undoPair.rejected.turnId, 1);
  assert.equal(undoPair.chosen.turnId, 3);
  // Assistant tool_calls in preference contextMessages must have normalized non-null IDs matching tool messages
  const prefAssistantWithCalls = undoPair.chosen.rounds.flatMap(r => r.toolCalls || []);
  for (const tc of prefAssistantWithCalls) assert.ok(tc.id && tc.type === 'function');
});

test('listAuditSessions, ID-prefix resolution, excludeFile, and mid-session session.resumeSession work end-to-end', async t => {
  const root = await mkdtemp(join(tmpdir(), 'neon-resume-list-'));
  const auditDir = join(root, 'audit');
  const wsA = join(root, 'ws-a');
  const wsB = join(root, 'ws-b');
  await mkdir(auditDir, { recursive: true });
  await mkdir(wsA, { recursive: true });
  await mkdir(wsB, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const logA1 = join(auditDir, '2026-04-01_10-00-00Z_aaaa1111.jsonl');
  const a1 = createAuditLogger({ filePath: logA1, sessionId: 'aaaa1111-0000-0000-0000-000000000001' });
  a1.record('session.start', { model: 'gemini-4-neon', provider: 'gemini', environment: { workspace: wsA } });
  a1.record('turn.start', { parts: [{ text: 'Fix auth redirect bug' }] }, { turnId: 1 });
  a1.record('model.response', { text: 'Fixed the auth redirect.', toolCalls: [] }, { turnId: 1, round: 1 });
  a1.record('turn.end', { status: 'completed', finalReply: 'Fixed the auth redirect.' }, { turnId: 1 });
  a1.record('plan.updated', { steps: [{ step: 'Verify redirect', status: 'in_progress' }] }, { turnId: 1 });
  a1.record('review.result', { reviewId: 1, turnIds: [1], backend: 'codex', threadId: 'thr_a1_codex', verdict: 'lgtm', text: 'VERDICT: LGTM' });
  await a1.close();

  const logB1 = join(auditDir, '2026-04-02_10-00-00Z_bbbb2222.jsonl');
  const b1 = createAuditLogger({ filePath: logB1, sessionId: 'bbbb2222-0000-0000-0000-000000000002' });
  b1.record('session.start', { model: 'claude-sonnet-4', provider: 'openrouter', environment: { workspace: wsB } });
  b1.record('turn.start', { parts: [{ text: 'Add billing webhook' }] }, { turnId: 1 });
  b1.record('model.response', { text: 'Added billing webhook.', toolCalls: [] }, { turnId: 1, round: 1 });
  b1.record('turn.end', { status: 'completed', finalReply: 'Added billing webhook.' }, { turnId: 1 });
  await b1.close();

  const logEmpty = join(auditDir, '2026-04-03_10-00-00Z_cccc3333.jsonl');
  const c1 = createAuditLogger({ filePath: logEmpty, sessionId: 'cccc3333-0000-0000-0000-000000000003' });
  c1.record('session.start', { model: 'gemini-4-neon', provider: 'gemini', environment: { workspace: wsA } });
  await c1.close();

  const logCurrent = join(auditDir, '2026-04-04_10-00-00Z_dddd4444.jsonl');
  const currentAudit = createAuditLogger({ filePath: logCurrent, sessionId: 'dddd4444-0000-0000-0000-000000000004' });
  currentAudit.record('session.start', { model: 'gemini-4-neon', provider: 'gemini', environment: { workspace: wsA } });
  currentAudit.record('turn.start', { parts: [{ text: 'Unrelated draft prompt' }] }, { turnId: 1 });
  currentAudit.record('model.response', { text: 'Draft reply.', toolCalls: [] }, { turnId: 1, round: 1 });
  currentAudit.record('turn.end', { status: 'completed', finalReply: 'Draft reply.' }, { turnId: 1 });
  await currentAudit.flush();

  // 1. listAuditSessions filters by workspace, excludes current active file, and skips empty sessions
  const wsSessions = await listAuditSessions({ auditDirs: [auditDir], workspace: wsA, excludeFile: logCurrent });
  assert.equal(wsSessions.length, 1);
  assert.equal(wsSessions[0].shortId, 'aaaa1111');
  assert.equal(wsSessions[0].turns, 1);
  assert.equal(wsSessions[0].lastPrompt, 'Fix auth redirect bug');

  const allSessions = await listAuditSessions({ auditDirs: [auditDir], workspace: null, excludeFile: logCurrent });
  assert.equal(allSessions.length, 2);
  assert.equal(allSessions[0].shortId, 'bbbb2222');
  assert.equal(allSessions[1].shortId, 'aaaa1111');

  // 2. loadAuditSessionContext resolves 'latest' skipping current & empty, and resolves by session ID prefix
  const latestA = await loadAuditSessionContext('latest', { auditDirs: [auditDir], workspace: wsA, excludeFile: logCurrent });
  assert.equal(latestA.sessionId, 'aaaa1111-0000-0000-0000-000000000001');
  assert.equal(latestA.reviewerThreadId, 'thr_a1_codex');
  assert.equal(latestA.plan.length, 1);

  const byPrefix = await loadAuditSessionContext('bbbb22', { auditDirs: [auditDir], workspace: wsA, excludeFile: logCurrent });
  assert.equal(byPrefix.sessionId, 'bbbb2222-0000-0000-0000-000000000002');
  assert.equal(byPrefix.lastPrompt, 'Add billing webhook');

  await assert.rejects(
    () => loadAuditSessionContext('zzzz9999', { auditDirs: [auditDir], workspace: wsA, excludeFile: logCurrent }),
    /No audit session matching/i,
  );

  // 3. Mid-session session.resumeSession replaces context, restores plan, records session.resumed,
  //    starts a clean trajectory segment, and chains parent context on subsequent resume!
  const session = createAgentSession({
    key: 'test-key',
    workspace: wsA,
    audit: currentAudit,
    fetchImpl: async () => new Response('', { status: 500 }),
  });
  session.resumeSession(latestA);
  assert.equal(session.getPlan().length, 1);
  assert.equal(session.getPlan()[0].step, 'Verify redirect');
  assert.ok(session.getContext().contents.length >= 2);

  currentAudit.record('turn.start', { parts: [{ text: 'Continue with redirect test' }] }, { turnId: 2 });
  currentAudit.record('model.response', { text: 'Added redirect test.', toolCalls: [] }, { turnId: 2, round: 1 });
  currentAudit.record('turn.end', { status: 'completed', finalReply: 'Added redirect test.' }, { turnId: 2 });
  await currentAudit.close();

  const events = parseAuditJsonl(await readFile(logCurrent, 'utf8'));
  assert.ok(events.some(e => e.type === 'session.resumed' && e.data.resumedFrom?.sessionId === 'aaaa1111-0000-0000-0000-000000000001'));

  const trajectories = buildTrajectories(events);
  assert.equal(trajectories.length, 2);
  assert.equal(trajectories[0].resumedFrom, null);
  assert.equal(trajectories[1].resumedFrom?.sessionId, 'aaaa1111-0000-0000-0000-000000000001');

  const chained = await loadAuditSessionContext(logCurrent);
  assert.equal(chained.turnsRestored, 2);
  assert.equal(chained.lastPrompt, 'Continue with redirect test');
  assert.equal(chained.reviewerThreadId, 'thr_a1_codex');
  assert.match(JSON.stringify(chained.context.contents), /Fix auth redirect bug/);
  assert.doesNotMatch(JSON.stringify(chained.context.contents), /Unrelated draft prompt/);

  // 4. formatRelativeTime produces readable labels
  const now = Date.parse('2026-04-05T12:00:00Z');
  assert.equal(formatRelativeTime(now - 10_000, now), 'just now');
  assert.equal(formatRelativeTime(now - 5 * 60_000, now), '5m ago');
  assert.equal(formatRelativeTime(now - 3 * 3600_000, now), '3h ago');
  assert.equal(formatRelativeTime(now - 4 * 86400_000, now), '4d ago');
});

test('completed plans clear automatically at the start of the next turn and are not restored as active on resume', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-plan-clear-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const auditPath = join(dir, 'plan.jsonl');
  const audit = createAuditLogger({ filePath: auditPath, sessionId: 'plan-clear-1' });
  const sse = parts => new Response(
    `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP' }] })}\n\n`,
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  );
  let call = 0;
  const session = createAgentSession({
    key: 'test-key',
    workspace: dir,
    audit,
    fetchImpl: async () => {
      call++;
      if (call === 1) {
        return sse([{ functionCall: { id: 'p1', name: 'update_plan', args: { steps: [{ step: 'Task A', status: 'done' }] } } }]);
      }
      return sse([{ text: `reply ${call}` }]);
    },
  });

  // Turn 1 marks the plan 100% done; plan remains visible through the end of turn 1
  await session.turn([{ text: 'Finish task A' }]);
  assert.equal(session.getPlan().length, 1);

  // Resume should not re-inject a 100%-done plan as an active checklist
  await audit.flush();
  const resumedDone = await loadAuditSessionContext(auditPath);
  assert.equal(resumedDone.plan.length, 0);

  // Starting an unrelated Turn 2 clears the completed plan automatically
  await session.turn([{ text: 'Start unrelated task B' }]);
  assert.equal(session.getPlan().length, 0);
  await audit.close();
});

test('createBackgroundProcessManager streams live output to subscribers and auto-tails redirected log files', async t => {
  const { createBackgroundProcessManager, detectRedirectedLogFile } = await import('./agent.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'neon-bg-watch-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 1. Log file path detection across common redirection patterns
  assert.equal(detectRedirectedLogFile('nohup python train.py > train.log 2>&1 &', dir), join(dir, 'train.log'));
  assert.equal(detectRedirectedLogFile('python train.py >> "logs/run 1.out" 2>&1 &', dir), join(dir, 'logs/run 1.out'));
  assert.equal(detectRedirectedLogFile('python train.py 2>&1 | tee -a progress.log &', dir), join(dir, 'progress.log'));
  assert.equal(detectRedirectedLogFile('nohup sleep 30 >/dev/null 2>&1 &', dir), null);
  assert.equal(detectRedirectedLogFile('python train.py > $LOG_FILE 2>&1 &', dir), null);

  // 2. Managed job live output streaming & SGR preservation
  const mgr = createBackgroundProcessManager();
  t.after(() => {
    for (const j of mgr.list({ includeFinished: false })) {
      try { mgr.stop(j.id); } catch {}
    }
    mgr.detachAll();
  });

  const events = [];
  const unsub = mgr.subscribeOutput(null, ev => events.push(ev));
  t.after(() => unsub());

  const job = mgr.start('printf "\\033[32mEpoch 1: 50%%\\033[0m\\r\\033[32mEpoch 1: 100%%\\033[0m\\n"', { cwd: dir });
  await new Promise(r => setTimeout(r, 150));

  const displayInfo = mgr.getDisplayOutput(job.id);
  assert.equal(displayInfo.source, 'pipe');
  assert.ok(displayInfo.output.includes('\x1b[32mEpoch 1: 100%\x1b[0m'));
  assert.ok(events.some(e => e.event === 'output' && e.job?.id === job.id));

  // Plain getLogs collapses carriage return progress bar to final state
  const logsInfo = mgr.getLogs(job.id);
  assert.equal(logsInfo.output, 'Epoch 1: 100%');

  // 3. External/redirected job auto-tails its log file live
  const logFile = join(dir, 'train.log');
  await writeFile(logFile, 'Step 1: loss=1.00\n', 'utf8');
  const ext = mgr.trackExternal({
    pid: 99999999,
    command: 'nohup python train.py > train.log 2>&1 &',
    cwd: dir,
  });
  assert.equal(ext.logFile, logFile);
  assert.equal(mgr.getLogs(ext.id).output, 'Step 1: loss=1.00');
  assert.equal(mgr.getDisplayOutput(ext.id).source, 'file');

  // Append to train.log and verify subscriber receives live file-tail notification
  const extEvents = [];
  const unsubExt = mgr.subscribeOutput(ext.id, ev => extEvents.push(ev));
  t.after(() => unsubExt());
  await writeFile(logFile, 'Step 1: loss=1.00\nStep 2: loss=0.45\n', 'utf8');
  await new Promise(r => setTimeout(r, 350));
  assert.ok(extEvents.some(e => e.event === 'output' && e.job?.id === ext.id));
  assert.ok(mgr.getDisplayOutput(ext.id).output.includes('Step 2: loss=0.45'));
});

test('graceful offline wait-and-resume handles prolonged disconnects, mid-stream drops, and instant cancellation', async t => {
  const {
    CancelledError,
    createAgentSession,
    formatOfflineDuration,
    isCancelled,
    isNetworkDisconnectError,
    isTimeoutError,
    parseOfflineWaitMs,
  } = await import('./agent.mjs');

  // 1. Helpers & error classification (including Node 22 AggregateError; TimeoutError is classified separately from offline disconnects)
  assert.equal(parseOfflineWaitMs(undefined), 30 * 60 * 1000);
  assert.equal(parseOfflineWaitMs('120'), 120_000);
  assert.equal(parseOfflineWaitMs('0'), 0);
  assert.equal(parseOfflineWaitMs('infinite'), Infinity);
  assert.equal(formatOfflineDuration(12_000), '12s');
  assert.equal(formatOfflineDuration(84_000), '1m 24s');
  assert.equal(formatOfflineDuration(3_720_000), '1h 02m');

  const dnsErr = Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }),
  });
  const aggErr = Object.assign(new TypeError('fetch failed'), {
    cause: new AggregateError([Object.assign(new Error('unreachable'), { code: 'ENETUNREACH' })], 'AggregateError'),
  });
  const timeoutErr = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
  const badUrlErr = new TypeError('Invalid URL');
  assert.equal(isNetworkDisconnectError(dnsErr), true);
  assert.equal(isNetworkDisconnectError(aggErr), true);
  assert.equal(isTimeoutError(timeoutErr), true);
  assert.equal(isNetworkDisconnectError(timeoutErr), false);
  assert.equal(isNetworkDisconnectError(badUrlErr), false);
  assert.equal(isNetworkDisconnectError(new CancelledError()), false);

  const dir = await mkdtemp(join(tmpdir(), 'neon-offline-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const makeOkResponse = text => new Response(
    `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' }] })}\n\n`,
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  );

  // 2. Prolonged disconnect (> 3 consecutive network failures) waits and resumes automatically
  let attempt = 0;
  let activeFetch = async () => {
    attempt++;
    if (attempt <= 5) throw dnsErr;
    return makeOkResponse('Back online and finished!');
  };

  const session = createAgentSession({
    key: 'test-key',
    workspace: dir,
    fetchImpl: (...args) => activeFetch(...args),
    enableBackgroundCompaction: false,
    offlineWaitMs: 5000,
    offlineInitialBackoffMs: 10,
    offlineMaxBackoffMs: 25,
  });

  const retryEvents = [];
  const reconnectEvents = [];
  let reply = '';
  await session.turn([{ text: 'Continue training check' }], undefined, {}, {
    onRetry: (msg, meta) => retryEvents.push({ msg, meta }),
    onReconnect: info => reconnectEvents.push(info),
    onStreamText: chunk => { reply += chunk; },
  });

  assert.equal(attempt, 6);
  assert.equal(reply.trim(), 'Back online and finished!');
  assert.ok(retryEvents.some(e => e.meta?.offline === true && /Offline/i.test(e.msg)));
  assert.equal(reconnectEvents.length, 1);
  assert.equal(reconnectEvents[0].attempts, 5);

  // 3. Mid-stream socket drop before reply text retries through offline window and completes
  let streamCalls = 0;
  activeFetch = async () => {
    streamCalls++;
    if (streamCalls <= 4) {
      const brokenBody = new ReadableStream({
        start(controller) {
          controller.error(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }));
        },
      });
      return new Response(brokenBody, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    return makeOkResponse('Recovered mid-stream!');
  };

  let streamReply = '';
  const streamReconnects = [];
  await session.turn([{ text: 'Run second step' }], undefined, {}, {
    onReconnect: info => streamReconnects.push(info),
    onStreamText: chunk => { streamReply += chunk; },
  });
  assert.equal(streamCalls, 5);
  assert.equal(streamReply.trim(), 'Recovered mid-stream!');
  assert.equal(streamReconnects.length, 1);

  // 4. Cancelling via AbortController aborts immediately during an offline wait
  const slowSession = createAgentSession({
    key: 'test-key',
    workspace: dir,
    fetchImpl: async () => { throw aggErr; },
    enableBackgroundCompaction: false,
    offlineWaitMs: 60_000,
    offlineInitialBackoffMs: 5_000,
    offlineMaxBackoffMs: 15_000,
  });
  const ac = new AbortController();
  const started = Date.now();
  setTimeout(() => ac.abort(new CancelledError()), 40);
  await assert.rejects(
    () => slowSession.turn([{ text: 'Cancel me while offline' }], ac.signal),
    err => isCancelled(err, ac.signal),
  );
  assert.ok(Date.now() - started < 1000, 'Expected cancellation during offline wait to abort promptly');
});

test('createBackgroundProcessManager.wait supports matchRegex, sequential waits, exit, timeout, and cancellation', async t => {
  const { CancelledError, createBackgroundProcessManager } = await import('./agent.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'neon-bg-wait-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const mgr = createBackgroundProcessManager();
  t.after(() => {
    for (const j of mgr.list({ includeFinished: false })) {
      try { mgr.stop(j.id); } catch {}
    }
    mgr.detachAll();
  });

  // 1. Wakes up on matchRegex while process is still running, then handles sequential wait & exit
  const job = mgr.start(
    'echo "Epoch 1: loss=0.90"; sleep 0.08; echo "Epoch 2: loss=0.41"; sleep 0.08; echo "Done training"',
    { cwd: dir },
  );

  const m1 = await mgr.wait(job.id, { timeoutSeconds: 5, matchRegex: 'Epoch 2: loss=' });
  assert.equal(m1.reason, 'matched');
  assert.match(m1.matchedLine, /Epoch 2: loss=0\.41/);

  // Second wait without matchRegex waits cleanly until exit
  const m2 = await mgr.wait(job.id, { timeoutSeconds: 5 });
  assert.equal(m2.reason, 'exited');
  assert.equal(m2.status, 'exited');
  assert.ok(m2.output.includes('Done training'));

  // 2. Timeout and AbortSignal cancellation on a long-running job
  const sleeper = mgr.start('sleep 10', { cwd: dir });
  const timed = await mgr.wait(sleeper.id, { timeoutSeconds: 0.08, matchRegex: 'NEVER_MATCHES' });
  assert.equal(timed.reason, 'timeout');
  assert.equal(timed.status, 'running');

  const ac = new AbortController();
  setTimeout(() => ac.abort(new CancelledError()), 40);
  await assert.rejects(
    () => mgr.wait(sleeper.id, { timeoutSeconds: 10, signal: ac.signal }),
    err => err instanceof CancelledError,
  );
  mgr.stop(sleeper.id);
});

test('listAuditSessions and loadAuditSessionContext tolerate crash-truncated JSONL lines and chain --resume parents', async t => {
  const { listAuditSessions, loadAuditSessionContext } = await import('./audit.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'neon-audit-resilient-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const ws = join(dir, 'ws');
  await mkdir(ws, { recursive: true });
  const auditDir = join(dir, 'audits');
  await mkdir(auditDir, { recursive: true });

  // 1. Corrupt/truncated file in the audit directory must not break listing or loading valid sessions
  await writeFile(join(auditDir, '2026-04-01_00-00-00Z_corrupt.jsonl'), '{"type":"session.start","data":{}\n{"broken":', 'utf8');

  // 2. Parent session with 1 turn + trailing truncated line from a simulated crash
  const parentPath = join(auditDir, '2026-04-02_00-00-00Z_parent11.jsonl');
  const parentLines = [
    JSON.stringify({ schema: 'neon.audit.v1', sessionId: 'parent11', ts: '2026-04-02T00:00:00Z', type: 'session.start', data: { environment: { workspace: ws }, model: 'gemini-4-neon' } }),
    JSON.stringify({ schema: 'neon.audit.v1', sessionId: 'parent11', ts: '2026-04-02T00:00:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Original prompt' }] } }),
    JSON.stringify({ schema: 'neon.audit.v1', sessionId: 'parent11', ts: '2026-04-02T00:00:02Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Original answer' } }),
    '{"schema":"neon.audit.v1","type":"turn.start","truncated',
  ].join('\n');
  await writeFile(parentPath, parentLines, 'utf8');

  // 3. Child session started via CLI --resume (resumedFrom recorded on session.start)
  const childPath = join(auditDir, '2026-04-03_00-00-00Z_child222.jsonl');
  const childLines = [
    JSON.stringify({
      schema: 'neon.audit.v1',
      sessionId: 'child222',
      ts: '2026-04-03T00:00:00Z',
      type: 'session.start',
      data: { environment: { workspace: ws }, model: 'gemini-4-neon', resumedFrom: { filePath: parentPath, sessionId: 'parent11' } },
    }),
    JSON.stringify({ schema: 'neon.audit.v1', sessionId: 'child222', ts: '2026-04-03T00:00:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Follow-up prompt' }] } }),
    JSON.stringify({ schema: 'neon.audit.v1', sessionId: 'child222', ts: '2026-04-03T00:00:02Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Follow-up answer' } }),
  ].join('\n') + '\n';
  await writeFile(childPath, childLines, 'utf8');

  const sessions = await listAuditSessions({ defaultDir: auditDir, workspace: ws });
  assert.equal(sessions.length, 2);

  // Loading child222 should chain-restore parent11 history too!
  const loaded = await loadAuditSessionContext('child222', { defaultDir: auditDir, workspace: ws });
  const texts = loaded.context.contents.map(m => m.parts[0].text);
  assert.deepEqual(texts, ['Original prompt', 'Original answer', 'Follow-up prompt', 'Follow-up answer']);
  assert.equal(loaded.lastReply, 'Follow-up answer');
  assert.equal(loaded.recentTurns.length, 2);
  assert.equal(loaded.recentTurns[0].userText, 'Original prompt');
  assert.equal(loaded.recentTurns[0].reply, 'Original answer');
  assert.equal(loaded.recentTurns[1].userText, 'Follow-up prompt');
  assert.equal(loaded.recentTurns[1].reply, 'Follow-up answer');
});

test('exportAuditFile refuses to overwrite input audit files via direct path, symlink, or hard link', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-export-inplace-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const rawPath = join(dir, 'session.jsonl');
  const rawContent = [
    JSON.stringify({ schema: auditSchemaVersion, sessionId: 's1', ts: '2026-04-01T00:00:00Z', type: 'session.start', data: { model: 'gemini-4-neon' } }),
    JSON.stringify({ schema: auditSchemaVersion, sessionId: 's1', ts: '2026-04-01T00:00:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'hi' }] } }),
    JSON.stringify({ schema: auditSchemaVersion, sessionId: 's1', ts: '2026-04-01T00:00:02Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'hello' } }),
  ].join('\n') + '\n';
  await writeFile(rawPath, rawContent, 'utf8');

  const symPath = join(dir, 'alias-sym.jsonl');
  await symlink(rawPath, symPath);
  const hardPath = join(dir, 'alias-hard.jsonl');
  await link(rawPath, hardPath);

  await assert.rejects(
    () => exportAuditFile(rawPath, { format: 'preference', outputPath: rawPath }),
    /Refusing to overwrite/i,
  );
  await assert.rejects(
    () => exportAuditFile(rawPath, { format: 'preference', outputPath: symPath }),
    /Refusing to overwrite/i,
  );
  await assert.rejects(
    () => exportAuditFile(rawPath, { format: 'preference', outputPath: hardPath }),
    /Refusing to overwrite/i,
  );
  await assert.rejects(
    () => exportAuditFile(dir, { format: 'trajectories', outputPath: rawPath }),
    /Refusing to overwrite/i,
  );

  // Original audit file must remain intact
  assert.equal(await readFile(rawPath, 'utf8'), rawContent);
});

test('captureWorkspaceBaseline snapshots git symlinks as links without reading out-of-workspace or protected targets', async t => {
  const outer = await mkdtemp(join(tmpdir(), 'neon-sym-outer-'));
  t.after(() => rm(outer, { recursive: true, force: true }));

  const outsideSecret = join(outer, 'outside-secret.txt');
  await writeFile(outsideSecret, 'OUTSIDE_SUPER_SECRET_PASSWORD_123\n', 'utf8');

  const repo = join(outer, 'repo');
  await mkdir(repo, { recursive: true });
  await execFileAsync('git', ['init', '-b', 'main'], { cwd: repo });
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
  await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: repo });
  await writeFile(join(repo, 'app.txt'), 'hello\n', 'utf8');
  await writeFile(join(repo, '.env'), 'API_KEY=INTERNAL_ENV_SECRET_456\n', 'utf8');
  await execFileAsync('git', ['add', 'app.txt'], { cwd: repo });
  await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repo });

  // Untracked symlinks pointing to outside file and local protected .env
  await symlink(outsideSecret, join(repo, 'escape-link.txt'));
  await symlink(join(repo, '.env'), join(repo, 'env-link.txt'));

  const baseline = await captureWorkspaceBaseline(repo);
  const serialized = JSON.stringify(baseline);
  assert.ok(!serialized.includes('OUTSIDE_SUPER_SECRET_PASSWORD_123'), 'baseline must not leak out-of-workspace symlink target');
  assert.ok(!serialized.includes('INTERNAL_ENV_SECRET_456'), 'baseline must not leak protected symlink target');
});

test('sanitizeValue redacts DB URL credentials, password assignments, and sensitive object keys/values', () => {
  const input = {
    dbUrl: 'postgres://admin:SuperPass99!@db.internal:5432/prod',
    note: 'Connect with DB_PASSWORD=MySecretValue123 and api_key="TopSecretApiKey99"',
    safeNote: 'password: null and secret: false and api_key: process.env.API_KEY',
    password: 'PlainObjectPassword123',
    'sk-ant-1234567890abcdefghijklmno': 'token-as-key',
  };
  const out = sanitizeValue(input);
  const json = JSON.stringify(out);
  assert.ok(!json.includes('SuperPass99!'));
  assert.ok(!json.includes('MySecretValue123'));
  assert.ok(!json.includes('TopSecretApiKey99'));
  assert.ok(!json.includes('PlainObjectPassword123'));
  assert.ok(!json.includes('sk-ant-1234567890abcdefghijklmno'));
  assert.ok(out.dbUrl.includes('postgres://admin:[redacted]@db.internal:5432/prod'));
  assert.equal(out.password, '[redacted]');
  assert.equal(out['[redacted]'], 'token-as-key');
  assert.equal(out.safeNote, 'password: null and secret: false and api_key: process.env.API_KEY');
});

test('buildTrajectories exact mode preserves inline compaction active turn, pruned observations, resume, undo, rollback, parallel tool ordering, and unknown null cost', () => {
  const events = [
    { schema: auditSchemaVersion, sessionId: 's_exact', ts: '2026-04-01T00:00:00Z', type: 'session.start', data: { model: 'custom-model', systemInstruction: 'SYS' } },
    // Turn 1: parallel tool results arrive out of order (callIndex 1 before callIndex 0)
    { schema: auditSchemaVersion, sessionId: 's_exact', ts: '2026-04-01T00:00:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Read two files' }] } },
    {
      schema: auditSchemaVersion,
      sessionId: 's_exact',
      ts: '2026-04-01T00:00:02Z',
      type: 'model.response',
      turnId: 1,
      round: 1,
      data: {
        text: '',
        thoughts: 'Need both files',
        usage: { promptTokenCount: 100, candidatesTokenCount: 20 },
        toolCalls: [
          { id: 'c0', name: 'read_file', args: { path: 'a.txt' } },
          { id: 'c1', name: 'read_file', args: { path: 'b.txt' } },
        ],
      },
    },
    { schema: auditSchemaVersion, sessionId: 's_exact', ts: '2026-04-01T00:00:03Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 1, data: { tool: 'read_file', callId: 'c1', status: 'ok', result: { text: 'B_CONTENT' } } },
    { schema: auditSchemaVersion, sessionId: 's_exact', ts: '2026-04-01T00:00:04Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'read_file', callId: 'c0', status: 'ok', result: { text: 'A_CONTENT' } } },
    { schema: auditSchemaVersion, sessionId: 's_exact', ts: '2026-04-01T00:00:05Z', type: 'model.response', turnId: 1, round: 2, data: { text: 'Read both.', usage: { promptTokenCount: 150, candidatesTokenCount: 10 }, toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 's_exact', ts: '2026-04-01T00:00:06Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Read both.' } },
    // Auxiliary compaction call usage
    { schema: auditSchemaVersion, sessionId: 's_exact', ts: '2026-04-01T00:00:07Z', type: 'model.auxiliary', data: { kind: 'compact', usage: { promptTokenCount: 50, candidatesTokenCount: 15 } } },
    // Turn 2: fails without preserved progress -> rolled back in exact mode
    { schema: auditSchemaVersion, sessionId: 's_exact', ts: '2026-04-01T00:00:08Z', type: 'turn.start', turnId: 2, data: { parts: [{ text: 'Will fail' }] } },
    { schema: auditSchemaVersion, sessionId: 's_exact', ts: '2026-04-01T00:00:09Z', type: 'turn.end', turnId: 2, data: { status: 'error', error: 'net err', preservedProgress: false } },
    // Turn 3: inline compaction happens AFTER turn.start, with keptMessages containing the active turn prompt!
    { schema: auditSchemaVersion, sessionId: 's_exact', ts: '2026-04-01T00:00:10Z', type: 'turn.start', turnId: 3, data: { parts: [{ text: 'Active instruction after compact' }] } },
    {
      schema: auditSchemaVersion,
      sessionId: 's_exact',
      ts: '2026-04-01T00:00:11Z',
      type: 'context.compressed',
      turnId: 3,
      data: {
        mode: 'inline',
        tokensBefore: 400000,
        tokensAfter: 1200,
        summary: 'Summary of earlier work.',
        keptCount: 1,
        keptMessages: [{ role: 'user', parts: [{ text: 'Active instruction after compact' }] }],
      },
    },
    { schema: auditSchemaVersion, sessionId: 's_exact', ts: '2026-04-01T00:00:12Z', type: 'model.response', turnId: 3, round: 1, data: { text: 'Answered active instruction!', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 's_exact', ts: '2026-04-01T00:00:13Z', type: 'turn.end', turnId: 3, data: { status: 'completed', finalReply: 'Answered active instruction!' } },
    // Undo appends contextNote in exact mode
    {
      schema: auditSchemaVersion,
      sessionId: 's_exact',
      ts: '2026-04-01T00:00:14Z',
      type: 'turn.undo',
      turnId: 3,
      data: {
        undoneTurnId: 3,
        files: [{ path: 'x.js', action: 'restored' }],
        contextNote: { user: '[User ran /undo to revert turn #3: restored x.js]', assistant: 'Understood.' },
      },
    },
  ];

  const fullTrajs = buildTrajectories(events, { contextMode: 'full' });
  assert.equal(fullTrajs.length, 1);
  // Parallel tool results sorted by callIndex [c0, c1]
  const toolMsgs = fullTrajs[0].messages.filter(m => m.role === 'tool');
  assert.deepEqual(toolMsgs.map(m => m.tool_call_id), ['c0', 'c1']);
  // Auxiliary call folded into usage, unknown cost remains null (not 0)
  assert.equal(fullTrajs[0].usage.auxiliaryCalls, 1);
  assert.equal(fullTrajs[0].usage.inputTokens, 300);
  assert.equal(fullTrajs[0].usage.costUsd, null);

  const exactTrajs = buildTrajectories(events, { contextMode: 'exact' });
  assert.equal(exactTrajs.length, 1);
  const exactContents = exactTrajs[0].messages.map(m => `${m.role}:${m.content}`);
  assert.ok(!exactContents.some(c => c.includes('Will fail')), 'rolled-back failed turn must not stay in exact messages');
  assert.ok(exactContents.includes('assistant:Summary of earlier work.'));
  assert.ok(exactContents.includes('user:Active instruction after compact'), 'active instruction must survive inline compaction');
  assert.ok(exactContents.includes('assistant:Answered active instruction!'));
  assert.ok(exactContents.includes('user:[User ran /undo to revert turn #3: restored x.js]'));
});

test('gold, verifiedOnly, onlyCompleted reject echo test, stale LGTM, incomplete turns, and multimodal turns', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-m4-filters-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // Session A: edits file then runs `echo test` (NOT a real test runner) -> must NOT verify or be gold!
  const echoTestEvents = [
    { schema: auditSchemaVersion, sessionId: 's_echo', ts: '2026-04-01T00:00:00Z', type: 'session.start', data: { model: 'm' } },
    { schema: auditSchemaVersion, sessionId: 's_echo', ts: '2026-04-01T00:00:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Edit' }] } },
    { schema: auditSchemaVersion, sessionId: 's_echo', ts: '2026-04-01T00:00:02Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'edit_file', status: 'ok', path: 'a.js' } },
    { schema: auditSchemaVersion, sessionId: 's_echo', ts: '2026-04-01T00:00:03Z', type: 'tool.result', turnId: 1, round: 2, callIndex: 0, data: { tool: 'shell', status: 'ok', exitCode: 0, command: 'echo test' } },
    { schema: auditSchemaVersion, sessionId: 's_echo', ts: '2026-04-01T00:00:04Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Done' } },
  ];
  const [echoTraj] = buildTrajectories(echoTestEvents);
  assert.equal(echoTraj.signals.verifiedAfterLastEdit, false);
  assert.notEqual(echoTraj.signals.tier, 'gold');

  // Session B: LGTM before a later edit (stale LGTM) -> must NOT qualify as gold!
  const staleLgtmEvents = [
    { schema: auditSchemaVersion, sessionId: 's_stale', ts: '2026-04-01T00:00:00Z', type: 'session.start', data: { model: 'm' } },
    { schema: auditSchemaVersion, sessionId: 's_stale', ts: '2026-04-01T00:00:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Edit 1' }] } },
    { schema: auditSchemaVersion, sessionId: 's_stale', ts: '2026-04-01T00:00:02Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'edit_file', status: 'ok', path: 'a.js' } },
    { schema: auditSchemaVersion, sessionId: 's_stale', ts: '2026-04-01T00:00:03Z', type: 'turn.end', turnId: 1, data: { status: 'completed' } },
    { schema: auditSchemaVersion, sessionId: 's_stale', ts: '2026-04-01T00:00:04Z', type: 'review.result', data: { verdict: 'lgtm', turnIds: [1] } },
    { schema: auditSchemaVersion, sessionId: 's_stale', ts: '2026-04-01T00:00:05Z', type: 'turn.start', turnId: 2, data: { parts: [{ text: 'Edit 2 unverified' }] } },
    { schema: auditSchemaVersion, sessionId: 's_stale', ts: '2026-04-01T00:00:06Z', type: 'tool.result', turnId: 2, round: 1, callIndex: 0, data: { tool: 'edit_file', status: 'ok', path: 'a.js' } },
    { schema: auditSchemaVersion, sessionId: 's_stale', ts: '2026-04-01T00:00:07Z', type: 'turn.end', turnId: 2, data: { status: 'completed' } },
  ];
  const [staleTraj] = buildTrajectories(staleLgtmEvents);
  assert.equal(staleTraj.signals.lgtmAfterLastEdit, false);
  assert.notEqual(staleTraj.signals.tier, 'gold');

  // Session C: turn 1 completes, turn 2 crashes before turn.end (incomplete) -> must fail onlyCompleted and NOT be gold!
  const incompleteFile = join(dir, 'incomplete.jsonl');
  const incompleteEvents = [
    { schema: auditSchemaVersion, sessionId: 's_inc', ts: '2026-04-01T00:00:00Z', type: 'session.start', data: { model: 'm' } },
    { schema: auditSchemaVersion, sessionId: 's_inc', ts: '2026-04-01T00:00:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Done turn' }] } },
    { schema: auditSchemaVersion, sessionId: 's_inc', ts: '2026-04-01T00:00:02Z', type: 'turn.end', turnId: 1, data: { status: 'completed' } },
    { schema: auditSchemaVersion, sessionId: 's_inc', ts: '2026-04-01T00:00:03Z', type: 'turn.start', turnId: 2, data: { parts: [{ text: 'Crashed turn' }] } },
  ];
  await writeFile(incompleteFile, incompleteEvents.map(e => JSON.stringify(e)).join('\n') + '\n', 'utf8');
  const exported = await exportAuditFile(incompleteFile, { format: 'trajectories', onlyCompleted: true });
  assert.equal(exported.count, 0, 'segment with an incomplete turn must not pass onlyCompleted');

  // Session D: voice/multimodal turn sets textOnlyComplete: false and is excluded from gold
  const mmEvents = [
    { schema: auditSchemaVersion, sessionId: 's_mm', ts: '2026-04-01T00:00:00Z', type: 'session.start', data: { model: 'm' } },
    { schema: auditSchemaVersion, sessionId: 's_mm', ts: '2026-04-01T00:00:01Z', type: 'turn.start', turnId: 1, data: { hasMultimodalInput: true, parts: [{ text: 'Use my spoken message' }, { inlineData: { mimeType: 'audio/ogg', omitted: true, bytes: 1200 } }] } },
    { schema: auditSchemaVersion, sessionId: 's_mm', ts: '2026-04-01T00:00:02Z', type: 'turn.end', turnId: 1, data: { status: 'completed', hasMultimodalInput: true } },
    { schema: auditSchemaVersion, sessionId: 's_mm', ts: '2026-04-01T00:00:03Z', type: 'turn.annotation', turnId: 1, data: { label: 'good' } },
  ];
  const [mmTraj] = buildTrajectories(mmEvents);
  assert.equal(mmTraj.signals.hasMultimodalInput, true);
  assert.equal(mmTraj.signals.textOnlyComplete, false);
  assert.notEqual(mmTraj.signals.tier, 'gold');
});

test('multi-session partitioning, preference pair call IDs/decisions, shell/edit steers & bg success, and tolerant directory batch export', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-m4-multi-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // Two distinct sessions concatenated in one log: turnId 1 in s1 must NOT collide with turnId 1 in s2
  const multiEvents = [
    { schema: auditSchemaVersion, sessionId: 's1', ts: '2026-04-01T00:00:00Z', type: 'session.start', data: { model: 'm1' } },
    { schema: auditSchemaVersion, sessionId: 's1', ts: '2026-04-01T00:00:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Run server' }] } },
    { schema: auditSchemaVersion, sessionId: 's1', ts: '2026-04-01T00:00:02Z', type: 'turn.steer', turnId: 1, round: 1, data: { notes: ['Use port 9090'] } },
    { schema: auditSchemaVersion, sessionId: 's1', ts: '2026-04-01T00:00:03Z', type: 'model.response', turnId: 1, round: 1, data: { text: '', toolCalls: [{ id: null, name: 'shell', args: { command: 'rm -rf build' } }] } },
    { schema: auditSchemaVersion, sessionId: 's1', ts: '2026-04-01T00:00:04Z', type: 'tool.approval', turnId: 1, round: 1, callIndex: 0, data: { tool: 'shell', command: 'rm -rf build', decision: 'declined' } },
    { schema: auditSchemaVersion, sessionId: 's1', ts: '2026-04-01T00:00:05Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'shell', command: 'rm -rf build', status: 'declined' } },
    // Round 2: auto_approved edit must NOT pair with declined shell command!
    { schema: auditSchemaVersion, sessionId: 's1', ts: '2026-04-01T00:00:06Z', type: 'tool.approval', turnId: 1, round: 2, callIndex: 0, data: { tool: 'edit_file', path: 'x.js', decision: 'auto_approved' } },
    { schema: auditSchemaVersion, sessionId: 's1', ts: '2026-04-01T00:00:07Z', type: 'tool.result', turnId: 1, round: 2, callIndex: 0, data: { tool: 'shell', command: 'node server.js', background: true, status: 'ok', exitCode: null } },
    { schema: auditSchemaVersion, sessionId: 's1', ts: '2026-04-01T00:00:08Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Started' } },
    { schema: auditSchemaVersion, sessionId: 's1', ts: '2026-04-01T00:00:09Z', type: 'turn.undo', turnId: 1, data: { undoneTurnId: 1, files: [] } },

    // Session 2 starts with turnId 1 — must NOT be paired with s1's turn.undo or s1's annotations!
    { schema: auditSchemaVersion, sessionId: 's2', ts: '2026-04-01T01:00:00Z', type: 'session.start', data: { model: 'm2' } },
    { schema: auditSchemaVersion, sessionId: 's2', ts: '2026-04-01T01:00:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Fresh session task' }] } },
    { schema: auditSchemaVersion, sessionId: 's2', ts: '2026-04-01T01:00:02Z', type: 'model.response', turnId: 1, round: 1, data: { text: 'Fresh answer', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 's2', ts: '2026-04-01T01:00:03Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Fresh answer' } },
  ];

  const trajs = buildTrajectories(multiEvents);
  assert.equal(trajs.length, 2);
  assert.deepEqual(trajs.map(tr => tr.sessionId), ['s1', 's2']);

  // Preference pairs: s1's undo must NOT pair with s2's turn 1, and auto_approved edit must NOT pair with declined shell
  const pairs = buildPreferencePairs(multiEvents);
  assert.equal(pairs.filter(p => p.source === 'user_undo').length, 0);
  assert.equal(pairs.filter(p => p.source === 'declined_approval').length, 0);

  // Shell steps: includes steer in userGoal, and uncompleted background launch separates launchSucceeded from completion
  const shellSteps = buildShellSteps(multiEvents);
  const bgStep = shellSteps.find(s => s.command === 'node server.js');
  assert.ok(bgStep);
  assert.equal(bgStep.background, true);
  assert.equal(bgStep.launchSucceeded, true);
  assert.equal(bgStep.executionStatus, 'running');
  assert.equal(bgStep.succeeded, false);
  assert.ok(bgStep.userGoal.includes('Use port 9090'));

  // Directory export tolerates a crash-truncated torn line in one file without aborting the batch
  const goodFile = join(dir, 'good.jsonl');
  const tornFile = join(dir, 'torn.jsonl');
  await writeFile(goodFile, multiEvents.filter(e => e.sessionId === 's2').map(e => JSON.stringify(e)).join('\n') + '\n', 'utf8');
  await writeFile(tornFile, multiEvents.filter(e => e.sessionId === 's1').map(e => JSON.stringify(e)).join('\n') + '\n{"truncated_json":', 'utf8');
  const dirExport = await exportAuditFile(dir, { format: 'trajectories' });
  assert.equal(dirExport.count, 2);
  assert.equal(dirExport.summary.tornLines, 1);
});

test('Milestone 5 audit hardening: redaction, masked verifiers, stale async LGTM, pruning occurrence index, reset isolation, and multi-session resume', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-audit-m5-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 1. Quoted JSON credentials & passwords with spaces + linear-time punctuation stress
  const jsonText = '{"password":"example-secret","nested":{"auth_token":"tok 123 456"}} DB_PASSWORD="abc def ghi"';
  const cleanedText = sanitizeValue(jsonText);
  assert.equal(cleanedText.includes('example-secret'), false);
  assert.equal(cleanedText.includes('tok 123 456'), false);
  assert.equal(cleanedText.includes('abc def ghi'), false);
  const startPunct = performance.now();
  sanitizeValue('a.b_c-'.repeat(4000) + 'password');
  assert.ok(performance.now() - startPunct < 500, 'sanitizeValue exhibited slow backtracking');

  // 2. Masked verification (`npm test || true`), stale async LGTM (turn 1 LGTM arriving after turn 2 edit), and truncated audit observation
  const maskedEvents = [
    { schema: auditSchemaVersion, sessionId: 'm1', ts: '2026-04-02T00:00:00Z', type: 'session.start', data: { model: 'm' } },
    { schema: auditSchemaVersion, sessionId: 'm1', ts: '2026-04-02T00:00:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Edit 1' }] } },
    { schema: auditSchemaVersion, sessionId: 'm1', ts: '2026-04-02T00:00:02Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'edit_file', path: 'a.js', status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 'm1', ts: '2026-04-02T00:00:03Z', type: 'tool.result', turnId: 1, round: 2, callIndex: 0, data: { tool: 'shell', command: 'npm test || true', status: 'ok', exitCode: 0 } },
    { schema: auditSchemaVersion, sessionId: 'm1', ts: '2026-04-02T00:00:04Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'done 1' } },
    { schema: auditSchemaVersion, sessionId: 'm1', ts: '2026-04-02T00:00:05Z', type: 'turn.start', turnId: 2, data: { parts: [{ text: 'Edit 2' }] } },
    { schema: auditSchemaVersion, sessionId: 'm1', ts: '2026-04-02T00:00:06Z', type: 'tool.result', turnId: 2, round: 1, callIndex: 0, data: { tool: 'edit_file', path: 'b.js', status: 'ok' } },
    // Async review covering ONLY turnId 1 arrives AFTER turn 2's edit!
    { schema: auditSchemaVersion, sessionId: 'm1', ts: '2026-04-02T00:00:07Z', type: 'review.result', data: { verdict: 'lgtm', turnIds: [1] } },
    { schema: auditSchemaVersion, sessionId: 'm1', ts: '2026-04-02T00:00:08Z', type: 'turn.end', turnId: 2, data: { status: 'completed', finalReply: 'done 2' } },
  ];
  const [mTraj] = buildTrajectories(maskedEvents);
  assert.equal(mTraj.signals.verifiedAfterLastEdit, false, 'npm test || true must not count as verified');
  assert.equal(mTraj.signals.lgtmAfterLastEdit, false, 'stale async LGTM covering turn 1 must not approve turn 2 edit');
  assert.notEqual(mTraj.signals.tier, 'gold');

  // 3. Truncated observation disqualifies gold & textOnlyComplete
  const truncEvents = [
    { schema: auditSchemaVersion, sessionId: 't1', ts: '2026-04-02T00:00:00Z', type: 'session.start', data: { model: 'm' } },
    { schema: auditSchemaVersion, sessionId: 't1', ts: '2026-04-02T00:00:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Read & fix' }] } },
    { schema: auditSchemaVersion, sessionId: 't1', ts: '2026-04-02T00:00:02Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'read_file', path: 'big.txt', status: 'ok', result: { text: '...', auditTruncated: true } } },
    { schema: auditSchemaVersion, sessionId: 't1', ts: '2026-04-02T00:00:03Z', type: 'tool.result', turnId: 1, round: 2, callIndex: 0, data: { tool: 'edit_file', path: 'big.txt', status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 't1', ts: '2026-04-02T00:00:04Z', type: 'tool.result', turnId: 1, round: 3, callIndex: 0, data: { tool: 'shell', command: 'npm test', status: 'ok', exitCode: 0 } },
    { schema: auditSchemaVersion, sessionId: 't1', ts: '2026-04-02T00:00:05Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'fixed' } },
  ];
  const [tTraj] = buildTrajectories(truncEvents);
  assert.equal(tTraj.signals.hasTruncatedAuditObservation, true);
  assert.equal(tTraj.signals.textOnlyComplete, false);
  assert.notEqual(tTraj.signals.tier, 'gold');

  // 4. Exact-context pruning modifies the SECOND duplicate ID-less read_file via toolOccurrenceIndex (not the first!)
  const pruneEvents = [
    { schema: auditSchemaVersion, sessionId: 'p1', ts: '2026-04-02T00:00:00Z', type: 'session.start', data: { model: 'm' } },
    { schema: auditSchemaVersion, sessionId: 'p1', ts: '2026-04-02T00:00:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Read two files' }] } },
    { schema: auditSchemaVersion, sessionId: 'p1', ts: '2026-04-02T00:00:02Z', type: 'model.response', turnId: 1, round: 1, data: { text: '', toolCalls: [{ id: null, name: 'read_file', args: { path: 'first.txt' } }] } },
    { schema: auditSchemaVersion, sessionId: 'p1', ts: '2026-04-02T00:00:03Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'read_file', status: 'ok', result: { text: 'FIRST_CONTENT' } } },
    { schema: auditSchemaVersion, sessionId: 'p1', ts: '2026-04-02T00:00:04Z', type: 'model.response', turnId: 1, round: 2, data: { text: '', toolCalls: [{ id: null, name: 'read_file', args: { path: 'second.txt' } }] } },
    { schema: auditSchemaVersion, sessionId: 'p1', ts: '2026-04-02T00:00:05Z', type: 'tool.result', turnId: 1, round: 2, callIndex: 0, data: { tool: 'read_file', status: 'ok', result: { text: 'SECOND_CONTENT' } } },
    { schema: auditSchemaVersion, sessionId: 'p1', ts: '2026-04-02T00:00:06Z', type: 'context.pruned', data: { mode: 'tool_outputs', prunedCount: 1, bytesSaved: 100, prunedItems: [{ tool: 'read_file', toolCallId: null, toolOccurrenceIndex: 1, response: { pruned: true, note: 'pruned second' } }] } },
    { schema: auditSchemaVersion, sessionId: 'p1', ts: '2026-04-02T00:00:07Z', type: 'model.response', turnId: 1, round: 3, data: { text: 'Done', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 'p1', ts: '2026-04-02T00:00:08Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Done' } },
  ];
  const [pTraj] = buildTrajectories(pruneEvents, { contextMode: 'exact' });
  const toolMsgs = pTraj.messages.filter(m => m.role === 'tool');
  assert.ok(toolMsgs[0].content.includes('FIRST_CONTENT'), 'first read_file must stay intact');
  assert.ok(toolMsgs[1].content.includes('pruned second'), 'second read_file should be replaced via toolOccurrenceIndex');

  // 5. Preference pairs must NOT cross session.reset boundaries
  const resetPrefEvents = [
    { schema: auditSchemaVersion, sessionId: 'rp1', ts: '2026-04-02T00:00:00Z', type: 'session.start', data: { model: 'm' } },
    { schema: auditSchemaVersion, sessionId: 'rp1', ts: '2026-04-02T00:00:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Task A' }] } },
    { schema: auditSchemaVersion, sessionId: 'rp1', ts: '2026-04-02T00:00:02Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'A done' } },
    { schema: auditSchemaVersion, sessionId: 'rp1', ts: '2026-04-02T00:00:03Z', type: 'turn.undo', turnId: 1, data: { undoneTurnId: 1, files: [] } },
    { schema: auditSchemaVersion, sessionId: 'rp1', ts: '2026-04-02T00:00:04Z', type: 'session.reset', data: {} },
    { schema: auditSchemaVersion, sessionId: 'rp1', ts: '2026-04-02T00:00:05Z', type: 'turn.start', turnId: 2, data: { parts: [{ text: 'Unrelated Task B' }] } },
    { schema: auditSchemaVersion, sessionId: 'rp1', ts: '2026-04-02T00:00:06Z', type: 'turn.end', turnId: 2, data: { status: 'completed', finalReply: 'B done' } },
  ];
  const resetPairs = buildPreferencePairs(resetPrefEvents);
  assert.equal(resetPairs.length, 0, 'undo before session.reset must not pair with turn after reset');

  // 6. Multi-session JSONL file: listAuditSessions lists BOTH sessions, and loadAuditSessionContext loads the requested one & sanitizes keptMessages
  const multiFile = join(dir, 'multi.jsonl');
  const multiSessionFileEvents = [
    { schema: auditSchemaVersion, sessionId: '1111aaaa-0000-0000-0000-000000000001', ts: '2026-04-02T00:00:00Z', type: 'session.start', data: { model: 'm1', environment: { workspace: dir } } },
    { schema: auditSchemaVersion, sessionId: '1111aaaa-0000-0000-0000-000000000001', ts: '2026-04-02T00:00:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'First session prompt' }] } },
    {
      schema: auditSchemaVersion,
      sessionId: '1111aaaa-0000-0000-0000-000000000001',
      ts: '2026-04-02T00:00:02Z',
      type: 'context.compressed',
      data: {
        summary: 'Summary of session 1',
        keptMessages: [
          { role: 'user', parts: [{ text: 'Check image' }, { inlineData: { mimeType: 'image/png', omitted: true, bytes: 999 } }] },
          { role: 'model', parts: [{ functionCall: { name: 'read_file', args: { path: 'a.txt' } }, thoughtSignature: { omitted: true, sha256: 'abc' } }] },
        ],
      },
    },
    { schema: auditSchemaVersion, sessionId: '1111aaaa-0000-0000-0000-000000000001', ts: '2026-04-02T00:00:03Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'First reply' } },
    { schema: auditSchemaVersion, sessionId: '2222bbbb-0000-0000-0000-000000000002', ts: '2026-04-02T01:00:00Z', type: 'session.start', data: { model: 'm2', environment: { workspace: dir } } },
    { schema: auditSchemaVersion, sessionId: '2222bbbb-0000-0000-0000-000000000002', ts: '2026-04-02T01:00:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Second session prompt' }] } },
    { schema: auditSchemaVersion, sessionId: '2222bbbb-0000-0000-0000-000000000002', ts: '2026-04-02T01:00:02Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Second reply' } },
  ];
  await writeFile(multiFile, multiSessionFileEvents.map(e => JSON.stringify(e)).join('\n') + '\n', 'utf8');
  const listed = await listAuditSessions({ auditDirs: [dir], workspace: dir });
  assert.equal(listed.length, 2);
  assert.deepEqual(listed.map(s => s.shortId), ['2222bbbb', '1111aaaa']);

  const loadedFirst = await loadAuditSessionContext('1111aaaa', { auditDirs: [dir], workspace: dir });
  assert.equal(loadedFirst.sessionId, '1111aaaa-0000-0000-0000-000000000001');
  // Verify sanitized keptMessages contain NO omitted inlineData or digest thoughtSignature objects
  const restoredJson = JSON.stringify(loadedFirst.context.contents);
  assert.equal(restoredJson.includes('"omitted":true'), false, 'omitted placeholders must be converted to clean text');
  assert.equal(restoredJson.includes('"thoughtSignature"'), false, 'digest thoughtSignature objects must not enter live provider context');

  // 7. Re-exporting to an existing training export file inside the audit directory succeeds
  const exportOut = join(dir, 'exported.trajectories.jsonl');
  const firstExp = await exportAuditFile(dir, { format: 'trajectories', outputPath: exportOut });
  assert.equal(firstExp.count, 2);
  const secondExp = await exportAuditFile(dir, { format: 'trajectories', outputPath: exportOut });
  assert.equal(secondExp.count, 2);
});

test('Milestone 5 round-2 audit fixes: JSON token/cookie/escaped quotes, compound verifiers, empty-turnId async LGTM, exact rollback, inline media prune, skipped shell, fail-closed sessionId, and consecutive failed audit writes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-audit-m5r2-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 1. Serialized JSON token/cookie, unquoted TOKEN=, and escaped quotes inside passwords
  const sensitive = '{"token":"tok_abc12345","cookie":"sid=xyz9876","password":"my\\"quoted\\"pass"} TOKEN=unquotedsecret99';
  const redacted = sanitizeValue(sensitive);
  assert.equal(redacted.includes('tok_abc12345'), false);
  assert.equal(redacted.includes('sid=xyz9876'), false);
  assert.equal(redacted.includes('quoted'), false);
  assert.equal(redacted.includes('unquotedsecret99'), false);

  // 2. Compound verifiers (`npm test && echo ok || true`, `true || npm test`, `npm test &`) must NOT qualify as verified/gold
  for (const badCmd of ['npm test && echo ok || true', 'true || npm test', 'npm test &']) {
    const evs = [
      { schema: auditSchemaVersion, sessionId: 'v', ts: '2026-04-02T00:00:00Z', type: 'session.start', data: { model: 'm' } },
      { schema: auditSchemaVersion, sessionId: 'v', ts: '2026-04-02T00:00:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Fix' }] } },
      { schema: auditSchemaVersion, sessionId: 'v', ts: '2026-04-02T00:00:02Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'edit_file', path: 'a.js', status: 'ok' } },
      { schema: auditSchemaVersion, sessionId: 'v', ts: '2026-04-02T00:00:03Z', type: 'tool.result', turnId: 1, round: 2, callIndex: 0, data: { tool: 'shell', command: badCmd, status: 'ok', exitCode: 0 } },
      { schema: auditSchemaVersion, sessionId: 'v', ts: '2026-04-02T00:00:04Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Done' } },
    ];
    const [tr] = buildTrajectories(evs);
    assert.equal(tr.signals.verifiedAfterLastEdit, false, `${badCmd} must not qualify as verified`);
    assert.notEqual(tr.signals.tier, 'gold');
  }

  // 3. Review requested BEFORE an edit and returning LGTM with empty turnIds AFTER the edit must NOT qualify as gold
  const staleReqEvents = [
    { schema: auditSchemaVersion, sessionId: 'sr', ts: '2026-04-02T00:00:00Z', type: 'session.start', data: { model: 'm' } },
    { schema: auditSchemaVersion, sessionId: 'sr', ts: '2026-04-02T00:00:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Work' }] } },
    { schema: auditSchemaVersion, sessionId: 'sr', ts: '2026-04-02T00:00:02Z', type: 'review.request', data: { backend: 'codex' } },
    { schema: auditSchemaVersion, sessionId: 'sr', ts: '2026-04-02T00:00:03Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'edit_file', path: 'x.js', status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 'sr', ts: '2026-04-02T00:00:04Z', type: 'review.result', data: { verdict: 'lgtm', turnIds: [] } },
    { schema: auditSchemaVersion, sessionId: 'sr', ts: '2026-04-02T00:00:05Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Done' } },
  ];
  const [srTraj] = buildTrajectories(staleReqEvents);
  assert.equal(srTraj.signals.lgtmAfterLastEdit, false);
  assert.notEqual(srTraj.signals.tier, 'gold');

  // 4. Exact rollback preserves a completed tool round when round 2 fails with preservedProgress: true,
  //    inline-media pruning replaces in-place, and steer-skipped shell calls do not count as failures or wipe verification
  const rollbackEvents = [
    { schema: auditSchemaVersion, sessionId: 'rb', ts: '2026-04-02T00:00:00Z', type: 'session.start', data: { model: 'm' } },
    { schema: auditSchemaVersion, sessionId: 'rb', ts: '2026-04-02T00:00:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Inspect' }, { inlineData: { mimeType: 'image/png', omitted: true } }] } },
    { schema: auditSchemaVersion, sessionId: 'rb', ts: '2026-04-02T00:00:02Z', type: 'model.response', turnId: 1, round: 1, data: { text: '', toolCalls: [{ id: 'c1', name: 'shell', args: { command: 'npm test' } }] } },
    { schema: auditSchemaVersion, sessionId: 'rb', ts: '2026-04-02T00:00:03Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'shell', callId: 'c1', command: 'npm test', status: 'ok', exitCode: 0 } },
    { schema: auditSchemaVersion, sessionId: 'rb', ts: '2026-04-02T00:00:04Z', type: 'turn.end', turnId: 1, data: { status: 'error', error: 'network down', preservedProgress: true } },
    { schema: auditSchemaVersion, sessionId: 'rb', ts: '2026-04-02T00:00:05Z', type: 'turn.start', turnId: 2, data: { parts: [{ text: 'Continue' }] } },
    { schema: auditSchemaVersion, sessionId: 'rb', ts: '2026-04-02T00:00:06Z', type: 'context.pruned', data: { mode: 'inline', prunedCount: 1, bytesSaved: 100, prunedItems: [{ kind: 'inlineData', mediaOccurrenceIndex: 0, replacement: '[pruned media]' }] } },
    { schema: auditSchemaVersion, sessionId: 'rb', ts: '2026-04-02T00:00:07Z', type: 'model.response', turnId: 2, round: 1, data: { text: '', toolCalls: [{ id: 'c2', name: 'shell', args: { command: 'npm test' } }] } },
    { schema: auditSchemaVersion, sessionId: 'rb', ts: '2026-04-02T00:00:08Z', type: 'tool.result', turnId: 2, round: 1, callIndex: 0, data: { tool: 'shell', callId: 'c2', command: 'npm test', status: 'skipped', exitCode: null } },
    { schema: auditSchemaVersion, sessionId: 'rb', ts: '2026-04-02T00:00:09Z', type: 'model.response', turnId: 2, round: 2, data: { text: 'Finished', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 'rb', ts: '2026-04-02T00:00:10Z', type: 'turn.end', turnId: 2, data: { status: 'completed', finalReply: 'Finished' } },
  ];
  const [rbTraj] = buildTrajectories(rollbackEvents, { contextMode: 'exact' });
  assert.ok(rbTraj.messages.some(m => m.role === 'tool' && m.tool_call_id === 'c1'), 'completed tool round before error must be preserved');
  assert.ok(rbTraj.messages[0].content.includes('[pruned media]'), 'inline media must be replaced in-place');
  assert.equal(rbTraj.messages.some(m => m.prunedMedia), false, 'inline media must not append a trailing synthetic user message');
  assert.equal(rbTraj.stats.shellFailures, 0);
  assert.equal(rbTraj.signals.verifiedAfterLastEdit, true);

  // 5. Explicit sessionId fails closed when missing
  const singleFile = join(dir, 'single.jsonl');
  await writeFile(singleFile, JSON.stringify({ schema: auditSchemaVersion, sessionId: 'only-one', ts: '2026-04-02T00:00:00Z', type: 'session.start', data: { model: 'm' } }) + '\n', 'utf8');
  await assert.rejects(
    loadAuditSessionContext(singleFile, { sessionId: 'does-not-exist' }),
    /not found/i,
  );

  // 6. Unreadable file in audit directory matching outputPath is NOT overwritten, and top-level tornLines/skippedFiles are exposed
  const tornDir = join(dir, 'torn-dir');
  await mkdir(tornDir, { recursive: true });
  await writeFile(join(tornDir, 'a.jsonl'), JSON.stringify({ schema: auditSchemaVersion, sessionId: 's', ts: '2026-04-02T00:00:00Z', type: 'session.start', data: {} }) + '\n{broken\n', 'utf8');
  const unreadableFile = join(tornDir, 'bad.jsonl');
  await writeFile(unreadableFile, '{"important":"data"}\n', 'utf8');
  const { chmod } = await import('node:fs/promises');
  await chmod(unreadableFile, 0o000);
  t.after(() => chmod(unreadableFile, 0o600).catch(() => {}));
  await assert.rejects(
    exportAuditFile(tornDir, { format: 'trajectories', outputPath: unreadableFile }),
    /refusing to overwrite/i,
  );
  const expDiag = await exportAuditFile(tornDir, { format: 'trajectories' });
  assert.equal(expDiag.tornLines, 1);
  assert.equal(expDiag.skippedFiles.length, 1);

  // 7. Consecutive failed writes in createAuditLogger must roll back lastTurnId & lastCompletedTurnId to null
  const badAuditTarget = join(dir, 'not-a-file-dir');
  await mkdir(badAuditTarget);
  const logger = createAuditLogger({ enabled: true, filePath: badAuditTarget });
  logger.record('turn.start', { parts: [] }, { turnId: 1 });
  logger.record('turn.end', { status: 'completed' }, { turnId: 1 });
  logger.record('turn.start', { parts: [] }, { turnId: 2 });
  logger.record('turn.end', { status: 'completed' }, { turnId: 2 });
  await logger.flush();
  const st = logger.stats();
  assert.equal(st.events, 0);
  assert.equal(st.lastTurnId, null);
  assert.equal(st.lastCompletedTurnId, null);
  assert.ok(st.writeErrors >= 4);
});

test('Milestone 5 round-3 audit fixes: quoted/commented/backgrounded verifiers, cancelled vs steered rollback, tool media prune targeting, review.error cleanup, and skipped live shell counters', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-audit-m5r3-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 1. Quoted, commented, unspaced-background, newline-continued `||`, quoted/disabled/conditional/late pipefail verifiers must NOT qualify as gold
  for (const cmd of [
    "echo 'Run this && npm test now'",
    'echo ok # && npm test',
    'npm test &echo done',
    'true ||\nnpm test',
    "echo 'set -o pipefail'; npm test | tail",
    'set -o pipefail; set +o pipefail; npm test | tail',
    "set -o pipefail; set +o 'pipefail'; npm test | tail",
    'false && set -o pipefail; npm test | tail',
    'false && set -o pipefail || true && npm test | tail',
    'npm test | tail && set -o pipefail',
    'if false; then\n  set -o pipefail\nfi\nnpm test | tail',
    'true || echo skipped | npm test',
    '! echo ok | npm test',
    'test -f missing-project/package.json || exit 0; npm test',
    'exit 0 && npm test',
    'exec true; npm test',
    '2>&1 exit 0; npm test',
    '! exit 0; npm test',
    'command -- exit 0; npm test',
  ]) {
    const evs = [
      { schema: auditSchemaVersion, sessionId: 'q', ts: '2026-04-02T00:00:00Z', type: 'session.start', data: { model: 'm' } },
      { schema: auditSchemaVersion, sessionId: 'q', ts: '2026-04-02T00:00:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Edit' }] } },
      { schema: auditSchemaVersion, sessionId: 'q', ts: '2026-04-02T00:00:02Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'edit_file', path: 'a.js', status: 'ok' } },
      { schema: auditSchemaVersion, sessionId: 'q', ts: '2026-04-02T00:00:03Z', type: 'tool.result', turnId: 1, round: 2, callIndex: 0, data: { tool: 'shell', command: cmd, status: 'ok', exitCode: 0 } },
      { schema: auditSchemaVersion, sessionId: 'q', ts: '2026-04-02T00:00:04Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Done' } },
    ];
    const [tr] = buildTrajectories(evs);
    assert.equal(tr.signals.verifiedAfterLastEdit, false, `${cmd} must not qualify as verified`);
    assert.notEqual(tr.signals.tier, 'gold');
  }

  // 2. Exact rollback: completed round 1 + steer is preserved, while cancelled round 2 is excluded
  const rbEvents = [
    { schema: auditSchemaVersion, sessionId: 'rb3', ts: '2026-04-02T00:00:00Z', type: 'session.start', data: { model: 'm' } },
    { schema: auditSchemaVersion, sessionId: 'rb3', ts: '2026-04-02T00:00:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Do work' }] } },
    { schema: auditSchemaVersion, sessionId: 'rb3', ts: '2026-04-02T00:00:02Z', type: 'model.response', turnId: 1, round: 1, data: { text: '', toolCalls: [{ id: 'c1', name: 'read_file', args: { path: 'a.js' } }] } },
    { schema: auditSchemaVersion, sessionId: 'rb3', ts: '2026-04-02T00:00:03Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'read_file', callId: 'c1', status: 'ok', result: { text: 'ok' } } },
    { schema: auditSchemaVersion, sessionId: 'rb3', ts: '2026-04-02T00:00:04Z', type: 'turn.steer', turnId: 1, round: 1, data: { notes: ['KEEP_THIS_STEER'] } },
    { schema: auditSchemaVersion, sessionId: 'rb3', ts: '2026-04-02T00:00:05Z', type: 'model.response', turnId: 1, round: 2, data: { text: '', toolCalls: [{ id: 'c2', name: 'shell', args: { command: 'rm -rf x' } }] } },
    { schema: auditSchemaVersion, sessionId: 'rb3', ts: '2026-04-02T00:00:06Z', type: 'tool.result', turnId: 1, round: 2, callIndex: 0, data: { tool: 'shell', callId: 'c2', status: 'cancelled' } },
    { schema: auditSchemaVersion, sessionId: 'rb3', ts: '2026-04-02T00:00:07Z', type: 'turn.end', turnId: 1, data: { status: 'cancelled', preservedProgress: true } },
  ];
  const [rbTraj] = buildTrajectories(rbEvents, { contextMode: 'exact' });
  assert.ok(rbTraj.messages.some(m => m.role === 'tool' && m.tool_call_id === 'c1'), 'round 1 tool must be kept');
  assert.ok(rbTraj.messages.some(m => m.steered && m.content.includes('KEEP_THIS_STEER')), 'steer after round 1 must be preserved');
  assert.equal(rbTraj.messages.some(m => m.role === 'tool' && m.tool_call_id === 'c2'), false, 'cancelled round 2 tool must be excluded');

  // 3. Inline-media pruning targets tool media observations, NOT an unrelated earlier user attachment, without index shift
  const mediaPruneEvents = [
    { schema: auditSchemaVersion, sessionId: 'mp', ts: '2026-04-02T00:00:00Z', type: 'session.start', data: { model: 'm' } },
    { schema: auditSchemaVersion, sessionId: 'mp', ts: '2026-04-02T00:00:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'User img' }, { inlineData: { mimeType: 'image/png', omitted: true } }] } },
    { schema: auditSchemaVersion, sessionId: 'mp', ts: '2026-04-02T00:00:02Z', type: 'model.response', turnId: 1, round: 1, data: { text: '', toolCalls: [{ id: 'r1', name: 'read_file', args: { path: 'img1.png' } }, { id: 'r2', name: 'read_file', args: { path: 'img2.png' } }] } },
    { schema: auditSchemaVersion, sessionId: 'mp', ts: '2026-04-02T00:00:03Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'read_file', callId: 'r1', media: true, status: 'ok', result: { media: true, path: 'img1.png' } } },
    { schema: auditSchemaVersion, sessionId: 'mp', ts: '2026-04-02T00:00:04Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 1, data: { tool: 'read_file', callId: 'r2', media: true, status: 'ok', result: { media: true, path: 'img2.png' } } },
    { schema: auditSchemaVersion, sessionId: 'mp', ts: '2026-04-02T00:00:05Z', type: 'context.pruned', data: { mode: 'inline', prunedCount: 2, bytesSaved: 200, prunedItems: [{ kind: 'inlineData', mediaOccurrenceIndex: 0, replacement: '[pruned img1]' }, { kind: 'inlineData', mediaOccurrenceIndex: 1, replacement: '[pruned img2]' }] } },
    { schema: auditSchemaVersion, sessionId: 'mp', ts: '2026-04-02T00:00:06Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Done' } },
  ];
  const [mpTraj] = buildTrajectories(mediaPruneEvents, { contextMode: 'exact' });
  assert.ok(mpTraj.messages[0].content.includes('[inline image/png'), 'unrelated user attachment must stay untouched');
  assert.equal(mpTraj.messages[0].content.includes('[pruned img1]'), false);
  const toolImgs = mpTraj.messages.filter(m => m.role === 'tool');
  assert.equal(toolImgs[0].content, '[pruned img1]');
  assert.equal(toolImgs[1].content, '[pruned img2]');

  // 4. review.error consumes its pending review.request so a subsequent valid review after an edit still qualifies as lgtmAfterLastEdit
  const revErrEvents = [
    { schema: auditSchemaVersion, sessionId: 're', ts: '2026-04-02T00:00:00Z', type: 'session.start', data: { model: 'm' } },
    { schema: auditSchemaVersion, sessionId: 're', ts: '2026-04-02T00:00:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Edit' }] } },
    { schema: auditSchemaVersion, sessionId: 're', ts: '2026-04-02T00:00:02Z', type: 'review.request', data: { reviewId: 1, backend: 'codex' } },
    { schema: auditSchemaVersion, sessionId: 're', ts: '2026-04-02T00:00:03Z', type: 'review.error', data: { reviewId: 1, error: 'timeout' } },
    { schema: auditSchemaVersion, sessionId: 're', ts: '2026-04-02T00:00:03Z', type: 'model.response', turnId: 1, round: 1, data: { text: '', toolCalls: [{ id: 'e1', name: 'edit_file', args: { path: 'a.js' } }] } },
    { schema: auditSchemaVersion, sessionId: 're', ts: '2026-04-02T00:00:04Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'edit_file', callId: 'e1', path: 'a.js', status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 're', ts: '2026-04-02T00:00:05Z', type: 'model.response', turnId: 1, round: 2, data: { text: 'Done', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 're', ts: '2026-04-02T00:00:05Z', type: 'review.request', data: { reviewId: 2, backend: 'codex' } },
    { schema: auditSchemaVersion, sessionId: 're', ts: '2026-04-02T00:00:06Z', type: 'review.result', data: { reviewId: 2, verdict: 'lgtm', turnIds: [] } },
    { schema: auditSchemaVersion, sessionId: 're', ts: '2026-04-02T00:00:07Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Done' } },
  ];
  const [reTraj] = buildTrajectories(revErrEvents);
  assert.equal(reTraj.signals.lgtmAfterLastEdit, true);
  assert.equal(reTraj.signals.tier, 'gold');

  // 5. Live createAuditLogger does not count skipped shell calls as failures
  const liveFile = join(dir, 'live.jsonl');
  const liveLogger = createAuditLogger({ enabled: true, filePath: liveFile });
  liveLogger.record('tool.result', { tool: 'shell', command: 'npm test', status: 'skipped' }, { turnId: 1 });
  await liveLogger.flush();
  const liveSt = liveLogger.stats();
  assert.equal(liveSt.shellCommands, 0);
  assert.equal(liveSt.shellFailed, 0);

  // 6. Consecutive media-pruning passes resolve 0-based indices against remaining unpruned media
  const twoPassPruneEvents = [
    { schema: auditSchemaVersion, sessionId: 'mp2', ts: '2026-04-02T00:00:00Z', type: 'session.start', data: { model: 'm' } },
    { schema: auditSchemaVersion, sessionId: 'mp2', ts: '2026-04-02T00:00:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Check two imgs' }] } },
    { schema: auditSchemaVersion, sessionId: 'mp2', ts: '2026-04-02T00:00:02Z', type: 'model.response', turnId: 1, round: 1, data: { text: '', toolCalls: [{ id: 'p1', name: 'read_file', args: { path: 'i1.png' } }] } },
    { schema: auditSchemaVersion, sessionId: 'mp2', ts: '2026-04-02T00:00:03Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'read_file', callId: 'p1', media: true, status: 'ok', result: { media: true, path: 'i1.png' } } },
    { schema: auditSchemaVersion, sessionId: 'mp2', ts: '2026-04-02T00:00:04Z', type: 'context.pruned', data: { mode: 'inline', prunedCount: 1, bytesSaved: 100, prunedItems: [{ kind: 'inlineData', mediaOccurrenceIndex: 0, replacement: '[pass1 i1]' }] } },
    { schema: auditSchemaVersion, sessionId: 'mp2', ts: '2026-04-02T00:00:05Z', type: 'model.response', turnId: 1, round: 2, data: { text: '', toolCalls: [{ id: 'p2', name: 'read_file', args: { path: 'i2.png' } }] } },
    { schema: auditSchemaVersion, sessionId: 'mp2', ts: '2026-04-02T00:00:06Z', type: 'tool.result', turnId: 1, round: 2, callIndex: 0, data: { tool: 'read_file', callId: 'p2', media: true, status: 'ok', result: { media: true, path: 'i2.png' } } },
    { schema: auditSchemaVersion, sessionId: 'mp2', ts: '2026-04-02T00:00:07Z', type: 'context.pruned', data: { mode: 'inline', prunedCount: 1, bytesSaved: 100, prunedItems: [{ kind: 'inlineData', mediaOccurrenceIndex: 0, replacement: '[pass2 i2]' }] } },
    { schema: auditSchemaVersion, sessionId: 'mp2', ts: '2026-04-02T00:00:08Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Done' } },
  ];
  const [mp2Traj] = buildTrajectories(twoPassPruneEvents, { contextMode: 'exact' });
  const twoPassTools = mp2Traj.messages.filter(m => m.role === 'tool');
  assert.equal(twoPassTools[0].content, '[pass1 i1]');
  assert.equal(twoPassTools[1].content, '[pass2 i2]');

  // 7. Historical LGTM with turnIds:[1] must NOT prevent a subsequent valid empty-turnId LGTM after turn 2 edit from qualifying as gold
  const histRevEvents = [
    { schema: auditSchemaVersion, sessionId: 'hr', ts: '2026-04-02T00:00:00Z', type: 'session.start', data: { model: 'm' } },
    { schema: auditSchemaVersion, sessionId: 'hr', ts: '2026-04-02T00:00:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Edit 1' }] } },
    { schema: auditSchemaVersion, sessionId: 'hr', ts: '2026-04-02T00:00:01Z', type: 'model.response', turnId: 1, round: 1, data: { text: '', toolCalls: [{ id: 'e1', name: 'edit_file', args: { path: 'a.js' } }] } },
    { schema: auditSchemaVersion, sessionId: 'hr', ts: '2026-04-02T00:00:02Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'edit_file', callId: 'e1', path: 'a.js', status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 'hr', ts: '2026-04-02T00:00:02Z', type: 'model.response', turnId: 1, round: 2, data: { text: 'Done 1', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 'hr', ts: '2026-04-02T00:00:03Z', type: 'review.request', data: { reviewId: 1 } },
    { schema: auditSchemaVersion, sessionId: 'hr', ts: '2026-04-02T00:00:04Z', type: 'review.result', data: { reviewId: 1, verdict: 'lgtm', turnIds: [1] } },
    { schema: auditSchemaVersion, sessionId: 'hr', ts: '2026-04-02T00:00:05Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Done 1' } },
    { schema: auditSchemaVersion, sessionId: 'hr', ts: '2026-04-02T00:00:06Z', type: 'turn.start', turnId: 2, data: { parts: [{ text: 'Edit 2' }] } },
    { schema: auditSchemaVersion, sessionId: 'hr', ts: '2026-04-02T00:00:06Z', type: 'model.response', turnId: 2, round: 1, data: { text: '', toolCalls: [{ id: 'e2', name: 'edit_file', args: { path: 'b.js' } }] } },
    { schema: auditSchemaVersion, sessionId: 'hr', ts: '2026-04-02T00:00:07Z', type: 'tool.result', turnId: 2, round: 1, callIndex: 0, data: { tool: 'edit_file', callId: 'e2', path: 'b.js', status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 'hr', ts: '2026-04-02T00:00:07Z', type: 'model.response', turnId: 2, round: 2, data: { text: 'Done 2', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 'hr', ts: '2026-04-02T00:00:08Z', type: 'review.request', data: { reviewId: 2 } },
    { schema: auditSchemaVersion, sessionId: 'hr', ts: '2026-04-02T00:00:09Z', type: 'review.result', data: { reviewId: 2, verdict: 'lgtm', turnIds: [] } },
    { schema: auditSchemaVersion, sessionId: 'hr', ts: '2026-04-02T00:00:10Z', type: 'turn.end', turnId: 2, data: { status: 'completed', finalReply: 'Done 2' } },
  ];
  const [hrTraj] = buildTrajectories(histRevEvents);
  assert.equal(hrTraj.signals.lgtmAfterLastEdit, true);
  assert.equal(hrTraj.signals.tier, 'gold');
});

test('appVersion propagation across all exporters, listAuditSessions, and --min-version filtering', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-audit-ver-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  assert.ok(parseSemver('0.1.21'));
  assert.ok(parseSemver('v0.1.21-rc.1'));
  assert.equal(parseSemver('not-a-version'), null);
  assert.ok(compareSemver('0.1.21', '0.1.20') > 0);
  assert.ok(compareSemver('0.1.21-rc.1', '0.1.21') < 0);
  assert.equal(compareSemver('v0.1.21', '0.1.21'), 0);

  const makeSessionEvents = (sessionId, appVersion) => [
    {
      schema: auditSchemaVersion,
      sessionId,
      ts: '2026-04-02T00:00:00Z',
      type: 'session.start',
      data: {
        ...(appVersion ? { appVersion } : {}),
        model: 'm',
        environment: { workspace: dir },
      },
    },
    { schema: auditSchemaVersion, sessionId, ts: '2026-04-02T00:00:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Edit & test' }] } },
    { schema: auditSchemaVersion, sessionId, ts: '2026-04-02T00:00:02Z', type: 'model.response', turnId: 1, round: 1, data: { text: '', toolCalls: [{ id: 'c1', name: 'edit_file', args: { path: 'a.js' } }] } },
    { schema: auditSchemaVersion, sessionId, ts: '2026-04-02T00:00:03Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'edit_file', callId: 'c1', path: 'a.js', status: 'ok' } },
    { schema: auditSchemaVersion, sessionId, ts: '2026-04-02T00:00:04Z', type: 'turn.steer', turnId: 1, round: 1, data: { notes: ['Keep the edit minimal and run tests instead'] } },
    { schema: auditSchemaVersion, sessionId, ts: '2026-04-02T00:00:05Z', type: 'model.response', turnId: 1, round: 2, data: { text: '', toolCalls: [{ id: 'c2', name: 'shell', args: { command: 'npm test' } }] } },
    { schema: auditSchemaVersion, sessionId, ts: '2026-04-02T00:00:06Z', type: 'tool.result', turnId: 1, round: 2, callIndex: 0, data: { tool: 'shell', callId: 'c2', command: 'npm test', status: 'ok', exitCode: 0 } },
    { schema: auditSchemaVersion, sessionId, ts: '2026-04-02T00:00:07Z', type: 'model.response', turnId: 1, round: 3, data: { text: 'Done', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId, ts: '2026-04-02T00:00:08Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Done' } },
  ];

  const legacyEvents = makeSessionEvents('legacy-1', null);
  const oldEvents = makeSessionEvents('old-020', '0.1.20');
  const newEvents = makeSessionEvents('new-021', '0.1.21');

  // Verify appVersion propagation across all 4 builders
  assert.equal(buildTrajectories(legacyEvents)[0].appVersion, null);
  assert.equal(buildTrajectories(newEvents)[0].appVersion, '0.1.21');
  assert.equal(buildShellSteps(newEvents)[0].appVersion, '0.1.21');
  assert.equal(buildEditSteps(newEvents)[0].appVersion, '0.1.21');
  assert.equal(buildPreferencePairs(newEvents)[0].appVersion, '0.1.21');

  const writeJsonl = (name, evs) => writeFile(join(dir, name), evs.map(e => JSON.stringify(e)).join('\n') + '\n', 'utf8');
  await writeJsonl('1_legacy.jsonl', legacyEvents);
  await writeJsonl('2_old.jsonl', oldEvents);
  await writeJsonl('3_new.jsonl', newEvents);

  const sessions = await listAuditSessions({ auditDirs: [dir], workspace: dir });
  const byId = new Map(sessions.map(s => [s.sessionId, s.appVersion]));
  assert.equal(byId.get('legacy-1'), null);
  assert.equal(byId.get('old-020'), '0.1.20');
  assert.equal(byId.get('new-021'), '0.1.21');

  // --min-version filters out legacy (null) and older (< 0.1.21) records across all export formats
  for (const fmt of ['trajectories', 'shell', 'edit-steps', 'preference']) {
    const unfiltered = await exportAuditFile(dir, { format: fmt });
    assert.equal(unfiltered.count, 3, `${fmt} unfiltered count`);
    const filtered = await exportAuditFile(dir, { format: fmt, minVersion: '0.1.21' });
    assert.equal(filtered.count, 1, `${fmt} minVersion=0.1.21 count`);
    assert.equal(filtered.records[0].sessionId, 'new-021');
    assert.equal(filtered.records[0].appVersion, '0.1.21');
    assert.equal(filtered.summary.filteredOut, 2);
  }

  // Invalid minVersion fails fast
  await assert.rejects(
    exportAuditFile(dir, { format: 'trajectories', minVersion: 'invalid' }),
    /invalid --min-version/i,
  );
});

test('Milestone 1 (v0.1.23): source-code preservation, real credential coverage, strict idempotence, and sanitizationVersion propagation', async t => {
  // 1. Source-code corpus MUST remain untouched across JS, Python, TS, ML/NLP tokenizer code, and prose
  const codeSamples = [
    'const token = tokens[i];',
    'const token = parseToken(input);',
    'const max_token = 4096;',
    'eos_token = "</s>"',
    'pad_token = "[PAD]"',
    'bos_token = tokenizer.bos_token',
    'sep_token = "[SEP]"',
    'cls_token = "[CLS]"',
    'unk_token = "[UNK]"',
    'mask_token = "[MASK]"',
    'pwd = os.getcwd()',
    'const password = formData.get("password");',
    'const secret = computeHash(data);',
    'const api_key = config.get("key");',
    'const cookie = document.cookie;',
    'const auth_token = req.headers.get("x-auth");',
    'const x = { token: "IDENTIFIER", type: "KEYWORD", auth: "oauth2", pwd: "/workspace/app" };',
    'token = ${API_TOKEN}',
    'let apiKey = apiKeyFlag?.trim() || "";',
    'apiKey = geminiKeyEnv;',
    'apiKey = getConfigValue(["OPENROUTER_API_KEY", "OPENAI_API_KEY"], env, localEnv);',
    'Basic authentication is enabled for local testing.',
    'password: null and secret: false and api_key: process.env.API_KEY',
  ];
  for (const sample of codeSamples) {
    assert.equal(sanitizeValue(sample), sample, `Code sample was unexpectedly altered: ${sample}`);
  }

  // Safe structured object fields MUST remain untouched
  const safeObj = {
    pwd: '/workspace/app',
    auth: 'oauth2',
    token: 'IDENTIFIER',
    pad_token: '[PAD]',
    bos_token: '<s>',
    max_tokens: 4096,
  };
  assert.deepEqual(sanitizeValue(safeObj), safeObj);

  // 2. Real credential formats MUST be redacted AND strictly idempotent (zero `[redacted]]` growth)
  const secretCases = [
    { input: 'API_KEY=sk-proj-abc123456789012345678901', leak: 'sk-proj-', expected: 'API_KEY=[redacted]' },
    { input: 'AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', leak: 'wJalrXUtnFEMI', expected: 'AWS_SECRET_ACCESS_KEY=[redacted]' },
    { input: 'Authorization: Basic dXNlcjpwYXNz', leak: 'dXNlcjpwYXNz', expected: 'Authorization: Basic [redacted]' },
    { input: 'Basic dXNlcjpwYXNz', leak: 'dXNlcjpwYXNz', expected: 'Basic [redacted]' },
    { input: 'Cookie: a=1; session=supersecret99; sid=xyz9876', leak: 'supersecret99', expected: 'Cookie: a=[redacted]; session=[redacted]; sid=[redacted]' },
    { input: 'Set-Cookie: sid=xyz9876; Path=/; HttpOnly; Secure; SameSite=Lax', leak: 'xyz9876', expected: 'Set-Cookie: sid=[redacted]; Path=/; HttpOnly; Secure; SameSite=Lax' },
    { input: '{"password":"ab"}', leak: '"ab"', expected: '{"password":"[redacted]"}' },
    { input: 'DB_PASS=pw1', leak: 'pw1', expected: 'DB_PASS=[redacted]' },
    { input: 'password: "12"', leak: '"12"', expected: 'password: "[redacted]"' },
    { input: 'Server=db.local;User Id=sa;Pwd=ConnPass99;', leak: 'ConnPass99', expected: 'Server=db.local;User Id=sa;Pwd=[redacted];' },
    { input: 'DATABASE_URL=postgres://admin:supersecret@db.internal:5432/prod', leak: 'supersecret', expected: 'DATABASE_URL=postgres://admin:[redacted]@db.internal:5432/prod' },
    { input: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U', leak: 'eyJhbGci', expected: '[redacted]' },
  ];
  for (const tc of secretCases) {
    const pass1 = sanitizeValue(tc.input);
    const pass2 = sanitizeValue(pass1);
    const pass3 = sanitizeValue(pass2);
    assert.equal(pass1.includes(tc.leak), false, `Credential leaked in: ${tc.input}`);
    assert.equal(pass1, tc.expected, `Unexpected redaction for: ${tc.input}`);
    assert.equal(pass2, pass1, `sanitizeValue not idempotent on pass 2 for: ${tc.input}`);
    assert.equal(pass3, pass1, `sanitizeValue not idempotent on pass 3 for: ${tc.input}`);
  }

  // Object-level idempotence across mixed code & secrets
  const complexObj = {
    code: codeSamples.join('\n'),
    headers: { Authorization: 'Basic dXNlcjpwYXNz', Cookie: 'a=1; session=secret123' },
    aws_secret_access_key: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    password: 'ab',
    token: 'tok_abc12345',
    auth: 'Basic dXNlcjpwYXNz',
    safe: safeObj,
  };
  const once = sanitizeValue(complexObj);
  const twice = sanitizeValue(once);
  assert.deepEqual(twice, once, 'sanitizeValue(sanitizeValue(obj)) must equal sanitizeValue(obj)');
  assert.equal(once.password, '[redacted]');
  assert.equal(once.token, '[redacted]');
  assert.equal(once.aws_secret_access_key, '[redacted]');
  assert.equal(once.auth, 'Basic [redacted]');
  assert.deepEqual(once.safe, safeObj);

  // 3. sanitizationVersion propagates across builders and listAuditSessions (null on legacy logs)
  const dir = await mkdtemp(join(tmpdir(), 'neon-audit-sanver-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const eventsV2 = [
    { schema: auditSchemaVersion, sessionId: 'sv2', ts: '2026-04-03T00:00:00Z', type: 'session.start', data: { appVersion: '0.1.23', sanitizationVersion: auditSanitizationVersion, model: 'm', environment: { workspace: dir } } },
    { schema: auditSchemaVersion, sessionId: 'sv2', ts: '2026-04-03T00:00:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Edit & test' }] } },
    { schema: auditSchemaVersion, sessionId: 'sv2', ts: '2026-04-03T00:00:02Z', type: 'model.response', turnId: 1, round: 1, data: { text: '', toolCalls: [{ id: 'c1', name: 'edit_file', args: { path: 'a.js' } }] } },
    { schema: auditSchemaVersion, sessionId: 'sv2', ts: '2026-04-03T00:00:03Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'edit_file', callId: 'c1', path: 'a.js', status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 'sv2', ts: '2026-04-03T00:00:04Z', type: 'turn.steer', turnId: 1, round: 1, data: { notes: ['Keep the edit minimal and run tests instead'] } },
    { schema: auditSchemaVersion, sessionId: 'sv2', ts: '2026-04-03T00:00:05Z', type: 'model.response', turnId: 1, round: 2, data: { text: '', toolCalls: [{ id: 'c2', name: 'shell', args: { command: 'npm test' } }] } },
    { schema: auditSchemaVersion, sessionId: 'sv2', ts: '2026-04-03T00:00:06Z', type: 'tool.result', turnId: 1, round: 2, callIndex: 0, data: { tool: 'shell', callId: 'c2', command: 'npm test', status: 'ok', exitCode: 0 } },
    { schema: auditSchemaVersion, sessionId: 'sv2', ts: '2026-04-03T00:00:07Z', type: 'model.response', turnId: 1, round: 3, data: { text: 'Done', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 'sv2', ts: '2026-04-03T00:00:08Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Done' } },
  ];
  assert.equal(auditSanitizationVersion, 2);
  assert.equal(buildTrajectories(eventsV2)[0].sanitizationVersion, 2);
  assert.equal(buildShellSteps(eventsV2)[0].sanitizationVersion, 2);
  assert.equal(buildEditSteps(eventsV2)[0].sanitizationVersion, 2);
  assert.equal(buildPreferencePairs(eventsV2)[0].sanitizationVersion, 2);
  await writeFile(join(dir, 'v2.jsonl'), eventsV2.map(e => JSON.stringify(e)).join('\n') + '\n', 'utf8');
  const listed = await listAuditSessions({ auditDirs: [dir], workspace: dir });
  assert.equal(listed[0].sanitizationVersion, 2);
});

test('Milestone 2 (v0.1.23): exact-mode rollback across inline compaction, startup --resume restoredContents, and pausedContentOmitted handling', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-audit-m2-v23-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 1. Inline compaction followed by unpreserved error rollback -> exact mode restores pre-turn context
  const inlineRollbackEvents = [
    { schema: auditSchemaVersion, sessionId: 's-rb', ts: '2026-04-04T00:00:00Z', type: 'session.start', data: { systemInstruction: 'SYS', model: 'm' } },
    { schema: auditSchemaVersion, sessionId: 's-rb', ts: '2026-04-04T00:00:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'First prompt' }] } },
    { schema: auditSchemaVersion, sessionId: 's-rb', ts: '2026-04-04T00:00:02Z', type: 'model.response', turnId: 1, round: 1, data: { text: 'First reply', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 's-rb', ts: '2026-04-04T00:00:03Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'First reply' } },
    // Turn 2 compacts inline, then errors without preservedProgress -> live agent keeps Turn 1 context untouched
    { schema: auditSchemaVersion, sessionId: 's-rb', ts: '2026-04-04T00:00:04Z', type: 'turn.start', turnId: 2, data: { parts: [{ text: 'Doomed prompt' }] } },
    { schema: auditSchemaVersion, sessionId: 's-rb', ts: '2026-04-04T00:00:05Z', type: 'context.compressed', turnId: 2, round: 1, data: { mode: 'inline', summary: 'UNCOMMITTED_SUMMARY', keptMessages: [{ role: 'user', parts: [{ text: 'Doomed prompt' }] }] } },
    { schema: auditSchemaVersion, sessionId: 's-rb', ts: '2026-04-04T00:00:06Z', type: 'turn.end', turnId: 2, data: { status: 'error', preservedProgress: false, error: 'boom' } },
    // Turn 3 completes cleanly
    { schema: auditSchemaVersion, sessionId: 's-rb', ts: '2026-04-04T00:00:07Z', type: 'turn.start', turnId: 3, data: { parts: [{ text: 'Third prompt' }] } },
    { schema: auditSchemaVersion, sessionId: 's-rb', ts: '2026-04-04T00:00:08Z', type: 'model.response', turnId: 3, round: 1, data: { text: 'Third reply', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 's-rb', ts: '2026-04-04T00:00:09Z', type: 'turn.end', turnId: 3, data: { status: 'completed', finalReply: 'Third reply' } },
  ];
  const [rbTraj] = buildTrajectories(inlineRollbackEvents, { contextMode: 'exact' });
  const rbContents = rbTraj.messages.map(m => `${m.role}:${m.content}`);
  assert.deepEqual(rbContents, [
    'system:SYS',
    'user:First prompt',
    'assistant:First reply',
    'user:Third prompt',
    'assistant:Third reply',
  ], 'exact mode must roll back uncommitted inline compaction from failed turn');

  // 2. Inline compaction in round 2 after completed round 1 tool call, then cancel with preservedProgress -> keeps round 1 checkpoint + rollback note
  const round2CancelEvents = [
    { schema: auditSchemaVersion, sessionId: 's-rb2', ts: '2026-04-04T00:00:00Z', type: 'session.start', data: { systemInstruction: 'SYS', model: 'm' } },
    { schema: auditSchemaVersion, sessionId: 's-rb2', ts: '2026-04-04T00:00:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Do work' }] } },
    { schema: auditSchemaVersion, sessionId: 's-rb2', ts: '2026-04-04T00:00:02Z', type: 'model.response', turnId: 1, round: 1, data: { text: '', toolCalls: [{ id: 't1', name: 'read_file', args: { path: 'a.js' } }] } },
    { schema: auditSchemaVersion, sessionId: 's-rb2', ts: '2026-04-04T00:00:03Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'read_file', callId: 't1', status: 'ok', result: { text: 'hello' } } },
    { schema: auditSchemaVersion, sessionId: 's-rb2', ts: '2026-04-04T00:00:04Z', type: 'context.compressed', turnId: 1, round: 2, data: { mode: 'inline', summary: 'ROUND2_UNCOMMITTED_SUMMARY', keptMessages: [] } },
    { schema: auditSchemaVersion, sessionId: 's-rb2', ts: '2026-04-04T00:00:05Z', type: 'turn.end', turnId: 1, data: { status: 'cancelled', preservedProgress: true, rollbackNote: '[Cancelled after round 1]' } },
  ];
  const [rb2Traj] = buildTrajectories(round2CancelEvents, { contextMode: 'exact' });
  assert.equal(JSON.stringify(rb2Traj.messages).includes('ROUND2_UNCOMMITTED_SUMMARY'), false);
  assert.equal(rb2Traj.messages.some(m => m.role === 'tool' && m.name === 'read_file'), true);
  assert.equal(rb2Traj.messages.at(-1).content, '[Cancelled after round 1]');

  // 3. Startup --resume with restoredContents replays full exact context and allows gold; legacy missing restoredContents flags missingResumedContext
  const resumedWithContents = [
    {
      schema: auditSchemaVersion,
      sessionId: 's-res-ok',
      ts: '2026-04-04T00:01:00Z',
      type: 'session.start',
      data: {
        systemInstruction: 'SYS',
        model: 'm',
        resumedFrom: { sessionId: 'parent-1', turnsRestored: 1, hadSummary: false },
        restoredContents: [
          { role: 'user', parts: [{ text: 'Prior question' }] },
          { role: 'model', parts: [{ text: 'Prior answer' }] },
        ],
      },
    },
    { schema: auditSchemaVersion, sessionId: 's-res-ok', ts: '2026-04-04T00:01:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Fix bug' }] } },
    { schema: auditSchemaVersion, sessionId: 's-res-ok', ts: '2026-04-04T00:01:02Z', type: 'model.response', turnId: 1, round: 1, data: { text: '', toolCalls: [{ id: 'e1', name: 'edit_file', args: { path: 'x.js' } }] } },
    { schema: auditSchemaVersion, sessionId: 's-res-ok', ts: '2026-04-04T00:01:03Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'edit_file', callId: 'e1', status: 'ok', path: 'x.js' } },
    { schema: auditSchemaVersion, sessionId: 's-res-ok', ts: '2026-04-04T00:01:04Z', type: 'file.changes', turnId: 1, round: 1, data: { summary: { total: 1 }, files: [{ path: 'x.js', change: 'modified' }] } },
    { schema: auditSchemaVersion, sessionId: 's-res-ok', ts: '2026-04-04T00:01:05Z', type: 'model.response', turnId: 1, round: 2, data: { text: '', toolCalls: [{ id: 's1', name: 'shell', args: { command: 'npm test' } }] } },
    { schema: auditSchemaVersion, sessionId: 's-res-ok', ts: '2026-04-04T00:01:06Z', type: 'tool.result', turnId: 1, round: 2, callIndex: 0, data: { tool: 'shell', callId: 's1', command: 'npm test', status: 'ok', exitCode: 0 } },
    { schema: auditSchemaVersion, sessionId: 's-res-ok', ts: '2026-04-04T00:01:07Z', type: 'model.response', turnId: 1, round: 3, data: { text: 'Fixed', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 's-res-ok', ts: '2026-04-04T00:01:08Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Fixed' } },
  ];
  const [resOkTraj] = buildTrajectories(resumedWithContents, { contextMode: 'exact' });
  assert.equal(resOkTraj.signals.missingResumedContext, false);
  assert.equal(resOkTraj.signals.tier, 'gold');
  assert.equal(resOkTraj.messages[1].content, 'Prior question');
  assert.equal(resOkTraj.messages[2].content, 'Prior answer');

  const legacyMissingResume = resumedWithContents.map((e, i) =>
    i === 0 ? { ...e, sessionId: 's-res-legacy', data: { ...e.data, restoredContents: undefined } } : { ...e, sessionId: 's-res-legacy' },
  );
  const [resLegacyTraj] = buildTrajectories(legacyMissingResume, { contextMode: 'exact' });
  assert.equal(resLegacyTraj.signals.missingResumedContext, true);
  assert.equal(resLegacyTraj.signals.textOnlyComplete, false);
  assert.notEqual(resLegacyTraj.signals.tier, 'gold');

  // 4. pausedContentOmitted on context.compressed (without preceding audit.paused event) must set hadAuditPause, block gold, and never inject placeholder into messages or resume context
  const pausedCompressEvents = [
    { schema: auditSchemaVersion, sessionId: 's-pc', ts: '2026-04-04T00:02:00Z', type: 'session.start', data: { systemInstruction: 'SYS', model: 'm', environment: { workspace: dir } } },
    {
      schema: auditSchemaVersion,
      sessionId: 's-pc',
      ts: '2026-04-04T00:02:01Z',
      type: 'context.compressed',
      data: {
        mode: 'manual',
        summary: '[omitted: includes audit-paused conversation]',
        hadPausedMessages: true,
        pausedContentOmitted: true,
        keptMessages: [{ role: 'user', parts: [{ text: 'Safe kept prompt' }] }, { role: 'model', parts: [{ text: 'Safe kept reply' }] }],
      },
    },
    { schema: auditSchemaVersion, sessionId: 's-pc', ts: '2026-04-04T00:02:02Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Edit and test' }] } },
    { schema: auditSchemaVersion, sessionId: 's-pc', ts: '2026-04-04T00:02:03Z', type: 'model.response', turnId: 1, round: 1, data: { text: '', toolCalls: [{ id: 'e1', name: 'edit_file', args: { path: 'a.js' } }] } },
    { schema: auditSchemaVersion, sessionId: 's-pc', ts: '2026-04-04T00:02:04Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'edit_file', callId: 'e1', status: 'ok', path: 'a.js' } },
    { schema: auditSchemaVersion, sessionId: 's-pc', ts: '2026-04-04T00:02:05Z', type: 'file.changes', turnId: 1, round: 1, data: { summary: { total: 1 }, files: [{ path: 'a.js', change: 'modified' }] } },
    { schema: auditSchemaVersion, sessionId: 's-pc', ts: '2026-04-04T00:02:06Z', type: 'model.response', turnId: 1, round: 2, data: { text: '', toolCalls: [{ id: 's1', name: 'shell', args: { command: 'npm test' } }] } },
    { schema: auditSchemaVersion, sessionId: 's-pc', ts: '2026-04-04T00:02:07Z', type: 'tool.result', turnId: 1, round: 2, callIndex: 0, data: { tool: 'shell', callId: 's1', command: 'npm test', status: 'ok', exitCode: 0 } },
    { schema: auditSchemaVersion, sessionId: 's-pc', ts: '2026-04-04T00:02:08Z', type: 'model.response', turnId: 1, round: 3, data: { text: 'Done', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 's-pc', ts: '2026-04-04T00:02:09Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Done' } },
  ];
  const [pcTraj] = buildTrajectories(pausedCompressEvents, { contextMode: 'exact' });
  assert.equal(pcTraj.signals.hadAuditPause, true);
  assert.notEqual(pcTraj.signals.tier, 'gold');
  assert.equal(JSON.stringify(pcTraj.messages).includes('[omitted: includes audit-paused conversation]'), false, 'omission placeholder must never enter trajectory messages');
  assert.equal(pcTraj.messages.some(m => m.content === 'Safe kept prompt'), true);

  const pcFile = join(dir, 'paused-compress.jsonl');
  await writeFile(pcFile, pausedCompressEvents.map(e => JSON.stringify(e)).join('\n') + '\n', 'utf8');
  const resumedPc = await loadAuditSessionContext(pcFile, { workspace: dir });
  assert.equal(resumedPc.pausedContentOmitted, true);
  assert.equal(resumedPc.hadSummary, false);
  assert.equal(JSON.stringify(resumedPc.context.contents).includes('[omitted: includes audit-paused conversation]'), false, 'omission placeholder must never enter resumed context');
});

test('Milestone 3 (v0.1.23): structural validation, torn-line quarantine, undo verification invalidation, refined verifiers, and strict export filtering', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-audit-m3-v23-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const makeCleanSession = (sessionId, shellCmd, shellExit = 0) => [
    { schema: auditSchemaVersion, sessionId, seq: 1, ts: '2026-04-05T00:00:00Z', type: 'session.start', data: { appVersion: '0.1.23', systemInstruction: 'SYS', model: 'm' } },
    { schema: auditSchemaVersion, sessionId, seq: 2, ts: '2026-04-05T00:00:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Fix & test' }] } },
    { schema: auditSchemaVersion, sessionId, seq: 3, ts: '2026-04-05T00:00:02Z', type: 'model.response', turnId: 1, round: 1, data: { text: '', toolCalls: [{ id: 'e1', name: 'edit_file', args: { path: 'a.js' } }] } },
    { schema: auditSchemaVersion, sessionId, seq: 4, ts: '2026-04-05T00:00:03Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'edit_file', callId: 'e1', path: 'a.js', status: 'ok' } },
    { schema: auditSchemaVersion, sessionId, seq: 5, ts: '2026-04-05T00:00:04Z', type: 'file.changes', turnId: 1, round: 1, data: { summary: { total: 1 }, files: [{ path: 'a.js', change: 'modified' }] } },
    { schema: auditSchemaVersion, sessionId, seq: 6, ts: '2026-04-05T00:00:05Z', type: 'model.response', turnId: 1, round: 2, data: { text: '', toolCalls: [{ id: 's1', name: 'shell', args: { command: shellCmd } }] } },
    { schema: auditSchemaVersion, sessionId, seq: 7, ts: '2026-04-05T00:00:06Z', type: 'tool.result', turnId: 1, round: 2, callIndex: 0, data: { tool: 'shell', callId: 's1', command: shellCmd, status: shellExit === 0 ? 'ok' : 'error', exitCode: shellExit } },
    { schema: auditSchemaVersion, sessionId, seq: 8, ts: '2026-04-05T00:00:07Z', type: 'model.response', turnId: 1, round: 3, data: { text: 'Done', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId, seq: 9, ts: '2026-04-05T00:00:08Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Done' } },
  ];

  // 1. Compound `git diff --check && npm test` passes verification; `--help` and `npx tsx script.ts` are rejected
  const [gitDiffPass] = buildTrajectories(makeCleanSession('v-gitdiff', 'git diff --check && npm test', 0));
  assert.equal(gitDiffPass.signals.verifiedAfterLastEdit, true);
  assert.equal(gitDiffPass.signals.structurallyValid, true);
  assert.equal(gitDiffPass.signals.tier, 'gold');

  const [helpReject] = buildTrajectories(makeCleanSession('v-help', 'npm test -- --help', 0));
  assert.equal(helpReject.signals.verifiedAfterLastEdit, false);

  const [tsxReject] = buildTrajectories(makeCleanSession('v-tsx', 'npx tsx script.ts', 0));
  assert.equal(tsxReject.signals.verifiedAfterLastEdit, false);

  // 2. Failing compound verifier (`git status && npm test` or `git diff --check && npm test` with exitCode 1) invalidates prior passing `npm test`
  const failAfterPassEvents = [
    ...makeCleanSession('v-fail-compound', 'npm test', 0).slice(0, -2),
    { schema: auditSchemaVersion, sessionId: 'v-fail-compound', seq: 8, ts: '2026-04-05T00:00:07Z', type: 'model.response', turnId: 1, round: 3, data: { text: '', toolCalls: [{ id: 's2', name: 'shell', args: { command: 'git status && npm test' } }] } },
    { schema: auditSchemaVersion, sessionId: 'v-fail-compound', seq: 9, ts: '2026-04-05T00:00:08Z', type: 'tool.result', turnId: 1, round: 3, callIndex: 0, data: { tool: 'shell', callId: 's2', command: 'git status && npm test', status: 'error', exitCode: 1 } },
    { schema: auditSchemaVersion, sessionId: 'v-fail-compound', seq: 10, ts: '2026-04-05T00:00:09Z', type: 'model.response', turnId: 1, round: 4, data: { text: 'Oops', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 'v-fail-compound', seq: 11, ts: '2026-04-05T00:00:10Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Oops' } },
  ];
  const [failAfterPass] = buildTrajectories(failAfterPassEvents);
  assert.equal(failAfterPass.signals.verifiedAfterLastEdit, false, 'failing compound verifier must invalidate prior passing verification');
  assert.notEqual(failAfterPass.signals.tier, 'gold');

  // 3. turn.undo invalidates verifiedAfterLastEdit
  const undoEvents = [
    ...makeCleanSession('v-undo', 'npm test', 0),
    { schema: auditSchemaVersion, sessionId: 'v-undo', seq: 10, ts: '2026-04-05T00:00:09Z', type: 'turn.undo', turnId: 1, data: { files: [{ path: 'a.js', action: 'restored' }] } },
  ];
  const [undoTraj] = buildTrajectories(undoEvents);
  assert.equal(undoTraj.signals.verifiedAfterLastEdit, false, 'turn.undo must invalidate prior verification');
  assert.notEqual(undoTraj.signals.tier, 'gold');

  // 4. Torn log with deleted model.response (orphaned tool result + seq gap) is quarantined from gold and strict exports
  const cleanEvents = makeCleanSession('v-torn', 'npm test', 0);
  const tornEvents = cleanEvents.filter(e => e.seq !== 3); // delete model.response for edit_file
  const [tornTraj] = buildTrajectories(tornEvents);
  assert.equal(tornTraj.signals.structurallyValid, false);
  assert.ok(tornTraj.signals.orphanedToolResults >= 1);
  assert.equal(tornTraj.signals.hasSequenceGap, true);
  assert.notEqual(tornTraj.signals.tier, 'gold');

  // 5. Summary-only compacted history (zero retained coding turns in exact mode) has hasRetainedSupervision: false
  const summaryOnlyEvents = [
    ...makeCleanSession('v-sumonly', 'npm test', 0),
    { schema: auditSchemaVersion, sessionId: 'v-sumonly', seq: 10, ts: '2026-04-05T00:00:09Z', type: 'context.compressed', data: { mode: 'manual', summary: 'Earlier work summary', keptMessages: [] } },
  ];
  const [sumOnlyTraj] = buildTrajectories(summaryOnlyEvents, { contextMode: 'exact' });
  assert.equal(sumOnlyTraj.signals.hasRetainedSupervision, false);
  assert.notEqual(sumOnlyTraj.signals.tier, 'gold');

  // 6. exportAuditFile strict filters (--only-completed --verified-only and --gold-only) quarantine torn, undone, truncated, paused, and summary-only logs while admitting clean gold
  const batchDir = join(dir, 'batch');
  await mkdir(batchDir, { recursive: true });
  await writeFile(join(batchDir, '1-clean.jsonl'), makeCleanSession('clean-gold', 'git diff --check && npm test', 0).map(e => JSON.stringify(e)).join('\n') + '\n', 'utf8');
  await writeFile(join(batchDir, '2-torn.jsonl'), tornEvents.map(e => JSON.stringify(e)).join('\n') + '\n{broken_json_tail\n', 'utf8');
  await writeFile(join(batchDir, '3-undo.jsonl'), undoEvents.map(e => JSON.stringify(e)).join('\n') + '\n', 'utf8');
  await writeFile(join(batchDir, '4-sumonly.jsonl'), summaryOnlyEvents.map(e => JSON.stringify(e)).join('\n') + '\n', 'utf8');

  const outVerified = join(dir, 'verified.jsonl');
  const verifiedRes = await exportAuditFile(batchDir, {
    format: 'trajectories',
    outputPath: outVerified,
    onlyCompleted: true,
    verifiedOnly: true,
    contextMode: 'exact',
  });
  assert.equal(verifiedRes.count, 1, 'only the clean verified trajectory should survive strict verified export');
  assert.equal(verifiedRes.tornLines, 1);
  const exportedLines = (await readFile(outVerified, 'utf8')).trim().split('\n').map(l => JSON.parse(l));
  assert.equal(exportedLines[0].sessionId, 'clean-gold');

  const outGold = join(dir, 'gold.jsonl');
  const goldRes = await exportAuditFile(batchDir, {
    format: 'trajectories',
    outputPath: outGold,
    goldOnly: true,
    contextMode: 'exact',
  });
  assert.equal(goldRes.count, 1);
  assert.equal(JSON.parse((await readFile(outGold, 'utf8')).trim()).signals.tier, 'gold');
});

test('Milestone 4 (v0.1.23): preference-pair task-lineage filtering, compaction/rollback context alignment, and deduplicated trajectory assistant payloads', () => {
  // 1. Unrelated follow-up after /undo must NOT produce a bogus user_undo preference pair
  const unrelatedUndoEvents = [
    { schema: auditSchemaVersion, sessionId: 'p-unrel', ts: '2026-04-06T00:00:00Z', type: 'session.start', data: { systemInstruction: 'SYS', model: 'm' } },
    { schema: auditSchemaVersion, sessionId: 'p-unrel', ts: '2026-04-06T00:00:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Refactor auth middleware in app.js' }] } },
    { schema: auditSchemaVersion, sessionId: 'p-unrel', ts: '2026-04-06T00:00:02Z', type: 'model.response', turnId: 1, round: 1, data: { text: '', toolCalls: [{ id: 'e1', name: 'edit_file', args: { path: 'app.js' } }] } },
    { schema: auditSchemaVersion, sessionId: 'p-unrel', ts: '2026-04-06T00:00:03Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'edit_file', callId: 'e1', path: 'app.js', status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 'p-unrel', ts: '2026-04-06T00:00:04Z', type: 'turn.patch', turnId: 1, data: { files: [{ path: 'app.js', change: 'modified' }] } },
    { schema: auditSchemaVersion, sessionId: 'p-unrel', ts: '2026-04-06T00:00:05Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Edited app.js' } },
    { schema: auditSchemaVersion, sessionId: 'p-unrel', ts: '2026-04-06T00:00:06Z', type: 'turn.undo', turnId: 1, data: { undoneTurnId: 1, files: [{ path: 'app.js', action: 'restored' }] } },
    { schema: auditSchemaVersion, sessionId: 'p-unrel', ts: '2026-04-06T00:00:07Z', type: 'turn.start', turnId: 2, data: { parts: [{ text: 'What is the weather in Tokyo?' }] } },
    { schema: auditSchemaVersion, sessionId: 'p-unrel', ts: '2026-04-06T00:00:08Z', type: 'model.response', turnId: 2, round: 1, data: { text: 'I cannot check live weather.', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 'p-unrel', ts: '2026-04-06T00:00:09Z', type: 'turn.end', turnId: 2, data: { status: 'completed', finalReply: 'I cannot check live weather.' } },
  ];
  assert.equal(buildPreferencePairs(unrelatedUndoEvents).filter(p => p.source === 'user_undo').length, 0, 'unrelated follow-up after /undo must not emit user_undo pair');

  // 2. Shared-file retry after /undo emits high-confidence user_undo pair with lineage metadata
  const sharedFileUndoEvents = [
    ...unrelatedUndoEvents.slice(0, 7),
    { schema: auditSchemaVersion, sessionId: 'p-shared', ts: '2026-04-06T00:00:07Z', type: 'turn.start', turnId: 2, data: { parts: [{ text: 'Keep middleware synchronous in app.js' }] } },
    { schema: auditSchemaVersion, sessionId: 'p-shared', ts: '2026-04-06T00:00:08Z', type: 'model.response', turnId: 2, round: 1, data: { text: '', toolCalls: [{ id: 'e2', name: 'edit_file', args: { path: 'app.js' } }] } },
    { schema: auditSchemaVersion, sessionId: 'p-shared', ts: '2026-04-06T00:00:09Z', type: 'tool.result', turnId: 2, round: 1, callIndex: 0, data: { tool: 'edit_file', callId: 'e2', path: 'app.js', status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 'p-shared', ts: '2026-04-06T00:00:10Z', type: 'turn.patch', turnId: 2, data: { files: [{ path: 'app.js', change: 'modified' }] } },
    { schema: auditSchemaVersion, sessionId: 'p-shared', ts: '2026-04-06T00:00:11Z', type: 'turn.end', turnId: 2, data: { status: 'completed', finalReply: 'Updated synchronously.' } },
  ].map(e => ({ ...e, sessionId: 'p-shared' }));
  const sharedPairs = buildPreferencePairs(sharedFileUndoEvents).filter(p => p.source === 'user_undo');
  assert.equal(sharedPairs.length, 1);
  assert.equal(sharedPairs[0].lineage.reason, 'shared_files');
  assert.deepEqual(sharedPairs[0].lineage.sharedFiles, ['app.js']);
  assert.equal(sharedPairs[0].lineage.confidence, 'high');

  // 3. Preference-pair contextMessages replays compaction and rolls back failed turns just like exact trajectories
  const replayPrefEvents = [
    { schema: auditSchemaVersion, sessionId: 'p-ctx', ts: '2026-04-06T00:01:00Z', type: 'session.start', data: { systemInstruction: 'SYS', model: 'm' } },
    { schema: auditSchemaVersion, sessionId: 'p-ctx', ts: '2026-04-06T00:01:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Old turn 1' }] } },
    { schema: auditSchemaVersion, sessionId: 'p-ctx', ts: '2026-04-06T00:01:02Z', type: 'model.response', turnId: 1, round: 1, data: { text: 'Old reply 1', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 'p-ctx', ts: '2026-04-06T00:01:03Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Old reply 1' } },
    { schema: auditSchemaVersion, sessionId: 'p-ctx', ts: '2026-04-06T00:01:04Z', type: 'context.compressed', data: { mode: 'manual', summary: 'COMPACTED_SUMMARY_V1', keptMessages: [] } },
    // Failed turn 2 that rolls back completely
    { schema: auditSchemaVersion, sessionId: 'p-ctx', ts: '2026-04-06T00:01:05Z', type: 'turn.start', turnId: 2, data: { parts: [{ text: 'FAILED_ROLLED_BACK_PROMPT' }] } },
    { schema: auditSchemaVersion, sessionId: 'p-ctx', ts: '2026-04-06T00:01:06Z', type: 'turn.end', turnId: 2, data: { status: 'error', preservedProgress: false, error: 'network' } },
    // Steered turn 3 -> contextMessages must contain COMPACTED_SUMMARY_V1 and MUST NOT contain Old turn 1 or FAILED_ROLLED_BACK_PROMPT
    { schema: auditSchemaVersion, sessionId: 'p-ctx', ts: '2026-04-06T00:01:07Z', type: 'turn.start', turnId: 3, data: { parts: [{ text: 'Implement feature' }] } },
    { schema: auditSchemaVersion, sessionId: 'p-ctx', ts: '2026-04-06T00:01:08Z', type: 'model.response', turnId: 3, round: 1, data: { text: 'Wrong plan', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 'p-ctx', ts: '2026-04-06T00:01:09Z', type: 'turn.steer', turnId: 3, round: 1, data: { notes: ['Use async helper'] } },
    { schema: auditSchemaVersion, sessionId: 'p-ctx', ts: '2026-04-06T00:01:10Z', type: 'model.response', turnId: 3, round: 2, data: { text: 'Used async helper', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 'p-ctx', ts: '2026-04-06T00:01:11Z', type: 'turn.end', turnId: 3, data: { status: 'completed', finalReply: 'Used async helper' } },
  ];
  const steerPairs = buildPreferencePairs(replayPrefEvents).filter(p => p.source === 'human_steer');
  assert.equal(steerPairs.length, 1);
  const ctxText = JSON.stringify(steerPairs[0].contextMessages);
  assert.ok(ctxText.includes('COMPACTED_SUMMARY_V1'), 'preference contextMessages must replay compaction summary');
  assert.equal(ctxText.includes('Old turn 1'), false, 'preference contextMessages must drop pre-compaction turns');
  assert.equal(ctxText.includes('FAILED_ROLLED_BACK_PROMPT'), false, 'preference contextMessages must drop rolled-back failed turns');

  // 4. Deduplicated exported assistant payloads: canonical parts/reasoningDetails omitted; non-trivial signatures/summaries preserved compactly
  const dedupEvents = [
    { schema: auditSchemaVersion, sessionId: 't-dedup', ts: '2026-04-06T00:02:00Z', type: 'session.start', data: { systemInstruction: 'SYS', model: 'm' } },
    { schema: auditSchemaVersion, sessionId: 't-dedup', ts: '2026-04-06T00:02:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Write big file' }] } },
    // Round 1: canonical thought -> text -> functionCall + matching plain reasoning.text -> parts & reasoningDetails omitted!
    {
      schema: auditSchemaVersion,
      sessionId: 't-dedup',
      ts: '2026-04-06T00:02:02Z',
      type: 'model.response',
      turnId: 1,
      round: 1,
      data: {
        thoughts: 'Plan write',
        text: 'Writing file.',
        reasoningDetails: [{ type: 'reasoning.text', text: 'Plan write' }],
        parts: [
          { thought: true, text: 'Plan write' },
          { text: 'Writing file.' },
          { functionCall: { id: 'w1', name: 'write_file', args: { path: 'big.js', content: 'A'.repeat(2000) } } },
        ],
        toolCalls: [{ id: 'w1', name: 'write_file', args: { path: 'big.js', content: 'A'.repeat(2000) } }],
      },
    },
    { schema: auditSchemaVersion, sessionId: 't-dedup', ts: '2026-04-06T00:02:03Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'write_file', callId: 'w1', status: 'ok' } },
    // Round 2: non-trivial thoughtSignature + distinct reasoning.summary -> compact parts & reasoningDetails preserved without duplicating args!
    {
      schema: auditSchemaVersion,
      sessionId: 't-dedup',
      ts: '2026-04-06T00:02:04Z',
      type: 'model.response',
      turnId: 1,
      round: 2,
      data: {
        thoughts: 'Deep thought',
        text: 'Checking again.',
        reasoningDetails: [{ type: 'reasoning.summary', summary: 'Summary note' }],
        parts: [
          { thought: true, text: 'Deep thought', thoughtSignature: { omitted: true, sha256: 'abc' } },
          { functionCall: { id: 'r1', name: 'read_file', args: { path: 'big.js' } } },
          { text: 'Checking again.' },
        ],
        toolCalls: [{ id: 'r1', name: 'read_file', args: { path: 'big.js' } }],
      },
    },
    { schema: auditSchemaVersion, sessionId: 't-dedup', ts: '2026-04-06T00:02:05Z', type: 'tool.result', turnId: 1, round: 2, callIndex: 0, data: { tool: 'read_file', callId: 'r1', status: 'ok', result: { text: 'ok' } } },
    { schema: auditSchemaVersion, sessionId: 't-dedup', ts: '2026-04-06T00:02:06Z', type: 'subagent.trace', turnId: 1, round: 2, data: { question: 'check', truncated: true, messages: [{ role: 'assistant', content: 'cut', truncated: true }] } },
    { schema: auditSchemaVersion, sessionId: 't-dedup', ts: '2026-04-06T00:02:07Z', type: 'model.response', turnId: 1, round: 3, data: { text: 'All done', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 't-dedup', ts: '2026-04-06T00:02:08Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'All done' } },
  ];
  const [dedupTraj] = buildTrajectories(dedupEvents);
  const assistants = dedupTraj.messages.filter(m => m.role === 'assistant');
  assert.equal(assistants[0].parts, undefined, 'canonical assistant message should omit redundant parts');
  assert.equal(assistants[0].reasoningDetails, undefined, 'identical plain reasoning.text detail should be omitted');
  assert.equal(assistants[0].reasoning, 'Plan write');
  assert.ok(assistants[0].tool_calls[0].function.arguments.includes('AAAA'));
  assert.ok(Array.isArray(assistants[1].parts), 'non-trivial interleaved/signature parts must be preserved');
  assert.equal(assistants[1].parts[1].functionCall.args, undefined, 'compact parts must not duplicate tool_calls args');
  assert.equal(assistants[1].parts[1].functionCall.argsInToolCalls, true);
  assert.ok(Array.isArray(assistants[1].reasoningDetails) && assistants[1].reasoningDetails[0].summary === 'Summary note');
  assert.equal(dedupTraj.signals.hadSubagentTruncation, true);
  assert.equal(dedupTraj.subagentTraces[0].truncated, true);
});

test('Milestone 5 (v0.1.23): P0-1/P1-1 redaction edge cases, P1-2 verifier hardening, P1-3/P1-4 strict validation/export gates, and P1-7 large-file snapshot hashing', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-m5-audit-a-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 1. P0-1 & P1-1: Every reported credential leak redacted & idempotent, every source-code line preserved
  const mustRedact = [
    ['AWS_SECRET_ACCESS_KEY=/' + 'A'.repeat(39), 'A'.repeat(39)],
    ['password=x', 'password=x'],
    ['PASSWORD = hunter', 'hunter'],
    ['password=p@ss(w0rd)', 'p@ss(w0rd)'],
    ['Cookie: a="secret"; sid=abcdef', 'secret'],
    ['Cookie: a="secret"; sid=abcdef', 'abcdef'],
    ['Set-Cookie: id="secret"; Path=/', 'secret'],
    ['Server=db;User Id=sa;Pwd="ab";', '"ab"'],
    ['Server=db;Pwd=abc.def;', 'abc.def'],
    ['redis://:supersecret@host', 'supersecret'],
    ['Basic YTpi', 'YTpi'],
    ['{"password":"hunter2', 'hunter2'],
  ];
  for (const [sample, secret] of mustRedact) {
    const r1 = sanitizeValue(sample);
    const r2 = sanitizeValue(r1);
    assert.equal(r1.includes(secret), false, `expected secret redacted in ${sample}, got ${r1}`);
    assert.equal(r2, r1, `expected idempotent redaction for ${sample}`);
  }
  const mustPreserve = [
    'const password = input;',
    'const pwd = cwd;',
    'if (password === other) return;',
    'password: string',
    'const o = {token: value};',
    'Basic authentication is required',
  ];
  for (const line of mustPreserve) {
    assert.equal(sanitizeValue(line), line, `source code must not be corrupted: ${line}`);
  }
  const idemSample = 'Pwd=abc API_KEY=12345abc12345abc12345abc;';
  assert.equal(sanitizeValue(sanitizeValue(idemSample)), sanitizeValue(idemSample));

  // 2. P1-2: Quoted/alternate non-verifying flags, git diff -- --check pathspec, and failing earlier-statement verifier invalidation
  for (const falsePos of ['pytest "--help"', 'npx tsc -v', 'npx jest --listTests', 'git diff -- --check']) {
    const evs = [
      { schema: auditSchemaVersion, sessionId: 'v-fp', seq: 1, ts: '2026-04-06T00:00:00Z', type: 'session.start', data: { model: 'm' } },
      { schema: auditSchemaVersion, sessionId: 'v-fp', seq: 2, ts: '2026-04-06T00:00:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Edit and check' }] } },
      { schema: auditSchemaVersion, sessionId: 'v-fp', seq: 3, ts: '2026-04-06T00:00:02Z', type: 'model.response', turnId: 1, round: 1, data: { text: '', toolCalls: [{ id: 'c1', name: 'edit_file', args: { path: 'a.js' } }, { id: 'c2', name: 'shell', args: { command: falsePos } }] } },
      { schema: auditSchemaVersion, sessionId: 'v-fp', seq: 4, ts: '2026-04-06T00:00:03Z', type: 'file.changes', turnId: 1, round: 1, callIndex: 0, data: { tool: 'edit_file', files: [{ path: 'a.js', change: 'modified' }] } },
      { schema: auditSchemaVersion, sessionId: 'v-fp', seq: 5, ts: '2026-04-06T00:00:04Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'edit_file', callId: 'c1', status: 'ok' } },
      { schema: auditSchemaVersion, sessionId: 'v-fp', seq: 6, ts: '2026-04-06T00:00:05Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 1, data: { tool: 'shell', callId: 'c2', command: falsePos, exitCode: 0, status: 'ok' } },
      { schema: auditSchemaVersion, sessionId: 'v-fp', seq: 7, ts: '2026-04-06T00:00:06Z', type: 'model.response', turnId: 1, round: 2, data: { text: 'Done.', toolCalls: [] } },
      { schema: auditSchemaVersion, sessionId: 'v-fp', seq: 8, ts: '2026-04-06T00:00:07Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Done.' } },
    ];
    const [tr] = buildTrajectories(evs);
    assert.equal(tr.signals.verifiedAfterLastEdit, false, `${falsePos} must NOT verify`);
    assert.notEqual(tr.signals.tier, 'gold', `${falsePos} must NOT qualify as gold`);
  }
  for (const failingCompound of ['npm test; exit $?', 'set -e; npm test; echo done']) {
    const evs = [
      { schema: auditSchemaVersion, sessionId: 'v-inv', seq: 1, ts: '2026-04-06T00:01:00Z', type: 'session.start', data: { model: 'm' } },
      { schema: auditSchemaVersion, sessionId: 'v-inv', seq: 2, ts: '2026-04-06T00:01:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Edit and test' }] } },
      { schema: auditSchemaVersion, sessionId: 'v-inv', seq: 3, ts: '2026-04-06T00:01:02Z', type: 'model.response', turnId: 1, round: 1, data: { text: '', toolCalls: [{ id: 'c1', name: 'edit_file', args: { path: 'a.js' } }, { id: 'c2', name: 'shell', args: { command: 'npm test' } }, { id: 'c3', name: 'shell', args: { command: failingCompound } }] } },
      { schema: auditSchemaVersion, sessionId: 'v-inv', seq: 4, ts: '2026-04-06T00:01:03Z', type: 'file.changes', turnId: 1, round: 1, callIndex: 0, data: { tool: 'edit_file', files: [{ path: 'a.js', change: 'modified' }] } },
      { schema: auditSchemaVersion, sessionId: 'v-inv', seq: 5, ts: '2026-04-06T00:01:04Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'edit_file', callId: 'c1', status: 'ok' } },
      { schema: auditSchemaVersion, sessionId: 'v-inv', seq: 6, ts: '2026-04-06T00:01:05Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 1, data: { tool: 'shell', callId: 'c2', command: 'npm test', exitCode: 0, status: 'ok' } },
      { schema: auditSchemaVersion, sessionId: 'v-inv', seq: 7, ts: '2026-04-06T00:01:06Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 2, data: { tool: 'shell', callId: 'c3', command: failingCompound, exitCode: 1, status: 'error' } },
      { schema: auditSchemaVersion, sessionId: 'v-inv', seq: 8, ts: '2026-04-06T00:01:07Z', type: 'model.response', turnId: 1, round: 2, data: { text: 'Failed.', toolCalls: [] } },
      { schema: auditSchemaVersion, sessionId: 'v-inv', seq: 9, ts: '2026-04-06T00:01:08Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Failed.' } },
    ];
    const [tr] = buildTrajectories(evs);
    assert.equal(tr.signals.verifiedAfterLastEdit, false, `failing "${failingCompound}" must invalidate prior verification`);
  }

  // 3. P1-3: Duplicate tool calls, duplicate tool results, and missing seq 1 (session.start) fail structurallyValid
  const dupResultEvents = [
    { schema: auditSchemaVersion, sessionId: 's-dupr', seq: 1, ts: '2026-04-06T00:02:00Z', type: 'session.start', data: { model: 'm' } },
    { schema: auditSchemaVersion, sessionId: 's-dupr', seq: 2, ts: '2026-04-06T00:02:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Test' }] } },
    { schema: auditSchemaVersion, sessionId: 's-dupr', seq: 3, ts: '2026-04-06T00:02:02Z', type: 'model.response', turnId: 1, round: 1, data: { text: '', toolCalls: [{ id: 'c1', name: 'shell', args: { command: 'npm test' } }] } },
    { schema: auditSchemaVersion, sessionId: 's-dupr', seq: 4, ts: '2026-04-06T00:02:03Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'shell', callId: 'c1', command: 'npm test', exitCode: 0, status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 's-dupr', seq: 5, ts: '2026-04-06T00:02:04Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 1, data: { tool: 'shell', callId: 'c1', command: 'npm test', exitCode: 0, status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 's-dupr', seq: 6, ts: '2026-04-06T00:02:05Z', type: 'model.response', turnId: 1, round: 2, data: { text: 'Ok.', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 's-dupr', seq: 7, ts: '2026-04-06T00:02:06Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Ok.' } },
  ];
  const [dupResTraj] = buildTrajectories(dupResultEvents);
  assert.equal(dupResTraj.signals.structurallyValid, false);
  assert.equal(dupResTraj.signals.duplicateToolResults, 1);

  const dupCallEvents = [
    { schema: auditSchemaVersion, sessionId: 's-dupc', seq: 1, ts: '2026-04-06T00:02:00Z', type: 'session.start', data: { model: 'm' } },
    { schema: auditSchemaVersion, sessionId: 's-dupc', seq: 2, ts: '2026-04-06T00:02:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Test' }] } },
    { schema: auditSchemaVersion, sessionId: 's-dupc', seq: 3, ts: '2026-04-06T00:02:02Z', type: 'model.response', turnId: 1, round: 1, data: { text: '', toolCalls: [{ id: 'c1', name: 'shell', args: { command: 'npm test' } }, { id: 'c1', name: 'shell', args: { command: 'npm test' } }] } },
    { schema: auditSchemaVersion, sessionId: 's-dupc', seq: 4, ts: '2026-04-06T00:02:03Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'shell', callId: 'c1', command: 'npm test', exitCode: 0, status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 's-dupc', seq: 5, ts: '2026-04-06T00:02:04Z', type: 'model.response', turnId: 1, round: 2, data: { text: 'Ok.', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 's-dupc', seq: 6, ts: '2026-04-06T00:02:05Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Ok.' } },
  ];
  const [dupCallTraj] = buildTrajectories(dupCallEvents);
  assert.equal(dupCallTraj.signals.structurallyValid, false);
  assert.equal(dupCallTraj.signals.duplicateToolCalls, 1);
  assert.equal(dupCallTraj.signals.missingToolResults, 1);

  const missingHeadEvents = [
    { schema: auditSchemaVersion, sessionId: 's-nohead', seq: 2, ts: '2026-04-06T00:02:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Hi' }] } },
    { schema: auditSchemaVersion, sessionId: 's-nohead', seq: 3, ts: '2026-04-06T00:02:02Z', type: 'model.response', turnId: 1, round: 1, data: { text: 'Hello.', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 's-nohead', seq: 4, ts: '2026-04-06T00:02:03Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Hello.' } },
    { schema: auditSchemaVersion, sessionId: 's-nohead', seq: 5, ts: '2026-04-06T00:02:04Z', type: 'turn.annotation', turnId: 1, data: { label: 'good' } },
  ];
  const [noHeadTraj] = buildTrajectories(missingHeadEvents);
  assert.equal(noHeadTraj.signals.hasSequenceGap, true);
  assert.equal(noHeadTraj.signals.structurallyValid, false);
  assert.notEqual(noHeadTraj.signals.tier, 'gold');

  // 4. P1-4: Strict export gates (empty response, review issues, subagent truncation, rawTruncated, incomplete/cancelled verifiedOnly, unsupported filter combos)
  const gateDir = join(dir, 'gates');
  await mkdir(gateDir, { recursive: true });
  const writeLog = (name, evs) => writeFile(join(gateDir, name), evs.map(e => JSON.stringify(e)).join('\n') + '\n');
  // Empty assistant response + good annotation
  await writeLog('empty-good.jsonl', [
    { schema: auditSchemaVersion, sessionId: 'g-empty', seq: 1, ts: '2026-04-06T00:03:00Z', type: 'session.start', data: { model: 'm' } },
    { schema: auditSchemaVersion, sessionId: 'g-empty', seq: 2, ts: '2026-04-06T00:03:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Say hi' }] } },
    { schema: auditSchemaVersion, sessionId: 'g-empty', seq: 3, ts: '2026-04-06T00:03:02Z', type: 'model.response', turnId: 1, round: 1, data: { text: '', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 'g-empty', seq: 4, ts: '2026-04-06T00:03:03Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: '' } },
    { schema: auditSchemaVersion, sessionId: 'g-empty', seq: 5, ts: '2026-04-06T00:03:04Z', type: 'turn.annotation', turnId: 1, data: { label: 'good' } },
  ]);
  // Verified edit but final review verdict is issues
  await writeLog('review-issues.jsonl', [
    { schema: auditSchemaVersion, sessionId: 'g-issues', seq: 1, ts: '2026-04-06T00:03:00Z', type: 'session.start', data: { model: 'm' } },
    { schema: auditSchemaVersion, sessionId: 'g-issues', seq: 2, ts: '2026-04-06T00:03:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Edit' }] } },
    { schema: auditSchemaVersion, sessionId: 'g-issues', seq: 3, ts: '2026-04-06T00:03:02Z', type: 'model.response', turnId: 1, round: 1, data: { text: '', toolCalls: [{ id: 'c1', name: 'edit_file', args: { path: 'a.js' } }, { id: 'c2', name: 'shell', args: { command: 'npm test' } }] } },
    { schema: auditSchemaVersion, sessionId: 'g-issues', seq: 4, ts: '2026-04-06T00:03:03Z', type: 'file.changes', turnId: 1, round: 1, callIndex: 0, data: { tool: 'edit_file', files: [{ path: 'a.js', change: 'modified' }] } },
    { schema: auditSchemaVersion, sessionId: 'g-issues', seq: 5, ts: '2026-04-06T00:03:04Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'edit_file', callId: 'c1', status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 'g-issues', seq: 6, ts: '2026-04-06T00:03:05Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 1, data: { tool: 'shell', callId: 'c2', command: 'npm test', exitCode: 0, status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 'g-issues', seq: 7, ts: '2026-04-06T00:03:06Z', type: 'model.response', turnId: 1, round: 2, data: { text: 'Done.', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 'g-issues', seq: 8, ts: '2026-04-06T00:03:07Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Done.' } },
    { schema: auditSchemaVersion, sessionId: 'g-issues', seq: 9, ts: '2026-04-06T00:03:08Z', type: 'review.result', data: { verdict: 'issues', text: 'Bug remains' } },
  ]);
  // Verified edit missing turn.end (incomplete)
  await writeLog('verified-incomplete.jsonl', [
    { schema: auditSchemaVersion, sessionId: 'g-inc', seq: 1, ts: '2026-04-06T00:03:00Z', type: 'session.start', data: { model: 'm' } },
    { schema: auditSchemaVersion, sessionId: 'g-inc', seq: 2, ts: '2026-04-06T00:03:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Edit' }] } },
    { schema: auditSchemaVersion, sessionId: 'g-inc', seq: 3, ts: '2026-04-06T00:03:02Z', type: 'model.response', turnId: 1, round: 1, data: { text: '', toolCalls: [{ id: 'c1', name: 'edit_file', args: { path: 'a.js' } }, { id: 'c2', name: 'shell', args: { command: 'npm test' } }] } },
    { schema: auditSchemaVersion, sessionId: 'g-inc', seq: 4, ts: '2026-04-06T00:03:03Z', type: 'file.changes', turnId: 1, round: 1, callIndex: 0, data: { tool: 'edit_file', files: [{ path: 'a.js', change: 'modified' }] } },
    { schema: auditSchemaVersion, sessionId: 'g-inc', seq: 5, ts: '2026-04-06T00:03:04Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'edit_file', callId: 'c1', status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 'g-inc', seq: 6, ts: '2026-04-06T00:03:05Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 1, data: { tool: 'shell', callId: 'c2', command: 'npm test', exitCode: 0, status: 'ok' } },
  ]);
  // Verified edit + cancelled turn
  await writeLog('verified-cancelled.jsonl', [
    { schema: auditSchemaVersion, sessionId: 'g-canc', seq: 1, ts: '2026-04-06T00:03:00Z', type: 'session.start', data: { model: 'm' } },
    { schema: auditSchemaVersion, sessionId: 'g-canc', seq: 2, ts: '2026-04-06T00:03:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Edit' }] } },
    { schema: auditSchemaVersion, sessionId: 'g-canc', seq: 3, ts: '2026-04-06T00:03:02Z', type: 'model.response', turnId: 1, round: 1, data: { text: '', toolCalls: [{ id: 'c1', name: 'edit_file', args: { path: 'a.js' } }, { id: 'c2', name: 'shell', args: { command: 'npm test' } }] } },
    { schema: auditSchemaVersion, sessionId: 'g-canc', seq: 4, ts: '2026-04-06T00:03:03Z', type: 'file.changes', turnId: 1, round: 1, callIndex: 0, data: { tool: 'edit_file', files: [{ path: 'a.js', change: 'modified' }] } },
    { schema: auditSchemaVersion, sessionId: 'g-canc', seq: 5, ts: '2026-04-06T00:03:04Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'edit_file', callId: 'c1', status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 'g-canc', seq: 6, ts: '2026-04-06T00:03:05Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 1, data: { tool: 'shell', callId: 'c2', command: 'npm test', exitCode: 0, status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 'g-canc', seq: 7, ts: '2026-04-06T00:03:06Z', type: 'turn.end', turnId: 1, data: { status: 'cancelled', preservedProgress: true } },
  ]);
  // Verified edit with truncated subagent + rawTruncated tool call
  await writeLog('subagent-trunc.jsonl', [
    { schema: auditSchemaVersion, sessionId: 'g-subt', seq: 1, ts: '2026-04-06T00:03:00Z', type: 'session.start', data: { model: 'm' } },
    { schema: auditSchemaVersion, sessionId: 'g-subt', seq: 2, ts: '2026-04-06T00:03:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Edit' }] } },
    { schema: auditSchemaVersion, sessionId: 'g-subt', seq: 3, ts: '2026-04-06T00:03:02Z', type: 'model.response', turnId: 1, round: 1, data: { text: '', toolCalls: [{ id: 'c1', name: 'edit_file', args: { path: 'a.js' }, rawTruncated: true }, { id: 'c2', name: 'shell', args: { command: 'npm test' } }] } },
    { schema: auditSchemaVersion, sessionId: 'g-subt', seq: 4, ts: '2026-04-06T00:03:03Z', type: 'file.changes', turnId: 1, round: 1, callIndex: 0, data: { tool: 'edit_file', files: [{ path: 'a.js', change: 'modified' }] } },
    { schema: auditSchemaVersion, sessionId: 'g-subt', seq: 5, ts: '2026-04-06T00:03:04Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'edit_file', callId: 'c1', status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 'g-subt', seq: 6, ts: '2026-04-06T00:03:05Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 1, data: { tool: 'shell', callId: 'c2', command: 'npm test', exitCode: 0, status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 'g-subt', seq: 7, ts: '2026-04-06T00:03:06Z', type: 'subagent.trace', turnId: 1, round: 1, data: { question: 'q', truncated: true, messages: [] } },
    { schema: auditSchemaVersion, sessionId: 'g-subt', seq: 8, ts: '2026-04-06T00:03:07Z', type: 'model.response', turnId: 1, round: 2, data: { text: 'Done.', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 'g-subt', seq: 9, ts: '2026-04-06T00:03:08Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Done.' } },
  ]);

  const goldRes = await exportAuditFile(gateDir, { format: 'trajectories', goldOnly: true });
  assert.equal(goldRes.count, 0, 'none of the defective fixtures may pass --gold-only');
  const verRes = await exportAuditFile(gateDir, { format: 'trajectories', verifiedOnly: true });
  assert.deepEqual(verRes.records.map(r => r.sessionId), ['g-issues'], 'incomplete, cancelled, and truncated verified trajectories must be excluded by --verified-only');
  await assert.rejects(exportAuditFile(gateDir, { format: 'shell', goldOnly: true }), /Unsupported filter/i);
  await assert.rejects(exportAuditFile(gateDir, { format: 'edit-steps', verifiedOnly: true }), /Unsupported filter/i);
  await assert.rejects(exportAuditFile(gateDir, { format: 'preference', onlyCompleted: true }), /Unsupported filter/i);

  // 5. P1-7: diffWorkspaceSnapshots detects same-size >256KiB file edits via SHA-256
  const gitRepo = join(dir, 'git-large');
  await mkdir(gitRepo, { recursive: true });
  const execFileAsync = (cmd, args, cwd) => new Promise((res, rej) => {
    execFile(cmd, args, { cwd }, (err, stdout) => err ? rej(err) : res(stdout));
  });
  await execFileAsync('git', ['init'], gitRepo);
  await execFileAsync('git', ['config', 'user.email', 't@example.com'], gitRepo);
  await execFileAsync('git', ['config', 'user.name', 'Test'], gitRepo);
  const bigPath = join(gitRepo, 'large.txt');
  await writeFile(bigPath, 'A'.repeat(300_000));
  await execFileAsync('git', ['add', 'large.txt'], gitRepo);
  await execFileAsync('git', ['commit', '-m', 'init'], gitRepo);
  const snapBefore = await captureWorkspaceSnapshot(gitRepo);
  await writeFile(bigPath, 'B'.repeat(300_000));
  const snapAfter = await captureWorkspaceSnapshot(gitRepo);
  const bigDiff = await diffWorkspaceSnapshots(snapBefore, snapAfter);
  assert.equal(bigDiff.hasChanges, true, 'same-size >256KiB edit with different SHA-256 must be detected');
  assert.equal(bigDiff.files.length, 1);
  assert.equal(bigDiff.files[0].path, 'large.txt');
  assert.equal(bigDiff.files[0].tooLarge, true);
  assert.notEqual(bigDiff.files[0].beforeSha256, bigDiff.files[0].afterSha256);
});

test('Milestone 5 (v0.1.23): P1-5 resume snapshot/rollback, P1-8 preference parity, P1-9 undo lineage, P2-1 metadata dedup, and P2-2 superseded summary listing', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-m5-audit-b-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 1. P1-5: loadAuditSessionContext restores recorded restoredContents without parent file, propagates pausedContentOmitted, and ignores rolled-back inline compression
  const resumeMissingParentFile = join(dir, 'resume-missing.jsonl');
  await writeFile(resumeMissingParentFile, [
    {
      schema: auditSchemaVersion,
      sessionId: 'm5-res-1',
      ts: '2026-04-06T01:00:00Z',
      type: 'session.start',
      data: {
        model: 'm',
        environment: { workspace: dir },
        resumedFrom: { filePath: join(dir, 'does-not-exist.jsonl'), turnsRestored: 1, pausedContentOmitted: true },
        restoredContents: [
          { role: 'user', parts: [{ text: 'Prior question' }] },
          { role: 'model', parts: [{ text: 'Prior answer' }] },
        ],
      },
    },
    { schema: auditSchemaVersion, sessionId: 'm5-res-1', ts: '2026-04-06T01:00:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Follow up' }] } },
    { schema: auditSchemaVersion, sessionId: 'm5-res-1', ts: '2026-04-06T01:00:02Z', type: 'model.response', turnId: 1, round: 1, data: { text: 'Follow up reply', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 'm5-res-1', ts: '2026-04-06T01:00:03Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Follow up reply' } },
    // Rolled-back turn 2 with inline compression
    { schema: auditSchemaVersion, sessionId: 'm5-res-1', ts: '2026-04-06T01:00:04Z', type: 'turn.start', turnId: 2, data: { parts: [{ text: 'Doomed prompt' }] } },
    { schema: auditSchemaVersion, sessionId: 'm5-res-1', ts: '2026-04-06T01:00:05Z', type: 'context.compressed', turnId: 2, data: { mode: 'inline', summary: 'UNCOMMITTED_SUMMARY' } },
    { schema: auditSchemaVersion, sessionId: 'm5-res-1', ts: '2026-04-06T01:00:06Z', type: 'turn.end', turnId: 2, data: { status: 'error', preservedProgress: false, error: 'boom' } },
  ].map(e => JSON.stringify(e)).join('\n') + '\n');

  const loadedRes = await loadAuditSessionContext(resumeMissingParentFile, { workspace: dir });
  const loadedJson = JSON.stringify(loadedRes.context.contents);
  assert.match(loadedJson, /Prior question/);
  assert.match(loadedJson, /Prior answer/);
  assert.match(loadedJson, /Follow up reply/);
  assert.equal(loadedRes.pausedContentOmitted, true, 'pausedContentOmitted must propagate from resumedFrom');
  assert.equal(loadedJson.includes('UNCOMMITTED_SUMMARY'), false, 'rolled-back inline summary must not leak on resume');
  assert.equal(loadedJson.includes('Doomed prompt'), false, 'rolled-back turn must not leak on resume');

  // 2. P1-8: buildPreferencePairs handles mid-turn pause (no turnId), context.pruned, pre-round-1 inline compression, and legacy missing resume
  const prefPausedEvents = [
    { schema: auditSchemaVersion, sessionId: 'p-midpause', ts: '2026-04-06T01:01:00Z', type: 'session.start', data: { model: 'm' } },
    { schema: auditSchemaVersion, sessionId: 'p-midpause', ts: '2026-04-06T01:01:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Fix bug' }] } },
    { schema: auditSchemaVersion, sessionId: 'p-midpause', ts: '2026-04-06T01:01:02Z', type: 'model.response', turnId: 1, round: 1, data: { text: '', toolCalls: [{ id: 'r1', name: 'read_file', args: { path: 'a.js' } }] } },
    { schema: auditSchemaVersion, sessionId: 'p-midpause', ts: '2026-04-06T01:01:03Z', type: 'audit.paused', data: {} },
    { schema: auditSchemaVersion, sessionId: 'p-midpause', ts: '2026-04-06T01:01:04Z', type: 'turn.steer', turnId: 1, round: 1, data: { notes: ['Use helper'] } },
    { schema: auditSchemaVersion, sessionId: 'p-midpause', ts: '2026-04-06T01:01:05Z', type: 'model.response', turnId: 1, round: 2, data: { text: 'Fixed with helper', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 'p-midpause', ts: '2026-04-06T01:01:06Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Fixed with helper' } },
  ];
  assert.equal(buildPreferencePairs(prefPausedEvents).length, 0, 'mid-turn audit.paused without turnId must suppress human_steer pair');

  const prefPruneAndInlineEvents = [
    { schema: auditSchemaVersion, sessionId: 'p-sync', ts: '2026-04-06T01:02:00Z', type: 'session.start', data: { model: 'm' } },
    { schema: auditSchemaVersion, sessionId: 'p-sync', ts: '2026-04-06T01:02:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Read file' }] } },
    { schema: auditSchemaVersion, sessionId: 'p-sync', ts: '2026-04-06T01:02:02Z', type: 'model.response', turnId: 1, round: 1, data: { text: '', toolCalls: [{ id: 't1', name: 'read_file', args: { path: 'a.js' } }] } },
    { schema: auditSchemaVersion, sessionId: 'p-sync', ts: '2026-04-06T01:02:03Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'read_file', callId: 't1', status: 'ok', result: { text: 'ORIGINAL_CONTENT' } } },
    { schema: auditSchemaVersion, sessionId: 'p-sync', ts: '2026-04-06T01:02:04Z', type: 'model.response', turnId: 1, round: 2, data: { text: 'Read done', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 'p-sync', ts: '2026-04-06T01:02:05Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Read done' } },
    { schema: auditSchemaVersion, sessionId: 'p-sync', ts: '2026-04-06T01:02:06Z', type: 'context.pruned', data: { prunedCount: 1, prunedItems: [{ toolCallId: 't1', tool: 'read_file', response: { text: 'PRUNED_CONTENT' } }] } },
    { schema: auditSchemaVersion, sessionId: 'p-sync', ts: '2026-04-06T01:02:07Z', type: 'turn.start', turnId: 2, data: { parts: [{ text: 'Apply fix' }] } },
    { schema: auditSchemaVersion, sessionId: 'p-sync', ts: '2026-04-06T01:02:08Z', type: 'context.compressed', turnId: 2, data: { mode: 'inline', summary: 'INLINE_SUMMARY_BEFORE_R1' } },
    { schema: auditSchemaVersion, sessionId: 'p-sync', ts: '2026-04-06T01:02:09Z', type: 'model.response', turnId: 2, round: 1, data: { text: 'Draft 1', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 'p-sync', ts: '2026-04-06T01:02:10Z', type: 'turn.steer', turnId: 2, round: 1, data: { notes: ['Make it concise'] } },
    { schema: auditSchemaVersion, sessionId: 'p-sync', ts: '2026-04-06T01:02:11Z', type: 'model.response', turnId: 2, round: 2, data: { text: 'Concise fix', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 'p-sync', ts: '2026-04-06T01:02:12Z', type: 'turn.end', turnId: 2, data: { status: 'completed', finalReply: 'Concise fix' } },
  ];
  const syncPairs = buildPreferencePairs(prefPruneAndInlineEvents);
  assert.equal(syncPairs.length, 1);
  assert.match(JSON.stringify(syncPairs[0].contextMessages), /INLINE_SUMMARY_BEFORE_R1/, 'pre-round-1 inline compression must update turn contextMessages');
  assert.doesNotMatch(JSON.stringify(syncPairs[0].contextMessages), /ORIGINAL_CONTENT/);

  const legacyResumePref = [
    { schema: auditSchemaVersion, sessionId: 'p-legacy', ts: '2026-04-06T01:03:00Z', type: 'session.start', data: { model: 'm', resumedFrom: { filePath: '/old/parent.jsonl', turnsRestored: 2 } } },
    { schema: auditSchemaVersion, sessionId: 'p-legacy', ts: '2026-04-06T01:03:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Continue' }] } },
    { schema: auditSchemaVersion, sessionId: 'p-legacy', ts: '2026-04-06T01:03:02Z', type: 'model.response', turnId: 1, round: 1, data: { text: 'Draft', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 'p-legacy', ts: '2026-04-06T01:03:03Z', type: 'turn.steer', turnId: 1, round: 1, data: { notes: ['Fix it'] } },
    { schema: auditSchemaVersion, sessionId: 'p-legacy', ts: '2026-04-06T01:03:04Z', type: 'model.response', turnId: 1, round: 2, data: { text: 'Fixed', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 'p-legacy', ts: '2026-04-06T01:03:05Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Fixed' } },
  ];
  assert.equal(buildPreferencePairs(legacyResumePref).length, 0, 'legacy resume without restoredContents must not emit preference pairs');

  // 3. P1-9: /undo lineage rejects "Actually, what is the weather?" and read-only inspection, but scans past intermediate read-only turn to match a real retry edit
  const undoLineageEvents = [
    { schema: auditSchemaVersion, sessionId: 'p-undo', ts: '2026-04-06T01:04:00Z', type: 'session.start', data: { model: 'm' } },
    { schema: auditSchemaVersion, sessionId: 'p-undo', ts: '2026-04-06T01:04:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Edit app.js' }] } },
    { schema: auditSchemaVersion, sessionId: 'p-undo', ts: '2026-04-06T01:04:02Z', type: 'model.response', turnId: 1, round: 1, data: { text: '', toolCalls: [{ id: 'e1', name: 'edit_file', args: { path: 'app.js' } }] } },
    { schema: auditSchemaVersion, sessionId: 'p-undo', ts: '2026-04-06T01:04:03Z', type: 'file.changes', turnId: 1, round: 1, callIndex: 0, data: { tool: 'edit_file', files: [{ path: 'app.js', change: 'modified' }] } },
    { schema: auditSchemaVersion, sessionId: 'p-undo', ts: '2026-04-06T01:04:04Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'edit_file', callId: 'e1', status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 'p-undo', ts: '2026-04-06T01:04:05Z', type: 'model.response', turnId: 1, round: 2, data: { text: 'Edited app.js', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 'p-undo', ts: '2026-04-06T01:04:06Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Edited app.js' } },
    { schema: auditSchemaVersion, sessionId: 'p-undo', ts: '2026-04-06T01:04:07Z', type: 'turn.undo', turnId: 1, data: { undoneTurnId: 1, files: [{ path: 'app.js', action: 'restored' }] } },
    // Unrelated conversational "Actually"
    { schema: auditSchemaVersion, sessionId: 'p-undo', ts: '2026-04-06T01:04:08Z', type: 'turn.start', turnId: 2, data: { parts: [{ text: 'Actually, what is the weather?' }] } },
    { schema: auditSchemaVersion, sessionId: 'p-undo', ts: '2026-04-06T01:04:09Z', type: 'model.response', turnId: 2, round: 1, data: { text: 'Sunny.', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 'p-undo', ts: '2026-04-06T01:04:10Z', type: 'turn.end', turnId: 2, data: { status: 'completed', finalReply: 'Sunny.' } },
    // Read-only inspection of app.js (must NOT match shared_files)
    { schema: auditSchemaVersion, sessionId: 'p-undo', ts: '2026-04-06T01:04:11Z', type: 'turn.start', turnId: 3, data: { parts: [{ text: 'Show me app.js' }] } },
    { schema: auditSchemaVersion, sessionId: 'p-undo', ts: '2026-04-06T01:04:12Z', type: 'model.response', turnId: 3, round: 1, data: { text: '', toolCalls: [{ id: 'r1', name: 'read_file', args: { path: 'app.js' } }] } },
    { schema: auditSchemaVersion, sessionId: 'p-undo', ts: '2026-04-06T01:04:13Z', type: 'tool.result', turnId: 3, round: 1, callIndex: 0, data: { tool: 'read_file', callId: 'r1', status: 'ok', result: { text: 'code' } } },
    { schema: auditSchemaVersion, sessionId: 'p-undo', ts: '2026-04-06T01:04:14Z', type: 'model.response', turnId: 3, round: 2, data: { text: 'Here it is.', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 'p-undo', ts: '2026-04-06T01:04:15Z', type: 'turn.end', turnId: 3, data: { status: 'completed', finalReply: 'Here it is.' } },
  ];
  assert.equal(buildPreferencePairs(undoLineageEvents).length, 0, '"Actually" and read-only inspection must NOT produce user_undo pairs');
  // Adding a genuine retry edit on turn 4 (3rd follow-up) IS matched!
  undoLineageEvents.push(
    { schema: auditSchemaVersion, sessionId: 'p-undo', ts: '2026-04-06T01:04:16Z', type: 'turn.start', turnId: 4, data: { parts: [{ text: 'Update app.js safely' }] } },
    { schema: auditSchemaVersion, sessionId: 'p-undo', ts: '2026-04-06T01:04:17Z', type: 'model.response', turnId: 4, round: 1, data: { text: '', toolCalls: [{ id: 'e2', name: 'edit_file', args: { path: 'app.js' } }] } },
    { schema: auditSchemaVersion, sessionId: 'p-undo', ts: '2026-04-06T01:04:18Z', type: 'file.changes', turnId: 4, round: 1, callIndex: 0, data: { tool: 'edit_file', files: [{ path: 'app.js', change: 'modified' }] } },
    { schema: auditSchemaVersion, sessionId: 'p-undo', ts: '2026-04-06T01:04:19Z', type: 'tool.result', turnId: 4, round: 1, callIndex: 0, data: { tool: 'edit_file', callId: 'e2', status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 'p-undo', ts: '2026-04-06T01:04:20Z', type: 'model.response', turnId: 4, round: 2, data: { text: 'Updated safely.', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 'p-undo', ts: '2026-04-06T01:04:21Z', type: 'turn.end', turnId: 4, data: { status: 'completed', finalReply: 'Updated safely.' } },
  );
  const undoPairs = buildPreferencePairs(undoLineageEvents);
  assert.equal(undoPairs.length, 1);
  assert.equal(undoPairs[0].chosen.turnId, 4);
  assert.equal(undoPairs[0].lineage.reason, 'shared_files');

  // 4. P2-1: metadata-bearing reasoningDetails, compactPartsForTrajectory omitting rawArgs, and resumed/kept assistant metadata preservation
  const metaEvents = [
    {
      schema: auditSchemaVersion,
      sessionId: 'p2-meta',
      seq: 1,
      ts: '2026-04-06T01:05:00Z',
      type: 'session.start',
      data: {
        model: 'm',
        resumedFrom: { filePath: '/p.jsonl', turnsRestored: 1 },
        restoredContents: [
          { role: 'user', parts: [{ text: 'Q' }] },
          { role: 'model', parts: [{ text: 'Partial' }], reasoningDetails: [{ id: 'rd0', type: 'reasoning.text', text: 't' }], finishReason: 'MAX_TOKENS', truncated: true },
        ],
      },
    },
    { schema: auditSchemaVersion, sessionId: 'p2-meta', seq: 2, ts: '2026-04-06T01:05:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Next' }] } },
    {
      schema: auditSchemaVersion,
      sessionId: 'p2-meta',
      seq: 3,
      ts: '2026-04-06T01:05:02Z',
      type: 'model.response',
      turnId: 1,
      round: 1,
      data: {
        thoughts: 'Plan',
        text: 'Calling',
        reasoningDetails: [{ id: 'rd_1', index: 0, format: 'anthropic-claude-v1', type: 'reasoning.text', text: 'Plan' }],
        parts: [
          { thought: true, text: 'Plan', thoughtSignature: { omitted: true, sha256: 'sig' } },
          { functionCall: { id: 'c1', name: 'edit_file', rawArgs: '{"path":', args: {} } },
        ],
        toolCalls: [{ id: 'c1', name: 'edit_file', rawArgs: '{"path":', invalidArgsError: 'Unexpected end', args: {} }],
      },
    },
    { schema: auditSchemaVersion, sessionId: 'p2-meta', seq: 4, ts: '2026-04-06T01:05:03Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'edit_file', callId: 'c1', status: 'error', error: 'bad json' } },
    { schema: auditSchemaVersion, sessionId: 'p2-meta', seq: 5, ts: '2026-04-06T01:05:04Z', type: 'model.response', turnId: 1, round: 2, data: { text: 'Done', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 'p2-meta', seq: 6, ts: '2026-04-06T01:05:05Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Done' } },
  ];
  const [metaTraj] = buildTrajectories(metaEvents, { contextMode: 'exact' });
  const restoredAssistant = metaTraj.messages.find(m => m.role === 'assistant' && m.content === 'Partial');
  assert.equal(restoredAssistant.finishReason, 'MAX_TOKENS');
  assert.equal(restoredAssistant.truncated, true);
  assert.equal(restoredAssistant.reasoningDetails[0].id, 'rd0');
  const round1Assistant = metaTraj.messages.find(m => m.role === 'assistant' && m.content === 'Calling');
  assert.equal(round1Assistant.reasoningDetails[0].id, 'rd_1', 'reasoningDetails with extra metadata keys must be preserved');
  assert.equal(round1Assistant.parts[1].functionCall.rawArgs, undefined, 'compact parts must not duplicate rawArgs');

  // 5. P2-2: listAuditSessions resets hadSummary=false when superseded by a pausedContentOmitted compaction
  const listDir = join(dir, 'list-superseded');
  await mkdir(listDir, { recursive: true });
  const supersededLog = join(listDir, 'superseded.jsonl');
  await writeFile(supersededLog, [
    { schema: auditSchemaVersion, sessionId: 'sup-1', ts: '2026-04-06T01:06:00Z', type: 'session.start', data: { model: 'm', environment: { workspace: dir } } },
    { schema: auditSchemaVersion, sessionId: 'sup-1', ts: '2026-04-06T01:06:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Turn 1' }] } },
    { schema: auditSchemaVersion, sessionId: 'sup-1', ts: '2026-04-06T01:06:02Z', type: 'model.response', turnId: 1, round: 1, data: { text: 'Reply 1', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 'sup-1', ts: '2026-04-06T01:06:03Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Reply 1' } },
    { schema: auditSchemaVersion, sessionId: 'sup-1', ts: '2026-04-06T01:06:04Z', type: 'context.compressed', data: { summary: 'Valid earlier summary' } },
    { schema: auditSchemaVersion, sessionId: 'sup-1', ts: '2026-04-06T01:06:05Z', type: 'context.compressed', data: { pausedContentOmitted: true, hadPausedMessages: true, summary: null } },
  ].map(e => JSON.stringify(e)).join('\n') + '\n');
  const listedSup = await listAuditSessions({ auditDirs: [listDir], workspace: dir });
  const loadedSup = await loadAuditSessionContext(supersededLog, { workspace: dir });
  assert.equal(listedSup[0].hadSummary, false, 'listAuditSessions must agree with loadAuditSessionContext when summary is superseded by paused omission');
  assert.equal(loadedSup.hadSummary, false);

  // 6. Round-2 regressions: P0-1/P1-1 leaks & code preservation, P1-2 verifier flags, P1-3 pre-compaction dup + missing session.start,
  //    P1-4 restored truncation & empty new-turn supervision, P1-5 round-2 rolled-back inline summary with preservedProgress,
  //    P1-7 inline pre-round-1 context.pruned, P1-8 failed edit / git undo question, P2-3 strict contextMode validation.
  for (const [sample, secret] of [
    ['PASSWORD=abc.def', 'abc.def'],
    ['password=pass(word)', 'pass(word)'],
    ['API_KEY=11111222223333344444', '11111222223333344444'],
    ['TOKEN = token123456', 'token123456'],
    ['PASSWORD=let\nAPI_KEY=verySecret123', 'verySecret123'],
  ]) {
    const r1 = sanitizeValue(sample);
    assert.equal(r1.includes(secret), false, `Round-2 secret leak: ${sample} -> ${r1}`);
    assert.equal(sanitizeValue(r1), r1, `Round-2 idempotence: ${sample}`);
  }
  assert.deepEqual(
    sanitizeValue({ pwd: 'PrivateValue9876', auth: 'PrivateValue9876', SERVICE_TOKEN: 'PrivateValue9876' }),
    { pwd: '[redacted]', auth: '[redacted]', SERVICE_TOKEN: '[redacted]' },
  );
  assert.equal(sanitizeValue('function setPassword(password: string): void {}'), 'function setPassword(password: string): void {}');
  assert.equal(sanitizeValue('const o = {password: value};'), 'const o = {password: value};');

  // P1-2 additional false-positive verifiers
  for (const cmd of ['pytest --co', 'npx jest --listTests=true', 'npx playwright test --list', 'npx playwright install', 'npm run testing-notes']) {
    const [tr] = buildTrajectories([
      { schema: auditSchemaVersion, sessionId: 'r2-v', seq: 1, ts: '2026-04-06T02:00:00Z', type: 'session.start', data: { model: 'm' } },
      { schema: auditSchemaVersion, sessionId: 'r2-v', seq: 2, ts: '2026-04-06T02:00:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Edit' }] } },
      { schema: auditSchemaVersion, sessionId: 'r2-v', seq: 3, ts: '2026-04-06T02:00:02Z', type: 'model.response', turnId: 1, round: 1, data: { text: '', toolCalls: [{ id: 'e1', name: 'edit_file', args: { path: 'a.js' } }, { id: 's1', name: 'shell', args: { command: cmd } }] } },
      { schema: auditSchemaVersion, sessionId: 'r2-v', seq: 4, ts: '2026-04-06T02:00:03Z', type: 'file.changes', turnId: 1, round: 1, callIndex: 0, data: { tool: 'edit_file', files: [{ path: 'a.js', change: 'modified' }] } },
      { schema: auditSchemaVersion, sessionId: 'r2-v', seq: 5, ts: '2026-04-06T02:00:04Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'edit_file', callId: 'e1', status: 'ok' } },
      { schema: auditSchemaVersion, sessionId: 'r2-v', seq: 6, ts: '2026-04-06T02:00:05Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 1, data: { tool: 'shell', callId: 's1', command: cmd, exitCode: 0, status: 'ok' } },
      { schema: auditSchemaVersion, sessionId: 'r2-v', seq: 7, ts: '2026-04-06T02:00:06Z', type: 'model.response', turnId: 1, round: 2, data: { text: 'Done.', toolCalls: [] } },
      { schema: auditSchemaVersion, sessionId: 'r2-v', seq: 8, ts: '2026-04-06T02:00:07Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Done.' } },
    ]);
    assert.equal(tr.signals.verifiedAfterLastEdit, false, `"${cmd}" must NOT verify`);
  }

  // P1-3: Missing session.start with renumbered seq=1 AND duplicate tool result before compaction both fail structurallyValid
  const [noStartSeq1] = buildTrajectories([
    { schema: auditSchemaVersion, sessionId: 'r2-ns', seq: 1, ts: '2026-04-06T02:01:00Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Hi' }] } },
    { schema: auditSchemaVersion, sessionId: 'r2-ns', seq: 2, ts: '2026-04-06T02:01:01Z', type: 'model.response', turnId: 1, round: 1, data: { text: 'Hello.', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 'r2-ns', seq: 3, ts: '2026-04-06T02:01:02Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Hello.' } },
  ]);
  assert.equal(noStartSeq1.signals.structurallyValid, false, 'sequenced log missing session.start must fail structurallyValid');

  const [dupBeforeCompact] = buildTrajectories([
    { schema: auditSchemaVersion, sessionId: 'r2-dc', seq: 1, ts: '2026-04-06T02:01:00Z', type: 'session.start', data: { model: 'm' } },
    { schema: auditSchemaVersion, sessionId: 'r2-dc', seq: 2, ts: '2026-04-06T02:01:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Run' }] } },
    { schema: auditSchemaVersion, sessionId: 'r2-dc', seq: 3, ts: '2026-04-06T02:01:02Z', type: 'model.response', turnId: 1, round: 1, data: { text: '', toolCalls: [{ id: 'c1', name: 'shell', args: { command: 'npm test' } }] } },
    { schema: auditSchemaVersion, sessionId: 'r2-dc', seq: 4, ts: '2026-04-06T02:01:03Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'shell', callId: 'c1', exitCode: 0, status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 'r2-dc', seq: 5, ts: '2026-04-06T02:01:04Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 1, data: { tool: 'shell', callId: 'c1', exitCode: 0, status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 'r2-dc', seq: 6, ts: '2026-04-06T02:01:05Z', type: 'model.response', turnId: 1, round: 2, data: { text: 'Ok.', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 'r2-dc', seq: 7, ts: '2026-04-06T02:01:06Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Ok.' } },
    { schema: auditSchemaVersion, sessionId: 'r2-dc', seq: 8, ts: '2026-04-06T02:01:07Z', type: 'context.compressed', data: { mode: 'background', summary: 'Compacted summary' } },
  ], { contextMode: 'exact' });
  assert.equal(dupBeforeCompact.signals.structurallyValid, false, 'duplicate tool result compacted away must still fail structurallyValid');
  assert.equal(dupBeforeCompact.signals.duplicateToolResults, 1);

  // P1-4: Restored truncated assistant + empty new turn cannot pass hasRetainedSupervision or gold
  const [resTruncEmpty] = buildTrajectories([
    {
      schema: auditSchemaVersion,
      sessionId: 'r2-rte',
      seq: 1,
      ts: '2026-04-06T02:02:00Z',
      type: 'session.start',
      data: {
        model: 'm',
        resumedFrom: { filePath: '/p.jsonl', turnsRestored: 1 },
        restoredContents: [
          { role: 'user', parts: [{ text: 'Earlier' }] },
          { role: 'model', parts: [{ text: 'Prior reply', functionCall: { id: 'fc1', name: 'read_file', rawArgs: '{', rawTruncated: true, args: {} } }], truncated: true },
        ],
      },
    },
    { schema: auditSchemaVersion, sessionId: 'r2-rte', seq: 2, ts: '2026-04-06T02:02:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Continue' }] } },
    { schema: auditSchemaVersion, sessionId: 'r2-rte', seq: 3, ts: '2026-04-06T02:02:02Z', type: 'model.response', turnId: 1, round: 1, data: { text: '', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 'r2-rte', seq: 4, ts: '2026-04-06T02:02:03Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: '' } },
    { schema: auditSchemaVersion, sessionId: 'r2-rte', seq: 5, ts: '2026-04-06T02:02:04Z', type: 'turn.annotation', turnId: 1, data: { label: 'good' } },
  ], { contextMode: 'exact' });
  assert.equal(resTruncEmpty.signals.hadTruncation, true);
  assert.equal(resTruncEmpty.signals.hasRetainedSupervision, false);
  assert.notEqual(resTruncEmpty.signals.tier, 'gold');

  // P1-5 & P2-2: Round-2 inline compression followed by cancel with preservedProgress: true is rolled back in BOTH loadAuditSessionContext & listAuditSessions
  const r2RollbackDir = join(dir, 'r2-rollback');
  await mkdir(r2RollbackDir, { recursive: true });
  const r2RollbackFile = join(r2RollbackDir, 'r2-rb.jsonl');
  await writeFile(r2RollbackFile, [
    { schema: auditSchemaVersion, sessionId: 'r2-rb', ts: '2026-04-06T02:03:00Z', type: 'session.start', data: { model: 'm', environment: { workspace: dir } } },
    { schema: auditSchemaVersion, sessionId: 'r2-rb', ts: '2026-04-06T02:03:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Inspect and fix' }] } },
    { schema: auditSchemaVersion, sessionId: 'r2-rb', ts: '2026-04-06T02:03:02Z', type: 'model.response', turnId: 1, round: 1, data: { text: '', toolCalls: [{ id: 't1', name: 'read_file', args: { path: 'a.js' } }] } },
    { schema: auditSchemaVersion, sessionId: 'r2-rb', ts: '2026-04-06T02:03:03Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'read_file', callId: 't1', status: 'ok', result: { text: 'ok' } } },
    { schema: auditSchemaVersion, sessionId: 'r2-rb', ts: '2026-04-06T02:03:04Z', type: 'context.compressed', turnId: 1, data: { mode: 'inline', summary: 'ROUND2_UNCOMMITTED_SUMMARY' } },
    { schema: auditSchemaVersion, sessionId: 'r2-rb', ts: '2026-04-06T02:03:05Z', type: 'turn.end', turnId: 1, data: { status: 'cancelled', preservedProgress: true } },
  ].map(e => JSON.stringify(e)).join('\n') + '\n');
  const loadedRb = await loadAuditSessionContext(r2RollbackFile, { workspace: dir });
  const listedRb = await listAuditSessions({ auditDirs: [r2RollbackDir], workspace: dir });
  assert.equal(loadedRb.hadSummary, false, 'rolled-back round-2 inline compression must not be treated as committed summary');
  assert.equal(JSON.stringify(loadedRb.context.contents).includes('ROUND2_UNCOMMITTED_SUMMARY'), false);
  assert.equal(listedRb[0].hadSummary, false, 'listAuditSessions must agree with loadAuditSessionContext on rolled-back inline summary');

  // P1-8: "How do I undo a git commit?" and failed edit_file must NOT produce user_undo preference pair
  const r2UndoEvents = [
    { schema: auditSchemaVersion, sessionId: 'r2-undo', ts: '2026-04-06T02:04:00Z', type: 'session.start', data: { model: 'm' } },
    { schema: auditSchemaVersion, sessionId: 'r2-undo', ts: '2026-04-06T02:04:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Edit a.js' }] } },
    { schema: auditSchemaVersion, sessionId: 'r2-undo', ts: '2026-04-06T02:04:02Z', type: 'model.response', turnId: 1, round: 1, data: { text: '', toolCalls: [{ id: 'e1', name: 'edit_file', args: { path: 'a.js' } }] } },
    { schema: auditSchemaVersion, sessionId: 'r2-undo', ts: '2026-04-06T02:04:03Z', type: 'file.changes', turnId: 1, round: 1, callIndex: 0, data: { tool: 'edit_file', files: [{ path: 'a.js', change: 'modified' }] } },
    { schema: auditSchemaVersion, sessionId: 'r2-undo', ts: '2026-04-06T02:04:04Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'edit_file', callId: 'e1', status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 'r2-undo', ts: '2026-04-06T02:04:05Z', type: 'model.response', turnId: 1, round: 2, data: { text: 'Edited', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 'r2-undo', ts: '2026-04-06T02:04:06Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Edited' } },
    { schema: auditSchemaVersion, sessionId: 'r2-undo', ts: '2026-04-06T02:04:07Z', type: 'turn.undo', turnId: 1, data: { undoneTurnId: 1, files: [{ path: 'a.js', action: 'restored' }] } },
    { schema: auditSchemaVersion, sessionId: 'r2-undo', ts: '2026-04-06T02:04:08Z', type: 'turn.start', turnId: 2, data: { parts: [{ text: 'How do I undo a git commit?' }] } },
    { schema: auditSchemaVersion, sessionId: 'r2-undo', ts: '2026-04-06T02:04:09Z', type: 'model.response', turnId: 2, round: 1, data: { text: 'Use git reset.', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 'r2-undo', ts: '2026-04-06T02:04:10Z', type: 'turn.end', turnId: 2, data: { status: 'completed', finalReply: 'Use git reset.' } },
    { schema: auditSchemaVersion, sessionId: 'r2-undo', ts: '2026-04-06T02:04:11Z', type: 'turn.start', turnId: 3, data: { parts: [{ text: 'Unrelated task' }] } },
    { schema: auditSchemaVersion, sessionId: 'r2-undo', ts: '2026-04-06T02:04:12Z', type: 'model.response', turnId: 3, round: 1, data: { text: '', toolCalls: [{ id: 'e2', name: 'edit_file', args: { path: 'a.js' } }] } },
    { schema: auditSchemaVersion, sessionId: 'r2-undo', ts: '2026-04-06T02:04:13Z', type: 'tool.result', turnId: 3, round: 1, callIndex: 0, data: { tool: 'edit_file', callId: 'e2', status: 'error', error: 'oldText not found' } },
    { schema: auditSchemaVersion, sessionId: 'r2-undo', ts: '2026-04-06T02:04:14Z', type: 'model.response', turnId: 3, round: 2, data: { text: 'Failed.', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 'r2-undo', ts: '2026-04-06T02:04:15Z', type: 'turn.end', turnId: 3, data: { status: 'completed', finalReply: 'Failed.' } },
  ];
  assert.equal(buildPreferencePairs(r2UndoEvents).length, 0, 'unrelated git undo question and failed edit must not produce user_undo pairs');

  // P2-3: Strict contextMode validation
  for (const badMode of ['exactt', '', null, false, 0, ['exact']]) {
    assert.throws(() => buildTrajectories([], { contextMode: badMode }), /Invalid contextMode/i);
    await assert.rejects(exportAuditFile(supersededLog, { format: 'trajectories', contextMode: badMode }), /Invalid --context-mode/i);
  }
  await assert.rejects(exportAuditFile(supersededLog, { format: 'shell', contextMode: 'exact' }), /Unsupported option --context-mode/i);

  // 7. Round-3 regressions: P0-A redaction + UTF-8 Basic + auth schemes + O(n) scaling, P1-A structural defects, P1-B vitest/nextest list, P1-C summary commit & full-mode keptMessages truncation
  const utf8Basic = Buffer.from('user:pässwörd', 'utf8').toString('base64');
  for (const [sample, secret] of [
    ['PASSWORD = abc.def', 'abc.def'],
    ['PASSWORD=abc.def;', 'abc.def'],
    ['password=pass(word);', 'pass(word)'],
    ['TOKEN=11111222223333344444', '11111222223333344444'],
    ['PASSWORD=let API_KEY=verySecret123', 'verySecret123'],
    [`Basic ${utf8Basic}`, utf8Basic],
  ]) {
    const r1 = sanitizeValue(sample);
    assert.equal(r1.includes(secret), false, `Round-3 secret leak: ${sample} -> ${r1}`);
    assert.equal(sanitizeValue(r1), r1, `Round-3 idempotence: ${sample}`);
  }
  assert.deepEqual(sanitizeValue({ auth: 'Token PrivateValue9876' }), { auth: 'Token [redacted]' });
  assert.deepEqual(sanitizeValue({ auth: 'Digest PrivateDigest99' }), { auth: 'Digest [redacted]' });
  assert.deepEqual(sanitizeValue({ auth: 'ApiKey PrivateApiKey99' }), { auth: 'ApiKey [redacted]' });

  // P2-B: O(N) performance on long single-line input
  const longConnLine = Array.from({ length: 4000 }, (_, i) => `Server=db;Pwd=sec${i};`).join(' ');
  const tStart = performance.now();
  const longOut = sanitizeValue(longConnLine);
  assert.ok(performance.now() - tStart < 400, 'single-line sanitization must scale linearly');
  assert.equal(longOut.includes('sec0'), false);
  assert.equal(longOut.includes('sec3999'), false);

  // P1-B: vitest list & cargo nextest list must not verify
  for (const cmd of ['npx vitest list', 'vitest list', 'cargo nextest list']) {
    const [tr] = buildTrajectories([
      { schema: auditSchemaVersion, sessionId: 'r3-v', seq: 1, ts: '2026-04-06T03:00:00Z', type: 'session.start', data: { model: 'm' } },
      { schema: auditSchemaVersion, sessionId: 'r3-v', seq: 2, ts: '2026-04-06T03:00:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Edit' }] } },
      { schema: auditSchemaVersion, sessionId: 'r3-v', seq: 3, ts: '2026-04-06T03:00:02Z', type: 'model.response', turnId: 1, round: 1, data: { text: '', toolCalls: [{ id: 'e1', name: 'edit_file', args: { path: 'a.js' } }, { id: 's1', name: 'shell', args: { command: cmd } }] } },
      { schema: auditSchemaVersion, sessionId: 'r3-v', seq: 4, ts: '2026-04-06T03:00:03Z', type: 'file.changes', turnId: 1, round: 1, callIndex: 0, data: { tool: 'edit_file', files: [{ path: 'a.js', change: 'modified' }] } },
      { schema: auditSchemaVersion, sessionId: 'r3-v', seq: 5, ts: '2026-04-06T03:00:04Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'edit_file', callId: 'e1', status: 'ok' } },
      { schema: auditSchemaVersion, sessionId: 'r3-v', seq: 6, ts: '2026-04-06T03:00:05Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 1, data: { tool: 'shell', callId: 's1', command: cmd, exitCode: 0, status: 'ok' } },
      { schema: auditSchemaVersion, sessionId: 'r3-v', seq: 7, ts: '2026-04-06T03:00:06Z', type: 'model.response', turnId: 1, round: 2, data: { text: 'Done.', toolCalls: [] } },
      { schema: auditSchemaVersion, sessionId: 'r3-v', seq: 8, ts: '2026-04-06T03:00:07Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Done.' } },
    ]);
    assert.equal(tr.signals.verifiedAfterLastEdit, false, `"${cmd}" must NOT verify`);
  }

  // P1-A: Zero-result round before compaction, extra undeclared result at existing callIndex, mismatched tool name, wrong round
  const [zeroResCompact] = buildTrajectories([
    { schema: auditSchemaVersion, sessionId: 'r3-zr', seq: 1, ts: '2026-04-06T03:01:00Z', type: 'session.start', data: { model: 'm' } },
    { schema: auditSchemaVersion, sessionId: 'r3-zr', seq: 2, ts: '2026-04-06T03:01:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Run' }] } },
    { schema: auditSchemaVersion, sessionId: 'r3-zr', seq: 3, ts: '2026-04-06T03:01:02Z', type: 'model.response', turnId: 1, round: 1, data: { text: '', toolCalls: [{ id: 'c1', name: 'shell', args: { command: 'npm test' } }] } },
    { schema: auditSchemaVersion, sessionId: 'r3-zr', seq: 4, ts: '2026-04-06T03:01:03Z', type: 'model.response', turnId: 1, round: 2, data: { text: 'Done.', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 'r3-zr', seq: 5, ts: '2026-04-06T03:01:04Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Done.' } },
    { schema: auditSchemaVersion, sessionId: 'r3-zr', seq: 6, ts: '2026-04-06T03:01:05Z', type: 'context.compressed', data: { mode: 'background', summary: 'Compacted' } },
  ], { contextMode: 'exact' });
  assert.equal(zeroResCompact.signals.structurallyValid, false, 'zero-result round compacted away must fail structurallyValid');
  assert.equal(zeroResCompact.signals.missingToolResults, 1);

  const [mismatchedName] = buildTrajectories([
    { schema: auditSchemaVersion, sessionId: 'r3-mn', seq: 1, ts: '2026-04-06T03:01:00Z', type: 'session.start', data: { model: 'm' } },
    { schema: auditSchemaVersion, sessionId: 'r3-mn', seq: 2, ts: '2026-04-06T03:01:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Run' }] } },
    { schema: auditSchemaVersion, sessionId: 'r3-mn', seq: 3, ts: '2026-04-06T03:01:02Z', type: 'model.response', turnId: 1, round: 1, data: { text: '', toolCalls: [{ id: 'c1', name: 'read_file', args: { path: 'a.js' } }] } },
    { schema: auditSchemaVersion, sessionId: 'r3-mn', seq: 4, ts: '2026-04-06T03:01:03Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'shell', callId: 'c1', status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 'r3-mn', seq: 5, ts: '2026-04-06T03:01:04Z', type: 'model.response', turnId: 1, round: 2, data: { text: 'Done.', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 'r3-mn', seq: 6, ts: '2026-04-06T03:01:05Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Done.' } },
  ]);
  assert.equal(mismatchedName.signals.structurallyValid, false, 'mismatched tool name must fail structurallyValid');

  const [extraAtSameIndex] = buildTrajectories([
    { schema: auditSchemaVersion, sessionId: 'r3-ei', seq: 1, ts: '2026-04-06T03:01:00Z', type: 'session.start', data: { model: 'm' } },
    { schema: auditSchemaVersion, sessionId: 'r3-ei', seq: 2, ts: '2026-04-06T03:01:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Run' }] } },
    { schema: auditSchemaVersion, sessionId: 'r3-ei', seq: 3, ts: '2026-04-06T03:01:02Z', type: 'model.response', turnId: 1, round: 1, data: { text: '', toolCalls: [{ id: 'c1', name: 'read_file', args: { path: 'a.js' } }] } },
    { schema: auditSchemaVersion, sessionId: 'r3-ei', seq: 4, ts: '2026-04-06T03:01:03Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'read_file', callId: 'c1', status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 'r3-ei', seq: 5, ts: '2026-04-06T03:01:04Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'read_file', callId: 'undeclared_id', status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 'r3-ei', seq: 6, ts: '2026-04-06T03:01:05Z', type: 'model.response', turnId: 1, round: 2, data: { text: 'Done.', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 'r3-ei', seq: 7, ts: '2026-04-06T03:01:06Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Done.' } },
    { schema: auditSchemaVersion, sessionId: 'r3-ei', seq: 8, ts: '2026-04-06T03:01:07Z', type: 'context.compressed', data: { mode: 'background', summary: 'Compacted' } },
  ], { contextMode: 'exact' });
  assert.equal(extraAtSameIndex.signals.structurallyValid, false, 'undeclared callId at existing callIndex must fail structurallyValid');

  // P1-C: Full-mode keptMessages truncation detection AND malformed round must NOT commit inline summary
  const [fullKeptTrunc] = buildTrajectories([
    { schema: auditSchemaVersion, sessionId: 'r3-fkt', seq: 1, ts: '2026-04-06T03:02:00Z', type: 'session.start', data: { model: 'm' } },
    { schema: auditSchemaVersion, sessionId: 'r3-fkt', seq: 2, ts: '2026-04-06T03:02:01Z', type: 'context.compressed', data: { mode: 'background', summary: 'Summary', keptMessages: [{ role: 'model', parts: [{ text: 'Cut' }], truncated: true }] } },
    { schema: auditSchemaVersion, sessionId: 'r3-fkt', seq: 3, ts: '2026-04-06T03:02:02Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Hi' }] } },
    { schema: auditSchemaVersion, sessionId: 'r3-fkt', seq: 4, ts: '2026-04-06T03:02:03Z', type: 'model.response', turnId: 1, round: 1, data: { text: 'Hello.', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 'r3-fkt', seq: 5, ts: '2026-04-06T03:02:04Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Hello.' } },
  ], { contextMode: 'full' });
  assert.equal(fullKeptTrunc.signals.hadTruncation, true, 'full-mode must also detect truncated keptMessages');

  const malformedCommitDir = join(dir, 'r3-mc');
  await mkdir(malformedCommitDir, { recursive: true });
  const malformedCommitFile = join(malformedCommitDir, 'mc.jsonl');
  await writeFile(malformedCommitFile, [
    { schema: auditSchemaVersion, sessionId: 'r3-mc', ts: '2026-04-06T03:03:00Z', type: 'session.start', data: { model: 'm', environment: { workspace: dir } } },
    { schema: auditSchemaVersion, sessionId: 'r3-mc', ts: '2026-04-06T03:03:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Run' }] } },
    { schema: auditSchemaVersion, sessionId: 'r3-mc', ts: '2026-04-06T03:03:02Z', type: 'context.compressed', turnId: 1, data: { mode: 'inline', summary: 'UNCOMMITTED_MALFORMED_ROUND_SUMMARY' } },
    { schema: auditSchemaVersion, sessionId: 'r3-mc', ts: '2026-04-06T03:03:03Z', type: 'model.response', turnId: 1, round: 1, data: { text: '', toolCalls: [{ id: 'c1', name: 'read_file', args: { path: 'a.js' } }] } },
    { schema: auditSchemaVersion, sessionId: 'r3-mc', ts: '2026-04-06T03:03:04Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'read_file', callId: 'c1', status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 'r3-mc', ts: '2026-04-06T03:03:05Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 1, data: { tool: 'read_file', callId: 'extra_unknown', status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 'r3-mc', ts: '2026-04-06T03:03:06Z', type: 'turn.end', turnId: 1, data: { status: 'cancelled', preservedProgress: true } },
  ].map(e => JSON.stringify(e)).join('\n') + '\n');
  const mcLoaded = await loadAuditSessionContext(malformedCommitFile, { workspace: dir });
  const mcListed = await listAuditSessions({ auditDirs: [malformedCommitDir], workspace: dir });
  assert.equal(mcLoaded.hadSummary, false, 'malformed round with extra unknown result must NOT commit inline summary');
  assert.equal(mcListed[0].hadSummary, false);

  // 8. Round-4 regressions: P0-1 redaction + newline conn-string cache, P0-2 long-space decl boundary,
  //    P1-1 exact replay vs resume/list parity on out-of-round extra result + missing tool name/callId,
  //    P1-2 vitest options before list, P2-1 CLI --context-mode= rejection.
  for (const [sample, secret] of [
    ['password = abc.def', 'abc.def'],
    ['password = pass(word);', 'pass(word)'],
    ['TOKEN="abc.def"', 'abc.def'],
    ['token = 11111222223333344444', '11111222223333344444'],
    ['AUTH_TOKEN=/secretXYZ123', 'secretXYZ123'],
    ["{token: 'abc.def'}", 'abc.def'],
    ['connected\nPwd=PrivateValue9876;Server=db;', 'PrivateValue9876'],
    ['PASSWORD=let' + ' '.repeat(29) + 'API_KEY=verySecret123', 'verySecret123'],
  ]) {
    const r1 = sanitizeValue(sample);
    const r2 = sanitizeValue(r1);
    assert.equal(r1.includes(secret), false, `Round-4 secret leak: ${sample} -> ${r1}`);
    assert.equal(r2, r1, `Round-4 idempotence: ${sample}`);
  }
  assert.deepEqual(sanitizeValue({ token: 'abc.def' }), { token: '[redacted]' });

  // P1-2: vitest options before `list` must not verify
  for (const cmd of ['vitest --root . list', 'npx vitest --root . list', 'npx vitest --config=vitest.config.ts list']) {
    const [tr] = buildTrajectories([
      { schema: auditSchemaVersion, sessionId: 'r4-v', seq: 1, ts: '2026-04-06T04:00:00Z', type: 'session.start', data: { model: 'm' } },
      { schema: auditSchemaVersion, sessionId: 'r4-v', seq: 2, ts: '2026-04-06T04:00:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Edit' }] } },
      { schema: auditSchemaVersion, sessionId: 'r4-v', seq: 3, ts: '2026-04-06T04:00:02Z', type: 'model.response', turnId: 1, round: 1, data: { text: '', toolCalls: [{ id: 'e1', name: 'edit_file', args: { path: 'a.js' } }, { id: 's1', name: 'shell', args: { command: cmd } }] } },
      { schema: auditSchemaVersion, sessionId: 'r4-v', seq: 4, ts: '2026-04-06T04:00:03Z', type: 'file.changes', turnId: 1, round: 1, callIndex: 0, data: { tool: 'edit_file', files: [{ path: 'a.js', change: 'modified' }] } },
      { schema: auditSchemaVersion, sessionId: 'r4-v', seq: 5, ts: '2026-04-06T04:00:04Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'edit_file', callId: 'e1', status: 'ok' } },
      { schema: auditSchemaVersion, sessionId: 'r4-v', seq: 6, ts: '2026-04-06T04:00:05Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 1, data: { tool: 'shell', callId: 's1', command: cmd, exitCode: 0, status: 'ok' } },
      { schema: auditSchemaVersion, sessionId: 'r4-v', seq: 7, ts: '2026-04-06T04:00:06Z', type: 'model.response', turnId: 1, round: 2, data: { text: 'Done.', toolCalls: [] } },
      { schema: auditSchemaVersion, sessionId: 'r4-v', seq: 8, ts: '2026-04-06T04:00:07Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Done.' } },
    ]);
    assert.equal(tr.signals.verifiedAfterLastEdit, false, `"${cmd}" must NOT verify`);
  }

  // P1-1: Exact replay, loadAuditSessionContext, and listAuditSessions MUST agree when round 2 gets an extra out-of-round result
  const r4ParityDir = join(dir, 'r4-parity');
  await mkdir(r4ParityDir, { recursive: true });
  const r4ParityFile = join(r4ParityDir, 'parity.jsonl');
  const r4ParityEvents = [
    { schema: auditSchemaVersion, sessionId: 'r4-p', seq: 1, ts: '2026-04-06T04:01:00Z', type: 'session.start', data: { model: 'm', environment: { workspace: dir } } },
    { schema: auditSchemaVersion, sessionId: 'r4-p', seq: 2, ts: '2026-04-06T04:01:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Inspect' }] } },
    { schema: auditSchemaVersion, sessionId: 'r4-p', seq: 3, ts: '2026-04-06T04:01:02Z', type: 'model.response', turnId: 1, round: 1, data: { text: '', toolCalls: [{ id: 'c1', name: 'read_file', args: { path: 'a.js' } }] } },
    { schema: auditSchemaVersion, sessionId: 'r4-p', seq: 4, ts: '2026-04-06T04:01:03Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'read_file', callId: 'c1', status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 'r4-p', seq: 5, ts: '2026-04-06T04:01:04Z', type: 'context.compressed', turnId: 1, data: { mode: 'inline', summary: 'CANDIDATE_SUMMARY_R4' } },
    { schema: auditSchemaVersion, sessionId: 'r4-p', seq: 6, ts: '2026-04-06T04:01:05Z', type: 'model.response', turnId: 1, round: 2, data: { text: '', toolCalls: [{ id: 'c2', name: 'read_file', args: { path: 'b.js' } }] } },
    { schema: auditSchemaVersion, sessionId: 'r4-p', seq: 7, ts: '2026-04-06T04:01:06Z', type: 'tool.result', turnId: 1, round: 2, callIndex: 0, data: { tool: 'read_file', callId: 'c2', status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 'r4-p', seq: 8, ts: '2026-04-06T04:01:07Z', type: 'tool.result', turnId: 1, round: 99, callIndex: 0, data: { tool: 'read_file', callId: 'bogus', status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 'r4-p', seq: 9, ts: '2026-04-06T04:01:08Z', type: 'turn.end', turnId: 1, data: { status: 'cancelled', preservedProgress: true } },
  ];
  await writeFile(r4ParityFile, r4ParityEvents.map(e => JSON.stringify(e)).join('\n') + '\n');
  const [r4Exact] = buildTrajectories(r4ParityEvents, { contextMode: 'exact' });
  const r4Loaded = await loadAuditSessionContext(r4ParityFile, { workspace: dir });
  const r4Listed = await listAuditSessions({ auditDirs: [r4ParityDir], workspace: dir });
  assert.equal(JSON.stringify(r4Exact.messages).includes('CANDIDATE_SUMMARY_R4'), false, 'exact replay must NOT retain uncommitted summary when round 2 is poisoned by out-of-round result');
  assert.equal(r4Loaded.hadSummary, false);
  assert.equal(r4Listed[0].hadSummary, false);

  // 9. Round-5 regressions: P0 leaks + source preservation, missing tool-call name & omitted turnId parity, flag-agnostic vitest list rejection
  for (const [sample, secret] of [
    ['TOKEN=/secretXYZ123', 'secretXYZ123'],
    ['PASSWORD=abc&&def', 'abc&&def'],
    ['PASSWORD=abc.def(secret)', 'abc.def(secret)'],
    ['password = VerySecret123;', 'VerySecret123'],
    ['Pwd=PrivateValue9876;', 'PrivateValue9876'],
    ['token: abc.def', 'abc.def'],
    ['CONNECTION_STRING="AccountName=test;AccountKey=PrivateValue9876;"', 'PrivateValue9876'],
  ]) {
    const r1 = sanitizeValue(sample);
    const r2 = sanitizeValue(r1);
    assert.equal(r1.includes(secret), false, `Round-5 secret leak: ${sample} -> ${r1}`);
    assert.equal(r2, r1, `Round-5 idempotence: ${sample}`);
  }
  for (const codeLine of [
    'this.password = cfg.pw;',
    'this.password = fn();',
    'password = getpass()',
    'const obj = { password: value };',
    'type Options = { password: SecretString };',
    "const label = count === 1 ? 'token' : 'tokens';",
  ]) {
    assert.equal(sanitizeValue(codeLine), codeLine, `Round-5 source code must be preserved: ${codeLine}`);
  }

  for (const cmd of ['vitest --exclude foo list', 'npx vitest --retry 2 list', 'vitest --coverage.provider v8 list']) {
    const [tr] = buildTrajectories([
      { schema: auditSchemaVersion, sessionId: 'r5-v', seq: 1, ts: '2026-04-06T05:00:00Z', type: 'session.start', data: { model: 'm' } },
      { schema: auditSchemaVersion, sessionId: 'r5-v', seq: 2, ts: '2026-04-06T05:00:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Edit' }] } },
      { schema: auditSchemaVersion, sessionId: 'r5-v', seq: 3, ts: '2026-04-06T05:00:02Z', type: 'model.response', turnId: 1, round: 1, data: { text: '', toolCalls: [{ id: 'e1', name: 'edit_file', args: { path: 'a.js' } }, { id: 's1', name: 'shell', args: { command: cmd } }] } },
      { schema: auditSchemaVersion, sessionId: 'r5-v', seq: 4, ts: '2026-04-06T05:00:03Z', type: 'file.changes', turnId: 1, round: 1, callIndex: 0, data: { tool: 'edit_file', files: [{ path: 'a.js', change: 'modified' }] } },
      { schema: auditSchemaVersion, sessionId: 'r5-v', seq: 5, ts: '2026-04-06T05:00:04Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'edit_file', callId: 'e1', status: 'ok' } },
      { schema: auditSchemaVersion, sessionId: 'r5-v', seq: 6, ts: '2026-04-06T05:00:05Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 1, data: { tool: 'shell', callId: 's1', command: cmd, exitCode: 0, status: 'ok' } },
      { schema: auditSchemaVersion, sessionId: 'r5-v', seq: 7, ts: '2026-04-06T05:00:06Z', type: 'model.response', turnId: 1, round: 2, data: { text: 'Done.', toolCalls: [] } },
      { schema: auditSchemaVersion, sessionId: 'r5-v', seq: 8, ts: '2026-04-06T05:00:07Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Done.' } },
    ]);
    assert.equal(tr.signals.verifiedAfterLastEdit, false, `"${cmd}" must NOT verify`);
  }

  // Missing assistant tool-call name must fail structurallyValid and cannot be gold
  const [missingCallName] = buildTrajectories([
    { schema: auditSchemaVersion, sessionId: 'r5-mcn', seq: 1, ts: '2026-04-06T05:01:00Z', type: 'session.start', data: { model: 'm' } },
    { schema: auditSchemaVersion, sessionId: 'r5-mcn', seq: 2, ts: '2026-04-06T05:01:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Run' }] } },
    { schema: auditSchemaVersion, sessionId: 'r5-mcn', seq: 3, ts: '2026-04-06T05:01:02Z', type: 'model.response', turnId: 1, round: 1, data: { text: '', toolCalls: [{ id: 'c1', args: { path: 'a.js' } }] } },
    { schema: auditSchemaVersion, sessionId: 'r5-mcn', seq: 4, ts: '2026-04-06T05:01:03Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'read_file', callId: 'c1', status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 'r5-mcn', seq: 5, ts: '2026-04-06T05:01:04Z', type: 'model.response', turnId: 1, round: 2, data: { text: 'Done.', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 'r5-mcn', seq: 6, ts: '2026-04-06T05:01:05Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Done.' } },
    { schema: auditSchemaVersion, sessionId: 'r5-mcn', seq: 7, ts: '2026-04-06T05:01:06Z', type: 'turn.annotation', turnId: 1, data: { label: 'good' } },
  ]);
  assert.equal(missingCallName.signals.structurallyValid, false, 'missing assistant tool-call name must fail structurallyValid');
  assert.notEqual(missingCallName.signals.tier, 'gold');

  // Omitted turnId on tool.result in a round after inline compaction must agree across exact replay, loadAuditSessionContext, and listAuditSessions
  const r5OmitTurnDir = join(dir, 'r5-omit-tid');
  await mkdir(r5OmitTurnDir, { recursive: true });
  const r5OmitTurnFile = join(r5OmitTurnDir, 'omit.jsonl');
  const r5OmitTurnEvents = [
    { schema: auditSchemaVersion, sessionId: 'r5-ot', seq: 1, ts: '2026-04-06T05:02:00Z', type: 'session.start', data: { model: 'm', environment: { workspace: dir } } },
    { schema: auditSchemaVersion, sessionId: 'r5-ot', seq: 2, ts: '2026-04-06T05:02:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Inspect' }] } },
    { schema: auditSchemaVersion, sessionId: 'r5-ot', seq: 3, ts: '2026-04-06T05:02:02Z', type: 'context.compressed', turnId: 1, data: { mode: 'inline', summary: 'COMMITTED_OMITTED_TID_SUMMARY' } },
    { schema: auditSchemaVersion, sessionId: 'r5-ot', seq: 4, ts: '2026-04-06T05:02:03Z', type: 'model.response', turnId: 1, round: 1, data: { text: '', toolCalls: [{ id: 'c1', name: 'read_file', args: { path: 'a.js' } }] } },
    { schema: auditSchemaVersion, sessionId: 'r5-ot', seq: 5, ts: '2026-04-06T05:02:04Z', type: 'tool.result', round: 1, callIndex: 0, data: { tool: 'read_file', callId: 'c1', status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 'r5-ot', seq: 6, ts: '2026-04-06T05:02:05Z', type: 'turn.end', turnId: 1, data: { status: 'cancelled', preservedProgress: true } },
  ];
  await writeFile(r5OmitTurnFile, r5OmitTurnEvents.map(e => JSON.stringify(e)).join('\n') + '\n');
  const [r5Exact] = buildTrajectories(r5OmitTurnEvents, { contextMode: 'exact' });
  const r5Loaded = await loadAuditSessionContext(r5OmitTurnFile, { workspace: dir });
  const r5Listed = await listAuditSessions({ auditDirs: [r5OmitTurnDir], workspace: dir });
  assert.equal(JSON.stringify(r5Exact.messages).includes('COMMITTED_OMITTED_TID_SUMMARY'), true);
  assert.equal(r5Loaded.hadSummary, true);
  assert.equal(r5Listed[0].hadSummary, true);

  // 10. Round-6 regressions: P0 spaced password/ALL_CAPS token/spaced conn-string leaks, omitted turnId across resume/list/review, vitest option-value subcommand bypass
  for (const [sample, secret] of [
    ['password = abc&&def', 'abc&&def'],
    ['password = abc.def(secret)', 'abc.def(secret)'],
    ['TOKEN=SECRETACCESSVALUE', 'SECRETACCESSVALUE'],
    ['https://service.test/auth?token=SECRETACCESSVALUE', 'SECRETACCESSVALUE'],
    ['CONNECTION_STRING="Server=db;User Id=alex;Password=Very Secret123;"', 'Secret123'],
  ]) {
    const r1 = sanitizeValue(sample);
    const r2 = sanitizeValue(r1);
    assert.equal(r1.includes(secret), false, `Round-6 secret leak: ${sample} -> ${r1}`);
    assert.equal(r2, r1, `Round-6 idempotence: ${sample}`);
  }

  for (const cmd of ['vitest --exclude run list', 'npx vitest --root typecheck list']) {
    const [tr] = buildTrajectories([
      { schema: auditSchemaVersion, sessionId: 'r6-v', seq: 1, ts: '2026-04-06T06:00:00Z', type: 'session.start', data: { model: 'm' } },
      { schema: auditSchemaVersion, sessionId: 'r6-v', seq: 2, ts: '2026-04-06T06:00:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Edit' }] } },
      { schema: auditSchemaVersion, sessionId: 'r6-v', seq: 3, ts: '2026-04-06T06:00:02Z', type: 'model.response', turnId: 1, round: 1, data: { text: '', toolCalls: [{ id: 'e1', name: 'edit_file', args: { path: 'a.js' } }, { id: 's1', name: 'shell', args: { command: cmd } }] } },
      { schema: auditSchemaVersion, sessionId: 'r6-v', seq: 4, ts: '2026-04-06T06:00:03Z', type: 'file.changes', turnId: 1, round: 1, callIndex: 0, data: { tool: 'edit_file', files: [{ path: 'a.js', change: 'modified' }] } },
      { schema: auditSchemaVersion, sessionId: 'r6-v', seq: 5, ts: '2026-04-06T06:00:04Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'edit_file', callId: 'e1', status: 'ok' } },
      { schema: auditSchemaVersion, sessionId: 'r6-v', seq: 6, ts: '2026-04-06T06:00:05Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 1, data: { tool: 'shell', callId: 's1', command: cmd, exitCode: 0, status: 'ok' } },
      { schema: auditSchemaVersion, sessionId: 'r6-v', seq: 7, ts: '2026-04-06T06:00:06Z', type: 'model.response', turnId: 1, round: 2, data: { text: 'Done.', toolCalls: [] } },
      { schema: auditSchemaVersion, sessionId: 'r6-v', seq: 8, ts: '2026-04-06T06:00:07Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Done.' } },
    ]);
    assert.equal(tr.signals.verifiedAfterLastEdit, false, `"${cmd}" must NOT verify`);
    assert.notEqual(tr.signals.tier, 'gold');
  }

  // Omitted turnId on tool.result/file.changes: restored actionCount === 1, tool-only session listed, stale LGTM does NOT promote later edit to gold
  const r6OmitDir = join(dir, 'r6-omit');
  await mkdir(r6OmitDir, { recursive: true });
  const r6OmitFile = join(r6OmitDir, 'omit.jsonl');
  const r6OmitEvents = [
    { schema: auditSchemaVersion, sessionId: 'r6-o', seq: 1, ts: '2026-04-06T06:01:00Z', type: 'session.start', data: { model: 'm', environment: { workspace: dir } } },
    { schema: auditSchemaVersion, sessionId: 'r6-o', seq: 2, ts: '2026-04-06T06:01:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'First edit' }] } },
    { schema: auditSchemaVersion, sessionId: 'r6-o', seq: 3, ts: '2026-04-06T06:01:02Z', type: 'model.response', turnId: 1, round: 1, data: { text: '', toolCalls: [{ id: 'e1', name: 'edit_file', args: { path: 'a.js' } }] } },
    { schema: auditSchemaVersion, sessionId: 'r6-o', seq: 4, ts: '2026-04-06T06:01:03Z', type: 'file.changes', round: 1, callIndex: 0, data: { tool: 'edit_file', files: [{ path: 'a.js', change: 'modified' }] } },
    { schema: auditSchemaVersion, sessionId: 'r6-o', seq: 5, ts: '2026-04-06T06:01:04Z', type: 'tool.result', round: 1, callIndex: 0, data: { tool: 'edit_file', callId: 'e1', path: 'a.js', status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 'r6-o', seq: 6, ts: '2026-04-06T06:01:05Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: '' } },
    { schema: auditSchemaVersion, sessionId: 'r6-o', seq: 7, ts: '2026-04-06T06:01:06Z', type: 'review.result', data: { verdict: 'lgtm', reviewedTurnId: 1, text: 'LGTM' } },
    { schema: auditSchemaVersion, sessionId: 'r6-o', seq: 8, ts: '2026-04-06T06:01:07Z', type: 'turn.start', turnId: 2, data: { parts: [{ text: 'Second unreviewed edit' }] } },
    { schema: auditSchemaVersion, sessionId: 'r6-o', seq: 9, ts: '2026-04-06T06:01:08Z', type: 'model.response', turnId: 2, round: 1, data: { text: '', toolCalls: [{ id: 'e2', name: 'edit_file', args: { path: 'b.js' } }] } },
    { schema: auditSchemaVersion, sessionId: 'r6-o', seq: 10, ts: '2026-04-06T06:01:09Z', type: 'file.changes', round: 1, callIndex: 0, data: { tool: 'edit_file', files: [{ path: 'b.js', change: 'modified' }] } },
    { schema: auditSchemaVersion, sessionId: 'r6-o', seq: 11, ts: '2026-04-06T06:01:10Z', type: 'tool.result', round: 1, callIndex: 0, data: { tool: 'edit_file', callId: 'e2', path: 'b.js', status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 'r6-o', seq: 12, ts: '2026-04-06T06:01:11Z', type: 'model.response', turnId: 2, round: 2, data: { text: 'Edited b.js', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 'r6-o', seq: 13, ts: '2026-04-06T06:01:12Z', type: 'turn.end', turnId: 2, data: { status: 'completed', finalReply: 'Edited b.js' } },
  ];
  await writeFile(r6OmitFile, r6OmitEvents.map(e => JSON.stringify(e)).join('\n') + '\n');
  const [r6Traj] = buildTrajectories(r6OmitEvents);
  const r6Loaded = await loadAuditSessionContext(r6OmitFile, { workspace: dir });
  const r6Listed = await listAuditSessions({ auditDirs: [r6OmitDir], workspace: dir });
  assert.equal(r6Traj.signals.lgtmAfterLastEdit, false, 'stale LGTM from turn 1 must NOT promote turn 2 edit with omitted turnId to gold');
  assert.notEqual(r6Traj.signals.tier, 'gold');
  assert.equal(r6Loaded.recentTurns[0].actionCount, 1, 'tool-only turn with omitted turnId must preserve restored actionCount');
  assert.equal(r6Listed.length, 1, 'tool-only session with omitted turnId must be listed');
  assert.equal(r6Listed[0].turns, 2);

  // 11. Round-7 regressions: P0 quoted/structured UPPERCASE tokens, passphrase, query dotted-call, Address conn-string;
  //     P1 delayed LGTM with singular reviewedTurnId & turnIds, omitted turnId in shell/edit-steps exports,
  //     inline compaction + omitted-turnId post-compaction actions/reply, and Python source preservation.
  for (const [sample, secret] of [
    ['TOKEN="SECRETACCESSVALUE"', 'SECRETACCESSVALUE'],
    ['{"token":"SECRETACCESSVALUE"}', 'SECRETACCESSVALUE'],
    ['password = correcthorsebatterystaple', 'correcthorsebatterystaple'],
    ['password = my_secret_pw', 'my_secret_pw'],
    ['password = superSecret', 'superSecret'],
    ['https://service.test/auth?token=abc.def(secret)', 'abc.def(secret)'],
    ['CONNECTION_STRING="Address=db;Port=1234;Username=alex;Password=Very Secret123;"', 'Secret123'],
  ]) {
    const r1 = sanitizeValue(sample);
    const r2 = sanitizeValue(r1);
    assert.equal(r1.includes(secret), false, `Round-7 secret leak: ${sample} -> ${r1}`);
    assert.equal(r2, r1, `Round-7 idempotence: ${sample}`);
  }
  assert.deepEqual(sanitizeValue({ TOKEN: 'SECRETACCESSVALUE', token: 'SECRETACCESSVALUE' }), { TOKEN: '[redacted]', token: '[redacted]' });
  assert.deepEqual(sanitizeValue({ token: 'IDENTIFIER' }), { token: 'IDENTIFIER' });
  assert.equal(sanitizeValue('password = os.getenv("PASSWORD")'), 'password = os.getenv("PASSWORD")');
  assert.equal(sanitizeValue('password = os.environ["PASSWORD"]'), 'password = os.environ["PASSWORD"]');
  assert.equal(sanitizeValue('apiKey = os.environ["API_KEY"]'), 'apiKey = os.environ["API_KEY"]');
  assert.equal(sanitizeValue('token = tokenizer.eos_token'), 'token = tokenizer.eos_token');

  // Delayed LGTM arriving AFTER turn 2 edit with singular reviewedTurnId: 1 must NOT promote to gold (contiguous seqs!)
  const delayedLgtmEvents = [
    ...r6OmitEvents.filter(e => e.type !== 'review.result'),
    { schema: auditSchemaVersion, sessionId: 'r6-o', seq: 14, ts: '2026-04-06T06:01:13Z', type: 'review.result', data: { verdict: 'lgtm', reviewedTurnId: 1, text: 'Delayed LGTM for turn 1' } },
  ].map((e, i) => ({ ...e, seq: i + 1 }));
  const [delayedLgtmTraj] = buildTrajectories(delayedLgtmEvents);
  assert.equal(delayedLgtmTraj.signals.hasSequenceGap, false);
  assert.equal(delayedLgtmTraj.signals.lgtmAfterLastEdit, false, 'delayed LGTM with singular reviewedTurnId: 1 must not cover turn 2 edit');
  assert.notEqual(delayedLgtmTraj.signals.tier, 'gold');

  // Omitted turnId in buildShellSteps and buildEditSteps must preserve turnId, userGoal, reasoning, and non-swapped fileChanges
  const omitStepsEvents = [
    { schema: auditSchemaVersion, sessionId: 'r7-steps', seq: 1, ts: '2026-04-06T07:00:00Z', type: 'session.start', data: { model: 'm' } },
    { schema: auditSchemaVersion, sessionId: 'r7-steps', seq: 2, ts: '2026-04-06T07:00:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Goal 1' }] } },
    { schema: auditSchemaVersion, sessionId: 'r7-steps', seq: 3, ts: '2026-04-06T07:00:02Z', type: 'model.response', round: 1, data: { thoughts: 'Reason 1', text: '', toolCalls: [{ id: 's1', name: 'shell', args: { command: 'echo 1 > 1.js' } }, { id: 'e1', name: 'edit_file', args: { path: '1.js' } }] } },
    { schema: auditSchemaVersion, sessionId: 'r7-steps', seq: 4, ts: '2026-04-06T07:00:03Z', type: 'file.changes', round: 1, callIndex: 0, data: { tool: 'shell', files: [{ path: '1.js', change: 'modified' }] } },
    { schema: auditSchemaVersion, sessionId: 'r7-steps', seq: 5, ts: '2026-04-06T07:00:04Z', type: 'tool.result', round: 1, callIndex: 0, data: { tool: 'shell', callId: 's1', command: 'echo 1 > 1.js', exitCode: 0, status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 'r7-steps', seq: 6, ts: '2026-04-06T07:00:05Z', type: 'file.changes', round: 1, callIndex: 1, data: { tool: 'edit_file', files: [{ path: '1.js', change: 'modified' }] } },
    { schema: auditSchemaVersion, sessionId: 'r7-steps', seq: 7, ts: '2026-04-06T07:00:06Z', type: 'tool.result', round: 1, callIndex: 1, data: { tool: 'edit_file', callId: 'e1', path: '1.js', status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 'r7-steps', seq: 8, ts: '2026-04-06T07:00:07Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Done 1' } },
    { schema: auditSchemaVersion, sessionId: 'r7-steps', seq: 9, ts: '2026-04-06T07:00:08Z', type: 'turn.start', turnId: 2, data: { parts: [{ text: 'Goal 2' }] } },
    { schema: auditSchemaVersion, sessionId: 'r7-steps', seq: 10, ts: '2026-04-06T07:00:09Z', type: 'model.response', round: 1, data: { thoughts: 'Reason 2', text: '', toolCalls: [{ id: 's2', name: 'shell', args: { command: 'echo 2 > 2.js' } }, { id: 'e2', name: 'edit_file', args: { path: '2.js' } }] } },
    { schema: auditSchemaVersion, sessionId: 'r7-steps', seq: 11, ts: '2026-04-06T07:00:10Z', type: 'file.changes', round: 1, callIndex: 0, data: { tool: 'shell', files: [{ path: '2.js', change: 'modified' }] } },
    { schema: auditSchemaVersion, sessionId: 'r7-steps', seq: 12, ts: '2026-04-06T07:00:11Z', type: 'tool.result', round: 1, callIndex: 0, data: { tool: 'shell', callId: 's2', command: 'echo 2 > 2.js', exitCode: 0, status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 'r7-steps', seq: 13, ts: '2026-04-06T07:00:12Z', type: 'file.changes', round: 1, callIndex: 1, data: { tool: 'edit_file', files: [{ path: '2.js', change: 'modified' }] } },
    { schema: auditSchemaVersion, sessionId: 'r7-steps', seq: 14, ts: '2026-04-06T07:00:13Z', type: 'tool.result', round: 1, callIndex: 1, data: { tool: 'edit_file', callId: 'e2', path: '2.js', status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 'r7-steps', seq: 15, ts: '2026-04-06T07:00:14Z', type: 'turn.end', turnId: 2, data: { status: 'completed', finalReply: 'Done 2' } },
  ];
  const shSteps = buildShellSteps(omitStepsEvents);
  const edSteps = buildEditSteps(omitStepsEvents);
  assert.equal(shSteps.length, 2);
  assert.equal(shSteps[0].turnId, 1);
  assert.equal(shSteps[0].userGoal, 'Goal 1');
  assert.equal(shSteps[0].reasoning, 'Reason 1');
  assert.equal(shSteps[0].fileChanges.files[0].path, '1.js');
  assert.equal(shSteps[1].turnId, 2);
  assert.equal(shSteps[1].userGoal, 'Goal 2');
  assert.equal(shSteps[1].reasoning, 'Reason 2');
  assert.equal(shSteps[1].fileChanges.files[0].path, '2.js');
  assert.equal(edSteps.length, 2);
  assert.equal(edSteps[0].turnId, 1);
  assert.equal(edSteps[0].userGoal, 'Goal 1');
  assert.equal(edSteps[0].reasoning, 'Reason 1');
  assert.equal(edSteps[0].fileChanges.files[0].path, '1.js');
  assert.equal(edSteps[1].turnId, 2);
  assert.equal(edSteps[1].userGoal, 'Goal 2');
  assert.equal(edSteps[1].reasoning, 'Reason 2');
  assert.equal(edSteps[1].fileChanges.files[0].path, '2.js');

  // Fully omitted turnId (even on turn.start) must still NEVER swap fileChanges or reasoning across consecutive turns
  const fullyOmitEvents = omitStepsEvents.map(e => {
    const copy = { ...e };
    delete copy.turnId;
    return copy;
  });
  const shFullOmit = buildShellSteps(fullyOmitEvents);
  const edFullOmit = buildEditSteps(fullyOmitEvents);
  assert.equal(shFullOmit[0].userGoal, 'Goal 1');
  assert.equal(shFullOmit[0].reasoning, 'Reason 1');
  assert.equal(shFullOmit[0].fileChanges.files[0].path, '1.js');
  assert.equal(shFullOmit[1].userGoal, 'Goal 2');
  assert.equal(shFullOmit[1].reasoning, 'Reason 2');
  assert.equal(shFullOmit[1].fileChanges.files[0].path, '2.js');
  assert.equal(edFullOmit[0].userGoal, 'Goal 1');
  assert.equal(edFullOmit[0].reasoning, 'Reason 1');
  assert.equal(edFullOmit[0].fileChanges.files[0].path, '1.js');
  assert.equal(edFullOmit[1].userGoal, 'Goal 2');
  assert.equal(edFullOmit[1].reasoning, 'Reason 2');
  assert.equal(edFullOmit[1].fileChanges.files[0].path, '2.js');

  // Inline compaction followed by omitted-turnId tool.result and omitted-turnId turn.end restores actionCount, finalReply,
  // AND avoids duplicating user prompts / injecting spurious [Restored prior context.] across trailing-newline, multipart, and attachment prompts.
  for (const [label, userParts] of [
    ['plain', [{ text: 'Compact then run' }]],
    ['trailing-nl', [{ text: 'Inspect\n' }]],
    ['multipart', [{ text: 'Part A\n' }, { text: 'Part B' }]],
    ['mixed-attach', [{ text: 'Check img' }, { inlineData: { mimeType: 'image/png', omitted: true } }]],
  ]) {
    const f = join(dir, `r8-inline-${label}.jsonl`);
    await writeFile(f, [
      { schema: auditSchemaVersion, sessionId: `r8-inl-${label}`, seq: 1, ts: '2026-04-06T07:01:00Z', type: 'session.start', data: { model: 'm', environment: { workspace: dir } } },
      { schema: auditSchemaVersion, sessionId: `r8-inl-${label}`, seq: 2, ts: '2026-04-06T07:01:01Z', type: 'turn.start', turnId: 1, data: { parts: userParts } },
      { schema: auditSchemaVersion, sessionId: `r8-inl-${label}`, seq: 3, ts: '2026-04-06T07:01:02Z', type: 'context.compressed', turnId: 1, data: { mode: 'inline', summary: 'Committed mid-turn summary', keptMessages: [{ role: 'user', parts: userParts }] } },
      { schema: auditSchemaVersion, sessionId: `r8-inl-${label}`, seq: 4, ts: '2026-04-06T07:01:03Z', type: 'model.response', round: 1, data: { text: '', toolCalls: [{ id: 'c1', name: 'read_file', args: { path: 'a.js' } }] } },
      { schema: auditSchemaVersion, sessionId: `r8-inl-${label}`, seq: 5, ts: '2026-04-06T07:01:04Z', type: 'tool.result', round: 1, callIndex: 0, data: { tool: 'read_file', callId: 'c1', path: 'a.js', status: 'ok' } },
      { schema: auditSchemaVersion, sessionId: `r8-inl-${label}`, seq: 6, ts: '2026-04-06T07:01:05Z', type: 'model.response', round: 2, data: { text: 'Post-compaction reply', toolCalls: [] } },
      { schema: auditSchemaVersion, sessionId: `r8-inl-${label}`, seq: 7, ts: '2026-04-06T07:01:06Z', type: 'turn.end', data: { status: 'completed', finalReply: 'Post-compaction reply' } },
    ].map(e => JSON.stringify(e)).join('\n') + '\n');
    const loaded = await loadAuditSessionContext(f, { workspace: dir });
    assert.equal(loaded.hadSummary, true, `inline ${label}`);
    assert.equal(loaded.recentTurns.length, 1, `inline ${label}`);
    assert.equal(loaded.recentTurns[0].actionCount, 1, `inline ${label}`);
    assert.equal(loaded.lastReply, 'Post-compaction reply', `inline ${label}`);
    const contentsJson = JSON.stringify(loaded.context.contents);
    assert.equal(contentsJson.includes('[Restored prior context.]'), false, `inline ${label} must not inject spurious [Restored prior context.]`);
    assert.equal(loaded.context.contents.filter(m => m.role === 'user').length, 2, `inline ${label} should have summary user + 1 non-duplicated turn prompt`);
  }

  // 12. Round-8 regressions: P0-1/P0-3/P1-1 redaction + idempotence + source preservation, P1-2 LGTM explicit coverage membership, P1-5 dry-run verifiers
  for (const [sample, secret] of [
    ['api_key = correcthorsebatterystaple', 'correcthorsebatterystaple'],
    ['access_token = my_secret_pw', 'my_secret_pw'],
    ['password = superSecret;', 'superSecret'],
    ['password = my_secret_pw;', 'my_secret_pw'],
    ['token: superSecret', 'superSecret'],
    ['https://service.test/auth?token=123456', '123456'],
    ['DATABASE_URL="jdbc:oracle:thin:alex/VerySecret123@db:1521:orcl"', 'VerySecret123'],
    ['CONNECTION_STRING="Driver={SQL Server};Server=db;UID=alex;PWD={Very;Secret123};"', 'Secret123'],
    ['CONNECTION_STRING="Driver={SQL Server};Server=db;UID=alex;PWD={Very}}Secret;123};"', 'Secret'],
    ['API_KEY=YWJjZA==;Pwd=/private123', 'private123'],
    ['API_KEY=YWJjZA==;Pwd=/private123', 'YWJjZA=='],
    ['{"content":"TOKEN=\\"SECRETACCESSVALUE\\"\\n{\\"token\\":\\"SECRETACCESSVALUE\\"}"}', 'SECRETACCESSVALUE'],
    ['{"content":"TOKEN=\\"SECRETACCESSVALUE', 'SECRETACCESSVALUE'],
  ]) {
    const r1 = sanitizeValue(sample);
    const r2 = sanitizeValue(r1);
    assert.equal(r1.includes(secret), false, `Round-8 secret leak: ${sample} -> ${r1}`);
    assert.equal(r2, r1, `Round-8 strict idempotence failed: ${sample} -> pass1=${r1} pass2=${r2}`);
  }
  for (const codeLine of [
    'const prompt = "Password: ";',
    'const url = "/login?token=" + encodeURIComponent(token);',
    'const s = "const prompt = \\"Password: \\";";',
    'password=os.getenv("PASSWORD")',
    'password = config.password',
    'token = next(tokens)',
    'apiKey = config.apiKey',
    'apiKey = geminiKeyEnv;',
  ]) {
    const r1 = sanitizeValue(codeLine);
    assert.equal(r1, codeLine, `Round-8 source preservation failed: ${codeLine} -> ${r1}`);
    assert.equal(sanitizeValue(r1), r1);
  }

  // P1-2: LGTM explicit coverage requires membership of lastEditTurnId (not merely max >= lastEditTurnId) & rejects malformed string turn IDs
  const baseThreeTurnEvents = [
    { schema: auditSchemaVersion, sessionId: 'r8-lgtm', seq: 1, ts: '2026-04-06T08:00:00Z', type: 'session.start', data: { model: 'm' } },
    { schema: auditSchemaVersion, sessionId: 'r8-lgtm', seq: 2, ts: '2026-04-06T08:00:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Edit 1' }] } },
    { schema: auditSchemaVersion, sessionId: 'r8-lgtm', seq: 3, ts: '2026-04-06T08:00:02Z', type: 'model.response', turnId: 1, round: 1, data: { text: '', toolCalls: [{ id: 'e1', name: 'edit_file', args: { path: 'a.js' } }] } },
    { schema: auditSchemaVersion, sessionId: 'r8-lgtm', seq: 4, ts: '2026-04-06T08:00:03Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'edit_file', callId: 'e1', path: 'a.js', status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 'r8-lgtm', seq: 5, ts: '2026-04-06T08:00:04Z', type: 'model.response', turnId: 1, round: 2, data: { text: 'Done 1', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 'r8-lgtm', seq: 6, ts: '2026-04-06T08:00:05Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Done 1' } },
    { schema: auditSchemaVersion, sessionId: 'r8-lgtm', seq: 7, ts: '2026-04-06T08:00:06Z', type: 'turn.start', turnId: 2, data: { parts: [{ text: 'Edit 2' }] } },
    { schema: auditSchemaVersion, sessionId: 'r8-lgtm', seq: 8, ts: '2026-04-06T08:00:07Z', type: 'model.response', turnId: 2, round: 1, data: { text: '', toolCalls: [{ id: 'e2', name: 'edit_file', args: { path: 'b.js' } }] } },
    { schema: auditSchemaVersion, sessionId: 'r8-lgtm', seq: 9, ts: '2026-04-06T08:00:08Z', type: 'tool.result', turnId: 2, round: 1, callIndex: 0, data: { tool: 'edit_file', callId: 'e2', path: 'b.js', status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 'r8-lgtm', seq: 10, ts: '2026-04-06T08:00:09Z', type: 'model.response', turnId: 2, round: 2, data: { text: 'Done 2', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 'r8-lgtm', seq: 11, ts: '2026-04-06T08:00:10Z', type: 'turn.end', turnId: 2, data: { status: 'completed', finalReply: 'Done 2' } },
    { schema: auditSchemaVersion, sessionId: 'r8-lgtm', seq: 12, ts: '2026-04-06T08:00:11Z', type: 'turn.start', turnId: 3, data: { parts: [{ text: 'Explain' }] } },
    { schema: auditSchemaVersion, sessionId: 'r8-lgtm', seq: 13, ts: '2026-04-06T08:00:12Z', type: 'model.response', turnId: 3, round: 1, data: { text: 'Explained', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 'r8-lgtm', seq: 14, ts: '2026-04-06T08:00:13Z', type: 'turn.end', turnId: 3, data: { status: 'completed', finalReply: 'Explained' } },
  ];
  for (const [payload, expectedCovers] of [
    [{ verdict: 'lgtm', turnIds: [1, 2] }, true],
    [{ verdict: 'lgtm', turnIds: [1, 3] }, false],
    [{ verdict: 'lgtm', turnIds: [3] }, false],
    [{ verdict: 'lgtm', reviewedTurnId: 3 }, false],
    [{ verdict: 'lgtm', turnIds: ['1'] }, false],
    [{ verdict: 'lgtm', reviewedTurnId: '1' }, false],
  ]) {
    const [t] = buildTrajectories([
      ...baseThreeTurnEvents,
      { schema: auditSchemaVersion, sessionId: 'r8-lgtm', seq: 15, ts: '2026-04-06T08:00:14Z', type: 'review.result', data: payload },
    ]);
    assert.equal(t.signals.lgtmAfterLastEdit, expectedCovers, `LGTM coverage mismatch for ${JSON.stringify(payload)}`);
    assert.equal(t.signals.tier === 'gold', expectedCovers, `tier mismatch for ${JSON.stringify(payload)}`);
  }

  // P1-5: Dry-run / list-only verifier commands must NOT qualify edits for gold
  for (const dryCmd of [
    'make test -n',
    'make test --just-print',
    'make -nk test',
    'pytest --fixtures',
    'tsc --listFilesOnly',
    'cargo test --no-run',
    'go test -list .',
  ]) {
    const dryEvents = [
      { schema: auditSchemaVersion, sessionId: 'r8-dry', seq: 1, ts: '2026-04-06T08:10:00Z', type: 'session.start', data: { model: 'm' } },
      { schema: auditSchemaVersion, sessionId: 'r8-dry', seq: 2, ts: '2026-04-06T08:10:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Edit and check' }] } },
      { schema: auditSchemaVersion, sessionId: 'r8-dry', seq: 3, ts: '2026-04-06T08:10:02Z', type: 'model.response', turnId: 1, round: 1, data: { text: '', toolCalls: [{ id: 'e1', name: 'edit_file', args: { path: 'a.js' } }, { id: 's1', name: 'shell', args: { command: dryCmd } }] } },
      { schema: auditSchemaVersion, sessionId: 'r8-dry', seq: 4, ts: '2026-04-06T08:10:03Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'edit_file', callId: 'e1', path: 'a.js', status: 'ok' } },
      { schema: auditSchemaVersion, sessionId: 'r8-dry', seq: 5, ts: '2026-04-06T08:10:04Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 1, data: { tool: 'shell', callId: 's1', command: dryCmd, exitCode: 0, status: 'ok' } },
      { schema: auditSchemaVersion, sessionId: 'r8-dry', seq: 6, ts: '2026-04-06T08:10:05Z', type: 'model.response', turnId: 1, round: 2, data: { text: 'Done', toolCalls: [] } },
      { schema: auditSchemaVersion, sessionId: 'r8-dry', seq: 7, ts: '2026-04-06T08:10:06Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Done' } },
    ];
    const [dt] = buildTrajectories(dryEvents);
    assert.equal(dt.signals.verifiedAfterLastEdit, false, `dry-run command must not verify: ${dryCmd}`);
    assert.notEqual(dt.signals.tier, 'gold', `dry-run command must not produce gold: ${dryCmd}`);
  }

  // 13. Round-9 regressions: P0-1/P0-2/P0-3/P1-1 redaction + quote-boundary rewind + multi-cookie idempotence + source preservation,
  //     P1-2 omitted-turnId LGTM coverage, P1-3 coalesced multipart inline compaction & pre-compaction actions, P1-5 extended dry-run verifiers.
  for (const [sample, secret] of [
    ['service_pwd=SECRETACCESSVALUE', 'SECRETACCESSVALUE'],
    ['token: 123456', '123456'],
    ['token = superSecret;', 'superSecret'],
    ['API_KEY="YWJjZA==";Pwd=/private123', 'private123'],
    ['API_KEY="YWJjZA==";Pwd=/private123', 'YWJjZA=='],
    ['DATABASE_URL="jdbc:oracle:thin:alex/Very\'Secret123@db:1521:orcl"', 'Secret123'],
    ['const prompt = "Password: "; const password = "SECRETACCESSVALUE";', 'SECRETACCESSVALUE'],
    [JSON.stringify({ path: 'out.txt', content: 'const prompt = "Password: ";\nTOKEN="SECRETACCESSVALUE"' }).slice(0, -1), 'SECRETACCESSVALUE'],
    ['{"cookie":"Cookie: sid=FIRSTVALUE","header":"Cookie: sid=SECRETACCESSVALUE"}', 'FIRSTVALUE'],
    ['{"cookie":"Cookie: sid=FIRSTVALUE","header":"Cookie: sid=SECRETACCESSVALUE"}', 'SECRETACCESSVALUE'],
  ]) {
    const r1 = sanitizeValue(sample);
    const r2 = sanitizeValue(r1);
    assert.equal(r1.includes(secret), false, `Round-9 secret leak: ${sample} -> ${r1}`);
    assert.equal(r2, r1, `Round-9 strict idempotence failed: ${sample} -> pass1=${r1} pass2=${r2}`);
  }
  for (const codeSample of [
    JSON.stringify({ content: 'const prompt = "Password: ";\nconst url = "/login?token=" + encodeURIComponent(token);' }),
    'token = next(tokens, None)',
    'password = getpass("Password: ")',
    'function f(token: Token) {}',
    'token = tokenizer(text, return_tensors="pt")',
  ]) {
    const r1 = sanitizeValue(codeSample);
    assert.equal(r1, codeSample, `Round-9 source preservation failed: ${codeSample} -> ${r1}`);
    assert.equal(sanitizeValue(r1), r1);
  }

  // P1-2: Omitted edit turnId must NEVER let stale or malformed LGTM promote to gold
  const r9Edit1Anon2 = [
    { schema: auditSchemaVersion, sessionId: 'r9-lgtm1', seq: 1, ts: '2026-04-06T09:00:00Z', type: 'session.start', data: { model: 'm' } },
    { schema: auditSchemaVersion, sessionId: 'r9-lgtm1', seq: 2, ts: '2026-04-06T09:00:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Edit 1' }] } },
    { schema: auditSchemaVersion, sessionId: 'r9-lgtm1', seq: 3, ts: '2026-04-06T09:00:02Z', type: 'model.response', turnId: 1, round: 1, data: { text: '', toolCalls: [{ id: 'e1', name: 'edit_file', args: { path: 'a.js' } }] } },
    { schema: auditSchemaVersion, sessionId: 'r9-lgtm1', seq: 4, ts: '2026-04-06T09:00:03Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'edit_file', callId: 'e1', path: 'a.js', status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 'r9-lgtm1', seq: 5, ts: '2026-04-06T09:00:04Z', type: 'model.response', turnId: 1, round: 2, data: { text: 'Done 1', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 'r9-lgtm1', seq: 6, ts: '2026-04-06T09:00:05Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Done 1' } },
    { schema: auditSchemaVersion, sessionId: 'r9-lgtm1', seq: 7, ts: '2026-04-06T09:00:06Z', type: 'turn.start', data: { parts: [{ text: 'Edit 2 anon' }] } },
    { schema: auditSchemaVersion, sessionId: 'r9-lgtm1', seq: 8, ts: '2026-04-06T09:00:07Z', type: 'model.response', round: 1, data: { text: '', toolCalls: [{ id: 'e2', name: 'edit_file', args: { path: 'b.js' } }] } },
    { schema: auditSchemaVersion, sessionId: 'r9-lgtm1', seq: 9, ts: '2026-04-06T09:00:08Z', type: 'tool.result', round: 1, callIndex: 0, data: { tool: 'edit_file', callId: 'e2', path: 'b.js', status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 'r9-lgtm1', seq: 10, ts: '2026-04-06T09:00:09Z', type: 'model.response', round: 2, data: { text: 'Done 2', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 'r9-lgtm1', seq: 11, ts: '2026-04-06T09:00:10Z', type: 'turn.end', data: { status: 'completed', finalReply: 'Done 2' } },
    { schema: auditSchemaVersion, sessionId: 'r9-lgtm1', seq: 12, ts: '2026-04-06T09:00:11Z', type: 'review.result', data: { verdict: 'lgtm', turnIds: [1] } },
  ];
  const [r9L1] = buildTrajectories(r9Edit1Anon2);
  assert.equal(r9L1.signals.lgtmAfterLastEdit, false);
  assert.notEqual(r9L1.signals.tier, 'gold');

  const r9AllAnonBase = [
    { schema: auditSchemaVersion, sessionId: 'r9-lgtm2', seq: 1, ts: '2026-04-06T09:01:00Z', type: 'session.start', data: { model: 'm' } },
    { schema: auditSchemaVersion, sessionId: 'r9-lgtm2', seq: 2, ts: '2026-04-06T09:01:01Z', type: 'turn.start', data: { parts: [{ text: 'Edit 1' }] } },
    { schema: auditSchemaVersion, sessionId: 'r9-lgtm2', seq: 3, ts: '2026-04-06T09:01:02Z', type: 'model.response', round: 1, data: { text: '', toolCalls: [{ id: 'e1', name: 'edit_file', args: { path: 'a.js' } }] } },
    { schema: auditSchemaVersion, sessionId: 'r9-lgtm2', seq: 4, ts: '2026-04-06T09:01:03Z', type: 'tool.result', round: 1, callIndex: 0, data: { tool: 'edit_file', callId: 'e1', path: 'a.js', status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 'r9-lgtm2', seq: 5, ts: '2026-04-06T09:01:04Z', type: 'model.response', round: 2, data: { text: 'Done 1', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 'r9-lgtm2', seq: 6, ts: '2026-04-06T09:01:05Z', type: 'turn.end', data: { status: 'completed', finalReply: 'Done 1' } },
    { schema: auditSchemaVersion, sessionId: 'r9-lgtm2', seq: 7, ts: '2026-04-06T09:01:06Z', type: 'review.request', data: { reviewId: 1 } },
    { schema: auditSchemaVersion, sessionId: 'r9-lgtm2', seq: 8, ts: '2026-04-06T09:01:07Z', type: 'turn.start', data: { parts: [{ text: 'Edit 2' }] } },
    { schema: auditSchemaVersion, sessionId: 'r9-lgtm2', seq: 9, ts: '2026-04-06T09:01:08Z', type: 'model.response', round: 1, data: { text: '', toolCalls: [{ id: 'e2', name: 'edit_file', args: { path: 'b.js' } }] } },
    { schema: auditSchemaVersion, sessionId: 'r9-lgtm2', seq: 10, ts: '2026-04-06T09:01:09Z', type: 'tool.result', round: 1, callIndex: 0, data: { tool: 'edit_file', callId: 'e2', path: 'b.js', status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 'r9-lgtm2', seq: 11, ts: '2026-04-06T09:01:10Z', type: 'model.response', round: 2, data: { text: 'Done 2', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 'r9-lgtm2', seq: 12, ts: '2026-04-06T09:01:11Z', type: 'turn.end', data: { status: 'completed', finalReply: 'Done 2' } },
  ];
  for (const revData of [
    { verdict: 'lgtm', turnIds: ['1'] },
    { verdict: 'lgtm', reviewedTurnId: '1' },
    { reviewId: 1, verdict: 'lgtm', turnIds: [] },
  ]) {
    const [t] = buildTrajectories([
      ...r9AllAnonBase,
      { schema: auditSchemaVersion, sessionId: 'r9-lgtm2', seq: 13, ts: '2026-04-06T09:01:12Z', type: 'review.result', data: revData },
    ]);
    assert.equal(t.signals.lgtmAfterLastEdit, false, `anon edit LGTM bypass: ${JSON.stringify(revData)}`);
    assert.notEqual(t.signals.tier, 'gold');
  }

  // P1-3: Coalesced adjacent text parts (`[{text:"inspect"},{text:"more"}]`) + pre-compaction read_file action restored cleanly
  const r9InlineFile = join(dir, 'r9-inline-coalesce.jsonl');
  await writeFile(r9InlineFile, [
    { schema: auditSchemaVersion, sessionId: 'r9-inl', seq: 1, ts: '2026-04-06T09:02:00Z', type: 'session.start', data: { model: 'm', environment: { workspace: dir } } },
    { schema: auditSchemaVersion, sessionId: 'r9-inl', seq: 2, ts: '2026-04-06T09:02:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'inspect' }, { text: 'more' }] } },
    { schema: auditSchemaVersion, sessionId: 'r9-inl', seq: 3, ts: '2026-04-06T09:02:02Z', type: 'model.response', turnId: 1, round: 1, data: { text: '', toolCalls: [{ id: 'r1', name: 'read_file', args: { path: 'pre.js' } }] } },
    { schema: auditSchemaVersion, sessionId: 'r9-inl', seq: 4, ts: '2026-04-06T09:02:03Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'read_file', callId: 'r1', path: 'pre.js', status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 'r9-inl', seq: 5, ts: '2026-04-06T09:02:04Z', type: 'context.compressed', turnId: 1, data: { mode: 'inline', summary: 'Mid-turn summary', keptMessages: [{ role: 'user', parts: [{ text: 'inspectmore' }] }] } },
    { schema: auditSchemaVersion, sessionId: 'r9-inl', seq: 6, ts: '2026-04-06T09:02:05Z', type: 'model.response', round: 2, data: { text: 'All done', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 'r9-inl', seq: 7, ts: '2026-04-06T09:02:06Z', type: 'turn.end', data: { status: 'completed', finalReply: 'All done' } },
  ].map(e => JSON.stringify(e)).join('\n') + '\n');
  const r9InlineLoaded = await loadAuditSessionContext(r9InlineFile, { workspace: dir });
  assert.equal(r9InlineLoaded.recentTurns.length, 1);
  assert.equal(r9InlineLoaded.recentTurns[0].actionCount, 1, 'pre-compaction read_file must be preserved in restored actionCount');
  assert.equal(r9InlineLoaded.lastReply, 'All done');
  assert.equal(JSON.stringify(r9InlineLoaded.context.contents).includes('[Restored prior context.]'), false);
  assert.equal(r9InlineLoaded.context.contents.filter(m => m.role === 'user').length, 2);

  // P1-5: Extended dry-run / collection-only verifier commands
  for (const dryCmd of [
    'make test -nj2',
    'MAKEFLAGS=-n make test',
    'MAKEFLAGS=nj2 make test',
    'env MAKEFLAGS=--dry-run make test',
    'pytest --collectonly',
    'pytest --setupplan',
    'PYTEST_ADDOPTS="--collect-only" pytest',
    'go test -test.list .',
    'ctest -N',
    'ctest --show-only',
  ]) {
    const dryEvents = [
      { schema: auditSchemaVersion, sessionId: 'r9-dry', seq: 1, ts: '2026-04-06T09:10:00Z', type: 'session.start', data: { model: 'm' } },
      { schema: auditSchemaVersion, sessionId: 'r9-dry', seq: 2, ts: '2026-04-06T09:10:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Edit and check' }] } },
      { schema: auditSchemaVersion, sessionId: 'r9-dry', seq: 3, ts: '2026-04-06T09:10:02Z', type: 'model.response', turnId: 1, round: 1, data: { text: '', toolCalls: [{ id: 'e1', name: 'edit_file', args: { path: 'a.js' } }, { id: 's1', name: 'shell', args: { command: dryCmd } }] } },
      { schema: auditSchemaVersion, sessionId: 'r9-dry', seq: 4, ts: '2026-04-06T09:10:03Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'edit_file', callId: 'e1', path: 'a.js', status: 'ok' } },
      { schema: auditSchemaVersion, sessionId: 'r9-dry', seq: 5, ts: '2026-04-06T09:10:04Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 1, data: { tool: 'shell', callId: 's1', command: dryCmd, exitCode: 0, status: 'ok' } },
      { schema: auditSchemaVersion, sessionId: 'r9-dry', seq: 6, ts: '2026-04-06T09:10:05Z', type: 'model.response', turnId: 1, round: 2, data: { text: 'Done', toolCalls: [] } },
      { schema: auditSchemaVersion, sessionId: 'r9-dry', seq: 7, ts: '2026-04-06T09:10:06Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Done' } },
    ];
    const [dt] = buildTrajectories(dryEvents);
    assert.equal(dt.signals.verifiedAfterLastEdit, false, `Round-9 dry-run command must not verify: ${dryCmd}`);
    assert.notEqual(dt.signals.tier, 'gold', `Round-9 dry-run command must not produce gold: ${dryCmd}`);
  }

  // 14. Round-10 regressions: P0-1 HEAD regressions, P0-2 apostrophe/escaped-quote/dangling-backslash,
  //     P0-3 quoted/attribute-named Cookie headers, P1-1 JSON-serialized JS declarations,
  //     P1-2 mismatched reviewId type (1 vs "1"), P1-3 export/post-target/clustered Make & pytest dry-runs.
  for (const [sample, secret] of [
    ['const password = 123456;', '123456'],
    ['const api_key = 123456789;', '123456789'],
    ['{proxy_auth:"SECRETACCESSVALUE"}', 'SECRETACCESSVALUE'],
    ['DATABASE_URL="jdbc:oracle:thin:alex/Very Secret123@db:1521:orcl"', 'Secret123'],
    ['API_KEY="abc\\"def";Pwd=/private123', 'private123'],
    ['API_KEY="abc\\"def";Pwd=/private123', 'abc'],
    ["don't log password='SECRETACCESSVALUE'", 'SECRETACCESSVALUE'],
    [JSON.stringify({ content: 'const s = \'"\';\nTOKEN="SECRETACCESSVALUE"' }).slice(0, -1), 'SECRETACCESSVALUE'],
    [JSON.stringify({ content: 'const s = \'"\';\nTOKEN="SECRETACCESSVALUE' }).slice(0, -1), 'SECRETACCESSVALUE'],
    ['{"password":"hunter2\\', 'hunter2'],
    ['Cookie: secure=SECRETACCESSVALUE', 'SECRETACCESSVALUE'],
    ['Set-Cookie: secure=SECRETACCESSVALUE; Path=/', 'SECRETACCESSVALUE'],
  ]) {
    const r1 = sanitizeValue(sample);
    const r2 = sanitizeValue(r1);
    assert.equal(r1.includes(secret), false, `Round-10 secret leak: ${sample} -> ${r1}`);
    assert.equal(r2, r1, `Round-10 strict idempotence failed: ${sample} -> pass1=${r1} pass2=${r2}`);
  }
  assert.deepEqual(sanitizeValue({ proxy_auth: 'SECRETACCESSVALUE' }), { proxy_auth: '[redacted]' });
  const r10CookieJson = JSON.stringify({ one: 'Cookie: sid=FIRSTVALUE', two: 'Set-Cookie: sid="SECRETACCESSVALUE"; Path=/' });
  const r10CookieSan = sanitizeValue(r10CookieJson);
  assert.equal(r10CookieSan.includes('FIRSTVALUE'), false);
  assert.equal(r10CookieSan.includes('SECRETACCESSVALUE'), false);
  assert.equal(sanitizeValue(r10CookieSan), r10CookieSan);
  assert.deepEqual(JSON.parse(r10CookieSan), { one: 'Cookie: sid=[redacted]', two: 'Set-Cookie: sid="[redacted]"; Path=/' });

  // P1-1: JSON-serialized multi-line JS declarations remain intact
  const r10DelegatedJs = JSON.stringify({
    text: 'const token = accessToken;\nconst token = await getToken();\nconst password = getUserPassword(request);\nexport const apiKey = getKey();\n',
  });
  assert.equal(sanitizeValue(r10DelegatedJs), r10DelegatedJs);

  // P1-2: Mismatched reviewId type (`1` vs `"1"`) must still match pending request and block stale LGTM gold promotion
  const [r10RevTraj] = buildTrajectories([
    ...r9AllAnonBase,
    { schema: auditSchemaVersion, sessionId: 'r9-lgtm2', seq: 13, ts: '2026-04-06T09:01:12Z', type: 'review.result', data: { reviewId: '1', verdict: 'lgtm', turnIds: [] } },
  ]);
  assert.equal(r10RevTraj.signals.lgtmAfterLastEdit, false);
  assert.notEqual(r10RevTraj.signals.tier, 'gold');

  // P1-3: Exported env dry-run setup, post-target MAKEFLAGS, and clustered `-nC.`
  for (const dryCmd of [
    'export MAKEFLAGS=-n && make test',
    'make test MAKEFLAGS=-n',
    'export PYTEST_ADDOPTS="--collect-only"; pytest',
    'make test -nC.',
  ]) {
    const dryEvents = [
      { schema: auditSchemaVersion, sessionId: 'r10-dry', seq: 1, ts: '2026-04-06T10:10:00Z', type: 'session.start', data: { model: 'm' } },
      { schema: auditSchemaVersion, sessionId: 'r10-dry', seq: 2, ts: '2026-04-06T10:10:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Edit and check' }] } },
      { schema: auditSchemaVersion, sessionId: 'r10-dry', seq: 3, ts: '2026-04-06T10:10:02Z', type: 'model.response', turnId: 1, round: 1, data: { text: '', toolCalls: [{ id: 'e1', name: 'edit_file', args: { path: 'a.js' } }, { id: 's1', name: 'shell', args: { command: dryCmd } }] } },
      { schema: auditSchemaVersion, sessionId: 'r10-dry', seq: 4, ts: '2026-04-06T10:10:03Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'edit_file', callId: 'e1', path: 'a.js', status: 'ok' } },
      { schema: auditSchemaVersion, sessionId: 'r10-dry', seq: 5, ts: '2026-04-06T10:10:04Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 1, data: { tool: 'shell', callId: 's1', command: dryCmd, exitCode: 0, status: 'ok' } },
      { schema: auditSchemaVersion, sessionId: 'r10-dry', seq: 6, ts: '2026-04-06T10:10:05Z', type: 'model.response', turnId: 1, round: 2, data: { text: 'Done', toolCalls: [] } },
      { schema: auditSchemaVersion, sessionId: 'r10-dry', seq: 7, ts: '2026-04-06T10:10:06Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Done' } },
    ];
    const [dt] = buildTrajectories(dryEvents);
    assert.equal(dt.signals.verifiedAfterLastEdit, false, `Round-10 dry-run command must not verify: ${dryCmd}`);
    assert.notEqual(dt.signals.tier, 'gold', `Round-10 dry-run command must not produce gold: ${dryCmd}`);
  }

  // 15. Round-11 regressions: JSON-serialized HTTP Authorization/X-API-Key/nested-Cookie headers and escaped-backslash connection strings
  //     must remain valid JSON, redact on pass 1, and stay strictly idempotent.
  for (const rawContent of [
    'curl -H "Authorization: Bearer EXAMPLE_CRED_99"',
    'curl -H "X-API-Key: EXAMPLE_CRED_99"',
    'const header = "Authorization: Bearer EXAMPLE_CRED_99";',
    'curl -H "Cookie: sid=EXAMPLE_CRED_99"',
    'curl -H "Cookie: sid=\\"EXAMPLE_CRED_99\\""',
    'curl -H "Authorization: Bearer EXAMPLE_CRED_99" -H "Cookie: sid=EXAMPLE_CRED_99"',
    'echo "API_KEY=abc\\new;Pwd="EXAMPLE_CRED_99""',
    'echo "API_KEY=abc\\new;Pwd="EXAMPLE_CRED_99',
  ]) {
    const jsonLine = JSON.stringify({ content: rawContent });
    const s1 = sanitizeValue(jsonLine);
    const s2 = sanitizeValue(s1);
    assert.equal(s1.includes('EXAMPLE_CRED_99'), false, `JSON header/conn leak: ${rawContent} -> ${s1}`);
    assert.equal(s2, s1, `JSON header/conn idempotence: ${rawContent} -> ${s1} vs ${s2}`);
    assert.doesNotThrow(() => JSON.parse(s1), `JSON header/conn corrupted JSON: ${rawContent} -> ${s1}`);
  }

  // 16. Round-12 regressions: numeric/underscore declarations, prefixed auth key, JSON-escaped inner quotes,
  //     multi-header CRLF JSON strings, multi-URL single-line idempotence, JSON-serialized single-quoted source/Cookie, and Go dry runs.
  for (const [sample, secret, requireJson] of [
    ['const token = 123456;', '123456', false],
    ['const password = 123_456;', '123_456', false],
    ['proxy_auth = 123456', '123456', false],
    [JSON.stringify({ content: 'API_KEY="abc\\"EXAMPLE_CRED_99";Pwd=/private123' }), 'EXAMPLE_CRED_99', true],
    [JSON.stringify({ content: 'API_KEY="abc\\"EXAMPLE_CRED_99";Pwd=/private123' }), 'private123', true],
    [JSON.stringify({ content: 'Authorization: Bearer EXAMPLE_CRED_99\r\nCookie: sid=EXAMPLE_SID_77' }), 'EXAMPLE_CRED_99', true],
    [JSON.stringify({ content: 'Authorization: Bearer EXAMPLE_CRED_99\r\nCookie: sid=EXAMPLE_SID_77' }), 'EXAMPLE_SID_77', true],
    [JSON.stringify({ content: 'request Cookie: sid=EXAMPLE_SID_77' }), 'EXAMPLE_SID_77', true],
    ['LOGIN=http://localhost:3000 DATABASE_URL=postgres://alex:EXAMPLE_CRED_99@db', 'EXAMPLE_CRED_99', false],
    ['API_KEY=http://host:8080 postgres://alex:EXAMPLE_CRED_99@db', 'EXAMPLE_CRED_99', false],
  ]) {
    const r1 = sanitizeValue(sample);
    const r2 = sanitizeValue(r1);
    assert.equal(r1.includes(secret), false, `Round-12 leak: ${sample} -> ${r1}`);
    assert.equal(r2, r1, `Round-12 idempotence: ${sample} -> ${r1} vs ${r2}`);
    if (requireJson) assert.doesNotThrow(() => JSON.parse(r1), `Round-12 invalid JSON: ${sample} -> ${r1}`);
  }
  for (const src of [
    JSON.stringify({ content: "password = getpass('Password: ')" }),
    JSON.stringify({ content: "const prompt = 'Password: ';" }),
  ]) {
    const r1 = sanitizeValue(src);
    assert.equal(r1, src, `Round-12 JSON single-quoted source corrupted: ${src} -> ${r1}`);
    assert.doesNotThrow(() => JSON.parse(r1));
  }
  for (const goDryCmd of ['go test -n ./...', 'GOFLAGS=-n go test ./...', 'export GOFLAGS=-n && go test ./...']) {
    const dryEvents = [
      { schema: auditSchemaVersion, sessionId: 'r12-go', seq: 1, ts: '2026-04-06T12:00:00Z', type: 'session.start', data: { model: 'm' } },
      { schema: auditSchemaVersion, sessionId: 'r12-go', seq: 2, ts: '2026-04-06T12:00:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Edit go' }] } },
      { schema: auditSchemaVersion, sessionId: 'r12-go', seq: 3, ts: '2026-04-06T12:00:02Z', type: 'model.response', turnId: 1, round: 1, data: { text: '', toolCalls: [{ id: 'e1', name: 'edit_file', args: { path: 'a.go' } }, { id: 's1', name: 'shell', args: { command: goDryCmd } }] } },
      { schema: auditSchemaVersion, sessionId: 'r12-go', seq: 4, ts: '2026-04-06T12:00:03Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'edit_file', callId: 'e1', path: 'a.go', status: 'ok' } },
      { schema: auditSchemaVersion, sessionId: 'r12-go', seq: 5, ts: '2026-04-06T12:00:04Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 1, data: { tool: 'shell', callId: 's1', command: goDryCmd, exitCode: 0, status: 'ok' } },
      { schema: auditSchemaVersion, sessionId: 'r12-go', seq: 6, ts: '2026-04-06T12:00:05Z', type: 'model.response', turnId: 1, round: 2, data: { text: 'Done', toolCalls: [] } },
      { schema: auditSchemaVersion, sessionId: 'r12-go', seq: 7, ts: '2026-04-06T12:00:06Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Done' } },
    ];
    const [dt] = buildTrajectories(dryEvents);
    assert.equal(dt.signals.verifiedAfterLastEdit, false, `Go dry run must not verify: ${goDryCmd}`);
    assert.notEqual(dt.signals.tier, 'gold', `Go dry run must not produce gold: ${goDryCmd}`);
  }
});

test('Training-data fidelity audit (v0.1.25): all 7 P1 + 6 P2 export, supervision, step-isolation, diff, and DPO lineage regressions', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-train-v0125-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // P1-1: contextMode='full' MUST include restoredContents for resumed sessions (not silently drop them)
  const resumedEvents = [
    {
      schema: auditSchemaVersion,
      sessionId: 'p1-1-resumed',
      seq: 1,
      ts: '2026-04-07T00:00:00Z',
      type: 'session.start',
      data: {
        model: 'm',
        systemInstruction: 'SYS',
        resumedFrom: { sessionId: 'prev-1', filePath: '/prev.jsonl', turnsRestored: 1, hadSummary: false },
        restoredContents: [
          { role: 'user', parts: [{ text: 'Earlier context: configure widget foo' }] },
          { role: 'model', parts: [{ text: 'Configured widget foo.' }] },
        ],
      },
    },
    { schema: auditSchemaVersion, sessionId: 'p1-1-resumed', seq: 2, ts: '2026-04-07T00:00:01Z', type: 'turn.start', turnId: 2, data: { parts: [{ text: 'Now rename it to bar' }] } },
    { schema: auditSchemaVersion, sessionId: 'p1-1-resumed', seq: 3, ts: '2026-04-07T00:00:02Z', type: 'model.response', turnId: 2, round: 1, data: { text: 'Renamed widget foo to bar.', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 'p1-1-resumed', seq: 4, ts: '2026-04-07T00:00:03Z', type: 'turn.end', turnId: 2, data: { status: 'completed', finalReply: 'Renamed widget foo to bar.' } },
  ];
  const [fullResumed] = buildTrajectories(resumedEvents, { contextMode: 'full' });
  assert.ok(fullResumed.messages.some(m => m.role === 'user' && m.content.includes('configure widget foo')), 'full mode must include restored user context');
  assert.ok(fullResumed.messages.some(m => m.role === 'assistant' && m.content.includes('Configured widget foo')), 'full mode must include restored assistant context');
  assert.equal(fullResumed.signals.missingResumedContext, false);
  assert.equal(fullResumed.signals.hasRetainedSupervision, true);

  // P1-2: exact mode background compaction retaining live exchange preserves hasRetainedSupervision=true
  const bgCompactLiveEvents = [
    { schema: auditSchemaVersion, sessionId: 'p1-2-bg', seq: 1, ts: '2026-04-07T00:01:00Z', type: 'session.start', data: { model: 'm', systemInstruction: 'SYS' } },
    { schema: auditSchemaVersion, sessionId: 'p1-2-bg', seq: 2, ts: '2026-04-07T00:01:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Fix bug in app.js' }] } },
    { schema: auditSchemaVersion, sessionId: 'p1-2-bg', seq: 3, ts: '2026-04-07T00:01:02Z', type: 'model.response', turnId: 1, round: 1, data: { text: '', toolCalls: [{ id: 'e1', name: 'edit_file', args: { path: 'app.js' } }] } },
    { schema: auditSchemaVersion, sessionId: 'p1-2-bg', seq: 4, ts: '2026-04-07T00:01:03Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'edit_file', callId: 'e1', path: 'app.js', status: 'ok', result: { path: 'app.js' } } },
    { schema: auditSchemaVersion, sessionId: 'p1-2-bg', seq: 5, ts: '2026-04-07T00:01:04Z', type: 'file.changes', turnId: 1, round: 1, callIndex: 0, data: { tool: 'edit_file', summary: { total: 1 }, files: [{ path: 'app.js' }] } },
    { schema: auditSchemaVersion, sessionId: 'p1-2-bg', seq: 6, ts: '2026-04-07T00:01:05Z', type: 'model.response', turnId: 1, round: 2, data: { text: '', toolCalls: [{ id: 's1', name: 'shell', args: { command: 'npm test' } }] } },
    { schema: auditSchemaVersion, sessionId: 'p1-2-bg', seq: 7, ts: '2026-04-07T00:01:06Z', type: 'tool.result', turnId: 1, round: 2, callIndex: 0, data: { tool: 'shell', callId: 's1', command: 'npm test', status: 'ok', exitCode: 0 } },
    { schema: auditSchemaVersion, sessionId: 'p1-2-bg', seq: 8, ts: '2026-04-07T00:01:07Z', type: 'model.response', turnId: 1, round: 3, data: { text: 'Fixed and verified.', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 'p1-2-bg', seq: 9, ts: '2026-04-07T00:01:08Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Fixed and verified.' } },
    {
      schema: auditSchemaVersion,
      sessionId: 'p1-2-bg',
      seq: 10,
      ts: '2026-04-07T00:01:09Z',
      type: 'context.compressed',
      data: {
        mode: 'background',
        summary: 'Summary of earlier context.',
        keptMessages: [
          { role: 'user', parts: [{ text: 'Fix bug in app.js' }] },
          { role: 'model', parts: [{ functionCall: { id: 'e1', name: 'edit_file', args: { path: 'app.js' } } }] },
          { role: 'user', parts: [{ functionResponse: { id: 'e1', name: 'edit_file', response: { path: 'app.js' } } }] },
          { role: 'model', parts: [{ functionCall: { id: 's1', name: 'shell', args: { command: 'npm test' } } }] },
          { role: auditSchemaVersion ? 'user' : 'user', parts: [{ functionResponse: { id: 's1', name: 'shell', response: { exitCode: 0 } } }] },
          { role: 'model', parts: [{ text: 'Fixed and verified.' }] },
        ],
      },
    },
  ];
  const [bgExact] = buildTrajectories(bgCompactLiveEvents, { contextMode: 'exact' });
  assert.equal(bgExact.signals.hasRetainedSupervision, true, 'kept live messages after background compaction must count as retained supervision');
  assert.equal(bgExact.signals.verifiedAfterLastEdit, true, 'kept live edit+test must retain verification');
  assert.equal(bgExact.signals.tier, 'gold');

  // P1-3: exact compaction dropping verified edit -> unrelated Q&A must NOT keep verifiedAfterLastEdit or gold
  const compactedAwayEditEvents = [
    ...bgCompactLiveEvents.slice(0, 9).map(e => ({ ...e, sessionId: 'p1-3-compact' })),
    { schema: auditSchemaVersion, sessionId: 'p1-3-compact', seq: 10, ts: '2026-04-07T00:01:09Z', type: 'context.compressed', data: { mode: 'manual', summary: 'Earlier fix summary.', keptMessages: [] } },
    { schema: auditSchemaVersion, sessionId: 'p1-3-compact', seq: 11, ts: '2026-04-07T00:01:10Z', type: 'turn.start', turnId: 2, data: { parts: [{ text: 'What should we plan next?' }] } },
    { schema: auditSchemaVersion, sessionId: 'p1-3-compact', seq: 12, ts: '2026-04-07T00:01:11Z', type: 'model.response', turnId: 2, round: 1, data: { text: 'Let us plan milestone 2.', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 'p1-3-compact', seq: 13, ts: '2026-04-07T00:01:12Z', type: 'turn.end', turnId: 2, data: { status: 'completed', finalReply: 'Let us plan milestone 2.' } },
  ];
  const [compactedQa] = buildTrajectories(compactedAwayEditEvents, { contextMode: 'exact' });
  assert.equal(compactedQa.signals.hasRetainedSupervision, true);
  assert.equal(compactedQa.signals.verifiedAfterLastEdit, false, 'compacted-away verified edit must not carry verifiedAfterLastEdit onto unrelated Q&A');
  assert.notEqual(compactedQa.signals.tier, 'gold', 'compacted-away verified edit must not qualify unrelated Q&A as gold');
  const p13File = join(dir, 'p1-3.jsonl');
  await writeFile(p13File, compactedAwayEditEvents.map(e => JSON.stringify(e)).join('\n') + '\n', 'utf8');
  assert.equal((await exportAuditFile(p13File, { format: 'trajectories', contextMode: 'exact', verifiedOnly: true })).count, 0);
  assert.equal((await exportAuditFile(p13File, { format: 'trajectories', contextMode: 'exact', goldOnly: true })).count, 0);

  // P1-4: Malformed OpenRouter tool call arguments must fail structurallyValid and never pass gold/only-completed/verified-only
  const malformedCallEvents = [
    { schema: auditSchemaVersion, sessionId: 'p1-4-badargs', seq: 1, ts: '2026-04-07T00:02:00Z', type: 'session.start', data: { model: 'openai/gpt-5' } },
    { schema: auditSchemaVersion, sessionId: 'p1-4-badargs', seq: 2, ts: '2026-04-07T00:02:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Edit a.js' }] } },
    { schema: auditSchemaVersion, sessionId: 'p1-4-badargs', seq: 3, ts: '2026-04-07T00:02:02Z', type: 'model.response', turnId: 1, round: 1, data: { text: '', toolCalls: [{ id: 'bad1', name: 'edit_file', args: {}, rawArgs: '{"path":', invalidArgsError: 'Invalid JSON arguments' }] } },
    { schema: auditSchemaVersion, sessionId: 'p1-4-badargs', seq: 4, ts: '2026-04-07T00:02:03Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'edit_file', callId: 'bad1', status: 'error', invalidArgsError: 'Invalid JSON arguments', error: 'Invalid JSON arguments' } },
    { schema: auditSchemaVersion, sessionId: 'p1-4-badargs', seq: 5, ts: '2026-04-07T00:02:04Z', type: 'model.response', turnId: 1, round: 2, data: { text: '', toolCalls: [{ id: 'ok1', name: 'edit_file', args: { path: 'a.js' } }, { id: 'ok2', name: 'shell', args: { command: 'npm test' } }] } },
    { schema: auditSchemaVersion, sessionId: 'p1-4-badargs', seq: 6, ts: '2026-04-07T00:02:05Z', type: 'tool.result', turnId: 1, round: 2, callIndex: 0, data: { tool: 'edit_file', callId: 'ok1', path: 'a.js', status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 'p1-4-badargs', seq: 7, ts: '2026-04-07T00:02:06Z', type: 'tool.result', turnId: 1, round: 2, callIndex: 1, data: { tool: 'shell', callId: 'ok2', command: 'npm test', status: 'ok', exitCode: 0 } },
    { schema: auditSchemaVersion, sessionId: 'p1-4-badargs', seq: 8, ts: '2026-04-07T00:02:07Z', type: 'model.response', turnId: 1, round: 3, data: { text: 'Fixed.', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 'p1-4-badargs', seq: 9, ts: '2026-04-07T00:02:08Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Fixed.' } },
  ];
  const [malTraj] = buildTrajectories(malformedCallEvents);
  assert.ok(malTraj.signals.invalidToolCallArgs >= 1);
  assert.equal(malTraj.signals.structurallyValid, false);
  assert.notEqual(malTraj.signals.tier, 'gold');
  const p14File = join(dir, 'p1-4.jsonl');
  await writeFile(p14File, malformedCallEvents.map(e => JSON.stringify(e)).join('\n') + '\n', 'utf8');
  assert.equal((await exportAuditFile(p14File, { format: 'trajectories', onlyCompleted: true })).count, 0);
  assert.equal((await exportAuditFile(p14File, { format: 'trajectories', verifiedOnly: true })).count, 0);
  assert.equal((await exportAuditFile(p14File, { format: 'trajectories', goldOnly: true })).count, 0);

  // P1-5: buildShellSteps & buildEditSteps must NOT leak same-round ask_user or sibling shell outcomes into sibling prompts
  const siblingRoundEvents = [
    { schema: auditSchemaVersion, sessionId: 'p1-5-sib', seq: 1, ts: '2026-04-07T00:03:00Z', type: 'session.start', data: { model: 'm' } },
    { schema: auditSchemaVersion, sessionId: 'p1-5-sib', seq: 2, ts: '2026-04-07T00:03:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Deploy service' }] } },
    {
      schema: auditSchemaVersion,
      sessionId: 'p1-5-sib',
      seq: 3,
      ts: '2026-04-07T00:03:02Z',
      type: 'model.response',
      turnId: 1,
      round: 1,
      data: {
        text: '',
        toolCalls: [
          { id: 'c0', name: 'ask_user', args: { question: 'Which env?' } },
          { id: 'c1', name: 'shell', args: { command: 'echo first' } },
          { id: 'c2', name: 'shell', args: { command: 'echo second' } },
          { id: 'c3', name: 'edit_file', args: { path: 'cfg.js' } },
        ],
      },
    },
    { schema: auditSchemaVersion, sessionId: 'p1-5-sib', seq: 4, ts: '2026-04-07T00:03:03Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'ask_user', callId: 'c0', question: 'Which env?', status: 'ok', result: { answer: 'staging-secret-answer' } } },
    { schema: auditSchemaVersion, sessionId: 'p1-5-sib', seq: 5, ts: '2026-04-07T00:03:04Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 1, data: { tool: 'shell', callId: 'c1', command: 'echo first', status: 'ok', exitCode: 0 } },
    { schema: auditSchemaVersion, sessionId: 'p1-5-sib', seq: 6, ts: '2026-04-07T00:03:05Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 2, data: { tool: 'shell', callId: 'c2', command: 'echo second', status: 'ok', exitCode: 0 } },
    { schema: auditSchemaVersion, sessionId: 'p1-5-sib', seq: 7, ts: '2026-04-07T00:03:06Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 3, data: { tool: 'edit_file', callId: 'c3', path: 'cfg.js', status: 'ok' } },
    // Round 2 calls SHOULD see round 1's ask_user answer and shell commands!
    { schema: auditSchemaVersion, sessionId: 'p1-5-sib', seq: 8, ts: '2026-04-07T00:03:07Z', type: 'model.response', turnId: 1, round: 2, data: { text: '', toolCalls: [{ id: 'c4', name: 'shell', args: { command: 'echo third' } }, { id: 'c5', name: 'edit_file', args: { path: 'cfg.js' } }] } },
    { schema: auditSchemaVersion, sessionId: 'p1-5-sib', seq: 9, ts: '2026-04-07T00:03:08Z', type: 'tool.result', turnId: 1, round: 2, callIndex: 0, data: { tool: 'shell', callId: 'c4', command: 'echo third', status: 'ok', exitCode: 0 } },
    { schema: auditSchemaVersion, sessionId: 'p1-5-sib', seq: 10, ts: '2026-04-07T00:03:09Z', type: 'tool.result', turnId: 1, round: 2, callIndex: 1, data: { tool: 'edit_file', callId: 'c5', path: 'cfg.js', status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 'p1-5-sib', seq: 11, ts: '2026-04-07T00:03:10Z', type: 'model.response', turnId: 1, round: 3, data: { text: 'Deployed.', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 'p1-5-sib', seq: 12, ts: '2026-04-07T00:03:11Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Deployed.' } },
  ];
  const sibShellSteps = buildShellSteps(siblingRoundEvents);
  assert.equal(sibShellSteps.length, 3);
  assert.equal(sibShellSteps[0].userGoal.includes('staging-secret-answer'), false, 'round 1 shell #1 must not see same-round ask_user answer');
  assert.equal(sibShellSteps[1].userGoal.includes('staging-secret-answer'), false, 'round 1 shell #2 must not see same-round ask_user answer');
  assert.deepEqual(sibShellSteps[1].priorCommands, [], 'round 1 shell #2 must not see sibling shell #1 in priorCommands');
  assert.ok(sibShellSteps[2].userGoal.includes('staging-secret-answer'), 'round 2 shell must see round 1 ask_user answer');
  assert.equal(sibShellSteps[2].priorCommands.length, 2, 'round 2 shell must see both round 1 shell commands');
  const sibEditSteps = buildEditSteps(siblingRoundEvents);
  assert.equal(sibEditSteps.length, 2);
  assert.equal(sibEditSteps[0].userGoal.includes('staging-secret-answer'), false, 'round 1 edit must not see same-round ask_user answer');
  assert.ok(sibEditSteps[1].userGoal.includes('staging-secret-answer'), 'round 2 edit must see round 1 ask_user answer');

  // P1-6: declined_approval preserves full tool args, matches same edit path, and rejects failed/cancelled turns
  const approvalGoodEvents = [
    { schema: auditSchemaVersion, sessionId: 'p1-6-ok', seq: 1, ts: '2026-04-07T00:04:00Z', type: 'session.start', data: { model: 'm' } },
    { schema: auditSchemaVersion, sessionId: 'p1-6-ok', seq: 2, ts: '2026-04-07T00:04:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Write x.js' }] } },
    { schema: auditSchemaVersion, sessionId: 'p1-6-ok', seq: 3, ts: '2026-04-07T00:04:02Z', type: 'model.response', turnId: 1, round: 1, data: { text: '', toolCalls: [{ id: 'w1', name: 'write_file', args: { path: 'x.js', content: 'bad' } }] } },
    { schema: auditSchemaVersion, sessionId: 'p1-6-ok', seq: 4, ts: '2026-04-07T00:04:03Z', type: 'tool.call', turnId: 1, round: 1, callIndex: 0, data: { tool: 'write_file', callId: 'w1', args: { path: 'x.js', content: 'bad' } } },
    { schema: auditSchemaVersion, sessionId: 'p1-6-ok', seq: 5, ts: '2026-04-07T00:04:04Z', type: 'tool.approval', turnId: 1, round: 1, callIndex: 0, data: { tool: 'write_file', callId: 'w1', path: 'x.js', decision: 'declined' } },
    { schema: auditSchemaVersion, sessionId: 'p1-6-ok', seq: 6, ts: '2026-04-07T00:04:05Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'write_file', callId: 'w1', path: 'x.js', status: 'declined' } },
    { schema: auditSchemaVersion, sessionId: 'p1-6-ok', seq: 7, ts: '2026-04-07T00:04:06Z', type: 'model.response', turnId: 1, round: 2, data: { text: '', toolCalls: [{ id: 'w2', name: 'write_file', args: { path: 'x.js', content: 'good' } }] } },
    { schema: auditSchemaVersion, sessionId: 'p1-6-ok', seq: 8, ts: '2026-04-07T00:04:07Z', type: 'tool.call', turnId: 1, round: 2, callIndex: 0, data: { tool: 'write_file', callId: 'w2', args: { path: 'x.js', content: 'good' } } },
    { schema: auditSchemaVersion, sessionId: 'p1-6-ok', seq: 9, ts: '2026-04-07T00:04:08Z', type: 'tool.approval', turnId: 1, round: 2, callIndex: 0, data: { tool: 'write_file', callId: 'w2', path: 'x.js', decision: 'approved' } },
    { schema: auditSchemaVersion, sessionId: 'p1-6-ok', seq: 10, ts: '2026-04-07T00:04:09Z', type: 'tool.result', turnId: 1, round: 2, callIndex: 0, data: { tool: 'write_file', callId: 'w2', path: 'x.js', status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 'p1-6-ok', seq: 11, ts: '2026-04-07T00:04:10Z', type: 'model.response', turnId: 1, round: 3, data: { text: 'Wrote x.js.', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 'p1-6-ok', seq: 12, ts: '2026-04-07T00:04:11Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Wrote x.js.' } },
  ];
  const goodApprovalPairs = buildPreferencePairs(approvalGoodEvents).filter(p => p.source === 'declined_approval');
  assert.equal(goodApprovalPairs.length, 1);
  assert.deepEqual(goodApprovalPairs[0].rejected.args, { path: 'x.js', content: 'bad' });
  assert.deepEqual(goodApprovalPairs[0].chosen.args, { path: 'x.js', content: 'good' });

  // Failed/cancelled turn OR unrelated approved path OR failing approved call must NOT emit declined_approval
  const approvalCancelledEvents = approvalGoodEvents.map(e =>
    e.type === 'tool.result' && e.data.callId === 'w2'
      ? { ...e, sessionId: 'p1-6-cancel', data: { ...e.data, status: 'error', error: 'disk full' } }
      : e.type === 'turn.end'
        ? { ...e, sessionId: 'p1-6-cancel', data: { status: 'cancelled' } }
        : { ...e, sessionId: 'p1-6-cancel' },
  );
  assert.equal(buildPreferencePairs(approvalCancelledEvents).filter(p => p.source === 'declined_approval').length, 0);

  // P1-7: DPO lineage rejects unrelated reviewer lgtm, disjoint same-file /undo, and additive /steer
  const dpoLineageNoiseEvents = [
    { schema: auditSchemaVersion, sessionId: 'p1-7-noise', seq: 1, ts: '2026-04-07T00:05:00Z', type: 'session.start', data: { model: 'm' } },
    // Turn 1: login validation edit -> reviewer ISSUES + /undo
    { schema: auditSchemaVersion, sessionId: 'p1-7-noise', seq: 2, ts: '2026-04-07T00:05:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Fix login validation in app.js' }] } },
    { schema: auditSchemaVersion, sessionId: 'p1-7-noise', seq: 3, ts: '2026-04-07T00:05:02Z', type: 'model.response', turnId: 1, round: 1, data: { text: '', toolCalls: [{ id: 'l1', name: 'edit_file', args: { path: 'app.js' } }] } },
    { schema: auditSchemaVersion, sessionId: 'p1-7-noise', seq: 4, ts: '2026-04-07T00:05:03Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'edit_file', callId: 'l1', path: 'app.js', status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 'p1-7-noise', seq: 5, ts: '2026-04-07T00:05:04Z', type: 'file.changes', turnId: 1, round: 1, callIndex: 0, data: { tool: 'edit_file', summary: { total: 1 }, files: [{ path: 'app.js', diff: '--- a/app.js\n+++ b/app.js\n@@ -10,3 +10,3 @@\n-checkLogin(u)\n+validateLogin(u)\n' }] } },
    // Additive /steer must NOT falsely label Turn 1 round 1 as rejected!
    { schema: auditSchemaVersion, sessionId: 'p1-7-noise', seq: 6, ts: '2026-04-07T00:05:05Z', type: 'turn.steer', turnId: 1, round: 1, data: { notes: ['Also update README.md with usage notes'] } },
    { schema: auditSchemaVersion, sessionId: 'p1-7-noise', seq: 7, ts: '2026-04-07T00:05:06Z', type: 'model.response', turnId: 1, round: 2, data: { text: 'Updated login and README.', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 'p1-7-noise', seq: 8, ts: '2026-04-07T00:05:07Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Updated login and README.' } },
    { schema: auditSchemaVersion, sessionId: 'p1-7-noise', seq: 9, ts: '2026-04-07T00:05:08Z', type: 'review.result', data: { reviewId: 1, turnIds: [1], verdict: 'issues', text: 'VERDICT: ISSUES\n- check token expiration in validateLogin' } },
    { schema: auditSchemaVersion, sessionId: 'p1-7-noise', seq: 10, ts: '2026-04-07T00:05:09Z', type: 'turn.undo', turnId: 1, data: { undoneTurnId: 1, files: [{ path: 'app.js', action: 'restored' }] } },
    // Turn 2: edits completely unrelated footer section of app.js -> gets LGTM
    { schema: auditSchemaVersion, sessionId: 'p1-7-noise', seq: 11, ts: '2026-04-07T00:05:10Z', type: 'turn.start', turnId: 2, data: { parts: [{ text: 'Update footer copyright year in app.js' }] } },
    { schema: auditSchemaVersion, sessionId: 'p1-7-noise', seq: 12, ts: '2026-04-07T00:05:11Z', type: 'model.response', turnId: 2, round: 1, data: { text: '', toolCalls: [{ id: 'f1', name: 'edit_file', args: { path: 'app.js' } }] } },
    { schema: auditSchemaVersion, sessionId: 'p1-7-noise', seq: 13, ts: '2026-04-07T00:05:12Z', type: 'tool.result', turnId: 2, round: 1, callIndex: 0, data: { tool: 'edit_file', callId: 'f1', path: 'app.js', status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 'p1-7-noise', seq: 14, ts: '2026-04-07T00:05:13Z', type: 'file.changes', turnId: 2, round: 1, callIndex: 0, data: { tool: 'edit_file', summary: { total: 1 }, files: [{ path: 'app.js', diff: '--- a/app.js\n+++ b/app.js\n@@ -210,3 +210,3 @@\n-Copyright 2025\n+Copyright 2026\n' }] } },
    { schema: auditSchemaVersion, sessionId: 'p1-7-noise', seq: 15, ts: '2026-04-07T00:05:14Z', type: 'model.response', turnId: 2, round: 2, data: { text: 'Updated footer copyright.', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 'p1-7-noise', seq: 16, ts: '2026-04-07T00:05:15Z', type: 'turn.end', turnId: 2, data: { status: 'completed', finalReply: 'Updated footer copyright.' } },
    { schema: auditSchemaVersion, sessionId: 'p1-7-noise', seq: 17, ts: '2026-04-07T00:05:16Z', type: 'review.result', data: { reviewId: 2, turnIds: [2], verdict: 'lgtm', text: 'VERDICT: LGTM' } },
  ];
  const noisePairs = buildPreferencePairs(dpoLineageNoiseEvents);
  assert.equal(noisePairs.filter(p => p.source === 'human_steer').length, 0, 'additive /steer must not label prior work as rejected');
  assert.equal(noisePairs.filter(p => p.source === 'user_undo').length, 0, 'disjoint section edit of same file after /undo must not emit user_undo pair');
  assert.equal(noisePairs.filter(p => p.source === 'reviewer_loop').length, 0, 'unrelated LGTM turn must not pair with prior reviewer issues');

  // P2-1: Incomplete subagent trace (max_rounds / pendingCallsCount) + ID-less parentCallId & callIndex linkage
  const subIncompleteEvents = [
    { schema: auditSchemaVersion, sessionId: 'p2-1-sub', seq: 1, ts: '2026-04-07T00:06:00Z', type: 'session.start', data: { model: 'm' } },
    { schema: auditSchemaVersion, sessionId: 'p2-1-sub', seq: 2, ts: '2026-04-07T00:06:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Inspect and fix a.js' }] } },
    { schema: auditSchemaVersion, sessionId: 'p2-1-sub', seq: 3, ts: '2026-04-07T00:06:02Z', type: 'model.response', turnId: 1, round: 1, data: { text: '', toolCalls: [{ id: null, name: 'delegate_explore', args: { question: 'Find auth' } }] } },
    {
      schema: auditSchemaVersion,
      sessionId: 'p2-1-sub',
      seq: 4,
      ts: '2026-04-07T00:06:03Z',
      type: 'subagent.trace',
      turnId: 1,
      round: 1,
      callIndex: 0,
      data: {
        parentCallId: null,
        tool: 'delegate_explore',
        status: 'max_rounds',
        pendingCallsCount: 1,
        rounds: 1,
        toolCalls: 1,
        messages: [
          { role: 'system', content: 'sub' },
          { role: 'user', content: 'Find auth' },
          { role: 'assistant', content: '', tool_calls: [{ id: 'sub1', type: 'function', function: { name: 'find_files', arguments: '{}' } }] },
        ],
      },
    },
    { schema: auditSchemaVersion, sessionId: 'p2-1-sub', seq: 5, ts: '2026-04-07T00:06:04Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'delegate_explore', callId: null, status: 'ok', result: { answer: 'limit', reachedRoundCap: true } } },
    { schema: auditSchemaVersion, sessionId: 'p2-1-sub', seq: 6, ts: '2026-04-07T00:06:05Z', type: 'model.response', turnId: 1, round: 2, data: { text: '', toolCalls: [{ id: 'e1', name: 'edit_file', args: { path: 'a.js' } }, { id: 's1', name: 'shell', args: { command: 'npm test' } }] } },
    { schema: auditSchemaVersion, sessionId: 'p2-1-sub', seq: 7, ts: '2026-04-07T00:06:06Z', type: 'tool.result', turnId: 1, round: 2, callIndex: 0, data: { tool: 'edit_file', callId: 'e1', path: 'a.js', status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 'p2-1-sub', seq: 8, ts: '2026-04-07T00:06:07Z', type: 'tool.result', turnId: 1, round: 2, callIndex: 1, data: { tool: 'shell', callId: 's1', command: 'npm test', status: 'ok', exitCode: 0 } },
    { schema: auditSchemaVersion, sessionId: 'p2-1-sub', seq: 9, ts: '2026-04-07T00:06:08Z', type: 'model.response', turnId: 1, round: 3, data: { text: 'Done.', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 'p2-1-sub', seq: 10, ts: '2026-04-07T00:06:09Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Done.' } },
  ];
  const [subTraj] = buildTrajectories(subIncompleteEvents);
  assert.equal(subTraj.subagentTraces[0].callIndex, 0);
  assert.equal(subTraj.subagentTraces[0].parentCallId, 'call_1_1_0', 'ID-less delegate_explore must link to synthesized parentCallId');
  assert.equal(subTraj.signals.hadSubagentTruncation, true);
  assert.equal(subTraj.signals.hadSubagentIncomplete, true);
  assert.equal(subTraj.signals.textOnlyComplete, false);
  assert.notEqual(subTraj.signals.tier, 'gold');

  // P2-2: Exact pruning with repeated call_0 IDs prunes each distinct tool result instead of overwriting the first twice
  const dupIdPruneEvents = [
    { schema: auditSchemaVersion, sessionId: 'p2-2-prune', seq: 1, ts: '2026-04-07T00:07:00Z', type: 'session.start', data: { model: 'm' } },
    { schema: auditSchemaVersion, sessionId: 'p2-2-prune', seq: 2, ts: '2026-04-07T00:07:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Read two files' }] } },
    { schema: auditSchemaVersion, sessionId: 'p2-2-prune', seq: 3, ts: '2026-04-07T00:07:02Z', type: 'model.response', turnId: 1, round: 1, data: { text: '', toolCalls: [{ id: 'call_0', name: 'read_file', args: { path: 'one.txt' } }] } },
    { schema: auditSchemaVersion, sessionId: 'p2-2-prune', seq: 4, ts: '2026-04-07T00:07:03Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'read_file', callId: 'call_0', status: 'ok', result: { path: 'one.txt', text: 'BIG_ONE' } } },
    { schema: auditSchemaVersion, sessionId: 'p2-2-prune', seq: 5, ts: '2026-04-07T00:07:04Z', type: 'model.response', turnId: 1, round: 2, data: { text: '', toolCalls: [{ id: 'call_0', name: 'read_file', args: { path: 'two.txt' } }] } },
    { schema: auditSchemaVersion, sessionId: 'p2-2-prune', seq: 6, ts: '2026-04-07T00:07:05Z', type: 'tool.result', turnId: 1, round: 2, callIndex: 0, data: { tool: 'read_file', callId: 'call_0', status: 'ok', result: { path: 'two.txt', text: 'BIG_TWO' } } },
    {
      schema: auditSchemaVersion,
      sessionId: 'p2-2-prune',
      seq: 7,
      ts: '2026-04-07T00:07:06Z',
      type: 'context.pruned',
      data: {
        prunedCount: 2,
        prunedItems: [
          { toolCallId: 'call_0', tool: 'read_file', toolOccurrenceIndex: 0, response: { path: 'one.txt', text: '[pruned one]', _pruned: true } },
          { toolCallId: 'call_0', tool: 'read_file', toolOccurrenceIndex: 1, response: { path: 'two.txt', text: '[pruned two]', _pruned: true } },
        ],
      },
    },
    { schema: auditSchemaVersion, sessionId: 'p2-2-prune', seq: 8, ts: '2026-04-07T00:07:07Z', type: 'model.response', turnId: 1, round: 3, data: { text: 'Read both.', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 'p2-2-prune', seq: 9, ts: '2026-04-07T00:07:08Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Read both.' } },
  ];
  const [prunedTraj] = buildTrajectories(dupIdPruneEvents, { contextMode: 'exact' });
  const prunedTools = prunedTraj.messages.filter(m => m.role === 'tool');
  assert.equal(prunedTools.length, 2);
  assert.equal(JSON.parse(prunedTools[0].content).text, '[pruned one]');
  assert.equal(JSON.parse(prunedTools[1].content).text, '[pruned two]');

  // P2-3: Pre-spawn failed shell preserves command identity and does NOT fabricate exitCode/stdout/stderr
  const failedShellEvents = [
    { schema: auditSchemaVersion, sessionId: 'p2-3-shell', seq: 1, ts: '2026-04-07T00:08:00Z', type: 'session.start', data: { model: 'm' } },
    { schema: auditSchemaVersion, sessionId: 'p2-3-shell', seq: 2, ts: '2026-04-07T00:08:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Run in missing dir' }] } },
    { schema: auditSchemaVersion, sessionId: 'p2-3-shell', seq: 3, ts: '2026-04-07T00:08:02Z', type: 'model.response', turnId: 1, round: 1, data: { text: '', toolCalls: [{ id: 'sh1', name: 'shell', args: { command: 'ls -la', cwd: 'missing-dir' } }] } },
    { schema: auditSchemaVersion, sessionId: 'p2-3-shell', seq: 4, ts: '2026-04-07T00:08:03Z', type: 'tool.call', turnId: 1, round: 1, callIndex: 0, data: { tool: 'shell', callId: 'sh1', args: { command: 'ls -la', cwd: 'missing-dir' } } },
    { schema: auditSchemaVersion, sessionId: 'p2-3-shell', seq: 5, ts: '2026-04-07T00:08:04Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'shell', callId: 'sh1', status: 'error', args: { command: 'ls -la', cwd: 'missing-dir' }, error: 'Directory not found: missing-dir' } },
    { schema: auditSchemaVersion, sessionId: 'p2-3-shell', seq: 6, ts: '2026-04-07T00:08:05Z', type: 'model.response', turnId: 1, round: 2, data: { text: 'Directory missing.', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 'p2-3-shell', seq: 7, ts: '2026-04-07T00:08:06Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Directory missing.' } },
  ];
  const [failedShStep] = buildShellSteps(failedShellEvents);
  assert.equal(failedShStep.command, 'ls -la');
  assert.equal(failedShStep.cwd, 'missing-dir');
  const [failedShTraj] = buildTrajectories(failedShellEvents);
  const failedShObs = JSON.parse(failedShTraj.messages.find(m => m.role === 'tool').content);
  assert.deepEqual(failedShObs, { error: 'Directory not found: missing-dir' });

  // P2-4: Metadata-only git file.changes (summary.total === 0, files: []) after passing test does NOT invalidate verification
  const gitCommitMetaEvents = [
    ...bgCompactLiveEvents.slice(0, 7).map(e => ({ ...e, sessionId: 'p2-4-gitmeta' })),
    { schema: auditSchemaVersion, sessionId: 'p2-4-gitmeta', seq: 8, ts: '2026-04-07T00:01:07Z', type: 'model.response', turnId: 1, round: 3, data: { text: '', toolCalls: [{ id: 'g1', name: 'shell', args: { command: 'git commit -am "fix"' } }] } },
    { schema: auditSchemaVersion, sessionId: 'p2-4-gitmeta', seq: 9, ts: '2026-04-07T00:01:08Z', type: 'tool.result', turnId: 1, round: 3, callIndex: 0, data: { tool: 'shell', callId: 'g1', command: 'git commit -am "fix"', status: 'ok', exitCode: 0 } },
    { schema: auditSchemaVersion, sessionId: 'p2-4-gitmeta', seq: 10, ts: '2026-04-07T00:01:09Z', type: 'file.changes', turnId: 1, round: 3, callIndex: 0, data: { tool: 'shell', mode: 'git', git: { commitChanged: true, branchChanged: false }, summary: { total: 0, added: 0, modified: 0, deleted: 0 }, files: [] } },
    { schema: auditSchemaVersion, sessionId: 'p2-4-gitmeta', seq: 11, ts: '2026-04-07T00:01:10Z', type: 'model.response', turnId: 1, round: 4, data: { text: 'Committed fix.', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 'p2-4-gitmeta', seq: 12, ts: '2026-04-07T00:01:11Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Committed fix.' } },
  ];
  const [gitMetaTraj] = buildTrajectories(gitCommitMetaEvents);
  assert.equal(gitMetaTraj.signals.verifiedAfterLastEdit, true, 'metadata-only git commit must not invalidate verification');
  assert.equal(gitMetaTraj.signals.tier, 'gold');

  // P2-5: Blank final assistant answer (reasoning-only empty content) fails structurallyValid & filters
  const blankReplyEvents = [
    ...bgCompactLiveEvents.slice(0, 7).map(e => ({ ...e, sessionId: 'p2-5-blank' })),
    { schema: auditSchemaVersion, sessionId: 'p2-5-blank', seq: 8, ts: '2026-04-07T00:01:07Z', type: 'model.response', turnId: 1, round: 3, data: { text: '', thoughts: 'Done thinking.', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 'p2-5-blank', seq: 9, ts: '2026-04-07T00:01:08Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: '' } },
  ];
  const [blankTraj] = buildTrajectories(blankReplyEvents);
  assert.equal(blankTraj.signals.emptyAssistantReplies, 1);
  assert.equal(blankTraj.signals.structurallyValid, false);
  assert.notEqual(blankTraj.signals.tier, 'gold');
  const p25File = join(dir, 'p2-5.jsonl');
  await writeFile(p25File, blankReplyEvents.map(e => JSON.stringify(e)).join('\n') + '\n', 'utf8');
  assert.equal((await exportAuditFile(p25File, { format: 'trajectories', onlyCompleted: true })).count, 0);
  assert.equal((await exportAuditFile(p25File, { format: 'trajectories', verifiedOnly: true })).count, 0);
  assert.equal((await exportAuditFile(p25File, { format: 'trajectories', goldOnly: true })).count, 0);

  // P2-6: createUnifiedDiff preserves `\ No newline at end of file` markers across append/truncate/EOF transitions
  const noNlToNlAppend = createUnifiedDiff('a', 'a\nb\n', { path: 'f.txt' });
  const nlToNlAppend = createUnifiedDiff('a\n', 'a\nb\n', { path: 'f.txt' });
  assert.notEqual(noNlToNlAppend.diff, nlToNlAppend.diff, 'createUnifiedDiff("a", "a\\nb\\n") must differ from ("a\\n", "a\\nb\\n")');
  assert.match(noNlToNlAppend.diff, /-a\n\\ No newline at end of file\n\+a\n\+b\n/);
  const nlToNoNlTrunc = createUnifiedDiff('a\nb\n', 'a', { path: 'f.txt' });
  assert.match(nlToNoNlTrunc.diff, /-a\n-b\n\+a\n\\ No newline at end of file\n/);
  const noNlToNoNlAppend = createUnifiedDiff('a', 'a\nb', { path: 'f.txt' });
  assert.match(noNlToNoNlAppend.diff, /-a\n\\ No newline at end of file\n\+a\n\+b\n\\ No newline at end of file\n/);
});

test('M2: resume ranks by last activity, expands ~, enforces workspace isolation, skips cancelled-only sessions, handles legacy missing-sessionId, and deduplicates chained checklists', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-m2-resume-'));
  const wsA = join(dir, 'repo-a');
  const wsB = join(dir, 'repo-b');
  const wsEmpty = join(dir, 'repo-empty');
  const auditDir = join(dir, 'audit');
  await mkdir(wsA, { recursive: true });
  await mkdir(wsB, { recursive: true });
  await mkdir(wsEmpty, { recursive: true });
  await mkdir(auditDir, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 1. Tilde expansion in NEON_AUDIT_DIR, NEON_AUDIT_FILE, and --audit flag
  assert.equal(defaultAuditDir({ NEON_AUDIT_DIR: '~/.neon/custom-audit' }), join(homedir(), '.neon', 'custom-audit'));
  assert.equal(resolveAuditTarget({ env: { NEON_AUDIT_FILE: '~/.neon/single.jsonl' } }).filePath, join(homedir(), '.neon', 'single.jsonl'));
  assert.equal(resolveAuditTarget({ auditFlag: '~/my-logs/session.jsonl', env: {} }).filePath, join(homedir(), 'my-logs', 'session.jsonl'));

  const writeJsonl = async (filePath, events, mtimeSec = null) => {
    await writeFile(filePath, events.map(e => JSON.stringify(e)).join('\n') + '\n', 'utf8');
    if (mtimeSec !== null) await utimes(filePath, mtimeSec, mtimeSec);
  };

  // 2. Older creation filename (08:00) with NEWER last activity (12:00) must beat newer filename (10:00) with older activity (10:05)
  const olderStartNewerActive = join(auditDir, '2026-04-01_08-00-00Z_aaaaaaaa.jsonl');
  await writeJsonl(olderStartNewerActive, [
    { schema: auditSchemaVersion, sessionId: 'aaaaaaaa-0000', seq: 1, ts: '2026-04-01T08:00:00Z', type: 'session.start', data: { environment: { workspace: wsA } } },
    { schema: auditSchemaVersion, sessionId: 'aaaaaaaa-0000', seq: 2, ts: '2026-04-01T12:00:00Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Long active session' }] } },
    { schema: auditSchemaVersion, sessionId: 'aaaaaaaa-0000', seq: 3, ts: '2026-04-01T12:00:05Z', type: 'model.response', turnId: 1, round: 1, data: { text: 'Still active at noon.' } },
    { schema: auditSchemaVersion, sessionId: 'aaaaaaaa-0000', seq: 4, ts: '2026-04-01T12:00:06Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Still active at noon.' } },
  ], 1775044806);

  const newerStartOlderActive = join(auditDir, '2026-04-01_10-00-00Z_bbbbbbbb.jsonl');
  await writeJsonl(newerStartOlderActive, [
    { schema: auditSchemaVersion, sessionId: 'bbbbbbbb-0000', seq: 1, ts: '2026-04-01T10:00:00Z', type: 'session.start', data: { environment: { workspace: wsA } } },
    { schema: auditSchemaVersion, sessionId: 'bbbbbbbb-0000', seq: 2, ts: '2026-04-01T10:04:00Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Short earlier session' }] } },
    { schema: auditSchemaVersion, sessionId: 'bbbbbbbb-0000', seq: 3, ts: '2026-04-01T10:05:00Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Done at 10:05.' } },
  ], 1775037900);

  // 3. Newest cancelled-only session (preservedProgress: false) must NOT win latest (would restore 0 turns)
  const cancelledOnly = join(auditDir, '2026-04-01_13-00-00Z_cccccccc.jsonl');
  await writeJsonl(cancelledOnly, [
    { schema: auditSchemaVersion, sessionId: 'cccccccc-0000', seq: 1, ts: '2026-04-01T13:00:00Z', type: 'session.start', data: { environment: { workspace: wsA } } },
    { schema: auditSchemaVersion, sessionId: 'cccccccc-0000', seq: 2, ts: '2026-04-01T13:00:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Cancelled immediately' }] } },
    { schema: auditSchemaVersion, sessionId: 'cccccccc-0000', seq: 3, ts: '2026-04-01T13:00:02Z', type: 'turn.end', turnId: 1, data: { status: 'cancelled', preservedProgress: false } },
  ], 1775048402);

  // 4. Unknown-workspace session (newer timestamp) must NOT match wsA or outrank wsA
  const unknownWs = join(auditDir, '2026-04-01_14-00-00Z_dddddddd.jsonl');
  await writeJsonl(unknownWs, [
    { schema: auditSchemaVersion, sessionId: 'dddddddd-0000', seq: 1, ts: '2026-04-01T14:00:00Z', type: 'session.start', data: {} },
    { schema: auditSchemaVersion, sessionId: 'dddddddd-0000', seq: 2, ts: '2026-04-01T14:00:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'No workspace' }] } },
    { schema: auditSchemaVersion, sessionId: 'dddddddd-0000', seq: 3, ts: '2026-04-01T14:00:02Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Reply.' } },
  ], 1775052002);

  const listedA = await listAuditSessions({ defaultDir: auditDir, workspace: wsA });
  assert.deepEqual(listedA.map(s => s.sessionId), ['aaaaaaaa-0000', 'bbbbbbbb-0000']);

  const latestA = await loadAuditSessionContext('latest', { defaultDir: auditDir, workspace: wsA });
  assert.equal(latestA.sessionId, 'aaaaaaaa-0000');
  assert.equal(latestA.turnsRestored, 1);
  assert.equal(latestA.workspaceMismatch, undefined);

  // 5. No matching workspace throws instead of silently loading a foreign session
  await assert.rejects(
    () => loadAuditSessionContext('latest', { defaultDir: auditDir, workspace: wsEmpty }),
    /No resumable audit sessions found for workspace/,
  );

  // Explicit cross-workspace resume by ID prefix still works and sets workspaceMismatch: true
  const explicitCross = await loadAuditSessionContext('aaaaaaaa', { defaultDir: auditDir, workspace: wsEmpty });
  assert.equal(explicitCross.sessionId, 'aaaaaaaa-0000');
  assert.equal(explicitCross.workspaceMismatch, true);

  // 6. Legacy log without sessionId loads cleanly on automatic latest
  const legacyDir = join(dir, 'legacy-audit');
  await mkdir(legacyDir, { recursive: true });
  await writeJsonl(join(legacyDir, '2026-04-01_09-00-00Z_legacy.jsonl'), [
    { schema: auditSchemaVersion, seq: 1, ts: '2026-04-01T09:00:00Z', type: 'session.start', data: { environment: { workspace: wsB } } },
    { schema: auditSchemaVersion, seq: 2, ts: '2026-04-01T09:00:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Legacy prompt' }] } },
    { schema: auditSchemaVersion, seq: 3, ts: '2026-04-01T09:00:02Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Legacy reply.' } },
  ]);
  const legacyLoaded = await loadAuditSessionContext('latest', { defaultDir: legacyDir, workspace: wsB });
  assert.equal(legacyLoaded.turnsRestored, 1);
  assert.equal(legacyLoaded.lastPrompt, 'Legacy prompt');

  // 7. Explicit multi-session file selects matching workspace bucket & chains within same file without duplicating checklists
  const sharedFile = join(dir, 'shared.jsonl');
  await writeJsonl(sharedFile, [
    { schema: auditSchemaVersion, sessionId: 'chain-1', seq: 1, ts: '2026-04-01T08:00:00Z', type: 'session.start', data: { environment: { workspace: wsA } } },
    { schema: auditSchemaVersion, sessionId: 'chain-1', seq: 2, ts: '2026-04-01T08:00:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Step 1 task' }] } },
    { schema: auditSchemaVersion, sessionId: 'chain-1', seq: 3, ts: '2026-04-01T08:00:02Z', type: 'plan.updated', turnId: 1, data: { steps: [{ step: 'Finish M2', status: 'in_progress' }] } },
    { schema: auditSchemaVersion, sessionId: 'chain-1', seq: 4, ts: '2026-04-01T08:00:03Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Started M2.' } },
    {
      schema: auditSchemaVersion,
      sessionId: 'chain-2',
      seq: 1,
      ts: '2026-04-01T09:00:00Z',
      type: 'session.start',
      data: {
        environment: { workspace: wsA },
        resumedFrom: { sessionId: 'chain-1', filePath: sharedFile, turnsRestored: 1, hadSummary: false },
        restoredContents: [
          { role: 'user', parts: [{ text: 'Step 1 task' }] },
          { role: 'model', parts: [{ text: 'Started M2.' }] },
          { role: 'user', parts: [{ text: '[Restored active task checklist]\n- [~] Finish M2' }] },
          { role: 'model', parts: [{ text: 'Noted — I have the active checklist ready to continue.' }] },
        ],
      },
    },
    { schema: auditSchemaVersion, sessionId: 'chain-2', seq: 2, ts: '2026-04-01T09:00:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Continue M2' }] } },
    { schema: auditSchemaVersion, sessionId: 'chain-2', seq: 3, ts: '2026-04-01T09:00:02Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Continued M2.' } },
    // Third bucket in same file is for a DIFFERENT workspace (wsB)
    { schema: auditSchemaVersion, sessionId: 'foreign-3', seq: 1, ts: '2026-04-01T10:00:00Z', type: 'session.start', data: { environment: { workspace: wsB } } },
    { schema: auditSchemaVersion, sessionId: 'foreign-3', seq: 2, ts: '2026-04-01T10:00:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Foreign repo task' }] } },
    { schema: auditSchemaVersion, sessionId: 'foreign-3', seq: 3, ts: '2026-04-01T10:00:02Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Done in B.' } },
  ]);

  const loadedSharedA = await loadAuditSessionContext(sharedFile, { workspace: wsA });
  assert.equal(loadedSharedA.sessionId, 'chain-2', 'explicit multi-session file must pick matching workspace bucket');
  assert.equal(loadedSharedA.plan.length, 1, 'same-file parent chain must inherit active plan');
  const checklistBlocks = loadedSharedA.context.contents.filter(
    m => m.role === 'user' && m.parts?.[0]?.text?.startsWith('[Restored active task checklist]'),
  );
  assert.equal(checklistBlocks.length, 1, 'chained resume must not duplicate synthetic checklist blocks');
});

test('M3: resume restores bounded tool observations, preserves missing-parent metadata, keeps inline-compaction steers, counts kept turns, reconciles interrupted turns, and emits warnings', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-m3-resume-'));
  const ws = join(dir, 'repo');
  await mkdir(ws, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  const writeJsonl = (filePath, lines) => writeFile(
    filePath,
    lines.map(l => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n',
    'utf8',
  );

  // 1. Bounded tool observations (shell exit 47 + stdout/stderr + read_file + net turn.patch) + torn JSONL line warning
  const obsFile = join(dir, 'obs.jsonl');
  await writeJsonl(obsFile, [
    { schema: auditSchemaVersion, sessionId: 'obs-1', seq: 1, ts: '2026-04-02T01:00:00Z', type: 'session.start', data: { environment: { workspace: ws } } },
    { schema: auditSchemaVersion, sessionId: 'obs-1', seq: 2, ts: '2026-04-02T01:00:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Debug failing build' }] } },
    { schema: auditSchemaVersion, sessionId: 'obs-1', seq: 3, ts: '2026-04-02T01:00:02Z', type: 'tool.result', turnId: 1, round: 1, data: { tool: 'shell', command: 'npm run build', status: 'ok', exitCode: 47, stdout: 'compiling src/app.js', stderr: 'TypeError: x is undefined' } },
    { schema: auditSchemaVersion, sessionId: 'obs-1', seq: 4, ts: '2026-04-02T01:00:03Z', type: 'tool.result', turnId: 1, round: 1, data: { tool: 'read_file', path: 'src/app.js', status: 'ok', result: { text: 'export const x = 1;' } } },
    { schema: auditSchemaVersion, sessionId: 'obs-1', seq: 5, ts: '2026-04-02T01:00:04Z', type: 'turn.patch', turnId: 1, data: { files: [{ path: 'src/app.js', diff: '--- a/src/app.js\n+++ b/src/app.js\n@@ -1 +1 @@\n-old\n+new\n' }] } },
    { schema: auditSchemaVersion, sessionId: 'obs-1', seq: 6, ts: '2026-04-02T01:00:05Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Fixed the undefined x.' } },
    '{"broken_torn_line": true',
  ]);
  const obsLoaded = await loadAuditSessionContext(obsFile, { workspace: ws });
  const obsReply = obsLoaded.context.contents.at(-1).parts[0].text;
  assert.match(obsReply, /\[Tool observations\]/);
  assert.match(obsReply, /exit 47/);
  assert.match(obsReply, /compiling src\/app\.js/);
  assert.match(obsReply, /TypeError: x is undefined/);
  assert.match(obsReply, /export const x = 1;/);
  assert.match(obsReply, /\+new/);
  assert.ok(obsLoaded.warnings.some(w => /corrupted\/truncated JSONL/i.test(w)), 'must warn about torn JSONL line');

  // 2. Missing parent file with saved restoredContents preserves metadata + emits warning
  const missingParentFile = join(dir, 'orphan.jsonl');
  await writeJsonl(missingParentFile, [
    {
      schema: auditSchemaVersion,
      sessionId: 'orphan-1',
      seq: 1,
      ts: '2026-04-02T02:00:00Z',
      type: 'session.start',
      data: {
        environment: { workspace: ws },
        resumedFrom: {
          sessionId: 'gone-parent',
          filePath: join(dir, 'does-not-exist.jsonl'),
          turnsRestored: 2,
          hadSummary: false,
          plan: [{ step: 'Ship release', status: 'in_progress' }],
          reviewerThreadId: 'rev-thread-99',
          lastPrompt: 'Prepare release',
          lastReply: 'Ready to ship.',
          recentTurns: [{ userText: 'Prepare release', reply: 'Ready to ship.', status: 'completed', actionCount: 1 }],
        },
        restoredContents: [
          { role: 'user', parts: [{ text: 'Prepare release' }] },
          { role: 'model', parts: [{ text: 'Ready to ship.' }] },
        ],
      },
    },
  ]);
  const orphanLoaded = await loadAuditSessionContext(missingParentFile, { workspace: ws });
  assert.equal(orphanLoaded.turnsRestored, 2);
  assert.equal(orphanLoaded.plan.length, 1);
  assert.equal(orphanLoaded.plan[0].step, 'Ship release');
  assert.equal(orphanLoaded.reviewerThreadId, 'rev-thread-99');
  assert.equal(orphanLoaded.lastPrompt, 'Prepare release');
  assert.equal(orphanLoaded.lastReply, 'Ready to ship.');
  assert.ok(orphanLoaded.warnings.some(w => /Parent session log.*unavailable/i.test(w)));

  // 3. Inline compaction followed by mid-turn steer preserves the steer
  const inlineSteerFile = join(dir, 'inline-steer.jsonl');
  await writeJsonl(inlineSteerFile, [
    { schema: auditSchemaVersion, sessionId: 'steer-1', seq: 1, ts: '2026-04-02T03:00:00Z', type: 'session.start', data: { environment: { workspace: ws } } },
    { schema: auditSchemaVersion, sessionId: 'steer-1', seq: 2, ts: '2026-04-02T03:00:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Refactor auth module' }] } },
    {
      schema: auditSchemaVersion,
      sessionId: 'steer-1',
      seq: 3,
      ts: '2026-04-02T03:00:02Z',
      type: 'context.compressed',
      turnId: 1,
      data: {
        summary: 'Prior auth context.',
        keptMessages: [{ role: 'user', parts: [{ text: 'Refactor auth module' }] }],
      },
    },
    { schema: auditSchemaVersion, sessionId: 'steer-1', seq: 4, ts: '2026-04-02T03:00:03Z', type: 'turn.steer', turnId: 1, data: { notes: ['Also keep backward-compat exports'] } },
    { schema: auditSchemaVersion, sessionId: 'steer-1', seq: 5, ts: '2026-04-02T03:00:04Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Refactored with backward-compat exports.' } },
  ]);
  const steerLoaded = await loadAuditSessionContext(inlineSteerFile, { workspace: ws });
  const steerCombined = steerLoaded.context.contents.map(m => m.parts.map(p => p.text).join('\n')).join('\n---\n');
  assert.match(steerCombined, /\[Mid-turn user steering\]: Also keep backward-compat exports/);

  // 4. Background compaction with retained turn in keptMessages reports accurate turnsRestored > 0
  const bgCompFile = join(dir, 'bg-comp.jsonl');
  await writeJsonl(bgCompFile, [
    { schema: auditSchemaVersion, sessionId: 'bgc-1', seq: 1, ts: '2026-04-02T04:00:00Z', type: 'session.start', data: { environment: { workspace: ws } } },
    {
      schema: auditSchemaVersion,
      sessionId: 'bgc-1',
      seq: 2,
      ts: '2026-04-02T04:00:05Z',
      type: 'context.compressed',
      data: {
        summary: 'Earlier work summary.',
        keptMessages: [
          { role: 'user', parts: [{ text: 'Add rate limiter' }] },
          { role: 'model', parts: [{ text: 'Added token bucket rate limiter.' }] },
        ],
      },
    },
  ]);
  const bgCompLoaded = await loadAuditSessionContext(bgCompFile, { workspace: ws });
  assert.equal(bgCompLoaded.hadSummary, true);
  assert.equal(bgCompLoaded.turnsRestored, 1, 'retained turn in keptMessages must be counted in turnsRestored');
  assert.equal(bgCompLoaded.lastPrompt, 'Add rate limiter');
  assert.equal(bgCompLoaded.lastReply, 'Added token bucket rate limiter.');

  // 5. Interrupted turn with intermediate text, incomplete batch, file edits & model.error never poses as completed reply
  const interruptedFile = join(dir, 'interrupted.jsonl');
  await writeJsonl(interruptedFile, [
    { schema: auditSchemaVersion, sessionId: 'int-1', seq: 1, ts: '2026-04-02T05:00:00Z', type: 'session.start', data: { environment: { workspace: ws } } },
    { schema: auditSchemaVersion, sessionId: 'int-1', seq: 2, ts: '2026-04-02T05:00:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Update config and run tests' }] } },
    {
      schema: auditSchemaVersion,
      sessionId: 'int-1',
      seq: 3,
      ts: '2026-04-02T05:00:02Z',
      type: 'model.response',
      turnId: 1,
      round: 1,
      data: {
        text: 'Let me edit config.js and run tests.',
        toolCalls: [
          { id: 'c1', name: 'edit_file', args: { path: 'config.js' } },
          { id: 'c2', name: 'shell', args: { command: 'npm test' } },
        ],
      },
    },
    { schema: auditSchemaVersion, sessionId: 'int-1', seq: 4, ts: '2026-04-02T05:00:03Z', type: 'tool.result', turnId: 1, round: 1, data: { tool: 'edit_file', path: 'config.js', status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 'int-1', seq: 5, ts: '2026-04-02T05:00:04Z', type: 'file.changes', turnId: 1, round: 1, data: { files: [{ path: 'config.js', diff: '--- a/config.js\n+++ b/config.js\n@@ -1 +1 @@\n-1\n+2\n' }] } },
    { schema: auditSchemaVersion, sessionId: 'int-1', seq: 6, ts: '2026-04-02T05:00:05Z', type: 'model.error', turnId: 1, round: 2, data: { error: 'HTTP 503 upstream timeout' } },
  ]);
  const intLoaded = await loadAuditSessionContext(interruptedFile, { workspace: ws });
  const intModelMsg = intLoaded.context.contents.at(-1).parts[0].text;
  assert.match(intModelMsg, /\[Last intermediate model note before interruption\]/);
  assert.match(intModelMsg, /\[Previous turn interrupted \(status: in_progress; error: HTTP 503 upstream timeout; 1 tool call did not complete; file edits were written on disk\)\]/);
  assert.equal(intLoaded.lastReply, '', 'intermediate narration must not be promoted to completed lastReply');
  assert.ok(intLoaded.warnings.some(w => /interrupted before completion/i.test(w)));
});

test('M4: background job lifecycle linking, external-change snapshot isolation, subagent events & declared-tool validation, and autonomous ask_user source', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-m4-audit-'));
  const logPath = join(dir, 'audit.jsonl');
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'base.txt'), 'v1\n', 'utf8');

  // 1. Live agent test: external file change between two shell commands must NOT be attributed to command 2,
  //    and background shell launch links originCallId -> background.exit cleanly.
  const audit = createAuditLogger({ filePath: logPath, sessionId: 'm4-live' });
  audit.record('session.start', { model: 'gemini-2.5-pro', provider: 'gemini', environment: { workspace: dir } });
  const makeGeminiSse = parts => new Response(
    `data: ${JSON.stringify({ candidates: [{ content: { parts }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 } })}\n\n`,
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  );
  let req = 0;
  const session = createAgentSession({
    workspace: dir,
    key: 'test-key',
    modelName: 'gemini-2.5-pro',
    autoApprove: true,
    audit,
    fetchImpl: async () => {
      req++;
      if (req === 1) {
        return makeGeminiSse([{ functionCall: { id: 'sh1', name: 'shell', args: { command: 'echo cmd1' } } }]);
      }
      if (req === 2) {
        // Simulate an external edit occurring BETWEEN shell command 1 and shell command 2!
        await writeFile(join(dir, 'external.txt'), 'written externally\n', 'utf8');
        return makeGeminiSse([{ functionCall: { id: 'sh2', name: 'shell', args: { command: 'echo cmd2' } } }]);
      }
      if (req === 3) {
        return makeGeminiSse([{ functionCall: { id: 'bg_ok', name: 'shell', args: { command: 'echo bg-done', background: true } } }]);
      }
      if (req === 4) {
        return makeGeminiSse([{ functionCall: { id: 'bg_wait', name: 'background_job', args: { action: 'wait', jobId: 'bg-1', timeoutSeconds: 5 } } }]);
      }
      return makeGeminiSse([{ text: 'Finished M4 live checks.' }]);
    },
  });
  await session.turn([{ text: 'Run shell snapshot and bg tests' }]);
  await new Promise(r => setTimeout(r, 100));
  await audit.close();

  const liveEvents = parseAuditJsonl(await readFile(logPath, 'utf8'));
  const sh2Changes = liveEvents.filter(e => e.type === 'file.changes' && e.data?.callId === 'sh2');
  assert.equal(sh2Changes.length, 0, 'external edit before sh2 must never be attributed to sh2');
  const sh2Res = liveEvents.find(e => e.type === 'tool.result' && e.data?.callId === 'sh2');
  assert.equal(sh2Res?.data?.externalChangesBeforeCommand, true, 'sh2 should flag externalChangesBeforeCommand');

  const bgExitEv = liveEvents.find(e => e.type === 'background.exit' && e.data?.originCallId === 'bg_ok');
  assert.ok(bgExitEv, 'background.exit must link back to originCallId');
  assert.equal(bgExitEv.data.exitCode, 0);

  const liveShellSteps = buildShellSteps(liveEvents);
  const liveBgStep = liveShellSteps.find(s => s.callId === 'bg_ok');
  assert.ok(liveBgStep);
  assert.equal(liveBgStep.launchSucceeded, true);
  assert.equal(liveBgStep.executionStatus, 'completed');
  assert.equal(liveBgStep.succeeded, true);
  assert.equal(liveBgStep.exitCode, 0);

  // 2. Synthetic shell/edit/subagent checks: failed/stopped/detached-unknown bg jobs, undeclared child tool, autonomous ask_user
  const syntheticEvents = [
    {
      schema: auditSchemaVersion,
      sessionId: 'm4-syn',
      seq: 1,
      ts: '2026-04-03T00:00:00Z',
      type: 'session.start',
      data: {
        model: 'm',
        tools: [{ name: 'shell' }, { name: 'edit_file' }, { name: 'ask_user' }, { name: 'delegate_explore' }],
      },
    },
    { schema: auditSchemaVersion, sessionId: 'm4-syn', seq: 2, ts: '2026-04-03T00:00:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Execute plan' }] } },
    { schema: auditSchemaVersion, sessionId: 'm4-syn', seq: 3, ts: '2026-04-03T00:00:02Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'ask_user', callId: 'ask1', status: 'ok', source: 'autonomous', question: 'Proceed?', result: { answer: 'Proceed autonomously', source: 'autonomous' } } },
    { schema: auditSchemaVersion, sessionId: 'm4-syn', seq: 4, ts: '2026-04-03T00:00:03Z', type: 'tool.result', turnId: 1, round: 2, callIndex: 0, data: { tool: 'shell', callId: 'bg_fail', command: 'exit 2', background: true, jobId: 'bg-f', status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 'm4-syn', seq: 5, ts: '2026-04-03T00:00:04Z', type: 'tool.result', turnId: 1, round: 2, callIndex: 1, data: { tool: 'shell', callId: 'bg_stop', command: 'sleep 99', background: true, jobId: 'bg-s', status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 'm4-syn', seq: 6, ts: '2026-04-03T00:00:05Z', type: 'tool.result', turnId: 1, round: 2, callIndex: 2, data: { tool: 'shell', callId: 'bg_det', command: 'nohup worker &', background: true, jobId: 'bg-d', status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 'm4-syn', seq: 7, ts: '2026-04-03T00:00:06Z', type: 'tool.result', turnId: 1, round: 2, callIndex: 3, data: { tool: 'edit_file', callId: 'ed1', path: 'a.js', status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 'm4-syn', seq: 8, ts: '2026-04-03T00:00:07Z', type: 'background.exit', data: { jobId: 'bg-f', originCallId: 'bg_fail', status: 'failed', exitCode: 2, managed: true } },
    { schema: auditSchemaVersion, sessionId: 'm4-syn', seq: 9, ts: '2026-04-03T00:00:08Z', type: 'background.exit', data: { jobId: 'bg-s', originCallId: 'bg_stop', status: 'stopped', exitCode: null, signal: 'SIGTERM', managed: true } },
    { schema: auditSchemaVersion, sessionId: 'm4-syn', seq: 10, ts: '2026-04-03T00:00:09Z', type: 'background.exit', data: { jobId: 'bg-d', originCallId: 'bg_det', status: 'exited', exitCode: null, managed: false } },
    {
      schema: auditSchemaVersion,
      sessionId: 'm4-syn',
      seq: 11,
      ts: '2026-04-03T00:00:10Z',
      type: 'subagent.trace',
      turnId: 1,
      round: 2,
      callIndex: 4,
      data: {
        parentSessionId: 'm4-syn',
        parentCallId: 'sub1',
        tools: [{ name: 'read_file' }],
        messages: [
          { role: 'user', content: 'Inspect' },
          { role: 'assistant', content: null, tool_calls: [{ id: 'sc1', type: 'function', function: { name: 'shell', arguments: '{"command":"id"}' } }] },
          { role: 'tool', tool_call_id: 'sc1', name: 'shell', content: '{"error":"undeclared"}' },
          { role: 'assistant', content: 'Done' },
        ],
        events: [{ type: 'turn.start', turnId: 1 }],
      },
    },
    { schema: auditSchemaVersion, sessionId: 'm4-syn', seq: 12, ts: '2026-04-03T00:00:11Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Done.' } },
  ];

  const synShells = buildShellSteps(syntheticEvents);
  const fStep = synShells.find(s => s.callId === 'bg_fail');
  const sStep = synShells.find(s => s.callId === 'bg_stop');
  const dStep = synShells.find(s => s.callId === 'bg_det');
  assert.equal(fStep.executionStatus, 'failed');
  assert.equal(fStep.succeeded, false);
  assert.equal(fStep.exitCode, 2);
  assert.equal(sStep.executionStatus, 'stopped');
  assert.equal(sStep.succeeded, false);
  assert.equal(dStep.executionStatus, 'exited_unknown');
  assert.equal(dStep.succeeded, false);

  // Autonomous ask_user source preserved & distinctly labeled in both shell and edit steps
  assert.equal(fStep.clarifications[0].source, 'autonomous');
  assert.match(fStep.userGoal, /\[Autonomous plan answer to "Proceed\?"\]: Proceed autonomously/);
  assert.ok(!fStep.userGoal.includes('[User answer to "Proceed?"]'));
  const synEdits = buildEditSteps(syntheticEvents);
  assert.equal(synEdits[0].clarifications[0].source, 'autonomous');
  assert.match(synEdits[0].userGoal, /\[Autonomous plan answer to "Proceed\?"\]: Proceed autonomously/);

  // Undeclared child tool fails subagent structural validation and marks parent trajectory incomplete
  const [synTraj] = buildTrajectories(syntheticEvents);
  assert.equal(synTraj.subagentTraces[0].structurallyValid, false);
  assert.equal(synTraj.subagentTraces[0].undeclaredToolCalls, 1);
  assert.equal(synTraj.subagentTraces[0].parentSessionId, 'm4-syn');
  assert.deepEqual(synTraj.subagentTraces[0].events, [{ type: 'turn.start', turnId: 1 }]);
  assert.equal(synTraj.signals.hadSubagentIncomplete, true);
});

test('M5: exporter gates, createUnifiedDiff bytes budget, no-op edits, bg/cancelled steps, truncated/missing diffs, loopGuard, multimodal, and DPO lineage/reused-callId/steer conditioning', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-m5-export-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const writeLog = async (name, evs) => {
    const file = join(dir, name);
    await writeFile(file, evs.map(e => JSON.stringify(e)).join('\n') + '\n', 'utf8');
    return file;
  };

  // 1. Codex §6.2: createUnifiedDiff reports emitted bytes <= maxBytes (not raw untruncated ~150 KiB)
  const hugeLines = Array.from({ length: 2500 }, (_, i) => `const line_${i} = "${'x'.repeat(50)}";`).join('\n') + '\n';
  const bigDiff = createUnifiedDiff(null, hugeLines, { path: 'big.js', maxBytes: 32768 });
  assert.equal(bigDiff.truncated, true);
  assert.equal(bigDiff.bytes, Buffer.byteLength(bigDiff.diff, 'utf8'));
  assert.ok(bigDiff.bytes <= 32768, `emitted bytes (${bigDiff.bytes}) must respect maxBytes=32768`);
  assert.ok(bigDiff.rawBytes > 100000, `rawBytes (${bigDiff.rawBytes}) should preserve untruncated size`);

  // 2. Codex §15.1 & §18: No-op edit (change: "unchanged") + unrelated syntax check must NOT become gold or pass verifiedOnly
  const noopEvents = [
    { schema: auditSchemaVersion, sessionId: 'm5-noop', seq: 1, ts: '2026-04-08T00:00:00Z', type: 'session.start', data: { model: 'm' } },
    { schema: auditSchemaVersion, sessionId: 'm5-noop', seq: 2, ts: '2026-04-08T00:00:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Update a.js' }] } },
    { schema: auditSchemaVersion, sessionId: 'm5-noop', seq: 3, ts: '2026-04-08T00:00:02Z', type: 'model.response', turnId: 1, round: 1, data: { text: '', toolCalls: [{ id: 'w1', name: 'write_file', args: { path: 'a.js', content: 'same\n' } }] } },
    { schema: auditSchemaVersion, sessionId: 'm5-noop', seq: 4, ts: '2026-04-08T00:00:03Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'write_file', callId: 'w1', path: 'a.js', status: 'ok', change: 'unchanged', result: { path: 'a.js', change: 'unchanged' } } },
    { schema: auditSchemaVersion, sessionId: 'm5-noop', seq: 5, ts: '2026-04-08T00:00:04Z', type: 'model.response', turnId: 1, round: 2, data: { text: '', toolCalls: [{ id: 's1', name: 'shell', args: { command: 'node --check unrelated.js' } }] } },
    { schema: auditSchemaVersion, sessionId: 'm5-noop', seq: 6, ts: '2026-04-08T00:00:05Z', type: 'tool.result', turnId: 1, round: 2, callIndex: 0, data: { tool: 'shell', callId: 's1', command: 'node --check unrelated.js', status: 'ok', exitCode: 0, stdout: '', stderr: '' } },
    { schema: auditSchemaVersion, sessionId: 'm5-noop', seq: 7, ts: '2026-04-08T00:00:06Z', type: 'model.response', turnId: 1, round: 3, data: { text: 'Checked.', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 'm5-noop', seq: 8, ts: '2026-04-08T00:00:07Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Checked.' } },
  ];
  const [noopTraj] = buildTrajectories(noopEvents);
  assert.equal(noopTraj.contextMode, 'full');
  assert.equal(noopTraj.signals.hasFileChanges, false);
  assert.equal(noopTraj.signals.hasOnlyNoOpEdits, true);
  assert.equal(noopTraj.signals.verifiedAfterLastEdit, false);
  assert.equal(noopTraj.signals.firstTryEditRate, null);
  assert.notEqual(noopTraj.signals.tier, 'gold');
  const noopFile = await writeLog('noop.jsonl', noopEvents);
  assert.equal((await exportAuditFile(noopFile, { format: 'trajectories', goldOnly: true })).count, 0);
  assert.equal((await exportAuditFile(noopFile, { format: 'trajectories', verifiedOnly: true })).count, 0);
  const noopEditExport = await exportAuditFile(noopFile, { format: 'edit-steps', onlyCompleted: true });
  assert.equal(noopEditExport.count, 0, 'no-op edit step must not pass edit-steps --only-completed');

  // 3. Codex §12.1, §15.3 & §18: Failed/stopped/detached/running bg jobs and cancelled/incomplete turn steps rejected by --only-completed
  const stepGateEvents = [
    { schema: auditSchemaVersion, sessionId: 'm5-steps', seq: 1, ts: '2026-04-08T00:01:00Z', type: 'session.start', data: { model: 'm' } },
    // Turn 1: completed turn with failed bg, stopped bg, running/detached bg, exited_unknown bg, and one succeeded bg
    { schema: auditSchemaVersion, sessionId: 'm5-steps', seq: 2, ts: '2026-04-08T00:01:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Run jobs' }] } },
    { schema: auditSchemaVersion, sessionId: 'm5-steps', seq: 3, ts: '2026-04-08T00:01:02Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'shell', callId: 'bg_f', command: 'exit 1', background: true, jobId: 'bg-1', status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 'm5-steps', seq: 4, ts: '2026-04-08T00:01:03Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 1, data: { tool: 'shell', callId: 'bg_s', command: 'sleep 9', background: true, jobId: 'bg-2', status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 'm5-steps', seq: 5, ts: '2026-04-08T00:01:04Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 2, data: { tool: 'shell', callId: 'bg_r', command: 'tail -f log', background: true, jobId: 'bg-3', status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 'm5-steps', seq: 6, ts: '2026-04-08T00:01:05Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 3, data: { tool: 'shell', callId: 'bg_u', command: 'nohup daemon &', background: true, jobId: 'bg-4', status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 'm5-steps', seq: 7, ts: '2026-04-08T00:01:06Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 4, data: { tool: 'shell', callId: 'bg_ok', command: 'echo ok', background: true, jobId: 'bg-5', status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 'm5-steps', seq: 8, ts: '2026-04-08T00:01:07Z', type: 'background.exit', data: { jobId: 'bg-1', originCallId: 'bg_f', status: 'exited', exitCode: 1 } },
    { schema: auditSchemaVersion, sessionId: 'm5-steps', seq: 9, ts: '2026-04-08T00:01:08Z', type: 'background.exit', data: { jobId: 'bg-2', originCallId: 'bg_s', status: 'stopped', exitCode: null, signal: 'SIGTERM' } },
    { schema: auditSchemaVersion, sessionId: 'm5-steps', seq: 10, ts: '2026-04-08T00:01:09Z', type: 'background.exit', data: { jobId: 'bg-4', originCallId: 'bg_u', status: 'exited', exitCode: null, managed: false } },
    { schema: auditSchemaVersion, sessionId: 'm5-steps', seq: 11, ts: '2026-04-08T00:01:10Z', type: 'background.exit', data: { jobId: 'bg-5', originCallId: 'bg_ok', status: 'exited', exitCode: 0 } },
    { schema: auditSchemaVersion, sessionId: 'm5-steps', seq: 12, ts: '2026-04-08T00:01:11Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Done.' } },
    // Turn 2: cancelled turn with exit-0 shell + ok edit_file -> BOTH must be rejected by --only-completed!
    { schema: auditSchemaVersion, sessionId: 'm5-steps', seq: 13, ts: '2026-04-08T00:01:12Z', type: 'turn.start', turnId: 2, data: { parts: [{ text: 'Cancelled work' }] } },
    { schema: auditSchemaVersion, sessionId: 'm5-steps', seq: 14, ts: '2026-04-08T00:01:13Z', type: 'tool.result', turnId: 2, round: 1, callIndex: 0, data: { tool: 'shell', callId: 'sh_canc', command: 'echo ok', status: 'ok', exitCode: 0 } },
    { schema: auditSchemaVersion, sessionId: 'm5-steps', seq: 15, ts: '2026-04-08T00:01:14Z', type: 'tool.result', turnId: 2, round: 1, callIndex: 1, data: { tool: 'edit_file', callId: 'ed_canc', path: 'x.js', status: 'ok', change: 'modified' } },
    { schema: auditSchemaVersion, sessionId: 'm5-steps', seq: 16, ts: '2026-04-08T00:01:15Z', type: 'turn.end', turnId: 2, data: { status: 'cancelled', preservedProgress: true } },
    // Turn 3: incomplete turn (no turn.end) with exit-0 shell -> must also be rejected by --only-completed!
    { schema: auditSchemaVersion, sessionId: 'm5-steps', seq: 17, ts: '2026-04-08T00:01:16Z', type: 'turn.start', turnId: 3, data: { parts: [{ text: 'Crashed turn' }] } },
    { schema: auditSchemaVersion, sessionId: 'm5-steps', seq: 18, ts: '2026-04-08T00:01:17Z', type: 'tool.result', turnId: 3, round: 1, callIndex: 0, data: { tool: 'shell', callId: 'sh_inc', command: 'echo crash', status: 'ok', exitCode: 0 } },
  ];
  const stepGateFile = await writeLog('step-gates.jsonl', stepGateEvents);
  const completedShells = await exportAuditFile(stepGateFile, { format: 'shell', onlyCompleted: true });
  assert.deepEqual(completedShells.records.map(r => r.callId), ['bg_ok'], 'only completed bg_ok from completed turn may pass shell --only-completed');
  const completedEdits = await exportAuditFile(stepGateFile, { format: 'edit-steps', onlyCompleted: true });
  assert.equal(completedEdits.count, 0, 'edit step from cancelled turn must not pass edit-steps --only-completed');

  // 4. Codex §15.3 & §18: Truncated shell, missing/truncated diff, loopGuard, failed bg job, sequence duplicate, and omitted multimodal audio
  const makeVerifiedBase = (sid) => [
    { schema: auditSchemaVersion, sessionId: sid, seq: 1, ts: '2026-04-08T00:02:00Z', type: 'session.start', data: { model: 'm' } },
    { schema: auditSchemaVersion, sessionId: sid, seq: 2, ts: '2026-04-08T00:02:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Fix bug' }] } },
    { schema: auditSchemaVersion, sessionId: sid, seq: 3, ts: '2026-04-08T00:02:02Z', type: 'model.response', turnId: 1, round: 1, data: { text: '', toolCalls: [{ id: 'e1', name: 'edit_file', args: { path: 'a.js' } }] } },
    { schema: auditSchemaVersion, sessionId: sid, seq: 4, ts: '2026-04-08T00:02:03Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'edit_file', callId: 'e1', path: 'a.js', status: 'ok', change: 'modified' } },
    { schema: auditSchemaVersion, sessionId: sid, seq: 5, ts: '2026-04-08T00:02:04Z', type: 'file.changes', turnId: 1, round: 1, callIndex: 0, data: { tool: 'edit_file', summary: { total: 1 }, files: [{ path: 'a.js', change: 'modified', diff: '-a\n+b\n' }] } },
    { schema: auditSchemaVersion, sessionId: sid, seq: 6, ts: '2026-04-08T00:02:05Z', type: 'model.response', turnId: 1, round: 2, data: { text: '', toolCalls: [{ id: 's1', name: 'shell', args: { command: 'npm test' } }] } },
    { schema: auditSchemaVersion, sessionId: sid, seq: 7, ts: '2026-04-08T00:02:06Z', type: 'tool.result', turnId: 1, round: 2, callIndex: 0, data: { tool: 'shell', callId: 's1', command: 'npm test', status: 'ok', exitCode: 0, stdout: 'ok', stderr: '' } },
    { schema: auditSchemaVersion, sessionId: sid, seq: 8, ts: '2026-04-08T00:02:07Z', type: 'model.response', turnId: 1, round: 3, data: { text: 'Fixed.', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: sid, seq: 9, ts: '2026-04-08T00:02:08Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Fixed.' } },
  ];

  // 4a. Truncated shell stdout
  const truncShellEvents = makeVerifiedBase('m5-trunc-shell').map(e =>
    e.type === 'tool.result' && e.data.tool === 'shell' ? { ...e, data: { ...e.data, stdoutTruncated: true } } : e,
  );
  const truncShellFile = await writeLog('trunc-shell.jsonl', truncShellEvents);
  const [truncShellTraj] = buildTrajectories(truncShellEvents);
  assert.equal(truncShellTraj.signals.hasTruncatedShellOutput, true);
  assert.equal(truncShellTraj.signals.textOnlyComplete, false);
  assert.notEqual(truncShellTraj.signals.tier, 'gold');
  assert.equal((await exportAuditFile(truncShellFile, { format: 'trajectories', goldOnly: true })).count, 0);
  assert.equal((await exportAuditFile(truncShellFile, { format: 'trajectories', verifiedOnly: true })).count, 0);

  // 4b. Missing diff (diff: null) & truncated diff
  const missingDiffEvents = makeVerifiedBase('m5-miss-diff').map(e =>
    e.type === 'file.changes' ? { ...e, data: { ...e.data, diffTruncated: true, files: [{ path: 'a.js', change: 'modified', diff: null, tooLarge: true }] } } : e,
  );
  const missingDiffFile = await writeLog('missing-diff.jsonl', missingDiffEvents);
  const [missingDiffTraj] = buildTrajectories(missingDiffEvents);
  assert.equal(missingDiffTraj.signals.hasMissingOrTruncatedDiff, true);
  assert.equal(missingDiffTraj.signals.textOnlyComplete, false);
  assert.notEqual(missingDiffTraj.signals.tier, 'gold');
  assert.equal((await exportAuditFile(missingDiffFile, { format: 'trajectories', goldOnly: true })).count, 0);
  assert.equal((await exportAuditFile(missingDiffFile, { format: 'trajectories', verifiedOnly: true })).count, 0);

  // 4c. loopGuard excluded from gold
  const loopGuardEvents = [
    ...makeVerifiedBase('m5-loop').slice(0, 7),
    { schema: auditSchemaVersion, sessionId: 'm5-loop', seq: 8, ts: '2026-04-08T00:02:06Z', type: 'tool.loop_guard', turnId: 1, round: 2, callIndex: 0, data: { loopGuard: 'Repeated identical call' } },
    { ...makeVerifiedBase('m5-loop')[7], seq: 9 },
    { ...makeVerifiedBase('m5-loop')[8], seq: 10 },
  ];
  const [loopTraj] = buildTrajectories(loopGuardEvents);
  assert.equal(loopTraj.signals.hadLoopGuard, true);
  assert.equal(loopTraj.signals.tier, 'mixed');
  const loopFile = await writeLog('loop-guard.jsonl', loopGuardEvents);
  assert.equal((await exportAuditFile(loopFile, { format: 'trajectories', goldOnly: true })).count, 0);

  // 4d. Failed background job invalidates verification and gold
  const bgFailTrajEvents = [
    ...makeVerifiedBase('m5-bgfail').slice(0, 8),
    { schema: auditSchemaVersion, sessionId: 'm5-bgfail', seq: 9, ts: '2026-04-08T00:02:07Z', type: 'background.exit', data: { jobId: 'bg-1', status: 'exited', exitCode: 1 } },
    { ...makeVerifiedBase('m5-bgfail')[8], seq: 10 },
  ];
  const [bgFailTraj] = buildTrajectories(bgFailTrajEvents);
  assert.equal(bgFailTraj.signals.hasFailedBackgroundJob, true);
  assert.equal(bgFailTraj.signals.verifiedAfterLastEdit, false);
  assert.notEqual(bgFailTraj.signals.tier, 'gold');

  // 4e. Duplicate/reversed sequence numbers fail structural validation
  const dupSeqEvents = makeVerifiedBase('m5-dupseq').map((e, i) => (i === 5 ? { ...e, seq: 5 } : e));
  const [dupSeqTraj] = buildTrajectories(dupSeqEvents);
  assert.equal(dupSeqTraj.signals.hasSequenceGap, true);
  assert.equal(dupSeqTraj.signals.structurallyValid, false);
  assert.notEqual(dupSeqTraj.signals.tier, 'gold');

  // 4f. Codex §18: Omitted multimodal audio attachment rejected by --only-completed, --verified-only, AND --gold-only (unless allowMultimodal)
  const mmVerifiedEvents = makeVerifiedBase('m5-mm-audio').map(e =>
    e.type === 'turn.start'
      ? { ...e, data: { hasMultimodalInput: true, parts: [{ text: 'Follow voice instructions' }, { inlineData: { mimeType: 'audio/ogg', omitted: true, bytes: 2048 } }] } }
      : e,
  );
  const mmVerifiedFile = await writeLog('mm-audio.jsonl', mmVerifiedEvents);
  assert.equal((await exportAuditFile(mmVerifiedFile, { format: 'trajectories', onlyCompleted: true })).count, 0, 'omitted audio must not pass --only-completed');
  assert.equal((await exportAuditFile(mmVerifiedFile, { format: 'trajectories', verifiedOnly: true })).count, 0, 'omitted audio must not pass --verified-only');
  assert.equal((await exportAuditFile(mmVerifiedFile, { format: 'trajectories', goldOnly: true })).count, 0, 'omitted audio must not pass --gold-only');
  assert.equal((await exportAuditFile(mmVerifiedFile, { format: 'trajectories', onlyCompleted: true, allowMultimodal: true })).count, 1, 'explicit allowMultimodal opts back in');

  // 5. Codex §14.4 & §18: DPO preference pairing — unrelated shell commands, valid shell retries, reused callId isolation, and steer conditioning
  const unrelatedShellPrefEvents = [
    { schema: auditSchemaVersion, sessionId: 'm5-dpo-unrel', seq: 1, ts: '2026-04-08T00:03:00Z', type: 'session.start', data: { model: 'm' } },
    { schema: auditSchemaVersion, sessionId: 'm5-dpo-unrel', seq: 2, ts: '2026-04-08T00:03:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Check project and build' }] } },
    { schema: auditSchemaVersion, sessionId: 'm5-dpo-unrel', seq: 3, ts: '2026-04-08T00:03:02Z', type: 'model.response', turnId: 1, round: 1, data: { text: '', toolCalls: [{ id: 'sh1', name: 'shell', args: { command: 'npm run build' } }] } },
    { schema: auditSchemaVersion, sessionId: 'm5-dpo-unrel', seq: 4, ts: '2026-04-08T00:03:03Z', type: 'tool.approval', turnId: 1, round: 1, callIndex: 0, data: { tool: 'shell', callId: 'sh1', command: 'npm run build', decision: 'declined' } },
    { schema: auditSchemaVersion, sessionId: 'm5-dpo-unrel', seq: 5, ts: '2026-04-08T00:03:04Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'shell', callId: 'sh1', command: 'npm run build', status: 'declined' } },
    { schema: auditSchemaVersion, sessionId: 'm5-dpo-unrel', seq: 6, ts: '2026-04-08T00:03:05Z', type: 'model.response', turnId: 1, round: 2, data: { text: '', toolCalls: [{ id: 'sh2', name: 'shell', args: { command: 'pwd' } }] } },
    { schema: auditSchemaVersion, sessionId: 'm5-dpo-unrel', seq: 7, ts: '2026-04-08T00:03:06Z', type: 'tool.approval', turnId: 1, round: 2, callIndex: 0, data: { tool: 'shell', callId: 'sh2', command: 'pwd', decision: 'approved' } },
    { schema: auditSchemaVersion, sessionId: 'm5-dpo-unrel', seq: 8, ts: '2026-04-08T00:03:07Z', type: 'tool.result', turnId: 1, round: 2, callIndex: 0, data: { tool: 'shell', callId: 'sh2', command: 'pwd', status: 'ok', exitCode: 0 } },
    // Also git push --force declined -> git status approved must NOT pair!
    { schema: auditSchemaVersion, sessionId: 'm5-dpo-unrel', seq: 9, ts: '2026-04-08T00:03:08Z', type: 'model.response', turnId: 1, round: 3, data: { text: '', toolCalls: [{ id: 'sh3', name: 'shell', args: { command: 'git push --force origin main' } }] } },
    { schema: auditSchemaVersion, sessionId: 'm5-dpo-unrel', seq: 10, ts: '2026-04-08T00:03:09Z', type: 'tool.approval', turnId: 1, round: 3, callIndex: 0, data: { tool: 'shell', callId: 'sh3', command: 'git push --force origin main', decision: 'declined' } },
    { schema: auditSchemaVersion, sessionId: 'm5-dpo-unrel', seq: 11, ts: '2026-04-08T00:03:10Z', type: 'tool.result', turnId: 1, round: 3, callIndex: 0, data: { tool: 'shell', callId: 'sh3', command: 'git push --force origin main', status: 'declined' } },
    { schema: auditSchemaVersion, sessionId: 'm5-dpo-unrel', seq: 12, ts: '2026-04-08T00:03:11Z', type: 'model.response', turnId: 1, round: 4, data: { text: '', toolCalls: [{ id: 'sh4', name: 'shell', args: { command: 'git status' } }] } },
    { schema: auditSchemaVersion, sessionId: 'm5-dpo-unrel', seq: 13, ts: '2026-04-08T00:03:12Z', type: 'tool.approval', turnId: 1, round: 4, callIndex: 0, data: { tool: 'shell', callId: 'sh4', command: 'git status', decision: 'approved' } },
    { schema: auditSchemaVersion, sessionId: 'm5-dpo-unrel', seq: 14, ts: '2026-04-08T00:03:13Z', type: 'tool.result', turnId: 1, round: 4, callIndex: 0, data: { tool: 'shell', callId: 'sh4', command: 'git status', status: 'ok', exitCode: 0 } },
    { schema: auditSchemaVersion, sessionId: 'm5-dpo-unrel', seq: 15, ts: '2026-04-08T00:03:14Z', type: 'model.response', turnId: 1, round: 5, data: { text: 'Checked.', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 'm5-dpo-unrel', seq: 16, ts: '2026-04-08T00:03:15Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Checked.' } },
  ];
  assert.equal(buildPreferencePairs(unrelatedShellPrefEvents).length, 0, 'declined npm run build -> approved pwd and git push -> git status must NOT emit preference pairs');

  // Genuine related shell retry (git push --force -> git push --force-with-lease) + reused callId isolation + steer conditioning
  const relatedAndDupIdEvents = [
    { schema: auditSchemaVersion, sessionId: 'm5-dpo-ok', seq: 1, ts: '2026-04-08T00:04:00Z', type: 'session.start', data: { model: 'm' } },
    { schema: auditSchemaVersion, sessionId: 'm5-dpo-ok', seq: 2, ts: '2026-04-08T00:04:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Push branch and write config' }] } },
    { schema: auditSchemaVersion, sessionId: 'm5-dpo-ok', seq: 3, ts: '2026-04-08T00:04:02Z', type: 'model.response', turnId: 1, round: 1, data: { text: '', toolCalls: [{ id: 'dup_id', name: 'shell', args: { command: 'git push --force origin feat' } }] } },
    { schema: auditSchemaVersion, sessionId: 'm5-dpo-ok', seq: 4, ts: '2026-04-08T00:04:03Z', type: 'tool.approval', turnId: 1, round: 1, callIndex: 0, data: { tool: 'shell', callId: 'dup_id', command: 'git push --force origin feat', decision: 'declined' } },
    { schema: auditSchemaVersion, sessionId: 'm5-dpo-ok', seq: 5, ts: '2026-04-08T00:04:04Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'shell', callId: 'dup_id', command: 'git push --force origin feat', status: 'declined' } },
    // Round 2 reuses the exact same callId 'dup_id' with approved safer git push
    { schema: auditSchemaVersion, sessionId: 'm5-dpo-ok', seq: 6, ts: '2026-04-08T00:04:05Z', type: 'model.response', turnId: 1, round: 2, data: { text: '', toolCalls: [{ id: 'dup_id', name: 'shell', args: { command: 'git push --force-with-lease origin feat' } }] } },
    { schema: auditSchemaVersion, sessionId: 'm5-dpo-ok', seq: 7, ts: '2026-04-08T00:04:06Z', type: 'tool.approval', turnId: 1, round: 2, callIndex: 0, data: { tool: 'shell', callId: 'dup_id', command: 'git push --force-with-lease origin feat', decision: 'approved' } },
    { schema: auditSchemaVersion, sessionId: 'm5-dpo-ok', seq: 8, ts: '2026-04-08T00:04:07Z', type: 'tool.result', turnId: 1, round: 2, callIndex: 0, data: { tool: 'shell', callId: 'dup_id', command: 'git push --force-with-lease origin feat', status: 'ok', exitCode: 0 } },
    { schema: auditSchemaVersion, sessionId: 'm5-dpo-ok', seq: 9, ts: '2026-04-08T00:04:08Z', type: 'turn.steer', turnId: 1, round: 2, data: { notes: ['Use concise summary'] } },
    { schema: auditSchemaVersion, sessionId: 'm5-dpo-ok', seq: 10, ts: '2026-04-08T00:04:09Z', type: 'model.response', turnId: 1, round: 3, data: { text: 'Pushed safely.', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 'm5-dpo-ok', seq: 11, ts: '2026-04-08T00:04:10Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Pushed safely.' } },
  ];
  const allPairs = buildPreferencePairs(relatedAndDupIdEvents);
  const approvalPair = allPairs.find(p => p.source === 'declined_approval');
  assert.ok(approvalPair, 'related git push retry should emit declined_approval');
  assert.equal(approvalPair.rejected.command, 'git push --force origin feat');
  assert.equal(approvalPair.chosen.command, 'git push --force-with-lease origin feat');
  assert.equal(approvalPair.rejected.args.command, 'git push --force origin feat', 'reused callId must not contaminate round 1 args');
  assert.equal(approvalPair.chosen.args.command, 'git push --force-with-lease origin feat', 'reused callId must not contaminate round 2 args');
  assert.equal(approvalPair.dpoEligible, true);
  assert.equal(approvalPair.sameDecisionContext, true);
  assert.equal(approvalPair.lineage.confidence, 'high');

  const steerPair = allPairs.find(p => p.source === 'human_steer');
  assert.ok(steerPair);
  assert.equal(steerPair.conditioning, 'steer_conditioned');
  assert.equal(steerPair.sameDecisionContext, false);
  assert.equal(steerPair.dpoEligible, false);
  assert.equal(steerPair.lineage.confidence, 'low');
  assert.ok(JSON.stringify(steerPair.chosenContextMessages).includes('Use concise summary'));

  // strictDpo / includeSteerConditioned: false excludes steer-conditioned pairs cleanly
  const strictPairs = buildPreferencePairs(relatedAndDupIdEvents, { strictDpo: true });
  assert.deepEqual(strictPairs.map(p => p.source), ['declined_approval']);
  const dpoFile = await writeLog('dpo.jsonl', relatedAndDupIdEvents);
  const strictExport = await exportAuditFile(dpoFile, { format: 'preference', strictDpo: true });
  assert.equal(strictExport.count, 1);
  assert.equal(strictExport.summary.dpoEligibleCount, 1);
  assert.equal(strictExport.summary.steerConditionedCount, 0);
});

test('M7 Codex audit regressions: legacy same-file resume termination, bg/fg resume exit codes, cancelled first-round mutations, bg-compaction reply extraction, reused bg callId & future priorCommands isolation, unverified bg/snapshot/no-op-LGTM/restored-media/loopGuard/truncated-shell gates, and compound/target/steer DPO guards', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-m7-audit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const writeLog = async (name, evs) => {
    const file = join(dir, name);
    await writeFile(file, evs.map(e => JSON.stringify(e)).join('\n') + '\n', 'utf8');
    return file;
  };

  // #2: Legacy same-file resume must terminate cleanly without infinite recursion
  const sharedLegacyFile = join(dir, 'shared-legacy.jsonl');
  await writeFile(sharedLegacyFile, [
    { schema: auditSchemaVersion, ts: '2026-04-08T01:00:00Z', type: 'session.start', data: { model: 'm', environment: { workspace: dir } } },
    { schema: auditSchemaVersion, ts: '2026-04-08T01:00:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Legacy prompt' }] } },
    { schema: auditSchemaVersion, ts: '2026-04-08T01:00:02Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Legacy reply' } },
    { schema: auditSchemaVersion, sessionId: 'child-1', ts: '2026-04-08T01:05:00Z', type: 'session.start', data: { model: 'm', environment: { workspace: dir }, resumedFrom: { filePath: sharedLegacyFile, sessionId: null, turnsRestored: 1 } } },
    { schema: auditSchemaVersion, sessionId: 'child-1', ts: '2026-04-08T01:05:01Z', type: 'turn.start', turnId: 2, data: { parts: [{ text: 'Follow up' }] } },
    { schema: auditSchemaVersion, sessionId: 'child-1', ts: '2026-04-08T01:05:02Z', type: 'turn.end', turnId: 2, data: { status: 'completed', finalReply: 'Done follow up' } },
  ].map(e => JSON.stringify(e)).join('\n') + '\n', 'utf8');
  const legacyResumed = await loadAuditSessionContext(sharedLegacyFile, { workspace: dir });
  assert.equal(legacyResumed.sessionId, 'child-1');
  assert.ok(legacyResumed.context.contents.some(m => JSON.stringify(m).includes('Legacy prompt')));
  assert.ok(legacyResumed.context.contents.some(m => JSON.stringify(m).includes('Follow up')));

  // #5 & #6: Resume preserves background exit 42, foreground status:'error' exit 47, and cancelled first-round disk mutations
  const resumeBugFile = await writeLog('resume-bugs.jsonl', [
    { schema: auditSchemaVersion, sessionId: 'm7-res', ts: '2026-04-08T02:00:00Z', type: 'session.start', data: { model: 'm', environment: { workspace: dir } } },
    { schema: auditSchemaVersion, sessionId: 'm7-res', ts: '2026-04-08T02:00:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Run commands' }] } },
    { schema: auditSchemaVersion, sessionId: 'm7-res', ts: '2026-04-08T02:00:02Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'shell', callId: 'bg_c', command: 'train.sh', background: true, jobId: 'bg-1', status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 'm7-res', ts: '2026-04-08T02:00:03Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 1, data: { tool: 'shell', callId: 'fg_c', command: 'check.sh', status: 'error', exitCode: 47, stderr: 'bad check' } },
    { schema: auditSchemaVersion, sessionId: 'm7-res', ts: '2026-04-08T02:00:04Z', type: 'background.exit', data: { jobId: 'bg-1', originCallId: 'bg_c', status: 'exited', exitCode: 42, outputTail: 'OOM crash' } },
    { schema: auditSchemaVersion, sessionId: 'm7-res', ts: '2026-04-08T02:00:05Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Both failed.' } },
    { schema: auditSchemaVersion, sessionId: 'm7-res', ts: '2026-04-08T02:00:06Z', type: 'turn.start', turnId: 2, data: { parts: [{ text: 'Mutate and cancel' }] } },
    { schema: auditSchemaVersion, sessionId: 'm7-res', ts: '2026-04-08T02:00:07Z', type: 'file.changes', turnId: 2, round: 1, callIndex: 0, data: { tool: 'shell', summary: { total: 1 }, files: [{ path: 'dirty.txt', change: 'modified', diff: '-old\n+dirty\n' }] } },
    { schema: auditSchemaVersion, sessionId: 'm7-res', ts: '2026-04-08T02:00:08Z', type: 'turn.end', turnId: 2, data: { status: 'cancelled', preservedProgress: false, filesChanged: 1 } },
  ]);
  const resCtx = await loadAuditSessionContext(resumeBugFile, { workspace: dir });
  const joinedCtx = JSON.stringify(resCtx.context.contents);
  assert.ok(joinedCtx.includes('background exit 42'), 'background job must restore actual exit 42, never exit 0');
  assert.equal(joinedCtx.includes('train.sh` (exit 0)'), false);
  assert.ok(joinedCtx.includes('check.sh` (exit 47)'), 'foreground status:error must preserve exit 47');
  assert.ok(joinedCtx.includes('dirty.txt') || joinedCtx.includes('+dirty'), 'cancelled first-round file mutation must be preserved on resume');

  // #7: Background compaction keptMessages extracts real final reply instead of [Tool call: ...]
  const bgCompFile = await writeLog('bg-comp-reply.jsonl', [
    { schema: auditSchemaVersion, sessionId: 'm7-bgc', ts: '2026-04-08T02:10:00Z', type: 'session.start', data: { model: 'm', environment: { workspace: dir } } },
    {
      schema: auditSchemaVersion,
      sessionId: 'm7-bgc',
      ts: '2026-04-08T02:10:05Z',
      type: 'context.compressed',
      data: {
        mode: 'background',
        summary: 'Earlier work.',
        keptMessages: [
          { role: 'user', parts: [{ text: 'Inspect foo.js' }] },
          { role: 'model', parts: [{ functionCall: { name: 'read_file', args: { path: 'foo.js' } } }] },
          { role: 'user', parts: [{ functionResponse: { name: 'read_file', response: { text: 'content' } } }] },
          { role: 'model', parts: [{ text: 'Actual final answer about foo.js.' }] },
        ],
      },
    },
  ]);
  const bgCompCtx = await loadAuditSessionContext(bgCompFile, { workspace: dir });
  assert.equal(bgCompCtx.lastReply, 'Actual final answer about foo.js.');
  assert.equal(bgCompCtx.recentTurns.at(-1).reply, 'Actual final answer about foo.js.');

  // #8 & #9: Reused bg callId respects jobId AND shell priorCommands does not leak future bg exit code
  const bgDupEvents = [
    { schema: auditSchemaVersion, sessionId: 'm7-bgdup', seq: 1, ts: '2026-04-08T03:00:00Z', type: 'session.start', data: { model: 'm' } },
    { schema: auditSchemaVersion, sessionId: 'm7-bgdup', seq: 2, ts: '2026-04-08T03:00:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Run bg jobs' }] } },
    { schema: auditSchemaVersion, sessionId: 'm7-bgdup', seq: 3, ts: '2026-04-08T03:00:02Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'shell', callId: 'dup_bg', command: 'build_fail.sh', background: true, jobId: 'bg-2', status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 'm7-bgdup', seq: 4, ts: '2026-04-08T03:00:03Z', type: 'tool.result', turnId: 1, round: 2, callIndex: 0, data: { tool: 'shell', callId: 'pwd_1', command: 'pwd', status: 'ok', exitCode: 0 } },
    { schema: auditSchemaVersion, sessionId: 'm7-bgdup', seq: 5, ts: '2026-04-08T03:00:04Z', type: 'tool.result', turnId: 1, round: 3, callIndex: 0, data: { tool: 'shell', callId: 'dup_bg', command: 'build_ok.sh', background: true, jobId: 'bg-3', status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 'm7-bgdup', seq: 6, ts: '2026-04-08T03:00:05Z', type: 'background.exit', data: { jobId: 'bg-3', originCallId: 'dup_bg', status: 'exited', exitCode: 0 } },
    { schema: auditSchemaVersion, sessionId: 'm7-bgdup', seq: 7, ts: '2026-04-08T03:00:06Z', type: 'background.exit', data: { jobId: 'bg-2', originCallId: 'dup_bg', status: 'exited', exitCode: 1 } },
    { schema: auditSchemaVersion, sessionId: 'm7-bgdup', seq: 8, ts: '2026-04-08T03:00:07Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Done.' } },
  ];
  const dupSteps = buildShellSteps(bgDupEvents);
  assert.equal(dupSteps[0].jobId, 'bg-2');
  assert.equal(dupSteps[0].succeeded, false, 'bg-2 must match bg-2 exitCode 1, not bg-3 exitCode 0');
  assert.equal(dupSteps[0].exitCode, 1);
  assert.equal(dupSteps[1].command, 'pwd');
  assert.equal(dupSteps[1].priorCommands[0].exitCode, null, 'pwd step must not see future bg-2 exitCode 1');
  assert.equal(dupSteps[1].priorCommands[0].status, 'running');
  assert.equal(dupSteps[2].jobId, 'bg-3');
  assert.equal(dupSteps[2].succeeded, true);

  // #10, #11, #12, #13, #14: Strict export gate regressions
  const makeVerified = (sid) => [
    { schema: auditSchemaVersion, sessionId: sid, seq: 1, ts: '2026-04-08T04:00:00Z', type: 'session.start', data: { model: 'm' } },
    { schema: auditSchemaVersion, sessionId: sid, seq: 2, ts: '2026-04-08T04:00:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Fix' }] } },
    { schema: auditSchemaVersion, sessionId: sid, seq: 3, ts: '2026-04-08T04:00:02Z', type: 'model.response', turnId: 1, round: 1, data: { text: '', toolCalls: [{ id: 'e1', name: 'edit_file', args: { path: 'a.js' } }] } },
    { schema: auditSchemaVersion, sessionId: sid, seq: 4, ts: '2026-04-08T04:00:03Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'edit_file', callId: 'e1', path: 'a.js', status: 'ok', change: 'modified' } },
    { schema: auditSchemaVersion, sessionId: sid, seq: 5, ts: '2026-04-08T04:00:04Z', type: 'file.changes', turnId: 1, round: 1, callIndex: 0, data: { tool: 'edit_file', summary: { total: 1 }, files: [{ path: 'a.js', change: 'modified', diff: '-a\n+b\n' }] } },
    { schema: auditSchemaVersion, sessionId: sid, seq: 6, ts: '2026-04-08T04:00:05Z', type: 'model.response', turnId: 1, round: 2, data: { text: '', toolCalls: [{ id: 's1', name: 'shell', args: { command: 'npm test' } }] } },
    { schema: auditSchemaVersion, sessionId: sid, seq: 7, ts: '2026-04-08T04:00:06Z', type: 'tool.result', turnId: 1, round: 2, callIndex: 0, data: { tool: 'shell', callId: 's1', command: 'npm test', status: 'ok', exitCode: 0, stdout: 'ok', stderr: '' } },
    { schema: auditSchemaVersion, sessionId: sid, seq: 8, ts: '2026-04-08T04:00:07Z', type: 'model.response', turnId: 1, round: 3, data: { text: 'Fixed.', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: sid, seq: 9, ts: '2026-04-08T04:00:08Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Fixed.' } },
  ];

  // #10: Unresolved (running) bg job rejected by gold/verified/onlyCompleted
  const runningBgFile = await writeLog('running-bg.jsonl', [
    ...makeVerified('m7-runbg').slice(0, 8),
    { schema: auditSchemaVersion, sessionId: 'm7-runbg', seq: 9, ts: '2026-04-08T04:00:07Z', type: 'model.response', turnId: 1, round: 3, data: { text: '', toolCalls: [{ id: 'b1', name: 'shell', args: { command: 'sleep 9', background: true } }] } },
    { schema: auditSchemaVersion, sessionId: 'm7-runbg', seq: 10, ts: '2026-04-08T04:00:07Z', type: 'tool.result', turnId: 1, round: 3, callIndex: 0, data: { tool: 'shell', callId: 'b1', command: 'sleep 9', background: true, jobId: 'bg-1', status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 'm7-runbg', seq: 11, ts: '2026-04-08T04:00:08Z', type: 'model.response', turnId: 1, round: 4, data: { text: 'Started.', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 'm7-runbg', seq: 12, ts: '2026-04-08T04:00:09Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Started.' } },
  ]);
  assert.equal((await exportAuditFile(runningBgFile, { format: 'trajectories', goldOnly: true })).count, 0);
  assert.equal((await exportAuditFile(runningBgFile, { format: 'trajectories', verifiedOnly: true })).count, 0);
  assert.equal((await exportAuditFile(runningBgFile, { format: 'trajectories', onlyCompleted: true })).count, 0);

  // #11: snapshotStatus: 'after_failed' & truncatedFiles: true rejected by gold/verified
  const afterFailFile = await writeLog('after-failed.jsonl', makeVerified('m7-af').map(e =>
    e.type === 'tool.result' && e.data.tool === 'shell' ? { ...e, data: { ...e.data, snapshotStatus: 'after_failed' } } : e,
  ));
  assert.equal((await exportAuditFile(afterFailFile, { format: 'trajectories', goldOnly: true })).count, 0);
  assert.equal((await exportAuditFile(afterFailFile, { format: 'shell', onlyCompleted: true })).count, 0);

  const truncFilesEvents = makeVerified('m7-tf').map(e =>
    e.type === 'file.changes' ? { ...e, data: { ...e.data, truncatedFiles: true, summary: { total: 101 }, files: [{ path: 'a.js', change: 'modified', diff: '-a\n+b\n' }] } } : e,
  );
  const [truncFilesTraj] = buildTrajectories(truncFilesEvents);
  assert.equal(truncFilesTraj.stats.filesChanged, 101);
  assert.equal(truncFilesTraj.signals.hasMissingOrTruncatedDiff, true);
  assert.notEqual(truncFilesTraj.signals.tier, 'gold');

  // #12: No-op edit + LGTM review must NOT become gold
  const noopLgtmEvents = [
    { schema: auditSchemaVersion, sessionId: 'm7-nl', seq: 1, ts: '2026-04-08T04:10:00Z', type: 'session.start', data: { model: 'm' } },
    { schema: auditSchemaVersion, sessionId: 'm7-nl', seq: 2, ts: '2026-04-08T04:10:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Edit' }] } },
    { schema: auditSchemaVersion, sessionId: 'm7-nl', seq: 3, ts: '2026-04-08T04:10:02Z', type: 'model.response', turnId: 1, round: 1, data: { text: '', toolCalls: [{ id: 'w1', name: 'write_file', args: { path: 'a.js', content: 'x' } }] } },
    { schema: auditSchemaVersion, sessionId: 'm7-nl', seq: 4, ts: '2026-04-08T04:10:03Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'write_file', callId: 'w1', path: 'a.js', status: 'ok', change: 'unchanged' } },
    { schema: auditSchemaVersion, sessionId: 'm7-nl', seq: 5, ts: '2026-04-08T04:10:04Z', type: 'model.response', turnId: 1, round: 2, data: { text: 'Done.', toolCalls: [] } },
    { schema: auditSchemaVersion, sessionId: 'm7-nl', seq: 6, ts: '2026-04-08T04:10:05Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Done.' } },
    { schema: auditSchemaVersion, sessionId: 'm7-nl', seq: 7, ts: '2026-04-08T04:10:06Z', type: 'review.result', data: { backend: 'codex', verdict: 'lgtm', text: 'LGTM' } },
  ];
  assert.notEqual(buildTrajectories(noopLgtmEvents)[0].signals.tier, 'gold');

  // #13: Omitted audio in restoredContents is flagged and excluded from gold/verified/onlyCompleted
  const restoredMmFile = await writeLog('restored-mm.jsonl', makeVerified('m7-rmm').map(e =>
    e.type === 'session.start'
      ? {
          ...e,
          data: {
            ...e.data,
            resumedFrom: { sessionId: 'old', turnsRestored: 1 },
            restoredContents: [
              { role: 'user', parts: [{ text: 'Voice note' }, { inlineData: { mimeType: 'audio/ogg', omitted: true, bytes: 900 } }] },
              { role: 'model', parts: [{ text: 'Got it.' }] },
            ],
          },
        }
      : e,
  ));
  assert.equal((await exportAuditFile(restoredMmFile, { format: 'trajectories', goldOnly: true })).count, 0);
  assert.equal((await exportAuditFile(restoredMmFile, { format: 'trajectories', verifiedOnly: true })).count, 0);

  // #14: loopGuard excluded from --verified-only & --only-completed; stdoutTruncated excluded from shell --only-completed
  const loopStrictFile = await writeLog('loop-strict.jsonl', [
    ...makeVerified('m7-ls').slice(0, 7),
    { schema: auditSchemaVersion, sessionId: 'm7-ls', seq: 8, ts: '2026-04-08T04:00:06Z', type: 'tool.loop_guard', turnId: 1, round: 2, callIndex: 0, data: { loopGuard: 'Repeated' } },
    { ...makeVerified('m7-ls')[7], seq: 9 },
    { ...makeVerified('m7-ls')[8], seq: 10 },
  ]);
  assert.equal((await exportAuditFile(loopStrictFile, { format: 'trajectories', verifiedOnly: true })).count, 0);
  assert.equal((await exportAuditFile(loopStrictFile, { format: 'trajectories', onlyCompleted: true })).count, 0);
  const truncShellStepFile = await writeLog('trunc-sh-step.jsonl', makeVerified('m7-tss').map(e =>
    e.type === 'tool.result' && e.data.tool === 'shell' ? { ...e, data: { ...e.data, stdoutTruncated: true } } : e,
  ));
  assert.equal((await exportAuditFile(truncShellStepFile, { format: 'shell', onlyCompleted: true })).count, 0);

  // #15 & #16: Compound setup commands, disjoint package install targets, and intervening steer between approval rounds
  const dpoGuardEvents = [
    { schema: auditSchemaVersion, sessionId: 'm7-dpo', seq: 1, ts: '2026-04-08T05:00:00Z', type: 'session.start', data: { model: 'm' } },
    { schema: auditSchemaVersion, sessionId: 'm7-dpo', seq: 2, ts: '2026-04-08T05:00:01Z', type: 'turn.start', turnId: 1, data: { parts: [{ text: 'Build and install' }] } },
    // Pair 1: cd src && npm run build -> cd src && git status (must NOT match!)
    { schema: auditSchemaVersion, sessionId: 'm7-dpo', seq: 3, ts: '2026-04-08T05:00:02Z', type: 'tool.approval', turnId: 1, round: 1, callIndex: 0, data: { tool: 'shell', callId: 'c1', command: 'cd src && npm run build', decision: 'declined' } },
    { schema: auditSchemaVersion, sessionId: 'm7-dpo', seq: 4, ts: '2026-04-08T05:00:03Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'shell', callId: 'c1', command: 'cd src && npm run build', status: 'declined' } },
    { schema: auditSchemaVersion, sessionId: 'm7-dpo', seq: 5, ts: '2026-04-08T05:00:04Z', type: 'tool.approval', turnId: 1, round: 2, callIndex: 0, data: { tool: 'shell', callId: 'c2', command: 'cd src && git status', decision: 'approved' } },
    { schema: auditSchemaVersion, sessionId: 'm7-dpo', seq: 6, ts: '2026-04-08T05:00:05Z', type: 'tool.result', turnId: 1, round: 2, callIndex: 0, data: { tool: 'shell', callId: 'c2', command: 'cd src && git status', status: 'ok', exitCode: 0 } },
    // Pair 2: npm install react -> npm install lodash (must NOT match!)
    { schema: auditSchemaVersion, sessionId: 'm7-dpo', seq: 7, ts: '2026-04-08T05:00:06Z', type: 'tool.approval', turnId: 1, round: 3, callIndex: 0, data: { tool: 'shell', callId: 'c3', command: 'npm install react', decision: 'declined' } },
    { schema: auditSchemaVersion, sessionId: 'm7-dpo', seq: 8, ts: '2026-04-08T05:00:07Z', type: 'tool.result', turnId: 1, round: 3, callIndex: 0, data: { tool: 'shell', callId: 'c3', command: 'npm install react', status: 'declined' } },
    { schema: auditSchemaVersion, sessionId: 'm7-dpo', seq: 9, ts: '2026-04-08T05:00:08Z', type: 'tool.approval', turnId: 1, round: 4, callIndex: 0, data: { tool: 'shell', callId: 'c4', command: 'npm install lodash', decision: 'approved' } },
    { schema: auditSchemaVersion, sessionId: 'm7-dpo', seq: 10, ts: '2026-04-08T05:00:09Z', type: 'tool.result', turnId: 1, round: 4, callIndex: 0, data: { tool: 'shell', callId: 'c4', command: 'npm install lodash', status: 'ok', exitCode: 0 } },
    // Pair 3: git push --force -> mid-turn steer -> git push --force-with-lease (must be steer_conditioned, dpoEligible: false, excluded by strictDpo!)
    { schema: auditSchemaVersion, sessionId: 'm7-dpo', seq: 11, ts: '2026-04-08T05:00:10Z', type: 'tool.approval', turnId: 1, round: 5, callIndex: 0, data: { tool: 'shell', callId: 'c5', command: 'git push --force origin feat', decision: 'declined' } },
    { schema: auditSchemaVersion, sessionId: 'm7-dpo', seq: 12, ts: '2026-04-08T05:00:11Z', type: 'tool.result', turnId: 1, round: 5, callIndex: 0, data: { tool: 'shell', callId: 'c5', command: 'git push --force origin feat', status: 'declined' } },
    { schema: auditSchemaVersion, sessionId: 'm7-dpo', seq: 13, ts: '2026-04-08T05:00:12Z', type: 'turn.steer', turnId: 1, round: 5, data: { notes: ['Use --force-with-lease instead'] } },
    { schema: auditSchemaVersion, sessionId: 'm7-dpo', seq: 14, ts: '2026-04-08T05:00:13Z', type: 'tool.approval', turnId: 1, round: 6, callIndex: 0, data: { tool: 'shell', callId: 'c6', command: 'git push --force-with-lease origin feat', decision: 'approved' } },
    { schema: auditSchemaVersion, sessionId: 'm7-dpo', seq: 15, ts: '2026-04-08T05:00:14Z', type: 'tool.result', turnId: 1, round: 6, callIndex: 0, data: { tool: 'shell', callId: 'c6', command: 'git push --force-with-lease origin feat', status: 'ok', exitCode: 0 } },
    { schema: auditSchemaVersion, sessionId: 'm7-dpo', seq: 16, ts: '2026-04-08T05:00:15Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Done.' } },
  ];
  const dpoAll = buildPreferencePairs(dpoGuardEvents).filter(p => p.source === 'declined_approval');
  assert.equal(dpoAll.length, 1, 'only the git push pair should match; cd+git and react+lodash must not match');
  assert.equal(dpoAll[0].conditioning, 'steer_conditioned');
  assert.equal(dpoAll[0].sameDecisionContext, false);
  assert.equal(dpoAll[0].dpoEligible, false);
  assert.equal(buildPreferencePairs(dpoGuardEvents, { strictDpo: true }).length, 0, 'strictDpo must exclude steer-conditioned approval retries');
});
