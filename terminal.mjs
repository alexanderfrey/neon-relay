import { Chalk, supportsColor, supportsColorStderr } from 'chalk';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { emitKeypressEvents } from 'node:readline';
import { createInterface } from 'node:readline/promises';
import { PassThrough, Writable } from 'node:stream';
import { stripVTControlCharacters } from 'node:util';
import { display, formatUsageStats } from './agent.mjs';
import { contextBar } from './context.mjs';
import { planBar } from './plan.mjs';

export function isSshSession(env = process.env) {
  return Boolean(env?.SSH_CONNECTION || env?.SSH_TTY || env?.SSH_CLIENT);
}

const OSC9_TERM_PROGRAMS = new Set(['iTerm.app', 'ghostty', 'WezTerm', 'vscode']);

export function notifyTerminal(output = process.stderr, message = '', { enabled = true, env = process.env } = {}) {
  if (!enabled || !output?.isTTY || env?.TERM === 'dumb') return false;
  const inMux = Boolean(env?.TMUX || env?.STY);
  const clean = display(String(message || '')).replace(/[\x00-\x1f\x7f;]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 140);
  const supportsOsc9 = !inMux && (
    OSC9_TERM_PROGRAMS.has(String(env?.TERM_PROGRAM || '')) ||
    Boolean(env?.GHOSTTY_RESOURCES_DIR || env?.WT_SESSION)
  );
  if (supportsOsc9 && clean) {
    output.write(`\x1b]9;${clean}\x07`);
  } else {
    output.write('\x07');
  }
  return true;
}

export function defaultHistoryPath(env = process.env) {
  const override = env?.NEON_HISTORY_FILE;
  if (override !== undefined && override !== null && String(override).trim() !== '') {
    const trimmed = String(override).trim();
    if (/^(?:0|off|false|none|no)$/i.test(trimmed)) return null;
    if (trimmed.startsWith('~/')) return join(homedir(), trimmed.slice(2));
    return resolve(trimmed);
  }
  return join(homedir(), '.neon', 'history');
}

export function loadPromptHistory(filePath, { maxEntries = 500 } = {}) {
  if (!filePath) return [];
  let raw;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch {
    return [];
  }
  const entries = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let value = trimmed;
    if (trimmed.startsWith('"')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (typeof parsed === 'string') value = parsed;
      } catch {}
    }
    if (!value.trim()) continue;
    if (entries.length && entries[entries.length - 1] === value) continue;
    entries.push(value);
  }
  // Node readline expects history[0] to be the most recent entry
  return entries.slice(-Math.max(1, maxEntries)).reverse();
}

export function appendPromptHistory(filePath, entry, { maxEntries = 500, redact = s => s } = {}) {
  if (!filePath) return false;
  const text = String(entry ?? '').trim();
  if (!text || text.length > 8192) return false;
  // Never persist lines containing secrets
  if (redact(text) !== text) return false;
  if (/(?:API_KEY|TOKEN|SECRET|PASSWORD)\s*=\s*\S+/i.test(text)) return false;

  const existingOldestFirst = loadPromptHistory(filePath, { maxEntries }).reverse();
  if (existingOldestFirst.length && existingOldestFirst[existingOldestFirst.length - 1] === text) {
    return true;
  }
  existingOldestFirst.push(text);
  const kept = existingOldestFirst.slice(-Math.max(1, maxEntries));
  const payload = kept.map(item => JSON.stringify(item)).join('\n') + '\n';
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, payload, { encoding: 'utf8', mode: 0o600 });
    try { chmodSync(filePath, 0o600); } catch {}
    return true;
  } catch {
    return false;
  }
}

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

const RESET_INPUT_BG = '\x1b[49m';

function isLightTerminal(env = process.env) {
  const fgbg = String(env?.COLORFGBG || '').trim();
  if (!fgbg) return false;
  const bg = Number(fgbg.split(';').at(-1));
  return bg === 7 || bg === 15;
}

export function inputBackgroundCode(output = process.stderr, { env = process.env, colorLevel = null } = {}) {
  const level = colorLevel !== null ? colorLevel : detectColorLevel(output);
  if (level < 2) return '';
  if (isLightTerminal(env)) {
    return level >= 3 ? '\x1b[48;2;238;242;247m' : '\x1b[48;5;254m';
  }
  return level >= 3 ? '\x1b[48;2;42;48;60m' : '\x1b[48;5;236m';
}

function sgrResetsBackground(codeStr) {
  if (!codeStr) return true;
  const parts = codeStr.split(';');
  let resets = false;
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i] === '' ? 0 : Number(parts[i]);
    if (Number.isNaN(p)) continue;
    if (p === 38 || p === 48) {
      const mode = Number(parts[i + 1]);
      if (mode === 5) i += 2;
      else if (mode === 2) i += 4;
      if (p === 48) resets = false;
      continue;
    }
    if (p === 0 || p === 49) {
      resets = true;
    } else if ((p >= 40 && p <= 47) || (p >= 100 && p <= 107)) {
      resets = false;
    }
  }
  return resets;
}

function preserveInputBackground(text, inputBg) {
  if (!inputBg || !text || !text.includes('\x1b[')) return text;
  return text.replace(/\x1b\[([0-9;]*)m/g, (match, codes) => (
    sgrResetsBackground(codes) ? match + inputBg : match
  ));
}

function formatStyledInputSegment(seg, columns, inputBg, { restoreCursor = false } = {}) {
  const body = preserveInputBackground(seg, inputBg);
  const w = displayWidth(seg);
  const rem = columns > 0
    ? (w === 0 ? columns : (columns - (w % columns)) % columns)
    : 0;
  if (rem === 0) {
    return `${inputBg}${body}${RESET_INPUT_BG}`;
  }
  const pad = ' '.repeat(rem);
  return restoreCursor
    ? `${inputBg}${body}\x1b7${pad}\x1b8${RESET_INPUT_BG}`
    : `${inputBg}${body}${pad}${RESET_INPUT_BG}`;
}

function formatStyledInputBody(text, columns, inputBg) {
  const segs = String(text).replace(/\r\n/g, '\n').split('\n');
  if (segs.length === 1) {
    return formatStyledInputSegment(segs[0], columns, inputBg, { restoreCursor: true });
  }
  return segs
    .map((seg, idx) => formatStyledInputSegment(seg, columns, inputBg, { restoreCursor: idx === segs.length - 1 }))
    .join('\r\n');
}

function formatStyledInputContinuation(text, columns, inputBg) {
  const segs = String(text).replace(/\r\n/g, '\n').split('\n');
  const head = segs[0]
    ? `${inputBg}${preserveInputBackground(segs[0], inputBg)}${RESET_INPUT_BG}`
    : '';
  if (segs.length === 1) return head;
  const tail = segs
    .slice(1)
    .map((seg, idx, arr) => formatStyledInputSegment(seg, columns, inputBg, { restoreCursor: idx === arr.length - 1 }))
    .join('\r\n');
  return `${head}\r\n${tail}`;
}

function formatStyledInputLines(lines, columns, inputBg) {
  let out = '';
  for (const line of lines) {
    const segs = String(line).replace(/\r\n/g, '\n').split('\n');
    for (const seg of segs) {
      out += formatStyledInputSegment(seg, columns, inputBg) + '\r\n';
    }
  }
  return out;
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
    telegram: text => c.bold.hex('#2AABEE')(text),
    telegramSoft: text => c.hex('#2AABEE')(text),
    sky: text => c.hex('#38BDF8')(text),
    slate: text => c.hex('#94A3B8')(text),
    mint: text => c.hex('#34D399')(text),
    amber: text => c.hex('#F59E0B')(text),
    violet: text => c.hex('#A78BFA')(text),
  };
}

export const ui = terminal(process.stderr);

export function statusLine(context, { phase = '', model = '', effort = '', usage = null, reviewer = '', telegram = '', plan = null, workspace = '', contextLimit = undefined, width = 80 } = {}) {
  if (width <= 0) return '';
  const info = [model, effort ? 'effort: ' + effort : ''].filter(Boolean);
  const usageFull = formatUsageStats(usage);
  const usageCompact = formatUsageStats(usage, { compact: true });
  const full = contextBar(context, width, contextLimit);
  const compact = contextBar(context, 40, contextLimit);
  const minimal = contextBar(context, 0, contextLimit);
  const planActive = Boolean(plan && plan.running);
  const planFull = planActive ? planBar(plan, width) : '';
  const planCompact = planActive ? planBar(plan, 40) : '';
  const planMini = planActive ? planBar(plan, 0) : '';
  const rev = String(reviewer || '').trim();
  const tg = String(telegram || '').trim();
  const badges = [tg, rev].filter(Boolean);
  const wsRaw = String(workspace || '').trim();
  const wsVariants = wsRaw
    ? [...new Set([
        compactPath(wsRaw, Math.min(44, Math.max(16, Math.floor(width * 0.36)))),
        compactPath(wsRaw, Math.min(24, Math.max(10, Math.floor(width * 0.25)))),
        basename(wsRaw),
      ].filter(Boolean))]
    : [];
  const join = (parts, separator) => parts.filter(Boolean).join(separator);

  function buildCandidates(wsPrefix = '') {
    const lead = wsPrefix ? [wsPrefix] : [];
    const list = [];

    if (usageFull) {
      const labeled = 'ctx ' + minimal;
      if (info.length || phase || badges.length || planActive) {
        list.push(!wsPrefix || wsPrefix === wsVariants[0]
          ? join([...lead, ...info, planFull, full, usageFull, phase, ...badges], '  ·  ')
          : null);
        list.push(join([...lead, ...info, planFull, full, usageFull, phase, ...badges], ' · '));
        list.push(join([...lead, ...info, planCompact, compact, usageFull, phase, ...badges], ' · '));
        list.push(join([...lead, ...info, planCompact, labeled, usageFull, phase, ...badges], ' · '));
        if (usageCompact && usageCompact !== usageFull) {
          list.push(join([...lead, ...info, planCompact, compact, usageCompact, phase, ...badges], ' · '));
          list.push(join([...lead, ...info, planCompact, labeled, usageCompact, phase, ...badges], ' · '));
        }
        list.push(join([...lead, model, planCompact, labeled, usageFull, phase, ...badges], ' · '));
        if (usageCompact && usageCompact !== usageFull) {
          list.push(join([...lead, model, planCompact, labeled, usageCompact, phase, ...badges], ' · '));
        }
        if (planActive) {
          list.push(join([...lead, model, planCompact, minimal, usageCompact || usageFull, ...badges], ' · '));
          list.push(join([...lead, model, planCompact, phase, ...badges], ' · '));
          list.push(join([...lead, planCompact, minimal, phase, ...badges], ' · '));
          list.push(join([...lead, planMini, minimal, phase, ...badges], ' · '));
          list.push(join([...lead, planCompact, ...badges], ' · '));
          list.push(join([...lead, planMini, ...badges], ' · '));
        }
        if (badges.length) {
          list.push(join([...lead, model, labeled, usageCompact || usageFull, ...badges], ' · '));
          list.push(join([...lead, labeled, usageFull, phase, ...badges], ' · '));
          list.push(join([...lead, labeled, phase, ...badges], ' · '));
          list.push(join([...lead, minimal, phase, ...badges], ' · '));
          list.push(join([...lead, minimal, ...badges], ' · '));
        }
        list.push(join([...lead, labeled, usageFull, phase], ' · '));
        list.push(join([...lead, minimal, usageFull, phase], ' · '));
      }
      if (info.length && (phase || badges.length || planActive)) {
        list.push(join([...lead, ...info, planMini, labeled, usageCompact || usageFull], ' · '));
        list.push(join([...lead, ...info, labeled, usageCompact || usageFull], ' · '));
        list.push(join([...lead, ...info, minimal, usageCompact || usageFull], ' · '));
      }
      list.push(join([...lead, planCompact, compact, usageFull], ' · '));
      list.push(join([...lead, compact, usageFull], ' · '));
      list.push(join([...lead, labeled, usageCompact || usageFull], ' · '));
      list.push(join([...lead, minimal, usageCompact || usageFull], ' · '));
    }

    if (info.length || phase || badges.length || planActive) {
      list.push(!wsPrefix || wsPrefix === wsVariants[0]
        ? join([...lead, ...info, planFull, full, phase, ...badges], '  ·  ')
        : null);
      list.push(join([...lead, ...info, planFull, full, phase, ...badges], ' · '));
      list.push(join([...lead, ...info, planCompact, compact, phase, ...badges], ' · '));
      list.push(join([...lead, ...info, planCompact, minimal, phase, ...badges], ' · '));
      if (wsPrefix && model && effort) {
        list.push(join([...lead, model, planCompact, minimal, phase, ...badges], ' · '));
      }
      if (planActive) {
        list.push(join([...lead, model, planCompact, minimal, phase, ...badges], ' · '));
        list.push(join([...lead, model, planCompact, ...badges], ' · '));
        list.push(join([...lead, planCompact, minimal, phase, ...badges], ' · '));
        list.push(join([...lead, planCompact, phase, ...badges], ' · '));
        list.push(join([...lead, planMini, minimal, phase, ...badges], ' · '));
        list.push(join([...lead, planCompact, ...badges], ' · '));
        list.push(join([...lead, planMini, ...badges], ' · '));
      }
      if (badges.length) {
        list.push(join([...lead, model, minimal, phase, ...badges], ' · '));
        list.push(join([...lead, model, minimal, ...badges], ' · '));
        list.push(join([...lead, minimal, phase, ...badges], ' · '));
        list.push(join([...lead, minimal, ...badges], ' · '));
      }
    }
    if (info.length && (phase || badges.length || planActive)) {
      list.push(join([...lead, ...info, planMini, compact], ' · '));
      list.push(join([...lead, ...info, compact], ' · '));
      list.push(join([...lead, ...info, minimal], ' · '));
    }
    if (model && effort) {
      list.push(join([...lead, model, minimal], ' · '));
    }
    list.push(join([...lead, planFull, full], ' · '), join([...lead, full], ' · '), join([...lead, compact], ' · '), join([...lead, minimal], ' · '));
    return list;
  }

  if (!wsVariants.length) {
    const candidates = buildCandidates('');
    const chosen = candidates.find(line => line.length <= width) ?? minimal;
    return chosen.slice(0, width);
  }
  const perVariant = wsVariants.map(ws => buildCandidates(ws));
  const maxLen = Math.max(...perVariant.map(list => list.length));
  const candidates = [];
  for (let i = 0; i < maxLen; i++) {
    for (const list of perVariant) {
      if (i < list.length && list[i]) candidates.push(list[i]);
    }
  }
  candidates.push(...buildCandidates(''));
  const chosen = candidates.find(line => line.length <= width) ?? minimal;
  return chosen.slice(0, width);
}

export function formatElapsedClock(ms) {
  const totalSec = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const pad = n => String(n).padStart(2, '0');
  return `${pad(hrs)}:${pad(mins)}:${pad(secs)}`;
}

export function summarizeBackgroundCommand(command) {
  let text = String(command || '').replace(/\s+/g, ' ').trim();
  if (!text) return '';

  const tags = [];
  const captureEnvTag = (name, val) => {
    const clean = String(val || '').replace(/^['"]|['"]$/g, '').trim();
    if (!clean) return;
    if ((name === 'CUDA_VISIBLE_DEVICES' || name === 'HIP_VISIBLE_DEVICES') && !tags.some(t => t.startsWith('gpu:'))) {
      tags.push(`gpu:${clean}`);
    }
  };

  // Strip leading boilerplate setup steps (cd ..., export ..., source ...) when followed by && or ;
  for (let i = 0; i < 6; i++) {
    const chain = text.match(/^(?:cd\s+[^&;]+|export\s+[^&;]+|(?:source|\.)\s+[^&;]+)\s*(?:&&|;)\s*(.+)$/);
    if (!chain) break;
    const prefix = text.slice(0, text.length - chain[1].length);
    for (const m of prefix.matchAll(/\b(CUDA_VISIBLE_DEVICES|HIP_VISIBLE_DEVICES)=([^\s;&]+)/g)) {
      captureEnvTag(m[1], m[2]);
    }
    text = chain[1].trim();
  }

  // Strip leading inline KEY=VALUE env assignments (and env/nohup/stdbuf wrappers) while keeping the actual command
  const envAssignRe = /^([A-Za-z_][A-Za-z0-9_]*)=("(?:\\.|[^"])*"|'(?:\\.|[^'])*'|[^\s]+)\s+(.+)$/;
  for (let i = 0; i < 20; i++) {
    const m = text.match(envAssignRe);
    if (m) {
      captureEnvTag(m[1], m[2]);
      text = m[3].trim();
      continue;
    }
    const wrapper = text.match(/^(?:env|nohup|stdbuf(?:\s+-[ioe][^\s]+)*)\s+(.+)$/);
    if (wrapper) {
      text = wrapper[1].trim();
      continue;
    }
    break;
  }

  const shortenPathToken = (tok, isFirst) => {
    if (!tok) return tok;
    const flagEq = tok.match(/^(--?[A-Za-z0-9_-]+=)(\/\S+)$/);
    if (flagEq) {
      const parts = flagEq[2].split('/').filter(Boolean);
      if (parts.length >= 3) return `${flagEq[1]}${parts.slice(-2).join('/')}`;
      return tok;
    }
    if (tok.startsWith('/')) {
      const parts = tok.split('/').filter(Boolean);
      if (isFirst && parts.length >= 2) return parts.at(-1);
      if (parts.length >= 3) return parts.slice(-2).join('/');
    } else if (isFirst && tok.includes('/') && !tok.startsWith('-')) {
      const parts = tok.split('/').filter(Boolean);
      if (parts.length >= 2) return parts.at(-1);
    }
    return tok;
  };

  let tokens = text.split(' ').map((tok, i) => shortenPathToken(tok, i === 0));

  // Strip repetitive Python interpreter boilerplate (`.venv/bin/python -u -m pkg.mod` -> `mod`,
  // `python3 -u path/train.py` -> `path/train.py`) so distinguishing flags remain visible.
  if (tokens.length >= 2 && /^python(?:3(?:\.\d+)?)?$/i.test(tokens[0])) {
    let idx = 1;
    while (idx < tokens.length && /^-(?:u|B|O|OO|s|E|I)$/.test(tokens[idx])) idx++;
    if (tokens[idx] === '-m' && idx + 1 < tokens.length) {
      const mod = tokens[idx + 1];
      const modShort = mod.includes('.') ? mod.split('.').at(-1) : mod;
      tokens = [modShort, ...tokens.slice(idx + 2)];
    } else if (idx < tokens.length && /\.py$/i.test(tokens[idx]) && !tokens[idx].startsWith('-')) {
      tokens = tokens.slice(idx);
    }
  }

  const summary = tokens.join(' ');
  return tags.length ? `${summary} (${tags.join(', ')})` : summary;
}

export function formatBackgroundIdRange(ids = []) {
  const list = Array.isArray(ids) ? ids.filter(Boolean).map(String) : [];
  if (!list.length) return '';
  if (list.length === 1) return list[0];
  const parsed = [];
  const other = [];
  for (const id of list) {
    const m = id.match(/^bg-(\d+)$/);
    if (m) parsed.push(Number(m[1]));
    else other.push(id);
  }
  const uniqNums = [...new Set(parsed)].sort((a, b) => a - b);
  const groups = [];
  let i = 0;
  while (i < uniqNums.length) {
    let j = i;
    while (j + 1 < uniqNums.length && uniqNums[j + 1] === uniqNums[j] + 1) j++;
    const runLen = j - i + 1;
    if (runLen >= 3) groups.push(`bg-${uniqNums[i]}..bg-${uniqNums[j]}`);
    else {
      for (let k = i; k <= j; k++) groups.push(`bg-${uniqNums[k]}`);
    }
    i = j + 1;
  }
  const all = [...groups, ...new Set(other)];
  if (all.length <= 4) return all.join(', ');
  return `${all.slice(0, 3).join(', ')} +${all.length - 3}`;
}

export function createBackgroundExitCoalescer({ onEmit, windowMs = 2500, maxBatch = 25 } = {}) {
  let pending = [];
  let timer = null;

  function flush() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (!pending.length) return;
    const batch = pending;
    pending = [];
    onEmit?.(batch);
  }

  function push(info) {
    if (!info || info.status === 'stopped') return;
    if (info.status === 'failed') {
      onEmit?.([info]);
      return;
    }
    pending.push(info);
    if (pending.length >= Math.max(1, Number(maxBatch) || 25)) {
      flush();
      return;
    }
    // Fixed batch window (do not reset on subsequent exits) so continuous sweeps never starve notifications.
    if (!timer) {
      timer = setTimeout(flush, Math.max(50, Number(windowMs) || 2500));
      timer.unref?.();
    }
  }

  function clear() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    pending = [];
  }

  return { push, flush, clear };
}

export function formatBackgroundJobLine(job, { width = 80, style = ui, now = Date.now() } = {}) {
  const cols = Math.max(24, Number(width) || 80);
  const status = String(job?.status || 'running');
  const dot = status === 'running'
    ? style.success('●')
    : status === 'exited'
      ? style.muted('✓')
      : status === 'failed'
        ? style.error('!')
        : style.muted('■');
  const idPlain = job?.id ? String(job.id) : '';
  const idStyled = idPlain
    ? (status === 'running'
        ? (style.sky ? style.sky(idPlain) : style.accent(idPlain))
        : status === 'failed'
          ? style.error(idPlain)
          : style.muted(idPlain))
    : '';
  const endRef = status === 'running' ? now : (job?.endedAt || now);
  const clock = `[${formatElapsedClock(endRef - (job?.startedAt || now))}]`;
  const cmdSummary = summarizeBackgroundCommand(job?.command || '');

  const idSegmentLen = idPlain ? idPlain.length + 1 : 0;
  const prefixPlainLen = 2 + 1 + 1 + idSegmentLen + clock.length + 1;

  // Running jobs already show the green ● dot; drop the redundant trailing "running" label to free command space.
  if (status === 'running') {
    const cmdBudget = Math.max(8, cols - prefixPlainLen);
    const cmdFitted = fitPlain(cmdSummary, cmdBudget);
    const cmdStyled = style.slate ? style.slate(cmdFitted) : cmdFitted;
    return `  ${dot} ${idStyled ? idStyled + ' ' : ''}${style.muted(clock)} ${cmdStyled}`;
  }

  const statusPlain = status === 'exited'
    ? (job?.exitCode != null ? `exit ${job.exitCode}` : 'done')
    : status === 'failed'
      ? (job?.exitCode != null ? `exit ${job.exitCode}` : 'failed')
      : 'stopped';
  const statusStyled = status === 'failed'
    ? style.error(statusPlain)
    : style.muted(statusPlain);

  // Layout for finished/failed jobs: "  ! bg-47 [HH:MM:SS] <command...>  <exit N>"
  const suffixPlainLen = 2 + statusPlain.length;
  const cmdBudget = Math.max(8, cols - prefixPlainLen - suffixPlainLen);
  const cmdFitted = fitPlain(cmdSummary, cmdBudget);
  const cmdStyled = style.muted(cmdFitted);
  const gap = Math.max(2, cols - prefixPlainLen - displayWidth(cmdFitted) - statusPlain.length);
  return `  ${dot} ${idStyled ? idStyled + ' ' : ''}${style.muted(clock)} ${cmdStyled}${' '.repeat(gap)}${statusStyled}`;
}

export function formatQueuedItemLine(item, { width = 80, style = ui, position = 0 } = {}) {
  const cols = Math.max(16, Number(width) || 80);
  const kind = item?.kind === 'steer' ? 'steer' : 'queue';
  const isTg = item?.source === 'telegram';
  const rawLabel = String(item?.label || '').replace(/^\[tg\]\s*/i, '').replace(/\s+/g, ' ').trim();
  const labelText = rawLabel || (item?.source === 'voice' ? 'Voice message' : '(message)');

  let prefixStyled;
  if (kind === 'steer') {
    const icon = style.accent ? style.accent('↳') : '↳';
    const tag = style.accent ? style.accent('steer') : 'steer';
    const tgTag = isTg ? ' ' + (style.telegramSoft ? style.telegramSoft('➤') : '➤') : '';
    prefixStyled = `  ${icon} ${tag}${tgTag}  `;
  } else {
    const icon = style.amber ? style.amber('◌') : style.muted('◌');
    const idTag = item?.id != null
      ? (style.amber ? style.amber(`#${item.id}`) : `#${item.id}`)
      : (position > 0 ? style.muted(`#${position}`) : '');
    const tgTag = isTg ? ' ' + (style.telegramSoft ? style.telegramSoft('➤') : '➤') : '';
    prefixStyled = `  ${icon}${idTag ? ' ' + idTag : ''}${tgTag}  `;
  }
  const prefixWidth = displayWidth(prefixStyled);
  const labelBudget = Math.max(4, cols - prefixWidth);
  const fitted = fitPlain(labelText, labelBudget);
  return prefixStyled + fitted;
}

const SPARK_CHARS = ['▁', '▂', '▃', '▄', '▅', '▆', '▇', '█'];

export function renderSparkline(values, maxWidth = 14) {
  const nums = (Array.isArray(values) ? values : []).filter(v => Number.isFinite(v));
  if (!nums.length || maxWidth <= 0) return '';
  let pts = nums;
  if (nums.length > maxWidth) {
    if (maxWidth === 1) {
      pts = [nums[nums.length - 1]];
    } else if (maxWidth === 2) {
      pts = [nums[0], nums[nums.length - 1]];
    } else {
      pts = [nums[0]];
      const innerCount = maxWidth - 2;
      const innerLen = nums.length - 2;
      for (let i = 0; i < innerCount; i++) {
        const start = 1 + Math.floor((i * innerLen) / innerCount);
        const end = Math.max(start + 1, 1 + Math.floor(((i + 1) * innerLen) / innerCount));
        let sum = 0;
        let count = 0;
        for (let j = start; j < end && j < nums.length - 1; j++) {
          sum += nums[j];
          count++;
        }
        pts.push(count > 0 ? sum / count : nums[start]);
      }
      pts.push(nums[nums.length - 1]);
    }
  }
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (const v of pts) {
    if (v < min) min = v;
    if (v > max) max = v;
  }
  const span = max - min;
  if (span < 1e-12) return '▄'.repeat(pts.length);
  return pts.map(v => SPARK_CHARS[Math.max(0, Math.min(7, Math.round(((v - min) / span) * 7)))]).join('');
}

function formatTrainingMetricValue(v, { isPercent = false } = {}) {
  if (!Number.isFinite(v)) return 'NaN';
  const abs = Math.abs(v);
  let out;
  if (abs >= 1e6) out = `${(v / 1e6).toFixed(1)}M`;
  else if (abs >= 1e4) out = `${(v / 1e3).toFixed(1)}k`;
  else if (abs >= 100) out = v.toFixed(1);
  else if (abs >= 10) out = v.toFixed(2);
  else if (abs >= 0.01 || abs === 0) out = v.toFixed(3);
  else out = v.toExponential(1).replace(/e([+-])0+(\d)/, 'e$1$2');
  return isPercent ? `${out}%` : out;
}

function formatMetricTrend(series, style) {
  if (!series || series.diverged || !Array.isArray(series.values) || series.values.length < 2) return '';
  const vals = series.values;
  const baseCount = Math.max(1, Math.floor(vals.length * 0.25));
  let baseSum = 0;
  for (let i = 0; i < baseCount; i++) baseSum += vals[i];
  const baseline = baseSum / baseCount;
  const cur = series.current;
  if (!Number.isFinite(cur) || !Number.isFinite(baseline)) return '';
  const delta = cur - baseline;
  if (Math.abs(delta) / Math.max(Math.abs(baseline), 1e-9) < 0.005) return '';
  const down = delta < 0;
  const improving = series.lowerIsBetter ? down : !down;
  const arrow = down ? '↓' : '↑';
  const colorFn = improving ? (style.mint || style.success) : (style.amber || style.attention);
  return colorFn(arrow);
}

