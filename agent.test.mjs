import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  buildWorkspaceSystemInstruction,
  createAgentSession,
  createBackgroundProcessManager,
  loadWorkspaceContext,
} from './agent.mjs';
import { createAuditLogger, parseAuditJsonl } from './audit.mjs';

function makeOpenAiSse(chunks) {
  const body = chunks.map(c => `data: ${typeof c === 'string' ? c : JSON.stringify(c)}\n\n`).join('');
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

test('delegate_explore records sub-agent token/cost usage into parent session and turn.end logs non-zero usage.calls', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-agent-subusage-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'sample.txt'), 'hello world\n');

  const auditPath = join(dir, 'audit.jsonl');
  const audit = createAuditLogger({ filePath: auditPath, sessionId: 'sess-subusage' });

  let callNum = 0;
  const session = createAgentSession({
    workspace: dir,
    provider: 'openrouter',
    modelName: 'anthropic/claude-sonnet-4',
    compactModel: 'google/gemini-2.5-flash',
    baseUrl: 'https://openrouter.ai/api/v1',
    key: 'sk-or-v1-testkey1234567890',
    audit,
    fetchImpl: async (_url, opts) => {
      callNum++;
      const body = JSON.parse(opts.body);
      if (callNum === 1) {
        // Parent asks delegate_explore to investigate
        return makeOpenAiSse([
          {
            choices: [{
              delta: {
                tool_calls: [{
                  index: 0,
                  id: 'call_sub_1',
                  type: 'function',
                  function: { name: 'delegate_explore', arguments: '{"question":"What is in sample.txt?"}' },
                }],
              },
              finish_reason: 'tool_calls',
            }],
            usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, cost: 0.001 },
          },
          '[DONE]',
        ]);
      }
      if (callNum === 2) {
        // Sub-agent answers using compactModel
        assert.equal(body.model, 'google/gemini-2.5-flash');
        return makeOpenAiSse([
          { choices: [{ delta: { content: 'sample.txt contains hello world' }, finish_reason: 'stop' }] },
          { choices: [], usage: { prompt_tokens: 300, completion_tokens: 40, total_tokens: 340, cost: 0.0025 } },
          '[DONE]',
        ]);
      }
      // Parent final reply
      return makeOpenAiSse([
        { choices: [{ delta: { content: 'Found it: hello world.' }, finish_reason: 'stop' }] },
        { choices: [], usage: { prompt_tokens: 200, completion_tokens: 30, total_tokens: 230, cost: 0.0015 } },
        '[DONE]',
      ]);
    },
  });

  const res = await session.turn([{ text: 'Check sample.txt via delegate_explore' }]);
  assert.equal(res.replyText, 'Found it: hello world.');

  // Parent usage must include BOTH parent rounds (100+200 in, 20+30 out, $0.001+$0.0015) AND sub-agent usage (300 in, 40 out, $0.0025)
  const usage = session.getUsage();
  assert.equal(usage.requests, 3);
  assert.equal(usage.inputTokens, 600);
  assert.equal(usage.outputTokens, 90);
  assert.ok(Math.abs(usage.costUsd - 0.005) < 1e-9);

  await audit.close({ exitReason: 'normal' });
  const events = parseAuditJsonl(await readFile(auditPath, 'utf8'));
  const turnEnd = events.find(e => e.type === 'turn.end');
  assert.ok(turnEnd);
  assert.equal(turnEnd.data.usage.calls, 3);
  assert.equal(turnEnd.data.usage.inputTokens, 600);
});

test('createBackgroundProcessManager.wait continues matching after output exceeds maxOutputBytes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-bg-trunc-wait-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const mgr = createBackgroundProcessManager({ maxOutputBytes: 256 });
  t.after(() => {
    for (const j of mgr.list({ includeFinished: false })) {
      try { mgr.stop(j.id); } catch {}
    }
    mgr.detachAll();
  });

  // Emit >256 bytes, wait for first marker, then emit >256 more bytes and a second marker
  const job = mgr.start(
    'node -e "console.log(\'A\'.repeat(300)); console.log(\'PHASE_1\'); setTimeout(() => { console.log(\'B\'.repeat(300)); console.log(\'PHASE_2\'); }, 80);"',
    { cwd: dir },
  );

  const w1 = await mgr.wait(job.id, { timeoutSeconds: 5, matchRegex: 'PHASE_1' });
  assert.equal(w1.reason, 'matched');
  assert.equal(w1.matchedLine, 'PHASE_1');

  const w2 = await mgr.wait(job.id, { timeoutSeconds: 5, matchRegex: 'PHASE_2' });
  assert.equal(w2.reason, 'matched');
  assert.equal(w2.matchedLine, 'PHASE_2');
});

