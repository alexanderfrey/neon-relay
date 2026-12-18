import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAgentSession, declarations, readLocalEnv, resolveBackendConfig } from './agent.mjs';
import { createAuditLogger, parseAuditJsonl } from './audit.mjs';
import {
  discoverOpenAiModel,
  normalizeOpenAiUsage,
  readOpenAiStream,
  toOpenAiMessages,
  toOpenAiTools,
} from './openai-stream.mjs';

function makeOpenAiSse(chunks) {
  const body = chunks.map(c => `data: ${typeof c === 'string' ? c : JSON.stringify(c)}\n\n`).join('');
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

test('toOpenAiTools normalizes Gemini uppercase schema types to lowercase JSON Schema', () => {
  const tools = toOpenAiTools(declarations);
  const askUser = tools.find(t => t.function.name === 'ask_user');
  assert.ok(askUser);
  assert.equal(askUser.type, 'function');
  assert.equal(askUser.function.parameters.type, 'object');
  assert.equal(askUser.function.parameters.properties.question.type, 'string');
  assert.equal(askUser.function.parameters.properties.options.type, 'array');
  assert.equal(askUser.function.parameters.properties.options.items.type, 'string');
});

test('toOpenAiMessages converts system, multimodal user, assistant tool_calls, and tool responses cleanly', () => {
  const contents = [
    {
      role: 'user',
      parts: [
        { text: 'Check this screenshot and audio' },
        { inlineData: { mimeType: 'image/png', data: 'QUJD' } },
        { inlineData: { mimeType: 'audio/ogg', data: 'T0dH' } },
        { inlineData: { mimeType: 'application/pdf', data: 'UERG' } },
      ],
    },
    {
      role: 'model',
      parts: [
        { thought: true, text: 'Internal thought should not be replayed' },
        { functionCall: { id: 'call_42', name: 'read_file', args: { path: 'README.md' } } },
      ],
    },
    {
      role: 'user',
      parts: [
        { functionResponse: { id: 'call_42', name: 'read_file', response: { text: '# Hi' } } },
      ],
    },
  ];

  const messages = toOpenAiMessages(contents, 'Be concise.');
  assert.equal(messages[0].role, 'system');
  assert.equal(messages[0].content, 'Be concise.');

  assert.equal(messages[1].role, 'user');
  assert.equal(messages[1].content[0].type, 'text');
  assert.equal(messages[1].content[1].type, 'image_url');
  assert.equal(messages[1].content[1].image_url.url, 'data:image/png;base64,QUJD');
  assert.equal(messages[1].content[2].type, 'input_audio');
  assert.equal(messages[1].content[2].input_audio.format, 'ogg');
  assert.equal(messages[1].content[3].type, 'file');
  assert.equal(messages[1].content[3].file.filename, 'attachment.pdf');

  assert.equal(messages[2].role, 'assistant');
  assert.equal(messages[2].content, null);
  assert.equal(messages[2].tool_calls[0].id, 'call_42');
  assert.equal(messages[2].tool_calls[0].function.name, 'read_file');
  assert.equal(messages[2].tool_calls[0].function.arguments, '{"path":"README.md"}');

  assert.equal(messages[3].role, 'tool');
  assert.equal(messages[3].tool_call_id, 'call_42');
  assert.equal(messages[3].content, '{"text":"# Hi"}');
});

test('readOpenAiStream parses streamed text, reasoning traces, incremental tool_calls, and OpenRouter cost/usage', async () => {
  const streamedText = [];
  const usages = [];
  const res = makeOpenAiSse([
    { choices: [{ delta: { reasoning_content: 'Thinking about files. ' } }] },
    { choices: [{ delta: { reasoning: 'Will read package.json.' } }] },
    { choices: [{ delta: { content: 'Checking ' } }] },
    { choices: [{ delta: { content: 'now.' } }] },
    {
      choices: [{
        delta: {
          tool_calls: [
            { index: 0, id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":' } },
          ],
        },
      }],
    },
    {
      choices: [{
        delta: {
          tool_calls: [
            { index: 0, function: { arguments: '"package.json"}' } },
          ],
        },
        finish_reason: 'tool_calls',
      }],
    },
    {
      choices: [],
      usage: {
        prompt_tokens: 1200,
        completion_tokens: 300,
        total_tokens: 1500,
        prompt_tokens_details: { cached_tokens: 400 },
        completion_tokens_details: { reasoning_tokens: 100 },
        cost: 0.0042,
      },
    },
    '[DONE]',
  ]);

  const content = await readOpenAiStream(res, t => streamedText.push(t), u => usages.push(u));
  assert.equal(streamedText.join(''), 'Checking now.');
  assert.deepEqual(content.parts, [
    { thought: true, text: 'Thinking about files. Will read package.json.' },
    { text: 'Checking now.' },
    { functionCall: { id: 'call_1', name: 'read_file', args: { path: 'package.json' } } },
  ]);

  // completion_tokens (300) minus reasoning_tokens (100) = 200 visible + 100 thoughts = 300 total output (no double count)
  assert.deepEqual(usages[0], {
    promptTokenCount: 1200,
    candidatesTokenCount: 200,
    thoughtsTokenCount: 100,
    cachedContentTokenCount: 400,
    totalTokenCount: 1500,
    costUsd: 0.0042,
  });

  // Non-streaming JSON fallback
  const jsonRes = new Response(JSON.stringify({
    choices: [{ message: { content: 'Plain JSON reply' } }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  }), { status: 200, headers: { 'content-type': 'application/json' } });
  const jsonOut = await readOpenAiStream(jsonRes, () => {}, () => {});
  assert.deepEqual(jsonOut.parts, [{ text: 'Plain JSON reply' }]);
});

test('normalizeOpenAiUsage returns null for empty input', () => {
  assert.equal(normalizeOpenAiUsage(null), null);
  assert.equal(normalizeOpenAiUsage({}), null);
});

test('resolveBackendConfig resolves Gemini, OpenRouter, and vLLM with /v1/models auto-discovery', async () => {
  // 1. Default Gemini
  const gem = await resolveBackendConfig({
    env: { GEMINI_API_KEY: 'gem_key' },
  });
  assert.equal(gem.provider, 'gemini');
  assert.equal(gem.model, 'gemini-4-neon');
  assert.equal(gem.contextLimit, 400_000);

  // 2. Auto-inferred OpenRouter from OPENROUTER_API_KEY + org/model
  const orAuto = await resolveBackendConfig({
    modelFlag: 'anthropic/claude-sonnet-4',
    env: { OPENROUTER_API_KEY: 'sk-or-v1-testkey12345678901234567890' },
  });
  assert.equal(orAuto.provider, 'openrouter');
  assert.equal(orAuto.baseUrl, 'https://openrouter.ai/api/v1');
  assert.equal(orAuto.model, 'anthropic/claude-sonnet-4');
  assert.equal(orAuto.contextLimit, 256_000);

  // 3. vLLM auto-discovers served model ID and max_model_len without requiring an API key
  const vllm = await resolveBackendConfig({
    providerFlag: 'vllm',
    baseUrlFlag: 'http://gpu.local:8000/v1/',
    env: {},
    fetchImpl: async url => {
      assert.equal(url, 'http://gpu.local:8000/v1/models');
      return new Response(JSON.stringify({
        data: [{ id: 'Qwen/Qwen3-Coder-30B', max_model_len: 65536 }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  assert.equal(vllm.provider, 'vllm');
  assert.equal(vllm.baseUrl, 'http://gpu.local:8000/v1');
  assert.equal(vllm.model, 'Qwen/Qwen3-Coder-30B');
  assert.equal(vllm.apiKey, '');
  assert.equal(vllm.contextLimit, 65536);

  // 4. discoverOpenAiModel throws clearly on empty list
  await assert.rejects(
    discoverOpenAiModel('http://localhost:8000/v1', {
      fetchImpl: async () => new Response(JSON.stringify({ data: [] }), { status: 200 }),
    }),
    /No models returned/,
  );
});

test('createAgentSession runs multi-round tool calls on OpenRouter with exact server-reported USD cost', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-or-session-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'hello.txt'), 'world-from-file\n');

  const seenCalls = [];
  let round = 0;
  const session = createAgentSession({
    workspace: dir,
    provider: 'openrouter',
    modelName: 'anthropic/claude-sonnet-4',
    baseUrl: 'https://openrouter.ai/api/v1',
    key: 'sk-or-v1-secretkey12345678901234567890',
    initialEffort: 'high',
    fetchImpl: async (url, opts) => {
      round++;
      seenCalls.push({ url, headers: opts.headers, body: JSON.parse(opts.body) });
      if (round === 1) {
        return makeOpenAiSse([
          {
            choices: [{
              delta: {
                tool_calls: [{
                  index: 0,
                  id: 'call_read_1',
                  type: 'function',
                  function: { name: 'read_file', arguments: '{"path":"hello.txt"}' },
                }],
              },
              finish_reason: 'tool_calls',
            }],
            usage: { prompt_tokens: 500, completion_tokens: 50, total_tokens: 550, cost: 0.002 },
          },
          '[DONE]',
        ]);
      }
      return makeOpenAiSse([
        { choices: [{ delta: { content: 'The file contains world-from-file.' }, finish_reason: 'stop' }] },
        {
          choices: [],
          usage: { prompt_tokens: 600, completion_tokens: 40, total_tokens: 640, cost: 0.003 },
        },
        '[DONE]',
      ]);
    },
  });

  const result = await session.turn([{ text: 'Read hello.txt' }]);
  assert.equal(result.rounds, 2);
  assert.equal(result.toolCalls, 1);
  assert.equal(result.replyText, 'The file contains world-from-file.');

  // Verify OpenRouter headers, reasoning effort, and tool result replay
  assert.equal(seenCalls[0].url, 'https://openrouter.ai/api/v1/chat/completions');
  assert.equal(seenCalls[0].headers['x-title'], 'Neon Relay');
  assert.equal(seenCalls[0].headers.authorization, 'Bearer sk-or-v1-secretkey12345678901234567890');
  assert.deepEqual(seenCalls[0].body.reasoning, { effort: 'high' });
  const toolMsg = seenCalls[1].body.messages.find(m => m.role === 'tool');
  assert.equal(toolMsg.tool_call_id, 'call_read_1');
  assert.match(toolMsg.content, /world-from-file/);

  // Exact USD cost accumulated from OpenRouter without needing manual pricing env vars
  const usage = session.getUsage();
  assert.equal(usage.requests, 2);
  assert.equal(usage.inputTokens, 1100);
  assert.equal(usage.outputTokens, 90);
  assert.ok(Math.abs(usage.costUsd - 0.005) < 1e-9);
});

test('createAgentSession works with unauthenticated local vLLM, handles stream_options fallback, and audits reasoning', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-vllm-session-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const auditPath = join(dir, 'audit.jsonl');
  const audit = createAuditLogger({ filePath: auditPath, sessionId: 'vllm-sess-1' });

  let attempts = 0;
  const seenHeaders = [];
  const seenBodies = [];
  const session = createAgentSession({
    workspace: dir,
    provider: 'vllm',
    modelName: 'Qwen/Qwen3-Coder',
    baseUrl: 'http://localhost:8000/v1',
    key: '',
    contextLimit: 32768,
    audit,
    fetchImpl: async (_url, opts) => {
      attempts++;
      seenHeaders.push(opts.headers);
      const body = JSON.parse(opts.body);
      seenBodies.push(body);
      // Simulate an older vLLM server rejecting stream_options on first attempt
      if (attempts === 1 && body.stream_options) {
        return new Response(JSON.stringify({ error: { message: 'Unknown field: stream_options' } }), { status: 400 });
      }
      return makeOpenAiSse([
        { choices: [{ delta: { reasoning_content: 'Inspecting prompt.' } }] },
        { choices: [{ delta: { content: 'Hello from local vLLM!' }, finish_reason: 'stop' }] },
        '[DONE]',
      ]);
    },
  });

  const streamed = [];
  const result = await session.turn([{ text: 'Say hi' }], undefined, {}, {
    onStreamText: chunk => streamed.push(chunk),
  });
  assert.equal(attempts, 2);
  assert.equal(seenHeaders[0].authorization, undefined);
  assert.equal(seenBodies[1].stream_options, undefined);
  assert.equal(result.replyText, 'Hello from local vLLM!');
  assert.equal(streamed.join(''), 'Hello from local vLLM!\n');
  assert.equal(session.contextLimit, 32768);

  await audit.close({ exitReason: 'normal' });
  const events = parseAuditJsonl(await readFile(auditPath, 'utf8'));
  const modelResp = events.find(e => e.type === 'model.response');
  assert.equal(modelResp.data.thoughts, 'Inspecting prompt.');
  assert.equal(modelResp.data.text, 'Hello from local vLLM!');
});

test('readLocalEnv loads ~/.neon/.env globally and lets repo-local .env override it', async t => {
  const tmp = await mkdtemp(join(tmpdir(), 'neon-env-home-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const fakeHome = join(tmp, 'home');
  const fakeRepo = join(tmp, 'repo');
  await mkdir(join(fakeHome, '.neon'), { recursive: true });
  await mkdir(fakeRepo, { recursive: true });

  await writeFile(join(fakeHome, '.neon', '.env'), 'GEMINI_API_KEY=from_home\nOPENROUTER_API_KEY=or_home\n');
  const fakeModuleUrl = pathToFileURL(join(fakeRepo, 'neon.mjs')).href;

  // Works globally from ~/.neon/.env even when no repo .env exists
  const globalOnly = await readLocalEnv(fakeModuleUrl, { homeDir: fakeHome });
  assert.equal(globalOnly.GEMINI_API_KEY, 'from_home');
  assert.equal(globalOnly.OPENROUTER_API_KEY, 'or_home');

  // Repo-local .env overrides matching keys while preserving other ~/.neon/.env keys
  await writeFile(join(fakeRepo, '.env'), 'GEMINI_API_KEY=from_repo\n');
  const merged = await readLocalEnv(fakeModuleUrl, { homeDir: fakeHome });
  assert.equal(merged.GEMINI_API_KEY, 'from_repo');
  assert.equal(merged.OPENROUTER_API_KEY, 'or_home');
});

test('OpenRouter Anthropic prompt caching attaches cache_control breakpoints, falls back on HTTP 400, and recovers from malformed tool-call JSON', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-or-cache-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'data.txt'), 'ok\n');

  const seenBodies = [];
  let callNum = 0;
  const session = createAgentSession({
    workspace: dir,
    provider: 'openrouter',
    modelName: 'anthropic/claude-sonnet-4',
    compactModel: 'google/gemini-2.5-flash',
    baseUrl: 'https://openrouter.ai/api/v1',
    key: 'sk-or-v1-testkey',
    fetchImpl: async (_url, opts) => {
      callNum++;
      const body = JSON.parse(opts.body);
      seenBodies.push(body);
      if (callNum === 1) {
        // Emit malformed JSON arguments for read_file; session should pass structured error back instead of crashing
        return makeOpenAiSse([
          {
            choices: [{
              delta: {
                tool_calls: [{
                  index: 0,
                  id: 'bad_call_1',
                  type: 'function',
                  function: { name: 'read_file', arguments: '{"path": "data.txt"' },
                }],
              },
              finish_reason: 'tool_calls',
            }],
          },
          '[DONE]',
        ]);
      }
      if (callNum === 2) {
        return makeOpenAiSse([
          { choices: [{ delta: { content: 'Recovered cleanly.' }, finish_reason: 'stop' }] },
          { choices: [], usage: { prompt_tokens: 200, completion_tokens: 20, total_tokens: 220 } },
          '[DONE]',
        ]);
      }
      // Compaction call should use compactModel
      return makeOpenAiSse([
        { choices: [{ delta: { content: 'Short summary.' }, finish_reason: 'stop' }] },
        '[DONE]',
      ]);
    },
  });

  const res = await session.turn([{ text: 'Read data.txt' }]);
  assert.equal(res.replyText, 'Recovered cleanly.');
  assert.equal(res.rounds, 2);

  // Prompt cache breakpoints attached to system message, last tool, and user message
  assert.deepEqual(seenBodies[0].messages[0].content[0].cache_control, { type: 'ephemeral' });
  assert.deepEqual(seenBodies[0].tools.at(-1).cache_control, { type: 'ephemeral' });
  assert.deepEqual(seenBodies[0].messages[1].content[0].cache_control, { type: 'ephemeral' });

  // Round 2 received the structured invalid-JSON tool error so the model could self-correct
  const errToolMsg = seenBodies[1].messages.find(m => m.role === 'tool');
  assert.match(errToolMsg.content, /Invalid JSON arguments.*Retry with valid JSON/i);

  // compactNow uses compactModel
  await session.compactNow();
  assert.equal(seenBodies[2].model, 'google/gemini-2.5-flash');
});

test('toOpenAiMessages preserves mid-turn steering text attached alongside functionResponse parts', () => {
  const contents = [
    { role: 'user', parts: [{ text: 'Check files' }] },
    { role: 'model', parts: [{ functionCall: { id: 'call_1', name: 'read_file', args: { path: 'a.txt' } } }] },
    {
      role: 'user',
      parts: [
        { functionResponse: { id: 'call_1', name: 'read_file', response: { text: 'abc' } } },
        { text: '[Mid-turn user steering]: Also inspect b.txt' },
      ],
    },
  ];
  const messages = toOpenAiMessages(contents, 'Sys');
  assert.equal(messages[3].role, 'tool');
  assert.equal(messages[3].tool_call_id, 'call_1');
  assert.equal(messages[4].role, 'user');
  assert.equal(messages[4].content, '[Mid-turn user steering]: Also inspect b.txt');
});

test('readOpenAiStream deduplicates OpenRouter reasoning fields, handles indexless tool chunks, and rejects premature EOF', async () => {
  // 1. OpenRouter sends both delta.reasoning and delta.reasoning_details with the same text
  const dupRes = makeOpenAiSse([
    {
      choices: [{
        delta: {
          reasoning: 'Step 1.',
          reasoning_details: [{ type: 'reasoning.text', text: 'Step 1.' }],
        },
      }],
    },
    { choices: [{ delta: { content: 'OK' }, finish_reason: 'stop' }] },
    '[DONE]',
  ]);
  const dupOut = await readOpenAiStream(dupRes, () => {}, () => {});
  assert.deepEqual(dupOut.parts, [
    { thought: true, text: 'Step 1.' },
    { text: 'OK' },
  ]);

  // 2. Indexless tool call continuation chunks append to the active tool call
  const idxRes = makeOpenAiSse([
    { choices: [{ delta: { tool_calls: [{ id: 'c_no_idx', function: { name: 'read_file', arguments: '{"path":' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ function: { arguments: '"a.txt"}' } }] }, finish_reason: 'tool_calls' }] },
    '[DONE]',
  ]);
  const idxOut = await readOpenAiStream(idxRes, () => {}, () => {});
  assert.deepEqual(idxOut.parts, [
    { functionCall: { id: 'c_no_idx', name: 'read_file', args: { path: 'a.txt' } } },
  ]);

  // 3. Premature EOF (neither finish_reason nor [DONE]) throws a retryable stream error
  const truncatedRes = makeOpenAiSse([
    { choices: [{ delta: { content: 'Partial reply cut off...' } }] },
  ]);
  await assert.rejects(
    readOpenAiStream(truncatedRes, () => {}, () => {}),
    /stream ended before the response was complete/i,
  );
});

test('toOpenAiMessages preserves multimodal inlineData attached alongside functionResponse parts', () => {
  const contents = [
    { role: 'user', parts: [{ text: 'Look at plot.png' }] },
    { role: 'model', parts: [{ functionCall: { id: 'call_plot', name: 'read_file', args: { path: 'plot.png' } } }] },
    {
      role: 'user',
      parts: [
        { functionResponse: { id: 'call_plot', name: 'read_file', response: { media: true, path: 'plot.png', mimeType: 'image/png' } } },
        { text: '[Attached media from read_file: plot.png (image/png, 24 bytes)]' },
        { inlineData: { mimeType: 'image/png', data: 'QUJD' } },
      ],
    },
  ];
  const messages = toOpenAiMessages(contents, 'Sys');
  assert.equal(messages[3].role, 'tool');
  assert.equal(messages[3].tool_call_id, 'call_plot');
  assert.equal(messages[4].role, 'user');
  assert.ok(Array.isArray(messages[4].content));
  assert.equal(messages[4].content[0].type, 'text');
  assert.equal(messages[4].content[1].type, 'image_url');
  assert.equal(messages[4].content[1].image_url.url, 'data:image/png;base64,QUJD');
});

test('readOpenAiStream captures reasoning_details summaries, merges indexless repeated-id tool chunks, preserves long raw malformed args, and attaches partialContent on drop', async () => {
  // 1. OpenRouter reasoning_details[].summary + indexless repeated-id continuation + repeated name
  const res = makeOpenAiSse([
    {
      choices: [{
        delta: {
          reasoning_details: [{ type: 'reasoning.summary', id: 'rs_1', summary: 'Check config first. ' }],
        },
      }],
    },
    {
      choices: [{
        delta: {
          reasoning_details: [{ type: 'reasoning.summary', id: 'rs_1', summary: 'Then read file.' }],
          tool_calls: [{ id: 'call_rep', function: { name: 'read_file', arguments: '{"path":' } }],
        },
      }],
    },
    {
      choices: [{
        delta: {
          tool_calls: [{ id: 'call_rep', function: { name: 'read_file', arguments: '"README.md"}' } }],
        },
        finish_reason: 'tool_calls',
      }],
    },
    '[DONE]',
  ]);
  const out = await readOpenAiStream(res, () => {}, () => {});
  assert.equal(out.parts[0].thought, true);
  assert.equal(out.parts[0].text, 'Check config first. Then read file.');
  assert.equal(out.reasoningDetails.length, 1);
  assert.equal(out.reasoningDetails[0].summary, 'Check config first. Then read file.');
  assert.deepEqual(out.parts[1], {
    functionCall: { id: 'call_rep', name: 'read_file', args: { path: 'README.md' } },
  });

  // 2. Malformed JSON arguments > 500 chars are preserved without 500-char truncation
  const bigBadJson = '{"payload":"' + 'x'.repeat(1200);
  const badRes = makeOpenAiSse([
    { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c_bad', function: { name: 'write_file', arguments: bigBadJson } }] }, finish_reason: 'tool_calls' }] },
    '[DONE]',
  ]);
  const badOut = await readOpenAiStream(badRes, () => {}, () => {});
  assert.equal(badOut.parts[0].functionCall.rawArgs, bigBadJson);
  assert.ok(badOut.parts[0].functionCall.invalidArgsError);

  // 3. Premature EOF attaches partialContent with streamed thoughts and visible text
  const dropRes = makeOpenAiSse([
    { choices: [{ delta: { reasoning: 'Thinking...' } }] },
    { choices: [{ delta: { content: 'Halfway answer' } }] },
  ]);
  await assert.rejects(
    readOpenAiStream(dropRes, () => {}, () => {}),
    err => {
      assert.ok(err.partialContent);
      assert.equal(err.partialContent.parts[0].text, 'Thinking...');
      assert.equal(err.partialContent.parts[1].text, 'Halfway answer');
      return true;
    },
  );

  // 4. Oversized malformed UTF-8 JSON arguments are truncated by byte budget and marked rawTruncated: true
  const multiByteBadJson = '{"emoji":"' + '😀'.repeat(20000);
  const bigBadRes = makeOpenAiSse([
    { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c_mb', function: { name: 'write_file', arguments: multiByteBadJson } }] }, finish_reason: 'tool_calls' }] },
    '[DONE]',
  ]);
  const bigBadOut = await readOpenAiStream(bigBadRes, () => {}, () => {});
  assert.equal(bigBadOut.parts[0].functionCall.rawTruncated, true);
  assert.ok(Buffer.byteLength(bigBadOut.parts[0].functionCall.rawArgs, 'utf8') <= 65536);
});

test('readOpenAiStream preserves interleaved reasoning/text order, captures unnamed tool calls, and toOpenAiMessages honors _auditCallId', async () => {
  // 1. Interleaved reasoning -> text -> reasoning -> text preserves exact part order
  const interleavedRes = makeOpenAiSse([
    { choices: [{ delta: { reasoning: 'Think A ' } }] },
    { choices: [{ delta: { reasoning: 'more.' } }] },
    { choices: [{ delta: { content: 'Say 1.' } }] },
    { choices: [{ delta: { reasoning: 'Think B.' } }] },
    { choices: [{ delta: { content: 'Say 2.' }, finish_reason: 'stop' }] },
    '[DONE]',
  ]);
  const interleaved = await readOpenAiStream(interleavedRes, () => {}, () => {});
  assert.deepEqual(interleaved.parts, [
    { thought: true, text: 'Think A more.' },
    { text: 'Say 1.' },
    { thought: true, text: 'Think B.' },
    { text: 'Say 2.' },
  ]);

  // 2. Unnamed tool call in SSE stream is preserved as malformed functionCall instead of dropped
  const unnamedSseRes = makeOpenAiSse([
    { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_empty', function: { name: '', arguments: '{"path":"a.txt"}' } }] }, finish_reason: 'tool_calls' }] },
    '[DONE]',
  ]);
  const unnamedSse = await readOpenAiStream(unnamedSseRes, () => {}, () => {});
  assert.equal(unnamedSse.parts.length, 1);
  assert.equal(unnamedSse.parts[0].functionCall.id, 'call_empty');
  assert.equal(unnamedSse.parts[0].functionCall.name, '');
  assert.match(unnamedSse.parts[0].functionCall.invalidArgsError, /without a function name/i);
  assert.equal(unnamedSse.parts[0].functionCall.rawArgs, '{"path":"a.txt"}');

  // 3. Unnamed tool call in non-streaming JSON response is also preserved
  const unnamedJsonRes = new Response(JSON.stringify({
    choices: [{
      message: {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'call_json_empty', type: 'function', function: { name: '   ', arguments: '{"x":1}' } }],
      },
      finish_reason: 'tool_calls',
    }],
  }), { status: 200, headers: { 'content-type': 'application/json' } });
  const unnamedJson = await readOpenAiStream(unnamedJsonRes, () => {}, () => {});
  assert.equal(unnamedJson.parts[0].functionCall.name, '');
  assert.match(unnamedJson.parts[0].functionCall.invalidArgsError, /without a function name/i);

  // 4. toOpenAiMessages aligns wire IDs with non-enumerable _auditCallId when provider omitted id
  const fc = { name: 'read_file', args: { path: 'a.txt' } };
  Object.defineProperty(fc, '_auditCallId', { value: 'call_1_1_0', enumerable: false });
  const fr = { name: 'read_file', response: { text: 'ok' } };
  Object.defineProperty(fr, '_auditCallId', { value: 'call_1_1_0', enumerable: false });
  const messages = toOpenAiMessages([
    { role: 'user', parts: [{ text: 'Read a.txt' }] },
    { role: 'model', parts: [{ functionCall: fc }] },
    { role: 'user', parts: [{ functionResponse: fr }] },
  ], 'Sys');
  assert.equal(messages[2].tool_calls[0].id, 'call_1_1_0');
  assert.equal(messages[3].tool_call_id, 'call_1_1_0');

  // 5. Duplicate provider call IDs in one round are deduplicated on the OpenAI wire via _auditCallId
  const dupFc1 = { id: 'dup', name: 'read_file', args: { path: 'a.txt' } };
  Object.defineProperty(dupFc1, '_auditCallId', { value: 'dup', enumerable: false });
  const dupFc2 = { id: 'dup', name: 'read_file', args: { path: 'b.txt' } };
  Object.defineProperty(dupFc2, '_auditCallId', { value: 'call_1_1_1', enumerable: false });
  const dupFr1 = { id: 'dup', name: 'read_file', response: { text: 'A' } };
  Object.defineProperty(dupFr1, '_auditCallId', { value: 'dup', enumerable: false });
  const dupFr2 = { id: 'dup', name: 'read_file', response: { text: 'B' } };
  Object.defineProperty(dupFr2, '_auditCallId', { value: 'call_1_1_1', enumerable: false });
  const dupMsgs = toOpenAiMessages([
    { role: 'user', parts: [{ text: 'Read both' }] },
    { role: 'model', parts: [{ functionCall: dupFc1 }, { functionCall: dupFc2 }] },
    { role: 'user', parts: [{ functionResponse: dupFr1 }, { functionResponse: dupFr2 }] },
  ], 'Sys');
  assert.deepEqual(dupMsgs[2].tool_calls.map(tc => tc.id), ['dup', 'call_1_1_1']);
  assert.equal(dupMsgs[3].tool_call_id, 'dup');
  assert.equal(dupMsgs[4].tool_call_id, 'call_1_1_1');
});

test('readOpenAiStream resets idleTimeoutMs on incoming chunks and aborts stalled streams with TimeoutError', async () => {
  const enc = new TextEncoder();
  // 1. Active stream exceeding idleTimeoutMs overall succeeds
  const { readable: activeReadable, writable: activeWritable } = new TransformStream();
  const activeWriter = activeWritable.getWriter();
  const out = [];
  const activePromise = readOpenAiStream(
    new Response(activeReadable, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    t => out.push(t),
    () => {},
    { idleTimeoutMs: 70 },
  );
  await activeWriter.write(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: 'A' } }] })}\n\n`));
  await new Promise(r => setTimeout(r, 35));
  await activeWriter.write(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: 'B' } }] })}\n\n`));
  await new Promise(r => setTimeout(r, 35));
  await activeWriter.write(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: 'C' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`));
  await activeWriter.close();
  await activePromise;
  assert.equal(out.join(''), 'ABC');

  // 2. Stalled stream throws TimeoutError and attaches partialContent
  const { readable: stallReadable, writable: stallWritable } = new TransformStream();
  const stallWriter = stallWritable.getWriter();
  let onTimeoutCalled = false;
  const stallPromise = readOpenAiStream(
    new Response(stallReadable, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    () => {},
    () => {},
    { idleTimeoutMs: 50, onTimeout: () => { onTimeoutCalled = true; } },
  );
  await stallWriter.write(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: 'partial' } }] })}\n\n`));
  await assert.rejects(
    stallPromise,
    err => {
      assert.equal(err.name, 'TimeoutError');
      assert.equal(err.timeoutKind, 'stream_idle');
      assert.equal(err.partialContent?.parts?.[0]?.text, 'partial');
      return true;
    },
  );
  assert.equal(onTimeoutCalled, true);
});

