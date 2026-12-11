import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { CancelledError, display, effortLevels, formatOfflineDuration, formatUsageDetail, formatUsageStats, isCancelled, truncateLabel } from './agent.mjs';
import { defaultAuditDir, defaultExportPath, exportAuditFile, formatRelativeTime, listAuditSessions, loadAuditSessionContext } from './audit.mjs';
import { compressionThreshold, contextBar } from './context.mjs';
import { autoPlanModes, buildPlanDraftPrompt, buildPlanEditPrompt, clearPlanFile, createPlanRunner, defaultPlanRelPath, normalizeAutoPlanMode, parsePlanCommand, planBar, readPlanFile } from './plan.mjs';
import { createTurnQueue } from './queue.mjs';
import { collectUsageStats, parseStatsArgs, renderTelegramUsageStats } from './stats.mjs';
import { formatElapsedClock, formatTrainingSparklineLine, summarizeBackgroundCommand, terminal, ui } from './terminal.mjs';
import { checkForUpdate, detectInstallMode, formatUpdateSource, readLocalVersion } from './update.mjs';

function formatCompactTok(n) {
  const v = Number(n) || 0;
  if (v >= 1_000_000) return (v / 1_000_000).toFixed(v >= 10_000_000 ? 1 : 2).replace(/\.0+$/, '') + 'M';
  if (v >= 1_000) return (v / 1_000).toFixed(v >= 100_000 ? 0 : 1).replace(/\.0$/, '') + 'k';
  return String(v);
}

const maxTelegramMessageLength = 4000;
const maxTelegramHtmlLength = 4096;
const defaultMaxVoiceBytes = 4 * 1024 * 1024;
const defaultMaxAttachmentBytes = 10 * 1024 * 1024;
const maxTextDocumentBytes = 256 * 1024;
const defaultLinkPreviewOptions = { is_disabled: true };

export const telegramBotCommands = [
  { command: 'status', description: 'Show model, workspace, queue & audit status' },
  { command: 'version', description: 'Show Neon version and runtime info' },
  { command: 'stats', description: 'Show usage stats in a GitHub activity chart' },
  { command: 'effort', description: 'Choose thinking effort level' },
  { command: 'auto', description: 'Toggle shell command auto-approval' },
  { command: 'feedback', description: 'Toggle 👍/👎 training buttons on replies' },
  { command: 'steer', description: 'Inject live guidance into the running task' },
  { command: 'undo', description: 'Revert file changes from the last turn' },
  { command: 'bg', description: 'List, view logs, or stop background processes' },
  { command: 'update', description: 'Check local version vs. latest upstream release' },
  { command: 'queue', description: 'Show or clear queued tasks' },
  { command: 'review', description: 'Run or manage Codex/API code reviewer' },
  { command: 'plan', description: 'Draft or run an overnight action plan (.neon/plan.md)' },
  { command: 'audit', description: 'Audit log status, pause/resume, tag or export' },
  { command: 'compact', description: 'Summarize history to free context space' },
  { command: 'resume', description: 'List or resume a previous session' },
  { command: 'cancel', description: 'Cancel active task and clear queue' },
  { command: 'clear', description: 'Clear conversation history' },
  { command: 'help', description: 'Show commands and usage' },
];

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

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeHtmlAttr(text) {
  return escapeHtml(text).replace(/"/g, '&quot;');
}

function stripTelegramHtml(html) {
  return String(html)
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');
}

export function splitTelegramMarkdown(text, limit = 3500) {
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

    // Avoid stranding a Markdown heading alone at the bottom of a chunk.
    const candidate = remaining.slice(0, cut).trimEnd();
    const lastNl = candidate.lastIndexOf('\n');
    const tailLine = (lastNl >= 0 ? candidate.slice(lastNl + 1) : candidate).trim();
    if (/^#{1,6}[ \t]+\S/.test(tailLine) && lastNl >= Math.floor(limit * 0.25)) {
      cut = lastNl;
    }

    let piece = remaining.slice(0, cut).trimEnd();
    let rest = remaining.slice(cut).replace(/^\n+/, '');

    // Keep fenced code blocks balanced when splitting across Telegram messages.
    let openFence = null;
    for (const line of piece.split('\n')) {
      const m = line.match(/^```([a-zA-Z0-9_+-]*)\s*$/);
      if (m) {
        if (openFence === null) openFence = m[1] || '';
        else if (!m[1]) openFence = null;
      }
    }
    if (openFence !== null) {
      piece += '\n```';
      rest = '```' + openFence + '\n' + rest;
    }
    if (piece) chunks.push(piece);
    remaining = rest;
  }
  if (remaining) chunks.push(remaining);
  return chunks.filter(Boolean);
}

function renderInlineMarkdownHtml(input) {
  const placeholders = [];
  const stash = html => {
    const token = `\x00TGIL${placeholders.length}\x00`;
    placeholders.push(html);
    return token;
  };

  let text = String(input ?? '');
  text = text.replace(/`([^`\n]+)`/g, (_m, code) => stash(`<code>${escapeHtml(code)}</code>`));
  text = escapeHtml(text);
  text = text.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label, url) =>
    stash(`<a href="${url.replace(/"/g, '&quot;')}">${label}</a>`),
  );
  text = text.replace(/\*\*(?=\S)([\s\S]+?)(?<=\S)\*\*/g, '<b>$1</b>');
  text = text.replace(/~~(?=\S)([^~\n]+?)(?<=\S)~~/g, '<s>$1</s>');
  text = text.replace(/(?<!\*)\*(?!\s)([^\*\n]+?)(?<!\s)\*(?!\*)/g, '<i>$1</i>');

  for (let i = placeholders.length - 1; i >= 0; i--) {
    text = text.replaceAll(`\x00TGIL${i}\x00`, placeholders[i]);
  }
  return text;
}

function parseTableCells(line) {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(cell => cell.trim());
}

function plainTableCell(cell) {
  return cell
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/\*\*(?=\S)([\s\S]+?)(?<=\S)\*\*/g, '$1')
    .replace(/~~(?=\S)([^~\n]+?)(?<=\S)~~/g, '$1')
    .replace(/(?<!\*)\*(?!\s)([^\*\n]+?)(?<!\s)\*(?!\*)/g, '$1')
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, '$1');
}

function formatTelegramTable(lines) {
  const parsed = lines.map(parseTableCells);
  const colCount = Math.max(...parsed.map(r => r.length));
  const headerRaw = parsed[0];
  const bodyRaw = parsed.slice(2);

  const plainHeader = Array.from({ length: colCount }, (_, i) => plainTableCell(headerRaw[i] ?? ''));
  const plainBody = bodyRaw.map(row => Array.from({ length: colCount }, (_, i) => plainTableCell(row[i] ?? '')));
  const colWidths = Array.from({ length: colCount }, (_, i) => {
    let w = plainHeader[i].length;
    for (const row of plainBody) w = Math.max(w, row[i].length);
    return Math.max(1, w);
  });
  const totalWidth = colWidths.reduce((a, b) => a + b, 0) + Math.max(0, colCount - 1) * 3;

  // Compact tables fit comfortably on a phone screen in monospace <pre>.
  if (totalWidth <= 42) {
    const pad = (s, w) => s.length < w ? s + ' '.repeat(w - s.length) : s;
    const out = [
      plainHeader.map((cell, i) => pad(cell, colWidths[i])).join(' │ '),
      colWidths.map(w => '─'.repeat(w)).join('─┼─'),
      ...plainBody.map(row => row.map((cell, i) => pad(cell, colWidths[i])).join(' │ ')),
    ];
    return `<pre>${escapeHtml(out.map(line => line.trimEnd()).join('\n'))}</pre>`;
  }

  // Wider tables render as mobile-friendly bullet cards instead of wrapped pipe soup.
  const cards = bodyRaw.map(row => {
    const first = renderInlineMarkdownHtml(row[0] ?? '');
    const cardLines = [`• <b>${first || '—'}</b>`];
    for (let i = 1; i < colCount; i++) {
      const value = row[i] ?? '';
      if (!value) continue;
      const label = plainHeader[i] || `Col ${i + 1}`;
      cardLines.push(`  <b>${escapeHtml(label)}:</b> ${renderInlineMarkdownHtml(value)}`);
    }
    return cardLines.join('\n');
  });
  return cards.join('\n\n');
}

function replaceMarkdownTables(text, stash) {
  const lines = text.split('\n');
  const out = [];
  let i = 0;
  while (i < lines.length) {
    if (/^\s*\|.*\|\s*$/.test(lines[i])) {
      let j = i;
      while (j < lines.length && /^\s*\|.*\|\s*$/.test(lines[j])) j++;
      const block = lines.slice(i, j);
      if (block.length >= 2 && /^\s*\|(?:\s*:?-{2,}:?\s*\|)+\s*$/.test(block[1])) {
        out.push(stash(formatTelegramTable(block)));
      } else {
        out.push(...block);
      }
      i = j;
    } else {
      out.push(lines[i]);
      i++;
    }
  }
  return out.join('\n');
}

export function markdownToTelegramHtml(markdown) {
  const input = String(markdown ?? '').replace(/\r\n?/g, '\n');
  if (!input) return '';

  const placeholders = [];
  const stash = html => {
    const token = `\x00TGPH${placeholders.length}\x00`;
    placeholders.push(html);
    return token;
  };

  // 1. Fenced code blocks
  let text = input.replace(/(^|\n)```([a-zA-Z0-9_+-]*)?[ \t]*\n([\s\S]*?)\n```(?=[ \t]*(?:\n|$))/g, (_m, lead, lang, code) => {
    const escapedCode = escapeHtml(code);
    const block = lang
      ? `<pre><code class="language-${escapeHtmlAttr(lang)}">${escapedCode}</code></pre>`
      : `<pre>${escapedCode}</pre>`;
    return lead + stash(block);
  });

  // 2. GFM tables (narrow -> <pre>, wide -> mobile bullet cards)
  text = replaceMarkdownTables(text, stash);

  // 3. Inline code spans
  text = text.replace(/`([^`\n]+)`/g, (_m, code) => stash(`<code>${escapeHtml(code)}</code>`));

  // 4. Escape remaining prose
  text = escapeHtml(text);

  // 5. Markdown links [label](https://...) (text is already HTML-escaped in step 4)
  text = text.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label, url) =>
    stash(`<a href="${url.replace(/"/g, '&quot;')}">${label}</a>`),
  );

  // 6. Blockquotes (consecutive lines starting with >)
  text = text.replace(/(?:^|\n)((?:&gt;[ \t]?.*(?:\n|$))+)/g, (match, block) => {
    const inner = block
      .replace(/\n$/, '')
      .split('\n')
      .map(line => line.replace(/^&gt;[ \t]?/, ''))
      .join('\n');
    const prefix = match.startsWith('\n') ? '\n' : '';
    const suffix = block.endsWith('\n') ? '\n' : '';
    return `${prefix}<blockquote>${inner}</blockquote>${suffix}`;
  });

  // 7. Horizontal rules
  text = text.replace(/^[ \t]*(?:---+|\*\*\*+|___+)[ \t]*$/gm, '──────────');

  // 8. Headings (# -> bold+underline, ## -> bold, ###+ -> bold+italic)
  text = text.replace(/^(#{1,6})[ \t]+(.+)$/gm, (_m, hashes, title) => {
    if (hashes.length === 1) return `<b><u>${title}</u></b>`;
    if (hashes.length === 2) return `<b>${title}</b>`;
    return `<b><i>${title}</i></b>`;
  });

  // 9. Task lists and bullet lists (before italic regex so "* item" is never treated as italic)
  text = text.replace(/^([ \t]*)[-*+][ \t]+\[([ xX])\][ \t]+(.*)$/gm, (_m, indent, mark, body) =>
    `${indent}${mark.toLowerCase() === 'x' ? '✅' : '⬜'} ${body}`,
  );
  text = text.replace(/^([ \t]*)[-*+][ \t]+(.*)$/gm, (_m, indent, body) =>
    `${indent}${indent.length >= 2 ? '◦' : '•'} ${body}`,
  );

  // 10. Bold, strikethrough, and italic (skip underscore italics so snake_case stays intact)
  text = text.replace(/\*\*(?=\S)([\s\S]+?)(?<=\S)\*\*/g, '<b>$1</b>');
  text = text.replace(/~~(?=\S)([^~\n]+?)(?<=\S)~~/g, '<s>$1</s>');
  text = text.replace(/(?<!\*)\*(?!\s)([^\*\n]+?)(?<!\s)\*(?!\*)/g, '<i>$1</i>');

  // 11. Restore placeholders
  for (let i = placeholders.length - 1; i >= 0; i--) {
    text = text.replaceAll(`\x00TGPH${i}\x00`, placeholders[i]);
  }
  return text;
}

