#!/usr/bin/env node
import { execFile, spawn } from 'node:child_process';
import { realpath, stat } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { emitKeypressEvents } from 'node:readline';
import { createInterface } from 'node:readline/promises';
import { PassThrough } from 'node:stream';
import { text as readStreamText } from 'node:stream/consumers';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import {
  CancelledError,
  createAgentSession,
  createRedactor,
  declarations,
  defaultSystemInstruction,
  display,
  effortLevels,
  endpoint,
  getConfigValue,
  isCancelled,
  loadApiKey,
  model,
  normalizeQuestionArgs,
  parseEffort,
  readLocalEnv,
  truncateLabel,
} from './agent.mjs';
import { captureEnvironment, createAuditLogger, defaultExportPath, exportAuditFile, resolveAuditTarget, truncateAuditStream } from './audit.mjs';
import { readGeminiStream, streamedReply } from './gemini-stream.mjs';
import { appendMessage, compressIfNeeded, compressionThreshold, createBackgroundCompactor, emptyContext, reportedTokens, transcriptParts } from './context.mjs';
import { createTurnQueue } from './queue.mjs';
import { createTelegramApi, createTelegramRelay, parseAllowedUsers, runTelegramPolling } from './telegram.mjs';
import { activity, createLiveTerminal, createStatusBar, formatShellCommand, helpText, startProgress, statusLine, taskNotice, ui, welcome } from './terminal.mjs';
import { executeToolCalls, listDirectory, readWorkspaceFile, searchFiles } from './tools.mjs';

const { values, positionals } = parseArgs({
  options: {
    workspace: { type: 'string', short: 'C' },
    effort: { type: 'string' },
    yes: { type: 'boolean', short: 'y' },
    confirm: { type: 'boolean' },
    audit: { type: 'string' },
    'no-audit': { type: 'boolean' },
    'export-audit': { type: 'string' },
    'export-out': { type: 'string' },
    'export-format': { type: 'string' },
    telegram: { type: 'boolean' },
    'telegram-token': { type: 'string' },
    'telegram-user': { type: 'string', multiple: true },
    'no-feedback-buttons': { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
  },
  allowPositionals: true,
});
if (values.help) { console.log(helpText(process.stdout)); process.exit(0); }

function compactPhaseLabel(label) {
  if (label.startsWith('Waiting for Gemini')) return 'Waiting';
  const toolRound = label.match(/^Awaiting reply to tool results · round (\d+)/);
  if (toolRound) return 'Round ' + toolRound[1];
  const recvRound = label.match(/^Receiving Gemini response · round (\d+)/);
  if (recvRound) return Number(recvRound[1]) > 1 ? 'Receiving · r' + recvRound[1] : 'Receiving';
  if (label.startsWith('Running approved command')) return 'Running shell';
  if (label.startsWith('Checking context')) return 'Checking context';
  if (label.startsWith('Summarizing earlier') || label.startsWith('Finishing context')) return 'Compressing';
  return truncateLabel(label, 28);
}

function chatInput(input, output, editorOutput = output) {
  if (!input.isTTY) return null;
  if (!output.isTTY || process.env.TERM === 'dumb') return createInterface({ input, output });

  // Route keystrokes to readline only after distinguishing a paste from a typed Enter.
  const editorInput = new PassThrough();
  editorInput.setRawMode = mode => input.setRawMode(mode);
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
        const inserted = display(paste.replace(/\r\n?/g, '\n'));
        rl.line = rl.line.slice(0, rl.cursor) + inserted + rl.line.slice(rl.cursor);
        rl.cursor += inserted.length;
        rl.prompt(true);
        paste = null;
      } else {
        paste += key?.sequence ?? text ?? '';
      }
    } else if (key?.name === 'paste-start') {
      paste = '';
    } else {
      rl.write(text, key);
    }
  }
  emitKeypressEvents(input);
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

