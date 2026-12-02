import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAgentSession, createRedactor } from './agent.mjs';
import { createAuditLogger, parseAuditJsonl } from './audit.mjs';
import { buildQuestionKeyboard, createTelegramApi, createTelegramRelay, parseAllowedUsers, splitTelegramText } from './telegram.mjs';

function makeSseResponse(events) {
  const body = events.map(e => `data: ${JSON.stringify(e)}\n\n`).join('');
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

function createFakeTelegramApi() {
  let nextMessageId = 100;
  const sent = [];
  const edits = [];
  const markupEdits = [];
  const callbacks = [];
  const actions = [];
  const files = new Map();

  const api = {
    sent,
    edits,
    markupEdits,
    callbacks,
    actions,
    files,
    async getMe() {
      return { id: 999, username: 'neon_test_bot', first_name: 'Neon' };
    },
    async sendMessage(chatId, text, extra = {}) {
      const msg = { message_id: ++nextMessageId, chat: { id: chatId }, text, extra };
      sent.push(msg);
      return [msg];
    },
    async editMessageText(chatId, messageId, text, extra = {}) {
      edits.push({ chatId, messageId, text, extra });
      return { message_id: messageId, text };
    },
    async editMessageReplyMarkup(chatId, messageId, replyMarkup) {
      markupEdits.push({ chatId, messageId, replyMarkup });
      return { message_id: messageId };
    },
    async sendChatAction(chatId, action = 'typing') {
      actions.push({ chatId, action });
    },
    async answerCallbackQuery(callbackQueryId, text = '') {
      callbacks.push({ callbackQueryId, text });
    },
    async getFile(fileId) {
      const entry = files.get(fileId);
      if (!entry) throw Error('File not found');
      return { file_path: entry.path };
    },
    async downloadFile(filePath) {
      for (const entry of files.values()) {
        if (entry.path === filePath) return entry.bytes;
      }
      throw Error('Missing file bytes');
    },
  };
  return api;
}

test('parseAllowedUsers parses comma/space-separated numeric IDs and rejects invalid values', () => {
  const users = parseAllowedUsers(['12345, 67890', ' 111  222 ']);
  assert.deepEqual([...users], ['12345', '67890', '111', '222']);
  assert.equal(parseAllowedUsers([]).size, 0);
  assert.throws(() => parseAllowedUsers(['not-a-number']), /Invalid Telegram user ID/);
});

test('splitTelegramText splits cleanly on paragraph/line boundaries under the limit', () => {
  assert.deepEqual(splitTelegramText(''), []);
  assert.deepEqual(splitTelegramText('hello', 100), ['hello']);

  const paraOne = 'Paragraph one with enough text to fill most of the first message.';
  const text = paraOne + '\n\n' + 'Line two '.repeat(20) + '\n\n' + 'X'.repeat(250);
  const chunks = splitTelegramText(text, 100);
  assert.ok(chunks.length >= 4);
  for (const chunk of chunks) {
    assert.ok(chunk.length > 0 && chunk.length <= 100);
  }
  assert.equal(chunks[0], paraOne);
});

test('relay enforces setup mode and user allowlist before running any tasks', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-tg-auth-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  let modelCalled = false;
  const session = createAgentSession({
    workspace: dir,
    key: 'TEST_GEMINI_KEY',
    fetchImpl: async () => { modelCalled = true; throw Error('should not be called'); },
  });

  // 1. Empty allowlist -> setup/pairing mode reports user ID without executing
  const apiPairing = createFakeTelegramApi();
  const pairingRelay = createTelegramRelay({
    api: apiPairing,
    session,
    allowedUsers: new Set(),
    log: () => {},
    statusThrottleMs: 0,
    typingIntervalMs: 0,
  });
  await pairingRelay.handleUpdate({
    update_id: 1,
    message: { chat: { id: 500 }, from: { id: 777001, username: 'alice' }, text: 'run ls' },
  });
  assert.equal(modelCalled, false);
  assert.match(apiPairing.sent[0].text, /setup mode/i);
  assert.match(apiPairing.sent[0].text, /777001/);

  // 2. Populated allowlist -> blocks other users
  const apiAuth = createFakeTelegramApi();
  const authRelay = createTelegramRelay({
    api: apiAuth,
    session,
    allowedUsers: new Set(['777001']),
    log: () => {},
    statusThrottleMs: 0,
    typingIntervalMs: 0,
  });
  await authRelay.handleUpdate({
    update_id: 2,
    message: { chat: { id: 501 }, from: { id: 888999, username: 'mallory' }, text: 'rm -rf /' },
  });
  await authRelay.handleUpdate({
    update_id: 3,
    callback_query: { id: 'cb1', from: { id: 888999 }, data: 'fb:1:good' },
  });
  assert.equal(modelCalled, false);
  assert.match(apiAuth.sent[0].text, /Unauthorized/);
  assert.equal(apiAuth.callbacks[0].text, 'Unauthorized.');
});

