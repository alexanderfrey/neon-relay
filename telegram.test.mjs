import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAgentSession, createRedactor } from './agent.mjs';
import { createAuditLogger, parseAuditJsonl } from './audit.mjs';
import { createTurnQueue } from './queue.mjs';
import { buildQuestionKeyboard, createTelegramApi, createTelegramRelay, createTelegramRuntime, extractConversationHistory, markdownToTelegramHtml, parseAllowedUsers, parseTelegramCommand, runTelegramPolling, splitTelegramMarkdown, splitTelegramText, telegramBotCommands } from './telegram.mjs';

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
  const deleted = [];
  const markupEdits = [];
  const callbacks = [];
  const actions = [];
  const files = new Map();

  const api = {
    sent,
    edits,
    deleted,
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
    async deleteMessage(chatId, messageId) {
      deleted.push({ chatId, messageId });
      return true;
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
    initialFeedbackButtons: true,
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
    log: () => {},
    statusThrottleMs: 0,
    typingIntervalMs: 0,
  });

  assert.equal(relay.feedbackButtons, false);

  // First turn: buttons disabled by default, and 0-tool turn deletes its silent ⏳ status card
  await relay.handleUpdate({
    update_id: 40,
    message: { chat: { id: 42 }, from: { id: 42 }, text: 'hi' },
  });
  await relay.turnQueue.waitForIdle();
  assert.equal(api.sent.at(-1).extra?.reply_markup, undefined);
  assert.equal(api.deleted.length, 1);
  assert.equal(api.sent[0].extra?.disable_notification, true);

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

test('markdownToTelegramHtml converts code blocks, inline code, formatting, links, and blockquotes safely', () => {
  const md = [
    '# Overview',
    '## Details',
    '### Fix Summary',
    '',
    'Updated `my_helper_fn<T>` with **bold** and *italic* text (keeping snake_case_name intact) plus ~~old~~.',
    '> Quote with <tag> & ampersand',
    '',
    '[Docs](https://example.com/a?x=1&y=2)',
    '',
    '```js',
    'const x = a < b && c > 0;',
    '```',
  ].join('\n');

  const html = markdownToTelegramHtml(md);
  assert.match(html, /<b><u>Overview<\/u><\/b>/);
  assert.match(html, /<b>Details<\/b>/);
  assert.match(html, /<b><i>Fix Summary<\/i><\/b>/);
  assert.match(html, /<code>my_helper_fn&lt;T&gt;<\/code>/);
  assert.match(html, /<b>bold<\/b> and <i>italic<\/i> text \(keeping snake_case_name intact\)/);
  assert.match(html, /<s>old<\/s>/);
  assert.match(html, /<blockquote>Quote with &lt;tag&gt; &amp; ampersand<\/blockquote>/);
  assert.match(html, /<a href="https:\/\/example\.com\/a\?x=1&amp;y=2">Docs<\/a>/);
  assert.match(html, /<pre><code class="language-js">const x = a &lt; b &amp;&amp; c &gt; 0;<\/code><\/pre>/);
});

test('splitTelegramMarkdown balances fenced code blocks and avoids stranding headings at chunk boundaries', async () => {
  const withHeading = 'A'.repeat(70) + '\n\n## Next Section\n' + 'B'.repeat(70);
  const headingChunks = splitTelegramMarkdown(withHeading, 92);
  assert.equal(headingChunks.length, 2);
  assert.equal(headingChunks[0].includes('## Next Section'), false);
  assert.ok(headingChunks[1].startsWith('## Next Section\n'));

  const longCode = '```py\n' + 'print("hello world")\n'.repeat(20) + '```';
  const chunks = splitTelegramMarkdown(longCode, 120);
  assert.ok(chunks.length >= 2);
  for (const chunk of chunks) {
    assert.ok(chunk.startsWith('```py\n'));
    assert.ok(chunk.endsWith('\n```'));
  }

  // Test real createTelegramApi sendMessage with format: markdown + fallback on HTTP 400 parse error
  const calls = [];
  let failFirstHtml = true;
  const api = createTelegramApi('123456:AAFakeTokenValue_1234567890abcdef', {
    fetchImpl: async (_url, opts) => {
      const body = JSON.parse(opts.body);
      calls.push(body);
      if (body.parse_mode === 'HTML' && failFirstHtml) {
        failFirstHtml = false;
        return new Response(JSON.stringify({ ok: false, description: "Bad Request: can't parse entities" }), { status: 400 });
      }
      return new Response(JSON.stringify({ ok: true, result: { message_id: calls.length } }), { status: 200 });
    },
  });

  // First call triggers HTML -> HTTP 400 -> plain-text fallback
  await api.sendMessage(42, '**Hello** `world`', { format: 'markdown' });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].parse_mode, 'HTML');
  assert.equal(calls[0].text, '<b>Hello</b> <code>world</code>');
  assert.equal(calls[1].parse_mode, undefined);
  assert.equal(calls[1].text, '**Hello** `world`');

  // Second call succeeds directly with HTML
  await api.sendMessage(42, '**OK**', { format: 'markdown' });
  assert.equal(calls.length, 3);
  assert.equal(calls[2].parse_mode, 'HTML');
  assert.equal(calls[2].text, '<b>OK</b>');
});

test('relay handles Telegram photos and document attachments (PDF, UTF-8 text, and rejects binaries)', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-tg-media-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const capturedRequests = [];
  const session = createAgentSession({
    workspace: dir,
    key: 'TEST_KEY',
    fetchImpl: async (_url, opts) => {
      capturedRequests.push(JSON.parse(opts.body));
      return makeSseResponse([{
        candidates: [{
          content: { role: 'model', parts: [{ text: 'Inspected attachment.' }] },
          finishReason: 'STOP',
        }],
      }]);
    },
  });

  const api = createFakeTelegramApi();
  api.files.set('photo-lg', { path: 'photos/screen.png', bytes: Buffer.from('PNG_BYTES') });
  api.files.set('doc-pdf', { path: 'docs/spec.pdf', bytes: Buffer.from('%PDF-1.7') });
  api.files.set('doc-log', { path: 'docs/error.log', bytes: Buffer.from('TypeError: boom at line 42\n') });
  api.files.set('doc-bin', { path: 'docs/archive.zip', bytes: Buffer.from([0x50, 0x4b, 0x00, 0x04]) });

  const relay = createTelegramRelay({
    api,
    session,
    allowedUsers: new Set(['42']),
    log: () => {},
    statusThrottleMs: 0,
    typingIntervalMs: 0,
  });

  // 1. Photo (uses largest variant)
  await relay.handleUpdate({
    update_id: 80,
    message: {
      chat: { id: 42 },
      from: { id: 42 },
      caption: 'Why is this misaligned?',
      photo: [
        { file_id: 'photo-sm', file_size: 10 },
        { file_id: 'photo-lg', file_size: 50 },
      ],
    },
  });
  await relay.turnQueue.waitForIdle();
  const photoParts = capturedRequests[0].contents[0].parts;
  assert.equal(photoParts[0].text, 'Why is this misaligned?');
  assert.equal(photoParts[1].inlineData.mimeType, 'image/png');
  assert.equal(Buffer.from(photoParts[1].inlineData.data, 'base64').toString('utf8'), 'PNG_BYTES');

  // 2. PDF document -> inlineData
  await relay.handleUpdate({
    update_id: 81,
    message: {
      chat: { id: 42 },
      from: { id: 42 },
      document: { file_id: 'doc-pdf', file_name: 'spec.pdf', mime_type: 'application/pdf', file_size: 8 },
    },
  });
  await relay.turnQueue.waitForIdle();
  const pdfParts = capturedRequests[1].contents.at(-1).parts;
  assert.equal(pdfParts[1].inlineData.mimeType, 'application/pdf');

  // 3. UTF-8 text/log document -> embedded text
  await relay.handleUpdate({
    update_id: 82,
    message: {
      chat: { id: 42 },
      from: { id: 42 },
      caption: 'Explain this stack trace',
      document: { file_id: 'doc-log', file_name: 'error.log', mime_type: 'text/plain', file_size: 27 },
    },
  });
  await relay.turnQueue.waitForIdle();
  const logText = capturedRequests[2].contents.at(-1).parts[0].text;
  assert.match(logText, /Explain this stack trace/);
  assert.match(logText, /Begin attached file: error\.log/);
  assert.match(logText, /TypeError: boom at line 42/);

  // 4. Binary document -> rejected cleanly without calling Gemini
  await relay.handleUpdate({
    update_id: 83,
    message: {
      chat: { id: 42 },
      from: { id: 42 },
      document: { file_id: 'doc-bin', file_name: 'archive.zip', mime_type: 'application/zip', file_size: 4 },
    },
  });
  assert.equal(capturedRequests.length, 3);
  assert.match(api.sent.at(-1).text, /Unsupported file/);
});

test('relay handles /effort, /auto, and /cancel without inline buttons and registers bot commands', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-tg-ui-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  let unblockTurn;
  const session = createAgentSession({
    workspace: dir,
    key: 'TEST_KEY',
    initialEffort: 'default',
    initialAutoApprove: true,
    fetchImpl: async (_url, opts) => new Promise((resolve, reject) => {
      opts.signal?.addEventListener('abort', () => reject(opts.signal.reason || new Error('aborted')), { once: true });
      unblockTurn = () => resolve(makeSseResponse([{
        candidates: [{
          content: { role: 'model', parts: [{ text: 'Done!' }] },
          finishReason: 'STOP',
        }],
      }]));
    }),
  });

  const api = createFakeTelegramApi();
  let registeredCommands = null;
  api.setMyCommands = async commands => { registeredCommands = commands; };
  api.getUpdates = async (_opts, signal) => {
    // Abort right after first poll check to test startup command registration
    return [];
  };

  const relay = createTelegramRelay({
    api,
    session,
    allowedUsers: new Set(['42']),
    log: () => {},
    statusThrottleMs: 0,
    typingIntervalMs: 0,
  });

  // 1. runTelegramPolling registers slash commands via setMyCommands
  const pollController = new AbortController();
  api.getUpdates = async () => { pollController.abort(); return []; };
  await runTelegramPolling({ api, relay, signal: pollController.signal, log: () => {}, allowedUsers: new Set(['42']) });
  assert.deepEqual(registeredCommands, telegramBotCommands);

  // 2. /effort shows text status without buttons; /effort <level> updates effort
  await relay.handleUpdate({
    update_id: 90,
    message: { chat: { id: 42 }, from: { id: 42 }, text: '/effort' },
  });
  const effortMsg = api.sent.at(-1);
  assert.match(effortMsg.text, /Effort level: default/);
  assert.equal(effortMsg.extra?.reply_markup, undefined);

  await relay.handleUpdate({
    update_id: 91,
    message: { chat: { id: 42 }, from: { id: 42 }, text: '/effort high' },
  });
  assert.equal(session.getEffort(), 'high');

  // 3. /auto shows text status without buttons; /auto off switches to confirm mode
  await relay.handleUpdate({
    update_id: 92,
    message: { chat: { id: 42 }, from: { id: 42 }, text: '/auto' },
  });
  const autoMsg = api.sent.at(-1);
  assert.match(autoMsg.text, /Shell auto-approve: ON/);
  assert.equal(autoMsg.extra?.reply_markup, undefined);
  await relay.handleUpdate({
    update_id: 93,
    message: { chat: { id: 42 }, from: { id: 42 }, text: '/auto off' },
  });
  assert.equal(session.getAutoApprove(), false);

  // 4. Running task status message has no buttons; /cancel cancels the task cleanly
  await relay.handleUpdate({
    update_id: 94,
    message: { chat: { id: 42 }, from: { id: 42 }, text: 'Run long task' },
  });
  for (let i = 0; i < 50 && !unblockTurn; i++) {
    await new Promise(r => setTimeout(r, 10));
  }
  const statusMsg = api.sent.find(m => m.text.includes('Task #1 started'));
  assert.ok(statusMsg);
  assert.equal(statusMsg.extra?.reply_markup, undefined);

  await relay.handleUpdate({
    update_id: 95,
    message: { chat: { id: 42 }, from: { id: 42 }, text: '/cancel' },
  });
  await relay.turnQueue.waitForIdle();

  const finalStatusEdit = api.edits.filter(e => e.messageId === statusMsg.message_id).at(-1);
  assert.match(finalStatusEdit.text, /Task #1 cancelled/);
  assert.equal(finalStatusEdit.extra?.reply_markup, undefined);
});

