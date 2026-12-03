import { Chalk, supportsColor, supportsColorStderr } from 'chalk';
import { performance } from 'node:perf_hooks';
import { homedir } from 'node:os';
import { sep } from 'node:path';
import { Writable } from 'node:stream';
import { stripVTControlCharacters } from 'node:util';
import { formatUsageStats } from './agent.mjs';
import { contextBar } from './context.mjs';

export function detectColorLevel(output) {
  if (!output?.isTTY || process.env.TERM === 'dumb' || process.env.NO_COLOR) return 0;
  if (output === process.stdout) return supportsColor ? supportsColor.level : 0;
  if (output === process.stderr) return supportsColorStderr ? supportsColorStderr.level : 0;
  if (typeof output.getColorDepth === 'function') {
    const depth = output.getColorDepth();
    if (depth >= 24) return 3;
    if (depth >= 8) return 2;
    if (depth >= 4) return 1;
    return 0;
  }
  const colorterm = (process.env.COLORTERM || '').toLowerCase();
  if (colorterm === 'truecolor' || colorterm === '24bit') return 3;
  if (/256color/i.test(process.env.TERM || '')) return 2;
  return 1;
}

export function terminal(output) {
  const c = new Chalk({ level: detectColorLevel(output) });
  return {
    strong: text => c.bold(text),
    accent: text => c.bold.hex('#38BDF8')(text),
    muted: text => c.dim(text),
    attention: text => c.bold.hex('#F59E0B')(text),
    success: text => c.hex('#22C55E')(text),
    error: text => c.bold.hex('#EF4444')(text),
  };
}

export const ui = terminal(process.stderr);

export function statusLine(context, { phase = '', model = '', effort = '', usage = null, contextLimit = undefined, width = 80 } = {}) {
  if (width <= 0) return '';
  const info = [model, effort ? 'effort: ' + effort : ''].filter(Boolean);
  const usageFull = formatUsageStats(usage);
  const usageCompact = formatUsageStats(usage, { compact: true });
  const full = contextBar(context, width, contextLimit);
  const compact = contextBar(context, 40, contextLimit);
  const minimal = contextBar(context, 0, contextLimit);
  const candidates = [];
  const join = (parts, separator) => parts.filter(Boolean).join(separator);

  if (usageFull) {
    const labeled = 'ctx ' + minimal;
    if (info.length || phase) {
      candidates.push(join([...info, full, usageFull, phase], '  ·  '));
      candidates.push(join([...info, full, usageFull, phase], ' · '));
      candidates.push(join([...info, compact, usageFull, phase], ' · '));
      candidates.push(join([...info, labeled, usageFull, phase], ' · '));
      if (usageCompact && usageCompact !== usageFull) {
        candidates.push(join([...info, compact, usageCompact, phase], ' · '));
        candidates.push(join([...info, labeled, usageCompact, phase], ' · '));
      }
      candidates.push(join([model, labeled, usageFull, phase], ' · '));
      candidates.push(join([labeled, usageFull, phase], ' · '));
      candidates.push(join([minimal, usageFull, phase], ' · '));
    }
    if (info.length && phase) {
      candidates.push(join([...info, labeled, usageCompact || usageFull], ' · '));
      candidates.push(join([...info, minimal, usageCompact || usageFull], ' · '));
    }
    candidates.push(join([compact, usageFull], ' · '));
    candidates.push(join([labeled, usageCompact || usageFull], ' · '));
    candidates.push(join([minimal, usageCompact || usageFull], ' · '));
  }

  if (info.length || phase) {
    candidates.push(join([...info, full, phase], '  ·  '));
    candidates.push(join([...info, full, phase], ' · '));
    candidates.push(join([...info, compact, phase], ' · '));
    candidates.push(join([...info, minimal, phase], ' · '));
  }
  if (info.length && phase) {
    candidates.push(join([...info, compact], ' · '));
    candidates.push(join([...info, minimal], ' · '));
  }
  if (model && effort) {
    candidates.push(join([model, minimal], ' · '));
  }
  candidates.push(full, compact, minimal);
  const chosen = candidates.find(line => line.length <= width) ?? minimal;
  return chosen.slice(0, width);
}