export function formatTrainingSparklineLine(training, { width = 80, style = ui } = {}) {
  if (!training?.active || !training.primary) return '';
  const cols = Math.max(24, Number(width) || 80);
  const indent = '    ';
  const sep = cols >= 90 ? style.muted('  ·  ') : style.muted(' · ');
  const sepW = cols >= 90 ? 5 : 3;
  const primarySparkW = cols >= 115 ? 14 : cols >= 80 ? 10 : 8;
  const secondarySparkW = cols >= 115 ? 8 : 6;
  const p = training.primary;

  // Primary metric core: "loss 1.423 ↓ ▇▆▅▄▄▃▃▂▁"
  const pVal = p.diverged
    ? style.error('NaN!')
    : style.strong(formatTrainingMetricValue(p.current, { isPercent: p.isPercent }));
  const pTrend = formatMetricTrend(p, style);
  const pSpark = renderSparkline(p.values, primarySparkW);
  const sparkColor = style.sky || style.accent;
  const primaryParts = [
    style.muted(p.label),
    pVal,
    ...(pTrend ? [pTrend] : []),
    ...(pSpark ? [sparkColor(pSpark)] : []),
  ];
  const coreSeg = primaryParts.join(' ');

  // Build optional segments in priority order
  const bestVal = p.lowerIsBetter ? p.min : p.max;
  const bestLabel = p.lowerIsBetter ? 'min' : 'max';
  const bestSeg = (!p.diverged && Number.isFinite(bestVal) && p.count >= 3)
    ? style.muted(`(${bestLabel} ${formatTrainingMetricValue(bestVal, { isPercent: p.isPercent })})`)
    : '';

  const buildProgressSeg = (includeBar) => {
    const prog = training.progress;
    if (!prog) return '';
    const frac = prog.total !== null && prog.total !== undefined
      ? (prog.kind === 'percent' ? `${prog.percent}%` : `${prog.current}/${prog.total}`)
      : `${prog.kind} ${prog.current}`;
    const label = (prog.kind === 'epoch' && prog.total !== null)
      ? `ep ${prog.current}/${prog.total}`
      : (prog.kind === 'step' && prog.total !== null && cols >= 100)
        ? `step ${frac}`
        : frac;
    const pctText = (prog.percent !== null && prog.percent !== undefined && prog.kind !== 'percent')
      ? ` ${prog.percent}%`
      : '';
    if (includeBar && prog.percent !== null && prog.percent !== undefined) {
      const barW = cols >= 115 ? 10 : 6;
      const filled = Math.max(0, Math.min(barW, Math.round((prog.percent / 100) * barW)));
      const bar = (style.sky || style.accent)('━'.repeat(filled)) + style.muted('─'.repeat(barW - filled));
      return `${style.muted(label)} ${bar}${(style.slate || style.muted)(pctText)}`;
    }
    return `${style.muted(label)}${(style.slate || style.muted)(pctText)}`;
  };

  const buildSecondarySeg = (includeSpark) => {
    const s = training.secondary;
    if (!s) return '';
    const sVal = s.diverged
      ? style.error('NaN!')
      : (style.slate || style.strong)(formatTrainingMetricValue(s.current, { isPercent: s.isPercent }));
    const sSpark = includeSpark ? renderSparkline(s.values, secondarySparkW) : '';
    const sColor = style.violet || style.mint || style.accent;
    return [style.muted(s.label), sVal, ...(sSpark ? [sColor(sSpark)] : [])].join(' ');
  };

  const segments = [coreSeg];
  let usedW = indent.length + displayWidth(coreSeg);

  const tryAdd = (seg) => {
    if (!seg) return false;
    const addW = sepW + displayWidth(seg);
    if (usedW + addW > cols) return false;
    segments.push(seg);
    usedW += addW;
    return true;
  };

  // Priority order: progress -> secondary metric -> best/min -> lr -> throughput
  const progFull = buildProgressSeg(true);
  if (!tryAdd(progFull)) {
    tryAdd(buildProgressSeg(false));
  }
  const secFull = buildSecondarySeg(true);
  if (!tryAdd(secFull)) {
    tryAdd(buildSecondarySeg(false));
  }
  if (bestSeg) tryAdd(bestSeg);
  if (training.lr) tryAdd(style.muted(`lr ${training.lr}`));
  if (training.rate) tryAdd(style.muted(training.rate));

  const line = indent + segments.join(sep);
  if (displayWidth(line) > cols) {
    return indent + fitPlain(stripVTControlCharacters(line).trim(), Math.max(8, cols - indent.length));
  }
  return line;
}

export function renderTerminalBufferLines(text, { preserveAnsi = true, tabWidth = 4 } = {}) {
  const raw = String(text ?? '');
  if (!raw) return [];
  const src = preserveAnsi ? raw : stripVTControlCharacters(raw);
  const lines = [];
  let tokens = [];
  let pendingCR = false;

  const commitLine = () => {
    if (!tokens.length) {
      lines.push('');
      return;
    }
    let hasAnsi = false;
    let out = '';
    for (const tok of tokens) {
      if (tok.kind === 'ansi') hasAnsi = true;
      out += tok.value;
    }
    if (hasAnsi && !out.endsWith('\x1b[0m') && !out.endsWith('\x1b[m')) {
      out += '\x1b[0m';
    }
    lines.push(out);
    tokens = [];
  };

  const resetIfPendingCR = () => {
    if (pendingCR) {
      tokens = [];
      pendingCR = false;
    }
  };

  for (let i = 0; i < src.length; ) {
    const ch = src[i];
    if (ch === '\x1b' && src[i + 1] === '[') {
      const m = src.slice(i).match(/^\x1b\[[0-9;]*m/);
      if (m) {
        resetIfPendingCR();
        tokens.push({ kind: 'ansi', value: m[0] });
        i += m[0].length;
        continue;
      }
    }
    if (ch === '\r') {
      if (src[i + 1] === '\n') {
        commitLine();
        pendingCR = false;
        i += 2;
      } else {
        pendingCR = true;
        i += 1;
      }
      continue;
    }
    if (ch === '\n') {
      commitLine();
      pendingCR = false;
      i += 1;
      continue;
    }
    if (ch === '\b') {
      resetIfPendingCR();
      for (let j = tokens.length - 1; j >= 0; j--) {
        if (tokens[j].kind === 'char') {
          tokens.splice(j, 1);
          break;
        }
      }
      i += 1;
      continue;
    }
    if (ch === '\t') {
      resetIfPendingCR();
      const spaces = Math.max(1, Number(tabWidth) || 4);
      for (let s = 0; s < spaces; s++) tokens.push({ kind: 'char', value: ' ' });
      i += 1;
      continue;
    }
    resetIfPendingCR();
    const cp = src.codePointAt(i);
    const charLen = cp > 0xffff ? 2 : 1;
    tokens.push({ kind: 'char', value: src.slice(i, i + charLen) });
    i += charLen;
  }

  if (tokens.length) {
    commitLine();
  }
  return lines;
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
  let telegram = options.telegram || '';
  let telegramActive = Boolean(options.telegramActive);
  let planProgress = options.plan || null;
  let workspace = options.workspace || '';
  let contextLimit = options.contextLimit;
  let backgroundJobs = Array.isArray(options.backgroundJobs) ? options.backgroundJobs : [];
  let pinnedBgOutput = options.pinnedBgOutput || null;
  let queuedItems = Array.isArray(options.queuedItems) ? options.queuedItems : [];
  let rows = 0;
  let reservedRows = 0;
  let rendered;
  let closed = false;
  let displaySuspended = false;
  let bgTickTimer = null;

  function visiblePinnedLayout(termRows) {
    if (!pinnedBgOutput?.job || !termRows) return null;
    // Never let pinned output shrink the main scrolling pane below 6 rows.
    const maxReserved = Math.max(0, termRows - 6);
    const otherJobsCount = backgroundJobs.filter(j => j.id !== pinnedBgOutput.job.id).length;
    const overhead = 2 + (otherJobsCount > 0 ? 1 : 0); // header divider + status bar + optional overflow
    const maxPreview = Math.max(0, Math.min(pinnedBgOutput.maxLines || 6, maxReserved - overhead));
    if (maxPreview <= 0) return null;
    const rawLines = Array.isArray(pinnedBgOutput.lines) ? pinnedBgOutput.lines : [];
    const shownLines = rawLines.length ? rawLines.slice(-maxPreview) : [];
    const previewRows = Math.max(1, shownLines.length);
    return {
      job: pinnedBgOutput.job,
      shownLines,
      previewRows,
      otherJobsCount,
      reserved: overhead + previewRows,
    };
  }

  const recentFinishedTtlMs = 60_000;

  function visibleBgJobs(termRows, now = Date.now()) {
    if (!backgroundJobs.length || !termRows) {
      return { shown: [], hiddenCount: 0, runningCount: 0, failedCount: 0, finishedCount: 0, rowCount: 0 };
    }
    const running = [];
    const recentFailed = [];
    const recentExited = [];
    let failedCount = 0;
    for (const job of backgroundJobs) {
      if (job.status === 'running') {
        running.push(job);
      } else {
        if (job.status === 'failed') failedCount++;
        if (job.endedAt && now - job.endedAt < recentFinishedTtlMs) {
          if (job.status === 'failed') recentFailed.push(job);
          else recentExited.push(job);
        }
      }
    }
    // Keep the tray focused: while jobs are running or recently failed, omit clean exit-0 completions.
    const activeJobs = (running.length > 0 || recentFailed.length > 0)
      ? [...running, ...recentFailed]
      : recentExited;
    const runningCount = running.length;
    const finishedCount = backgroundJobs.length - runningCount;
    if (!activeJobs.length) {
      return { shown: [], hiddenCount: 0, runningCount: 0, failedCount, finishedCount, rowCount: 0 };
    }
    // Cap pinned background tray at 3 rows max (and never shrink scrolling pane below 6 rows).
    const maxBgLines = Math.max(0, Math.min(3, termRows - 8));
    if (maxBgLines <= 0) {
      return { shown: [], hiddenCount: activeJobs.length, runningCount, failedCount, finishedCount, rowCount: 0 };
    }
    const shown = [];
    let usedRows = 0;
    for (let i = 0; i < activeJobs.length; i++) {
      const job = activeJobs[i];
      const remainingAfter = activeJobs.length - i - 1;
      const overflowReserve = remainingAfter > 0 ? 1 : 0;
      const budget = maxBgLines - usedRows - overflowReserve;
      if (budget < 1) break;
      const showChart = Boolean(job.training?.active) && budget >= 2;
      shown.push({ job, showChart });
      usedRows += showChart ? 2 : 1;
    }
    const hiddenCount = activeJobs.length - shown.length;
    return {
      shown,
      hiddenCount,
      runningCount,
      failedCount,
      finishedCount,
      rowCount: usedRows + (hiddenCount > 0 ? 1 : 0),
    };
  }

  function visibleQueuedItems(maxTrayRows) {
    if (!queuedItems.length || maxTrayRows < 2) {
      return { shown: [], hiddenCount: queuedItems.length, steerCount: 0, queueCount: 0, rowCount: 0 };
    }
    let steerCount = 0;
    let queueCount = 0;
    for (const item of queuedItems) {
      if (item?.kind === 'steer') steerCount++;
      else queueCount++;
    }
    const maxItemLines = Math.min(6, maxTrayRows - 1);
    let shown;
    let hiddenCount = 0;
    if (queuedItems.length <= maxItemLines) {
      shown = queuedItems;
    } else if (maxItemLines === 1) {
      shown = queuedItems.slice(0, 1);
    } else {
      shown = queuedItems.slice(0, maxItemLines - 1);
      hiddenCount = queuedItems.length - shown.length;
    }
    const rowCount = 1 + shown.length + (hiddenCount > 0 ? 1 : 0);
    return { shown, hiddenCount, steerCount, queueCount, rowCount };
  }

  function computeTrayLayout(termRows, now = Date.now()) {
    if (displaySuspended || termRows < 3 || output.columns < 2) {
      return {
        queued: { shown: [], hiddenCount: 0, steerCount: 0, queueCount: 0, rowCount: 0 },
        pinned: null,
        bg: { shown: [], hiddenCount: 0, runningCount: 0, finishedCount: 0, rowCount: 0 },
        reserved: 0,
      };
    }
    const totalTrayBudget = Math.max(0, termRows - 7);
    let queued = { shown: [], hiddenCount: 0, steerCount: 0, queueCount: 0, rowCount: 0 };
    if (queuedItems.length && totalTrayBudget >= 2) {
      const hasPinned = Boolean(pinnedBgOutput?.job);
      const hasActiveBg = !hasPinned && backgroundJobs.some(
        j => j.status === 'running' || (j.endedAt && now - j.endedAt < recentFinishedTtlMs),
      );
      let minBgRows = 0;
      if (hasPinned) {
        const otherCount = backgroundJobs.filter(j => j.id !== pinnedBgOutput.job.id).length;
        minBgRows = 2 + (otherCount > 0 ? 1 : 0);
      } else if (hasActiveBg) {
        minBgRows = 2;
      }
      const queuedBudget = minBgRows > 0 && totalTrayBudget >= 2 + minBgRows
        ? Math.min(7, totalTrayBudget - minBgRows)
        : Math.min(7, totalTrayBudget);
      queued = visibleQueuedItems(queuedBudget);
    }
    const effectiveTermRows = termRows - queued.rowCount;
    const pinned = visiblePinnedLayout(effectiveTermRows);
    if (pinned) {
      return {
        queued,
        pinned,
        bg: { shown: [], hiddenCount: 0, runningCount: 0, finishedCount: 0, rowCount: 0 },
        reserved: queued.rowCount + pinned.reserved,
      };
    }
    const bg = visibleBgJobs(effectiveTermRows, now);
    const bgReserved = bg.shown.length ? 2 + bg.rowCount : 1;
    return {
      queued,
      pinned: null,
      bg,
      reserved: queued.rowCount + bgReserved,
    };
  }

  function desiredReservedRows(termRows, now = Date.now()) {
    return computeTrayLayout(termRows, now).reserved;
  }

  function syncBgTicker() {
    const now = Date.now();
    const anyActive = !closed && !displaySuspended && rows > 0 && (
      backgroundJobs.some(j => j.status === 'running' || (j.endedAt && now - j.endedAt < recentFinishedTtlMs)) ||
      pinnedBgOutput?.job?.status === 'running'
    );
    if (anyActive && !bgTickTimer) {
      bgTickTimer = setInterval(() => {
        if (!closed && !displaySuspended && rows > 0) draw(false);
      }, 1000);
      bgTickTimer.unref?.();
    } else if (!anyActive && bgTickTimer) {
      clearInterval(bgTickTimer);
      bgTickTimer = null;
    }
  }

  function styleBadge(text, active, boldFn, softFn) {
    if (active) return boldFn(text);
    const spaceIdx = text.indexOf(' ');
    return spaceIdx > 0
      ? boldFn(text.slice(0, spaceIdx)) + softFn(text.slice(spaceIdx))
      : boldFn(text);
  }

  function styleContextBarSegment(seg) {
    const match = seg.match(/^(Context  |ctx )?(━*)(─*)$/);
    if (!match) return style.muted(seg);
    const [, label = '', filled = '', empty = ''] = match;
    const fillColor = filled.length >= 8
      ? style.error
      : filled.length >= 5
        ? style.amber
        : style.success;
    return (label ? style.muted(label) : '')
      + (filled ? fillColor(filled) : '')
      + (empty ? style.muted(empty) : '');
  }

  function stylePlanBarSegment(seg) {
    const match = seg.match(/^(Plan\s+)(?:(━*)(─*)(\s+))?(\d+%)$/);
    if (!match) return style.muted(seg);
    const [, label, filled = '', empty = '', gap = '', pct] = match;
    return style.accent(label.trimEnd()) + label.slice(label.trimEnd().length)
      + (filled ? style.mint(filled) : '')
      + (empty ? style.muted(empty) : '')
      + gap
      + style.mint(pct);
  }

  function styleBarSegment(seg, index) {
    if (!seg) return '';
    if (telegram && seg === telegram) {
      return styleBadge(seg, telegramActive, style.telegram, style.telegramSoft);
    }
    if (reviewer && seg === reviewer) {
      return styleBadge(seg, reviewerActive, style.reviewer, style.reviewerSoft);
    }
    if (model && seg === model) {
      return style.sky(seg);
    }
    if (/^Plan\s+(?:[━─]{10}\s+)?\d+%$/.test(seg)) {
      return stylePlanBarSegment(seg);
    }
    if (/^(?:Context  |ctx )?[━─]{10}$/.test(seg)) {
      return styleContextBarSegment(seg);
    }
    if (seg.startsWith('effort: ')) {
      const level = seg.slice('effort: '.length);
      const levelStyled = level === 'high'
        ? style.amber(level)
        : level === 'medium'
          ? style.violet(level)
          : style.muted(level);
      return style.muted('effort: ') + levelStyled;
    }
    if (/^~?\$\d/.test(seg)) {
      return style.mint(seg);
    }
    if (/^[↑↓]/.test(seg)) {
      return style.slate(seg);
    }
    if (seg === 'Ready') {
      return style.success(seg);
    }
    if (seg === 'auto') {
      return style.muted(seg);
    }
    if (phase && (seg === phase || phase.includes(seg))) {
      return style.attention(seg);
    }
    if (index === 0 && workspace) {
      return style.slate(seg);
    }
    return style.muted(seg);
  }

  function styleBarLine(line) {
    const parts = line.split(/(\s+·\s+)/);
    let out = '';
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (!part) continue;
      out += i % 2 === 1 ? style.muted(part) : styleBarSegment(part, i);
    }
    return out;
  }

  function updateScrollRegion(nextReserved) {
    if (!rows || nextReserved === reservedRows) return;
    const prevReserved = reservedRows;
    reservedRows = nextReserved;
    if (nextReserved > prevReserved) {
      const delta = nextReserved - prevReserved;
      output.write(`${'\x1bD'.repeat(delta)}\x1b[${delta}A\x1b7\x1b[1;${rows - nextReserved}r\x1b8`);
    } else {
      let eraseOld = '';
      const oldTop = rows - prevReserved + 1;
      const newTop = rows - nextReserved + 1;
      for (let r = oldTop; r < newTop; r++) {
        eraseOld += `\x1b[${r};1H\x1b[2K`;
      }
      output.write(`\x1b7\x1b[1;${rows - nextReserved}r${eraseOld}\x1b8`);
    }
    rendered = undefined;
  }

  function formatPinnedDivider(job, width, now) {
    const status = String(job?.status || 'running');
    const dot = status === 'running'
      ? style.success('●')
      : status === 'exited'
        ? style.muted('✓')
        : status === 'failed'
          ? style.error('!')
          : style.muted('■');
    const endRef = status === 'running' ? now : (job?.endedAt || now);
    const clock = `[${formatElapsedClock(endRef - (job?.startedAt || now))}]`;
    const statusWord = status === 'running'
      ? 'live'
      : status === 'exited'
        ? (job?.exitCode != null ? `exit ${job.exitCode}` : 'done')
        : status === 'failed'
          ? (job?.exitCode != null ? `exit ${job.exitCode}` : 'failed')
          : 'stopped';
    const cmdSingle = String(job?.command || '').replace(/\s+/g, ' ').trim();
    const rightHint = width >= 66 ? 'Ctrl+O watch · /bg unpin' : (width >= 44 ? 'Ctrl+O watch' : '');
    const rightPlain = rightHint ? ` ${rightHint} ──` : ' ──';
    const leftPrefixPlain = `── ● ${job.id} ${clock} `;
    const suffixPlain = ` · ${statusWord}`;
    const cmdBudget = Math.max(0, width - leftPrefixPlain.length - suffixPlain.length - rightPlain.length - 1);
    const cmdPart = cmdBudget >= 6 ? fitPlain(cmdSingle, cmdBudget) : '';
    const leftStyled = `${style.muted('──')} ${dot} ${style.accent(job.id)} ${style.muted(clock)}${cmdPart ? ' ' + style.muted(cmdPart) : ''}${style.muted(' · ')}${status === 'running' ? style.success(statusWord) : (status === 'failed' ? style.error(statusWord) : style.muted(statusWord))}`;
    const leftWidth = displayWidth(leftStyled);
    const rightStyled = rightHint ? ` ${style.muted(rightHint)} ${style.muted('──')}` : ` ${style.muted('──')}`;
    const rightWidth = displayWidth(rightStyled);
    const fill = Math.max(1, width - leftWidth - rightWidth - 1);
    return `${leftStyled} ${style.muted('─'.repeat(fill))}${rightStyled}`;
  }

  function formatQueuedTrayDivider(width, { steerCount = 0, queueCount = 0 } = {}) {
    const parts = [];
    if (steerCount > 0) parts.push(style.accent(`${steerCount} steer`));
    if (queueCount > 0) parts.push((style.amber ? style.amber : style.attention)(`${queueCount} waiting`));
    const hint = queueCount > 0
      ? (width >= 56 ? ' (/queue clear)' : (width >= 42 ? ' (/queue)' : ''))
      : '';
    const title = `${style.muted('──')} ${style.slate ? style.slate('queued') : style.muted('queued')}${parts.length ? style.muted(' · ') + parts.join(style.muted(' · ')) : ''}${hint ? style.muted(hint) : ''}`;
    const titleW = displayWidth(title);
    if (titleW + 2 >= width) return style.muted('─'.repeat(Math.max(1, width)));
    const fill = Math.max(1, width - titleW - 1);
    return `${title} ${style.muted('─'.repeat(fill))}`;
  }

  function formatBgTrayDivider(width, { runningCount = 0, failedCount = 0 } = {}) {
    const parts = [];
    if (runningCount > 0) parts.push(style.success(`${runningCount} running`));
    if (failedCount > 0) parts.push(style.error(`${failedCount} failed`));
    const hint = width >= 54 ? ' (/bg · Ctrl+O)' : (width >= 40 ? ' (/bg)' : '');
    const title = `${style.muted('──')} ${style.slate ? style.slate('background') : style.muted('background')}${parts.length ? style.muted(' · ') + parts.join(style.muted(' · ')) : ''}${hint ? style.muted(hint) : ''}`;
    const titleW = displayWidth(title);
    if (titleW + 2 >= width) return style.muted('─'.repeat(Math.max(1, width)));
    const fill = Math.max(1, width - titleW - 1);
    return `${title} ${style.muted('─'.repeat(fill))}`;
  }

  function buildFrame(force = false) {
    if (!rows || displaySuspended) return '';
    const now = Date.now();
    const tray = computeTrayLayout(rows, now);
    if (tray.reserved !== reservedRows) {
      updateScrollRegion(tray.reserved);
    }
    const width = Math.max(0, output.columns - 1);
    const line = statusLine(context, { phase, model, effort, usage, reviewer, telegram, plan: planProgress, workspace, contextLimit, width });

    if (reservedRows <= 1) {
      const planKey = planProgress?.running ? `${planProgress.done}/${planProgress.total}/${planProgress.percent}` : '';
      const cacheKey = `${reviewerActive ? '1' : '0'}:${reviewer}:${telegramActive ? '1' : '0'}:${telegram}:${planKey}:${line}`;
      if (force || cacheKey !== rendered) {
        rendered = cacheKey;
        return `\x1b7\x1b[${rows};1H\x1b[0m\x1b[2K` + styleBarLine(line) + '\x1b8';
      }
      return '';
    }

    const trayLines = [];
    if (tray.queued.shown.length) {
      trayLines.push(formatQueuedTrayDivider(width, tray.queued));
      let queuePos = 0;
      for (const item of tray.queued.shown) {
        if (item?.kind !== 'steer') queuePos++;
        trayLines.push(formatQueuedItemLine(item, { width, style, position: queuePos }));
      }
      if (tray.queued.hiddenCount > 0) {
        const overflowText = `… +${tray.queued.hiddenCount} more queued (/queue)`;
        trayLines.push('  ' + style.muted(fitPlain(overflowText, Math.max(8, width - 2))));
      }
    }

    if (tray.pinned) {
      const pinned = tray.pinned;
      trayLines.push(formatPinnedDivider(pinned.job, width, now));
      const contentWidth = Math.max(8, width - 2);
      if (pinned.shownLines.length) {
        for (const outLine of pinned.shownLines) {
          const wrapped = wrapAnsiLine(String(outLine), contentWidth);
          const first = wrapped[0] ?? '';
          const clipped = wrapped.length > 1 ? fitPlain(stripVTControlCharacters(String(outLine)), contentWidth) : first;
          trayLines.push('  ' + clipped + '\x1b[0m');
        }
      } else {
        const emptyText = pinned.job.status === 'running'
          ? 'Waiting for terminal output…'
          : '(no output captured)';
        trayLines.push('  ' + style.muted(fitPlain(emptyText, contentWidth)));
      }
      if (pinned.otherJobsCount > 0) {
        trayLines.push('  ' + style.muted(`… +${pinned.otherJobsCount} other background ${pinned.otherJobsCount === 1 ? 'process' : 'processes'} (/bg · Ctrl+O)`));
      }
    } else if (tray.bg.shown.length) {
      const { shown, hiddenCount, runningCount, failedCount } = tray.bg;
      trayLines.push(formatBgTrayDivider(width, { runningCount, failedCount }));
      for (const { job, showChart } of shown) {
        trayLines.push(formatBackgroundJobLine(job, { width, style, now }));
        if (showChart) {
          const chartLine = formatTrainingSparklineLine(job.training, { width, style });
          if (chartLine) trayLines.push(chartLine);
        }
      }
      if (hiddenCount > 0) {
        const shownRunning = shown.filter(x => x.job.status === 'running').length;
        const hiddenRunning = Math.max(0, runningCount - shownRunning);
        const moreLabel = hiddenRunning === hiddenCount ? 'running' : 'active';
        trayLines.push('  ' + style.muted(`… +${hiddenCount} more ${moreLabel} (/bg · Ctrl+O)`));
      }
    }
    trayLines.push(styleBarLine(line));

    const startRow = rows - reservedRows + 1;
    let frameSeq = '\x1b7';
    for (let i = 0; i < trayLines.length && startRow + i <= rows; i++) {
      frameSeq += `\x1b[${startRow + i};1H\x1b[0m\x1b[2K${trayLines[i]}`;
    }
    frameSeq += '\x1b8';
    const cacheKey = `${reservedRows}:${frameSeq}`;
    if (force || cacheKey !== rendered) {
      rendered = cacheKey;
      return frameSeq;
    }
    return '';
  }

  function draw(force = false) {
    const seq = buildFrame(force);
    if (seq) output.write(seq);
  }

  // Readline erases to the end of the screen when it redraws an edited line.
  // Erasure ignores scrolling margins, so coalesce the footer repaint into the
  // same single write (avoiding split SSH packets that flash the footer blank).
  let captureBuf = null;
  const editorOutput = new Writable({
    decodeStrings: false,
    write(chunk, encoding, done) {
      if (captureBuf !== null) {
        captureBuf.push(chunk);
        done();
        return;
      }
      if (!displaySuspended && chunk.includes('\x1b[0J')) {
        const footerSeq = buildFrame(true);
        output.write(footerSeq ? chunk + footerSeq : chunk);
      } else {
        output.write(chunk);
      }
      done();
    },
  });
  editorOutput.capture = fn => {
    const prev = captureBuf;
    const local = [];
    captureBuf = local;
    try {
      fn();
    } finally {
      captureBuf = prev;
    }
    return local.join('');
  };
  Object.defineProperty(editorOutput, 'columns', { get: () => output.columns });

  function release() {
    if (bgTickTimer) {
      clearInterval(bgTickTimer);
      bgTickTimer = null;
    }
    if (!rows) return;
    let erase = '';
    const count = Math.max(1, reservedRows);
    const top = Math.max(1, rows - count + 1);
    for (let r = top; r <= Math.min(rows, output.rows); r++) {
      erase += `\x1b[${r};1H\x1b[2K`;
    }
    output.write('\x1b7\x1b[r' + erase + '\x1b8');
    rows = 0;
    reservedRows = 0;
    rendered = undefined;
  }
  function layout() {
    release();
    if (displaySuspended) return;
    if (output.rows >= 3 && output.columns >= 2) {
      rows = output.rows;
      reservedRows = desiredReservedRows(rows);
      // IND followed by cursor-up makes room if the cursor is on the last row,
      // and preserves its column even in the middle of a multiline prompt.
      const push = '\x1bD'.repeat(reservedRows) + (reservedRows === 1 ? '\x1b[A' : `\x1b[${reservedRows}A`);
      output.write(`${push}\x1b7\x1b[1;${rows - reservedRows}r\x1b8`);
      draw(true);
      syncBgTicker();
    }
    editorOutput.emit('resize');
  }

  function suspendDisplay() {
    if (displaySuspended) return;
    displaySuspended = true;
    release();
  }
  function resumeDisplay() {
    if (!displaySuspended) return;
    displaySuspended = false;
    if (!closed) layout();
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
    if (!displaySuspended) layout();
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
    suspendDisplay,
    resumeDisplay,
    repaint() { if (!displaySuspended) draw(true); },
    get pinned() { return rows > 0 && !displaySuspended; },
    get canShowQueuedTray() { return rows >= 9 && !displaySuspended; },
    get reservedRows() { return reservedRows; },
    update(nextContext, nextPhase = phase, nextMeta = {}) {
      context = nextContext;
      phase = nextPhase;
      if (nextMeta.model !== undefined) model = nextMeta.model;
      if (nextMeta.effort !== undefined) effort = nextMeta.effort;
      if (nextMeta.usage !== undefined) usage = nextMeta.usage;
      if (nextMeta.reviewer !== undefined) reviewer = nextMeta.reviewer;
      if (nextMeta.reviewerActive !== undefined) reviewerActive = Boolean(nextMeta.reviewerActive);
      if (nextMeta.telegram !== undefined) telegram = nextMeta.telegram;
      if (nextMeta.telegramActive !== undefined) telegramActive = Boolean(nextMeta.telegramActive);
      if (nextMeta.plan !== undefined) planProgress = nextMeta.plan || null;
      if (nextMeta.workspace !== undefined) workspace = nextMeta.workspace || '';
      if (nextMeta.contextLimit !== undefined) contextLimit = nextMeta.contextLimit;
      if (nextMeta.backgroundJobs !== undefined) {
        backgroundJobs = Array.isArray(nextMeta.backgroundJobs) ? nextMeta.backgroundJobs : [];
        syncBgTicker();
      }
      if (nextMeta.pinnedBgOutput !== undefined) {
        pinnedBgOutput = nextMeta.pinnedBgOutput || null;
        syncBgTicker();
      }
      if (nextMeta.queuedItems !== undefined) {
        queuedItems = Array.isArray(nextMeta.queuedItems) ? nextMeta.queuedItems : [];
      }
      if (!displaySuspended) draw();
    },
  };
}

const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const EMOJI_PRES_RE = /\p{Emoji_Presentation}/u;
const ZERO_WIDTH_CLUSTER_RE = /^[\p{Mn}\p{Me}\p{Cf}\u0000-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufe00-\ufe0f\ufeff]+$/u;

function isEastAsianWide(cp) {
  return cp >= 0x1100 && (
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
  );
}

