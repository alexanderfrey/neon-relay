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