export function createStatusBar(output, initialContext, options = {}) {
  if (!output.isTTY || process.env.TERM === 'dumb') return null;
  const { handleSigint = true, onClose, onSuspend, onResume } = options;
  const style = terminal(output);
  let context = initialContext;
  let phase = 'Ready';
  let model = options.model || '';
  let effort = options.effort || '';
  let usage = options.usage || null;
  let contextLimit = options.contextLimit;
  let rows = 0;
  let rendered;
  let closed = false;

  function draw(force = false) {
    if (!rows) return;
    const width = Math.max(0, output.columns - 1);
    const line = statusLine(context, { phase, model, effort, usage, contextLimit, width });
    if (force || line !== rendered) {
      output.write(`\x1b7\x1b[${rows};1H\x1b[2K` + style.muted(line) + '\x1b8');
      rendered = line;
    }
  }

  // Readline erases to the end of the screen when it redraws an edited line.
  // Erasure ignores scrolling margins, so repaint the footer on that same write.
  const editorOutput = new Writable({
    decodeStrings: false,
    write(chunk, encoding, done) {
      output.write(chunk);
      if (chunk.includes('\x1b[0J')) draw(true);
      done();
    },
  });
  Object.defineProperty(editorOutput, 'columns', { get: () => output.columns });

  function release() {
    if (!rows) return;
    const erase = rows <= output.rows ? `\x1b[${rows};1H\x1b[2K` : '';
    output.write('\x1b7\x1b[r' + erase + '\x1b8');
    rows = 0;
    rendered = undefined;
  }
  function layout() {
    release();
    if (output.rows >= 3 && output.columns >= 2) {
      rows = output.rows;
      // IND followed by cursor-up makes room if the cursor is on the last row,
      // and preserves its column even in the middle of a multiline prompt.
      output.write(`\x1bD\x1b[A\x1b7\x1b[1;${rows - 1}r\x1b8`);
      draw(true);
    }
    editorOutput.emit('resize');
  }

  const signals = handleSigint ? ['SIGHUP', 'SIGINT', 'SIGTERM'] : ['SIGHUP', 'SIGTERM'];
  function suspend() {
    onSuspend?.();
    release();
    process.once('SIGCONT', resume);
    process.kill(process.pid, 'SIGTSTP');
  }
  function resume() {
    process.once('SIGTSTP', suspend);
    layout();
    onResume?.();
  }
  function close() {
    if (closed) return;
    closed = true;
    output.off('resize', layout);
    process.off('exit', close);
    process.off('SIGTSTP', suspend);
    process.off('SIGCONT', resume);
    for (const signal of signals) process.off(signal, onSignal);
    release();
    onClose?.();
  }
  function onSignal(signal) {
    close();
    process.kill(process.pid, signal);
  }
  output.on('resize', layout);
  process.once('exit', close);
  if (process.platform !== 'win32') process.once('SIGTSTP', suspend);
  for (const signal of signals) process.once(signal, onSignal);
  layout();
  return {
    editorOutput, close,
    repaint() { draw(true); },
    get pinned() { return rows > 0; },
    update(nextContext, nextPhase = phase, nextMeta = {}) {
      context = nextContext;
      phase = nextPhase;
      if (nextMeta.model !== undefined) model = nextMeta.model;
      if (nextMeta.effort !== undefined) effort = nextMeta.effort;
      if (nextMeta.usage !== undefined) usage = nextMeta.usage;
      if (nextMeta.contextLimit !== undefined) contextLimit = nextMeta.contextLimit;
      draw();
    },
  };
}