test('hybrid mode shares session, FIFO queue, and cumulative token/cost stats between terminal and Telegram', async t => {
  const { createTurnQueue } = await import('./queue.mjs');
  const { CancelledError, isCancelled } = await import('./agent.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'neon-tg-hybrid-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const seenRequests = [];
  const stateChanges = [];
  const queueSnapshots = [];
  const phases = [];
  const logs = [];
  let callNum = 0;

  const session = createAgentSession({
    workspace: dir,
    key: 'TEST_KEY',
    pricing: { inputPerMillion: 1, outputPerMillion: 4, cachedInputPerMillion: 0.25 },
    onStateChange: () => stateChanges.push(session.getUsage().totalTokens),
    fetchImpl: async (_url, opts) => {
      callNum++;
      seenRequests.push(JSON.parse(opts.body));
      return makeSseResponse([{
        candidates: [{
          content: { role: 'model', parts: [{ text: `Reply #${callNum}` }] },
          finishReason: 'STOP',
        }],
        usageMetadata: {
          promptTokenCount: 1000 * callNum,
          candidatesTokenCount: 250 * callNum,
          thoughtsTokenCount: 50 * callNum,
        },
      }]);
    },
  });

  const api = createFakeTelegramApi();
  let relay;
  const localReplies = [];
  const sharedQueue = createTurnQueue({
    isCancelled,
    createCancelError: () => new CancelledError(),
    onStateChange: snap => queueSnapshots.push(snap),
    async run(item, signal) {
      if (item.chatId !== undefined) {
        await relay.runTask(item, signal);
        return;
      }
      const res = await session.turn(item.parts, signal, { taskId: item.id, label: item.label, inputSource: 'interactive' });
      localReplies.push(res.replyText);
    },
  });

  relay = createTelegramRelay({
    api,
    session,
    allowedUsers: new Set(['42']),
    externalQueue: sharedQueue,
    onPhase: (phase, _ctx, usage) => phases.push({ phase, tokens: usage?.totalTokens || 0 }),
    log: line => logs.push(line),
    statusThrottleMs: 0,
    typingIntervalMs: 0,
  });

  // 1. Send a local terminal turn, then explicitly queue a Telegram turn on the same shared queue
  sharedQueue.enqueue({ label: 'Hello from terminal', parts: [{ text: 'Hello from terminal' }], inputSource: 'interactive' });
  await relay.handleUpdate({
    update_id: 100,
    message: { chat: { id: 42 }, from: { id: 42 }, text: '/queue Follow up from Telegram' },
  });
  await sharedQueue.waitForIdle();

  assert.deepEqual(localReplies, ['Reply #1']);
  assert.equal(api.sent.at(-1).text, 'Reply #2');
  // Second turn (Telegram) received full conversation history from first turn (terminal)
  assert.equal(seenRequests.length, 2);
  assert.equal(seenRequests[1].contents.length, 3);
  assert.equal(seenRequests[1].contents[0].parts[0].text, 'Hello from terminal');
  assert.equal(seenRequests[1].contents[2].parts[0].text, 'Follow up from Telegram');

  // Cumulative usage across both turns: 3000 input, 750 output + 150 thoughts = 900 out => 3900 total
  const usage = session.getUsage();
  assert.equal(usage.requests, 2);
  assert.equal(usage.inputTokens, 3000);
  assert.equal(usage.outputTokens, 750);
  assert.equal(usage.thoughtTokens, 150);
  assert.ok(usage.costUsd > 0);
  assert.ok(stateChanges.length >= 2);
  assert.ok(queueSnapshots.some(s => s.active?.inputSource === 'telegram' && s.active?.chatId === 42));
  assert.ok(phases.some(p => p.phase === 'Thinking'));
  assert.ok(!phases.some(p => String(p.phase || '').includes('Telegram')));
  assert.ok(logs.some(line => line.includes('✓') && line.includes('#2') && line.includes('↑3k ↓900') && !line.includes('ctx ')));

  // /status in Telegram reports cumulative usage and estimated cost
  await relay.handleUpdate({
    update_id: 101,
    message: { chat: { id: 42 }, from: { id: 42 }, text: '/status' },
  });
  assert.equal(api.sent.at(-1).extra?.format, 'html');
  assert.ok(api.sent.at(-1).text.includes('<b>Usage:</b> ↑3k in · ↓900 out (150 thoughts) · 3.9k total · 2 calls · ~$0.0066'));

  await relay.shutdown();
});

test('markdownToTelegramHtml formats lists, task lists, dividers, narrow <pre> tables, and wide mobile card tables', () => {
  const md = [
    '- Top bullet',
    '  - Nested bullet',
    '- [x] Done item',
    '- [ ] Todo item',
    '---',
    '',
    '| Flag | Default |',
    '| --- | --- |',
    '| `--confirm` | off |',
    '',
    '| File | Role | Details |',
    '| --- | --- | --- |',
    '| `telegram.mjs` | Long-polling bot relay | Handles HTML formatting, photos, and inline buttons |',
  ].join('\n');

  const html = markdownToTelegramHtml(md);
  assert.ok(html.includes('• Top bullet'));
  assert.ok(html.includes('  ◦ Nested bullet'));
  assert.ok(html.includes('✅ Done item'));
  assert.ok(html.includes('⬜ Todo item'));
  assert.ok(html.includes('──────────'));
  // Narrow table -> aligned <pre>
  assert.ok(html.includes('<pre>Flag      │ Default\n──────────┼────────\n--confirm │ off</pre>'));
  // Wide table -> mobile bullet cards with inline HTML formatting
  assert.ok(html.includes('• <b><code>telegram.mjs</code></b>\n  <b>Role:</b> Long-polling bot relay\n  <b>Details:</b> Handles HTML formatting, photos, and inline buttons'));
});

test('createTelegramApi disables link previews by default and falls back from HTML to plain text on parse errors', async () => {
  const calls = [];
  const api = createTelegramApi('123456:AAFakeTokenValue_1234567890abcdef', {
    fetchImpl: async (url, opts) => {
      const method = url.split('/').pop();
      const body = JSON.parse(opts.body);
      calls.push({ method, body });
      if (body.parse_mode === 'HTML') {
        return new Response(JSON.stringify({ ok: false, description: "Bad Request: can't parse entities" }), { status: 400 });
      }
      return new Response(JSON.stringify({ ok: true, result: { message_id: calls.length } }), { status: 200 });
    },
  });

  await api.sendMessage(42, '<b>Hello &amp; welcome</b>', { format: 'html' });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].body.link_preview_options, { is_disabled: true });
  assert.equal(calls[0].body.parse_mode, 'HTML');
  assert.equal(calls[1].body.parse_mode, undefined);
  assert.equal(calls[1].body.text, 'Hello & welcome');

  await api.editMessageText(42, 1, '<b>Updated</b> <code>x</code>', { parse_mode: 'HTML' });
  assert.equal(calls.length, 4);
  assert.deepEqual(calls[2].body.link_preview_options, { is_disabled: true });
  assert.equal(calls[3].body.parse_mode, undefined);
  assert.equal(calls[3].body.text, 'Updated x');
});

