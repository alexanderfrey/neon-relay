import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { appendFile, mkdir, readdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { arch, homedir, platform, release } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { defaultIgnoredDirs, protectedPath } from './tools.mjs';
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

function splitLinesForDiff(text) {
  if (text === null || text === undefined || text === '') {
    return { lines: [], noTrailingNewline: false };
  }
  const str = String(text);
  const hasTrailingNewline = str.endsWith('\n');
  const body = hasTrailingNewline ? str.slice(0, -1) : str;
  return {
    lines: body.split('\n'),
    noTrailingNewline: !hasTrailingNewline,
  };
}

function myersDiffLines(a, b, maxD = 1000) {
  const n = a.length;
  const m = b.length;
  if (n === 0 && m === 0) return [];
  if (n === 0) return b.map(line => ({ type: 'insert', line }));
  if (m === 0) return a.map(line => ({ type: 'delete', line }));

  const limit = Math.min(n + m, maxD);
  const offset = limit;
  const v = new Int32Array(2 * limit + 1);
  const trace = [];
  let foundD = -1;

  outer: for (let d = 0; d <= limit; d++) {
    trace.push(v.slice(offset - d, offset + d + 1));
    for (let k = -d; k <= d; k += 2) {
      const down = k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1]);
      let x = down ? v[offset + k + 1] : v[offset + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        foundD = d;
        break outer;
      }
    }
  }

  if (foundD < 0) {
    // Fallback for huge wholesale rewrites: delete middle old, insert middle new.
    return [
      ...a.map(line => ({ type: 'delete', line })),
      ...b.map(line => ({ type: 'insert', line })),
    ];
  }

  const ops = [];
  let x = n;
  let y = m;
  for (let d = foundD; d > 0; d--) {
    const prevV = trace[d];
    const k = x - y;
    const prevK = (k === -d || (k !== d && prevV[k - 1 + d] < prevV[k + 1 + d])) ? k + 1 : k - 1;
    const prevX = prevV[prevK + d];
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      ops.push({ type: 'equal', line: a[x - 1] });
      x--;
      y--;
    }
    if (x === prevX) {
      ops.push({ type: 'insert', line: b[y - 1] });
      y--;
    } else {
      ops.push({ type: 'delete', line: a[x - 1] });
      x--;
    }
  }
  while (x > 0 && y > 0) {
    ops.push({ type: 'equal', line: a[x - 1] });
    x--;
    y--;
  }
  ops.reverse();
  return ops;
}

