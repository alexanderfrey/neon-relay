import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { CancelledError, display, effortLevels, isCancelled, truncateLabel } from './agent.mjs';
import { defaultExportPath, exportAuditFile } from './audit.mjs';
import { createTurnQueue } from './queue.mjs';

const maxTelegramMessageLength = 4000;
const defaultMaxVoiceBytes = 4 * 1024 * 1024;

export function parseAllowedUsers(inputs = []) {
  const list = Array.isArray(inputs) ? inputs : [inputs];
  const ids = new Set();
  for (const raw of list) {
    if (raw === undefined || raw === null) continue;
    for (const token of String(raw).split(/[\s,]+/)) {
      const trimmed = token.trim();
      if (!trimmed) continue;
      if (!/^\d+$/.test(trimmed)) {
        throw Error(`Invalid Telegram user ID "${trimmed}". Expected a numeric user ID.`);
      }
      ids.add(trimmed);
    }
  }
  return ids;
}

export function splitTelegramText(text, limit = maxTelegramMessageLength) {
  const input = String(text ?? '');
  if (!input) return [];
  if (input.length <= limit) return [input];

  const chunks = [];
  let remaining = input;
  while (remaining.length > limit) {
    const window = remaining.slice(0, limit);
    let cut = window.lastIndexOf('\n\n');
    if (cut < Math.floor(limit * 0.4)) cut = window.lastIndexOf('\n');
    if (cut < Math.floor(limit * 0.4)) cut = window.lastIndexOf(' ');
    if (cut <= 0) cut = limit;
    chunks.push(remaining.slice(0, cut).trimEnd());
    remaining = remaining.slice(cut).replace(/^\n+/, '');
  }
  if (remaining) chunks.push(remaining);
  return chunks.filter(Boolean);
}

export function createTelegramApi(token, { fetchImpl = fetch, redact = s => s } = {}) {
  if (!token || !String(token).trim()) {
    throw Error('Missing Telegram bot token. Set TELEGRAM_BOT_TOKEN in your environment or .env, or pass --telegram-token.');
  }
  const cleanToken = String(token).trim();
  const baseUrl = `https://api.telegram.org/bot${cleanToken}/`;
  const fileBaseUrl = `https://api.telegram.org/file/bot${cleanToken}/`;

  async function call(method, payload = {}, signal = undefined, timeoutMs = 45000) {
    const reqSignal = signal
      ? AbortSignal.any([AbortSignal.timeout(timeoutMs), signal])
      : AbortSignal.timeout(timeoutMs);
    let response;
    try {
      response = await fetchImpl(baseUrl + method, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: reqSignal,
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      throw Error(redact(`Telegram ${method} network error: ${error.message}`));
    }
    const data = await response.json().catch(() => null);
    if (!response.ok || !data?.ok) {
      const description = data?.description || response.statusText || 'Unknown error';
      throw Error(redact(`Telegram ${method} failed (HTTP ${response.status}): ${description}`));
    }
    return data.result;
  }

  async function sendMessage(chatId, text, extra = {}) {
    const safeText = redact(String(text ?? ''));
    const chunks = splitTelegramText(safeText);
    if (!chunks.length) return [];
    const sent = [];
    for (let i = 0; i < chunks.length; i++) {
      const isLast = i === chunks.length - 1;
      const body = {
        chat_id: chatId,
        text: chunks[i],
        ...(isLast ? extra : {}),
      };
      sent.push(await call('sendMessage', body));
    }
    return sent;
  }

  async function editMessageText(chatId, messageId, text, extra = {}) {
    const safeText = redact(String(text ?? '')).slice(0, maxTelegramMessageLength);
    try {
      return await call('editMessageText', {
        chat_id: chatId,
        message_id: messageId,
        text: safeText,
        ...extra,
      });
    } catch (error) {
      if (/message is not modified/i.test(error.message)) return null;
      throw error;
    }
  }

  async function editMessageReplyMarkup(chatId, messageId, replyMarkup) {
    try {
      return await call('editMessageReplyMarkup', {
        chat_id: chatId,
        message_id: messageId,
        reply_markup: replyMarkup,
      });
    } catch (error) {
      if (/message is not modified/i.test(error.message)) return null;
      throw error;
    }
  }

  async function sendChatAction(chatId, action = 'typing') {
    await call('sendChatAction', { chat_id: chatId, action }).catch(() => {});
  }

  async function answerCallbackQuery(callbackQueryId, text = '') {
    await call('answerCallbackQuery', {
      callback_query_id: callbackQueryId,
      ...(text ? { text: redact(text).slice(0, 180) } : {}),
    }).catch(() => {});
  }

  async function getFile(fileId, signal) {
    return call('getFile', { file_id: fileId }, signal);
  }

  async function downloadFile(filePath, { maxBytes = defaultMaxVoiceBytes, signal } = {}) {
    const reqSignal = signal
      ? AbortSignal.any([AbortSignal.timeout(45000), signal])
      : AbortSignal.timeout(45000);
    const response = await fetchImpl(fileBaseUrl + filePath, { signal: reqSignal });
    if (!response.ok) {
      throw Error(redact(`Telegram file download failed (HTTP ${response.status}).`));
    }
    const contentLength = Number(response.headers.get('content-length'));
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      throw Error(`Voice attachment exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB limit.`);
    }
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.length > maxBytes) {
      throw Error(`Voice attachment exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB limit.`);
    }
    return buf;
  }

  return {
    getMe: signal => call('getMe', {}, signal, 15000),
    getUpdates: ({ offset = 0, timeout = 30, allowedUpdates = ['message', 'callback_query'] } = {}, signal) =>
      call('getUpdates', { offset, timeout, allowed_updates: allowedUpdates }, signal, (timeout + 20) * 1000),
    sendMessage,
    editMessageText,
    editMessageReplyMarkup,
    sendChatAction,
    answerCallbackQuery,
    getFile,
    downloadFile,
  };
}

