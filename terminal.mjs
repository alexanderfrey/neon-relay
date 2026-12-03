import { performance } from 'node:perf_hooks';
import { homedir } from 'node:os';
import { sep } from 'node:path';
import { Writable } from 'node:stream';
import { stripVTControlCharacters } from 'node:util';
import { formatUsageStats } from './agent.mjs';
import { contextBar } from './context.mjs';

export function terminal(output) {
  const color = output.isTTY && process.env.TERM !== 'dumb' && !process.env.NO_COLOR;
  const paint = (code, text) => color ? `\x1b[${code}m${text}\x1b[0m` : text;
  return {
    strong: text => paint('1', text),
    accent: text => paint('1;36', text),
    muted: text => paint('2', text),
    attention: text => paint('1;33', text),
    success: text => paint('32', text),
    error: text => paint('1;31', text),
  };
}

export const ui = terminal(process.stderr);

export function statusLine(context, { phase = '', model = '', effort = '', usage = null, width = 80 } = {}) {
  if (width <= 0) return '';
  const info = [model, effort ? 'effort: ' + effort : ''].filter(Boolean);
  const usageFull = formatUsageStats(usage);
  const usageCompact = formatUsageStats(usage, { compact: true });
  const full = contextBar(context, width);
  const compact = contextBar(context, 40);
  const minimal = contextBar(context, 0);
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
  let rows = 0;
  let rendered;
  let closed = false;

  function draw(force = false) {
    if (!rows) return;
    const width = Math.max(0, output.columns - 1);
    const line = statusLine(context, { phase, model, effort, usage, width });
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

export function welcome(model, workspace, autoApprove = false, effort = '', auditPath = '', telegramInfo = '') {
  const width = Math.max(1, (process.stderr.columns || 80) - 3);
  const path = compactPath(workspace, width);
  const telegramLine = telegramInfo
    ? '\n  ' + ui.muted('telegram · ' + telegramInfo)
    : '';
  const auditLine = auditPath
    ? '\n  ' + ui.muted('audit · ' + compactPath(auditPath, Math.max(1, width - 8)))
    : '';
  return '\n' + ui.accent('◆ Neon') + '  ' + ui.muted(model + (effort ? ' · effort: ' + effort : '')) +
    (autoApprove ? '  ' + ui.attention('auto-approve') : '') +
    '\n  ' + path + telegramLine + auditLine + '\n  ' + ui.muted('Enter to send (prompt stays active) · Ctrl-C to cancel · /help for commands');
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
    ['/cancel', 'Cancel the active turn and clear queued instructions'],
    ['/voice [seconds]', 'Record a message (default 10s; Enter to stop)'],
    ['/reset', 'Cancel active work and clear the conversation'],
    ['/exit', 'End the session'],
    ['/help', 'Show commands'],
  ];
  return style.accent('Neon') + '\n  neon.mjs [--workspace DIR] [--effort LEVEL] [--confirm] [--audit PATH|--no-audit] ["prompt"]\n' +
    '  neon.mjs --telegram [--workspace DIR] [--telegram-user ID] [--confirm]\n' +
    '  neon.mjs --export-audit PATH [--export-format trajectories|shell] [--export-out FILE]\n\n' +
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