export function createUnifiedDiff(beforeText, afterText, { path = 'file', context = 3, maxBytes = 65536 } = {}) {
  const safePath = String(path || 'file');
  const beforeMissing = beforeText === null || beforeText === undefined;
  const afterMissing = afterText === null || afterText === undefined;

  if (beforeMissing && afterMissing) {
    return { diff: '', bytes: 0, truncated: false, additions: 0, deletions: 0 };
  }
  if (!beforeMissing && !afterMissing && beforeText === afterText) {
    return { diff: '', bytes: 0, truncated: false, additions: 0, deletions: 0 };
  }

  const a = splitLinesForDiff(beforeMissing ? '' : beforeText);
  const b = splitLinesForDiff(afterMissing ? '' : afterText);

  if (beforeMissing) {
    const out = ['--- /dev/null', `+++ b/${safePath}`];
    if (b.lines.length > 0) {
      out.push(`@@ -0,0 +1,${b.lines.length} @@`);
      for (const line of b.lines) out.push(`+${line}`);
      if (b.noTrailingNewline) out.push('\\ No newline at end of file');
    }
    const raw = out.join('\n') + '\n';
    const bounded = truncateAuditStream(raw, maxBytes);
    return { diff: bounded.text, bytes: bounded.bytes, truncated: bounded.truncated, additions: b.lines.length, deletions: 0 };
  }

  if (afterMissing) {
    const out = [`--- a/${safePath}`, '+++ /dev/null'];
    if (a.lines.length > 0) {
      out.push(`@@ -1,${a.lines.length} +0,0 @@`);
      for (const line of a.lines) out.push(`-${line}`);
      if (a.noTrailingNewline) out.push('\\ No newline at end of file');
    }
    const raw = out.join('\n') + '\n';
    const bounded = truncateAuditStream(raw, maxBytes);
    return { diff: bounded.text, bytes: bounded.bytes, truncated: bounded.truncated, additions: 0, deletions: a.lines.length };
  }

  const aLen = a.lines.length;
  const bLen = b.lines.length;
  const nlDiffers = a.noTrailingNewline !== b.noTrailingNewline;
  const maxPrefix = nlDiffers ? Math.max(0, Math.min(aLen, bLen) - 1) : Math.min(aLen, bLen);
  let prefix = 0;
  while (prefix < maxPrefix && a.lines[prefix] === b.lines[prefix]) {
    prefix++;
  }
  let suffix = 0;
  if (!nlDiffers) {
    const maxSuffix = Math.min(aLen - prefix, bLen - prefix);
    while (suffix < maxSuffix && a.lines[aLen - 1 - suffix] === b.lines[bLen - 1 - suffix]) {
      suffix++;
    }
  }

  const midOps = myersDiffLines(
    a.lines.slice(prefix, aLen - suffix),
    b.lines.slice(prefix, bLen - suffix),
  );

  // Build indexed ops with 1-based line coordinates.
  const fullOps = [];
  let aLine = 1;
  let bLine = 1;
  for (let i = 0; i < prefix; i++) {
    fullOps.push({ type: 'equal', line: a.lines[i], aLine: aLine++, bLine: bLine++ });
  }
  for (const op of midOps) {
    if (op.type === 'equal') {
      fullOps.push({ type: 'equal', line: op.line, aLine: aLine++, bLine: bLine++ });
    } else if (op.type === 'delete') {
      fullOps.push({ type: 'delete', line: op.line, aLine: aLine++, bLine });
    } else {
      fullOps.push({ type: 'insert', line: op.line, aLine, bLine: bLine++ });
    }
  }
  for (let i = aLen - suffix; i < aLen; i++) {
    fullOps.push({ type: 'equal', line: a.lines[i], aLine: aLine++, bLine: bLine++ });
  }

  // If the only change was a trailing newline difference on an otherwise identical last line,
  // convert the final equal op into a delete+insert pair so unified diff represents it cleanly.
  if (nlDiffers && fullOps.length > 0 && fullOps.at(-1).type === 'equal') {
    const last = fullOps.pop();
    fullOps.push({ type: 'delete', line: last.line, aLine: last.aLine, bLine: last.bLine });
    fullOps.push({ type: 'insert', line: last.line, aLine: last.aLine + 1, bLine: last.bLine });
  }

  // Locate changed op ranges and group into unified diff hunks.
  const changeIndices = [];
  let additions = 0;
  let deletions = 0;
  for (let i = 0; i < fullOps.length; i++) {
    if (fullOps[i].type === 'insert') { additions++; changeIndices.push(i); }
    else if (fullOps[i].type === 'delete') { deletions++; changeIndices.push(i); }
  }
  if (!changeIndices.length) {
    return { diff: '', bytes: 0, truncated: false, additions: 0, deletions: 0 };
  }

  const hunks = [];
  let start = Math.max(0, changeIndices[0] - context);
  let end = Math.min(fullOps.length - 1, changeIndices[0] + context);
  for (let idx = 1; idx < changeIndices.length; idx++) {
    const nextStart = Math.max(0, changeIndices[idx] - context);
    const nextEnd = Math.min(fullOps.length - 1, changeIndices[idx] + context);
    if (nextStart <= end + 1) {
      end = Math.max(end, nextEnd);
    } else {
      hunks.push([start, end]);
      start = nextStart;
      end = nextEnd;
    }
  }
  hunks.push([start, end]);

  const out = [`--- a/${safePath}`, `+++ b/${safePath}`];
  for (const [hStart, hEnd] of hunks) {
    const slice = fullOps.slice(hStart, hEnd + 1);
    const aCount = slice.filter(o => o.type !== 'insert').length;
    const bCount = slice.filter(o => o.type !== 'delete').length;
    const first = slice[0];
    const aStartLine = aCount === 0 ? Math.max(0, first.aLine - 1) : first.aLine;
    const bStartLine = bCount === 0 ? Math.max(0, first.bLine - 1) : first.bLine;
    out.push(`@@ -${aStartLine},${aCount} +${bStartLine},${bCount} @@`);
    for (const op of slice) {
      if (op.type === 'equal') {
        out.push(` ${op.line}`);
        if (op.aLine === aLen && a.noTrailingNewline && b.noTrailingNewline) {
          out.push('\\ No newline at end of file');
        }
      } else if (op.type === 'delete') {
        out.push(`-${op.line}`);
        if (op.aLine === aLen && a.noTrailingNewline) {
          out.push('\\ No newline at end of file');
        }
      } else {
        out.push(`+${op.line}`);
        if (op.bLine === bLen && b.noTrailingNewline) {
          out.push('\\ No newline at end of file');
        }
      }
    }
  }

  const raw = out.join('\n') + '\n';
  const bounded = truncateAuditStream(raw, maxBytes);
  return { diff: bounded.text, bytes: bounded.bytes, truncated: bounded.truncated, additions, deletions };
}