function displayWidth(text) {
  const plain = stripVTControlCharacters(text);
  let width = 0;
  for (const ch of plain) {
    const cp = ch.codePointAt(0);
    if (cp === 0x09) {
      width += 8 - (width % 8);
      continue;
    }
    if (cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f)) continue;
    if (
      cp >= 0x1100 && (
        cp <= 0x115f || cp === 0x2329 || cp === 0x232a ||
        (cp >= 0x2e80 && cp <= 0x3247 && cp !== 0x303f) ||
        (cp >= 0x3250 && cp <= 0x4dbf) ||
        (cp >= 0x4e00 && cp <= 0xa4c6) ||
        (cp >= 0xa960 && cp <= 0xa97c) ||
        (cp >= 0xac00 && cp <= 0xd7a3) ||
        (cp >= 0xf900 && cp <= 0xfaff) ||
        (cp >= 0xfe10 && cp <= 0xfe19) ||
        (cp >= 0xfe30 && cp <= 0xfe6b) ||
        (cp >= 0xff01 && cp <= 0xff60) ||
        (cp >= 0xffe0 && cp <= 0xffe6) ||
        (cp >= 0x1f300 && cp <= 0x1faff) ||
        (cp >= 0x20000 && cp <= 0x3fffd)
      )
    ) width += 2;
    else width += 1;
  }
  return width;
}

function visualRows(text, columns) {
  if (!text) return 0;
  const cols = Math.max(1, columns || 80);
  return Math.max(1, Math.ceil(displayWidth(text) / cols));
}

export function createLiveTerminal({ stdout = process.stdout, stderr = process.stderr, footer = null, rl = null } = {}) {
  const canRedraw = Boolean(rl && stderr.isTTY && process.env.TERM !== 'dumb');
  const sharedTty = Boolean(canRedraw && stdout.isTTY);
  let promptVisible = false;
  let partialReply = '';
  let partialRows = 0;

  function onResize() {
    if (partialReply) partialRows = visualRows(partialReply, stderr.columns || 80);
  }
  if (canRedraw) stderr.on('resize', onResize);

  function erasePromptArea(includePartial = true) {
    const up = (rl.prevRows || 0) + (includePartial ? partialRows : 0);
    stderr.write((up > 0 ? `\x1b[${up}A` : '') + '\r\x1b[0J');
    footer?.repaint?.();
    rl.prevRows = 0;
    if (includePartial) partialRows = 0;
  }

  function redrawPromptArea() {
    if (partialReply) {
      const rows = visualRows(partialReply, stderr.columns || 80);
      const maxRows = Math.max(1, Math.floor(((stderr.rows || 24) - 2) / 2));
      stdout.write(partialReply + '\n');
      if (rows <= maxRows) {
        partialRows = rows;
      } else {
        partialReply = '';
        partialRows = 0;
      }
    }
    rl.prompt(true);
  }

  function writeLog(text = '') {
    const line = String(text);
    if (!canRedraw || !promptVisible) {
      stderr.write(line + '\n');
      return;
    }
    stderr.write('\x1b[?2026h');
    erasePromptArea(true);
    if (partialReply) {
      stdout.write(partialReply + '\n');
      partialReply = '';
      partialRows = 0;
    }
    stderr.write(line + '\n');
    redrawPromptArea();
    stderr.write('\x1b[?2026l');
  }

  function writeReply(chunk) {
    if (!chunk) return;
    if (!sharedTty || !promptVisible) {
      stdout.write(chunk);
      return;
    }
    stderr.write('\x1b[?2026h');
    erasePromptArea(true);
    const combined = partialReply + chunk;
    const lastNewline = combined.lastIndexOf('\n');
    if (lastNewline !== -1) {
      stdout.write(combined.slice(0, lastNewline + 1));
      partialReply = combined.slice(lastNewline + 1);
    } else {
      partialReply = combined;
    }
    redrawPromptArea();
    stderr.write('\x1b[?2026l');
  }

  function endReply() {
    partialReply = '';
    partialRows = 0;
  }

  function setPromptVisible(visible) {
    promptVisible = Boolean(visible);
    partialReply = '';
    partialRows = 0;
  }

  function clearPrompt() {
    if (canRedraw && promptVisible) {
      erasePromptArea(false);
    }
    promptVisible = false;
    partialReply = '';
    partialRows = 0;
  }

  function close() {
    if (canRedraw) stderr.off('resize', onResize);
  }

  return {
    writeLog,
    writeReply,
    endReply,
    setPromptVisible,
    clearPrompt,
    close,
    get promptVisible() { return promptVisible; },
  };
}

