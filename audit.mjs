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
export const editStepSchemaVersion = 'neon.training.edit-step.v1';
export const preferencePairSchemaVersion = 'neon.training.preference.v1';

const secretPatterns = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[redacted-private-key]'],
  [/AIza[0-9A-Za-z_-]{35}/g, '[redacted]'],
  [/ghp_[0-9A-Za-z]{36}/g, '[redacted]'],
  [/github_pat_[0-9A-Za-z_]{20,}/g, '[redacted]'],
  [/AKIA[0-9A-Z]{16}/g, '[redacted]'],
  [/hf_[A-Za-z0-9]{20,}/g, '[redacted]'],
  [/xox[baprs]-[0-9A-Za-z-]{10,}/g, '[redacted]'],
  [/(?:sk|rk|pk)_(?:live|test)_[0-9A-Za-z]{16,}/g, '[redacted]'],
  [/sk-(?:proj-|ant-|or-v1-)?[0-9A-Za-z_-]{20,}/g, '[redacted]'],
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

async function readFileSnapshot(absPath, { maxTextBytes = 256 * 1024, maxHashBytes = 8 * 1024 * 1024, redactContent = false, cached = null } = {}) {
  let info;
  try {
    info = await stat(absPath);
  } catch {
    return { exists: false };
  }
  if (!info.isFile()) return { exists: false };
  if (
    cached?.exists &&
    cached.bytes === info.size &&
    cached.mtimeMs === info.mtimeMs &&
    Boolean(cached.redacted) === Boolean(redactContent)
  ) {
    return cached;
  }
  if (info.size > maxHashBytes) {
    return { exists: true, bytes: info.size, mtimeMs: info.mtimeMs, sha256: null, binary: false, text: null, redacted: redactContent, tooLarge: true };
  }
  try {
    const buf = await readFile(absPath);
    const decoded = decodeBufferSnapshot(buf, { maxTextBytes, redactContent });
    decoded.mtimeMs = info.mtimeMs;
    return decoded;
  } catch {
    return { exists: false };
  }
}

async function runConcurrent(items, concurrency, worker) {
  if (!items.length) return;
  let next = 0;
  const count = Math.min(concurrency, items.length);
  await Promise.all(Array.from({ length: count }, async () => {
    while (next < items.length) {
      const idx = next++;
      await worker(items[idx], idx);
    }
  }));
}

const gitRepoRootCache = new Map();

async function resolveGitRepoRoot(workspaceReal) {
  if (gitRepoRootCache.has(workspaceReal)) {
    return gitRepoRootCache.get(workspaceReal);
  }
  const topLevelRaw = await runGit(workspaceReal, ['rev-parse', '--show-toplevel']);
  if (!topLevelRaw) return null;
  let result = null;
  try {
    result = await realpath(topLevelRaw);
  } catch {
    result = resolve(topLevelRaw);
  }
  if (gitRepoRootCache.size >= 64) {
    const firstKey = gitRepoRootCache.keys().next().value;
    if (firstKey !== undefined) gitRepoRootCache.delete(firstKey);
  }
  gitRepoRootCache.set(workspaceReal, result);
  return result;
}

function sliceAfterSpaces(str, count) {
  let pos = 0;
  for (let i = 0; i < count; i++) {
    const idx = str.indexOf(' ', pos);
    if (idx === -1) return '';
    pos = idx + 1;
  }
  return str.slice(pos);
}