function runGitRaw(workspace, args, { maxBuffer = 4 * 1024 * 1024, timeout = 3000, encoding = 'utf8' } = {}) {
  return new Promise(resolveOut => {
    execFile('git', args, { cwd: workspace, encoding, timeout, maxBuffer }, (err, stdout) => {
      if (err) resolveOut(null);
      else resolveOut(stdout);
    });
  });
}

function decodeBufferSnapshot(buf, { maxTextBytes = 256 * 1024, redactContent = false } = {}) {
  const sha256 = createHash('sha256').update(buf).digest('hex');
  if (redactContent) {
    return { exists: true, bytes: buf.length, sha256, binary: false, text: null, redacted: true, tooLarge: false };
  }
  if (buf.includes(0)) {
    return { exists: true, bytes: buf.length, sha256, binary: true, text: null, redacted: false, tooLarge: false };
  }
  if (buf.length > maxTextBytes) {
    return { exists: true, bytes: buf.length, sha256, binary: false, text: null, redacted: false, tooLarge: true };
  }
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
    return { exists: true, bytes: buf.length, sha256, binary: false, text, redacted: false, tooLarge: false };
  } catch {
    return { exists: true, bytes: buf.length, sha256, binary: true, text: null, redacted: false, tooLarge: false };
  }
}

async function readFileSnapshot(absPath, { maxTextBytes = 256 * 1024, maxHashBytes = 8 * 1024 * 1024, redactContent = false } = {}) {
  let info;
  try {
    info = await stat(absPath);
  } catch {
    return { exists: false };
  }
  if (!info.isFile()) return { exists: false };
  if (info.size > maxHashBytes) {
    return { exists: true, bytes: info.size, sha256: null, binary: false, text: null, redacted: redactContent, tooLarge: true };
  }
  try {
    const buf = await readFile(absPath);
    return decodeBufferSnapshot(buf, { maxTextBytes, redactContent });
  } catch {
    return { exists: false };
  }
}

async function readGitBlobSnapshot(repoRoot, commit, repoRelPath, options = {}) {
  if (!commit) return { exists: false };
  const buf = await runGitRaw(repoRoot, ['show', `${commit}:${repoRelPath}`], {
    encoding: 'buffer',
    maxBuffer: 8 * 1024 * 1024,
    timeout: 3000,
  });
  if (!buf) return { exists: false };
  return decodeBufferSnapshot(buf, options);
}

function parseGitPorcelainZ(raw) {
  if (!raw) return [];
  const entries = [];
  const tokens = raw.split('\0');
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token || token.length < 4) continue;
    const indexStatus = token[0];
    const worktreeStatus = token[1];
    const path = token.slice(3);
    let origPath = null;
    if (indexStatus === 'R' || indexStatus === 'C' || worktreeStatus === 'R' || worktreeStatus === 'C') {
      origPath = tokens[++i] || null;
    }
    entries.push({ path, origPath, indexStatus, worktreeStatus });
  }
  return entries;
}

function toWorkspaceRelPath(workspaceReal, repoRootReal, repoRelPath) {
  const abs = resolve(repoRootReal, repoRelPath);
  const rel = relative(workspaceReal, abs);
  if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) return null;
  return rel.split(sep).join('/');
}

