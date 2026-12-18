import assert from 'node:assert/strict';
import test from 'node:test';
import { readGeminiStream, streamedReply } from './gemini-stream.mjs';

const event = candidate => 'data: ' + JSON.stringify({ candidates: [candidate] }) + '\r\n\r\n';

test('streams visible UTF-8 text before completion and preserves signed tool calls', async () => {
  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  const output = [];
  const firstText = Promise.withResolvers();
  const result = readGeminiStream(new Response(readable), text => {
    output.push(text);
    firstText.resolve();
  });
  const parts = [{ thought: true, text: 'thinking' }, { text: 'café' }];
  const bytes = Buffer.from(': heartbeat\r\n\r\n' + event({ content: { parts } }));
  for (const byte of bytes) await writer.write(Uint8Array.of(byte));
  await firstText.promise;
  assert.deepEqual(output, ['café']);

  const call = { functionCall: { name: 'read_file', args: { path: 'example' } }, thoughtSignature: 'sig' };
  await writer.write(Buffer.from(event({ content: { parts: [call] } }) + event({ finishReason: 'STOP' })));
  await writer.close();
  assert.deepEqual(await result, { role: 'model', parts: [...parts, call] });
  assert.deepEqual(output, ['café']);
});

test('rejects unfinished tool calls and surfaces API errors', async () => {
  const call = { functionCall: { name: 'list_directory', args: { path: '.' } } };
  const partial = event({ content: { parts: [call] } });
  for (const [body, message] of [
    [partial, /before the response was complete/],
    [partial + 'data: {', /during an event/],
    [partial + event({ finishReason: 'MAX_TOKENS' }), /MAX_TOKENS/],
    ['data: {"error":{"message":"overloaded"}}\n\n', /overloaded/],
    ['data: {"promptFeedback":{"blockReason":"SAFETY"}}\n\n', /SAFETY/],
  ]) {
    await assert.rejects(readGeminiStream(new Response(body), assert.fail), message);
  }
});

test('reads token usage from a separate metadata event after the final text', async () => {
  const body = event({ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }) +
    'data: {"usageMetadata":{"promptTokenCount":400,"candidatesTokenCount":1}}\n\n';
  const usage = {};
  await readGeminiStream(new Response(body), () => {}, update => Object.assign(usage, update));
  assert.deepEqual(usage, { promptTokenCount: 400, candidatesTokenCount: 1 });
});

test('redacts a key across chunks while streaming ordinary text immediately', () => {
  let output = '';
  const reply = streamedReply('secret', text => { output += text; });
  reply.append('hello sec');
  assert.equal(output, 'hello ');
  reply.append('ret!\n');
  reply.finish();
  reply.finish();
  assert.equal(output, 'hello [redacted]!\n');
});