function compactPath(fullPath, maxWidth) {
  const home = homedir();
  let path = fullPath === home || fullPath.startsWith(home + sep) ? '~' + fullPath.slice(home.length) : fullPath;
  if (path.length > maxWidth) {
    const segments = path.split(sep);
    let tail = segments.pop();
    while (segments.length && segments.at(-1).length + tail.length + 3 <= maxWidth) {
      tail = segments.pop() + sep + tail;
    }
    path = '…' + sep + tail;
  }
  return path;
}

export function welcome(model, workspace, autoApprove = false, effort = '', auditPath = '', telegramInfo = '', backendInfo = '') {
  const width = Math.max(1, (process.stderr.columns || 80) - 3);
  const path = compactPath(workspace, width);
  const backendLine = backendInfo
    ? '\n  ' + ui.muted('backend · ' + backendInfo)
    : '';
  const telegramLine = telegramInfo
    ? '\n  ' + ui.muted('telegram · ' + telegramInfo)
    : '';
  const auditLine = auditPath
    ? '\n  ' + ui.muted('audit · ' + compactPath(auditPath, Math.max(1, width - 8)))
    : '';
  return '\n' + ui.accent('◆ Neon') + '  ' + ui.muted(model + (effort ? ' · effort: ' + effort : '')) +
    (autoApprove ? '  ' + ui.attention('auto-approve') : '') +
    '\n  ' + path + backendLine + telegramLine + auditLine + '\n  ' + ui.muted('Enter to send (prompt stays active) · Ctrl-C to cancel · /help for commands');
}

export function helpText(output) {
  const style = terminal(output);
  const commands = [
    ['/status', 'Show session, context, token usage/cost, queue & audit status'],
    ['/effort [level]', 'Set thinking effort (default, minimal, low, medium, high)'],
    ['/auto [on|off]', 'Toggle auto-approval for shell commands'],
    ['/queue [clear]', 'Show or clear queued instructions'],
    ['/expand [id]', 'Show the full text of a collapsed shell command'],
    ['/audit [cmd]', 'Inspect, pause/resume, tag, or export the session audit log'],
    ['/compact [focus]', 'Summarize conversation history to free context space'],
    ['/cancel', 'Cancel the active turn and clear queued instructions'],
    ['/voice [seconds]', 'Record a message (default 10s; Enter to stop)'],
    ['/reset', 'Cancel active work and clear the conversation'],
    ['/exit', 'End the session'],
    ['/help', 'Show commands'],
  ];
  return style.accent('Neon') + '\n  neon [--provider gemini|openrouter|vllm|openai] [-m MODEL] [--base-url URL] [--workspace DIR] [--effort LEVEL] [--confirm] ["prompt"]\n' +
    '  neon --telegram [--provider ...] [-m MODEL] [--base-url URL] [--workspace DIR] [--telegram-user ID] [--confirm]\n' +
    '  neon --export-audit PATH [--export-format trajectories|shell] [--export-out FILE]\n\n' +
    'Type or paste a message, then press Enter. The prompt stays active while instructions run; follow-ups queue in order.\n' +
    commands.map(([key, description]) => output.columns && output.columns < 52
      ? '  ' + style.accent(key) + '\n    ' + description
      : '  ' + style.accent(key.padEnd(18)) + description).join('\n');
}