function buildFileChangeEntry({
  wsRelPath,
  change,
  beforeState,
  afterState,
  isProtected,
  remainingDiffBudget,
  maxDiffBytesPerFile,
  indexStatus = null,
  worktreeStatus = null,
}) {
  const binary = Boolean(beforeState?.binary || afterState?.binary);
  const tooLarge = Boolean(beforeState?.tooLarge || afterState?.tooLarge);
  const redacted = Boolean(isProtected || beforeState?.redacted || afterState?.redacted);

  let diff = null;
  let diffBytes = 0;
  let diffTruncated = false;
  let additions = null;
  let deletions = null;

  if (!redacted && !binary && !tooLarge) {
    const canDiff =
      (change === 'added' && typeof afterState?.text === 'string') ||
      (change === 'deleted' && typeof beforeState?.text === 'string') ||
      (change === 'modified' && typeof beforeState?.text === 'string' && typeof afterState?.text === 'string');
    if (canDiff) {
      if (remainingDiffBudget <= 0) {
        diffTruncated = true;
      } else {
        const limit = Math.min(maxDiffBytesPerFile, remainingDiffBudget);
        const computed = createUnifiedDiff(
          change === 'added' ? null : beforeState.text,
          change === 'deleted' ? null : afterState.text,
          { path: wsRelPath, maxBytes: limit },
        );
        diff = computed.diff;
        diffBytes = Buffer.byteLength(computed.diff, 'utf8');
        diffTruncated = computed.truncated;
        additions = computed.additions;
        deletions = computed.deletions;
      }
    }
  }

  return {
    entry: {
      path: wsRelPath,
      change,
      ...(indexStatus !== null ? { indexStatus } : {}),
      ...(worktreeStatus !== null ? { worktreeStatus } : {}),
      beforeSha256: beforeState?.exists ? (beforeState.sha256 ?? null) : null,
      afterSha256: afterState?.exists ? (afterState.sha256 ?? null) : null,
      beforeBytes: beforeState?.exists ? (beforeState.bytes ?? null) : null,
      afterBytes: afterState?.exists ? (afterState.bytes ?? null) : null,
      binary,
      ...(redacted ? { redacted: true } : {}),
      ...(tooLarge ? { tooLarge: true } : {}),
      ...(additions !== null ? { additions } : {}),
      ...(deletions !== null ? { deletions } : {}),
      diff,
      diffTruncated,
    },
    diffBytes,
    diffTruncated,
  };
}