function formatToolStepLine(event) {
  if (event.tool === 'shell') {
    const preview = truncateLabel(display(event.command || ''), 72);
    if (event.phase === 'start') return `• Shell: ${preview}`;
    if (event.phase === 'approval_requested') return `• Awaiting approval: ${preview}`;
    if (event.phase === 'declined') return `• Shell declined: ${preview}`;
    if (event.phase === 'cancelled') return `• Shell cancelled: ${preview}`;
    if (event.phase === 'done') {
      const outcome = event.signal || (event.exitCode === null ? 'error' : `exit ${event.exitCode}`);
      const mark = event.exitCode === 0 ? '✓' : '!';
      return `• ${mark} Shell (${outcome}): ${preview}`;
    }
  }
  if (event.tool === 'ask_user') {
    if (event.phase === 'question_requested') return `• Waiting for your answer: ${truncateLabel(display(event.question || ''), 64)}`;
    if (event.phase === 'done') return `• ✓ Answered: ${truncateLabel(display(event.answer || ''), 64)}`;
    if (event.phase === 'cancelled') return `• Question cancelled: ${truncateLabel(display(event.question || ''), 64)}`;
  }
  if (event.phase === 'done') {
    if (event.tool === 'read_file') return `• Read file: ${display(event.path)} (${event.bytes.toLocaleString('en-US')} B)`;
    if (event.tool === 'list_directory') return `• List dir: ${display(event.path)} (${event.total} ${event.total === 1 ? 'entry' : 'entries'})`;
    if (event.tool === 'search_files') return `• Search ${JSON.stringify(display(event.query || ''))}: ${event.totalMatches} ${event.totalMatches === 1 ? 'match' : 'matches'}`;
  }
  return null;
}

export function buildQuestionKeyboard(reqId, options = []) {
  if (!options.length) return null;
  const buttons = options.map((opt, index) => ({
    text: truncateLabel(opt, 60),
    callback_data: `uq:${reqId}:${index}`,
  }));
  const singleRow =
    (options.length === 2 && options.every(o => o.length <= 20)) ||
    (options.length === 3 && options.every(o => o.length <= 14));
  return {
    inline_keyboard: singleRow ? [buttons] : buttons.map(b => [b]),
  };
}

function formatQuestionMessage(question, options = []) {
  const lines = [`❓ ${question}`];
  if (options.some(o => o.length > 60)) {
    lines.push('', ...options.map((o, i) => `${i + 1}. ${o}`));
  }
  lines.push('', options.length ? 'Tap a button or reply with a message.' : 'Reply with a message.');
  return lines.join('\n');
}