test('relay runs a shell turn, redacts bot tokens, posts feedback buttons, and logs annotations to audit', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-tg-turn-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const geminiKey = 'FAKE_GEMINI_KEY_12345';
  const botToken = '123456789:AAFakeTelegramToken_abcdefghijklmno';
  const redact = createRedactor([geminiKey, botToken]);
  const auditPath = join(dir, 'audit.jsonl');
  const audit = createAuditLogger({ filePath: auditPath, sessionId: 'tg-sess-1', redact });

  let round = 0;
  const session = createAgentSession({
    workspace: dir,
    key: geminiKey,
    redact,
    audit,
    initialAutoApprove: true,
    fetchImpl: async () => {
      round++;
      if (round === 1) {
        return makeSseResponse([
          {
            candidates: [{
              content: {
                role: 'model',
                parts: [
                  { thought: true, text: 'Run echo to check output.' },
                  { functionCall: { id: 'call_1', name: 'shell', args: { command: 'printf "hello-from-shell"' } } },
                ],
              },
              finishReason: 'STOP',
            }],
            usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 20 },
          },
        ]);
      }
      return makeSseResponse([
        {
          candidates: [{
            content: {
              role: 'model',
              parts: [{ text: `Done! Output was hello-from-shell (token leak test: ${botToken}).` }],
            },
            finishReason: 'STOP',
          }],
          usageMetadata: { promptTokenCount: 80, candidatesTokenCount: 15 },
        },
      ]);
    },
  });

  const api = createFakeTelegramApi();
  const relay = createTelegramRelay({
    api,
    session,
    audit,
    allowedUsers: new Set(['42']),
    redact,
    log: () => {},
    statusThrottleMs: 0,
    typingIntervalMs: 0,
  });

  await relay.handleUpdate({
    update_id: 10,
    message: { chat: { id: 42 }, from: { id: 42, username: 'alex' }, text: 'Run a quick shell check' },
  });
  await relay.turnQueue.waitForIdle();

  // Status message + final reply with feedback inline keyboard
  const finalMsg = api.sent.at(-1);
  assert.match(finalMsg.text, /hello-from-shell/);
  assert.equal(finalMsg.text.includes(botToken), false);
  assert.match(finalMsg.text, /\[redacted\]/);
  assert.deepEqual(finalMsg.extra.reply_markup.inline_keyboard[0].map(b => b.callback_data), [
    'fb:1:good',
    'fb:1:bad',
  ]);

  // Tap 👍 Good button
  await relay.handleUpdate({
    update_id: 11,
    callback_query: {
      id: 'cb-good',
      from: { id: 42 },
      data: 'fb:1:good',
      message: { chat: { id: 42 }, message_id: finalMsg.message_id },
    },
  });
  assert.match(api.callbacks[0].text, /Tagged turn #1 as "good"/);
  assert.equal(api.markupEdits.length, 1);

  await audit.close({ exitReason: 'normal' });
  const rawAudit = await readFile(auditPath, 'utf8');
  assert.equal(rawAudit.includes(botToken), false);
  assert.equal(rawAudit.includes(geminiKey), false);

  const events = parseAuditJsonl(rawAudit);
  const types = events.map(e => e.type);
  assert.ok(types.includes('turn.start'));
  assert.ok(types.includes('tool.call'));
  assert.ok(types.includes('tool.approval'));
  assert.ok(types.includes('tool.result'));
  assert.ok(types.includes('turn.end'));
  assert.ok(types.includes('turn.annotation'));
  const annotation = events.find(e => e.type === 'turn.annotation');
  assert.equal(annotation.data.label, 'good');
  assert.equal(annotation.turnId, 1);
});