export async function captureWorkspaceSnapshot(workspace, {
  maxTrackedFiles = 500,
  maxFsFiles = 2000,
  maxTextBytes = 256 * 1024,
} = {}) {
  if (!workspace) return null;
  let workspaceReal;
  try {
    workspaceReal = await realpath(workspace);
  } catch {
    return null;
  }

  const inside = await runGit(workspaceReal, ['rev-parse', '--is-inside-work-tree']);
  if (inside === 'true') {
    const [topLevelRaw, branch, commit, porcelainRaw] = await Promise.all([
      runGit(workspaceReal, ['rev-parse', '--show-toplevel']),
      runGit(workspaceReal, ['rev-parse', '--abbrev-ref', 'HEAD']),
      runGit(workspaceReal, ['rev-parse', 'HEAD']),
      runGitRaw(workspaceReal, ['status', '--porcelain=v1', '-z', '-uall', '--', '.']),
    ]);
    let repoRootReal = workspaceReal;
    if (topLevelRaw) {
      try {
        repoRootReal = await realpath(topLevelRaw);
      } catch {
        repoRootReal = resolve(topLevelRaw);
      }
    }

    const parsed = parseGitPorcelainZ(porcelainRaw);
    const files = new Map();
    let truncated = false;

    for (const item of parsed) {
      if (files.size >= maxTrackedFiles) {
        truncated = true;
        break;
      }
      const wsRelPath = toWorkspaceRelPath(workspaceReal, repoRootReal, item.path);
      if (wsRelPath) {
        const absPath = resolve(repoRootReal, item.path);
        const snap = await readFileSnapshot(absPath, {
          maxTextBytes,
          redactContent: protectedPath(wsRelPath),
        });
        files.set(item.path, {
          repoRelPath: item.path,
          wsRelPath,
          indexStatus: item.indexStatus,
          worktreeStatus: item.worktreeStatus,
          origPath: item.origPath,
          snapshot: snap,
        });
      }
      if (item.origPath && !files.has(item.origPath) && files.size < maxTrackedFiles) {
        const origWsRel = toWorkspaceRelPath(workspaceReal, repoRootReal, item.origPath);
        if (origWsRel) {
          const origAbs = resolve(repoRootReal, item.origPath);
          const origSnap = await readFileSnapshot(origAbs, {
            maxTextBytes,
            redactContent: protectedPath(origWsRel),
          });
          files.set(item.origPath, {
            repoRelPath: item.origPath,
            wsRelPath: origWsRel,
            indexStatus: item.indexStatus,
            worktreeStatus: item.worktreeStatus,
            origPath: null,
            snapshot: origSnap,
          });
        }
      }
    }

    return {
      mode: 'git',
      workspaceReal,
      repoRootReal,
      branch: branch || null,
      commit: commit || null,
      files,
      truncated,
    };
  }

  // Lightweight filesystem fallback for non-git workspaces.
  const files = new Map();
  let truncated = false;
  let totalBytes = 0;
  const visitedDirs = new Set([workspaceReal]);
  const queue = [workspaceReal];

  while (queue.length && !truncated) {
    const dir = queue.shift();
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name === '.git') continue;
      if (entry.isDirectory()) {
        if (defaultIgnoredDirs.has(entry.name)) continue;
        const fullDir = resolve(dir, entry.name);
        if (!visitedDirs.has(fullDir)) {
          visitedDirs.add(fullDir);
          queue.push(fullDir);
        }
        continue;
      }
      if (!entry.isFile()) continue;
      if (files.size >= maxFsFiles) {
        truncated = true;
        break;
      }
      const absPath = resolve(dir, entry.name);
      const wsRelPath = relative(workspaceReal, absPath).split(sep).join('/');
      let info;
      try {
        info = await stat(absPath);
      } catch {
        continue;
      }
      totalBytes += info.size;
      files.set(wsRelPath, {
        wsRelPath,
        absPath,
        size: info.size,
        mtimeMs: info.mtimeMs,
        snapshot: null,
      });
    }
  }

  // For modest non-git workspaces, preload small text snapshots so before/after diffs are exact.
  if (files.size <= 250 && totalBytes <= 4 * 1024 * 1024) {
    for (const item of files.values()) {
      item.snapshot = await readFileSnapshot(item.absPath, {
        maxTextBytes: Math.min(maxTextBytes, 131072),
        redactContent: protectedPath(item.wsRelPath),
      });
    }
  }

  return {
    mode: 'fs',
    workspaceReal,
    files,
    truncated,
  };
}

