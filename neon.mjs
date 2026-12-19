#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { realpath, stat } from 'node:fs/promises';
import { delimiter, dirname } from 'node:path';
import { performance } from 'node:perf_hooks';
import { text as readStreamText } from 'node:stream/consumers';
import { parseArgs } from 'node:util';
import {
  buildWorkspaceSystemInstruction,
  CancelledError,
  createAgentSession,
  createRedactor,
  declarations,
  defaultRequestTimeoutMs,
  defaultStreamIdleTimeoutMs,
  defaultSystemInstruction,
  display,
  effortLevels,
  formatOfflineDuration,
  formatUsageDetail,
  getConfigValue,
  isCancelled,
  loadWorkspaceContext,
  parseEffort,
  parseOfflineWaitMs,
  parseTimeoutMs,
  parseUsagePricing,
  readLocalEnv,
  resolveBackendConfig,
  sanitizeContentsForAudit,
  truncateLabel,
} from './agent.mjs';
import { auditSanitizationVersion, captureEnvironment, captureWorkspaceBaseline, createAuditLogger, defaultAuditDir, defaultExportPath, exportAuditFile, formatRelativeTime, listAuditSessions, loadAuditSessionContext, resolveAuditTarget, sanitizeValue } from './audit.mjs';
import { createTurnQueue } from './queue.mjs';
import { createSessionReviewer, resolveReviewerConfig } from './reviewer.mjs';
import { autoPlanModes, buildPlanDraftPrompt, buildPlanEditPrompt, clearPlanFile, createPlanRunner, defaultPlanRelPath, normalizeAutoPlanMode, parsePlanCommand, parsePlanMaxRetries, planBar, readPlanFile } from './plan.mjs';
import { collectUsageStats, parseStatsArgs, renderMiniUsageChart, renderUsageChart } from './stats.mjs';
import { createTelegramApi, createTelegramRelay, createTelegramRuntime, parseAllowedUsers, parseTelegramCommand, runTelegramPolling } from './telegram.mjs';
import { activity, appendPromptHistory, completeSlashCommand, createActivityPanel, createBackgroundExitCoalescer, createChatInput, createLiveTerminal, createMarkdownTerminalRenderer, createStatusBar, defaultHistoryPath, formatBackgroundIdRange, formatBackgroundJobLine, formatDiffPreview, formatElapsedClock, formatReplyHeader, formatResumedPreview, formatReviewCard, formatShellCommand, formatSlashSuggestionsLine, formatTrainingSparklineLine, formatTurnDivider, helpText, loadPromptHistory, notifyTerminal, openBackgroundWatchView, renderTerminalBufferLines, startProgress, statusLine, summarizeBackgroundCommand, taskNotice, terminal, ui, welcome } from './terminal.mjs';
import { applyUpdate, checkForUpdate, detectInstallMode, formatDownloadProgressBar, formatUpdateCheckTerminal, readLocalVersion } from './update.mjs';
import { normalizeExtraDirs } from './tools.mjs';

const rawArgv = process.argv.slice(2);
const normalizedArgv = [];
for (let i = 0; i < rawArgv.length; i++) {
  const tok = rawArgv[i];
  if (tok === '--resume') {
    const next = rawArgv[i + 1];
    if (!next || next.startsWith('-')) {
      normalizedArgv.push('--resume=latest');
      continue;
    }
  }
  normalizedArgv.push(tok);
}

const { values, positionals } = parseArgs({
  args: normalizedArgv,
  options: {
    workspace: { type: 'string', short: 'C' },
    'add-dir': { type: 'string', multiple: true },
    provider: { type: 'string' },
    model: { type: 'string', short: 'm' },
    'compact-model': { type: 'string' },
    'base-url': { type: 'string' },
    'api-key': { type: 'string' },
    'context-limit': { type: 'string' },
    effort: { type: 'string' },
    yes: { type: 'boolean', short: 'y' },
    confirm: { type: 'boolean' },
    audit: { type: 'string' },
    'no-audit': { type: 'boolean' },
    resume: { type: 'string' },
    'export-audit': { type: 'string' },
    'export-out': { type: 'string' },
    'export-format': { type: 'string' },
    'only-completed': { type: 'boolean' },
    'min-turns': { type: 'string' },
    label: { type: 'string' },
    verdict: { type: 'string' },
    'verified-only': { type: 'boolean' },
    'gold-only': { type: 'boolean' },
    'context-mode': { type: 'string' },
    'min-version': { type: 'string' },
    telegram: { type: 'boolean' },
    'telegram-token': { type: 'string' },
    'telegram-user': { type: 'string', multiple: true },
    'feedback-buttons': { type: 'boolean' },
    'no-feedback-buttons': { type: 'boolean' },
    reviewer: { type: 'string' },
    'reviewer-model': { type: 'string' },
    'review-mode': { type: 'string' },
    'review-auto-apply': { type: 'boolean' },
    'no-review-auto-apply': { type: 'boolean' },
    'review-auto-apply-level': { type: 'string' },
    'review-max-rounds': { type: 'string' },
    'codex-bin': { type: 'string' },
    update: { type: 'boolean' },
    version: { type: 'boolean', short: 'v' },
    help: { type: 'boolean', short: 'h' },
  },
  allowPositionals: true,
});
if (values.help) { console.log(helpText(process.stdout)); process.exit(0); }
if (values.version) { console.log(`neon-relay v${readLocalVersion()}`); process.exit(0); }

function compactPhaseLabel(label) {
  if (label.startsWith('Waiting for ')) return 'Waiting';
  const toolRound = label.match(/^Awaiting reply to tool results · round (\d+)/);
  if (toolRound) return 'Round ' + toolRound[1];
  const recvRound = label.match(/^Receiving .* response · round (\d+)/);
  if (recvRound) return Number(recvRound[1]) > 1 ? 'Receiving · r' + recvRound[1] : 'Receiving';
  if (label.startsWith('Running approved command')) return 'Running shell';
  if (label.startsWith('Checking context')) return 'Checking context';
  if (label.startsWith('Summarizing earlier') || label.startsWith('Finishing context')) return 'Compressing';
  return truncateLabel(label, 28);
}

