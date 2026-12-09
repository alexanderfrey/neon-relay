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