export function startProgress(label) {
  const output = process.stderr;
  const animate = output.isTTY && process.env.TERM !== 'dumb';
  const frames = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';
  const start = performance.now();
  let frame = 0;
  let active = true;
  function draw() {
    const seconds = Math.floor((performance.now() - start) / 1000);
    const elapsed = ' · ' + seconds + 's';
    const width = Math.max(0, (output.columns || 80) - 1);
    const line = `  ${frames[frame++ % frames.length]} ${label}`.slice(0, Math.max(0, width - elapsed.length)) + elapsed;
    output.write('\r\x1b[2K' + ui.muted(line.slice(0, width)));
  }
  function show() {
    if (animate) draw();
    else if (output.isTTY) output.write('  · ' + label + '\n');
  }
  show();
  const timer = animate ? setInterval(draw, 100) : null;
  return {
    update(next) {
      if (!active || next === label) return;
      label = next;
      show();
    },
    stop() {
      if (!active) return;
      active = false;
      if (timer) {
        clearInterval(timer);
        output.write('\r\x1b[2K');
      }
    },
  };
}

export function activity(action, detail, step = '', emit = console.error) {
  const prefix = step ? step + '  ' : '';
  emit('  ' + ui.muted(prefix) + ui.accent(action) + (detail ? '  ' + detail : ''));
}

export function taskNotice(kind, { id, label = '', position = 0 } = {}, style = ui) {
  const suffix = label ? ' · ' + label : '';
  if (kind === 'started') {
    return '  ' + style.accent(`▸ Background task #${id} started`) + style.muted(suffix);
  }
  if (kind === 'dequeued') {
    return '  ' + style.accent(`▸ Background task #${id} started`) + style.muted(' (from queue)' + suffix);
  }
  if (kind === 'queued') {
    const pos = position > 0 ? ` (#${position})` : '';
    return '  ' + style.muted(`◌ Background task #${id} queued${pos}${suffix}`);
  }
  throw Error(`Unknown task notice kind: ${kind}`);
}

function formatByteSize(bytes) {
  if (bytes < 1024) return bytes + ' B';
  return (bytes / 1024).toFixed(bytes >= 10240 ? 0 : 1) + ' KiB';
}

export function formatShellCommand(command, { maxLength = 96, expandId = null, getExpandId = null, style = ui } = {}) {
  const normalized = String(command).replace(/\r\n?/g, '\n');
  const trimmedEnd = normalized.replace(/\n+$/, '');
  const lines = trimmedEnd.split('\n');
  const trimmed = trimmedEnd.trim();
  const isMultiline = lines.length > 1;
  const isLong = trimmed.length > maxLength;

  if (!isMultiline && !isLong) {
    return { collapsed: false, lines: 1, bytes: Buffer.byteLength(normalized, 'utf8'), text: '  ' + style.muted(trimmed) };
  }

  const id = expandId ?? getExpandId?.() ?? null;
  const bytes = Buffer.byteLength(normalized, 'utf8');
  const metrics = isMultiline
    ? `${lines.length} lines · ${formatByteSize(bytes)}`
    : `${trimmed.length} chars`;
  const hint = id !== null ? ` · /expand ${id}` : '';
  const metaPart = `  (${metrics} collapsed${hint})`;
  const firstLine = (lines.find(l => l.trim()) || '').trim().replace(/\s+/g, ' ');
  const previewLimit = Math.max(12, Math.min(48, maxLength - metaPart.length - 2));
  const preview = firstLine.length > previewLimit
    ? firstLine.slice(0, previewLimit - 1) + '…'
    : firstLine;
  return {
    collapsed: true,
    lines: lines.length,
    bytes,
    expandId: id,
    text: '  ' + style.muted(`▸ ${preview}${metaPart}`),
  };
}

const hashCommentLangs = new Set([
  'py', 'python', 'sh', 'bash', 'zsh', 'shell', 'yaml', 'yml',
  'toml', 'rb', 'ruby', 'r', 'perl', 'dockerfile', 'makefile', 'ini', 'conf',
]);
const dashCommentLangs = new Set(['sql', 'lua', 'haskell', 'hs']);
const plainCodeLangs = new Set(['', 'text', 'txt', 'plain', 'plaintext']);