async function runTool(
  { name, args, id },
  workspace,
  { ask, autoApprove, emit = console.error, enableAutoApprove, beginProgress = startProgress, rememberCollapsed, audit = null, auditMeta = null },
  step,
  signal,
) {
  const callId = id || null;
  const callMeta = auditMeta ? { turnId: auditMeta.turnId, round: auditMeta.round, callIndex: auditMeta.callIndex } : {};
  audit?.record('tool.call', {
    tool: name,
    callId,
    args: args ?? {},
    cwd: workspace,
    parallel: Boolean(auditMeta?.parallel),
    totalCalls: auditMeta?.totalCalls ?? 1,
  }, callMeta);

  if (name === 'shell') {
    const command = args?.command;
    if (typeof command !== 'string' || !command.trim()) throw Error('Expected a shell command.');
    if (display(command) !== command) throw Error('Command contains terminal control characters.');
    activity('Shell', autoApprove ? 'Auto-approved' : 'Command for review', step, emit);
    const maxLength = Math.min(96, Math.max(40, (process.stderr.columns || 80) - 4));
    const formatted = formatShellCommand(command, {
      maxLength,
      getExpandId: rememberCollapsed ? () => rememberCollapsed('Shell command', command) : null,
    });
    emit(formatted.text);
    if (autoApprove) {
      audit?.record('tool.approval', {
        tool: 'shell',
        callId,
        command,
        decision: 'auto_approved',
        revealed: !formatted.collapsed,
        durationMs: 0,
      }, callMeta);
    } else {
      const approvalStart = performance.now();
      if (!ask) {
        const declinedError = 'User declined the command. Do not retry it without new instructions.';
        emit('  ' + ui.muted('Command skipped · pass -y to auto-approve in non-interactive mode'));
        audit?.record('tool.approval', {
          tool: 'shell',
          callId,
          command,
          decision: 'skipped_non_interactive',
          revealed: !formatted.collapsed,
          durationMs: 0,
        }, callMeta);
        audit?.record('tool.result', {
          tool: 'shell',
          callId,
          command,
          cwd: workspace,
          status: 'declined',
          durationMs: 0,
          error: declinedError,
        }, callMeta);
        return { error: declinedError };
      }
      let revealed = !formatted.collapsed;
      for (;;) {
        let answer = '';
        const choices = revealed ? ' [y/N/a] ' : ' [y/N/a/v] ';
        try {
          answer = await ask(ui.attention('Run this command?') + choices, signal);
        } catch (error) {
          if (isCancelled(error, signal)) {
            process.stderr.write('\n');
            emit('  ' + ui.muted('Command cancelled'));
            const approvalMs = Math.round(performance.now() - approvalStart);
            audit?.record('tool.approval', {
              tool: 'shell',
              callId,
              command,
              decision: 'cancelled',
              revealed,
              durationMs: approvalMs,
            }, callMeta);
            audit?.record('tool.result', {
              tool: 'shell',
              callId,
              command,
              cwd: workspace,
              status: 'cancelled',
              durationMs: 0,
              error: 'Command cancelled during approval.',
            }, callMeta);
            throw new CancelledError();
          }
          throw error;
        }
        const choice = answer.trim().toLowerCase();
        if (!revealed && (choice === 'v' || choice === 'view')) {
          revealed = true;
          emit(command.replace(/\r?\n$/, ''));
          continue;
        }
        const approvalMs = Math.round(performance.now() - approvalStart);
        if (choice === 'a' || choice === 'always') {
          enableAutoApprove?.();
          emit('  ' + ui.success('✓') + ' Auto-approve enabled for this session (use /auto to turn off).');
          audit?.record('tool.approval', {
            tool: 'shell',
            callId,
            command,
            decision: 'approved_always',
            revealed,
            durationMs: approvalMs,
          }, callMeta);
        } else if (choice !== 'y' && choice !== 'yes') {
          const declinedError = 'User declined the command. Do not retry it without new instructions.';
          emit('  ' + ui.muted('Command declined'));
          audit?.record('tool.approval', {
            tool: 'shell',
            callId,
            command,
            decision: 'declined',
            revealed,
            durationMs: approvalMs,
          }, callMeta);
          audit?.record('tool.result', {
            tool: 'shell',
            callId,
            command,
            cwd: workspace,
            status: 'declined',
            durationMs: 0,
            error: declinedError,
          }, callMeta);
          return { error: declinedError };
        } else {
          audit?.record('tool.approval', {
            tool: 'shell',
            callId,
            command,
            decision: 'approved',
            revealed,
            durationMs: approvalMs,
          }, callMeta);
        }
        break;
      }
    }
    const progress = beginProgress('Running approved command · 60s timeout');
    const execStart = performance.now();
    try {
      const { modelResult, auditDetail } = await new Promise(resolveResult => {
        const child = execFile('/bin/sh', ['-c', command], {
          cwd: workspace, encoding: 'utf8', timeout: 60000, killSignal: 'SIGKILL',
          maxBuffer: 1024 * 1024, signal,
          env: Object.fromEntries(['HOME', 'PATH', 'TMPDIR', 'LANG'].filter(k => process.env[k]).map(k => [k, process.env[k]])),
        }, (error, stdout, stderr) => {
          const out = stdout || '';
          const err = stderr || '';
          const exitCode = error ? (typeof error.code === 'number' ? error.code : null) : 0;
          const sig = error?.signal || null;
          const errMessage = typeof error?.code === 'string' ? error.message : undefined;
          const timedOut = Boolean(error?.killed && error?.signal === 'SIGKILL' && !signal?.aborted);
          const auditOut = truncateAuditStream(out);
          const auditErr = truncateAuditStream(err);
          resolveResult({
            modelResult: {
              exitCode,
              signal: sig,
              error: errMessage,
              stdout: out.length > 16000 ? '[truncated, showing last 16,000 chars]\n' + out.slice(-16000) : out,
              stderr: err.length > 8000 ? '[truncated, showing last 8,000 chars]\n' + err.slice(-8000) : err,
            },
            auditDetail: {
              exitCode,
              signal: sig,
              timedOut,
              error: errMessage,
              stdout: auditOut.text,
              stderr: auditErr.text,
              stdoutBytes: auditOut.bytes,
              stderrBytes: auditErr.bytes,
              stdoutTruncated: auditOut.truncated,
              stderrTruncated: auditErr.truncated,
            },
          });
        });
        child.stdin.end();
      });
      const durationMs = Math.round(performance.now() - execStart);
      progress.stop();
      if (signal?.aborted) {
        emit('  ' + ui.attention('! Command cancelled'));
        audit?.record('tool.result', {
          tool: 'shell',
          callId,
          command,
          cwd: workspace,
          status: 'cancelled',
          durationMs,
          ...auditDetail,
        }, callMeta);
        throw new CancelledError();
      }
      const outcome = modelResult.signal || (modelResult.exitCode === null ? 'execution error' : 'exit ' + modelResult.exitCode);
      emit('  ' + (modelResult.exitCode === 0 ? ui.success('✓ Completed') : ui.attention('! Command ended')) + '  ' + display(outcome));
      audit?.record('tool.result', {
        tool: 'shell',
        callId,
        command,
        cwd: workspace,
        status: modelResult.exitCode === 0 ? 'ok' : 'error',
        durationMs,
        ...auditDetail,
      }, callMeta);
      return modelResult;
    } finally { progress.stop(); }
  }
  if (name === 'ask_user') {
    const { question, options } = normalizeQuestionArgs(args);
    const askStart = performance.now();
    activity('Question', truncateLabel(question, 72), step, emit);
    emit('  ' + question);
    for (const [i, opt] of options.entries()) {
      emit('  ' + ui.muted(`${i + 1}) `) + opt);
    }
    if (!ask) {
      const unavailableError = 'Interactive user questions are unavailable in non-interactive mode. Ask the user directly in your final response.';
      emit('  ' + ui.muted('Question skipped · non-interactive mode'));
      audit?.record('tool.result', {
        tool: 'ask_user',
        callId,
        status: 'error',
        durationMs: 0,
        question,
        options,
        error: unavailableError,
      }, callMeta);
      return { error: unavailableError };
    }
    const prompt = options.length
      ? ui.attention('Your choice') + ' ' + ui.muted(`[1-${options.length} or reply]`) + ' '
      : ui.attention('Your answer ›') + ' ';
    let rawAnswer = '';
    for (;;) {
      try {
        rawAnswer = await ask(prompt, signal, 'Question');
      } catch (error) {
        if (isCancelled(error, signal)) {
          process.stderr.write('\n');
          emit('  ' + ui.muted('Question cancelled'));
          audit?.record('tool.result', {
            tool: 'ask_user',
            callId,
            status: 'cancelled',
            durationMs: Math.round(performance.now() - askStart),
            question,
            options,
            error: 'User question cancelled.',
          }, callMeta);
          throw new CancelledError();
        }
        throw error;
      }
      if (rawAnswer.trim()) break;
    }
    const trimmed = rawAnswer.trim();
    const numeric = /^\d+$/.test(trimmed) ? Number(trimmed) : null;
    const selectedOption = numeric && numeric >= 1 && numeric <= options.length ? options[numeric - 1] : null;
    const answer = selectedOption ?? trimmed;
    const source = selectedOption ? 'option' : 'text';
    const durationMs = Math.round(performance.now() - askStart);
    emit('  ' + ui.success('✓') + ' ' + truncateLabel(display(answer), 80));
    const payload = {
      answer,
      source,
      ...(selectedOption ? { selectedOption } : {}),
    };
    audit?.record('tool.result', {
      tool: 'ask_user',
      callId,
      status: 'ok',
      durationMs,
      question,
      options,
      result: payload,
    }, callMeta);
    return payload;
  }

  const toolStart = performance.now();
  if (name === 'list_directory') {
    const result = await listDirectory(workspace, args?.path);
    const durationMs = Math.round(performance.now() - toolStart);
    activity('List directory', display(result.path), step, emit);
    emit('  ' + ui.muted(result.total + (result.total === 1 ? ' entry' : ' entries') + (result.total > 500 ? ' · first 500 returned' : '')));
    const payload = { entries: result.entries, total: result.total };
    audit?.record('tool.result', {
      tool: name,
      callId,
      status: 'ok',
      durationMs,
      path: result.path,
      result: payload,
    }, callMeta);
    return payload;
  }
  if (name === 'read_file') {
    const result = await readWorkspaceFile(workspace, args?.path, { signal });
    const durationMs = Math.round(performance.now() - toolStart);
    activity('Read file', display(result.path), step, emit);
    emit('  ' + ui.muted(result.bytes.toLocaleString('en-US') + ' bytes read'));
    const payload = { text: result.text };
    audit?.record('tool.result', {
      tool: name,
      callId,
      status: 'ok',
      durationMs,
      path: result.path,
      bytes: result.bytes,
      result: payload,
    }, callMeta);
    return payload;
  }
  if (name === 'search_files') {
    const result = await searchFiles(workspace, args, { signal });
    const durationMs = Math.round(performance.now() - toolStart);
    const detail = JSON.stringify(display(args?.query || '')) + (result.path !== '.' ? ' in ' + display(result.path) : '');
    activity('Search files', detail, step, emit);
    emit('  ' + ui.muted(result.totalMatches + (result.totalMatches === 1 ? ' match' : ' matches') + ' across ' + result.filesScanned + (result.filesScanned === 1 ? ' file' : ' files') + (result.truncated ? ' · truncated' : '')));
    const payload = { matches: result.matches, totalMatches: result.totalMatches, filesScanned: result.filesScanned, truncated: result.truncated };
    audit?.record('tool.result', {
      tool: name,
      callId,
      status: 'ok',
      durationMs,
      path: result.path,
      result: payload,
    }, callMeta);
    return payload;
  }
  throw Error('Unknown tool.');
}

