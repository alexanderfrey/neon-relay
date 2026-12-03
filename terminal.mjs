import { Chalk, supportsColor, supportsColorStderr } from 'chalk';
import { performance } from 'node:perf_hooks';
import { homedir } from 'node:os';
import { sep } from 'node:path';
import { emitKeypressEvents } from 'node:readline';
import { createInterface } from 'node:readline/promises';
import { PassThrough, Writable } from 'node:stream';
import { stripVTControlCharacters } from 'node:util';
import { display, formatUsageStats } from './agent.mjs';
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
    reviewer: text => c.bold.hex('#C084FC')(text),
    reviewerSoft: text => c.hex('#C084FC')(text),
  };
}

export const ui = terminal(process.stderr);

export function statusLine(context, { phase = '', model = '', effort = '', usage = null, reviewer = '', contextLimit = undefined, width = 80 } = {}) {
  if (width <= 0) return '';
  const info = [model, effort ? 'effort: ' + effort : ''].filter(Boolean);
  const usageFull = formatUsageStats(usage);
  const usageCompact = formatUsageStats(usage, { compact: true });
  const full = contextBar(context, width, contextLimit);
  const compact = contextBar(context, 40, contextLimit);
  const minimal = contextBar(context, 0, contextLimit);
  const rev = String(reviewer || '').trim();
  const candidates = [];
  const join = (parts, separator) => parts.filter(Boolean).join(separator);

  if (usageFull) {
    const labeled = 'ctx ' + minimal;
    if (info.length || phase || rev) {
      candidates.push(join([...info, full, usageFull, phase, rev], '  ·  '));
      candidates.push(join([...info, full, usageFull, phase, rev], ' · '));
      candidates.push(join([...info, compact, usageFull, phase, rev], ' · '));
      candidates.push(join([...info, labeled, usageFull, phase, rev], ' · '));
      if (usageCompact && usageCompact !== usageFull) {
        candidates.push(join([...info, compact, usageCompact, phase, rev], ' · '));
        candidates.push(join([...info, labeled, usageCompact, phase, rev], ' · '));
      }
      candidates.push(join([model, labeled, usageFull, phase, rev], ' · '));
      if (rev) {
        candidates.push(join([model, labeled, usageCompact || usageFull, rev], ' · '));
        candidates.push(join([labeled, usageFull, phase, rev], ' · '));
        candidates.push(join([labeled, phase, rev], ' · '));
        candidates.push(join([minimal, phase, rev], ' · '));
        candidates.push(join([minimal, rev], ' · '));
      }
      candidates.push(join([labeled, usageFull, phase], ' · '));
      candidates.push(join([minimal, usageFull, phase], ' · '));
    }
    if (info.length && (phase || rev)) {
      candidates.push(join([...info, labeled, usageCompact || usageFull], ' · '));
      candidates.push(join([...info, minimal, usageCompact || usageFull], ' · '));
    }
    candidates.push(join([compact, usageFull], ' · '));
    candidates.push(join([labeled, usageCompact || usageFull], ' · '));
    candidates.push(join([minimal, usageCompact || usageFull], ' · '));
  }

  if (info.length || phase || rev) {
    candidates.push(join([...info, full, phase, rev], '  ·  '));
    candidates.push(join([...info, full, phase, rev], ' · '));
    candidates.push(join([...info, compact, phase, rev], ' · '));
    candidates.push(join([...info, minimal, phase, rev], ' · '));
    if (rev) {
      candidates.push(join([model, minimal, phase, rev], ' · '));
      candidates.push(join([model, minimal, rev], ' · '));
      candidates.push(join([minimal, phase, rev], ' · '));
      candidates.push(join([minimal, rev], ' · '));
    }
  }
  if (info.length && (phase || rev)) {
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
  let reviewer = options.reviewer || '';
  let reviewerActive = Boolean(options.reviewerActive);
  let contextLimit = options.contextLimit;
  let rows = 0;
  let rendered;
  let closed = false;

  function styleBarLine(line) {
    if (reviewer) {
      const idx = line.lastIndexOf(reviewer);
      if (idx !== -1) {
        const before = line.slice(0, idx);
        const match = line.slice(idx, idx + reviewer.length);
        const after = line.slice(idx + reviewer.length);
        let styledRev;
        if (reviewerActive) {
          styledRev = style.reviewer(match);
        } else {
          const spaceIdx = match.indexOf(' ');
          styledRev = spaceIdx > 0
            ? style.reviewer(match.slice(0, spaceIdx)) + style.reviewerSoft(match.slice(spaceIdx))
            : style.reviewer(match);
        }
        return (before ? style.muted(before) : '') + styledRev + (after ? style.muted(after) : '');
      }
    }
    return style.muted(line);
  }

  function draw(force = false) {
    if (!rows) return;
    const width = Math.max(0, output.columns - 1);
    const line = statusLine(context, { phase, model, effort, usage, reviewer, contextLimit, width });
    const cacheKey = `${reviewerActive ? '1' : '0'}:${reviewer}:${line}`;
    if (force || cacheKey !== rendered) {
      output.write(`\x1b7\x1b[${rows};1H\x1b[2K` + styleBarLine(line) + '\x1b8');
      rendered = cacheKey;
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
      if (nextMeta.reviewer !== undefined) reviewer = nextMeta.reviewer;
      if (nextMeta.reviewerActive !== undefined) reviewerActive = Boolean(nextMeta.reviewerActive);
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

export function createChatInput(input, output, {
  editorOutput = output,
  onEscape = null,
  escapeCodeTimeout = 100,
  sanitize = display,
} = {}) {
  if (!input.isTTY) return null;
  if (!output.isTTY || process.env.TERM === 'dumb') return createInterface({ input, output });

  // Route keystrokes to readline only after distinguishing a paste from a typed Enter.
  const editorInput = new PassThrough();
  editorInput.setRawMode = mode => input.setRawMode?.(mode);
  const rl = createInterface({ input: editorInput, output: editorOutput, terminal: true });
  let paste = null;
  let pasteEnabled = false;
  let capturing = true;
  function enablePaste() {
    if (pasteEnabled) return;
    pasteEnabled = true;
    output.write('\x1b[?2004h');
  }
  function disablePaste() {
    if (!pasteEnabled) return;
    pasteEnabled = false;
    output.write('\x1b[?2004l');
  }
  function onKey(text, key) {
    if (!capturing) return;
    if (paste !== null) {
      if (key?.name === 'paste-end') {
        const inserted = sanitize(paste.replace(/\r\n?/g, '\n'));
        rl.line = rl.line.slice(0, rl.cursor) + inserted + rl.line.slice(rl.cursor);
        rl.cursor += inserted.length;
        rl.prompt(true);
        paste = null;
      } else {
        paste += key?.sequence ?? text ?? '';
      }
    } else if (key?.name === 'paste-start') {
      paste = '';
    } else if (key?.name === 'escape' && !key.ctrl && !key.shift) {
      onEscape?.();
    } else {
      rl.write(text, key);
    }
  }
  emitKeypressEvents(input, { escapeCodeTimeout });
  input.on('keypress', onKey);
  const close = () => rl.close();
  input.once('end', close);
  process.once('exit', disablePaste);
  enablePaste();
  rl.suspendPaste = disablePaste;
  rl.resumePaste = enablePaste;
  rl.clearPaste = () => { paste = null; };
  rl.pauseInput = () => { capturing = false; paste = null; };
  rl.resumeInput = () => { capturing = true; };
  rl.once('close', () => {
    disablePaste();
    process.off('exit', disablePaste);
    input.off('keypress', onKey);
    input.off('end', close);
    input.pause();
  });
  return rl;
}

export function createLiveTerminal({ stdout = process.stdout, stderr = process.stderr, footer = null, rl = null } = {}) {
  const stderrTty = Boolean(stderr.isTTY && process.env.TERM !== 'dumb');
  const canRedraw = Boolean(rl && stderrTty);
  const sharedTty = Boolean(canRedraw && stdout.isTTY);
  let promptVisible = false;
  let partialReply = '';
  let partialRows = 0;
  let liveLines = [];
  let liveRows = 0;

  function countRows(lines, columns) {
    let total = 0;
    for (const line of lines) total += visualRows(line, columns);
    return total;
  }

  function onResize() {
    const cols = stderr.columns || 80;
    if (partialReply) partialRows = visualRows(partialReply, cols);
    if (liveLines.length) liveRows = countRows(liveLines, cols);
  }
  if (stderrTty) stderr.on('resize', onResize);

  function eraseEphemeral({ includeLive = true, includePartial = true } = {}) {
    const promptRows = (canRedraw && promptVisible) ? (rl.prevRows || 0) : 0;
    const up = promptRows + (includePartial ? partialRows : 0) + (includeLive ? liveRows : 0);
    if (up > 0 || (canRedraw && promptVisible)) {
      stderr.write((up > 0 ? `\x1b[${up}A` : '') + '\r\x1b[0J');
      footer?.repaint?.();
    }
    if (canRedraw && promptVisible) rl.prevRows = 0;
    if (includePartial) partialRows = 0;
    if (includeLive) liveRows = 0;
  }

  function drawLiveLines() {
    if (!stderrTty || !liveLines.length) {
      liveRows = 0;
      return;
    }
    const cols = stderr.columns || 80;
    stderr.write(liveLines.join('\n') + '\n');
    liveRows = countRows(liveLines, cols);
  }

  function redrawPromptArea({ includeLive = true } = {}) {
    if (includeLive) drawLiveLines();
    if (partialReply && sharedTty && promptVisible) {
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
    if (canRedraw && promptVisible) {
      rl.prompt(true);
    }
  }

  function setLiveBlock(lines) {
    if (!stderrTty) return;
    const next = Array.isArray(lines) ? lines.map(String) : (lines ? [String(lines)] : []);
    if (!next.length && !liveLines.length) return;
    stderr.write('\x1b[?2026h');
    eraseEphemeral({ includeLive: true, includePartial: true });
    liveLines = next;
    redrawPromptArea({ includeLive: true });
    stderr.write('\x1b[?2026l');
  }

  function clearLiveBlock() {
    if (!stderrTty || !liveLines.length) {
      liveLines = [];
      liveRows = 0;
      return;
    }
    setLiveBlock([]);
  }

  function commitLiveBlock(lines = []) {
    const finalLines = Array.isArray(lines) ? lines.map(String) : (lines ? [String(lines)] : []);
    if (!stderrTty) {
      if (finalLines.length) stderr.write(finalLines.join('\n') + '\n');
      liveLines = [];
      liveRows = 0;
      return;
    }
    if (!finalLines.length && !liveLines.length) return;
    stderr.write('\x1b[?2026h');
    eraseEphemeral({ includeLive: true, includePartial: true });
    liveLines = [];
    if (partialReply && sharedTty && promptVisible) {
      stdout.write(partialReply + '\n');
      partialReply = '';
      partialRows = 0;
    }
    if (finalLines.length) {
      stderr.write(finalLines.join('\n') + '\n');
    }
    redrawPromptArea({ includeLive: false });
    stderr.write('\x1b[?2026l');
  }

  function writeLog(text = '') {
    const line = String(text);
    const hasPrompt = canRedraw && promptVisible;
    const hasLive = stderrTty && liveLines.length > 0;
    if (!hasPrompt && !hasLive) {
      stderr.write(line + '\n');
      return;
    }
    stderr.write('\x1b[?2026h');
    eraseEphemeral({ includeLive: true, includePartial: true });
    if (partialReply && sharedTty && promptVisible) {
      stdout.write(partialReply + '\n');
      partialReply = '';
      partialRows = 0;
    }
    stderr.write(line + '\n');
    redrawPromptArea({ includeLive: true });
    stderr.write('\x1b[?2026l');
  }

  function writeReply(chunk) {
    if (!chunk) return;
    if (!sharedTty || !promptVisible) {
      if (stderrTty && liveLines.length) clearLiveBlock();
      stdout.write(chunk);
      return;
    }
    stderr.write('\x1b[?2026h');
    eraseEphemeral({ includeLive: true, includePartial: true });
    const combined = partialReply + chunk;
    const lastNewline = combined.lastIndexOf('\n');
    if (lastNewline !== -1) {
      stdout.write(combined.slice(0, lastNewline + 1));
      partialReply = combined.slice(lastNewline + 1);
    } else {
      partialReply = combined;
    }
    redrawPromptArea({ includeLive: true });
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
      eraseEphemeral({ includeLive: false, includePartial: false });
    }
    promptVisible = false;
    partialReply = '';
    partialRows = 0;
  }

  function close() {
    if (stderrTty) stderr.off('resize', onResize);
  }

  return {
    writeLog,
    writeReply,
    endReply,
    setLiveBlock,
    clearLiveBlock,
    commitLiveBlock,
    setPromptVisible,
    clearPrompt,
    close,
    get promptVisible() { return promptVisible; },
    get hasLiveBlock() { return liveLines.length > 0; },
    get canLiveRender() { return stderrTty; },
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

export function welcome(model, workspace, autoApprove = false, effort = '', auditPath = '', telegramInfo = '', backendInfo = '', reviewerInfo = '') {
  const width = Math.max(1, (process.stderr.columns || 80) - 3);
  const path = compactPath(workspace, width);
  const backendLine = backendInfo
    ? '\n  ' + ui.muted('backend · ' + backendInfo)
    : '';
  const telegramLine = telegramInfo
    ? '\n  ' + ui.muted('telegram · ' + telegramInfo)
    : '';
  const reviewerLine = reviewerInfo
    ? '\n  ' + ui.muted('reviewer · ' + reviewerInfo)
    : '';
  const auditLine = auditPath
    ? '\n  ' + ui.muted('audit · ' + compactPath(auditPath, Math.max(1, width - 8)))
    : '';
  return '\n' + ui.accent('◆ Neon') + '  ' + ui.muted(model + (effort ? ' · effort: ' + effort : '')) +
    (autoApprove ? '  ' + ui.attention('auto-approve') : '') +
    '\n  ' + path + backendLine + telegramLine + reviewerLine + auditLine + '\n  ' + ui.muted('Enter to send (prompt stays active) · Esc to cancel · Ctrl-C to interrupt · /help for commands');
}

export function helpText(output) {
  const style = terminal(output);
  const commands = [
    ['/status', 'Show session, context, token usage/cost, queue & audit status'],
    ['/stats [range]', 'Show usage stats in a GitHub contribution chart'],
    ['/effort [level]', 'Set thinking effort (default, minimal, low, medium, high)'],
    ['/auto [on|off]', 'Toggle auto-approval for shell commands'],
    ['/steer <msg>', 'Inject live guidance into the currently running turn'],
    ['/undo', 'Revert file changes from the last turn'],
    ['/queue [clear]', 'Show or clear queued instructions'],
    ['/expand [id]', 'Show the full text of a collapsed shell command'],
    ['/review [cmd]', 'Run Codex/API reviewer, apply feedback, or change review mode'],
    ['/audit [cmd]', 'Inspect, pause/resume, tag, or export the session audit log'],
    ['/compact [focus]', 'Summarize conversation history to free context space'],
    ['/cancel', 'Cancel the active turn and clear queued instructions'],
    ['/voice [seconds]', 'Record a message (default 10s; Enter to stop)'],
    ['/reset', 'Cancel active work and clear the conversation'],
    ['/exit', 'End the session'],
    ['/help', 'Show commands'],
  ];
  return style.accent('Neon') + '\n  neon [--provider gemini|openrouter|vllm|openai] [-m MODEL] [--compact-model MODEL] [--base-url URL] [--workspace DIR] [--effort LEVEL] [--reviewer codex|api] [--resume [latest|FILE]] [--confirm] ["prompt"]\n' +
    '  neon --telegram [--provider ...] [-m MODEL] [--base-url URL] [--workspace DIR] [--telegram-user ID] [--confirm]\n' +
    '  neon --export-audit PATH [--export-format trajectories|shell] [--export-out FILE]\n\n' +
    'Type or paste a message, then press Enter. The prompt stays active while instructions run; press Esc to cancel the current request.\n' +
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

export function createMarkdownTerminalRenderer({ write, width = null, color = true, colorLevel = null, output = null } = {}) {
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

  function currentWidth() {
    return Number(width) || Number(output?.columns) || 80;
  }

  function ruleWidth(indentLen = 0) {
    return Math.max(16, currentWidth() - indentLen - 4);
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

export function renderMarkdown(text, { width = null, color = true, colorLevel = null, output = null } = {}) {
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

export function formatReviewerNotice(message, { kind = 'info', output = process.stderr, color = true, colorLevel = null } = {}) {
  const resolvedLevel = color === false
    ? 0
    : colorLevel !== null
      ? colorLevel
      : output
        ? detectColorLevel(output)
        : 0;
  const c = new Chalk({ level: resolvedLevel });
  const tag = kind === 'error'
    ? c.bold.hex('#F59E0B')('◈ CODEX REVIEWER')
    : c.bold.hex('#C084FC')('◈ CODEX REVIEWER');
  return `  ${tag}  ${c.dim(String(message ?? ''))}`;
}

function boxWidthFor(columns, { leftMargin = 2, rightMargin = 2, minWidth = 24 } = {}) {
  const cols = Math.max(1, Number(columns) || 80);
  const maxFit = Math.max(8, cols - leftMargin);
  const preferred = cols - leftMargin - rightMargin;
  if (preferred >= minWidth) return preferred;
  return maxFit;
}

function padRight(text, targetWidth) {
  const w = displayWidth(text);
  return w < targetWidth ? text + ' '.repeat(targetWidth - w) : text;
}

function fitPlain(text, maxWidth) {
  const single = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (maxWidth <= 0) return '';
  if (displayWidth(single) <= maxWidth) return single;
  if (maxWidth === 1) return '…';
  let out = '';
  let w = 0;
  const limit = maxWidth - 1;
  for (const ch of single) {
    const cw = displayWidth(ch);
    if (w + cw > limit) break;
    out += ch;
    w += cw;
  }
  return out + '…';
}

function applySgrState(state, codeStr) {
  const parts = codeStr === '' ? [0] : codeStr.split(';').map(Number);
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (p === 0 || Number.isNaN(p)) {
      state.bold = false;
      state.dim = false;
      state.italic = false;
      state.underline = false;
      state.strike = false;
      state.fg = '';
      state.bg = '';
    } else if (p === 1) state.bold = true;
    else if (p === 2) state.dim = true;
    else if (p === 22) { state.bold = false; state.dim = false; }
    else if (p === 3) state.italic = true;
    else if (p === 23) state.italic = false;
    else if (p === 4) state.underline = true;
    else if (p === 24) state.underline = false;
    else if (p === 9) state.strike = true;
    else if (p === 29) state.strike = false;
    else if ((p >= 30 && p <= 37) || (p >= 90 && p <= 97)) state.fg = String(p);
    else if (p === 39) state.fg = '';
    else if ((p >= 40 && p <= 47) || (p >= 100 && p <= 107)) state.bg = String(p);
    else if (p === 49) state.bg = '';
    else if (p === 38 || p === 48) {
      const mode = parts[i + 1];
      if (mode === 5 && i + 2 < parts.length) {
        const seq = `${p};5;${parts[i + 2]}`;
        if (p === 38) state.fg = seq; else state.bg = seq;
        i += 2;
      } else if (mode === 2 && i + 4 < parts.length) {
        const seq = `${p};2;${parts[i + 2]};${parts[i + 3]};${parts[i + 4]}`;
        if (p === 38) state.fg = seq; else state.bg = seq;
        i += 4;
      }
    }
  }
}

function serializeSgrState(state) {
  const codes = [];
  if (state.bold) codes.push('1');
  if (state.dim) codes.push('2');
  if (state.italic) codes.push('3');
  if (state.underline) codes.push('4');
  if (state.strike) codes.push('9');
  if (state.fg) codes.push(state.fg);
  if (state.bg) codes.push(state.bg);
  return codes.length ? `\x1b[${codes.join(';')}m` : '';
}

function wrapAnsiLine(line, maxWidth) {
  const str = String(line ?? '');
  if (!str || maxWidth <= 0 || displayWidth(str) <= maxWidth) return [str];

  const ansiRe = /\x1b\[([0-9;]*)m/g;
  const units = [];
  let lastIndex = 0;
  let pendingSeqs = [];
  let match;
  while ((match = ansiRe.exec(str)) !== null) {
    const chunk = str.slice(lastIndex, match.index);
    for (const ch of chunk) {
      units.push({ ch, w: displayWidth(ch), seqs: pendingSeqs });
      pendingSeqs = [];
    }
    pendingSeqs.push({ raw: match[0], codes: match[1] });
    lastIndex = ansiRe.lastIndex;
  }
  const tail = str.slice(lastIndex);
  for (const ch of tail) {
    units.push({ ch, w: displayWidth(ch), seqs: pendingSeqs });
    pendingSeqs = [];
  }
  const trailingSeqs = pendingSeqs;

  // Group units into whitespace and non-whitespace tokens for clean word wrapping.
  const tokens = [];
  let curTok = null;
  for (const u of units) {
    const isSpace = u.ch === ' ';
    if (!curTok || curTok.isSpace !== isSpace) {
      curTok = { isSpace, units: [u], width: u.w };
      tokens.push(curTok);
    } else {
      curTok.units.push(u);
      curTok.width += u.w;
    }
  }

  const state = { bold: false, dim: false, italic: false, underline: false, strike: false, fg: '', bg: '' };
  const lines = [];
  let buf = '';
  let col = 0;

  function pushUnit(u) {
    for (const s of u.seqs) {
      buf += s.raw;
      applySgrState(state, s.codes);
    }
    buf += u.ch;
    col += u.w;
  }

  function flushLine() {
    const active = serializeSgrState(state);
    lines.push(active ? buf + '\x1b[0m' : buf);
    buf = active;
    col = 0;
  }

  for (let t = 0; t < tokens.length; t++) {
    const tok = tokens[t];
    if (tok.isSpace) {
      if (col === 0 && lines.length > 0) {
        // Drop separating space at start of wrapped continuation lines while keeping SGR state accurate.
        for (const u of tok.units) {
          for (const s of u.seqs) applySgrState(state, s.codes);
        }
        buf = serializeSgrState(state);
        continue;
      }
      if (col + tok.width <= maxWidth) {
        for (const u of tok.units) pushUnit(u);
      } else if (col > 0) {
        flushLine();
        for (const u of tok.units) {
          for (const s of u.seqs) applySgrState(state, s.codes);
        }
        buf = serializeSgrState(state);
      }
      continue;
    }

    if (col + tok.width <= maxWidth) {
      for (const u of tok.units) pushUnit(u);
      continue;
    }

    if (col > 0 && tok.width <= maxWidth) {
      flushLine();
      for (const u of tok.units) pushUnit(u);
      continue;
    }

    // Single token wider than maxWidth: break at character boundaries.
    if (col > 0) flushLine();
    for (const u of tok.units) {
      if (col > 0 && col + u.w > maxWidth) flushLine();
      pushUnit(u);
    }
  }

  for (const s of trailingSeqs) {
    buf += s.raw;
    applySgrState(state, s.codes);
  }
  lines.push(buf);
  return lines;
}

export function formatReviewerPanel(review, {
  width = null,
  output = process.stderr,
  color = true,
  colorLevel = null,
  showApplyHint = false,
} = {}) {
  const resolvedLevel = color === false
    ? 0
    : colorLevel !== null
      ? colorLevel
      : output
        ? detectColorLevel(output)
        : 0;
  const c = new Chalk({ level: resolvedLevel });
  const border = text => c.hex('#A78BFA')(text);
  const rail = c.bold.hex('#A78BFA')('┃');

  const verdict = String(review?.verdict || 'comment').toLowerCase();
  const verdictPlain = verdict === 'lgtm'
    ? '✓ LGTM'
    : verdict === 'issues'
      ? '⚠ ISSUES'
      : verdict === 'suggestions'
        ? '💡 SUGGESTIONS'
        : 'COMMENT';
  const verdictStyled = verdict === 'lgtm'
    ? c.bold.hex('#22C55E')(verdictPlain)
    : verdict === 'issues'
      ? c.bold.hex('#EF4444')(verdictPlain)
      : verdict === 'suggestions'
        ? c.bold.hex('#F59E0B')(verdictPlain)
        : c.bold.hex('#C084FC')(verdictPlain);

  const turnIds = Array.isArray(review?.turnIds) ? review.turnIds : [];
  const turnTag = turnIds.length
    ? (turnIds.length === 1 ? `turn #${turnIds[0]}` : `turns #${turnIds[0]}-#${turnIds.at(-1)}`)
    : 'session';
  const secs = typeof review?.durationMs === 'number' ? ` · ${(review.durationMs / 1000).toFixed(1)}s` : '';
  const modelTag = review?.model ? ` · ${review.model}` : '';
  const metaPlain = `${turnTag}${modelTag}${secs}`;

  const cols = width || output?.columns || 80;
  const panelWidth = boxWidthFor(cols, { leftMargin: 0, rightMargin: 2, minWidth: 30 });
  const innerWidth = Math.max(12, panelWidth - 4);
  const maxHeaderWidth = Math.max(2, panelWidth - 6);
  const titleStyled = c.bold.hex('#C084FC')('◈ CODEX REVIEWER');
  const prefixStyled = titleStyled + border(' ── ') + verdictStyled;
  const prefixWidth = displayWidth(prefixStyled);
  let headerStyled;
  if (prefixWidth + 4 + displayWidth(metaPlain) <= maxHeaderWidth) {
    headerStyled = prefixStyled + border(' ── ') + c.dim(metaPlain);
  } else if (prefixWidth + 7 <= maxHeaderWidth) {
    headerStyled = prefixStyled + border(' ── ') + c.dim(fitPlain(metaPlain, maxHeaderWidth - prefixWidth - 4));
  } else if (prefixWidth <= maxHeaderWidth) {
    headerStyled = prefixStyled;
  } else {
    headerStyled = c.bold.hex('#C084FC')(fitPlain(`◈ CODEX REVIEWER ── ${verdictPlain}`, maxHeaderWidth));
  }
  const fillCount = Math.max(1, panelWidth - displayWidth(headerStyled) - 5);
  const headerLine =
    border('╭─ ') +
    headerStyled +
    ' ' +
    border('─'.repeat(fillCount) + '╮');

  function frameRow(content) {
    return `${rail} ${padRight(content, innerWidth)} ${rail}`;
  }

  const lines = ['', headerLine];
  const rawBody = String(review?.body ?? '').trim();
  if (rawBody) {
    const renderedBody = resolvedLevel > 0
      ? renderMarkdown(rawBody, { width: innerWidth, colorLevel: resolvedLevel })
      : rawBody;
    for (const bodyLine of renderedBody.replace(/\n$/, '').split('\n')) {
      for (const wrapped of wrapAnsiLine(bodyLine, innerWidth)) {
        lines.push(frameRow(wrapped));
      }
    }
  }
  if (showApplyHint && (verdict === 'issues' || verdict === 'suggestions')) {
    if (rawBody) lines.push(frameRow(''));
    for (const wrapped of wrapAnsiLine(c.dim('↳ Run /review apply to send this feedback to Neon.'), innerWidth)) {
      lines.push(frameRow(wrapped));
    }
  }
  lines.push(border('╰' + '─'.repeat(Math.max(1, panelWidth - 2)) + '╯'));
  return lines.join('\n');
}

function summarizeNames(items, maxShown = 3) {
  const unique = [];
  const seen = new Set();
  for (const item of items) {
    if (!item || seen.has(item)) continue;
    seen.add(item);
    unique.push(item);
  }
  if (!unique.length) return '';
  if (unique.length <= maxShown) return unique.join(', ');
  return `${unique.slice(0, maxShown).join(', ')} +${unique.length - maxShown}`;
}

function formatDurationShort(ms) {
  const secs = Math.max(0, Number(ms) || 0) / 1000;
  if (secs < 10) return secs.toFixed(1) + 's';
  return Math.round(secs) + 's';
}

export function formatDiffPreview(diff, { maxLines = 24, output = process.stderr } = {}) {
  const c = new Chalk({ level: detectColorLevel(output) });
  const raw = String(diff || '').replace(/\r\n/g, '\n').replace(/\n$/, '');
  if (!raw) return { text: '', truncated: false, totalLines: 0 };
  const allLines = raw.split('\n');
  const truncated = maxLines > 0 && allLines.length > maxLines;
  const shown = truncated ? allLines.slice(0, maxLines) : allLines;
  const rendered = shown.map(line => '  ' + highlightCodeLine(display(line), 'diff', c));
  if (truncated) {
    const omitted = allLines.length - maxLines;
    rendered.push('  ' + c.dim(`… (+${omitted} more ${omitted === 1 ? 'line' : 'lines'}; press v to view full diff)`));
  }
  return { text: rendered.join('\n'), truncated, totalLines: allLines.length };
}

export function createActivityPanel({
  live = null,
  output = process.stderr,
  style = ui,
  rememberCollapsed = null,
  taskId = null,
  label = '',
  animate = null,
} = {}) {
  const canAnimate = animate !== null ? Boolean(animate) : Boolean(live?.canLiveRender);
  const frames = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';
  const startedAt = performance.now();
  let frame = 0;
  let timer = null;
  let active = true;
  let paused = false;
  let phase = 'Thinking';
  let round = 1;
  let collapsed = false;

  const steps = [];
  const activeTools = new Map();
  let nextToolKey = 0;

  function getWidth() {
    return boxWidthFor(output?.columns || 80, { leftMargin: 2, rightMargin: 2, minWidth: 24 });
  }

  function formatStepTranscript(step) {
    const dur = step.durationMs !== undefined ? ` (${formatDurationShort(step.durationMs)})` : '';
    if (step.tool === 'read_file') {
      const range = step.partial && step.startLine !== null ? `:${step.startLine}-${step.endLine}` : '';
      const bytes = step.bytes !== undefined ? ` · ${step.bytes.toLocaleString('en-US')} B` : '';
      return `[read]  ${step.path}${range}${bytes}${dur}`;
    }
    if (step.tool === 'search_files') {
      const scope = step.path && step.path !== '.' ? ` in ${step.path}` : '';
      return `[search]  ${JSON.stringify(step.query || '')}${scope} · ${step.totalMatches ?? 0} matches across ${step.filesScanned ?? 0} files${dur}`;
    }
    if (step.tool === 'find_files') {
      const scope = step.path && step.path !== '.' ? ` in ${step.path}` : '';
      return `[find]  ${JSON.stringify(step.pattern || '*')}${scope} · ${step.totalMatches ?? 0} files${dur}`;
    }
    if (step.tool === 'list_directory') {
      return `[list]  ${step.path} · ${step.total ?? 0} entries${dur}`;
    }
    if (step.tool === 'edit_file' || step.tool === 'multi_edit') {
      if (step.status === 'declined' || step.status === 'cancelled') {
        return `[edit: ${step.status}]  ${step.path}`;
      }
      const delta = `+${step.additions ?? 0}/-${step.deletions ?? 0}`;
      const reps = step.editsCount ? ` · ${step.editsCount} edits` : step.replacements > 1 ? ` · ${step.replacements} replacements` : '';
      return `[edit]  ${step.path} (${delta}${reps})${dur}`;
    }
    if (step.tool === 'write_file') {
      if (step.status === 'declined' || step.status === 'cancelled') {
        return `[write: ${step.status}]  ${step.path}`;
      }
      const detail = step.change === 'added'
        ? `added · ${step.lines ?? 0} lines`
        : step.change === 'unchanged'
          ? 'unchanged'
          : `modified · +${step.additions ?? 0}/-${step.deletions ?? 0}`;
      return `[write]  ${step.path} (${detail})${dur}`;
    }
    if (step.tool === 'delete_file') {
      if (step.status === 'declined' || step.status === 'cancelled') {
        return `[delete: ${step.status}]  ${step.path}`;
      }
      return `[delete]  ${step.path}${dur}`;
    }
    if (step.tool === 'move_file') {
      if (step.status === 'declined' || step.status === 'cancelled') {
        return `[move: ${step.status}]  ${step.fromPath || ''} -> ${step.toPath || step.path || ''}`;
      }
      return `[move]  ${step.fromPath || ''} -> ${step.toPath || step.path || ''}${dur}`;
    }
    if (step.tool === 'shell') {
      const badge = step.status === 'ok'
        ? `exit 0`
        : step.status === 'declined'
          ? 'declined'
          : step.status === 'cancelled'
            ? 'cancelled'
            : (step.signal || `exit ${step.exitCode ?? '?'}`);
      const fc = step.filesChanged ? ` · ${step.filesChanged} ${step.filesChanged === 1 ? 'file' : 'files'} changed` : '';
      return `[shell: ${badge}${fc}${dur}]  ${step.command}`;
    }
    if (step.tool === 'ask_user') {
      return `[question]  ${step.question} -> ${step.answer || step.status}`;
    }
    return `[${step.tool || 'tool'}: ${step.status}]  ${step.error || step.detail || ''}`;
  }

  function aggregateStats() {
    const reads = [];
    const searches = [];
    const lists = [];
    const edits = [];
    const shells = [];
    const asks = [];
    const errors = [];
    let filesChanged = 0;

    for (const step of steps) {
      if (step.status === 'error' && step.tool !== 'shell') {
        errors.push(step);
        continue;
      }
      if (step.tool === 'read_file') {
        const range = step.partial && step.startLine !== null ? `:${step.startLine}-${step.endLine}` : '';
        reads.push(`${step.path}${range}`);
      } else if (step.tool === 'search_files') {
        searches.push(step.query || '');
      } else if (step.tool === 'find_files') {
        lists.push(step.pattern || '*');
      } else if (step.tool === 'list_directory') {
        lists.push(step.path || '.');
      } else if (step.tool === 'edit_file' || step.tool === 'multi_edit' || step.tool === 'write_file' || step.tool === 'delete_file' || step.tool === 'move_file') {
        edits.push(step);
      } else if (step.tool === 'shell') {
        shells.push(step);
        filesChanged += Number(step.filesChanged) || 0;
      } else if (step.tool === 'ask_user') {
        asks.push(step);
      }
    }

    return { reads, searches, lists, edits, shells, asks, errors, filesChanged };
  }

  function renderLiveLines() {
    const width = getWidth();
    const innerWidth = Math.max(4, width - 4);
    const spin = frames[frame % frames.length];
    const elapsed = formatDurationShort(performance.now() - startedAt);
    const headerParts = [
      taskId !== null ? `#${taskId}` : '',
      phase,
      round > 1 && !/round/i.test(phase) ? `r${round}` : '',
      elapsed,
    ].filter(Boolean);
    const titleBase = headerParts.join(' · ');
    const maxHeaderWidth = Math.max(2, width - 6);
    const baseHeader = `${spin} ${titleBase}`;
    const labelRoom = Math.max(0, maxHeaderWidth - displayWidth(baseHeader) - 3);
    const titleLabel = (label && labelRoom >= 12) ? ` · ${fitPlain(label, labelRoom)}` : '';
    const headerText = fitPlain(`${baseHeader}${titleLabel}`, maxHeaderWidth);
    const topFill = Math.max(1, width - displayWidth(headerText) - 5);
    const topLine = `  ${style.muted('╭─ ')}${style.accent(headerText)}${style.muted(' ' + '─'.repeat(topFill) + '╮')}`;

    function frameRow(content) {
      return `  ${style.muted('│')} ${padRight(content, innerWidth)} ${style.muted('│')}`;
    }

    const stats = aggregateStats();
    const rows = [];

    // Collapsed completed categories (keeps vertical footprint tiny even across 30+ tool calls)
    const inspectParts = [];
    if (stats.reads.length) {
      inspectParts.push(`read ${stats.reads.length} ${stats.reads.length === 1 ? 'file' : 'files'} (${summarizeNames(stats.reads, 2)})`);
    }
    if (stats.searches.length) {
      inspectParts.push(`searched ${stats.searches.length === 1 ? JSON.stringify(fitPlain(stats.searches[0], 20)) : `${stats.searches.length} queries`}`);
    }
    if (stats.lists.length) {
      inspectParts.push(`listed ${summarizeNames(stats.lists, 2)}`);
    }
    if (inspectParts.length) {
      rows.push(frameRow(`${style.success('✓')} ${style.muted(fitPlain(inspectParts.join(' · '), innerWidth - 2))}`));
    }

    if (stats.edits.length) {
      const declinedEdits = stats.edits.filter(e => e.status === 'declined').length;
      if (stats.edits.length === 1) {
        const e = stats.edits[0];
        const verb = e.tool === 'write_file'
          ? 'write'
          : e.tool === 'delete_file'
            ? 'delete'
            : e.tool === 'move_file'
              ? 'move'
              : 'edit';
        const mark = e.status === 'ok' ? style.success('✓') : style.muted('–');
        const detail = e.status === 'declined'
          ? 'declined'
          : e.change === 'deleted'
            ? 'deleted'
            : e.change === 'moved'
              ? `from ${e.fromPath || ''}`
              : e.change === 'added'
                ? `added, ${e.lines ?? 0} lines`
                : e.change === 'unchanged'
                  ? 'unchanged'
                  : `+${e.additions ?? 0}/-${e.deletions ?? 0}`;
        rows.push(frameRow(`${mark} ${style.muted(fitPlain(`${verb} ${e.path} (${detail})`, innerWidth - 2))}`));
      } else {
        const paths = stats.edits.map(e => e.path || 'file');
        const mark = declinedEdits > 0 ? style.attention('!') : style.success('✓');
        const suffix = declinedEdits ? ` · ${declinedEdits} declined` : '';
        rows.push(frameRow(`${mark} ${style.muted(fitPlain(`edited ${stats.edits.length} files (${summarizeNames(paths, 2)})${suffix}`, innerWidth - 2))}`));
      }
    }

    if (stats.shells.length) {
      const okCount = stats.shells.filter(s => s.status === 'ok').length;
      const failCount = stats.shells.filter(s => s.status === 'error').length;
      const declinedCount = stats.shells.filter(s => s.status === 'declined').length;
      if (stats.shells.length === 1) {
        const s = stats.shells[0];
        const mark = s.status === 'ok' ? style.success('✓') : s.status === 'declined' ? style.muted('–') : style.attention('!');
        const detail = s.status === 'ok'
          ? (s.filesChanged ? `${s.filesChanged} ${s.filesChanged === 1 ? 'file' : 'files'} changed` : 'ok')
          : s.status === 'declined'
            ? 'declined'
            : `exit ${s.exitCode ?? '?'}`;
        const cmdText = fitPlain(`shell (${detail}): ${s.command}`, innerWidth - 2);
        rows.push(frameRow(`${mark} ${style.muted(cmdText)}`));
      } else {
        const mark = failCount > 0 ? style.attention('!') : style.success('✓');
        const parts = [`${stats.shells.length} shell`, `${okCount} ok`];
        if (failCount) parts.push(`${failCount} failed`);
        if (declinedCount) parts.push(`${declinedCount} declined`);
        if (stats.filesChanged) parts.push(`${stats.filesChanged} ${stats.filesChanged === 1 ? 'file' : 'files'} changed`);
        rows.push(frameRow(`${mark} ${style.muted(fitPlain(parts.join(' · '), innerWidth - 2))}`));
      }
    }

    if (stats.errors.length) {
      const latestErr = stats.errors.at(-1);
      rows.push(frameRow(`${style.attention('!')} ${style.muted(fitPlain(`${latestErr.tool}: ${latestErr.error}`, innerWidth - 2))}`));
    }

    // Active in-flight tools (grouped if multiple parallel reads/searches)
    const activeList = [...activeTools.values()];
    if (activeList.length === 1) {
      const item = activeList[0];
      const activeLabel = item.tool === 'shell'
        ? `Shell · ${item.command}${item.outputLine ? `  (${item.outputLine})` : ''}`
        : item.tool === 'edit_file' || item.tool === 'multi_edit'
          ? `Edit · ${item.path || ''}`
        : item.tool === 'write_file'
          ? `Write · ${item.path || ''}`
        : item.tool === 'delete_file'
          ? `Delete · ${item.path || ''}`
        : item.tool === 'move_file'
          ? `Move · ${item.fromPath || ''} -> ${item.toPath || item.path || ''}`
        : item.tool === 'read_file'
          ? `Read · ${item.path}${item.outline ? ':outline' : item.startLine ? `:${item.startLine}-${item.endLine ?? ''}` : ''}`
          : item.tool === 'search_files'
            ? `Search · ${JSON.stringify(item.query || '')}`
            : item.tool === 'find_files'
              ? `Find · ${item.pattern || '*'}`
            : item.tool === 'list_directory'
              ? `List · ${item.path || '.'}`
            : item.tool === 'delegate_explore'
              ? `Explore · ${item.question || ''}`
              : item.tool;
      rows.push(frameRow(`${style.accent('▸')} ${fitPlain(activeLabel, innerWidth - 2)}`));
    } else if (activeList.length > 1) {
      const names = activeList.map(i => i.path || i.query || i.command || i.tool);
      rows.push(frameRow(`${style.accent('▸')} ${fitPlain(`Running ${activeList.length} tools (${summarizeNames(names, 3)})`, innerWidth - 2)}`));
    }

    const bottomLine = `  ${style.muted('╰' + '─'.repeat(Math.max(1, width - 2)) + '╯')}`;
    return [topLine, ...rows.slice(-4), bottomLine];
  }

  function render() {
    if (!active || paused || collapsed || !canAnimate || !live) return;
    live.setLiveBlock(renderLiveLines());
  }

  function onResize() {
    render();
  }
  const listenResize = Boolean(canAnimate && live && typeof output?.on === 'function');
  if (listenResize) output.on('resize', onResize);

  function ensureTimer() {
    if (!canAnimate || timer || !active || paused || collapsed) return;
    timer = setInterval(() => {
      frame++;
      render();
    }, 120);
    timer.unref?.();
  }

  function stopTimer() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  function setPhase(nextPhase, { round: nextRound } = {}) {
    if (!active || collapsed) return;
    if (nextPhase) phase = nextPhase;
    if (typeof nextRound === 'number') round = nextRound;
    ensureTimer();
    render();
  }

  function startTool(info) {
    if (!active || collapsed) return null;
    const key = ++nextToolKey;
    activeTools.set(key, { ...info, startedAt: performance.now() });
    ensureTimer();
    render();
    return key;
  }

  function updateTool(key, patch) {
    if (!active || collapsed || key === null || key === undefined) return;
    const existing = activeTools.get(key);
    if (!existing) return;
    activeTools.set(key, { ...existing, ...patch });
    render();
  }

  function finishTool(key, info) {
    if (key !== null && key !== undefined) activeTools.delete(key);
    steps.push({ ...info });
    if (active && !collapsed) {
      ensureTimer();
      render();
    }
  }

  function pause() {
    if (paused || collapsed) return;
    paused = true;
    stopTimer();
    live?.clearLiveBlock();
  }

  function resume() {
    if (!paused || collapsed || !active) return;
    paused = false;
    ensureTimer();
    render();
  }

  function buildSummaryLine({ status = 'ok', error = '', expandId = null } = {}) {
    const stats = aggregateStats();
    const total = steps.length;
    const failedShells = stats.shells.filter(s => s.status === 'error').length;
    const declinedShells = stats.shells.filter(s => s.status === 'declined').length;
    const hasWarn = status !== 'ok' || failedShells > 0 || stats.errors.length > 0;
    const mark = status === 'cancelled'
      ? style.muted('–')
      : hasWarn
        ? style.attention('!')
        : style.success('✓');

    const parts = [];
    if (total > 0) parts.push(`${total} ${total === 1 ? 'step' : 'steps'}`);
    if (stats.reads.length) parts.push(`read ${stats.reads.length} ${stats.reads.length === 1 ? 'file' : 'files'}`);
    if (stats.searches.length) parts.push(`${stats.searches.length} ${stats.searches.length === 1 ? 'search' : 'searches'}`);
    if (stats.lists.length) parts.push(`${stats.lists.length} ${stats.lists.length === 1 ? 'list' : 'lists'}`);
    if (stats.edits.length) {
      const editCount = stats.edits.filter(e => e.tool === 'edit_file' || e.tool === 'multi_edit').length;
      const writeCount = stats.edits.filter(e => e.tool === 'write_file').length;
      const deleteCount = stats.edits.filter(e => e.tool === 'delete_file').length;
      const moveCount = stats.edits.filter(e => e.tool === 'move_file').length;
      const declinedEdits = stats.edits.filter(e => e.status === 'declined').length;
      const editMeta = [];
      if (declinedEdits) editMeta.push(`${declinedEdits} declined`);
      if (editCount) parts.push(`edited ${editCount} ${editCount === 1 ? 'file' : 'files'}${!writeCount && !deleteCount && !moveCount && editMeta.length ? ` (${editMeta.join(', ')})` : ''}`);
      if (writeCount) parts.push(`wrote ${writeCount} ${writeCount === 1 ? 'file' : 'files'}${!deleteCount && !moveCount && editMeta.length ? ` (${editMeta.join(', ')})` : ''}`);
      if (deleteCount) parts.push(`deleted ${deleteCount} ${deleteCount === 1 ? 'file' : 'files'}`);
      if (moveCount) parts.push(`moved ${moveCount} ${moveCount === 1 ? 'file' : 'files'}`);
    }
    if (stats.shells.length) {
      const shellMeta = [];
      if (failedShells) shellMeta.push(`${failedShells} failed`);
      if (declinedShells) shellMeta.push(`${declinedShells} declined`);
      if (stats.filesChanged) shellMeta.push(`${stats.filesChanged} ${stats.filesChanged === 1 ? 'file' : 'files'} changed`);
      parts.push(`${stats.shells.length} shell${shellMeta.length ? ` (${shellMeta.join(', ')})` : ''}`);
    }
    if (stats.errors.length) parts.push(`${stats.errors.length} ${stats.errors.length === 1 ? 'error' : 'errors'}`);
    parts.push(formatDurationShort(performance.now() - startedAt));

    const hint = expandId !== null ? ` · /expand ${expandId}` : '';
    const width = getWidth();
    const budget = Math.max(20, width - 2);
    const bodyText = hint && budget > hint.length + 12
      ? fitPlain(parts.join(' · '), budget - hint.length) + hint
      : fitPlain(parts.join(' · ') + hint, budget);
    const text = bodyText;
    const lines = [`  ${mark} ${style.muted(text)}`];
    if (error && status === 'error') {
      lines.push(`    ${style.error(fitPlain(error, Math.max(20, width - 4)))}`);
    }
    return lines;
  }

  function collapse({ status = 'ok', error = '' } = {}) {
    if (collapsed) return null;
    collapsed = true;
    active = false;
    stopTimer();
    if (listenResize) output.off?.('resize', onResize);
    activeTools.clear();

    if (steps.length === 0 && status === 'ok') {
      live?.clearLiveBlock();
      return null;
    }

    let expandId = null;
    if (rememberCollapsed && steps.length > 0) {
      const title = taskId !== null ? `Task #${taskId} activity (${steps.length} steps)` : `Turn activity (${steps.length} steps)`;
      const transcript = steps.map((s, i) => `${i + 1}. ${formatStepTranscript(s)}`).join('\n');
      expandId = rememberCollapsed(title, transcript);
    }

    const summaryLines = buildSummaryLine({ status, error, expandId });
    if (live) live.commitLiveBlock(summaryLines);
    return { expandId, lines: summaryLines, steps: steps.length };
  }

  return {
    setPhase,
    startTool,
    updateTool,
    finishTool,
    pause,
    resume,
    collapse,
    renderLiveLines,
    get stepCount() { return steps.length; },
    get collapsed() { return collapsed; },
  };
}

export function formatReviewCard(review, { width = null, output = process.stderr, color = true, showApplyHint = false } = {}) {
  const style = terminal(output);
  const cols = width || output?.columns || 80;
  const boxWidth = boxWidthFor(cols, { leftMargin: 2, rightMargin: 2, minWidth: 24 });
  const innerWidth = Math.max(12, boxWidth - 4);
  const badgeText = review.verdict === 'lgtm'
    ? '✓ LGTM'
    : review.verdict === 'issues'
      ? '⚠ Issues found'
      : review.verdict === 'suggestions'
        ? '💡 Suggestions'
        : 'Review';
  const styledBadge = review.verdict === 'lgtm'
    ? style.success(badgeText)
    : review.verdict === 'issues'
      ? style.error(badgeText)
      : review.verdict === 'suggestions'
        ? style.attention(badgeText)
        : style.accent(badgeText);
  const turnTag = review.turnIds?.length
    ? (review.turnIds.length === 1 ? `turn #${review.turnIds[0]}` : `turns #${review.turnIds[0]}-#${review.turnIds.at(-1)}`)
    : 'session';
  const secs = formatDurationShort(review.durationMs);
  const backendLabel = review.backend === 'api' ? 'api' : 'codex';
  const metaPlain = `${backendLabel} · ${turnTag} · ${secs}`;
  const maxHeaderWidth = Math.max(2, boxWidth - 6);
  const titleStyled = style.accent('◆ Reviewer');
  const prefixStyled = `${titleStyled}  ${styledBadge}`;
  const prefixWidth = displayWidth(prefixStyled);
  let headerStyled;
  if (prefixWidth + 2 + displayWidth(metaPlain) <= maxHeaderWidth) {
    headerStyled = `${prefixStyled}  ${style.muted(metaPlain)}`;
  } else if (prefixWidth + 5 <= maxHeaderWidth) {
    headerStyled = `${prefixStyled}  ${style.muted(fitPlain(metaPlain, maxHeaderWidth - prefixWidth - 2))}`;
  } else if (prefixWidth <= maxHeaderWidth) {
    headerStyled = prefixStyled;
  } else {
    headerStyled = style.accent(fitPlain(`◆ Reviewer  ${badgeText}`, maxHeaderWidth));
  }
  const fill = Math.max(1, boxWidth - displayWidth(headerStyled) - 5);

  function frameRow(content) {
    return `  ${style.muted('│')} ${padRight(content, innerWidth)} ${style.muted('│')}`;
  }

  const lines = [
    `  ${style.muted('╭─ ')}${headerStyled}${style.muted(' ' + '─'.repeat(fill) + '╮')}`,
  ];

  if (review.body) {
    const rendered = color
      ? renderMarkdown(review.body, { output, width: innerWidth })
      : String(review.body);
    for (const bodyLine of rendered.replace(/\n$/, '').split('\n')) {
      for (const wrapped of wrapAnsiLine(bodyLine, innerWidth)) {
        lines.push(frameRow(wrapped));
      }
    }
  }
  if (review.autoApplied) {
    const roundInfo = review.autoRound && review.maxAutoRounds ? ` (auto-review round ${review.autoRound}/${review.maxAutoRounds})` : '';
    for (const wrapped of wrapAnsiLine(style.accent(`↻ Sent to Neon${roundInfo}`), innerWidth)) {
      lines.push(frameRow(wrapped));
    }
  } else if (review.autoLimitReached) {
    const limitText = `Auto-review limit reached (${review.maxAutoRounds}/${review.maxAutoRounds}). Run /review apply to continue.`;
    for (const wrapped of wrapAnsiLine(style.muted(limitText), innerWidth)) {
      lines.push(frameRow(wrapped));
    }
  } else if (showApplyHint && (review.verdict === 'issues' || review.verdict === 'suggestions')) {
    for (const wrapped of wrapAnsiLine(style.muted('Run /review apply to send this feedback to Neon.'), innerWidth)) {
      lines.push(frameRow(wrapped));
    }
  }
  lines.push(`  ${style.muted('╰' + '─'.repeat(Math.max(1, boxWidth - 2)) + '╯')}`);
  return lines.join('\n');
}