const codeKeywords =
  'const|let|var|function|return|async|await|import|export|from|default|if|else|for|while|do|switch|case|break|continue|try|catch|finally|throw|new|class|extends|static|typeof|instanceof|in|of|void|delete|' +
  'type|interface|enum|implements|readonly|private|public|protected|as|is|' +
  'def|elif|pass|with|lambda|yield|raise|except|None|True|False|and|or|not|' +
  'fn|pub|mut|impl|struct|trait|match|use|mod|crate|where|ref|move|' +
  'func|package|defer|go|chan|select|range|map|' +
  'true|false|null|undefined|this|super|self|' +
  'SELECT|FROM|WHERE|INSERT|INTO|UPDATE|DELETE|CREATE|TABLE|ALTER|DROP|JOIN|LEFT|RIGHT|INNER|ON|GROUP|BY|ORDER|LIMIT|VALUES|SET|AND|OR|NOT|AS|NULL';

const slashCodeTokenRe = new RegExp(
  `(\\/\\/.*$)|("(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*'|\`(?:\\\\.|[^\`\\\\])*\`)|\\b(${codeKeywords})\\b|\\b(0x[0-9a-fA-F]+|\\d+(?:\\.\\d+)?)\\b`,
  'g',
);
const hashCodeTokenRe = new RegExp(
  `(#.*$)|("(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*')|\\b(${codeKeywords})\\b|\\b(0x[0-9a-fA-F]+|\\d+(?:\\.\\d+)?)\\b`,
  'g',
);
const dashCodeTokenRe = new RegExp(
  `(--.*$)|("(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*')|\\b(${codeKeywords})\\b|\\b(0x[0-9a-fA-F]+|\\d+(?:\\.\\d+)?)\\b`,
  'g',
);

function highlightCodeLine(line, lang, c) {
  const normalizedLang = String(lang || '').toLowerCase();
  if (normalizedLang === 'diff' || normalizedLang === 'patch') {
    if (line.startsWith('@@')) return c.hex('#38BDF8')(line);
    if (line.startsWith('+++') || line.startsWith('---')) return c.bold(line);
    if (line.startsWith('+')) return c.hex('#4ADE80')(line);
    if (line.startsWith('-')) return c.hex('#F87171')(line);
    return line;
  }
  if (plainCodeLangs.has(normalizedLang)) {
    return line;
  }
  const tokenRe = hashCommentLangs.has(normalizedLang)
    ? hashCodeTokenRe
    : dashCommentLangs.has(normalizedLang)
      ? dashCodeTokenRe
      : slashCodeTokenRe;
  tokenRe.lastIndex = 0;
  return line.replace(tokenRe, (match, comment, str, kw, num) => {
    if (comment) return c.dim.italic(comment);
    if (str) return c.hex('#4ADE80')(str);
    if (kw) return c.hex('#C084FC')(kw);
    if (num) return c.hex('#FB923C')(num);
    return match;
  });
}

function renderInlineMarkdown(text, c) {
  const placeholders = [];
  const stash = value => {
    const token = `\x00MDPH${placeholders.length}\x00`;
    placeholders.push(value);
    return token;
  };

  // 1. Protect inline code spans first so inner symbols are never formatted.
  let out = String(text).replace(/`([^`\n]+)`/g, (_m, code) =>
    stash(c.hex('#22D3EE')(code)),
  );

  // 2. Markdown links [label](https://...)
  out = out.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label, url) => {
    if (label.trim() === url.trim()) {
      return stash(c.underline.hex('#60A5FA')(url));
    }
    return stash(`${c.underline.hex('#60A5FA')(label)} ${c.dim(`(${url})`)}`);
  });

  // 3. Bold, strikethrough, and italic (avoiding underscore italics so snake_case stays intact)
  out = out.replace(/\*\*(?=\S)([\s\S]+?)(?<=\S)\*\*/g, (_m, inner) => c.bold(inner));
  out = out.replace(/~~(?=\S)([^~\n]+?)(?<=\S)~~/g, (_m, inner) => c.strikethrough.dim(inner));
  out = out.replace(/(?<!\*)\*(?!\s)([^\*\n]+?)(?<!\s)\*(?!\*)/g, (_m, inner) => c.italic(inner));

  // 4. Unescape common backslash-escaped markdown characters
  out = out.replace(/\\([\\`*_{}[\]()#+\-.!|>~])/g, '$1');

  // 5. Restore placeholders
  for (let i = placeholders.length - 1; i >= 0; i--) {
    out = out.replaceAll(`\x00MDPH${i}\x00`, placeholders[i]);
  }
  return out;
}