test('relay prompts with inline approval buttons in confirm mode and handles approve/decline', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-tg-approve-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  let round = 0;
  let secondRequestBody = null;
  const session = createAgentSession({
    workspace: dir,
    key: 'TEST_KEY',
    initialAutoApprove: false,
    fetchImpl: async (_url, opts) => {
      round++;
      if (round === 1) {
        return makeSseResponse([{
          candidates: [{
            content: {
              role: 'model',
              parts: [{ functionCall: { id: 'sh1', name: 'shell', args: { command: 'echo approved-ok' } } }],
            },
            finishReason: 'STOP',
          }],
        }]);
      }
      secondRequestBody = JSON.parse(opts.body);
      return makeSseResponse([{
        candidates: [{
          content: { role: 'model', parts: [{ text: 'Command finished.' }] },
          finishReason: 'STOP',
        }],
      }]);
    },
  });

  const api = createFakeTelegramApi();
  const relay = createTelegramRelay({
    api,
    session,
    allowedUsers: new Set(['42']),
    log: () => {},
    statusThrottleMs: 0,
    typingIntervalMs: 0,
  });

  await relay.handleUpdate({
    update_id: 20,
    message: { chat: { id: 42 }, from: { id: 42 }, text: 'echo something' },
  });

  // Wait until the approval prompt is sent
  for (let i = 0; i < 50 && relay.pendingApprovals.size === 0; i++) {
    await new Promise(r => setTimeout(r, 10));
  }
  assert.equal(relay.pendingApprovals.size, 1);
  const approvalMsg = api.sent.find(m => m.text.includes('Run shell command'));
  assert.ok(approvalMsg);
  const runButtonData = approvalMsg.extra.reply_markup.inline_keyboard[0][0].callback_data;
  assert.match(runButtonData, /^ap:[a-z0-9-]+:y$/);

  // User taps "✅ Run"
  await relay.handleUpdate({
    update_id: 21,
    callback_query: { id: 'cb-approve', from: { id: 42 }, data: runButtonData },
  });
  await relay.turnQueue.waitForIdle();

  assert.equal(api.sent.at(-1).text, 'Command finished.');
  const toolRespPart = secondRequestBody.contents.at(-1).parts[0].functionResponse;
  assert.equal(toolRespPart.response.exitCode, 0);
  assert.equal(toolRespPart.response.stdout, 'approved-ok\n');
});

test('relay downloads Telegram voice notes and passes audio inlineData to Gemini, plus handles slash commands', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-tg-voice-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  let capturedRequest = null;
  const session = createAgentSession({
    workspace: dir,
    key: 'TEST_KEY',
    fetchImpl: async (_url, opts) => {
      capturedRequest = JSON.parse(opts.body);
      return makeSseResponse([{
        candidates: [{
          content: { role: 'model', parts: [{ text: 'Heard your voice note.' }] },
          finishReason: 'STOP',
        }],
      }]);
    },
  });

  const api = createFakeTelegramApi();
  api.files.set('voice-file-1', { path: 'voice/file_1.oga', bytes: Buffer.from('OggS-fake-opus-audio') });
  const relay = createTelegramRelay({
    api,
    session,
    allowedUsers: new Set(['42']),
    log: () => {},
    statusThrottleMs: 0,
    typingIntervalMs: 0,
  });

  // Slash commands work immediately
  await relay.handleUpdate({
    update_id: 30,
    message: { chat: { id: 42 }, from: { id: 42 }, text: '/effort@neon_test_bot high' },
  });
  assert.equal(session.getEffort(), 'high');
  assert.match(api.sent.at(-1).text, /Effort level set to high/);

  await relay.handleUpdate({
    update_id: 31,
    message: { chat: { id: 42 }, from: { id: 42 }, text: '/auto off' },
  });
  assert.equal(session.getAutoApprove(), false);

  // Voice message
  await relay.handleUpdate({
    update_id: 32,
    message: {
      chat: { id: 42 },
      from: { id: 42 },
      voice: { file_id: 'voice-file-1', file_size: 20, mime_type: 'audio/ogg' },
    },
  });
  await relay.turnQueue.waitForIdle();

  const userParts = capturedRequest.contents[0].parts;
  assert.equal(userParts[1].inlineData.mimeType, 'audio/ogg');
  assert.equal(Buffer.from(userParts[1].inlineData.data, 'base64').toString('utf8'), 'OggS-fake-opus-audio');
  assert.equal(api.sent.at(-1).text, 'Heard your voice note.');
});