function inferMimeFromPath(filePath = '', fallback = 'application/octet-stream') {
  const lower = String(filePath).toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.pdf')) return 'application/pdf';
  return fallback;
}

function isInlineMultimodalMime(mimeType = '') {
  const mime = String(mimeType).toLowerCase();
  return (
    mime === 'application/pdf' ||
    mime.startsWith('image/') ||
    mime.startsWith('audio/')
  );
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
    const { format = 'plain', link_preview_options = defaultLinkPreviewOptions, ...apiExtra } = extra || {};
    const safeText = redact(String(text ?? ''));
    if (!safeText) return [];

    if (format === 'html') {
      if (safeText.length <= maxTelegramHtmlLength) {
        try {
          return [await call('sendMessage', {
            chat_id: chatId,
            text: safeText,
            parse_mode: 'HTML',
            link_preview_options,
            ...apiExtra,
          })];
        } catch (error) {
          if (!/parse entities|HTTP 400/i.test(error.message)) throw error;
        }
      }
      const plainChunks = splitTelegramText(stripTelegramHtml(safeText));
      const sent = [];
      for (let i = 0; i < plainChunks.length; i++) {
        const isLast = i === plainChunks.length - 1;
        sent.push(await call('sendMessage', {
          chat_id: chatId,
          text: plainChunks[i],
          link_preview_options,
          ...(isLast ? apiExtra : {}),
        }));
      }
      return sent;
    }

    if (format === 'markdown') {
      const chunks = splitTelegramMarkdown(safeText, 3500);
      if (!chunks.length) return [];
      const sent = [];
      for (let i = 0; i < chunks.length; i++) {
        const isLast = i === chunks.length - 1;
        const html = markdownToTelegramHtml(chunks[i]);
        if (html.length <= maxTelegramHtmlLength) {
          try {
            sent.push(await call('sendMessage', {
              chat_id: chatId,
              text: html,
              parse_mode: 'HTML',
              link_preview_options,
              ...(isLast ? apiExtra : {}),
            }));
            continue;
          } catch (error) {
            if (!/parse entities|HTTP 400/i.test(error.message)) throw error;
          }
        }
        const fallbackChunks = splitTelegramText(chunks[i]);
        for (let j = 0; j < fallbackChunks.length; j++) {
          const isFallbackLast = isLast && j === fallbackChunks.length - 1;
          sent.push(await call('sendMessage', {
            chat_id: chatId,
            text: fallbackChunks[j],
            link_preview_options,
            ...(isFallbackLast ? apiExtra : {}),
          }));
        }
      }
      return sent;
    }

    const chunks = splitTelegramText(safeText);
    if (!chunks.length) return [];
    const sent = [];
    for (let i = 0; i < chunks.length; i++) {
      const isLast = i === chunks.length - 1;
      const body = {
        chat_id: chatId,
        text: chunks[i],
        link_preview_options,
        ...(isLast ? apiExtra : {}),
      };
      sent.push(await call('sendMessage', body));
    }
    return sent;
  }

  async function editMessageText(chatId, messageId, text, extra = {}) {
    const { link_preview_options = defaultLinkPreviewOptions, ...apiExtra } = extra || {};
    const safeText = redact(String(text ?? ''));
    const isHtml = apiExtra.parse_mode === 'HTML';
    const payloadText = isHtml ? safeText : safeText.slice(0, maxTelegramMessageLength);
    try {
      if (isHtml && payloadText.length > maxTelegramHtmlLength) {
        const { parse_mode: _ignored, ...plainExtra } = apiExtra;
        return await call('editMessageText', {
          chat_id: chatId,
          message_id: messageId,
          text: stripTelegramHtml(payloadText).slice(0, maxTelegramMessageLength),
          link_preview_options,
          ...plainExtra,
        });
      }
      return await call('editMessageText', {
        chat_id: chatId,
        message_id: messageId,
        text: payloadText,
        link_preview_options,
        ...apiExtra,
      });
    } catch (error) {
      if (/message is not modified/i.test(error.message)) return null;
      if (isHtml && /parse entities|HTTP 400/i.test(error.message)) {
        const { parse_mode: _ignored, ...plainExtra } = apiExtra;
        try {
          return await call('editMessageText', {
            chat_id: chatId,
            message_id: messageId,
            text: stripTelegramHtml(payloadText).slice(0, maxTelegramMessageLength),
            link_preview_options,
            ...plainExtra,
          });
        } catch (fallbackErr) {
          if (/message is not modified/i.test(fallbackErr.message)) return null;
          throw fallbackErr;
        }
      }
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

  async function deleteMessage(chatId, messageId) {
    try {
      return await call('deleteMessage', { chat_id: chatId, message_id: messageId });
    } catch {
      return null;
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
      throw Error(`Attachment exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB limit.`);
    }
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.length > maxBytes) {
      throw Error(`Attachment exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB limit.`);
    }
    return buf;
  }

  return {
    getMe: signal => call('getMe', {}, signal, 15000),
    setMyCommands: (commands, signal) => call('setMyCommands', { commands }, signal, 15000),
    getUpdates: ({ offset = 0, timeout = 30, allowedUpdates = ['message', 'callback_query'] } = {}, signal) =>
      call('getUpdates', { offset, timeout, allowed_updates: allowedUpdates }, signal, (timeout + 20) * 1000),
    sendMessage,
    editMessageText,
    editMessageReplyMarkup,
    deleteMessage,
    sendChatAction,
    answerCallbackQuery,
    getFile,
    downloadFile,
  };
}