export function createTelegramRelay({
  api,
  session,
  audit = null,
  allowedUsers = new Set(),
  redact = s => s,
  log = console.error,
  statusThrottleMs = 900,
  typingIntervalMs = 4500,
  maxVoiceBytes = defaultMaxVoiceBytes,
  initialFeedbackButtons = true,
} = {}) {
  const pendingApprovals = new Map();
  const pendingQuestions = new Map();
  let feedbackButtons = Boolean(initialFeedbackButtons);

  function helpMessage() {
    const autoText = session.getAutoApprove() ? 'on (auto-approve)' : 'off (confirm shell)';
    return [
      `Neon Relay (${session.model})`,
      `Workspace: ${display(session.workspace)}`,
      `Effort: ${session.getEffort()} · Auto-approve: ${autoText}`,
      audit?.enabled ? `Audit: active (${audit.sessionId.slice(0, 8)})` : 'Audit: disabled',
      '',
      'Send any message or voice note to run a task.',
      '',
      'Commands:',
      '/status — show session, queue, context & audit status',
      '/effort [level] — default | minimal | low | medium | high',
      '/auto [on|off] — toggle shell auto-approval',
      '/feedback [on|off] — toggle 👍/👎 training buttons on replies',
      '/queue [clear] — show or clear queued tasks',
      '/audit [status|on|off|tag <label> [note]|note <text>|export [trajectories|shell]]',
      '/cancel — cancel active task and clear queue',
      '/reset — clear conversation history',
      '/help — show this message',
    ].join('\n');
  }

  async function requestShellApproval(chatId, { command, step, signal }) {
    const reqId = randomUUID().slice(0, 8);
    const preview = command.length > 3200 ? command.slice(0, 3200) + '\n…[truncated]' : command;
    const promptText = `⚠️ Run shell command (${step})?\n\n${preview}`;
    const sent = await api.sendMessage(chatId, promptText, {
      reply_markup: {
        inline_keyboard: [[
          { text: '✅ Run', callback_data: `ap:${reqId}:y` },
          { text: '⚡ Always', callback_data: `ap:${reqId}:a` },
          { text: '❌ Decline', callback_data: `ap:${reqId}:n` },
        ]],
      },
    });
    const messageId = sent.at(-1)?.message_id ?? null;

    return new Promise((resolveApproval, rejectApproval) => {
      const cleanup = () => {
        pendingApprovals.delete(reqId);
        signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        cleanup();
        if (messageId) {
          api.editMessageText(chatId, messageId, `⛔ Cancelled shell command (${step}):\n\n${truncateLabel(preview, 200)}`).catch(() => {});
        }
        rejectApproval(new CancelledError());
      };
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      pendingApprovals.set(reqId, {
        chatId,
        messageId,
        step,
        commandPreview: truncateLabel(preview, 200),
        resolve(decision) {
          cleanup();
          resolveApproval({ decision, revealed: true });
        },
        cancel() {
          onAbort();
        },
      });
    });
  }

  async function requestUserQuestion(chatId, { question, options = [], step, signal }) {
    const reqId = randomUUID().slice(0, 8);
    const promptText = formatQuestionMessage(question, options);
    const replyMarkup = buildQuestionKeyboard(reqId, options);
    const sent = await api.sendMessage(chatId, promptText, replyMarkup ? { reply_markup: replyMarkup } : {});
    const messageId = sent.at(-1)?.message_id ?? null;

    return new Promise((resolveQuestion, rejectQuestion) => {
      const cleanup = () => {
        pendingQuestions.delete(reqId);
        signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        cleanup();
        if (messageId) {
          api.editMessageText(chatId, messageId, `⛔ Question cancelled:\n\n${truncateLabel(question, 300)}`).catch(() => {});
        }
        rejectQuestion(new CancelledError());
      };
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      pendingQuestions.set(reqId, {
        reqId,
        chatId,
        messageId,
        step,
        question,
        options,
        resolve(answer, { source = 'text', selectedOption = null } = {}) {
          cleanup();
          resolveQuestion({ answer, source, selectedOption });
        },
        cancel() {
          onAbort();
        },
      });
    });
  }

  const turnQueue = createTurnQueue({
    isCancelled,
    createCancelError: () => new CancelledError(),
    onQueued(item, position) {
      api.sendMessage(item.chatId, `◌ Queued as task #${item.id} (#${position} in queue): ${truncateLabel(display(item.label), 80)}`).catch(() => {});
    },
    async run(item, signal) {
      const { chatId } = item;
      log(`[telegram] Task #${item.id} started (${item.inputSource}): ${truncateLabel(display(item.label), 80)}`);

      let statusMessageId = null;
      let statusHeader = `⏳ Task #${item.id} started…`;
      const stepLines = [];
      let lastEditAt = 0;
      let pendingEditTimer = null;

      function formatStatusText(header = statusHeader) {
        const recent = stepLines.slice(-12);
        return recent.length ? `${header}\n\n${recent.join('\n')}` : header;
      }

      async function flushStatus(force = false) {
        if (pendingEditTimer) {
          clearTimeout(pendingEditTimer);
          pendingEditTimer = null;
        }
        if (!statusMessageId) return;
        const now = Date.now();
        if (!force && now - lastEditAt < statusThrottleMs) {
          pendingEditTimer = setTimeout(() => {
            flushStatus(true).catch(() => {});
          }, statusThrottleMs - (now - lastEditAt));
          return;
        }
        lastEditAt = now;
        await api.editMessageText(chatId, statusMessageId, formatStatusText()).catch(() => {});
      }

      const initialSent = await api.sendMessage(chatId, statusHeader).catch(() => []);
      statusMessageId = initialSent.at(-1)?.message_id ?? null;

      await api.sendChatAction(chatId, 'typing');
      const typingTimer = typingIntervalMs > 0
        ? setInterval(() => {
            if (pendingApprovals.size > 0 || pendingQuestions.size > 0) return;
            api.sendChatAction(chatId, 'typing').catch(() => {});
          }, typingIntervalMs)
        : null;

      try {
        await session.bgCompactor.awaitPending(signal);
        const result = await session.turn(
          item.parts,
          signal,
          { taskId: item.id, label: item.label, inputSource: item.inputSource },
          {
            onRoundStart({ round }) {
              statusHeader = round > 1 ? `⏳ Task #${item.id} · Round ${round}…` : `⏳ Task #${item.id} · Thinking…`;
              flushStatus(false).catch(() => {});
            },
            onRetry(msg) {
              statusHeader = `⏳ Task #${item.id} · ${msg}`;
              flushStatus(false).catch(() => {});
            },
            onToolEvent(event) {
              const line = formatToolStepLine(event);
              if (!line) return;
              if (event.tool === 'shell' && (event.phase === 'done' || event.phase === 'declined' || event.phase === 'cancelled')) {
                const last = stepLines.at(-1) || '';
                if (last.startsWith('• Shell:') || last.startsWith('• Awaiting approval:')) {
                  stepLines[stepLines.length - 1] = line;
                } else {
                  stepLines.push(line);
                }
              } else if (event.tool === 'ask_user' && (event.phase === 'done' || event.phase === 'cancelled')) {
                const last = stepLines.at(-1) || '';
                if (last.startsWith('• Waiting for your answer:')) {
                  stepLines[stepLines.length - 1] = line;
                } else {
                  stepLines.push(line);
                }
              } else {
                stepLines.push(line);
              }
              flushStatus(false).catch(() => {});
            },
            onToolError(error, call) {
              stepLines.push(`• ! ${call.name} failed: ${truncateLabel(display(redact(error.message)), 80)}`);
              flushStatus(false).catch(() => {});
            },
            requestShellApproval: opts => requestShellApproval(chatId, opts),
            requestUserQuestion: opts => requestUserQuestion(chatId, opts),
            shouldStartBackgroundCompact: () => !turnQueue.snapshot().pendingCount,
          },
        );

        if (typingTimer) clearInterval(typingTimer);
        const secs = (result.durationMs / 1000).toFixed(1);
        const parts = [
          `✓ Task #${item.id} done`,
          `${result.rounds} ${result.rounds === 1 ? 'round' : 'rounds'}`,
          ...(result.shellCommands ? [`${result.shellCommands} shell`] : []),
          `${secs}s`,
        ];
        statusHeader = parts.join(' · ');
        await flushStatus(true);

        const replyText = (result.replyText || '').trim() || '(Task completed with no text reply.)';
        const replyExtra = (audit?.enabled && feedbackButtons)
          ? {
              reply_markup: {
                inline_keyboard: [[
                  { text: '👍 Good', callback_data: `fb:${result.turnId}:good` },
                  { text: '👎 Bad', callback_data: `fb:${result.turnId}:bad` },
                ]],
              },
            }
          : {};
        await api.sendMessage(chatId, replyText, replyExtra);
        log(`[telegram] Task #${item.id} completed (${result.rounds} rounds, ${result.shellCommands} shell, ${secs}s)`);
      } catch (error) {
        if (typingTimer) clearInterval(typingTimer);
        if (pendingEditTimer) {
          clearTimeout(pendingEditTimer);
          pendingEditTimer = null;
        }
        if (isCancelled(error, signal)) {
          statusHeader = `⛔ Task #${item.id} cancelled.`;
          await flushStatus(true);
        } else {
          statusHeader = `❌ Task #${item.id} failed.`;
          await flushStatus(true);
        }
        throw error;
      } finally {
        if (typingTimer) clearInterval(typingTimer);
        if (pendingEditTimer) clearTimeout(pendingEditTimer);
      }
    },
    onCancel(error, item) {
      log(`[telegram] Task #${item.id} cancelled.`);
      const reason = error?.message && error.message !== 'Cancelled.' ? ` · ${display(redact(error.message))}` : '';
      api.sendMessage(item.chatId, `⛔ Task #${item.id} cancelled${reason}`).catch(() => {});
    },
    onError(error, item) {
      const msg = display(redact(error.message));
      log(`[telegram] Task #${item.id} error: ${msg}`);
      api.sendMessage(item.chatId, `❌ Error (task #${item.id}): ${msg}`).catch(() => {});
    },
  });

  async function handleSlashCommand(chatId, text) {
    // Strip optional @BotUsername suffix Telegram appends to commands in groups/autocomplete.
    const normalized = text.replace(/^(\/[a-zA-Z0-9_]+)@[a-zA-Z0-9_]+(?=\s|$)/, '$1').trim();

    if (normalized === '/start' || normalized === '/help') {
      await api.sendMessage(chatId, helpMessage());
      return true;
    }

    if (normalized === '/status') {
      const q = turnQueue.snapshot();
      const ctx = session.getContext();
      const s = audit?.stats();
      const lines = [
        `Model: ${session.model} · effort: ${session.getEffort()}`,
        `Workspace: ${display(session.workspace)}`,
        `Auto-approve: ${session.getAutoApprove() ? 'on' : 'off'} · Feedback buttons: ${feedbackButtons ? 'on' : 'off'}`,
        `Context: ${ctx.estimated ? '~' : ''}${ctx.tokens.toLocaleString('en-US')} / 400,000 tokens`,
        q.active
          ? `Active: Task #${q.active.id} (${truncateLabel(display(q.active.label), 60)})`
          : 'Active: idle',
        `Queued: ${q.pendingCount}`,
      ];
      if (s?.enabled) {
        lines.push(`Audit: ${s.paused ? 'paused' : 'active'} · ${s.events} events · ${s.turns} turns · ${s.shellCommands} shell (${s.shellSucceeded} ok, ${s.shellFailed} failed) · ${s.annotations} tags`);
      } else {
        lines.push('Audit: disabled');
      }
      await api.sendMessage(chatId, lines.join('\n'));
      return true;
    }

    if (normalized === '/cancel') {
      const { cancelledActive, clearedQueued } = turnQueue.cancelActive({ clearQueue: true });
      if (!cancelledActive && !clearedQueued) {
        await api.sendMessage(chatId, 'Nothing is running.');
      } else {
        const parts = [];
        if (cancelledActive) parts.push('Cancelled active task');
        if (clearedQueued) parts.push(`cleared ${clearedQueued} queued ${clearedQueued === 1 ? 'task' : 'tasks'}`);
        await api.sendMessage(chatId, parts.join(' and ') + '.');
      }
      return true;
    }

    const queueCmd = normalized.match(/^\/queue(?:\s+(\S+))?$/i);
    if (queueCmd) {
      const arg = queueCmd[1]?.toLowerCase();
      if (arg === 'clear') {
        const cleared = turnQueue.clearPending();
        await api.sendMessage(chatId, cleared
          ? `✓ Cleared ${cleared} queued ${cleared === 1 ? 'task' : 'tasks'}.`
          : 'No queued tasks.');
        return true;
      }
      if (arg) {
        await api.sendMessage(chatId, 'Use /queue or /queue clear.');
        return true;
      }
      const state = turnQueue.snapshot();
      if (!state.busy && !state.pendingCount) {
        await api.sendMessage(chatId, 'Idle · no running or queued tasks.');
      } else {
        const lines = [];
        if (state.active) lines.push(`Running: Task #${state.active.id} · ${truncateLabel(display(state.active.label), 70)}`);
        for (const [i, item] of state.pending.entries()) {
          lines.push(`Queued #${i + 1}: Task #${item.id} · ${truncateLabel(display(item.label), 70)}`);
        }
        await api.sendMessage(chatId, lines.join('\n'));
      }
      return true;
    }

    if (normalized === '/reset') {
      turnQueue.cancelActive({ clearQueue: true });
      await turnQueue.waitForIdle();
      session.resetContext();
      await api.sendMessage(chatId, '✓ Conversation cleared.');
      return true;
    }

    const effortCmd = normalized.match(/^\/effort(?:\s+(\S+))?$/i);
    if (effortCmd) {
      const arg = effortCmd[1]?.toLowerCase();
      if (!arg) {
        await api.sendMessage(chatId, `Effort level: ${session.getEffort()} (${effortLevels.join(', ')})`);
        return true;
      }
      if (!effortLevels.includes(arg)) {
        await api.sendMessage(chatId, `Invalid effort. Use /effort [${effortLevels.join('|')}].`);
        return true;
      }
      session.setEffort(arg);
      await api.sendMessage(chatId, `✓ Effort level set to ${arg}.`);
      return true;
    }

    const autoCmd = normalized.match(/^\/auto(?:\s+(\S+))?$/i);
    if (autoCmd) {
      const arg = autoCmd[1]?.toLowerCase();
      if (arg && arg !== 'on' && arg !== 'off') {
        await api.sendMessage(chatId, 'Use /auto, /auto on, or /auto off.');
        return true;
      }
      const next = session.setAutoApprove(arg ? arg === 'on' : !session.getAutoApprove());
      await api.sendMessage(chatId, next
        ? '✓ Auto-approve enabled. Shell commands will run without prompting.'
        : '✓ Auto-approve disabled. Shell commands will ask for approval via buttons.');
      return true;
    }

    const feedbackCmd = normalized.match(/^\/feedback(?:\s+(\S+))?$/i);
    if (feedbackCmd) {
      const arg = feedbackCmd[1]?.toLowerCase();
      if (arg && arg !== 'on' && arg !== 'off') {
        await api.sendMessage(chatId, 'Use /feedback, /feedback on, or /feedback off.');
        return true;
      }
      const previous = feedbackButtons;
      feedbackButtons = arg ? arg === 'on' : !feedbackButtons;
      if (previous !== feedbackButtons) {
        audit?.record('session.setting', { key: 'feedbackButtons', previous, value: feedbackButtons });
      }
      await api.sendMessage(chatId, feedbackButtons
        ? '✓ Feedback buttons enabled (👍/👎 will appear on completed replies).'
        : '✓ Feedback buttons disabled (you can still tag turns with /audit tag <label>).');
      return true;
    }

    const auditCmd = normalized.match(/^\/audit(?:\s+([\s\S]+))?$/i);
    if (auditCmd) {
      const rest = (auditCmd[1] || '').trim();
      const [subRaw, ...argsList] = rest ? rest.split(/\s+/) : [];
      const sub = (subRaw || '').toLowerCase();
      if (!sub || sub === 'status') {
        const s = audit?.stats();
        if (!s?.enabled) {
          await api.sendMessage(chatId, 'Audit logging is disabled for this session.');
        } else {
          await api.sendMessage(chatId, [
            `Audit: ${s.paused ? 'paused' : 'active'}`,
            `File: ${display(s.filePath)}`,
            `Session ${s.sessionId.slice(0, 8)} · ${s.events} events · ${s.turns} turns · ${s.toolCalls} tools · ${s.shellCommands} shell (${s.shellSucceeded} ok, ${s.shellFailed} failed) · ${s.annotations} tags`,
          ].join('\n'));
        }
        return true;
      }
      if (!audit?.enabled) {
        await api.sendMessage(chatId, 'Audit logging is disabled for this session.');
        return true;
      }
      if (sub === 'off' || sub === 'pause') {
        await api.sendMessage(chatId, audit.pause()
          ? '✓ Audit logging paused (use /audit on to resume).'
          : 'Audit logging is already paused.');
        return true;
      }
      if (sub === 'on' || sub === 'resume') {
        await api.sendMessage(chatId, audit.resume()
          ? '✓ Audit logging resumed.'
          : 'Audit logging is already active.');
        return true;
      }
      if (sub === 'tag' || sub === 'note') {
        const label = sub === 'note' ? 'note' : (argsList[0] || '').trim();
        const note = sub === 'note' ? argsList.join(' ').trim() : argsList.slice(1).join(' ').trim();
        if (!label || (sub === 'note' && !note)) {
          await api.sendMessage(chatId, 'Use /audit tag <label> [note] or /audit note <text>.');
          return true;
        }
        const targetTurnId = audit.stats().lastTurnId;
        audit.record('turn.annotation', { turnId: targetTurnId, label, note: note || null }, targetTurnId !== null ? { turnId: targetTurnId } : {});
        await api.sendMessage(chatId, `✓ Tagged ${targetTurnId !== null ? 'turn #' + targetTurnId : 'session'} as "${label}"${note ? ' · ' + note : ''}.`);
        return true;
      }
      if (sub === 'export') {
        const format = (argsList[0] === 'shell' || argsList[0] === 'trajectories') ? argsList[0] : 'trajectories';
        const targetOut = defaultExportPath(audit.filePath, format);
        try {
          await audit.flush();
          const exported = await exportAuditFile(audit.filePath, { format, outputPath: targetOut });
          await api.sendMessage(chatId, `✓ Exported ${exported.count} ${exported.format} ${exported.count === 1 ? 'record' : 'records'} to ${display(exported.outputPath)}`);
        } catch (error) {
          await api.sendMessage(chatId, `❌ Export failed: ${display(redact(error.message))}`);
        }
        return true;
      }
      await api.sendMessage(chatId, 'Use /audit [status|on|off|tag <label> [note]|note <text>|export [trajectories|shell]].');
      return true;
    }

    return false;
  }

  async function handleCallbackQuery(query) {
    const queryId = query.id;
    const userId = query.from?.id != null ? String(query.from.id) : null;
    if (!userId || !allowedUsers.has(userId)) {
      log(`[telegram] Ignored unauthorized callback from user ${userId ?? 'unknown'}.`);
      await api.answerCallbackQuery(queryId, 'Unauthorized.');
      return;
    }

    const data = String(query.data || '');
    const approvalMatch = data.match(/^ap:([a-zA-Z0-9_-]+):(y|a|n)$/);
    if (approvalMatch) {
      const [, reqId, code] = approvalMatch;
      const pending = pendingApprovals.get(reqId);
      if (!pending) {
        await api.answerCallbackQuery(queryId, 'Approval already handled or expired.');
        return;
      }
      const decision = code === 'y' ? 'approved' : code === 'a' ? 'approved_always' : 'declined';
      const statusText = code === 'y'
        ? `✅ Approved (${pending.step}):\n\n${pending.commandPreview}`
        : code === 'a'
          ? `⚡ Approved & auto-approve enabled (${pending.step}):\n\n${pending.commandPreview}`
          : `❌ Declined (${pending.step}):\n\n${pending.commandPreview}`;
      await api.answerCallbackQuery(queryId, code === 'n' ? 'Command declined' : 'Command approved');
      if (pending.messageId) {
        await api.editMessageText(pending.chatId, pending.messageId, statusText).catch(() => {});
      }
      pending.resolve(decision);
      return;
    }

    const questionMatch = data.match(/^uq:([a-zA-Z0-9_-]+):(\d+)$/);
    if (questionMatch) {
      const [, reqId, indexStr] = questionMatch;
      const pending = pendingQuestions.get(reqId);
      if (!pending) {
        await api.answerCallbackQuery(queryId, 'Question already answered or expired.');
        return;
      }
      const chosen = pending.options[Number(indexStr)];
      if (chosen === undefined) {
        await api.answerCallbackQuery(queryId, 'Invalid option.');
        return;
      }
      await api.answerCallbackQuery(queryId, `Selected: ${truncateLabel(chosen, 120)}`);
      if (pending.messageId) {
        await api.editMessageText(
          pending.chatId,
          pending.messageId,
          `❓ ${truncateLabel(pending.question, 3500)}\n\n✓ ${chosen}`,
        ).catch(() => {});
      }
      pending.resolve(chosen, { source: 'button', selectedOption: chosen });
      return;
    }

    const fbMatch = data.match(/^fb:(\d+):(good|bad)$/);
    if (fbMatch) {
      const turnId = Number(fbMatch[1]);
      const label = fbMatch[2];
      audit?.record('turn.annotation', { turnId, label, note: 'telegram-button' }, { turnId });
      await api.answerCallbackQuery(queryId, `Tagged turn #${turnId} as "${label}"`);
      const chatId = query.message?.chat?.id;
      const messageId = query.message?.message_id;
      if (chatId && messageId) {
        const badge = label === 'good' ? '✓ Tagged: 👍 Good' : '✓ Tagged: 👎 Bad';
        await api.editMessageReplyMarkup(chatId, messageId, {
          inline_keyboard: [[
            { text: label === 'good' ? badge : '👍 Good', callback_data: `fb:${turnId}:good` },
            { text: label === 'bad' ? badge : '👎 Bad', callback_data: `fb:${turnId}:bad` },
          ]],
        }).catch(() => {});
      }
      return;
    }

    await api.answerCallbackQuery(queryId, 'Unknown action.');
  }

  async function handleMessage(message) {
    const chatId = message.chat?.id;
    const userId = message.from?.id != null ? String(message.from.id) : null;
    if (!chatId || !userId) return;
    const who = message.from?.username ? `@${message.from.username}` : (message.from?.first_name || 'unknown');

    if (allowedUsers.size === 0) {
      log(`[telegram] Setup mode: blocked message from user ${userId} (${who}). Add TELEGRAM_ALLOWED_USERS=${userId} and restart.`);
      await api.sendMessage(
        chatId,
        `🔒 Bot is in setup mode (no allowed users configured).\nYour Telegram user ID is: ${userId}\n\nSet TELEGRAM_ALLOWED_USERS=${userId} in .env (or pass --telegram-user ${userId}) and restart neon-relay.`,
      );
      return;
    }

    if (!allowedUsers.has(userId)) {
      log(`[telegram] Ignored unauthorized message from user ${userId} (${who}).`);
      await api.sendMessage(chatId, `Unauthorized. (Your user ID: ${userId})`);
      return;
    }

    const text = (message.text || '').trim();
    if (text.startsWith('/')) {
      const handled = await handleSlashCommand(chatId, text);
      if (handled) return;
    }

    const media = message.voice || message.audio;
    if (media?.file_id) {
      if (typeof media.file_size === 'number' && media.file_size > maxVoiceBytes) {
        await api.sendMessage(chatId, `Voice attachment is too large (max ${Math.round(maxVoiceBytes / (1024 * 1024))} MiB).`);
        return;
      }
      try {
        await api.sendChatAction(chatId, 'typing');
        const fileInfo = await api.getFile(media.file_id);
        if (!fileInfo?.file_path) throw Error('Telegram did not return a file path for this voice message.');
        const audioBuf = await api.downloadFile(fileInfo.file_path, { maxBytes: maxVoiceBytes });
        const mimeType = media.mime_type || 'audio/ogg';
        const caption = (message.caption || '').trim();
        const parts = [
          { text: caption || 'Use my spoken message as my next request.' },
          { inlineData: { mimeType, data: audioBuf.toString('base64') } },
        ];
        turnQueue.enqueue({
          chatId,
          label: caption || 'Telegram voice message',
          parts,
          inputSource: 'telegram_voice',
        });
      } catch (error) {
        const msg = display(redact(error.message));
        log(`[telegram] Voice download error: ${msg}`);
        await api.sendMessage(chatId, `❌ Could not process voice message: ${msg}`);
      }
      return;
    }

    if (!text) return;
    const pendingQuestion = [...pendingQuestions.values()].find(q => q.chatId === chatId);
    if (pendingQuestion) {
      if (pendingQuestion.messageId) {
        await api.editMessageText(
          pendingQuestion.chatId,
          pendingQuestion.messageId,
          `❓ ${truncateLabel(pendingQuestion.question, 3500)}\n\n💬 ${truncateLabel(text, 300)}`,
        ).catch(() => {});
      }
      pendingQuestion.resolve(text, { source: 'text', selectedOption: null });
      return;
    }
    turnQueue.enqueue({
      chatId,
      label: text,
      parts: [{ text }],
      inputSource: 'telegram',
    });
  }

  async function handleUpdate(update) {
    if (!update || typeof update !== 'object') return;
    if (update.callback_query) {
      await handleCallbackQuery(update.callback_query);
      return;
    }
    if (update.message) {
      await handleMessage(update.message);
    }
  }

  async function shutdown() {
    for (const pending of pendingApprovals.values()) pending.cancel();
    pendingApprovals.clear();
    for (const pending of pendingQuestions.values()) pending.cancel();
    pendingQuestions.clear();
    turnQueue.cancelActive({ clearQueue: true });
    await turnQueue.waitForIdle();
    session.bgCompactor.cancel();
  }

  return {
    handleUpdate,
    turnQueue,
    shutdown,
    pendingApprovals,
    pendingQuestions,
    get feedbackButtons() { return feedbackButtons; },
  };
}