test('createTelegramApi redacts bot token from error messages', async () => {
  const token = '987654321:AASecretTokenValue_1234567890abcdef';
  const api = createTelegramApi(token, {
    redact: s => s.replaceAll(token, '[redacted]'),
    fetchImpl: async url => {
      throw Error(`connect failed to ${url}`);
    },
  });
  await assert.rejects(api.getMe(), err => {
    assert.equal(err.message.includes(token), false);
    assert.match(err.message, /\[redacted\]/);
    return true;
  });
});

test('relay supports toggling 👍/👎 feedback buttons with /feedback and initialFeedbackButtons', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-tg-fb-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const auditPath = join(dir, 'audit.jsonl');
  const audit = createAuditLogger({ filePath: auditPath, sessionId: 'tg-fb-1' });
  const session = createAgentSession({
    workspace: dir,
    key: 'TEST_KEY',
    audit,
    fetchImpl: async () => makeSseResponse([{
      candidates: [{
        content: { role: 'model', parts: [{ text: 'Reply text.' }] },
        finishReason: 'STOP',
      }],
    }]),
  });

  const api = createFakeTelegramApi();
  const relay = createTelegramRelay({
    api,
    session,
    audit,
    allowedUsers: new Set(['42']),
    initialFeedbackButtons: false,
    log: () => {},
    statusThrottleMs: 0,
    typingIntervalMs: 0,
  });

  assert.equal(relay.feedbackButtons, false);

  // First turn: buttons disabled at startup
  await relay.handleUpdate({
    update_id: 40,
    message: { chat: { id: 42 }, from: { id: 42 }, text: 'hi' },
  });
  await relay.turnQueue.waitForIdle();
  assert.equal(api.sent.at(-1).extra?.reply_markup, undefined);

  // Toggle on with /feedback
  await relay.handleUpdate({
    update_id: 41,
    message: { chat: { id: 42 }, from: { id: 42 }, text: '/feedback' },
  });
  assert.equal(relay.feedbackButtons, true);
  assert.match(api.sent.at(-1).text, /Feedback buttons enabled/);

  // Second turn: buttons appear
  await relay.handleUpdate({
    update_id: 42,
    message: { chat: { id: 42 }, from: { id: 42 }, text: 'second' },
  });
  await relay.turnQueue.waitForIdle();
  assert.ok(api.sent.at(-1).extra?.reply_markup?.inline_keyboard);

  // Turn off explicitly with /feedback off
  await relay.handleUpdate({
    update_id: 43,
    message: { chat: { id: 42 }, from: { id: 42 }, text: '/feedback off' },
  });
  assert.equal(relay.feedbackButtons, false);
  assert.match(api.sent.at(-1).text, /Feedback buttons disabled/);

  await audit.close({ exitReason: 'normal' });
});