function graphemeWidth(seg) {
  if (!seg) return 0;
  if (seg.length === 1) {
    const code = seg.charCodeAt(0);
    if (code >= 0x20 && code <= 0x7e) return 1;
  }
  if (ZERO_WIDTH_CLUSTER_RE.test(seg)) return 0;
  if (seg.includes('\uFE0E')) return 1;
  if (seg.includes('\uFE0F') || seg.includes('\u20E3') || EMOJI_PRES_RE.test(seg)) return 2;
  const cp = seg.codePointAt(0);
  if (cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f)) return 0;
  let w = isEastAsianWide(cp) ? 2 : 1;
  // Halfwidth Katakana (semi-)voiced sound marks (U+FF9E, U+FF9F) are grouped by Intl.Segmenter
  // as Extend code points, but occupy 1 full terminal column each (matching Node readline).
  if (seg.length > 1) {
    const firstLen = cp > 0xffff ? 2 : 1;
    for (let i = firstLen; i < seg.length; i++) {
      const code = seg.charCodeAt(i);
      if (code === 0xff9e || code === 0xff9f) w += 1;
    }
  }
  return w;
}

export function displayWidth(text) {
  const plain = stripVTControlCharacters(String(text ?? ''));
  if (!plain) return 0;
  if (!/[^\x20-\x7e]/.test(plain)) return plain.length;
  let width = 0;
  for (const { segment } of GRAPHEME_SEGMENTER.segment(plain)) {
    if (segment === '\t') {
      width += 8 - (width % 8);
      continue;
    }
    width += graphemeWidth(segment);
  }
  return width;
}

function visualRows(text, columns) {
  const cols = Math.max(1, columns || 80);
  if (!text) return 1;
  return Math.max(1, Math.ceil(displayWidth(text) / cols));
}

function decodeExtendedKey(codepoint, shiftedCodepoint, modParam, eventType) {
  // Kitty event types: 1 = press, 2 = repeat, 3 = release (ignore releases).
  if (eventType === 3) return '';
  const mods = Math.max(0, (modParam || 1) - 1) & 0x0f; // 1=Shift, 2=Alt, 4=Ctrl, 8=Super
  const hasShift = Boolean(mods & 1);
  const hasAlt = Boolean(mods & 2);
  const hasCtrl = Boolean(mods & 4);

  // Enter / Return (13): Shift+Enter, Alt+Enter, or Ctrl+Enter -> newline sentinel (\x1b\r).
  if (codepoint === 13) {
    return (hasShift || hasAlt || hasCtrl) ? '\x1b\r' : '\r';
  }
  // Escape (27): preserve unambiguous Kitty Esc sequence so it never fuses with following chars.
  if (codepoint === 27 && !hasCtrl && !hasAlt && !hasShift) {
    return '\x1b[27u';
  }
  // Tab (9)
  if (codepoint === 9) {
    if (hasShift && !hasCtrl && !hasAlt) return '\x1b[Z';
    if (!hasCtrl && !hasAlt) return '\t';
  }
  // Backspace (127 or 8)
  if (codepoint === 127 || codepoint === 8) {
    if (hasAlt && !hasCtrl) return '\x1b\x7f';
    if (hasCtrl && !hasAlt) return '\x17';
    return '\x7f';
  }
  // Ctrl+key combinations (e.g. Ctrl+C -> \x03, Ctrl+D -> \x04, Ctrl+A -> \x01, Ctrl+J -> \n)
  if (hasCtrl) {
    let ctrlByte = null;
    if ((codepoint >= 97 && codepoint <= 122) || (codepoint >= 65 && codepoint <= 90)) {
      ctrlByte = String.fromCharCode(codepoint & 0x1f);
    } else if (codepoint === 64 || codepoint === 32) {
      ctrlByte = '\x00';
    } else if (codepoint >= 91 && codepoint <= 95) {
      ctrlByte = String.fromCharCode(codepoint - 64);
    }
    if (ctrlByte !== null) {
      return hasAlt ? '\x1b' + ctrlByte : ctrlByte;
    }
  }
  // Alt/Meta + printable ASCII (e.g. Alt+B, Alt+F, Alt+D)
  if (hasAlt && !hasCtrl && codepoint >= 32 && codepoint <= 126) {
    const ch = hasShift && shiftedCodepoint && shiftedCodepoint >= 32 && shiftedCodepoint <= 0x10ffff
      ? String.fromCodePoint(shiftedCodepoint)
      : (hasShift && codepoint >= 97 && codepoint <= 122)
        ? String.fromCharCode(codepoint - 32)
        : String.fromCharCode(codepoint);
    return '\x1b' + ch;
  }
  // Unmodified or Shift + printable Unicode character
  if (!hasCtrl && !hasAlt && codepoint >= 32 && codepoint <= 0x10ffff) {
    if (hasShift && shiftedCodepoint && shiftedCodepoint >= 32 && shiftedCodepoint <= 0x10ffff) {
      return String.fromCodePoint(shiftedCodepoint);
    }
    if (hasShift && codepoint >= 97 && codepoint <= 122) {
      return String.fromCharCode(codepoint - 32);
    }
    return String.fromCodePoint(codepoint);
  }
  return null;
}

const pasteStartSeq = '\x1b[200~';
const pasteEndSeq = '\x1b[201~';

function trailingPrefixLength(text, marker) {
  const max = Math.min(text.length, marker.length - 1);
  for (let len = max; len >= 1; len--) {
    if (text.endsWith(marker.slice(0, len))) return len;
  }
  return 0;
}