function parseTableRow(line) {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map(cell => cell.trim());
}

function isTableDivider(line) {
  return /^\s*\|(?:\s*:?-{2,}:?\s*\|)+\s*$/.test(line);
}

function padCell(rendered, targetWidth) {
  const w = displayWidth(rendered);
  return w < targetWidth ? rendered + ' '.repeat(targetWidth - w) : rendered;
}

function renderTable(lines, c) {
  const parsedRows = lines.map(parseTableRow);
  const colCount = Math.max(...parsedRows.map(r => r.length));
  const header = parsedRows[0];
  const body = parsedRows.slice(2);

  const renderedHeader = Array.from({ length: colCount }, (_, i) =>
    c.bold.hex('#38BDF8')(renderInlineMarkdown(header[i] ?? '', c)),
  );
  const renderedBody = body.map(row =>
    Array.from({ length: colCount }, (_, i) => renderInlineMarkdown(row[i] ?? '', c)),
  );

  const colWidths = Array.from({ length: colCount }, (_, i) => {
    let maxW = displayWidth(renderedHeader[i]);
    for (const row of renderedBody) {
      maxW = Math.max(maxW, displayWidth(row[i]));
    }
    return Math.max(1, maxW);
  });

  const sepStr = ` ${c.dim('│')} `;
  const out = [];
  out.push('  ' + renderedHeader.map((cell, i) => padCell(cell, colWidths[i])).join(sepStr));
  out.push('  ' + c.dim(colWidths.map(w => '─'.repeat(w)).join('─┼─')));
  for (const row of renderedBody) {
    out.push('  ' + row.map((cell, i) => padCell(cell, colWidths[i])).join(sepStr));
  }
  return out.join('\n') + '\n';
}