export async function captureWorkspaceBaseline(workspace, {
  maxTrackedFiles = 500,
  maxReportedFiles = 100,
  maxTextBytes = 256 * 1024,
  maxDiffBytesPerFile = 65536,
  maxTotalDiffBytes = 196608,
} = {}) {
  const start = performance.now();
  const snapshot = await captureWorkspaceSnapshot(workspace, { maxTrackedFiles, maxTextBytes });
  if (!snapshot) return null;

  if (snapshot.mode === 'fs') {
    return {
      mode: 'fs',
      git: null,
      summary: {
        total: 0,
        added: 0,
        modified: 0,
        deleted: 0,
        trackedFiles: snapshot.files.size,
        truncatedFiles: snapshot.truncated,
      },
      files: [],
      totalDiffBytes: 0,
      diffTruncated: false,
      durationMs: Math.round(performance.now() - start),
    };
  }

  const sorted = [...snapshot.files.values()].sort((a, b) => a.wsRelPath.localeCompare(b.wsRelPath));
  const files = [];
  let added = 0;
  let modified = 0;
  let deleted = 0;
  let totalChanged = 0;
  let totalDiffBytes = 0;
  let diffTruncated = false;

  for (const item of sorted) {
    const isProtected = protectedPath(item.wsRelPath);
    const beforeState = (item.indexStatus === '?' && item.worktreeStatus === '?')
      ? { exists: false }
      : await readGitBlobSnapshot(snapshot.repoRootReal, snapshot.commit, item.repoRelPath, {
          maxTextBytes,
          redactContent: isProtected,
        });
    const afterState = item.snapshot;
    if (!beforeState.exists && !afterState.exists) continue;
    if (beforeState.exists && afterState.exists && beforeState.sha256 && afterState.sha256 && beforeState.sha256 === afterState.sha256) {
      continue;
    }

    const change = !beforeState.exists ? 'added' : !afterState.exists ? 'deleted' : 'modified';
    totalChanged++;
    if (change === 'added') added++;
    else if (change === 'deleted') deleted++;
    else modified++;

    if (files.length >= maxReportedFiles) continue;
    const built = buildFileChangeEntry({
      wsRelPath: item.wsRelPath,
      change,
      beforeState,
      afterState,
      isProtected,
      remainingDiffBudget: maxTotalDiffBytes - totalDiffBytes,
      maxDiffBytesPerFile,
      indexStatus: item.indexStatus,
      worktreeStatus: item.worktreeStatus,
    });
    totalDiffBytes += built.diffBytes;
    if (built.diffTruncated) diffTruncated = true;
    files.push(built.entry);
  }

  return {
    mode: 'git',
    git: {
      branch: snapshot.branch,
      commit: snapshot.commit,
      dirty: totalChanged > 0 || snapshot.files.size > 0,
      dirtyFiles: totalChanged,
    },
    summary: {
      total: totalChanged,
      added,
      modified,
      deleted,
      truncatedFiles: snapshot.truncated || totalChanged > files.length,
    },
    files,
    totalDiffBytes,
    diffTruncated,
    durationMs: Math.round(performance.now() - start),
  };
}