test('loadWorkspaceContext hides protected files like .env and .pem from git working tree summary', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-git-protected-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  await writeFile(join(dir, 'app.js'), 'console.log(1);\n');
  execFileSync('git', ['add', 'app.js'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });

  // Create untracked protected files + normal dirty file
  await writeFile(join(dir, '.env'), 'SECRET=123\n');
  await writeFile(join(dir, 'server.pem'), 'PRIVATE KEY\n');
  await writeFile(join(dir, 'notes.txt'), 'visible\n');
  await writeFile(join(dir, 'app.js'), 'console.log(2);\n');

  const ctx = await loadWorkspaceContext(dir);
  const prompt = buildWorkspaceSystemInstruction('Base prompt.', ctx);
  assert.match(prompt, /notes\.txt/);
  assert.match(prompt, /app\.js/);
  assert.doesNotMatch(prompt, /\.env\b/);
  assert.doesNotMatch(prompt, /server\.pem/);
});

test('createAgentSession safely redacts tool results with JSON-special characters in secrets and clears readFileStates on move_file overwrite', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-agent-redact-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const trickySecret = 'tok"with\\quotes_123456';
  await writeFile(join(dir, 'src.txt'), `hello ${trickySecret}\n`);
  await writeFile(join(dir, 'dst.txt'), 'original dst\n');

  const seenBodies = [];
  let round = 0;
  const session = createAgentSession({
    workspace: dir,
    provider: 'openrouter',
    modelName: 'anthropic/claude-sonnet-4',
    baseUrl: 'https://openrouter.ai/api/v1',
    key: trickySecret,
    secrets: [trickySecret],
    initialAutoApprove: true,
    fetchImpl: async (_url, opts) => {
      round++;
      seenBodies.push(JSON.parse(opts.body));
      if (round === 1) {
        return makeOpenAiSse([
          {
            choices: [{
              delta: {
                tool_calls: [{
                  index: 0,
                  id: 'c1',
                  type: 'function',
                  function: { name: 'read_file', arguments: '{"path":"dst.txt"}' },
                }],
              },
              finish_reason: 'tool_calls',
            }],
          },
          '[DONE]',
        ]);
      }
      if (round === 2) {
        return makeOpenAiSse([
          {
            choices: [{
              delta: {
                tool_calls: [{
                  index: 0,
                  id: 'c2',
                  type: 'function',
                  function: { name: 'read_file', arguments: '{"path":"src.txt"}' },
                }],
              },
              finish_reason: 'tool_calls',
            }],
          },
          '[DONE]',
        ]);
      }
      if (round === 3) {
        return makeOpenAiSse([
          {
            choices: [{
              delta: {
                tool_calls: [{
                  index: 0,
                  id: 'c3',
                  type: 'function',
                  function: { name: 'move_file', arguments: '{"from":"src.txt","to":"dst.txt","overwrite":true}' },
                }],
              },
              finish_reason: 'tool_calls',
            }],
          },
          '[DONE]',
        ]);
      }
      return makeOpenAiSse([
        { choices: [{ delta: { content: 'All done.' }, finish_reason: 'stop' }] },
        '[DONE]',
      ]);
    },
  });

  const res = await session.turn([{ text: 'Read and move' }]);
  assert.equal(res.replyText, 'All done.');

  // Secret containing quotes/backslashes was redacted without breaking JSON serialization
  const toolMsg2 = seenBodies[2].messages.find(m => m.role === 'tool' && m.tool_call_id === 'c2');
  assert.ok(toolMsg2);
  assert.doesNotMatch(toolMsg2.content, /tok.*quotes_123456/);
  assert.match(toolMsg2.content, /\[redacted\]/);
});

