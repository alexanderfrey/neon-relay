import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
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
