import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { link, mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { buildShellEnv, buildWorkspaceSystemInstruction, createAgentSession, executeShellCommand, loadWorkspaceContext } from './agent.mjs';
import {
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
    parseOfflineWaitMs,
  } = await import('./agent.mjs');

  // 1. Helpers & error classification (including Node 22 AggregateError + TimeoutError)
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
  assert.equal(isNetworkDisconnectError(timeoutErr), true);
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

  // Shell steps: includes steer in userGoal, and background launch with status 'ok' has succeeded: true
  const shellSteps = buildShellSteps(multiEvents);
  const bgStep = shellSteps.find(s => s.command === 'node server.js');
  assert.ok(bgStep);
  assert.equal(bgStep.background, true);
  assert.equal(bgStep.succeeded, true);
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
    { schema: auditSchemaVersion, sessionId: 're', ts: '2026-04-02T00:00:04Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'edit_file', path: 'a.js', status: 'ok' } },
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
    { schema: auditSchemaVersion, sessionId: 'hr', ts: '2026-04-02T00:00:02Z', type: 'tool.result', turnId: 1, round: 1, callIndex: 0, data: { tool: 'edit_file', path: 'a.js', status: 'ok' } },
    { schema: auditSchemaVersion, sessionId: 'hr', ts: '2026-04-02T00:00:03Z', type: 'review.request', data: { reviewId: 1 } },
    { schema: auditSchemaVersion, sessionId: 'hr', ts: '2026-04-02T00:00:04Z', type: 'review.result', data: { reviewId: 1, verdict: 'lgtm', turnIds: [1] } },
    { schema: auditSchemaVersion, sessionId: 'hr', ts: '2026-04-02T00:00:05Z', type: 'turn.end', turnId: 1, data: { status: 'completed', finalReply: 'Done 1' } },
    { schema: auditSchemaVersion, sessionId: 'hr', ts: '2026-04-02T00:00:06Z', type: 'turn.start', turnId: 2, data: { parts: [{ text: 'Edit 2' }] } },
    { schema: auditSchemaVersion, sessionId: 'hr', ts: '2026-04-02T00:00:07Z', type: 'tool.result', turnId: 2, round: 1, callIndex: 0, data: { tool: 'edit_file', path: 'b.js', status: 'ok' } },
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
    { schema: auditSchemaVersion, sessionId, ts: '2026-04-02T00:00:04Z', type: 'turn.steer', turnId: 1, round: 1, data: { notes: ['Also run tests'] } },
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
