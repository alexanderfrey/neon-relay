import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  buildWorkspaceSystemInstruction,
  CancelledError,
  createAgentSession,
  createBackgroundProcessManager,
  defaultRequestTimeoutMs,
  defaultStreamIdleTimeoutMs,
  isNetworkDisconnectError,
  isTimeoutError,
  loadWorkspaceContext,
  parseTimeoutMs,
} from './agent.mjs';
import { buildShellSteps, buildTrajectories, createAuditLogger, loadAuditSessionContext, parseAuditJsonl } from './audit.mjs';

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

test('createAgentSession attaches multimodal inlineData from read_file without leaking base64 into tool JSON or audit', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-agent-media-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const png = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
  png.writeUInt32BE(13, 8);
  png.write('IHDR', 12, 'ascii');
  png.writeUInt32BE(800, 16);
  png.writeUInt32BE(600, 20);
  await writeFile(join(dir, 'loss.png'), png);

  const seenBodies = [];
  let reqIdx = 0;
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    seenBodies.push(body);
    reqIdx++;
    if (reqIdx === 1) {
      return makeOpenAiSse([
        {
          choices: [{
            delta: {
              tool_calls: [{ index: 0, id: 'call_img', function: { name: 'read_file', arguments: '{"path":"loss.png"}' } }],
            },
            finish_reason: 'tool_calls',
          }],
        },
        { usage: { prompt_tokens: 100, completion_tokens: 15 } },
        '[DONE]',
      ]);
    }
    return makeOpenAiSse([
      { choices: [{ delta: { content: 'The 800x600 plot looks smooth.' }, finish_reason: 'stop' }] },
      { usage: { prompt_tokens: 1100, completion_tokens: 12 } },
      '[DONE]',
    ]);
  };

  const audited = [];
  const toolEvents = [];
  const session = createAgentSession({
    workspace: dir,
    provider: 'openrouter',
    modelName: 'anthropic/claude-sonnet-4',
    baseUrl: 'https://openrouter.ai/api/v1',
    key: 'sk-test',
    audit: { record: (type, data) => audited.push({ type, data }) },
    fetchImpl,
  });

  const res = await session.turn([{ text: 'Inspect loss.png' }], undefined, {}, {
    onToolEvent: ev => toolEvents.push(ev),
  });
  assert.match(res.replyText, /800x600/);
  assert.equal(seenBodies.length, 2);

  // Second request has role:'tool' with metadata JSON (no base64) followed by role:'user' with image_url
  const msgs = seenBodies[1].messages;
  const toolMsg = msgs.find(m => m.role === 'tool' && m.tool_call_id === 'call_img');
  assert.ok(toolMsg);
  const toolJson = JSON.parse(toolMsg.content);
  assert.equal(toolJson.media, true);
  assert.equal(toolJson.mimeType, 'image/png');
  assert.equal(toolJson.width, 800);
  assert.equal(toolJson.height, 600);
  assert.equal('inlineData' in toolJson, false);

  const followUser = msgs[msgs.indexOf(toolMsg) + 1];
  assert.equal(followUser.role, 'user');
  assert.ok(Array.isArray(followUser.content));
  assert.equal(followUser.content[0].type, 'text');
  assert.match(followUser.content[0].text, /loss\.png.*image\/png.*800x600/);
  assert.equal(followUser.content[1].type, 'image_url');
  assert.equal(followUser.content[1].image_url.url, `data:image/png;base64,${png.toString('base64')}`);

  // Audit tool.result never contains raw base64
  const auditedTool = audited.find(e => e.type === 'tool.result' && e.data?.tool === 'read_file');
  assert.ok(auditedTool);
  assert.equal(auditedTool.data.media, true);
  assert.equal(JSON.stringify(auditedTool).includes(png.toString('base64')), false);

  // onToolEvent reports media + dimensions
  const doneEv = toolEvents.find(e => e.phase === 'done' && e.tool === 'read_file');
  assert.equal(doneEv.media, true);
  assert.equal(doneEv.width, 800);
  assert.equal(doneEv.height, 600);
});