test('readOpenAiStream bounds stalled JSON/error bodies, keepalive-only streams, and preserves structured error metadata', async () => {
  const enc = new TextEncoder();

  // 1. Stalled non-OK error body times out cleanly
  const { readable: errReadable } = new TransformStream();
  await assert.rejects(
    readOpenAiStream(
      new Response(errReadable, { status: 401, headers: { 'content-type': 'application/json' } }),
      () => {},
      () => {},
      { idleTimeoutMs: 40 },
    ),
    err => err.name === 'TimeoutError' && err.timeoutKind === 'stream_idle',
  );

  // 2. Stalled HTTP 200 application/json body times out cleanly
  const { readable: jsonReadable } = new TransformStream();
  await assert.rejects(
    readOpenAiStream(
      new Response(jsonReadable, { status: 200, headers: { 'content-type': 'application/json' } }),
      () => {},
      () => {},
      { idleTimeoutMs: 40 },
    ),
    err => err.name === 'TimeoutError' && err.timeoutKind === 'stream_idle',
  );

  // 3. Keepalive-only SSE stream aborts on progressTimeoutMs
  const { readable: kaReadable, writable: kaWritable } = new TransformStream();
  const kaWriter = kaWritable.getWriter();
  const kaInterval = setInterval(() => {
    kaWriter.write(enc.encode(': keepalive\n\n')).catch(() => {});
  }, 15);
  try {
    await assert.rejects(
      readOpenAiStream(
        new Response(kaReadable, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
        () => {},
        () => {},
        { idleTimeoutMs: 50, progressTimeoutMs: 65 },
      ),
      err => err.name === 'TimeoutError' && err.timeoutKind === 'stream_progress',
    );
  } finally {
    clearInterval(kaInterval);
    kaWriter.close().catch(() => {});
  }

  // 4. Structured SSE error preserves status and providerCode
  const errSse = `data: ${JSON.stringify({ error: { code: 503, type: 'server_error', message: 'Upstream busy' } })}\n\n`;
  await assert.rejects(
    readOpenAiStream(
      new Response(errSse, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
      () => {},
      () => {},
    ),
    err => err.status === 503 && err.providerCode === 503 && err.providerType === 'server_error',
  );
});