export async function diffWorkspaceSnapshots(before, after, {
  maxReportedFiles = 100,
  maxTextBytes = 256 * 1024,
  maxDiffBytesPerFile = 65536,
  maxTotalDiffBytes = 196608,
} = {}) {
  const start = performance.now();
  if (!before || !after || before.mode !== after.mode) return null;

  const files = [];
  let added = 0;
  let modified = 0;
  let deleted = 0;
  let totalChanged = 0;
  let totalDiffBytes = 0;
  let diffTruncated = false;

  if (before.mode === 'git') {
    const candidates = new Set([
      ...before.files.keys(),
      ...after.files.keys(),
    ]);
    for (const item of before.files.values()) {
      if (item.origPath) candidates.add(item.origPath);
    }
    for (const item of after.files.values()) {
      if (item.origPath) candidates.add(item.origPath);
    }

    const commitChanged = before.commit !== after.commit;
    const branchChanged = before.branch !== after.branch;

    if (commitChanged) {
      let committedPathsRaw = null;
      if (before.commit && after.commit) {
        committedPathsRaw = await runGitRaw(after.workspaceReal, [
          'diff', '--name-only', '-z', before.commit, after.commit, '--', '.',
        ]);
      } else if (!before.commit && after.commit) {
        committedPathsRaw = await runGitRaw(after.workspaceReal, [
          'ls-tree', '-r', '--name-only', '-z', after.commit, '--', '.',
        ]);
      } else if (before.commit && !after.commit) {
        committedPathsRaw = await runGitRaw(before.workspaceReal, [
          'ls-tree', '-r', '--name-only', '-z', before.commit, '--', '.',
        ]);
      }
      if (committedPathsRaw) {
        for (const p of committedPathsRaw.split('\0')) {
          if (p) candidates.add(p);
        }
      }
    }

    const sortedCandidates = [...candidates].sort();
    for (const repoRelPath of sortedCandidates) {
      const wsRelPath = toWorkspaceRelPath(after.workspaceReal, after.repoRootReal, repoRelPath);
      if (!wsRelPath) continue;
      const isProtected = protectedPath(wsRelPath);

      const beforeEntry = before.files.get(repoRelPath);
      const afterEntry = after.files.get(repoRelPath);

      const beforeState = beforeEntry
        ? beforeEntry.snapshot
        : await readGitBlobSnapshot(before.repoRootReal, before.commit, repoRelPath, {
            maxTextBytes,
            redactContent: isProtected,
          });
      const afterState = afterEntry
        ? afterEntry.snapshot
        : await readFileSnapshot(resolve(after.repoRootReal, repoRelPath), {
            maxTextBytes,
            redactContent: isProtected,
          });

      if (!beforeState.exists && !afterState.exists) continue;
      if (beforeState.exists && afterState.exists) {
        if (beforeState.sha256 && afterState.sha256 && beforeState.sha256 === afterState.sha256) continue;
        if (beforeState.tooLarge && afterState.tooLarge && beforeState.bytes === afterState.bytes) continue;
      }

      const change = !beforeState.exists ? 'added' : !afterState.exists ? 'deleted' : 'modified';
      totalChanged++;
      if (change === 'added') added++;
      else if (change === 'deleted') deleted++;
      else modified++;

      if (files.length >= maxReportedFiles) continue;
      const built = buildFileChangeEntry({
        wsRelPath,
        change,
        beforeState,
        afterState,
        isProtected,
        remainingDiffBudget: maxTotalDiffBytes - totalDiffBytes,
        maxDiffBytesPerFile,
      });
      totalDiffBytes += built.diffBytes;
      if (built.diffTruncated) diffTruncated = true;
      files.push(built.entry);
    }

    const hasChanges = totalChanged > 0 || commitChanged || branchChanged;
    return {
      hasChanges,
      mode: 'git',
      git: {
        branchBefore: before.branch,
        branchAfter: after.branch,
        commitBefore: before.commit,
        commitAfter: after.commit,
        branchChanged,
        commitChanged,
      },
      summary: {
        total: totalChanged,
        added,
        modified,
        deleted,
        truncatedFiles: before.truncated || after.truncated || totalChanged > files.length,
      },
      files,
      totalDiffBytes,
      diffTruncated,
      durationMs: Math.round(performance.now() - start),
    };
  }

  // Non-git filesystem comparison.
  const allPaths = new Set([...before.files.keys(), ...after.files.keys()]);
  const sortedPaths = [...allPaths].sort();
  for (const wsRelPath of sortedPaths) {
    const bItem = before.files.get(wsRelPath) || null;
    const aItem = after.files.get(wsRelPath) || null;
    const isProtected = protectedPath(wsRelPath);

    if (!bItem && aItem) {
      const afterState = aItem.snapshot ?? await readFileSnapshot(aItem.absPath, { maxTextBytes, redactContent: isProtected });
      totalChanged++;
      added++;
      if (files.length >= maxReportedFiles) continue;
      const built = buildFileChangeEntry({
        wsRelPath,
        change: 'added',
        beforeState: { exists: false },
        afterState,
        isProtected,
        remainingDiffBudget: maxTotalDiffBytes - totalDiffBytes,
        maxDiffBytesPerFile,
      });
      totalDiffBytes += built.diffBytes;
      if (built.diffTruncated) diffTruncated = true;
      files.push(built.entry);
      continue;
    }

    if (bItem && !aItem) {
      const beforeState = bItem.snapshot ?? { exists: true, bytes: bItem.size, sha256: null, binary: false, text: null, redacted: isProtected };
      totalChanged++;
      deleted++;
      if (files.length >= maxReportedFiles) continue;
      const built = buildFileChangeEntry({
        wsRelPath,
        change: 'deleted',
        beforeState,
        afterState: { exists: false },
        isProtected,
        remainingDiffBudget: maxTotalDiffBytes - totalDiffBytes,
        maxDiffBytesPerFile,
      });
      totalDiffBytes += built.diffBytes;
      if (built.diffTruncated) diffTruncated = true;
      files.push(built.entry);
      continue;
    }

    if (bItem && aItem) {
      const metaChanged = bItem.size !== aItem.size || bItem.mtimeMs !== aItem.mtimeMs;
      const hashChanged = Boolean(bItem.snapshot?.sha256 && aItem.snapshot?.sha256 && bItem.snapshot.sha256 !== aItem.snapshot.sha256);
      if (!metaChanged && !hashChanged) continue;
      const beforeState = bItem.snapshot ?? { exists: true, bytes: bItem.size, sha256: null, binary: false, text: null, redacted: isProtected };
      const afterState = aItem.snapshot ?? await readFileSnapshot(aItem.absPath, { maxTextBytes, redactContent: isProtected });
      if (beforeState.sha256 && afterState.sha256 && beforeState.sha256 === afterState.sha256) continue;
      totalChanged++;
      modified++;
      if (files.length >= maxReportedFiles) continue;
      const built = buildFileChangeEntry({
        wsRelPath,
        change: 'modified',
        beforeState,
        afterState,
        isProtected,
        remainingDiffBudget: maxTotalDiffBytes - totalDiffBytes,
        maxDiffBytesPerFile,
      });
      totalDiffBytes += built.diffBytes;
      if (built.diffTruncated) diffTruncated = true;
      files.push(built.entry);
    }
  }

  return {
    hasChanges: totalChanged > 0,
    mode: 'fs',
    git: null,
    summary: {
      total: totalChanged,
      added,
      modified,
      deleted,
      truncatedFiles: before.truncated || after.truncated || totalChanged > files.length,
    },
    files,
    totalDiffBytes,
    diffTruncated,
    durationMs: Math.round(performance.now() - start),
  };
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
    fileChangeEvents: 0,
    filesChanged: 0,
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
    } else if (type === 'file.changes') {
      counters.fileChangeEvents++;
      counters.filesChanged += Number(data?.summary?.total) || 0;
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
          fileChangeEvents: counters.fileChangeEvents,
          filesChanged: counters.filesChanged,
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
    baseline: null,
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
      baseline: sessionMeta.baseline,
      model: sessionMeta.model,
      effort: sessionMeta.effort,
      tools: sessionMeta.tools,
      messages,
      fileChanges: [],
      reviews: [],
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
        fileChangeEvents: 0,
        filesChanged: 0,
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
        baseline: null,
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

    if (type === 'workspace.baseline') {
      sessionMeta.baseline = data;
      segment.baseline = data;
      continue;
    }

    if (type === 'file.changes') {
      segment.stats.fileChangeEvents++;
      segment.stats.filesChanged += Number(data?.summary?.total) || 0;
      segment.fileChanges.push({
        ts: ts || null,
        turnId: event.turnId ?? null,
        round: event.round ?? null,
        callIndex: event.callIndex ?? null,
        tool: data.tool || 'shell',
        callId: data.callId || null,
        command: data.command ?? null,
        mode: data.mode || null,
        git: data.git || null,
        summary: data.summary || null,
        files: Array.isArray(data.files) ? data.files : [],
        totalDiffBytes: data.totalDiffBytes ?? 0,
        diffTruncated: Boolean(data.diffTruncated),
      });
      continue;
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

    if (type === 'review.result') {
      segment.reviews.push({
        reviewId: data.reviewId ?? null,
        ts: ts || null,
        turnIds: Array.isArray(data.turnIds) ? data.turnIds : [],
        backend: data.backend || null,
        model: data.model || null,
        trigger: data.trigger || null,
        verdict: data.verdict || null,
        text: data.text || '',
        threadId: data.threadId || null,
        durationMs: data.durationMs ?? null,
      });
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
  const stepsByKey = new Map();
  const pendingFileChanges = new Map();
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

    if (type === 'file.changes' && (!data.tool || data.tool === 'shell')) {
      const key = `${event.turnId ?? 0}:${event.round ?? 0}:${event.callIndex ?? 0}`;
      const changeSummary = {
        mode: data.mode || null,
        git: data.git || null,
        summary: data.summary || null,
        files: Array.isArray(data.files) ? data.files : [],
        totalDiffBytes: data.totalDiffBytes ?? 0,
        diffTruncated: Boolean(data.diffTruncated),
      };
      const existingStep = stepsByKey.get(key);
      if (existingStep) existingStep.fileChanges = changeSummary;
      else pendingFileChanges.set(key, changeSummary);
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
        fileChanges: pendingFileChanges.get(`${turnId}:${round}:${callIndex}`) ?? null,
        annotations: [],
      };
      stepsByKey.set(`${turnId}:${round}:${callIndex}`, step);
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