export function createExtendedKeyNormalizer({ onData, timeoutMs = 50 } = {}) {
  let pending = '';
  let inPaste = false;
  let flushTimer = null;

  function clearTimer() {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
  }

  function emit(text) {
    if (text) onData(text);
  }

  function flushPending() {
    clearTimer();
    if (!pending) return;
    const leftover = pending;
    pending = '';
    emit(leftover);
  }

  function scheduleFlush() {
    clearTimer();
    flushTimer = setTimeout(flushPending, Math.max(10, timeoutMs));
    flushTimer.unref?.();
  }

  function write(chunk) {
    clearTimer();
    let buf = pending + String(chunk ?? '');
    pending = '';

    while (buf.length > 0) {
      if (inPaste) {
        const endIdx = buf.indexOf(pasteEndSeq);
        if (endIdx !== -1) {
          emit(buf.slice(0, endIdx + pasteEndSeq.length));
          buf = buf.slice(endIdx + pasteEndSeq.length);
          inPaste = false;
          continue;
        }
        const hold = trailingPrefixLength(buf, pasteEndSeq);
        if (hold > 0) {
          emit(buf.slice(0, buf.length - hold));
          pending = buf.slice(buf.length - hold);
          scheduleFlush();
        } else {
          emit(buf);
        }
        break;
      }

      const escIdx = buf.indexOf('\x1b');
      if (escIdx === -1) {
        emit(buf);
        break;
      }
      if (escIdx > 0) {
        emit(buf.slice(0, escIdx));
        buf = buf.slice(escIdx);
      }

      // Standalone Esc at end of chunk: pass through immediately (no extra Esc latency).
      if (buf.length === 1) {
        emit('\x1b');
        break;
      }

      if (buf[1] !== '[') {
        emit(buf.slice(0, 2));
        buf = buf.slice(2);
        continue;
      }

      if (buf.startsWith(pasteStartSeq)) {
        emit(pasteStartSeq);
        buf = buf.slice(pasteStartSeq.length);
        inPaste = true;
        continue;
      }

      // Incomplete numeric CSI sequence split across chunks (e.g. "\x1b[13;" or "\x1b[27;2;").
      if (/^\x1b\[[0-9:;]*$/.test(buf) && buf.length < 32) {
        pending = buf;
        scheduleFlush();
        break;
      }

      // Kitty CSI u: \x1b[codepoint(:shifted)?(:base)?(;modifiers(:eventType)?)?u
      const csiU = buf.match(/^\x1b\[(\d+)(?::(\d*))?(?::\d*)?(?:;(\d+)(?::(\d+))?)?u/);
      if (csiU) {
        const cp = Number(csiU[1]);
        const shiftedCp = csiU[2] ? Number(csiU[2]) : 0;
        const modParam = csiU[3] ? Number(csiU[3]) : 1;
        const eventType = csiU[4] ? Number(csiU[4]) : 1;
        const decoded = decodeExtendedKey(cp, shiftedCp, modParam, eventType);
        emit(decoded !== null ? decoded : csiU[0]);
        buf = buf.slice(csiU[0].length);
        continue;
      }

      // xterm modifyOtherKeys: \x1b[27;modifiers;codepoint~
      const mok = buf.match(/^\x1b\[27;(\d+);(\d+)~/);
      if (mok) {
        const decoded = decodeExtendedKey(Number(mok[2]), 0, Number(mok[1]), 1);
        emit(decoded !== null ? decoded : mok[0]);
        buf = buf.slice(mok[0].length);
        continue;
      }

      // Any other complete CSI sequence (arrows, Home/End, Delete, etc.): pass through unchanged.
      const otherCsi = buf.match(/^\x1b\[[0-?]*[ -/]*[@-~]/);
      if (otherCsi) {
        emit(otherCsi[0]);
        buf = buf.slice(otherCsi[0].length);
        continue;
      }

      // Incomplete non-numeric CSI prefix (e.g. "\x1b[?200"): wait briefly for rest of sequence.
      if (/^\x1b\[[0-?]*[ -/]*$/.test(buf) && buf.length < 32) {
        pending = buf;
        scheduleFlush();
        break;
      }

      // Unrecognized escape byte: emit Esc and advance so we can never stall.
      emit('\x1b');
      buf = buf.slice(1);
    }
  }

  function reset() {
    clearTimer();
    pending = '';
    inPaste = false;
  }

  return { write, flush: flushPending, reset };
}

export const cliCommandSpecs = [
  { cmd: '/status', hasArgs: false, description: 'session, queue, usage, plan & audit status' },
  { cmd: '/stats', hasArgs: true, subcommands: ['today', '7d', '30d', '12w', 'all'], subArgs: { today: ['tokens', 'cost', 'turns', 'tools', 'samples'], '7d': ['tokens', 'cost', 'turns', 'tools', 'samples'], '30d': ['tokens', 'cost', 'turns', 'tools', 'samples'], '12w': ['tokens', 'cost', 'turns', 'tools', 'samples'], all: ['tokens', 'cost', 'turns', 'tools', 'samples'] }, description: 'usage stats in a GitHub chart' },
  { cmd: '/version', hasArgs: false, description: 'Neon version and runtime info' },
  { cmd: '/effort', hasArgs: true, subcommands: ['default', 'minimal', 'low', 'medium', 'high'], description: 'show or set thinking effort' },
  { cmd: '/auto', hasArgs: true, subcommands: ['on', 'off'], description: 'toggle shell auto-approval' },
  { cmd: '/steer', hasArgs: true, description: 'inject live guidance into the running turn' },
  { cmd: '/undo', hasArgs: false, description: 'revert file changes from the last turn' },
  { cmd: '/bg', hasArgs: true, subcommands: ['list', 'watch', 'pin', 'unpin', 'logs', 'stop', 'clear'], argSubcommands: new Set(['watch', 'pin', 'logs', 'stop']), description: 'manage background processes' },
  { cmd: '/update', hasArgs: true, subcommands: ['check', 'apply'], description: 'check or install upstream release' },
  { cmd: '/queue', hasArgs: true, subcommands: ['clear'], description: 'show, clear, or add queued follow-ups' },
  { cmd: '/expand', hasArgs: true, subcommands: ['list'], description: 'expand a collapsed shell command' },
  { cmd: '/review', hasArgs: true, subcommands: ['apply', 'auto', 'rounds', 'codex', 'api', 'on', 'off', 'changes', 'always', 'manual', 'status', 'reset'], subArgs: { auto: ['on', 'off', 'issues', 'all'] }, argSubcommands: new Set(['auto', 'rounds']), description: 'Codex/API code reviewer' },
  { cmd: '/telegram', hasArgs: true, subcommands: ['on', 'off', 'status'], description: 'connect or disconnect Telegram relay' },
  { cmd: '/plan', hasArgs: true, subcommands: ['status', 'run', 'pause', 'edit', 'clear', 'auto', 'new'], subArgs: { auto: ['on', 'ask', 'off'] }, argSubcommands: new Set(['edit', 'auto', 'new']), description: 'draft or execute overnight action plan' },
  { cmd: '/audit', hasArgs: true, subcommands: ['status', 'on', 'off', 'tag', 'note', 'export'], subArgs: { export: ['trajectories', 'shell', 'edit-steps', 'preference'], tag: ['good', 'bad'] }, argSubcommands: new Set(['tag', 'note', 'export']), description: 'inspect, tag, or export audit log' },
  { cmd: '/compact', hasArgs: true, description: 'summarize conversation history' },
  { cmd: '/resume', hasArgs: true, subcommands: ['latest', 'list', 'all'], description: 'list or resume a previous session' },
  { cmd: '/cancel', hasArgs: false, description: 'cancel active turn and clear queue' },
  { cmd: '/voice', hasArgs: true, description: 'record a voice message' },
  { cmd: '/clear', hasArgs: false, description: 'clear screen and reset conversation' },
  { cmd: '/exit', hasArgs: false, description: 'end the session' },
  { cmd: '/help', hasArgs: false, description: 'show commands' },
];

function longestCommonPrefix(items) {
  if (!items.length) return '';
  let prefix = items[0];
  for (let i = 1; i < items.length; i++) {
    const s = items[i];
    let j = 0;
    while (j < prefix.length && j < s.length && prefix[j].toLowerCase() === s[j].toLowerCase()) j++;
    prefix = prefix.slice(0, j);
    if (!prefix) break;
  }
  return prefix;
}

export function completeSlashCommand(line, { getDynamicArgs = null } = {}) {
  const raw = String(line ?? '');
  if (!raw.startsWith('/') || raw.includes('\n')) return null;

  const hasTrailingSpace = /\s$/.test(raw);
  const tokens = raw.trim().split(/\s+/).filter(Boolean);
  if (!tokens.length) return null;

  // 1. Completing the command name itself (e.g. "/", "/pl", "/re")
  if (tokens.length === 1 && !hasTrailingSpace) {
    const prefix = tokens[0].toLowerCase();
    const matches = cliCommandSpecs.filter(s => s.cmd.startsWith(prefix));
    if (!matches.length) return null;
    const candidates = matches.map(s => ({
      value: s.hasArgs ? `${s.cmd} ` : s.cmd,
      label: s.cmd,
      description: s.description,
      subcommands: s.subcommands || [],
    }));
    const lcp = longestCommonPrefix(matches.map(s => s.cmd));
    return {
      kind: 'command',
      typed: raw,
      lcp: matches.length === 1 ? candidates[0].value : (lcp.length > raw.length ? lcp : null),
      candidates,
    };
  }

  const spec = cliCommandSpecs.find(s => s.cmd === tokens[0].toLowerCase());
  if (!spec) return null;

  // 2. Completing a 2nd token (subcommand)
  if ((tokens.length === 1 && hasTrailingSpace) || (tokens.length === 2 && !hasTrailingSpace)) {
    const subs = spec.subcommands || [];
    if (!subs.length) return null;
    const partial = (tokens.length === 2 ? tokens[1] : '').toLowerCase();
    const matches = subs.filter(sub => sub.toLowerCase().startsWith(partial));
    if (!matches.length) return null;
    const candidates = matches.map(sub => ({
      value: `${spec.cmd} ${sub}${spec.argSubcommands?.has(sub) ? ' ' : ''}`,
      label: sub,
      description: '',
    }));
    const fullPrefix = `${spec.cmd} ${longestCommonPrefix(matches)}`;
    return {
      kind: 'subcommand',
      command: spec.cmd,
      typed: raw,
      lcp: matches.length === 1 ? candidates[0].value : (fullPrefix.length > raw.length ? fullPrefix : null),
      candidates,
    };
  }

  // 3. Completing a 3rd token (nested subcommand options or dynamic args like bg job IDs)
  if ((tokens.length === 2 && hasTrailingSpace) || (tokens.length === 3 && !hasTrailingSpace)) {
    const sub = tokens[1].toLowerCase();
    const staticOpts = spec.subArgs?.[sub] || [];
    const dynamicOpts = typeof getDynamicArgs === 'function' ? (getDynamicArgs(spec.cmd, sub) || []) : [];
    const pool = [...new Set([...staticOpts, ...dynamicOpts].map(String).filter(Boolean))];
    if (!pool.length) return null;
    const partial = (tokens.length === 3 ? tokens[2] : '').toLowerCase();
    const matches = pool.filter(opt => opt.toLowerCase().startsWith(partial));
    if (!matches.length) return null;
    const candidates = matches.map(opt => ({
      value: `${spec.cmd} ${sub} ${opt}`,
      label: opt,
      description: '',
    }));
    const fullPrefix = `${spec.cmd} ${sub} ${longestCommonPrefix(matches)}`;
    return {
      kind: 'arg',
      command: `${spec.cmd} ${sub}`,
      typed: raw,
      lcp: matches.length === 1 ? candidates[0].value : (fullPrefix.length > raw.length ? fullPrefix : null),
      candidates,
    };
  }

  return null;
}

export function formatSlashSuggestionsLine(candidates, activeIndex = -1, { width = 80, style = ui, prefixLabel = '' } = {}) {
  if (!candidates?.length) return '';
  const maxWidth = Math.max(24, Number(width) || 80);
  const hint = candidates.length > 1 ? '  (Tab)' : '';
  const lead = prefixLabel ? style.muted(`${prefixLabel}: `) : '';
  const leadW = 2 + (prefixLabel ? prefixLabel.length + 2 : 0);
  const budget = Math.max(12, maxWidth - leadW - hint.length);

  // Rotate window around activeIndex so the highlighted item is always visible
  const start = activeIndex >= 0 ? Math.max(0, Math.min(activeIndex, candidates.length - 1)) : 0;
  let windowStart = 0;
  if (activeIndex >= 0) {
    let acc = 0;
    for (let i = 0; i <= activeIndex; i++) {
      acc += candidates[i].label.length + (i > 0 ? 3 : 0);
    }
    if (acc > budget) {
      windowStart = Math.max(0, start - 1);
    }
  }

  const parts = [];
  let used = 0;
  let hidden = 0;
  for (let i = windowStart; i < candidates.length; i++) {
    const label = candidates[i].label;
    const sepW = parts.length ? 3 : 0;
    if (parts.length && used + sepW + label.length > budget - 6) {
      hidden = candidates.length - i;
      break;
    }
    const styled = i === activeIndex
      ? (style.accent ? style.accent(label) : label)
      : (style.slate ? style.slate(label) : style.muted(label));
    parts.push(styled);
    used += sepW + label.length;
  }
  const suffix = hidden > 0 ? style.muted(` +${hidden}`) : '';
  const activeDesc = activeIndex >= 0 && candidates[activeIndex]?.description && candidates.length <= 4
    ? (() => {
        const desc = ` — ${candidates[activeIndex].description}`;
        return used + desc.length + hint.length <= budget ? style.muted(desc) : '';
      })()
    : '';
  return `  ${lead}${parts.join(style.muted(' · '))}${suffix}${activeDesc}${style.muted(hint)}`;
}

export function createChatInput(input, output, {
  editorOutput = output,
  inputBackground = undefined,
  onEscape = null,
  onBgWatch = null,
  onTab = null,
  onNonTabKey = null,
  history = [],
  historySize = 500,
  escapeCodeTimeout = 100,
  sanitize = display,
} = {}) {
  if (!input.isTTY) return null;
  if (!output.isTTY || process.env.TERM === 'dumb') {
    return createInterface({ input, output, history, historySize });
  }

  const resolvedInputBg = inputBackground === false
    ? ''
    : typeof inputBackground === 'string'
      ? inputBackground
      : inputBackgroundCode(output);

  let rl = null;
  let rlOutput = editorOutput;
  let onEditorResize = null;
  let observedMultilinePrefix = '';
  if (resolvedInputBg) {
    let expectRefreshBody = false;
    let expectWrapSpace = false;
    const styledOutput = new Writable({
      decodeStrings: false,
      write(chunk, _encoding, done) {
        const str = String(chunk);
        if (!str) {
          editorOutput.write(str);
          done();
          return;
        }
        const cols = editorOutput.columns || output.columns || 80;
        // Readline _refreshLine emits \x1b[0J (or \x1b[2K/\x1b[K) right before printing "<prompt><line>".
        // Handle both separate writes (Node.js) and combined single-chunk writes (e.g. Bun).
        const eraseMatch = str.match(/^((?:\x1b\[[0-9;?]*[A-Za-z]|\r)*?\x1b\[(?:0?J|[02]?K))([\s\S]*)$/);
        if (eraseMatch) {
          const [, prefix, rest] = eraseMatch;
          observedMultilinePrefix = '';
          if (!rest) {
            expectRefreshBody = true;
            expectWrapSpace = false;
            editorOutput.write(prefix);
            done();
            return;
          }
          expectRefreshBody = false;
          const tailMatch = rest.match(/^([\s\S]*?)((?:\x1b\[\d+[GABCD])+)$/);
          const bodyRaw = tailMatch ? tailMatch[1] : rest;
          const suffix = tailMatch ? tailMatch[2] : '';
          const styled = formatStyledInputBody(bodyRaw, cols, resolvedInputBg);
          const lastSeg = bodyRaw.replace(/\r\n/g, '\n').split('\n').at(-1) || '';
          const lastW = displayWidth(lastSeg);
          expectWrapSpace = !suffix && cols > 0 && lastW > 0 && lastW % cols === 0;
          editorOutput.write(prefix + styled + suffix);
          done();
          return;
        }
        // Readline emits a single " " right after an exact-column-width refresh to force wrapping.
        if (expectWrapSpace && str === ' ') {
          expectWrapSpace = false;
          const restPad = cols > 1 ? `\x1b7${' '.repeat(cols - 1)}\x1b8` : '';
          editorOutput.write(`${resolvedInputBg} ${restPad}${RESET_INPUT_BG}`);
          done();
          return;
        }
        const hasPrintable = stripVTControlCharacters(str).replace(/[\r\n\x00-\x1f\x7f]/g, '').length > 0;
        if (!hasPrintable) {
          if (expectRefreshBody && /^\x1b\[\d+G$/.test(str) && !rl?.line && !(rl?.getPrompt?.())) {
            expectRefreshBody = false;
            editorOutput.write(`${formatStyledInputSegment('', cols, resolvedInputBg, { restoreCursor: true })}${str}`);
            done();
            return;
          }
          if (str.includes('\n') || str.includes('\r')) {
            expectRefreshBody = false;
          }
          expectWrapSpace = false;
          editorOutput.write(str);
          done();
          return;
        }
        if (expectRefreshBody) {
          expectRefreshBody = false;
          const segs = str.replace(/\r\n/g, '\n').split('\n');
          const styled = formatStyledInputBody(str, cols, resolvedInputBg);
          const lastW = displayWidth(segs[segs.length - 1]);
          expectWrapSpace = cols > 0 && lastW > 0 && lastW % cols === 0;
          editorOutput.write(styled);
          done();
          return;
        }
        // Direct initial prompt write (without a preceding erase sequence) still fills full window width.
        expectWrapSpace = false;
        if (!rl?.line && str === rl?.getPrompt?.()) {
          observedMultilinePrefix = '';
          editorOutput.write(formatStyledInputBody(str, cols, resolvedInputBg));
          done();
          return;
        }
        // Multiline continuation writes (e.g. Bun / Node 26+ emitting "\n| <line>" per continuation
        // line after writing "<prompt><line0>") start on an already-styled row: never pad an empty
        // leading segment before "\n", and only full-width pad segments that begin after a newline.
        if (str.includes('\n')) {
          if (str.startsWith('\n| ') || str.startsWith('\r\n| ')) {
            observedMultilinePrefix = '| ';
          }
          const segs = str.replace(/\r\n/g, '\n').split('\n');
          const lastW = displayWidth(segs[segs.length - 1]);
          expectWrapSpace = cols > 0 && lastW > 0 && lastW % cols === 0;
          editorOutput.write(formatStyledInputContinuation(str, cols, resolvedInputBg));
        } else {
          editorOutput.write(`${resolvedInputBg}${preserveInputBackground(str, resolvedInputBg)}${RESET_INPUT_BG}`);
        }
        done();
      },
    });
    Object.defineProperty(styledOutput, 'columns', { get: () => editorOutput.columns || output.columns });
    onEditorResize = () => styledOutput.emit('resize');
    editorOutput.on?.('resize', onEditorResize);
    rlOutput = styledOutput;
  }

  // Route keystrokes to readline only after normalizing extended keys and distinguishing pastes.
  const editorInput = new PassThrough();
  editorInput.setRawMode = mode => input.setRawMode?.(mode);
  rl = createInterface({ input: editorInput, output: rlOutput, terminal: true, history, historySize });
  rl.inputBackground = resolvedInputBg;
  const isMultilineSym = Object.getOwnPropertySymbols(rl).find(s => s.description === '_isMultiline');
  const currentMultilinePrefix = () => (
    observedMultilinePrefix || (isMultilineSym && rl[isMultilineSym] ? '| ' : '')
  );
  let lastSubmittedMultilinePrefix = '';
  rl.getMultilinePrefix = currentMultilinePrefix;
  rl.getSubmittedMultilinePrefix = () => lastSubmittedMultilinePrefix;
  const decodedInput = new PassThrough();
  const normalizer = createExtendedKeyNormalizer({
    timeoutMs: Math.min(50, escapeCodeTimeout),
    onData: chunk => decodedInput.write(chunk),
  });
  let paste = null;
  let modesEnabled = false;
  let capturing = true;
  function enableInputModes() {
    if (modesEnabled) return;
    modesEnabled = true;
    // Enable bracketed paste, xterm modifyOtherKeys=1, and Kitty keyboard protocol (flag 1)
    // so Shift+Enter is distinguishable from plain Enter across modern terminals.
    output.write('\x1b[?2004h\x1b[>4;1m\x1b[>1u');
  }
  function disableInputModes() {
    if (!modesEnabled) return;
    modesEnabled = false;
    output.write('\x1b[<u\x1b[>4;0m\x1b[?2004l');
  }
  function insertText(inserted) {
    if (!inserted) return;
    rl.line = rl.line.slice(0, rl.cursor) + inserted + rl.line.slice(rl.cursor);
    rl.cursor += inserted.length;
    rl.prompt(true);
  }
  function moveMultilineVertical(direction) {
    if (!rl.line.includes('\n')) return false;
    const lineStart = rl.line.lastIndexOf('\n', rl.cursor - 1) + 1;
    const col = rl.cursor - lineStart;
    if (direction === 'up') {
      if (lineStart === 0) return false;
      const prevEnd = lineStart - 1;
      const prevStart = rl.line.lastIndexOf('\n', prevEnd - 1) + 1;
      rl.cursor = prevStart + Math.min(col, prevEnd - prevStart);
      rl.prompt(true);
      return true;
    }
    const nextNl = rl.line.indexOf('\n', rl.cursor);
    if (nextNl === -1) return false;
    const nextStart = nextNl + 1;
    const nextEnd = rl.line.indexOf('\n', nextStart);
    const nextLen = (nextEnd === -1 ? rl.line.length : nextEnd) - nextStart;
    rl.cursor = nextStart + Math.min(col, nextLen);
    rl.prompt(true);
    return true;
  }
  function onData(chunk) {
    if (!capturing) return;
    normalizer.write(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
  }
  function onKey(text, key) {
    if (!capturing) return;
    if (paste !== null) {
      if (key?.name === 'paste-end') {
        insertText(sanitize(paste.replace(/\r\n?/g, '\n')));
        paste = null;
      } else {
        paste += key?.sequence ?? text ?? '';
      }
      return;
    }
    if (key?.name === 'paste-start') {
      paste = '';
      return;
    }
    if ((key?.name === 'escape' && !key.ctrl && !key.shift) || key?.sequence === '\x1b[27u') {
      onNonTabKey?.(key);
      onEscape?.();
      return;
    }
    if (key?.ctrl && !key.meta && !key.shift && key?.name === 'o') {
      if (onBgWatch && onBgWatch() !== false) return;
    }
    if (key?.name === 'tab' && !key.ctrl && !key.meta) {
      if (onTab && onTab({ shift: Boolean(key.shift) }) !== false) return;
    }
    onNonTabKey?.(key);
    const isNewlineKey =
      ((key?.name === 'return' || key?.name === 'enter') && (key.shift || key.meta || key.ctrl)) ||
      (key?.name === 'enter' && key?.sequence === '\n');
    if (isNewlineKey) {
      insertText('\n');
      return;
    }
    if ((key?.name === 'up' || key?.name === 'down') && !key.ctrl && !key.meta && !key.shift) {
      if (moveMultilineVertical(key.name)) return;
    }
    if (key?.name === 'return' || key?.name === 'enter') {
      lastSubmittedMultilinePrefix = currentMultilinePrefix();
      observedMultilinePrefix = '';
    }
    rl.write(text, key);
  }
  emitKeypressEvents(input, { escapeCodeTimeout });
  emitKeypressEvents(decodedInput, { escapeCodeTimeout });
  input.on('data', onData);
  decodedInput.on('keypress', onKey);
  const close = () => rl.close();
  input.once('end', close);
  process.once('exit', disableInputModes);
  enableInputModes();
  rl.suspendPaste = disableInputModes;
  rl.resumePaste = enableInputModes;
  rl.clearPaste = () => { paste = null; normalizer.reset(); };
  rl.pauseInput = () => {
    capturing = false;
    paste = null;
    normalizer.reset();
    disableInputModes();
  };
  rl.resumeInput = () => {
    capturing = true;
    enableInputModes();
  };
  rl.once('close', () => {
    normalizer.reset();
    disableInputModes();
    process.off('exit', disableInputModes);
    if (onEditorResize) editorOutput.off?.('resize', onEditorResize);
    input.off('data', onData);
    decodedInput.off('keypress', onKey);
    input.off('end', close);
    input.pause();
  });
  return rl;
}

export function createLiveTerminal({ stdout = process.stdout, stderr = process.stderr, footer = null, rl = null } = {}) {
  const stderrTty = Boolean(stderr.isTTY && process.env.TERM !== 'dumb');
  const canRedraw = Boolean(rl && stderrTty);
  const sharedTty = Boolean(canRedraw && stdout.isTTY);
  const sameStream = stdout === stderr;
  let promptVisible = false;
  let partialReply = '';
  let partialRows = 0;
  let liveLines = [];
  let renderedLiveLines = [];
  let liveRows = 0;
  let lastPromptTotalRows = 0;
  let lastVisiblePrompt = '';
  let suspended = false;
  const deferredWrites = [];

  function queueDeferred(kind, text) {
    deferredWrites.push({ kind, text });
    if (deferredWrites.length > 1000) deferredWrites.shift();
  }

  function countRows(lines, columns) {
    let total = 0;
    for (const line of lines) {
      for (const seg of String(line).split('\n')) total += visualRows(seg, columns);
    }
    return total;
  }

  function countPromptScreenRows(lines, columns) {
    const cols = Math.max(1, columns || 80);
    let total = 0;
    for (let i = 0; i < lines.length; i++) {
      const segs = String(lines[i]).replace(/\r\n/g, '\n').split('\n');
      for (let j = 0; j < segs.length; j++) {
        const isLast = i === lines.length - 1 && j === segs.length - 1;
        const w = displayWidth(segs[j]);
        total += isLast ? (w === 0 ? 1 : Math.floor(w / cols) + 1) : visualRows(segs[j], cols);
      }
    }
    return Math.max(1, total);
  }

  function fitLiveLinesToBudget(lines, columns, maxRows) {
    if (!lines.length || maxRows <= 0) return [];
    let candidate = lines;
    if (countRows(candidate, columns) <= maxRows) return candidate;
    // Drop trailing breathing spacer first when vertical space is tight.
    if (candidate.length > 1 && candidate[candidate.length - 1] === '') {
      candidate = candidate.slice(0, -1);
      if (countRows(candidate, columns) <= maxRows) return candidate;
    }
    const kept = [];
    let used = 0;
    for (const line of candidate) {
      const r = countRows([line], columns);
      if (used + r > maxRows) break;
      kept.push(line);
      used += r;
    }
    return kept;
  }

  function promptDisplayLines(promptStr, rawLine, contPrefix = '') {
    const segs = String(rawLine || '').replace(/\r\n/g, '\n').split('\n');
    return segs.map((seg, i) => (i === 0 ? promptStr + seg : contPrefix + seg));
  }

  function measurePromptTotalRows(columns) {
    if (!canRedraw || !promptVisible) return 0;
    const promptStr = typeof rl.getPrompt === 'function' ? rl.getPrompt() : '';
    const contPrefix = typeof rl.getMultilinePrefix === 'function' ? rl.getMultilinePrefix() : '';
    const rows = countPromptScreenRows(promptDisplayLines(promptStr, rl.line || '', contPrefix), columns);
    return Math.max((rl.prevRows || 0) + 1, rows);
  }

  function formatOverwriteLines(lines) {
    let out = '';
    for (const line of lines) {
      const segs = String(line).replace(/\r\n/g, '\n').split('\n');
      for (const seg of segs) out += seg + '\x1b[K\n';
    }
    return out;
  }

  function clearExtraRowsSeq(count, downFirst = 0) {
    if (count <= 0) return '';
    let seq = '\x1b7';
    if (downFirst > 0) seq += `\x1b[${downFirst}B`;
    seq += '\r\x1b[2K';
    for (let i = 1; i < count; i++) {
      seq += '\x1b[B\r\x1b[2K';
    }
    seq += '\x1b8';
    return seq;
  }

  function onResize() {
    const cols = stderr.columns || 80;
    if (partialReply) partialRows = countRows([partialReply], cols);
    if (renderedLiveLines.length) liveRows = countRows(renderedLiveLines, cols);
    if (canRedraw && promptVisible) lastPromptTotalRows = measurePromptTotalRows(cols);
  }
  if (stderrTty) stderr.on('resize', onResize);

  // Renders an entire ephemeral redraw (move up, permanent lines, live block,
  // partial reply, prompt, and leftover row cleanup) as ONE atomic stderr.write
  // without ever emitting \x1b[0J (so the pinned footer never flickers over SSH).
  function renderAtomicFrame({
    includeLive = true,
    includePartial = true,
    permanentStderrLines = [],
    permanentStdoutText = '',
    nextLiveLines = undefined,
    drawLive = true,
    drawPrompt = true,
  } = {}) {
    const cols = stderr.columns || 80;
    const oldPromptCursorRow = (canRedraw && promptVisible) ? (rl.prevRows || 0) : 0;
    const oldPromptTotal = (canRedraw && promptVisible)
      ? Math.max(oldPromptCursorRow + 1, lastPromptTotalRows, measurePromptTotalRows(cols))
      : 0;
    const oldPartial = includePartial ? partialRows : 0;
    const oldLive = includeLive ? liveRows : 0;
    const up = oldPromptCursorRow + oldPartial + oldLive;
    const oldTotalRows = oldLive + oldPartial + oldPromptTotal;

    if (nextLiveLines !== undefined) liveLines = nextLiveLines;
    if (canRedraw && promptVisible) rl.prevRows = 0;

    const scrollRows = Math.max(1, (stderr.rows || 24) - (footer?.reservedRows || 0));
    const safeUp = Math.min(up, Math.max(0, scrollRows - 1));
    let buf = '\x1b[?2026h';
    if (safeUp > 0) buf += `\x1b[${safeUp}A\r`;
    else if (stderrTty) buf += '\r';

    let writtenRows = 0;

    // 1. Permanent stdout text (when sharing TTY with stderr)
    if (permanentStdoutText) {
      const normalized = permanentStdoutText.replace(/\r\n/g, '\n');
      const segs = normalized.split('\n');
      const hasTrailingNl = normalized.endsWith('\n');
      const bodySegs = hasTrailingNl ? segs.slice(0, -1) : segs;
      const clearEol = stdout.isTTY ? '\x1b[K' : '';
      let outText = '';
      for (const seg of bodySegs) {
        outText += seg + clearEol + '\n';
        writtenRows += visualRows(seg, cols);
      }
      if (!hasTrailingNl && segs.length) {
        const lastSeg = segs.at(-1);
        outText += lastSeg + clearEol;
        writtenRows += visualRows(lastSeg, cols);
      }
      if (sameStream) {
        buf += outText;
      } else {
        // Different stream objects sharing the same TTY: flush cursor move & sync header first, then stdout
        if (buf) {
          stderr.write(buf);
          buf = '';
        }
        stdout.write(outText);
      }
    }

    // 2. Permanent stderr log/commit lines
    if (permanentStderrLines.length) {
      buf += formatOverwriteLines(permanentStderrLines);
      writtenRows += countRows(permanentStderrLines, cols);
    }

    // 3. Active live block (trimmed to scroll region budget so oversized frames never scroll on redraw)
    if (drawLive && stderrTty && liveLines.length) {
      const estPromptRows = (drawPrompt && canRedraw && promptVisible) ? measurePromptTotalRows(cols) : 0;
      const estPartialRows = (partialReply && sharedTty && promptVisible) ? countRows([partialReply], cols) : 0;
      const liveBudget = Math.max(0, scrollRows - estPromptRows - estPartialRows);
      const renderedLive = fitLiveLinesToBudget(liveLines, cols, liveBudget);
      renderedLiveLines = renderedLive;
      if (renderedLive.length) {
        buf += formatOverwriteLines(renderedLive);
        liveRows = countRows(renderedLive, cols);
        writtenRows += liveRows;
      } else {
        liveRows = 0;
      }
    } else if (includeLive) {
      renderedLiveLines = [];
      liveRows = 0;
    }

    // 4. Partial streamed reply line (above prompt)
    if (partialReply && sharedTty && promptVisible) {
      const pRows = countRows([partialReply], cols);
      const maxRows = Math.max(1, Math.floor(((stderr.rows || 24) - 2) / 2));
      if (sameStream) {
        buf += formatOverwriteLines([partialReply]);
      } else {
        if (buf) {
          stderr.write(buf);
          buf = '';
        }
        stdout.write(partialReply + '\x1b[K\n');
      }
      writtenRows += pRows;
      if (pRows <= maxRows) {
        partialRows = pRows;
      } else {
        partialReply = '';
        partialRows = 0;
      }
    } else if (includePartial) {
      partialRows = 0;
    }

    // 5. Readline prompt (captured into the same atomic buffer when editorOutput supports capture)
    let newPromptTotal = 0;
    let newPromptCursorRow = 0;
    const canCapturePrompt = Boolean(drawPrompt && canRedraw && promptVisible && typeof footer?.editorOutput?.capture === 'function');
    if (canCapturePrompt) {
      const captured = footer.editorOutput.capture(() => {
        rl.prompt(true);
      });
      // Replace readline's \x1b[0J (which wipes the pinned footer!) with \x1b[K (clear to EOL);
      // any shrunken leftover rows below the prompt are cleared explicitly right after.
      // When inputBackground styling is active, every styled segment already includes \x1b[K before \x1b[49m.
      const safePrompt = rl.inputBackground
        ? captured.replace(/\x1b\[0?J/g, '\x1b[K')
        : captured
            .replace(/\x1b\[0?J/g, '\x1b[K')
            .replace(/\n/g, '\x1b[K\n\x1b[K')
            .replace(/(?=(?:\x1b\[\d+[GA])+$)/, '\x1b[K');
      buf += safePrompt;
      newPromptCursorRow = rl.prevRows || 0;
      newPromptTotal = measurePromptTotalRows(cols);
      lastPromptTotalRows = newPromptTotal;
      if (typeof rl.getPrompt === 'function') lastVisiblePrompt = rl.getPrompt();
    } else if (drawPrompt && canRedraw && promptVisible) {
      // Fallback when rl doesn't write through footer.editorOutput
      if (buf) {
        stderr.write(buf);
        buf = '';
      }
      rl.prompt(true);
      newPromptCursorRow = rl.prevRows || 0;
      newPromptTotal = measurePromptTotalRows(cols);
      lastPromptTotalRows = newPromptTotal;
      if (typeof rl.getPrompt === 'function') lastVisiblePrompt = rl.getPrompt();
    } else {
      lastPromptTotalRows = 0;
    }

    // 6. Clear strictly leftover rows below new content (never touching the pinned footer)
    const newTotalRows = writtenRows + newPromptTotal;
    const extraRows = oldTotalRows - newTotalRows;
    if (extraRows > 0) {
      const downFirst = newPromptTotal > 0 ? Math.max(1, newPromptTotal - newPromptCursorRow) : 0;
      buf += clearExtraRowsSeq(extraRows, downFirst);
    }

    buf += '\x1b[?2026l';
    stderr.write(buf);
  }

  function setLiveBlock(lines) {
    if (!stderrTty) return;
    const next = Array.isArray(lines) ? lines.map(String) : (lines ? [String(lines)] : []);
    if (suspended) {
      liveLines = next;
      renderedLiveLines = [];
      liveRows = 0;
      return;
    }
    if (!next.length && !liveLines.length) return;
    if (next.length === liveLines.length && next.every((line, i) => line === liveLines[i])) return;
    renderAtomicFrame({
      includeLive: true,
      includePartial: true,
      nextLiveLines: next,
      drawLive: true,
      drawPrompt: true,
    });
  }

  function clearLiveBlock() {
    if (suspended) {
      liveLines = [];
      renderedLiveLines = [];
      liveRows = 0;
      return;
    }
    if (!stderrTty || !liveLines.length) {
      liveLines = [];
      renderedLiveLines = [];
      liveRows = 0;
      return;
    }
    setLiveBlock([]);
  }

  function commitLiveBlock(lines = []) {
    const finalLines = Array.isArray(lines) ? lines.map(String) : (lines ? [String(lines)] : []);
    if (suspended) {
      liveLines = [];
      renderedLiveLines = [];
      liveRows = 0;
      for (const fl of finalLines) queueDeferred('log', fl);
      return;
    }
    if (!stderrTty) {
      if (finalLines.length) stderr.write(finalLines.join('\n') + '\n');
      liveLines = [];
      renderedLiveLines = [];
      liveRows = 0;
      return;
    }
    if (!finalLines.length && !liveLines.length) return;
    const flushPartial = (partialReply && sharedTty && promptVisible) ? partialReply + '\n' : '';
    if (flushPartial) {
      partialReply = '';
    }
    renderAtomicFrame({
      includeLive: true,
      includePartial: true,
      permanentStdoutText: flushPartial,
      permanentStderrLines: finalLines,
      nextLiveLines: [],
      drawLive: false,
      drawPrompt: true,
    });
  }

  function writeLog(text = '') {
    const line = String(text);
    if (suspended) {
      queueDeferred('log', line);
      return;
    }
    const hasPrompt = canRedraw && promptVisible;
    const hasLive = stderrTty && liveLines.length > 0;
    if (!hasPrompt && !hasLive) {
      stderr.write((stderrTty ? '\r\x1b[K' : '') + line + '\n');
      return;
    }
    const flushPartial = (partialReply && sharedTty && promptVisible) ? partialReply + '\n' : '';
    if (flushPartial) {
      partialReply = '';
    }
    renderAtomicFrame({
      includeLive: true,
      includePartial: true,
      permanentStdoutText: flushPartial,
      permanentStderrLines: [line],
      drawLive: true,
      drawPrompt: true,
    });
  }

  function writeReply(chunk) {
    if (!chunk) return;
    if (suspended) {
      queueDeferred('reply', String(chunk));
      return;
    }
    if (!sharedTty || !promptVisible) {
      if (stderrTty && liveLines.length) clearLiveBlock();
      stdout.write(chunk);
      return;
    }
    const combined = partialReply + chunk;
    const lastNewline = combined.lastIndexOf('\n');
    let completed = '';
    if (lastNewline !== -1) {
      completed = combined.slice(0, lastNewline + 1);
      partialReply = combined.slice(lastNewline + 1);
    } else {
      partialReply = combined;
    }
    renderAtomicFrame({
      includeLive: true,
      includePartial: true,
      permanentStdoutText: completed,
      drawLive: true,
      drawPrompt: true,
    });
  }

  function endReply() {
    partialReply = '';
    partialRows = 0;
  }

  function setPromptVisible(visible) {
    const next = Boolean(visible);
    if (!next) {
      if (promptVisible) {
        renderedLiveLines = [];
        liveRows = 0;
      }
      partialReply = '';
      partialRows = 0;
    }
    promptVisible = next;
    if (promptVisible && canRedraw && typeof rl.getPrompt === 'function') {
      lastVisiblePrompt = rl.getPrompt();
    }
    lastPromptTotalRows = promptVisible ? measurePromptTotalRows(stderr.columns || 80) : 0;
  }

  function onPromptSubmitted(submittedText = '', { echo = true } = {}) {
    const wasVisible = promptVisible;
    const cols = stderr.columns || 80;
    const promptStr = lastVisiblePrompt || ((canRedraw && typeof rl.getPrompt === 'function') ? rl.getPrompt() : '');
    const submitted = String(submittedText ?? '');
    const submittedLines = submitted.replace(/\r\n/g, '\n').split('\n');
    const submittedWithPrompt = submittedLines.map((seg, i) => (i === 0 ? promptStr + seg : seg));
    const submittedContPrefix = (canRedraw && typeof rl.getSubmittedMultilinePrefix === 'function')
      ? rl.getSubmittedMultilinePrefix()
      : '';
    const renderedSubmittedLines = submittedContPrefix
      ? submittedLines.map((seg, i) => (i === 0 ? promptStr + seg : submittedContPrefix + seg))
      : submittedWithPrompt;
    const submittedScreenRows = countPromptScreenRows(renderedSubmittedLines, cols);
    const echoedRows = Math.max(1, countRows(submittedWithPrompt, cols));
    const maxScrollRows = Math.max(1, (stderr.rows || 24) - (footer?.reservedRows || 0));

    // When an active live block or partial reply was above the prompt as the user hit Enter,
    // lift the submitted prompt cleanly ABOVE the live region so the panel is never torn or duplicated.
    if (canRedraw && wasVisible && !suspended && (liveRows > 0 || partialRows > 0)) {
      const rawUp = liveRows + partialRows + submittedScreenRows;
      const safeUp = Math.min(rawUp, Math.max(0, maxScrollRows - 1));
      let buf = '\x1b[?2026h';
      if (safeUp > 0) buf += `\x1b[${safeUp}A\r`;
      else if (stderrTty) buf += '\r';
      let writtenRows = 0;
      if (echo && submitted.trim()) {
        buf += rl.inputBackground
          ? formatStyledInputLines(submittedWithPrompt, cols, rl.inputBackground)
          : formatOverwriteLines(submittedWithPrompt);
        writtenRows += echoedRows;
      }
      if (liveLines.length) {
        const renderedLive = fitLiveLinesToBudget(liveLines, cols, maxScrollRows);
        renderedLiveLines = renderedLive;
        if (renderedLive.length) {
          buf += formatOverwriteLines(renderedLive);
          liveRows = countRows(renderedLive, cols);
          writtenRows += liveRows;
        } else {
          liveRows = 0;
        }
      } else {
        renderedLiveLines = [];
        liveRows = 0;
      }
      if (partialReply && sharedTty) {
        const pRows = countRows([partialReply], cols);
        if (sameStream) {
          buf += formatOverwriteLines([partialReply]);
        } else {
          if (buf) {
            stderr.write(buf);
            buf = '';
          }
          stdout.write(partialReply + '\x1b[K\n');
        }
        partialRows = pRows;
        writtenRows += pRows;
      } else {
        partialReply = '';
        partialRows = 0;
      }
      const extraRows = Math.max(0, safeUp - writtenRows);
      if (extraRows > 0) {
        buf += clearExtraRowsSeq(extraRows, 0);
      }
      buf += '\x1b[?2026l';
      stderr.write(buf);
      promptVisible = false;
      lastPromptTotalRows = 0;
      return;
    }

    if (!echo && canRedraw && wasVisible && !suspended && submittedScreenRows < maxScrollRows) {
      let buf = '\x1b[?2026h';
      buf += `\x1b[${submittedScreenRows}A\r`;
      buf += clearExtraRowsSeq(submittedScreenRows, 0);
      buf += '\x1b[?2026l';
      stderr.write(buf);
    }

    promptVisible = false;
    renderedLiveLines = [];
    liveRows = 0;
    partialReply = '';
    partialRows = 0;
    lastPromptTotalRows = 0;
  }

  function refreshPrompt() {
    if (!canRedraw || !promptVisible || suspended) return;
    renderAtomicFrame({
      includeLive: false,
      includePartial: false,
      drawLive: false,
      drawPrompt: true,
    });
  }

  function clearPrompt() {
    if (canRedraw && promptVisible) {
      renderAtomicFrame({
        includeLive: false,
        includePartial: false,
        drawLive: false,
        drawPrompt: false,
      });
    }
    promptVisible = false;
    partialReply = '';
    partialRows = 0;
    lastPromptTotalRows = 0;
  }

  function suspend() {
    if (suspended) return;
    if ((stderrTty && liveLines.length) || (canRedraw && promptVisible)) {
      renderAtomicFrame({
        includeLive: true,
        includePartial: true,
        drawLive: false,
        drawPrompt: false,
      });
    }
    promptVisible = false;
    lastPromptTotalRows = 0;
    suspended = true;
  }

  function resume() {
    if (!suspended) return;
    suspended = false;
    const pending = deferredWrites.splice(0, deferredWrites.length);
    const savedLive = liveLines;
    liveLines = [];
    renderedLiveLines = [];
    liveRows = 0;
    for (const item of pending) {
      if (item.kind === 'log') writeLog(item.text);
      else if (item.kind === 'reply') writeReply(item.text);
    }
    if (savedLive.length) {
      setLiveBlock(savedLive);
    }
  }

  function clearScreen() {
    liveLines = [];
    renderedLiveLines = [];
    liveRows = 0;
    partialReply = '';
    partialRows = 0;
    promptVisible = false;
    lastPromptTotalRows = 0;
    if (canRedraw && rl) rl.prevRows = 0;
    if (!stderrTty || suspended) return;
    stderr.write('\x1b[?2026h\x1b[2J\x1b[H');
    footer?.repaint?.();
    stderr.write('\x1b[?2026l');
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
    onPromptSubmitted,
    refreshPrompt,
    clearPrompt,
    clearScreen,
    suspend,
    resume,
    close,
    get promptVisible() { return promptVisible; },
    get hasLiveBlock() { return liveLines.length > 0; },
    get canLiveRender() { return stderrTty; },
    get suspended() { return suspended; },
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

export function welcome(model, workspace, autoApprove = false, effort = '', auditPath = '', telegramInfo = '', backendInfo = '', reviewerInfo = '', version = '') {
  const width = Math.max(1, (process.stderr.columns || 80) - 3);
  const path = compactPath(workspace, width);
  const versionTag = version ? ' ' + ui.muted('v' + String(version).replace(/^v/i, '')) : '';
  const backendLine = backendInfo
    ? '\n  ' + ui.muted('backend · ' + backendInfo)
    : '';
  const telegramLine = telegramInfo
    ? '\n  ' + ui.telegram('➤ telegram') + ui.muted(' · ' + telegramInfo)
    : '';
  const reviewerLine = reviewerInfo
    ? '\n  ' + ui.muted('reviewer · ' + reviewerInfo)
    : '';
  const auditLine = auditPath
    ? '\n  ' + ui.muted('audit · ' + compactPath(auditPath, Math.max(1, width - 8)))
    : '';
  return '\n' + ui.accent('◆ Neon') + versionTag + '  ' + ui.muted(model + (effort ? ' · effort: ' + effort : '')) +
    (autoApprove ? '  ' + ui.attention('auto-approve') : '') +
    '\n  ' + path + backendLine + telegramLine + reviewerLine + auditLine + '\n  ' + ui.muted('Enter to send · Shift+Enter for newline · Esc to cancel · /help for commands');
}

export function helpText(output) {
  const style = terminal(output);
  const commands = [
    ['/status', 'Show session, context, token usage/cost, queue & audit status'],
    ['/version', 'Show Neon version, install mode, and runtime info'],
    ['/stats [range]', 'Show usage stats in a GitHub contribution chart'],
    ['/effort [level]', 'Set thinking effort (default, minimal, low, medium, high)'],
    ['/auto [on|off]', 'Toggle auto-approval for shell commands'],
    ['/steer <msg>', 'Inject live guidance into the running turn (default Enter while busy)'],
    ['/undo', 'Revert file changes from the last turn'],
    ['/bg [cmd]', 'Watch live output (Ctrl+O), pin tail, inspect logs, or stop bg tasks (/bg watch|pin|unpin|logs|stop|clear)'],
    ['/update [apply]', 'Check current version vs. upstream release (and optionally install)'],
    ['/queue [msg|clear]', 'Show, clear, or add queued follow-ups (while busy: Tab + Enter to queue)'],
    ['/expand [id]', 'Show the full text of a collapsed shell command'],
    ['/review [cmd]', 'Run Codex/API reviewer, apply feedback, or change review mode'],
    ['/telegram [cmd]', 'Connect, disconnect, or check Telegram relay (/telegram on|off|status)'],
    ['/plan [cmd]', 'Draft or execute a persistent overnight action plan (.neon/plan.md): /plan <goal>|status|run|pause|edit|clear'],
    ['/audit [cmd]', 'Inspect, pause/resume, tag, or export the session audit log'],
    ['/compact [focus]', 'Summarize conversation history to free context space'],
    ['/resume [target]', 'List or resume a previous session (latest, number, id, or file)'],
    ['/cancel', 'Cancel the active turn and clear queued instructions'],
    ['/voice [seconds]', 'Record a message (default 10s; Enter to stop)'],
    ['/clear', 'Cancel active work, clear the screen, and reset conversation history'],
    ['/exit', 'End the session'],
    ['/help', 'Show commands'],
  ];
  return style.accent('Neon') + '\n  neon [--provider gemini|openrouter|vllm|openai] [-m MODEL] [--compact-model MODEL] [--base-url URL] [--workspace DIR] [--add-dir DIR]... [--effort LEVEL] [--reviewer codex|api] [--resume [latest|FILE]] [--confirm] ["prompt"]\n' +
    '  neon --telegram [--provider ...] [-m MODEL] [--base-url URL] [--workspace DIR] [--add-dir DIR]... [--telegram-user ID] [--confirm]\n' +
    '  neon --export-audit PATH [--export-format trajectories|shell|edit-steps|preference] [--only-completed] [--verified-only] [--gold-only] [--min-version VER] [--export-out FILE]\n\n' +
    'Type or paste a message, then press Enter (Shift+Enter / Alt+Enter for a newline). While a task is running, Enter steers it live (Tab + Enter queues a follow-up); press Esc to cancel.\n' +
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

export function taskNotice(kind, { id, label = '', position = 0, source = '' } = {}, style = ui) {
  const isTg = source === 'telegram';
  const cleanLabel = String(label || '').replace(/^\[tg\]\s*/i, '').trim();
  const textSuffix = cleanLabel ? '  ' + style.muted(cleanLabel) : '';
  if (kind === 'started') {
    const lead = isTg
      ? (style.telegram ? style.telegram('➤') : style.accent('➤')) + ' ' + style.muted(`#${id}`)
      : style.accent(`▸ #${id}`);
    return `  ${lead}${textSuffix}`;
  }
  if (kind === 'dequeued') {
    const lead = isTg
      ? (style.telegram ? style.telegram('➤') : style.accent('➤')) + ' ' + style.muted(`#${id}`)
      : style.accent(`▸ #${id}`);
    return `  ${lead}${style.muted(' (from queue)')}${textSuffix}`;
  }
  if (kind === 'queued') {
    const pos = position > 0 ? ` (#${position})` : '';
    const icon = style.amber ? style.amber('◌') : style.muted('◌');
    const tgTag = isTg ? ' ' + (style.telegramSoft ? style.telegramSoft('➤') : '➤') : '';
    return `  ${icon} ${style.muted(`#${id} queued${pos}`)}${tgTag}${cleanLabel ? style.muted(' · ' + cleanLabel) : ''}`;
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

const LATEX_MATH_SYMBOLS = {
  // Greek lowercase
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ϵ', varepsilon: 'ε',
  zeta: 'ζ', eta: 'η', theta: 'θ', vartheta: 'ϑ', iota: 'ι', kappa: 'κ', varkappa: 'ϰ',
  lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', omicron: 'ο', pi: 'π', varpi: 'ϖ',
  rho: 'ρ', varrho: 'ϱ', sigma: 'σ', varsigma: 'ς', tau: 'τ', upsilon: 'υ',
  phi: 'ϕ', varphi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω',
  // Greek uppercase
  Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ', Pi: 'Π',
  Sigma: 'Σ', Upsilon: 'Υ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
  // Arrows
  Rightarrow: '⇒', Leftarrow: '⇐', Leftrightarrow: '⇔', implies: '⟹', iff: '⟺',
  Longleftarrow: '⟸', Longrightarrow: '⟹', Longleftrightarrow: '⟺',
  to: '→', rightarrow: '→', gets: '←', leftarrow: '←', leftrightarrow: '↔',
  longleftarrow: '⟵', longrightarrow: '⟶', longleftrightarrow: '⟷',
  mapsto: '↦', longmapsto: '⟼', hookrightarrow: '↪', hookleftarrow: '↩',
  twoheadrightarrow: '↠', rightharpoonup: '⇀', uparrow: '↑', downarrow: '↓',
  updownarrow: '↕', Uparrow: '⇑', Downarrow: '⇓', nearrow: '↗', searrow: '↘',
  nwarrow: '↖', swarrow: '↙', leadsto: '↝',
  // Relations & order
  cong: '≅', ncong: '≇', simeq: '≃', sim: '∼', nsim: '≁', equiv: '≡',
  approx: '≈', propto: '∝', neq: '≠', ne: '≠', le: '≤', leq: '≤',
  ge: '≥', geq: '≥', ll: '≪', gg: '≫', prec: '≺', preceq: '≼',
  succ: '≻', succeq: '≽', doteq: '≐', asymp: '≍', bowtie: '⋈',
  // Logic & sets
  forall: '∀', exists: '∃', nexists: '∄', neg: '¬', lnot: '¬',
  land: '∧', wedge: '∧', lor: '∨', vee: '∨', top: '⊤', bot: '⊥',
  vdash: '⊢', dashv: '⊣', models: '⊨', vDash: '⊨', therefore: '∴', because: '∵',
  in: '∈', notin: '∉', ni: '∋', owns: '∋',
  subset: '⊂', subseteq: '⊆', subsetneq: '⊊', supset: '⊃', supseteq: '⊇',
  supsetneq: '⊋', nsubseteq: '⊈', nsupseteq: '⊉',
  cup: '∪', cap: '∩', uplus: '⊎', sqcup: '⊔', sqcap: '⊓', sqsubseteq: '⊑',
  setminus: '∖', smallsetminus: '∖', emptyset: '∅', varnothing: '∅',
  // Algebra, group theory & binary ops
  triangleleft: '◁', trianglelefteq: '⊴', triangleright: '▷', trianglerighteq: '⊵',
  rtimes: '⋊', ltimes: '⋉', oplus: '⊕', otimes: '⊗', odot: '⊙', ominus: '⊖', oslash: '⊘',
  circ: '∘', bullet: '•', cdot: '·', cdots: '⋯', ldots: '…', dots: '…',
  vdots: '⋮', ddots: '⋱', times: '×', div: '÷', pm: '±', mp: '∓',
  dagger: '†', ddagger: '‡', star: '⋆', ast: '∗', wr: '≀',
  perp: '⊥', parallel: '∥', mid: '∣', nmid: '∤', divides: '∣',
  // Calculus & special symbols
  partial: '∂', nabla: '∇', infty: '∞', hbar: 'ℏ', ell: 'ℓ',
  Re: 'ℜ', Im: 'ℑ', aleph: 'ℵ', wp: '℘', angle: '∠', measuredangle: '∡',
  degree: '°', prime: '′', square: '□', blacksquare: '■', triangle: '△',
  diamond: '⋄', lozenge: '◊', flat: '♭', natural: '♮', sharp: '♯',
  // Big operators
  sum: '∑', prod: '∏', coprod: '∐', int: '∫', iint: '∬', iiint: '∭', oint: '∮',
  bigcup: '⋃', bigcap: '⋂', bigoplus: '⨁', bigotimes: '⨂', bigodot: '⨀',
  bigvee: '⋁', bigwedge: '⋀', bigsqcup: '⨆',
  // Delimiters
  langle: '⟨', rangle: '⟩', lfloor: '⌊', rfloor: '⌋', lceil: '⌈', rceil: '⌉',
  lVert: '‖', rVert: '‖', Vert: '‖', lvert: '|', rvert: '|', vert: '|',
  backslash: '\\', lbrace: '{', rbrace: '}',
  // Standard named operators
  sin: 'sin', cos: 'cos', tan: 'tan', cot: 'cot', sec: 'sec', csc: 'csc',
  arcsin: 'arcsin', arccos: 'arccos', arctan: 'arctan',
  sinh: 'sinh', cosh: 'cosh', tanh: 'tanh', coth: 'coth',
  exp: 'exp', log: 'log', ln: 'ln', lg: 'lg',
  lim: 'lim', limsup: 'lim sup', liminf: 'lim inf', sup: 'sup', inf: 'inf',
  max: 'max', min: 'min', arg: 'arg', argmax: 'argmax', argmin: 'argmin',
  det: 'det', dim: 'dim', ker: 'ker', coker: 'coker', im: 'im', rank: 'rank',
  tr: 'tr', Tr: 'Tr', Pr: 'Pr', deg: 'deg', gcd: 'gcd', lcm: 'lcm',
  hom: 'hom', Hom: 'Hom', End: 'End', Aut: 'Aut', Gal: 'Gal', Spec: 'Spec',
  GL: 'GL', SL: 'SL', SO: 'SO', SU: 'SU', Sp: 'Sp', Rep: 'Rep',
  mod: 'mod', bmod: 'mod',
};

const LATEX_NEGATED_RELATIONS = {
  '=': '≠', in: '∉', equiv: '≢', subset: '⊄', subseteq: '⊈',
  supset: '⊅', supseteq: '⊉', cong: '≇', sim: '≁', approx: '≉',
  simeq: '≄', mid: '∤', parallel: '∦', '<': '≮', '>': '≯',
  le: '≰', leq: '≰', ge: '≱', geq: '≱',
};

const LATEX_BLACKBOARD = {
  A: '𝔸', B: '𝔹', C: 'ℂ', D: '𝔻', E: '𝔼', F: '𝔽', G: '𝔾', H: 'ℍ', I: '𝕀',
  J: '𝕁', K: '𝕂', L: '𝕃', M: '𝕄', N: 'ℕ', O: '𝕆', P: 'ℙ', Q: 'ℚ', R: 'ℝ',
  S: '𝕊', T: '𝕋', U: '𝕌', V: '𝕍', W: '𝕎', X: '𝕏', Y: '𝕐', Z: 'ℤ',
  k: '𝕜',
  0: '𝟘', 1: '𝟙', 2: '𝟚', 3: '𝟛', 4: '𝟜', 5: '𝟝', 6: '𝟞', 7: '𝟟', 8: '𝟠', 9: '𝟡',
};

const LATEX_MATHCAL = {
  A: '𝒜', B: 'ℬ', C: '𝒞', D: '𝒟', E: 'ℰ', F: 'ℱ', G: '𝒢', H: 'ℋ', I: 'ℐ',
  J: '𝒥', K: '𝒦', L: 'ℒ', M: 'ℳ', N: '𝒩', O: '𝒪', P: '𝒫', Q: '𝒬', R: 'ℛ',
  S: '𝒮', T: '𝒯', U: '𝒰', V: '𝒱', W: '𝒲', X: '𝒳', Y: '𝒴', Z: '𝒵',
};

const LATEX_MATHFRAK = {
  A: '𝔄', B: '𝔅', C: 'ℭ', D: '𝔇', E: '𝔈', F: '𝔉', G: '𝔊', H: 'ℌ', I: 'ℑ',
  J: '𝔍', K: '𝔎', L: '𝔏', M: '𝔐', N: '𝔑', O: '𝔒', P: '𝔓', Q: '𝔔', R: 'ℜ',
  S: '𝔖', T: '𝔗', U: '𝔘', V: '𝔙', W: '𝔚', X: '𝔛', Y: '𝔜', Z: 'ℨ',
  a: '𝔞', b: '𝔟', c: '𝔠', d: '𝔡', e: '𝔢', f: '𝔣', g: '𝔤', h: '𝔥', i: '𝔦',
  j: '𝔧', k: '𝔨', l: '𝔩', m: '𝔪', n: '𝔫', o: '𝔬', p: '𝔭', q: '𝔮', r: '𝔯',
  s: '𝔰', t: '𝔱', u: '𝔲', v: '𝔳', w: '𝔴', x: '𝔵', y: '𝔶', z: '𝔷',
};

const LATEX_SUPERSCRIPT = {
  0: '⁰', 1: '¹', 2: '²', 3: '³', 4: '⁴', 5: '⁵', 6: '⁶', 7: '⁷', 8: '⁸', 9: '⁹',
  '+': '⁺', '-': '⁻', '−': '⁻', '=': '⁼', '(': '⁽', ')': '⁾',
  a: 'ᵃ', b: 'ᵇ', c: 'ᶜ', d: 'ᵈ', e: 'ᵉ', f: 'ᶠ', g: 'ᵍ', h: 'ʰ', i: 'ⁱ',
  j: 'ʲ', k: 'ᵏ', l: 'ˡ', m: 'ᵐ', n: 'ⁿ', o: 'ᵒ', p: 'ᵖ', r: 'ʳ', s: 'ˢ',
  t: 'ᵗ', u: 'ᵘ', v: 'ᵛ', w: 'ʷ', x: 'ˣ', y: 'ʸ', z: 'ᶻ',
  A: 'ᴬ', B: 'ᴮ', D: 'ᴰ', E: 'ᴱ', G: 'ᴳ', H: 'ᴴ', I: 'ᴵ', J: 'ᴶ', K: 'ᴷ',
  L: 'ᴸ', M: 'ᴹ', N: 'ᴺ', O: 'ᴼ', P: 'ᴾ', R: 'ᴿ', T: 'ᵀ', U: 'ᵁ', V: 'ⱽ', W: 'ᵂ',
  '†': '†', '‡': '‡', '′': '′', '°': '°', '∗': '*', '*': '*', '⊤': 'ᵀ', '⊥': '⊥',
};

const LATEX_SUBSCRIPT = {
  0: '₀', 1: '₁', 2: '₂', 3: '₃', 4: '₄', 5: '₅', 6: '₆', 7: '₇', 8: '₈', 9: '₉',
  '+': '₊', '-': '₋', '−': '₋', '=': '₌', '(': '₍', ')': '₎',
  a: 'ₐ', e: 'ₑ', h: 'ₕ', i: 'ᵢ', j: 'ⱼ', k: 'ₖ', l: 'ₗ', m: 'ₘ', n: 'ₙ',
  o: 'ₒ', p: 'ₚ', r: 'ᵣ', s: 'ₛ', t: 'ₜ', u: 'ᵤ', v: 'ᵥ', x: 'ₓ',
  β: 'ᵦ', γ: 'ᵧ', ρ: 'ᵨ', φ: 'ᵩ', ϕ: 'ᵩ', χ: 'ᵪ',
};

const LATEX_COMBINING_ACCENTS = {
  hat: '\u0302', widehat: '\u0302',
  tilde: '\u0303', widetilde: '\u0303',
  bar: '\u0304', overline: '\u0304',
  vec: '\u20D7', dot: '\u0307', ddot: '\u0308',
  acute: '\u0301', grave: '\u0300', check: '\u030C', breve: '\u0306',
};

const LATEX_SIZING_MODIFIERS = new Set([
  'left', 'right', 'big', 'Big', 'bigg', 'Bigg', 'bigl', 'bigr', 'Bigl', 'Bigr',
  'biggl', 'biggr', 'Biggl', 'Biggr', 'middle', 'displaystyle', 'textstyle',
  'scriptstyle', 'scriptscriptstyle', 'limits', 'nolimits', 'mathrel', 'mathbin',
  'mathord', 'mathop', 'mathopen', 'mathclose',
]);

const LATEX_ANSI_SGR_RE = /\x1b\[[0-9;]*m/g;

function mapAnsiAwareText(str, fn) {
  let out = '';
  let last = 0;
  LATEX_ANSI_SGR_RE.lastIndex = 0;
  let m;
  while ((m = LATEX_ANSI_SGR_RE.exec(str)) !== null) {
    if (m.index > last) out += fn(str.slice(last, m.index));
    out += m[0];
    last = m.index + m[0].length;
  }
  if (last < str.length) out += fn(str.slice(last));
  return out;
}

function mapUnicodeAlphabet(str, table) {
  return mapAnsiAwareText(str, seg => {
    let out = '';
    for (const ch of seg) out += Object.prototype.hasOwnProperty.call(table, ch) ? table[ch] : ch;
    return out;
  });
}

function tryConvertScript(rendered, map, marker) {
  const plain = stripVTControlCharacters(rendered).trim();
  if (!plain) return '';
  let hasMapped = false;
  let allMapped = true;
  for (const ch of plain) {
    if (ch === ' ') continue;
    if (!Object.prototype.hasOwnProperty.call(map, ch)) {
      allMapped = false;
      break;
    }
    hasMapped = true;
  }
  if (allMapped && hasMapped) {
    // Transform visible characters outside ANSI SGR escapes so nested styling (`x^{\mathbf{1}}`, `x^{n+\mathbf{1}}`) stays intact.
    return mapAnsiAwareText(rendered, seg => {
      let out = '';
      for (const ch of seg) {
        if (ch === ' ') continue;
        out += Object.prototype.hasOwnProperty.call(map, ch) ? map[ch] : ch;
      }
      return out;
    });
  }
  const visibleLen = [...plain].length;
  return visibleLen === 1 ? `${marker}${rendered}` : `${marker}(${rendered})`;
}

function applyCombiningAccent(text, combining) {
  const plain = stripVTControlCharacters(text).trim();
  if (!plain) return '';
  const visibleChars = [...plain];
  const applyAll = combining === '\u0304' && visibleChars.length > 1 && visibleChars.length <= 3;
  let appliedFirst = false;
  return mapAnsiAwareText(text, seg => {
    let out = '';
    for (const ch of seg) {
      if (applyAll) {
        out += ch === ' ' ? ch : ch + combining;
      } else if (!appliedFirst && ch !== ' ' && ch !== '\t') {
        out += ch + combining;
        appliedFirst = true;
      } else {
        out += ch;
      }
    }
    return out;
  });
}

function readLatexGroup(str, start) {
  let i = start;
  while (i < str.length && (str[i] === ' ' || str[i] === '\t' || str[i] === '\n' || str[i] === '\r')) i++;
  if (i >= str.length) return { text: '', next: i };
  if (str[i] === '{') {
    let depth = 0;
    const contentStart = i + 1;
    for (let j = i; j < str.length; j++) {
      if (str[j] === '\\' && j + 1 < str.length) {
        j++;
        continue;
      }
      if (str[j] === '{') depth++;
      else if (str[j] === '}') {
        depth--;
        if (depth === 0) return { text: str.slice(contentStart, j), next: j + 1 };
      }
    }
    return { text: str.slice(contentStart), next: str.length };
  }
  if (str[i] === '\\') {
    const cmdMatch = str.slice(i + 1).match(/^[A-Za-z]+|^./);
    if (cmdMatch) {
      const len = 1 + cmdMatch[0].length;
      return { text: str.slice(i, i + len), next: i + len };
    }
  }
  // Read a full Unicode code point so unbraced astral symbols like `\hat𝔸` never split UTF-16 surrogate pairs.
  const cp = str.codePointAt(i);
  const ch = String.fromCodePoint(cp);
  return { text: ch, next: i + ch.length };
}

function readLatexOptionalBracket(str, start) {
  let i = start;
  while (i < str.length && (str[i] === ' ' || str[i] === '\t')) i++;
  if (i >= str.length || str[i] !== '[') return null;
  let depth = 0;
  for (let j = i; j < str.length; j++) {
    if (str[j] === '\\' && j + 1 < str.length) {
      j++;
      continue;
    }
    if (str[j] === '[') depth++;
    else if (str[j] === ']') {
      depth--;
      if (depth === 0) return { text: str.slice(i + 1, j), next: j + 1 };
    }
  }
  return null;
}

function renderLatexTextArg(raw) {
  // Single-pass unescape so literal escaped braces `\{` / `\}` survive while grouping braces `{` / `}` are stripped.
  return raw
    .replace(/\\(?:quad|qquad)/g, '  ')
    .replace(/\\([%&_#$^{},:; ])|[{}]/g, (_m, esc) => {
      if (esc === undefined) return '';
      if (esc === ',' || esc === ':' || esc === ';') return ' ';
      return esc;
    });
}

function isWrappedInSingleMatchingPair(plain, openCh, closeCh) {
  if (!plain.startsWith(openCh) || !plain.endsWith(closeCh)) return false;
  let depth = 0;
  for (let i = 0; i < plain.length; i++) {
    if (plain[i] === openCh) depth++;
    else if (plain[i] === closeCh) {
      depth--;
      if (depth === 0 && i < plain.length - 1) return false;
    }
  }
  return depth === 0;
}

function needsFractionParens(rendered) {
  const plain = stripVTControlCharacters(rendered).trim();
  if (!plain || [...plain].length <= 1) return false;
  if (isWrappedInSingleMatchingPair(plain, '(', ')') || isWrappedInSingleMatchingPair(plain, '[', ']')) {
    return false;
  }
  return /[\s+\-−/=<>×·]/.test(plain);
}

export function renderLatexMath(expr, c = null) {
  const style = c || new Chalk({ level: 0 });
  const src = String(expr ?? '').trim();
  if (!src) return '';

  function parse(str, depth = 0) {
    if (depth > 16) return str;
    let out = '';
    let i = 0;
    while (i < str.length) {
      const ch = str[i];

      if (ch === '\\') {
        const next = str[i + 1];
        if (next === undefined) {
          out += '\\';
          i++;
          continue;
        }
        // Single-character escaped symbols and spacing commands
        if (!/[A-Za-z]/.test(next)) {
          i += 2;
          if (next === '\\') out += '; ';
          else if (next === ',' || next === ':' || next === ';' || next === ' ') out += ' ';
          else if (next === '!') { /* negative thin space: emit nothing */ }
          else if (next === '|') out += '‖';
          else out += next;
          continue;
        }

        const cmdMatch = str.slice(i + 1).match(/^[A-Za-z]+/);
        const cmd = cmdMatch[0];
        i += 1 + cmd.length;

        if (cmd === 'quad') { out += '  '; continue; }
        if (cmd === 'qquad') { out += '    '; continue; }
        if (cmd === 'enspace' || cmd === 'thinspace' || cmd === 'medspace' || cmd === 'thickspace') {
          out += ' ';
          continue;
        }
        if (cmd === 'hspace' || cmd === 'vspace' || cmd === 'phantom' || cmd === 'hphantom' || cmd === 'vphantom') {
          const arg = readLatexGroup(str, i);
          i = arg.next;
          if (cmd === 'hspace') out += ' ';
          continue;
        }
        if (cmd === 'begin' || cmd === 'end') {
          const env = readLatexGroup(str, i);
          i = env.next;
          const envName = env.text.trim();
          if (cmd === 'begin') {
            if (envName === 'pmatrix') out += '(';
            else if (envName === 'bmatrix') out += '[';
            else if (envName === 'vmatrix') out += '|';
            else if (envName === 'Vmatrix') out += '‖';
            else if (envName === 'Bmatrix' || envName === 'cases') out += '{ ';
          } else {
            if (envName === 'pmatrix') out += ')';
            else if (envName === 'bmatrix') out += ']';
            else if (envName === 'vmatrix') out += '|';
            else if (envName === 'Vmatrix') out += '‖';
            else if (envName === 'Bmatrix') out += ' }';
          }
          continue;
        }
        if (LATEX_SIZING_MODIFIERS.has(cmd)) {
          if (cmd === 'left' || cmd === 'right') {
            let k = i;
            while (k < str.length && (str[k] === ' ' || str[k] === '\t')) k++;
            if (str[k] === '.') i = k + 1; // invisible delimiter \left. / \right.
          }
          continue;
        }
        if (cmd === 'not') {
          let k = i;
          while (k < str.length && (str[k] === ' ' || str[k] === '\t')) k++;
          if (str[k] === '\\') {
            const relMatch = str.slice(k + 1).match(/^[A-Za-z]+/);
            if (relMatch && Object.prototype.hasOwnProperty.call(LATEX_NEGATED_RELATIONS, relMatch[0])) {
              out += LATEX_NEGATED_RELATIONS[relMatch[0]];
              i = k + 1 + relMatch[0].length;
              continue;
            }
          } else if (k < str.length && Object.prototype.hasOwnProperty.call(LATEX_NEGATED_RELATIONS, str[k])) {
            out += LATEX_NEGATED_RELATIONS[str[k]];
            i = k + 1;
            continue;
          }
          out += '¬';
          continue;
        }
        if (cmd === 'frac' || cmd === 'dfrac' || cmd === 'tfrac' || cmd === 'cfrac') {
          const numArg = readLatexGroup(str, i);
          const denArg = readLatexGroup(str, numArg.next);
          i = denArg.next;
          const num = parse(numArg.text, depth + 1).trim();
          const den = parse(denArg.text, depth + 1).trim();
          const numOut = needsFractionParens(num) ? `(${num})` : num;
          const denOut = needsFractionParens(den) ? `(${den})` : den;
          const fracOut = `${numOut}/${denOut}`;
          // If immediately raised to a power (`\frac{a}{b}^2`), group as `(a/b)²` so the exponent binds to the fraction.
          let k = i;
          while (k < str.length && (str[k] === ' ' || str[k] === '\t')) k++;
          if (str[k] === '^') {
            out += `(${fracOut})`;
          } else {
            out += fracOut;
          }
          continue;
        }
        if (cmd === 'binom' || cmd === 'dbinom' || cmd === 'tbinom') {
          const topArg = readLatexGroup(str, i);
          const botArg = readLatexGroup(str, topArg.next);
          i = botArg.next;
          const top = parse(topArg.text, depth + 1).trim();
          const bot = parse(botArg.text, depth + 1).trim();
          out += `C(${top}, ${bot})`;
          continue;
        }
        if (cmd === 'sqrt') {
          const opt = readLatexOptionalBracket(str, i);
          let rootPrefix = '';
          if (opt) {
            i = opt.next;
            const rawIdx = parse(opt.text, depth + 1);
            const supIdx = tryConvertScript(rawIdx, LATEX_SUPERSCRIPT, '^');
            // Preserve an explicit root-index cue (`^(q)√x`) if the index has no Unicode superscript glyph.
            rootPrefix = supIdx.startsWith('^') ? `^(${rawIdx.trim()})` : supIdx;
          }
          const bodyArg = readLatexGroup(str, i);
          i = bodyArg.next;
          const body = parse(bodyArg.text, depth + 1).trim();
          const plainBody = stripVTControlCharacters(body);
          const bodyOut = [...plainBody].length > 1 ? `(${body})` : body;
          out += `${rootPrefix}√${bodyOut}`;
          continue;
        }
        if (cmd === 'pmod') {
          const arg = readLatexGroup(str, i);
          i = arg.next;
          out += ` (mod ${parse(arg.text, depth + 1).trim()})`;
          continue;
        }
        if (cmd === 'mathbb' || cmd === 'Bbb') {
          const arg = readLatexGroup(str, i);
          i = arg.next;
          out += mapUnicodeAlphabet(parse(arg.text, depth + 1), LATEX_BLACKBOARD);
          continue;
        }
        if (cmd === 'mathcal' || cmd === 'mathscr') {
          const arg = readLatexGroup(str, i);
          i = arg.next;
          out += mapUnicodeAlphabet(parse(arg.text, depth + 1), LATEX_MATHCAL);
          continue;
        }
        if (cmd === 'mathfrak') {
          const arg = readLatexGroup(str, i);
          i = arg.next;
          out += mapUnicodeAlphabet(parse(arg.text, depth + 1), LATEX_MATHFRAK);
          continue;
        }
        if (cmd === 'mathbf' || cmd === 'boldsymbol' || cmd === 'bm' || cmd === 'textbf') {
          const arg = readLatexGroup(str, i);
          i = arg.next;
          const inner = cmd === 'textbf' ? renderLatexTextArg(arg.text) : parse(arg.text, depth + 1);
          out += style.bold(inner);
          continue;
        }
        if (cmd === 'mathit' || cmd === 'textit' || cmd === 'emph') {
          const arg = readLatexGroup(str, i);
          i = arg.next;
          const inner = cmd === 'mathit' ? parse(arg.text, depth + 1) : renderLatexTextArg(arg.text);
          out += style.italic(inner);
          continue;
        }
        if (cmd === 'texttt') {
          const arg = readLatexGroup(str, i);
          i = arg.next;
          out += style.hex('#67E8F9')(renderLatexTextArg(arg.text));
          continue;
        }
        if (cmd === 'text' || cmd === 'textrm' || cmd === 'textsf' || cmd === 'mbox') {
          const arg = readLatexGroup(str, i);
          i = arg.next;
          out += renderLatexTextArg(arg.text);
          continue;
        }
        if (cmd === 'mathrm' || cmd === 'mathsf' || cmd === 'operatorname' || cmd === 'operatorname*') {
          const arg = readLatexGroup(str, i);
          i = arg.next;
          out += parse(arg.text, depth + 1);
          continue;
        }
        if (cmd === 'underbrace' || cmd === 'overbrace' || cmd === 'underline') {
          const arg = readLatexGroup(str, i);
          i = arg.next;
          out += parse(arg.text, depth + 1);
          continue;
        }
        if (Object.prototype.hasOwnProperty.call(LATEX_COMBINING_ACCENTS, cmd)) {
          const arg = readLatexGroup(str, i);
          i = arg.next;
          const inner = parse(arg.text, depth + 1);
          out += applyCombiningAccent(inner, LATEX_COMBINING_ACCENTS[cmd]);
          continue;
        }
        if (Object.prototype.hasOwnProperty.call(LATEX_MATH_SYMBOLS, cmd)) {
          out += LATEX_MATH_SYMBOLS[cmd];
          continue;
        }
        // Unknown LaTeX command: render command name cleanly without raw backslash.
        out += cmd;
        continue;
      }

      if (ch === '^' || ch === '_') {
        const arg = readLatexGroup(str, i + 1);
        i = arg.next;
        const inner = parse(arg.text, depth + 1);
        out += tryConvertScript(
          inner,
          ch === '^' ? LATEX_SUPERSCRIPT : LATEX_SUBSCRIPT,
          ch,
        );
        continue;
      }

      if (ch === '{') {
        const group = readLatexGroup(str, i);
        i = group.next;
        out += parse(group.text, depth + 1);
        continue;
      }
      if (ch === '}') {
        i++;
        continue;
      }
      if (ch === '~') {
        out += ' ';
        i++;
        continue;
      }
      if (ch === '&') {
        out += ' ';
        i++;
        continue;
      }

      out += ch;
      i++;
    }
    return out;
  }

  return parse(src, 0).replace(/[ \t]{2,}/g, m => (m.length >= 4 ? '  ' : ' ')).trim();
}

function isEscapedAt(str, idx) {
  let bs = 0;
  for (let i = idx - 1; i >= 0 && str[i] === '\\'; i--) bs++;
  return bs % 2 === 1;
}

function replaceDelimitedMathLinear(str, openDelim, closeDelim, { disallowEdgeSpace = false } = {}, render) {
  // Strictly O(n) single-pass scanner (avoids quadratic backtracking on repeated unmatched delimiters).
  if (!str.includes(openDelim) || !str.includes(closeDelim)) return str;
  let out = '';
  let idx = 0;
  while (idx < str.length) {
    const open = str.indexOf(openDelim, idx);
    if (open < 0) {
      out += str.slice(idx);
      break;
    }
    if (isEscapedAt(str, open)) {
      out += str.slice(idx, open + openDelim.length);
      idx = open + openDelim.length;
      continue;
    }
    const bodyStart = open + openDelim.length;
    if (disallowEdgeSpace && (bodyStart >= str.length || /\s/.test(str[bodyStart]))) {
      out += str.slice(idx, bodyStart);
      idx = bodyStart;
      continue;
    }
    let searchFrom = bodyStart;
    let close = -1;
    while (searchFrom < str.length) {
      const candidate = str.indexOf(closeDelim, searchFrom);
      const nl = str.indexOf('\n', searchFrom);
      if (candidate < 0 || (nl >= 0 && nl < candidate)) break;
      if (isEscapedAt(str, candidate)) {
        searchFrom = candidate + closeDelim.length;
        continue;
      }
      close = candidate;
      break;
    }
    if (close < 0) {
      // No matching closer exists on this line; skip past remaining opens on this line in O(1) amortized time.
      const nl = str.indexOf('\n', bodyStart);
      if (nl < 0) {
        out += str.slice(idx);
        break;
      }
      out += str.slice(idx, nl + 1);
      idx = nl + 1;
      continue;
    }
    const inner = str.slice(bodyStart, close);
    if (!inner || (disallowEdgeSpace && /\s$/.test(inner))) {
      out += str.slice(idx, bodyStart);
      idx = bodyStart;
      continue;
    }
    out += str.slice(idx, open) + render(inner);
    idx = close + closeDelim.length;
  }
  return out;
}

function replaceInlineLatexMath(text, c, stash) {
  let out = String(text);

  // 1. Inline display math `$$...$$` and explicit LaTeX `\[...\]`, `\(...\)` (strictly O(n))
  out = replaceDelimitedMathLinear(out, '$$', '$$', { disallowEdgeSpace: true }, expr => stash(renderLatexMath(expr, c)));
  out = replaceDelimitedMathLinear(out, '\\[', '\\]', {}, expr => stash(renderLatexMath(expr, c)));
  out = replaceDelimitedMathLinear(out, '\\(', '\\)', {}, expr => stash(renderLatexMath(expr, c)));

  // 2. Currency-safe & shell-variable-safe inline `$...$` (brace-depth aware):
  //    - opening `$` cannot be escaped, preceded by `$` or alphanumeric, or followed by whitespace/`$`
  //    - rejects shell variable expansions (`$HOME/bin:$PATH`, `${HOME}/${USER}`, `$HOME$USER`, `$HOME/.local/bin:$PATH`)
  //      and currency ranges (`$5 to $10`, `$5+$10`, `$.50-$.50`)
  let result = '';
  let idx = 0;
  while (idx < out.length) {
    const open = out.indexOf('$', idx);
    if (open < 0) {
      result += out.slice(idx);
      break;
    }
    const prevCh = open > 0 ? out[open - 1] : '';
    const afterOpen = open + 1 < out.length ? out[open + 1] : '';
    if (
      isEscapedAt(out, open) ||
      prevCh === '$' ||
      /[A-Za-z0-9_]/.test(prevCh) ||
      !afterOpen ||
      /\s/.test(afterOpen) ||
      afterOpen === '$'
    ) {
      result += out.slice(idx, open + 1);
      idx = open + 1;
      continue;
    }
    // Skip shell brace expansion `${VAR}` right at the opening delimiter.
    if (afterOpen === '{' && /^\{\s*[A-Za-z_][A-Za-z0-9_]*\s*\}/.test(out.slice(open + 1))) {
      result += out.slice(idx, open + 1);
      idx = open + 1;
      continue;
    }
    // Search for matching unescaped closing `$` on the same line, respecting brace depth
    // so `$x + \text{for $y$}$` matches the outer closing `$` rather than stopping inside `\text{...}`.
    let close = -1;
    let firstUnescapedDollar = -1;
    let braceDepth = 0;
    for (let j = open + 1; j < out.length; j++) {
      if (out[j] === '\\' && j + 1 < out.length) {
        j++;
        continue;
      }
      if (out[j] === '\n') break;
      if (out[j] === '{') braceDepth++;
      else if (out[j] === '}' && braceDepth > 0) braceDepth--;
      else if (out[j] === '$') {
        if (firstUnescapedDollar < 0) firstUnescapedDollar = j;
        if (braceDepth === 0) {
          close = j;
          break;
        }
      }
    }
    if (close < 0 && braceDepth > 0) close = firstUnescapedDollar;
    if (close < 0) {
      result += out.slice(idx, open + 1);
      idx = open + 1;
      continue;
    }
    const inner = out.slice(open + 1, close);
    const beforeClose = inner[inner.length - 1] || '';
    const afterClose = close + 1 < out.length ? out[close + 1] : '';
    const afterClose2 = close + 2 < out.length ? out[close + 2] : '';
    const looksLikeDecimalCurrency =
      (afterClose === '.' && /\d/.test(afterClose2)) ||
      (/^\.\d+[^\s]*[-–—/+:,]$/.test(inner) && (/\d/.test(afterClose) || afterClose === '.'));
    const looksLikeShellVarChain =
      afterClose === '{' ||
      (/^[A-Za-z_][A-Za-z0-9_]*(?:[/.:-][A-Za-z0-9_.\-/:]*)*[/:=,+*-]?$/.test(inner) &&
        /[A-Za-z_{]/.test(afterClose) &&
        (/[A-Z_]{2,}/.test(inner) || /[/:=,+*-]$/.test(inner)));
    const looksLikeCurrencyOrShell =
      /\s/.test(beforeClose) ||
      /[0-9]/.test(afterClose) ||
      afterClose === '$' ||
      looksLikeDecimalCurrency ||
      looksLikeShellVarChain;
    if (!inner || looksLikeCurrencyOrShell) {
      result += out.slice(idx, open + 1);
      idx = open + 1;
      continue;
    }
    result += out.slice(idx, open) + stash(renderLatexMath(inner, c));
    idx = close + 1;
  }

  return result;
}

function renderInlineMarkdown(text, c) {
  const placeholders = [];
  const stash = value => {
    const token = `\x00MDPH${placeholders.length}\x00`;
    placeholders.push(value);
    return token;
  };
  const restorePlaceholders = str => {
    let cur = str;
    for (let i = placeholders.length - 1; i >= 0; i--) {
      // Callback avoids special `$&` / `$'` replacement-pattern expansion on literal math text.
      cur = cur.replaceAll(`\x00MDPH${i}\x00`, () => placeholders[i]);
    }
    return cur;
  };

  // 1. Protect inline code spans first (supporting single and multi-backtick CommonMark runs)
  //    so inner symbols and pipes are never formatted.
  let out = replaceInlineCodeSpans(String(text), code =>
    stash(c.bold.hex('#67E8F9')(code)),
  );

  // 2. Markdown links [label](https://...) — render inline LaTeX math inside link labels too (`[$x_1$](...)`).
  out = out.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label, url) => {
    if (label.trim() === url.trim()) {
      return stash(c.underline.hex('#60A5FA')(url));
    }
    const labelPlaceholders = [];
    const labelWithMath = replaceInlineLatexMath(label, c, val => {
      const tok = `\x00LMPH${labelPlaceholders.length}\x00`;
      labelPlaceholders.push(val);
      return tok;
    });
    let renderedLabel = labelWithMath;
    for (let i = labelPlaceholders.length - 1; i >= 0; i--) {
      renderedLabel = renderedLabel.replaceAll(`\x00LMPH${i}\x00`, () => labelPlaceholders[i]);
    }
    return stash(`${c.underline.hex('#60A5FA')(renderedLabel)} ${c.dim(`(${url})`)}`);
  });

  // 2.5. LaTeX math ($...$, $$...$$, \(...\), \[...\]) rendered to crisp Unicode + Chalk bold/italic
  //      and stashed BEFORE markdown emphasis/unescaping so `*`, `_`, and `\` inside math stay intact.
  out = replaceInlineLatexMath(out, c, stash);

  // 3. Bold, strikethrough, and italic (avoiding underscore italics so snake_case stays intact).
  //    Re-open bold/italic SGR after nested resets (`**$\mathbf{x} + y$**`) so trailing text keeps enclosing emphasis.
  out = out.replace(/\*\*(?=\S)([\s\S]+?)(?<=\S)\*\*/g, (_m, inner) => {
    const restored = restorePlaceholders(inner).replaceAll('\x1b[22m', '\x1b[1m');
    return stash(c.bold(restored));
  });
  out = out.replace(/~~(?=\S)([^~\n]+?)(?<=\S)~~/g, (_m, inner) => c.strikethrough.dim(inner));
  out = out.replace(/(?<!\*)\*(?!\s)([^\*\n]+?)(?<!\s)\*(?!\*)/g, (_m, inner) => {
    const restored = restorePlaceholders(inner).replaceAll('\x1b[23m', '\x1b[3m');
    return stash(c.italic(restored));
  });

  // 4. Unescape common backslash-escaped markdown characters
  out = out.replace(/\\([\\`*_{}[\]()#+\-.!|>~])/g, '$1');

  // 5. Restore remaining placeholders literally
  return restorePlaceholders(out);
}

function countBacktickRun(str, idx) {
  let end = idx;
  while (end < str.length && str[end] === '`') end++;
  return end - idx;
}

function findClosingBacktickRun(str, startIdx, tickLen, stopAtNewline = false) {
  let i = startIdx;
  while (i < str.length) {
    if (stopAtNewline && str[i] === '\n') return -1;
    if (str[i] === '`') {
      const run = countBacktickRun(str, i);
      if (run === tickLen) return i;
      i += run;
      continue;
    }
    i++;
  }
  return -1;
}

function hasClosingBacktickRun(str, startIdx, tickLen) {
  return findClosingBacktickRun(str, startIdx, tickLen, false) !== -1;
}

function replaceInlineCodeSpans(str, renderCode) {
  if (!str.includes('`')) return str;
  let out = '';
  let i = 0;
  while (i < str.length) {
    if (str[i] === '`') {
      if (isEscapedAt(str, i)) {
        out += '`';
        i++;
        continue;
      }
      const run = countBacktickRun(str, i);
      const closeIdx = findClosingBacktickRun(str, i + run, run, true);
      if (closeIdx !== -1) {
        let code = str.slice(i + run, closeIdx);
        // CommonMark §6.1: strip one leading + trailing space when both present and not all spaces.
        if (code.length >= 2 && code.startsWith(' ') && code.endsWith(' ') && /[^ ]/.test(code)) {
          code = code.slice(1, -1);
        }
        if (code.length > 0) {
          out += renderCode(code);
          i = closeIdx + run;
          continue;
        }
      }
      out += str.slice(i, i + run);
      i += run;
      continue;
    }
    out += str[i];
    i++;
  }
  return out;
}

function hasUnescapedPipeOutsideCode(line) {
  let codeTickLen = 0;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '`') {
      if (codeTickLen === 0 && isEscapedAt(line, i)) continue;
      const run = countBacktickRun(line, i);
      if (codeTickLen === 0) {
        if (hasClosingBacktickRun(line, i + run, run)) {
          codeTickLen = run;
        }
      } else if (run === codeTickLen) {
        codeTickLen = 0;
      }
      i += run - 1;
      continue;
    }
    if (codeTickLen === 0 && line[i] === '|' && !isEscapedAt(line, i)) {
      return true;
    }
  }
  return false;
}

function isTableCandidateLine(line) {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.includes('|')) return false;
  if (/^\|.*\|$/.test(trimmed)) return true;
  if (/^(?:#{1,6}\s|>|(?:[-*+]|\d+\.)\s|```|~~~|\$\$|\\\[)/.test(trimmed)) return false;
  if (/^(?:---+|\*\*\*+|___+)$/.test(trimmed)) return false;
  return hasUnescapedPipeOutsideCode(trimmed);
}

function isTableBodyContinuationLine(line) {
  const trimmed = line.trim();
  if (!trimmed) return false;
  if (/^(?:#{1,6}\s|>|(?:[-*+]|\d+\.)\s|```|~~~|\$\$|\\\[)/.test(trimmed)) return false;
  if (/^(?:---+|\*\*\*+|___+)$/.test(trimmed)) return false;
  return true;
}

function parseTableRow(line) {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|') && !isEscapedAt(trimmed, trimmed.length - 1)) {
    trimmed = trimmed.slice(0, -1);
  }
  const cells = [];
  let current = '';
  let codeTickLen = 0;
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] === '`') {
      if (codeTickLen === 0 && isEscapedAt(trimmed, i)) {
        current += '`';
        continue;
      }
      const run = countBacktickRun(trimmed, i);
      if (codeTickLen === 0) {
        if (hasClosingBacktickRun(trimmed, i + run, run)) {
          codeTickLen = run;
        }
      } else if (run === codeTickLen) {
        codeTickLen = 0;
      }
      current += trimmed.slice(i, i + run);
      i += run - 1;
      continue;
    }
    // Per GFM Example 200: escaped `\|` inside a table cell's inline code span unescapes to `|`.
    if (codeTickLen > 0 && trimmed[i] === '\\' && trimmed[i + 1] === '|') {
      current += '|';
      i++;
      continue;
    }
    if (codeTickLen === 0 && trimmed[i] === '|' && !isEscapedAt(trimmed, i)) {
      cells.push(current.trim());
      current = '';
      continue;
    }
    current += trimmed[i];
  }
  cells.push(current.trim());
  return cells;
}

function isTableDivider(line) {
  const trimmed = line.trim();
  if (!trimmed.includes('|')) return false;
  const hasOuter = trimmed.startsWith('|') && trimmed.endsWith('|');
  const inner = trimmed.replace(/^\|/, '').replace(/\|$/, '');
  const parts = inner.split('|').map(p => p.trim());
  if (!hasOuter && parts.length < 2) return false;
  return parts.length >= 1 && parts.every(p => /^:?-{1,}:?$/.test(p));
}

function isMatchingTableDivider(headerLine, dividerLine) {
  if (!isTableDivider(dividerLine)) return false;
  const headerCells = parseTableRow(headerLine);
  const dividerCells = parseTableRow(dividerLine);
  return headerCells.length > 0 && headerCells.length === dividerCells.length;
}

function parseTableAlignments(dividerLine, colCount) {
  const cells = parseTableRow(dividerLine);
  return Array.from({ length: colCount }, (_, i) => {
    const spec = (cells[i] || '').trim();
    const left = spec.startsWith(':');
    const right = spec.endsWith(':');
    if (left && right) return 'center';
    if (right) return 'right';
    return 'left';
  });
}

function replaceCellBreaksWithSentinel(rawCell, sentinel) {
  const str = String(rawCell ?? '');
  if (!/<br\s*\/?>/i.test(str)) return str;
  let out = '';
  let codeTickLen = 0;
  for (let i = 0; i < str.length; i++) {
    if (str[i] === '`') {
      if (codeTickLen === 0 && isEscapedAt(str, i)) {
        out += '`';
        continue;
      }
      const run = countBacktickRun(str, i);
      if (codeTickLen === 0) {
        if (hasClosingBacktickRun(str, i + run, run)) {
          codeTickLen = run;
        }
      } else if (run === codeTickLen) {
        codeTickLen = 0;
      }
      out += str.slice(i, i + run);
      i += run - 1;
      continue;
    }
    if (codeTickLen === 0 && str[i] === '<') {
      const brMatch = str.slice(i).match(/^<br\s*\/?>/i);
      if (brMatch) {
        out += sentinel;
        i += brMatch[0].length - 1;
        continue;
      }
    }
    out += str[i];
  }
  return out;
}

function trimAnsiEdgeSpaces(str, { leading = false, trailing = true } = {}) {
  let out = String(str ?? '');
  if (leading && out.length > 0) {
    // O(n) linear scan: skip leading SGR sequences (including colon sub-params), then strip spaces right after them.
    let i = 0;
    while (i < out.length && out.charCodeAt(i) === 0x1b && out[i + 1] === '[') {
      let j = i + 2;
      while (j < out.length && ((out.charCodeAt(j) >= 0x30 && out.charCodeAt(j) <= 0x39) || out[j] === ';' || out[j] === ':')) j++;
      if (j < out.length && out[j] === 'm') {
        i = j + 1;
      } else {
        break;
      }
    }
    let spaceEnd = i;
    while (spaceEnd < out.length && out[spaceEnd] === ' ') spaceEnd++;
    if (spaceEnd > i) {
      out = out.slice(0, i) + out.slice(spaceEnd);
    }
  }
  if (trailing && out.length > 0) {
    // O(n) linear backward scan: skip trailing SGR sequences (including colon sub-params), then strip spaces right before them.
    let tailStart = out.length;
    while (tailStart > 0 && out[tailStart - 1] === 'm') {
      let j = tailStart - 2;
      while (j >= 0 && ((out.charCodeAt(j) >= 0x30 && out.charCodeAt(j) <= 0x39) || out[j] === ';' || out[j] === ':')) j--;
      if (j >= 1 && out[j] === '[' && out.charCodeAt(j - 1) === 0x1b) {
        tailStart = j - 1;
      } else {
        break;
      }
    }
    let contentEnd = tailStart;
    while (contentEnd > 0 && out[contentEnd - 1] === ' ') contentEnd--;
    if (contentEnd < tailStart) {
      out = out.slice(0, contentEnd) + out.slice(tailStart);
    }
  }
  return out;
}

function splitAnsiOnSentinel(rendered, sentinel) {
  const str = String(rendered ?? '');
  const state = createSgrState();
  const ansiRe = /\x1b\[([0-9;:]*)m/g;
  const parts = sentinel && str.includes(sentinel) ? str.split(sentinel) : [str];
  const out = [];

  for (let idx = 0; idx < parts.length; idx++) {
    const rawPart = parts[idx];
    const prefix = idx > 0 ? serializeSgrState(state) : '';
    ansiRe.lastIndex = 0;
    let m;
    while ((m = ansiRe.exec(rawPart)) !== null) {
      applySgrState(state, m[1]);
    }
    const needsReset = hasActiveSgrState(state);
    // Only trim spaces adjacent to `<br>` boundaries so significant spaces inside single-line code spans stay intact.
    const segmentText = parts.length > 1
      ? trimAnsiEdgeSpaces(prefix + rawPart, { leading: idx > 0, trailing: idx < parts.length - 1 })
      : prefix + rawPart;
    // Always close any dangling SGR state so cell colors/styles never bleed into borders or adjacent cells.
    out.push(needsReset ? segmentText + '\x1b[0m' : segmentText);
  }
  return out.length ? out : [''];
}

function renderTableCellSegments(rawCell, c, { isHeader = false } = {}) {
  // Expand tabs deterministically before measuring/wrapping so cell width never depends on absolute terminal column.
  const normalized = String(rawCell ?? '').replace(/\t/g, '  ');
  // Bounded-length collision-safe sentinel (avoids O(n^2) growth on adversarial inputs).
  let sentinelId = 0;
  let sentinel = '\uE000NEONBR0\uE000';
  while (normalized.includes(sentinel)) {
    sentinel = `\uE000NEONBR${++sentinelId}\uE000`;
  }
  const withBreaks = replaceCellBreaksWithSentinel(normalized, sentinel);
  const inline = renderInlineMarkdown(withBreaks, c);
  const styled = isHeader ? c.bold.hex('#38BDF8')(inline) : inline;
  return splitAnsiOnSentinel(styled, withBreaks.includes(sentinel) ? sentinel : '');
}

function maxGraphemeWidthInText(str) {
  const plain = stripVTControlCharacters(String(str ?? ''));
  if (!plain || !/[^\x20-\x7e]/.test(plain)) return 1;
  let maxW = 1;
  for (const { segment } of GRAPHEME_SEGMENTER.segment(plain)) {
    const w = graphemeWidth(segment);
    if (w > maxW) maxW = w;
  }
  return maxW;
}

function alignCell(rendered, targetWidth, align = 'left') {
  const text = String(rendered ?? '');
  const w = displayWidth(text);
  if (w >= targetWidth) return text;
  const pad = targetWidth - w;
  if (align === 'right') return ' '.repeat(pad) + text;
  if (align === 'center') {
    const left = Math.floor(pad / 2);
    return ' '.repeat(left) + text + ' '.repeat(pad - left);
  }
  return text + ' '.repeat(pad);
}

function wrapCellLines(renderedSegments, colWidth) {
  const out = [];
  for (const seg of renderedSegments) {
    if (!seg) {
      out.push('');
      continue;
    }
    const wrappedLines = wrapAnsiLine(seg, colWidth);
    for (let i = 0; i < wrappedLines.length; i++) {
      // Only strip wrap-induced trailing spaces when a segment actually wrapped across lines.
      out.push(wrappedLines.length > 1 ? trimAnsiEdgeSpaces(wrappedLines[i], { leading: false, trailing: true }) : wrappedLines[i]);
    }
  }
  return out.length ? out : [''];
}

function computeTableColumnWidths(naturalWidths, availContent, minGraphemeWidths = null) {
  const colCount = naturalWidths.length;
  const naturalSum = naturalWidths.reduce((a, b) => a + b, 0);
  if (naturalSum <= availContent) {
    return { mode: 'table', colWidths: [...naturalWidths] };
  }

  const minWidths = naturalWidths.map((w, i) => {
    const floor = minGraphemeWidths ? Math.max(1, minGraphemeWidths[i] || 1) : 1;
    return Math.max(floor, Math.min(w, w >= 24 ? 14 : 12));
  });
  const minSum = minWidths.reduce((a, b) => a + b, 0);
  if (colCount >= 2 && (availContent < colCount * 4 || minSum > availContent)) {
    return { mode: 'cards', colWidths: null };
  }

  const colWidths = new Array(colCount).fill(0);
  const flexible = new Set(naturalWidths.map((_, i) => i));
  let remainingBudget = Math.max(colCount, availContent);

  // Water-fill: lock naturally narrow columns at their full width ONLY when doing so still leaves
  // enough budget for every remaining flexible column's minimum width.
  let remainingFloorSum = minSum;
  let lockedAny = true;
  while (lockedAny && flexible.size > 0) {
    lockedAny = false;
    const fairShare = remainingBudget / flexible.size;
    for (const i of [...flexible]) {
      const otherFloorSum = remainingFloorSum - minWidths[i];
      if (naturalWidths[i] <= fairShare && remainingBudget - naturalWidths[i] >= otherFloorSum) {
        colWidths[i] = naturalWidths[i];
        remainingBudget -= naturalWidths[i];
        remainingFloorSum = otherFloorSum;
        flexible.delete(i);
        lockedAny = true;
      }
    }
  }

  if (flexible.size > 0) {
    const flexIdx = [...flexible];
    const floorSum = flexIdx.reduce((acc, i) => acc + minWidths[i], 0);
    if (remainingBudget < floorSum) {
      // Only reachable for a 1-column ultra-narrow terminal; clamp cleanly without exceeding budget.
      const totalNat = flexIdx.reduce((acc, i) => acc + naturalWidths[i], 0) || flexIdx.length;
      let used = 0;
      const fracs = flexIdx.map(i => {
        const exact = (remainingBudget * naturalWidths[i]) / totalNat;
        const base = Math.max(1, Math.min(naturalWidths[i], Math.floor(exact)));
        colWidths[i] = base;
        used += base;
        return { i, rem: exact - base };
      });
      fracs.sort((a, b) => b.rem - a.rem);
      let leftover = remainingBudget - used;
      for (const item of fracs) {
        if (leftover <= 0) break;
        if (colWidths[item.i] < naturalWidths[item.i]) {
          colWidths[item.i]++;
          leftover--;
        }
      }
    } else {
      // Preserve every column's minimum readable/grapheme width, then distribute surplus proportionally.
      const extra = remainingBudget - floorSum;
      for (const i of flexIdx) colWidths[i] = minWidths[i];
      const totalDemand = flexIdx.reduce((acc, i) => acc + Math.max(0, naturalWidths[i] - minWidths[i]), 0);
      if (totalDemand > 0 && extra > 0) {
        let distributed = 0;
        const fracs = flexIdx.map(i => {
          const demand = Math.max(0, naturalWidths[i] - minWidths[i]);
          const exact = (extra * demand) / totalDemand;
          const add = Math.min(demand, Math.floor(exact));
          colWidths[i] += add;
          distributed += add;
          return { i, rem: exact - add };
        });
        fracs.sort((a, b) => b.rem - a.rem);
        let leftover = extra - distributed;
        for (const item of fracs) {
          if (leftover <= 0) break;
          if (colWidths[item.i] < naturalWidths[item.i]) {
            colWidths[item.i]++;
            leftover--;
          }
        }
      }
    }
  }

  return { mode: 'table', colWidths };
}

function renderTableCards(headerLabels, renderedSparseRows, c, { tableIndent, termWidth }) {
  const out = [];
  const indentW = displayWidth(tableIndent);
  let maxCardGraphemeW = 1;
  for (const h of headerLabels) maxCardGraphemeW = Math.max(maxCardGraphemeW, maxGraphemeWidthInText(h));
  for (const entries of renderedSparseRows) {
    for (const { segs } of entries) {
      for (const s of segs) maxCardGraphemeW = Math.max(maxCardGraphemeW, maxGraphemeWidthInText(s));
    }
  }

  const bulletPrefixW = termWidth >= maxCardGraphemeW + 2 ? 2 : 0;
  const effectiveIndentW = Math.max(0, Math.min(indentW, termWidth - bulletPrefixW - maxCardGraphemeW));
  const effectiveIndent = effectiveIndentW === indentW ? tableIndent : ' '.repeat(effectiveIndentW);
  const rightMargin = termWidth - effectiveIndentW >= 20 ? 1 : 0;
  const maxCardLineWidth = Math.max(maxCardGraphemeW, termWidth - effectiveIndentW - rightMargin);
  const cardWidth = Math.max(maxCardGraphemeW, maxCardLineWidth - bulletPrefixW);
  const bulletLead = bulletPrefixW === 2 ? `${effectiveIndent}${c.hex('#38BDF8')('▪')} ` : effectiveIndent;
  const contLead = bulletPrefixW === 2 ? `${effectiveIndent}  ` : effectiveIndent;

  if (!renderedSparseRows.length) {
    const headerSummary = headerLabels.filter(Boolean).map(h => c.bold.hex('#38BDF8')(h)).join(c.dim(' · '));
    for (const line of wrapAnsiLine(headerSummary, maxCardLineWidth)) {
      out.push(`${effectiveIndent}${trimAnsiEdgeSpaces(line)}`);
    }
    return out.join('\n') + '\n';
  }

  for (let r = 0; r < renderedSparseRows.length; r++) {
    if (r > 0) out.push('');
    const entries = renderedSparseRows[r];
    let emittedAny = false;
    for (const { col, segs } of entries) {
      const nonEmptySegs = segs.filter(s => displayWidth(s) > 0);
      if (!nonEmptySegs.length) continue;
      const label = headerLabels[col] || `Col ${col + 1}`;
      const labelStyled = c.bold.hex('#38BDF8')(`${label}:`);
      const firstLine = `${labelStyled} ${nonEmptySegs[0]}`;
      const wrappedFirst = wrapAnsiLine(firstLine, cardWidth);
      const lead = !emittedAny ? bulletLead : contLead;
      for (let li = 0; li < wrappedFirst.length; li++) {
        out.push((li === 0 ? lead : contLead) + trimAnsiEdgeSpaces(wrappedFirst[li]));
      }
      for (let si = 1; si < nonEmptySegs.length; si++) {
        for (const wl of wrapAnsiLine(nonEmptySegs[si], cardWidth)) {
          out.push(contLead + trimAnsiEdgeSpaces(wl));
        }
      }
      emittedAny = true;
    }
    if (!emittedAny) {
      out.push(`${bulletLead}${c.dim('—')}`);
    }
  }

  return out.join('\n') + '\n';
}

function renderTable(lines, c, { width = 80, indent = '' } = {}) {
  const parsedRows = lines.map(parseTableRow);
  const header = parsedRows[0] || [];
  // Per GFM spec (Example 204), table schema is defined by the header row; excess body cells are ignored.
  const colCount = Math.max(1, header.length);
  const body = parsedRows.slice(2);

  const tableIndent = indent || '  ';
  const indentW = displayWidth(tableIndent);
  const termWidth = Math.max(1, Number(width) || 80);
  const rightMargin = termWidth - indentW >= 20 ? 1 : 0;
  const maxTableWidth = Math.max(1, termWidth - indentW - rightMargin);
  const sepTotal = Math.max(0, colCount - 1) * 3;
  const availContent = maxTableWidth - sepTotal;

  // Early sparse card path: when column count already exceeds the width budget, avoid O(rows * cols)
  // dense cell materialization and render only present non-empty cells directly.
  if (colCount >= 2 && availContent < colCount * 4) {
    const headerLabels = Array.from({ length: colCount }, (_, i) =>
      renderTableCellSegments(header[i] ?? '', c, { isHeader: false })
        .map(seg => stripVTControlCharacters(seg).trim())
        .filter(Boolean)
        .join(' '),
    );
    const sparseRows = body.map(row => {
      const entries = [];
      const limit = Math.min(row.length, colCount);
      for (let col = 0; col < limit; col++) {
        const raw = row[col];
        if (!raw) continue;
        entries.push({ col, segs: renderTableCellSegments(raw, c, { isHeader: false }) });
      }
      return entries;
    });
    return renderTableCards(headerLabels, sparseRows, c, { tableIndent, termWidth });
  }

  const alignments = parseTableAlignments(lines[1] || '', colCount);
  const renderedHeader = Array.from({ length: colCount }, (_, i) =>
    renderTableCellSegments(header[i] ?? '', c, { isHeader: true }),
  );
  const renderedBody = body.map(row =>
    Array.from({ length: colCount }, (_, i) =>
      renderTableCellSegments(row[i] ?? '', c, { isHeader: false }),
    ),
  );

  const naturalWidths = Array.from({ length: colCount }, (_, i) => {
    let maxW = 1;
    for (const seg of renderedHeader[i]) maxW = Math.max(maxW, displayWidth(seg));
    for (const row of renderedBody) {
      for (const seg of row[i]) maxW = Math.max(maxW, displayWidth(seg));
    }
    return maxW;
  });

  const minGraphemeWidths = Array.from({ length: colCount }, (_, i) => {
    let maxG = 1;
    for (const seg of renderedHeader[i]) maxG = Math.max(maxG, maxGraphemeWidthInText(seg));
    for (const row of renderedBody) {
      for (const seg of row[i]) maxG = Math.max(maxG, maxGraphemeWidthInText(seg));
    }
    return maxG;
  });

  // Clamp indent on single-column tables when indent + widest grapheme would overflow termWidth.
  const minSingleRowW = colCount === 1 ? minGraphemeWidths[0] : 1;
  const effectiveTableIndentW = Math.max(0, Math.min(indentW, termWidth - minSingleRowW));
  const effectiveTableIndent = effectiveTableIndentW === indentW ? tableIndent : ' '.repeat(effectiveTableIndentW);
  const effectiveRightMargin = termWidth - effectiveTableIndentW >= 20 ? 1 : 0;
  const effectiveMaxTableWidth = Math.max(minSingleRowW, termWidth - effectiveTableIndentW - effectiveRightMargin);
  const effectiveAvailContent = effectiveMaxTableWidth - sepTotal;

  const layout = computeTableColumnWidths(naturalWidths, effectiveAvailContent, minGraphemeWidths);
  if (layout.mode === 'cards') {
    const headerLabels = renderedHeader.map(segs =>
      segs.map(seg => stripVTControlCharacters(seg).trim()).filter(Boolean).join(' '),
    );
    const sparseRows = renderedBody.map(row => {
      const entries = [];
      for (let col = 0; col < row.length; col++) {
        entries.push({ col, segs: row[col] });
      }
      return entries;
    });
    return renderTableCards(headerLabels, sparseRows, c, { tableIndent, termWidth });
  }

  const wrappedHeader = renderedHeader.map((segs, i) => wrapCellLines(segs, layout.colWidths[i]));
  const wrappedBody = renderedBody.map(row => row.map((segs, i) => wrapCellLines(segs, layout.colWidths[i])));

  // Shrink-to-fit after word wrapping so unused right padding disappears while staying strictly aligned.
  const colWidths = Array.from({ length: colCount }, (_, i) => {
    let maxW = 1;
    for (const l of wrappedHeader[i]) maxW = Math.max(maxW, displayWidth(l));
    for (const row of wrappedBody) {
      for (const l of row[i]) maxW = Math.max(maxW, displayWidth(l));
    }
    return Math.max(1, maxW);
  });

  const sepStr = ` ${c.dim('│')} `;
  const ruleLine = effectiveTableIndent + c.dim(colWidths.map(w => '─'.repeat(w)).join('─┼─'));
  const hasMultiLineBodyRow = wrappedBody.some(row => row.some(cellLines => cellLines.length > 1));
  const out = [];

  const headerHeight = Math.max(1, ...wrappedHeader.map(cellLines => cellLines.length));
  for (let lineIdx = 0; lineIdx < headerHeight; lineIdx++) {
    out.push(
      effectiveTableIndent + wrappedHeader
        .map((cellLines, col) => alignCell(cellLines[lineIdx] ?? '', colWidths[col], alignments[col]))
        .join(sepStr),
    );
  }
  out.push(ruleLine);

  for (let rowIdx = 0; rowIdx < wrappedBody.length; rowIdx++) {
    if (hasMultiLineBodyRow && rowIdx > 0) {
      out.push(ruleLine);
    }
    const row = wrappedBody[rowIdx];
    const rowHeight = Math.max(1, ...row.map(cellLines => cellLines.length));
    for (let lineIdx = 0; lineIdx < rowHeight; lineIdx++) {
      out.push(
        effectiveTableIndent + row
          .map((cellLines, col) => alignCell(cellLines[lineIdx] ?? '', colWidths[col], alignments[col]))
          .join(sepStr),
      );
    }
  }
  return out.join('\n') + '\n';
}

export function formatReplyHeader(output = process.stderr) {
  const style = terminal(output);
  return style.accent('◆') + ' ' + style.strong('Neon');
}

export function formatTurnDivider(output = process.stderr, { width = null } = {}) {
  const style = terminal(output);
  const cols = Number(width) || Number(output?.columns) || 80;
  const ruleLen = Math.max(20, Math.min(cols - 2, cols));
  return style.muted('─'.repeat(ruleLen));
}

export function formatResumedPreview(loaded, {
  output = process.stderr,
  width = null,
  maxLines = 16,
  maxTurns = 2,
} = {}) {
  if (!loaded || typeof loaded !== 'object') return '';
  const style = terminal(output);
  const cols = Number(width) || Number(output?.columns) || 80;
  const ruleWidth = Math.max(20, Math.min(cols - 2, cols));
  const contentWidth = Math.max(24, cols - 4);
  const promptWidth = Math.max(20, cols - 6);

  const turns = Array.isArray(loaded.recentTurns) && loaded.recentTurns.length
    ? loaded.recentTurns.slice(-Math.max(1, maxTurns))
    : (loaded.lastPrompt || loaded.lastReply)
      ? [{ userText: loaded.lastPrompt || '', reply: loaded.lastReply || '', status: 'completed', actionCount: 0 }]
      : [];

  function headerDivider(title) {
    const label = `── ${title} `;
    const fill = Math.max(4, ruleWidth - displayWidth(label));
    return style.muted(label + '─'.repeat(fill));
  }

  function renderPromptLines(userText, maxPromptLines) {
    const clean = display(String(userText || '')).replace(/\r\n/g, '\n').trim();
    if (!clean) return [];
    const wrapped = [];
    for (const seg of clean.split('\n')) {
      const pieces = wrapAnsiLine(seg, promptWidth);
      wrapped.push(...(pieces.length ? pieces : ['']));
    }
    let shown = wrapped;
    if (wrapped.length > maxPromptLines) {
      shown = maxPromptLines <= 1
        ? [wrapped[0]]
        : [wrapped[0], style.muted(`… (${wrapped.length - maxPromptLines + 1} more lines)`), ...wrapped.slice(-(maxPromptLines - 2))];
    }
    return shown.map((line, i) => (i === 0 ? `  ${style.accent('▎ ›')} ${line}` : `      ${line}`));
  }

  function renderReplyLines(replyText, maxReplyLines) {
    const raw = String(replyText || '').trim();
    if (!raw) return [];
    const rendered = renderMarkdown(raw, { output, width: contentWidth }).replace(/\r\n/g, '\n');
    const lines = rendered.split('\n');
    while (lines.length && !stripVTControlCharacters(lines[0]).trim()) lines.shift();
    while (lines.length && !stripVTControlCharacters(lines[lines.length - 1]).trim()) lines.pop();
    if (!lines.length) return [];
    if (lines.length <= maxReplyLines) {
      return lines.map(l => (l ? `  ${l}` : ''));
    }
    const omitted = lines.length - maxReplyLines;
    const tail = lines.slice(-maxReplyLines).map(l => (l ? `  ${l}` : ''));
    return [
      `  ${style.muted(`… (${omitted} earlier ${omitted === 1 ? 'line' : 'lines'})`)}`,
      ...tail,
    ];
  }

  function renderTurn(turn, { maxPromptLines, maxReplyLines }) {
    const out = [];
    const promptLines = renderPromptLines(turn.userText, maxPromptLines);
    out.push(...promptLines);
    const replyLines = renderReplyLines(turn.reply, maxReplyLines);
    if (replyLines.length) {
      if (out.length) out.push('');
      out.push(`  ${formatReplyHeader(output)}`);
      out.push(...replyLines);
    } else if (turn.status && turn.status !== 'completed') {
      if (out.length) out.push('');
      const meta = turn.actionCount
        ? `${turn.status} · ${turn.actionCount} ${turn.actionCount === 1 ? 'action' : 'actions'}`
        : turn.status;
      out.push(`  ${formatReplyHeader(output)}`);
      out.push(`  ${style.muted(`[${meta}]`)}`);
    }
    return out;
  }

  if (!turns.length) {
    const summaryText = String(loaded.summaryPreview || '').trim();
    if (!summaryText) return '';
    const tail = renderReplyLines(summaryText, Math.min(10, Math.max(4, maxLines)));
    if (!tail.length) return '';
    return [headerDivider('Previous session (summary)'), ...tail].join('\n');
  }

  const latest = turns[turns.length - 1];
  const latestReplyBudget = Math.max(6, maxLines - 4);
  const latestLines = renderTurn(latest, { maxPromptLines: 3, maxReplyLines: latestReplyBudget });

  const body = [];
  if (turns.length >= 2) {
    const remaining = maxLines - latestLines.length - 1;
    if (remaining >= 4) {
      const prev = turns[turns.length - 2];
      const prevLines = renderTurn(prev, {
        maxPromptLines: 2,
        maxReplyLines: Math.min(5, Math.max(2, remaining - 2)),
      });
      if (prevLines.length) {
        body.push(...prevLines, '');
      }
    }
  }
  body.push(...latestLines);
  if (!body.length) return '';
  return [headerDivider('Previous session'), ...body].join('\n');
}

export function formatThoughtSummary({ durationMs = 0, thoughtTokens = null, style = ui } = {}) {
  const secs = Math.max(0, Number(durationMs) || 0) / 1000;
  let dur;
  if (secs >= 60) {
    const mins = Math.floor(secs / 60);
    const rem = Math.round(secs % 60);
    dur = rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
  } else if (secs >= 10) {
    dur = `${Math.round(secs)}s`;
  } else if (secs >= 1) {
    dur = `${secs.toFixed(1)}s`;
  } else {
    dur = `${Math.max(0.1, secs).toFixed(1)}s`;
  }
  const tokPart = Number.isSafeInteger(thoughtTokens) && thoughtTokens > 0
    ? `, ${thoughtTokens.toLocaleString('en-US')} ${thoughtTokens === 1 ? 'token' : 'tokens'}`
    : '';
  return style.muted(`▸ Thought for ${dur}${tokPart}`);
}

export function createMarkdownTerminalRenderer({ write, width = null, color = true, colorLevel = null, output = null, indent = '', wrap = false, maxProseWidth = 96 } = {}) {
  const resolvedLevel = color === false
    ? 0
    : colorLevel !== null
      ? colorLevel
      : output
        ? detectColorLevel(output)
        : Math.max(1, supportsColor ? supportsColor.level : 2);

  const lineIndent = typeof indent === 'string' ? indent : '';
  const indentWidth = displayWidth(lineIndent);
  const shouldWrap = Boolean(wrap);
  const proseCap = Number.isFinite(Number(maxProseWidth)) && Number(maxProseWidth) > 0
    ? Number(maxProseWidth)
    : 0;

  if (resolvedLevel <= 0 && !lineIndent && !shouldWrap) {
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
  let inMathBlock = false;
  let mathOpenDelim = '';
  let mathCloseDelim = '';
  let mathIndent = '';
  let mathLines = [];
  let tableBuffer = [];
  let prevEmittedNonEmpty = false;
  let consecutiveBlanks = 0;

  function currentWidth() {
    return Number(width) || Number(output?.columns) || 80;
  }

  function ruleWidth(extraIndentLen = 0) {
    return Math.max(16, currentWidth() - extraIndentLen - 4);
  }

  function contentWidth(extraIndentLen = 0) {
    const cols = currentWidth();
    const available = cols - indentWidth - extraIndentLen - 2;
    const capped = proseCap > 0 ? Math.min(available, proseCap - extraIndentLen) : available;
    return Math.max(16, capped);
  }

  function formatWrappedBlock(firstPrefix, contPrefix, styledText, extraIndentLen) {
    if (!shouldWrap) return firstPrefix + styledText;
    const maxW = contentWidth(extraIndentLen);
    const wrapped = wrapAnsiLine(styledText, maxW);
    return wrapped.map((wLine, i) => (i === 0 ? firstPrefix : contPrefix) + wLine).join('\n');
  }

  function renderNormalLine(line) {
    if (!line.trim()) {
      return '';
    }

    // Horizontal rule
    if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
      const w = shouldWrap && proseCap > 0
        ? Math.min(ruleWidth(indentWidth), proseCap)
        : ruleWidth(indentWidth);
      return lineIndent + c.dim('─'.repeat(Math.max(16, w)));
    }

    // Headings (# .. ######)
    const heading = line.match(/^(#{1,6})[ \t]+(.+?)(?:[ \t]+#+)?\s*$/);
    if (heading) {
      const level = heading[1].length;
      const content = renderInlineMarkdown(heading[2], c);
      const styled = level === 1
        ? c.bold.underline.hex('#38BDF8')(content)
        : level === 2
          ? c.bold.hex('#38BDF8')(content)
          : c.bold.hex('#C4B5FD')(content);
      const formatted = formatWrappedBlock(lineIndent, lineIndent, styled, 0);
      // Give headings breathing room if the model forgot a blank line above them.
      return (lineIndent || shouldWrap) && prevEmittedNonEmpty ? '\n' + formatted : formatted;
    }

    // Blockquote (> ...)
    const quote = line.match(/^(\s*)>[ \t]?(.*)$/);
    if (quote) {
      const content = renderInlineMarkdown(quote[2], c);
      const prefix = `${lineIndent}${quote[1]}${c.hex('#64748B')('│')} `;
      return formatWrappedBlock(prefix, prefix, c.italic(content), quote[1].length + 2);
    }

    // Task list (- [x] / - [ ])
    const task = line.match(/^(\s*)[-*+][ \t]+\[([ xX])\][ \t]+(.*)$/);
    if (task) {
      const checked = task[2].toLowerCase() === 'x';
      const mark = checked ? c.hex('#22C55E')('✓') : c.dim('☐');
      const firstPrefix = `${lineIndent}${task[1]}${mark} `;
      const contPrefix = `${lineIndent}${task[1]}  `;
      return formatWrappedBlock(firstPrefix, contPrefix, renderInlineMarkdown(task[3], c), task[1].length + 2);
    }

    // Unordered list (- / * / +)
    const bullet = line.match(/^(\s*)[-*+][ \t]+(.*)$/);
    if (bullet) {
      const symbol = bullet[1].length >= 2 ? c.dim('◦') : c.hex('#7DD3FC')('•');
      const firstPrefix = `${lineIndent}${bullet[1]}${symbol} `;
      const contPrefix = `${lineIndent}${bullet[1]}  `;
      return formatWrappedBlock(firstPrefix, contPrefix, renderInlineMarkdown(bullet[2], c), bullet[1].length + 2);
    }

    // Ordered list (1. ...)
    const ordered = line.match(/^(\s*)(\d+\.)[ \t]+(.*)$/);
    if (ordered) {
      const numWidth = ordered[2].length + 1;
      const firstPrefix = `${lineIndent}${ordered[1]}${c.hex('#7DD3FC')(ordered[2])} `;
      const contPrefix = `${lineIndent}${ordered[1]}${' '.repeat(numWidth)}`;
      return formatWrappedBlock(firstPrefix, contPrefix, renderInlineMarkdown(ordered[3], c), ordered[1].length + numWidth);
    }

    const leading = line.match(/^(\s+)/)?.[1] || '';
    const body = leading ? line.slice(leading.length) : line;
    const prefix = lineIndent + leading;
    return formatWrappedBlock(prefix, prefix, renderInlineMarkdown(body, c), leading.length);
  }

  function flushTable() {
    if (!tableBuffer.length) return;
    const rows = tableBuffer;
    tableBuffer = [];
    if (rows.length >= 2 && isMatchingTableDivider(rows[0].line, rows[1].line)) {
      write(renderTable(rows.map(r => r.line), c, { width: currentWidth(), indent: lineIndent }));
      prevEmittedNonEmpty = true;
      consecutiveBlanks = 0;
    } else {
      for (const item of rows) {
        const rendered = renderNormalLine(item.line);
        write(rendered + (item.trailingNewline ? '\n' : ''));
        prevEmittedNonEmpty = Boolean(rendered.trim());
        consecutiveBlanks = prevEmittedNonEmpty ? 0 : consecutiveBlanks + 1;
      }
    }
  }

  function flushMathBlock(trailingNewline = true, unclosed = false) {
    if (!inMathBlock) return;
    const savedOpen = mathOpenDelim;
    const savedIndent = mathIndent;
    const lines = mathLines;
    inMathBlock = false;
    mathOpenDelim = '';
    mathCloseDelim = '';
    mathIndent = '';
    mathLines = [];
    const nonEmpty = lines.filter(l => l.trim().length > 0);
    if (!nonEmpty.length) {
      if (unclosed && savedOpen) {
        write(`${lineIndent}${savedIndent}${savedOpen}${trailingNewline ? '\n' : ''}`);
        prevEmittedNonEmpty = true;
        consecutiveBlanks = 0;
      }
      return;
    }
    const prefix = `${lineIndent}${savedIndent}  ${c.dim.hex('#A78BFA')('│')} `;
    // Parse the full multi-line expression together when lines split a brace/command (e.g. `\frac{1}\n{x+1}`),
    // while preserving explicit multi-equation line breaks cleanly.
    const joined = nonEmpty.join('\n');
    const needsJointParse = nonEmpty.some(l => {
      let depth = 0;
      for (let k = 0; k < l.length; k++) {
        if (l[k] === '\\' && k + 1 < l.length) { k++; continue; }
        if (l[k] === '{') depth++;
        else if (l[k] === '}') depth--;
      }
      return depth !== 0 || /\\(?:frac|dfrac|tfrac|cfrac|binom|sqrt)\s*(?:\[[^\]]*\])?\s*(?:\{[^}]*\})?\s*$/.test(l.trim());
    });
    const toEmit = needsJointParse ? [joined.replace(/\s*\n\s*/g, ' ')] : nonEmpty;
    for (let idx = 0; idx < toEmit.length; idx++) {
      const renderedMath = renderLatexMath(toEmit[idx], c);
      const isLast = idx === toEmit.length - 1;
      write(`${formatWrappedBlock(prefix, prefix, renderedMath, savedIndent.length + 4)}${(isLast ? trailingNewline : true) ? '\n' : ''}`);
    }
    prevEmittedNonEmpty = true;
    consecutiveBlanks = 0;
  }

  function processLine(rawLine, trailingNewline) {
    const line = rawLine.replace(/\r$/, '');
    const fence = line.match(/^(\s*)```([a-zA-Z0-9_+-]*)\s*$/);

    if (inCodeBlock) {
      if (fence && !fence[2]) {
        const bar = '─'.repeat(ruleWidth(indentWidth + codeIndent.length));
        write(`${lineIndent}${codeIndent}${c.dim('╰' + bar)}${trailingNewline ? '\n' : ''}`);
        inCodeBlock = false;
        codeIndent = '';
        codeLang = '';
        prevEmittedNonEmpty = true;
        consecutiveBlanks = 0;
        return;
      }
      const highlighted = highlightCodeLine(line, codeLang, c);
      write(`${lineIndent}${codeIndent}${c.dim('│')} ${highlighted}${trailingNewline ? '\n' : ''}`);
      prevEmittedNonEmpty = true;
      consecutiveBlanks = 0;
      return;
    }

    if (fence) {
      flushTable();
      flushMathBlock(true, true);
      inCodeBlock = true;
      codeIndent = fence[1] || '';
      codeLang = fence[2] || '';
      const total = ruleWidth(indentWidth + codeIndent.length);
      const header = codeLang
        ? `${c.dim('╭─ ')}${c.bold.hex('#A78BFA')(codeLang)}${c.dim(' ' + '─'.repeat(Math.max(2, total - codeLang.length - 3)))}`
        : c.dim('╭' + '─'.repeat(total));
      write(`${lineIndent}${codeIndent}${header}${trailingNewline ? '\n' : ''}`);
      prevEmittedNonEmpty = true;
      consecutiveBlanks = 0;
      return;
    }

    if (inMathBlock) {
      const closeIdx = line.indexOf(mathCloseDelim);
      if (closeIdx >= 0 && !isEscapedAt(line, closeIdx)) {
        const beforeClose = line.slice(0, closeIdx);
        const afterClose = line.slice(closeIdx + mathCloseDelim.length);
        if (beforeClose.trim()) mathLines.push(beforeClose);
        const hasAfter = afterClose.trim().length > 0;
        flushMathBlock(hasAfter ? true : trailingNewline, false);
        if (hasAfter) {
          const renderedTail = renderNormalLine(afterClose.trimStart());
          write(renderedTail + (trailingNewline ? '\n' : ''));
          prevEmittedNonEmpty = true;
          consecutiveBlanks = 0;
        }
        return;
      }
      mathLines.push(line);
      return;
    }

    // Standalone single-line display math (`$$ ... $$` or `\[ ... \]`), only when a single pair spans the whole line
    // (multiple expressions like `$$x$$ and $$y$$` fall through to `renderNormalLine`).
    const singleDisplayMath = line.match(/^(\s*)(?:\$\$(.+?)\$\$|\\\[(.+?)\\\])\s*$/);
    if (singleDisplayMath) {
      const expr = singleDisplayMath[2] ?? singleDisplayMath[3] ?? '';
      const delim = singleDisplayMath[2] !== undefined ? '$$' : '\\]';
      if (!expr.includes(delim)) {
        flushTable();
        const lead = singleDisplayMath[1] || '';
        const renderedMath = renderLatexMath(expr, c);
        const prefix = `${lineIndent}${lead}  ${c.dim.hex('#A78BFA')('│')} `;
        write(`${formatWrappedBlock(prefix, prefix, renderedMath, lead.length + 4)}${trailingNewline ? '\n' : ''}`);
        prevEmittedNonEmpty = true;
        consecutiveBlanks = 0;
        return;
      }
    }

    // Multi-line display math opener (`$$` or `\[` on its own line, or `$$ expr` without closing on same line)
    const openDisplayMath = line.match(/^(\s*)(\$\$|\\\[)(.*)$/);
    if (openDisplayMath) {
      const lead = openDisplayMath[1] || '';
      const delim = openDisplayMath[2];
      const rest = openDisplayMath[3] || '';
      const expectedClose = delim === '$$' ? '$$' : '\\]';
      if (!rest.includes(expectedClose)) {
        flushTable();
        inMathBlock = true;
        mathOpenDelim = delim;
        mathCloseDelim = expectedClose;
        mathIndent = lead;
        mathLines = rest.trim() ? [rest] : [];
        return;
      }
    }

    if (tableBuffer.length === 1) {
      if (isMatchingTableDivider(tableBuffer[0].line, line)) {
        tableBuffer.push({ line, trailingNewline });
        return;
      }
      flushTable();
    } else if (tableBuffer.length >= 2) {
      if (isTableBodyContinuationLine(line)) {
        tableBuffer.push({ line, trailingNewline });
        return;
      }
      flushTable();
    }

    if (tableBuffer.length === 0 && isTableCandidateLine(line)) {
      tableBuffer.push({ line, trailingNewline });
      return;
    }
    const isBlank = !line.trim();
    if (isBlank && (lineIndent || shouldWrap)) {
      consecutiveBlanks++;
      if (consecutiveBlanks > 1) return;
      write(trailingNewline ? '\n' : '');
      prevEmittedNonEmpty = false;
      return;
    }
    const rendered = renderNormalLine(line);
    write(rendered + (trailingNewline ? '\n' : ''));
    prevEmittedNonEmpty = !isBlank;
    consecutiveBlanks = isBlank ? consecutiveBlanks + 1 : 0;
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
      flushMathBlock(false, true);
      if (inCodeBlock) {
        const bar = '─'.repeat(ruleWidth(indentWidth + codeIndent.length));
        write(`${lineIndent}${codeIndent}${c.dim('╰' + bar)}\n`);
        inCodeBlock = false;
        codeIndent = '';
        codeLang = '';
      }
    },
  };
}

export function renderMarkdown(text, { width = null, color = true, colorLevel = null, output = null, indent = '', wrap = false, maxProseWidth = 96 } = {}) {
  let out = '';
  const renderer = createMarkdownTerminalRenderer({
    write: chunk => { out += chunk; },
    width,
    color,
    colorLevel,
    output,
    indent,
    wrap,
    maxProseWidth,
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
  for (const { segment: ch } of GRAPHEME_SEGMENTER.segment(single)) {
    const cw = graphemeWidth(ch);
    if (w + cw > limit) break;
    out += ch;
    w += cw;
  }
  return out + '…';
}

function createSgrState() {
  return {
    bold: false,
    dim: false,
    italic: false,
    underline: false,
    inverse: false,
    conceal: false,
    strike: false,
    fg: '',
    bg: '',
    other: false,
  };
}

function hasActiveSgrState(state) {
  return Boolean(
    state.bold || state.dim || state.italic || state.underline ||
    state.inverse || state.conceal || state.strike || state.fg || state.bg || state.other,
  );
}

function applySgrState(state, codeStr) {
  const rawParts = codeStr === '' ? ['0'] : codeStr.split(';');
  for (let i = 0; i < rawParts.length; i++) {
    const token = rawParts[i];
    if (token.includes(':')) {
      const sub = token.split(':');
      const head = Number(sub[0]);
      if (head === 4) {
        state.underline = sub[1] !== '0';
        if (state.underline) state.other = true;
      } else if (head === 38) {
        state.fg = token;
        state.other = true;
      } else if (head === 48) {
        state.bg = token;
        state.other = true;
      } else {
        state.other = true;
      }
      continue;
    }
    const p = token === '' ? 0 : Number(token);
    if (p === 0 || Number.isNaN(p)) {
      state.bold = false;
      state.dim = false;
      state.italic = false;
      state.underline = false;
      state.inverse = false;
      state.conceal = false;
      state.strike = false;
      state.fg = '';
      state.bg = '';
      state.other = false;
    } else if (p === 1) state.bold = true;
    else if (p === 2) state.dim = true;
    else if (p === 22) { state.bold = false; state.dim = false; }
    else if (p === 3) state.italic = true;
    else if (p === 23) state.italic = false;
    else if (p === 4) state.underline = true;
    else if (p === 24) state.underline = false;
    else if (p === 7) state.inverse = true;
    else if (p === 27) state.inverse = false;
    else if (p === 8) state.conceal = true;
    else if (p === 28) state.conceal = false;
    else if (p === 9) state.strike = true;
    else if (p === 29) state.strike = false;
    else if ((p >= 30 && p <= 37) || (p >= 90 && p <= 97)) state.fg = String(p);
    else if (p === 39) state.fg = '';
    else if ((p >= 40 && p <= 47) || (p >= 100 && p <= 107)) state.bg = String(p);
    else if (p === 49) state.bg = '';
    else if (p === 38 || p === 48) {
      const mode = Number(rawParts[i + 1]);
      if (mode === 5 && i + 2 < rawParts.length) {
        const seq = `${p};5;${Number(rawParts[i + 2])}`;
        if (p === 38) state.fg = seq; else state.bg = seq;
        i += 2;
      } else if (mode === 2 && i + 4 < rawParts.length) {
        const seq = `${p};2;${Number(rawParts[i + 2])};${Number(rawParts[i + 3])};${Number(rawParts[i + 4])}`;
        if (p === 38) state.fg = seq; else state.bg = seq;
        i += 4;
      } else {
        state.other = true;
      }
    } else {
      state.other = true;
    }
  }
}

function serializeSgrState(state) {
  const codes = [];
  if (state.bold) codes.push('1');
  if (state.dim) codes.push('2');
  if (state.italic) codes.push('3');
  if (state.underline) codes.push('4');
  if (state.inverse) codes.push('7');
  if (state.conceal) codes.push('8');
  if (state.strike) codes.push('9');
  if (state.fg) codes.push(state.fg);
  if (state.bg) codes.push(state.bg);
  return codes.length ? `\x1b[${codes.join(';')}m` : '';
}

function wrapAnsiLine(line, maxWidth) {
  const str = String(line ?? '');
  if (!str || maxWidth <= 0 || displayWidth(str) <= maxWidth) return [str];

  // Extract ANSI SGR transitions (including colon sub-params) alongside the plain text so grapheme
  // segmentation matches displayWidth even when SGR boundaries occur inside multi-codepoint clusters.
  const ansiRe = /\x1b\[([0-9;:]*)m/g;
  const seqsByOffset = new Map();
  let plain = '';
  let lastIndex = 0;
  let match;
  while ((match = ansiRe.exec(str)) !== null) {
    if (match.index > lastIndex) {
      plain += str.slice(lastIndex, match.index);
    }
    const offset = plain.length;
    if (!seqsByOffset.has(offset)) seqsByOffset.set(offset, []);
    seqsByOffset.get(offset).push({ raw: match[0], codes: match[1] });
    lastIndex = ansiRe.lastIndex;
  }
  if (lastIndex < str.length) plain += str.slice(lastIndex);

  const units = [];
  let plainCol = 0;
  for (const { segment, index } of GRAPHEME_SEGMENTER.segment(plain)) {
    const leadingSeqs = seqsByOffset.get(index) || [];
    if (segment === '\t') {
      const tabW = 8 - (plainCol % 8);
      for (let ti = 0; ti < tabW; ti++) {
        units.push({ ch: ' ', w: 1, seqs: ti === 0 ? leadingSeqs : [], innerSeqs: [] });
      }
      plainCol += tabW;
      continue;
    }
    let rawSeg = '';
    const innerSeqs = [];
    for (let k = 0; k < segment.length; k++) {
      if (k > 0) {
        const mid = seqsByOffset.get(index + k);
        if (mid) {
          for (const s of mid) {
            rawSeg += s.raw;
            innerSeqs.push(s);
          }
        }
      }
      rawSeg += segment[k];
    }
    const w = graphemeWidth(segment);
    plainCol += w;
    units.push({ ch: rawSeg, w, seqs: leadingSeqs, innerSeqs });
  }
  const trailingSeqs = seqsByOffset.get(plain.length) || [];

  // Group units into whitespace and non-whitespace tokens for clean word wrapping.
  const tokens = [];
  let curTok = null;
  for (const u of units) {
    const isSpace = u.ch === ' ' && u.innerSeqs.length === 0;
    if (!curTok || curTok.isSpace !== isSpace) {
      curTok = { isSpace, units: [u], width: u.w };
      tokens.push(curTok);
    } else {
      curTok.units.push(u);
      curTok.width += u.w;
    }
  }

  const state = createSgrState();
  const lines = [];
  let buf = '';
  let col = 0;

  function pushUnit(u) {
    for (const s of u.seqs) {
      buf += s.raw;
      applySgrState(state, s.codes);
    }
    buf += u.ch;
    for (const s of u.innerSeqs) {
      applySgrState(state, s.codes);
    }
    col += u.w;
  }

  function flushLine() {
    const active = serializeSgrState(state);
    lines.push(hasActiveSgrState(state) ? buf + '\x1b[0m' : buf);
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
  const total = Math.round(secs);
  if (total < 60) return total + 's';
  const mins = Math.floor(total / 60);
  const rem = total % 60;
  if (mins < 60) return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`;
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
  source = '',
  plan = [],
  animate = null,
  tickMs = null,
  updateThrottleMs = null,
  maxRecentSteps = 0,
  now = () => performance.now(),
} = {}) {
  const canAnimate = animate !== null ? Boolean(animate) : Boolean(live?.canLiveRender);
  const resolvedTickMs = Math.max(40, Number(tickMs) || 120);
  const resolvedThrottleMs = Math.max(0, updateThrottleMs !== null ? Number(updateThrottleMs) : 80);
  const resolvedMaxRecentSteps = Math.max(0, Math.min(5, Math.floor(Number(maxRecentSteps) || 0)));
  const getNow = typeof now === 'function' ? now : () => performance.now();
  const frames = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';
  const startedAt = getNow();
  let roundStartedAt = startedAt;
  let frame = 0;
  let timer = null;
  let throttleTimer = null;
  let throttlePending = false;
  let active = true;
  let paused = false;
  let phase = 'Thinking';
  let round = 1;
  let collapsed = false;
  let planSteps = Array.isArray(plan) ? plan : [];

  const steps = [];
  const activeTools = new Map();
  let nextToolKey = 0;

  function getWidth() {
    return boxWidthFor(output?.columns || 80, { leftMargin: 2, rightMargin: 2, minWidth: 24 });
  }

  function formatStepTranscript(step) {
    const dur = step.durationMs !== undefined ? ` (${formatDurationShort(step.durationMs)})` : '';
    if (step.tool === 'read_file') {
      if (step.media) {
        const dims = step.width && step.height ? ` ${step.width}x${step.height}` : '';
        const mime = step.mimeType ? ` · ${step.mimeType}${dims}` : '';
        const bytes = step.bytes !== undefined ? ` · ${step.bytes.toLocaleString('en-US')} B` : '';
        return `[read]  ${step.path}${mime}${bytes}${dur}`;
      }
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
    if (step.tool === 'web_fetch') {
      const code = step.httpStatus !== undefined ? ` · ${step.httpStatus}` : '';
      const chars = step.chars !== undefined ? ` · ${step.chars.toLocaleString('en-US')} chars` : '';
      return `[fetch]  ${step.url || ''}${code}${chars}${dur}`;
    }
    if (step.tool === 'background_job') {
      const target = [step.action || 'list', step.jobId || ''].filter(Boolean).join(' ');
      const cmdPart = step.command ? `  ${fitPlain(summarizeBackgroundCommand(step.command), 60)}` : '';
      return `[bg: ${target}]${cmdPart}${dur}`;
    }
    return `[${step.tool || 'tool'}: ${step.status}]  ${step.error || step.detail || ''}`;
  }

  const cleanLiveText = text => stripVTControlCharacters(String(text ?? ''))
    .replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  function formatCompactStepTrail(step) {
    const dur = (typeof step.durationMs === 'number' && Number.isFinite(step.durationMs) && step.durationMs >= 1)
      ? ` · ${step.durationMs < 1000 ? `${Math.round(step.durationMs)}ms` : formatDurationShort(step.durationMs)}`
      : '';
    const isWarn = step.status === 'error' || (step.tool === 'shell' && step.status === 'ok' && step.exitCode !== undefined && step.exitCode !== null && step.exitCode !== 0);
    const isMutedStatus = step.status === 'declined' || step.status === 'cancelled';
    const icon = isMutedStatus ? style.muted('–') : isWarn ? style.attention('!') : style.success('✓');
    let body = '';
    if (step.tool === 'read_file') {
      const range = step.partial && step.startLine !== null && step.startLine !== undefined ? `:${step.startLine}-${step.endLine}` : '';
      body = `Read ${cleanLiveText(step.path || '')}${range}`;
    } else if (step.tool === 'search_files') {
      body = `Search ${JSON.stringify(cleanLiveText(step.query || ''))} (${step.totalMatches ?? 0})`;
    } else if (step.tool === 'find_files') {
      body = `Find ${cleanLiveText(step.pattern || '*')} (${step.totalMatches ?? 0})`;
    } else if (step.tool === 'list_directory') {
      body = `List ${cleanLiveText(step.path || '.')} (${step.total ?? 0})`;
    } else if (step.tool === 'edit_file' || step.tool === 'multi_edit') {
      body = isMutedStatus || isWarn
        ? `Edit ${cleanLiveText(step.path || '')} (${step.status})`
        : `Edit ${cleanLiveText(step.path || '')} (+${step.additions ?? 0}/-${step.deletions ?? 0})`;
    } else if (step.tool === 'write_file') {
      const detail = isMutedStatus || isWarn
        ? step.status
        : step.change === 'added'
          ? `new · ${step.lines ?? 0}L`
          : step.change === 'unchanged'
            ? 'unchanged'
            : `+${step.additions ?? 0}/-${step.deletions ?? 0}`;
      body = `Write ${cleanLiveText(step.path || '')} (${detail})`;
    } else if (step.tool === 'delete_file') {
      body = `Delete ${cleanLiveText(step.path || '')}${isMutedStatus || isWarn ? ` (${step.status})` : ''}`;
    } else if (step.tool === 'move_file') {
      body = `Move ${cleanLiveText(step.fromPath || '')} → ${cleanLiveText(step.toPath || step.path || '')}`;
    } else if (step.tool === 'shell') {
      const rawCmd = cleanLiveText(step.command || '');
      const cmdPreview = fitPlain(summarizeBackgroundCommand(rawCmd), 36) || rawCmd;
      const badge = isMutedStatus
        ? ` · ${step.status}`
        : isWarn
          ? ` · ${step.signal || `exit ${step.exitCode ?? '?'}`}`
          : step.filesChanged
            ? ` · ${step.filesChanged} ${step.filesChanged === 1 ? 'file' : 'files'}`
            : '';
      body = `Shell ${cmdPreview}${badge}`;
    } else if (step.tool === 'background_job') {
      const target = [cleanLiveText(step.action || 'list'), cleanLiveText(step.jobId || '')].filter(Boolean).join(' ');
      const rawCmd = cleanLiveText(step.command || '');
      const cmdPreview = rawCmd ? ` · ${fitPlain(summarizeBackgroundCommand(rawCmd), 28)}` : '';
      body = `Bg ${target}${cmdPreview}`;
    } else if (step.tool === 'delegate_explore') {
      body = `Explore ${cleanLiveText(step.question || '')}`;
    } else if (step.tool === 'web_fetch') {
      body = `Fetch ${cleanLiveText(step.url || '')}${step.httpStatus !== undefined ? ` · ${step.httpStatus}` : ''}`;
    } else if (step.tool === 'ask_user') {
      body = `Ask ${cleanLiveText(step.question || '')}`;
    } else if (step.tool === 'update_plan') {
      const count = Array.isArray(step.steps)
        ? ` (${step.steps.filter(s => s.status === 'done').length}/${step.steps.length})`
        : '';
      body = `Plan${count}`;
    } else {
      body = `${cleanLiveText(step.tool || 'tool')}${step.error ? ` · ${cleanLiveText(step.error)}` : ''}`;
    }
    return { icon, text: `${body}${dur}` };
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
      } else if (step.tool === 'web_fetch') {
        reads.push(step.url || 'web');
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
    const cols = Math.max(24, Number(output?.columns) || 80);
    const rows = Number(output?.rows) || 0;
    const maxLineWidth = Math.max(20, cols - 4);
    const spin = frames[frame % frames.length];
    const nowMs = getNow();
    const totalElapsedMs = Math.max(0, nowMs - startedAt);
    const roundElapsedMs = Math.max(0, nowMs - roundStartedAt);
    const totalElapsed = formatDurationShort(totalElapsedMs);
    const showSplitTiming = round > 1 && (totalElapsedMs - roundElapsedMs) >= 1000;
    const elapsedText = showSplitTiming
      ? (cols >= 70
          ? `${formatDurationShort(roundElapsedMs)} (total ${totalElapsed})`
          : `${formatDurationShort(roundElapsedMs)}/${totalElapsed}`)
      : totalElapsed;
    const headerParts = [
      taskId !== null ? `#${taskId}` : '',
      source === 'telegram' ? '➤ tg' : '',
      phase,
      round > 1 && !/round/i.test(phase) ? `r${round}` : '',
      elapsedText,
    ].filter(Boolean);
    const titleBase = headerParts.join(' · ');

    const stats = aggregateStats();
    const compactParts = [];
    if (stats.reads.length) {
      compactParts.push(`${stats.reads.length} ${stats.reads.length === 1 ? 'read' : 'reads'}`);
    }
    if (stats.searches.length) {
      compactParts.push(`${stats.searches.length} ${stats.searches.length === 1 ? 'search' : 'searches'}`);
    }
    if (stats.lists.length) {
      compactParts.push(`${stats.lists.length} ${stats.lists.length === 1 ? 'list' : 'lists'}`);
    }
    if (stats.edits.length) {
      compactParts.push(`${stats.edits.length} ${stats.edits.length === 1 ? 'edit' : 'edits'}`);
    }
    if (stats.shells.length) {
      const failCount = stats.shells.filter(s => s.status === 'error').length;
      compactParts.push(`${stats.shells.length} shell${failCount ? `, ${failCount} failed` : ''}`);
    }
    if (stats.errors.length) {
      compactParts.push(`${stats.errors.length} ${stats.errors.length === 1 ? 'err' : 'errs'}`);
    }

    const baseHeader = `${spin} ${titleBase}`;
    const statsText = compactParts.length ? `(${compactParts.join(' · ')})` : '';
    const statsRoom = statsText ? displayWidth(statsText) + 2 : 0;
    const labelRoom = Math.max(0, maxLineWidth - displayWidth(baseHeader) - statsRoom - 3);
    const titleLabel = (label && labelRoom >= 12) ? ` · ${fitPlain(label, labelRoom)}` : '';
    const headerPlain = fitPlain(`${baseHeader}${titleLabel}`, maxLineWidth);
    const remForStats = maxLineWidth - displayWidth(headerPlain) - 2;
    const statsSuffix = statsText && remForStats >= 10
      ? `  ${style.muted(fitPlain(statsText, remForStats))}`
      : '';
    const out = [`  ${style.accent(headerPlain)}${statsSuffix}`];

    // Compact rolling recent completed-step trail (strictly bounded to terminal width and compact height)
    let effectiveRecentLimit = resolvedMaxRecentSteps;
    if (rows > 0) {
      if (rows < 10) effectiveRecentLimit = 0;
      else if (rows < 14) effectiveRecentLimit = Math.min(effectiveRecentLimit, 1);
      else if (rows < 18) effectiveRecentLimit = Math.min(effectiveRecentLimit, 2);
    }
    if (effectiveRecentLimit > 0 && steps.length > 0) {
      const recentSteps = steps.slice(-effectiveRecentLimit);
      const trailAvail = Math.max(8, cols - 6);
      for (const step of recentSteps) {
        const formatted = formatCompactStepTrail(step);
        out.push(`    ${formatted.icon} ${style.muted(fitPlain(formatted.text, trailAvail))}`);
      }
    }

    // Active in-flight tools (only shown when 1+ tools are actively running)
    const activeList = [...activeTools.values()];
    if (activeList.length === 1) {
      const item = activeList[0];
      const toolElapsedMs = item.startedAt !== undefined ? Math.max(0, nowMs - item.startedAt) : 0;
      const toolDur = toolElapsedMs >= 2000 ? ` · ${formatDurationShort(toolElapsedMs)}` : '';
      const bgLabel = () => {
        const actionTarget = [item.action || 'list', item.jobId || ''].filter(Boolean).join(' ');
        const cmdSummary = item.command ? ` · ${fitPlain(summarizeBackgroundCommand(item.command), 36)}` : '';
        const base = `Bg · ${actionTarget}${cmdSummary}`;
        return item.matchRegex ? `${base} (/${item.matchRegex}/)` : base;
      };
      const activeLabel = item.tool === 'shell'
        ? `Shell · ${item.command}${toolDur}${item.outputLine ? `  (${item.outputLine})` : ''}`
        : item.tool === 'background_job'
          ? `${bgLabel()}${toolDur}`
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
              ? `Explore · ${item.question || ''}${toolDur}`
            : item.tool === 'web_fetch'
              ? `Fetch · ${item.url || ''}${toolDur}`
            : item.tool === 'start_plan'
              ? `Plan · ${item.title || ''}`
              : `${item.tool}${toolDur}`;
      out.push(`    ${style.accent('▸')} ${fitPlain(cleanLiveText(activeLabel), Math.max(10, cols - 6))}`);
      if (item.tool === 'background_job' && item.outputLine) {
        const cleanTail = cleanLiveText(item.outputLine);
        if (cleanTail) {
          const tailAvail = Math.max(8, cols - 8);
          out.push(`      ${style.muted(`↳ ${fitPlain(cleanTail, tailAvail)}`)}`);
        }
      }
    } else if (activeList.length > 1) {
      const names = activeList.map(i => i.path || i.query || i.command || i.jobId || i.tool);
      out.push(`    ${style.accent('▸')} ${fitPlain(`Running ${activeList.length} tools (${summarizeNames(names, 3)})`, Math.max(10, cols - 6))}`);
    }

    // Compact 1-line plan progress (current active step + done/total), strictly bounded to terminal width
    if (planSteps.length > 0) {
      const done = planSteps.filter(s => s.status === 'done').length;
      const total = planSteps.length;
      const activeStep = planSteps.find(s => s.status === 'in_progress') || planSteps.find(s => s.status !== 'done');
      const lead = `  ⎿  Plan ${done}/${total} · `;
      const maxPlanWidth = Math.max(8, cols - 2);
      const avail = maxPlanWidth - displayWidth(lead) - 2; // 2 cols for "<icon> "
      if (activeStep) {
        if (avail >= 4) {
          const icon = activeStep.status === 'in_progress' ? style.accent('●') : style.muted('○');
          const text = activeStep.status === 'in_progress'
            ? style.strong(fitPlain(activeStep.step, avail))
            : style.muted(fitPlain(activeStep.step, avail));
          out.push(`${style.muted(lead)}${icon} ${text}`);
        } else {
          out.push(style.muted(fitPlain(`  ⎿  Plan ${done}/${total} · ${activeStep.step}`, maxPlanWidth)));
        }
      } else {
        const doneLabel = avail >= 18 ? 'All steps complete' : 'Done';
        if (avail >= 4) {
          out.push(`${style.muted(lead)}${style.success('✓')} ${style.muted(fitPlain(doneLabel, avail))}`);
        } else {
          out.push(style.muted(fitPlain(`  ⎿  Plan ${done}/${total} ✓`, maxPlanWidth)));
        }
      }
    }

    // 1-row visual breathing gap between live activity and the steer/queue input prompt
    out.push('');
    return out;
  }

  function render() {
    if (!active || paused || collapsed || !canAnimate || !live) return;
    live.setLiveBlock(renderLiveLines());
  }

  function renderThrottled() {
    if (!active || paused || collapsed || !canAnimate || !live) return;
    if (resolvedThrottleMs <= 0) {
      render();
      return;
    }
    if (throttleTimer) {
      throttlePending = true;
      return;
    }
    render();
    throttleTimer = setTimeout(() => {
      throttleTimer = null;
      if (throttlePending && active && !paused && !collapsed) {
        throttlePending = false;
        render();
      }
    }, resolvedThrottleMs);
    throttleTimer.unref?.();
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
    }, resolvedTickMs);
    timer.unref?.();
  }

  function stopTimer() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (throttleTimer) {
      clearTimeout(throttleTimer);
      throttleTimer = null;
      throttlePending = false;
    }
  }

  function setPhase(nextPhase, { round: nextRound } = {}) {
    if (!active || collapsed) return;
    if (nextPhase) phase = nextPhase;
    if (typeof nextRound === 'number' && nextRound !== round) {
      round = nextRound;
      roundStartedAt = getNow();
    }
    ensureTimer();
    render();
  }

  function startTool(info) {
    if (!active || collapsed) return null;
    const key = ++nextToolKey;
    activeTools.set(key, { ...info, startedAt: getNow() });
    ensureTimer();
    render();
    return key;
  }

  function updateTool(key, patch) {
    if (!active || collapsed || key === null || key === undefined) return;
    const existing = activeTools.get(key);
    if (!existing) return;
    activeTools.set(key, { ...existing, ...patch });
    renderThrottled();
  }

  function setPlan(nextPlan) {
    planSteps = Array.isArray(nextPlan) ? nextPlan : [];
    if (active && !collapsed) render();
  }

  function finishTool(key, info) {
    if (key !== null && key !== undefined) activeTools.delete(key);
    if (info?.tool === 'update_plan' && Array.isArray(info.steps)) {
      planSteps = info.steps;
    }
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
    parts.push(formatDurationShort(Math.max(0, getNow() - startedAt)));

    const hint = expandId !== null ? ` · /expand ${expandId}` : '';
    const width = getWidth();
    const budget = Math.max(20, width - 2);
    const bodyText = hint && budget > hint.length + 12
      ? fitPlain(parts.join(' · '), budget - hint.length) + hint
      : fitPlain(parts.join(' · ') + hint, budget);
    const styleSummaryPart = seg => {
      if (/^(?:edited|wrote|deleted|moved)\b/.test(seg)) return style.sky ? style.sky(seg) : style.accent(seg);
      if (/\b(?:failed|errors?)\b/.test(seg)) return style.amber ? style.amber(seg) : style.attention(seg);
      if (seg.startsWith('/expand ')) return style.slate ? style.slate(seg) : style.muted(seg);
      return style.muted(seg);
    };
    const styledBody = bodyText
      .split(/( · )/)
      .map((seg, i) => (i % 2 === 1 ? style.muted(seg) : styleSummaryPart(seg)))
      .join('');
    const lines = [`${mark} ${styledBody}`];
    if (error && status === 'error') {
      lines.push(`  ${style.error(fitPlain(error, Math.max(20, width - 2)))}`);
    }
    return lines;
  }

  function collapse({ status = 'ok', error = '', thinkingMs = null, thoughtTokens = null } = {}) {
    if (collapsed) return null;
    collapsed = true;
    active = false;
    stopTimer();
    if (listenResize) output.off?.('resize', onResize);
    activeTools.clear();

    if (steps.length === 0 && status === 'ok') {
      const hasThoughtInfo =
        (typeof thinkingMs === 'number' && thinkingMs >= 500) ||
        (Number.isSafeInteger(thoughtTokens) && thoughtTokens > 0);
      if (hasThoughtInfo) {
        const duration = typeof thinkingMs === 'number' && thinkingMs > 0
          ? thinkingMs
          : Math.max(0, getNow() - startedAt);
        const summaryLines = [formatThoughtSummary({ durationMs: duration, thoughtTokens, style })];
        if (live) live.commitLiveBlock(summaryLines);
        return { expandId: null, lines: summaryLines, steps: 0 };
      }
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
    setPlan,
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

export function openBackgroundWatchView({
  input = process.stdin,
  output = process.stderr,
  getJobs,
  getOutput,
  subscribe = null,
  stopJob = null,
  initialJobId = null,
  isPinned = () => false,
  onTogglePin = null,
  redact = s => s,
  escapeCodeTimeout = 50,
} = {}) {
  const style = terminal(output);
  const preserveAnsi = detectColorLevel(output) > 0;
  const decodedInput = new PassThrough();
  const normalizer = createExtendedKeyNormalizer({
    timeoutMs: Math.min(50, escapeCodeTimeout),
    onData: chunk => decodedInput.write(chunk),
  });
  emitKeypressEvents(decodedInput, { escapeCodeTimeout });

  let activeJobId = initialJobId || null;
  let follow = true;
  let scrollOffset = 0;
  let lastMaxScroll = 0;
  let lastViewportHeight = 10;
  let confirmStop = false;
  let closed = false;
  let renderTimer = null;
  let renderPending = false;
  let clockTimer = null;
  let unsubscribe = null;
  let resolveDone;
  const promise = new Promise(r => { resolveDone = r; });

  function selectActiveJob(jobs) {
    if (!jobs.length) {
      activeJobId = null;
      return { job: null, index: -1 };
    }
    if (activeJobId) {
      const idx = jobs.findIndex(j => j.id === activeJobId || String(j.pid) === String(activeJobId));
      if (idx !== -1) {
        activeJobId = jobs[idx].id;
        return { job: jobs[idx], index: idx };
      }
    }
    const runningIdx = jobs.findIndex(j => j.status === 'running');
    const chosenIdx = runningIdx !== -1 ? runningIdx : 0;
    activeJobId = jobs[chosenIdx].id;
    return { job: jobs[chosenIdx], index: chosenIdx };
  }

  function statusLabel(job) {
    const status = String(job?.status || 'running');
    if (status === 'running') return { dot: style.success('●'), plain: 'running', styled: style.success('running') };
    if (status === 'exited') {
      const plain = job?.exitCode != null ? `exit ${job.exitCode}` : 'done';
      return { dot: style.muted('✓'), plain, styled: style.muted(plain) };
    }
    if (status === 'failed') {
      const plain = job?.exitCode != null ? `exit ${job.exitCode}` : 'failed';
      return { dot: style.error('!'), plain, styled: style.error(plain) };
    }
    return { dot: style.muted('■'), plain: 'stopped', styled: style.muted('stopped') };
  }

  function render() {
    if (closed) return;
    const cols = Math.max(20, output.columns || 80);
    const rows = Math.max(7, output.rows || 24);
    const viewportHeight = Math.max(1, rows - 5);
    lastViewportHeight = viewportHeight;

    const jobs = getJobs?.() || [];
    const { job, index } = selectActiveJob(jobs);
    let info = null;
    if (job) {
      try {
        info = getOutput?.(job.id) || null;
      } catch {
        info = null;
      }
    }

    const now = Date.now();
    const rawOutput = info?.output ? redact(info.output) : '';
    const logicalLines = rawOutput ? renderTerminalBufferLines(rawOutput, { preserveAnsi }) : [];
    const visualLines = [];
    for (const line of logicalLines) {
      const wrapped = wrapAnsiLine(line, cols);
      if (wrapped.length) {
        for (const w of wrapped) visualLines.push(w);
      } else {
        visualLines.push('');
      }
    }

    const maxScroll = Math.max(0, visualLines.length - viewportHeight);
    lastMaxScroll = maxScroll;
    if (follow) {
      scrollOffset = maxScroll;
    } else {
      scrollOffset = Math.max(0, Math.min(scrollOffset, maxScroll));
    }

    // Row 1: Header
    let headerLine;
    if (job) {
      const st = statusLabel(job);
      const endRef = job.status === 'running' ? now : (job.endedAt || now);
      const clock = `[${formatElapsedClock(endRef - (job.startedAt || now))}]`;
      const pos = jobs.length > 1 ? ` (${index + 1}/${jobs.length})` : '';
      const pinnedBadge = isPinned(job.id) ? '  ' + style.accent('[pinned]') : '';
      const left = `${style.accent('◆ Background Watch')}  ${style.strong(job.id)}${style.muted(pos)}  ${st.dot} ${st.styled}  ${style.muted(clock)}  ${style.muted(`pid ${job.pid ?? '?'}`)}${pinnedBadge}`;
      headerLine = displayWidth(left) <= cols ? left : fitPlain(stripVTControlCharacters(left), cols);
    } else {
      headerLine = `${style.accent('◆ Background Watch')}  ${style.muted('No background processes tracked')}`;
    }

    // Row 2: Command / source
    let cmdLine;
    if (job) {
      const cmdSingle = String(job.command || '').replace(/\s+/g, ' ').trim();
      const sourceTag = info?.logFile && info?.source === 'file' ? `  ·  log: ${basename(info.logFile)}` : '';
      const budget = Math.max(8, cols - 4 - sourceTag.length);
      cmdLine = `  ${style.muted('$')} ${fitPlain(cmdSingle, budget)}${sourceTag ? style.muted(sourceTag) : ''}`;
    } else {
      cmdLine = '  ' + style.muted('Start a background command (or press q / Esc to return to chat).');
    }

    const divider = style.muted('─'.repeat(cols));

    // Viewport rows
    const bodyRows = [];
    if (!job) {
      bodyRows.push('  ' + style.muted('No active or finished background processes in this session.'));
    } else if (!visualLines.length) {
      let waiting;
      if (info?.source === 'external') {
        waiting = 'External background process — output was redirected and no readable log file was detected.';
      } else if (info?.source === 'file' && info?.logFile) {
        waiting = `Waiting for output in ${basename(info.logFile)}…`;
      } else if (job.status === 'running') {
        waiting = 'Waiting for terminal output…';
      } else {
        waiting = '(process exited with no captured output)';
      }
      bodyRows.push('  ' + style.muted(fitPlain(waiting, Math.max(8, cols - 2))));
    } else {
      const slice = visualLines.slice(scrollOffset, scrollOffset + viewportHeight);
      for (const vl of slice) {
        bodyRows.push(vl + '\x1b[0m');
      }
    }
    while (bodyRows.length < viewportHeight) bodyRows.push('');

    // Footer row
    let footerLine;
    if (confirmStop && job) {
      footerLine = '  ' + style.attention(fitPlain(`Stop ${job.id} (pid ${job.pid ?? '?'})? Press y to confirm, any other key to cancel`, Math.max(8, cols - 2)));
    } else {
      let leftBadge;
      if (!job) {
        leftBadge = style.muted('IDLE');
      } else if (job.status === 'running') {
        if (follow) {
          leftBadge = `${style.success('● LIVE')} ${style.muted(`· ${visualLines.length} ${visualLines.length === 1 ? 'line' : 'lines'}${info?.outputTruncated ? ' (tail)' : ''}`)}`;
        } else {
          const from = scrollOffset + 1;
          const to = Math.min(visualLines.length, scrollOffset + viewportHeight);
          leftBadge = `${style.attention('⏸ PAUSED')} ${style.muted(`· ${from}-${to}/${visualLines.length}`)}`;
        }
      } else {
        const st = statusLabel(job);
        const range = !follow && visualLines.length > viewportHeight
          ? ` · ${scrollOffset + 1}-${Math.min(visualLines.length, scrollOffset + viewportHeight)}/${visualLines.length}`
          : ` · ${visualLines.length} ${visualLines.length === 1 ? 'line' : 'lines'}`;
        leftBadge = `${st.dot} ${st.styled}${style.muted(range)}`;
      }
      const candidates = [
        [
          '↑↓/PgUpDn scroll',
          'f live',
          jobs.length > 1 ? 'Tab switch' : null,
          onTogglePin ? 'p pin' : null,
          job?.status === 'running' && stopJob ? 'K stop' : null,
          'q/Esc back',
        ].filter(Boolean).join(' · '),
        [
          '↑↓ scroll',
          'f live',
          jobs.length > 1 ? 'Tab next' : null,
          onTogglePin ? 'p pin' : null,
          'q/Esc back',
        ].filter(Boolean).join(' · '),
        '↑↓ · f · q/Esc',
      ];
      const leftWidth = displayWidth(leftBadge);
      const chosenHint = candidates.find(h => leftWidth + 3 + h.length <= cols) || '';
      if (chosenHint) {
        const gap = Math.max(2, cols - leftWidth - chosenHint.length - 1);
        footerLine = ` ${leftBadge}${' '.repeat(gap)}${style.muted(chosenHint)}`;
      } else {
        footerLine = ` ${leftBadge}`;
      }
    }

    const screenRows = [headerLine, cmdLine, divider, ...bodyRows, divider, footerLine];
    let frame = '\x1b[?2026h';
    for (let r = 0; r < rows; r++) {
      const content = screenRows[r] ?? '';
      frame += `\x1b[${r + 1};1H\x1b[2K${content}`;
    }
    frame += '\x1b[?2026l';
    output.write(frame);
  }

  function scheduleRender() {
    if (closed) return;
    if (renderTimer) {
      renderPending = true;
      return;
    }
    render();
    renderTimer = setTimeout(() => {
      renderTimer = null;
      if (renderPending && !closed) {
        renderPending = false;
        render();
      }
    }, 33);
    renderTimer.unref?.();
  }

  function switchJob(delta) {
    const jobs = getJobs?.() || [];
    if (jobs.length <= 1) return;
    const cur = jobs.findIndex(j => j.id === activeJobId);
    const nextIdx = cur === -1 ? 0 : (cur + delta + jobs.length) % jobs.length;
    activeJobId = jobs[nextIdx].id;
    follow = true;
    confirmStop = false;
    render();
  }

  function onData(chunk) {
    if (closed) return;
    normalizer.write(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
  }

  function onKey(text, key) {
    if (closed) return;
    if (confirmStop) {
      if (text === 'y' || text === 'Y') {
        confirmStop = false;
        if (activeJobId && stopJob) {
          try { stopJob(activeJobId); } catch {}
        }
        render();
        return;
      }
      confirmStop = false;
      render();
      return;
    }

    if (
      (key?.name === 'escape' && !key.ctrl && !key.shift) ||
      key?.sequence === '\x1b[27u' ||
      (key?.ctrl && (key?.name === 'c' || key?.name === 'o')) ||
      (!key?.ctrl && !key?.meta && text === 'q')
    ) {
      close('user');
      return;
    }

    const halfPage = Math.max(1, Math.floor(lastViewportHeight / 2));
    if (key?.name === 'up' || (!key?.ctrl && !key?.meta && text === 'k')) {
      follow = false;
      scrollOffset = Math.max(0, scrollOffset - 1);
      render();
      return;
    }
    if (key?.name === 'down' || (!key?.ctrl && !key?.meta && text === 'j')) {
      scrollOffset = Math.min(lastMaxScroll, scrollOffset + 1);
      if (scrollOffset >= lastMaxScroll) follow = true;
      render();
      return;
    }
    if (key?.name === 'pageup' || (key?.ctrl && key?.name === 'u') || (!key?.ctrl && !key?.meta && text === 'b')) {
      follow = false;
      scrollOffset = Math.max(0, scrollOffset - halfPage);
      render();
      return;
    }
    if (key?.name === 'pagedown' || (key?.ctrl && key?.name === 'd')) {
      scrollOffset = Math.min(lastMaxScroll, scrollOffset + halfPage);
      if (scrollOffset >= lastMaxScroll) follow = true;
      render();
      return;
    }
    if (key?.name === 'home' || (!key?.ctrl && !key?.meta && text === 'g')) {
      follow = false;
      scrollOffset = 0;
      render();
      return;
    }
    if (key?.name === 'end' || (!key?.ctrl && !key?.meta && (text === 'G' || text === 'f' || text === ' '))) {
      follow = true;
      scrollOffset = lastMaxScroll;
      render();
      return;
    }
    if ((key?.name === 'tab' && !key?.shift) || key?.name === 'right' || (!key?.ctrl && !key?.meta && (text === 'l' || text === 'n'))) {
      switchJob(1);
      return;
    }
    if ((key?.name === 'tab' && key?.shift) || key?.name === 'left' || (!key?.ctrl && !key?.meta && text === 'h')) {
      switchJob(-1);
      return;
    }
    if (!key?.ctrl && !key?.meta && /^[1-9]$/.test(text || '')) {
      const jobs = getJobs?.() || [];
      const idx = Number(text) - 1;
      if (idx < jobs.length) {
        activeJobId = jobs[idx].id;
        follow = true;
        confirmStop = false;
        render();
      }
      return;
    }
    if (!key?.ctrl && !key?.meta && text === 'p' && activeJobId && onTogglePin) {
      onTogglePin(activeJobId);
      render();
      return;
    }
    if (!key?.ctrl && !key?.meta && text === 'K' && activeJobId && stopJob) {
      const jobs = getJobs?.() || [];
      const active = jobs.find(j => j.id === activeJobId);
      if (active?.status === 'running') {
        confirmStop = true;
        render();
      }
    }
  }

  function onResize() {
    render();
  }

  const prevRawMode = Boolean(input.isRaw);

  function cleanupTerminal() {
    if (renderTimer) { clearTimeout(renderTimer); renderTimer = null; }
    if (clockTimer) { clearInterval(clockTimer); clockTimer = null; }
    if (unsubscribe) {
      try { unsubscribe(); } catch {}
      unsubscribe = null;
    }
    normalizer.reset();
    input.off('data', onData);
    decodedInput.off('keypress', onKey);
    output.off?.('resize', onResize);
    process.off('exit', cleanupSync);
    try { input.setRawMode?.(prevRawMode); } catch {}
    output.write('\x1b[?25h\x1b[?1049l');
  }

  function cleanupSync() {
    if (closed) return;
    closed = true;
    cleanupTerminal();
  }

  function close(reason = 'external') {
    if (closed) return;
    closed = true;
    cleanupTerminal();
    resolveDone({ jobId: activeJobId, reason });
  }

  output.write('\x1b[?1049h\x1b[?25l');
  try {
    input.setRawMode?.(true);
    input.resume?.();
  } catch {}
  input.on('data', onData);
  decodedInput.on('keypress', onKey);
  output.on?.('resize', onResize);
  process.once('exit', cleanupSync);

  if (typeof subscribe === 'function') {
    unsubscribe = subscribe(null, () => scheduleRender());
  }
  clockTimer = setInterval(() => {
    if (!closed) render();
  }, 1000);
  clockTimer.unref?.();

  render();

  return { promise, close };
}