test('readGeminiStream attaches partialContent and finishReason when a stream is interrupted or stops on MAX_TOKENS with tool calls', async () => {
  const sseBody = [
    `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ thought: true, text: 'Plan A' }, { text: 'Partial visible' }] } }] })}\n\n`,
    `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ functionCall: { name: 'read_file', args: { path: 'a.txt' } } }] }, finishReason: 'MAX_TOKENS' }] })}\n\n`,
  ].join('');
  const response = new Response(sseBody, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  await assert.rejects(
    readGeminiStream(response, () => {}, () => {}),
    err => {
      assert.equal(err.finishReason, 'MAX_TOKENS');
      assert.ok(err.partialContent);
      assert.equal(err.partialContent.parts.length, 3);
      assert.equal(err.partialContent.parts[0].text, 'Plan A');
      assert.equal(err.partialContent.parts[1].text, 'Partial visible');
      return true;
    },
  );
});

test('readGeminiStream resets idleTimeoutMs on every chunk and aborts genuinely stalled streams with TimeoutError', async () => {
  // 1. Active stream whose total runtime exceeds idleTimeoutMs succeeds because chunks keep arriving
  const { readable: activeReadable, writable: activeWritable } = new TransformStream();
  const activeWriter = activeWritable.getWriter();
  const activeOut = [];
  const activePromise = readGeminiStream(
    new Response(activeReadable),
    text => activeOut.push(text),
    () => {},
    { idleTimeoutMs: 70 },
  );
  const enc = new TextEncoder();
  await activeWriter.write(enc.encode(event({ content: { parts: [{ thought: true, text: 't1' }] } })));
  await new Promise(r => setTimeout(r, 35));
  await activeWriter.write(enc.encode(': keepalive\r\n\r\n'));
  await new Promise(r => setTimeout(r, 35));
  await activeWriter.write(enc.encode(event({ content: { parts: [{ text: 'alive' }] }, finishReason: 'STOP' })));
  await activeWriter.close();
  const activeRes = await activePromise;
  assert.deepEqual(activeOut, ['alive']);
  assert.equal(activeRes.parts.length, 2);

  // 2. Stalled stream aborts with TimeoutError, calls onTimeout, and preserves partialContent
  const { readable: stallReadable, writable: stallWritable } = new TransformStream();
  const stallWriter = stallWritable.getWriter();
  let timedOutErr = null;
  const stallPromise = readGeminiStream(
    new Response(stallReadable),
    () => {},
    () => {},
    { idleTimeoutMs: 50, onTimeout: err => { timedOutErr = err; } },
  );
  await stallWriter.write(enc.encode(event({ content: { parts: [{ thought: true, text: 'before stall' }] } })));
  await assert.rejects(
    stallPromise,
    err => {
      assert.equal(err.name, 'TimeoutError');
      assert.equal(err.timeoutKind, 'stream_idle');
      assert.equal(err.code, 'UND_ERR_BODY_TIMEOUT');
      assert.match(err.message, /stream stalled/i);
      assert.ok(err.partialContent);
      assert.equal(err.partialContent.parts[0].text, 'before stall');
      return true;
    },
  );
  assert.ok(timedOutErr && timedOutErr.name === 'TimeoutError');
});

test('readGeminiStream bounds stalled error bodies, keepalive-only zombies, and preserves structured SSE error metadata', async () => {
  const enc = new TextEncoder();

  // 1. Stalled non-OK error response body aborts with TimeoutError instead of hanging
  const { readable: errReadable } = new TransformStream();
  await assert.rejects(
    readGeminiStream(new Response(errReadable, { status: 403 }), () => {}, () => {}, { idleTimeoutMs: 40 }),
    err => err.name === 'TimeoutError' && err.timeoutKind === 'stream_idle',
  );

  // 2. Keepalive-only stream triggers progressTimeoutMs (stream_progress)
  const { readable: kaReadable, writable: kaWritable } = new TransformStream();
  const kaWriter = kaWritable.getWriter();
  const kaInterval = setInterval(() => {
    kaWriter.write(enc.encode(': keepalive\r\n\r\n')).catch(() => {});
  }, 15);
  try {
    await assert.rejects(
      readGeminiStream(new Response(kaReadable), () => {}, () => {}, { idleTimeoutMs: 50, progressTimeoutMs: 65 }),
      err => err.name === 'TimeoutError' && err.timeoutKind === 'stream_progress',
    );
  } finally {
    clearInterval(kaInterval);
    kaWriter.close().catch(() => {});
  }

  // 3. Structured SSE error preserves status, providerCode, and providerStatus
  const errSse = `data: ${JSON.stringify({ error: { code: 503, status: 'UNAVAILABLE', message: 'Try again later.' } })}\n\n`;
  await assert.rejects(
    readGeminiStream(new Response(errSse), () => {}, () => {}),
    err => {
      assert.equal(err.message, 'Try again later.');
      assert.equal(err.status, 503);
      assert.equal(err.providerCode, 503);
      assert.equal(err.providerStatus, 'UNAVAILABLE');
      return true;
    },
  );
});