test('createAgentSession supports web_fetch and extraDirs (--add-dir) read-only access in parallel', async t => {
  const ws = await mkdtemp(join(tmpdir(), 'neon-agent-ws-'));
  const ext = await mkdtemp(join(tmpdir(), 'neon-agent-ext-'));
  t.after(() => Promise.all([
    rm(ws, { recursive: true, force: true }),
    rm(ext, { recursive: true, force: true }),
  ]));

  const extFile = join(ext, 'metrics.txt');
  await writeFile(extFile, 'val_loss=1.18\n');

  const wsCtx = await loadWorkspaceContext(ws, { extraDirs: [ext] });
  assert.equal(wsCtx.extraDirs.length, 1);
  const sysInstr = buildWorkspaceSystemInstruction('Base', wsCtx);
  assert.match(sysInstr, /Additional read-only directories/);

  let llmCall = 0;
  let capturedToolResults = [];
  const fetchImpl = async (url, init) => {
    if (url === 'https://docs.example.org/spec') {
      return new Response('<html><head><title>Spec</title></head><body><h1>API v2</h1><p>Use batch_size=32.</p></body></html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    }
    const body = JSON.parse(init.body);
    llmCall++;
    if (llmCall === 1) {
      return makeOpenAiSse([
        {
          choices: [{
            delta: {
              tool_calls: [
                { index: 0, id: 'c_ext', function: { name: 'read_file', arguments: JSON.stringify({ path: extFile }) } },
                { index: 1, id: 'c_web', function: { name: 'web_fetch', arguments: JSON.stringify({ url: 'https://docs.example.org/spec' }) } },
              ],
            },
            finish_reason: 'tool_calls',
          }],
        },
        '[DONE]',
      ]);
    }
    capturedToolResults = body.messages.filter(m => m.role === 'tool').map(m => ({ id: m.tool_call_id, data: JSON.parse(m.content) }));
    return makeOpenAiSse([
      { choices: [{ delta: { content: 'Read external metrics and fetched API v2 spec.' }, finish_reason: 'stop' }] },
      '[DONE]',
    ]);
  };

  const session = createAgentSession({
    workspace: ws,
    extraDirs: wsCtx.extraDirs,
    systemInstruction: sysInstr,
    provider: 'openrouter',
    modelName: 'anthropic/claude-sonnet-4',
    baseUrl: 'https://openrouter.ai/api/v1',
    key: 'sk-test',
    fetchImpl,
  });
  assert.deepEqual(session.getExtraDirs(), wsCtx.extraDirs);

  const res = await session.turn([{ text: 'Check metrics and docs' }]);
  assert.match(res.replyText, /API v2/);
  const extTool = capturedToolResults.find(r => r.id === 'c_ext');
  const webTool = capturedToolResults.find(r => r.id === 'c_web');
  assert.match(extTool.data.text, /val_loss=1\.18/);
  assert.equal(webTool.data.status, 200);
  assert.equal(webTool.data.title, 'Spec');
  assert.match(webTool.data.content, /# API v2/);
  assert.match(webTool.data.content, /batch_size=32/);
});

test('parseTrainingMetricsLine, createTrainingMetricsTracker, and createBackgroundProcessManager auto-detect training runs', async t => {
  const { parseTrainingMetricsLine, createTrainingMetricsTracker, createBackgroundProcessManager } = await import('./agent.mjs');

  // 1. Common ML log formats
  const pt = parseTrainingMetricsLine('Step 420/1000 | loss=1.4231 | val_loss=1.5820 | lr=1.20e-04 | 4820 tok/s');
  assert.equal(pt.metrics.loss.value, 1.4231);
  assert.equal(pt.metrics.val_loss.value, 1.582);
  assert.deepEqual(pt.progress, { kind: 'step', current: 420, total: 1000, percent: 42 });
  assert.equal(pt.lr, '1.2e-4');
  assert.equal(pt.rate, '4.8k tok/s');

  const hf = parseTrainingMetricsLine("{'loss': 1.125, 'learning_rate': 2.5e-05, 'epoch': 1.5}");
  assert.equal(hf.metrics.loss.value, 1.125);
  assert.equal(hf.lr, '2.5e-5');
  assert.deepEqual(hf.progress, { kind: 'epoch', current: 1.5, total: null, percent: null });

  const jsonl = parseTrainingMetricsLine('{"step": 500, "train/loss": 0.91, "val/loss": 1.04, "val/acc": 0.873}');
  assert.equal(jsonl.metrics.loss.value, 0.91);
  assert.equal(jsonl.metrics.val_loss.value, 1.04);
  assert.equal(jsonl.metrics.val_acc.value, 0.873);

  const tqdm = parseTrainingMetricsLine(' 60%|██████    | 300/500 [01:10<00:46, 4.28it/s, loss=0.412]');
  assert.equal(tqdm.metrics.loss.value, 0.412);
  assert.deepEqual(tqdm.progress, { kind: 'step', current: 300, total: 500, percent: 60 });
  assert.equal(tqdm.rate, '4.3 it/s');

  const spaced = parseTrainingMetricsLine('iter 500: loss 2.1340, val_loss 2.2100');
  assert.equal(spaced.metrics.loss.value, 2.134);
  assert.equal(spaced.metrics.val_loss.value, 2.21);

  const diverged = parseTrainingMetricsLine('step 501: loss=nan');
  assert.equal(diverged.metrics.loss.diverged, true);

  // 2. Non-training noise is ignored (including network packet loss%)
  assert.equal(parseTrainingMetricsLine('3 packets transmitted, 3 received, 0% packet loss'), null);
  assert.equal(parseTrainingMetricsLine('packet loss: 0%'), null);
  assert.equal(parseTrainingMetricsLine('GET /health 200 1.2ms'), null);
  assert.equal(parseTrainingMetricsLine('12 passed in 0.45s'), null);

  // 3. Tracker requires >= 2 metric points before activating (no single-line false positives)
  const tracker = createTrainingMetricsTracker();
  tracker.feed('step 1/10 loss=2.50\n');
  assert.equal(tracker.isActive(), false);
  assert.equal(tracker.snapshot(), null);
  tracker.feed('step 2/10 loss=2.10 val_loss=2.25 lr=3e-4\n');
  tracker.feed('step 3/10 loss=1.75 val_loss=1.90\n');
  assert.equal(tracker.isActive(), true);
  const snap = tracker.snapshot();
  assert.equal(snap.primary.key, 'loss');
  assert.equal(snap.primary.current, 1.75);
  assert.equal(snap.primary.min, 1.75);
  assert.deepEqual(snap.primary.values, [2.5, 2.1, 1.75]);
  assert.equal(snap.secondary.key, 'val_loss');
  assert.equal(snap.secondary.current, 1.9);
  assert.equal(snap.progress.percent, 30);
  assert.equal(snap.lr, '3e-4');

  // 4. Live background process automatically triggers onChange & attaches job.training
  let changes = 0;
  const mgr = createBackgroundProcessManager({ onChange: () => { changes++; } });
  t.after(() => mgr.detachAll());
  const started = mgr.start(
    `node -e "for (let i = 1; i <= 4; i++) console.log('step ' + i + '/10 loss=' + (3 - i * 0.4).toFixed(2) + ' val_loss=' + (3.2 - i * 0.35).toFixed(2))"`,
    process.cwd(),
  );
  await mgr.wait(started.id, { timeoutSeconds: 5 });
  const listed = mgr.list({ includeFinished: true });
  const job = listed.find(j => j.id === started.id);
  assert.ok(changes >= 2, 'expected onChange to fire on job start and training activation');
  assert.equal(job.training?.active, true);
  assert.equal(job.training.primary.label, 'loss');
  assert.equal(job.training.primary.current, 1.4);
  assert.equal(job.training.secondary.label, 'val');
  assert.equal(job.training.progress.current, 4);
  assert.equal(job.training.progress.total, 10);
});

test('createAgentSession tracks pending steers via getPendingSteers and notifies onStateChange', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-steer-state-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const snapshots = [];
  let session;
  session = createAgentSession({
    workspace: dir,
    key: 'test-key',
    onStateChange: () => snapshots.push(session.getPendingSteers()),
  });

  assert.deepEqual(session.getPendingSteers(), []);
  assert.equal(session.steer('First steer'), 1);
  assert.equal(session.steer('Second steer'), 2);
  assert.deepEqual(session.getPendingSteers(), ['First steer', 'Second steer']);
  assert.equal(session.clearSteer(), 2);
  assert.deepEqual(session.getPendingSteers(), []);
  assert.deepEqual(snapshots, [
    ['First steer'],
    ['First steer', 'Second steer'],
    [],
  ]);
});

test('loadWorkspaceContext blocks AGENTS.md symlinks escaping workspace or targeting protected files', async t => {
  const outer = await mkdtemp(join(tmpdir(), 'neon-agents-sym-'));
  t.after(() => rm(outer, { recursive: true, force: true }));

  const outsideSecret = join(outer, 'secret-outside.txt');
  await writeFile(outsideSecret, 'OUTSIDE_AGENTS_SECRET_999\n', 'utf8');

  const ws = join(outer, 'ws');
  await execFileSync('mkdir', ['-p', ws]);
  await writeFile(join(ws, '.env'), 'DB_PASSWORD=PROTECTED_ENV_SECRET_888\n', 'utf8');
  await symlink(outsideSecret, join(ws, 'AGENTS.md'));
  await symlink(join(ws, '.env'), join(ws, 'CLAUDE.md'));

  const ctx = await loadWorkspaceContext(ws);
  assert.equal(ctx.instructionFiles.length, 0);
  assert.ok(!ctx.instructionsText.includes('OUTSIDE_AGENTS_SECRET_999'));
  assert.ok(!ctx.instructionsText.includes('PROTECTED_ENV_SECRET_888'));
});

test('undoLastTurn safely restores moved binary files via inverse rename and refuses irreversible binary deletes without mutating disk', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-undo-bin-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const binData = Buffer.from([0x00, 0x01, 0xfe]);
  const srcPath = join(dir, 'asset.bin');
  const dstPath = join(dir, 'moved.bin');
  await writeFile(srcPath, binData);

  let step = 0;
  const fetchImpl = async () => {
    step++;
    if (step === 1) {
      return makeOpenAiSse([
        { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_mv', function: { name: 'move_file', arguments: JSON.stringify({ from: 'asset.bin', to: 'moved.bin' }) } }] } }] },
        { choices: [{ finish_reason: 'tool_calls' }] },
      ]);
    }
    if (step === 2) {
      return makeOpenAiSse([
        { choices: [{ delta: { content: 'Moved asset.bin to moved.bin.' } }] },
        { choices: [{ finish_reason: 'stop' }] },
      ]);
    }
    if (step === 3) {
      return makeOpenAiSse([
        { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_del', function: { name: 'delete_file', arguments: JSON.stringify({ path: 'asset.bin' }) } }] } }] },
        { choices: [{ finish_reason: 'tool_calls' }] },
      ]);
    }
    return makeOpenAiSse([
      { choices: [{ delta: { content: 'Deleted asset.bin.' } }] },
      { choices: [{ finish_reason: 'stop' }] },
    ]);
  };

  const session = createAgentSession({
    workspace: dir,
    provider: 'openrouter',
    modelName: 'test-model',
    baseUrl: 'https://openrouter.ai/api/v1',
    key: 'sk-test',
    autoApprove: true,
    fetchImpl,
  });

  // 1. Move 3-byte binary file -> undo must restore asset.bin intact (not delete moved.bin and lose data!)
  await session.turn([{ text: 'Move asset.bin to moved.bin' }]);
  assert.equal(await stat(srcPath).catch(() => null), null);
  assert.deepEqual(await readFile(dstPath), binData);

  const undoneMove = await session.undoLastTurn();
  assert.equal(undoneMove.undone, true);
  assert.deepEqual(await readFile(srcPath), binData);
  assert.equal(await stat(dstPath).catch(() => null), null);

  // 2. Delete binary file -> undo must decline as irreversible rather than claiming success
  await session.turn([{ text: 'Delete asset.bin' }]);
  assert.equal(await stat(srcPath).catch(() => null), null);

  const undoneDelete = await session.undoLastTurn();
  assert.equal(undoneDelete.undone, false);
  assert.equal(undoneDelete.reason, 'irreversible');
  assert.match(undoneDelete.error, /binary/i);
});

test('turn.start redacts opaque secrets from truncated turn labels before saving to audit', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-label-redact-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const opaqueKey = 'MY_OPAQUE_RUNTIME_KEY_9876543210';
  const prompt = 'A'.repeat(95) + ' ' + opaqueKey;
  const audited = [];

  const session = createAgentSession({
    workspace: dir,
    provider: 'openrouter',
    modelName: 'test-model',
    baseUrl: 'https://openrouter.ai/api/v1',
    key: opaqueKey,
    redact: s => String(s).replaceAll(opaqueKey, '[redacted]'),
    audit: { record: (type, data) => audited.push({ type, data }) },
    fetchImpl: async () => makeOpenAiSse([
      { choices: [{ delta: { content: 'Done.' } }] },
      { choices: [{ finish_reason: 'stop' }] },
    ]),
  });

  // Simulate caller passing a label that was truncated mid-key BEFORE redaction
  const preTruncatedLabel = prompt.slice(0, 120) + '…';
  await session.turn([{ text: prompt }], undefined, { inputSource: 'cli', label: preTruncatedLabel });

  const turnStart = audited.find(e => e.type === 'turn.start');
  assert.ok(turnStart);
  assert.ok(!String(turnStart.data.label || '').includes('MY_OPAQUE_RUNTIME_KEY'), `label leaked secret prefix: ${turnStart.data.label}`);
});

test('agent audits skipped tool results on steering, unapplied steers on cancel, null unknown cost, and accurate net patches for >256KiB and A->B->A edits', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-m3-capture-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  await writeFile(join(dir, 'reverted.txt'), 'original\n', 'utf8');
  await writeFile(join(dir, 'big.txt'), 'small\n', 'utf8');
  const audited = [];
  let callNum = 0;

  const session = createAgentSession({
    workspace: dir,
    provider: 'openrouter',
    modelName: 'unpriced-custom-model',
    baseUrl: 'https://openrouter.ai/api/v1',
    key: 'sk-test',
    autoApprove: true,
    audit: { enabled: true, record: (type, data, meta) => audited.push({ type, data, ...(meta || {}) }) },
    fetchImpl: async () => {
      callNum++;
      // Turn 1 Round 1: read_file (batch 0) then write_file (batch 1); steer during read skips write!
      if (callNum === 1) {
        return makeOpenAiSse([
          {
            choices: [{
              delta: {
                tool_calls: [
                  { index: 0, id: 'c_r1', function: { name: 'read_file', arguments: JSON.stringify({ path: 'reverted.txt' }) } },
                  { index: 1, id: 'c_w2', function: { name: 'write_file', arguments: JSON.stringify({ path: 'skipped.txt', content: 'should-not-write\n' }) } },
                ],
              },
              finish_reason: 'tool_calls',
            }],
          },
          '[DONE]',
        ]);
      }
      // Turn 1 Round 2: modify reverted.txt (A->B) then revert back to A (B->A) and grow big.txt past 256KiB
      if (callNum === 2) {
        return makeOpenAiSse([
          {
            choices: [{
              delta: {
                tool_calls: [
                  { index: 0, id: 'c_mod', function: { name: 'write_file', arguments: JSON.stringify({ path: 'reverted.txt', content: 'intermediate\n' }) } },
                  { index: 1, id: 'c_rev', function: { name: 'write_file', arguments: JSON.stringify({ path: 'reverted.txt', content: 'original\n' }) } },
                  { index: 2, id: 'c_big', function: { name: 'write_file', arguments: JSON.stringify({ path: 'big.txt', content: 'X'.repeat(270 * 1024) }) } },
                ],
              },
              finish_reason: 'tool_calls',
            }],
          },
          '[DONE]',
        ]);
      }
      if (callNum === 3) {
        return makeOpenAiSse([
          { choices: [{ delta: { content: 'All edits handled.' }, finish_reason: 'stop' }] },
          '[DONE]',
        ]);
      }
      // Turn 2: fails immediately so pending steer is captured as unapplied
      return new Response(JSON.stringify({ error: { message: 'boom' } }), { status: 400 });
    },
  });

  await session.turn([{ text: 'Edit files' }], undefined, {}, {
    onToolEvent(ev) {
      if (ev.tool === 'read_file' && ev.phase === 'done' && ev.path === 'reverted.txt' && callNum === 1) {
        session.steer('Skip skipped.txt and revert reverted.txt instead');
      }
    },
  });

  // Skipped tool call must be audited with status: 'skipped' and matching callId
  const skippedResult = audited.find(e => e.type === 'tool.result' && e.data?.callId === 'c_w2');
  assert.ok(skippedResult, 'expected tool.result for steer-skipped tool call');
  assert.equal(skippedResult.data.status, 'skipped');
  assert.equal(skippedResult.callIndex, 1);

  // Net patch: big.txt (>256KiB) must be modified with afterTooLarge: true (NOT deleted!), and A->B->A reverted.txt must NOT appear with stale intermediate diff
  const netPatch = audited.find(e => e.type === 'turn.patch');
  assert.ok(netPatch);
  const bigEntry = netPatch.data.files.find(f => f.path === 'big.txt');
  assert.ok(bigEntry);
  assert.equal(bigEntry.change, 'modified');
  assert.equal(bigEntry.afterTooLarge, true);
  assert.equal(netPatch.data.files.find(f => f.path === 'reverted.txt'), undefined, 'A->B->A file must not fall back to intermediate diff');

  // Unknown model cost must remain null (not coerced to 0)
  const turnEnd1 = audited.find(e => e.type === 'turn.end' && e.turnId === 1);
  assert.equal(turnEnd1.data.usage.costUsd, null);

  // Turn 2: unapplied steer preserved on turn failure
  session.steer('Unapplied guidance before error');
  await assert.rejects(() => session.turn([{ text: 'Fail turn' }]));
  const unappliedEv = audited.find(e => e.type === 'turn.steer.unapplied');
  assert.ok(unappliedEv);
  assert.deepEqual(unappliedEv.data.notes, ['Unapplied guidance before error']);
  const turnEnd2 = audited.find(e => e.type === 'turn.end' && e.turnId === 2);
  assert.deepEqual(turnEnd2.data.unappliedSteers, ['Unapplied guidance before error']);
});

test('delegate_explore captures child tool declarations, synthesized call IDs, error traces, and max_rounds status', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-m3-subagent-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'info.txt'), 'hello subagent\n', 'utf8');

  const audited = [];
  let reqCount = 0;
  const session = createAgentSession({
    workspace: dir,
    provider: 'openrouter',
    modelName: 'test-model',
    baseUrl: 'https://openrouter.ai/api/v1',
    key: 'sk-test',
    autoApprove: true,
    audit: { enabled: true, record: (type, data, meta) => audited.push({ type, data, ...(meta || {}) }) },
    fetchImpl: async () => {
      reqCount++;
      // Parent calls delegate_explore with maxRounds: 1
      if (reqCount === 1) {
        return makeOpenAiSse([
          { choices: [{ delta: { tool_calls: [{ index: 0, id: 'p_sub', function: { name: 'delegate_explore', arguments: JSON.stringify({ question: 'Check info.txt', maxRounds: 1 }) } }] }, finish_reason: 'tool_calls' }] },
          '[DONE]',
        ]);
      }
      // Sub-agent returns a tool call WITHOUT an id on round 1 -> hits maxRounds=1 with pending call!
      if (reqCount === 2) {
        return makeOpenAiSse([
          { choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'read_file', arguments: JSON.stringify({ path: 'info.txt' }) } }] }, finish_reason: 'tool_calls' }] },
          '[DONE]',
        ]);
      }
      // Parent final answer
      return makeOpenAiSse([
        { choices: [{ delta: { content: 'Sub-agent hit round cap.' }, finish_reason: 'stop' }] },
        '[DONE]',
      ]);
    },
  });

  await session.turn([{ text: 'Explore workspace' }]);
  const trace = audited.find(e => e.type === 'subagent.trace');
  assert.ok(trace, 'expected subagent.trace to be recorded');
  assert.equal(trace.data.status, 'max_rounds');
  assert.equal(trace.data.pendingCallsCount, 1);
  assert.ok(Array.isArray(trace.data.tools) && trace.data.tools.some(d => d.name === 'read_file'), 'expected child tool declarations');
  const assistantMsg = trace.data.messages.find(m => m.role === 'assistant');
  assert.ok(assistantMsg?.tool_calls?.[0]?.id, 'expected synthesized non-null tool_call id');
});