function formatToolStepLine(event) {
  if (event.tool === 'shell') {
    const preview = escapeHtml(truncateLabel(display(summarizeBackgroundCommand(event.command || '')), 72));
    if (event.phase === 'start') return `• Shell: <code>${preview}</code>`;
    if (event.phase === 'approval_requested') return `• Awaiting approval: <code>${preview}</code>`;
    if (event.phase === 'declined') return `• Shell declined: <code>${preview}</code>`;
    if (event.phase === 'cancelled') return `• Shell cancelled: <code>${preview}</code>`;
    if (event.phase === 'done') {
      if (event.background) {
        return `• 🟢 Background (${escapeHtml(event.jobId || 'bg')} · pid ${event.pid ?? '?'}): <code>${preview}</code>`;
      }
      const outcome = escapeHtml(event.signal || (event.exitCode === null ? 'error' : `exit ${event.exitCode}`));
      const mark = event.exitCode === 0 ? '✓' : '!';
      return `• ${mark} Shell (${outcome}): <code>${preview}</code>`;
    }
  }
  if (event.tool === 'background_job' && event.phase === 'done') {
    const target = event.jobId ? ` ${escapeHtml(display(event.jobId))}` : '';
    return `• Background ${escapeHtml(event.action || 'list')}${target}`;
  }
  if (event.tool === 'edit_file' || event.tool === 'multi_edit' || event.tool === 'write_file' || event.tool === 'delete_file' || event.tool === 'move_file') {
    const verb = event.tool === 'write_file'
      ? 'Write'
      : event.tool === 'delete_file'
        ? 'Delete'
        : event.tool === 'move_file'
          ? 'Move'
          : 'Edit';
    const pathText = event.tool === 'move_file'
      ? `${display(event.fromPath || '')} → ${display(event.toPath || event.path || '')}`
      : display(event.path || '');
    const pathHtml = `<code>${escapeHtml(pathText)}</code>`;
    if (event.phase === 'start') return `• ${verb}: ${pathHtml}`;
    if (event.phase === 'approval_requested') return `• Awaiting approval (${verb.toLowerCase()}): ${pathHtml}`;
    if (event.phase === 'declined') return `• ${verb} declined: ${pathHtml}`;
    if (event.phase === 'cancelled') return `• ${verb} cancelled: ${pathHtml}`;
    if (event.phase === 'done') {
      const detail = event.change === 'deleted'
        ? 'deleted'
        : event.change === 'moved'
          ? 'moved'
          : event.change === 'added'
            ? `added${event.lines ? `, ${event.lines} lines` : ''}`
            : event.change === 'unchanged'
              ? 'unchanged'
              : `+${event.additions ?? 0}/-${event.deletions ?? 0}${event.editsCount ? `, ${event.editsCount} edits` : ''}`;
      return `• ✓ ${verb} ${pathHtml} (${detail})`;
    }
  }
  if (event.tool === 'ask_user') {
    if (event.phase === 'question_requested') return `• Waiting for your answer: <i>${escapeHtml(truncateLabel(display(event.question || ''), 64))}</i>`;
    if (event.phase === 'done') return `• ✓ Answered: ${escapeHtml(truncateLabel(display(event.answer || ''), 64))}`;
    if (event.phase === 'cancelled') return `• Question cancelled: ${escapeHtml(truncateLabel(display(event.question || ''), 64))}`;
  }
  if (event.phase === 'done') {
    if (event.tool === 'read_file') {
      if (event.media) {
        const dims = event.width && event.height ? ` · ${event.width}x${event.height}` : '';
        return `• Read <code>${escapeHtml(display(event.path))}</code> (${escapeHtml(event.mimeType || 'media')}${dims} · ${event.bytes.toLocaleString('en-US')} B)`;
      }
      const range = event.outline ? ':outline' : (event.partial && event.startLine !== null ? `:${event.startLine}-${event.endLine}` : '');
      return `• Read <code>${escapeHtml(display(event.path) + range)}</code> (${event.bytes.toLocaleString('en-US')} B)`;
    }
    if (event.tool === 'find_files') return `• Find <code>${escapeHtml(display(event.pattern || '*'))}</code> (${event.totalMatches} ${event.totalMatches === 1 ? 'file' : 'files'})`;
    if (event.tool === 'list_directory') return `• List <code>${escapeHtml(display(event.path))}</code> (${event.total} ${event.total === 1 ? 'entry' : 'entries'})`;
    if (event.tool === 'search_files') return `• Search <code>${escapeHtml(display(event.query || ''))}</code> (${event.totalMatches} ${event.filesOnly ? (event.totalMatches === 1 ? 'file' : 'files') : (event.totalMatches === 1 ? 'match' : 'matches')})`;
    if (event.tool === 'update_plan') return `• Plan updated (${event.done ?? 0}/${event.total ?? 0} done)`;
    if (event.tool === 'start_plan') {
      return event.started
        ? `• Auto-plan created: <b>${escapeHtml(truncateLabel(display(event.title || ''), 48))}</b> (${event.total ?? 0} milestones)`
        : `• Auto-plan skipped (${escapeHtml(event.reason || 'declined')})`;
    }
    if (event.tool === 'delegate_explore') return `• Explore <i>${escapeHtml(truncateLabel(display(event.question || ''), 48))}</i> (${event.rounds ?? 0} rounds)`;
    if (event.tool === 'web_fetch') return `• Fetch <code>${escapeHtml(truncateLabel(display(event.url || ''), 56))}</code> (${event.httpStatus ?? 200} · ${(event.chars ?? 0).toLocaleString('en-US')} chars)`;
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

function formatQuestionHtml(question, options = []) {
  const lines = [`❓ ${markdownToTelegramHtml(question)}`];
  if (options.some(o => o.length > 60)) {
    lines.push('', ...options.map((o, i) => `<b>${i + 1}.</b> ${escapeHtml(o)}`));
  }
  lines.push('', options.length ? '<i>Tap a button or reply with a message.</i>' : '<i>Reply with a message.</i>');
  return lines.join('\n');
}

export function createTelegramRelay({
  api,
  session,
  audit = null,
  reviewer = null,
  allowedUsers = new Set(),
  redact = s => s,
  log = console.error,
  statusThrottleMs = 900,
  typingIntervalMs = 4500,
  maxVoiceBytes = defaultMaxVoiceBytes,
  maxAttachmentBytes = defaultMaxAttachmentBytes,
  initialFeedbackButtons = false,
  externalQueue = null,
  planRunner: externalPlanRunner = null,
  onPhase = null,
  createTaskPanel = null,
  auditDirs = null,
  pricing = null,
} = {}) {
  const pendingApprovals = new Map();
  const pendingQuestions = new Map();
  const pendingResumes = new Map();
  let lastListedSessions = [];
  let lastChatId = null;
  let feedbackButtons = Boolean(initialFeedbackButtons);

  function helpMessage() {
    const autoText = session.getAutoApprove() ? 'on (auto-approve)' : 'off (confirm shell)';
    const commandsList = [
      '<code>/status</code> — session, queue, context, usage &amp; audit status',
      '<code>/stats</code> [range] [metric] — usage stats in a GitHub chart',
      '<code>/version</code> — show Neon version and runtime info',
      '<code>/effort</code> [level] — default | minimal | low | medium | high',
      '<code>/auto</code> [on|off] — toggle shell auto-approval',
      '<code>/feedback</code> [on|off] — toggle 👍/👎 training buttons on replies',
      '<code>/steer</code> &lt;msg&gt; — inject live guidance into the active task',
      '<code>/undo</code> — revert file changes from the last turn',
      '<code>/bg</code> [list|logs|stop|clear] — manage background processes',
      '<code>/update</code> — check local version vs. upstream release',
      '<code>/queue</code> [msg|clear] — show, clear, or add queued tasks',
      '<code>/review</code> [focus|apply|auto|rounds|on|off|changes|always|manual|status|reset] — Codex code reviewer',
      '<code>/plan</code> [goal|status|run|pause|edit|clear] — draft or execute overnight action plan',
      '<code>/audit</code> [status|on|off|tag|note|export] — manage audit log',
      '<code>/compact</code> [focus] — summarize history to free context space',
      '<code>/resume</code> [latest|all|id|number] — list or resume a previous session',
      '<code>/cancel</code> — cancel active task and clear queue',
      '<code>/clear</code> — cancel active work and clear conversation history',
      '<code>/help</code> — show this message',
    ].join('\n');
    return [
      `<b>Neon Relay</b> (<code>${escapeHtml(session.model)}</code>${session.provider && session.provider !== 'gemini' ? ` · ${escapeHtml(session.provider)}` : ''})`,
      `<b>Workspace:</b> <code>${escapeHtml(display(session.workspace))}</code>`,
      `<b>Effort:</b> <code>${escapeHtml(session.getEffort())}</code> · <b>Auto-approve:</b> ${escapeHtml(autoText)}`,
      audit?.enabled ? `<b>Audit:</b> active (<code>${escapeHtml(audit.sessionId.slice(0, 8))}</code>)` : '<b>Audit:</b> disabled',
      '',
      'Send any text, voice note, screenshot/photo, or file to run a task. While a task is running, plain text messages steer it live (use <code>/queue &lt;msg&gt;</code> to queue a follow-up instead).',
      '',
      `<b>Commands:</b>\n<blockquote expandable>${commandsList}</blockquote>`,
    ].join('\n');
  }

  async function sendReviewResult(chatId, review) {
    if (!chatId || !review) return;
    const icon = review.verdict === 'lgtm'
      ? '✅'
      : review.verdict === 'issues'
        ? '⚠️'
        : review.verdict === 'suggestions'
          ? '💡'
          : '🔎';
    const verdictLabel = review.verdict === 'lgtm'
      ? 'LGTM'
      : review.verdict === 'issues'
        ? 'Issues found'
        : review.verdict === 'suggestions'
          ? 'Suggestions'
          : 'Comment';
    const turnTag = review.turnIds?.length
      ? (review.turnIds.length === 1 ? `turn #${review.turnIds[0]}` : `turns #${review.turnIds[0]}-#${review.turnIds.at(-1)}`)
      : 'session';
    const secs = typeof review.durationMs === 'number' ? ` · ${(review.durationMs / 1000).toFixed(1)}s` : '';
    const reviewerTitle = review.backend === 'api' ? 'API' : 'Codex';
    const header = `**${icon} Reviewer (${reviewerTitle}): ${verdictLabel}** (${turnTag}${secs})`;
    const footerNote = review.autoApplied
      ? `_↻ Sent to Neon (auto-review round ${review.autoRound}/${review.maxAutoRounds})_`
      : review.autoLimitReached
        ? `_Auto-review limit reached (${review.maxAutoRounds}/${review.maxAutoRounds}). Send /review apply to continue._`
        : (review.verdict === 'issues' || review.verdict === 'suggestions')
          ? '_Send /review apply to hand this feedback to Neon._'
          : '';
    const body = [header, review.body || '', footerNote].filter(Boolean).join('\n\n');
    await api.sendMessage(chatId, body, { format: 'markdown' });
  }

    async function requestShellApproval(chatId, { command, step, signal }) {
    const reqId = randomUUID().slice(0, 8);
    const preview = command.length > 3200 ? command.slice(0, 3200) + '\n…[truncated]' : command;
    const promptHtml = `<b>⚠️ Run shell command (${escapeHtml(step)})?</b>\n\n<pre><code class="language-sh">${escapeHtml(preview)}</code></pre>`;
    const sent = await api.sendMessage(chatId, promptHtml, {
      format: 'html',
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
          api.editMessageText(
            chatId,
            messageId,
            `<b>⛔ Cancelled shell command (${escapeHtml(step)})</b>\n<pre><code class="language-sh">${escapeHtml(truncateLabel(preview, 200))}</code></pre>`,
            { parse_mode: 'HTML' },
          ).catch(() => {});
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

  async function requestFileApproval(chatId, { tool, path, fromPath, toPath, change, diff = '', additions = 0, deletions = 0, lines = 0, step, signal }) {
    const reqId = randomUUID().slice(0, 8);
    const verb = tool === 'write_file'
      ? 'Write file'
      : tool === 'delete_file'
        ? 'Delete file'
        : tool === 'move_file'
          ? 'Move file'
          : 'Edit file';
    const summary = change === 'deleted'
      ? 'delete'
      : change === 'moved'
        ? `${fromPath || ''} → ${toPath || path || ''}`
        : change === 'added'
          ? `new file · ${lines} ${lines === 1 ? 'line' : 'lines'}`
          : change === 'unchanged'
            ? 'unchanged'
            : `+${additions}/-${deletions}`;
    const safePath = escapeHtml(display(path || ''));
    const trimmedDiff = String(diff || '').replace(/\n$/, '');
    const diffPreview = trimmedDiff.length > 3000 ? trimmedDiff.slice(0, 3000) + '\n…[truncated]' : trimmedDiff;
    const diffBlock = diffPreview ? `\n\n<pre><code class="language-diff">${escapeHtml(diffPreview)}</code></pre>` : '';
    const promptHtml = `<b>⚠️ ${verb} (${escapeHtml(step)})?</b>\n<code>${safePath}</code> (${escapeHtml(summary)})${diffBlock}`;
    const sent = await api.sendMessage(chatId, promptHtml, {
      format: 'html',
      reply_markup: {
        inline_keyboard: [[
          { text: '✅ Apply', callback_data: `ap:${reqId}:y` },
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
          api.editMessageText(
            chatId,
            messageId,
            `<b>⛔ Cancelled ${verb.toLowerCase()} (${escapeHtml(step)})</b>\n<code>${safePath}</code> (${escapeHtml(summary)})`,
            { parse_mode: 'HTML' },
          ).catch(() => {});
        }
        rejectApproval(new CancelledError());
      };
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      pendingApprovals.set(reqId, {
        kind: 'file',
        chatId,
        messageId,
        step,
        summaryHtml: `<code>${safePath}</code> (${escapeHtml(summary)})`,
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
    const promptHtml = formatQuestionHtml(question, options);
    const replyMarkup = buildQuestionKeyboard(reqId, options);
    const sent = await api.sendMessage(chatId, promptHtml, {
      format: 'html',
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    });
    const messageId = sent.at(-1)?.message_id ?? null;

    return new Promise((resolveQuestion, rejectQuestion) => {
      const cleanup = () => {
        pendingQuestions.delete(reqId);
        signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        cleanup();
        if (messageId) {
          api.editMessageText(
            chatId,
            messageId,
            `<b>⛔ Question cancelled</b>\n\n${escapeHtml(truncateLabel(question, 300))}`,
            { parse_mode: 'HTML' },
          ).catch(() => {});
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

  function sendPlanNotification(html, { silent = false, chatId = null } = {}) {
    const target = chatId || lastChatId;
    if (!target || !html) return;
    api.sendMessage(target, html, {
      format: 'html',
      ...(silent ? { disable_notification: true } : {}),
    }).catch(() => {});
  }

  function formatPlanHtml(plan, snap) {
    const autoMode = session.getAutoPlan?.() ?? 'on';
    if (!plan) {
      return `No plan found at <code>${escapeHtml(defaultPlanRelPath)}</code>.\n<i>Auto-plan: ${escapeHtml(autoMode)}</i> · Use <code>/plan &lt;goal&gt;</code> to draft one.`;
    }
    const bar = planBar(plan, 40);
    const stateTag = snap?.running
      ? '🟢 running'
      : snap?.paused
        ? '⏸ paused'
        : plan.completed
          ? '✅ completed'
          : '📋 ready';
    const lines = [
      `<b>Plan:</b> ${escapeHtml(plan.title)} (${stateTag})`,
      `<code>${escapeHtml(bar)}</code> (${plan.done}/${plan.total}) · <i>auto-plan: ${escapeHtml(autoMode)}</i>`,
    ];
    if (plan.milestones.length) {
      lines.push('');
      const shown = plan.milestones.slice(0, 12);
      for (const m of shown) {
        const mark = m.status === 'done' ? '✅' : m.status === 'skipped' ? '⏭' : m.status === 'in_progress' ? '▸' : '☐';
        lines.push(`${mark} ${escapeHtml(truncateLabel(display(m.text), 80))}`);
      }
      if (plan.milestones.length > shown.length) {
        lines.push(`<i>… +${plan.milestones.length - shown.length} more milestones</i>`);
      }
    }
    lines.push('', snap?.running
      ? '<i>Send /plan pause to pause after the current milestone.</i>'
      : plan.completed
        ? '<i>All milestones done. Send /plan clear or /plan &lt;new goal&gt;.</i>'
        : '<i>Send /plan run to execute autonomously, or /plan edit &lt;note&gt;.</i>');
    return lines.join('\n');
  }

  function onTaskQueued(item, position) {
    api.sendMessage(item.chatId, `◌ Queued as task #${item.id} (#${position} in queue): ${truncateLabel(display(item.label), 80)}`).catch(() => {});
  }

  function onTaskCancelled(error, item) {
    log(`  ${ui.muted(`– #${item.id}  cancelled`)}`);
    const reason = error?.message && error.message !== 'Cancelled.' ? ` · ${display(redact(error.message))}` : '';
    api.sendMessage(item.chatId, `⛔ Task #${item.id} cancelled${reason}`).catch(() => {});
  }

  function onTaskError(error, item) {
    const msg = display(redact(error.message));
    log(`  ${ui.error('!')} ${ui.muted(`#${item.id}  ${msg}`)}`);
    api.sendMessage(item.chatId, `❌ Error (task #${item.id}): ${msg}`).catch(() => {});
  }

  function formatResumedTailHtml(loaded) {
    const raw = String(loaded.lastReply || loaded.summaryPreview || '').replace(/\r\n/g, '\n').trim();
    if (!raw) return '';
    const allLines = raw.split('\n').filter(l => l.trim());
    if (!allLines.length) return '';
    const maxTailLines = 6;
    const omitted = Math.max(0, allLines.length - maxTailLines);
    const tail = allLines.slice(-maxTailLines).join('\n');
    const clipped = tail.length > 480 ? '…' + tail.slice(-479) : tail;
    const prefix = omitted > 0 ? `… (${omitted} earlier lines)\n` : '';
    const heading = loaded.lastReply ? '<i>Last reply:</i>' : '<i>Summary tail:</i>';
    return `${heading}\n<blockquote>${escapeHtml(display(prefix + clipped))}</blockquote>`;
  }

  function formatResumeDetailsHtml(loaded, shortId, ctx) {
    const turnLabel = `${loaded.turnsRestored} ${loaded.turnsRestored === 1 ? 'turn' : 'turns'}${loaded.hadSummary ? ' + summary' : ''}`;
    const tailBlock = formatResumedTailHtml(loaded);
    return [
      `<b>✓ Resumed session</b> <code>${escapeHtml(shortId)}</code>`,
      `${escapeHtml(turnLabel)} · ~${ctx.tokens.toLocaleString('en-US')} tokens`,
      ...(loaded.lastPrompt ? [`<i>Last prompt:</i> ${escapeHtml(truncateLabel(display(loaded.lastPrompt), 120))}`] : []),
      ...(tailBlock ? [tailBlock] : []),
      ...(loaded.plan?.length ? [`<i>Checklist:</i> ${loaded.plan.length} ${loaded.plan.length === 1 ? 'step' : 'steps'} restored`] : []),
    ].join('\n');
  }

  async function runTask(item, signal) {
    const { chatId } = item;
    if (chatId) lastChatId = chatId;
    if (!externalQueue) {
      const label = truncateLabel(display(item.label), 80);
      log(`  ${ui.telegram('➤')} ${ui.muted(`#${item.id}`)}${label ? '  ' + ui.muted(label) : ''}`);
    }

    const panel = createTaskPanel?.(item) || null;
    const activeToolKeys = new Map();
    panel?.setPhase('Thinking', { round: 1 });

    let statusMessageId = null;
    let statusHeader = `⏳ Task #${item.id} started…`;
    let statusActive = true;
    const stepLines = [];
    const editedFiles = new Set();
    let failedSteps = 0;
    let lastEditAt = 0;
    let pendingEditTimer = null;

    function formatStatusHtml(header = statusHeader) {
      const title = `<b>${escapeHtml(header)}</b>`;
      const recent = stepLines.slice(-12);
      if (!recent.length) return title;
      const tag = statusActive ? 'blockquote' : 'blockquote expandable';
      return `${title}\n<${tag}>${recent.join('\n')}</${tag.split(' ')[0]}>`;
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
      await api.editMessageText(chatId, statusMessageId, formatStatusHtml(), {
        parse_mode: 'HTML',
      }).catch(() => {});
    }

    const initialSent = await api.sendMessage(chatId, formatStatusHtml(), {
      format: 'html',
      disable_notification: true,
    }).catch(() => []);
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
          onCompactStart(current) {
            onPhase?.('Checking context', current, session.getUsage?.());
            panel?.setPhase('Checking context');
          },
          onCompactSummarizing(current) {
            onPhase?.('Compressing', current, session.getUsage?.());
            panel?.setPhase('Compressing context');
          },
          onRoundStart({ round, context: pending }) {
            statusHeader = round > 1 ? `⏳ Task #${item.id} · Round ${round}…` : `⏳ Task #${item.id} · Thinking…`;
            onPhase?.(round > 1 ? `Thinking · r${round}` : 'Thinking', pending, session.getUsage?.());
            panel?.setPhase(round > 1 ? `Thinking · round ${round}` : 'Thinking', { round });
            flushStatus(false).catch(() => {});
          },
          onReceiving({ round }) {
            onPhase?.('Receiving', null, session.getUsage?.());
            panel?.setPhase('Receiving', { round });
          },
          onBatchStart(batch, total, pending) {
            const first = batch.items[0].index + 1;
            const last = batch.items.at(-1).index + 1;
            const batchLabel = batch.items.length > 1
              ? 'Tools ' + first + '-' + last + '/' + total
              : 'Tool ' + first + '/' + total;
            onPhase?.(batchLabel, pending, session.getUsage?.());
            panel?.setPhase(batch.items.length > 1 ? `Running ${batch.items.length} tools` : 'Running tool');
          },
          onUsage(liveContext, _showedReply, liveUsage) {
            onPhase?.(null, liveContext, liveUsage);
          },
          onRetry(msg, meta = {}) {
            statusHeader = `⏳ Task #${item.id} · ${msg}`;
            onPhase?.(meta?.offline ? 'Offline' : 'Retrying', null, session.getUsage?.());
            panel?.setPhase(msg);
            flushStatus(false).catch(() => {});
          },
          onReconnect({ elapsedMs = 0, round } = {}) {
            statusHeader = elapsedMs >= 2000
              ? `⏳ Task #${item.id} · Reconnected (${formatOfflineDuration(elapsedMs)}) · continuing…`
              : (round > 1 ? `⏳ Task #${item.id} · Round ${round}…` : `⏳ Task #${item.id} · Thinking…`);
            onPhase?.(round > 1 ? `Thinking · r${round}` : 'Thinking', null, session.getUsage?.());
            panel?.setPhase(round > 1 ? `Thinking · round ${round}` : 'Thinking', { round });
            flushStatus(false).catch(() => {});
          },
          onToolEvent(event) {
            const keyId = `${event.tool}:${event.callIndex ?? 0}`;
            const isFileMutation = event.tool === 'edit_file' || event.tool === 'multi_edit' || event.tool === 'write_file' || event.tool === 'delete_file' || event.tool === 'move_file';
            if ((event.tool === 'shell' || isFileMutation) && event.phase === 'approval_requested') {
              onPhase?.('Approval', null, session.getUsage?.());
              panel?.setPhase('Awaiting Telegram approval');
            } else if (event.tool === 'ask_user' && event.phase === 'question_requested') {
              onPhase?.('Question', null, session.getUsage?.());
              panel?.setPhase('Awaiting Telegram answer');
            } else if (event.phase === 'start') {
              const tKey = panel?.startTool(event) ?? null;
              if (tKey !== null) activeToolKeys.set(keyId, tKey);
            } else if (event.phase === 'output') {
              const pKey = activeToolKeys.get(keyId) ?? null;
              if (pKey !== null) panel?.updateTool(pKey, { outputLine: event.line });
            } else if (event.phase === 'declined' || event.phase === 'cancelled' || event.phase === 'done' || event.phase === 'error') {
              const pKey = activeToolKeys.get(keyId) ?? null;
              activeToolKeys.delete(keyId);
              if (panel) {
                const status = event.phase === 'done'
                  ? (event.tool === 'shell' && event.exitCode !== 0 ? 'error' : 'ok')
                  : event.phase;
                panel.finishTool(pKey, { ...event, status });
              }
            }
            if (isFileMutation && event.phase === 'done' && event.path) {
              editedFiles.add(event.path);
            } else if (event.tool === 'shell' && event.phase === 'done' && !event.background && event.exitCode !== 0) {
              failedSteps++;
            }
            const line = formatToolStepLine(event);
            if (!line) return;
            if (event.tool === 'shell' && (event.phase === 'start' || event.phase === 'done' || event.phase === 'declined' || event.phase === 'cancelled')) {
              const last = stepLines.at(-1) || '';
              if (last.startsWith('• Shell:') || last.startsWith('• Awaiting approval:')) {
                stepLines[stepLines.length - 1] = line;
              } else {
                stepLines.push(line);
              }
            } else if (isFileMutation && (event.phase === 'start' || event.phase === 'done' || event.phase === 'declined' || event.phase === 'cancelled')) {
              const last = stepLines.at(-1) || '';
              if (last.startsWith('• Edit:') || last.startsWith('• Write:') || last.startsWith('• Delete:') || last.startsWith('• Move:') || last.startsWith('• Awaiting approval (')) {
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
          onSteerApplied(notes) {
            for (const note of notes) {
              stepLines.push(`• 🧭 Steered: ${escapeHtml(truncateLabel(display(note), 64))}`);
              if (panel) log('  ' + ui.accent('🧭 Steering applied') + '  ' + ui.muted(truncateLabel(display(note), 90)));
            }
            flushStatus(false).catch(() => {});
          },
          onToolError(error, call, index) {
            failedSteps++;
            const keyId = `${call.name}:${index ?? 0}`;
            const pKey = activeToolKeys.get(keyId) ?? null;
            activeToolKeys.delete(keyId);
            panel?.finishTool(pKey, {
              tool: call.name,
              status: 'error',
              path: call.args?.path || call.args?.to || '',
              query: call.args?.query || '',
              pattern: call.args?.pattern || '*',
              command: call.args?.command || '',
              error: error.message,
            });
            stepLines.push(`• ! <code>${escapeHtml(call.name)}</code> failed: ${escapeHtml(truncateLabel(display(redact(error.message)), 80))}`);
            flushStatus(false).catch(() => {});
          },
          onCompressed(before, after) {
            log(`  ${ui.violet('↻')} ${ui.muted(`Context compressed · ${formatCompactTok(before)} → ${formatCompactTok(after)}`)}`);
          },
          onBackgroundCompactUpdate(next, notice) {
            if (notice) log(`  ${ui.violet('↻')} ${ui.muted(notice)}`);
            onPhase?.(null, next, session.getUsage?.());
          },
          requestShellApproval: opts => requestShellApproval(chatId, opts),
          requestFileApproval: opts => requestFileApproval(chatId, opts),
          requestUserQuestion: item.planAutonomous
            ? async () => ({
                answer: 'Autonomous plan mode is active (user is away). Proceed with the safest fallback from .neon/plan.md, document your assumption in the Progress Log, and continue.',
                source: 'autonomous',
              })
            : opts => requestUserQuestion(chatId, opts),
          shouldStartBackgroundCompact: () => !turnQueue.snapshot().pendingCount,
        },
      );

      if (typingTimer) clearInterval(typingTimer);
      statusActive = false;
      const secs = (result.durationMs / 1000).toFixed(1);
      if (stepLines.length === 0 && statusMessageId && typeof api.deleteMessage === 'function') {
        if (pendingEditTimer) {
          clearTimeout(pendingEditTimer);
          pendingEditTimer = null;
        }
        await api.deleteMessage(chatId, statusMessageId).catch(() => {});
      } else {
        const parts = [
          stepLines.length > 0
            ? `✓ ${stepLines.length} ${stepLines.length === 1 ? 'step' : 'steps'}`
            : `✓ Task #${item.id} done`,
          ...(editedFiles.size ? [`edited ${editedFiles.size} ${editedFiles.size === 1 ? 'file' : 'files'}`] : []),
          ...(result.shellCommands ? [`${result.shellCommands} shell`] : []),
          ...(failedSteps ? [`${failedSteps} failed`] : []),
          `${secs}s`,
        ];
        statusHeader = parts.join(' · ');
        await flushStatus(true);
      }

      const replyText = (result.replyText || '').trim() || '(Task completed with no text reply.)';
      const replyExtra = {
        format: 'markdown',
        ...((audit?.enabled && feedbackButtons)
          ? {
              reply_markup: {
                inline_keyboard: [[
                  { text: '👍 Good', callback_data: `fb:${result.turnId}:good` },
                  { text: '👎 Bad', callback_data: `fb:${result.turnId}:bad` },
                ]],
              },
            }
          : {}),
      };
      await api.sendMessage(chatId, replyText, replyExtra);
      activeToolKeys.clear();
      panel?.collapse({ status: 'ok' });
      const usageInfo = formatUsageStats(result.usage ?? session.getUsage?.());
      const summaryMeta = [
        `${result.rounds} ${result.rounds === 1 ? 'round' : 'rounds'}`,
        ...(result.shellCommands ? [`${result.shellCommands} shell`] : []),
        `${secs}s`,
        ...(usageInfo ? [usageInfo] : []),
      ].join(' · ');
      log(`  ${ui.success('✓')} ${ui.muted(`#${item.id}  ${summaryMeta}`)}`);
      if (result.turnSummary) reviewer?.recordTurn(result.turnSummary, { chatId, inputSource: item.inputSource });
      return result;
    } catch (error) {
      if (typingTimer) clearInterval(typingTimer);
      if (pendingEditTimer) {
        clearTimeout(pendingEditTimer);
        pendingEditTimer = null;
      }
      activeToolKeys.clear();
      panel?.collapse({ status: isCancelled(error, signal) ? 'cancelled' : 'error' });
      statusActive = false;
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
      activeToolKeys.clear();
      if (panel && !panel.collapsed) panel.collapse({ status: 'ok' });
    }
  }

  let planRunner = externalPlanRunner;
  const turnQueue = externalQueue || createTurnQueue({
    isCancelled,
    createCancelError: () => new CancelledError(),
    onQueued: onTaskQueued,
    run: runTask,
    async onComplete(result, item) {
      if (item?.planMilestone) {
        planRunner?.onMilestoneTurnComplete?.(item, result).catch(() => {});
        return;
      }
      if (result?.autoPlanStarted && planRunner && !planRunner.running) {
        const res = await planRunner.start({ chatId: item?.chatId ?? null });
        if (res.ok) {
          sendPlanNotification(
            `🚀 <b>Auto-plan started:</b> ${escapeHtml(res.snapshot.title)}\n<code>${escapeHtml(planBar(res.snapshot, 40))}</code> (${res.snapshot.done}/${res.snapshot.total})`,
            { silent: true, chatId: item?.chatId ?? null },
          );
        }
      }
    },
    onCancel(error, item) {
      onTaskCancelled(error, item);
      if (item?.planMilestone) planRunner?.onMilestoneTurnCancelled?.(item);
    },
    onError(error, item) {
      onTaskError(error, item);
      if (item?.planMilestone) planRunner?.onMilestoneTurnError?.(error, item);
    },
  });

  if (!planRunner) {
    planRunner = createPlanRunner({
      workspace: session.workspace,
      enqueueMilestone: item => turnQueue.enqueue(item),
      onMilestoneComplete(snap, milestone) {
        sendPlanNotification(
          `✅ <b>Plan ${snap.done}/${snap.total} (${snap.percent}%)</b>\n<code>${escapeHtml(planBar(snap, 40))}</code>\n${escapeHtml(truncateLabel(display(milestone.text), 100))}`,
          { silent: true, chatId: snap.chatId },
        );
      },
      onPlanFinished(snap) {
        sendPlanNotification(
          `🏁 <b>Plan Complete: ${escapeHtml(snap.title)}</b>\n<code>${escapeHtml(planBar(snap, 40))}</code> (${snap.done}/${snap.total})\n<i>Full log saved in ${escapeHtml(snap.relPath)}.</i>`,
          { silent: false, chatId: snap.chatId },
        );
      },
      onPlanPaused(snap, reason) {
        sendPlanNotification(
          `⏸ <b>Plan paused</b> (${snap.done}/${snap.total} · ${snap.percent}%)\n${escapeHtml(reason)}`,
          { silent: false, chatId: snap.chatId },
        );
      },
    });
  }

  async function handleSlashCommand(chatId, text) {
    // Strip optional @BotUsername suffix Telegram appends to commands in groups/autocomplete.
    const normalized = text.replace(/^(\/[a-zA-Z0-9_]+)@[a-zA-Z0-9_]+(?=\s|$)/, '$1').trim();

    if (normalized === '/start' || normalized === '/help') {
      await api.sendMessage(chatId, helpMessage(), { format: 'html' });
      return true;
    }

    if (normalized === '/status') {
      const q = turnQueue.snapshot();
      const ctx = session.getContext();
      const s = audit?.stats();
      const ctxLimit = session.contextLimit || compressionThreshold;
      const ctxPct = Math.min(100, Math.floor((100 * (ctx.tokens || 0)) / ctxLimit));
      const bar = contextBar(ctx, 0, ctxLimit);
      const lines = [
        `<b>Model:</b> <code>${escapeHtml(session.model)}</code>${session.provider && session.provider !== 'gemini' ? ` (${escapeHtml(session.provider)})` : ''} · <b>Effort:</b> <code>${escapeHtml(session.getEffort())}</code>`,
        `<b>Workspace:</b> <code>${escapeHtml(display(session.workspace))}</code>`,
        ...(session.getExtraDirs?.().length
          ? [`<b>Read-only dirs:</b> ${session.getExtraDirs().map(d => `<code>${escapeHtml(display(d))}</code>`).join(', ')}`]
          : []),
        `<b>Context:</b> <code>${bar}</code> ${ctxPct}%`,
        ...(session.getUsage ? [`<b>Usage:</b> ${escapeHtml(formatUsageDetail(session.getUsage()))}`] : []),
        '',
        q.active
          ? `<b>Active:</b> Task #${q.active.id} (${escapeHtml(truncateLabel(display(q.active.label), 60))})`
          : '<b>Active:</b> idle',
        `<b>Queued:</b> ${q.pendingCount} · <b>Auto-approve:</b> ${session.getAutoApprove() ? 'on' : 'off'}`,
      ];
      if (planRunner?.running) {
        const ps = planRunner.snapshot();
        lines.push(`<b>Plan:</b> <code>${escapeHtml(planBar(ps, 40))}</code> (${ps.done}/${ps.total})`);
      }
      if (reviewer) {
        const rs = reviewer.status();
        const autoLabel = rs.autoApply ? `auto ≤${rs.maxAutoRounds}` : 'manual';
        lines.push(`<b>Reviewer:</b> ${rs.enabled ? `${escapeHtml(rs.backend)} (${escapeHtml(rs.mode)} · ${escapeHtml(autoLabel)}${rs.model ? `, ${escapeHtml(rs.model)}` : ''})${rs.running ? ' · reviewing' : ''}` : 'off'}`);
      }
      if (s?.enabled) {
        lines.push(`<b>Audit:</b> ${s.paused ? 'paused' : 'active'} · ${s.turns} turns · ${s.shellCommands} shell`);
      }
      await api.sendMessage(chatId, lines.join('\n'), { format: 'html' });
      return true;
    }

    const statsCmd = normalized.match(/^\/stats(?:\s+([\s\S]+))?$/i);
    if (statsCmd) {
      let parsed;
      try {
        parsed = parseStatsArgs(statsCmd[1] || '');
      } catch (error) {
        await api.sendMessage(chatId, error.message);
        return true;
      }
      if (audit?.enabled) await audit.flush();
      const dirs = Array.isArray(auditDirs)
        ? auditDirs
        : [...new Set([audit?.filePath ? dirname(audit.filePath) : null, defaultAuditDir()].filter(Boolean))];
      const stats = await collectUsageStats({
        auditDirs: dirs,
        liveUsage: session.getUsage?.() ?? null,
        liveModel: session.model,
        includeLiveUsage: !audit?.enabled || Boolean(audit?.paused),
        pricing,
      });
      await api.sendMessage(chatId, renderTelegramUsageStats(stats, parsed), { format: 'html' });
      return true;
    }

    if (normalized === '/cancel') {
      const { cancelledActive, clearedQueued } = turnQueue.cancelActive({ clearQueue: true });
      const cancelledReview = Boolean(reviewer?.cancel());
      if (!cancelledActive && !clearedQueued && !cancelledReview) {
        await api.sendMessage(chatId, 'Nothing is running.');
      } else {
        const parts = [];
        if (cancelledActive) parts.push('Cancelled active task');
        if (cancelledReview) parts.push('cancelled active review');
        if (clearedQueued) parts.push(`cleared ${clearedQueued} queued ${clearedQueued === 1 ? 'task' : 'tasks'}`);
        await api.sendMessage(chatId, parts.join(' and ') + '.');
      }
      return true;
    }

    const queueCmd = normalized.match(/^\/queue(?:\s+([\s\S]+))?$/i);
    if (queueCmd) {
      const rawArg = (queueCmd[1] || '').trim();
      const arg = rawArg.toLowerCase();
      if (arg === 'clear') {
        const cleared = turnQueue.clearPending();
        await api.sendMessage(chatId, cleared
          ? `✓ Cleared ${cleared} queued ${cleared === 1 ? 'task' : 'tasks'}.`
          : 'No queued tasks.');
        return true;
      }
      if (rawArg) {
        reviewer?.notifyUserActivity?.();
        // When busy, onTaskQueued notifies the chat; when idle, runTask posts the live status header.
        turnQueue.enqueue({
          label: rawArg,
          parts: [{ text: rawArg }],
          inputSource: 'telegram',
          chatId,
        });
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

    if (normalized === '/reset' || normalized === '/clear') {
      turnQueue.cancelActive({ clearQueue: true });
      await turnQueue.waitForIdle();
      session.resetContext();
      reviewer?.reset();
      onPhase?.(null, session.getContext(), session.getUsage?.());
      await api.sendMessage(chatId, '✓ Conversation cleared.');
      return true;
    }

    if (normalized === '/version') {
      const ver = readLocalVersion();
      const mode = detectInstallMode();
      const info = session.settings?.() || {};
      const lines = [
        `<b>◆ Neon</b> <code>v${escapeHtml(ver)}</code>`,
        `Runtime: <code>${escapeHtml(mode)}</code> · Node <code>${escapeHtml(process.version)}</code> · <code>${escapeHtml(`${process.platform}/${process.arch}`)}</code>`,
      ];
      if (info.model) {
        lines.push(`Model: <code>${escapeHtml(info.model)}</code>${info.provider ? ` (${escapeHtml(info.provider)})` : ''}`);
      }
      await api.sendMessage(chatId, lines.join('\n'), { format: 'html' });
      return true;
    }

    const resumeCmd = normalized.match(/^\/resume(?:\s+([\s\S]+))?$/i);
    if (resumeCmd) {
      const arg = (resumeCmd[1] || '').trim();
      const lower = arg.toLowerCase();
      const dirs = Array.isArray(auditDirs) && auditDirs.length
        ? auditDirs
        : [...new Set([audit?.filePath ? dirname(audit.filePath) : null, defaultAuditDir()].filter(Boolean))];
      const excludeFile = audit?.enabled ? audit.filePath : null;

      const fetchSessions = async ({ allWorkspaces = false } = {}) => {
        if (audit?.enabled && typeof audit.flush === 'function') await audit.flush();
        if (allWorkspaces) {
          const list = await listAuditSessions({ auditDirs: dirs, workspace: null, excludeFile, limit: 8 });
          return { list, allWorkspaces: true };
        }
        const wsList = await listAuditSessions({ auditDirs: dirs, workspace: session.workspace || null, excludeFile, limit: 8 });
        if (wsList.length) return { list: wsList, allWorkspaces: false };
        const anyList = await listAuditSessions({ auditDirs: dirs, workspace: null, excludeFile, limit: 8 });
        return { list: anyList, allWorkspaces: true };
      };

      if (!arg || lower === 'list' || lower === 'ls' || lower === 'all') {
        try {
          const { list, allWorkspaces } = await fetchSessions({ allWorkspaces: lower === 'all' });
          if (!list.length) {
            await api.sendMessage(chatId, 'No previous sessions found to resume.');
            return true;
          }
          lastListedSessions = list;
          const title = allWorkspaces ? 'Recent sessions (all workspaces)' : 'Recent sessions (this workspace)';
          const lines = [`<b>${escapeHtml(title)}</b>`, ''];
          for (const [i, item] of list.entries()) {
            const when = formatRelativeTime(item.updatedAt || item.startedAt);
            const turnLabel = `${item.turns} ${item.turns === 1 ? 'turn' : 'turns'}${item.hadSummary ? ' + summary' : ''}`;
            const meta = [
              `<code>${escapeHtml(item.shortId)}</code>`,
              escapeHtml(when),
              escapeHtml(turnLabel),
              ...(item.model ? [escapeHtml(item.model)] : []),
            ].join(' · ');
            const preview = item.lastPrompt || item.firstPrompt;
            lines.push(`<b>${i + 1}.</b> ${meta}${preview ? `\n   <i>${escapeHtml(truncateLabel(display(preview), 90))}</i>` : ''}`);
          }
          lines.push('', '<i>Send /resume &lt;number&gt;, /resume &lt;id&gt;, or /resume latest.</i>');
          await api.sendMessage(chatId, lines.join('\n'), { format: 'html' });
        } catch (error) {
          await api.sendMessage(chatId, `❌ Failed to list sessions: ${display(redact(error.message))}`);
        }
        return true;
      }

      if (turnQueue.snapshot().busy) {
        await api.sendMessage(chatId, 'Wait for the active task to finish (or /cancel it) before running /resume.');
        return true;
      }

      try {
        let resolvedTarget = arg;
        if (/^#?\d+$/.test(arg)) {
          const idx = Number(arg.replace(/^#/, ''));
          if (!lastListedSessions.length) {
            const { list } = await fetchSessions({ allWorkspaces: false });
            lastListedSessions = list;
          }
          if (idx < 1 || idx > lastListedSessions.length) {
            await api.sendMessage(chatId, `Session #${idx} not found (available: 1-${lastListedSessions.length || 0}). Send /resume to list sessions.`);
            return true;
          }
          resolvedTarget = lastListedSessions[idx - 1].filePath;
        }

        const loaded = await loadAuditSessionContext(resolvedTarget, {
          auditDirs: dirs,
          workspace: session.workspace || null,
          excludeFile,
        });
        if (typeof session.resumeSession === 'function') {
          session.resumeSession(loaded);
        } else if (typeof session.restoreContext === 'function') {
          session.restoreContext(loaded.context);
        }
        reviewer?.reset?.();
        if (loaded.reviewerThreadId) {
          reviewer?.setThreadId?.(loaded.reviewerThreadId);
        }
        const ctx = session.getContext();
        onPhase?.(null, ctx, session.getUsage?.());
        const shortId = String(loaded.sessionId || '').slice(0, 8) || 'session';
        const turnLabel = `${loaded.turnsRestored} ${loaded.turnsRestored === 1 ? 'turn' : 'turns'}${loaded.hadSummary ? ' + summary' : ''}`;
        const summaryMsg = `✓ Resumed session ${shortId} · ${turnLabel} · ~${ctx.tokens.toLocaleString('en-US')} tokens`;
        log(`[telegram] ${summaryMsg}`);
        await api.sendMessage(chatId, formatResumeDetailsHtml(loaded, shortId, ctx), { format: 'html' });
      } catch (error) {
        await api.sendMessage(chatId, `❌ Resume failed: ${display(redact(error.message))}`);
      }
      return true;
    }

    const compactCmd = normalized.match(/^\/compact(?:\s+([\s\S]+))?$/i);
    if (compactCmd) {
      if (turnQueue.snapshot().busy) {
        await api.sendMessage(chatId, 'Wait for the active task to finish (or /cancel it) before running /compact.');
        return true;
      }
      const focus = (compactCmd[1] || '').trim();
      await api.sendChatAction(chatId, 'typing');
      try {
        const res = await session.compactNow({ focus });
        if (res.compacted) {
          const savedPct = res.before > 0 ? Math.max(0, Math.round((1 - res.after / res.before) * 100)) : 0;
          const msg = `✓ Context compacted · ${res.before.toLocaleString('en-US')} → ${res.after.toLocaleString('en-US')} tokens (-${savedPct}%)`;
          log(`[telegram] ${msg}`);
          onPhase?.(null, session.getContext(), session.getUsage?.());
          await api.sendMessage(chatId, msg);
        } else if (res.reason === 'empty') {
          await api.sendMessage(chatId, 'Conversation is empty — nothing to compact.');
        } else if (res.reason === 'already_compact') {
          await api.sendMessage(chatId, `Conversation is already compacted (${res.before.toLocaleString('en-US')} tokens).`);
        } else {
          await api.sendMessage(chatId, `Summary was not smaller than current history (${res.before.toLocaleString('en-US')} → ${res.after.toLocaleString('en-US')} tokens); kept original history.`);
        }
      } catch (error) {
        await api.sendMessage(chatId, `❌ Compaction failed: ${display(redact(error.message))}`);
      }
      return true;
    }

    const steerCmd = normalized.match(/^\/steer(?:\s+([\s\S]+))?$/i);
    if (steerCmd) {
      const note = (steerCmd[1] || '').trim();
      if (!note) {
        await api.sendMessage(chatId, 'Use /steer <guidance> while a task is running to inject live instructions before the next round.');
        return true;
      }
      if (!turnQueue.snapshot().busy || typeof session.steer !== 'function') {
        await api.sendMessage(chatId, 'No active task to steer right now. Send your message normally to start a new task.');
        return true;
      }
      session.steer(note);
      await api.sendMessage(chatId, `🧭 Steering: ${escapeHtml(truncateLabel(display(note), 100))}`, {
        format: 'html',
        disable_notification: true,
      });
      return true;
    }

    if (/^\/undo$/i.test(normalized)) {
      if (turnQueue.snapshot().busy) {
        await api.sendMessage(chatId, 'Wait for the active task to finish (or /cancel it) before running /undo.');
        return true;
      }
      if (typeof session.undoLastTurn !== 'function') {
        await api.sendMessage(chatId, 'Undo is unavailable in this session.');
        return true;
      }
      const res = await session.undoLastTurn();
      if (!res.undone) {
        await api.sendMessage(chatId, 'Nothing to undo — no file edits from this session are on the undo stack.');
        return true;
      }
      const list = res.files.map(f => `• ${f.action} <code>${escapeHtml(display(f.path))}</code>`).join('\n');
      await api.sendMessage(chatId, `↩️ Reverted turn #${res.turnId}:\n${list}`, { format: 'html' });
      return true;
    }

    const bgCmd = normalized.match(/^\/bg(?:\s+(\S+)(?:\s+(\S+))?)?$/i);
    if (bgCmd) {
      if (typeof session.getBackgroundJobs !== 'function') {
        await api.sendMessage(chatId, 'Background process tracking is unavailable in this session.');
        return true;
      }
      const sub = (bgCmd[1] || 'list').toLowerCase();
      const arg = bgCmd[2] || '';
      if (sub === 'list' || sub === 'ls') {
        const jobs = session.getBackgroundJobs();
        if (!jobs.length) {
          await api.sendMessage(chatId, 'No background processes tracked in this session.');
          return true;
        }
        const now = Date.now();
        const running = jobs.filter(j => j.status === 'running');
        const finished = jobs.filter(j => j.status !== 'running');
        const shownFinished = finished.slice(0, 5);
        const hiddenFinished = finished.length - shownFinished.length;
        const plainStyle = terminal(null);
        const formatRow = j => {
          const clock = formatElapsedClock(((j.status === 'running' ? now : (j.endedAt || now)) - j.startedAt));
          const dot = j.status === 'running' ? '🟢' : j.status === 'exited' ? '✅' : j.status === 'failed' ? '🔴' : '⏹';
          const summary = summarizeBackgroundCommand(j.command);
          const base = `${dot} <b>${escapeHtml(j.id)}</b> [${clock}] (${escapeHtml(j.status)}) · <code>${escapeHtml(truncateLabel(display(summary), 64))}</code>`;
          if (j.training?.active) {
            const spark = formatTrainingSparklineLine(j.training, { width: 72, style: plainStyle }).trim();
            if (spark) return `${base}\n   <code>${escapeHtml(spark)}</code>`;
          }
          return base;
        };
        const sections = [];
        if (running.length) {
          sections.push(`<b>Running (${running.length})</b>\n${running.map(formatRow).join('\n')}`);
        }
        if (shownFinished.length) {
          const finHeader = running.length ? `<b>Recent finished</b>` : `<b>Background processes</b>`;
          const finLines = shownFinished.map(formatRow);
          if (hiddenFinished > 0) {
            finLines.push(`<i>… +${hiddenFinished} older finished · /bg clear</i>`);
          }
          sections.push(`${finHeader}\n${finLines.join('\n')}`);
        }
        await api.sendMessage(chatId, sections.join('\n\n'), { format: 'html' });
        return true;
      }
      if (sub === 'logs' || sub === 'log') {
        if (!arg) {
          await api.sendMessage(chatId, 'Use /bg logs <jobId|pid>.');
          return true;
        }
        try {
          const info = session.getBackgroundJobLogs(arg, { tailLines: 30 });
          const body = escapeHtml(truncateLabel(display(redact(info.output)), 3200));
          await api.sendMessage(chatId, `<b>${escapeHtml(info.id)}</b> (${escapeHtml(info.status)})\n<pre>${body}</pre>`, { format: 'html' });
        } catch (err) {
          await api.sendMessage(chatId, `❌ ${display(err.message)}`);
        }
        return true;
      }
      if (sub === 'stop' || sub === 'kill') {
        if (!arg) {
          await api.sendMessage(chatId, 'Use /bg stop <jobId|pid>.');
          return true;
        }
        try {
          const stopped = session.stopBackgroundJob(arg);
          await api.sendMessage(chatId, `⏹ Stopped ${stopped.id} (pid ${stopped.pid ?? '?'}).`);
        } catch (err) {
          await api.sendMessage(chatId, `❌ ${display(err.message)}`);
        }
        return true;
      }
      if (sub === 'clear') {
        const cleared = session.clearFinishedBackgroundJobs();
        await api.sendMessage(chatId, cleared ? `Cleared ${cleared} finished background process(es).` : 'No finished background processes to clear.');
        return true;
      }
      await api.sendMessage(chatId, 'Use /bg [list|logs <id>|stop <id>|clear].');
      return true;
    }

    if (/^\/update(?:\s+check)?$/i.test(normalized)) {
      try {
        const checker = typeof session.checkForUpdate === 'function' ? session.checkForUpdate : checkForUpdate;
        const info = await checker();
        const header = info.status === 'update_available'
          ? '🆕 <b>Update available</b>'
          : info.status === 'ahead'
            ? '⚡ <b>Local version is ahead of upstream</b>'
            : '✅ <b>Up to date</b>';
        const src = escapeHtml(formatUpdateSource(info.source));
        const lines = [
          header,
          `Current: <code>v${escapeHtml(info.currentVersion)}</code>`,
          `Upstream: <code>v${escapeHtml(info.latestVersion)}</code> (${src})`,
        ];
        if (info.releaseUrl) lines.push(`Release: ${escapeHtml(info.releaseUrl)}`);
        await api.sendMessage(chatId, lines.join('\n'), { format: 'html' });
      } catch (err) {
        await api.sendMessage(chatId, `❌ Update check failed: ${display(redact(err.message))}`);
      }
      return true;
    }

    const effortCmd = normalized.match(/^\/effort(?:\s+(\S+))?$/i);
    if (effortCmd) {
      const arg = effortCmd[1]?.toLowerCase();
      if (!arg) {
        const current = session.getEffort();
        await api.sendMessage(chatId, `Effort level: ${current}. Use /effort [${effortLevels.join('|')}].`);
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
      if (!arg) {
        const enabled = session.getAutoApprove();
        await api.sendMessage(
          chatId,
          enabled
            ? 'Shell auto-approve: ON (runs automatically). Use /auto off to confirm.'
            : 'Shell auto-approve: OFF (asks via buttons). Use /auto on to auto-approve.',
        );
        return true;
      }
      if (arg !== 'on' && arg !== 'off') {
        await api.sendMessage(chatId, 'Use /auto, /auto on, or /auto off.');
        return true;
      }
      const next = session.setAutoApprove(arg === 'on');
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

    const reviewCmd = normalized.match(/^\/review(?:\s+([\s\S]+))?$/i);
    if (reviewCmd) {
      if (!reviewer) {
        await api.sendMessage(chatId, 'Code reviewer is not configured in this session.');
        return true;
      }
      const rest = (reviewCmd[1] || '').trim();
      const [subRaw, argRaw] = rest ? rest.split(/\s+/) : [];
      const sub = (subRaw || '').toLowerCase();
      const arg = (argRaw || '').toLowerCase();
      if (sub === 'status') {
        const rs = reviewer.status();
        const lines = [
          `<b>Reviewer:</b> ${rs.enabled ? `${escapeHtml(rs.backend)} (${escapeHtml(rs.mode)})` : 'off'}${rs.model ? ` · model: <code>${escapeHtml(rs.model)}</code>` : ''}`,
          `<b>Auto-handoff:</b> ${rs.autoApply ? `on (max ${rs.maxAutoRounds} rounds)` : 'off (manual /review apply)'}`,
          `<b>State:</b> ${rs.running ? 'reviewing…' : 'idle'} · ${rs.reviewCount} ${rs.reviewCount === 1 ? 'review' : 'reviews'} · ${rs.pendingTurns} unreviewed ${rs.pendingTurns === 1 ? 'turn' : 'turns'}`,
          ...(rs.threadId ? [`<b>Codex thread:</b> <code>${escapeHtml(rs.threadId)}</code>`] : []),
          ...(rs.lastReview ? [`<b>Last verdict:</b> ${escapeHtml(rs.lastReview.verdict.toUpperCase())}`] : []),
        ];
        await api.sendMessage(chatId, lines.join('\n'), { format: 'html' });
        return true;
      }
      if (sub === 'auto' || sub === 'auto-apply') {
        if (!arg) {
          const rs = reviewer.status();
          await api.sendMessage(chatId, `Reviewer auto-handoff is ${rs.autoApply ? `on (${rs.autoApplyLevel || 'issues'}, max ${rs.maxAutoRounds} rounds)` : 'off'}. Use /review auto on|off|issues|all.`);
          return true;
        }
        try {
          const next = reviewer.setAutoApply(arg);
          await api.sendMessage(chatId, next.autoApply
            ? `✓ Reviewer auto-handoff enabled (${next.autoApplyLevel || 'issues'}, max ${next.maxAutoRounds} rounds).`
            : '✓ Reviewer auto-handoff disabled (use /review apply manually).');
        } catch (error) {
          await api.sendMessage(chatId, error.message);
        }
        return true;
      }
      if (sub === 'rounds' || sub === 'max-rounds') {
        if (!argRaw) {
          const rs = reviewer.status();
          await api.sendMessage(chatId, `Max auto-review rounds: ${rs.maxAutoRounds}. Use /review rounds <1-10>.`);
          return true;
        }
        try {
          const next = reviewer.setMaxAutoRounds(argRaw);
          await api.sendMessage(chatId, `✓ Max auto-review rounds set to ${next.maxAutoRounds}.`);
        } catch (error) {
          await api.sendMessage(chatId, error.message);
        }
        return true;
      }
      if (sub === 'on' || sub === 'off' || sub === 'codex' || sub === 'api' || sub === 'changes' || sub === 'always' || sub === 'manual') {
        const next = reviewer.setMode(sub);
        await api.sendMessage(chatId, next.enabled
          ? `✓ Reviewer (${next.backend}) enabled (mode: ${next.mode} · ${next.autoApply ? `auto-apply ${next.autoApplyLevel || 'issues'} ≤${next.maxAutoRounds}` : 'manual apply'}).`
          : '✓ Reviewer disabled (you can still run /review manually anytime).');
        return true;
      }
      if (sub === 'reset') {
        reviewer.reset();
        await api.sendMessage(chatId, '✓ Reviewer thread reset.');
        return true;
      }
      if (sub === 'apply') {
        const prompt = reviewer.buildApplyPrompt();
        if (!prompt) {
          await api.sendMessage(chatId, 'No reviewer feedback available to apply yet. Run /review first.');
          return true;
        }
        turnQueue.enqueue({
          chatId,
          label: 'Apply Codex reviewer feedback',
          parts: [{ text: prompt }],
          inputSource: 'telegram',
        });
        await api.sendMessage(chatId, '🔧 Sent Codex reviewer feedback to Neon.');
        return true;
      }
      await api.sendMessage(chatId, rest
        ? `🔎 Asking Codex reviewer (${truncateLabel(display(rest), 80)})…`
        : '🔎 Asking Codex reviewer to examine recent work…');
      reviewer.reviewNow({ focus: rest, chatId }).catch(error => {
        if (!isCancelled(error)) {
          api.sendMessage(chatId, `❌ Review failed: ${display(redact(error.message))}`).catch(() => {});
        }
      });
      return true;
    }

    const planCmd = normalized.match(/^\/plan(?:\s+([\s\S]+))?$/i);
    if (planCmd) {
      const { action, arg } = parsePlanCommand(planCmd[1] || '');
      if (action === 'status') {
        const plan = await readPlanFile(session.workspace);
        await api.sendMessage(chatId, formatPlanHtml(plan, planRunner.snapshot()), { format: 'html' });
        return true;
      }
      if (action === 'auto') {
        if (!arg) {
          const cur = session.getAutoPlan?.() ?? 'on';
          await api.sendMessage(
            chatId,
            `Auto-plan: <b>${escapeHtml(cur)}</b>.\nUse <code>/plan auto [${autoPlanModes.join('|')}]</code> (on = auto-run, ask = confirm first, off = disable).`,
            { format: 'html' },
          );
          return true;
        }
        const parsed = normalizeAutoPlanMode(arg, null);
        if (!parsed) {
          await api.sendMessage(chatId, `Invalid auto-plan mode. Use /plan auto [${autoPlanModes.join('|')}].`);
          return true;
        }
        session.setAutoPlan?.(parsed);
        await api.sendMessage(chatId, `✓ Auto-plan set to ${parsed}.`);
        return true;
      }
      if (action === 'pause') {
        const wasRunning = planRunner.pause();
        await api.sendMessage(chatId, wasRunning
          ? '⏸ Plan paused (will stop after any active turn). Send /plan run to resume.'
          : 'No plan is currently running.');
        return true;
      }
      if (action === 'clear') {
        planRunner.pause();
        const removed = await clearPlanFile(session.workspace);
        await planRunner.refresh();
        await api.sendMessage(chatId, removed
          ? `✓ Cleared ${defaultPlanRelPath}.`
          : `No plan file found at ${defaultPlanRelPath}.`);
        return true;
      }
      if (action === 'run') {
        const res = await planRunner.start({ chatId });
        if (!res.ok) {
          const msg = res.reason === 'already_running'
            ? `Plan is already running (${res.snapshot.done}/${res.snapshot.total} · ${res.snapshot.percent}%).`
            : res.reason === 'missing'
              ? `No plan found at ${defaultPlanRelPath}. Use /plan <goal> to draft one first.`
              : res.reason === 'empty'
                ? `Plan at ${defaultPlanRelPath} has no checkbox milestones (- [ ] ...).`
                : `Plan "${res.snapshot.title}" is already 100% complete!`;
          await api.sendMessage(chatId, msg);
          return true;
        }
        await api.sendMessage(
          chatId,
          `🚀 <b>Starting plan:</b> ${escapeHtml(res.snapshot.title)}\n<code>${escapeHtml(planBar(res.snapshot, 40))}</code> (${res.snapshot.done}/${res.snapshot.total})`,
          { format: 'html', disable_notification: true },
        );
        return true;
      }
      if (action === 'edit') {
        if (!arg) {
          await api.sendMessage(chatId, 'Usage: /plan edit <requested changes>');
          return true;
        }
        const existing = await readPlanFile(session.workspace);
        if (!existing) {
          await api.sendMessage(chatId, `No plan found at ${defaultPlanRelPath}. Use /plan <goal> to create one.`);
          return true;
        }
        turnQueue.enqueue({
          chatId,
          label: `Edit plan: ${truncateLabel(arg, 60)}`,
          parts: [{ text: buildPlanEditPrompt({ note: arg }) }],
          inputSource: 'telegram',
        });
        return true;
      }
      // action === 'draft'
      const existing = await readPlanFile(session.workspace);
      turnQueue.enqueue({
        chatId,
        label: arg ? `Draft plan: ${truncateLabel(arg, 60)}` : 'Draft action plan',
        parts: [{ text: buildPlanDraftPrompt({ goal: arg, existingPlan: existing }) }],
        inputSource: 'telegram',
      });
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
        const validFormats = new Set(['trajectories', 'shell', 'edit-steps', 'preference']);
        const requested = (argsList[0] || '').toLowerCase();
        const format = validFormats.has(requested) ? requested : 'trajectories';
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
      await api.sendMessage(chatId, 'Use /audit [status|on|off|tag <label> [note]|note <text>|export [trajectories|shell|edit-steps|preference]].');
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
      const statusTitle = code === 'y'
        ? `✅ Approved (${pending.step})`
        : code === 'a'
          ? `⚡ Approved & auto-approve enabled (${pending.step})`
          : `❌ Declined (${pending.step})`;
      const statusHtml = pending.kind === 'file'
        ? `<b>${escapeHtml(statusTitle)}</b>\n${pending.summaryHtml}`
        : `<b>${escapeHtml(statusTitle)}</b>\n<pre><code class="language-sh">${escapeHtml(pending.commandPreview)}</code></pre>`;
      const toast = pending.kind === 'file'
        ? (code === 'n' ? 'Edit declined' : 'Edit approved')
        : (code === 'n' ? 'Command declined' : 'Command approved');
      await api.answerCallbackQuery(queryId, toast);
      if (pending.messageId) {
        await api.editMessageText(pending.chatId, pending.messageId, statusHtml, { parse_mode: 'HTML' }).catch(() => {});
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
          `❓ ${markdownToTelegramHtml(truncateLabel(pending.question, 3200))}\n\n<b>✓ ${escapeHtml(chosen)}</b>`,
          { parse_mode: 'HTML' },
        ).catch(() => {});
      }
      pending.resolve(chosen, { source: 'button', selectedOption: chosen });
      return;
    }

    const cancelMatch = data.match(/^cancel:(\d+)$/);
    if (cancelMatch) {
      const taskId = Number(cancelMatch[1]);
      const active = turnQueue.snapshot().active;
      if (!active || active.id !== taskId) {
        await api.answerCallbackQuery(queryId, 'Task is no longer running.');
        return;
      }
      turnQueue.cancelActive({ clearQueue: false });
      await api.answerCallbackQuery(queryId, `Cancelling task #${taskId}…`);
      return;
    }

    const effortSetMatch = data.match(/^set:effort:([a-z]+)$/);
    if (effortSetMatch) {
      const level = effortSetMatch[1];
      if (!effortLevels.includes(level)) {
        await api.answerCallbackQuery(queryId, 'Invalid effort level.');
        return;
      }
      session.setEffort(level);
      await api.answerCallbackQuery(queryId, `Effort set to ${level}`);
      const chatId = query.message?.chat?.id;
      const messageId = query.message?.message_id;
      if (chatId && messageId) {
        await api.editMessageText(chatId, messageId, `Effort level: ${level}`).catch(() => {});
      }
      return;
    }

    const autoSetMatch = data.match(/^set:auto:(on|off)$/);
    if (autoSetMatch) {
      const next = session.setAutoApprove(autoSetMatch[1] === 'on');
      await api.answerCallbackQuery(queryId, next ? 'Auto-approve enabled' : 'Shell confirmation enabled');
      const chatId = query.message?.chat?.id;
      const messageId = query.message?.message_id;
      if (chatId && messageId) {
        await api.editMessageText(
          chatId,
          messageId,
          next ? 'Shell auto-approve: ON (runs automatically)' : 'Shell auto-approve: OFF (asks via buttons)',
        ).catch(() => {});
      }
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

    const revApplyMatch = data.match(/^rev:apply:(\d+)$/);
    if (revApplyMatch) {
      const prompt = reviewer?.buildApplyPrompt();
      if (!prompt) {
        await api.answerCallbackQuery(queryId, 'No reviewer feedback available.');
        return;
      }
      const chatId = query.message?.chat?.id;
      const messageId = query.message?.message_id;
      if (chatId) {
        turnQueue.enqueue({
          chatId,
          label: 'Apply Codex reviewer feedback',
          parts: [{ text: prompt }],
          inputSource: 'telegram',
        });
      }
      await api.answerCallbackQuery(queryId, 'Sent reviewer feedback to Neon');
      if (chatId && messageId) {
        await api.editMessageReplyMarkup(chatId, messageId, {
          inline_keyboard: [[{ text: '✓ Sent to Neon', callback_data: 'noop' }]],
        }).catch(() => {});
      }
      return;
    }

    const resumePickMatch = data.match(/^res:([a-zA-Z0-9_-]+):(cancel|\d+)$/);
    if (resumePickMatch) {
      const [, reqId, action] = resumePickMatch;
      const entry = pendingResumes.get(reqId);
      const chatId = query.message?.chat?.id;
      const messageId = query.message?.message_id;
      if (!entry) {
        await api.answerCallbackQuery(queryId, 'Session list expired. Send /resume again.');
        return;
      }
      if (action === 'cancel') {
        pendingResumes.delete(reqId);
        await api.answerCallbackQuery(queryId, 'Resume cancelled');
        if (chatId && messageId) {
          await api.editMessageText(chatId, messageId, 'Resume cancelled.').catch(() => {});
        }
        return;
      }
      if (turnQueue.snapshot().busy) {
        await api.answerCallbackQuery(queryId, 'Wait for the active task to finish first.');
        return;
      }
      const chosen = entry.sessions[Number(action)];
      if (!chosen) {
        await api.answerCallbackQuery(queryId, 'Invalid session selection.');
        return;
      }
      try {
        const dirs = Array.isArray(auditDirs) && auditDirs.length
          ? auditDirs
          : [...new Set([audit?.filePath ? dirname(audit.filePath) : null, defaultAuditDir()].filter(Boolean))];
        const loaded = await loadAuditSessionContext(chosen.filePath, {
          auditDirs: dirs,
          workspace: session.workspace || null,
          excludeFile: audit?.enabled ? audit.filePath : null,
        });
        if (typeof session.resumeSession === 'function') {
          session.resumeSession(loaded);
        } else if (typeof session.restoreContext === 'function') {
          session.restoreContext(loaded.context);
        }
        reviewer?.reset?.();
        if (loaded.reviewerThreadId) {
          reviewer?.setThreadId?.(loaded.reviewerThreadId);
        }
        pendingResumes.delete(reqId);
        const ctx = session.getContext();
        onPhase?.(null, ctx, session.getUsage?.());
        const shortId = String(loaded.sessionId || '').slice(0, 8) || chosen.shortId;
        const turnLabel = `${loaded.turnsRestored} ${loaded.turnsRestored === 1 ? 'turn' : 'turns'}${loaded.hadSummary ? ' + summary' : ''}`;
        log(`[telegram] ✓ Resumed session ${shortId} · ${turnLabel} · ~${ctx.tokens.toLocaleString('en-US')} tokens`);
        await api.answerCallbackQuery(queryId, `Resumed ${shortId}`);
        if (chatId && messageId) {
          await api.editMessageText(chatId, messageId, formatResumeDetailsHtml(loaded, shortId, ctx), { parse_mode: 'HTML' }).catch(() => {});
        }
      } catch (error) {
        await api.answerCallbackQuery(queryId, `Resume failed: ${truncateLabel(display(redact(error.message)), 160)}`);
      }
      return;
    }

    if (data === 'noop') {
      await api.answerCallbackQuery(queryId);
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
    lastChatId = chatId;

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
        reviewer?.notifyUserActivity?.();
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

    if (Array.isArray(message.photo) && message.photo.length) {
      const photo = message.photo.at(-1);
      if (photo?.file_id) {
        if (typeof photo.file_size === 'number' && photo.file_size > maxAttachmentBytes) {
          await api.sendMessage(chatId, `Photo is too large (max ${Math.round(maxAttachmentBytes / (1024 * 1024))} MiB).`);
          return;
        }
        try {
          await api.sendChatAction(chatId, 'typing');
          const fileInfo = await api.getFile(photo.file_id);
          if (!fileInfo?.file_path) throw Error('Telegram did not return a file path for this photo.');
          const imgBuf = await api.downloadFile(fileInfo.file_path, { maxBytes: maxAttachmentBytes });
          const mimeType = inferMimeFromPath(fileInfo.file_path, 'image/jpeg');
          const caption = (message.caption || '').trim();
          const parts = [
            { text: caption || 'Inspect this image and help me with it.' },
            { inlineData: { mimeType, data: imgBuf.toString('base64') } },
          ];
          reviewer?.notifyUserActivity?.();
          turnQueue.enqueue({
            chatId,
            label: caption || 'Telegram photo',
            parts,
            inputSource: 'telegram_photo',
          });
        } catch (error) {
          const msg = display(redact(error.message));
          log(`[telegram] Photo download error: ${msg}`);
          await api.sendMessage(chatId, `❌ Could not process photo: ${msg}`);
        }
        return;
      }
    }

    if (message.document?.file_id) {
      const doc = message.document;
      const fileName = display(doc.file_name || 'attachment');
      if (typeof doc.file_size === 'number' && doc.file_size > maxAttachmentBytes) {
        await api.sendMessage(chatId, `File "${fileName}" is too large (max ${Math.round(maxAttachmentBytes / (1024 * 1024))} MiB).`);
        return;
      }
      try {
        await api.sendChatAction(chatId, 'typing');
        const fileInfo = await api.getFile(doc.file_id);
        if (!fileInfo?.file_path) throw Error('Telegram did not return a file path for this document.');
        const docBuf = await api.downloadFile(fileInfo.file_path, { maxBytes: maxAttachmentBytes });
        const mimeType = doc.mime_type || inferMimeFromPath(doc.file_name || fileInfo.file_path);
        const caption = (message.caption || '').trim();
        let parts;
        if (isInlineMultimodalMime(mimeType)) {
          parts = [
            { text: caption || `Inspect the attached file "${fileName}" and help me with it.` },
            { inlineData: { mimeType, data: docBuf.toString('base64') } },
          ];
        } else {
          if (docBuf.length > maxTextDocumentBytes || docBuf.includes(0)) {
            await api.sendMessage(chatId, `Unsupported file "${fileName}" (${mimeType}). Supported: images, PDFs, audio, and UTF-8 text/code files up to 256 KiB.`);
            return;
          }
          let decoded;
          try {
            decoded = new TextDecoder('utf-8', { fatal: true }).decode(docBuf);
          } catch {
            await api.sendMessage(chatId, `Unsupported binary file "${fileName}". Supported: images, PDFs, audio, and UTF-8 text/code files up to 256 KiB.`);
            return;
          }
          const prompt = [
            caption || `Inspect the attached file "${fileName}" and help me with it.`,
            `--- Begin attached file: ${fileName} ---`,
            decoded,
            `--- End attached file: ${fileName} ---`,
          ].join('\n\n');
          parts = [{ text: prompt }];
        }
        reviewer?.notifyUserActivity?.();
        turnQueue.enqueue({
          chatId,
          label: caption ? `${caption} (${fileName})` : `File: ${fileName}`,
          parts,
          inputSource: 'telegram_document',
        });
      } catch (error) {
        const msg = display(redact(error.message));
        log(`[telegram] Document download error: ${msg}`);
        await api.sendMessage(chatId, `❌ Could not process file "${fileName}": ${msg}`);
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
          `❓ ${markdownToTelegramHtml(truncateLabel(pendingQuestion.question, 3200))}\n\n💬 ${escapeHtml(truncateLabel(text, 300))}`,
          { parse_mode: 'HTML' },
        ).catch(() => {});
      }
      pendingQuestion.resolve(text, { source: 'text', selectedOption: null });
      return;
    }
    reviewer?.notifyUserActivity?.();
    if (turnQueue.snapshot().busy && typeof session.steer === 'function') {
      session.steer(text);
      await api.sendMessage(
        chatId,
        `🧭 Steering: ${escapeHtml(truncateLabel(display(text), 100))}`,
        { format: 'html', disable_notification: true },
      );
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
    pendingResumes.clear();
    if (!externalQueue) {
      turnQueue.cancelActive({ clearQueue: true });
      await turnQueue.waitForIdle();
      session.bgCompactor.cancel();
      reviewer?.cancel();
    }
  }

  function isIdle() {
    const q = turnQueue.snapshot();
    return !q.busy && q.pendingCount === 0;
  }

  function enqueueAutoApply({ chatId, label, prompt }) {
    if (!chatId || !prompt || !isIdle()) return false;
    turnQueue.enqueue({
      chatId,
      label: label || 'Address Codex review',
      parts: [{ text: prompt }],
      inputSource: 'reviewer',
    });
    return true;
  }

  function notifyBackgroundExit(info) {
    if (!info || !lastChatId || info.status === 'stopped') return;
    const elapsed = formatElapsedClock(info.durationMs || 0);
    const failed = info.status === 'failed';
    const icon = failed ? '🔴' : '✅';
    const statusText = failed
      ? (info.exitCode != null ? `failed (exit ${info.exitCode})` : 'failed')
      : (info.exitCode != null ? `finished (exit ${info.exitCode})` : 'finished');
    const summary = summarizeBackgroundCommand(info.command || '');
    const html = `${icon} <b>${escapeHtml(info.jobId || 'bg')}</b> ${escapeHtml(statusText)} [${elapsed}]\n<code>${escapeHtml(truncateLabel(display(summary), 100))}</code>`;
    api.sendMessage(lastChatId, html, { format: 'html' }).catch(() => {});
  }

  return {
    handleUpdate,
    runTask,
    sendReviewResult,
    sendPlanNotification,
    notifyBackgroundExit,
    planRunner,
    isIdle,
    enqueueAutoApply,
    onTaskQueued,
    onTaskCancelled,
    onTaskError,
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
  me: initialMe = null,
  quietBanner = false,
} = {}) {
  const me = initialMe || await api.getMe(signal);
  const botTag = me?.username ? `@${me.username}` : (me?.first_name || 'bot');
  if (!quietBanner) {
    log(`◆ Neon Relay (Telegram)  ${botTag}`);
  }
  if (typeof api.setMyCommands === 'function') {
    await api.setMyCommands(telegramBotCommands, signal).catch(err => {
      log(`[telegram] Command menu registration skipped: ${display(redact(err.message))}`);
    });
  }
  if (!quietBanner) {
    if (workspace) log(`  workspace · ${display(workspace)}`);
    if (auditPath) log(`  audit · ${display(auditPath)}`);
    if (allowedUsers.size === 0) {
      log('  ⚠ Setup mode: TELEGRAM_ALLOWED_USERS is empty. Message your bot to get your user ID; commands are blocked until allowlisted.');
    } else {
      log(`  allowed users · ${[...allowedUsers].join(', ')}`);
    }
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