export function createMarkdownTerminalRenderer({ write, width = 80, color = true, colorLevel = null, output = null } = {}) {
  const resolvedLevel = color === false
    ? 0
    : colorLevel !== null
      ? colorLevel
      : output
        ? detectColorLevel(output)
        : Math.max(1, supportsColor ? supportsColor.level : 2);

  if (resolvedLevel <= 0) {
    return {
      write(chunk) { if (chunk) write(chunk); },
      finish() {},
    };
  }

  const c = new Chalk({ level: resolvedLevel });
  let buffer = '';
  let inCodeBlock = false;
  let codeIndent = '';
  let codeLang = '';
  let tableBuffer = [];

  function ruleWidth(indentLen = 0) {
    return Math.max(16, Math.min(60, (width || 80) - indentLen - 4));
  }

  function renderNormalLine(line) {
    // Horizontal rule
    if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
      return c.dim('─'.repeat(ruleWidth(0)));
    }

    // Headings (# .. ######)
    const heading = line.match(/^(#{1,6})[ \t]+(.+?)(?:[ \t]+#+)?\s*$/);
    if (heading) {
      const level = heading[1].length;
      const content = renderInlineMarkdown(heading[2], c);
      if (level === 1) return c.bold.underline.hex('#38BDF8')(content);
      if (level === 2) return c.bold.hex('#38BDF8')(content);
      return c.bold.hex('#A78BFA')(content);
    }

    // Blockquote (> ...)
    const quote = line.match(/^(\s*)>[ \t]?(.*)$/);
    if (quote) {
      const content = renderInlineMarkdown(quote[2], c);
      return `${quote[1]}${c.dim('│')} ${c.italic(content)}`;
    }

    // Task list (- [x] / - [ ])
    const task = line.match(/^(\s*)[-*+][ \t]+\[([ xX])\][ \t]+(.*)$/);
    if (task) {
      const checked = task[2].toLowerCase() === 'x';
      const mark = checked ? c.hex('#22C55E')('✓') : c.dim('☐');
      return `${task[1]}${mark} ${renderInlineMarkdown(task[3], c)}`;
    }

    // Unordered list (- / * / +)
    const bullet = line.match(/^(\s*)[-*+][ \t]+(.*)$/);
    if (bullet) {
      const symbol = bullet[1].length >= 2 ? c.dim('◦') : c.hex('#38BDF8')('•');
      return `${bullet[1]}${symbol} ${renderInlineMarkdown(bullet[2], c)}`;
    }

    // Ordered list (1. ...)
    const ordered = line.match(/^(\s*)(\d+\.)[ \t]+(.*)$/);
    if (ordered) {
      return `${ordered[1]}${c.hex('#38BDF8')(ordered[2])} ${renderInlineMarkdown(ordered[3], c)}`;
    }

    return renderInlineMarkdown(line, c);
  }

  function flushTable() {
    if (!tableBuffer.length) return;
    const rows = tableBuffer;
    tableBuffer = [];
    if (rows.length >= 2 && isTableDivider(rows[1])) {
      write(renderTable(rows, c));
    } else {
      for (const row of rows) {
        write(renderNormalLine(row) + '\n');
      }
    }
  }

  function processLine(rawLine, trailingNewline) {
    const line = rawLine.replace(/\r$/, '');
    const fence = line.match(/^(\s*)```([a-zA-Z0-9_+-]*)\s*$/);

    if (inCodeBlock) {
      if (fence && !fence[2]) {
        const bar = '─'.repeat(ruleWidth(codeIndent.length));
        write(`${codeIndent}${c.dim('╰' + bar)}${trailingNewline ? '\n' : ''}`);
        inCodeBlock = false;
        codeIndent = '';
        codeLang = '';
        return;
      }
      const highlighted = highlightCodeLine(line, codeLang, c);
      write(`${codeIndent}${c.dim('│')} ${highlighted}${trailingNewline ? '\n' : ''}`);
      return;
    }

    if (fence) {
      flushTable();
      inCodeBlock = true;
      codeIndent = fence[1] || '';
      codeLang = fence[2] || '';
      const total = ruleWidth(codeIndent.length);
      const header = codeLang
        ? `${c.dim('╭─ ')}${c.bold.hex('#A78BFA')(codeLang)}${c.dim(' ' + '─'.repeat(Math.max(2, total - codeLang.length - 3)))}`
        : c.dim('╭' + '─'.repeat(total));
      write(`${codeIndent}${header}${trailingNewline ? '\n' : ''}`);
      return;
    }

    if (/^\s*\|.*\|\s*$/.test(line)) {
      tableBuffer.push(line);
      return;
    }

    flushTable();
    write(renderNormalLine(line) + (trailingNewline ? '\n' : ''));
  }

  return {
    write(chunk) {
      if (!chunk) return;
      buffer += chunk;
      let nl;
      while ((nl = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        processLine(line, true);
      }
    },
    finish() {
      if (buffer) {
        const tail = buffer;
        buffer = '';
        processLine(tail, false);
      }
      flushTable();
      if (inCodeBlock) {
        const bar = '─'.repeat(ruleWidth(codeIndent.length));
        write(`${codeIndent}${c.dim('╰' + bar)}\n`);
        inCodeBlock = false;
        codeIndent = '';
        codeLang = '';
      }
    },
  };
}

export function renderMarkdown(text, { width = 80, color = true, colorLevel = null, output = null } = {}) {
  let out = '';
  const renderer = createMarkdownTerminalRenderer({
    write: chunk => { out += chunk; },
    width,
    color,
    colorLevel,
    output,
  });
  renderer.write(String(text ?? ''));
  renderer.finish();
  return out;
}