test('createAgentSession runs more than 24 tool rounds without a round limit', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-rounds-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const totalToolRounds = 26;
  let round = 0;
  const session = createAgentSession({
    workspace: dir,
    key: 'TEST_KEY',
    fetchImpl: async () => {
      round++;
      if (round <= totalToolRounds) {
        return makeSseResponse([{
          candidates: [{
            content: {
              role: 'model',
              parts: [{ functionCall: { id: `call_${round}`, name: 'list_directory', args: { path: '.' } } }],
            },
            finishReason: 'STOP',
          }],
        }]);
      }
      return makeSseResponse([{
        candidates: [{
          content: { role: 'model', parts: [{ text: `Completed after ${round} rounds.` }] },
          finishReason: 'STOP',
        }],
      }]);
    },
  });

  const result = await session.turn([{ text: 'inspect repeatedly' }]);
  assert.equal(result.rounds, totalToolRounds + 1);
  assert.equal(result.toolCalls, totalToolRounds);
  assert.equal(result.replyText, `Completed after ${totalToolRounds + 1} rounds.`);
});

test('buildQuestionKeyboard places short options on one row and stacks longer options', () => {
  assert.equal(buildQuestionKeyboard('abc', []), null);

  const shortTwo = buildQuestionKeyboard('abc', ['Yes', 'No']);
  assert.equal(shortTwo.inline_keyboard.length, 1);
  assert.deepEqual(shortTwo.inline_keyboard[0], [
    { text: 'Yes', callback_data: 'uq:abc:0' },
    { text: 'No', callback_data: 'uq:abc:1' },
  ]);

  const longOpts = buildQuestionKeyboard('abc', [
    'Migrate to PostgreSQL with connection pooling',
    'Keep SQLite for single-node deployments',
  ]);
  assert.equal(longOpts.inline_keyboard.length, 2);
  assert.equal(longOpts.inline_keyboard[0][0].callback_data, 'uq:abc:0');
  assert.equal(longOpts.inline_keyboard[1][0].callback_data, 'uq:abc:1');
});

test('relay renders ask_user questions as Telegram inline buttons and handles button taps', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-tg-ask-btn-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const auditPath = join(dir, 'audit.jsonl');
  const audit = createAuditLogger({ filePath: auditPath, sessionId: 'tg-ask-1' });

  let round = 0;
  let secondRequestBody = null;
  const session = createAgentSession({
    workspace: dir,
    key: 'TEST_KEY',
    audit,
    fetchImpl: async (_url, opts) => {
      round++;
      if (round === 1) {
        return makeSseResponse([{
          candidates: [{
            content: {
              role: 'model',
              parts: [{
                functionCall: {
                  id: 'ask_1',
                  name: 'ask_user',
                  args: {
                    question: 'Which database should I configure?',
                    options: ['PostgreSQL', 'SQLite'],
                  },
                },
              }],
            },
            finishReason: 'STOP',
          }],
        }]);
      }
      secondRequestBody = JSON.parse(opts.body);
      return makeSseResponse([{
        candidates: [{
          content: { role: 'model', parts: [{ text: 'Configured SQLite as requested.' }] },
          finishReason: 'STOP',
        }],
      }]);
    },
  });

  const api = createFakeTelegramApi();
  const relay = createTelegramRelay({
    api,
    session,
    audit,
    allowedUsers: new Set(['42']),
    log: () => {},
    statusThrottleMs: 0,
    typingIntervalMs: 0,
  });

  await relay.handleUpdate({
    update_id: 60,
    message: { chat: { id: 42 }, from: { id: 42 }, text: 'Set up the database' },
  });

  for (let i = 0; i < 50 && relay.pendingQuestions.size === 0; i++) {
    await new Promise(r => setTimeout(r, 10));
  }
  assert.equal(relay.pendingQuestions.size, 1);

  const qMsg = api.sent.find(m => m.text.includes('Which database should I configure?'));
  assert.ok(qMsg);
  const buttons = qMsg.extra.reply_markup.inline_keyboard[0];
  assert.equal(buttons.length, 2);
  assert.equal(buttons[0].text, 'PostgreSQL');
  assert.equal(buttons[1].text, 'SQLite');
  assert.match(buttons[1].callback_data, /^uq:[a-z0-9-]+:1$/);

  // User taps "SQLite"
  await relay.handleUpdate({
    update_id: 61,
    callback_query: { id: 'cb-q1', from: { id: 42 }, data: buttons[1].callback_data },
  });
  await relay.turnQueue.waitForIdle();

  assert.equal(relay.pendingQuestions.size, 0);
  assert.equal(api.sent.at(-1).text, 'Configured SQLite as requested.');
  const toolRespPart = secondRequestBody.contents.at(-1).parts[0].functionResponse;
  assert.equal(toolRespPart.name, 'ask_user');
  assert.deepEqual(toolRespPart.response, {
    answer: 'SQLite',
    source: 'button',
    selectedOption: 'SQLite',
  });
  assert.ok(api.edits.some(e => e.messageId === qMsg.message_id && e.text.includes('✓ SQLite')));

  await audit.close({ exitReason: 'normal' });
  const events = parseAuditJsonl(await readFile(auditPath, 'utf8'));
  const askResult = events.find(e => e.type === 'tool.result' && e.data.tool === 'ask_user');
  assert.ok(askResult);
  assert.equal(askResult.data.result.answer, 'SQLite');
});