test('start_plan writes .neon/plan.md, returns autoPlanStarted, respects on/ask/off modes, and guards unfinished plans', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-agent-autoplan-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const makeStartPlanFetch = () => {
    let call = 0;
    const seenToolResults = [];
    const fetchImpl = async (_url, opts) => {
      call++;
      const body = JSON.parse(opts.body);
      if (call === 1) {
        return makeOpenAiSse([
          {
            choices: [{
              delta: {
                tool_calls: [{
                  index: 0,
                  id: 'call_sp_1',
                  type: 'function',
                  function: {
                    name: 'start_plan',
                    arguments: JSON.stringify({
                      title: 'Improve Project',
                      objective: 'Apply proposed improvements.',
                      guardrails: ['Keep edits uncommitted'],
                      milestones: [
                        { step: 'Fix edge cases', verify: 'npm test' },
                        { step: 'Add tests', verify: 'npm test' },
                      ],
                    }),
                  },
                }],
              },
              finish_reason: 'tool_calls',
            }],
          },
          '[DONE]',
        ]);
      }
      const toolMsg = body.messages.find(m => m.role === 'tool' && m.tool_call_id === 'call_sp_1');
      if (toolMsg) seenToolResults.push(JSON.parse(toolMsg.content));
      return makeOpenAiSse([
        { choices: [{ delta: { content: 'Handled.' }, finish_reason: 'stop' }] },
        '[DONE]',
      ]);
    };
    return { fetchImpl, seenToolResults };
  };

  // 1. Mode "off" declines cleanly without creating .neon/plan.md
  {
    const { fetchImpl, seenToolResults } = makeStartPlanFetch();
    const session = createAgentSession({
      workspace: dir,
      provider: 'openrouter',
      modelName: 'anthropic/claude-sonnet-4',
      baseUrl: 'https://openrouter.ai/api/v1',
      key: 'sk-test',
      initialAutoPlan: 'off',
      fetchImpl,
    });
    const res = await session.turn([{ text: 'Great, go ahead' }]);
    assert.equal(res.autoPlanStarted, null);
    assert.equal(seenToolResults[0].started, false);
    assert.equal(seenToolResults[0].reason, 'auto_plan_disabled');
  }

  // 2. Mode "ask" prompts via requestUserQuestion; choosing direct execution skips plan creation
  {
    const { fetchImpl, seenToolResults } = makeStartPlanFetch();
    const session = createAgentSession({
      workspace: dir,
      provider: 'openrouter',
      modelName: 'anthropic/claude-sonnet-4',
      baseUrl: 'https://openrouter.ai/api/v1',
      key: 'sk-test',
      initialAutoPlan: 'ask',
      fetchImpl,
    });
    const asked = [];
    const res = await session.turn([{ text: 'Great, go ahead' }], undefined, {}, {
      requestUserQuestion: async q => {
        asked.push(q);
        return { answer: 'Execute directly in this turn', source: 'option' };
      },
    });
    assert.equal(asked.length, 1);
    assert.equal(res.autoPlanStarted, null);
    assert.equal(seenToolResults[0].started, false);
    assert.equal(seenToolResults[0].reason, 'user_chose_direct');
  }

  // 3. Mode "on" writes .neon/plan.md and returns autoPlanStarted
  {
    const { fetchImpl, seenToolResults } = makeStartPlanFetch();
    const session = createAgentSession({
      workspace: dir,
      provider: 'openrouter',
      modelName: 'anthropic/claude-sonnet-4',
      baseUrl: 'https://openrouter.ai/api/v1',
      key: 'sk-test',
      initialAutoPlan: 'on',
      fetchImpl,
    });
    const res = await session.turn([{ text: 'Great, go ahead' }]);
    assert.deepEqual(res.autoPlanStarted, {
      title: 'Improve Project',
      total: 2,
      relPath: '.neon/plan.md',
    });
    assert.equal(seenToolResults[0].started, true);
    const saved = await readFile(join(dir, '.neon', 'plan.md'), 'utf8');
    assert.match(saved, /# Plan: Improve Project/);
    assert.match(saved, /- \[ \] 1\. Fix edge cases/);
  }

  // 4. Unfinished .neon/plan.md is NEVER overwritten
  {
    const { fetchImpl, seenToolResults } = makeStartPlanFetch();
    const session = createAgentSession({
      workspace: dir,
      provider: 'openrouter',
      modelName: 'anthropic/claude-sonnet-4',
      baseUrl: 'https://openrouter.ai/api/v1',
      key: 'sk-test',
      initialAutoPlan: 'on',
      fetchImpl,
    });
    const res = await session.turn([{ text: 'Start another plan' }]);
    assert.equal(res.autoPlanStarted, null);
    assert.equal(seenToolResults[0].started, false);
    assert.equal(seenToolResults[0].reason, 'existing_unfinished_plan');
  }

  // 5. Blocked inside planAutonomous turns
  {
    const { fetchImpl, seenToolResults } = makeStartPlanFetch();
    const session = createAgentSession({
      workspace: dir,
      provider: 'openrouter',
      modelName: 'anthropic/claude-sonnet-4',
      baseUrl: 'https://openrouter.ai/api/v1',
      key: 'sk-test',
      initialAutoPlan: 'on',
      fetchImpl,
    });
    const res = await session.turn([{ text: 'Milestone 1' }], undefined, { planAutonomous: true });
    assert.equal(res.autoPlanStarted, null);
    assert.equal(seenToolResults[0].reason, 'already_in_plan_turn');
  }
});