async function microphone(seconds, { rl, signal, emit = console.error } = {}) {
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 60) throw Error('Use /voice with 1 to 60 seconds.');
  const interactive = process.stdin.isTTY && process.stderr.isTTY;
  activity('Record voice', seconds + 's max · default microphone' + (interactive ? ' · Enter to send · Esc/Ctrl-C to cancel' : ''), '', emit);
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
  if (values.update) {
    const outStyle = terminal(process.stdout);
    const info = await checkForUpdate();
    console.log(formatUpdateCheckTerminal(info, outStyle, { showHint: false }));
    if (info.status === 'update_available') {
      const ttyOut = Boolean(process.stdout.isTTY && process.env.TERM !== 'dumb');
      let wroteProgress = false;
      let printedNonTtyStart = false;
      try {
        const applied = await applyUpdate(info, {
          onProgress(prog) {
            const line = formatDownloadProgressBar({ ...prog, style: outStyle, width: process.stdout.columns || 80 });
            if (ttyOut) {
              process.stdout.write(`\r\x1b[2K${line}`);
              wroteProgress = true;
            } else if (!printedNonTtyStart && prog.stage === 'downloading') {
              printedNonTtyStart = true;
              console.log(line);
            }
          },
        });
        if (wroteProgress) process.stdout.write('\r\x1b[2K');
        console.log(applied.applied
          ? `${outStyle.success('✓')} Updated to v${applied.version}. ${applied.detail}`
          : applied.detail);
      } catch (err) {
        if (wroteProgress) process.stdout.write('\n');
        throw err;
      }
    }
    return;
  }

  if (values['export-audit']) {
    const result = await exportAuditFile(values['export-audit'], {
      format: values['export-format'] ?? 'trajectories',
      outputPath: values['export-out'] || null,
      onlyCompleted: Boolean(values['only-completed']),
      minTurns: values['min-turns'] ? Number(values['min-turns']) : 0,
      label: values.label || '',
      verdict: values.verdict || '',
      verifiedOnly: Boolean(values['verified-only']),
      goldOnly: Boolean(values['gold-only']),
      contextMode: values['context-mode'] ?? 'full',
      minVersion: values['min-version'] || '',
    });
    if (result.outputPath) {
      const s = result.summary || {};
      const extras = [];
      if (s.filteredOut) extras.push(`${s.filteredOut} filtered out`);
      if (s.goldCount !== undefined) extras.push(`${s.goldCount} gold · ${s.verifiedCount} verified · ${s.lgtmCount} LGTM`);
      const extraText = extras.length ? ` (${extras.join(' · ')})` : '';
      console.error(ui.success('✓') + ` Exported ${result.count} ${result.format} ${result.count === 1 ? 'record' : 'records'} from ${result.inputFiles.length} ${result.inputFiles.length === 1 ? 'file' : 'files'} to ${display(result.outputPath)}${extraText}`);
    } else {
      process.stdout.write(result.jsonl);
    }
    if (result.tornLines || result.skippedFiles?.length) {
      const warnings = [];
      if (result.tornLines) warnings.push(`${result.tornLines} torn JSONL ${result.tornLines === 1 ? 'line' : 'lines'} skipped`);
      if (result.skippedFiles?.length) warnings.push(`${result.skippedFiles.length} unreadable ${result.skippedFiles.length === 1 ? 'file' : 'files'} skipped`);
      console.error(ui.attention('Warning') + `  Partial audit export: ${warnings.join('; ')}.`);
    }
    return;
  }

  const localEnv = await readLocalEnv(import.meta.url);
  const [workspace, backend] = await Promise.all([
    realpath(values.workspace || '.').then(async dir => {
      if (!(await stat(dir)).isDirectory()) throw Error('Workspace must be a directory.');
      return dir;
    }),
    resolveBackendConfig({
      providerFlag: values.provider,
      modelFlag: values.model,
      baseUrlFlag: values['base-url'],
      apiKeyFlag: values['api-key'],
      contextLimitFlag: values['context-limit'],
      env: process.env,
      localEnv,
    }),
  ]);
  const { provider, model: activeModel, baseUrl, apiKey: key, contextLimit } = backend;
  const providerLabel = provider === 'openrouter'
    ? 'OpenRouter'
    : provider === 'vllm'
      ? 'vLLM'
      : provider === 'openai'
        ? 'OpenAI'
        : 'Gemini';
  const backendInfo = provider !== 'gemini'
    ? `${provider}${baseUrl ? ` (${baseUrl})` : ''} · ctx ${Math.round(contextLimit / 1000)}k`
    : (baseUrl ? baseUrl : '');
  const envEffort = getConfigValue(['NEON_EFFORT'], process.env, localEnv);
  const initialEffort = values.effort !== undefined
    ? parseEffort(values.effort)
    : envEffort
      ? parseEffort(envEffort)
      : 'default';
  const envAuto = getConfigValue(['NEON_AUTO_APPROVE'], process.env, localEnv);
  const initialAutoApprove = values.confirm
    ? false
    : values.yes
      ? true
      : !envAuto
        ? true
        : !/^(?:0|false|no)$/i.test(envAuto);
  const compactModel = values['compact-model']?.trim() || getConfigValue(['NEON_COMPACT_MODEL'], process.env, localEnv) || null;
  const pricing = parseUsagePricing(process.env, localEnv);
  const reviewerConfig = resolveReviewerConfig({
    reviewerFlag: values.reviewer,
    reviewerModelFlag: values['reviewer-model'],
    reviewModeFlag: values['review-mode'],
    autoApplyFlag: values['no-review-auto-apply'] ? false : values['review-auto-apply'] ? true : undefined,
    autoApplyLevelFlag: values['review-auto-apply-level'],
    maxAutoRoundsFlag: values['review-max-rounds'],
    codexBinFlag: values['codex-bin'],
    env: process.env,
    localEnv,
  });
  function formatReviewerSummary(cfg) {
    if (!cfg?.enabled) return '';
    const modeDesc = cfg.mode === 'changes' ? 'auto on file changes' : cfg.mode === 'always' ? 'auto every turn' : 'manual /review';
    const autoDesc = cfg.autoApply ? `auto-apply ${cfg.autoApplyLevel || 'issues'} ≤${cfg.maxAutoRounds}` : 'manual apply';
    return `${cfg.backend} (${modeDesc} · ${autoDesc})${cfg.model ? ` · ${cfg.model}` : ''}`;
  }
  const reviewerBanner = formatReviewerSummary(reviewerConfig);

  const mergedAuditEnv = { ...localEnv, ...process.env };
  const startupAuditTarget = resolveAuditTarget({
    auditFlag: values.audit,
    noAudit: Boolean(values['no-audit']),
    env: mergedAuditEnv,
  });
  const startupAuditDirs = [...new Set([
    startupAuditTarget.filePath ? dirname(startupAuditTarget.filePath) : null,
    defaultAuditDir(mergedAuditEnv),
  ].filter(Boolean))];

  let resumedSession = null;
  if (values.resume) {
    resumedSession = await loadAuditSessionContext(values.resume, {
      defaultDir: defaultAuditDir(mergedAuditEnv),
      auditDirs: startupAuditDirs,
      workspace,
    });
  }

  const envAddDirsRaw = getConfigValue(['NEON_ADD_DIRS'], process.env, localEnv) || '';
  const envAddDirs = envAddDirsRaw
    ? envAddDirsRaw.split(delimiter).map(s => s.trim()).filter(Boolean)
    : [];
  const extraDirs = await normalizeExtraDirs([...envAddDirs, ...(values['add-dir'] || [])], workspace);

  const workspaceContext = await loadWorkspaceContext(workspace, { extraDirs });
  const systemInstruction = buildWorkspaceSystemInstruction(defaultSystemInstruction, workspaceContext);
  const instructionsBanner = workspaceContext.instructionFiles.length
    ? workspaceContext.instructionFiles.map(f => `${f.path} (${(f.bytes / 1024).toFixed(1)} KB${f.truncated ? ', truncated' : ''})`).join(', ')
    : '';

  const telegramEnabled = Boolean(values.telegram);
  const interactiveChat = !positionals.length && process.stdin.isTTY;

  // Headless Telegram mode (e.g., systemd / nohup / non-TTY): run relay without local terminal prompt.
  if (telegramEnabled && !interactiveChat) {
    const telegramToken = values['telegram-token']?.trim() || getConfigValue(['TELEGRAM_BOT_TOKEN'], process.env, localEnv);
    const redact = createRedactor([key, telegramToken]);
    const allowedUsers = parseAllowedUsers([
      ...(values['telegram-user'] || []),
      getConfigValue(['TELEGRAM_ALLOWED_USERS', 'TELEGRAM_ALLOWED_USER_ID'], process.env, localEnv),
    ]);
    const auditTarget = startupAuditTarget;
    const audit = createAuditLogger({
      filePath: auditTarget.filePath,
      enabled: auditTarget.enabled,
      sessionId: auditTarget.sessionId,
      redact,
      onError(error) {
        console.error(ui.attention('Audit warning') + '  ' + display(redact(error.message)));
      },
    });
    const [environment, baseline] = audit.enabled
      ? await Promise.all([captureEnvironment(workspace), captureWorkspaceBaseline(workspace).catch(() => null)])
      : [null, null];
    audit.record('session.start', {
      appVersion: readLocalVersion(),
      sanitizationVersion: auditSanitizationVersion,
      provider,
      baseUrl,
      model: activeModel,
      contextLimit,
      effort: initialEffort,
      autoApprove: initialAutoApprove,
      interactive: false,
      interface: 'telegram',
      ...(resumedSession ? {
        resumedFrom: {
          sessionId: resumedSession.sessionId,
          filePath: resumedSession.filePath,
          turnsRestored: resumedSession.turnsRestored,
          hadSummary: resumedSession.hadSummary,
          ...(resumedSession.pausedContentOmitted ? { pausedContentOmitted: true } : {}),
          ...(resumedSession.plan?.length ? { plan: resumedSession.plan } : {}),
          ...(resumedSession.reviewerThreadId ? { reviewerThreadId: resumedSession.reviewerThreadId } : {}),
          ...(resumedSession.lastPrompt ? { lastPrompt: resumedSession.lastPrompt } : {}),
          ...(resumedSession.lastReply ? { lastReply: String(resumedSession.lastReply).slice(0, 600) } : {}),
          ...(resumedSession.recentTurns?.length ? { recentTurns: resumedSession.recentTurns.slice(-3) } : {}),
          ...(resumedSession.summaryPreview ? { summaryPreview: String(resumedSession.summaryPreview).slice(0, 1200) } : {}),
        },
        restoredContents: sanitizeContentsForAudit(resumedSession.context?.contents ?? [], redact).messages,
      } : {}),
      environment,
      systemInstruction,
      tools: declarations,
    });
    if (baseline) audit.record('workspace.baseline', baseline);

    let relay = null;
    let reviewer = null;
    const session = createAgentSession({
      workspace,
      extraDirs,
      systemInstruction,
      key,
      secrets: [key, telegramToken],
      provider,
      baseUrl,
      modelName: activeModel,
      compactModel,
      contextLimit,
      redact,
      audit,
      initialEffort,
      initialAutoApprove,
      initialAutoPlan: normalizeAutoPlanMode(getConfigValue(['NEON_AUTO_PLAN'], process.env, localEnv), 'on'),
      isPlanRunning: () => Boolean(relay?.planRunner?.running),
      initialContext: resumedSession?.context ?? null,
      initialPlan: resumedSession?.plan ?? [],
      postEditCheck: !/^(?:0|false|no|off)$/i.test(getConfigValue(['NEON_POST_EDIT_CHECK'], process.env, localEnv) || '1'),
      postEditCheckCommand: (() => {
        const v = getConfigValue(['NEON_POST_EDIT_CHECK'], process.env, localEnv) || '';
        return /^(?:0|1|true|false|yes|no|on|off)$/i.test(v) ? '' : v;
      })(),
      enableBackgroundCompaction: true,
      shouldTrackFileChanges: () => Boolean(reviewer?.enabled),
      offlineWaitMs: parseOfflineWaitMs(getConfigValue(['NEON_OFFLINE_WAIT_SECONDS'], process.env, localEnv)),
      requestTimeoutMs: parseTimeoutMs(getConfigValue(['NEON_REQUEST_TIMEOUT_SECONDS'], process.env, localEnv), defaultRequestTimeoutMs),
      streamIdleTimeoutMs: parseTimeoutMs(getConfigValue(['NEON_STREAM_IDLE_TIMEOUT_SECONDS'], process.env, localEnv), defaultStreamIdleTimeoutMs),
      ...(getConfigValue(['NEON_STREAM_PROGRESS_TIMEOUT_SECONDS'], process.env, localEnv)
        ? { streamProgressTimeoutMs: parseTimeoutMs(getConfigValue(['NEON_STREAM_PROGRESS_TIMEOUT_SECONDS'], process.env, localEnv), defaultStreamIdleTimeoutMs * 2) }
        : {}),
      pricing,
      onBackgroundExit(info) {
        relay?.notifyBackgroundExit?.(info);
      },
    });
    const api = createTelegramApi(telegramToken, { redact });
    const envFeedback = getConfigValue(['TELEGRAM_FEEDBACK_BUTTONS'], process.env, localEnv);
    const initialFeedbackButtons = values['no-feedback-buttons']
      ? false
      : values['feedback-buttons']
        ? true
        : !envFeedback
          ? false
          : /^(?:1|true|yes|on)$/i.test(envFeedback);
    reviewer = createSessionReviewer({
      workspace,
      primaryModel: activeModel,
      ...reviewerConfig,
      audit,
      redact,
      async runApiReviewImpl({ prompt, model: revModel, signal }) {
        const res = await session.runAuxiliaryPrompt({
          prompt,
          modelOverride: revModel,
          signal,
        });
        return { text: res.text, usage: res.usage };
      },
      onReviewStart({ backend: revBackend, turnIds, trigger }) {
        const tag = turnIds.length ? `turn #${turnIds.at(-1)}` : 'session';
        console.error(`[reviewer] ${revBackend === 'api' ? 'API' : 'Codex'} examining ${tag} (${trigger})…`);
      },
      async onReviewComplete(review) {
        const autoTag = review.autoApplied ? ` · auto-handoff ${review.autoRound}/${review.maxAutoRounds}` : '';
        console.error(`[reviewer] ${review.backend === 'api' ? 'API' : 'Codex'} verdict: ${review.verdict.toUpperCase()} (${(review.durationMs / 1000).toFixed(1)}s)${autoTag}`);
        if (review.chatId) {
          await relay?.sendReviewResult(review.chatId, review).catch(err => {
            console.error(`[reviewer] Telegram send error: ${display(redact(err.message))}`);
          });
        }
      },
      canAutoApply(review) {
        return Boolean(review.chatId && relay?.isIdle());
      },
      onAutoApply(review, prompt) {
        return Boolean(relay?.enqueueAutoApply({
          chatId: review.chatId,
          label: `Address ${review.backend === 'api' ? 'API' : 'Codex'} review (round ${review.autoRound}/${review.maxAutoRounds})`,
          prompt,
        }));
      },
      onReviewError(error, { cancelled }) {
        if (!cancelled) console.error(`[reviewer] Error: ${display(redact(error.message))}`);
      },
    });
    if (resumedSession?.reviewerThreadId) {
      reviewer.setThreadId(resumedSession.reviewerThreadId);
    }
    relay = createTelegramRelay({
      api,
      session,
      audit,
      reviewer,
      allowedUsers,
      redact,
      initialFeedbackButtons,
      auditDirs: [...new Set([audit.filePath ? dirname(audit.filePath) : null, defaultAuditDir({ ...localEnv, ...process.env })].filter(Boolean))],
      pricing,
      planMaxRetries: parsePlanMaxRetries(getConfigValue(['NEON_PLAN_MAX_RETRIES'], process.env, localEnv)),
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
      if (backendInfo) console.error(`  backend · ${display(activeModel)} · ${display(backendInfo)}`);
      if (reviewerBanner) console.error(`  reviewer · ${display(reviewerBanner)}`);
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
      session.detachBackgroundJobs?.();
      reviewer.cancel();
      await reviewer.waitForIdle();
      const finalEnv = audit.enabled ? await captureEnvironment(workspace).catch(() => null) : null;
      await audit.close({
        exitReason,
        usage: session.getUsage(),
        ...(finalEnv?.git ? { finalGit: finalEnv.git } : {}),
      });
    }
    return;
  }

  async function resolveTelegramRuntimeConfig({ reloadEnv = false } = {}) {
    const envMap = reloadEnv ? await readLocalEnv(import.meta.url).catch(() => localEnv) : localEnv;
    const token = values['telegram-token']?.trim() || getConfigValue(['TELEGRAM_BOT_TOKEN'], process.env, envMap);
    const allowed = parseAllowedUsers([
      ...(values['telegram-user'] || []),
      getConfigValue(['TELEGRAM_ALLOWED_USERS', 'TELEGRAM_ALLOWED_USER_ID'], process.env, envMap),
    ]);
    const envFeedback = getConfigValue(['TELEGRAM_FEEDBACK_BUTTONS'], process.env, envMap);
    const feedbackButtons = values['no-feedback-buttons']
      ? false
      : values['feedback-buttons']
        ? true
        : !envFeedback
          ? false
          : /^(?:1|true|yes|on)$/i.test(envFeedback);
    return { token, allowedUsers: allowed, feedbackButtons };
  }

  const initialTelegramConfig = await resolveTelegramRuntimeConfig({ reloadEnv: false });
  const redactSecrets = [key];
  if (initialTelegramConfig.token) {
    redactSecrets.push(initialTelegramConfig.token);
  }
  const redact = createRedactor(redactSecrets);

  let initialTelegramPreloaded = null;
  let telegramBanner = '';
  if (telegramEnabled) {
    const telegramApi = createTelegramApi(initialTelegramConfig.token, { redact });
    const telegramMe = await telegramApi.getMe();
    const telegramBotTag = telegramMe?.username ? `@${telegramMe.username}` : (telegramMe?.first_name || 'bot');
    telegramBanner = initialTelegramConfig.allowedUsers.size === 0
      ? `${telegramBotTag} (setup mode — message bot to get your user ID)`
      : `${telegramBotTag} (allowed: ${[...initialTelegramConfig.allowedUsers].join(', ')})`;
    initialTelegramPreloaded = {
      ...initialTelegramConfig,
      api: telegramApi,
      me: telegramMe,
    };
  }

  let rl = null;
  let rlClosed = false;
  let pendingPreempt = null;
  let turnQueue = null;
  let currentPhase = 'Ready';
  let statusContext = null;
  let statusUsage = null;
  let approvalActive = false;
  let voiceCancel = null;
  let voiceDone = null;
  let bgWatchClose = null;
  let bgWatchDone = null;
  let compactCancel = null;
  let resumeCancel = null;
  let singleShotCancel = null;
  let singleShotSignal = null;
  let pendingAutoFix = null;
  let lastIdleInterrupt = 0;

  function onEscape() {
    if (bgWatchClose) {
      lastIdleInterrupt = 0;
      bgWatchClose('escape');
      return;
    }
    if (voiceCancel) {
      lastIdleInterrupt = 0;
      voiceCancel();
      return;
    }
    if (compactCancel) {
      lastIdleInterrupt = 0;
      compactCancel();
      return;
    }
    if (resumeCancel) {
      lastIdleInterrupt = 0;
      resumeCancel();
      return;
    }
    if (singleShotCancel) {
      lastIdleInterrupt = 0;
      singleShotCancel();
      return;
    }
    if (approvalActive || turnQueue?.snapshot().busy) {
      lastIdleInterrupt = 0;
      session?.clearSteer?.();
      turnQueue.cancelActive({ clearQueue: false });
      reviewer?.cancel();
      return;
    }
    if (reviewer?.running) {
      lastIdleInterrupt = 0;
      reviewer.cancel();
    }
  }

  const auditTarget = startupAuditTarget;
  let log = line => console.error(line);
  const audit = createAuditLogger({
    filePath: auditTarget.filePath,
    enabled: auditTarget.enabled,
    sessionId: auditTarget.sessionId,
    redact,
    onError(error) {
      log(ui.attention('Audit warning') + '  ' + display(redact(error.message)));
    },
  });

  let footer = null;
  let session = null;
  let reviewer = null;
  let pinnedBgJobId = null;
  let pinnedBgMaxLines = 6;
  let pinnedBgUnsub = null;
  let pinnedBgTimer = null;
  let pinnedBgPending = false;

  function buildPinnedBgMeta() {
    if (!pinnedBgJobId || !session) return null;
    let info;
    try {
      info = session.getBackgroundJobOutput(pinnedBgJobId);
    } catch {
      pinnedBgJobId = null;
      if (pinnedBgUnsub) { pinnedBgUnsub(); pinnedBgUnsub = null; }
      return null;
    }
    const raw = info.output ? redact(info.output) : '';
    const preserveAnsi = Boolean(process.stderr.isTTY && process.env.TERM !== 'dumb' && !process.env.NO_COLOR);
    const lines = raw ? renderTerminalBufferLines(raw, { preserveAnsi }) : [];
    return {
      job: info,
      lines,
      maxLines: pinnedBgMaxLines,
    };
  }

  function flushPinnedBgFooter() {
    if (!session || !footer) return;
    footer.update(
      statusContext || session.getContext(),
      formatPhase(turnQueue?.snapshot().busy ? currentPhase : idlePhase()),
      {
        effort: session.getEffort(),
        usage: statusUsage || session.getUsage(),
        backgroundJobs: session.getBackgroundJobs?.() ?? [],
        pinnedBgOutput: buildPinnedBgMeta(),
        ...reviewerStatusMeta(),
      },
    );
  }

  function schedulePinnedBgRefresh() {
    if (!pinnedBgJobId || bgWatchClose) return;
    if (pinnedBgTimer) {
      pinnedBgPending = true;
      return;
    }
    flushPinnedBgFooter();
    pinnedBgTimer = setTimeout(() => {
      pinnedBgTimer = null;
      if (pinnedBgPending && pinnedBgJobId && !bgWatchClose) {
        pinnedBgPending = false;
        flushPinnedBgFooter();
      }
    }, 100);
    pinnedBgTimer.unref?.();
  }

  function setPinnedBgJob(jobRef, maxLines = pinnedBgMaxLines) {
    if (pinnedBgUnsub) { pinnedBgUnsub(); pinnedBgUnsub = null; }
    if (pinnedBgTimer) { clearTimeout(pinnedBgTimer); pinnedBgTimer = null; }
    pinnedBgPending = false;
    if (!jobRef) {
      pinnedBgJobId = null;
      flushPinnedBgFooter();
      return null;
    }
    const info = session.getBackgroundJobOutput(jobRef);
    pinnedBgJobId = info.id;
    pinnedBgMaxLines = Math.max(2, Math.min(12, Number(maxLines) || 6));
    pinnedBgUnsub = session.subscribeBackgroundOutput(info.id, () => schedulePinnedBgRefresh());
    flushPinnedBgFooter();
    return info;
  }

  function reviewerStatusMeta() {
    const enabled = reviewer ? reviewer.enabled : reviewerConfig.enabled;
    const running = Boolean(reviewer?.running);
    const backendName = reviewer ? reviewer.status().backend : reviewerConfig.backend;
    if (!enabled && !running) {
      return { reviewer: '', reviewerActive: false };
    }
    return {
      reviewer: running ? '◈ reviewing…' : `◈ ${backendName === 'api' ? 'api' : 'codex'}`,
      reviewerActive: running,
    };
  }

  let planRunner = null;
  function planStatusMeta() {
    if (!planRunner) return { plan: null };
    const snap = planRunner.snapshot();
    return {
      plan: snap.running ? snap : null,
    };
  }

  let telegramRuntime = null;
  function telegramStatusMeta() {
    const tgEnabled = telegramRuntime ? telegramRuntime.enabled : telegramEnabled;
    if (!tgEnabled) {
      return { telegram: '', telegramActive: false };
    }
    const activeItem = turnQueue?.snapshot?.().active;
    const active = Boolean(
      activeItem && (
        activeItem.chatId !== undefined ||
        String(activeItem.inputSource || '').startsWith('telegram')
      )
    );
    return {
      telegram: '➤ tg',
      telegramActive: active,
    };
  }

  function queuedStatusMeta() {
    const items = [];
    const steers = session?.getPendingSteers?.() ?? [];
    for (const note of steers) {
      items.push({
        kind: 'steer',
        label: display(note),
        source: 'local',
      });
    }
    const pending = turnQueue?.snapshot?.().pending ?? [];
    for (const item of pending) {
      const isTg = item.chatId !== undefined || String(item.inputSource || '').startsWith('telegram');
      items.push({
        kind: 'queue',
        id: item.id,
        label: display(item.label),
        source: isTg ? 'telegram' : (item.inputSource || 'local'),
      });
    }
    return { queuedItems: items };
  }

  let planRetryFooterTimer = null;
  function syncPlanRetryFooterTimer() {
    const snap = planRunner?.snapshot?.();
    const needsTimer = Boolean(snap?.running && snap?.retrying && footer);
    if (needsTimer && !planRetryFooterTimer) {
      planRetryFooterTimer = setInterval(() => {
        const cur = planRunner?.snapshot?.();
        if (!cur?.running || !cur?.retrying) {
          clearInterval(planRetryFooterTimer);
          planRetryFooterTimer = null;
          return;
        }
        if (!turnQueue?.snapshot?.().busy && !approvalActive) {
          refreshFooter(statusContext, idlePhase(), statusUsage);
        }
      }, 1000);
      planRetryFooterTimer.unref?.();
    } else if (!needsTimer && planRetryFooterTimer) {
      clearInterval(planRetryFooterTimer);
      planRetryFooterTimer = null;
    }
  }

  function idlePhase() {
    const planSnap = planRunner?.snapshot?.();
    if (planSnap?.running && planSnap?.retrying) {
      const remMs = Number.isFinite(planSnap.retrying.retryAt)
        ? Math.max(0, planSnap.retrying.retryAt - Date.now())
        : (planSnap.retrying.waitMs || 0);
      const waitSec = Math.max(1, Math.ceil(remMs / 1000));
      return `Plan retry ${planSnap.retrying.attempt}/${Number.isFinite(planSnap.retrying.maxAttempts) ? planSnap.retrying.maxAttempts : '∞'} in ${waitSec}s`;
    }
    const parts = ['Ready'];
    if (session?.getAutoApprove()) parts.push('auto');
    if (session?.bgCompactor.running) parts.push('compressing');
    return parts.join(' · ');
  }

  function formatPhase(base) {
    const state = turnQueue?.snapshot();
    const parts = [];
    if (state?.active) parts.push(`#${state.active.id}`);
    if (base) parts.push(base);
    if (state?.pendingCount) parts.push(`${state.pendingCount} queued`);
    return parts.join(' · ');
  }

  function refreshFooter(ctx = statusContext || session?.getContext(), basePhase = currentPhase, usage = statusUsage || session?.getUsage()) {
    if (!ctx) return;
    statusContext = ctx;
    if (usage) statusUsage = usage;
    currentPhase = basePhase;
    footer?.update(ctx, formatPhase(basePhase), {
      effort: session?.getEffort() ?? initialEffort,
      usage: statusUsage,
      backgroundJobs: session?.getBackgroundJobs?.() ?? [],
      pinnedBgOutput: buildPinnedBgMeta(),
      ...reviewerStatusMeta(),
      ...telegramStatusMeta(basePhase),
      ...planStatusMeta(),
      ...queuedStatusMeta(),
    });
  }

  const bellConfigRaw = getConfigValue(['NEON_BELL', 'NEON_NOTIFY'], process.env, localEnv);
  const bellEnabled = bellConfigRaw === undefined ? true : !/^(?:0|false|off|no)$/i.test(String(bellConfigRaw).trim());
  const historyFile = interactiveChat ? defaultHistoryPath({ ...localEnv, ...process.env }) : null;
  const initialHistory = historyFile ? loadPromptHistory(historyFile) : [];
  const pingUser = message => {
    if (interactiveChat) notifyTerminal(process.stderr, message, { enabled: bellEnabled });
  };

  const bgExitCoalescer = createBackgroundExitCoalescer({
    windowMs: 2500,
    onEmit(batch) {
      if (!batch?.length || !interactiveChat) return;
      if (batch.length === 1) {
        const info = batch[0];
        const elapsed = formatElapsedClock(info.durationMs || 0);
        const statusText = info.status === 'exited'
          ? (info.exitCode != null && info.exitCode !== 0 ? `exit ${info.exitCode}` : 'done')
          : (info.exitCode != null ? `failed (exit ${info.exitCode})` : 'failed');
        const icon = info.status === 'failed' ? ui.error('!') : ui.success('✓');
        const idStyled = info.status === 'failed' ? ui.error(info.jobId) : ui.sky(info.jobId);
        const statusStyled = info.status === 'failed' ? ui.error(statusText) : ui.muted(statusText);
        const summary = truncateLabel(display(summarizeBackgroundCommand(info.command)), 64);
        log(`  ${icon} ${idStyled} ${statusStyled} ${ui.muted(`[${elapsed}] · ${summary}`)}`);
        pingUser(`Neon: ${info.jobId} ${statusText}`);
        return;
      }
      const range = formatBackgroundIdRange(batch.map(b => b.jobId));
      log(`  ${ui.success('✓')} ${ui.muted(`${batch.length} background jobs finished (${range} · /bg)`)}`);
      pingUser(`Neon: ${batch.length} background jobs finished`);
    },
  });

  session = createAgentSession({
    workspace,
    extraDirs,
    systemInstruction,
    key,
    secrets: redactSecrets,
    provider,
    baseUrl,
    modelName: activeModel,
    compactModel,
    contextLimit,
    redact,
    audit,
    initialEffort,
    initialAutoApprove,
    initialAutoPlan: interactiveChat
      ? normalizeAutoPlanMode(getConfigValue(['NEON_AUTO_PLAN'], process.env, localEnv), 'on')
      : 'off',
    isPlanRunning: () => Boolean(planRunner?.running),
    initialContext: resumedSession?.context ?? null,
    initialPlan: resumedSession?.plan ?? [],
    postEditCheck: !/^(?:0|false|no|off)$/i.test(getConfigValue(['NEON_POST_EDIT_CHECK'], process.env, localEnv) || '1'),
    postEditCheckCommand: (() => {
      const v = getConfigValue(['NEON_POST_EDIT_CHECK'], process.env, localEnv) || '';
      return /^(?:0|1|true|false|yes|no|on|off)$/i.test(v) ? '' : v;
    })(),
    enableBackgroundCompaction: interactiveChat,
    offlineWaitMs: parseOfflineWaitMs(getConfigValue(['NEON_OFFLINE_WAIT_SECONDS'], process.env, localEnv)),
    requestTimeoutMs: parseTimeoutMs(getConfigValue(['NEON_REQUEST_TIMEOUT_SECONDS'], process.env, localEnv), defaultRequestTimeoutMs),
    streamIdleTimeoutMs: parseTimeoutMs(getConfigValue(['NEON_STREAM_IDLE_TIMEOUT_SECONDS'], process.env, localEnv), defaultStreamIdleTimeoutMs),
    ...(getConfigValue(['NEON_STREAM_PROGRESS_TIMEOUT_SECONDS'], process.env, localEnv)
      ? { streamProgressTimeoutMs: parseTimeoutMs(getConfigValue(['NEON_STREAM_PROGRESS_TIMEOUT_SECONDS'], process.env, localEnv), defaultStreamIdleTimeoutMs * 2) }
      : {}),
    shouldTrackFileChanges: () => Boolean(reviewer?.enabled),
    pricing,
    onBackgroundExit(info) {
      if (!info || !interactiveChat || info.status === 'stopped') return;
      telegramRuntime?.relay?.notifyBackgroundExit?.(info);
      bgExitCoalescer.push(info);
    },
    onStateChange() {
      const ctx = session.getContext();
      const usage = session.getUsage();
      statusUsage = usage;
      if (!turnQueue?.snapshot().busy && !approvalActive) {
        refreshFooter(ctx, idlePhase(), usage);
      } else {
        footer?.update(statusContext || ctx, formatPhase(currentPhase), {
          effort: session.getEffort(),
          usage,
          backgroundJobs: session.getBackgroundJobs?.() ?? [],
          pinnedBgOutput: buildPinnedBgMeta(),
          ...reviewerStatusMeta(),
          ...telegramStatusMeta(currentPhase),
          ...planStatusMeta(),
          ...queuedStatusMeta(),
        });
      }
    },
  });
  statusContext = session.getContext();
  statusUsage = session.getUsage();

  footer = interactiveChat
    ? createStatusBar(process.stderr, statusContext, {
        model: activeModel,
        effort: session.getEffort(),
        usage: statusUsage,
        workspace: display(workspace),
        ...reviewerStatusMeta(),
        ...telegramStatusMeta(),
        ...planStatusMeta(),
        ...queuedStatusMeta(),
        contextLimit,
        handleSigint: false,
        onClose: () => rl?.close(),
        onSuspend: () => rl?.suspendPaste?.(),
        onResume: () => rl?.resumePaste?.(),
      })
    : null;
  let busyInputMode = 'steer';
  let lastBusyPromptState = false;
  function currentPromptLabel() {
    if (!turnQueue?.snapshot?.().busy) return ui.accent('▎ ›') + ' ';
    return busyInputMode === 'queue'
      ? ui.attention('▎ queue ›') + ' '
      : ui.accent('▎ steer ›') + ' ';
  }
  function syncBusyPrompt() {
    if (!rl || rlClosed) return;
    const busy = Boolean(turnQueue?.snapshot?.().busy);
    if (!busy) busyInputMode = 'steer';
    lastBusyPromptState = busy;
    rl.setPrompt?.(currentPromptLabel());
    if (live?.promptVisible && !approvalActive && !bgWatchClose && !voiceCancel && !compactCancel && !resumeCancel) {
      live.refreshPrompt?.();
    }
  }
  function onBgWatchShortcut() {
    if (bgWatchClose || voiceCancel || compactCancel || resumeCancel || approvalActive) return false;
    if (!promptController) return false;
    const jobs = session?.getBackgroundJobs?.() ?? [];
    if (!jobs.length) return false;
    savedDraft = { line: rl.line, cursor: rl.cursor };
    rl.clearPaste?.();
    live.clearPrompt();
    promptController.abort('bg_watch');
    return true;
  }
  let completionCycle = null;
  let showingCompletionHint = false;
  function clearSlashCompletion({ clearHint = true } = {}) {
    completionCycle = null;
    if (clearHint && showingCompletionHint) {
      showingCompletionHint = false;
      if (!turnQueue?.snapshot?.().busy) live?.clearLiveBlock?.();
    }
  }
  function showSlashHint(candidates, activeIndex, prefixLabel = '') {
    if (turnQueue?.snapshot?.().busy || !live?.promptVisible) return;
    const hintLine = formatSlashSuggestionsLine(candidates, activeIndex, {
      width: (process.stderr.columns || 80) - 2,
      style: ui,
      prefixLabel,
    });
    if (hintLine) {
      showingCompletionHint = true;
      live.setLiveBlock([hintLine]);
    }
  }
  function getDynamicCommandArgs(cmd, sub) {
    if (cmd === '/bg' && ['watch', 'pin', 'logs', 'stop'].includes(sub)) {
      const jobs = session?.getBackgroundJobs?.() ?? [];
      return jobs.map(j => j.id);
    }
    return [];
  }
  function onTabShortcut({ shift = false } = {}) {
    if (bgWatchClose || voiceCancel || compactCancel || resumeCancel || approvalActive) return false;
    if (!promptController) return false;
    const lineNow = rl?.line || '';
    if (lineNow.startsWith('/') && rl.cursor === lineNow.length) {
      if (completionCycle && lineNow === completionCycle.lastValue && completionCycle.candidates.length > 1) {
        const len = completionCycle.candidates.length;
        const nextIdx = completionCycle.index < 0
          ? (shift ? len - 1 : 0)
          : (completionCycle.index + (shift ? -1 : 1) + len) % len;
        completionCycle.index = nextIdx;
        rl.line = completionCycle.candidates[nextIdx].value;
        rl.cursor = rl.line.length;
        completionCycle.lastValue = rl.line;
        live?.refreshPrompt?.();
        showSlashHint(completionCycle.candidates, nextIdx, completionCycle.prefixLabel);
        return true;
      }
      const res = completeSlashCommand(lineNow, { getDynamicArgs: getDynamicCommandArgs });
      if (!res) {
        clearSlashCompletion();
        return true;
      }
      if (res.candidates.length === 1) {
        const chosen = res.candidates[0];
        rl.line = chosen.value;
        rl.cursor = rl.line.length;
        completionCycle = null;
        live?.refreshPrompt?.();
        if (res.kind === 'command' && chosen.subcommands?.length) {
          const subRes = completeSlashCommand(chosen.value, { getDynamicArgs: getDynamicCommandArgs });
          if (subRes?.candidates?.length) {
            showSlashHint(subRes.candidates, -1, chosen.label);
            return true;
          }
        }
        clearSlashCompletion();
        return true;
      }
      if (res.lcp) {
        rl.line = res.lcp;
        rl.cursor = rl.line.length;
        completionCycle = {
          candidates: res.candidates,
          index: -1,
          lastValue: rl.line,
          prefixLabel: res.command || '',
        };
        live?.refreshPrompt?.();
        showSlashHint(res.candidates, -1, res.command || '');
        return true;
      }
      const idx = shift ? res.candidates.length - 1 : 0;
      rl.line = res.candidates[idx].value;
      rl.cursor = rl.line.length;
      completionCycle = {
        candidates: res.candidates,
        index: idx,
        lastValue: rl.line,
        prefixLabel: res.command || '',
      };
      live?.refreshPrompt?.();
      showSlashHint(res.candidates, idx, res.command || '');
      return true;
    }
    clearSlashCompletion();
    if (!turnQueue?.snapshot?.().busy) return false;
    busyInputMode = busyInputMode === 'steer' ? 'queue' : 'steer';
    syncBusyPrompt();
    return true;
  }

  rl = createChatInput(process.stdin, process.stderr, {
    editorOutput: footer?.editorOutput,
    onEscape,
    onBgWatch: onBgWatchShortcut,
    onTab: onTabShortcut,
    onNonTabKey: () => clearSlashCompletion(),
    history: initialHistory,
  });
  const live = createLiveTerminal({ stdout: process.stdout, stderr: process.stderr, footer, rl });
  log = line => live.writeLog(line);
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

  let exitReason = 'normal';
  const [environment, baseline] = audit.enabled
    ? await Promise.all([captureEnvironment(workspace), captureWorkspaceBaseline(workspace).catch(() => null)])
    : [null, null];
  audit.record('session.start', {
    appVersion: readLocalVersion(),
    sanitizationVersion: auditSanitizationVersion,
    provider,
    baseUrl,
    model: activeModel,
    contextLimit,
    effort: session.getEffort(),
    autoApprove: session.getAutoApprove(),
    interactive: chat,
    ...(telegramEnabled && { interface: 'terminal+telegram' }),
    ...(resumedSession ? {
      resumedFrom: {
        sessionId: resumedSession.sessionId,
        filePath: resumedSession.filePath,
        turnsRestored: resumedSession.turnsRestored,
        hadSummary: resumedSession.hadSummary,
        ...(resumedSession.pausedContentOmitted ? { pausedContentOmitted: true } : {}),
        ...(resumedSession.plan?.length ? { plan: resumedSession.plan } : {}),
        ...(resumedSession.reviewerThreadId ? { reviewerThreadId: resumedSession.reviewerThreadId } : {}),
        ...(resumedSession.lastPrompt ? { lastPrompt: resumedSession.lastPrompt } : {}),
        ...(resumedSession.lastReply ? { lastReply: String(resumedSession.lastReply).slice(0, 600) } : {}),
        ...(resumedSession.recentTurns?.length ? { recentTurns: resumedSession.recentTurns.slice(-3) } : {}),
        ...(resumedSession.summaryPreview ? { summaryPreview: String(resumedSession.summaryPreview).slice(0, 1200) } : {}),
      },
      restoredContents: sanitizeContentsForAudit(resumedSession.context?.contents ?? [], redact).messages,
    } : {}),
    environment,
    systemInstruction,
    tools: session.tools ?? declarations,
  });
  if (baseline) audit.record('workspace.baseline', baseline);

  let compressionNotice = null;
  let lastListedSessions = [];
  const collapsedStore = [];
  function rememberCollapsed(title, content) {
    const id = (collapsedStore.at(-1)?.id || 0) + 1;
    collapsedStore.push({ id, title, content });
    if (collapsedStore.length > 50) collapsedStore.shift();
    return id;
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

  async function settleBackgroundCompact(signal) {
    let progress = null;
    try {
      await session.bgCompactor.awaitPending(signal, {
        onWaitStart() {
          refreshFooter(session.getContext(), 'Compressing');
          progress = beginProgress('Finishing context compression', session.getContext());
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

  async function openBgWatch(initialJobRef = null) {
    const jobs = session.getBackgroundJobs();
    if (!jobs.length) {
      log('  ' + ui.muted('No background processes tracked in this session.'));
      return;
    }
    let targetId = null;
    if (initialJobRef) {
      try {
        targetId = session.getBackgroundJobOutput(initialJobRef).id;
      } catch (err) {
        log(ui.error('Error') + '  ' + display(err.message));
        return;
      }
    } else if (pinnedBgJobId && jobs.some(j => j.id === pinnedBgJobId)) {
      targetId = pinnedBgJobId;
    } else {
      targetId = jobs.find(j => j.status === 'running')?.id || jobs[0].id;
    }

    if (!process.stdin.isTTY || !process.stderr.isTTY || process.env.TERM === 'dumb') {
      try {
        const info = session.getBackgroundJobLogs(targetId, { tailLines: 50 });
        const elapsed = formatElapsedClock((info.endedAt || Date.now()) - info.startedAt);
        log(`  ${ui.accent(info.id)}  ${ui.muted(`pid ${info.pid ?? '?'} · ${info.status} · [${elapsed}] · (live watch requires an interactive TTY)`)}`);
        log(display(redact(info.output)));
      } catch (err) {
        log(ui.error('Error') + '  ' + display(err.message));
      }
      return;
    }

    rl?.pauseInput?.();
    live.suspend();
    footer?.suspendDisplay?.();
    const viewer = openBackgroundWatchView({
      input: process.stdin,
      output: process.stderr,
      getJobs: () => session.getBackgroundJobs(),
      getOutput: id => session.getBackgroundJobOutput(id),
      subscribe: (ref, fn) => session.subscribeBackgroundOutput(ref, fn),
      stopJob: id => session.stopBackgroundJob(id),
      initialJobId: targetId,
      isPinned: id => pinnedBgJobId === id,
      onTogglePin: id => {
        if (pinnedBgJobId === id) setPinnedBgJob(null);
        else setPinnedBgJob(id);
      },
      redact,
    });
    bgWatchClose = viewer.close;
    bgWatchDone = viewer.promise;
    try {
      await viewer.promise;
    } finally {
      bgWatchClose = null;
      bgWatchDone = null;
      footer?.resumeDisplay?.();
      live.resume();
      rl?.resumeInput?.();
      refreshFooter(session.getContext(), turnQueue?.snapshot().busy ? currentPhase : idlePhase(), session.getUsage());
    }
  }

  async function askApproval(promptText, signal, phaseLabel = 'Approval needed') {
    if (!chat) return ask ? ask(promptText, signal) : '';
    if (!rl || rlClosed) throw new CancelledError();
    if (bgWatchClose) {
      bgWatchClose('approval');
      await bgWatchDone?.catch(() => {});
    }
    pingUser(`Neon: ${phaseLabel}`);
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
      const questionPromise = rl.question(promptText, signal ? { signal } : undefined);
      live.setPromptVisible(true);
      try {
        return await questionPromise;
      } finally {
        live.setPromptVisible(false);
      }
    } finally {
      approvalActive = false;
      if (pendingPreempt?.release === release) pendingPreempt = null;
      release.resolve();
    }
  }

  const formatTerminalMarkdown = Boolean(process.stdout.isTTY && process.env.TERM !== 'dumb' && !process.env.NO_COLOR);

  async function runLocalTurn(parts, signal, turnMeta = {}) {
    let mdRenderer = null;
    let latestStreamContext = statusContext;
    const usePanel = Boolean(process.stderr.isTTY && process.env.TERM !== 'dumb');
    const useStructuredReply = Boolean(chat && process.stdout.isTTY && process.stderr.isTTY);
    let compactProgress = null;
    let roundProgress = null;
    let panel = null;
    let repliedInTurn = false;
    let lastReplyEndedWithNewline = true;

    if (useStructuredReply && !turnMeta.showPanelLabel) {
      log('');
    }

    function ensurePanel() {
      if (!usePanel) return null;
      if (!panel || panel.collapsed) {
        if (repliedInTurn && useStructuredReply) {
          log('');
        }
        const existingPlan = session.getPlan?.() ?? [];
        const activePlan = existingPlan.some(item => item.status !== 'done') ? existingPlan : [];
        panel = createActivityPanel({
          live,
          output: process.stderr,
          style: ui,
          rememberCollapsed: chat ? rememberCollapsed : null,
          taskId: turnMeta.taskId ?? null,
          label: turnMeta.showPanelLabel ? (turnMeta.label || '') : '',
          plan: activePlan,
          maxRecentSteps: 3,
        });
      }
      return panel;
    }

    const activeToolKeys = new Map();
    const activeShellProgress = new Map();
    const activeBgWaitUnsubs = new Map();
    const activeBgJobCommands = new Map();
    const latestBgOutputLine = jobRef => {
      try {
        const info = session.getBackgroundJobLogs?.(jobRef, { tailLines: 4 });
        const raw = String(info?.output || '');
        const lines = raw.split(/\r?\n/).map(l => display(redact(l)).trim()).filter(Boolean);
        return lines.length ? lines.at(-1) : '';
      } catch {
        return '';
      }
    };
    const lookupBgJobMeta = jobRef => {
      if (!jobRef) return null;
      try {
        const list = session.getBackgroundJobs?.({ includeFinished: true }) || [];
        return list.find(j => j.id === jobRef || String(j.pid) === String(jobRef)) || null;
      } catch {
        return null;
      }
    };
    const stopAllToolProgress = () => {
      for (const prog of activeShellProgress.values()) prog?.stop();
      activeShellProgress.clear();
      for (const unsub of activeBgWaitUnsubs.values()) {
        try { unsub?.(); } catch {}
      }
      activeBgWaitUnsubs.clear();
      activeBgJobCommands.clear();
      activeToolKeys.clear();
    };
    const tgMirror = telegramRuntime?.relay?.startLocalTurn?.({
      id: turnMeta.taskId ?? null,
      label: turnMeta.label || '',
      parts,
      inputSource: turnMeta.inputSource || (chat ? 'interactive' : 'cli'),
      planAutonomous: Boolean(turnMeta.planAutonomous),
    }) || null;

    try {
      const result = await session.turn(
        parts,
        signal,
        { inputSource: chat ? 'interactive' : 'cli', ...turnMeta },
        {
          log,
          isCancelled: (error, sig) => isCancelled(error, sig) || rlClosed,
          onCompactStart(current) {
            refreshFooter(current, 'Checking context');
            tgMirror?.onCompactStart?.();
            if (usePanel) ensurePanel().setPhase('Checking context');
            else compactProgress = beginProgress('Checking context size', current);
          },
          onCompactSummarizing(current) {
            refreshFooter(current, 'Compressing');
            tgMirror?.onCompactSummarizing?.();
            if (usePanel) ensurePanel().setPhase('Compressing context');
            else compactProgress?.update('Summarizing earlier messages');
          },
          onCompressed(before, after) {
            compactProgress?.stop();
            compactProgress = null;
            log('  ' + ui.muted('Context compressed · ' + before.toLocaleString('en-US') + ' → ' + after.toLocaleString('en-US') + ' tokens'));
          },
          onCompactDeferred(error) {
            compactProgress?.stop();
            compactProgress = null;
            log('  ' + ui.muted('Context compression deferred · ' + display(redact(error.message))));
          },
          onCompactEnd() {
            compactProgress?.stop();
            compactProgress = null;
          },
          onRoundStart({ round, context: pending }) {
            roundProgress?.stop();
            mdRenderer = null;
            latestStreamContext = pending;
            refreshFooter(pending, round > 1 ? `Round ${round}` : 'Thinking');
            tgMirror?.onRoundStart?.({ round });
            if (usePanel) {
              ensurePanel().setPhase(round > 1 ? `Thinking · round ${round}` : 'Thinking', { round });
            } else {
              const stage = round > 1 ? 'Awaiting reply to tool results · round ' + round : `Waiting for ${providerLabel} to respond`;
              roundProgress = beginProgress(stage, pending);
            }
          },
          onRetry(msg, meta = {}) {
            if (meta?.offline) {
              refreshFooter(latestStreamContext, 'Offline · waiting');
            } else if (meta?.timeout) {
              refreshFooter(latestStreamContext, 'Timed out · retrying');
            } else {
              refreshFooter(latestStreamContext, 'Retrying');
            }
            tgMirror?.onRetry?.(msg, meta);
            if (usePanel) ensurePanel().setPhase(msg);
            else roundProgress?.update(msg);
          },
          onReconnect({ elapsedMs = 0, round } = {}) {
            refreshFooter(latestStreamContext, round > 1 ? `Round ${round}` : 'Thinking');
            tgMirror?.onReconnect?.({ elapsedMs, round });
            if (elapsedMs >= 2000) {
              log('  ' + ui.success('✓') + ' ' + ui.muted(`Reconnected after ${formatOfflineDuration(elapsedMs)} · continuing…`));
            }
            if (usePanel) ensurePanel().setPhase(round > 1 ? `Thinking · round ${round}` : 'Thinking', { round });
            else roundProgress?.update('Reconnected · continuing…');
          },
          onReceiving({ round, retryAttempt = 0 } = {}) {
            const panelLabel = retryAttempt > 0 ? `Receiving (retry ${retryAttempt})` : 'Receiving';
            const footerLabel = retryAttempt > 0
              ? `Receiving · retry ${retryAttempt}`
              : (round > 1 ? `Round ${round}` : 'Receiving');
            refreshFooter(latestStreamContext, footerLabel);
            tgMirror?.onReceiving?.({ round, retryAttempt });
            if (usePanel) ensurePanel().setPhase(panelLabel, { round });
            else roundProgress?.update(`${panelLabel} ${providerLabel} response · round ` + round);
          },
          onUsage(liveContext, showedReply, liveUsage) {
            statusContext = liveContext;
            latestStreamContext = liveContext;
            if (liveUsage) statusUsage = liveUsage;
            if (!showedReply) {
              footer?.update(liveContext, formatPhase(currentPhase), {
                effort: session.getEffort(),
                usage: statusUsage,
              });
            }
          },
          onStreamStart({ context: liveContext, thinkingMs, thoughtTokens }) {
            roundProgress?.stop();
            tgMirror?.onStreamStart?.();
            const collapsedInfo = panel?.collapse({
              status: 'ok',
              ...(useStructuredReply ? { thinkingMs, thoughtTokens } : {}),
            });
            latestStreamContext = liveContext;
            refreshFooter(liveContext, 'Replying');
            if (useStructuredReply) {
              if (collapsedInfo?.lines?.length || !repliedInTurn) {
                log('');
                log(formatReplyHeader(process.stderr));
              }
            }
            repliedInTurn = true;
            lastReplyEndedWithNewline = true;
            if (formatTerminalMarkdown || useStructuredReply) {
              mdRenderer = createMarkdownTerminalRenderer({
                output: process.stdout,
                color: formatTerminalMarkdown,
                indent: useStructuredReply ? '  ' : '',
                wrap: useStructuredReply,
                write(chunk) {
                  if (!chunk) return;
                  lastReplyEndedWithNewline = chunk.endsWith('\n');
                  live.writeReply(chunk);
                  if (lastReplyEndedWithNewline) refreshFooter(latestStreamContext, currentPhase);
                },
              });
            }
          },
          onStreamText(text, { context: liveContext }) {
            latestStreamContext = liveContext;
            if (mdRenderer) {
              mdRenderer.write(text);
            } else {
              if (text) lastReplyEndedWithNewline = text.endsWith('\n');
              live.writeReply(text);
              // Moving the terminal cursor resets a pending soft wrap at the right edge.
              // Refresh the footer between output lines so streaming preserves every character.
              if (text.endsWith('\n')) refreshFooter(liveContext, currentPhase);
            }
          },
          onStreamEnd() {
            mdRenderer?.finish();
            mdRenderer = null;
            if (useStructuredReply && repliedInTurn && !lastReplyEndedWithNewline) {
              live.writeReply('\n');
              lastReplyEndedWithNewline = true;
            }
            roundProgress?.stop();
            roundProgress = null;
            live.endReply();
            statusUsage = session.getUsage();
          },
          onBatchStart(batch, total, pending) {
            const first = batch.items[0].index + 1;
            const last = batch.items.at(-1).index + 1;
            const label = batch.items.length > 1
              ? 'Tools ' + first + '-' + last + '/' + total
              : 'Tool ' + first + '/' + total;
            refreshFooter(pending, label);
            tgMirror?.onBatchStart?.(batch);
            if (usePanel) {
              ensurePanel().setPhase(batch.items.length > 1 ? `Running ${batch.items.length} tools` : 'Running tool');
            }
          },
          onSteerApplied(notes) {
            tgMirror?.onSteerApplied?.(notes);
            for (const note of notes) {
              log('  ' + ui.accent('🧭 Steering applied') + '  ' + ui.muted(truncateLabel(display(note), 90)));
            }
          },
          onToolError(error, call, index, total, emit) {
            tgMirror?.onToolError?.(error, call);
            const keyId = `${call.name}:${index}`;
            const pKey = activeToolKeys.get(keyId) ?? null;
            activeToolKeys.delete(keyId);
            const bgUnsub = activeBgWaitUnsubs.get(keyId);
            if (bgUnsub) { try { bgUnsub(); } catch {} activeBgWaitUnsubs.delete(keyId); }
            const bgCmd = activeBgJobCommands.get(keyId) || '';
            activeBgJobCommands.delete(keyId);
            const prog = activeShellProgress.get(keyId);
            if (prog) { prog.stop(); activeShellProgress.delete(keyId); }
            if (usePanel) {
              ensurePanel().finishTool(pKey, {
                tool: call.name,
                status: 'error',
                path: display(redact(String(call.args?.path || call.args?.to || ''))),
                query: display(redact(String(call.args?.query || ''))),
                pattern: display(redact(String(call.args?.pattern || '*'))),
                command: display(redact(String(call.args?.command || bgCmd || ''))),
                error: display(redact(String(error.message || ''))),
              });
            } else {
              emit('  ' + ui.muted((index + 1) + '/' + total + '  ') + ui.attention('Tool failed') + '  ' + display(call.name + ': ' + redact(error.message)));
            }
          },
          onToolEvent(event) {
            tgMirror?.onToolEvent?.(event);
            const keyId = `${event.tool}:${event.callIndex ?? 0}`;
            const emitFn = event.emit || log;
            const activePanel = usePanel ? ensurePanel() : null;

            if (event.phase === 'start') {
              if (activePanel) {
                let startPayload = event;
                if (event.tool === 'background_job' && event.jobId) {
                  const bgJob = lookupBgJobMeta(event.jobId);
                  const bgCmd = bgJob?.command ? display(redact(bgJob.command)) : (event.command ? display(redact(event.command)) : '');
                  if (bgCmd) activeBgJobCommands.set(keyId, bgCmd);
                  const initialTail = event.action === 'wait' ? latestBgOutputLine(bgJob?.id || event.jobId) : '';
                  startPayload = {
                    ...event,
                    ...(bgCmd ? { command: bgCmd } : {}),
                    ...(initialTail ? { outputLine: initialTail } : {}),
                  };
                }
                const tKey = activePanel.startTool(startPayload);
                if (tKey !== null) {
                  activeToolKeys.set(keyId, tKey);
                  if (event.tool === 'background_job' && event.action === 'wait' && event.jobId && session.subscribeBackgroundOutput) {
                    const bgJob = lookupBgJobMeta(event.jobId);
                    const targetRef = bgJob?.id || event.jobId;
                    const prevUnsub = activeBgWaitUnsubs.get(keyId);
                    if (prevUnsub) { try { prevUnsub(); } catch {} }
                    const unsub = session.subscribeBackgroundOutput(targetRef, () => {
                      const line = latestBgOutputLine(targetRef);
                      if (line) activePanel.updateTool(tKey, { outputLine: line });
                    });
                    activeBgWaitUnsubs.set(keyId, unsub);
                  }
                }
              } else if (event.tool === 'shell') {
                if (event.autoApproved) {
                  const maxLength = Math.min(96, Math.max(40, (process.stderr.columns || 80) - 4));
                  const formatted = formatShellCommand(event.command, {
                    maxLength,
                    getExpandId: chat ? () => rememberCollapsed('Shell command', event.command) : null,
                  });
                  activity('Shell', 'Auto-approved', event.step, emitFn);
                  emitFn(formatted.text);
                }
                const prog = beginProgress(`Running approved command · ${event.timeoutSeconds || 60}s timeout`, latestStreamContext);
                activeShellProgress.set(keyId, prog);
              }
              return;
            }

            if (event.phase === 'output') {
              if (activePanel) {
                const pKey = activeToolKeys.get(keyId) ?? null;
                if (pKey !== null) activePanel.updateTool(pKey, { outputLine: event.line });
              }
              return;
            }

            if (event.phase === 'declined' || event.phase === 'cancelled' || event.phase === 'done' || event.phase === 'error') {
              const pKey = activeToolKeys.get(keyId) ?? null;
              activeToolKeys.delete(keyId);
              const bgUnsub = activeBgWaitUnsubs.get(keyId);
              if (bgUnsub) { try { bgUnsub(); } catch {} activeBgWaitUnsubs.delete(keyId); }
              const bgCmd = activeBgJobCommands.get(keyId) || '';
              activeBgJobCommands.delete(keyId);
              const prog = activeShellProgress.get(keyId);
              if (prog) { prog.stop(); activeShellProgress.delete(keyId); }

              if (activePanel) {
                const status = event.phase === 'done'
                  ? (event.tool === 'shell' && event.exitCode !== 0 ? 'error' : 'ok')
                  : event.phase;
                activePanel.finishTool(pKey, {
                  ...event,
                  ...(bgCmd && !event.command ? { command: bgCmd } : {}),
                  status,
                });
                return;
              }

              if (event.tool === 'shell') {
                if (event.phase === 'declined') {
                  emitFn('  ' + ui.muted(event.skippedNonInteractive ? 'Command skipped · pass -y to auto-approve in non-interactive mode' : 'Command declined'));
                } else if (event.phase === 'cancelled') {
                  emitFn('  ' + ui.attention('! Command cancelled'));
                } else if (event.phase === 'done') {
                  const outcome = event.signal || (event.exitCode === null ? 'execution error' : 'exit ' + event.exitCode);
                  emitFn('  ' + (event.exitCode === 0 ? ui.success('✓ Completed') : ui.attention('! Command ended')) + '  ' + display(outcome));
                }
              } else if (event.tool === 'read_file' && event.phase === 'done') {
                const rangeLabel = event.partial && event.startLine !== null ? `:${event.startLine}-${event.endLine}` : '';
                activity('Read file', display(event.path) + rangeLabel, event.step, emitFn);
                const lineSummary = event.partial
                  ? (event.startLine !== null ? `lines ${event.startLine}-${event.endLine} of ${event.totalLines} · ` : `past EOF (${event.totalLines} lines) · `)
                  : (event.totalLines ? `${event.totalLines.toLocaleString('en-US')} lines · ` : '');
                emitFn('  ' + ui.muted(lineSummary + event.bytes.toLocaleString('en-US') + ' bytes read'));
              } else if (event.tool === 'list_directory' && event.phase === 'done') {
                activity('List directory', display(event.path), event.step, emitFn);
                emitFn('  ' + ui.muted(event.total + (event.total === 1 ? ' entry' : ' entries') + (event.total > 500 ? ' · first 500 returned' : '')));
              } else if (event.tool === 'find_files' && event.phase === 'done') {
                const detail = JSON.stringify(display(event.pattern)) + (event.path !== '.' ? ' in ' + display(event.path) : '');
                activity('Find files', detail, event.step, emitFn);
                emitFn('  ' + ui.muted(event.totalMatches + (event.totalMatches === 1 ? ' file' : ' files') + (event.truncated ? ' · truncated' : '')));
              } else if (event.tool === 'search_files' && event.phase === 'done') {
                const detail = JSON.stringify(display(event.query || '')) + (event.path !== '.' ? ' in ' + display(event.path) : '');
                activity('Search files', detail, event.step, emitFn);
                emitFn('  ' + ui.muted(event.totalMatches + (event.totalMatches === 1 ? ' match' : ' matches') + ' across ' + event.filesScanned + (event.filesScanned === 1 ? ' file' : ' files') + (event.truncated ? ' · truncated' : '')));
              } else if ((event.tool === 'edit_file' || event.tool === 'multi_edit' || event.tool === 'write_file' || event.tool === 'delete_file' || event.tool === 'move_file') && event.phase === 'done') {
                const verb = event.tool === 'write_file' ? 'Write file' : event.tool === 'delete_file' ? 'Delete file' : event.tool === 'move_file' ? 'Move file' : 'Edit file';
                const targetLabel = event.tool === 'move_file' ? `${display(event.fromPath || '')} -> ${display(event.toPath || event.path || '')}` : display(event.path || '');
                const detail = event.change === 'deleted'
                  ? 'deleted'
                  : event.change === 'moved'
                    ? 'moved'
                    : event.change === 'added'
                      ? `new file · ${event.lines ?? 0} lines`
                      : event.change === 'unchanged'
                        ? 'unchanged'
                        : `+${event.additions ?? 0}/-${event.deletions ?? 0}`;
                activity(verb, targetLabel, event.step, emitFn);
                emitFn('  ' + ui.success('✓') + ' ' + ui.muted(detail));
              }
            }
          },
          requestShellApproval: ask ? async ({ command, step, emit: emitFn = log, signal: reqSignal }) => {
            panel?.pause();
            try {
              const maxLength = Math.min(96, Math.max(40, (process.stderr.columns || 80) - 4));
              const formatted = formatShellCommand(command, {
                maxLength,
                getExpandId: (!panel && chat) ? () => rememberCollapsed('Shell command', command) : null,
              });
              activity('Shell', 'Command for review', step, emitFn);
              emitFn(formatted.text);
              let revealed = !formatted.collapsed;
              for (;;) {
                const choices = revealed ? ' [y/N/a] ' : ' [y/N/a/v] ';
                let answer = '';
                try {
                  answer = await askApproval(ui.attention('Run this command?') + choices, reqSignal);
                } catch (error) {
                  if (isCancelled(error, reqSignal)) {
                    process.stderr.write('\n');
                    emitFn('  ' + ui.muted('Command cancelled'));
                    throw new CancelledError();
                  }
                  throw error;
                }
                const choice = answer.trim().toLowerCase();
                if (!revealed && (choice === 'v' || choice === 'view')) {
                  revealed = true;
                  emitFn(command.replace(/\r?\n$/, ''));
                  continue;
                }
                if (choice === 'a' || choice === 'always') {
                  emitFn('  ' + ui.success('✓') + ' Auto-approve enabled for this session (use /auto to turn off).');
                  return { decision: 'approved_always', revealed };
                }
                if (choice === 'y' || choice === 'yes') {
                  return { decision: 'approved', revealed };
                }
                emitFn('  ' + ui.muted('Command declined'));
                return { decision: 'declined', revealed };
              }
            } finally {
              panel?.resume();
            }
          } : null,
          requestFileApproval: ask ? async ({ tool, path: targetPath, fromPath, toPath, change, diff = '', additions = 0, deletions = 0, lines = 0, replacements = 0, beforeBinary = false, step, emit: emitFn = log, signal: reqSignal }) => {
            panel?.pause();
            try {
              const labelVerb = tool === 'write_file' ? 'Write file' : tool === 'delete_file' ? 'Delete file' : tool === 'move_file' ? 'Move file' : 'Edit file';
              const targetLabel = tool === 'move_file' ? `${display(fromPath || '')} -> ${display(toPath || targetPath || '')}` : display(targetPath || '');
              const summaryDetail = change === 'deleted'
                ? 'delete'
                : change === 'moved'
                  ? 'move'
                  : change === 'added'
                    ? `new file · ${lines} ${lines === 1 ? 'line' : 'lines'}`
                    : change === 'unchanged'
                      ? 'unchanged'
                      : `+${additions}/-${deletions}${replacements > 1 ? ` · ${replacements} replacements` : ''}`;
              activity(labelVerb, `${targetLabel} (${summaryDetail})`, step, emitFn);
              const preview = formatDiffPreview(diff, { maxLines: 24, output: process.stderr });
              if (preview.text) emitFn(preview.text);
              else if (change === 'unchanged') emitFn('  ' + ui.muted('(no changes)'));
              else if (beforeBinary) emitFn('  ' + ui.muted('(binary file)'));
              let revealed = !preview.truncated;
              const promptVerb = tool === 'write_file' ? 'Write this file?' : tool === 'delete_file' ? 'Delete this file?' : tool === 'move_file' ? 'Move this file?' : 'Apply this edit?';
              for (;;) {
                const choices = revealed ? ' [y/N/a] ' : ' [y/N/a/v] ';
                let answer = '';
                try {
                  answer = await askApproval(ui.attention(promptVerb) + choices, reqSignal);
                } catch (error) {
                  if (isCancelled(error, reqSignal)) {
                    process.stderr.write('\n');
                    emitFn('  ' + ui.muted('Edit cancelled'));
                    throw new CancelledError();
                  }
                  throw error;
                }
                const choice = answer.trim().toLowerCase();
                if (!revealed && (choice === 'v' || choice === 'view')) {
                  revealed = true;
                  const full = formatDiffPreview(diff, { maxLines: 0, output: process.stderr });
                  if (full.text) emitFn(full.text);
                  continue;
                }
                if (choice === 'a' || choice === 'always') {
                  emitFn('  ' + ui.success('✓') + ' Auto-approve enabled for this session (use /auto to turn off).');
                  return { decision: 'approved_always', revealed };
                }
                if (choice === 'y' || choice === 'yes') {
                  return { decision: 'approved', revealed };
                }
                emitFn('  ' + ui.muted('Edit declined'));
                return { decision: 'declined', revealed };
              }
            } finally {
              panel?.resume();
            }
          } : null,
          requestUserQuestion: turnMeta.planAutonomous
            ? async () => ({
                answer: 'Autonomous plan mode is active (user is away). Proceed with the safest fallback from .neon/plan.md, document your assumption in the Progress Log, and continue.',
                source: 'autonomous',
              })
            : ask ? async ({ question, options = [], step, emit: emitFn = log, signal: reqSignal }) => {
            panel?.pause();
            try {
              activity('Question', truncateLabel(question, 72), step, emitFn);
              emitFn('  ' + question);
              for (const [i, opt] of options.entries()) {
                emitFn('  ' + ui.muted(`${i + 1}) `) + opt);
              }
              const prompt = options.length
                ? ui.attention('Your choice') + ' ' + ui.muted(`[1-${options.length} or reply]`) + ' '
                : ui.attention('Your answer ›') + ' ';
              let rawAnswer = '';
              for (;;) {
                try {
                  rawAnswer = await askApproval(prompt, reqSignal, 'Question');
                } catch (error) {
                  if (isCancelled(error, reqSignal)) {
                    process.stderr.write('\n');
                    emitFn('  ' + ui.muted('Question cancelled'));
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
              emitFn('  ' + ui.success('✓') + ' ' + truncateLabel(display(answer), 80));
              return { answer, source, selectedOption };
            } finally {
              panel?.resume();
            }
          } : null,
          shouldStartBackgroundCompact: () => chat && !turnQueue?.snapshot().pendingCount,
          onBackgroundCompactUpdate(next, notice) {
            statusContext = next;
            if (notice) compressionNotice = notice;
            if (!turnQueue?.snapshot().busy) refreshFooter(next, idlePhase(), session.getUsage());
            else footer?.update(next, formatPhase(currentPhase), { effort: session.getEffort(), usage: session.getUsage() });
          },
          onBackgroundCompactSettled() {
            if (!turnQueue?.snapshot().busy) refreshFooter(session.getContext(), idlePhase(), session.getUsage());
          },
        },
      );
      stopAllToolProgress();
      panel?.collapse({ status: 'ok' });
      tgMirror?.finish?.(result);
      statusContext = result.context;
      statusUsage = result.usage;
      if (result.durationMs >= 15_000) {
        pingUser(`Neon: finished (${formatElapsedClock(result.durationMs)})`);
      }
      if (result.turnSummary) {
        reviewer?.recordTurn(result.turnSummary, { inputSource: turnMeta.inputSource || (chat ? 'interactive' : 'cli') });
      }
      return { replied: result.repliedAny, autoPlanStarted: result.autoPlanStarted || null };
    } catch (error) {
      stopAllToolProgress();
      const cancelled = isCancelled(error, signal);
      panel?.collapse({ status: cancelled ? 'cancelled' : 'error' });
      if (cancelled) tgMirror?.cancel?.(error);
      else tgMirror?.fail?.(error);
      throw error;
    } finally {
      tgMirror?.cleanup?.();
      stopAllToolProgress();
      compactProgress?.stop();
      roundProgress?.stop();
      if (panel && !panel.collapsed) panel.collapse({ status: 'ok' });
    }
  }

  reviewer = createSessionReviewer({
    workspace,
    primaryModel: activeModel,
    ...reviewerConfig,
    audit,
    redact,
    async runApiReviewImpl({ prompt, model: revModel, signal }) {
      const res = await session.runAuxiliaryPrompt({
        prompt,
        modelOverride: revModel,
        signal,
      });
      return { text: res.text, usage: res.usage };
    },
    onStateChange() {
      if (!turnQueue?.snapshot().busy && !approvalActive) {
        refreshFooter(session.getContext(), idlePhase(), session.getUsage());
      } else {
        footer?.update(statusContext || session.getContext(), formatPhase(currentPhase), {
          effort: session.getEffort(),
          usage: statusUsage || session.getUsage(),
          ...reviewerStatusMeta(),
        });
      }
    },
    onReviewStart({ backend: revBackend, turnIds, trigger, focus }) {
      const target = turnIds.length
        ? (turnIds.length === 1 ? `turn #${turnIds[0]}` : `turns #${turnIds[0]}-#${turnIds.at(-1)}`)
        : 'session';
      const focusPart = focus ? ` · ${truncateLabel(display(focus), 50)}` : '';
      const notice = '  ' + ui.muted(`◌ Reviewer (${revBackend === 'api' ? 'api' : 'codex'}) examining ${target}${trigger === 'manual' ? '' : ' (auto)'}${focusPart}…`);
      if (live.canLiveRender && !turnQueue?.snapshot().busy && !live.hasLiveBlock) {
        live.setLiveBlock([notice]);
      } else if (!live.canLiveRender) {
        log(notice);
      }
    },
    onReviewProgress({ backend: revBackend, detail }) {
      if (!detail) return;
      if (live.canLiveRender && !turnQueue?.snapshot().busy && live.hasLiveBlock) {
        live.setLiveBlock(['  ' + ui.muted(`◌ Reviewer (${revBackend === 'api' ? 'api' : 'codex'}) · ${display(detail)}…`)]);
      }
    },
    async onReviewComplete(review) {
      const card = formatReviewCard(review, {
        output: process.stderr,
        width: process.stderr.columns || 80,
        color: formatTerminalMarkdown,
        showApplyHint: chat,
      });
      if (live.canLiveRender && !turnQueue?.snapshot().busy && live.hasLiveBlock) {
        live.commitLiveBlock(['', ...card.split('\n'), '']);
      } else {
        log('\n' + card + '\n');
      }
      if (review.chatId && telegramRuntime?.relay) {
        await telegramRuntime.relay.sendReviewResult(review.chatId, review).catch(err => {
          log(ui.attention('Reviewer Telegram error') + '  ' + display(redact(err.message)));
        });
      }
    },
    canAutoApply() {
      if (chat) {
        return !rlClosed && Boolean(turnQueue) && !turnQueue.snapshot().busy && turnQueue.snapshot().pendingCount === 0;
      }
      return Boolean(singleShotSignal) && !singleShotSignal.aborted && !pendingAutoFix;
    },
    onAutoApply(review, prompt) {
      if (chat) {
        if (rlClosed || !turnQueue || turnQueue.snapshot().busy || turnQueue.snapshot().pendingCount > 0) return false;
        turnQueue.enqueue({
          ...(telegramRuntime?.relay && review.chatId !== null && review.chatId !== undefined ? { chatId: review.chatId } : {}),
          label: `Address Codex review (round ${review.autoRound}/${review.maxAutoRounds})`,
          parts: [{ text: prompt }],
          inputSource: 'reviewer',
        });
        return true;
      }
      if (!singleShotSignal || singleShotSignal.aborted) return false;
      pendingAutoFix = { review, prompt };
      return true;
    },
    onReviewError(error, { cancelled }) {
      if (live.canLiveRender && !turnQueue?.snapshot().busy && live.hasLiveBlock) {
        live.clearLiveBlock();
      }
      if (!cancelled) {
        log(ui.attention('Reviewer warning') + '  ' + display(redact(error.message)));
      }
    },
  });
  if (resumedSession?.reviewerThreadId) {
    reviewer.setThreadId(resumedSession.reviewerThreadId);
  }

  turnQueue = chat ? createTurnQueue({
    isCancelled,
    createCancelError: () => new CancelledError(),
    shouldRun(item) {
      if (item?.planMilestone && planRunner && !planRunner.isMilestoneItemCurrent(item)) {
        return false;
      }
      return true;
    },
    onDrop(droppedItems, reason) {
      for (const dropped of droppedItems) {
        if (dropped?.planMilestone) {
          planRunner?.onQueuedMilestoneDropped?.(dropped, reason);
        }
      }
    },
    onStateChange(state) {
      if (!state.busy && !approvalActive) {
        refreshFooter(session.getContext(), idlePhase(), session.getUsage());
      } else {
        footer?.update(statusContext, formatPhase(currentPhase), {
          effort: session.getEffort(),
          usage: statusUsage,
          ...telegramStatusMeta(currentPhase),
          ...queuedStatusMeta(),
        });
      }
      if (state.busy !== lastBusyPromptState) {
        syncBusyPrompt();
      }
    },
    onQueued(item, position) {
      const fromTg = item.chatId !== undefined;
      if (fromTg) {
        telegramRuntime?.relay?.onTaskQueued(item, position);
      }
      if (!footer?.canShowQueuedTray) {
        log(taskNotice('queued', {
          id: item.id,
          label: truncateLabel(display(item.label)),
          position,
          source: fromTg ? 'telegram' : 'local',
        }));
      }
    },
    onStart(item, wasQueued) {
      const fromTg = item.chatId !== undefined;
      item._wasQueued = wasQueued;
      refreshFooter(statusContext, 'Thinking');
      if (fromTg || wasQueued) {
        const line = taskNotice(wasQueued ? 'dequeued' : 'started', {
          id: item.id,
          label: truncateLabel(display(item.label)),
          source: fromTg ? 'telegram' : 'local',
        });
        log(wasQueued ? '\n' + line : line);
      }
    },
    async run(item, signal) {
      if (item.chatId !== undefined) {
        const activeRelay = telegramRuntime?.relay;
        if (!activeRelay) return { replied: false };
        const res = await activeRelay.runTask(item, signal);
        statusContext = session.getContext();
        statusUsage = session.getUsage();
        return res;
      }
      await settleBackgroundCompact(signal);
      const localRes = await runLocalTurn(item.parts, signal, {
        taskId: item.id,
        label: item.label,
        showPanelLabel: Boolean(item._wasQueued),
        inputSource: item.inputSource || 'interactive',
        planAutonomous: Boolean(item.planAutonomous),
      });
      if (localRes.replied) {
        log('');
        if (process.stderr.isTTY) {
          log(formatTurnDivider(process.stderr));
          log('');
        }
      }
      return localRes;
    },
    async onComplete(result, item) {
      if (item?.planMilestone) {
        planRunner?.onMilestoneTurnComplete?.(item, result).catch(() => {});
        return;
      }
      if (result?.autoPlanStarted && planRunner && !planRunner.running) {
        const res = await planRunner.start({ chatId: item?.chatId ?? null });
        if (res.ok) {
          log(`  ${ui.accent('▸ Auto-plan started')}  ${ui.strong(res.snapshot.title)}  ${ui.mint(planBar(res.snapshot, 40))} ${ui.muted(`(${res.snapshot.done}/${res.snapshot.total})`)}`);
          if (item?.chatId !== undefined) {
            const escHtml = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
            telegramRuntime?.relay?.sendPlanNotification?.(
              `🚀 <b>Auto-plan started:</b> ${escHtml(res.snapshot.title)}\n<code>${escHtml(planBar(res.snapshot, 40))}</code> (${res.snapshot.done}/${res.snapshot.total})`,
              { silent: true, chatId: item.chatId },
            );
          }
        }
      }
    },
    onCancel(error, item) {
      if (item?.planMilestone) planRunner?.onMilestoneTurnCancelled?.(item);
      if (item.chatId !== undefined) {
        telegramRuntime?.relay?.onTaskCancelled(error, item);
        return;
      }
      const reason = error?.message && error.message !== 'Cancelled.' ? display(error.message) : '';
      log('  ' + ui.muted(`Background task #${item.id} cancelled` + (reason ? ' · ' + reason : '.')));
      if (process.stderr.isTTY) {
        log('\n' + formatTurnDivider(process.stderr));
        log('');
      }
    },
    onError(error, item) {
      if (item?.planMilestone) planRunner?.onMilestoneTurnError?.(error, item);
      if (item.chatId !== undefined) {
        telegramRuntime?.relay?.onTaskError(error, item);
        return;
      }
      if (!rlClosed) {
        log(ui.error(`Error (task #${item.id})`) + '  ' + display(redact(error.message)));
        if (process.stderr.isTTY) {
          log('\n' + formatTurnDivider(process.stderr));
          log('');
        }
      }
    },
  }) : null;

  if (chat && turnQueue) {
    const escHtml = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    planRunner = createPlanRunner({
      workspace,
      enqueueMilestone: item => turnQueue.enqueue(item),
      removeQueuedMilestones: () => turnQueue.removePending(item => Boolean(item?.planMilestone)),
      maxTransientRetries: parsePlanMaxRetries(getConfigValue(['NEON_PLAN_MAX_RETRIES'], process.env, localEnv)),
      onStateChange() {
        syncPlanRetryFooterTimer();
        refreshFooter(statusContext, turnQueue.snapshot().busy ? currentPhase : idlePhase(), statusUsage);
      },
      onMilestoneComplete(snap, milestone) {
        log(`  ${ui.success('✓')} ${ui.accent(`Plan ${snap.done}/${snap.total} (${snap.percent}%)`)}  ${ui.muted(truncateLabel(display(milestone.text), 80))}`);
        telegramRuntime?.relay?.sendPlanNotification?.(
          `✅ <b>Plan ${snap.done}/${snap.total} (${snap.percent}%)</b>\n<code>${escHtml(planBar(snap, 40))}</code>\n${escHtml(truncateLabel(display(milestone.text), 100))}`,
          { silent: true, chatId: snap.chatId },
        );
      },
      onPlanRetry(snap, { error, attempt, maxAttempts, waitMs, milestone }) {
        const cap = Number.isFinite(maxAttempts) ? String(maxAttempts) : '∞';
        const waitLabel = formatOfflineDuration(waitMs);
        const errText = truncateLabel(display(redact(error?.message || 'Transient error')), 100);
        const stepTag = milestone ? `milestone ${milestone.stepNumber}/${milestone.totalSteps}` : `${snap.done}/${snap.total}`;
        log(`  ${ui.attention('↻')} ${ui.muted(`Plan auto-retrying ${stepTag} (${attempt}/${cap}) in ${waitLabel} · ${errText}`)}`);
        telegramRuntime?.relay?.sendPlanNotification?.(
          `↻ <b>Plan auto-retrying</b> (${attempt}/${cap} in ${escHtml(waitLabel)})\n${escHtml(errText)}`,
          { silent: true, chatId: snap.chatId },
        );
      },
      onPlanFinished(snap) {
        log(`  ${ui.success('🏁')} ${ui.strong(`Plan complete: ${snap.title}`)}  ${ui.muted(`${snap.done}/${snap.total} · ${snap.relPath}`)}`);
        pingUser(`Neon: plan complete (${snap.done}/${snap.total})`);
        telegramRuntime?.relay?.sendPlanNotification?.(
          `🏁 <b>Plan Complete: ${escHtml(snap.title)}</b>\n<code>${escHtml(planBar(snap, 40))}</code> (${snap.done}/${snap.total})\n<i>Full log saved in ${escHtml(snap.relPath)}.</i>`,
          { silent: false, chatId: snap.chatId },
        );
      },
      onPlanPaused(snap, reason) {
        log(`  ${ui.attention('⏸')} ${ui.muted(`Plan paused (${snap.done}/${snap.total} · ${snap.percent}%) · ${reason}`)}`);
        telegramRuntime?.relay?.sendPlanNotification?.(
          `⏸ <b>Plan paused</b> (${snap.done}/${snap.total} · ${snap.percent}%)\n${escHtml(reason)}`,
          { silent: false, chatId: snap.chatId },
        );
      },
    });
  }

  if (chat) {
    telegramRuntime = createTelegramRuntime({
      resolveConfig: () => resolveTelegramRuntimeConfig({ reloadEnv: true }),
      createApiImpl: token => createTelegramApi(token, { redact }),
      turnQueue,
      audit,
      onSecret(secret) {
        redact.add(secret);
        session?.addSecret?.(secret);
      },
      onStateChange() {
        if (!turnQueue?.snapshot().busy && !approvalActive) {
          refreshFooter(session.getContext(), idlePhase(), session.getUsage());
        } else {
          footer?.update(statusContext || session.getContext(), formatPhase(currentPhase), {
            effort: session.getEffort(),
            usage: statusUsage || session.getUsage(),
            backgroundJobs: session.getBackgroundJobs?.() ?? [],
            pinnedBgOutput: buildPinnedBgMeta(),
            ...reviewerStatusMeta(),
            ...telegramStatusMeta(currentPhase),
            ...planStatusMeta(),
            ...queuedStatusMeta(),
          });
        }
      },
      onPollingError(error) {
        log(ui.error('Telegram error') + '  ' + display(redact(error.message)));
      },
      relayOptions: () => ({
        session,
        audit,
        reviewer,
        redact,
        externalQueue: turnQueue,
        planRunner,
        auditDirs: [...new Set([audit.filePath ? dirname(audit.filePath) : null, defaultAuditDir({ ...localEnv, ...process.env })].filter(Boolean))],
        pricing,
        log,
        onPhase(phaseLabel, ctx, usage) {
          if (ctx) statusContext = ctx;
          if (usage) statusUsage = usage;
          refreshFooter(statusContext, phaseLabel || currentPhase, statusUsage);
        },
        createTaskPanel: (process.stderr.isTTY && process.env.TERM !== 'dumb')
          ? item => {
              const existingPlan = session.getPlan?.() ?? [];
              const activePlan = existingPlan.some(step => step.status !== 'done') ? existingPlan : [];
              return createActivityPanel({
                live,
                output: process.stderr,
                style: ui,
                rememberCollapsed: chat ? rememberCollapsed : null,
                taskId: item.id,
                label: truncateLabel(display(item.label || ''), 60),
                source: 'telegram',
                plan: activePlan,
                maxRecentSteps: 3,
              });
            }
          : null,
      }),
      pollingOptions: () => ({
        log,
        redact,
        workspace,
        auditPath: audit.enabled ? audit.filePath : null,
      }),
    });
  }

  let abortedDraft = null;
  function onInterrupt() {
    if (bgWatchClose) {
      lastIdleInterrupt = 0;
      bgWatchClose('interrupt');
      return;
    }
    if (voiceCancel) {
      lastIdleInterrupt = 0;
      voiceCancel();
      return;
    }
    if (compactCancel) {
      lastIdleInterrupt = 0;
      compactCancel();
      return;
    }
    if (resumeCancel) {
      lastIdleInterrupt = 0;
      resumeCancel();
      return;
    }
    if (approvalActive) {
      lastIdleInterrupt = 0;
      session?.clearSteer?.();
      turnQueue.cancelActive({ clearQueue: true });
      return;
    }
    if (!promptController) return;
    if (rl.line.length > 0) {
      lastIdleInterrupt = 0;
      abortedDraft = rl.line;
      promptController.abort('clear');
      return;
    }
    if (turnQueue.snapshot().busy || reviewer?.running) {
      lastIdleInterrupt = 0;
      session?.clearSteer?.();
      const { clearedQueued } = turnQueue.cancelActive({ clearQueue: true });
      reviewer?.cancel();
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
      const singleShotController = new AbortController();
      singleShotSignal = singleShotController.signal;
      pendingAutoFix = null;
      singleShotCancel = () => {
        singleShotController.abort(new CancelledError());
        reviewer?.cancel();
      };
      const onSingleSigint = () => singleShotCancel?.();
      const rawEnabled = Boolean(process.stdin.isTTY && rl);
      if (rawEnabled) {
        process.on('SIGINT', onSingleSigint);
        rl.on('SIGINT', onSingleSigint);
        try { process.stdin.setRawMode(true); process.stdin.resume(); } catch {}
      }
      try {
        await runLocalTurn([{ text: prompt }], singleShotController.signal, { inputSource, label: truncateLabel(redact(prompt), 120) });
        while (!singleShotController.signal.aborted) {
          if (reviewer.running) await reviewer.waitForIdle();
          if (!pendingAutoFix || singleShotController.signal.aborted) break;
          const nextFix = pendingAutoFix;
          pendingAutoFix = null;
          await runLocalTurn(
            [{ text: nextFix.prompt }],
            singleShotController.signal,
            {
              inputSource: 'reviewer',
              label: `Address Codex review (round ${nextFix.review.autoRound}/${nextFix.review.maxAutoRounds})`,
            },
          );
        }
      } catch (error) {
        if (isCancelled(error, singleShotController.signal)) {
          exitReason = 'cancelled';
          console.error('  ' + ui.muted('Cancelled.'));
          return;
        }
        throw error;
      } finally {
        singleShotCancel = null;
        singleShotSignal = null;
        pendingAutoFix = null;
        if (rawEnabled) {
          process.off('SIGINT', onSingleSigint);
          rl.off('SIGINT', onSingleSigint);
          try { process.stdin.setRawMode(false); } catch {}
          process.stdin.pause();
        }
      }
      return;
    }
    log(welcome(activeModel, display(workspace), session.getAutoApprove(), session.getEffort(), audit.enabled ? display(audit.filePath) : '', telegramBanner, backendInfo, reviewerBanner, readLocalVersion()));
    try {
      const startupStatsDirs = [...new Set([
        audit.filePath ? dirname(audit.filePath) : null,
        defaultAuditDir({ ...localEnv, ...process.env }),
      ].filter(Boolean))];
      const startupStats = await collectUsageStats({
        auditDirs: startupStatsDirs,
        liveUsage: session.getUsage(),
        liveModel: activeModel,
        includeLiveUsage: false,
        pricing,
      });
      log('\n' + renderMiniUsageChart(startupStats, {
        output: process.stderr,
        width: process.stderr.columns || 80,
        rows: process.stderr.rows || 24,
      }));
    } catch {}
    if (instructionsBanner) log('  ' + ui.muted(`instructions · ${display(instructionsBanner)}`));
    if (resumedSession) {
      log('  ' + ui.muted(`resumed · ${resumedSession.turnsRestored} ${resumedSession.turnsRestored === 1 ? 'turn' : 'turns'}${resumedSession.hadSummary ? ' + summary' : ''} from ${display(resumedSession.filePath)}`));
      if (resumedSession.workspaceMismatch && resumedSession.workspace) {
        log('  ' + ui.attention(`workspace · resumed session from ${display(resumedSession.workspace)} (differs from current workspace)`));
      }
      for (const warn of resumedSession.warnings || []) {
        log('  ' + ui.attention(`note · ${display(warn)}`));
      }
      if (resumedSession.plan?.length) {
        log('  ' + ui.muted(`checklist · ${resumedSession.plan.length} ${resumedSession.plan.length === 1 ? 'step' : 'steps'} restored`));
      }
      const resumedPreview = formatResumedPreview(resumedSession, { output: process.stderr });
      if (resumedPreview) log('\n' + resumedPreview);
    }
    if (process.stderr.isTTY) {
      log('');
      log(formatTurnDivider(process.stderr));
    }

    if (telegramEnabled && telegramRuntime && initialTelegramPreloaded) {
      await telegramRuntime.start({ preloaded: initialTelegramPreloaded, recordAudit: false });
    }

    while (!rlClosed) {
      if (pendingPreempt) {
        const preempt = pendingPreempt;
        preempt.handoff.resolve();
        await preempt.release.promise;
        continue;
      }
      if (!turnQueue.snapshot().busy) refreshFooter(session.getContext(), idlePhase(), session.getUsage());
      else footer?.update(statusContext, formatPhase(currentPhase), { effort: session.getEffort(), usage: statusUsage });
      if (process.stderr.isTTY && !footer?.pinned) {
        const phase = formatPhase(turnQueue.snapshot().busy ? currentPhase : idlePhase());
        log('\n' + ui.muted(statusLine(session.getContext(), {
          model: activeModel,
          effort: session.getEffort(),
          usage: session.getUsage(),
          workspace: display(workspace),
          contextLimit,
          phase,
          width: process.stderr.columns || 80,
        })));
      }
      promptController = new AbortController();
      const draftToRestore = savedDraft;
      savedDraft = null;
      let rawLine;
      try {
        const questionPromise = ask(currentPromptLabel(), promptController.signal);
        live.setPromptVisible(true);
        if (draftToRestore && draftToRestore.line) {
          rl.line = draftToRestore.line;
          rl.cursor = Math.min(draftToRestore.cursor, draftToRestore.line.length);
          rl.prompt(true);
        }
        rawLine = await questionPromise;
        const trimmedPreview = rawLine.trim();
        const queuesToBottomTray = Boolean(
          footer?.canShowQueuedTray &&
          turnQueue?.snapshot?.().busy &&
          trimmedPreview && (
            !trimmedPreview.startsWith('/') ||
            /^\/queue\s+(?!clear$)[\s\S]*\S/i.test(trimmedPreview) ||
            /^\/steer\s+[\s\S]*\S/i.test(trimmedPreview)
          ),
        );
        live.onPromptSubmitted(rawLine, { echo: !queuesToBottomTray });
      } catch (error) {
        const reason = promptController.signal.aborted ? promptController.signal.reason : null;
        promptController = null;
        const draftForAbort = abortedDraft ?? rl?.line ?? '';
        abortedDraft = null;
        // Node's rl.question abort already emits \r\n and resets rl.prevRows (and clears rl.line);
        // pass the captured draft to onPromptSubmitted(echo:false) so wrapped/multiline aborted rows clear cleanly.
        if (live.promptVisible) live.onPromptSubmitted(draftForAbort, { echo: false });
        else live.setPromptVisible(false);
        if (reason === 'preempt') {
          const preempt = pendingPreempt;
          if (preempt) {
            preempt.handoff.resolve();
            await preempt.release.promise;
          }
          continue;
        }
        if (reason === 'bg_watch') {
          await openBgWatch();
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
      const lineLower = line.toLowerCase();
      if (historyFile && lineLower !== '/exit') {
        appendPromptHistory(historyFile, line, { redact });
      }
      if (lineLower === '/exit') {
        exitReason = 'exit_command';
        turnQueue.cancelActive({ clearQueue: true });
        break;
      }
      if (lineLower === '/help') { log(helpText(process.stderr)); continue; }
      if (lineLower === '/version') {
        const ver = readLocalVersion();
        const mode = detectInstallMode();
        log(`${ui.accent('◆ Neon')}  ${ui.strong(`v${ver}`)}  ${ui.muted(`· ${mode} · node ${process.version} · ${process.platform}/${process.arch}`)}`);
        log('  ' + ui.muted(`model · ${activeModel} (${provider}) · workspace · ${display(workspace)} · /update to check releases`));
        continue;
      }
      if (lineLower === '/status') {
        const q = turnQueue.snapshot();
        const ctx = session.getContext();
        const s = audit.stats();
        log('  ' + ui.accent('Session') + '  ' + ui.muted(`v${readLocalVersion()} · ${activeModel}${provider !== 'gemini' ? ` (${provider})` : ''} · effort: ${session.getEffort()} · auto-approve: ${session.getAutoApprove() ? 'on' : 'off'}`));
        if (baseUrl) log('  ' + ui.muted(`Backend: ${display(baseUrl)}`));
        log('  ' + ui.muted(`Workspace: ${display(workspace)}`));
        if (extraDirs.length) log('  ' + ui.muted(`Read-only dirs: ${extraDirs.map(display).join(', ')}`));
        const tg = telegramRuntime?.status?.();
        if (tg?.enabled) {
          log('  ' + ui.telegram('➤ Telegram') + ui.muted(`: ${tg.banner}`));
        } else {
          log('  ' + ui.muted('Telegram: off (use /telegram on)'));
        }
        const rs = reviewer.status();
        const autoTag = rs.autoApply ? `auto-apply ≤${rs.maxAutoRounds}` : 'manual apply';
        log('  ' + ui.muted(`Reviewer: ${rs.enabled ? `${rs.backend} (${rs.mode} · ${autoTag}${rs.model ? `, ${rs.model}` : ''})${rs.running ? ' · reviewing' : ''}` : 'off (use /review or /review on)'}`));
        if (planRunner?.running) {
          const ps = planRunner.snapshot();
          log('  ' + ui.accent('Plan') + '  ' + ui.mint(`${planBar(ps, 40)} (${ps.done}/${ps.total})`) + '  ' + ui.muted(ps.title));
        }
        log('  ' + ui.muted(`Context: ${ctx.estimated ? '~' : ''}${ctx.tokens.toLocaleString('en-US')} / ${contextLimit.toLocaleString('en-US')} tokens`));
        log('  ' + ui.muted(`Usage: ${formatUsageDetail(session.getUsage())}` + (session.hasPricing ? '' : '  (set NEON_INPUT_COST_PER_M / NEON_OUTPUT_COST_PER_M for USD cost)')));
        log('  ' + ui.muted(q.active
          ? `Queue: running #${q.active.id} (${truncateLabel(display(q.active.label), 50)}) · ${q.pendingCount} queued`
          : `Queue: idle · ${q.pendingCount} queued`));
        if (s.enabled) {
          log('  ' + ui.muted(`Audit: ${s.paused ? 'paused' : 'active'} · ${s.events} events · ${s.turns} turns · ${s.shellCommands} shell (${s.shellSucceeded} ok, ${s.shellFailed} failed)`));
        }
        continue;
      }
      const statsCmd = line.match(/^\/stats(?:\s+([\s\S]+))?$/i);
      if (statsCmd) {
        let parsed;
        try {
          parsed = parseStatsArgs(statsCmd[1] || '');
        } catch (error) {
          log(ui.error('Error') + '  ' + display(error.message));
          continue;
        }
        if (audit.enabled) await audit.flush();
        const statsDirs = [...new Set([
          audit.filePath ? dirname(audit.filePath) : null,
          defaultAuditDir({ ...localEnv, ...process.env }),
        ].filter(Boolean))];
        const stats = await collectUsageStats({
          auditDirs: statsDirs,
          liveUsage: session.getUsage(),
          liveModel: activeModel,
          includeLiveUsage: !audit.enabled || audit.paused,
          pricing,
        });
        log(renderUsageChart(stats, {
          ...parsed,
          output: process.stderr,
          width: process.stderr.columns || 80,
          version: readLocalVersion(),
        }));
        continue;
      }
      if (lineLower === '/cancel') {
        session?.clearSteer?.();
        const { cancelledActive, clearedQueued } = turnQueue.cancelActive({ clearQueue: true });
        const cancelledReview = Boolean(reviewer?.cancel());
        const hadPendingPlanRetry = Boolean(planRunner?.snapshot?.()?.retrying);
        const cancelledPlanRetry = hadPendingPlanRetry
          ? Boolean(planRunner?.pause('Plan execution paused (pending retry cancelled). Run /plan run to resume.'))
          : false;
        if (!cancelledActive && !clearedQueued && !cancelledReview && !cancelledPlanRetry) {
          log('  ' + ui.muted('Nothing is running.'));
        } else {
          if (cancelledReview && !cancelledActive) log('  ' + ui.muted('Cancelled active review.'));
          if (clearedQueued) log('  ' + ui.muted(`Cleared ${clearedQueued} queued ${clearedQueued === 1 ? 'instruction' : 'instructions'}.`));
        }
        continue;
      }
      const queueCmd = line.match(/^\/queue(?:\s+([\s\S]+))?$/i);
      if (queueCmd) {
        const rawArg = (queueCmd[1] || '').trim();
        const arg = rawArg.toLowerCase();
        if (arg === 'clear') {
          const cleared = turnQueue.clearPending();
          log(cleared
            ? ui.success('✓') + ` Cleared ${cleared} queued ${cleared === 1 ? 'instruction' : 'instructions'}.`
            : '  ' + ui.muted('No queued instructions.'));
          continue;
        }
        if (rawArg) {
          reviewer?.notifyUserActivity();
          busyInputMode = 'steer';
          turnQueue.enqueue({ label: rawArg, parts: [{ text: rawArg }], inputSource: 'interactive' });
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
            if (entry.title === 'Shell command') {
              log(formatShellCommand(entry.content, { maxLength, expandId: entry.id }).text);
            } else {
              log('  ' + ui.muted(`▸ ${entry.title}  (/expand ${entry.id})`));
            }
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
      const telegramCmd = line.match(/^\/telegram(?:\s+([\s\S]+))?$/i);
      if (telegramCmd) {
        const parsed = parseTelegramCommand(telegramCmd[1] || '');
        if (parsed.action === 'invalid') {
          log(ui.error('Error') + '  Use /telegram [on|off|status].');
          continue;
        }
        if (parsed.action === 'status') {
          const tg = telegramRuntime.status();
          if (tg.enabled) {
            log('  ' + ui.telegram('➤ Telegram') + '  ' + ui.success('connected') + '  ' + ui.muted(tg.banner));
          } else {
            const cfg = await resolveTelegramRuntimeConfig({ reloadEnv: true });
            const hint = cfg.token
              ? 'token configured · use /telegram on to connect'
              : 'set TELEGRAM_BOT_TOKEN in env or .env, then run /telegram on';
            log('  ' + ui.muted(`Telegram: off (${hint})`));
          }
          continue;
        }
        if (parsed.action === 'on') {
          try {
            const res = await telegramRuntime.start({ recordAudit: true });
            if (!res.ok) {
              log(ui.attention('Telegram') + '  ' + display(redact(res.error || 'Unable to start Telegram.')));
            } else if (res.alreadyRunning) {
              log('  ' + ui.telegram('➤ Telegram') + '  ' + ui.muted(`already connected (${res.status.banner}).`));
            } else {
              log(ui.success('✓') + ' ' + ui.telegram('Telegram connected:') + ' ' + res.status.banner);
              if (res.status.setupMode) {
                log('  ' + ui.attention('⚠') + ' ' + ui.muted('Setup mode: TELEGRAM_ALLOWED_USERS is empty — message your bot to get your user ID.'));
              }
            }
          } catch (error) {
            log(ui.error('Telegram error') + '  ' + display(redact(error.message)));
          }
          continue;
        }
        if (parsed.action === 'off') {
          try {
            const res = await telegramRuntime.stop({ reason: 'command', recordAudit: true });
            if (!res.ok) {
              log(ui.attention('Telegram') + '  ' + display(redact(res.error || 'Unable to stop Telegram.')));
            } else if (res.alreadyStopped) {
              log('  ' + ui.muted('Telegram is already off.'));
            } else {
              const notes = [];
              if (res.cancelledActive) notes.push('cancelled active Telegram task');
              if (res.removedQueued > 0) notes.push(`removed ${res.removedQueued} queued Telegram ${res.removedQueued === 1 ? 'task' : 'tasks'}`);
              const suffix = notes.length ? ` · ${notes.join(' · ')}` : '';
              log(ui.success('✓') + ` Telegram disconnected${res.prevBotTag ? ` (${res.prevBotTag})` : ''}${suffix}.`);
            }
          } catch (error) {
            log(ui.error('Telegram error') + '  ' + display(redact(error.message)));
          }
          continue;
        }
      }
      const reviewCmd = line.match(/^\/review(?:\s+([\s\S]+))?$/i);
      if (reviewCmd) {
        const rest = (reviewCmd[1] || '').trim();
        const [subRaw, argRaw] = rest ? rest.split(/\s+/) : [];
        const sub = (subRaw || '').toLowerCase();
        const arg = (argRaw || '').toLowerCase();
        if (sub === 'status') {
          const rs = reviewer.status();
          const autoDesc = rs.autoApply ? `auto-apply ≤${rs.maxAutoRounds}` : 'manual apply';
          const stateLabel = rs.enabled ? ui.success(`${rs.backend} (${rs.mode} · ${autoDesc})`) : ui.muted('off');
          log('  ' + ui.accent('Reviewer') + '  ' + stateLabel + (rs.model ? '  ' + ui.muted(`model: ${rs.model}`) : ''));
          log('  ' + ui.muted(`${rs.running ? 'reviewing…' : 'idle'} · ${rs.reviewCount} ${rs.reviewCount === 1 ? 'review' : 'reviews'} · ${rs.pendingTurns} unreviewed ${rs.pendingTurns === 1 ? 'turn' : 'turns'}${rs.threadId ? ` · thread ${rs.threadId.slice(0, 8)}` : ''}${rs.lastReview ? ` · last: ${rs.lastReview.verdict.toUpperCase()}` : ''}`));
          continue;
        }
        if (sub === 'auto' || sub === 'auto-apply') {
          if (!arg) {
            const rs = reviewer.status();
            log('  ' + ui.muted(`Reviewer auto-handoff: ${rs.autoApply ? `on (${rs.autoApplyLevel || 'issues'}, max ${rs.maxAutoRounds} rounds)` : 'off'}. Use /review auto on|off|issues|all.`));
            continue;
          }
          try {
            const next = reviewer.setAutoApply(arg);
            log(ui.success('✓') + (next.autoApply
              ? ` Reviewer auto-handoff enabled (${next.autoApplyLevel || 'issues'}, max ${next.maxAutoRounds} rounds).`
              : ' Reviewer auto-handoff disabled (use /review apply manually).'));
          } catch (error) {
            log(ui.error('Error') + '  ' + error.message);
          }
          continue;
        }
        if (sub === 'rounds' || sub === 'max-rounds') {
          if (!argRaw) {
            const rs = reviewer.status();
            log('  ' + ui.muted(`Max auto-review rounds: ${rs.maxAutoRounds}. Use /review rounds <1-10>.`));
            continue;
          }
          try {
            const next = reviewer.setMaxAutoRounds(argRaw);
            log(ui.success('✓') + ` Max auto-review rounds set to ${next.maxAutoRounds}.`);
          } catch (error) {
            log(ui.error('Error') + '  ' + error.message);
          }
          continue;
        }
        if (sub === 'on' || sub === 'off' || sub === 'codex' || sub === 'api' || sub === 'changes' || sub === 'always' || sub === 'manual') {
          const next = reviewer.setMode(sub);
          log(ui.success('✓') + (next.enabled
            ? ` Reviewer (${next.backend}) enabled (mode: ${next.mode} · ${next.autoApply ? `auto-apply ${next.autoApplyLevel || 'issues'} ≤${next.maxAutoRounds}` : 'manual apply'}).`
            : ' Reviewer disabled (you can still run /review manually anytime).'));
          continue;
        }
        if (sub === 'reset') {
          reviewer.reset();
          log(ui.success('✓') + ' Reviewer thread reset.');
          continue;
        }
        if (sub === 'apply') {
          const prompt = reviewer.buildApplyPrompt();
          if (!prompt) {
            log('  ' + ui.muted('No reviewer feedback available yet. Run /review first.'));
            continue;
          }
          turnQueue.enqueue({ label: 'Apply Codex reviewer feedback', parts: [{ text: prompt }], inputSource: 'interactive' });
          continue;
        }
        reviewer.reviewNow({ focus: rest }).catch(() => {});
        continue;
      }
      const planCmd = line.match(/^\/plan(?:\s+([\s\S]+))?$/i);
      if (planCmd) {
        const { action, arg } = parsePlanCommand(planCmd[1] || '');
        if (action === 'status') {
          const plan = await readPlanFile(workspace);
          const snap = planRunner?.snapshot();
          const autoMode = session.getAutoPlan?.() ?? 'on';
          if (!plan) {
            log('  ' + ui.muted(`No plan found at ${defaultPlanRelPath}. Run /plan <goal> to draft one · auto-plan: ${autoMode}.`));
          } else {
            const stateLabel = snap?.running
              ? ui.success('running')
              : snap?.paused
                ? ui.attention('paused')
                : plan.completed
                  ? ui.success('completed')
                  : ui.muted('ready');
            log(`  ${ui.accent('Plan')}  ${ui.strong(plan.title)}  ${ui.muted('·')} ${stateLabel}  ${ui.mint(planBar(plan, 40))} ${ui.muted(`(${plan.done}/${plan.total}) · auto-plan: ${autoMode}`)}`);
            for (const m of plan.milestones.slice(0, 14)) {
              const mark = m.status === 'done'
                ? ui.success('✓')
                : m.status === 'skipped'
                  ? ui.muted('–')
                  : m.status === 'in_progress'
                    ? ui.accent('▸')
                    : ui.muted('○');
              const label = m.status === 'done' || m.status === 'skipped' ? ui.muted(m.text) : m.text;
              log(`    ${mark} ${truncateLabel(display(label), 90)}`);
            }
            if (plan.milestones.length > 14) {
              log('    ' + ui.muted(`… +${plan.milestones.length - 14} more in ${defaultPlanRelPath}`));
            }
            log('  ' + ui.muted(snap?.running
              ? 'Use /plan pause to pause after the current milestone.'
              : plan.completed
                ? 'All milestones done. Use /plan clear or /plan <new goal>.'
                : 'Use /plan run to execute autonomously, /plan edit <note> to refine, or /review to critique.'));
          }
          continue;
        }
        if (action === 'auto') {
          if (!arg) {
            const cur = session.getAutoPlan?.() ?? 'on';
            const desc = cur === 'on'
              ? 'automatically creates & runs .neon/plan.md when you approve multi-step proposals'
              : cur === 'ask'
                ? 'asks with clickable options before creating & running an auto-plan'
                : 'disabled (agent executes directly unless you run /plan)';
            log('  ' + ui.accent('Auto-plan') + '  ' + ui.strong(cur) + '  ' + ui.muted(`· ${desc} · /plan auto [${autoPlanModes.join('|')}]`));
            continue;
          }
          const parsed = normalizeAutoPlanMode(arg, null);
          if (!parsed) {
            log(ui.error('Error') + `  Invalid auto-plan mode "${display(arg)}". Use /plan auto [${autoPlanModes.join('|')}].`);
            continue;
          }
          session.setAutoPlan?.(parsed);
          log(ui.success('✓') + ` Auto-plan set to ${ui.strong(parsed)}.`);
          continue;
        }
        if (action === 'pause') {
          const wasRunning = planRunner?.pause();
          log(wasRunning
            ? ui.attention('⏸') + ' Plan paused (will stop after the current milestone). Use /plan run to resume.'
            : '  ' + ui.muted('No plan is currently running.'));
          continue;
        }
        if (action === 'clear') {
          planRunner?.pause();
          const removed = await clearPlanFile(workspace);
          await planRunner?.refresh();
          log(removed
            ? ui.success('✓') + ` Cleared ${defaultPlanRelPath}.`
            : '  ' + ui.muted(`No plan file found at ${defaultPlanRelPath}.`));
          continue;
        }
        if (action === 'run') {
          const res = await planRunner.start();
          if (!res.ok) {
            const msg = res.reason === 'already_running'
              ? `Plan is already running (${res.snapshot.done}/${res.snapshot.total} · ${res.snapshot.percent}%).`
              : res.reason === 'missing'
                ? `No plan found at ${defaultPlanRelPath}. Use /plan <goal> to draft one first.`
                : res.reason === 'empty'
                  ? `Plan at ${defaultPlanRelPath} has no checkbox milestones (- [ ] ...).`
                  : `Plan "${res.snapshot.title}" is already 100% complete!`;
            log('  ' + ui.muted(msg));
            continue;
          }
          log(`  ${ui.accent('▸ Plan started')}  ${ui.strong(res.snapshot.title)}  ${ui.mint(planBar(res.snapshot, 40))} ${ui.muted(`(${res.snapshot.done}/${res.snapshot.total})`)}`);
          continue;
        }
        if (action === 'edit') {
          if (!arg) {
            log('  ' + ui.muted('Usage: /plan edit <requested changes>'));
            continue;
          }
          const existing = await readPlanFile(workspace);
          if (!existing) {
            log('  ' + ui.muted(`No plan found at ${defaultPlanRelPath}. Use /plan <goal> to create one.`));
            continue;
          }
          turnQueue.enqueue({
            label: `Edit plan: ${truncateLabel(sanitizeValue(redact(arg)), 60)}`,
            parts: [{ text: buildPlanEditPrompt({ note: arg }) }],
            inputSource: 'interactive',
          });
          continue;
        }
        // action === 'draft'
        const existing = await readPlanFile(workspace);
        turnQueue.enqueue({
          label: arg ? `Draft plan: ${truncateLabel(sanitizeValue(redact(arg)), 60)}` : 'Draft action plan',
          parts: [{ text: buildPlanDraftPrompt({ goal: arg, existingPlan: existing }) }],
          inputSource: 'interactive',
        });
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
            log('  ' + ui.muted(`session ${s.sessionId.slice(0, 8)} · ${s.events} events · ${s.turns} turns · ${s.toolCalls} tools · ${s.shellCommands} shell (${s.shellSucceeded} ok, ${s.shellFailed} failed)${s.filesChanged ? ` · ${s.filesChanged} file changes` : ''} · ${s.annotations} tags`));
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
          const st = audit.stats();
          if (st.paused) {
            log(ui.error('Paused') + '  Audit logging is paused — run /audit on before tagging.');
            continue;
          }
          const targetTurnId = st.lastCompletedTurnId ?? st.lastTurnId;
          const recorded = audit.record('turn.annotation', { turnId: targetTurnId, label, note: note || null }, targetTurnId !== null ? { turnId: targetTurnId } : {});
          if (!recorded) {
            log(ui.error('Error') + '  Could not record audit annotation.');
            continue;
          }
          try {
            if (typeof audit.flush === 'function') await audit.flush({ strict: true });
          } catch (error) {
            log(ui.error('Error') + '  Failed to save audit annotation: ' + display(redact(error.message)));
            continue;
          }
          log(ui.success('✓') + ` Tagged ${targetTurnId !== null ? 'turn #' + targetTurnId : 'session'} as "${display(label)}"${note ? ' · ' + display(note) : ''}.`);
          continue;
        }
        if (sub === 'export') {
          let format = 'trajectories';
          let outPath = null;
          const validFormats = new Set(['trajectories', 'shell', 'edit-steps', 'preference']);
          const firstArg = (argsList[0] || '').toLowerCase();
          if (validFormats.has(firstArg)) {
            format = firstArg;
            outPath = argsList.slice(1).join(' ').trim() || null;
          } else if (argsList.length) {
            outPath = argsList.join(' ').trim();
          }
          const targetOut = outPath || defaultExportPath(audit.filePath, format);
          try {
            await audit.flush({ strict: true });
            const exported = await exportAuditFile(audit.filePath, { format, outputPath: targetOut });
            const warnings = [];
            if (exported.tornLines) warnings.push(`${exported.tornLines} torn JSONL ${exported.tornLines === 1 ? 'line' : 'lines'} skipped`);
            if (exported.skippedFiles?.length) warnings.push(`${exported.skippedFiles.length} unreadable ${exported.skippedFiles.length === 1 ? 'file' : 'files'} skipped`);
            const warnText = warnings.length ? ` (warning: ${warnings.join('; ')})` : '';
            log(ui.success('✓') + ` Exported ${exported.count} ${exported.format} ${exported.count === 1 ? 'record' : 'records'} to ${display(exported.outputPath)}${warnText}`);
          } catch (error) {
            log(ui.error('Error') + '  ' + display(redact(error.message)));
          }
          continue;
        }
        log(ui.error('Error') + '  Use /audit [status|on|off|tag <label> [note]|export [trajectories|shell|edit-steps|preference] [path]].');
        continue;
      }
      const compactCmd = line.match(/^\/compact(?:\s+([\s\S]+))?$/i);
      if (compactCmd) {
        if (turnQueue.snapshot().busy) {
          log(ui.attention('Busy') + '  Wait for the active task to finish (or /cancel it) before running /compact.');
          continue;
        }
        const focus = (compactCmd[1] || '').trim();
        const compactController = new AbortController();
        compactCancel = () => compactController.abort(new CancelledError('Compaction cancelled.'));
        let restoreCompactKeys = null;
        if (process.stdin.isTTY) {
          rl?.pauseInput?.();
          const onCompactKey = (_text, key) => {
            if ((key?.ctrl && key?.name === 'c') || (key?.name === 'escape' && !key.ctrl && !key.shift)) {
              compactCancel?.();
            }
          };
          try { process.stdin.setRawMode(true); process.stdin.resume(); } catch {}
          process.stdin.on('keypress', onCompactKey);
          restoreCompactKeys = () => {
            process.stdin.off('keypress', onCompactKey);
            try { process.stdin.setRawMode(false); } catch {}
            process.stdin.pause();
            rl?.resumeInput?.();
          };
        }
        const progress = beginProgress('Summarizing earlier messages', session.getContext());
        try {
          const res = await session.compactNow({ focus, signal: compactController.signal });
          progress.stop();
          statusContext = session.getContext();
          statusUsage = session.getUsage();
          refreshFooter(statusContext, idlePhase(), statusUsage);
          if (res.compacted) {
            const savedPct = res.before > 0 ? Math.max(0, Math.round((1 - res.after / res.before) * 100)) : 0;
            log(ui.success('✓') + ` Context compacted · ${res.before.toLocaleString('en-US')} → ${res.after.toLocaleString('en-US')} tokens (-${savedPct}%)`);
          } else if (res.reason === 'empty') {
            log('  ' + ui.muted('Conversation is empty — nothing to compact.'));
          } else if (res.reason === 'already_compact') {
            log('  ' + ui.muted(`Conversation is already compacted (${res.before.toLocaleString('en-US')} tokens).`));
          } else {
            log('  ' + ui.muted(`Summary was not smaller than current history (${res.before.toLocaleString('en-US')} → ${res.after.toLocaleString('en-US')} tokens); kept original history.`));
          }
        } catch (error) {
          progress.stop();
          refreshFooter(session.getContext(), idlePhase(), session.getUsage());
          if (isCancelled(error, compactController.signal)) {
            log('  ' + ui.muted('Compaction cancelled.'));
          } else {
            log(ui.error('Error') + '  ' + display(redact(error.message)));
          }
        } finally {
          compactCancel = null;
          restoreCompactKeys?.();
        }
        continue;
      }
      if (line.toLowerCase() === '/clear' || line.toLowerCase() === '/reset') {
        const clearScreen = line.toLowerCase() === '/clear';
        if (planRunner?.running) {
          planRunner.pause('Plan execution paused (conversation cleared). Run /plan run to resume.');
        }
        turnQueue.cancelActive({ clearQueue: true });
        await turnQueue.waitForIdle();
        compressionNotice = null;
        collapsedStore.length = 0;
        session.resetContext();
        reviewer.reset();
        statusContext = session.getContext();
        bgExitCoalescer.clear();
        if (clearScreen) live.clearScreen();
        refreshFooter(statusContext, idlePhase(), session.getUsage());
        log(ui.success('✓') + (clearScreen ? ' Screen & conversation cleared.' : ' Conversation cleared.'));
        continue;
      }
      const resumeCmd = line.match(/^\/resume(?:\s+([\s\S]+))?$/i);
      if (resumeCmd) {
        const arg = (resumeCmd[1] || '').trim();
        const lower = arg.toLowerCase();
        const resumeAuditDirs = [...new Set([
          audit.filePath ? dirname(audit.filePath) : null,
          defaultAuditDir({ ...localEnv, ...process.env }),
        ].filter(Boolean))];
        const excludeFile = audit.enabled ? audit.filePath : null;

        const fetchResumeList = async ({ allWorkspaces = false } = {}) => {
          if (audit.enabled) await audit.flush();
          if (allWorkspaces) {
            const list = await listAuditSessions({ auditDirs: resumeAuditDirs, workspace: null, excludeFile, limit: 10 });
            return { list, allWorkspaces: true };
          }
          const wsList = await listAuditSessions({ auditDirs: resumeAuditDirs, workspace, excludeFile, limit: 10 });
          if (wsList.length) return { list: wsList, allWorkspaces: false };
          const anyList = await listAuditSessions({ auditDirs: resumeAuditDirs, workspace: null, excludeFile, limit: 10 });
          return { list: anyList, allWorkspaces: true };
        };

        const renderResumeList = (list, { allWorkspaces = false } = {}) => {
          const header = allWorkspaces ? 'Recent sessions (all workspaces)' : 'Recent sessions (this workspace)';
          log('  ' + ui.accent(header));
          for (const [i, item] of list.entries()) {
            const when = formatRelativeTime(item.updatedAt || item.startedAt);
            const turnLabel = `${item.turns} ${item.turns === 1 ? 'turn' : 'turns'}${item.hadSummary ? ' + summary' : ''}`;
            const meta = [
              item.shortId,
              when,
              turnLabel,
              ...(item.model ? [item.model] : []),
              ...(allWorkspaces && item.workspace ? [display(item.workspace)] : []),
            ].join(' · ');
            log('  ' + ui.accent(`${i + 1})`) + ' ' + ui.muted(meta));
            const preview = item.lastPrompt || item.firstPrompt;
            if (preview) {
              log('     ' + truncateLabel(display(preview), Math.max(40, (process.stderr.columns || 80) - 8)));
            }
          }
        };

        const applyResumed = loaded => {
          compressionNotice = null;
          collapsedStore.length = 0;
          session.resumeSession(loaded);
          reviewer.reset();
          if (loaded.reviewerThreadId) {
            reviewer.setThreadId(loaded.reviewerThreadId);
          }
          statusContext = session.getContext();
          statusUsage = session.getUsage();
          refreshFooter(statusContext, idlePhase(), statusUsage);
          const shortId = String(loaded.sessionId || '').slice(0, 8) || display(loaded.filePath);
          const turnLabel = `${loaded.turnsRestored} ${loaded.turnsRestored === 1 ? 'turn' : 'turns'}${loaded.hadSummary ? ' + summary' : ''}`;
          log(ui.success('✓') + ` Resumed session ${shortId} · ${turnLabel} · ~${statusContext.tokens.toLocaleString('en-US')} tokens`);
          if (loaded.workspaceMismatch && loaded.workspace) {
            log('  ' + ui.attention(`workspace · resumed session from ${display(loaded.workspace)} (differs from current workspace)`));
          }
          for (const warn of loaded.warnings || []) {
            log('  ' + ui.attention(`note · ${display(warn)}`));
          }
          if (loaded.plan?.length) {
            log('  ' + ui.muted(`checklist · ${loaded.plan.length} ${loaded.plan.length === 1 ? 'step' : 'steps'} restored`));
          }
          if (loaded.reviewerThreadId) {
            log('  ' + ui.muted(`reviewer · restored Codex thread ${loaded.reviewerThreadId.slice(0, 8)}`));
          }
          const resumedPreview = formatResumedPreview(loaded, { output: process.stderr });
          if (resumedPreview) {
            log('\n' + resumedPreview);
            if (process.stderr.isTTY) log(formatTurnDivider(process.stderr));
          } else if (loaded.lastPrompt) {
            log('  ' + ui.muted(`last prompt · "${truncateLabel(display(loaded.lastPrompt), 96)}"`));
          }
        };

        if (lower === 'list' || lower === 'ls' || lower === 'all') {
          const { list, allWorkspaces } = await fetchResumeList({ allWorkspaces: lower === 'all' });
          if (!list.length) {
            log('  ' + ui.muted('No previous sessions found to resume.'));
            continue;
          }
          lastListedSessions = list;
          renderResumeList(list, { allWorkspaces });
          log('  ' + ui.muted('Use /resume <number|id|latest|file> to load a session.'));
          continue;
        }

        if (turnQueue.snapshot().busy) {
          log(ui.attention('Busy') + '  Wait for the active task to finish (or /cancel it) before running /resume. (Use /resume list to browse.)');
          continue;
        }

        try {
          let target = arg;
          if (!arg) {
            const { list, allWorkspaces } = await fetchResumeList({ allWorkspaces: false });
            if (!list.length) {
              log('  ' + ui.muted('No previous sessions found to resume.'));
              continue;
            }
            lastListedSessions = list;
            renderResumeList(list, { allWorkspaces });
            const pickController = new AbortController();
            resumeCancel = () => pickController.abort(new CancelledError('Resume cancelled.'));
            let picked = '';
            try {
              const pickPrompt = ui.attention('Resume') + ' ' + ui.muted(`[1-${list.length}, latest, or Enter to cancel]`) + ' ';
              live.setPromptVisible(true);
              picked = await ask(pickPrompt, pickController.signal);
              live.setPromptVisible(false);
            } catch (error) {
              live.setPromptVisible(false);
              if (isCancelled(error, pickController.signal) || pickController.signal.aborted) {
                log('  ' + ui.muted('Resume cancelled.'));
                continue;
              }
              throw error;
            } finally {
              resumeCancel = null;
            }
            const choice = picked.trim();
            if (!choice || /^(?:q|quit|cancel|n|no)$/i.test(choice)) {
              log('  ' + ui.muted('Resume cancelled.'));
              continue;
            }
            target = choice;
          }

          let resolvedTarget = target;
          let selectedSessionId = null;
          if (/^#?\d+$/.test(target)) {
            const idx = Number(target.replace(/^#/, ''));
            if (!lastListedSessions.length) {
              const { list } = await fetchResumeList({ allWorkspaces: false });
              lastListedSessions = list;
            }
            if (idx < 1 || idx > lastListedSessions.length) {
              log(ui.error('Error') + `  Session #${idx} not found (available: 1-${lastListedSessions.length || 0}). Run /resume list.`);
              continue;
            }
            resolvedTarget = lastListedSessions[idx - 1].filePath;
            selectedSessionId = lastListedSessions[idx - 1].sessionId || null;
          }

          const loaded = await loadAuditSessionContext(resolvedTarget, {
            auditDirs: resumeAuditDirs,
            workspace,
            excludeFile,
            ...(selectedSessionId ? { sessionId: selectedSessionId } : {}),
          });
          applyResumed(loaded);
        } catch (error) {
          log(ui.error('Error') + '  ' + display(redact(error.message)));
        }
        continue;
      }
      const steerCmd = line.match(/^\/steer(?:\s+([\s\S]+))?$/i);
      if (steerCmd) {
        const note = (steerCmd[1] || '').trim();
        if (!note) {
          log('  ' + ui.muted('Use /steer <guidance> while a task is running to inject instructions before the next round.'));
          continue;
        }
        if (!turnQueue.snapshot().busy) {
          log('  ' + ui.muted('No active task to steer right now — send your message normally.'));
          continue;
        }
        session.steer(note);
        if (!footer?.canShowQueuedTray) {
          log('  ' + ui.accent('🧭 Steering queued') + '  ' + ui.muted(truncateLabel(display(note), 90)));
        }
        continue;
      }
      if (/^\/undo$/i.test(line)) {
        if (turnQueue.snapshot().busy) {
          log('  ' + ui.muted('Wait for the active task to finish (or press Esc / /cancel) before running /undo.'));
          continue;
        }
        const undone = await session.undoLastTurn();
        if (!undone.undone) {
          log('  ' + ui.muted(undone.error || 'Nothing to undo — no file edits from this session are on the undo stack.'));
          continue;
        }
        const summary = undone.files.map(f => `${f.action} ${display(f.path)}`).join(', ');
        log(ui.success('✓') + ` Reverted turn #${undone.turnId}: ${summary}`);
        continue;
      }
      const bgCmd = line.match(/^\/bg(?:\s+(\S+)(?:\s+(\S+)(?:\s+(\S+))?)?)?$/i);
      if (bgCmd) {
        const sub = (bgCmd[1] || 'list').toLowerCase();
        const arg = bgCmd[2] || '';
        const arg2 = bgCmd[3] || '';
        if (sub === 'list' || sub === 'ls') {
          const jobs = session.getBackgroundJobs();
          if (!jobs.length) {
            log('  ' + ui.muted('No background processes tracked in this session.'));
            continue;
          }
          const w = Math.max(40, (process.stderr.columns || 80) - 2);
          for (const j of jobs) {
            const pinTag = pinnedBgJobId === j.id ? ' ' + ui.accent('[pinned]') : '';
            log(formatBackgroundJobLine(j, { width: w, style: ui }) + '  ' + ui.muted(`(${j.id} · pid ${j.pid ?? '?'})`) + pinTag);
            if (j.training?.active) {
              const chartLine = formatTrainingSparklineLine(j.training, { width: w, style: ui });
              if (chartLine) log(chartLine);
            }
          }
          log('  ' + ui.muted('Tip: /bg watch [id] (or Ctrl+O) for fullscreen live output · /bg pin [id] for inline tail'));
          continue;
        }
        if (sub === 'watch' || sub === 'tail' || sub === 'follow' || sub === 'attach') {
          await openBgWatch(arg || null);
          continue;
        }
        if (sub === 'unpin') {
          if (!pinnedBgJobId) {
            log('  ' + ui.muted('No background process output is currently pinned.'));
          } else {
            const prevId = pinnedBgJobId;
            setPinnedBgJob(null);
            log(ui.success('✓') + ` Unpinned inline output for ${prevId} (process continues in the background).`);
          }
          continue;
        }
        if (sub === 'pin') {
          if (arg && (arg.toLowerCase() === 'off' || arg.toLowerCase() === 'none')) {
            if (pinnedBgJobId) {
              const prevId = pinnedBgJobId;
              setPinnedBgJob(null);
              log(ui.success('✓') + ` Unpinned inline output for ${prevId}.`);
            } else {
              log('  ' + ui.muted('No background process output is currently pinned.'));
            }
            continue;
          }
          const jobs = session.getBackgroundJobs();
          if (!jobs.length) {
            log('  ' + ui.muted('No background processes tracked in this session.'));
            continue;
          }
          let targetRef = arg;
          let maxLines = arg2 ? Number(arg2) : pinnedBgMaxLines;
          if (!targetRef) {
            targetRef = jobs.find(j => j.status === 'running')?.id || jobs[0].id;
          }
          try {
            const info = setPinnedBgJob(targetRef, maxLines);
            log(ui.success('✓') + ` Pinned live output for ${info.id} (${pinnedBgMaxLines} lines · Ctrl+O for fullscreen · /bg unpin to hide).`);
          } catch (err) {
            log(ui.error('Error') + '  ' + display(err.message));
          }
          continue;
        }
        if (sub === 'clear') {
          bgExitCoalescer.clear();
          const cleared = session.clearFinishedBackgroundJobs();
          if (pinnedBgJobId && !session.getBackgroundJobs().some(j => j.id === pinnedBgJobId)) {
            setPinnedBgJob(null);
          }
          refreshFooter(session.getContext(), turnQueue.snapshot().busy ? currentPhase : idlePhase(), session.getUsage());
          log(cleared
            ? ui.success('✓') + ` Cleared ${cleared} finished background ${cleared === 1 ? 'process' : 'processes'}.`
            : '  ' + ui.muted('No finished background processes to clear.'));
          continue;
        }
        if (sub === 'logs' || sub === 'log') {
          const jobs = session.getBackgroundJobs();
          const targetRef = arg || (jobs.length === 1 ? jobs[0].id : '');
          if (!targetRef) {
            log('  ' + ui.muted('Use /bg logs <jobId|pid> (run /bg to see job IDs).'));
            continue;
          }
          const tailLines = arg2 && Number.isFinite(Number(arg2)) ? Number(arg2) : 40;
          try {
            const info = session.getBackgroundJobLogs(targetRef, { tailLines });
            const elapsed = formatElapsedClock((info.endedAt || Date.now()) - info.startedAt);
            log(`  ${ui.accent(info.id)}  ${ui.muted(`pid ${info.pid ?? '?'} · ${info.status} · [${elapsed}]`)}`);
            log(display(redact(info.output)));
          } catch (err) {
            log(ui.error('Error') + '  ' + display(err.message));
          }
          continue;
        }
        if (sub === 'stop' || sub === 'kill') {
          if (!arg) {
            log('  ' + ui.muted('Use /bg stop <jobId|pid> (run /bg to see job IDs).'));
            continue;
          }
          try {
            const stopped = session.stopBackgroundJob(arg);
            log(ui.success('✓') + ` Stopped ${stopped.id} (pid ${stopped.pid ?? '?'}).`);
          } catch (err) {
            log(ui.error('Error') + '  ' + display(err.message));
          }
          continue;
        }
        log(ui.error('Error') + '  Use /bg [list|watch [id]|pin [id] [lines]|unpin|logs <id>|stop <id>|clear].');
        continue;
      }
      const updateCmd = line.match(/^\/update(?:\s+(check|apply))?$/i);
      if (updateCmd) {
        const mode = (updateCmd[1] || 'check').toLowerCase();
        try {
          log('  ' + ui.muted('Checking upstream release…'));
          const info = await checkForUpdate();
          log(formatUpdateCheckTerminal(info, ui, { showHint: mode !== 'apply' }));
          if (mode === 'apply') {
            if (info.status !== 'update_available') {
              log('  ' + ui.muted('Already on the latest version.'));
            } else {
              let printedNonTty = false;
              let res;
              try {
                res = await applyUpdate(info, {
                  onProgress(prog) {
                    const line = formatDownloadProgressBar({ ...prog, style: ui, width: process.stderr.columns || 80 });
                    if (live.canLiveRender) {
                      live.setLiveBlock([line]);
                    } else if (!printedNonTty && prog.stage === 'downloading') {
                      printedNonTty = true;
                      log(line);
                    }
                  },
                });
              } finally {
                if (live.canLiveRender) live.clearLiveBlock();
              }
              if (res.applied) {
                log(ui.success('✓') + ` ${res.detail}${res.restartRequired ? ' Restart neon to run the new version.' : ''}`);
              } else {
                log('  ' + ui.muted(res.detail));
              }
            }
          }
        } catch (err) {
          log(ui.error('Error') + '  ' + display(redact(err.message)));
        }
        continue;
      }
      const effortCmd = line.match(/^\/effort(?:\s+(\S+))?$/i);
      if (effortCmd) {
        const arg = effortCmd[1]?.toLowerCase();
        if (!arg) {
          log('Effort level: ' + ui.strong(session.getEffort()) + ' ' + ui.muted('(' + effortLevels.join(', ') + ')'));
          continue;
        }
        if (!effortLevels.includes(arg)) {
          log(ui.error('Error') + '  Use /effort [' + effortLevels.join('|') + ']' + '.');
          continue;
        }
        session.setEffort(arg);
        log(ui.success('✓') + ' Effort level set to ' + arg + '.');
        continue;
      }
      const autoCmd = line.match(/^\/auto(?:\s+(\S+))?$/i);
      if (autoCmd) {
        const arg = autoCmd[1]?.toLowerCase();
        if (arg && arg !== 'on' && arg !== 'off') {
          log(ui.error('Error') + '  Use /auto, /auto on, or /auto off.');
          continue;
        }
        const next = session.setAutoApprove(arg ? arg === 'on' : !session.getAutoApprove());
        log(ui.success('✓') + (next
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
          if (!turnQueue.snapshot().busy) refreshFooter(session.getContext(), 'Recording');
          const parts = await microphone(Number(voice[1] ?? 10), { rl, signal: voiceController.signal, emit: log });
          reviewer?.notifyUserActivity();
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
      reviewer?.notifyUserActivity();
      if (turnQueue.snapshot().busy && busyInputMode === 'steer') {
        session.steer(line);
        if (!footer?.canShowQueuedTray) {
          log('  ' + ui.accent('🧭 Steering queued') + '  ' + ui.muted(truncateLabel(display(line), 80) + '  · Tab + Enter to queue instead'));
        }
        continue;
      }
      busyInputMode = 'steer';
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
    if (planRetryFooterTimer) {
      clearInterval(planRetryFooterTimer);
      planRetryFooterTimer = null;
    }
    if (planRunner) {
      planRunner.pause();
    }
    if (telegramRuntime) {
      await telegramRuntime.stop({ reason: 'shutdown', recordAudit: false, force: true });
    }
    if (turnQueue) {
      turnQueue.cancelActive({ clearQueue: true });
      await turnQueue.waitForIdle();
    }
    session.bgCompactor.cancel();
    bgExitCoalescer.clear();
    bgWatchClose?.('exit');
    if (pinnedBgUnsub) { pinnedBgUnsub(); pinnedBgUnsub = null; }
    if (pinnedBgTimer) { clearTimeout(pinnedBgTimer); pinnedBgTimer = null; }
    const stillRunningBg = session.getBackgroundJobs?.({ includeFinished: false }) ?? [];
    session.detachBackgroundJobs?.();
    reviewer?.cancel();
    await reviewer?.waitForIdle();
    const finalEnv = audit.enabled ? await captureEnvironment(workspace).catch(() => null) : null;
    await audit.close({
      exitReason,
      usage: session.getUsage(),
      ...(finalEnv?.git ? { finalGit: finalEnv.git } : {}),
    });
    live.close();
    rl?.close();
    footer?.close();
    if (stillRunningBg.length && process.stderr.isTTY) {
      console.error('  ' + ui.muted(`${stillRunningBg.length} background ${stillRunningBg.length === 1 ? 'process remains' : 'processes remain'} running (detached).`));
    }
  }
}

main().catch(error => { console.error(ui.error('Error') + '  ' + display(error.message)); process.exitCode = 1; });
