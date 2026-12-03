import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { CancelledError, getConfigValue, isCancelled, truncateLabel } from './agent.mjs';

export const reviewerBackends = ['off', 'codex', 'api'];
export const reviewModes = ['changes', 'always', 'manual'];
export const reviewAutoApplyLevels = ['issues', 'all'];
export const defaultMaxAutoRounds = 3;

export function parseReviewerBackend(value) {
  const normalized = String(value ?? '').trim().toLowerCase();
  if (!normalized || /^(?:0|false|no|off|none)$/.test(normalized)) return 'off';
  if (normalized === 'codex' || normalized === 'api') return normalized;
  throw Error('Invalid reviewer backend. Use codex, api, or off.');
}

export function parseReviewMode(value) {
  const normalized = String(value ?? '').trim().toLowerCase();
  if (!reviewModes.includes(normalized)) {
    throw Error('Invalid review mode. Use ' + reviewModes.join(', ') + '.');
  }
  return normalized;
}

export function parseReviewAutoApply(value) {
  if (typeof value === 'boolean') return value;
  const normalized = String(value ?? '').trim().toLowerCase();
  if (/^(?:1|true|yes|on)$/.test(normalized)) return true;
  if (/^(?:0|false|no|off)$/.test(normalized)) return false;
  throw Error('Invalid auto-apply value. Use on, off, issues, or all.');
}

export function parseReviewAutoApplyLevel(value) {
  const normalized = String(value ?? '').trim().toLowerCase();
  if (normalized === 'issues' || normalized === 'all') return normalized;
  if (normalized === 'suggestions' || normalized === 'issues+suggestions') return 'all';
  throw Error('Invalid auto-apply level. Use issues or all.');
}

export function parseReviewMaxRounds(value) {
  const n = Number(String(value ?? '').trim());
  if (!Number.isInteger(n) || n < 1 || n > 10) {
    throw Error('Invalid max auto-review rounds. Use an integer from 1 to 10.');
  }
  return n;
}

export function resolveReviewerConfig({
  reviewerFlag = undefined,
  reviewerModelFlag = undefined,
  reviewModeFlag = undefined,
  autoApplyFlag = undefined,
  autoApplyLevelFlag = undefined,
  maxAutoRoundsFlag = undefined,
  codexBinFlag = undefined,
  env = process.env,
  localEnv = {},
} = {}) {
  const rawBackend = reviewerFlag !== undefined
    ? reviewerFlag
    : getConfigValue(['NEON_REVIEWER'], env, localEnv);
  const backend = rawBackend ? parseReviewerBackend(rawBackend) : 'off';

  const rawMode = reviewModeFlag !== undefined
    ? reviewModeFlag
    : getConfigValue(['NEON_REVIEW_MODE'], env, localEnv);
  const mode = rawMode ? parseReviewMode(rawMode) : 'changes';

  const rawAutoApply = autoApplyFlag !== undefined
    ? autoApplyFlag
    : getConfigValue(['NEON_REVIEW_AUTO_APPLY'], env, localEnv);
  const autoApply = rawAutoApply !== undefined && rawAutoApply !== ''
    ? parseReviewAutoApply(rawAutoApply)
    : true;

  const rawAutoApplyLevel = autoApplyLevelFlag !== undefined
    ? autoApplyLevelFlag
    : getConfigValue(['NEON_REVIEW_AUTO_APPLY_LEVEL'], env, localEnv);
  const autoApplyLevel = rawAutoApplyLevel !== undefined && rawAutoApplyLevel !== ''
    ? parseReviewAutoApplyLevel(rawAutoApplyLevel)
    : 'issues';

  const rawMaxRounds = maxAutoRoundsFlag !== undefined
    ? maxAutoRoundsFlag
    : getConfigValue(['NEON_REVIEW_MAX_ROUNDS'], env, localEnv);
  const maxAutoRounds = rawMaxRounds !== undefined && rawMaxRounds !== ''
    ? parseReviewMaxRounds(rawMaxRounds)
    : defaultMaxAutoRounds;

  const model = (reviewerModelFlag?.trim() || getConfigValue(['NEON_REVIEWER_MODEL'], env, localEnv) || '');
  const codexBin = (codexBinFlag?.trim() || getConfigValue(['NEON_CODEX_BIN'], env, localEnv) || 'codex');

  return {
    backend,
    enabled: backend !== 'off',
    mode,
    autoApply,
    autoApplyLevel,
    maxAutoRounds,
    model,
    codexBin,
  };
}