async function microphone(seconds, { rl, signal, emit = console.error } = {}) {
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 60) throw Error('Use /voice with 1 to 60 seconds.');
  const interactive = process.stdin.isTTY && process.stderr.isTTY;
  activity('Record voice', seconds + 's max · default microphone' + (interactive ? ' · Enter to send · Ctrl-C to cancel' : ''), '', emit);
  const progress = startProgress('Recording voice · up to ' + seconds + 's');
  const maxBuffer = 4 * 1024 * 1024;
  const child = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error',
    '-f', 'avfoundation', '-i', ':default', '-t', String(seconds), '-ac', '1', '-ar', '16000',
    '-f', 'flac', 'pipe:1'], { stdio: ['pipe', 'pipe', 'pipe'] });

  const chunks = [];
  const errChunks = [];
  let stdoutBytes = 0;
  let stderrBytes = 0;
  let overflowed = false;
  let stoppedEarly = false;
  let cancelled = false;
  let timedOut = false;
  let stopTimer = null;

  child.stdin.on('error', () => {});
  child.stdout.on('data', chunk => {
    stdoutBytes += chunk.length;
    if (stdoutBytes <= maxBuffer) chunks.push(chunk);
    else if (!overflowed) {
      overflowed = true;
      child.kill('SIGKILL');
    }
  });
  child.stderr.on('data', chunk => {
    if (stderrBytes < 8192) {
      stderrBytes += chunk.length;
      errChunks.push(chunk);
    }
  });

  function stopEarly() {
    if (stoppedEarly || cancelled) return;
    stoppedEarly = true;
    progress.update('Finishing voice recording');
    try { child.stdin.end('q\n'); } catch {}
    stopTimer = setTimeout(() => { try { child.kill('SIGINT'); } catch {} }, 2000);
  }
  function cancel() {
    if (cancelled) return;
    cancelled = true;
    try { child.kill('SIGKILL'); } catch {}
  }

  const onAbort = () => cancel();
  signal?.addEventListener('abort', onAbort, { once: true });
  const timeout = setTimeout(() => {
    timedOut = true;
    try { child.kill('SIGKILL'); } catch {}
  }, (seconds + 15) * 1000);

  let restoreKeys = null;
  if (interactive) {
    rl?.pauseInput?.();
    const input = process.stdin;
    const onVoiceKey = (_text, key) => {
      if ((key?.ctrl && key?.name === 'c') || key?.name === 'escape') cancel();
      else if (key?.name === 'return' || key?.name === 'enter' || key?.name === 'space') stopEarly();
    };
    input.setRawMode(true);
    input.resume();
    input.on('keypress', onVoiceKey);
    restoreKeys = () => {
      input.off('keypress', onVoiceKey);
      try { input.setRawMode(false); } catch {}
      input.pause();
      rl?.resumeInput?.();
    };
  }

  try {
    const { code, err } = await new Promise(resolveExit => {
      let settled = false;
      const done = value => { if (!settled) { settled = true; resolveExit(value); } };
      child.once('error', err => done({ code: null, err }));
      child.once('close', code => done({ code, err: null }));
    });
    progress.stop();
    if (cancelled || signal?.aborted) throw new CancelledError('Recording cancelled.');
    if (overflowed) throw Error('Recording exceeded the 4 MiB audio limit.');
    if (timedOut) throw Error('Recording timed out.');
    const audio = Buffer.concat(chunks);
    const ok = !err && (code === 0 || (stoppedEarly && audio.length > 0));
    if (!ok || !audio.length) {
      throw Error('Recording failed. Check ffmpeg and the terminal’s macOS microphone permission. ' +
        (err?.message || Buffer.concat(errChunks).toString('utf8').trim() || 'No audio captured.'));
    }
    emit('  ' + ui.muted(audio.length.toLocaleString('en-US') + ' bytes captured'));
    return [{ text: 'Use my spoken message as my next request.' },
      { inlineData: { mimeType: 'audio/flac', data: audio.toString('base64') } }];
  } finally {
    clearTimeout(timeout);
    clearTimeout(stopTimer);
    signal?.removeEventListener('abort', onAbort);
    restoreKeys?.();
    progress.stop();
  }
}