test('relay accepts custom text replies and /cancel for pending ask_user questions', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-tg-ask-text-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  let round = 0;
  let capturedBodies = [];
  const session = createAgentSession({
    workspace: dir,
    key: 'TEST_KEY',
    fetchImpl: async (_url, opts) => {
      round++;
      capturedBodies.push(JSON.parse(opts.body));
      if (round === 1 || round === 3) {
        return makeSseResponse([{
          candidates: [{
            content: {
              role: 'model',
              parts: [{
                functionCall: {
                  id: `ask_${round}`,
                  name: 'ask_user',
                  args: {
                    question: round === 1 ? 'Target port?' : 'Continue deployment?',
                    options: round === 1 ? ['3000', '8080'] : ['Yes', 'No'],
                  },
                },
              }],
            },
            finishReason: 'STOP',
          }],
        }]);
      }
      return makeSseResponse([{
        candidates: [{
          content: { role: 'model', parts: [{ text: 'Using port 9090.' }] },
          finishReason: 'STOP',
        }],
      }]);
    },
  });

  const api = createFakeTelegramApi();
  const relay = createTelegramRelay({
    api,
    session,
    allowedUsers: new Set(['42']),
    log: () => {},
    statusThrottleMs: 0,
    typingIntervalMs: 0,
  });

  // 1. Custom text answer resolves pending question instead of queueing a new turn
  await relay.handleUpdate({
    update_id: 70,
    message: { chat: { id: 42 }, from: { id: 42 }, text: 'Configure server' },
  });
  for (let i = 0; i < 50 && relay.pendingQuestions.size === 0; i++) {
    await new Promise(r => setTimeout(r, 10));
  }
  assert.equal(relay.pendingQuestions.size, 1);

  await relay.handleUpdate({
    update_id: 71,
    message: { chat: { id: 42 }, from: { id: 42 }, text: '9090' },
  });
  await relay.turnQueue.waitForIdle();

  assert.equal(round, 2);
  assert.equal(api.sent.at(-1).text, 'Using port 9090.');
  const firstAnswer = capturedBodies[1].contents.at(-1).parts[0].functionResponse.response;
  assert.deepEqual(firstAnswer, { answer: '9090', source: 'text' });

  // 2. /cancel aborts a pending question cleanly
  await relay.handleUpdate({
    update_id: 72,
    message: { chat: { id: 42 }, from: { id: 42 }, text: 'Deploy now' },
  });
  for (let i = 0; i < 50 && relay.pendingQuestions.size === 0; i++) {
    await new Promise(r => setTimeout(r, 10));
  }
  assert.equal(relay.pendingQuestions.size, 1);

  await relay.handleUpdate({
    update_id: 73,
    message: { chat: { id: 42 }, from: { id: 42 }, text: '/cancel' },
  });
  await relay.turnQueue.waitForIdle();

  assert.equal(relay.pendingQuestions.size, 0);
  assert.ok(api.edits.some(e => e.text.includes('⛔ Question cancelled')));
});