function extractItemText(item) {
  if (!item || typeof item !== 'object') return '';
  if (typeof item.text === 'string' && item.text.trim()) return item.text;
  if (Array.isArray(item.content)) {
    const parts = [];
    for (const part of item.content) {
      if (typeof part === 'string' && part) parts.push(part);
      else if (typeof part?.text === 'string' && part.text) parts.push(part.text);
    }
    return parts.join('\n');
  }
  return '';
}

export function parseCodexJsonl(stdout) {
  let threadId = null;
  let usage = null;
  const messages = [];
  const errors = [];

  for (const rawLine of String(stdout ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.startsWith('{')) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (!event || typeof event !== 'object') continue;

    const candidateThreadId = event.thread_id || event.session_id || event.thread?.id;
    if (typeof candidateThreadId === 'string' && candidateThreadId.trim()) {
      threadId = candidateThreadId.trim();
    }

    if (event.type === 'item.completed' && event.item) {
      const itemType = String(event.item.type || '');
      if (itemType === 'agent_message' || itemType === 'message') {
        const text = extractItemText(event.item);
        if (text) messages.push(text);
      }
    } else if (event.type === 'turn.completed' && event.usage && typeof event.usage === 'object') {
      usage = event.usage;
    } else if (event.type === 'error' || event.type === 'turn.failed') {
      const msg = event.message || event.error?.message;
      if (typeof msg === 'string' && msg.trim()) errors.push(msg.trim());
    }
  }

  return {
    threadId,
    text: messages.length ? messages.at(-1) : '',
    usage,
    errors,
  };
}