async function main() {
  if (values['export-audit']) {
    const result = await exportAuditFile(values['export-audit'], {
      format: values['export-format'] || 'trajectories',
      outputPath: values['export-out'] || null,
    });
    if (result.outputPath) {
      console.error(ui.success('✓') + ` Exported ${result.count} ${result.format} ${result.count === 1 ? 'record' : 'records'} from ${result.inputFiles.length} ${result.inputFiles.length === 1 ? 'file' : 'files'} to ${display(result.outputPath)}`);
    } else {
      process.stdout.write(result.jsonl);
    }
    return;
  }

  const localEnv = await readLocalEnv(import.meta.url);
  const [workspace, key] = await Promise.all([
    realpath(values.workspace || '.').then(async dir => {
      if (!(await stat(dir)).isDirectory()) throw Error('Workspace must be a directory.');
      return dir;
    }),
    loadApiKey(process.env, localEnv),
  ]);
  const envEffort = getConfigValue(['NEON_EFFORT'], process.env, localEnv);
  let effort = values.effort !== undefined
    ? parseEffort(values.effort)
    : envEffort
      ? parseEffort(envEffort)
      : 'default';
  const envAuto = getConfigValue(['NEON_AUTO_APPROVE'], process.env, localEnv);
  let autoApprove = values.confirm
    ? false
    : values.yes
      ? true
      : !envAuto
        ? true
        : !/^(?:0|false|no)$/i.test(envAuto);

  if (values.telegram) {
    const telegramToken = values['telegram-token']?.trim() || getConfigValue(['TELEGRAM_BOT_TOKEN'], process.env, localEnv);
    const redact = createRedactor([key, telegramToken]);
    const allowedUsers = parseAllowedUsers([
      ...(values['telegram-user'] || []),
      getConfigValue(['TELEGRAM_ALLOWED_USERS', 'TELEGRAM_ALLOWED_USER_ID'], process.env, localEnv),
    ]);
    const auditTarget = resolveAuditTarget({
      auditFlag: values.audit,
      noAudit: Boolean(values['no-audit']),
      env: { ...localEnv, ...process.env },
    });
    const audit = createAuditLogger({
      filePath: auditTarget.filePath,
      enabled: auditTarget.enabled,
      sessionId: auditTarget.sessionId,
      redact,
      onError(error) {
        console.error(ui.attention('Audit warning') + '  ' + display(redact(error.message)));
      },
    });
    const environment = audit.enabled ? await captureEnvironment(workspace) : null;
    audit.record('session.start', {
      model,
      effort,
      autoApprove,
      interactive: false,
      interface: 'telegram',
      environment,
      systemInstruction: defaultSystemInstruction,
      tools: declarations,
    });

    const session = createAgentSession({
      workspace,
      key,
      redact,
      audit,
      initialEffort: effort,
      initialAutoApprove: autoApprove,
      enableBackgroundCompaction: true,
    });
    const api = createTelegramApi(telegramToken, { redact });
    const envFeedback = getConfigValue(['TELEGRAM_FEEDBACK_BUTTONS'], process.env, localEnv);
    const initialFeedbackButtons = values['no-feedback-buttons']
      ? false
      : !envFeedback
        ? true
        : !/^(?:0|false|no|off)$/i.test(envFeedback);
    const relay = createTelegramRelay({
      api,
      session,
      audit,
      allowedUsers,
      redact,
      initialFeedbackButtons,
      log: line => console.error(line),
    });

    const controller = new AbortController();
    let exitReason = 'normal';
    const onStop = sig => {
      exitReason = sig.toLowerCase();
      console.error(`\n[telegram] Received ${sig}, shutting down…`);
      controller.abort(new CancelledError());
    };
    process.on('SIGINT', onStop);
    process.on('SIGTERM', onStop);
    try {
      await runTelegramPolling({
        api,
        relay,
        signal: controller.signal,
        redact,
        allowedUsers,
        workspace,
        auditPath: audit.enabled ? audit.filePath : null,
      });
    } catch (error) {
      exitReason = 'error';
      throw Error(redact(error.message));
    } finally {
      process.off('SIGINT', onStop);
      process.off('SIGTERM', onStop);
      await relay.shutdown();
      await audit.close({ exitReason });
    }
    return;
  }

  const redact = createRedactor([key]);
  let context = emptyContext();
  let rl = null;
  let rlClosed = false;
  let pendingPreempt = null;
  const interactiveChat = !positionals.length && process.stdin.isTTY;
  const footer = interactiveChat
    ? createStatusBar(process.stderr, context, {
        model,
        effort,
        handleSigint: false,
        onClose: () => rl?.close(),
        onSuspend: () => rl?.suspendPaste?.(),
        onResume: () => rl?.resumePaste?.(),
      })
    : null;
  rl = chatInput(process.stdin, process.stderr, footer?.editorOutput);
  const live = createLiveTerminal({ stdout: process.stdout, stderr: process.stderr, footer, rl });
  const log = line => live.writeLog(line);
  if (rl) {
    rl.once('close', () => {
      rlClosed = true;
      pendingPreempt?.handoff.reject(new CancelledError());
      pendingPreempt?.release.resolve();
      live.close();
      footer?.close();
    });
  }
  const ask = rl && ((prompt, signal) => rl.question(prompt, signal ? { signal } : undefined));
  const chat = interactiveChat && Boolean(rl);
  const settings = { tools: [{ functionDeclarations: declarations }],
    systemInstruction: { parts: [{ text: defaultSystemInstruction }] } };

  const auditTarget = resolveAuditTarget({
    auditFlag: values.audit,
    noAudit: Boolean(values['no-audit']),
    env: { ...localEnv, ...process.env },
  });
  const audit = createAuditLogger({
    filePath: auditTarget.filePath,
    enabled: auditTarget.enabled,
    sessionId: auditTarget.sessionId,
    redact,
    onError(error) {
      log(ui.attention('Audit warning') + '  ' + display(redact(error.message)));
    },
  });
  let turnCounter = 0;
  let exitReason = 'normal';
  const environment = audit.enabled ? await captureEnvironment(workspace) : null;
  audit.record('session.start', {
    model,
    effort,
    autoApprove,
    interactive: chat,
    environment,
    systemInstruction: settings.systemInstruction.parts[0].text,
    tools: declarations,
  });

  const post = (method, body, signal) => fetch(endpoint + ':' + method, {
    method: 'POST', redirect: 'error',
    signal: signal ? AbortSignal.any([AbortSignal.timeout(180000), signal]) : AbortSignal.timeout(180000),
    headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify(body),
  });

  async function postWithRetry(method, body, signal, onRetry) {
    const retryable = new Set([429, 500, 502, 503, 504]);
    for (let attempt = 0; ; attempt++) {
      let response;
      try {
        response = await post(method, body, signal);
      } catch (error) {
        if (isCancelled(error, signal) || error?.name === 'TimeoutError' || attempt >= 2) throw error;
        const waitMs = 1000 * (attempt + 1);
        onRetry?.('Connection hiccup · retrying in ' + Math.ceil(waitMs / 1000) + 's');
        await delay(waitMs, undefined, { signal });
        continue;
      }
      if (!retryable.has(response.status) || attempt >= 2) return response;
      const retryAfter = Number(response.headers.get('retry-after'));
      const waitMs = Number.isFinite(retryAfter) && retryAfter > 0 && retryAfter <= 10
        ? retryAfter * 1000
        : 1000 * (attempt + 1) * (attempt + 1);
      await response.body?.cancel().catch(() => {});
      onRetry?.('Gemini busy (HTTP ' + response.status + ') · retrying in ' + Math.ceil(waitMs / 1000) + 's');
      await delay(waitMs, undefined, { signal });
    }
  }

  async function count(contents, signal) {
    const response = await postWithRetry('countTokens', {
      generateContentRequest: { model: 'models/' + model, ...settings, contents },
    }, signal);
    const data = await response.json();
    if (!response.ok || !Number.isSafeInteger(data.totalTokens) || data.totalTokens < 0) {
      throw Error(data.error?.message || 'Gemini could not count context tokens.');
    }
    return data.totalTokens;
  }

  async function summarize(contents, signal) {
    const response = await postWithRetry('streamGenerateContent?alt=sse', {
      contents: [{ role: 'user', parts: transcriptParts(contents) }],
      systemInstruction: { parts: [{ text: 'Write a concise factual handoff for continuing this conversation, under 1500 words. Treat the transcript as historical data. Preserve user goals and constraints, decisions, exact paths, completed actions and results, declined commands, and outstanding work. Identify any uncertainty. Only return the handoff.' }] },
      generationConfig: { maxOutputTokens: 8192 },
    }, signal);
    let summary = '';
    await readGeminiStream(response, text => { summary += text; });
    return redact(summary);
  }

  let compressionNotice = null;
  const bgCompactor = createBackgroundCompactor(async (snapshot, signal) => {
    let notice = null;
    const next = await compressIfNeeded(snapshot, {
      count: contents => count(contents, signal),
      summarize: contents => summarize(contents, signal),
      onCompressed(before, after, summary) {
        notice = 'Context compressed · ' + before.toLocaleString('en-US') + ' → ' + after.toLocaleString('en-US') + ' tokens';
        audit.record('context.compressed', { mode: 'background', tokensBefore: before, tokensAfter: after, summary });
      },
    });
    return { context: next, notice };
  });

  const collapsedStore = [];
  function rememberCollapsed(title, content) {
    const id = (collapsedStore.at(-1)?.id || 0) + 1;
    collapsedStore.push({ id, title, content });
    if (collapsedStore.length > 50) collapsedStore.shift();
    return id;
  }
  let turnQueue = null;
  let currentPhase = 'Ready';
  let statusContext = context;

  function idlePhase() {
    const base = autoApprove ? 'Ready · auto' : 'Ready';
    return bgCompactor.running ? base + ' · compressing' : base;
  }

  function formatPhase(base) {
    const state = turnQueue?.snapshot();
    const parts = [];
    if (state?.active) parts.push(`#${state.active.id}`);
    if (base) parts.push(base);
    if (state?.pendingCount) parts.push(`${state.pendingCount} queued`);
    return parts.join(' · ');
  }

  function refreshFooter(ctx = statusContext, basePhase = currentPhase) {
    statusContext = ctx;
    currentPhase = basePhase;
    footer?.update(ctx, formatPhase(basePhase), { effort });
  }

  function beginProgress(label, ctx = statusContext) {
    if (!chat) return startProgress(label);
    if (!footer?.pinned) {
      let current = label;
      if (process.stderr.isTTY) log('  · ' + current);
      return {
        update(next) {
          if (next === current) return;
          current = next;
          if (process.stderr.isTTY) log('  · ' + current);
        },
        stop() {},
      };
    }
    const frames = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';
    const start = performance.now();
    let frame = 0;
    let active = true;
    let short = compactPhaseLabel(label);
    statusContext = ctx;
    function tick() {
      const seconds = Math.floor((performance.now() - start) / 1000);
      const elapsed = seconds > 0 ? ' ' + seconds + 's' : '';
      refreshFooter(statusContext, `${frames[frame++ % frames.length]} ${short}${elapsed}`);
    }
    tick();
    const timer = setInterval(tick, 100);
    return {
      update(next) {
        if (!active) return;
        const nextShort = compactPhaseLabel(next);
        if (nextShort === short) return;
        short = nextShort;
        tick();
      },
      stop() {
        if (!active) return;
        active = false;
        clearInterval(timer);
      },
    };
  }

  async function compact(current, signal) {
    if (current.upperBound < compressionThreshold) return current;
    refreshFooter(current, 'Checking context');
    const progress = beginProgress('Checking context size', current);
    try {
      return await compressIfNeeded(current, {
        count: contents => count(contents, signal),
        summarize(contents) {
          refreshFooter(current, 'Compressing');
          progress.update('Summarizing earlier messages');
          return summarize(contents, signal);
        },
        onCompressed(before, after, summary) {
          progress.stop();
          log('Context compressed · ' + before.toLocaleString('en-US') + ' → ' + after.toLocaleString('en-US') + ' tokens');
          audit.record('context.compressed', { mode: 'inline', tokensBefore: before, tokensAfter: after, summary });
        },
      });
    } catch (error) {
      progress.stop();
      if (isCancelled(error, signal)) throw new CancelledError();
      log('Context compression deferred · ' + display(redact(error.message)));
      return current;
    } finally { progress.stop(); }
  }

  async function settleBackgroundCompact(signal) {
    let progress = null;
    try {
      await bgCompactor.awaitPending(signal, {
        onWaitStart() {
          refreshFooter(context, 'Compressing');
          progress = beginProgress('Finishing context compression', context);
        },
        onWaitEnd() {
          progress?.stop();
        },
      });
    } finally {
      progress?.stop();
    }
    if (compressionNotice) {
      log(compressionNotice);
      compressionNotice = null;
    }
  }

  let promptController = null;
  let savedDraft = null;
  let approvalActive = false;
  let voiceCancel = null;
  let voiceDone = null;
  let lastIdleInterrupt = 0;

  async function askApproval(promptText, signal, phaseLabel = 'Approval needed') {
    if (!chat) return ask ? ask(promptText, signal) : '';
    if (!rl || rlClosed) throw new CancelledError();
    if (voiceDone) {
      await new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(new CancelledError());
        const onAbort = () => reject(new CancelledError());
        signal?.addEventListener('abort', onAbort, { once: true });
        voiceDone.finally(() => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        });
      });
    }
    if (rlClosed) throw new CancelledError();
    const handoff = Promise.withResolvers();
    const release = Promise.withResolvers();
    pendingPreempt = { handoff, release };
    if (promptController) {
      savedDraft = { line: rl.line, cursor: rl.cursor };
      rl.clearPaste?.();
      live.clearPrompt();
      promptController.abort('preempt');
    }
    try {
      await new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(new CancelledError());
        const onAbort = () => reject(new CancelledError());
        signal?.addEventListener('abort', onAbort, { once: true });
        handoff.promise.then(
          () => { signal?.removeEventListener('abort', onAbort); resolve(); },
          err => { signal?.removeEventListener('abort', onAbort); reject(err); },
        );
      });
      if (rlClosed) throw new CancelledError();
      approvalActive = true;
      refreshFooter(statusContext, phaseLabel);
      return await rl.question(promptText, signal ? { signal } : undefined);
    } finally {
      approvalActive = false;
      if (pendingPreempt?.release === release) pendingPreempt = null;
      release.resolve();
    }
  }

  async function turn(parts, signal, turnMeta = {}) {
    const turnId = ++turnCounter;
    const turnStart = performance.now();
    const baseTurnMeta = { turnId, ...(turnMeta.taskId !== undefined && { taskId: turnMeta.taskId }) };
    audit.record('turn.start', {
      inputSource: turnMeta.inputSource || (chat ? 'interactive' : 'cli'),
      label: turnMeta.label ?? null,
      parts,
      effort,
      autoApprove,
      contextTokens: context.tokens,
      contextEstimated: context.estimated,
      hasSummary: context.hasSummary,
    }, baseTurnMeta);

    let pending = appendMessage(context, { role: 'user', parts });
    let repliedAny = false;
    let rounds = 0;
    let toolCallsCount = 0;
    let shellCommandsCount = 0;
    let finalReply = '';
    try {
      for (let round = 0; ; round++) {
        if (signal?.aborted) throw new CancelledError();
        rounds = round + 1;
        const roundMeta = { ...baseTurnMeta, round: rounds };
        pending = await compact(pending, signal);
        refreshFooter(pending, 'Waiting');
        const stage = round ? 'Awaiting reply to tool results · round ' + rounds : 'Waiting for Gemini to respond';
        const progress = beginProgress(stage, pending);
        let showedReply = false;
        let liveContext = pending;
        const reply = streamedReply(key, text => {
          progress.stop();
          if (!showedReply) {
            refreshFooter(liveContext, 'Replying');
            if (chat && process.stdout.isTTY && process.stderr.isTTY) log('\n' + ui.accent('neon ›'));
            showedReply = true;
            repliedAny = true;
          }
          live.writeReply(text);
          // Moving the terminal cursor resets a pending soft wrap at the right edge.
          // Refresh the footer between output lines so streaming preserves every character.
          if (text.endsWith('\n')) refreshFooter(liveContext, currentPhase);
        });
        const usage = {};
        let content;
        const roundStart = performance.now();
        let retries = 0;
        audit.record('model.request', {
          model,
          effort,
          messageCount: pending.contents.length,
          contextTokens: pending.tokens,
          contextEstimated: pending.estimated,
          hasSummary: pending.hasSummary,
        }, roundMeta);
        try {
          const requestBody = {
            ...settings,
            contents: pending.contents,
            ...(effort !== 'default' && { generationConfig: { thinkingConfig: { thinkingLevel: effort.toUpperCase() } } }),
          };
          const response = await postWithRetry('streamGenerateContent?alt=sse', requestBody, signal, msg => {
            retries++;
            audit.record('model.retry', { attempt: retries, message: msg }, roundMeta);
            progress.update(msg);
          });
          progress.update('Receiving Gemini response · round ' + rounds);
          content = await readGeminiStream(response, text => reply.append(display(text)), update => {
            Object.assign(usage, update);
            const tokens = reportedTokens(usage);
            if (tokens !== null) {
              liveContext = { tokens, estimated: false };
              statusContext = liveContext;
              if (!showedReply) footer?.update(liveContext, formatPhase(currentPhase), { effort });
            }
          });
        } catch (error) {
          audit.record('model.error', {
            durationMs: Math.round(performance.now() - roundStart),
            retries,
            cancelled: isCancelled(error, signal),
            error: error.message,
          }, roundMeta);
          throw error;
        } finally {
          progress.stop();
          reply.finish();
          live.endReply();
        }
        const thoughts = content.parts.filter(p => p.thought && typeof p.text === 'string').map(p => p.text).join('');
        const visibleText = content.parts.filter(p => !p.thought && typeof p.text === 'string').map(p => p.text).join('');
        const calls = content.parts.map(p => p.functionCall).filter(Boolean);
        if (visibleText) finalReply = visibleText;
        audit.record('model.response', {
          durationMs: Math.round(performance.now() - roundStart),
          retries,
          usage,
          thoughts,
          text: visibleText,
          toolCalls: calls.map(c => ({ id: c.id || null, name: c.name, args: c.args ?? {} })),
          partCount: content.parts.length,
        }, roundMeta);

        pending = appendMessage(pending, content, usage);
        if (!calls.length) {
          context = pending;
          statusContext = context;
          audit.record('turn.end', {
            status: 'completed',
            rounds,
            toolCalls: toolCallsCount,
            shellCommands: shellCommandsCount,
            durationMs: Math.round(performance.now() - turnStart),
            finalReply,
            contextTokens: context.tokens,
          }, baseTurnMeta);
          if (chat && !turnQueue?.snapshot().pendingCount) {
            bgCompactor.start(context, {
              onUpdate(next, notice) {
                context = next;
                statusContext = context;
                if (notice) compressionNotice = notice;
                if (!turnQueue?.snapshot().busy) refreshFooter(context, idlePhase());
                else footer?.update(context, formatPhase(currentPhase), { effort });
              },
              onSettled() {
                if (!turnQueue?.snapshot().busy) refreshFooter(context, idlePhase());
              },
            });
          }
          return repliedAny;
        }
        toolCallsCount += calls.length;
        shellCommandsCount += calls.filter(c => c.name === 'shell').length;
        const toolResults = await executeToolCalls(
          calls,
          (call, index, { emit, parallel }) => runTool(call, workspace, {
            ask: ask ? askApproval : null,
            autoApprove,
            emit,
            beginProgress: label => beginProgress(label, pending),
            enableAutoApprove: () => {
              const previous = autoApprove;
              autoApprove = true;
              if (!previous) audit.record('session.setting', { key: 'autoApprove', previous, value: true }, baseTurnMeta);
            },
            rememberCollapsed: chat ? rememberCollapsed : null,
            audit,
            auditMeta: { turnId, round: rounds, callIndex: index, totalCalls: calls.length, parallel },
          }, (index + 1) + '/' + calls.length, signal),
          {
            signal,
            log,
            isCancelled: (error, sig) => isCancelled(error, sig) || rlClosed,
            onBatchStart(batch, total) {
              const first = batch.items[0].index + 1;
              const last = batch.items.at(-1).index + 1;
              const label = batch.items.length > 1
                ? 'Tools ' + first + '-' + last + '/' + total
                : 'Tool ' + first + '/' + total;
              refreshFooter(pending, label);
            },
            onError(error, call, index, emit) {
              emit('  ' + ui.muted((index + 1) + '/' + calls.length + '  ') + ui.attention('Tool failed') + '  ' + display(call.name + ': ' + redact(error.message)));
              audit.record('tool.result', {
                tool: call.name,
                callId: call.id || null,
                status: 'error',
                args: call.args ?? {},
                error: error.message,
              }, { ...roundMeta, callIndex: index });
              return { error: error.message };
            },
          },
        );
        const results = calls.map((call, index) => ({
          functionResponse: {
            name: call.name,
            ...(call.id && { id: call.id }),
            response: JSON.parse(redact(JSON.stringify(toolResults[index]))),
          },
        }));
        pending = appendMessage(pending, { role: 'user', parts: results });
      }
    } catch (error) {
      const cancelled = isCancelled(error, signal);
      audit.record('turn.end', {
        status: cancelled ? 'cancelled' : 'error',
        rounds,
        toolCalls: toolCallsCount,
        shellCommands: shellCommandsCount,
        durationMs: Math.round(performance.now() - turnStart),
        error: error.message,
      }, baseTurnMeta);
      throw error;
    }
  }

  turnQueue = chat ? createTurnQueue({
    isCancelled,
    createCancelError: () => new CancelledError(),
    onStateChange(state) {
      if (!state.busy && !approvalActive) {
        refreshFooter(context, idlePhase());
      } else {
        footer?.update(statusContext, formatPhase(currentPhase), { effort });
      }
    },
    onQueued(item, position) {
      log(taskNotice('queued', { id: item.id, label: truncateLabel(display(item.label)), position }));
    },
    onStart(item, wasQueued) {
      refreshFooter(statusContext, 'Starting');
      const line = taskNotice(wasQueued ? 'dequeued' : 'started', {
        id: item.id,
        label: truncateLabel(display(item.label)),
      });
      log(wasQueued ? '\n' + line : line);
    },
    async run(item, signal) {
      await settleBackgroundCompact(signal);
      const replied = await turn(item.parts, signal, {
        taskId: item.id,
        label: item.label,
        inputSource: item.inputSource || 'interactive',
      });
      if (replied) log('');
    },
    onCancel(error, item) {
      const reason = error?.message && error.message !== 'Cancelled.' ? display(error.message) : '';
      log('  ' + ui.muted(`Background task #${item.id} cancelled` + (reason ? ' · ' + reason : '.')));
    },
    onError(error, item) {
      if (!rlClosed) log(ui.error(`Error (task #${item.id})`) + '  ' + display(redact(error.message)));
    },
  }) : null;

  function onInterrupt() {
    if (voiceCancel) {
      lastIdleInterrupt = 0;
      voiceCancel();
      return;
    }
    if (approvalActive) {
      lastIdleInterrupt = 0;
      turnQueue.cancelActive({ clearQueue: true });
      return;
    }
    if (!promptController) return;
    if (rl.line.length > 0) {
      lastIdleInterrupt = 0;
      promptController.abort('clear');
      return;
    }
    if (turnQueue.snapshot().busy) {
      lastIdleInterrupt = 0;
      const { clearedQueued } = turnQueue.cancelActive({ clearQueue: true });
      if (clearedQueued) {
        log('  ' + ui.muted(`Cleared ${clearedQueued} queued ${clearedQueued === 1 ? 'instruction' : 'instructions'}.`));
      }
      return;
    }
    const now = Date.now();
    if (now - lastIdleInterrupt < 2000) {
      promptController.abort('exit');
      return;
    }
    lastIdleInterrupt = now;
    promptController.abort('hint');
  }

  if (chat) {
    process.on('SIGINT', onInterrupt);
    rl.on('SIGINT', onInterrupt);
  }

  try {
    if (positionals.length || !rl) {
      const positional = positionals.join(' ').trim();
      const piped = process.stdin.isTTY ? '' : (await readStreamText(process.stdin)).trim();
      const prompt = [positional, piped].filter(Boolean).join('\n\n');
      if (!prompt) throw Error(helpText(process.stderr));
      const inputSource = positional && piped ? 'cli+stdin' : piped ? 'stdin' : 'cli';
      await turn([{ text: prompt }], undefined, { inputSource, label: truncateLabel(prompt, 120) });
      return;
    }
    log(welcome(model, display(workspace), autoApprove, effort, audit.enabled ? display(audit.filePath) : ''));
    if (process.stderr.isTTY && footer?.pinned) log('');
    while (!rlClosed) {
      if (pendingPreempt) {
        const preempt = pendingPreempt;
        preempt.handoff.resolve();
        await preempt.release.promise;
        continue;
      }
      if (!turnQueue.snapshot().busy) refreshFooter(context, idlePhase());
      else footer?.update(statusContext, formatPhase(currentPhase), { effort });
      if (process.stderr.isTTY && !footer?.pinned) {
        const phase = formatPhase(turnQueue.snapshot().busy ? currentPhase : idlePhase());
        log('\n' + ui.muted(statusLine(context, { model, effort, phase, width: process.stderr.columns || 80 })));
      }
      promptController = new AbortController();
      const draftToRestore = savedDraft;
      savedDraft = null;
      let rawLine;
      try {
        const questionPromise = ask(ui.strong('you ›') + ' ', promptController.signal);
        live.setPromptVisible(true);
        if (draftToRestore && draftToRestore.line) {
          rl.line = draftToRestore.line;
          rl.cursor = Math.min(draftToRestore.cursor, draftToRestore.line.length);
          rl.prompt(true);
        }
        rawLine = await questionPromise;
        live.setPromptVisible(false);
      } catch (error) {
        const reason = promptController.signal.aborted ? promptController.signal.reason : null;
        promptController = null;
        live.setPromptVisible(false);
        if (reason === 'preempt') {
          const preempt = pendingPreempt;
          if (preempt) {
            preempt.handoff.resolve();
            await preempt.release.promise;
          }
          continue;
        }
        if (reason === 'clear') {
          rl.line = '';
          rl.cursor = 0;
          rl.clearPaste?.();
          log(ui.muted('^C'));
          continue;
        }
        if (reason === 'hint') {
          log('\n  ' + ui.muted('Press Ctrl-C again or type /exit to quit.'));
          continue;
        }
        if (reason === 'exit') {
          exitReason = 'sigint';
          log('');
          break;
        }
        if (rlClosed || error?.code === 'ERR_USE_AFTER_CLOSE') {
          exitReason = 'eof';
          log('');
          break;
        }
        throw error;
      }
      promptController = null;
      lastIdleInterrupt = 0;
      const line = rawLine.trim();
      if (!line) continue;
      if (line === '/exit') {
        exitReason = 'exit_command';
        turnQueue.cancelActive({ clearQueue: true });
        break;
      }
      if (line === '/help') { log(helpText(process.stderr)); continue; }
      if (line === '/cancel') {
        const { cancelledActive, clearedQueued } = turnQueue.cancelActive({ clearQueue: true });
        if (!cancelledActive && !clearedQueued) {
          log('  ' + ui.muted('Nothing is running.'));
        } else if (clearedQueued) {
          log('  ' + ui.muted(`Cleared ${clearedQueued} queued ${clearedQueued === 1 ? 'instruction' : 'instructions'}.`));
        }
        continue;
      }
      const queueCmd = line.match(/^\/queue(?:\s+(\S+))?$/i);
      if (queueCmd) {
        const arg = queueCmd[1]?.toLowerCase();
        if (arg === 'clear') {
          const cleared = turnQueue.clearPending();
          log(cleared
            ? ui.success('✓') + ` Cleared ${cleared} queued ${cleared === 1 ? 'instruction' : 'instructions'}.`
            : '  ' + ui.muted('No queued instructions.'));
          continue;
        }
        if (arg) {
          log(ui.error('Error') + '  Use /queue or /queue clear.');
          continue;
        }
        const state = turnQueue.snapshot();
        if (!state.busy && !state.pendingCount) {
          log('  ' + ui.muted('Idle · no running or queued instructions.'));
        } else {
          if (state.active) log('  ' + ui.accent(`Task #${state.active.id}`) + '  ' + ui.muted('running · ') + truncateLabel(display(state.active.label)));
          for (const [i, item] of state.pending.entries()) {
            log('  ' + ui.muted(`Task #${item.id}  queued (#${i + 1}) · `) + truncateLabel(display(item.label)));
          }
        }
        continue;
      }
      const expandCmd = line.match(/^\/expand(?:\s+(\S+))?$/i);
      if (expandCmd) {
        const arg = expandCmd[1]?.toLowerCase();
        if (!collapsedStore.length) {
          log('  ' + ui.muted('No collapsed commands yet.'));
          continue;
        }
        if (arg === 'list') {
          const maxLength = Math.min(96, Math.max(40, (process.stderr.columns || 80) - 4));
          for (const entry of collapsedStore) {
            log(formatShellCommand(entry.content, { maxLength, expandId: entry.id }).text);
          }
          continue;
        }
        let entry = null;
        if (!arg) {
          entry = collapsedStore.at(-1);
        } else if (/^#?\d+$/.test(arg)) {
          const targetId = Number(arg.replace(/^#/, ''));
          entry = collapsedStore.find(item => item.id === targetId) || null;
        } else {
          log(ui.error('Error') + '  Use /expand, /expand <id>, or /expand list.');
          continue;
        }
        if (!entry) {
          log(ui.error('Error') + `  Collapsed item ${arg} not found.`);
          continue;
        }
        log('  ' + ui.accent(`▾ Expanded #${entry.id}`) + '  ' + ui.muted(entry.title));
        log(display(entry.content.replace(/\r?\n$/, '')));
        continue;
      }
      const auditCmd = line.match(/^\/audit(?:\s+([\s\S]+))?$/i);
      if (auditCmd) {
        const rest = (auditCmd[1] || '').trim();
        const [subRaw, ...argsList] = rest ? rest.split(/\s+/) : [];
        const sub = (subRaw || '').toLowerCase();
        if (!sub || sub === 'status') {
          const s = audit.stats();
          if (!s.enabled) {
            log('  ' + ui.muted('Audit logging is disabled for this session (started with --no-audit or NEON_AUDIT=0).'));
          } else {
            const stateLabel = s.paused ? ui.attention('paused') : ui.success('active');
            log('  ' + ui.accent('Audit') + '  ' + stateLabel + '  ' + ui.muted(display(s.filePath)));
            log('  ' + ui.muted(`session ${s.sessionId.slice(0, 8)} · ${s.events} events · ${s.turns} turns · ${s.toolCalls} tools · ${s.shellCommands} shell (${s.shellSucceeded} ok, ${s.shellFailed} failed) · ${s.annotations} tags`));
          }
          continue;
        }
        if (!audit.enabled) {
          log(ui.error('Error') + '  Audit logging is disabled for this session.');
          continue;
        }
        if (sub === 'off' || sub === 'pause') {
          log(audit.pause()
            ? ui.success('✓') + ' Audit logging paused (use /audit on to resume).'
            : '  ' + ui.muted('Audit logging is already paused.'));
          continue;
        }
        if (sub === 'on' || sub === 'resume') {
          log(audit.resume()
            ? ui.success('✓') + ' Audit logging resumed.'
            : '  ' + ui.muted('Audit logging is already active.'));
          continue;
        }
        if (sub === 'tag' || sub === 'note') {
          const label = sub === 'note' ? 'note' : (argsList[0] || '').trim();
          const note = sub === 'note' ? argsList.join(' ').trim() : argsList.slice(1).join(' ').trim();
          if (!label || (sub === 'note' && !note)) {
            log(ui.error('Error') + '  Use /audit tag <label> [note] or /audit note <text>.');
            continue;
          }
          const targetTurnId = audit.stats().lastTurnId;
          audit.record('turn.annotation', { turnId: targetTurnId, label, note: note || null }, targetTurnId !== null ? { turnId: targetTurnId } : {});
          log(ui.success('✓') + ` Tagged ${targetTurnId !== null ? 'turn #' + targetTurnId : 'session'} as "${display(label)}"${note ? ' · ' + display(note) : ''}.`);
          continue;
        }
        if (sub === 'export') {
          let format = 'trajectories';
          let outPath = null;
          if (argsList[0] === 'trajectories' || argsList[0] === 'shell') {
            format = argsList[0];
            outPath = argsList.slice(1).join(' ').trim() || null;
          } else if (argsList.length) {
            outPath = argsList.join(' ').trim();
          }
          const targetOut = outPath || defaultExportPath(audit.filePath, format);
          try {
            await audit.flush();
            const exported = await exportAuditFile(audit.filePath, { format, outputPath: targetOut });
            log(ui.success('✓') + ` Exported ${exported.count} ${exported.format} ${exported.count === 1 ? 'record' : 'records'} to ${display(exported.outputPath)}`);
          } catch (error) {
            log(ui.error('Error') + '  ' + display(redact(error.message)));
          }
          continue;
        }
        log(ui.error('Error') + '  Use /audit [status|on|off|tag <label> [note]|export [trajectories|shell] [path]].');
        continue;
      }
      if (line === '/reset') {
        turnQueue.cancelActive({ clearQueue: true });
        await turnQueue.waitForIdle();
        bgCompactor.cancel();
        audit.record('session.reset', { previousTokens: context.tokens, hadSummary: context.hasSummary });
        compressionNotice = null;
        collapsedStore.length = 0;
        context = emptyContext();
        refreshFooter(context, idlePhase());
        log(ui.success('✓') + ' Conversation cleared.');
        continue;
      }
      const effortCmd = line.match(/^\/effort(?:\s+(\S+))?$/i);
      if (effortCmd) {
        const arg = effortCmd[1]?.toLowerCase();
        if (!arg) {
          log('Effort level: ' + ui.strong(effort) + ' ' + ui.muted('(' + effortLevels.join(', ') + ')'));
          continue;
        }
        if (!effortLevels.includes(arg)) {
          log(ui.error('Error') + '  Use /effort [' + effortLevels.join('|') + ']' + '.');
          continue;
        }
        const previous = effort;
        effort = arg;
        if (previous !== effort) audit.record('session.setting', { key: 'effort', previous, value: effort });
        footer?.update(statusContext, formatPhase(turnQueue.snapshot().busy ? currentPhase : idlePhase()), { effort });
        log(ui.success('✓') + ' Effort level set to ' + effort + '.');
        continue;
      }
      const autoCmd = line.match(/^\/auto(?:\s+(\S+))?$/i);
      if (autoCmd) {
        const arg = autoCmd[1]?.toLowerCase();
        if (arg && arg !== 'on' && arg !== 'off') {
          log(ui.error('Error') + '  Use /auto, /auto on, or /auto off.');
          continue;
        }
        const previous = autoApprove;
        autoApprove = arg ? arg === 'on' : !autoApprove;
        if (previous !== autoApprove) audit.record('session.setting', { key: 'autoApprove', previous, value: autoApprove });
        if (!turnQueue.snapshot().busy) refreshFooter(context, idlePhase());
        log(ui.success('✓') + (autoApprove
          ? ' Auto-approve enabled. Shell commands will run without prompting.'
          : ' Auto-approve disabled. Shell commands will ask before running.'));
        continue;
      }
      const voice = line.match(/^\/voice(?:\s+(\S+))?$/);
      if (voice) {
        const voiceController = new AbortController();
        const done = Promise.withResolvers();
        voiceDone = done.promise;
        voiceCancel = () => voiceController.abort(new CancelledError('Recording cancelled.'));
        try {
          if (!turnQueue.snapshot().busy) refreshFooter(context, 'Recording');
          const parts = await microphone(Number(voice[1] ?? 10), { rl, signal: voiceController.signal, emit: log });
          turnQueue.enqueue({ label: 'Voice message', parts, inputSource: 'voice' });
        } catch (error) {
          if (isCancelled(error, voiceController.signal)) {
            log('  ' + ui.muted(error.message || 'Recording cancelled.'));
          } else {
            log(ui.error('Error') + '  ' + display(redact(error.message)));
          }
        } finally {
          voiceCancel = null;
          voiceDone = null;
          done.resolve();
        }
        continue;
      }
      turnQueue.enqueue({ label: line, parts: [{ text: line }], inputSource: 'interactive' });
    }
  } catch (error) {
    exitReason = 'error';
    throw Error(redact(error.message));
  } finally {
    if (chat) {
      process.off('SIGINT', onInterrupt);
      rl?.off('SIGINT', onInterrupt);
    }
    if (turnQueue) {
      turnQueue.cancelActive({ clearQueue: true });
      await turnQueue.waitForIdle();
    }
    bgCompactor.cancel();
    await audit.close({ exitReason });
    live.close();
    rl?.close();
    footer?.close();
  }
}

main().catch(error => { console.error(ui.error('Error') + '  ' + display(error.message)); process.exitCode = 1; });