test('relay collapses finished tool steps into <blockquote expandable> and formats approvals and questions in HTML', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-tg-html-cards-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  let round = 0;
  const session = createAgentSession({
    workspace: dir,
    key: 'TEST_KEY',
    initialAutoApprove: false,
    fetchImpl: async () => {
      round++;
      if (round === 1) {
        return makeSseResponse([{
          candidates: [{
            content: {
              role: 'model',
              parts: [{ functionCall: { id: 'sh1', name: 'shell', args: { command: 'echo hi' } } }],
            },
            finishReason: 'STOP',
          }],
        }]);
      }
      return makeSseResponse([{
        candidates: [{
          content: { role: 'model', parts: [{ text: 'All done.' }] },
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
    update_id: 110,
    message: { chat: { id: 42 }, from: { id: 42 }, text: 'Run echo' },
  });
  for (let i = 0; i < 50 && relay.pendingApprovals.size === 0; i++) {
    await new Promise(r => setTimeout(r, 10));
  }

  // Shell approval card uses HTML code block
  const approvalMsg = api.sent.find(m => m.text.includes('Run shell command'));
  assert.equal(approvalMsg.extra?.format, 'html');
  assert.ok(approvalMsg.text.includes('<pre><code class="language-sh">echo hi</code></pre>'));

  const runData = approvalMsg.extra.reply_markup.inline_keyboard[0][0].callback_data;
  await relay.handleUpdate({
    update_id: 111,
    callback_query: { id: 'cb-run', from: { id: 42 }, data: runData },
  });
  await relay.turnQueue.waitForIdle();

  // Live status edits used <blockquote>, initial status was silent, and final status collapsed steps into <blockquote expandable>
  const statusMsg = api.sent.find(m => m.text.includes('Task #1 started'));
  assert.equal(statusMsg.extra?.disable_notification, true);
  const statusEdits = api.edits.filter(e => e.messageId === statusMsg.message_id);
  assert.ok(statusEdits.some(e => e.text.includes('<blockquote>') && e.extra?.parse_mode === 'HTML'));
  const finalStatus = statusEdits.at(-1);
  assert.ok(finalStatus.text.includes('<b>✓ 1 step · 1 shell'));
  assert.ok(finalStatus.text.includes('<blockquote expandable>'));
  assert.ok(finalStatus.text.includes('<code>echo hi</code>'));
  assert.equal(api.deleted.length, 0);
});

test('relay supports /compact [focus] on demand and logs manual compaction to audit', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-tg-compact-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const auditPath = join(dir, 'audit.jsonl');
  const audit = createAuditLogger({ filePath: auditPath, sessionId: 'tg-compact-1' });
  let capturedSummarySystem = null;
  let fetchCount = 0;

  const session = createAgentSession({
    workspace: dir,
    key: 'TEST_KEY',
    audit,
    fetchImpl: async (url, opts) => {
      fetchCount++;
      const body = JSON.parse(opts.body);
      if (url.endsWith(':countTokens')) {
        return new Response(JSON.stringify({ totalTokens: 180 }), { status: 200 });
      }
      if (fetchCount === 1) {
        return makeSseResponse([{
          candidates: [{
            content: { role: 'model', parts: [{ text: 'Long explanation of architecture and bug fixes.' }] },
            finishReason: 'STOP',
          }],
          usageMetadata: { promptTokenCount: 4000, candidatesTokenCount: 1000 },
        }]);
      }
      capturedSummarySystem = body.systemInstruction?.parts?.[0]?.text || '';
      return makeSseResponse([{
        candidates: [{
          content: { role: 'model', parts: [{ text: 'Handoff focusing on auth flow.' }] },
          finishReason: 'STOP',
        }],
        usageMetadata: { promptTokenCount: 500, candidatesTokenCount: 60 },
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

  // 1. /compact on empty conversation reports empty
  await relay.handleUpdate({
    update_id: 120,
    message: { chat: { id: 42 }, from: { id: 42 }, text: '/compact' },
  });
  assert.match(api.sent.at(-1).text, /Conversation is empty/);

  // 2. Run a turn to populate history
  await relay.handleUpdate({
    update_id: 121,
    message: { chat: { id: 42 }, from: { id: 42 }, text: 'Explain the auth flow' },
  });
  await relay.turnQueue.waitForIdle();
  assert.equal(session.getContext().tokens, 5000);

  // 3. Run /compact with focus hint
  await relay.handleUpdate({
    update_id: 122,
    message: { chat: { id: 42 }, from: { id: 42 }, text: '/compact auth tokens' },
  });
  assert.match(capturedSummarySystem, /auth tokens/);
  assert.ok(api.sent.at(-1).text.includes('Context compacted · 5,000 → 180 tokens (-96%)'));
  assert.equal(session.getContext().tokens, 180);
  assert.equal(session.getContext().hasSummary, true);

  // 4. Running /compact again immediately reports already compacted
  await relay.handleUpdate({
    update_id: 123,
    message: { chat: { id: 42 }, from: { id: 42 }, text: '/compact' },
  });
  assert.match(api.sent.at(-1).text, /already compacted/);

  await audit.close({ exitReason: 'normal' });
  const events = parseAuditJsonl(await readFile(auditPath, 'utf8'));
  const comp = events.find(e => e.type === 'context.compressed');
  assert.ok(comp);
  assert.equal(comp.data.mode, 'manual');
  assert.equal(comp.data.focus, 'auth tokens');
  assert.equal(comp.data.tokensBefore, 5000);
  assert.equal(comp.data.tokensAfter, 180);
});

test('relay supports /stats [range] [metric] and renders a GitHub chart from audit logs', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-tg-stats-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const auditPath = join(dir, 'audit.jsonl');
  const audit = createAuditLogger({ filePath: auditPath, sessionId: 'tg-stats-1' });
  const session = createAgentSession({
    workspace: dir,
    key: 'TEST_KEY',
    audit,
    fetchImpl: async () => makeSseResponse([{
      candidates: [{
        content: { role: 'model', parts: [{ text: 'Done!' }] },
        finishReason: 'STOP',
      }],
      usageMetadata: { promptTokenCount: 2500, candidatesTokenCount: 500 },
    }]),
  });

  const api = createFakeTelegramApi();
  const relay = createTelegramRelay({
    api,
    session,
    audit,
    auditDirs: [dir],
    allowedUsers: new Set(['42']),
    log: () => {},
    statusThrottleMs: 0,
    typingIntervalMs: 0,
  });

  await relay.handleUpdate({
    update_id: 130,
    message: { chat: { id: 42 }, from: { id: 42 }, text: 'hi' },
  });
  await relay.turnQueue.waitForIdle();

  await relay.handleUpdate({
    update_id: 131,
    message: { chat: { id: 42 }, from: { id: 42 }, text: '/stats 12w' },
  });
  const statsMsg = api.sent.at(-1);
  assert.equal(statsMsg.extra?.format, 'html');
  assert.match(statsMsg.text, /<b>Usage v\d+\.\d+\.\d+<\/b> \(Last 12w · 1 active day · 1 session\)/);
  assert.match(statsMsg.text, /<pre>[\s\S]*Mon [\s\S]*Less ·░▒▓█ More<\/pre>/);
  assert.match(statsMsg.text, /3k total/);

  await relay.handleUpdate({
    update_id: 132,
    message: { chat: { id: 42 }, from: { id: 42 }, text: '/stats invalid-arg' },
  });
  assert.match(api.sent.at(-1).text, /Use \/stats/);

  await audit.close({ exitReason: 'normal' });
});

test('relay renders edit_file diff approval cards in Telegram HTML and handles Apply/Decline', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-tg-edit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'note.txt'), 'alpha\nbeta\n');

  let round = 0;
  const session = createAgentSession({
    workspace: dir,
    key: 'TEST_KEY',
    initialAutoApprove: false,
    fetchImpl: async () => {
      round++;
      if (round === 1) {
        return makeSseResponse([{
          candidates: [{
            content: {
              role: 'model',
              parts: [{ functionCall: { id: 'ef1', name: 'edit_file', args: { path: 'note.txt', oldText: 'beta', newText: 'BETA' } } }],
            },
            finishReason: 'STOP',
          }],
        }]);
      }
      return makeSseResponse([{
        candidates: [{
          content: { role: 'model', parts: [{ text: 'Updated note.txt.' }] },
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
    update_id: 210,
    message: { chat: { id: 42 }, from: { id: 42 }, text: 'Uppercase beta' },
  });
  for (let i = 0; i < 50 && relay.pendingApprovals.size === 0; i++) {
    await new Promise(r => setTimeout(r, 10));
  }

  const approvalMsg = api.sent.find(m => m.text.includes('Edit file'));
  assert.ok(approvalMsg);
  assert.equal(approvalMsg.extra?.format, 'html');
  assert.ok(approvalMsg.text.includes('<code class="language-diff">'));
  assert.ok(approvalMsg.text.includes('-beta') && approvalMsg.text.includes('+BETA'));

  const applyData = approvalMsg.extra.reply_markup.inline_keyboard[0][0].callback_data;
  await relay.handleUpdate({
    update_id: 211,
    callback_query: { id: 'cb-apply', from: { id: 42 }, data: applyData },
  });
  await relay.turnQueue.waitForIdle();

  assert.equal(await readFile(join(dir, 'note.txt'), 'utf8'), 'alpha\nBETA\n');
  const statusMsg = api.sent.find(m => m.text.includes('Task #1 started'));
  const finalStatus = api.edits.filter(e => e.messageId === statusMsg.message_id).at(-1);
  assert.ok(finalStatus.text.includes('<blockquote expandable>'));
  assert.ok(finalStatus.text.includes('✓ Edit <code>note.txt</code> (+1/-1)'));
});

test('relay supports /steer to inject live mid-turn guidance into an active task', async () => {
  const api = createFakeTelegramApi();
  const steered = [];
  const gate = Promise.withResolvers();
  const session = {
    model: 'gemini-4-neon',
    workspace: '/tmp/ws',
    bgCompactor: { awaitPending: async () => {}, cancel() {}, running: false },
    getEffort: () => 'default',
    getAutoApprove: () => true,
    getContext: () => ({ tokens: 0, estimated: false }),
    steer(note) { steered.push(note); return steered.length; },
    async turn(_parts, _signal, _meta, hooks) {
      await gate.promise;
      hooks?.onSteerApplied?.(steered.splice(0));
      return { turnId: 1, replyText: 'Steered done.', rounds: 2, toolCalls: 1, shellCommands: 0, durationMs: 50, context: { tokens: 10, estimated: false } };
    },
  };

  const relay = createTelegramRelay({
    api,
    session,
    allowedUsers: new Set(['42']),
    log: () => {},
    statusThrottleMs: 0,
    typingIntervalMs: 0,
  });

  // Idle /steer tells user there is no active task
  await relay.handleUpdate({ update_id: 300, message: { chat: { id: 42 }, from: { id: 42 }, text: '/steer focus on tests' } });
  assert.match(api.sent.at(-1).text, /No active task to steer/i);

  // Start task and steer via both /steer and plain text (default while busy)
  await relay.handleUpdate({ update_id: 301, message: { chat: { id: 42 }, from: { id: 42 }, text: 'Refactor module' } });
  await relay.handleUpdate({ update_id: 302, message: { chat: { id: 42 }, from: { id: 42 }, text: '/steer focus on tests' } });
  assert.deepEqual(steered, ['focus on tests']);
  assert.match(api.sent.at(-1).text, /🧭 Steering: focus on tests/i);
  assert.equal(api.sent.at(-1).extra?.disable_notification, true);

  // Plain text sent while a task is running defaults to steering silently instead of queuing
  await relay.handleUpdate({ update_id: 303, message: { chat: { id: 42 }, from: { id: 42 }, text: 'also check lint' } });
  assert.deepEqual(steered, ['focus on tests', 'also check lint']);
  assert.match(api.sent.at(-1).text, /🧭 Steering: also check lint/i);
  assert.equal(api.sent.at(-1).extra?.disable_notification, true);
  assert.equal(relay.turnQueue.snapshot().pendingCount, 0);

  gate.resolve();
  await relay.turnQueue.waitForIdle();
  assert.ok(api.edits.some(e => e.text.includes('🧭 Steered: focus on tests')));
});

test('relay supports /undo to revert the last turn file changes', async () => {
  const api = createFakeTelegramApi();
  let undoneCount = 0;
  const session = {
    model: 'gemini-4-neon',
    workspace: '/tmp/ws',
    bgCompactor: { awaitPending: async () => {}, cancel() {}, running: false },
    getEffort: () => 'default',
    getAutoApprove: () => true,
    getContext: () => ({ tokens: 0, estimated: false }),
    async undoLastTurn() {
      if (undoneCount++ === 0) {
        return { undone: true, turnId: 3, files: [{ path: 'src/app.mjs', action: 'restored' }] };
      }
      return { undone: false, reason: 'nothing_to_undo', files: [] };
    },
  };
  const relay = createTelegramRelay({
    api,
    session,
    allowedUsers: new Set(['42']),
    log: () => {},
    statusThrottleMs: 0,
    typingIntervalMs: 0,
  });

  await relay.handleUpdate({ update_id: 310, message: { chat: { id: 42 }, from: { id: 42 }, text: '/undo' } });
  assert.match(api.sent.at(-1).text, /Reverted turn #3/);
  assert.match(api.sent.at(-1).text, /src\/app\.mjs/);

  await relay.handleUpdate({ update_id: 311, message: { chat: { id: 42 }, from: { id: 42 }, text: '/undo' } });
  assert.match(api.sent.at(-1).text, /Nothing to undo/i);
});

test('relay supports /bg to list, inspect logs, stop, and clear background processes', async () => {
  const api = createFakeTelegramApi();
  const now = Date.now();
  let jobs = [
    { id: 'bg-1', pid: 555, command: 'CUDA_VISIBLE_DEVICES=0 PYTHONPATH=/media/a/b/venv/lib/python3.13/site-packages /media/a/b/venv/bin/python3 train.py', startedAt: now - 120_000, endedAt: null, status: 'running' },
    ...Array.from({ length: 7 }, (_, i) => ({
      id: `bg-old-${i + 1}`,
      pid: 600 + i,
      command: `python old_${i + 1}.py`,
      startedAt: now - 3600_000,
      endedAt: now - 1800_000,
      status: 'stopped',
    })),
  ];
  const session = {
    model: 'gemini-4-neon',
    workspace: '/tmp/ws',
    bgCompactor: { awaitPending: async () => {}, cancel() {}, running: false },
    getEffort: () => 'default',
    getAutoApprove: () => true,
    getContext: () => ({ tokens: 0, estimated: false }),
    getBackgroundJobs: () => jobs,
    getBackgroundJobLogs: id => ({ id, pid: 555, status: 'running', output: 'epoch 1 loss=0.42' }),
    stopBackgroundJob: id => {
      jobs[0] = { ...jobs[0], status: 'stopped', endedAt: Date.now() };
      return jobs[0];
    },
    clearFinishedBackgroundJobs: () => {
      const before = jobs.length;
      jobs = jobs.filter(j => j.status === 'running');
      return before - jobs.length;
    },
  };
  const relay = createTelegramRelay({
    api,
    session,
    allowedUsers: new Set(['42']),
    log: () => {},
    statusThrottleMs: 0,
    typingIntervalMs: 0,
  });

  await relay.handleUpdate({ update_id: 320, message: { chat: { id: 42 }, from: { id: 42 }, text: '/bg' } });
  const bgListText = api.sent.at(-1).text;
  assert.match(bgListText, /Running \(1\)/);
  assert.match(bgListText, /bg-1.*train\.py \(gpu:0\)/);
  assert.match(bgListText, /\+2 older finished/);

  // notifyBackgroundExit pushes a concise failure alert to the active chat
  relay.notifyBackgroundExit({
    jobId: 'bg-46',
    status: 'failed',
    exitCode: 1,
    durationMs: 1_293_000,
    command: 'CUDA_VISIBLE_DEVICES=0 PYTHONPATH=/a/b/c /a/b/venv/bin/python3 /a/b/train_sleep.py',
  });
  assert.match(api.sent.at(-1).text, /🔴 <b>bg-46<\/b> failed \(exit 1\) \[00:21:33\]/);
  assert.match(api.sent.at(-1).text, /b\/train_sleep\.py \(gpu:0\)/);

  await relay.handleUpdate({ update_id: 321, message: { chat: { id: 42 }, from: { id: 42 }, text: '/bg logs bg-1' } });
  assert.match(api.sent.at(-1).text, /epoch 1 loss=0\.42/);

  await relay.handleUpdate({ update_id: 322, message: { chat: { id: 42 }, from: { id: 42 }, text: '/bg stop bg-1' } });
  assert.match(api.sent.at(-1).text, /Stopped bg-1/);

  await relay.handleUpdate({ update_id: 323, message: { chat: { id: 42 }, from: { id: 42 }, text: '/bg clear' } });
  assert.match(api.sent.at(-1).text, /Cleared 8 finished/);

  // /help collapses commands into <blockquote expandable> and /status renders visual context bar
  await relay.handleUpdate({ update_id: 324, message: { chat: { id: 42 }, from: { id: 42 }, text: '/help' } });
  assert.ok(api.sent.at(-1).text.includes('<blockquote expandable>'));
  await relay.handleUpdate({ update_id: 325, message: { chat: { id: 42 }, from: { id: 42 }, text: '/status' } });
  assert.match(api.sent.at(-1).text, /<b>Context:<\/b> <code>[━─]{10}<\/code> \d+%/);
});

test('relay supports /update to show local version vs. upstream release', async () => {
  const api = createFakeTelegramApi();
  const session = {
    model: 'gemini-4-neon',
    workspace: '/tmp/ws',
    bgCompactor: { awaitPending: async () => {}, cancel() {}, running: false },
    getEffort: () => 'default',
    getAutoApprove: () => true,
    getContext: () => ({ tokens: 0, estimated: false }),
    checkForUpdate: async () => ({
      currentVersion: '0.1.0',
      latestVersion: '0.2.0',
      source: 'release',
      status: 'update_available',
      releaseUrl: 'https://github.com/alexanderfrey/neon-relay/releases/tag/v0.2.0',
    }),
  };
  const relay = createTelegramRelay({
    api,
    session,
    allowedUsers: new Set(['42']),
    log: () => {},
    statusThrottleMs: 0,
    typingIntervalMs: 0,
  });

  await relay.handleUpdate({ update_id: 330, message: { chat: { id: 42 }, from: { id: 42 }, text: '/update' } });
  const msg = api.sent.at(-1).text;
  assert.match(msg, /Update available/);
  assert.match(msg, /v0\.1\.0/);
  assert.match(msg, /v0\.2\.0/);
  assert.match(msg, /GitHub Release/);
});

test('relay supports /resume text list, numbered /resume <n>, and /resume <idPrefix> without inline buttons', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-tg-resume-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const ws = join(dir, 'project');
  const prevPath = join(dir, '2026-04-10_12-00-00Z_abcd1234.jsonl');
  const prevAudit = createAuditLogger({ filePath: prevPath, sessionId: 'abcd1234-1111-2222-3333-444444444444' });
  prevAudit.record('session.start', { model: 'gemini-4-neon', provider: 'gemini', environment: { workspace: ws } });
  prevAudit.record('turn.start', { parts: [{ text: 'Implement dark mode toggle' }] }, { turnId: 1 });
  prevAudit.record('model.response', { text: 'Implemented dark mode.', toolCalls: [] }, { turnId: 1, round: 1 });
  prevAudit.record('turn.end', { status: 'completed', finalReply: 'Implemented dark mode.' }, { turnId: 1 });
  prevAudit.record('review.result', { reviewId: 1, turnIds: [1], backend: 'codex', threadId: 'thr_dark_99', verdict: 'lgtm', text: 'VERDICT: LGTM' });
  await prevAudit.close();

  const currentPath = join(dir, '2026-04-11_12-00-00Z_ffff9999.jsonl');
  const currentAudit = createAuditLogger({ filePath: currentPath, sessionId: 'ffff9999-1111-2222-3333-444444444444' });
  currentAudit.record('session.start', { model: 'gemini-4-neon', provider: 'gemini', environment: { workspace: ws } });
  await currentAudit.flush();

  const api = createFakeTelegramApi();
  let resumedPayload = null;
  let currentContext = { contents: [], tokens: 0, estimated: false, hasSummary: false };
  let reviewerResetCount = 0;
  let restoredThreadId = null;

  const session = {
    model: 'gemini-4-neon',
    workspace: ws,
    bgCompactor: { awaitPending: async () => {}, cancel() {}, running: false },
    getEffort: () => 'default',
    getAutoApprove: () => true,
    getContext: () => currentContext,
    getUsage: () => ({ calls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 }),
    resumeSession(loaded) {
      resumedPayload = loaded;
      currentContext = loaded.context;
      return currentContext;
    },
  };
  const reviewer = {
    reset() { reviewerResetCount++; restoredThreadId = null; },
    setThreadId(id) { restoredThreadId = id; },
  };
  const relay = createTelegramRelay({
    api,
    session,
    audit: currentAudit,
    reviewer,
    auditDirs: [dir],
    allowedUsers: new Set(['42']),
    log: () => {},
    statusThrottleMs: 0,
    typingIntervalMs: 0,
  });

  // 1. /resume lists previous sessions (excluding current active audit file) without inline buttons
  assert.ok(telegramBotCommands.some(c => c.command === 'resume'));
  await relay.handleUpdate({ update_id: 401, message: { chat: { id: 42 }, from: { id: 42 }, text: '/resume' } });
  const listMsg = api.sent.at(-1);
  assert.match(listMsg.text, /abcd1234/);
  assert.match(listMsg.text, /Implement dark mode toggle/);
  assert.doesNotMatch(listMsg.text, /ffff9999/);
  assert.equal(listMsg.extra?.reply_markup, undefined);

  // 2. /resume 1 resumes context from the listed session and restores Codex reviewer thread
  await relay.handleUpdate({ update_id: 402, message: { chat: { id: 42 }, from: { id: 42 }, text: '/resume 1' } });
  assert.equal(resumedPayload?.sessionId, 'abcd1234-1111-2222-3333-444444444444');
  assert.equal(reviewerResetCount, 1);
  assert.equal(restoredThreadId, 'thr_dark_99');
  assert.match(api.sent.at(-1).text, /Resumed session.*abcd1234/s);
  assert.match(api.sent.at(-1).text, /Last reply:/);
  assert.match(api.sent.at(-1).text, /Implemented dark mode\./);

  // 3. Direct /resume <idPrefix> works too
  resumedPayload = null;
  await relay.handleUpdate({ update_id: 403, message: { chat: { id: 42 }, from: { id: 42 }, text: '/resume abcd12' } });
  assert.equal(resumedPayload?.sessionId, 'abcd1234-1111-2222-3333-444444444444');
  assert.match(api.sent.at(-1).text, /Resumed session.*abcd1234/s);
  await currentAudit.close();
});

test('relay supports /version and /clear commands', async () => {
  const api = createFakeTelegramApi();
  let resetCalls = 0;
  const session = {
    getContext: () => ({ contents: [], tokens: 0 }),
    getUsage: () => ({ requests: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, thoughtTokens: 0, totalTokens: 0, costUsd: null }),
    getEffort: () => 'default',
    getAutoApprove: () => true,
    settings: () => ({ model: 'gemini-4-neon', provider: 'gemini' }),
    resetContext: () => { resetCalls++; },
  };
  const relay = createTelegramRelay({
    api,
    session,
    allowedUsers: new Set(['42']),
    log: () => {},
    statusThrottleMs: 0,
    typingIntervalMs: 0,
  });

  await relay.handleUpdate({ update_id: 501, message: { chat: { id: 42 }, from: { id: 42 }, text: '/version' } });
  const verMsg = api.sent.at(-1);
  assert.match(verMsg.text, /Neon.*v\d+\.\d+\.\d+/s);
  assert.match(verMsg.text, /gemini-4-neon/);

  await relay.handleUpdate({ update_id: 502, message: { chat: { id: 42 }, from: { id: 42 }, text: '/clear' } });
  assert.equal(resetCalls, 1);
  assert.match(api.sent.at(-1).text, /Conversation cleared/);
  assert.ok(telegramBotCommands.some(c => c.command === 'clear'));
  assert.equal(telegramBotCommands.some(c => c.command === 'reset'), false);
});

test('relay supports /queue <message> to enqueue follow-up instructions explicitly', async () => {
  const api = createFakeTelegramApi();
  const seen = [];
  const session = {
    bgCompactor: { awaitPending: async () => {} },
    getContext: () => ({ contents: [], tokens: 0 }),
    getUsage: () => ({ requests: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, thoughtTokens: 0, totalTokens: 0, costUsd: null }),
    getEffort: () => 'default',
    getAutoApprove: () => true,
    settings: () => ({ model: 'gemini-4-neon', provider: 'gemini' }),
    async turn(parts) {
      seen.push(parts[0].text);
      return { turnId: seen.length, replyText: 'Done: ' + parts[0].text, rounds: 1, toolCalls: 0, shellCommands: 0, durationMs: 5, context: { tokens: 10, estimated: false } };
    },
  };
  const relay = createTelegramRelay({
    api,
    session,
    allowedUsers: new Set(['42']),
    log: () => {},
    statusThrottleMs: 0,
    typingIntervalMs: 0,
  });

  await relay.handleUpdate({ update_id: 601, message: { chat: { id: 42 }, from: { id: 42 }, text: '/queue run tests after' } });
  await relay.turnQueue.waitForIdle();
  assert.deepEqual(seen, ['run tests after']);
  assert.ok(api.sent.some(m => m.text.includes('Done: run tests after')));
});

test('relay supports /plan draft, status, autonomous run, quiet milestone updates, and completion summary', async t => {
  const { mkdir, writeFile } = await import('node:fs/promises');
  const dir = await mkdtemp(join(tmpdir(), 'neon-tg-plan-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const api = createFakeTelegramApi();
  let stepIndex = 0;
  const session = {
    workspace: dir,
    model: 'gemini-4-neon',
    provider: 'gemini',
    bgCompactor: { awaitPending: async () => {} },
    getContext: () => ({ contents: [], tokens: 100 }),
    getUsage: () => ({ requests: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, thoughtTokens: 0, totalTokens: 0, costUsd: null }),
    getEffort: () => 'default',
    getAutoApprove: () => true,
    settings: () => ({ model: 'gemini-4-neon', provider: 'gemini' }),
    async turn(parts, _sig, _meta, hooks) {
      stepIndex++;
      // Verify autonomous plan turns never block on ask_user
      const askRes = await hooks.requestUserQuestion({ question: 'Continue?' });
      assert.equal(askRes.source, 'autonomous');
      const planFile = join(dir, '.neon', 'plan.md');
      if (stepIndex === 1) {
        await writeFile(planFile, '# Plan: Overnight Run\n\n- [x] 1. First step\n- [ ] 2. Second step\n');
      } else {
        await writeFile(planFile, '# Plan: Overnight Run\n\n- [x] 1. First step\n- [x] 2. Second step\n');
      }
      return { turnId: stepIndex, replyText: `Completed step ${stepIndex}`, rounds: 1, toolCalls: 0, shellCommands: 0, durationMs: 10, context: { tokens: 100, estimated: false } };
    },
  };

  const relay = createTelegramRelay({
    api,
    session,
    allowedUsers: new Set(['42']),
    log: () => {},
    statusThrottleMs: 0,
    typingIntervalMs: 0,
  });

  assert.ok(telegramBotCommands.some(c => c.command === 'plan'));

  // No plan yet -> helpful status message
  await relay.handleUpdate({ update_id: 701, message: { chat: { id: 42 }, from: { id: 42 }, text: '/plan' } });
  assert.match(api.sent.at(-1).text, /No plan found/);

  // Create .neon/plan.md and check /plan status
  await mkdir(join(dir, '.neon'), { recursive: true });
  await writeFile(join(dir, '.neon', 'plan.md'), '# Plan: Overnight Run\n\n- [ ] 1. First step\n- [ ] 2. Second step\n');
  await relay.handleUpdate({ update_id: 702, message: { chat: { id: 42 }, from: { id: 42 }, text: '/plan status' } });
  assert.match(api.sent.at(-1).text, /Overnight Run.*0\/2/s);

  // /plan run executes both milestones autonomously and sends silent progress + final completion summary
  await relay.handleUpdate({ update_id: 703, message: { chat: { id: 42 }, from: { id: 42 }, text: '/plan run' } });
  await relay.turnQueue.waitForIdle();
  await new Promise(r => setTimeout(r, 20));
  await relay.turnQueue.waitForIdle();

  assert.equal(stepIndex, 2);
  assert.equal(relay.planRunner.running, false);
  assert.ok(api.sent.some(m => m.text.includes('Plan 1/2 (50%)') && m.extra?.disable_notification === true));
  assert.ok(api.sent.some(m => m.text.includes('Plan Complete: Overnight Run') && !m.extra?.disable_notification));
});

test('relay /audit export supports edit-steps and preference formats, and /clear & /compact refresh hybrid phase', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-tg-export-fmt-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const auditPath = join(dir, 'sess.jsonl');
  const audit = createAuditLogger({ filePath: auditPath, sessionId: 'tg-exp-1' });
  audit.record('session.start', { model: 'gemini-4-neon', workspace: dir });
  audit.record('turn.start', { parts: [{ text: 'Edit file' }] }, { turnId: 1 });
  audit.record('turn.end', { status: 'completed', replyText: 'Done' }, { turnId: 1 });
  await audit.flush();

  const api = createFakeTelegramApi();
  const phaseUpdates = [];
  let ctxTokens = 5000;
  const session = {
    workspace: dir,
    model: 'gemini-4-neon',
    provider: 'gemini',
    bgCompactor: { awaitPending: async () => {} },
    getContext: () => ({ contents: [], tokens: ctxTokens }),
    getUsage: () => ({ requests: 1, inputTokens: 100, cachedTokens: 0, outputTokens: 20, thoughtTokens: 0, totalTokens: 120, costUsd: null }),
    getEffort: () => 'default',
    getAutoApprove: () => true,
    resetContext: () => { ctxTokens = 0; },
    compactNow: async () => { ctxTokens = 800; return { compacted: true, before: 5000, after: 800 }; },
    settings: () => ({ model: 'gemini-4-neon', provider: 'gemini' }),
    async turn() { return { replyText: 'ok', rounds: 1, toolCalls: 0, context: { contents: [], tokens: ctxTokens } }; },
  };

  const relay = createTelegramRelay({
    api,
    session,
    audit,
    allowedUsers: new Set(['42']),
    onPhase: (phase, ctx) => phaseUpdates.push({ phase, tokens: ctx?.tokens }),
    log: () => {},
    statusThrottleMs: 0,
    typingIntervalMs: 0,
  });

  await relay.handleUpdate({ update_id: 801, message: { chat: { id: 42 }, from: { id: 42 }, text: '/audit export edit-steps' } });
  assert.match(api.sent.at(-1).text, /Exported \d+ edit-steps/);

  await relay.handleUpdate({ update_id: 802, message: { chat: { id: 42 }, from: { id: 42 }, text: '/audit export preference' } });
  assert.match(api.sent.at(-1).text, /Exported \d+ preference/);

  await relay.handleUpdate({ update_id: 803, message: { chat: { id: 42 }, from: { id: 42 }, text: '/compact' } });
  assert.ok(phaseUpdates.some(p => p.phase === null && p.tokens === 800));

  await relay.handleUpdate({ update_id: 804, message: { chat: { id: 42 }, from: { id: 42 }, text: '/clear' } });
  assert.ok(phaseUpdates.some(p => p.phase === null && p.tokens === 0));

  await audit.close({ exitReason: 'normal' });
});

test('relay auto-starts planRunner when a turn triggers start_plan and supports /plan auto [on|ask|off]', async t => {
  const { mkdir, writeFile } = await import('node:fs/promises');
  const dir = await mkdtemp(join(tmpdir(), 'neon-tg-autoplan-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const api = createFakeTelegramApi();
  let autoPlanMode = 'on';
  let milestoneRuns = 0;
  const session = {
    workspace: dir,
    model: 'gemini-4-neon',
    provider: 'gemini',
    bgCompactor: { awaitPending: async () => {} },
    getContext: () => ({ contents: [], tokens: 100 }),
    getUsage: () => ({ requests: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, thoughtTokens: 0, totalTokens: 0, costUsd: null }),
    getEffort: () => 'default',
    getAutoApprove: () => true,
    getAutoPlan: () => autoPlanMode,
    setAutoPlan: next => { autoPlanMode = next; return autoPlanMode; },
    settings: () => ({ model: 'gemini-4-neon', provider: 'gemini' }),
    async turn(parts, _sig, meta) {
      const txt = parts[0]?.text || '';
      if (!meta?.planAutonomous && /go ahead/i.test(txt)) {
        await mkdir(join(dir, '.neon'), { recursive: true });
        await writeFile(join(dir, '.neon', 'plan.md'), '# Plan: Auto Improvements\n\n- [ ] 1. Step A\n- [ ] 2. Step B\n');
        return {
          turnId: 1,
          replyText: 'Created a 2-step plan — starting now.',
          rounds: 1,
          toolCalls: 1,
          shellCommands: 0,
          context: { contents: [], tokens: 120 },
          usage: session.getUsage(),
          autoPlanStarted: { title: 'Auto Improvements', total: 2, relPath: '.neon/plan.md' },
        };
      }
      milestoneRuns++;
      await writeFile(
        join(dir, '.neon', 'plan.md'),
        milestoneRuns === 1
          ? '# Plan: Auto Improvements\n\n- [x] 1. Step A\n- [ ] 2. Step B\n'
          : '# Plan: Auto Improvements\n\n- [x] 1. Step A\n- [x] 2. Step B\n',
      );
      return {
        turnId: 1 + milestoneRuns,
        replyText: `Completed milestone ${milestoneRuns}`,
        rounds: 1,
        toolCalls: 0,
        shellCommands: 0,
        context: { contents: [], tokens: 140 },
        usage: session.getUsage(),
      };
    },
  };

  const relay = createTelegramRelay({
    api,
    session,
    allowedUsers: new Set(['42']),
    log: () => {},
    statusThrottleMs: 0,
    typingIntervalMs: 0,
  });

  // Toggle /plan auto via Telegram command
  await relay.handleUpdate({ update_id: 901, message: { chat: { id: 42 }, from: { id: 42 }, text: '/plan auto ask' } });
  assert.equal(autoPlanMode, 'ask');
  assert.match(api.sent.at(-1).text, /Auto-plan set to ask/);

  await relay.handleUpdate({ update_id: 902, message: { chat: { id: 42 }, from: { id: 42 }, text: '/plan auto on' } });
  assert.equal(autoPlanMode, 'on');

  // Sending "great, go ahead" triggers start_plan -> planRunner automatically runs both milestones to 100%
  await relay.handleUpdate({ update_id: 903, message: { chat: { id: 42 }, from: { id: 42 }, text: 'great, go ahead' } });
  await relay.turnQueue.waitForIdle();
  await new Promise(r => setTimeout(r, 25));
  await relay.turnQueue.waitForIdle();

  assert.equal(milestoneRuns, 2);
  assert.ok(api.sent.some(m => m.text.includes('Auto-plan started:') && m.text.includes('Auto Improvements')));
  assert.ok(api.sent.some(m => m.text.includes('Plan Complete: Auto Improvements')));
});

test('relay drives hybrid createTaskPanel live activity updates and collapses cleanly on completion', async () => {
  const { stripVTControlCharacters } = await import('node:util');
  const { PassThrough } = await import('node:stream');
  const { createActivityPanel, terminal } = await import('./terminal.mjs');
  const api = createFakeTelegramApi();
  const plain = terminal(new PassThrough());
  const snapshots = [];
  let committed = null;
  const mockLive = {
    canLiveRender: true,
    setLiveBlock(lines) { snapshots.push(lines.map(stripVTControlCharacters)); },
    commitLiveBlock(lines) { committed = lines.map(stripVTControlCharacters); },
    clearLiveBlock() {},
  };

  const session = {
    getModel: () => 'gemini-4-neon',
    getEffort: () => 'default',
    getAutoApprove: () => true,
    getContext: () => ({ contents: [], tokens: 120 }),
    getUsage: () => ({ inputTokens: 100, outputTokens: 20, totalTokens: 120, calls: 1 }),
    bgCompactor: { awaitPending: async () => {} },
    async turn(_parts, _signal, _meta, hooks) {
      hooks.onRoundStart?.({ round: 1, context: { contents: [], tokens: 120 } });
      hooks.onBatchStart?.({ items: [{ index: 0 }] }, 1, { contents: [], tokens: 120 });
      hooks.onToolEvent?.({ phase: 'start', tool: 'shell', command: 'pytest -q', callIndex: 0 });
      hooks.onToolEvent?.({ phase: 'output', tool: 'shell', command: 'pytest -q', line: '3 passed', callIndex: 0 });
      hooks.onToolEvent?.({ phase: 'done', tool: 'shell', command: 'pytest -q', exitCode: 0, durationMs: 420, filesChanged: 1, callIndex: 0 });
      hooks.onRoundStart?.({ round: 2, context: { contents: [], tokens: 200 } });
      hooks.onToolEvent?.({ phase: 'start', tool: 'background_job', action: 'wait', jobId: 'bg-18', matchRegex: 'Epoch 5', callIndex: 1 });
      hooks.onToolEvent?.({ phase: 'done', tool: 'background_job', action: 'wait', jobId: 'bg-18', durationMs: 3100, callIndex: 1 });
      hooks.onReceiving?.({ round: 2 });
      return {
        turnId: 56,
        replyText: 'All checks passed.',
        rounds: 2,
        toolCalls: 2,
        shellCommands: 1,
        durationMs: 4200,
        context: { contents: [], tokens: 240 },
        usage: session.getUsage(),
      };
    },
  };

  const relay = createTelegramRelay({
    api,
    session,
    allowedUsers: new Set(['42']),
    log: () => {},
    statusThrottleMs: 0,
    typingIntervalMs: 0,
    createTaskPanel: item => createActivityPanel({
      live: mockLive,
      output: { columns: 100 },
      style: plain,
      taskId: item.id,
      label: item.label,
      source: 'telegram',
      animate: true,
      updateThrottleMs: 0,
    }),
  });

  await relay.handleUpdate({ update_id: 950, message: { chat: { id: 42 }, from: { id: 42 }, text: 'run tests and monitor bg-18' } });
  await relay.turnQueue.waitForIdle();

  const allText = snapshots.map(lines => lines.join('\n'));
  assert.ok(allText.some(s => s.includes('#1 · ➤ tg · Thinking')), 'expected Telegram badge in live activity panel header');
  assert.ok(allText.some(s => s.includes('▸ Shell · pytest -q (3 passed)')), 'expected live shell output in panel');
  assert.ok(allText.some(s => s.includes('▸ Bg · wait bg-18 (/Epoch 5/)')), 'expected in-flight background_job wait in panel');
  assert.ok(allText.some(s => s.includes('Receiving · r2')), 'expected receiving phase update in panel');
  assert.ok(committed && committed.length === 1 && /✓ 2 steps/.test(committed[0]), `expected collapsed summary, got: ${JSON.stringify(committed)}`);
});

test('relay mirrors local CLI turns live to Telegram with status, typing, approval wait, and full reply', async () => {
  const api = createFakeTelegramApi();
  const session = {
    model: 'gemini-3-pro-preview',
    provider: 'gemini',
    workspace: '/tmp/ws',
    bgCompactor: { awaitPending: async () => {}, cancel() {}, running: false },
    getEffort: () => 'default',
    getAutoApprove: () => false,
    getContext: () => ({ contents: [], tokens: 120, upperBound: 120, estimated: false, hasSummary: false }),
    getUsage: () => ({ calls: 1, inputTokens: 100, outputTokens: 20, totalTokens: 120, cachedTokens: 0, thoughtsTokens: 0, costUsd: null }),
  };

  const gate = Promise.withResolvers();
  let mirror = null;
  const externalQueue = createTurnQueue({
    async run(item) {
      mirror = relay.startLocalTurn({
        id: item.id,
        label: item.label,
        parts: item.parts,
        inputSource: item.inputSource,
      });
      await mirror.flush();
      mirror.onRoundStart({ round: 1 });
      mirror.onToolEvent({ phase: 'approval_requested', tool: 'shell', command: 'npm test', callIndex: 0 });
      await mirror.flush();
      await gate.promise;
      mirror.onToolEvent({ phase: 'start', tool: 'shell', command: 'npm test', callIndex: 0 });
      mirror.onToolEvent({ phase: 'done', tool: 'shell', command: 'npm test', exitCode: 0, callIndex: 0 });
      mirror.onToolEvent({ phase: 'done', tool: 'edit_file', path: 'app.mjs', change: 'modified', additions: 3, deletions: 1, callIndex: 1 });
      mirror.onStreamStart();
      await mirror.finish({ replyText: 'Fixed `app.mjs` and tests pass.', durationMs: 2400, shellCommands: 1 });
    },
  });

  // Single allowlisted user — should mirror immediately even before the user texts Telegram.
  const relay = createTelegramRelay({
    api,
    session,
    allowedUsers: new Set(['42']),
    externalQueue,
    log: () => {},
    statusThrottleMs: 0,
    typingIntervalMs: 0,
  });

  externalQueue.enqueue({
    label: 'fix the failing test',
    parts: [{ text: 'fix the failing test' }],
    inputSource: 'interactive',
  });

  // Wait until mirror has posted prompt + status + approval wait
  while (!api.edits.some(e => e.text.includes('Waiting for CLI approval'))) {
    await new Promise(r => setTimeout(r, 5));
  }

  // Prompt and initial status were sent silently to the single allowlisted user (42)
  assert.equal(api.sent[0].chat.id, 42);
  assert.match(api.sent[0].text, /💻 <b>You \(CLI\):<\/b>\nfix the failing test/);
  assert.equal(api.sent[0].extra.disable_notification, true);
  assert.match(api.sent[1].text, /💻 ⏳ Task #1 · Thinking…/);
  assert.equal(api.sent[1].extra.disable_notification, true);
  assert.ok(api.actions.some(a => a.chatId === 42 && a.action === 'typing'));
  assert.ok(api.edits.some(e => e.text.includes('💻 ⏸ Task #1 · Waiting for CLI approval…')));

  // Queue a Telegram follow-up and check /status and /queue while CLI turn is active
  await relay.handleUpdate({ update_id: 1, message: { chat: { id: 42 }, from: { id: 42 }, text: '/queue run lint after' } });
  await relay.handleUpdate({ update_id: 2, message: { chat: { id: 42 }, from: { id: 42 }, text: '/status' } });
  const statusText = api.sent.at(-1).text;
  assert.match(statusText, /<b>Active:<\/b> 💻 CLI · Task #1 · <b>⏸ Waiting for CLI approval<\/b> \(\d+s\)/);
  assert.match(statusText, /<i>Prompt:<\/i> fix the failing test/);
  assert.match(statusText, /<i>Last step:<\/i> Awaiting approval: npm test/);
  assert.match(statusText, /<b>Queued:<\/b> 1/);

  await relay.handleUpdate({ update_id: 3, message: { chat: { id: 42 }, from: { id: 42 }, text: '/queue' } });
  const queueText = api.sent.at(-1).text;
  assert.match(queueText, /Running \(💻 CLI\): Task #1 · ⏸ Waiting for CLI approval/);
  assert.match(queueText, /Queued #1 \(📱 Telegram\): Task #2 · run lint after/);

  // Clear queued item before releasing gate so queue becomes idle cleanly
  externalQueue.clearPending();
  gate.resolve();
  await externalQueue.waitForIdle();

  // Status collapsed into expandable blockquote and full reply mirrored silently
  const finalEdit = api.edits.at(-1);
  assert.match(finalEdit.text, /💻 ✓ 2 steps · edited 1 file · 1 shell · 2\.4s/);
  assert.ok(finalEdit.text.includes('<blockquote expandable>'));
  const finalReply = api.sent.at(-1);
  assert.equal(finalReply.text, 'Fixed `app.mjs` and tests pass.');
  assert.equal(finalReply.extra.format, 'markdown');
  assert.equal(finalReply.extra.disable_notification, true);
  assert.equal(relay.getActiveTaskState(), null);
});

test('local turn mirror deletes 0-step status message, handles cancel/fail, and respects setup mode', async () => {
  const api = createFakeTelegramApi();
  const session = {
    model: 'gemini-3-pro-preview',
    workspace: '/tmp/ws',
    bgCompactor: { awaitPending: async () => {}, cancel() {}, running: false },
    getEffort: () => 'default',
    getAutoApprove: () => true,
    getContext: () => ({ contents: [], tokens: 0, upperBound: 0, estimated: false, hasSummary: false }),
  };

  // Setup mode (no allowed users) must never emit unsolicited Telegram messages
  const setupRelay = createTelegramRelay({
    api,
    session,
    allowedUsers: new Set(),
    log: () => {},
    statusThrottleMs: 0,
    typingIntervalMs: 0,
  });
  const setupMirror = setupRelay.startLocalTurn({ id: 1, label: 'secret', parts: [{ text: 'secret' }] });
  assert.equal(setupRelay.getActiveTaskState()?.label, 'secret');
  await setupMirror.finish({ replyText: 'done', durationMs: 100 });
  assert.equal(api.sent.length, 0);
  assert.equal(setupRelay.getActiveTaskState(), null);

  // 0-step turn deletes temporary status message and still delivers prompt + reply
  const relay = createTelegramRelay({
    api,
    session,
    allowedUsers: new Set(['42']),
    log: () => {},
    statusThrottleMs: 0,
    typingIntervalMs: 0,
  });
  const quickMirror = relay.startLocalTurn({ id: 2, label: 'hi', parts: [{ text: 'hi' }] });
  await quickMirror.flush();
  const statusId = api.sent[1].message_id;
  await quickMirror.finish({ replyText: 'Hello from CLI!', durationMs: 300 });
  assert.ok(api.deleted.some(d => d.messageId === statusId));
  assert.equal(api.sent.at(-1).text, 'Hello from CLI!');

  // Cancelled local turn edits status message with cancelled notice
  const cancelMirror = relay.startLocalTurn({ id: 3, label: 'long job', parts: [{ text: 'long job' }] });
  await cancelMirror.flush();
  await cancelMirror.cancel(Object.assign(Error('Cancelled.'), { name: 'AbortError' }));
  assert.ok(api.edits.some(e => e.text.includes('💻 ⛔ Task #3 cancelled')));

  // Failed local turn edits status message and posts redacted error
  const failMirror = relay.startLocalTurn({ id: 4, label: 'bad job', parts: [{ text: 'bad job' }] });
  await failMirror.flush();
  await failMirror.fail(Error('network exploded'));
  assert.ok(api.edits.some(e => e.text.includes('💻 ❌ Task #4 failed.')));
  assert.match(api.sent.at(-1).text, /💻 ❌ Error \(Task #4\): network exploded/);
});

test('extractConversationHistory and /history [n|all] show full session history, summary, and live in-progress task', async () => {
  const context = {
    hasSummary: true,
    tokens: 950,
    upperBound: 950,
    estimated: false,
    contents: [
      { role: 'user', parts: [{ text: 'Recall the summary of our earlier conversation.' }] },
      { role: 'model', parts: [{ text: 'We initialized the repo and added unit tests.' }] },
      { role: 'user', parts: [{ text: 'Inspect config.mjs' }, { inlineData: { mimeType: 'image/png', data: 'AAAA' } }] },
      {
        role: 'model',
        parts: [
          { thought: true, text: 'SECRET_THOUGHT_SHOULD_BE_OMITTED' },
          { text: 'Checking config now.' },
          { functionCall: { name: 'read_file', args: { path: 'config.mjs' } } },
          { functionCall: { name: 'read_file', args: { path: 'package.json' } } },
        ],
      },
      {
        role: 'user',
        parts: [
          { functionResponse: { name: 'read_file', response: { text: 'export default {}' } } },
          { functionResponse: { name: 'read_file', response: { text: '{}' } } },
          { text: '[Mid-turn user steering]: also check exports' },
        ],
      },
      { role: 'model', parts: [{ text: 'Config looks clean and exports default.' }] },
      { role: 'user', parts: [{ text: 'Add a helper function' }] },
      { role: 'model', parts: [{ text: 'Added `formatName()`.' }] },
    ],
  };

  const parsed = extractConversationHistory(context);
  assert.equal(parsed.summary, 'We initialized the repo and added unit tests.');
  assert.equal(parsed.turns.length, 2);
  assert.equal(parsed.turns[0].user, 'Inspect config.mjs\n[image/png]');
  assert.deepEqual(parsed.turns[0].steers, ['also check exports']);
  assert.deepEqual(parsed.turns[0].tools, ['read_file', 'read_file']);
  assert.equal(parsed.turns[0].assistant, 'Checking config now.\n\nConfig looks clean and exports default.');
  assert.ok(!parsed.turns[0].assistant.includes('SECRET_THOUGHT'));
  assert.equal(parsed.turns[1].user, 'Add a helper function');
  assert.equal(parsed.turns[1].assistant, 'Added `formatName()`.');

  assert.ok(telegramBotCommands.some(c => c.command === 'history'));

  const api = createFakeTelegramApi();
  const session = {
    model: 'gemini-3-pro-preview',
    workspace: '/tmp/ws',
    bgCompactor: { awaitPending: async () => {}, cancel() {}, running: false },
    getEffort: () => 'default',
    getAutoApprove: () => true,
    getContext: () => context,
  };
  const relay = createTelegramRelay({
    api,
    session,
    allowedUsers: new Set(['42']),
    log: () => {},
    statusThrottleMs: 0,
    typingIntervalMs: 0,
  });

  // /history 1 slices to last turn and hints about /history all
  await relay.handleUpdate({ update_id: 10, message: { chat: { id: 42 }, from: { id: 42 }, text: '/history 1' } });
  await relay.flushOutbound();
  const hist1 = api.sent.at(-1).text;
  assert.match(hist1, /showing last 1 of 2 turns/);
  assert.ok(!hist1.includes('Inspect config.mjs'));
  assert.ok(hist1.includes('Add a helper function'));
  assert.ok(hist1.includes('Added `formatName()`.'));

  // /history all includes compacted summary + all turns + active CLI task if running
  const liveMirror = relay.startLocalTurn({ id: 9, label: 'run full suite', parts: [{ text: 'run full suite' }] });
  liveMirror.onRoundStart({ round: 2 });
  await liveMirror.flush();
  await relay.handleUpdate({ update_id: 11, message: { chat: { id: 42 }, from: { id: 42 }, text: '/history all' } });
  await relay.flushOutbound();
  const histAll = api.sent.at(-1).text;
  assert.ok(histAll.includes('We initialized the repo and added unit tests.'));
  assert.ok(histAll.includes('Inspect config.mjs'));
  assert.ok(histAll.includes('read_file ×2'));
  assert.ok(histAll.includes('Steered: also check exports'));
  assert.ok(histAll.includes('Config looks clean and exports default.'));
  assert.ok(histAll.includes('Added `formatName()`.'));
  assert.match(histAll, /⏳ \*\*In progress:\*\* 💻 CLI · Task #9 · Thinking · round 2/);
  liveMirror.cleanup();

  // Invalid /history arg returns concise usage help
  await relay.handleUpdate({ update_id: 12, message: { chat: { id: 42 }, from: { id: 42 }, text: '/history nope' } });
  assert.match(api.sent.at(-1).text, /Use \/history \[n\|all\]/);
});

test('createTelegramApi.sendMessage preserves disable_notification across split chunks', async () => {
  const payloads = [];
  const api = createTelegramApi('FAKE_TOKEN', {
    fetchImpl: async (_url, init) => {
      payloads.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ ok: true, result: { message_id: payloads.length } }), { status: 200 });
    },
  });
  const longText = ('Paragraph line with text.\n\n').repeat(300);
  await api.sendMessage(42, longText, { format: 'markdown', disable_notification: true });
  assert.ok(payloads.length >= 2);
  for (const p of payloads) {
    assert.equal(p.disable_notification, true);
  }
});

test('markdownToTelegramHtml handles underscore italics, nested/overlapping markers, rich fences, unpiped tables, and valid HTML nesting', () => {
  const md = [
    '## **C# & TypeScript**',
    '### *Subheading*',
    '',
    'Supports ***bold italic***, **bold with *italic* inside**, *italic with **bold** inside*, and _underscore italic_ plus _Tools: read_file ×2_.',
    'Preserves snake_case_name, __init__, 2*3 + 4*5, and `` `backtick` ``.',
    'Safe on unbalanced **foo *bar** baz* and stray **marker',
    '> Quoted line with **bold**',
    '> - Quoted bullet',
    '> > Nested quote line',
    'After quote with stray **end',
    '',
    'See [**Wiki** `doc`](https://en.wikipedia.org/wiki/Foo_(bar)).',
    '',
    '  ```ts title="app.ts"',
    '  const ok = a < b;',
    '  ```',
    '',
    '````md',
    '```js',
    'console.log(1);',
    '```',
    '````',
    '',
    '~~~bash',
    'echo hi',
    '~~~',
    '',
    'Key | Value',
    '--- | ---',
    '**k1** | `v1`',
  ].join('\n');

  const html = markdownToTelegramHtml(md);

  // Headings avoid double-wrapping <b><b> or stripping C#
  assert.ok(html.includes('<b>C# &amp; TypeScript</b>'));
  assert.ok(!html.includes('<b><b>'));
  assert.ok(html.includes('<b><i>Subheading</i></b>'));
  assert.ok(!html.includes('<i><i>'));

  // Inline styles + boundary protection
  assert.ok(html.includes('<b><i>bold italic</i></b>'));
  assert.ok(html.includes('<b>bold with <i>italic</i> inside</b>'));
  assert.ok(html.includes('<i>italic with <b>bold</b> inside</i>'));
  assert.ok(html.includes('<i>underscore italic</i>'));
  assert.ok(html.includes('<i>Tools: read_file ×2</i>'));
  assert.ok(html.includes('snake_case_name'));
  assert.ok(html.includes('__init__'));
  assert.ok(html.includes('2*3 + 4*5'));
  assert.ok(html.includes('<code>`backtick`</code>'));

  // No overlapping or cross-block HTML tags
  assert.ok(html.includes('<b>foo *bar</b> baz*'));
  assert.ok(!html.includes('<i>bar</b>'));
  assert.ok(html.includes('<blockquote>Quoted line with <b>bold</b>\n• Quoted bullet\nNested quote line</blockquote>'));
  assert.ok(!/<blockquote>[\s\S]*<blockquote>/.test(html));

  // Formatted link label + URL with parentheses
  assert.ok(html.includes('<a href="https://en.wikipedia.org/wiki/Foo_(bar)"><b>Wiki</b> <code>doc</code></a>'));

  // Indented fence with rich info string, 4-backtick outer fence, and tilde fence
  assert.ok(html.includes('<pre><code class="language-ts">const ok = a &lt; b;</code></pre>'));
  assert.ok(html.includes('<pre><code class="language-md">```js\nconsole.log(1);\n```</code></pre>'));
  assert.ok(html.includes('<pre><code class="language-bash">echo hi</code></pre>'));

  // Unpiped GFM table
  assert.ok(html.includes('<pre>Key │ Value\n────┼──────\nk1  │ v1</pre>'));
});

test('createTelegramApi.sendMessage sub-splits markdown chunks whose HTML exceeds 4096 chars instead of dropping formatting', async () => {
  const payloads = [];
  const api = createTelegramApi('FAKE_TOKEN', {
    fetchImpl: async (_url, init) => {
      payloads.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ ok: true, result: { message_id: payloads.length } }), { status: 200 });
    },
  });

  // Raw markdown is ~2600 chars (< 3500), but HTML escaping `<>&` + `<code>` expands it well past 4096 chars.
  const denseLine = 'Check `a<b&&c>d` & **x<y>**\n';
  const denseMarkdown = denseLine.repeat(95);
  assert.ok(denseMarkdown.length < 3500);
  assert.ok(markdownToTelegramHtml(denseMarkdown).length > 4096);

  await api.sendMessage(42, denseMarkdown, { format: 'markdown' });
  assert.ok(payloads.length >= 2, 'expected dynamic sub-split into multiple HTML messages');
  for (const p of payloads) {
    assert.equal(p.parse_mode, 'HTML', 'expected every chunk to remain formatted as HTML');
    assert.ok(p.text.length <= 4096, `expected chunk HTML <= 4096, got ${p.text.length}`);
  }
});

test('CLI mirroring and /history never disclose private session content to group chats', async () => {
  const api = createFakeTelegramApi();
  const session = {
    model: 'gemini-3-pro-preview',
    workspace: '/tmp/ws',
    bgCompactor: { awaitPending: async () => {}, cancel() {}, running: false },
    getEffort: () => 'default',
    getAutoApprove: () => true,
    getContext: () => ({
      contents: [
        { role: 'user', parts: [{ text: 'private prompt' }] },
        { role: 'model', parts: [{ text: 'private answer' }] },
      ],
      tokens: 40,
      upperBound: 40,
      estimated: false,
      hasSummary: false,
    }),
  };

  // Multi-user allowlist: allowlisted user 42 sends /help and /history in a group chat (-100555)
  const relay = createTelegramRelay({
    api,
    session,
    allowedUsers: new Set(['42', '99']),
    log: () => {},
    statusThrottleMs: 0,
    typingIntervalMs: 0,
  });

  await relay.handleUpdate({
    update_id: 1,
    message: { chat: { id: -100555, type: 'group' }, from: { id: 42 }, text: '/help' },
  });
  await relay.handleUpdate({
    update_id: 2,
    message: { chat: { id: -100555, type: 'group' }, from: { id: 42 }, text: '/history' },
  });
  await relay.flushOutbound();
  assert.match(api.sent.at(-1).text, /only available in a private chat/);
  assert.ok(!api.sent.some(m => m.chat.id === -100555 && m.text.includes('private prompt')));

  // Local CLI turn must NOT mirror into group -100555
  const m1 = relay.startLocalTurn({ id: 1, label: 'secret cli prompt', parts: [{ text: 'secret cli prompt' }] });
  await m1.finish({ replyText: 'secret cli reply', durationMs: 50 });
  assert.ok(!api.sent.some(m => m.chat.id === -100555 && m.text.includes('secret cli')));

  // Once user 42 interacts in their private DM, mirroring targets private chat 42 only
  await relay.handleUpdate({
    update_id: 3,
    message: { chat: { id: 42, type: 'private' }, from: { id: 42 }, text: '/status' },
  });
  const m2 = relay.startLocalTurn({ id: 2, label: 'private cli prompt', parts: [{ text: 'private cli prompt' }] });
  await m2.finish({ replyText: 'private cli reply', durationMs: 50 });
  assert.ok(api.sent.some(m => m.chat.id === 42 && m.text.includes('private cli prompt')));
  assert.ok(!api.sent.some(m => m.chat.id === -100555 && m.text.includes('private cli')));
});

test('extractConversationHistory reassembles streamed SSE fragments, redacts split secrets, and keeps standalone steers in their turn', async () => {
  const context = {
    hasSummary: true,
    tokens: 200,
    upperBound: 200,
    estimated: false,
    contents: [
      { role: 'user', parts: [{ text: 'Recall the summary of our earlier conversation.' }] },
      { role: 'model', parts: [{ text: 'Sum' }, { text: 'mary with ' }, { text: 'TOP_' }, { text: 'SECRET' }] },
      { role: 'user', parts: [{ text: 'Fix parser.mjs' }] },
      { role: 'model', parts: [{ text: 'Hel' }, { text: 'lo ' }, { text: 'wor' }, { text: 'ld: ' }, { text: 'TOP_' }, { text: 'SECRET' }] },
      { role: 'user', parts: [{ text: '[Mid-turn user steering]: also update tests\n[Mid-turn user steering]: keep it short' }] },
      { role: 'model', parts: [{ text: 'Done ' }, { text: 'with tests.' }] },
    ],
  };

  const parsed = extractConversationHistory(context);
  assert.equal(parsed.summary, 'Summary with TOP_SECRET');
  assert.equal(parsed.turns.length, 1, 'standalone steering message must stay in turn 1');
  assert.equal(parsed.turns[0].user, 'Fix parser.mjs');
  assert.deepEqual(parsed.turns[0].steers, ['also update tests', 'keep it short']);
  assert.equal(parsed.turns[0].assistant, 'Hello world: TOP_SECRET\n\nDone with tests.');

  const api = createFakeTelegramApi();
  const relay = createTelegramRelay({
    api,
    session: {
      model: 'gemini-3-pro-preview',
      workspace: '/tmp/ws',
      bgCompactor: { awaitPending: async () => {}, cancel() {}, running: false },
      getEffort: () => 'default',
      getAutoApprove: () => true,
      getContext: () => context,
    },
    allowedUsers: new Set(['42']),
    redact: s => String(s).replaceAll('TOP_SECRET', '[REDACTED]'),
    log: () => {},
  });

  await relay.handleUpdate({ update_id: 1, message: { chat: { id: 42, type: 'private' }, from: { id: 42 }, text: '/history 1' } });
  await relay.flushOutbound();
  const out = api.sent.at(-1).text;
  assert.ok(out.includes('Fix parser.mjs'));
  assert.ok(out.includes('Hello world: [REDACTED]'));
  assert.ok(out.includes('Summary with [REDACTED]'));
  assert.ok(!out.includes('TOP_SECRET'), 'secret split across SSE parts must be redacted');
});

test('markdownToTelegramHtml avoids ReDoS on unclosed links and splitTelegramMarkdown terminates on long fence info strings', () => {
  const unclosedLink = `[click](https://example.com/${'a'.repeat(30000)}`;
  const t0 = performance.now();
  const html = markdownToTelegramHtml(`${unclosedLink}\n\nCol1 | Col2\n--- | ---\n${unclosedLink} | ok`);
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 500, `expected linear-time link scan, took ${elapsedMs.toFixed(1)}ms`);
  assert.ok(html.includes('https://example.com/'));

  const longFenceMd = '```' + 'language-with-very-long-metadata-'.repeat(4) + '\n' + 'const x = 1;\n'.repeat(12) + '```';
  const chunks = splitTelegramMarkdown(longFenceMd, 100);
  assert.ok(chunks.length >= 2 && chunks.length < 30, `expected bounded chunk count, got ${chunks.length}`);
  assert.ok(chunks.join('\n').includes('const x = 1;'));
});

test('consecutive mirrored local turns deliver in strict FIFO order and /history does not block /cancel', async () => {
  const events = [];
  let nextId = 1;
  const delay1 = Promise.withResolvers();
  const historyGate = Promise.withResolvers();
  let holdFirstDelete = true;
  let holdHistorySend = false;

  const api = {
    sent: [],
    edits: [],
    deleted: [],
    actions: [],
    async sendMessage(chatId, text, extra = {}) {
      if (holdHistorySend && String(text).includes('Conversation History')) {
        await historyGate.promise;
      }
      const msg = { message_id: nextId++, chat: { id: chatId }, text, extra };
      api.sent.push(msg);
      events.push(`send:${text.slice(0, 28)}`);
      return [msg];
    },
    async editMessageText(chatId, messageId, text, extra = {}) {
      api.edits.push({ chatId, messageId, text, extra });
      return { message_id: messageId };
    },
    async deleteMessage(chatId, messageId) {
      if (holdFirstDelete) {
        holdFirstDelete = false;
        await delay1.promise;
      }
      api.deleted.push({ chatId, messageId });
      return true;
    },
    async sendChatAction(chatId, action) {
      api.actions.push({ chatId, action });
      return true;
    },
  };

  const turnGate = Promise.withResolvers();
  let cancelledActive = false;
  const externalQueue = createTurnQueue({
    async run(_item, signal) {
      await new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => {
          cancelledActive = true;
          reject(Object.assign(Error('Cancelled.'), { name: 'AbortError' }));
        }, { once: true });
        turnGate.promise.then(resolve);
      });
    },
  });

  const relay = createTelegramRelay({
    api,
    session: {
      model: 'gemini-3-pro-preview',
      workspace: '/tmp/ws',
      bgCompactor: { awaitPending: async () => {}, cancel() {}, running: false },
      getEffort: () => 'default',
      getAutoApprove: () => true,
      getContext: () => ({
        contents: [
          { role: 'user', parts: [{ text: 'earlier q' }] },
          { role: 'model', parts: [{ text: 'earlier a' }] },
        ],
        tokens: 20,
        upperBound: 20,
        estimated: false,
        hasSummary: false,
      }),
    },
    allowedUsers: new Set(['42']),
    externalQueue,
    log: () => {},
    statusThrottleMs: 0,
    typingIntervalMs: 0,
  });

  // Start Turn 1, finish it (blocked on deleteMessage), then immediately start & finish Turn 2
  const m1 = relay.startLocalTurn({ id: 1, label: 'prompt one', parts: [{ text: 'prompt one' }] });
  const f1 = m1.finish({ replyText: 'reply one', durationMs: 100 });
  const m2 = relay.startLocalTurn({ id: 2, label: 'prompt two', parts: [{ text: 'prompt two' }] });
  const f2 = m2.finish({ replyText: 'reply two', durationMs: 100 });

  delay1.resolve();
  await Promise.all([f1, f2]);

  const idxP1 = api.sent.findIndex(m => m.text.includes('prompt one'));
  const idxR1 = api.sent.findIndex(m => m.text.includes('reply one'));
  const idxP2 = api.sent.findIndex(m => m.text.includes('prompt two'));
  const idxR2 = api.sent.findIndex(m => m.text.includes('reply two'));
  assert.ok(idxP1 >= 0 && idxP1 < idxR1 && idxR1 < idxP2 && idxP2 < idxR2, `expected FIFO order, got indices ${[idxP1, idxR1, idxP2, idxR2]}`);

  // Non-blocking /history: start an active task, trigger blocked /history all, and verify /cancel executes immediately
  externalQueue.enqueue({ label: 'busy work', parts: [{ text: 'busy work' }] });
  holdHistorySend = true;
  await relay.handleUpdate({ update_id: 1, message: { chat: { id: 42, type: 'private' }, from: { id: 42 }, text: '/history all' } });
  await relay.handleUpdate({ update_id: 2, message: { chat: { id: 42, type: 'private' }, from: { id: 42 }, text: '/cancel' } });
  assert.equal(cancelledActive, true, '/cancel must run immediately while /history delivery is still in flight');
  historyGate.resolve();
  await relay.shutdown();
});

test('group chats hide /status and /queue prompts, block /resume, plan labels redact secrets, and link scanner scales linearly', async () => {
  const api = createFakeTelegramApi();
  const enqueued = [];
  const externalQueue = {
    enqueue(item) { enqueued.push(item); return { item: { id: 9, ...item }, position: 1 }; },
    snapshot: () => ({
      busy: true,
      pendingCount: 1,
      active: { id: 1, label: 'TOP_SECRET_PROMPT', inputSource: 'cli', startedAt: Date.now() - 5000 },
      pending: [{ id: 2, label: 'QUEUED_SECRET_PROMPT', inputSource: 'cli' }],
    }),
    cancelActive: () => false,
    waitForIdle: async () => {},
  };

  const relay = createTelegramRelay({
    api,
    session: {
      model: 'gemini-3-pro-preview',
      workspace: '/tmp/ws',
      bgCompactor: { awaitPending: async () => {}, cancel() {}, running: false },
      getEffort: () => 'default',
      getAutoApprove: () => true,
      getContext: () => ({ contents: [], tokens: 10, upperBound: 20, estimated: false, hasSummary: false }),
      getUsage: () => ({ requests: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, thoughtTokens: 0, totalTokens: 0, costUsd: null }),
    },
    allowedUsers: new Set(['42']),
    externalQueue,
    log: () => {},
    statusThrottleMs: 0,
    typingIntervalMs: 0,
  });

  // Group chat /status hides prompt label
  await relay.handleUpdate({ update_id: 1, message: { chat: { id: -999, type: 'supergroup' }, from: { id: 42 }, text: '/status' } });
  assert.equal(api.sent.at(-1).text.includes('TOP_SECRET_PROMPT'), false, 'group /status must not disclose active prompt');

  // Group chat /queue hides prompt labels
  await relay.handleUpdate({ update_id: 2, message: { chat: { id: -999, type: 'supergroup' }, from: { id: 42 }, text: '/queue' } });
  assert.equal(api.sent.at(-1).text.includes('TOP_SECRET_PROMPT'), false, 'group /queue must not disclose active prompt');
  assert.equal(api.sent.at(-1).text.includes('QUEUED_SECRET_PROMPT'), false, 'group /queue must not disclose queued prompt');

  // Group chat /resume is blocked
  await relay.handleUpdate({ update_id: 3, message: { chat: { id: -999, type: 'supergroup' }, from: { id: 42 }, text: '/resume' } });
  assert.match(api.sent.at(-1).text, /private chat/i);

  // Group chat /bg logs and /plan status are blocked
  await relay.handleUpdate({ update_id: 31, message: { chat: { id: -999, type: 'supergroup' }, from: { id: 42 }, text: '/bg logs bg-1' } });
  assert.match(api.sent.at(-1).text, /private chat/i);
  await relay.handleUpdate({ update_id: 32, message: { chat: { id: -999, type: 'supergroup' }, from: { id: 42 }, text: '/plan status' } });
  assert.match(api.sent.at(-1).text, /private chat/i);

  // /plan draft label redacts secrets before truncation
  const secretArg = 'Deploy using sk-proj-supersecretkey1234567890abcdef and verify everything works properly';
  await relay.handleUpdate({ update_id: 4, message: { chat: { id: 42, type: 'private' }, from: { id: 42 }, text: `/plan ${secretArg}` } });
  assert.ok(enqueued.length >= 1);
  assert.equal(enqueued.at(-1).label.includes('sk-proj-supersecret'), false, '/plan label must redact secret before truncating');

  // Strictly linear Markdown link scanning on adversarial malformed inputs
  const t0 = performance.now();
  markdownToTelegramHtml('['.repeat(30000) + '](https://example.com');
  markdownToTelegramHtml('[a](https://'.repeat(5000));
  markdownToTelegramHtml('[a](https://x('.repeat(5000) + ')');
  assert.ok(performance.now() - t0 < 500, 'replaceMarkdownLinks must scale linearly on adversarial inputs');
});

test('parseTelegramCommand parses status, on, off, aliases, and invalid args', () => {
  assert.deepEqual(parseTelegramCommand(''), { action: 'status' });
  assert.deepEqual(parseTelegramCommand('   status  '), { action: 'status' });
  assert.deepEqual(parseTelegramCommand('on'), { action: 'on' });
  assert.deepEqual(parseTelegramCommand('START'), { action: 'on' });
  assert.deepEqual(parseTelegramCommand('enable'), { action: 'on' });
  assert.deepEqual(parseTelegramCommand('off'), { action: 'off' });
  assert.deepEqual(parseTelegramCommand('stop'), { action: 'off' });
  assert.deepEqual(parseTelegramCommand('disable'), { action: 'off' });
  assert.deepEqual(parseTelegramCommand('12345:secret-token'), { action: 'invalid', raw: '12345:secret-token' });
  assert.deepEqual(parseTelegramCommand('on extra'), { action: 'invalid', raw: 'on extra' });
});

test('createTelegramRuntime supports hot-enabling, hot-disabling, offset retention, dynamic redaction, and queue cleanup', async () => {
  const redact = createRedactor(['initial-secret']);
  const auditEvents = [];
  const stateSnapshots = [];
  const pollOffsetsSeen = [];
  let shutdownCount = 0;
  let updatesBatch = [{ update_id: 50, message: { chat: { id: 42, type: 'private' }, from: { id: 42 }, text: '/status' } }];
  let firstPollDelivered = Promise.withResolvers();
  let configToReturn = { token: '', allowedUsers: new Set(['42']), feedbackButtons: false };

  const activeGate = Promise.withResolvers();
  const activeCancelled = Promise.withResolvers();
  const executed = [];
  const turnQueue = createTurnQueue({
    async run(item, signal) {
      executed.push(item.label);
      if (item.label === 'tg-active') {
        signal.addEventListener('abort', () => activeCancelled.resolve(), { once: true });
        await new Promise((resolve, reject) => {
          signal.addEventListener('abort', () => reject(Object.assign(new Error('Cancelled.'), { name: 'AbortError' })), { once: true });
          activeGate.promise.then(resolve);
        });
      }
    },
  });

  const runtime = createTelegramRuntime({
    resolveConfig: async () => configToReturn,
    createApiImpl: () => ({
      async getMe() { return { id: 777, username: 'neon_test_bot' }; },
      async setMyCommands() {},
      async getUpdates({ offset }, signal) {
        pollOffsetsSeen.push(offset);
        if (updatesBatch.length) {
          const out = updatesBatch.splice(0);
          return out;
        }
        firstPollDelivered.resolve();
        await new Promise((_resolve, reject) => {
          if (signal.aborted) reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
          else signal.addEventListener('abort', () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })), { once: true });
        });
        return [];
      },
    }),
    createRelayImpl: () => ({
      feedbackButtons: false,
      async handleUpdate() {},
      async shutdown() { shutdownCount += 1; },
    }),
    turnQueue,
    onSecret: secret => redact.add(secret),
    onStateChange: snap => stateSnapshots.push(snap),
    audit: { record(type, data) { auditEvents.push({ type, data }); } },
    pollingOptions: () => ({ log: () => {}, redact }),
  });

  // Missing token fails cleanly and leaves Telegram disabled
  await assert.rejects(() => runtime.start(), /TELEGRAM_BOT_TOKEN/);
  assert.equal(runtime.enabled, false);
  assert.equal(runtime.relay, null);

  // Hot-enable after token is configured
  const liveToken = '999999:ABC-hot-secret-token';
  configToReturn = { token: liveToken, allowedUsers: new Set(['42']), feedbackButtons: false };
  const startRes = await runtime.start();
  assert.equal(startRes.ok, true);
  assert.equal(startRes.alreadyRunning, false);
  assert.equal(runtime.enabled, true);
  assert.equal(runtime.botTag, '@neon_test_bot');
  assert.equal(redact(`leak ${liveToken}`), 'leak [redacted]');
  await firstPollDelivered.promise;
  assert.deepEqual(pollOffsetsSeen.slice(0, 2), [0, 51]);

  // Starting again while enabled is an idempotent no-op
  const dupStart = await runtime.start();
  assert.equal(dupStart.ok, true);
  assert.equal(dupStart.alreadyRunning, true);

  // Enqueue an active Telegram task, a queued Telegram task, and a queued local task
  turnQueue.enqueue({ label: 'tg-active', parts: [], chatId: 42, inputSource: 'telegram' });
  turnQueue.enqueue({ label: 'tg-queued', parts: [], chatId: 42, inputSource: 'telegram' });
  turnQueue.enqueue({ label: 'local-queued', parts: [], inputSource: 'interactive' });

  // Hot-disable cancels active Telegram task, removes queued Telegram task, keeps local queued task
  const stopRes = await runtime.stop({ reason: 'command' });
  assert.equal(stopRes.ok, true);
  assert.equal(stopRes.alreadyStopped, false);
  assert.equal(stopRes.cancelledActive, true);
  assert.equal(stopRes.removedQueued, 1);
  assert.equal(runtime.enabled, false);
  assert.equal(runtime.relay, null);
  assert.equal(shutdownCount, 1);

  await activeCancelled.promise;
  await turnQueue.waitForIdle();
  assert.deepEqual(executed, ['tg-active', 'local-queued']);

  // Stopping again is an idempotent no-op
  const dupStop = await runtime.stop();
  assert.equal(dupStop.ok, true);
  assert.equal(dupStop.alreadyStopped, true);

  // Re-enabling resumes polling from the remembered offset (51) without replaying update 50
  firstPollDelivered = Promise.withResolvers();
  const restartRes = await runtime.start();
  assert.equal(restartRes.ok, true);
  await firstPollDelivered.promise;
  assert.equal(pollOffsetsSeen.at(-1), 51);

  await runtime.stop({ reason: 'shutdown', recordAudit: false });
  assert.deepEqual(auditEvents.map(e => e.type), ['telegram.enabled', 'telegram.disabled', 'telegram.enabled']);
  assert.equal(stateSnapshots.at(-1).enabled, false);
});

test('createTelegramRuntime.stop({ force: true }) aborts an in-flight start cleanly', async () => {
  const getMeStarted = Promise.withResolvers();
  const runtime = createTelegramRuntime({
    resolveConfig: async () => ({ token: '123456:token-abort-test', allowedUsers: new Set(['42']) }),
    createApiImpl: () => ({
      async getMe(signal) {
        getMeStarted.resolve();
        await new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })), { once: true });
        });
      },
    }),
  });

  const startPromise = runtime.start();
  await getMeStarted.promise;

  // Non-forced stop reports busy while start is in flight
  const busyStop = await runtime.stop();
  assert.equal(busyStop.ok, false);
  assert.equal(busyStop.busy, true);

  // Forced stop (shutdown) cancels the in-flight getMe and leaves runtime cleanly stopped
  const forcedStop = await runtime.stop({ force: true, recordAudit: false });
  assert.equal(forcedStop.ok, true);
  await assert.rejects(startPromise);
  assert.equal(runtime.enabled, false);
  assert.equal(runtime.transitioning, false);
});

test('Telegram delivery errors after a completed turn do not trigger plan error/replay, and onReceiving refreshes status header', async () => {
  const api = createFakeTelegramApi();
  let sendFailOnce = true;
  const origSend = api.sendMessage.bind(api);
  api.sendMessage = async (chatId, text, extra) => {
    if (sendFailOnce && text.includes('Milestone finished cleanly.')) {
      sendFailOnce = false;
      throw new Error('Telegram HTTP 429: Too Many Requests');
    }
    return origSend(chatId, text, extra);
  };

  let turnCalls = 0;
  let planCompletedCalls = 0;
  let planErrorCalls = 0;
  const fakePlanRunner = {
    isMilestoneItemCurrent: () => true,
    onQueuedMilestoneDropped: () => false,
    async onMilestoneTurnComplete() { planCompletedCalls++; },
    onMilestoneTurnCancelled() {},
    onMilestoneTurnError() { planErrorCalls++; return { retrying: false }; },
    snapshot: () => ({ running: false, paused: false, retrying: null, total: 1, done: 1, percent: 100 }),
    pause() {},
  };

  const session = {
    model: 'gemini-4-neon',
    workspace: '/tmp/ws',
    bgCompactor: { awaitPending: async () => {}, cancel() {}, running: false },
    getEffort: () => 'default',
    getAutoApprove: () => true,
    getContext: () => ({ contents: [], tokens: 100, upperBound: 1000, estimated: false, hasSummary: false }),
    getUsage: () => ({ inputTokens: 100, outputTokens: 20, cachedInputTokens: 0, totalTokens: 120, calls: 1 }),
    async turn(_parts, _signal, _opts, hooks) {
      turnCalls++;
      hooks?.onRoundStart?.({ round: 1, pending: 100 });
      hooks?.onRetry?.('Gemini timed out · retrying (1/3) in 2s', { offline: false, timeout: true, attempt: 1 });
      hooks?.onReceiving?.({ round: 1, retryAttempt: 1 });
      return { replyText: 'Milestone finished cleanly.', durationMs: 500, shellCommands: 0, turnId: 1 };
    },
  };

  const logs = [];
  const relay = createTelegramRelay({
    api,
    session,
    allowedUsers: new Set(['42']),
    planRunner: fakePlanRunner,
    log: line => logs.push(line),
    statusThrottleMs: 0,
    typingIntervalMs: 0,
  });

  relay.turnQueue.enqueue({
    chatId: 42,
    label: 'Plan [1/1]: Step 1',
    parts: [{ text: 'Execute step 1' }],
    inputSource: 'telegram',
    planMilestone: { index: 0, lineNumber: 4, text: 'Step 1', stepNumber: 1, totalSteps: 1 },
    planAutonomous: true,
  });
  await relay.turnQueue.waitForIdle();

  assert.equal(turnCalls, 1, 'completed milestone must not be replayed on Telegram delivery failure');
  assert.equal(planCompletedCalls, 1, 'planRunner.onMilestoneTurnComplete must still run');
  assert.equal(planErrorCalls, 0, 'planRunner.onMilestoneTurnError must NOT fire on Telegram delivery failure');
  assert.ok(logs.some(l => /Delivery error after task #1 completed/i.test(l)));
  assert.ok(api.edits.some(e => e.text.includes('Receiving (retry 1)')), 'onReceiving should refresh status header after retry');

  // /reset while a plan retry is armed pauses the plan so it cannot resume in a cleared session
  let resetPaused = false;
  const armedRunner = {
    running: true,
    paused: false,
    pause() { resetPaused = true; armedRunner.running = false; },
    snapshot: () => ({ running: armedRunner.running, paused: !armedRunner.running, retrying: armedRunner.running ? { attempt: 1, maxAttempts: 8, waitMs: 15000 } : null }),
  };
  const resetRelay = createTelegramRelay({
    api,
    session: { ...session, resetContext() {} },
    allowedUsers: new Set(['42']),
    planRunner: armedRunner,
    log: () => {},
  });
  await resetRelay.handleUpdate({ update_id: 99, message: { chat: { id: 42, type: 'private' }, from: { id: 42 }, text: '/reset' } });
  assert.equal(resetPaused, true, '/reset must pause an armed plan retry');
});