export async function runTelegramPolling({
  api,
  relay,
  signal,
  log = console.error,
  redact = s => s,
  timeout = 30,
  allowedUsers = new Set(),
  workspace = '',
  auditPath = null,
} = {}) {
  const me = await api.getMe(signal);
  const botTag = me?.username ? `@${me.username}` : (me?.first_name || 'bot');
  log(`◆ Neon Relay (Telegram)  ${botTag}`);
  if (workspace) log(`  workspace · ${display(workspace)}`);
  if (auditPath) log(`  audit · ${display(auditPath)}`);
  if (allowedUsers.size === 0) {
    log('  ⚠ Setup mode: TELEGRAM_ALLOWED_USERS is empty. Message your bot to get your user ID; commands are blocked until allowlisted.');
  } else {
    log(`  allowed users · ${[...allowedUsers].join(', ')}`);
  }

  let offset = 0;
  let backoffMs = 1000;

  while (!signal?.aborted) {
    try {
      const updates = await api.getUpdates({ offset, timeout }, signal);
      backoffMs = 1000;
      for (const update of updates) {
        if (typeof update.update_id === 'number' && update.update_id >= offset) {
          offset = update.update_id + 1;
        }
        try {
          await relay.handleUpdate(update);
        } catch (error) {
          log(`[telegram] Update handler error: ${display(redact(error.message))}`);
        }
      }
    } catch (error) {
      if (signal?.aborted || error?.name === 'AbortError') break;
      log(`[telegram] Polling error: ${display(redact(error.message))} · retrying in ${Math.ceil(backoffMs / 1000)}s`);
      try {
        await delay(backoffMs, undefined, { signal });
      } catch {
        break;
      }
      backoffMs = Math.min(backoffMs * 2, 10000);
    }
  }
}
