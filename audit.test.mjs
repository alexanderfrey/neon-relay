import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import {
  auditSchemaVersion,
  buildShellSteps,
  buildTrajectories,
  captureEnvironment,
  createAuditLogger,
  defaultExportPath,
  exportAuditFile,
  parseAuditJsonl,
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
  assert.ok(large.text.startsWith('A'.repeat(80)));
  assert.ok(large.text.endsWith('B'.repeat(80)));
  assert.match(large.text, /audit truncated; total 1000 bytes/);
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