export function parseReviewVerdict(rawText) {
  const raw = String(rawText ?? '').trim();
  if (!raw) {
    return { verdict: 'comment', body: '', raw: '' };
  }
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < Math.min(lines.length, 4); i++) {
    const m = lines[i].trim().match(/^(?:#+\s*)?(?:\*\*|`+)?VERDICT(?:\*\*)?\s*:\s*(LGTM|SUGGESTIONS|ISSUES)\b(?:\*\*|`+)?[:\s—–-]*(.*)$/i);
    if (m) {
      const verdict = m[1].toLowerCase();
      const trailing = m[2].trim();
      const rest = [
        ...lines.slice(0, i),
        ...(trailing ? [trailing] : []),
        ...lines.slice(i + 1),
      ].join('\n').trim();
      return { verdict, body: rest || trailing || m[1].toUpperCase(), raw };
    }
  }
  return { verdict: 'comment', body: raw, raw };
}

function truncateBlock(text, maxChars) {
  const str = String(text ?? '');
  if (str.length <= maxChars) return str;
  return str.slice(0, maxChars) + `\n...[truncated; ${str.length} chars total]`;
}

function formatTurnForReview(turn, { maxDiffBudget = 40000 } = {}) {
  const lines = [];
  lines.push(`### Turn #${turn.turnId ?? '?'}`);
  lines.push(`**User instruction:**\n${truncateBlock(turn.userText || '(no text)', 4000)}`);

  if (Array.isArray(turn.steps) && turn.steps.length) {
    lines.push('\n**Agent actions:**');
    for (const step of turn.steps.slice(0, 40)) {
      lines.push(`- ${step}`);
    }
    if (turn.steps.length > 40) {
      lines.push(`- ...(${turn.steps.length - 40} more actions)`);
    }
  }

  let usedDiff = 0;
  if (Array.isArray(turn.fileChanges) && turn.fileChanges.length) {
    lines.push('\n**Workspace file changes:**');
    for (const batch of turn.fileChanges) {
      if (batch.command) {
        lines.push(`Command: \`${truncateLabel(batch.command, 140)}\``);
      } else if (batch.tool) {
        lines.push(`Tool: \`${batch.tool}\``);
      }
      if (batch.git?.commitChanged) {
        lines.push(`Git HEAD changed: ${batch.git.commitBefore?.slice(0, 8) || 'none'} -> ${batch.git.commitAfter?.slice(0, 8) || 'none'}`);
      }
      for (const file of batch.files || []) {
        const meta = [];
        if (file.binary) meta.push('binary');
        if (file.redacted) meta.push('protected/redacted');
        if (file.tooLarge) meta.push('large');
        const suffix = meta.length ? ` (${meta.join(', ')})` : '';
        lines.push(`- \`${file.path}\` [${file.change}]${suffix}`);
        if (file.diff && usedDiff < maxDiffBudget) {
          const remaining = maxDiffBudget - usedDiff;
          const chunk = truncateBlock(file.diff, Math.min(remaining, 16000));
          usedDiff += chunk.length;
          lines.push('```diff\n' + chunk.replace(/\n$/, '') + '\n```');
        }
      }
    }
  }

  if (Array.isArray(turn.shellOutputs) && turn.shellOutputs.length) {
    lines.push('\n**Verification / shell outputs:**');
    for (const entry of turn.shellOutputs.slice(0, 6)) {
      lines.push(`Command: \`${truncateLabel(entry.command || '', 120)}\` (exit ${entry.exitCode ?? '?'})`);
      if (entry.output) {
        lines.push('```text\n' + truncateBlock(entry.output, 1000).replace(/\n$/, '') + '\n```');
      }
    }
  }

  if (turn.finalReply) {
    lines.push(`\n**Agent final reply:**\n${truncateBlock(turn.finalReply, 5000)}`);
  }

  return lines.join('\n');
}

export function buildReviewPrompt({
  workspace,
  primaryModel = '',
  turns = [],
  focus = '',
  isInitial = false,
  maxTotalChars = 100_000,
} = {}) {
  const sections = [];

  if (isInitial) {
    sections.push([
      'You are an independent senior code reviewer participating in a live coding session alongside Neon Relay.',
      `Workspace: ${workspace || '.'}` + (primaryModel ? ` | Primary agent: ${primaryModel}` : ''),
      'You have read-only access to the workspace. Inspect files directly whenever needed to verify claims, check callers, or spot edge cases, but do not attempt edits.',
      'This thread persists across turns; future prompts will give you incremental deltas of subsequent turns.',
      '',
      'Response format:',
      '- Start with exactly one header line: `VERDICT: LGTM`, `VERDICT: SUGGESTIONS`, or `VERDICT: ISSUES`.',
      '- `LGTM`: changes are solid and well-verified (reply in 1-2 short sentences).',
      '- `SUGGESTIONS`: no blocking bugs, only concise optional improvements.',
      '- `ISSUES`: concrete bugs, regressions, edge cases, security/safety flaws, or unverified claims.',
      '- Cite `path:line` when referencing code. Keep feedback crisp, direct, and actionable.',
    ].join('\n'));
  }

  if (turns.length) {
    const perTurnDiffBudget = Math.max(8000, Math.floor(60000 / Math.max(1, turns.length)));
    sections.push(
      (isInitial ? '## Session activity so far\n\n' : '## New activity since your last review\n\n') +
      turns.map(turn => formatTurnForReview(turn, { maxDiffBudget: perTurnDiffBudget })).join('\n\n---\n\n'),
    );
  } else if (!isInitial) {
    sections.push('No new agent turns occurred since your last review. Re-examine the current workspace state as requested.');
  }

  if (focus && String(focus).trim()) {
    sections.push(`## Requested focus\n${String(focus).trim()}`);
  }

  sections.push(isInitial
    ? 'Please review the work above.'
    : 'Please review this update in context of our ongoing session.');

  return truncateBlock(sections.join('\n\n'), maxTotalChars);
}

export async function runCodexExec({
  codexBin = 'codex',
  workspace,
  prompt,
  threadId = null,
  model = '',
  timeoutMs = 180_000,
  signal = null,
  onProgress = null,
} = {}) {
  const start = performance.now();
  const outFile = join(tmpdir(), `neon-codex-review-${randomUUID()}.txt`);
  const args = threadId
    ? [
        'exec', 'resume',
        '--skip-git-repo-check',
        '--json',
        '-c', 'sandbox_mode="read-only"',
        '-o', outFile,
        ...(model ? ['-m', model] : []),
        threadId,
        '-',
      ]
    : [
        'exec',
        '-s', 'read-only',
        '-C', workspace,
        '--skip-git-repo-check',
        '--json',
        '-o', outFile,
        ...(model ? ['-m', model] : []),
        '-',
      ];

  try {
    const result = await new Promise((resolveRun, rejectRun) => {
      if (signal?.aborted) {
        rejectRun(new CancelledError('Review cancelled.'));
        return;
      }
      const child = spawn(codexBin, args, {
        cwd: workspace,
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      const maxCaptureBytes = 4 * 1024 * 1024;
      let stdout = '';
      let stderr = '';
      let settled = false;
      let timedOut = false;
      let killTimer = null;

      const finish = (err, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutTimer);
        clearTimeout(killTimer);
        signal?.removeEventListener('abort', onAbort);
        if (err) rejectRun(err);
        else resolveRun(value);
      };

      const terminate = () => {
        try { child.kill('SIGTERM'); } catch {}
        killTimer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch {}
        }, 1500);
        killTimer.unref?.();
      };

      const onAbort = () => {
        terminate();
        finish(new CancelledError('Review cancelled.'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      const timeoutTimer = setTimeout(() => {
        timedOut = true;
        terminate();
      }, timeoutMs);
      timeoutTimer.unref?.();

      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      let lineBuf = '';
      const emitProgressLine = rawLine => {
        if (!onProgress) return;
        const trimmed = rawLine.trim();
        if (!trimmed || trimmed[0] !== '{') return;
        let event;
        try { event = JSON.parse(trimmed); } catch { return; }
        if (!event || typeof event !== 'object') return;
        const item = event.item;
        if (event.type === 'item.started' && item) {
          const cmd = item.command || item.cmd || item.tool_name || '';
          if (cmd) {
            onProgress({ type: 'tool', detail: truncateLabel(String(cmd), 60) });
          } else if (item.type === 'reasoning') {
            onProgress({ type: 'reasoning', detail: 'analyzing changes' });
          }
        } else if (event.type === 'item.completed' && item) {
          if (item.type === 'command_execution' && item.command) {
            onProgress({ type: 'tool', detail: truncateLabel(String(item.command), 60) });
          } else if (item.type === 'reasoning') {
            const text = extractItemText(item);
            if (text) onProgress({ type: 'reasoning', detail: truncateLabel(text, 60) });
          }
        }
      };
      child.stdout.on('data', chunk => {
        if (stdout.length < maxCaptureBytes) stdout += chunk;
        if (onProgress) {
          lineBuf += chunk;
          let nl;
          while ((nl = lineBuf.indexOf('\n')) !== -1) {
            emitProgressLine(lineBuf.slice(0, nl));
            lineBuf = lineBuf.slice(nl + 1);
          }
        }
      });
      child.stderr.on('data', chunk => {
        if (stderr.length < maxCaptureBytes) stderr += chunk;
      });
      child.stdin.on('error', () => {});

      child.once('error', error => {
        if (error.code === 'ENOENT') {
          finish(Error(`Codex CLI ("${codexBin}") was not found in PATH. Install Codex CLI or pass --codex-bin.`));
          return;
        }
        finish(error);
      });

      child.once('close', (code, sig) => {
        if (signal?.aborted) {
          finish(new CancelledError('Review cancelled.'));
          return;
        }
        if (timedOut) {
          finish(Error(`Codex reviewer timed out after ${Math.round(timeoutMs / 1000)}s.`));
          return;
        }
        finish(null, { code, sig, stdout, stderr });
      });

      child.stdin.end(String(prompt ?? ''));
    });

    const parsed = parseCodexJsonl(result.stdout);
    let fileText = '';
    try {
      fileText = (await readFile(outFile, 'utf8')).trim();
    } catch {}

    const text = fileText || parsed.text || '';
    if (result.code !== 0 && !text) {
      const detail = parsed.errors.join('; ') || result.stderr.trim() || `exit ${result.code ?? result.sig ?? 'unknown'}`;
      throw Error(`Codex reviewer failed: ${truncateLabel(detail, 240)}`);
    }
    if (!text) {
      throw Error('Codex reviewer returned an empty response.');
    }

    return {
      text,
      threadId: parsed.threadId || threadId || null,
      usage: parsed.usage || null,
      durationMs: Math.round(performance.now() - start),
    };
  } finally {
    await unlink(outFile).catch(() => {});
  }
}

export function formatReviewVerdictBadge(verdict) {
  if (verdict === 'lgtm') return '✓ LGTM';
  if (verdict === 'suggestions') return '💡 Suggestions';
  if (verdict === 'issues') return '⚠ Issues found';
  return 'Review';
}

export function createSessionReviewer({
  workspace,
  primaryModel = '',
  backend = 'off',
  mode = 'changes',
  autoApply = true,
  autoApplyLevel = 'issues',
  maxAutoRounds = defaultMaxAutoRounds,
  model = '',
  codexBin = 'codex',
  audit = null,
  redact = s => s,
  runCodexImpl = runCodexExec,
  runApiReviewImpl = null,
  onStateChange = null,
  onReviewStart = null,
  onReviewProgress = null,
  onReviewComplete = null,
  onReviewError = null,
  canAutoApply = null,
  onAutoApply = null,
} = {}) {
  let activeBackend = parseReviewerBackend(backend);
  let activeMode = parseReviewMode(mode);
  let activeAutoApply = parseReviewAutoApply(autoApply);
  let activeAutoApplyLevel = parseReviewAutoApplyLevel(autoApplyLevel);
  let activeMaxAutoRounds = parseReviewMaxRounds(maxAutoRounds);
  let activeModel = String(model || '');
  let threadId = null;
  let apiReviewHistory = [];
  let reviewCounter = 0;
  let autoRound = 0;
  let userEpoch = 0;
  let running = false;
  let activeController = null;
  let lastReview = null;
  let pendingTurns = [];
  let recentTurns = [];
  let chain = Promise.resolve();

  function notifyUserActivity() {
    userEpoch += 1;
    autoRound = 0;
  }

  function recordTurn(turnSummary, meta = {}) {
    if (!turnSummary || typeof turnSummary !== 'object') return;
    const fromReviewer = meta.inputSource === 'reviewer';
    if (!fromReviewer) autoRound = 0;

    const entry = {
      ...turnSummary,
      ...(meta.chatId !== undefined ? { chatId: meta.chatId } : {}),
      ...(meta.inputSource !== undefined ? { inputSource: meta.inputSource } : {}),
    };
    pendingTurns.push(entry);
    if (pendingTurns.length > 20) pendingTurns = pendingTurns.slice(-20);
    recentTurns.push(entry);
    if (recentTurns.length > 10) recentTurns = recentTurns.slice(-10);

    if (activeBackend === 'off' || activeMode === 'manual') return;

    const hasFileChanges = Number(turnSummary.filesChangedCount) > 0;
    if (fromReviewer) {
      // Only re-review a reviewer-triggered turn when Neon actually edited files.
      // If Neon evaluated reviewer feedback and made no changes, stop the loop cleanly.
      if (!hasFileChanges) {
        autoRound = 0;
        return;
      }
    } else {
      const shouldTrigger = activeMode === 'always' || (activeMode === 'changes' && hasFileChanges);
      if (!shouldTrigger) return;
    }

    scheduleReview({
      trigger: 'auto',
      chatId: meta.chatId ?? null,
    });
  }

  function scheduleReview({ focus = '', trigger = 'manual', chatId = null } = {}) {
    const task = chain.then(() => executeReview({ focus, trigger, chatId }));
    chain = task.catch(() => {});
    return task;
  }

  async function executeReview({ focus = '', trigger = 'manual', chatId = null } = {}) {
    if (trigger === 'auto' && activeBackend === 'off') return null;

    const effectiveBackend = activeBackend === 'api' ? 'api' : 'codex';
    const turnsToSend = pendingTurns.length ? pendingTurns.splice(0, pendingTurns.length) : [];
    const effectiveTurns = turnsToSend.length
      ? turnsToSend
      : (!threadId && !apiReviewHistory.length ? recentTurns.slice(-3) : []);

    if (trigger === 'auto' && !effectiveTurns.length) return null;

    const reviewId = ++reviewCounter;
    const reviewEpoch = userEpoch;
    const turnIds = effectiveTurns.map(t => t.turnId).filter(id => id !== undefined && id !== null);
    const effectiveChatId = chatId ?? effectiveTurns.at(-1)?.chatId ?? null;
    const wasResumed = effectiveBackend === 'api' ? apiReviewHistory.length > 0 : Boolean(threadId);
    const reviewStart = performance.now();

    const controller = new AbortController();
    activeController = controller;
    running = true;
    onStateChange?.();

    const meta = turnIds.length ? { turnId: turnIds.at(-1) } : {};
    audit?.record('review.request', {
      reviewId,
      backend: effectiveBackend,
      model: activeModel || null,
      trigger,
      turnIds,
      focus: focus || null,
      resumed: wasResumed,
      threadId: effectiveBackend === 'codex' ? threadId : null,
    }, meta);

    onReviewStart?.({
      reviewId,
      backend: effectiveBackend,
      model: activeModel || null,
      trigger,
      turnIds,
      focus,
      resumed: wasResumed,
      chatId: effectiveChatId,
    });

    let review = null;
    let autoPrompt = null;

    try {
      const prompt = buildReviewPrompt({
        workspace,
        primaryModel,
        turns: effectiveTurns,
        focus,
        isInitial: effectiveBackend === 'api' ? true : !wasResumed,
      });

      let res;
      let resumedUsed = wasResumed;
      if (effectiveBackend === 'api') {
        if (typeof runApiReviewImpl !== 'function') {
          throw Error('API reviewer backend is not configured in this session.');
        }
        const historySection = apiReviewHistory.length
          ? '## Previous review verdicts in this session\n' + apiReviewHistory.slice(-4).map(h => `- Review #${h.reviewId} (${h.verdict.toUpperCase()}): ${truncateLabel(h.body, 300)}`).join('\n') + '\n\n'
          : '';
        res = await runApiReviewImpl({
          prompt: historySection + prompt,
          model: activeModel,
          signal: controller.signal,
        });
      } else {
        const handleProgress = progress => {
          onReviewProgress?.({
            reviewId,
            backend: effectiveBackend,
            turnIds,
            chatId: effectiveChatId,
            ...progress,
          });
        };
        try {
          res = await runCodexImpl({
            codexBin,
            workspace,
            prompt,
            threadId,
            model: activeModel,
            signal: controller.signal,
            onProgress: handleProgress,
          });
        } catch (error) {
          if (wasResumed && !isCancelled(error, controller.signal) && !controller.signal.aborted) {
            // If resuming an expired/unavailable Codex thread fails, fall back once to a fresh thread.
            threadId = null;
            resumedUsed = false;
            const fallbackTurns = recentTurns.slice(-5);
            const freshPrompt = buildReviewPrompt({
              workspace,
              primaryModel,
              turns: fallbackTurns,
              focus,
              isInitial: true,
            });
            res = await runCodexImpl({
              codexBin,
              workspace,
              prompt: freshPrompt,
              threadId: null,
              model: activeModel,
              signal: controller.signal,
              onProgress: handleProgress,
            });
          } else {
            throw error;
          }
        }
      }

      if (effectiveBackend === 'codex' && res.threadId) threadId = res.threadId;
      const safeRaw = redact(res.text);
      const parsed = parseReviewVerdict(safeRaw);
      const durationMs = res.durationMs ?? Math.round(performance.now() - reviewStart);
      if (effectiveBackend === 'api') {
        apiReviewHistory.push({ reviewId, verdict: parsed.verdict, body: parsed.body });
        if (apiReviewHistory.length > 8) apiReviewHistory = apiReviewHistory.slice(-8);
      }

      review = {
        reviewId,
        ts: new Date().toISOString(),
        backend: effectiveBackend,
        model: activeModel || null,
        trigger,
        turnIds,
        focus: focus || null,
        resumed: resumedUsed,
        threadId: effectiveBackend === 'codex' ? threadId : null,
        verdict: parsed.verdict,
        body: parsed.body,
        rawText: parsed.raw,
        usage: res.usage || null,
        durationMs,
        chatId: effectiveChatId,
        autoApplied: false,
        autoRound: 0,
        maxAutoRounds: activeMaxAutoRounds,
        autoLimitReached: false,
      };

      const verdictEligibleForAuto =
        parsed.verdict === 'issues' ||
        (activeAutoApplyLevel === 'all' && parsed.verdict === 'suggestions');

      if (parsed.verdict === 'lgtm') {
        autoRound = 0;
      } else if (
        verdictEligibleForAuto &&
        parsed.body &&
        activeBackend !== 'off' &&
        activeAutoApply &&
        typeof onAutoApply === 'function' &&
        userEpoch === reviewEpoch &&
        !controller.signal.aborted
      ) {
        if (autoRound >= activeMaxAutoRounds) {
          review.autoLimitReached = true;
          review.autoRound = autoRound;
        } else if (!canAutoApply || canAutoApply(review) !== false) {
          autoRound += 1;
          review.autoApplied = true;
          review.autoRound = autoRound;
          autoPrompt = buildApplyPrompt(review, {
            auto: true,
            round: autoRound,
            maxRounds: activeMaxAutoRounds,
          });
        }
      }

      lastReview = review;

      audit?.record('review.result', {
        reviewId,
        backend: effectiveBackend,
        model: activeModel || null,
        trigger,
        turnIds,
        focus: focus || null,
        resumed: resumedUsed,
        threadId: effectiveBackend === 'codex' ? threadId : null,
        verdict: review.verdict,
        text: review.rawText,
        usage: review.usage,
        durationMs,
        autoApplied: review.autoApplied,
        autoRound: review.autoRound || null,
        autoLimitReached: review.autoLimitReached,
      }, meta);
    } catch (error) {
      // Put unreviewed turns back if the review failed or was cancelled.
      if (turnsToSend.length) {
        pendingTurns = [...turnsToSend, ...pendingTurns].slice(-20);
      }
      const cancelled = isCancelled(error, controller.signal) || controller.signal.aborted;
      const durationMs = Math.round(performance.now() - reviewStart);
      audit?.record('review.error', {
        reviewId,
        backend: effectiveBackend,
        model: activeModel || null,
        trigger,
        turnIds,
        cancelled,
        error: error.message,
        durationMs,
      }, meta);
      onReviewError?.(error, { reviewId, trigger, turnIds, cancelled, chatId: effectiveChatId });
      if (trigger === 'manual') throw error;
      return null;
    } finally {
      if (activeController === controller) {
        activeController = null;
        running = false;
        onStateChange?.();
      }
    }

    // Deliver the review card/message first, then hand off to Neon if auto-apply triggered.
    try {
      await onReviewComplete?.(review);
    } catch {}

    if (review.autoApplied && autoPrompt) {
      if (userEpoch !== reviewEpoch || controller.signal.aborted) {
        autoRound = Math.max(0, autoRound - 1);
        review.autoApplied = false;
      } else {
        try {
          const accepted = await onAutoApply(review, autoPrompt);
          if (accepted === false) {
            autoRound = Math.max(0, autoRound - 1);
            review.autoApplied = false;
          }
        } catch {
          autoRound = Math.max(0, autoRound - 1);
          review.autoApplied = false;
        }
      }
    }

    return review;
  }

  function setMode(next) {
    const normalized = String(next ?? '').trim().toLowerCase();
    const prevBackend = activeBackend;
    const prevMode = activeMode;
    if (normalized === 'off' || normalized === 'none') {
      activeBackend = 'off';
    } else if (normalized === 'on' || normalized === 'codex') {
      activeBackend = 'codex';
    } else if (normalized === 'api') {
      activeBackend = 'api';
    } else if (reviewModes.includes(normalized)) {
      if (activeBackend === 'off') activeBackend = 'codex';
      activeMode = normalized;
    } else {
      throw Error('Use on, off, codex, api, changes, always, or manual.');
    }
    if (prevBackend !== activeBackend || prevMode !== activeMode) {
      audit?.record('session.setting', {
        key: 'reviewer',
        previous: { backend: prevBackend, mode: prevMode, autoApply: activeAutoApply, autoApplyLevel: activeAutoApplyLevel, maxAutoRounds: activeMaxAutoRounds },
        value: { backend: activeBackend, mode: activeMode, autoApply: activeAutoApply, autoApplyLevel: activeAutoApplyLevel, maxAutoRounds: activeMaxAutoRounds },
      });
      onStateChange?.();
    }
    return status();
  }

  function setAutoApply(next) {
    const normalized = typeof next === 'string' ? next.trim().toLowerCase() : null;
    if (normalized === 'issues' || normalized === 'all' || normalized === 'suggestions' || normalized === 'issues+suggestions') {
      const level = parseReviewAutoApplyLevel(normalized);
      const prevApply = activeAutoApply;
      const prevLevel = activeAutoApplyLevel;
      activeAutoApply = true;
      activeAutoApplyLevel = level;
      if (prevApply !== activeAutoApply || prevLevel !== activeAutoApplyLevel) {
        audit?.record('session.setting', {
          key: 'reviewer.autoApply',
          previous: { enabled: prevApply, level: prevLevel },
          value: { enabled: activeAutoApply, level: activeAutoApplyLevel },
        });
        onStateChange?.();
      }
      return status();
    }
    const parsed = parseReviewAutoApply(next);
    const prev = activeAutoApply;
    activeAutoApply = parsed;
    if (prev !== activeAutoApply) {
      audit?.record('session.setting', {
        key: 'reviewer.autoApply',
        previous: prev,
        value: activeAutoApply,
      });
      onStateChange?.();
    }
    return status();
  }

  function setAutoApplyLevel(next) {
    const parsed = parseReviewAutoApplyLevel(next);
    const prev = activeAutoApplyLevel;
    activeAutoApplyLevel = parsed;
    if (prev !== activeAutoApplyLevel) {
      audit?.record('session.setting', {
        key: 'reviewer.autoApplyLevel',
        previous: prev,
        value: activeAutoApplyLevel,
      });
      onStateChange?.();
    }
    return status();
  }

  function setMaxAutoRounds(next) {
    const parsed = parseReviewMaxRounds(next);
    const prev = activeMaxAutoRounds;
    activeMaxAutoRounds = parsed;
    if (prev !== activeMaxAutoRounds) {
      audit?.record('session.setting', {
        key: 'reviewer.maxAutoRounds',
        previous: prev,
        value: activeMaxAutoRounds,
      });
      onStateChange?.();
    }
    return status();
  }

  function buildApplyPrompt(review = lastReview, { auto = false, round = null, maxRounds = activeMaxAutoRounds } = {}) {
    if (!review || !review.body) return null;
    const roundTag = auto && round ? `, auto-review round ${round}/${maxRounds}` : '';
    const reviewerName = review.backend === 'api' ? 'API reviewer' : 'Codex';
    return [
      `An independent code reviewer (${reviewerName}) reviewed our recent changes (verdict: ${review.verdict.toUpperCase()}${roundTag}) and provided the following feedback:`,
      '',
      review.body,
      '',
      'Evaluate each point critically by inspecting the cited code yourself:',
      '- If feedback is valid and worthwhile (real bugs, regressions, edge cases, safety issues, or clear improvements), make the necessary changes and run relevant verification.',
      '- If a point is inaccurate, already handled, out of scope, or not worth changing, do not make unnecessary edits—briefly explain why you skipped it.',
      '- Keep your reply concise, summarizing what you fixed and anything you declined.',
    ].join('\n');
  }

  function cancel() {
    userEpoch += 1;
    if (activeController) {
      activeController.abort(new CancelledError('Review cancelled.'));
      return true;
    }
    return false;
  }

  function reset() {
    cancel();
    threadId = null;
    apiReviewHistory = [];
    autoRound = 0;
    pendingTurns = [];
    recentTurns = [];
    lastReview = null;
    onStateChange?.();
  }

  async function waitForIdle() {
    await chain;
  }

  function status() {
    return {
      enabled: activeBackend !== 'off',
      backend: activeBackend,
      mode: activeMode,
      autoApply: activeAutoApply,
      autoApplyLevel: activeAutoApplyLevel,
      autoRound,
      maxAutoRounds: activeMaxAutoRounds,
      model: activeModel || null,
      codexBin,
      running,
      threadId,
      pendingTurns: pendingTurns.length,
      reviewCount: reviewCounter,
      lastReview,
    };
  }

  function setThreadId(nextId) {
    threadId = nextId ? String(nextId).trim() : null;
    return threadId;
  }

  return {
    recordTurn,
    notifyUserActivity,
    reviewNow: (opts = {}) => {
      autoRound = 0;
      return scheduleReview({ ...opts, trigger: 'manual' });
    },
    setMode,
    setAutoApply,
    setAutoApplyLevel,
    setMaxAutoRounds,
    setThreadId,
    buildApplyPrompt,
    cancel,
    reset,
    waitForIdle,
    status,
    get enabled() { return activeBackend !== 'off'; },
    get running() { return running; },
    get lastReview() { return lastReview; },
  };
}
