import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { appendFile, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { arch, homedir, platform, release } from 'node:os';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';

export const auditSchemaVersion = 'neon.audit.v1';
export const trajectorySchemaVersion = 'neon.training.trajectory.v1';
export const shellStepSchemaVersion = 'neon.training.shell-step.v1';

const secretPatterns = [
  [/AIza[0-9A-Za-z_-]{35}/g, '[redacted]'],
  [/ghp_[0-9A-Za-z]{36}/g, '[redacted]'],
  [/github_pat_[0-9A-Za-z_]{20,}/g, '[redacted]'],
  [/sk-(?:proj-)?[0-9A-Za-z_-]{20,}/g, '[redacted]'],
  [/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{20,}/gi, '$1[redacted]'],
  [/\b(x-goog-api-key\s*[:=]\s*)[^\s'"]+/gi, '$1[redacted]'],
  [/\b\d{6,14}:[A-Za-z0-9_-]{30,}\b/g, '[redacted]'],
];

export function defaultAuditDir(env = process.env) {
  const fromEnv = env.NEON_AUDIT_DIR?.trim();
  return fromEnv ? resolve(fromEnv) : join(homedir(), '.neon', 'audit');
}

function formatTimestampForFilename(date) {
  const pad = n => String(n).padStart(2, '0');
  return [
    date.getUTCFullYear(),
    pad(date.getUTCMonth() + 1),
    pad(date.getUTCDate()),
  ].join('-') + '_' + [
    pad(date.getUTCHours()),
    pad(date.getUTCMinutes()),
    pad(date.getUTCSeconds()),
  ].join('-') + 'Z';
}

function isDisabledString(value) {
  return /^(?:0|false|no|off|none)$/i.test(String(value).trim());
}

export function resolveAuditTarget({
  auditFlag,
  noAudit = false,
  env = process.env,
  sessionId = randomUUID(),
  now = new Date(),
} = {}) {
  const shortId = sessionId.slice(0, 8);
  const filename = `${formatTimestampForFilename(now)}_${shortId}.jsonl`;

  if (noAudit) return { enabled: false, filePath: null, sessionId };

  if (auditFlag !== undefined) {
    const trimmed = String(auditFlag).trim();
    if (!trimmed || isDisabledString(trimmed)) {
      return { enabled: false, filePath: null, sessionId };
    }
    const target = resolve(trimmed);
    const ext = extname(target).toLowerCase();
    const filePath = (ext === '.jsonl' || ext === '.ndjson') ? target : join(target, filename);
    return { enabled: true, filePath, sessionId };
  }

  if (env.NEON_AUDIT !== undefined && isDisabledString(env.NEON_AUDIT)) {
    return { enabled: false, filePath: null, sessionId };
  }

  const envFile = env.NEON_AUDIT_FILE?.trim();
  if (envFile) {
    return { enabled: true, filePath: resolve(envFile), sessionId };
  }

  return { enabled: true, filePath: join(defaultAuditDir(env), filename), sessionId };
}

export function sanitizeSecretText(text, extraRedact = null) {
  let out = String(text);
  if (extraRedact) out = extraRedact(out);
  for (const [pattern, replacement] of secretPatterns) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

function digestPayload(value) {
  const buf = typeof value === 'string' ? Buffer.from(value, 'utf8') : Buffer.from(value);
  return {
    omitted: true,
    bytes: buf.length,
    sha256: createHash('sha256').update(buf).digest('hex'),
  };
}

export function sanitizeValue(value, extraRedact = null, seen = new WeakSet(), depth = 0) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return sanitizeSecretText(value, extraRedact);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (depth > 12) return '[max-depth]';
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return digestPayload(value);
  if (value instanceof Error) {
    return {
      name: value.name,
      message: sanitizeSecretText(value.message, extraRedact),
      ...(value.code !== undefined && { code: value.code }),
    };
  }
  if (typeof value !== 'object') return String(value);
  if (seen.has(value)) return '[circular]';
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map(item => sanitizeValue(item, extraRedact, seen, depth + 1));
    }
    const out = {};
    for (const [key, entry] of Object.entries(value)) {
      if (entry === undefined) continue;
      if (key === 'inlineData' && entry && typeof entry === 'object' && typeof entry.data === 'string') {
        const rawBytes = Buffer.byteLength(entry.data, 'base64');
        const sha256 = createHash('sha256').update(entry.data, 'base64').digest('hex');
        out[key] = {
          mimeType: typeof entry.mimeType === 'string' ? entry.mimeType : 'application/octet-stream',
          omitted: true,
          bytes: rawBytes,
          sha256,
        };
        continue;
      }
      if (key === 'thoughtSignature' && typeof entry === 'string' && entry.length > 64) {
        out[key] = digestPayload(entry);
        continue;
      }
      out[key] = sanitizeValue(entry, extraRedact, seen, depth + 1);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function runGit(workspace, args) {
  return new Promise(resolveOut => {
    execFile('git', args, { cwd: workspace, encoding: 'utf8', timeout: 1500, maxBuffer: 256 * 1024 }, (err, stdout) => {
      if (err) resolveOut(null);
      else resolveOut(stdout.trim());
    });
  });
}

export async function captureEnvironment(workspace, { includeGit = true } = {}) {
  let git = null;
  if (includeGit && workspace) {
    const inside = await runGit(workspace, ['rev-parse', '--is-inside-work-tree']);
    if (inside === 'true') {
      const [branch, commit, porcelain] = await Promise.all([
        runGit(workspace, ['rev-parse', '--abbrev-ref', 'HEAD']),
        runGit(workspace, ['rev-parse', 'HEAD']),
        runGit(workspace, ['status', '--porcelain']),
      ]);
      const dirtyFiles = porcelain ? porcelain.split(/\r?\n/).filter(Boolean).length : 0;
      git = {
        branch: branch || null,
        commit: commit || null,
        dirty: dirtyFiles > 0,
        dirtyFiles,
      };
    }
  }
  return {
    os: platform(),
    arch: arch(),
    release: release(),
    nodeVersion: process.version,
    shell: '/bin/sh',
    workspace,
    git,
  };
}

export function truncateAuditStream(text, maxBytes = 65536) {
  const str = String(text ?? '');
  const bytes = Buffer.byteLength(str, 'utf8');
  if (bytes <= maxBytes) {
    return { text: str, bytes, truncated: false };
  }
  // Keep both the beginning and end of large outputs so command context and final errors remain visible.
  const headChars = Math.floor(maxBytes * 0.4);
  const tailChars = Math.floor(maxBytes * 0.4);
  const preview = str.slice(0, headChars) +
    `\n...[audit truncated; total ${bytes} bytes]...\n` +
    str.slice(-tailChars);
  return { text: preview, bytes, truncated: true };
}

export function createAuditLogger({
  filePath = null,
  enabled = Boolean(filePath),
  sessionId = randomUUID(),
  redact = null,
  onError = null,
} = {}) {
  const startedAt = performance.now();
  let seq = 0;
  let paused = false;
  let closed = false;
  let dirReady = false;
  let writeChain = Promise.resolve();
  let reportedError = false;

  const counters = {
    events: 0,
    turns: 0,
    modelCalls: 0,
    toolCalls: 0,
    shellCommands: 0,
    shellSucceeded: 0,
    shellFailed: 0,
    annotations: 0,
    writeErrors: 0,
    lastTurnId: null,
  };

  function enqueueWrite(line) {
    if (!filePath) return;
    writeChain = writeChain.then(async () => {
      try {
        if (!dirReady) {
          await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
          dirReady = true;
        }
        await appendFile(filePath, line, { encoding: 'utf8', mode: 0o600 });
      } catch (error) {
        counters.writeErrors++;
        if (!reportedError) {
          reportedError = true;
          onError?.(error);
        }
      }
    });
  }

  function record(type, data = {}, meta = {}) {
    if (!enabled || closed) return null;
    if (paused && type !== 'audit.paused' && type !== 'audit.resumed' && type !== 'session.end') {
      return null;
    }

    const cleanMeta = {};
    for (const [k, v] of Object.entries(meta)) {
      if (v !== undefined && v !== null) cleanMeta[k] = v;
    }

    const entry = {
      schema: auditSchemaVersion,
      seq: ++seq,
      ts: new Date().toISOString(),
      elapsedMs: Math.round(performance.now() - startedAt),
      sessionId,
      type,
      ...cleanMeta,
      data: sanitizeValue(data, redact),
    };

    counters.events++;
    if (cleanMeta.turnId !== undefined) counters.lastTurnId = cleanMeta.turnId;
    if (type === 'turn.start') counters.turns++;
    else if (type === 'model.response') counters.modelCalls++;
    else if (type === 'tool.call') counters.toolCalls++;
    else if (type === 'tool.result' && data?.tool === 'shell') {
      counters.shellCommands++;
      if (data.status === 'ok' && data.exitCode === 0) counters.shellSucceeded++;
      else counters.shellFailed++;
    } else if (type === 'turn.annotation') counters.annotations++;

    enqueueWrite(JSON.stringify(entry) + '\n');
    return entry;
  }

  function pause() {
    if (!enabled || closed || paused) return false;
    paused = true;
    record('audit.paused', {});
    return true;
  }

  function resume() {
    if (!enabled || closed || !paused) return false;
    paused = false;
    record('audit.resumed', {});
    return true;
  }

  function stats() {
    return {
      enabled,
      paused,
      closed,
      sessionId,
      filePath,
      ...counters,
    };
  }

  async function flush() {
    await writeChain;
  }

  async function close(summary = {}) {
    if (closed) {
      await writeChain;
      return;
    }
    if (enabled) {
      record('session.end', {
        ...summary,
        totals: {
          events: counters.events + 1,
          turns: counters.turns,
          modelCalls: counters.modelCalls,
          toolCalls: counters.toolCalls,
          shellCommands: counters.shellCommands,
          shellSucceeded: counters.shellSucceeded,
          shellFailed: counters.shellFailed,
          annotations: counters.annotations,
        },
      });
    }
    closed = true;
    await writeChain;
  }

  return {
    sessionId,
    filePath,
    get enabled() { return enabled; },
    get paused() { return paused; },
    record,
    pause,
    resume,
    stats,
    flush,
    close,
  };
}

export function parseAuditJsonl(text) {
  const events = [];
  const lines = String(text).split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      events.push(JSON.parse(line));
    } catch (error) {
      throw Error(`Invalid JSON on audit line ${i + 1}: ${error.message}`);
    }
  }
  return events;
}

function userPartsToText(parts) {
  if (!Array.isArray(parts)) return '';
  const chunks = [];
  for (const part of parts) {
    if (typeof part?.text === 'string' && part.text) {
      chunks.push(part.text);
    } else if (part?.inlineData) {
      const mime = part.inlineData.mimeType || 'application/octet-stream';
      const bytes = part.inlineData.bytes ?? 0;
      chunks.push(`[inline ${mime} · ${bytes} bytes]`);
    }
  }
  return chunks.join('\n');
}

function toTrainingToolResult(data) {
  if (data.tool === 'shell') {
    if (data.status === 'declined') {
      return { error: data.error || 'User declined the command.' };
    }
    if (data.status === 'cancelled') {
      return { error: 'Command cancelled.', exitCode: data.exitCode ?? null, signal: data.signal ?? null };
    }
    return {
      exitCode: data.exitCode ?? null,
      signal: data.signal ?? null,
      ...(data.timedOut ? { timedOut: true } : {}),
      ...(data.error ? { error: data.error } : {}),
      stdout: data.stdout ?? '',
      stderr: data.stderr ?? '',
    };
  }
  if (data.status === 'error') {
    return { error: data.error || 'Tool failed.' };
  }
  return data.result ?? {};
}

export function buildTrajectories(events) {
  const trajectories = [];
  let sessionMeta = {
    sessionId: null,
    model: null,
    effort: null,
    environment: null,
    systemInstruction: null,
    tools: [],
  };
  let segmentIndex = 0;
  let segment = null;
  const callIdMap = new Map();

  function startSegment() {
    const messages = [];
    if (sessionMeta.systemInstruction) {
      messages.push({ role: 'system', content: sessionMeta.systemInstruction });
    }
    segment = {
      schema: trajectorySchemaVersion,
      sessionId: sessionMeta.sessionId,
      segmentIndex: segmentIndex++,
      startedAt: null,
      endedAt: null,
      turnIds: [],
      environment: sessionMeta.environment,
      model: sessionMeta.model,
      effort: sessionMeta.effort,
      tools: sessionMeta.tools,
      messages,
      compressions: [],
      annotations: [],
      stats: {
        turns: 0,
        completedTurns: 0,
        failedTurns: 0,
        cancelledTurns: 0,
        modelCalls: 0,
        toolCalls: 0,
        shellCalls: 0,
        shellSuccesses: 0,
        shellFailures: 0,
        declinedShellCalls: 0,
      },
    };
  }

  function finalizeSegment() {
    if (!segment || segment.stats.turns === 0) return;
    trajectories.push(segment);
    segment = null;
  }

  for (const event of events) {
    if (!event || typeof event !== 'object') continue;
    const { type, data = {}, ts } = event;

    if (type === 'session.start') {
      finalizeSegment();
      sessionMeta = {
        sessionId: event.sessionId || null,
        model: data.model || null,
        effort: data.effort || null,
        environment: data.environment || null,
        systemInstruction: data.systemInstruction || null,
        tools: Array.isArray(data.tools) ? data.tools : [],
      };
      segmentIndex = 0;
      startSegment();
      segment.startedAt = ts || null;
      continue;
    }

    if (!segment) {
      sessionMeta.sessionId = event.sessionId || sessionMeta.sessionId;
      startSegment();
      segment.startedAt = ts || null;
    }

    if (type === 'session.reset') {
      segment.endedAt = ts || segment.endedAt;
      finalizeSegment();
      startSegment();
      segment.startedAt = ts || null;
      continue;
    }

    if (type === 'session.setting') {
      if (data.key === 'effort') {
        sessionMeta.effort = data.value;
        segment.effort = data.value;
      }
      continue;
    }

    if (type === 'context.compressed') {
      segment.compressions.push({
        ts: ts || null,
        mode: data.mode || null,
        tokensBefore: data.tokensBefore ?? null,
        tokensAfter: data.tokensAfter ?? null,
        summary: data.summary || null,
      });
      continue;
    }

    if (type === 'turn.start') {
      if (event.turnId !== undefined && !segment.turnIds.includes(event.turnId)) {
        segment.turnIds.push(event.turnId);
      }
      segment.stats.turns++;
      if (!segment.startedAt) segment.startedAt = ts || null;
      segment.messages.push({
        role: 'user',
        content: userPartsToText(data.parts),
      });
      continue;
    }

    if (type === 'model.response') {
      segment.stats.modelCalls++;
      const turnId = event.turnId ?? 0;
      const round = event.round ?? 0;
      const msg = {
        role: 'assistant',
        content: typeof data.text === 'string' ? data.text : '',
      };
      if (typeof data.thoughts === 'string' && data.thoughts) {
        msg.reasoning = data.thoughts;
      }
      if (Array.isArray(data.toolCalls) && data.toolCalls.length) {
        msg.tool_calls = data.toolCalls.map((call, idx) => {
          const id = call.id || `call_${turnId}_${round}_${idx}`;
          callIdMap.set(`${turnId}:${round}:${idx}`, id);
          return {
            id,
            type: 'function',
            function: {
              name: call.name,
              arguments: JSON.stringify(call.args ?? {}),
            },
          };
        });
      }
      segment.messages.push(msg);
      continue;
    }

    if (type === 'tool.result') {
      segment.stats.toolCalls++;
      const turnId = event.turnId ?? 0;
      const round = event.round ?? 0;
      const callIndex = event.callIndex ?? 0;
      const callId = data.callId || callIdMap.get(`${turnId}:${round}:${callIndex}`) || `call_${turnId}_${round}_${callIndex}`;
      if (data.tool === 'shell') {
        segment.stats.shellCalls++;
        if (data.status === 'declined') segment.stats.declinedShellCalls++;
        else if (data.status === 'ok' && data.exitCode === 0) segment.stats.shellSuccesses++;
        else segment.stats.shellFailures++;
      }
      segment.messages.push({
        role: 'tool',
        tool_call_id: callId,
        name: data.tool || 'unknown',
        content: JSON.stringify(toTrainingToolResult(data)),
      });
      continue;
    }

    if (type === 'turn.end') {
      segment.endedAt = ts || segment.endedAt;
      if (data.status === 'completed') segment.stats.completedTurns++;
      else if (data.status === 'cancelled') segment.stats.cancelledTurns++;
      else if (data.status === 'error') segment.stats.failedTurns++;
      continue;
    }

    if (type === 'turn.annotation') {
      segment.annotations.push({
        turnId: event.turnId ?? data.turnId ?? null,
        label: data.label || null,
        note: data.note || null,
        ts: ts || null,
      });
      continue;
    }

    if (type === 'session.end') {
      segment.endedAt = ts || segment.endedAt;
    }
  }

  finalizeSegment();
  return trajectories;
}

export function buildShellSteps(events) {
  const steps = [];
  let sessionId = null;
  let environment = null;
  let model = null;
  const turns = new Map();
  const approvals = new Map();
  const roundReasoning = new Map();
  const pendingAnnotations = [];

  for (const event of events) {
    if (!event || typeof event !== 'object') continue;
    const { type, data = {}, ts } = event;

    if (type === 'session.start') {
      sessionId = event.sessionId || sessionId;
      environment = data.environment || environment;
      model = data.model || model;
      continue;
    }

    if (type === 'turn.start') {
      const turnId = event.turnId ?? 0;
      turns.set(turnId, {
        turnId,
        userGoal: userPartsToText(data.parts),
        priorCommands: [],
      });
      continue;
    }

    if (type === 'model.response') {
      const turnId = event.turnId ?? 0;
      const round = event.round ?? 0;
      roundReasoning.set(`${turnId}:${round}`, {
        thoughts: typeof data.thoughts === 'string' ? data.thoughts : '',
        text: typeof data.text === 'string' ? data.text : '',
      });
      continue;
    }

    if (type === 'tool.approval' && data.tool === 'shell') {
      const key = `${event.turnId ?? 0}:${event.round ?? 0}:${event.callIndex ?? 0}`;
      approvals.set(key, {
        decision: data.decision || null,
        revealed: Boolean(data.revealed),
        durationMs: data.durationMs ?? null,
      });
      continue;
    }

    if (type === 'tool.result' && data.tool === 'shell') {
      const turnId = event.turnId ?? 0;
      const round = event.round ?? 0;
      const callIndex = event.callIndex ?? 0;
      const turn = turns.get(turnId) || { turnId, userGoal: '', priorCommands: [] };
      const reason = roundReasoning.get(`${turnId}:${round}`) || { thoughts: '', text: '' };
      const approval = approvals.get(`${turnId}:${round}:${callIndex}`) || null;

      const step = {
        schema: shellStepSchemaVersion,
        sessionId: event.sessionId || sessionId,
        ts: ts || null,
        turnId,
        round,
        callIndex,
        model,
        environment,
        userGoal: turn.userGoal,
        reasoning: reason.thoughts,
        assistantMessage: reason.text,
        priorCommands: turn.priorCommands.map(item => ({ ...item })),
        command: data.command ?? '',
        cwd: data.cwd ?? environment?.workspace ?? null,
        approval: approval?.decision ?? null,
        approvalDurationMs: approval?.durationMs ?? null,
        status: data.status || null,
        exitCode: data.exitCode ?? null,
        signal: data.signal ?? null,
        timedOut: Boolean(data.timedOut),
        error: data.error ?? null,
        stdout: data.stdout ?? '',
        stderr: data.stderr ?? '',
        stdoutBytes: data.stdoutBytes ?? Buffer.byteLength(String(data.stdout ?? ''), 'utf8'),
        stderrBytes: data.stderrBytes ?? Buffer.byteLength(String(data.stderr ?? ''), 'utf8'),
        stdoutTruncated: Boolean(data.stdoutTruncated),
        stderrTruncated: Boolean(data.stderrTruncated),
        durationMs: data.durationMs ?? null,
        succeeded: data.status === 'ok' && data.exitCode === 0,
        annotations: [],
      };
      steps.push(step);
      turn.priorCommands.push({
        command: step.command,
        exitCode: step.exitCode,
        status: step.status,
      });
      continue;
    }

    if (type === 'turn.annotation') {
      pendingAnnotations.push({
        turnId: event.turnId ?? data.turnId ?? null,
        label: data.label || null,
        note: data.note || null,
        ts: ts || null,
      });
    }
  }

  for (const annotation of pendingAnnotations) {
    for (const step of steps) {
      if (annotation.turnId === null || step.turnId === annotation.turnId) {
        step.annotations.push(annotation);
      }
    }
  }

  return steps;
}

export async function exportAuditFile(inputPath, { format = 'trajectories', outputPath = null } = {}) {
  const normalizedFormat = String(format || 'trajectories').trim().toLowerCase();
  if (normalizedFormat !== 'trajectories' && normalizedFormat !== 'shell') {
    throw Error('Invalid export format. Use "trajectories" or "shell".');
  }

  const resolvedInput = resolve(inputPath);
  const info = await stat(resolvedInput);
  const candidateFiles = [];

  if (info.isFile()) {
    candidateFiles.push(resolvedInput);
  } else if (info.isDirectory()) {
    const entries = await readdir(resolvedInput, { withFileTypes: true });
    const names = entries
      .filter(e => e.isFile() && /\.(?:jsonl|ndjson)$/i.test(e.name))
      .map(e => e.name)
      .sort();
    for (const name of names) {
      candidateFiles.push(join(resolvedInput, name));
    }
  } else {
    throw Error('Audit input must be a JSONL file or directory.');
  }

  const inputFiles = [];
  const records = [];
  for (const file of candidateFiles) {
    const raw = await readFile(file, 'utf8');
    const events = parseAuditJsonl(raw);
    if (!events.length) continue;
    // Skip already-exported training files when scanning an audit directory.
    if (info.isDirectory() && !String(events[0]?.schema || '').startsWith('neon.audit.')) {
      continue;
    }
    inputFiles.push(file);
    const built = normalizedFormat === 'shell' ? buildShellSteps(events) : buildTrajectories(events);
    records.push(...built);
  }

  const jsonl = records.map(r => JSON.stringify(r)).join('\n') + (records.length ? '\n' : '');
  if (outputPath) {
    const resolvedOutput = resolve(outputPath);
    await mkdir(dirname(resolvedOutput), { recursive: true, mode: 0o700 });
    await writeFile(resolvedOutput, jsonl, { encoding: 'utf8', mode: 0o600 });
    return { format: normalizedFormat, records, count: records.length, outputPath: resolvedOutput, inputFiles };
  }
  return { format: normalizedFormat, records, count: records.length, jsonl, inputFiles };
}

export function defaultExportPath(auditFilePath, format = 'trajectories') {
  const dir = dirname(auditFilePath);
  const ext = extname(auditFilePath);
  const base = basename(auditFilePath, ext);
  return join(dir, `${base}.${format}.jsonl`);
}