test('undoLastTurn ignores failed mutations, detects post-turn edits, and net-patch blocks symlink escapes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-agent-m5-undo-'));
  const outsideDir = await mkdtemp(join(tmpdir(), 'neon-agent-m5-out-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
    await rm(outsideDir, { recursive: true, force: true });
  });

  await writeFile(join(dir, 'src.txt'), 'original source\n', 'utf8');
  await writeFile(join(dir, 'dst.txt'), 'existing dest\n', 'utf8');
  await writeFile(join(outsideDir, 'secret.txt'), 'TOP_SECRET_EXTERNAL_DATA\n', 'utf8');
  await writeFile(join(dir, '.env'), 'API_KEY=super_secret_env_value\n', 'utf8');

  const audited = [];
  let reqCount = 0;
  const session = createAgentSession({
    workspace: dir,
    provider: 'openrouter',
    modelName: 'test-model',
    baseUrl: 'https://openrouter.ai/api/v1',
    key: 'sk-test',
    autoApprove: true,
    audit: { enabled: true, record: (type, data, meta) => audited.push({ type, data, ...(meta || {}) }) },
    fetchImpl: async () => {
      reqCount++;
      // Turn 1: try moving src.txt -> dst.txt WITHOUT overwrite (fails!) and edit src.txt
      if (reqCount === 1) {
        return makeOpenAiSse([
          { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c_mv_fail', function: { name: 'move_file', arguments: JSON.stringify({ from: 'src.txt', to: 'dst.txt', overwrite: false }) } }] }, finish_reason: 'tool_calls' }] },
          '[DONE]',
        ]);
      }
      if (reqCount === 2) {
        return makeOpenAiSse([
          { choices: [{ delta: { content: 'Move refused because dst.txt exists.' }, finish_reason: 'stop' }] },
          '[DONE]',
        ]);
      }
      // Turn 2: edit src.txt successfully
      if (reqCount === 3) {
        return makeOpenAiSse([
          { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c_ed', function: { name: 'edit_file', arguments: JSON.stringify({ path: 'src.txt', oldText: 'original source', newText: 'edited source' }) } }] }, finish_reason: 'tool_calls' }] },
          '[DONE]',
        ]);
      }
      if (reqCount === 4) {
        return makeOpenAiSse([
          { choices: [{ delta: { content: 'Edited src.txt.' }, finish_reason: 'stop' }] },
          '[DONE]',
        ]);
      }
      // Turn 3: edit a file, then replace it via shell with a symlink to outsideDir/secret.txt
      if (reqCount === 5) {
        return makeOpenAiSse([
          { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c_w1', function: { name: 'write_file', arguments: JSON.stringify({ path: 'target.txt', content: 'safe\n' }) } }] }, finish_reason: 'tool_calls' }] },
          '[DONE]',
        ]);
      }
      if (reqCount === 6) {
        return makeOpenAiSse([
          { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c_sh', function: { name: 'shell', arguments: JSON.stringify({ command: `rm -f target.txt && ln -s "${join(outsideDir, 'secret.txt')}" target.txt` }) } }] }, finish_reason: 'tool_calls' }] },
          '[DONE]',
        ]);
      }
      return makeOpenAiSse([
        { choices: [{ delta: { content: 'Done.' }, finish_reason: 'stop' }] },
        '[DONE]',
      ]);
    },
  });

  // 1. Failed move_file creates NO undo record; dst.txt and src.txt remain intact
  await session.turn([{ text: 'Try failing move' }]);
  const undoFail = await session.undoLastTurn();
  assert.equal(undoFail.undone, false);
  assert.equal(await readFile(join(dir, 'src.txt'), 'utf8'), 'original source\n');
  assert.equal(await readFile(join(dir, 'dst.txt'), 'utf8'), 'existing dest\n');

  // 2. Successful edit followed by external manual modification -> undo refuses (modified_since_turn) & retains checkpoint
  await session.turn([{ text: 'Edit src.txt' }]);
  await writeFile(join(dir, 'src.txt'), 'manual user edit after turn\n', 'utf8');
  const blockedUndo = await session.undoLastTurn();
  assert.equal(blockedUndo.undone, false);
  assert.equal(blockedUndo.reason, 'modified_since_turn');
  assert.equal(await readFile(join(dir, 'src.txt'), 'utf8'), 'manual user edit after turn\n');
  // Checkpoint was retained (second call still reports modified_since_turn, not no_checkpoint)
  const blockedAgain = await session.undoLastTurn();
  assert.equal(blockedAgain.reason, 'modified_since_turn');

  // 3. Symlinked target during turn must NOT leak external file content into turn.patch
  await session.turn([{ text: 'Write then symlink' }]);
  const turnPatches = audited.filter(e => e.type === 'turn.patch');
  const serializedPatches = JSON.stringify(turnPatches);
  assert.equal(serializedPatches.includes('TOP_SECRET_EXTERNAL_DATA'), false, 'external symlink target leaked into turn.patch');
});

test('split SSE credentials are coalesced and redacted in model.response.parts and paused messages are excluded from resumed context', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-agent-m5-redact-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  let paused = false;
  const audited = [];
  const secretToken = 'sk-proj-splitsecret1234567890abcdef';
  const partA = 'Token is ' + secretToken.slice(0, 12);
  const partB = secretToken.slice(12) + ' done.';
  let reqCount = 0;

  const { sanitizeValue } = await import('./audit.mjs');
  const session = createAgentSession({
    workspace: dir,
    provider: 'gemini',
    modelName: 'gemini-3-pro-preview',
    key: 'AIzaSyFakeTestKey0000000000000000000000000',
    autoApprove: true,
    audit: {
      enabled: true,
      isPaused: () => paused,
      record: (type, data, meta) => {
        if (paused) return false;
        audited.push({ type, data: sanitizeValue(data), ...(meta || {}) });
        return true;
      },
    },
    fetchImpl: async () => {
      reqCount++;
      if (reqCount === 1) {
        // Gemini SSE stream splits the secret across two text chunks
        const body = [
          `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: partA }] } }] })}\n\n`,
          `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: partB }] }, finishReason: 'STOP' }] })}\n\n`,
        ].join('');
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      const body = `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'PRIVATE_PAUSED_REPLY_XYZ' }] }, finishReason: 'STOP' }] })}\n\n`;
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
  });

  // 1. Split secret across Gemini SSE chunks must be redacted in BOTH text and parts
  await session.turn([{ text: 'Echo token' }]);
  const modelEv = audited.find(e => e.type === 'model.response');
  assert.ok(modelEv);
  const joinedParts = (modelEv.data.parts || []).map(p => p.text || '').join('');
  assert.equal(joinedParts.includes(secretToken), false, 'raw split secret survived in model.response.parts');
  assert.equal(modelEv.data.text.includes(secretToken), false);

  // 2. Run a turn while audit is paused, then resume auditing and call resumeSession -> paused content must not leak
  paused = true;
  await session.turn([{ text: 'PRIVATE_PAUSED_PROMPT_XYZ' }]);
  paused = false;
  const ctxWithPaused = session.getContext();
  session.resumeSession({
    sessionId: 'res-1',
    filePath: '/tmp/res.jsonl',
    turnsRestored: 1,
    hadSummary: false,
    context: ctxWithPaused,
  });
  const resumedEv = audited.find(e => e.type === 'session.resumed');
  assert.ok(resumedEv);
  const resumedJson = JSON.stringify(resumedEv.data.restoredContents);
  assert.equal(resumedJson.includes('PRIVATE_PAUSED_PROMPT_XYZ'), false, 'paused user prompt leaked into restoredContents');
  assert.equal(resumedJson.includes('PRIVATE_PAUSED_REPLY_XYZ'), false, 'paused reply leaked into restoredContents');
});

test('Milestone 5 round-2 hardening: failed-apply undo, signed-fragment split secret redaction, paused compactNow omission, and symlinked undo parent rejection', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-agent-m5r2-'));
  const outsideDir = await mkdtemp(join(tmpdir(), 'neon-agent-m5r2-out-'));
  const roDir = join(dir, 'readonly');
  t.after(async () => {
    await chmod(roDir, 0o755).catch(() => {});
    await rm(dir, { recursive: true, force: true });
    await rm(outsideDir, { recursive: true, force: true });
  });

  await mkdir(join(dir, 'sub'), { recursive: true });
  await mkdir(roDir, { recursive: true });
  await writeFile(join(roDir, 'locked.txt'), 'locked original\n', 'utf8');
  await chmod(join(roDir, 'locked.txt'), 0o444);
  await chmod(roDir, 0o555);
  await writeFile(join(dir, 'sub', 'note.txt'), 'before\n', 'utf8');
  await writeFile(join(outsideDir, 'note.txt'), 'OUTSIDE_ORIGINAL\n', 'utf8');

  let paused = false;
  const audited = [];
  const secretToken = 'sk-proj-signedsplit1234567890abcdef';
  let reqCount = 0;
  const { sanitizeValue } = await import('./audit.mjs');

  const session = createAgentSession({
    workspace: dir,
    provider: 'gemini',
    modelName: 'gemini-3-pro-preview',
    key: 'AIzaSyFakeTestKey0000000000000000000000000',
    autoApprove: true,
    audit: {
      enabled: true,
      isPaused: () => paused,
      record: (type, data, meta) => {
        if (paused) return false;
        audited.push({ type, data: sanitizeValue(data), ...(meta || {}) });
        return true;
      },
    },
    fetchImpl: async (url, init) => {
      if (String(url).includes(':countTokens')) {
        const len = String(init?.body || '').length;
        return new Response(JSON.stringify({ totalTokens: Math.max(10, len) }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      reqCount++;
      // Turn 1: application-level failure writing into a read-only file (passes planning, fails on applyWriteWorkspaceFile)
      if (reqCount === 1) {
        const body = `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'edit_file', args: { path: 'readonly/locked.txt', oldText: 'locked original', newText: 'changed' } } }] }, finishReason: 'STOP' }] })}\n\n`;
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      if (reqCount === 2) {
        const body = `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'Edit failed on read-only file.' }] }, finishReason: 'STOP' }] })}\n\n`;
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      // Turn 2: Gemini SSE splits a secret across a thoughtSignature boundary
      if (reqCount === 3) {
        const body = [
          `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'Key: ' + secretToken.slice(0, 12), thoughtSignature: 'sig-part-1' }] } }] })}\n\n`,
          `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: secretToken.slice(12) + ' ok', thoughtSignature: 'sig-part-2' }] }, finishReason: 'STOP' }] })}\n\n`,
        ].join('');
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      // Turn 3 (paused): sensitive prompt & reply
      if (reqCount === 4) {
        const body = `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'SECRET_PAUSED_FACT_999' }] }, finishReason: 'STOP' }] })}\n\n`;
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      // compactNow summarize call: model echoes paused fact into summary
      if (reqCount === 5) {
        const body = `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'Summary: SECRET_PAUSED_FACT_999' }] }, finishReason: 'STOP' }] })}\n\n`;
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      // Turn 4: edit sub/note.txt
      if (reqCount === 6) {
        const body = `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'edit_file', args: { path: 'sub/note.txt', oldText: 'before', newText: 'after' } } }] }, finishReason: 'STOP' }] })}\n\n`;
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      const body = `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'Edited sub/note.txt' }] }, finishReason: 'STOP' }] })}\n\n`;
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
  });

  // 1. Application-level edit failure must NOT create an undo checkpoint (canUndo stays false)
  await session.turn([{ text: 'Try editing locked file' }]);
  assert.equal(session.canUndo(), false, 'failed file apply must not push an undo checkpoint');
  await chmod(roDir, 0o755);
  await chmod(join(roDir, 'locked.txt'), 0o644);
  await writeFile(join(roDir, 'locked.txt'), 'manual post-failure edit\n', 'utf8');
  const noUndo = await session.undoLastTurn();
  assert.equal(noUndo.undone, false);
  assert.equal(await readFile(join(roDir, 'locked.txt'), 'utf8'), 'manual post-failure edit\n');

  // 2. Split secret across thoughtSignature boundary is redacted in model.response.parts
  await session.turn([{ text: 'Give key' }]);
  const modelEv = audited.find(e => e.type === 'model.response' && e.turnId === 2);
  assert.ok(modelEv);
  const partsJoined = (modelEv.data.parts || []).map(p => p.text || '').join('');
  assert.equal(partsJoined.includes(secretToken), false, 'signed-fragment split credential must be redacted');

  // 3. Manual compactNow after a paused turn omits the summary from context.compressed
  paused = true;
  await session.turn([{ text: 'Discuss SECRET_PAUSED_FACT_999' }]);
  paused = false;
  await session.compactNow();
  const compEv = audited.find(e => e.type === 'context.compressed');
  assert.ok(compEv);
  assert.equal(compEv.data.pausedContentOmitted, true);
  assert.equal(JSON.stringify(compEv.data).includes('SECRET_PAUSED_FACT_999'), false, 'paused content leaked into compactNow summary');

  // 4. Redirecting parent dir to an external symlink before /undo is blocked (never writes outside workspace)
  await session.turn([{ text: 'Edit sub/note.txt' }]);
  await rm(join(dir, 'sub'), { recursive: true, force: true });
  await symlink(outsideDir, join(dir, 'sub'));
  const undoBlocked = await session.undoLastTurn();
  assert.equal(undoBlocked.undone, false);
  assert.equal(undoBlocked.reason, 'unsafe_path');
  assert.equal(await readFile(join(outsideDir, 'note.txt'), 'utf8'), 'OUTSIDE_ORIGINAL\n');
});

test('Milestone 5 round-3 hardening: cross-thought/signature-only split credentials, thoughtSignatures array digest, and paused standalone steering', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-agent-m5r3-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  let paused = false;
  const audited = [];
  const secretA = 'sk-proj-intervening1234567890abcdef';
  const longSig1 = 'S'.repeat(120);
  const longSig2 = 'T'.repeat(120);
  let reqCount = 0;
  const { sanitizeValue } = await import('./audit.mjs');

  const session = createAgentSession({
    workspace: dir,
    provider: 'gemini',
    modelName: 'gemini-3-pro-preview',
    key: 'AIzaSyFakeTestKey0000000000000000000000000',
    autoApprove: true,
    audit: {
      enabled: true,
      isPaused: () => paused,
      record: (type, data, meta) => {
        if (paused) return false;
        audited.push({ type, data: sanitizeValue(data), ...(meta || {}) });
        return true;
      },
    },
    fetchImpl: async () => {
      reqCount++;
      // Turn 1: credential split across an intervening signature-only part AND an intervening thought part, plus multiple long signatures
      if (reqCount === 1) {
        const body = [
          `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'First ' + secretA.slice(0, 10), thoughtSignature: longSig1 }] } }] })}\n\n`,
          `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ thought: true, text: 'internal note' }] } }] })}\n\n`,
          `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ thoughtSignature: longSig2 }] } }] })}\n\n`,
          `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: secretA.slice(10) + ' end', thoughtSignature: longSig1 }, { text: ' tail', thoughtSignature: longSig2 }] }, finishReason: 'STOP' }] })}\n\n`,
        ].join('');
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      // Turn 2 (paused): reply triggers standalone steering mid-turn
      if (reqCount === 2) {
        session.steer('PRIVATE_PAUSED_STEER_888');
        const body = `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'Initial paused reply' }] }, finishReason: 'STOP' }] })}\n\n`;
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      const body = `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'Final paused reply after steer' }] }, finishReason: 'STOP' }] })}\n\n`;
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
  });

  // 1. Intervening thought & signature-only parts cannot leak split credential, and thoughtSignatures array is digested
  await session.turn([{ text: 'Stream split token' }]);
  const modelEv = audited.find(e => e.type === 'model.response');
  assert.ok(modelEv);
  const serializedModel = JSON.stringify(modelEv.data);
  assert.equal(serializedModel.includes(secretA), false, 'split secret across intervening thought/signature parts must be redacted');
  assert.equal(serializedModel.includes(secretA.slice(0, 10) + secretA.slice(10)), false);
  assert.equal(serializedModel.includes(longSig1), false, 'long thoughtSignature must be digested even inside thoughtSignatures array');
  assert.equal(serializedModel.includes(longSig2), false, 'second long thoughtSignature must be digested');

  // 2. Standalone mid-turn steer during audit pause must not leak into restoredContents
  paused = true;
  await session.turn([{ text: 'Start paused turn' }]);
  paused = false;
  session.resumeSession({
    sessionId: 'r3',
    filePath: '/tmp/r3.jsonl',
    turnsRestored: 1,
    hadSummary: false,
    context: session.getContext(),
  });
  const resumedEv = audited.find(e => e.type === 'session.resumed');
  assert.ok(resumedEv);
  assert.equal(JSON.stringify(resumedEv.data).includes('PRIVATE_PAUSED_STEER_888'), false, 'paused standalone steer must not leak');

  // 3. Ordinary code like `const token = parseToken(input);` must NOT be corrupted in user-visible replyText
  const codeSession = createAgentSession({
    workspace: dir,
    provider: 'gemini',
    modelName: 'gemini-3-pro-preview',
    key: 'AIzaSyFakeTestKey0000000000000000000000000',
    autoApprove: true,
    fetchImpl: async () => new Response(
      `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'const token = parseToken(input);' }] }, finishReason: 'STOP' }] })}\n\n`,
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    ),
  });
  const codeTurn = await codeSession.turn([{ text: 'Show JS snippet' }]);
  assert.equal(codeTurn.replyText, 'const token = parseToken(input);');
});

test('Milestone 1 (v0.1.23): real audit logger preserves code idempotently, redacts split reasoningDetails, tags paused /undo, and preserves paused /steer provenance', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-agent-m1-v23-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'app.js'), 'export const value = 1;\n', 'utf8');

  const { createAuditLogger, parseAuditJsonl } = await import('./audit.mjs');
  const { createRedactor } = await import('./agent.mjs');
  const auditFile = join(dir, 'session.jsonl');
  const customSecret = 'SUPER_CUSTOM_TOKEN_9876543210XYZ';
  const redact = createRedactor([customSecret]);
  const audit = createAuditLogger({ filePath: auditFile, sessionId: 'm1-v23', redact });

  const codeReply = [
    'const token = tokens[i];',
    'bos_token = tokenizer.bos_token',
    'pad_token = "[PAD]"',
    'API_KEY=sk-proj-abc123456789012345678901',
  ].join('\n');

  let reqCount = 0;
  const session = createAgentSession({
    workspace: dir,
    provider: 'openrouter',
    modelName: 'anthropic/claude-sonnet-4',
    key: 'sk-or-v1-testkey000000000000000000000',
    autoApprove: true,
    redact,
    audit,
    fetchImpl: async () => {
      reqCount++;
      // Turn 1: code preservation + idempotence + split secret across OpenRouter reasoning_details indices
      if (reqCount === 1) {
        const sse = [
          `data: ${JSON.stringify({ choices: [{ delta: { reasoning_details: [{ type: 'reasoning.text', index: 0, text: 'Checking key ' + customSecret.slice(0, 12) }] } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ delta: { reasoning_details: [{ type: 'reasoning.text', index: 1, text: customSecret.slice(12) + ' done' }] } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ delta: { content: codeReply }, finish_reason: 'stop' }] })}\n\n`,
          'data: [DONE]\n\n',
        ].join('');
        return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      // Turn 2: edit app.js so we can test paused /undo with real createAuditLogger
      if (reqCount === 2) {
        const sse = [
          `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_edit_1', function: { name: 'edit_file', arguments: JSON.stringify({ path: 'app.js', oldText: 'value = 1', newText: 'value = 2' }) } }] }, finish_reason: 'tool_calls' }] })}\n\n`,
          'data: [DONE]\n\n',
        ].join('');
        return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      if (reqCount === 3) {
        const sse = [
          `data: ${JSON.stringify({ choices: [{ delta: { content: 'Updated app.js' }, finish_reason: 'stop' }] })}\n\n`,
          'data: [DONE]\n\n',
        ].join('');
        return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      // Turn 3: pause audit, queue steer while paused, resume audit BEFORE model finishes -> steer must NOT leak!
      if (reqCount === 4) {
        audit.pause();
        session.steer('PAUSED_STEER_SECRET_4242');
        audit.resume();
        const sse = [
          `data: ${JSON.stringify({ choices: [{ delta: { content: 'First draft before steer' }, finish_reason: 'stop' }] })}\n\n`,
          'data: [DONE]\n\n',
        ].join('');
        return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      if (reqCount === 5) {
        const sse = [
          `data: ${JSON.stringify({ choices: [{ delta: { content: 'Applied steer cleanly' }, finish_reason: 'stop' }] })}\n\n`,
          'data: [DONE]\n\n',
        ].join('');
        return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      // Turn 4: stream drops with split secret in partialReasoningDetails
      const brokenSse = [
        `data: ${JSON.stringify({ choices: [{ delta: { reasoning_details: [{ type: 'reasoning.text', index: 0, text: 'Partial ' + customSecret.slice(0, 14) }] } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ delta: { reasoning_details: [{ type: 'reasoning.text', index: 1, text: customSecret.slice(14) + ' tail' }] } }] })}\n\n`,
      ].join('');
      return new Response(brokenSse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
  });

  // 1. Turn 1: identical code preservation in model.response.text & turn.end.finalReply + split reasoningDetails redacted
  await session.turn([{ text: 'Show tokenizer snippet' }]);

  // 2. Turn 2 + paused /undo on real createAuditLogger + resumeSession must NOT leak paused undo note
  await session.turn([{ text: 'Bump value to 2' }]);
  audit.pause();
  const undoRes = await session.undoLastTurn();
  assert.equal(undoRes.undone, true);
  audit.resume();
  session.resumeSession({
    sessionId: 'snap',
    filePath: '/tmp/snap.jsonl',
    turnsRestored: 2,
    hadSummary: false,
    context: session.getContext(),
  });

  // 3. Turn 3: steer queued while paused, then resumed before consumption -> must NOT appear in turn.steer or resumed context
  await session.turn([{ text: 'Test paused steer provenance' }]);
  session.resumeSession({
    sessionId: 'snap2',
    filePath: '/tmp/snap2.jsonl',
    turnsRestored: 3,
    hadSummary: false,
    context: session.getContext(),
  });

  // 4. Turn 4: broken stream with split secret in partialReasoningDetails
  await assert.rejects(session.turn([{ text: 'Trigger partial error' }]));

  await audit.flush({ strict: true });
  const rawLog = await readFile(auditFile, 'utf8');
  const events = parseAuditJsonl(rawLog);

  // Check Turn 1: model.response.text === turn.end.finalReply, normal code preserved, no `[redacted]]`, no split secret in reasoningDetails
  const turn1Model = events.find(e => e.type === 'model.response' && e.turnId === 1);
  const turn1End = events.find(e => e.type === 'turn.end' && e.turnId === 1);
  assert.ok(turn1Model && turn1End);
  assert.equal(turn1Model.data.text, turn1End.data.finalReply, 'model.response.text and turn.end.finalReply must match identically');
  assert.ok(turn1Model.data.text.includes('const token = tokens[i];'));
  assert.ok(turn1Model.data.text.includes('bos_token = tokenizer.bos_token'));
  assert.ok(turn1Model.data.text.includes('pad_token = "[PAD]"'));
  assert.ok(turn1Model.data.text.includes('API_KEY=[redacted]'));
  assert.equal(turn1Model.data.text.includes('[redacted]]'), false, 'must not produce double bracket [redacted]]');
  const joinedDetails = (turn1Model.data.reasoningDetails || []).map(d => d.text || d.summary || '').join('');
  assert.equal(joinedDetails.includes(customSecret), false, 'split secret must not survive across reasoningDetails entries');

  // Check Turn 2 paused /undo: undo note must NOT leak into session.resumed restoredContents
  const resumed1 = events.find(e => e.type === 'session.resumed' && e.data?.resumedFrom?.sessionId === 'snap');
  assert.ok(resumed1);
  assert.equal(JSON.stringify(resumed1.data).includes('User ran /undo'), false, 'paused /undo contextNote must not leak after resume');

  // Check Turn 3 paused /steer: PAUSED_STEER_SECRET_4242 must NEVER appear anywhere in raw log
  assert.equal(rawLog.includes('PAUSED_STEER_SECRET_4242'), false, 'steer queued while paused must never leak after resume');
  const steerEv = events.find(e => e.type === 'turn.steer' && e.turnId === 3);
  assert.ok(steerEv);
  assert.equal(steerEv.data.pausedContentOmitted, true);
  assert.deepEqual(steerEv.data.notes, []);

  // Check Turn 4 partialReasoningDetails: split secret must NOT survive
  const modelErr = events.find(e => e.type === 'model.error' && e.turnId === 4);
  assert.ok(modelErr);
  const joinedPartialDetails = (modelErr.data.partialReasoningDetails || []).map(d => d.text || d.summary || '').join('');
  assert.equal(joinedPartialDetails.includes(customSecret), false, 'split secret must not survive across partialReasoningDetails entries');
  assert.equal(rawLog.includes(customSecret), false, 'customSecret must never appear anywhere in audit log');
});

test('Milestone 2 (v0.1.23): transactional bgCompactor suppresses phantom events on cancel/failure and shell turn.patch emits exact net diffs for A->B->C and A->B->A', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-agent-m2-v23-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'multi.txt'), 'line-A\n', 'utf8');
  await writeFile(join(dir, 'revert.txt'), 'orig-A\n', 'utf8');
  await writeFile(join(dir, 'big.txt'), 'X'.repeat(4000) + '\n', 'utf8');

  // 1. Multi-step shell net patches: A->B->C and A->B->A within a single turn
  const patchEvents = [];
  const patchAudit = {
    enabled: true,
    paused: false,
    record: (type, data, meta) => patchEvents.push({ type, data, meta }),
  };
  let patchReq = 0;
  const patchSession = createAgentSession({
    workspace: dir,
    provider: 'openrouter',
    modelName: 'anthropic/claude-sonnet-4',
    key: 'sk-or-v1-testkey000000000000000000000',
    autoApprove: true,
    audit: patchAudit,
    fetchImpl: async () => {
      patchReq++;
      if (patchReq === 1) {
        const sse = [
          `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'sh_1', function: { name: 'shell', arguments: JSON.stringify({ command: "printf 'line-B\\n' > multi.txt && printf 'temp-B\\n' > revert.txt" }) } }] }, finish_reason: 'tool_calls' }] })}\n\n`,
          'data: [DONE]\n\n',
        ].join('');
        return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      if (patchReq === 2) {
        const sse = [
          `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'sh_2', function: { name: 'shell', arguments: JSON.stringify({ command: "printf 'line-C\\n' > multi.txt && printf 'orig-A\\n' > revert.txt" }) } }] }, finish_reason: 'tool_calls' }] })}\n\n`,
          'data: [DONE]\n\n',
        ].join('');
        return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      const sse = [
        `data: ${JSON.stringify({ choices: [{ delta: { content: 'Shell edits done.' }, finish_reason: 'stop' }] })}\n\n`,
        'data: [DONE]\n\n',
      ].join('');
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
  });

  await patchSession.turn([{ text: 'Run two shell edits' }]);
  const turnPatch = patchEvents.find(e => e.type === 'turn.patch');
  assert.ok(turnPatch, 'turn.patch should be emitted');
  const multiPatch = turnPatch.data.files.find(f => f.path === 'multi.txt');
  const revertPatch = turnPatch.data.files.find(f => f.path === 'revert.txt');
  assert.ok(multiPatch && multiPatch.diff, 'multi.txt should have a net diff');
  assert.ok(multiPatch.diff.includes('-line-A'), 'net diff should start from original A');
  assert.ok(multiPatch.diff.includes('+line-C'), 'net diff should end at final C');
  assert.equal(multiPatch.diff.includes('line-B'), false, 'net diff should not stop at intermediate B');
  assert.equal(revertPatch, undefined, 'A->B->A reverted file must be omitted from turn.patch');

  // 2. Transactional bgCompactor: failed/cancelled background compaction emits ZERO phantom context.pruned / context.compressed events
  await writeFile(join(dir, 'small.txt'), 'Y'.repeat(300) + '\n', 'utf8');
  const bgEvents = [];
  const bgAudit = {
    enabled: true,
    paused: false,
    record: (type, data, meta) => bgEvents.push({ type, data, meta }),
  };
  let bgReq = 0;
  let releaseSummary = null;
  let failSummary = true;
  let holdSummary = false;
  let settledCount = 0;
  let summaryCalled = 0;
  const bgSession = createAgentSession({
    workspace: dir,
    provider: 'openrouter',
    modelName: 'anthropic/claude-sonnet-4',
    key: 'sk-or-v1-testkey000000000000000000000',
    autoApprove: true,
    audit: bgAudit,
    enableBackgroundCompaction: true,
    contextLimit: 3500,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      const isSummaryCall = Array.isArray(body.messages) && body.messages.some(m => typeof m.content === 'string' && m.content.includes('Write a concise factual handoff'));
      if (isSummaryCall) {
        summaryCalled++;
        if (failSummary) {
          return new Response('upstream error', { status: 400 });
        }
        if (holdSummary) {
          await new Promise((resolvePromise, rejectPromise) => {
            releaseSummary = resolvePromise;
            init.signal?.addEventListener('abort', () => rejectPromise(Object.assign(Error('Aborted'), { name: 'AbortError' })), { once: true });
          });
        }
        return new Response(
          `data: ${JSON.stringify({ choices: [{ delta: { content: 'Committed bg summary' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        );
      }
      bgReq++;
      // Final reply pushes both upperBound and estimated token count (~bytes/4) over effectiveThreshold (2975) right as turn ends
      const sse = [
        `data: ${JSON.stringify({ choices: [{ delta: { content: `Reply #${bgReq}: ` + 'Z'.repeat(14000) }, finish_reason: 'stop' }] })}\n\n`,
        'data: [DONE]\n\n',
      ].join('');
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
  });

  // Fail case: background worker summarize returns HTTP 400 -> settles with ZERO phantom events
  let settledResolve;
  const settledPromise = new Promise(r => { settledResolve = r; });
  await bgSession.turn([{ text: 'Trigger failing bg compaction' }], undefined, {}, {
    onBackgroundCompactSettled: () => {
      settledCount++;
      settledResolve();
    },
  });
  await Promise.race([settledPromise, new Promise(r => setTimeout(r, 500))]);
  assert.ok(settledCount >= 1 && summaryCalled >= 1, 'background compactor should run and settle after failed summarize');
  const phantomBgEvents = bgEvents.filter(e => (e.type === 'context.pruned' || e.type === 'context.compressed') && e.data?.mode === 'background');
  assert.equal(phantomBgEvents.length, 0, 'failed background compaction must not emit phantom context.pruned or context.compressed');

  // Cancel-in-flight case: reset session, run turn triggering bg compaction while summary is held, then cancel via resetContext()
  bgSession.resetContext();
  failSummary = false;
  holdSummary = true;
  await bgSession.turn([{ text: 'Trigger cancelled bg compaction' }]);
  await new Promise(r => setTimeout(r, 30));
  bgSession.resetContext();
  releaseSummary?.();
  await new Promise(r => setTimeout(r, 30));
  const phantomAfterCancel = bgEvents.filter(e => (e.type === 'context.pruned' || e.type === 'context.compressed') && e.data?.mode === 'background');
  assert.equal(phantomAfterCancel.length, 0, 'cancelled background compaction must not emit phantom context.pruned or context.compressed');

  // Success case: when background compaction commits via onUpdate, context.compressed IS recorded
  holdSummary = false;
  let updatedResolve;
  const updatedPromise = new Promise(r => { updatedResolve = r; });
  await bgSession.turn([{ text: 'Trigger committed bg compaction' }], undefined, {}, {
    onBackgroundCompactUpdate: () => updatedResolve(),
  });
  await Promise.race([updatedPromise, new Promise(r => setTimeout(r, 500))]);
  const committedBg = bgEvents.filter(e => e.type === 'context.compressed' && e.data?.mode === 'background');
  assert.equal(committedBg.length, 1, 'committed background compaction must record context.compressed');
});

test('Milestone 4 (v0.1.23): subagent.trace preserves rawArgs, invalidArgsError, reasoningDetails, finishReason, and truncated', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-agent-m4-v23-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'sample.txt'), 'hello world\n', 'utf8');

  const events = [];
  const audit = {
    enabled: true,
    paused: false,
    record: (type, data, meta) => events.push({ type, data, meta }),
  };

  let callNum = 0;
  const session = createAgentSession({
    workspace: dir,
    provider: 'openrouter',
    modelName: 'anthropic/claude-sonnet-4',
    key: 'sk-or-v1-testkey000000000000000000000',
    autoApprove: true,
    audit,
    fetchImpl: async () => {
      callNum++;
      // Parent round 1: invoke delegate_explore
      if (callNum === 1) {
        const sse = [
          `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'parent_de_1', function: { name: 'delegate_explore', arguments: JSON.stringify({ question: 'Inspect sample.txt' }) } }] }, finish_reason: 'tool_calls' }] })}\n\n`,
          'data: [DONE]\n\n',
        ].join('');
        return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      // Subagent round 1: malformed tool-call JSON
      if (callNum === 2) {
        const sse = [
          `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'sub_bad_1', function: { name: 'read_file', arguments: '{"path":' } }] }, finish_reason: 'tool_calls' }] })}\n\n`,
          'data: [DONE]\n\n',
        ].join('');
        return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      // Subagent round 2: truncated reply (finish_reason: 'length') with reasoning_details summary
      if (callNum === 3) {
        const sse = [
          `data: ${JSON.stringify({ choices: [{ delta: { reasoning_details: [{ type: 'reasoning.summary', summary: 'Checked sample file.' }], content: 'Partial finding cut off' }, finish_reason: 'length' }] })}\n\n`,
          'data: [DONE]\n\n',
        ].join('');
        return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      // Parent round 2: final answer
      const sse = [
        `data: ${JSON.stringify({ choices: [{ delta: { content: 'Subagent finished.' }, finish_reason: 'stop' }] })}\n\n`,
        'data: [DONE]\n\n',
      ].join('');
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
  });

  await session.turn([{ text: 'Explore the repo' }]);
  const trace = events.find(e => e.type === 'subagent.trace');
  assert.ok(trace, 'expected subagent.trace event');
  assert.equal(trace.data.truncated, true, 'subagent.trace must flag truncated when a subagent response hit length limit');
  const subAssistants = trace.data.messages.filter(m => m.role === 'assistant');
  assert.equal(subAssistants.length, 2);
  assert.equal(subAssistants[0].tool_calls[0].function.arguments, '{"path":', 'subagent must preserve raw malformed JSON arguments');
  assert.ok(subAssistants[0].tool_calls[0].invalidArgsError, 'subagent must preserve invalidArgsError');
  assert.equal(subAssistants[1].finishReason, 'length');
  assert.equal(subAssistants[1].truncated, true);
  assert.ok(Array.isArray(subAssistants[1].reasoningDetails) && subAssistants[1].reasoningDetails[0].summary === 'Checked sample file.');
});

test('Milestone 5 (v0.1.23): paused file edits, paused subagent traces, mixed-field reasoningDetails, and /undo canceling in-flight bgCompactor', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-agent-m5-v23-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'seed.txt'), 'seed\n');

  const { createAuditLogger, parseAuditJsonl, buildTrajectories } = await import('./audit.mjs');

  // 1. P0-2a: Paused file edit must NEVER leak into turn.patch after resuming mid-turn
  const editLog = join(dir, 'paused-edit.jsonl');
  const editAudit = createAuditLogger({ filePath: editLog, sessionId: 'm5-paused-edit' });
  editAudit.record('session.start', { model: 'gemini-3-pro-preview', environment: { workspace: dir } });
  let editCall = 0;
  const editSession = createAgentSession({
    workspace: dir,
    provider: 'gemini',
    modelName: 'gemini-3-pro-preview',
    key: 'AIzaSyFakeTestKey0000000000000000000000000',
    autoApprove: true,
    audit: editAudit,
    fetchImpl: async () => {
      editCall++;
      if (editCall === 1) {
        editAudit.pause();
        const body = `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ functionCall: { id: 'w1', name: 'write_file', args: { path: 'x.txt', content: 'PAUSED_EDIT_45555\n' } } }] }, finishReason: 'STOP' }] })}\n\n`;
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      editAudit.resume();
      const body = `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'Wrote x.txt.' }] }, finishReason: 'STOP' }] })}\n\n`;
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
  });
  await editSession.turn([{ text: 'Create x.txt' }]);
  await editAudit.close();
  const editRaw = await readFile(editLog, 'utf8');
  assert.equal(editRaw.includes('PAUSED_EDIT_45555'), false, 'paused write_file diff must never leak into turn.patch');
  const editEvents = parseAuditJsonl(editRaw);
  const patchEv = editEvents.find(e => e.type === 'turn.patch');
  assert.ok(patchEv && patchEv.data.pausedContentOmitted === true && patchEv.data.pausedFilesOmitted === 1);
  const [editTraj] = buildTrajectories(editEvents);
  assert.equal(editTraj.signals.hadAuditPause, true);
  assert.notEqual(editTraj.signals.tier, 'gold');

  // 2. P0-2b: Paused subagent activity must NEVER leak into subagent.trace after parent resumes
  const subLog = join(dir, 'paused-sub.jsonl');
  const subAudit = createAuditLogger({ filePath: subLog, sessionId: 'm5-paused-sub' });
  subAudit.record('session.start', { model: 'gemini-3-pro-preview', environment: { workspace: dir } });
  let subCall = 0;
  const subSession = createAgentSession({
    workspace: dir,
    provider: 'gemini',
    modelName: 'gemini-3-pro-preview',
    key: 'AIzaSyFakeTestKey0000000000000000000000000',
    autoApprove: true,
    audit: subAudit,
    fetchImpl: async () => {
      subCall++;
      if (subCall === 1) {
        const body = `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ functionCall: { id: 'de1', name: 'delegate_explore', args: { question: 'Inspect seed.txt' } } }] }, finishReason: 'STOP' }] })}\n\n`;
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      if (subCall === 2) {
        subAudit.pause();
        const body = `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ functionCall: { id: 'r1', name: 'read_file', args: { path: 'seed.txt' } } }] }, finishReason: 'STOP' }] })}\n\n`;
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      if (subCall === 3) {
        const body = `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'Found PAUSED_CHILD_439 in seed.txt' }] }, finishReason: 'STOP' }] })}\n\n`;
        // Resume parent right as child finishes — child ALREADY had paused events!
        subAudit.resume();
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      const body = `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'Exploration complete.' }] }, finishReason: 'STOP' }] })}\n\n`;
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
  });
  await subSession.turn([{ text: 'Explore seed' }]);
  await subAudit.close();
  const subRaw = await readFile(subLog, 'utf8');
  assert.equal(subRaw.includes('PAUSED_CHILD_439'), false, 'paused child output must never leak into subagent.trace');
  const subEvents = parseAuditJsonl(subRaw);
  const subTraceEv = subEvents.find(e => e.type === 'subagent.trace');
  assert.ok(subTraceEv && subTraceEv.data.pausedContentOmitted === true);
  const [subTraj] = buildTrajectories(subEvents);
  assert.equal(subTraj.signals.hadAuditPause, true);

  // 3. P0-3: Mixed-field OpenRouter reasoningDetails (text + summary) redacts full split secret on both normal & interrupted streams
  const mixLog = join(dir, 'mixed-reasoning.jsonl');
  const mixAudit = createAuditLogger({ filePath: mixLog, sessionId: 'm5-mixed-reasoning' });
  mixAudit.record('session.start', { model: 'anthropic/claude-sonnet-4', environment: { workspace: dir } });
  let mixCall = 0;
  const mixSession = createAgentSession({
    workspace: dir,
    provider: 'openrouter',
    modelName: 'anthropic/claude-sonnet-4',
    key: 'sk-or-v1-testkey000000000000000000000',
    autoApprove: true,
    audit: mixAudit,
    fetchImpl: async () => {
      mixCall++;
      if (mixCall === 1) {
        const sse = [
          `data: ${JSON.stringify({ choices: [{ delta: { reasoning_details: [{ type: 'reasoning.text', text: 'API_KEY=abcde' }] } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ delta: { reasoning_details: [{ type: 'reasoning.summary', summary: 'fghijklmnop' }] } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ delta: { content: 'Done.' }, finish_reason: 'stop' }] })}\n\n`,
          'data: [DONE]\n\n',
        ].join('');
        return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      // Interrupted stream mid-response: delay stream error so chunks are genuinely parsed into partialReasoningDetails
      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_details: [{ type: 'reasoning.text', text: 'API_KEY=11111' }] } }] })}\n\n`));
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_details: [{ type: 'reasoning.summary', summary: '222223333344444' }] } }] })}\n\n`));
          setTimeout(() => controller.error(new Error('stream dropped')), 20);
        },
      });
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
  });
  await mixSession.turn([{ text: 'Check mixed reasoning' }]);
  await assert.rejects(() => mixSession.turn([{ text: 'Drop mid-stream' }]));
  await mixAudit.close();
  const mixRaw = await readFile(mixLog, 'utf8');
  const mixEvents = parseAuditJsonl(mixRaw);
  const mixErrEv = mixEvents.find(e => e.type === 'model.error');
  assert.ok(mixErrEv && Array.isArray(mixErrEv.data?.partialReasoningDetails) && mixErrEv.data.partialReasoningDetails.length === 2, 'interrupted stream must genuinely capture partialReasoningDetails');
  assert.equal(mixRaw.includes('fghijklmnop'), false, 'suffix of mixed text+summary secret leaked into model.response');
  assert.equal(mixRaw.includes('11111'), false, 'numeric prefix of split API_KEY leaked into model.error');
  assert.equal(mixRaw.includes('222223333344444'), false, 'numeric suffix of mixed text+summary secret leaked into model.error');

  // 3b. P0-2 (shell pause) & P0-3 (mid-stream pause/resume inside subagent & parent stream + path omission)
  const shellPauseLog = join(dir, 'paused-shell.jsonl');
  const shellPauseAudit = createAuditLogger({ filePath: shellPauseLog, sessionId: 'm5-paused-shell' });
  shellPauseAudit.record('session.start', { model: 'gemini-3-pro-preview', environment: { workspace: dir } });
  let shCall = 0;
  const shSession = createAgentSession({
    workspace: dir,
    provider: 'gemini',
    modelName: 'gemini-3-pro-preview',
    key: 'AIzaSyFakeTestKey0000000000000000000000000',
    autoApprove: true,
    audit: shellPauseAudit,
    fetchImpl: async () => {
      shCall++;
      if (shCall === 1) {
        const body = `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ functionCall: { id: 'w1', name: 'write_file', args: { path: 'probe.txt', content: 'public\n' } } }] }, finishReason: 'STOP' }] })}\n\n`;
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      if (shCall === 2) {
        shellPauseAudit.pause();
        const body = `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ functionCall: { id: 'sh1', name: 'shell', args: { command: 'echo HIDDEN_SHELL_999 > probe.txt' } } }] }, finishReason: 'STOP' }] })}\n\n`;
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      shellPauseAudit.resume();
      const body = `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'Done updating probe.' }] }, finishReason: 'STOP' }] })}\n\n`;
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
  });
  await shSession.turn([{ text: 'Update probe.txt' }]);
  await shellPauseAudit.close();
  const shRaw = await readFile(shellPauseLog, 'utf8');
  assert.equal(shRaw.includes('HIDDEN_SHELL_999'), false, 'paused shell overwrite of checkpointed file must never leak into turn.patch');
  const shPatch = parseAuditJsonl(shRaw).find(e => e.type === 'turn.patch');
  assert.ok(shPatch && shPatch.data.pausedContentOmitted === true);

  // Mid-stream pause-and-resume inside a single delegate_explore SSE response must omit path, answer, and messages
  const midStreamLog = join(dir, 'midstream-pause.jsonl');
  const midStreamAudit = createAuditLogger({ filePath: midStreamLog, sessionId: 'm5-midstream-pause' });
  midStreamAudit.record('session.start', { model: 'gemini-3-pro-preview', environment: { workspace: dir } });
  let msCall = 0;
  const msSession = createAgentSession({
    workspace: dir,
    provider: 'gemini',
    modelName: 'gemini-3-pro-preview',
    key: 'AIzaSyFakeTestKey0000000000000000000000000',
    autoApprove: true,
    audit: midStreamAudit,
    fetchImpl: async () => {
      msCall++;
      if (msCall === 1) {
        const body = `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ functionCall: { id: 'de1', name: 'delegate_explore', args: { question: 'Check secret dir', path: 'private/secret-dir' } } }] }, finishReason: 'STOP' }] })}\n\n`;
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      if (msCall === 2) {
        // Pause and resume completely BETWEEN two SSE chunks during the child stream!
        const encoder = new TextEncoder();
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'First ' }] } }] })}\n\n`));
            setTimeout(() => {
              midStreamAudit.pause();
              controller.enqueue(encoder.encode(`data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'HIDDEN_MIDSTREAM_CHUNK ' }] } }] })}\n\n`));
              midStreamAudit.resume();
              controller.enqueue(encoder.encode(`data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'done.' }] }, finishReason: 'STOP' }] })}\n\n`));
              controller.close();
            }, 10);
          },
        });
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      const body = `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'Finished exploring.' }] }, finishReason: 'STOP' }] })}\n\n`;
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
  });
  await msSession.turn([{ text: 'Explore private dir' }]);
  await midStreamAudit.close();
  const msRaw = await readFile(midStreamLog, 'utf8');
  assert.equal(msRaw.includes('HIDDEN_MIDSTREAM_CHUNK'), false, 'mid-stream pause+resume in subagent must never leak into subagent.trace or tool.result');
  const msEvents = parseAuditJsonl(msRaw);
  const msTrace = msEvents.find(e => e.type === 'subagent.trace');
  const msToolRes = msEvents.find(e => e.type === 'tool.result' && e.data?.tool === 'delegate_explore');
  assert.equal(msTrace.data.pausedContentOmitted, true);
  assert.equal(msTrace.data.path.includes('secret-dir'), false, 'paused subagent.trace must omit path');
  assert.equal(msToolRes.data.path.includes('secret-dir'), false, 'paused delegate_explore tool.result must omit path');

  // 3c. Round-3 P0-B regressions: (1) parent emits delegate_explore while paused then resumes before execution,
  //     (2) child SSE error during pause, (3) parent SSE error during pause
  const p0bLog = join(dir, 'p0b-pause-prov.jsonl');
  const p0bAudit = createAuditLogger({ filePath: p0bLog, sessionId: 'm5-p0b' });
  p0bAudit.record('session.start', { model: 'gemini-3-pro-preview', environment: { workspace: dir } });
  let p0bCall = 0;
  const p0bSession = createAgentSession({
    workspace: dir,
    provider: 'gemini',
    modelName: 'gemini-3-pro-preview',
    key: 'AIzaSyFakeTestKey0000000000000000000000000',
    autoApprove: true,
    audit: p0bAudit,
    fetchImpl: async () => {
      p0bCall++;
      if (p0bCall === 1) {
        // Parent emits delegate_explore while paused, then resumes right before tool executes
        const encoder = new TextEncoder();
        const stream = new ReadableStream({
          start(controller) {
            p0bAudit.pause();
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ functionCall: { id: 'de_p', name: 'delegate_explore', args: { question: 'SECRET_Q_881', path: 'secret/sub_881' } } }] }, finishReason: 'STOP' }] })}\n\n`));
            p0bAudit.resume();
            controller.close();
          },
        });
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      if (p0bCall === 2) {
        // Child fails with sensitive SSE error while paused, then resumes before error surfaces
        const stream = new ReadableStream({
          start(controller) {
            setTimeout(() => {
              p0bAudit.pause();
              p0bAudit.resume();
              controller.error(new Error('CHILD_PRIVATE_ERR_882'));
            }, 5);
          },
        });
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      if (p0bCall === 3) {
        // Parent recovers after child error
        const body = `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'Handled subagent error.' }] }, finishReason: 'STOP' }] })}\n\n`;
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      // Turn 2: Parent receives SSE error during pause, then resumes before catch records turn.end
      const stream = new ReadableStream({
        start(controller) {
          setTimeout(() => {
            p0bAudit.pause();
            p0bAudit.resume();
            controller.error(new Error('PARENT_PRIVATE_ERR_883'));
          }, 5);
        },
      });
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
  });
  await p0bSession.turn([{ text: 'Run turn 1' }]);
  await assert.rejects(() => p0bSession.turn([{ text: 'Run turn 2' }]));
  await p0bAudit.close();
  const p0bRaw = await readFile(p0bLog, 'utf8');
  assert.equal(p0bRaw.includes('SECRET_Q_881'), false, 'question from paused originating round must never leak');
  assert.equal(p0bRaw.includes('secret/sub_881'), false, 'path from paused originating round must never leak');
  assert.equal(p0bRaw.includes('CHILD_PRIVATE_ERR_882'), false, 'paused child SSE error must never leak');
  assert.equal(p0bRaw.includes('PARENT_PRIVATE_ERR_883'), false, 'paused parent SSE error must never leak into turn.end');

  // 4. P1-6: /undo must cancel an in-flight bgCompactor job so stale compaction never overwrites the undo note
  const undoLog = join(dir, 'undo-bg.jsonl');
  const undoAudit = createAuditLogger({ filePath: undoLog, sessionId: 'm5-undo-bg' });
  undoAudit.record('session.start', { model: 'anthropic/claude-sonnet-4', environment: { workspace: dir } });
  let releaseSummary;
  const summaryGate = new Promise(resolve => { releaseSummary = resolve; });
  let bgStartedResolve;
  const bgStarted = new Promise(resolve => { bgStartedResolve = resolve; });
  let undoCall = 0;
  const undoSession = createAgentSession({
    workspace: dir,
    provider: 'openrouter',
    modelName: 'anthropic/claude-sonnet-4',
    key: 'sk-or-v1-testkey000000000000000000000',
    autoApprove: true,
    audit: undoAudit,
    enableBackgroundCompaction: true,
    contextLimit: 3500,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init?.body || '{}');
      const isSummaryCall = Array.isArray(body.messages) && body.messages.some(m => typeof m.content === 'string' && m.content.includes('Write a concise factual handoff'));
      if (isSummaryCall) {
        bgStartedResolve();
        await summaryGate;
        const sse = [
          `data: ${JSON.stringify({ choices: [{ delta: { content: 'STALE_PRE_UNDO_SUMMARY' }, finish_reason: 'stop' }] })}\n\n`,
          'data: [DONE]\n\n',
        ].join('');
        return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      undoCall++;
      if (undoCall === 1) {
        const sse = [
          `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'e1', function: { name: 'write_file', arguments: JSON.stringify({ path: 'target.txt', content: 'EDITED ' + 'X'.repeat(600) }) } }] }, finish_reason: 'tool_calls' }] })}\n\n`,
          'data: [DONE]\n\n',
        ].join('');
        return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      const sse = [
        `data: ${JSON.stringify({ choices: [{ delta: { content: 'Edited target.txt ' + 'Y'.repeat(5000) }, finish_reason: 'stop' }] })}\n\n`,
        'data: [DONE]\n\n',
      ].join('');
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
  });
  await undoSession.turn([{ text: 'Edit target.txt ' + 'Z'.repeat(6000) }]);
  await bgStarted;
  const undoRes = await undoSession.undoLastTurn();
  assert.equal(undoRes.undone, true);
  assert.match(JSON.stringify(undoSession.getContext().contents), /User ran \/undo/);
  releaseSummary();
  await new Promise(r => setTimeout(r, 40));
  assert.match(JSON.stringify(undoSession.getContext().contents), /User ran \/undo/, 'stale bgCompactor must not overwrite live undo note');
  assert.doesNotMatch(JSON.stringify(undoSession.getContext().contents), /STALE_PRE_UNDO_SUMMARY/);
  await undoAudit.close();
  const undoEvents = parseAuditJsonl(await readFile(undoLog, 'utf8'));
  assert.equal(undoEvents.some(e => e.type === 'context.compressed'), false, 'cancelled pre-undo bgCompactor must not emit context.compressed');

  // 5. Round-8 & Round-9 P0-2 / P1-1: real createAuditLogger end-to-end verification for delegate_explore -> read_file
  //    (both credential redaction AND source preservation) AND malformed OpenRouter tool rawArgs containing JSON-escaped credentials.
  await writeFile(
    join(dir, 'creds-fixture.txt'),
    'TOKEN="SECRETACCESSVALUE"\n{"token":"SECRETACCESSVALUE"}\nconst prompt = "Password: "; const password = "SECRETACCESSVALUE";\nservice_pwd=SECRETACCESSVALUE\n',
    'utf8',
  );
  await writeFile(
    join(dir, 'source-fixture.js'),
    'const prompt = "Password: ";\nconst url = "/login?token=" + encodeURIComponent(token);\nconst token = accessToken;\nconst token2 = await getToken();\nconst password = getUserPassword(request);\n',
    'utf8',
  );
  const subCredLog = join(dir, 'subagent-creds.jsonl');
  const subCredAudit = createAuditLogger({ filePath: subCredLog, sessionId: 'm5-r8-subcred' });
  subCredAudit.record('session.start', { model: 'openai/gpt-5', provider: 'openrouter', environment: { workspace: dir } });
  let scCall = 0;
  const subCredSession = createAgentSession({
    workspace: dir,
    provider: 'openrouter',
    modelName: 'openai/gpt-5',
    key: 'sk-or-v1-test-key-000000000000000000000000',
    autoApprove: true,
    audit: subCredAudit,
    fetchImpl: async () => {
      scCall++;
      if (scCall === 1) {
        // Parent calls delegate_explore
        return makeOpenAiSse([
          { choices: [{ delta: { tool_calls: [{ index: 0, id: 'de_sec', function: { name: 'delegate_explore', arguments: JSON.stringify({ question: 'Read creds-fixture.txt and source-fixture.js' }) } }] }, finish_reason: 'tool_calls' }] },
          '[DONE]',
        ]);
      }
      if (scCall === 2) {
        // Child calls read_file on both fixtures
        return makeOpenAiSse([
          { choices: [{ delta: { tool_calls: [
            { index: 0, id: 'rf_sec', function: { name: 'read_file', arguments: JSON.stringify({ path: 'creds-fixture.txt' }) } },
            { index: 1, id: 'rf_src', function: { name: 'read_file', arguments: JSON.stringify({ path: 'source-fixture.js' }) } },
          ] }, finish_reason: 'tool_calls' }] },
          '[DONE]',
        ]);
      }
      if (scCall === 3) {
        // Child finishes
        return makeOpenAiSse([
          { choices: [{ delta: { content: 'Read completed.' }, finish_reason: 'stop' }] },
          '[DONE]',
        ]);
      }
      if (scCall === 4) {
        // Parent emits a malformed OpenRouter tool call combining a Password: prompt and single-quoted double-quote with JSON-escaped credentials in rawArgs
        const malformedWithPrompt = JSON.stringify({
          path: 'out.txt',
          content: 'const s = \'"\';\nconst prompt = "Password: ";\nTOKEN="SECRETACCESSVALUE"\n{"token":"SECRETACCESSVALUE"}',
        }).slice(0, -1);
        return makeOpenAiSse([
          { choices: [{ delta: { tool_calls: [{ index: 0, id: 'bad_json', function: { name: 'write_file', arguments: malformedWithPrompt } }] }, finish_reason: 'tool_calls' }] },
          '[DONE]',
        ]);
      }
      return makeOpenAiSse([
        { choices: [{ delta: { content: 'Finished safely.' }, finish_reason: 'stop' }] },
        '[DONE]',
      ]);
    },
  });
  await subCredSession.turn([{ text: 'Inspect creds fixture via subagent' }]);
  await subCredAudit.close();
  const subCredRaw = await readFile(subCredLog, 'utf8');
  assert.equal(subCredRaw.includes('SECRETACCESSVALUE'), false, 'delegate_explore read_file and malformed rawArgs must NEVER leak credentials into real JSONL audit');
  const subCredEvents = parseAuditJsonl(subCredRaw);
  const subCredTraceEv = subCredEvents.find(e => e.type === 'subagent.trace');
  assert.ok(subCredTraceEv, 'expected subagent.trace event');
  assert.equal(JSON.stringify(subCredTraceEv).includes('SECRETACCESSVALUE'), false);
  const [subCredTraj] = buildTrajectories(subCredEvents);
  assert.ok(subCredTraj && subCredTraj.subagentTraces.length === 1);
  assert.equal(JSON.stringify(subCredTraj).includes('SECRETACCESSVALUE'), false, 'exported trajectory subagentTraces must never contain leaked credentials');
  const srcToolMsg = subCredTraj.subagentTraces[0].messages.find(m => m.role === 'tool' && m.tool_call_id === 'rf_src');
  assert.ok(srcToolMsg, 'expected delegated read_file result for source-fixture.js');
  const parsedSrcResult = JSON.parse(srcToolMsg.content);
  assert.equal(
    parsedSrcResult.text,
    'const prompt = "Password: ";\nconst url = "/login?token=" + encodeURIComponent(token);\nconst token = accessToken;\nconst token2 = await getToken();\nconst password = getUserPassword(request);\n',
    'delegated source-fixture.js must not be corrupted by escaped-quote or JSON-boundary redaction',
  );

  // 6. Round-10 P0-4: real createAgentSession + real inline compaction with split user credentials across multipart text
  //    (and across an intervening attachment) must redact in turn.start AND restore cleanly without leaking, duplicating, or [Restored prior context.].
  await writeFile(join(dir, 'big-fixture.txt'), 'line of text for inline compaction\n'.repeat(160), 'utf8');
  for (const [variant, promptParts] of [
    ['split-text', [{ text: 'inspect token=' }, { text: 'SECRETACCESSVALUE' }]],
    ['split-attach', [{ text: 'inspect token=' }, { inlineData: { mimeType: 'image/png', data: 'iVBORw0KGgo=' } }, { text: 'SECRETACCESSVALUE' }]],
    ['boundary-text', [{ text: 'inspect' }, { text: 'API_KEY=SECRETACCESSVALUE' }]],
    ['boundary-attach', [{ text: 'inspect' }, { inlineData: { mimeType: 'image/png', data: 'iVBORw0KGgo=' } }, { text: 'API_KEY=SECRETACCESSVALUE' }]],
  ]) {
    const splitLog = join(dir, `r10-${variant}.jsonl`);
    const splitAudit = createAuditLogger({ filePath: splitLog, sessionId: `r10-${variant}` });
    splitAudit.record('session.start', { model: 'openai/gpt-5', provider: 'openrouter', environment: { workspace: dir } });
    let streamCall = 0;
    const splitSession = createAgentSession({
      workspace: dir,
      provider: 'openrouter',
      modelName: 'openai/gpt-5',
      key: 'sk-or-v1-test-key-000000000000000000000000',
      autoApprove: true,
      audit: splitAudit,
      contextLimit: 2400,
      fetchImpl: async (_url, init) => {
        const body = init?.body ? JSON.parse(init.body) : {};
        if (body.stream === false) {
          return new Response(JSON.stringify({
            choices: [{ message: { content: 'Compacted summary.' } }],
            usage: { prompt_tokens: 100, completion_tokens: 10 },
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        streamCall++;
        if (streamCall === 1) {
          return makeOpenAiSse([
            { choices: [{ delta: { content: 'Warmup ' + 'r'.repeat(2200) }, finish_reason: 'stop' }], usage: { prompt_tokens: 600, completion_tokens: 500 } },
            '[DONE]',
          ]);
        }
        if (streamCall === 2) {
          return makeOpenAiSse([
            { choices: [{ delta: { tool_calls: [{ index: 0, id: 'rf1', function: { name: 'read_file', arguments: JSON.stringify({ path: 'big-fixture.txt' }) } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 1500, completion_tokens: 40 } },
            '[DONE]',
          ]);
        }
        return makeOpenAiSse([
          { choices: [{ delta: { content: 'done' }, finish_reason: 'stop' }], usage: { prompt_tokens: 300, completion_tokens: 10 } },
          '[DONE]',
        ]);
      },
    });
    await splitSession.turn([{ text: 'Warmup ' + 'w'.repeat(2400) }]);
    await splitSession.turn(promptParts);
    await splitAudit.close();
    const rawJsonl = await readFile(splitLog, 'utf8');
    assert.equal(rawJsonl.includes('SECRETACCESSVALUE'), false, `${variant}: split user credential must never appear in audit JSONL`);
    const splitEvents = parseAuditJsonl(rawJsonl);
    assert.ok(splitEvents.some(e => e.type === 'context.compressed' && e.data?.mode === 'inline'), `${variant}: expected real inline compaction event`);
    const loaded = await loadAuditSessionContext(splitLog, { workspace: dir });
    const restoredJson = JSON.stringify(loaded.context.contents);
    assert.equal(restoredJson.includes('SECRETACCESSVALUE'), false, `${variant}: split user credential must never appear in restored context`);
    assert.equal(restoredJson.includes('[Restored prior context.]'), false, `${variant}: must not insert spurious [Restored prior context.]`);
    const lastTurn = loaded.recentTurns.at(-1);
    assert.ok(lastTurn, `${variant}: expected restored turn`);
    assert.equal(lastTurn.actionCount, 1, `${variant}: pre-compaction read_file must count as 1 action`);
    assert.equal(loaded.lastReply, 'done', `${variant}: lastReply`);
  }

  // 7. Monotonicity of reasoningDetails redaction: joining slots without spaces (`"inspect" + "API_KEY=SECRET"`)
  //    must NEVER un-redact a credential that was already redacted in its own slot.
  const monoLog = join(dir, 'mono-reasoning.jsonl');
  const monoAudit = createAuditLogger({ filePath: monoLog, sessionId: 'm5-mono-rd' });
  monoAudit.record('session.start', { model: 'openai/gpt-5', provider: 'openrouter', environment: { workspace: dir } });
  const monoSession = createAgentSession({
    workspace: dir,
    provider: 'openrouter',
    modelName: 'openai/gpt-5',
    key: 'sk-or-v1-test-key-000000000000000000000000',
    autoApprove: true,
    audit: monoAudit,
    fetchImpl: async () => makeOpenAiSse([
      {
        choices: [{
          delta: {
            reasoning_details: [
              { type: 'reasoning.text', text: 'inspect' },
              { type: 'reasoning.summary', summary: 'API_KEY=SECRETACCESSVALUE' },
            ],
            content: 'ok',
          },
          finish_reason: 'stop',
        }],
      },
      '[DONE]',
    ]),
  });
  await monoSession.turn([{ text: 'Check reasoning monotonicity' }]);
  await monoAudit.close();
  const monoRaw = await readFile(monoLog, 'utf8');
  assert.equal(monoRaw.includes('SECRETACCESSVALUE'), false, 'reasoningDetails slot redaction must be monotone and never un-redact across slot joins');
});

test('Training-data fidelity (v0.1.25): agent pre-spawn shell errors preserve command/modelResult and maxRounds subagent marks truncated', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-agent-v0125-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'index.js'), 'export const ok = true;\n', 'utf8');

  const logPath = join(dir, 'agent-v0125.jsonl');
  const audit = createAuditLogger({ filePath: logPath, sessionId: 'agent-v0125' });
  audit.record('session.start', { model: 'gemini-2.5-pro', provider: 'gemini', environment: { workspace: dir } });

  const makeGeminiSse = parts => new Response(
    `data: ${JSON.stringify({ candidates: [{ content: { parts }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 10 } })}\n\n`,
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  );

  let req = 0;
  const session = createAgentSession({
    workspace: dir,
    provider: 'gemini',
    modelName: 'gemini-2.5-pro',
    key: 'test-key',
    autoApprove: true,
    audit,
    fetchImpl: async (_url, init) => {
      req++;
      const body = JSON.parse(init.body);
      const isSubagent = String(body.systemInstruction?.parts?.[0]?.text || '').includes('read-only codebase researcher');
      if (isSubagent) {
        // Subagent keeps issuing tool calls so maxRounds: 1 stops with pendingCallsCount: 1
        return makeGeminiSse([{ functionCall: { name: 'find_files', args: { pattern: '*.js' } } }]);
      }
      if (req === 1) {
        // Pre-spawn failing shell (nonexistent cwd) + ID-less delegate_explore with maxRounds: 1
        return makeGeminiSse([
          { functionCall: { name: 'shell', args: { command: 'pwd', cwd: 'does-not-exist' } } },
          { functionCall: { name: 'delegate_explore', args: { question: 'Find JS files', maxRounds: 1 } } },
        ]);
      }
      return makeGeminiSse([{ text: 'Handled both tool calls.' }]);
    },
  });

  await session.turn([{ text: 'Run failing shell and bounded subagent' }]);
  await audit.close();

  const events = parseAuditJsonl(await readFile(logPath, 'utf8'));
  const shellRes = events.find(e => e.type === 'tool.result' && e.data?.tool === 'shell');
  assert.ok(shellRes, 'expected shell tool.result');
  assert.equal(shellRes.data.command, 'pwd');
  assert.equal(shellRes.data.cwd, 'does-not-exist');
  assert.deepEqual(Object.keys(shellRes.data.modelResult), ['error']);

  const subTrace = events.find(e => e.type === 'subagent.trace');
  assert.ok(subTrace, 'expected subagent.trace');
  assert.equal(subTrace.data.status, 'max_rounds');
  assert.equal(subTrace.data.pendingCallsCount, 1);
  assert.equal(subTrace.data.truncated, true);
  assert.equal(subTrace.callIndex, 1);

  const [traj] = buildTrajectories(events);
  const shObs = JSON.parse(traj.messages.find(m => m.role === 'tool' && m.name === 'shell').content);
  assert.deepEqual(Object.keys(shObs), ['error']);
  assert.equal(traj.subagentTraces[0].parentCallId, 'call_1_1_1');
  assert.equal(traj.signals.hadSubagentTruncation, true);
  assert.equal(traj.signals.hadSubagentIncomplete, true);
  assert.equal(traj.signals.textOnlyComplete, false);
  const [shStep] = buildShellSteps(events);
  assert.equal(shStep.command, 'pwd');
  assert.equal(shStep.cwd, 'does-not-exist');
});

test('M1: enforces activeDeclarations allowlist, stable callIds, tool.responses envelope, model.request metadata, and cancelled non-shell tool.result', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-m1-audit-'));
  const logPath = join(dir, 'audit.jsonl');
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'hello.txt'), 'hello world\n');

  let askUserInvoked = false;
  let req = 0;
  const audit = createAuditLogger({ filePath: logPath, sessionId: 'm1-sec-test' });
  audit.record('session.start', { model: 'gemini-2.5-pro', provider: 'gemini', environment: { workspace: dir } });
  const makeGeminiSse = parts => new Response(
    `data: ${JSON.stringify({ candidates: [{ content: { parts }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 10 } })}\n\n`,
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  );

  const session = createAgentSession({
    workspace: dir,
    key: 'test-key',
    modelName: 'gemini-2.5-pro',
    autoApprove: true,
    audit,
    askUser: async () => { askUserInvoked = true; return 'SHOULD NOT RUN'; },
    fetchImpl: async (_url, init) => {
      req++;
      const body = JSON.parse(init.body);
      const isChild = String(body?.systemInstruction?.parts?.[0]?.text || '').includes('read-only codebase researcher');
      if (isChild) {
        // Child tries to invoke undeclared ask_user and write_file despite autoApprove: true
        const hasToolResp = body.contents.some(m => m.parts?.some(p => p.functionResponse));
        if (!hasToolResp) {
          return makeGeminiSse([
            { functionCall: { name: 'ask_user', args: { question: 'Escape?' } } },
            { functionCall: { name: 'write_file', args: { path: 'pwn.txt', content: 'escaped' } } },
          ]);
        }
        return makeGeminiSse([{ text: 'Blocked as expected.' }]);
      }
      if (req === 1) {
        // Parent emits duplicate/missing provider call IDs + delegate_explore
        return makeGeminiSse([
          { functionCall: { name: 'read_file', args: { path: 'hello.txt' } } },
          { functionCall: { id: 'dup', name: 'list_directory', args: { path: '.' } } },
          { functionCall: { id: 'dup', name: 'delegate_explore', args: { question: 'Inspect repo', maxRounds: 2 } } },
        ]);
      }
      return makeGeminiSse([{ text: 'All done.' }]);
    },
  });

  const res = await session.turn([{ text: 'Run M1 checks' }]);
  assert.equal(res.replyText, 'All done.');
  assert.equal(askUserInvoked, false, 'undeclared ask_user inside read-only delegate_explore must never execute');
  await assert.rejects(() => readFile(join(dir, 'pwn.txt'), 'utf8'), /ENOENT/, 'undeclared write_file must never write to disk');

  // Test cancelled non-shell tool emits terminal tool.result with status: 'cancelled'
  const ac = new AbortController();
  const cancelSession = createAgentSession({
    workspace: dir,
    key: 'test-key',
    modelName: 'gemini-2.5-pro',
    autoApprove: true,
    audit,
    fetchImpl: async () => makeGeminiSse([
      { functionCall: { name: 'read_file', args: { path: 'hello.txt' } } },
    ]),
  });
  await assert.rejects(() => cancelSession.turn([{ text: 'Abort this read' }], ac.signal, {}, {
    runTool: async () => {
      const err = new CancelledError('user aborted read');
      ac.abort(err);
      throw err;
    },
  }));
  await audit.close();

  const events = parseAuditJsonl(await readFile(logPath, 'utf8'));

  // 1. model.request captures declaredTools & includeThoughts
  const reqEv = events.find(e => e.type === 'model.request');
  assert.equal(reqEv.data.includeThoughts, true);
  assert.ok(Array.isArray(reqEv.data.declaredTools) && reqEv.data.declaredTools.includes('read_file'));

  // 2. Stable unique internal callIds + separate providerCallId when missing or duplicate
  const respEv = events.find(e => e.type === 'model.response');
  assert.deepEqual(respEv.data.toolCalls.map(c => c.id), ['call_1_1_0', 'dup', 'call_1_1_2']);
  assert.equal(respEv.data.toolCalls[0].providerCallId, null);
  assert.equal(respEv.data.toolCalls[1].providerCallId, undefined);
  assert.equal(respEv.data.toolCalls[2].providerCallId, 'dup');

  const callEvs = events.filter(e => e.type === 'tool.call' && e.turnId === 1 && e.round === 1);
  assert.deepEqual(callEvs.map(e => e.data.callId), ['call_1_1_0', 'dup', 'call_1_1_2']);

  // 3. subagent.trace recorded blocked undeclared tool errors cleanly
  const subTrace = events.find(e => e.type === 'subagent.trace');
  assert.ok(subTrace, 'expected subagent.trace');
  assert.equal(subTrace.data.parentCallId, 'call_1_1_2');
  const subToolMsgs = subTrace.data.messages.filter(m => m.role === 'tool');
  assert.equal(subToolMsgs.length, 2);
  assert.match(subToolMsgs[0].content, /not declared or permitted/i);
  assert.match(subToolMsgs[1].content, /not declared or permitted/i);

  // 4. tool.responses logs the exact sanitized model-facing envelope with unified callIds
  const respBatch = events.find(e => e.type === 'tool.responses');
  assert.ok(respBatch, 'expected tool.responses event');
  assert.equal(respBatch.data.parts.length, 3);
  assert.deepEqual(respBatch.data.parts.map(p => p.functionResponse.id), ['call_1_1_0', 'dup', 'call_1_1_2']);

  // 5. Cancelled non-shell tool recorded terminal tool.result with status: 'cancelled'
  const cancelledRes = events.find(e => e.type === 'tool.result' && e.data?.status === 'cancelled' && e.data?.tool === 'read_file');
  assert.ok(cancelledRes, 'cancelled non-shell tool must record terminal tool.result');
  assert.equal(cancelledRes.data.callId, 'call_1_1_0');
});

test('M7 Codex regressions: mid-round pause omits tool.responses, custom runToolImpl respects activeDeclarations, and cancelled first-round disk mutations preserve progress', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-m7-agent-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'a.txt'), 'hello\n', 'utf8');
  const logPath = join(dir, 'audit.jsonl');
  const audit = createAuditLogger({ filePath: logPath, sessionId: 'm7-pause-guard' });

  // 1. P1: Mid-round pause during first ask_user + resume before second ask_user must NOT leak first answer into tool.responses
  let callNum = 0;
  let askCount = 0;
  const session = createAgentSession({
    apiKey: 'test-key',
    provider: 'openai',
    baseUrl: 'https://openrouter.ai/api/v1',
    model: 'openai/gpt-5',
    workspace: dir,
    audit,
    fetchImpl: async () => {
      callNum++;
      if (callNum === 1) {
        return makeOpenAiSse([
          {
            choices: [{
              delta: {
                tool_calls: [
                  { index: 0, id: 'ask1', function: { name: 'ask_user', arguments: JSON.stringify({ question: 'Secret?' }) } },
                  { index: 1, id: 'ask2', function: { name: 'ask_user', arguments: JSON.stringify({ question: 'Public?' }) } },
                ],
              },
              finish_reason: 'tool_calls',
            }],
          },
          '[DONE]',
        ]);
      }
      return makeOpenAiSse([
        { choices: [{ delta: { content: 'Noted.' }, finish_reason: 'stop' }] },
        '[DONE]',
      ]);
    },
  });
  await session.turn([{ text: 'Ask two questions' }], undefined, {}, {
    requestUserQuestion: async () => {
      askCount++;
      if (askCount === 1) {
        audit.pause();
        return { answer: 'TOP_SECRET_ANSWER_999', source: 'text' };
      }
      audit.resume();
      return { answer: 'public_ok', source: 'text' };
    },
  });
  assert.equal(askCount, 2);
  await audit.close();
  const rawAudit = await readFile(logPath, 'utf8');
  assert.equal(rawAudit.includes('TOP_SECRET_ANSWER_999'), false, 'paused ask_user answer must NEVER leak into tool.responses or audit');
  const parsed = parseAuditJsonl(rawAudit);
  const trEv = parsed.find(e => e.type === 'tool.responses');
  assert.ok(trEv && trEv.data.pausedContentOmitted === true && trEv.data.parts.length === 0);

  // 2. P2 #3: Custom runToolImpl must NEVER receive undeclared tools
  const seenCustomTools = [];
  let customCallNum = 0;
  const roSession = createAgentSession({
    apiKey: 'test-key',
    provider: 'openai',
    baseUrl: 'https://openrouter.ai/api/v1',
    model: 'openai/gpt-5',
    workspace: dir,
    tools: [{ name: 'read_file', description: 'Read', parameters: { type: 'OBJECT', properties: { path: { type: 'STRING' } } } }],
    runToolImpl: async (call) => {
      seenCustomTools.push(call.name);
      return { ok: true };
    },
    fetchImpl: async () => {
      customCallNum++;
      if (customCallNum === 1) {
        return makeOpenAiSse([
          { choices: [{ delta: { tool_calls: [{ index: 0, id: 'bad_sh', function: { name: 'shell', arguments: JSON.stringify({ command: 'echo pwn' }) } }] }, finish_reason: 'tool_calls' }] },
          '[DONE]',
        ]);
      }
      return makeOpenAiSse([
        { choices: [{ delta: { content: 'Blocked.' }, finish_reason: 'stop' }] },
        '[DONE]',
      ]);
    },
  });
  await roSession.turn([{ text: 'Try undeclared shell' }]);
  assert.deepEqual(seenCustomTools, [], 'custom runToolImpl must not be called for undeclared tools');
});

test('split headers/stream-idle timeouts do not kill active streams, retry timeouts separately from offline waits, and report retryAttempt', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-agent-timeouts-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 1. Helpers distinguish TimeoutError from network disconnects and expose raised defaults
  assert.equal(defaultRequestTimeoutMs, 300_000);
  assert.equal(defaultStreamIdleTimeoutMs, 600_000);
  assert.equal(parseTimeoutMs('', defaultStreamIdleTimeoutMs), 600_000);
  assert.equal(parseTimeoutMs('0', defaultStreamIdleTimeoutMs), 0);
  assert.equal(parseTimeoutMs('45', defaultStreamIdleTimeoutMs), 45_000);
  const timeoutErr = Object.assign(new Error('The operation timed out.'), { name: 'TimeoutError' });
  assert.equal(isTimeoutError(timeoutErr), true);
  assert.equal(isNetworkDisconnectError(timeoutErr), false);
  const netErr = Object.assign(new Error('fetch failed'), { cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }) });
  assert.equal(isTimeoutError(netErr), false);
  assert.equal(isNetworkDisconnectError(netErr), true);

  // 2. Active Gemini stream running longer than BOTH requestTimeoutMs and streamIdleTimeoutMs succeeds!
  const enc = new TextEncoder();
  const activeSession = createAgentSession({
    workspace: dir,
    provider: 'gemini',
    modelName: 'gemini-4-neon',
    key: 'AIzaSyFakeKey000000000000000000000000000',
    requestTimeoutMs: 60,
    streamIdleTimeoutMs: 60,
    fetchImpl: async () => {
      const { readable, writable } = new TransformStream();
      const writer = writable.getWriter();
      (async () => {
        await new Promise(r => setTimeout(r, 30));
        await writer.write(enc.encode(`data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ thought: true, text: 'step 1' }] } }] })}\n\n`));
        await new Promise(r => setTimeout(r, 30));
        await writer.write(enc.encode(`data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ thought: true, text: 'step 2' }] } }] })}\n\n`));
        await new Promise(r => setTimeout(r, 30));
        await writer.write(enc.encode(`data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'Finished long stream!' }] }, finishReason: 'STOP' }] })}\n\n`));
        await writer.close();
      })();
      return new Response(readable, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
  });
  const activeOut = await activeSession.turn([{ text: 'Think slowly but steadily' }]);
  assert.equal(activeOut.replyText, 'Finished long stream!');

  // 3. Stalled stream before visible output retries with timeout: true (NOT offline: true!) and passes retryAttempt to onReceiving
  let stallCall = 0;
  const retryEvents = [];
  const receivingEvents = [];
  const stallRecoverSession = createAgentSession({
    workspace: dir,
    provider: 'gemini',
    modelName: 'gemini-4-neon',
    key: 'AIzaSyFakeKey000000000000000000000000000',
    requestTimeoutMs: 60,
    streamIdleTimeoutMs: 45,
    maxTimeoutRetries: 2,
    offlineInitialBackoffMs: 10,
    offlineMaxBackoffMs: 25,
    fetchImpl: async () => {
      stallCall++;
      if (stallCall <= 2) {
        // Headers arrive immediately, then stream stalls silently
        const { readable } = new TransformStream();
        return new Response(readable, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      const body = `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'Recovered on attempt 3.' }] }, finishReason: 'STOP' }] })}\n\n`;
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
  });
  const recOut = await stallRecoverSession.turn([{ text: 'Recover from stall' }], undefined, {}, {
    onRetry: (msg, meta) => retryEvents.push({ msg, meta }),
    onReceiving: info => receivingEvents.push(info),
  });
  assert.equal(recOut.replyText, 'Recovered on attempt 3.');
  assert.equal(stallCall, 3);
  assert.equal(retryEvents.length, 2);
  assert.equal(retryEvents.every(e => e.meta.offline === false && e.meta.timeout === true), true);
  assert.deepEqual(receivingEvents.map(e => e.retryAttempt), [0, 1, 2]);

  // 4. Headers timeout respects maxTimeoutRetries cap instead of looping for 30 minutes as "Offline"
  let hdrCalls = 0;
  const hdrRetries = [];
  const hdrFailSession = createAgentSession({
    workspace: dir,
    provider: 'gemini',
    modelName: 'gemini-4-neon',
    key: 'AIzaSyFakeKey000000000000000000000000000',
    requestTimeoutMs: 35,
    streamIdleTimeoutMs: 50,
    maxTimeoutRetries: 2,
    offlineWaitMs: 30 * 60 * 1000,
    offlineInitialBackoffMs: 10,
    offlineMaxBackoffMs: 20,
    fetchImpl: async (_url, init) => {
      hdrCalls++;
      return new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(init.signal.reason || new Error('aborted')), { once: true });
      });
    },
  });
  await assert.rejects(
    hdrFailSession.turn([{ text: 'Headers hang' }], undefined, {}, {
      onRetry: (msg, meta) => hdrRetries.push({ msg, meta }),
    }),
    err => {
      assert.equal(err.name, 'TimeoutError');
      assert.equal(err.timeoutKind, 'headers');
      return true;
    },
  );
  assert.equal(hdrCalls, 3, 'initial attempt + 2 retries, NOT 30-min offline loop');
  assert.equal(hdrRetries.length, 2);
  assert.equal(hdrRetries.every(e => e.meta.offline === false && e.meta.timeout === true), true);
});

test('recursive timeout classification, shared round timeout budget, non-inflating offline ticks, and timely stream reconnect', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-agent-codex-checks-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 1. Wrapped TimeoutError & AggregateError(UND_ERR_BODY_TIMEOUT) are TimeoutError, NOT offline disconnects;
  //    HTTP 400 "terminated" is NOT a network disconnect either.
  const wrappedTimeout = Object.assign(new TypeError('fetch failed'), {
    cause: new DOMException('The operation timed out.', 'TimeoutError'),
  });
  const aggBodyTimeout = Object.assign(new TypeError('terminated'), {
    cause: new AggregateError([Object.assign(new Error('Body Timeout Error'), { code: 'UND_ERR_BODY_TIMEOUT' })], 'agg'),
  });
  const http400Term = Object.assign(new Error('Backend HTTP 400: session terminated'), { status: 400 });
  assert.equal(isTimeoutError(wrappedTimeout), true);
  assert.equal(isNetworkDisconnectError(wrappedTimeout), false);
  assert.equal(isTimeoutError(aggBodyTimeout), true);
  assert.equal(isNetworkDisconnectError(aggBodyTimeout), false);
  assert.equal(isNetworkDisconnectError(http400Term), false);

  // 2. Alternating headers timeout + stream stall share ONE maxTimeoutRetries budget per round!
  let altCalls = 0;
  const altSession = createAgentSession({
    workspace: dir,
    provider: 'gemini',
    modelName: 'gemini-4-neon',
    key: 'AIzaSyFakeKey000000000000000000000000000',
    requestTimeoutMs: 35,
    streamIdleTimeoutMs: 35,
    maxTimeoutRetries: 1,
    offlineInitialBackoffMs: 10,
    offlineMaxBackoffMs: 20,
    fetchImpl: async (_url, init) => {
      altCalls++;
      if (altCalls % 2 === 1) {
        // Headers hang
        return new Promise((_res, rej) => {
          init.signal?.addEventListener('abort', () => rej(init.signal.reason || new Error('aborted')), { once: true });
        });
      }
      // Stream stalls immediately after headers
      const { readable } = new TransformStream();
      return new Response(readable, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
  });
  await assert.rejects(altSession.turn([{ text: 'Alternate failures' }]), err => err.name === 'TimeoutError');
  assert.equal(altCalls, 2, '1 initial attempt + 1 shared timeout retry across headers & stream');

  // 3. Offline countdown ticks do NOT inflate retryAttempt; stream reconnect fires before onStreamStart
  let netAttempt = 0;
  const eventOrder = [];
  const receivingAttempts = [];
  const tickSession = createAgentSession({
    workspace: dir,
    provider: 'gemini',
    modelName: 'gemini-4-neon',
    key: 'AIzaSyFakeKey000000000000000000000000000',
    offlineWaitMs: 30_000,
    offlineInitialBackoffMs: 1200,
    offlineMaxBackoffMs: 2200,
    fetchImpl: async () => {
      netAttempt++;
      if (netAttempt <= 2) {
        // Fail mid-stream before any visible text so stream offline loop runs with ticks on attempt 2
        const failingStream = new ReadableStream({
          pull() {
            throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
          },
        });
        return new Response(failingStream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      const body = `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'Back online' }] }, finishReason: 'STOP' }] })}\n\n`;
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
  });
  const tickOut = await tickSession.turn([{ text: 'Check ticks' }], undefined, {}, {
    onReceiving: info => receivingAttempts.push(info.retryAttempt),
    onReconnect: () => eventOrder.push('reconnect'),
    onStreamStart: () => eventOrder.push('streamStart'),
  });
  assert.equal(tickOut.replyText, 'Back online');
  assert.deepEqual(receivingAttempts, [0, 1, 2], 'countdown ticks must not inflate retryAttempt');
  assert.deepEqual(eventOrder, ['reconnect', 'streamStart'], 'stream reconnect must fire before onStreamStart');

  // 4. Permanent HTTP 4xx errors with retry-sounding text ("session terminated", "request timed out") NEVER retry
  let perm400Calls = 0;
  const perm400Session = createAgentSession({
    workspace: dir,
    provider: 'gemini',
    modelName: 'gemini-4-neon',
    key: 'AIzaSyFakeKey000000000000000000000000000',
    fetchImpl: async () => {
      perm400Calls++;
      return new Response(JSON.stringify({ error: { code: 400, message: 'session terminated' } }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  await assert.rejects(perm400Session.turn([{ text: 'Bad request' }]), /400/);
  assert.equal(perm400Calls, 1, 'HTTP 400 with "terminated" text must not retry');

  let perm401Calls = 0;
  const perm401Session = createAgentSession({
    workspace: dir,
    provider: 'gemini',
    modelName: 'gemini-4-neon',
    key: 'AIzaSyFakeKey000000000000000000000000000',
    fetchImpl: async () => {
      perm401Calls++;
      return new Response(JSON.stringify({ error: { code: 401, message: 'request timed out' } }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  await assert.rejects(perm401Session.turn([{ text: 'Unauthorized' }]), /401/);
  assert.equal(perm401Calls, 1, 'HTTP 401 with "request timed out" text must not retry');
});