function parseGitPorcelainV2Z(raw) {
  let branch = null;
  let commit = null;
  const entries = [];
  if (!raw) return { branch, commit, entries };
  const tokens = raw.split('\0');
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token) continue;
    if (token.startsWith('# branch.oid ')) {
      const oid = token.slice('# branch.oid '.length).trim();
      commit = oid && oid !== '(initial)' ? oid : null;
      continue;
    }
    if (token.startsWith('# branch.head ')) {
      const head = token.slice('# branch.head '.length).trim();
      branch = head === '(detached)' ? 'HEAD' : (head || null);
      continue;
    }
    if (token.startsWith('# ')) continue;
    if (token.startsWith('? ')) {
      const path = token.slice(2);
      if (path) entries.push({ path, origPath: null, indexStatus: '?', worktreeStatus: '?' });
      continue;
    }
    if (token.startsWith('1 ') && token.length >= 5) {
      const indexStatus = token[2] === '.' ? ' ' : token[2];
      const worktreeStatus = token[3] === '.' ? ' ' : token[3];
      const path = sliceAfterSpaces(token, 8);
      if (path) entries.push({ path, origPath: null, indexStatus, worktreeStatus });
      continue;
    }
    if (token.startsWith('2 ') && token.length >= 5) {
      const indexStatus = token[2] === '.' ? ' ' : token[2];
      const worktreeStatus = token[3] === '.' ? ' ' : token[3];
      const path = sliceAfterSpaces(token, 9);
      const origPath = tokens[++i] || null;
      if (path) entries.push({ path, origPath, indexStatus, worktreeStatus });
      continue;
    }
    if (token.startsWith('u ') && token.length >= 5) {
      const indexStatus = token[2] === '.' ? ' ' : token[2];
      const worktreeStatus = token[3] === '.' ? ' ' : token[3];
      const path = sliceAfterSpaces(token, 10);
      if (path) entries.push({ path, origPath: null, indexStatus, worktreeStatus });
    }
  }
  return { branch, commit, entries };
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
  previousSnapshot = null,
} = {}) {
  if (!workspace) return null;
  let workspaceReal;
  try {
    workspaceReal = await realpath(workspace);
  } catch {
    return null;
  }

  let repoRootReal = previousSnapshot?.mode === 'git' && previousSnapshot.workspaceReal === workspaceReal
    ? previousSnapshot.repoRootReal
    : await resolveGitRepoRoot(workspaceReal);

  if (repoRootReal) {
    const porcelainV2 = await runGitRaw(workspaceReal, ['status', '--porcelain=v2', '--branch', '-z', '-uall', '--', '.']);
    if (porcelainV2 === null) {
      // Cached repo root may no longer be valid; clear cache and fall back.
      gitRepoRootCache.delete(workspaceReal);
      repoRootReal = null;
    } else {
      const { branch, commit, entries: parsed } = parseGitPorcelainV2Z(porcelainV2);
      const prevFiles = previousSnapshot?.mode === 'git' ? previousSnapshot.files : null;
      const tasks = [];
      const seenPaths = new Set();
      let truncated = false;

      for (const item of parsed) {
        if (seenPaths.size >= maxTrackedFiles) {
          truncated = true;
          break;
        }
        const wsRelPath = toWorkspaceRelPath(workspaceReal, repoRootReal, item.path);
        if (wsRelPath && !seenPaths.has(item.path)) {
          seenPaths.add(item.path);
          tasks.push({
            repoRelPath: item.path,
            wsRelPath,
            indexStatus: item.indexStatus,
            worktreeStatus: item.worktreeStatus,
            origPath: item.origPath,
          });
        }
        if (item.origPath && !seenPaths.has(item.origPath) && seenPaths.size < maxTrackedFiles) {
          const origWsRel = toWorkspaceRelPath(workspaceReal, repoRootReal, item.origPath);
          if (origWsRel) {
            seenPaths.add(item.origPath);
            tasks.push({
              repoRelPath: item.origPath,
              wsRelPath: origWsRel,
              indexStatus: item.indexStatus,
              worktreeStatus: item.worktreeStatus,
              origPath: null,
            });
          }
        }
      }

      const files = new Map();
      await runConcurrent(tasks, 16, async task => {
        const absPath = resolve(repoRootReal, task.repoRelPath);
        const cached = prevFiles?.get(task.repoRelPath)?.snapshot ?? null;
        const snap = await readFileSnapshot(absPath, {
          maxTextBytes,
          redactContent: protectedPath(task.wsRelPath),
          cached,
        });
        files.set(task.repoRelPath, {
          ...task,
          snapshot: snap,
        });
      });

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
  }

  // Lightweight filesystem fallback for non-git workspaces.
  const prevFsFiles = previousSnapshot?.mode === 'fs' && previousSnapshot.workspaceReal === workspaceReal
    ? previousSnapshot.files
    : null;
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
      const prevItem = prevFsFiles?.get(wsRelPath);
      const reusedSnap = prevItem?.snapshot && prevItem.size === info.size && prevItem.mtimeMs === info.mtimeMs
        ? prevItem.snapshot
        : null;
      files.set(wsRelPath, {
        wsRelPath,
        absPath,
        size: info.size,
        mtimeMs: info.mtimeMs,
        snapshot: reusedSnap,
      });
    }
  }

  // For modest non-git workspaces, preload small text snapshots concurrently (reusing unchanged cached snapshots).
  if (files.size <= 250 && totalBytes <= 4 * 1024 * 1024) {
    const toRead = [...files.values()].filter(item => !item.snapshot);
    await runConcurrent(toRead, 16, async item => {
      item.snapshot = await readFileSnapshot(item.absPath, {
        maxTextBytes: Math.min(maxTextBytes, 131072),
        redactContent: protectedPath(item.wsRelPath),
      });
    });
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

export function parseAuditJsonl(text, { tolerant = false } = {}) {
  const events = [];
  const lines = String(text).split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      events.push(JSON.parse(line));
    } catch (error) {
      if (tolerant) continue;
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

const editToolNames = new Set(['edit_file', 'multi_edit', 'write_file', 'delete_file', 'move_file']);
const verificationCommandPattern = /\b(?:test|check|lint|tsc|typecheck|pytest|cargo\s+(?:test|check|clippy|build)|go\s+(?:test|vet|build)|jest|vitest|mocha|rspec|phpunit|mvn\s+test|gradle\s+test|npm\s+run\s+(?:test|check|lint|build)|pnpm\s+(?:test|check|lint|build)|yarn\s+(?:test|check|lint|build)|node\s+--(?:test|check)|make\s+(?:test|check))\b/i;

function normalizeJsonSchemaNode(schema) {
  if (!schema || typeof schema !== 'object') return schema;
  if (Array.isArray(schema)) return schema.map(normalizeJsonSchemaNode);
  const out = {};
  for (const [k, v] of Object.entries(schema)) {
    if (k === 'type' && typeof v === 'string') {
      out[k] = v.toLowerCase();
    } else if (k === 'properties' && v && typeof v === 'object' && !Array.isArray(v)) {
      const props = {};
      for (const [pk, pv] of Object.entries(v)) {
        props[pk] = normalizeJsonSchemaNode(pv);
      }
      out[k] = props;
    } else if (k === 'items' && v && typeof v === 'object') {
      out[k] = normalizeJsonSchemaNode(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function normalizeToolsForTraining(tools) {
  if (!Array.isArray(tools)) return [];
  return tools.map(tool => {
    if (!tool || typeof tool !== 'object') return tool;
    if (tool.type === 'function' && tool.function && typeof tool.function === 'object') {
      return {
        type: 'function',
        function: {
          name: tool.function.name,
          description: tool.function.description || '',
          parameters: normalizeJsonSchemaNode(tool.function.parameters || { type: 'object', properties: {} }),
        },
      };
    }
    return {
      type: 'function',
      function: {
        name: tool.name,
        description: tool.description || '',
        parameters: normalizeJsonSchemaNode(tool.parameters || { type: 'object', properties: {} }),
      },
    };
  });
}

function toTrainingToolResult(data) {
  if (data.modelResult && typeof data.modelResult === 'object') {
    return data.modelResult;
  }
  if (data.tool === 'shell') {
    if (data.status === 'declined') {
      return { error: data.error || 'User declined the command.' };
    }
    if (data.status === 'cancelled') {
      return { error: 'Command cancelled.', exitCode: data.exitCode ?? null, signal: data.signal ?? null };
    }
    if (data.background === true) {
      return data.result ?? {
        jobId: data.jobId ?? null,
        pid: data.pid ?? null,
        status: data.status === 'ok' ? 'running' : data.status,
        background: true,
        command: data.command ?? '',
      };
    }
    return {
      exitCode: data.exitCode ?? null,
      signal: data.signal ?? null,
      ...(data.timedOut ? { timedOut: true } : {}),
      ...(data.error ? { error: data.error } : {}),
      stdout: data.modelStdout ?? data.stdout ?? '',
      stderr: data.modelStderr ?? data.stderr ?? '',
      ...(Array.isArray(data.backgroundJobs) && data.backgroundJobs.length ? { backgroundJobs: data.backgroundJobs } : {}),
    };
  }
  if (data.status === 'declined') {
    return { error: data.error || 'User declined the tool call.' };
  }
  if (data.status === 'cancelled') {
    return { error: data.error || 'Tool call cancelled.' };
  }
  if (data.status === 'error') {
    return {
      error: data.error || 'Tool failed.',
      ...(data.invalidArgsError ? { invalidArgsError: data.invalidArgsError } : {}),
    };
  }
  return data.result ?? {};
}

function computeTrajectorySignals(segment, tracking) {
  const hasFileChanges = segment.stats.filesChanged > 0 || segment.fileChanges.length > 0;
  const verifiedAfterLastEdit = hasFileChanges
    ? (tracking.lastVerificationSeq > tracking.lastEditSeq && tracking.lastVerificationPassed)
    : tracking.lastVerificationPassed;
  const firstTryEditRate = tracking.editAttempts > 0
    ? Number((tracking.editSuccesses / tracking.editAttempts).toFixed(3))
    : null;
  const reviewVerdicts = segment.reviews.map(r => r.verdict).filter(Boolean);
  const finalReviewVerdict = reviewVerdicts.length ? reviewVerdicts.at(-1) : null;
  const resolvedByReview = reviewVerdicts.includes('issues') && finalReviewVerdict === 'lgtm';
  const hadSteer = segment.stats.steers > 0;
  const hadUndo = segment.stats.undos > 0;
  const hadCancel = segment.stats.cancelledTurns > 0;
  const hadDeclinedTool = segment.stats.declinedToolCalls > 0;
  const hadTruncation = segment.stats.truncatedResponses > 0;
  const hadLoopGuard = segment.stats.loopGuards > 0;

  let tier = 'silver';
  if (segment.stats.completedTurns === 0 || (segment.stats.failedTurns > 0 && segment.stats.completedTurns === 0)) {
    tier = 'failed';
  } else if (
    !hadUndo &&
    !hadCancel &&
    !hadDeclinedTool &&
    !hadTruncation &&
    segment.stats.failedTurns === 0 &&
    (finalReviewVerdict === 'lgtm' || (hasFileChanges && verifiedAfterLastEdit) || (!hasFileChanges && !hadSteer && segment.annotations.some(a => a.label === 'good')))
  ) {
    tier = 'gold';
  } else if (hadUndo || hadSteer || hadDeclinedTool || hadTruncation || hadLoopGuard || finalReviewVerdict === 'issues') {
    tier = 'mixed';
  }

  return {
    hasFileChanges,
    verifiedAfterLastEdit,
    lastVerificationCommand: tracking.lastVerificationCommand || null,
    firstTryEditRate,
    reviewVerdicts,
    finalReviewVerdict,
    resolvedByReview,
    hadSteer,
    hadUndo,
    hadCancel,
    hadDeclinedTool,
    hadTruncation,
    hadLoopGuard,
    tier,
  };
}

export function buildTrajectories(events, { contextMode = 'full' } = {}) {
  const exactContext = String(contextMode || 'full').trim().toLowerCase() === 'exact';
  const trajectories = [];
  let sessionMeta = {
    sessionId: null,
    provider: null,
    model: null,
    effort: null,
    environment: null,
    baseline: null,
    resumedFrom: null,
    systemInstruction: null,
    tools: [],
  };
  let segmentIndex = 0;
  let segment = null;
  let tracking = null;
  let eventSeq = 0;
  const callIdMap = new Map();
  const toolMessageByKey = new Map();

  function startSegment() {
    const messages = [];
    if (sessionMeta.systemInstruction) {
      messages.push({ role: 'system', content: sessionMeta.systemInstruction });
    }
    callIdMap.clear();
    toolMessageByKey.clear();
    tracking = {
      lastEditSeq: -1,
      lastVerificationSeq: -1,
      lastVerificationPassed: false,
      lastVerificationCommand: null,
      editAttempts: 0,
      editSuccesses: 0,
    };
    segment = {
      schema: trajectorySchemaVersion,
      sessionId: sessionMeta.sessionId,
      segmentIndex: segmentIndex++,
      startedAt: null,
      endedAt: null,
      turnIds: [],
      provider: sessionMeta.provider,
      environment: sessionMeta.environment,
      baseline: sessionMeta.baseline,
      resumedFrom: sessionMeta.resumedFrom,
      model: sessionMeta.model,
      effort: sessionMeta.effort,
      tools: normalizeToolsForTraining(sessionMeta.tools),
      messages,
      fileChanges: [],
      netPatches: [],
      reviews: [],
      subagentTraces: [],
      backgroundEvents: [],
      compressions: [],
      prunings: [],
      undos: [],
      plan: [],
      annotations: [],
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        thoughtTokens: 0,
        cachedTokens: 0,
        costUsd: 0,
        modelDurationMs: 0,
      },
      stats: {
        turns: 0,
        completedTurns: 0,
        failedTurns: 0,
        cancelledTurns: 0,
        modelCalls: 0,
        modelErrors: 0,
        retries: 0,
        truncatedResponses: 0,
        loopGuards: 0,
        toolCalls: 0,
        shellCalls: 0,
        shellSuccesses: 0,
        shellFailures: 0,
        backgroundShellCalls: 0,
        declinedShellCalls: 0,
        declinedToolCalls: 0,
        editCalls: 0,
        editSuccesses: 0,
        editFailures: 0,
        steers: 0,
        undos: 0,
        prunings: 0,
        fileChangeEvents: 0,
        filesChanged: 0,
      },
      signals: null,
    };
  }

  function finalizeSegment() {
    if (!segment || segment.stats.turns === 0) return;
    segment.usage.costUsd = Number(segment.usage.costUsd.toFixed(6));
    segment.signals = computeTrajectorySignals(segment, tracking);
    trajectories.push(segment);
    segment = null;
  }

  for (const event of events) {
    if (!event || typeof event !== 'object') continue;
    eventSeq++;
    const { type, data = {}, ts } = event;

    if (type === 'session.start') {
      finalizeSegment();
      sessionMeta = {
        sessionId: event.sessionId || null,
        provider: data.provider || null,
        model: data.model || null,
        effort: data.effort || null,
        environment: data.environment || null,
        baseline: null,
        resumedFrom: data.resumedFrom || null,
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
      tracking.lastEditSeq = eventSeq;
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

    if (type === 'turn.patch') {
      segment.netPatches.push({
        ts: ts || null,
        turnId: event.turnId ?? null,
        files: Array.isArray(data.files) ? data.files : [],
        totalFiles: data.totalFiles ?? 0,
        totalDiffBytes: data.totalDiffBytes ?? 0,
        diffTruncated: Boolean(data.diffTruncated),
      });
      continue;
    }

    if (type === 'subagent.trace') {
      segment.subagentTraces.push({
        ts: ts || null,
        turnId: event.turnId ?? null,
        round: event.round ?? null,
        parentCallId: data.parentCallId || null,
        tool: data.tool || 'delegate_explore',
        model: data.model || null,
        question: data.question || '',
        path: data.path || '.',
        rounds: data.rounds ?? 0,
        toolCalls: data.toolCalls ?? 0,
        durationMs: data.durationMs ?? null,
        usage: data.usage || null,
        messages: Array.isArray(data.messages) ? data.messages : [],
      });
      continue;
    }

    if (type === 'background.exit') {
      segment.backgroundEvents.push({
        ts: ts || null,
        jobId: data.jobId || null,
        pid: data.pid ?? null,
        command: data.command || '',
        status: data.status || null,
        exitCode: data.exitCode ?? null,
        signal: data.signal ?? null,
        durationMs: data.durationMs ?? null,
        managed: Boolean(data.managed),
        outputTail: data.outputTail ?? null,
      });
      continue;
    }

    if (type === 'plan.updated') {
      if (Array.isArray(data.steps)) {
        segment.plan = data.steps;
      }
      continue;
    }

    if (type === 'session.reset' || type === 'session.resumed') {
      segment.endedAt = ts || segment.endedAt;
      finalizeSegment();
      startSegment();
      segment.startedAt = ts || null;
      if (type === 'session.resumed') {
        segment.resumedFrom = data.resumedFrom || null;
      } else {
        segment.resumedFrom = null;
      }
      continue;
    }

    if (type === 'session.setting') {
      if (data.key === 'effort') {
        sessionMeta.effort = data.value;
        segment.effort = data.value;
      }
      continue;
    }

    if (type === 'context.pruned') {
      segment.stats.prunings++;
      segment.prunings.push({
        ts: ts || null,
        prunedCount: data.prunedCount ?? 0,
        bytesSaved: data.bytesSaved ?? 0,
        tokensAfter: data.tokensAfter ?? null,
      });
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
      if (exactContext && typeof data.summary === 'string' && data.summary.trim()) {
        const nextMsgs = [];
        if (sessionMeta.systemInstruction) {
          nextMsgs.push({ role: 'system', content: sessionMeta.systemInstruction });
        }
        nextMsgs.push({ role: 'user', content: 'Recall the summary of our earlier conversation.' });
        nextMsgs.push({ role: 'assistant', content: data.summary.trim() });
        segment.messages = nextMsgs;
      }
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
        ...(data.inputSource ? { inputSource: data.inputSource } : {}),
      });
      continue;
    }

    if (type === 'turn.steer') {
      const notes = Array.isArray(data.notes) ? data.notes.map(String).filter(Boolean) : [];
      if (notes.length) {
        segment.stats.steers += notes.length;
        segment.messages.push({
          role: 'user',
          content: notes.map(n => `[Mid-turn user steering]: ${n}`).join('\n'),
          steered: true,
        });
      }
      continue;
    }

    if (type === 'turn.undo') {
      segment.stats.undos++;
      segment.undos.push({
        ts: ts || null,
        undoneTurnId: data.undoneTurnId ?? event.turnId ?? null,
        files: Array.isArray(data.files) ? data.files : [],
      });
      continue;
    }

    if (type === 'model.retry') {
      segment.stats.retries++;
      continue;
    }

    if (type === 'model.error') {
      segment.stats.modelErrors++;
      continue;
    }

    if (type === 'model.response') {
      segment.stats.modelCalls++;
      if (data.truncated) segment.stats.truncatedResponses++;
      const u = data.usage && typeof data.usage === 'object' ? data.usage : null;
      if (u) {
        segment.usage.inputTokens += Number(u.promptTokenCount ?? u.inputTokens ?? 0) || 0;
        segment.usage.outputTokens += Number(u.candidatesTokenCount ?? u.outputTokens ?? 0) || 0;
        segment.usage.thoughtTokens += Number(u.thoughtsTokenCount ?? u.thoughtTokens ?? 0) || 0;
        segment.usage.cachedTokens += Number(u.cachedContentTokenCount ?? u.cachedTokens ?? 0) || 0;
        segment.usage.costUsd += Number(u.costUsd ?? 0) || 0;
      }
      if (typeof data.durationMs === 'number' && Number.isFinite(data.durationMs)) {
        segment.usage.modelDurationMs += data.durationMs;
      }
      const turnId = event.turnId ?? 0;
      const round = event.round ?? 0;
      const msg = {
        role: 'assistant',
        content: typeof data.text === 'string' ? data.text : '',
      };
      if (typeof data.thoughts === 'string' && data.thoughts) {
        msg.reasoning = data.thoughts;
      }
      if (data.truncated) {
        msg.truncated = true;
        if (data.finishReason) msg.finishReason = data.finishReason;
      }
      if (typeof data.durationMs === 'number') msg.durationMs = data.durationMs;
      if (u && Object.keys(u).length) msg.usage = u;
      if (Array.isArray(data.toolCalls) && data.toolCalls.length) {
        msg.tool_calls = data.toolCalls.map((call, idx) => {
          const id = call.id || `call_${turnId}_${round}_${idx}`;
          callIdMap.set(`${turnId}:${round}:${idx}`, id);
          return {
            id,
            type: 'function',
            function: {
              name: call.name,
              arguments: call.rawArgs !== undefined ? String(call.rawArgs) : JSON.stringify(call.args ?? {}),
            },
            ...(call.invalidArgsError ? { invalidArgsError: call.invalidArgsError } : {}),
          };
        });
      }
      segment.messages.push(msg);
      continue;
    }

    if (type === 'tool.loop_guard') {
      segment.stats.loopGuards++;
      const key = `${event.turnId ?? 0}:${event.round ?? 0}:${event.callIndex ?? 0}`;
      const toolMsg = toolMessageByKey.get(key);
      if (toolMsg && typeof data.loopGuard === 'string') {
        try {
          const parsed = JSON.parse(toolMsg.content);
          if (parsed && typeof parsed === 'object') {
            parsed.loopGuard = data.loopGuard;
            toolMsg.content = JSON.stringify(parsed);
          }
        } catch {}
      }
      continue;
    }

    if (type === 'tool.result') {
      segment.stats.toolCalls++;
      const turnId = event.turnId ?? 0;
      const round = event.round ?? 0;
      const callIndex = event.callIndex ?? 0;
      const key = `${turnId}:${round}:${callIndex}`;
      const callId = data.callId || callIdMap.get(key) || `call_${turnId}_${round}_${callIndex}`;
      if (data.status === 'declined') {
        segment.stats.declinedToolCalls++;
      }
      if (data.tool === 'shell') {
        segment.stats.shellCalls++;
        if (data.background === true) {
          segment.stats.backgroundShellCalls++;
          if (data.status === 'declined') segment.stats.declinedShellCalls++;
          else if (data.status === 'ok') segment.stats.shellSuccesses++;
          else segment.stats.shellFailures++;
        } else if (data.status === 'declined') {
          segment.stats.declinedShellCalls++;
        } else if (data.status === 'ok' && data.exitCode === 0) {
          segment.stats.shellSuccesses++;
        } else {
          segment.stats.shellFailures++;
        }
        if (data.background !== true && typeof data.command === 'string' && verificationCommandPattern.test(data.command)) {
          tracking.lastVerificationSeq = eventSeq;
          tracking.lastVerificationPassed = data.status === 'ok' && data.exitCode === 0;
          tracking.lastVerificationCommand = data.command;
        }
      } else if (editToolNames.has(data.tool)) {
        segment.stats.editCalls++;
        tracking.editAttempts++;
        if (data.status === 'ok') {
          segment.stats.editSuccesses++;
          tracking.editSuccesses++;
          tracking.lastEditSeq = eventSeq;
        } else {
          segment.stats.editFailures++;
        }
      }
      const toolMsg = {
        role: 'tool',
        tool_call_id: callId,
        name: data.tool || 'unknown',
        content: JSON.stringify(toTrainingToolResult(data)),
      };
      toolMessageByKey.set(key, toolMsg);
      segment.messages.push(toolMsg);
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

export function buildEditSteps(events) {
  const steps = [];
  let sessionId = null;
  let environment = null;
  let model = null;
  const turns = new Map();
  const callsByKey = new Map();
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
      turns.set(turnId, { turnId, userGoal: userPartsToText(data.parts), failedPaths: new Set() });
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
    if (type === 'tool.call' && editToolNames.has(data.tool)) {
      const key = `${event.turnId ?? 0}:${event.round ?? 0}:${event.callIndex ?? 0}`;
      callsByKey.set(key, { tool: data.tool, args: data.args ?? {} });
      continue;
    }
    if (type === 'tool.approval' && editToolNames.has(data.tool)) {
      const key = `${event.turnId ?? 0}:${event.round ?? 0}:${event.callIndex ?? 0}`;
      approvals.set(key, { decision: data.decision || null, durationMs: data.durationMs ?? null });
      continue;
    }
    if (type === 'file.changes' && editToolNames.has(data.tool)) {
      const key = `${event.turnId ?? 0}:${event.round ?? 0}:${event.callIndex ?? 0}`;
      const changeSummary = {
        mode: data.mode || null,
        summary: data.summary || null,
        files: Array.isArray(data.files) ? data.files : [],
        totalDiffBytes: data.totalDiffBytes ?? 0,
        diffTruncated: Boolean(data.diffTruncated),
      };
      const existing = stepsByKey.get(key);
      if (existing) existing.fileChanges = changeSummary;
      else pendingFileChanges.set(key, changeSummary);
      continue;
    }
    if (type === 'tool.result' && editToolNames.has(data.tool)) {
      const turnId = event.turnId ?? 0;
      const round = event.round ?? 0;
      const callIndex = event.callIndex ?? 0;
      const key = `${turnId}:${round}:${callIndex}`;
      const turn = turns.get(turnId) || { turnId, userGoal: '', failedPaths: new Set() };
      const reason = roundReasoning.get(`${turnId}:${round}`) || { thoughts: '', text: '' };
      const callInfo = callsByKey.get(key) || { tool: data.tool, args: data.args ?? {} };
      const approval = approvals.get(key) || null;
      const targetPath = data.path || callInfo.args?.path || callInfo.args?.to || null;
      const succeeded = data.status === 'ok';
      const firstTry = targetPath ? !turn.failedPaths.has(targetPath) : true;
      if (!succeeded && targetPath) turn.failedPaths.add(targetPath);

      const step = {
        schema: editStepSchemaVersion,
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
        tool: data.tool,
        path: targetPath,
        args: callInfo.args,
        approval: approval?.decision ?? null,
        status: data.status || null,
        succeeded,
        firstTry,
        error: data.error ?? null,
        diagnostics: data.diagnostics ?? null,
        durationMs: data.durationMs ?? null,
        fileChanges: pendingFileChanges.get(key) ?? null,
        annotations: [],
      };
      stepsByKey.set(key, step);
      steps.push(step);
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

export function buildPreferencePairs(events) {
  const pairs = [];
  let sessionId = null;
  let model = null;
  let environment = null;
  let systemInstruction = null;
  const historyMessages = [];
  const turns = new Map();
  const reviews = [];
  const undos = [];
  const annotations = [];

  for (const event of events) {
    if (!event || typeof event !== 'object') continue;
    const { type, data = {}, ts } = event;
    if (type === 'session.start') {
      sessionId = event.sessionId || sessionId;
      model = data.model || model;
      environment = data.environment || environment;
      systemInstruction = data.systemInstruction || systemInstruction;
      historyMessages.length = 0;
      if (systemInstruction) historyMessages.push({ role: 'system', content: systemInstruction });
      continue;
    }
    if (type === 'session.reset' || type === 'session.resumed') {
      historyMessages.length = 0;
      if (systemInstruction) historyMessages.push({ role: 'system', content: systemInstruction });
      continue;
    }
    if (type === 'turn.start') {
      const turnId = event.turnId ?? 0;
      const promptText = userPartsToText(data.parts);
      const contextSnapshot = historyMessages.map(m => ({ ...m }));
      historyMessages.push({ role: 'user', content: promptText });
      turns.set(turnId, {
        turnId,
        ts: ts || null,
        userPrompt: promptText,
        contextMessages: [...contextSnapshot, { role: 'user', content: promptText }],
        rounds: [],
        fileChanges: [],
        netPatch: null,
        steers: [],
        declinedCalls: [],
        approvedCalls: [],
        finalReply: '',
        status: 'in_progress',
      });
      continue;
    }
    const turnId = event.turnId ?? null;
    const turn = turnId !== null ? turns.get(turnId) : null;

    if (type === 'model.response' && turn) {
      const roundObj = {
        round: event.round ?? turn.rounds.length + 1,
        text: typeof data.text === 'string' ? data.text : '',
        thoughts: typeof data.thoughts === 'string' ? data.thoughts : '',
        toolCalls: Array.isArray(data.toolCalls) ? data.toolCalls : [],
      };
      turn.rounds.push(roundObj);
      if (roundObj.text.trim()) turn.finalReply = roundObj.text.trim();
      historyMessages.push({
        role: 'assistant',
        content: roundObj.text,
        ...(roundObj.thoughts ? { reasoning: roundObj.thoughts } : {}),
        ...(roundObj.toolCalls.length ? { tool_calls: roundObj.toolCalls } : {}),
      });
      continue;
    }
    if (type === 'tool.result' && turn) {
      historyMessages.push({
        role: 'tool',
        tool_call_id: data.callId || `call_${turnId}_${event.round ?? 0}_${event.callIndex ?? 0}`,
        name: data.tool || 'unknown',
        content: JSON.stringify(toTrainingToolResult(data)),
      });
      continue;
    }
    if (type === 'file.changes' && turn) {
      turn.fileChanges.push({
        tool: data.tool || 'shell',
        files: Array.isArray(data.files) ? data.files : [],
      });
      continue;
    }
    if (type === 'turn.patch' && turn) {
      turn.netPatch = data;
      continue;
    }
    if (type === 'tool.approval' && turn) {
      if (data.decision === 'declined') {
        turn.declinedCalls.push({
          round: event.round ?? null,
          tool: data.tool || null,
          command: data.command ?? null,
          path: data.path ?? null,
        });
      } else if (data.decision === 'approved' || data.decision === 'approved_always' || data.decision === 'auto_approved') {
        turn.approvedCalls.push({
          round: event.round ?? null,
          tool: data.tool || null,
          command: data.command ?? null,
          path: data.path ?? null,
        });
      }
      continue;
    }
    if (type === 'turn.steer' && turn) {
      const notes = Array.isArray(data.notes) ? data.notes.map(String).filter(Boolean) : [];
      if (notes.length) {
        turn.steers.push({
          afterRound: event.round ?? turn.rounds.length,
          notes,
        });
      }
      continue;
    }
    if (type === 'turn.undo') {
      undos.push({
        undoneTurnId: data.undoneTurnId ?? event.turnId ?? null,
        files: Array.isArray(data.files) ? data.files : [],
        ts: ts || null,
      });
      continue;
    }
    if (type === 'turn.annotation') {
      annotations.push({
        turnId: event.turnId ?? data.turnId ?? null,
        label: String(data.label || '').toLowerCase(),
        note: data.note || null,
      });
      continue;
    }
    if (type === 'turn.end' && turn) {
      turn.status = data.status || 'completed';
      if (typeof data.finalReply === 'string' && data.finalReply.trim()) turn.finalReply = data.finalReply.trim();
      continue;
    }
    if (type === 'review.result') {
      reviews.push({
        reviewId: data.reviewId ?? null,
        ts: ts || null,
        turnIds: Array.isArray(data.turnIds) ? data.turnIds : [],
        backend: data.backend || null,
        model: data.model || null,
        verdict: data.verdict || null,
        text: data.text || '',
      });
    }
  }

  // 1. Reviewer loop pairs: (issues/suggestions turn -> reviewer critique -> subsequent lgtm fix turn).
  for (let i = 0; i < reviews.length - 1; i++) {
    const rev = reviews[i];
    if (rev.verdict !== 'issues' && rev.verdict !== 'suggestions') continue;
    const nextRev = reviews[i + 1];
    if (nextRev.verdict !== 'lgtm') continue;
    const rejectedTurnId = rev.turnIds.at(-1);
    const chosenTurnId = nextRev.turnIds.at(-1);
    const rejectedTurn = rejectedTurnId != null ? turns.get(rejectedTurnId) : null;
    const chosenTurn = chosenTurnId != null ? turns.get(chosenTurnId) : null;
    if (!rejectedTurn || !chosenTurn || rejectedTurnId === chosenTurnId) continue;
    pairs.push({
      schema: preferencePairSchemaVersion,
      source: 'reviewer_loop',
      sessionId,
      model,
      environment,
      prompt: rejectedTurn.userPrompt,
      contextMessages: rejectedTurn.contextMessages,
      critique: rev.text,
      critiqueBackend: rev.backend,
      critiqueVerdict: rev.verdict,
      rejected: {
        turnId: rejectedTurn.turnId,
        reply: rejectedTurn.finalReply,
        rounds: rejectedTurn.rounds,
        fileChanges: rejectedTurn.fileChanges,
        ...(rejectedTurn.netPatch ? { netPatch: rejectedTurn.netPatch } : {}),
      },
      chosen: {
        turnId: chosenTurn.turnId,
        reply: chosenTurn.finalReply,
        rounds: chosenTurn.rounds,
        fileChanges: chosenTurn.fileChanges,
        ...(chosenTurn.netPatch ? { netPatch: chosenTurn.netPatch } : {}),
      },
    });
  }

  // 2. Human mid-turn /steer & declined-approval pairs.
  for (const turn of turns.values()) {
    for (const steer of turn.steers) {
      const beforeRounds = turn.rounds.filter(r => r.round <= steer.afterRound);
      const afterRounds = turn.rounds.filter(r => r.round > steer.afterRound);
      if (beforeRounds.length && afterRounds.length) {
        pairs.push({
          schema: preferencePairSchemaVersion,
          source: 'human_steer',
          sessionId,
          model,
          environment,
          turnId: turn.turnId,
          prompt: turn.userPrompt,
          contextMessages: turn.contextMessages,
          critique: steer.notes.join('\n'),
          rejected: { rounds: beforeRounds },
          chosen: { rounds: afterRounds, reply: turn.finalReply },
        });
      }
    }
    if (turn.declinedCalls.length && turn.approvedCalls.length) {
      for (const declined of turn.declinedCalls) {
        const laterApproved = turn.approvedCalls.find(a => (a.round ?? 0) > (declined.round ?? 0));
        if (laterApproved) {
          pairs.push({
            schema: preferencePairSchemaVersion,
            source: 'declined_approval',
            sessionId,
            model,
            environment,
            turnId: turn.turnId,
            prompt: turn.userPrompt,
            contextMessages: turn.contextMessages,
            rejected: declined,
            chosen: laterApproved,
          });
        }
      }
    }
  }

  // 3. Human /undo pairs: undone turn paired with the next completed turn that produced accepted edits.
  const turnList = [...turns.values()].sort((a, b) => a.turnId - b.turnId);
  for (const undo of undos) {
    const undoneTurn = undo.undoneTurnId != null ? turns.get(undo.undoneTurnId) : null;
    if (!undoneTurn) continue;
    const followUp = turnList.find(t => t.turnId > undoneTurn.turnId && t.status === 'completed');
    if (followUp) {
      pairs.push({
        schema: preferencePairSchemaVersion,
        source: 'user_undo',
        sessionId,
        model,
        environment,
        prompt: undoneTurn.userPrompt,
        contextMessages: undoneTurn.contextMessages,
        critique: followUp.userPrompt,
        rejected: {
          turnId: undoneTurn.turnId,
          reply: undoneTurn.finalReply,
          rounds: undoneTurn.rounds,
          fileChanges: undoneTurn.fileChanges,
          ...(undoneTurn.netPatch ? { netPatch: undoneTurn.netPatch } : {}),
        },
        chosen: {
          turnId: followUp.turnId,
          reply: followUp.finalReply,
          rounds: followUp.rounds,
          fileChanges: followUp.fileChanges,
          ...(followUp.netPatch ? { netPatch: followUp.netPatch } : {}),
        },
      });
    }
  }

  return pairs;
}

export async function exportAuditFile(inputPath, {
  format = 'trajectories',
  outputPath = null,
  onlyCompleted = false,
  minTurns = 0,
  label = '',
  verdict = '',
  verifiedOnly = false,
  contextMode = 'full',
} = {}) {
  const normalizedFormat = String(format || 'trajectories').trim().toLowerCase();
  const allowedFormats = new Set(['trajectories', 'shell', 'edit-steps', 'preference']);
  if (!allowedFormats.has(normalizedFormat)) {
    throw Error('Invalid export format. Use "trajectories", "shell", "edit-steps", or "preference".');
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
  const rawRecords = [];
  for (const file of candidateFiles) {
    const raw = await readFile(file, 'utf8');
    const events = parseAuditJsonl(raw);
    if (!events.length) continue;
    // Skip already-exported training files when scanning an audit directory.
    if (info.isDirectory() && !String(events[0]?.schema || '').startsWith('neon.audit.')) {
      continue;
    }
    inputFiles.push(file);
    let built;
    if (normalizedFormat === 'shell') built = buildShellSteps(events);
    else if (normalizedFormat === 'edit-steps') built = buildEditSteps(events);
    else if (normalizedFormat === 'preference') built = buildPreferencePairs(events);
    else built = buildTrajectories(events, { contextMode });
    rawRecords.push(...built);
  }

  const filterLabel = String(label || '').trim().toLowerCase();
  const filterVerdict = String(verdict || '').trim().toLowerCase();
  const minTurnsNum = Number.isFinite(Number(minTurns)) ? Math.max(0, Number(minTurns)) : 0;

  const records = rawRecords.filter(rec => {
    if (normalizedFormat === 'trajectories') {
      if (onlyCompleted && (rec.stats.completedTurns === 0 || rec.stats.failedTurns > 0 || rec.stats.cancelledTurns > 0)) return false;
      if (minTurnsNum > 0 && rec.stats.turns < minTurnsNum) return false;
      if (filterLabel && !rec.annotations?.some(a => String(a.label || '').toLowerCase() === filterLabel)) return false;
      if (filterVerdict && String(rec.signals?.finalReviewVerdict || '').toLowerCase() !== filterVerdict) return false;
      if (verifiedOnly && !rec.signals?.verifiedAfterLastEdit) return false;
      return true;
    }
    if (normalizedFormat === 'shell' || normalizedFormat === 'edit-steps') {
      if (onlyCompleted && !rec.succeeded) return false;
      if (filterLabel && !rec.annotations?.some(a => String(a.label || '').toLowerCase() === filterLabel)) return false;
      return true;
    }
    return true;
  });

  const summary = {
    inputFiles: inputFiles.length,
    rawCount: rawRecords.length,
    count: records.length,
    filteredOut: rawRecords.length - records.length,
    ...(normalizedFormat === 'trajectories' ? {
      goldCount: records.filter(r => r.signals?.tier === 'gold').length,
      verifiedCount: records.filter(r => r.signals?.verifiedAfterLastEdit).length,
      lgtmCount: records.filter(r => r.signals?.finalReviewVerdict === 'lgtm').length,
    } : {}),
  };

  const jsonl = records.map(r => JSON.stringify(r)).join('\n') + (records.length ? '\n' : '');
  if (outputPath) {
    const resolvedOutput = resolve(outputPath);
    await mkdir(dirname(resolvedOutput), { recursive: true, mode: 0o700 });
    await writeFile(resolvedOutput, jsonl, { encoding: 'utf8', mode: 0o600 });
    return { format: normalizedFormat, records, count: records.length, outputPath: resolvedOutput, inputFiles, summary };
  }
  return { format: normalizedFormat, records, count: records.length, jsonl, inputFiles, summary };
}

export function defaultExportPath(auditFilePath, format = 'trajectories') {
  const dir = dirname(auditFilePath);
  const ext = extname(auditFilePath);
  const base = basename(auditFilePath, ext);
  return join(dir, `${base}.${format}.jsonl`);
}

export function formatRelativeTime(isoOrMs, nowMs = Date.now()) {
  const ts = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(String(isoOrMs || ''));
  if (!Number.isFinite(ts)) return 'unknown';
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 45) return 'just now';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  if (diffSec < 30 * 86400) return `${Math.floor(diffSec / 86400)}d ago`;
  return new Date(ts).toISOString().slice(0, 10);
}

function isAuditLogFilename(name) {
  return /\.(?:jsonl|ndjson)$/i.test(name) && !/\.(?:trajectories|shell|edit-steps|preference)\.jsonl$/i.test(name);
}

async function collectAuditCandidateFiles({ defaultDir = defaultAuditDir(), auditDirs = null, excludeFile = null } = {}) {
  const rawDirs = Array.isArray(auditDirs) && auditDirs.length ? auditDirs : [defaultDir];
  const uniqueDirs = [...new Set(rawDirs.filter(Boolean).map(d => resolve(d)))];
  const excludedReal = excludeFile ? await realpath(excludeFile).catch(() => resolve(excludeFile)) : null;
  const seenFiles = new Set();
  const files = [];

  for (const dir of uniqueDirs) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !isAuditLogFilename(entry.name)) continue;
      const fullPath = join(dir, entry.name);
      const real = await realpath(fullPath).catch(() => resolve(fullPath));
      if (excludedReal && real === excludedReal) continue;
      if (seenFiles.has(real)) continue;
      seenFiles.add(real);
      const info = await stat(fullPath).catch(() => null);
      files.push({
        filePath: fullPath,
        name: entry.name,
        mtimeMs: info?.mtimeMs ?? 0,
      });
    }
  }

  // Sort newest first: prefer timestamp-prefixed audit names, then mtime descending.
  files.sort((a, b) => {
    const aIso = /^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}Z_/.test(a.name);
    const bIso = /^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}Z_/.test(b.name);
    if (aIso && bIso && a.name !== b.name) return b.name.localeCompare(a.name);
    if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
    return b.name.localeCompare(a.name);
  });
  return files;
}

function extractUserPartsPreview(parts, fallbackLabel = '') {
  const userParts = Array.isArray(parts) ? parts : [];
  const text = userParts
    .map(p => (typeof p?.text === 'string' ? p.text : p?.inlineData ? `[attachment: ${p.inlineData.mimeType || 'media'}]` : ''))
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text || String(fallbackLabel || '').replace(/\s+/g, ' ').trim();
}

function summarizeAuditEvents(events, filePath, mtimeMs = 0) {
  if (!events.length || !String(events[0]?.schema || '').startsWith('neon.audit.')) return null;
  const sessionStart = events.find(e => e.type === 'session.start');
  let startIdx = 0;
  let resumedFrom = sessionStart?.data?.resumedFrom || null;
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i]?.type === 'session.reset' || events[i]?.type === 'session.resumed') {
      startIdx = i + 1;
      resumedFrom = events[i]?.type === 'session.resumed' ? (events[i]?.data?.resumedFrom || null) : null;
      break;
    }
  }
  const activeEvents = events.slice(startIdx);
  let hadSummary = false;
  let planCount = 0;
  const turnMap = new Map();
  const turnOrder = [];

  for (const ev of activeEvents) {
    if (!ev || typeof ev !== 'object') continue;
    const { type, data = {} } = ev;
    const turnId = ev.turnId ?? null;
    if (type === 'context.compressed' && typeof data.summary === 'string' && data.summary.trim()) {
      hadSummary = true;
    } else if (type === 'plan.updated' && Array.isArray(data.steps)) {
      planCount = data.steps.length;
    } else if (type === 'turn.start' && turnId !== null) {
      const prompt = extractUserPartsPreview(data.parts, data.label);
      const entry = { prompt, hasOutcome: false };
      turnMap.set(turnId, entry);
      turnOrder.push(entry);
    } else if (turnId !== null) {
      const entry = turnMap.get(turnId);
      if (!entry) continue;
      if (type === 'tool.result') entry.hasOutcome = true;
      else if (type === 'file.changes' && Array.isArray(data.files) && data.files.length) entry.hasOutcome = true;
      else if (type === 'model.response' && typeof data.text === 'string' && data.text.trim()) entry.hasOutcome = true;
      else if (type === 'turn.end') {
        if ((typeof data.finalReply === 'string' && data.finalReply.trim()) || (data.status && data.status !== 'completed')) {
          entry.hasOutcome = true;
        }
      }
    }
  }

  const resumableTurns = turnOrder.filter(t => t.prompt && t.hasOutcome);
  const firstPrompt = resumableTurns[0]?.prompt || turnOrder.find(t => t.prompt)?.prompt || '';
  const lastPrompt = resumableTurns.at(-1)?.prompt || turnOrder.filter(t => t.prompt).at(-1)?.prompt || '';
  const sessionId = sessionStart?.sessionId || events[0]?.sessionId || basename(filePath, extname(filePath));
  const startedAt = sessionStart?.ts || events[0]?.ts || (mtimeMs ? new Date(mtimeMs).toISOString() : null);
  const updatedAt = events.at(-1)?.ts || startedAt;

  return {
    filePath,
    sessionId,
    shortId: String(sessionId).slice(0, 8),
    startedAt,
    updatedAt,
    workspace: sessionStart?.data?.environment?.workspace || null,
    model: sessionStart?.data?.model || null,
    provider: sessionStart?.data?.provider || null,
    turns: resumableTurns.length,
    hadSummary,
    resumedFrom,
    planCount,
    firstPrompt: firstPrompt.slice(0, 140),
    lastPrompt: lastPrompt.slice(0, 140),
  };
}

export async function listAuditSessions({
  defaultDir = defaultAuditDir(),
  auditDirs = null,
  workspace = null,
  excludeFile = null,
  limit = 10,
  includeEmpty = false,
} = {}) {
  const candidates = await collectAuditCandidateFiles({ defaultDir, auditDirs, excludeFile });
  const targetWorkspaceReal = workspace ? await realpath(workspace).catch(() => resolve(workspace)) : null;
  const maxItems = Math.max(1, Number(limit) || 10);
  const sessions = [];

  for (const candidate of candidates) {
    const raw = await readFile(candidate.filePath, 'utf8').catch(() => '');
    const events = parseAuditJsonl(raw, { tolerant: true });
    const info = summarizeAuditEvents(events, candidate.filePath, candidate.mtimeMs);
    if (!info) continue;
    const isResumable = info.turns > 0 || info.hadSummary || Boolean(info.resumedFrom?.filePath);
    if (!includeEmpty && !isResumable) continue;
    if (targetWorkspaceReal) {
      if (!info.workspace) continue;
      const loggedReal = await realpath(info.workspace).catch(() => resolve(info.workspace));
      if (loggedReal !== targetWorkspaceReal) continue;
    }
    sessions.push(info);
    if (sessions.length >= maxItems) break;
  }

  return sessions;
}

export async function loadAuditSessionContext(target = 'latest', {
  defaultDir = defaultAuditDir(),
  auditDirs = null,
  workspace = null,
  excludeFile = null,
  _visited = null,
} = {}) {
  let filePath = null;
  const rawTarget = String(target || 'latest').trim();
  const isLatest = !rawTarget || rawTarget.toLowerCase() === 'latest' || rawTarget.toLowerCase() === 'last';

  if (isLatest) {
    const candidates = await collectAuditCandidateFiles({ defaultDir, auditDirs, excludeFile });
    if (!candidates.length) {
      const dirLabel = Array.isArray(auditDirs) && auditDirs.length ? auditDirs.join(', ') : resolve(defaultDir);
      throw Error(`No audit sessions found in ${dirLabel}.`);
    }
    const targetWorkspaceReal = workspace ? await realpath(workspace).catch(() => resolve(workspace)) : null;
    let firstValidAny = null;
    let firstValidWorkspace = null;
    let firstResumableAny = null;

    for (const candidate of candidates) {
      const raw = await readFile(candidate.filePath, 'utf8').catch(() => '');
      const events = parseAuditJsonl(raw, { tolerant: true });
      const summary = summarizeAuditEvents(events, candidate.filePath, candidate.mtimeMs);
      if (!summary) continue;
      const isResumable = summary.turns > 0 || summary.hadSummary || Boolean(summary.resumedFrom?.filePath);
      if (!firstValidAny) firstValidAny = candidate.filePath;
      if (isResumable && !firstResumableAny) firstResumableAny = candidate.filePath;

      if (targetWorkspaceReal) {
        let wsMatches = false;
        if (!summary.workspace) {
          wsMatches = true;
        } else {
          const loggedReal = await realpath(summary.workspace).catch(() => resolve(summary.workspace));
          wsMatches = loggedReal === targetWorkspaceReal;
        }
        if (wsMatches) {
          if (!firstValidWorkspace) firstValidWorkspace = candidate.filePath;
          if (isResumable) {
            filePath = candidate.filePath;
            break;
          }
        }
      } else if (isResumable) {
        filePath = candidate.filePath;
        break;
      }
    }
    if (!filePath) {
      filePath = firstValidWorkspace || firstResumableAny || firstValidAny || candidates[0].filePath;
    }
  } else {
    const resolved = resolve(rawTarget);
    let info = null;
    try {
      info = await stat(resolved);
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
    if (info) {
      if (info.isDirectory()) {
        return loadAuditSessionContext('latest', { defaultDir: resolved, workspace, excludeFile, _visited });
      }
      if (!info.isFile()) {
        throw Error('Resume target must be an audit JSONL file or directory.');
      }
      filePath = resolved;
    } else {
      // Try matching by session ID prefix or filename inside audit directories.
      const candidates = await collectAuditCandidateFiles({ defaultDir, auditDirs, excludeFile });
      const needle = rawTarget.toLowerCase();
      const matches = [];
      for (const candidate of candidates) {
        const nameLower = candidate.name.toLowerCase();
        const raw = await readFile(candidate.filePath, 'utf8').catch(() => '');
        const events = parseAuditJsonl(raw, { tolerant: true });
        const summary = summarizeAuditEvents(events, candidate.filePath, candidate.mtimeMs);
        if (!summary) continue;
        const idLower = String(summary.sessionId || '').toLowerCase();
        if (idLower === needle || nameLower === needle) {
          matches.length = 0;
          matches.push(summary);
          break;
        }
        if (idLower.startsWith(needle) || nameLower.includes(needle)) {
          matches.push(summary);
        }
      }
      if (matches.length === 1) {
        filePath = matches[0].filePath;
      } else if (matches.length > 1) {
        const preview = matches.slice(0, 4).map(m => m.shortId).join(', ');
        throw Error(`Ambiguous session "${rawTarget}" — matches ${preview}. Use a longer ID or list index.`);
      } else {
        throw Error(`No audit session matching "${rawTarget}" found.`);
      }
    }
  }

  const realFilePath = await realpath(filePath).catch(() => resolve(filePath));
  const visited = _visited instanceof Set ? _visited : new Set();
  visited.add(realFilePath);

  const raw = await readFile(filePath, 'utf8');
  const events = parseAuditJsonl(raw, { tolerant: true });
  if (!events.length) {
    throw Error(`Audit file ${filePath} is empty.`);
  }

  // Keep only events after the last session.reset or session.resumed.
  let startIdx = 0;
  let midResumedFrom = events.find(e => e?.type === 'session.start')?.data?.resumedFrom || null;
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i]?.type === 'session.reset' || events[i]?.type === 'session.resumed') {
      startIdx = i + 1;
      midResumedFrom = events[i]?.type === 'session.resumed'
        ? (events[i]?.data?.resumedFrom || null)
        : null;
      break;
    }
  }
  const activeEvents = events.slice(startIdx);

  // Restore latest active plan and Codex reviewer threadId from the active segment.
  let restoredPlan = [];
  let restoredReviewerThreadId = null;
  for (const ev of activeEvents) {
    if (ev?.type === 'plan.updated' && Array.isArray(ev?.data?.steps)) {
      restoredPlan = ev.data.steps;
    } else if (ev?.type === 'review.result' && ev?.data?.backend === 'codex' && ev?.data?.threadId) {
      restoredReviewerThreadId = ev.data.threadId;
    }
  }

  // If the segment had context compaction, start from the latest summary and replay turns after it.
  let summaryIdx = -1;
  let summaryText = '';
  for (let i = activeEvents.length - 1; i >= 0; i--) {
    if (activeEvents[i]?.type === 'context.compressed' && typeof activeEvents[i]?.data?.summary === 'string' && activeEvents[i].data.summary.trim()) {
      summaryIdx = i;
      summaryText = activeEvents[i].data.summary.trim();
      break;
    }
  }

  const contents = [];
  let hasSummary = false;
  let inheritedTurns = 0;
  let inheritedLastPrompt = '';
  let inheritedLastReply = '';
  let inheritedRecentTurns = [];
  let inheritedSummaryPreview = '';

  // If this segment began with a mid-session /resume and was not later compacted, chain-restore parent context (bounded depth).
  if (!summaryText && midResumedFrom?.filePath && visited.size < 4) {
    const parentReal = await realpath(midResumedFrom.filePath).catch(() => resolve(midResumedFrom.filePath));
    if (!visited.has(parentReal)) {
      const parent = await loadAuditSessionContext(midResumedFrom.filePath, {
        defaultDir,
        auditDirs,
        workspace,
        _visited: visited,
      }).catch(() => null);
      if (parent?.context?.contents?.length) {
        contents.push(...parent.context.contents);
        hasSummary = Boolean(parent.hadSummary);
        inheritedTurns = parent.turnsRestored || 0;
        inheritedLastPrompt = parent.lastPrompt || '';
        inheritedLastReply = parent.lastReply || '';
        if (Array.isArray(parent.recentTurns)) inheritedRecentTurns = parent.recentTurns;
        if (parent.summaryPreview) inheritedSummaryPreview = parent.summaryPreview;
        if (!restoredPlan.length && parent.plan?.length) restoredPlan = parent.plan;
        if (!restoredReviewerThreadId && parent.reviewerThreadId) restoredReviewerThreadId = parent.reviewerThreadId;
      }
    }
  }

  if (summaryText) {
    contents.push({ role: 'user', parts: [{ text: 'Recall the summary of our earlier conversation.' }] });
    contents.push({ role: 'model', parts: [{ text: summaryText }] });
    hasSummary = true;
  }

  const replayEvents = summaryIdx >= 0 ? activeEvents.slice(summaryIdx + 1) : activeEvents;
  const turns = new Map();
  const turnOrder = [];

  for (const event of replayEvents) {
    if (!event || typeof event !== 'object') continue;
    const { type, data = {} } = event;
    const turnId = event.turnId ?? null;
    if (type === 'turn.start' && turnId !== null) {
      const userParts = Array.isArray(data.parts) ? data.parts : [];
      const userText = userParts
        .map(p => (typeof p?.text === 'string' ? p.text : p?.inlineData ? `[attachment: ${p.inlineData.mimeType || 'media'}]` : ''))
        .filter(Boolean)
        .join('\n')
        .trim();
      const entry = { turnId, userText: userText || String(data.label || '').trim(), actions: [], diffs: [], reply: '', status: 'in_progress' };
      turns.set(turnId, entry);
      turnOrder.push(entry);
    } else if (type === 'tool.result' && turnId !== null) {
      const turn = turns.get(turnId);
      if (!turn) continue;
      const tool = data.tool || 'tool';
      if (tool === 'shell') {
        const cmd = String(data.command || '').replace(/\s+/g, ' ').trim().slice(0, 100);
        turn.actions.push(`shell \`${cmd}\` (${data.status === 'ok' ? `exit ${data.exitCode ?? 0}` : data.status || 'error'})`);
      } else if (data.path) {
        turn.actions.push(`${tool} ${data.path}${data.status && data.status !== 'ok' ? ` (${data.status})` : ''}`);
      } else {
        turn.actions.push(`${tool}${data.status && data.status !== 'ok' ? ` (${data.status})` : ''}`);
      }
    } else if (type === 'file.changes' && turnId !== null) {
      const turn = turns.get(turnId);
      if (!turn || !Array.isArray(data.files)) continue;
      for (const f of data.files) {
        if (f?.diff && turn.diffs.length < 6) {
          turn.diffs.push(String(f.diff).slice(0, 2000));
        }
      }
    } else if (type === 'model.response' && turnId !== null) {
      const turn = turns.get(turnId);
      if (turn && typeof data.text === 'string' && data.text.trim()) {
        turn.reply = data.text.trim();
      }
    } else if (type === 'turn.end' && turnId !== null) {
      const turn = turns.get(turnId);
      if (!turn) continue;
      turn.status = data.status || 'completed';
      if (typeof data.finalReply === 'string' && data.finalReply.trim()) {
        turn.reply = data.finalReply.trim();
      }
    }
  }

  let turnsRestored = inheritedTurns;
  let lastPrompt = inheritedLastPrompt;
  let lastReply = inheritedLastReply;
  const recentTurns = [...inheritedRecentTurns];
  for (let idx = 0; idx < turnOrder.length; idx++) {
    const turn = turnOrder[idx];
    if (!turn.userText) continue;
    const isRecent = idx >= turnOrder.length - 2;
    const replyBlocks = [];
    if (turn.actions.length) {
      const shown = turn.actions.slice(0, 20).join('; ');
      const extra = turn.actions.length > 20 ? ` (+${turn.actions.length - 20} more)` : '';
      replyBlocks.push(`[Actions taken: ${shown}${extra}]`);
    }
    if (isRecent && turn.diffs.length) {
      replyBlocks.push('[Recent file diffs]\n' + turn.diffs.join('\n').slice(0, 6000));
    }
    if (turn.reply) {
      replyBlocks.push(turn.reply);
    } else if (turn.status !== 'completed') {
      replyBlocks.push(`[Previous turn ended with status: ${turn.status}]`);
    }
    if (!replyBlocks.length) continue;
    contents.push({ role: 'user', parts: [{ text: turn.userText }] });
    contents.push({ role: 'model', parts: [{ text: replyBlocks.join('\n\n') }] });
    turnsRestored++;
    lastPrompt = turn.userText.replace(/\s+/g, ' ').trim().slice(0, 140);
    if (turn.reply) lastReply = turn.reply;
    recentTurns.push({
      userText: turn.userText,
      reply: turn.reply || '',
      status: turn.status,
      actionCount: turn.actions.length,
    });
  }
  const trimmedRecentTurns = recentTurns.slice(-3);
  const summaryPreview = summaryText || inheritedSummaryPreview;

  if (restoredPlan.length && restoredPlan.every(item => item.status === 'done')) {
    restoredPlan = [];
  }
  if (restoredPlan.length) {
    const planLines = restoredPlan.map(item => `- [${item.status === 'done' ? 'x' : item.status === 'in_progress' ? '~' : ' '}] ${item.step}`).join('\n');
    contents.push({ role: 'user', parts: [{ text: '[Restored active task checklist]\n' + planLines }] });
    contents.push({ role: 'model', parts: [{ text: 'Noted — I have the active checklist ready to continue.' }] });
  }

  const totalBytes = Buffer.byteLength(JSON.stringify(contents));
  const estTokens = Math.ceil(totalBytes / 4);
  const sessionStart = events.find(e => e.type === 'session.start');
  return {
    filePath,
    sessionId: sessionStart?.sessionId || events[0]?.sessionId || null,
    turnsRestored,
    hadSummary: hasSummary,
    plan: restoredPlan,
    reviewerThreadId: restoredReviewerThreadId,
    model: sessionStart?.data?.model || null,
    provider: sessionStart?.data?.provider || null,
    workspace: sessionStart?.data?.environment?.workspace || null,
    startedAt: sessionStart?.ts || events[0]?.ts || null,
    updatedAt: events.at(-1)?.ts || sessionStart?.ts || null,
    lastPrompt,
    lastReply,
    recentTurns: trimmedRecentTurns,
    summaryPreview,
    context: {
      contents,
      tokens: estTokens,
      upperBound: Math.ceil(totalBytes / 2),
      estimated: contents.length > 0,
      hasSummary,
    },
  };
}
