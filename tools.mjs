import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { lstat, mkdir, readFile, readdir, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';

export const parallelTools = new Set(['list_directory', 'read_file', 'search_files', 'find_files', 'web_fetch']);
export const writeTools = new Set(['edit_file', 'multi_edit', 'write_file', 'delete_file', 'move_file']);
export const defaultIgnoredDirs = new Set([
  'node_modules', '.next', 'dist', 'build', 'coverage',
  '.cache', '__pycache__', 'target', 'vendor', '.venv', 'venv',
  '.turbo', '.nuxt', '.svelte-kit', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.tox',
]);

export function protectedPath(path) {
  return String(path).split(/[/\\]/).some(part => /^(?:\.env(?:\.(?!example$).*)?|\.git|\.ssh|\.npmrc|id_(?:rsa|ed25519)|.*\.(?:pem|key|p12))$/i.test(part));
}

export async function resolveWorkspacePath(workspace, input) {
  if (typeof input !== 'string' || protectedPath(input)) throw Error('Invalid or protected path.');
  const [root, target] = await Promise.all([realpath(workspace), realpath(resolve(workspace, input))]);
  const local = relative(root, target);
  if (isAbsolute(local) || local === '..' || local.startsWith('..' + sep) || protectedPath(local)) {
    throw Error('Path outside the workspace or protected.');
  }
  return { root, target, local: local || '.' };
}

export async function resolveWorkspaceDirectory(workspace, input = '.') {
  const { root, target, local } = await resolveWorkspacePath(workspace, input);
  const info = await stat(target);
  if (!info.isDirectory()) {
    throw Error(`Expected a directory for cwd: ${local}`);
  }
  return { root, target, local };
}

function expandHomePath(p) {
  const s = String(p || '').trim();
  if (!s) return s;
  if (s === '~') return homedir();
  if (s.startsWith('~/') || s.startsWith('~\\')) return join(homedir(), s.slice(2));
  return s;
}

export async function normalizeExtraDirs(dirs = [], workspace = process.cwd()) {
  const list = Array.isArray(dirs) ? dirs : [dirs];
  const rootReal = await realpath(workspace).catch(() => resolve(workspace));
  const out = [];
  const seen = new Set([rootReal]);
  for (const raw of list) {
    const trimmed = expandHomePath(raw);
    if (!trimmed) continue;
    if (trimmed.includes('\0') || protectedPath(trimmed)) {
      throw Error(`Invalid or protected --add-dir path: ${raw}`);
    }
    const candidate = resolve(rootReal, trimmed);
    let real;
    try {
      real = await realpath(candidate);
    } catch (err) {
      throw Error(`Cannot access --add-dir "${raw}": ${err.message}`);
    }
    const info = await stat(real);
    if (!info.isDirectory()) {
      throw Error(`--add-dir path is not a directory: ${raw}`);
    }
    if (!seen.has(real)) {
      seen.add(real);
      out.push(real);
    }
  }
  return out;
}

export async function resolveReadPath(workspace, input, extraDirs = []) {
  if (typeof input !== 'string' || !input.trim() || input.includes('\0') || protectedPath(input)) {
    throw Error('Invalid or protected path.');
  }
  const expanded = expandHomePath(input);
  const [root, target] = await Promise.all([realpath(workspace), realpath(resolve(workspace, expanded))]);
  const local = relative(root, target);
  if (!isAbsolute(local) && local !== '..' && !local.startsWith('..' + sep) && !protectedPath(local)) {
    return { root, target, local: local || '.', relFromRoot: local || '.', external: false };
  }
  if (Array.isArray(extraDirs) && extraDirs.length > 0) {
    for (const dir of extraDirs) {
      if (!dir) continue;
      const extraRoot = await realpath(dir).catch(() => null);
      if (!extraRoot) continue;
      const extraRel = relative(extraRoot, target);
      if (!isAbsolute(extraRel) && extraRel !== '..' && !extraRel.startsWith('..' + sep) && !protectedPath(extraRel)) {
        return {
          root: extraRoot,
          target,
          local: target,
          relFromRoot: extraRel || '.',
          external: true,
        };
      }
    }
  }
  throw Error('Path outside the workspace or protected.');
}

export async function listDirectory(workspace, inputPath, { extraDirs = [] } = {}) {
  const { target, local } = await resolveReadPath(workspace, inputPath, extraDirs);
  const items = (await readdir(target, { withFileTypes: true })).filter(e => !protectedPath(e.name));
  return {
    path: local,
    entries: items.slice(0, 500).map(e => e.name + (e.isDirectory() ? '/' : '')),
    total: items.length,
  };
}

function parseOptionalLine(value, name) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw Error(`${name} must be a positive integer.`);
  }
  return value;
}

const maxReadSliceBytes = 131072;
const maxRangeFileBytes = 10 * 1024 * 1024;

function formatNumberedLines(lines, startLineNum) {
  if (!lines.length) return '';
  const width = String(startLineNum + lines.length - 1).length;
  return lines.map((line, idx) => `${String(startLineNum + idx).padStart(width, ' ')}|${line}`).join('');
}

export function extractFileOutline(text, filePath = '', { maxEntries = 200 } = {}) {
  const lines = String(text ?? '').split(/\r?\n/);
  const ext = (String(filePath).match(/\.([a-z0-9]+)$/i)?.[1] || '').toLowerCase();
  const entries = [];

  if (ext === 'json') {
    for (let i = 0; i < lines.length && entries.length < maxEntries; i++) {
      if (/^\s{0,2}"([^"]+)"\s*:/.test(lines[i])) {
        entries.push({ line: i + 1, text: lines[i].trimEnd().slice(0, 140) });
      }
    }
  } else if (ext === 'md' || ext === 'mdx' || ext === 'markdown') {
    let inFence = false;
    for (let i = 0; i < lines.length && entries.length < maxEntries; i++) {
      const line = lines[i];
      if (/^\s*```/.test(line)) { inFence = !inFence; continue; }
      if (!inFence && /^#{1,6}\s+/.test(line)) {
        entries.push({ line: i + 1, text: line.trimEnd().slice(0, 140) });
      }
    }
  } else {
    const patterns = [
      /^\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s*\*?\s+[A-Za-z_$][\w$]*/,
      /^\s*(?:export\s+(?:default\s+)?)?(?:abstract\s+)?(?:class|interface|type|enum)\s+[A-Za-z_$][\w$]*/,
      /^\s*(?:export\s+)?(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/,
      /^\s*(?:export\s+)?(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*(?:async\s+)?function\b/,
      /^\s*(?:async\s+)?def\s+[A-Za-z_]\w*\s*\(/,
      /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:fn|struct|enum|trait|impl|mod)\s+[A-Za-z_]\w*/,
      /^\s*func\s+(?:\([^)]+\)\s*)?[A-Za-z_]\w*\s*\(/,
      /^\s*(?:public|private|protected|static|final|abstract|override|virtual|inline|extern)\s+[\w<>\[\]*&\s]+\s+[A-Za-z_]\w*\s*\(/,
      /^\s*test(?:\.only|\.skip)?\s*\(\s*['"`]/,
      /^\s*(?:describe|it)\s*\(\s*['"`]/,
    ];
    for (let i = 0; i < lines.length && entries.length < maxEntries; i++) {
      const line = lines[i];
      if (!line.trim() || /^\s*(?:\/\/|#|\/\*|\*)/.test(line)) continue;
      if (patterns.some(re => re.test(line))) {
        entries.push({ line: i + 1, text: line.trimEnd().slice(0, 140) });
      }
    }
  }

  const width = String(Math.max(1, lines.length)).length;
  const formatted = entries.map(e => `${String(e.line).padStart(width, ' ')}|${e.text}`).join('\n');
  return {
    outline: formatted,
    matchedSymbols: entries.length,
    totalLines: lines.length,
    truncated: entries.length >= maxEntries,
  };
}

const mediaMimeByExt = new Map([
  ['png', 'image/png'],
  ['jpg', 'image/jpeg'],
  ['jpeg', 'image/jpeg'],
  ['webp', 'image/webp'],
  ['gif', 'image/gif'],
  ['bmp', 'image/bmp'],
  ['avif', 'image/avif'],
  ['pdf', 'application/pdf'],
  ['wav', 'audio/wav'],
  ['mp3', 'audio/mpeg'],
  ['ogg', 'audio/ogg'],
  ['flac', 'audio/flac'],
  ['m4a', 'audio/mp4'],
]);

function sniffMediaMimeFromBytes(data) {
  if (!Buffer.isBuffer(data) || data.length < 4) return null;
  if (
    data.length >= 8 &&
    data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47 &&
    data[4] === 0x0d && data[5] === 0x0a && data[6] === 0x1a && data[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return 'image/jpeg';
  }
  if (data.length >= 6) {
    const head6 = data.subarray(0, 6).toString('ascii');
    if (head6 === 'GIF87a' || head6 === 'GIF89a') return 'image/gif';
  }
  if (
    data.length >= 12 &&
    data.subarray(0, 4).toString('ascii') === 'RIFF' &&
    data.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  if (data.length >= 5 && data.subarray(0, 5).toString('ascii') === '%PDF-') {
    return 'application/pdf';
  }
  if (
    data.length >= 26 &&
    data[0] === 0x42 && data[1] === 0x4d &&
    data.readUInt32LE(2) === data.length
  ) {
    return 'image/bmp';
  }
  return null;
}

export function detectReadableMediaMime(filePath, data) {
  const sniffed = sniffMediaMimeFromBytes(data);
  if (sniffed) return sniffed;
  const ext = (String(filePath || '').match(/\.([a-z0-9]+)$/i)?.[1] || '').toLowerCase();
  return mediaMimeByExt.get(ext) || null;
}

export function readImageDimensions(data, mimeType) {
  if (!Buffer.isBuffer(data) || !mimeType || !mimeType.startsWith('image/')) return null;
  try {
    if (mimeType === 'image/png' && data.length >= 24 && data.subarray(12, 16).toString('ascii') === 'IHDR') {
      const width = data.readUInt32BE(16);
      const height = data.readUInt32BE(20);
      return width > 0 && height > 0 ? { width, height } : null;
    }
    if (mimeType === 'image/gif' && data.length >= 10) {
      const width = data.readUInt16LE(6);
      const height = data.readUInt16LE(8);
      return width > 0 && height > 0 ? { width, height } : null;
    }
    if (mimeType === 'image/bmp' && data.length >= 26) {
      const width = data.readInt32LE(18);
      const height = Math.abs(data.readInt32LE(22));
      return width > 0 && height > 0 ? { width, height } : null;
    }
    if (mimeType === 'image/webp' && data.length >= 30) {
      const chunk = data.subarray(12, 16).toString('ascii');
      if (chunk === 'VP8X' && data.length >= 30) {
        const width = 1 + (data[24] | (data[25] << 8) | (data[26] << 16));
        const height = 1 + (data[27] | (data[28] << 8) | (data[29] << 16));
        return width > 0 && height > 0 ? { width, height } : null;
      }
      if (chunk === 'VP8 ' && data.length >= 30) {
        const width = data.readUInt16LE(26) & 0x3fff;
        const height = data.readUInt16LE(28) & 0x3fff;
        return width > 0 && height > 0 ? { width, height } : null;
      }
      if (chunk === 'VP8L' && data.length >= 25 && data[20] === 0x2f) {
        const bits = data.readUInt32LE(21);
        const width = (bits & 0x3fff) + 1;
        const height = ((bits >> 14) & 0x3fff) + 1;
        return width > 0 && height > 0 ? { width, height } : null;
      }
    }
    if (mimeType === 'image/jpeg' && data.length >= 4 && data[0] === 0xff && data[1] === 0xd8) {
      let offset = 2;
      while (offset + 4 < data.length) {
        while (offset < data.length && data[offset] !== 0xff) offset++;
        while (offset < data.length && data[offset] === 0xff) offset++;
        if (offset >= data.length) break;
        const marker = data[offset++];
        if (marker === 0xd9 || marker === 0xda) break; // EOI / SOS
        if (marker >= 0xd0 && marker <= 0xd8) continue; // standalone markers
        if (offset + 2 > data.length) break;
        const segLen = data.readUInt16BE(offset);
        if (segLen < 2 || offset + segLen > data.length) break;
        const isSof =
          (marker >= 0xc0 && marker <= 0xc3) ||
          (marker >= 0xc5 && marker <= 0xc7) ||
          (marker >= 0xc9 && marker <= 0xcb) ||
          (marker >= 0xcd && marker <= 0xcf);
        if (isSof && segLen >= 7) {
          const height = data.readUInt16BE(offset + 3);
          const width = data.readUInt16BE(offset + 5);
          return width > 0 && height > 0 ? { width, height } : null;
        }
        offset += segLen;
      }
    }
  } catch {
    return null;
  }
  return null;
}

export async function readWorkspaceFile(workspace, inputPath, { startLine, endLine, lineNumbers = false, outline = false, extraDirs = [], signal } = {}) {
  if (typeof lineNumbers !== 'boolean') {
    throw Error('lineNumbers must be a boolean.');
  }
  if (typeof outline !== 'boolean') {
    throw Error('outline must be a boolean.');
  }
  let reqStart = outline ? null : parseOptionalLine(startLine, 'startLine');
  let reqEnd = outline ? null : parseOptionalLine(endLine, 'endLine');
  let invertedRange = null;
  if (reqStart !== null && reqEnd !== null && reqEnd < reqStart) {
    invertedRange = { origStart: reqStart, origEnd: reqEnd };
    [reqStart, reqEnd] = [reqEnd, reqStart];
  }
  const hasRange = reqStart !== null || reqEnd !== null;
  const { target, local } = await resolveReadPath(workspace, inputPath, extraDirs);
  const info = await stat(target);
  if (!info.isFile()) {
    throw Error('Expected a regular file.');
  }
  if (info.size > maxRangeFileBytes) {
    throw Error('File exceeds 10 MiB limit for read_file. Propose a targeted shell command.');
  }
  const data = await readFile(target, signal ? { signal } : undefined);
  const fileState = { mtimeMs: info.mtimeMs, sha256: sha256Hex(data), bytes: data.length };

  const mediaMime = detectReadableMediaMime(local, data);
  if (mediaMime) {
    const dims = readImageDimensions(data, mediaMime);
    const ignoredOpts = [];
    if (outline) ignoredOpts.push('outline');
    if (hasRange) ignoredOpts.push('startLine/endLine');
    const note = ignoredOpts.length
      ? `Binary media file (${mediaMime}); ignored ${ignoredOpts.join(' and ')} and attached full media for inspection.`
      : null;
    return {
      path: local,
      media: true,
      mimeType: mediaMime,
      bytes: data.length,
      fileBytes: data.length,
      ...(dims ? { width: dims.width, height: dims.height } : {}),
      startLine: null,
      endLine: null,
      totalLines: null,
      partial: false,
      inlineData: {
        mimeType: mediaMime,
        data: data.toString('base64'),
      },
      ...(note ? { note } : {}),
      fileState,
    };
  }

  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(data);
  } catch {
    throw Error(`File "${local}" is not valid UTF-8 text or a supported media format (PNG, JPEG, WebP, GIF, BMP, AVIF, PDF, WAV, MP3, OGG, FLAC, M4A).`);
  }

  if (outline) {
    const out = extractFileOutline(text, local);
    return {
      path: local,
      bytes: Buffer.byteLength(out.outline, 'utf8'),
      fileBytes: data.length,
      startLine: null,
      endLine: null,
      totalLines: out.totalLines,
      partial: true,
      outline: true,
      matchedSymbols: out.matchedSymbols,
      ...(out.truncated ? { truncated: true } : {}),
      text: out.outline || '(no outline symbols detected — read with startLine/endLine)',
      fileState,
    };
  }

  const lines = text.match(/[^\n]*\n|[^\n]+/g) || [];
  const totalLines = lines.length;

  if (!hasRange) {
    if (info.size > maxReadSliceBytes) {
      // Return an automatic preview of the opening lines with totalLines/fileBytes so the agent doesn't waste a round.
      const maxPreviewLines = 200;
      const maxPreviewBytes = 64 * 1024;
      const previewLines = [];
      let previewBytes = 0;
      for (let i = 0; i < Math.min(lines.length, maxPreviewLines); i++) {
        const chunk = lineNumbers ? formatNumberedLines([lines[i]], i + 1) : lines[i];
        const chunkBytes = Buffer.byteLength(chunk, 'utf8');
        if (previewLines.length > 0 && previewBytes + chunkBytes > maxPreviewBytes) break;
        previewLines.push(lines[i]);
        previewBytes += chunkBytes;
      }
      const previewText = lineNumbers ? formatNumberedLines(previewLines, 1) : previewLines.join('');
      const endPreviewLine = previewLines.length;
      return {
        path: local,
        bytes: Buffer.byteLength(previewText, 'utf8'),
        fileBytes: data.length,
        startLine: endPreviewLine > 0 ? 1 : null,
        endLine: endPreviewLine > 0 ? endPreviewLine : null,
        totalLines,
        partial: true,
        truncated: true,
        note: `File exceeds 128 KiB (${data.length.toLocaleString('en-US')} bytes, ${totalLines.toLocaleString('en-US')} lines). Showing lines 1-${endPreviewLine}; pass startLine/endLine or outline: true to inspect further.`,
        ...(lineNumbers ? { lineNumbers: true } : {}),
        text: previewText,
        fileState,
      };
    }
    const outputText = lineNumbers ? formatNumberedLines(lines, 1) : text;
    const outputBytes = lineNumbers ? Buffer.byteLength(outputText, 'utf8') : data.length;
    if (lineNumbers && outputBytes > maxReadSliceBytes) {
      throw Error(`Numbered output exceeds 128 KiB (${outputBytes.toLocaleString('en-US')} bytes). Pass startLine and endLine to read a smaller line range.`);
    }
    return {
      path: local,
      bytes: outputBytes,
      fileBytes: data.length,
      startLine: totalLines > 0 ? 1 : null,
      endLine: totalLines > 0 ? totalLines : null,
      totalLines,
      partial: false,
      ...(lineNumbers ? { lineNumbers: true } : {}),
      text: outputText,
      fileState,
    };
  }

  const from = reqStart ?? 1;
  const to = reqEnd !== null ? Math.min(reqEnd, totalLines) : totalLines;
  if (totalLines === 0 || from > totalLines) {
    return {
      path: local,
      bytes: 0,
      fileBytes: data.length,
      startLine: null,
      endLine: null,
      totalLines,
      partial: true,
      ...(lineNumbers ? { lineNumbers: true } : {}),
      text: '',
      fileState,
    };
  }

  const sliceLines = lines.slice(from - 1, to);
  const slice = lineNumbers ? formatNumberedLines(sliceLines, from) : sliceLines.join('');
  const sliceBytes = Buffer.byteLength(slice, 'utf8');
  if (sliceBytes > maxReadSliceBytes) {
    throw Error(`Selected line range (${from}-${to}) exceeds 128 KiB (${sliceBytes.toLocaleString('en-US')} bytes). Request a smaller line range.`);
  }
  const sliceNote = invertedRange
    ? `Normalized inverted range (startLine ${invertedRange.origStart} > endLine ${invertedRange.origEnd} → lines ${from}-${to}). Note: endLine is an absolute 1-based line number, not a line count.`
    : null;
  return {
    path: local,
    bytes: sliceBytes,
    fileBytes: data.length,
    startLine: from,
    endLine: to,
    totalLines,
    partial: from > 1 || to < totalLines,
    ...(lineNumbers ? { lineNumbers: true } : {}),
    ...(sliceNote ? { note: sliceNote } : {}),
    text: slice,
    fileState,
  };
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw signal.reason ?? Object.assign(Error('Aborted.'), { name: 'AbortError' });
  }
}

export function globToRegExp(pattern, { caseSensitive = false } = {}) {
  const raw = String(pattern ?? '').trim().replace(/\\/g, '/');
  if (!raw || raw.length > 300) {
    throw Error('Expected a non-empty glob pattern up to 300 characters.');
  }
  const matchPath = raw.includes('/');
  let regexStr = '^';
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === '*') {
      if (raw[i + 1] === '*') {
        if (raw[i + 2] === '/') {
          regexStr += '(?:.+/)?';
          i += 3;
        } else {
          regexStr += '.*';
          i += 2;
        }
      } else {
        regexStr += '[^/]*';
        i++;
      }
    } else if (ch === '?') {
      regexStr += '[^/]';
      i++;
    } else if (ch === '{') {
      const close = raw.indexOf('}', i + 1);
      if (close > i + 1) {
        const parts = raw.slice(i + 1, close).split(',').map(p => p.replace(/[.+^$|()\[\]\\]/g, '\\$&'));
        regexStr += '(?:' + parts.join('|') + ')';
        i = close + 1;
      } else {
        regexStr += '\\{';
        i++;
      }
    } else if (ch === '[') {
      const close = raw.indexOf(']', i + 1);
      if (close > i + 1) {
        let body = raw.slice(i + 1, close);
        if (body.startsWith('!')) body = '^' + body.slice(1);
        regexStr += '[' + body.replace(/\\/g, '\\\\') + ']';
        i = close + 1;
      } else {
        regexStr += '\\[';
        i++;
      }
    } else if (/[.+^$|()\\]/.test(ch)) {
      regexStr += '\\' + ch;
      i++;
    } else {
      regexStr += ch;
      i++;
    }
  }
  regexStr += '$';
  let re;
  try {
    re = new RegExp(regexStr, caseSensitive ? '' : 'i');
  } catch (err) {
    throw Error(`Invalid glob pattern "${pattern}": ${err.message}`);
  }
  return {
    matchPath,
    test(relPath) {
      const normalized = String(relPath).replace(/\\/g, '/');
      return re.test(matchPath ? normalized : basename(normalized));
    },
  };
}

async function walkWorkspaceFiles(root, target, local, { maxFiles = 2000, signal } = {}) {
  const files = [];
  let filesTruncated = false;
  const rootStat = await stat(target);

  if (rootStat.isFile()) {
    files.push({ fullPath: target, relPath: local });
    return { files, filesTruncated };
  }
  if (!rootStat.isDirectory()) {
    throw Error('Expected a regular file or directory to search.');
  }

  const visitedDirs = new Set([target]);
  const queue = [target];
  while (queue.length && !filesTruncated) {
    throwIfAborted(signal);
    const dir = queue.shift();
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (protectedPath(entry.name)) continue;
      const fullPath = resolve(dir, entry.name);
      if (entry.isDirectory()) {
        if (defaultIgnoredDirs.has(entry.name)) continue;
        if (!visitedDirs.has(fullPath)) {
          visitedDirs.add(fullPath);
          queue.push(fullPath);
        }
        continue;
      }
      if (entry.isFile()) {
        if (files.length >= maxFiles) { filesTruncated = true; break; }
        files.push({ fullPath, relPath: relative(root, fullPath) });
        continue;
      }
      if (entry.isSymbolicLink()) {
        try {
          const resolved = await realpath(fullPath);
          const rel = relative(root, resolved);
          if (isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep) || protectedPath(rel)) continue;
          const info = await stat(resolved);
          if (info.isDirectory()) {
            if (defaultIgnoredDirs.has(entry.name) || visitedDirs.has(resolved)) continue;
            visitedDirs.add(resolved);
            queue.push(resolved);
          } else if (info.isFile()) {
            if (files.length >= maxFiles) { filesTruncated = true; break; }
            files.push({ fullPath: resolved, relPath: relative(root, fullPath) });
          }
        } catch {}
      }
    }
  }
  return { files, filesTruncated };
}

let rgAvailabilityPromise = null;
function hasRipgrep() {
  if (!rgAvailabilityPromise) {
    rgAvailabilityPromise = new Promise(resolveRg => {
      execFile('rg', ['--version'], { timeout: 1500 }, err => resolveRg(!err));
    });
  }
  return rgAvailabilityPromise;
}

function hasIgnoredDir(relPath) {
  const parts = String(relPath).split(/[/\\]/);
  for (let i = 0; i < parts.length - 1; i++) {
    if (defaultIgnoredDirs.has(parts[i])) return true;
  }
  return false;
}

function buildRgBaseExcludes() {
  // Never pass a positive --glob here: in ripgrep, any positive glob switches rg into whitelist-only mode.
  // .env.* secrets (other than .env.example) are additionally filtered by protectedPath() on rg output.
  const args = [
    '--glob', '!.git/',
    '--glob', '!.ssh/',
    '--glob', '!.env',
    '--glob', '!.npmrc',
    '--glob', '!*.pem',
    '--glob', '!*.key',
    '--glob', '!*.p12',
    '--glob', '!id_rsa',
    '--glob', '!id_ed25519',
  ];
  for (const dir of defaultIgnoredDirs) {
    args.push('--glob', `!${dir}/`);
  }
  return args;
}

async function listFilesWithRipgrep(root, target, local, { maxFiles = 10000, signal } = {}) {
  const rootStat = await stat(target);
  if (rootStat.isFile()) {
    return { files: [{ fullPath: target, relPath: local }], filesTruncated: false };
  }
  if (!rootStat.isDirectory()) return null;

  const args = ['--files', '--hidden', '--no-messages', ...buildRgBaseExcludes()];
  return new Promise((resolveRun, rejectRun) => {
    if (signal?.aborted) {
      rejectRun(signal.reason ?? Object.assign(Error('Aborted.'), { name: 'AbortError' }));
      return;
    }
    const child = spawn('rg', args, { cwd: target, stdio: ['ignore', 'pipe', 'ignore'] });
    const files = [];
    let filesTruncated = false;
    let buf = '';
    let settled = false;

    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      if (err) rejectRun(err);
      else resolveRun(val);
    };
    const onAbort = () => {
      try { child.kill('SIGKILL'); } catch {}
      finish(signal.reason ?? Object.assign(Error('Aborted.'), { name: 'AbortError' }));
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const consumeLine = rawLine => {
      const cleaned = rawLine.replace(/^\.\//, '').replace(/\r$/, '');
      if (!cleaned) return;
      const fullPath = resolve(target, cleaned);
      const relPath = relative(root, fullPath).split(sep).join('/');
      if (!relPath || relPath === '..' || relPath.startsWith('../') || isAbsolute(relPath)) return;
      if (protectedPath(relPath) || hasIgnoredDir(relPath)) return;
      if (files.length >= maxFiles) {
        filesTruncated = true;
        try { child.kill('SIGTERM'); } catch {}
        return;
      }
      files.push({ fullPath, relPath });
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        consumeLine(line);
        if (filesTruncated) break;
      }
    });
    child.once('error', () => finish(null, null));
    child.once('close', code => {
      if (buf && !filesTruncated) consumeLine(buf);
      if (signal?.aborted) {
        finish(signal.reason ?? Object.assign(Error('Aborted.'), { name: 'AbortError' }));
        return;
      }
      // rg returns 0 on matches, 1 on no matches, 2 on error.
      if (code === 0 || code === 1 || filesTruncated) {
        finish(null, { files, filesTruncated });
      } else {
        finish(null, null);
      }
    });
  });
}

async function searchFilesWithRipgrep(root, target, local, {
  query,
  useRegex,
  caseSensitive,
  fileGlob,
  contextLines,
  filesOnly = false,
  offset = 0,
  maxMatches,
  signal,
}) {
  const targetStat = await stat(target);
  const isSingleFile = targetStat.isFile();
  if (!isSingleFile && !targetStat.isDirectory()) return null;

  const args = [
    filesOnly ? '--files-with-matches' : '--json',
    '--hidden',
    '--no-messages',
    '--max-filesize', '256K',
    ...buildRgBaseExcludes(),
    useRegex ? '--regexp' : '--fixed-strings',
  ];
  if (useRegex) {
    args.push(query);
  }
  args.push(caseSensitive ? '--case-sensitive' : '--ignore-case');
  if (!filesOnly && contextLines > 0) {
    args.push('-C', String(contextLines));
  }
  if (!useRegex) {
    args.push('--', query);
  } else {
    args.push('--');
  }
  args.push(isSingleFile ? basename(target) : '.');

  const cwd = isSingleFile ? dirname(target) : target;
  const capLine = s => (s.length > 240 ? s.slice(0, 239) + '…' : s);

  return new Promise((resolveRun, rejectRun) => {
    if (signal?.aborted) {
      rejectRun(signal.reason ?? Object.assign(Error('Aborted.'), { name: 'AbortError' }));
      return;
    }
    const child = spawn('rg', args, { cwd, stdio: ['ignore', 'pipe', 'ignore'] });
    const rawMatches = [];
    const contextByFile = new Map();
    const matchedFiles = new Set();
    let filesScanned = 0;
    let earlyStopped = false;
    let buf = '';
    let settled = false;
    const hardLimit = (offset + maxMatches) * 4;

    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      if (err) rejectRun(err);
      else resolveRun(val);
    };
    const onAbort = () => {
      try { child.kill('SIGKILL'); } catch {}
      finish(signal.reason ?? Object.assign(Error('Aborted.'), { name: 'AbortError' }));
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const normalizeRel = pathText => {
      if (!pathText) return null;
      const cleaned = pathText.replace(/^\.\//, '');
      const fullPath = resolve(cwd, cleaned);
      const relPath = relative(root, fullPath).split(sep).join('/');
      if (!relPath || relPath === '..' || relPath.startsWith('../') || isAbsolute(relPath)) return null;
      if (protectedPath(relPath) || hasIgnoredDir(relPath)) return null;
      if (fileGlob) {
        const scopeRel = local === '.' ? relPath : relative(local, relPath);
        if (!fileGlob.test(relPath) && !(scopeRel && fileGlob.test(scopeRel))) return null;
      }
      return relPath;
    };

    const handleLine = line => {
      if (filesOnly) {
        const cleaned = line.replace(/\r$/, '');
        if (!cleaned) return;
        const relPath = normalizeRel(cleaned);
        if (!relPath) return;
        matchedFiles.add(relPath);
        if (matchedFiles.size >= hardLimit) {
          earlyStopped = true;
          try { child.kill('SIGTERM'); } catch {}
        }
        return;
      }
      if (!line || line[0] !== '{') return;
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }
      if (event.type === 'match' && event.data) {
        const relPath = normalizeRel(event.data.path?.text);
        if (!relPath) return;
        const lineNum = event.data.line_number;
        const rawText = typeof event.data.lines?.text === 'string'
          ? event.data.lines.text.replace(/\r?\n$/, '')
          : '';
        matchedFiles.add(relPath);
        if (contextLines > 0) {
          let lineMap = contextByFile.get(relPath);
          if (!lineMap) { lineMap = new Map(); contextByFile.set(relPath, lineMap); }
          lineMap.set(lineNum, capLine(rawText));
        }
        rawMatches.push({ path: relPath, line: lineNum, text: capLine(rawText) });
        if (rawMatches.length >= hardLimit) {
          earlyStopped = true;
          try { child.kill('SIGTERM'); } catch {}
        }
      } else if (event.type === 'context' && contextLines > 0 && event.data) {
        const relPath = normalizeRel(event.data.path?.text);
        if (!relPath) return;
        const lineNum = event.data.line_number;
        const rawText = typeof event.data.lines?.text === 'string'
          ? event.data.lines.text.replace(/\r?\n$/, '')
          : '';
        let lineMap = contextByFile.get(relPath);
        if (!lineMap) { lineMap = new Map(); contextByFile.set(relPath, lineMap); }
        lineMap.set(lineNum, capLine(rawText));
      } else if (event.type === 'summary' && event.data?.stats) {
        const searches = Number(event.data.stats.searches);
        if (Number.isSafeInteger(searches) && searches >= 0) filesScanned = searches;
      }
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        handleLine(line);
        if (earlyStopped) break;
      }
    });
    child.once('error', () => finish(null, null));
    child.once('close', code => {
      if (buf && !earlyStopped) handleLine(buf);
      if (signal?.aborted) {
        finish(signal.reason ?? Object.assign(Error('Aborted.'), { name: 'AbortError' }));
        return;
      }
      if (code !== 0 && code !== 1 && !earlyStopped) {
        finish(null, null);
        return;
      }
      if (filesOnly) {
        const sortedFiles = [...matchedFiles].sort((a, b) => a.localeCompare(b));
        const sliced = sortedFiles.slice(offset, offset + maxMatches);
        const truncated = sortedFiles.length > offset + maxMatches || earlyStopped;
        finish(null, {
          path: local,
          filesOnly: true,
          files: sliced,
          totalMatches: sortedFiles.length,
          filesScanned: Math.max(filesScanned, sortedFiles.length),
          ...(offset > 0 ? { offset } : {}),
          truncated,
        });
        return;
      }
      if (contextLines > 0) {
        for (const m of rawMatches) {
          const lineMap = contextByFile.get(m.path);
          const before = [];
          const after = [];
          if (lineMap) {
            for (let ln = m.line - contextLines; ln < m.line; ln++) {
              if (lineMap.has(ln)) before.push(lineMap.get(ln));
            }
            for (let ln = m.line + 1; ln <= m.line + contextLines; ln++) {
              if (lineMap.has(ln)) after.push(lineMap.get(ln));
            }
          }
          m.before = before;
          m.after = after;
        }
      }
      rawMatches.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line);
      const sliced = rawMatches.slice(offset, offset + maxMatches);
      const truncated = rawMatches.length > offset + maxMatches || earlyStopped;
      finish(null, {
        path: local,
        matches: sliced,
        totalMatches: rawMatches.length,
        filesScanned: Math.max(filesScanned, matchedFiles.size),
        ...(offset > 0 ? { offset } : {}),
        truncated,
      });
    });
  });
}

export async function findFiles(workspace, args = {}, { extraDirs = [], signal } = {}) {
  const pattern = args?.pattern === undefined || args.pattern === '' ? '*' : args.pattern;
  if (typeof pattern !== 'string' || !pattern.trim() || pattern.length > 300) {
    throw Error('Expected a non-empty file glob pattern up to 300 characters.');
  }
  const inputPath = args?.path === undefined || args.path === '' ? '.' : args.path;
  const maxResultsRaw = args?.maxResults ?? 200;
  if (typeof maxResultsRaw !== 'number' || !Number.isSafeInteger(maxResultsRaw) || maxResultsRaw < 1 || maxResultsRaw > 500) {
    throw Error('maxResults must be an integer between 1 and 500.');
  }
  const matcher = globToRegExp(pattern);
  const { root, target, local, relFromRoot, external } = await resolveReadPath(workspace, inputPath, extraDirs);
  const relLocal = relFromRoot || '.';

  let walked = null;
  if (await hasRipgrep()) {
    walked = await listFilesWithRipgrep(root, target, relLocal, { maxFiles: 10000, signal }).catch(err => {
      if (signal?.aborted) throw err;
      return null;
    });
  }
  if (!walked) {
    walked = await walkWorkspaceFiles(root, target, relLocal, { maxFiles: 10000, signal });
  }
  const { files, filesTruncated } = walked;
  const matched = [];
  for (const item of files) {
    const scopeRel = relLocal === '.' ? item.relPath : relative(relLocal, item.relPath);
    if (matcher.test(item.relPath) || (scopeRel && matcher.test(scopeRel))) {
      matched.push(external ? join(root, item.relPath) : item.relPath);
    }
  }
  matched.sort((a, b) => a.localeCompare(b));
  const truncated = matched.length > maxResultsRaw || filesTruncated;
  return {
    path: local,
    pattern,
    files: matched.slice(0, maxResultsRaw),
    totalMatches: matched.length,
    filesScanned: files.length,
    truncated,
  };
}

export async function searchFiles(workspace, args, { extraDirs = [], signal } = {}) {
  const query = args?.query;
  if (typeof query !== 'string' || !query.length || query.length > 500) {
    throw Error('Expected a non-empty search query up to 500 characters.');
  }
  const useRegex = Boolean(args?.regex ?? false);
  const caseSensitive = Boolean(args?.caseSensitive ?? false);
  const globPattern = args?.glob === undefined || args.glob === '' ? null : args.glob;
  if (globPattern !== null && typeof globPattern !== 'string') {
    throw Error('glob must be a string pattern.');
  }
  const contextLines = args?.context ?? 0;
  if (typeof contextLines !== 'number' || !Number.isSafeInteger(contextLines) || contextLines < 0 || contextLines > 5) {
    throw Error('context must be an integer between 0 and 5.');
  }
  const filesOnly = Boolean(args?.filesOnly ?? false);
  const maxMatches = args?.maxMatches ?? 100;
  if (typeof maxMatches !== 'number' || !Number.isSafeInteger(maxMatches) || maxMatches < 1 || maxMatches > 200) {
    throw Error('maxMatches must be an integer between 1 and 200.');
  }
  const offset = args?.offset ?? 0;
  if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 || offset > 10000) {
    throw Error('offset must be an integer between 0 and 10000.');
  }

  let lineMatcher;
  let quickFilter = null;
  if (useRegex) {
    let re;
    try {
      re = new RegExp(query, caseSensitive ? '' : 'i');
    } catch (error) {
      throw Error(`Invalid regular expression: ${error.message}`);
    }
    lineMatcher = line => re.test(line);
  } else {
    const needle = caseSensitive ? query : query.toLowerCase();
    quickFilter = text => (caseSensitive ? text : text.toLowerCase()).includes(needle);
    lineMatcher = line => (caseSensitive ? line : line.toLowerCase()).includes(needle);
  }

  const fileGlob = globPattern ? globToRegExp(globPattern) : null;
  const inputPath = args?.path === undefined || args.path === '' ? '.' : args.path;
  const { root, target, local, relFromRoot, external } = await resolveReadPath(workspace, inputPath, extraDirs);
  const relLocal = relFromRoot || '.';
  const formatOutputPath = relPath => (external ? join(root, relPath) : relPath);
  const maxFileBytes = 256 * 1024;
  const concurrency = 16;
  const collectTarget = offset + maxMatches;

  // Fast path: ripgrep (respects .gitignore, skips binaries, C/Rust speed).
  if (await hasRipgrep()) {
    const rgRes = await searchFilesWithRipgrep(root, target, relLocal, {
      query,
      useRegex,
      caseSensitive,
      fileGlob,
      contextLines,
      filesOnly,
      offset,
      maxMatches,
      signal,
    }).catch(err => {
      if (signal?.aborted) throw err;
      return null;
    });
    if (rgRes) {
      if (!external) return rgRes;
      return {
        ...rgRes,
        path: local,
        ...(rgRes.files ? { files: rgRes.files.map(formatOutputPath) } : {}),
        ...(rgRes.matches ? { matches: rgRes.matches.map(m => ({ ...m, path: formatOutputPath(m.path) })) } : {}),
      };
    }
  }

  const { files: walkedFiles, filesTruncated } = await walkWorkspaceFiles(root, target, relLocal, { maxFiles: 4000, signal });
  const files = (fileGlob
    ? walkedFiles.filter(item => {
        const scopeRel = relLocal === '.' ? item.relPath : relative(relLocal, item.relPath);
        return fileGlob.test(item.relPath) || (scopeRel && fileGlob.test(scopeRel));
      })
    : walkedFiles
  ).sort((a, b) => a.relPath.localeCompare(b.relPath));

  let nextIndex = 0;
  let filesScanned = 0;
  let earlyStopped = false;
  const allMatches = [];
  const matchedFileSet = new Set();
  const capLine = s => (s.length > 240 ? s.slice(0, 239) + '…' : s);

  async function worker() {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    while (nextIndex < files.length) {
      throwIfAborted(signal);
      if ((filesOnly ? matchedFileSet.size : allMatches.length) >= collectTarget) {
        earlyStopped = true;
        break;
      }
      const item = files[nextIndex++];
      let info;
      try {
        info = await stat(item.fullPath);
      } catch {
        continue;
      }
      if (!info.isFile() || info.size > maxFileBytes) continue;
      let buf;
      try {
        buf = await readFile(item.fullPath, signal ? { signal } : undefined);
      } catch (error) {
        if (signal?.aborted) throw error;
        continue;
      }
      if (buf.includes(0)) continue;
      let text;
      try {
        text = decoder.decode(buf);
      } catch {
        continue;
      }
      filesScanned++;
      if (quickFilter && !quickFilter(text)) continue;
      const lines = text.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        if (lineMatcher(lines[i])) {
          if (filesOnly) {
            matchedFileSet.add(formatOutputPath(item.relPath));
            if (matchedFileSet.size >= collectTarget) earlyStopped = true;
            break;
          }
          const entry = { path: formatOutputPath(item.relPath), line: i + 1, text: capLine(lines[i]) };
          if (contextLines > 0) {
            entry.before = lines.slice(Math.max(0, i - contextLines), i).map(capLine);
            entry.after = lines.slice(i + 1, Math.min(lines.length, i + 1 + contextLines)).map(capLine);
          }
          allMatches.push(entry);
          if (allMatches.length >= collectTarget) {
            earlyStopped = true;
          }
        }
      }
    }
  }

  const workerCount = Math.min(concurrency, files.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  if (filesOnly) {
    const sortedFiles = [...matchedFileSet].sort((a, b) => a.localeCompare(b));
    const truncated = sortedFiles.length > offset + maxMatches || earlyStopped || filesTruncated;
    return {
      path: local,
      filesOnly: true,
      files: sortedFiles.slice(offset, offset + maxMatches),
      totalMatches: sortedFiles.length,
      filesScanned,
      ...(offset > 0 ? { offset } : {}),
      truncated,
    };
  }
  allMatches.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line);
  const truncated = allMatches.length > offset + maxMatches || earlyStopped || filesTruncated;
  return {
    path: local,
    matches: allMatches.slice(offset, offset + maxMatches),
    totalMatches: allMatches.length,
    filesScanned,
    ...(offset > 0 ? { offset } : {}),
    truncated,
  };
}

const maxWriteFileBytes = 2 * 1024 * 1024;

function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function countLines(text) {
  if (!text) return 0;
  return (text.match(/[^\n]*\n|[^\n]+/g) || []).length;
}

function isInsideRoot(root, candidate) {
  const rel = relative(root, candidate);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep) && !protectedPath(rel));
}

export async function resolveWorkspaceWritePath(workspace, input) {
  if (typeof input !== 'string' || !input.trim() || input.includes('\0') || protectedPath(input)) {
    throw Error('Invalid or protected path.');
  }
  const root = await realpath(workspace);
  const candidate = resolve(root, input);
  const local = relative(root, candidate);
  if (!local || local === '.' || isAbsolute(local) || local === '..' || local.startsWith('..' + sep) || protectedPath(local)) {
    throw Error('Path outside the workspace or protected.');
  }

  // Walk up to the nearest existing ancestor directory and ensure it stays within the workspace.
  let probe = dirname(candidate);
  const missingSegments = [];
  let existingDirReal = null;
  for (;;) {
    try {
      existingDirReal = await realpath(probe);
      break;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const parent = dirname(probe);
      if (parent === probe) throw Error('Invalid target directory.');
      const seg = relative(parent, probe);
      if (protectedPath(seg)) throw Error('Invalid or protected path.');
      missingSegments.unshift(seg);
      probe = parent;
    }
  }
  if (!isInsideRoot(root, existingDirReal)) {
    throw Error('Path outside the workspace or protected.');
  }
  const dirStat = await stat(existingDirReal);
  if (!dirStat.isDirectory()) {
    throw Error('Parent path is not a directory.');
  }

  const fileName = relative(dirname(candidate), candidate);
  let target = join(existingDirReal, ...missingSegments, fileName);
  const finalLocal = relative(root, target);
  if (!finalLocal || finalLocal === '.' || isAbsolute(finalLocal) || finalLocal === '..' || finalLocal.startsWith('..' + sep) || protectedPath(finalLocal)) {
    throw Error('Path outside the workspace or protected.');
  }

  let existed = false;
  let statInfo = null;
  try {
    const linkInfo = await lstat(target);
    if (linkInfo.isSymbolicLink()) {
      let realTarget;
      try {
        realTarget = await realpath(target);
      } catch {
        throw Error('Refusing to write through a broken symbolic link.');
      }
      if (!isInsideRoot(root, realTarget) || relative(root, realTarget) === '') {
        throw Error('Path outside the workspace or protected.');
      }
      const targetStat = await stat(realTarget);
      if (!targetStat.isFile()) throw Error('Target path is not a regular file.');
      target = realTarget;
      existed = true;
      statInfo = targetStat;
    } else if (!linkInfo.isFile()) {
      throw Error('Target path is not a regular file.');
    } else {
      existed = true;
      statInfo = linkInfo;
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  return { root, target, local: relative(root, target), existed, statInfo };
}

function checkStaleFileState(local, actualSha256, expectedState) {
  if (expectedState?.sha256 && actualSha256 && expectedState.sha256 !== actualSha256) {
    throw Error(`File ${local} changed on disk since you last read it. Call read_file on ${local} first before editing so you do not overwrite external changes.`);
  }
}

export function buildPostEditSnippet(text, startLine, endLine, { context = 3, maxLines = 24 } = {}) {
  if (typeof text !== 'string' || !Number.isSafeInteger(startLine) || startLine < 1) return '';
  const lines = text.split(/\r?\n/);
  const from = Math.max(1, startLine - context);
  const rawTo = Math.min(lines.length, Math.max(startLine, endLine || startLine) + context);
  const to = Math.min(rawTo, from + maxLines - 1);
  const width = String(to).length;
  const out = [];
  for (let ln = from; ln <= to; ln++) {
    const raw = lines[ln - 1] ?? '';
    out.push(`${String(ln).padStart(width, ' ')}|${raw.length > 180 ? raw.slice(0, 179) + '…' : raw}`);
  }
  if (rawTo > to) {
    out.push(`... (+${rawTo - to} more edited lines)`);
  }
  return out.join('\n');
}

export async function planWriteWorkspaceFile(workspace, inputPath, content, { expectedState = null, signal } = {}) {
  if (typeof content !== 'string') {
    throw Error('Expected string content for write_file.');
  }
  const afterBuf = Buffer.from(content, 'utf8');
  if (afterBuf.length > maxWriteFileBytes) {
    throw Error(`Content exceeds ${Math.round(maxWriteFileBytes / (1024 * 1024))} MiB limit for write_file.`);
  }
  const { root, target, local, existed, statInfo } = await resolveWorkspaceWritePath(workspace, inputPath);

  let beforeText = '';
  let beforeBytes = null;
  let beforeSha256 = null;
  let beforeBinary = false;

  if (existed) {
    beforeBytes = statInfo.size;
    if (statInfo.size <= maxWriteFileBytes) {
      const beforeBuf = await readFile(target, signal ? { signal } : undefined);
      beforeBytes = beforeBuf.length;
      beforeSha256 = sha256Hex(beforeBuf);
      checkStaleFileState(local, beforeSha256, expectedState);
      if (beforeBuf.includes(0)) {
        beforeBinary = true;
      } else {
        try {
          beforeText = new TextDecoder('utf-8', { fatal: true }).decode(beforeBuf);
        } catch {
          beforeBinary = true;
        }
      }
    } else {
      beforeBinary = true;
    }
  }

  const afterSha256 = sha256Hex(afterBuf);
  const unchanged = existed && !beforeBinary && beforeText === content;
  const change = !existed ? 'added' : unchanged ? 'unchanged' : 'modified';

  return {
    tool: 'write_file',
    root,
    target,
    path: local,
    existed,
    change,
    beforeText,
    afterText: content,
    beforeBytes,
    bytes: afterBuf.length,
    beforeSha256,
    afterSha256,
    beforeBinary,
    lines: countLines(content),
  };
}

export async function applyWriteWorkspaceFile(plan, { createDirs = true, signal } = {}) {
  if (createDirs) {
    await mkdir(dirname(plan.target), { recursive: true });
    const dirReal = await realpath(dirname(plan.target));
    if (!isInsideRoot(plan.root, dirReal)) {
      throw Error('Path outside the workspace or protected.');
    }
  }
  await writeFile(plan.target, plan.afterText, { encoding: 'utf8', signal });
  return {
    path: plan.path,
    change: plan.change,
    created: !plan.existed,
    bytes: plan.bytes,
    beforeBytes: plan.beforeBytes,
    lines: plan.lines,
    beforeText: plan.beforeText,
    afterText: plan.afterText,
    beforeBinary: plan.beforeBinary,
    beforeSha256: plan.beforeSha256,
    afterSha256: plan.afterSha256,
  };
}

export async function writeWorkspaceFile(workspace, inputPath, content, options = {}) {
  const plan = await planWriteWorkspaceFile(workspace, inputPath, content, options);
  return applyWriteWorkspaceFile(plan, options);
}

function countOccurrences(haystack, needle) {
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) break;
    count++;
    pos = idx + needle.length;
  }
  return count;
}

function applySingleTextEdit(currentText, local, { oldText, newText, replaceAll = false }, labelPrefix = '') {
  if (typeof oldText !== 'string' || !oldText.length) {
    throw Error(`${labelPrefix}Expected non-empty oldText for edit.`);
  }
  if (typeof newText !== 'string') {
    throw Error(`${labelPrefix}Expected string newText for edit.`);
  }
  if (typeof replaceAll !== 'boolean') {
    throw Error(`${labelPrefix}replaceAll must be a boolean.`);
  }
  if (oldText === newText) {
    throw Error(`${labelPrefix}newText must differ from oldText.`);
  }

  let search = oldText;
  let replacement = newText;
  let occurrences = countOccurrences(currentText, search);

  // Gracefully match LF oldText against CRLF files while preserving CRLF line endings.
  if (occurrences === 0 && currentText.includes('\r\n') && !oldText.includes('\r') && oldText.includes('\n')) {
    const crlfOld = oldText.replace(/\n/g, '\r\n');
    const crlfMatches = countOccurrences(currentText, crlfOld);
    if (crlfMatches > 0) {
      search = crlfOld;
      replacement = newText.replace(/\r?\n/g, '\r\n');
      occurrences = crlfMatches;
    }
  }

  if (occurrences === 0) {
    const oldLines = oldText.split(/\r?\n/);
    const nonEmptyOld = oldLines
      .map((l, idx) => ({ idx, trimmed: l.trim() }))
      .filter(entry => entry.trimmed.length > 0);
    let hint = '';
    if (nonEmptyOld.length) {
      const fileLines = currentText.split(/\r?\n/);
      const trimmedFile = fileLines.map(l => l.trim());
      // Pick the most distinctive anchor line (preferring longest line >= 8 chars, else first non-empty)
      const anchorEntry = nonEmptyOld.reduce((best, cur) => (
        cur.trimmed.length > best.trimmed.length ? cur : best
      ), nonEmptyOld[0]);
      const probe = anchorEntry.trimmed.length >= 8 ? anchorEntry : nonEmptyOld[0];

      const exactCandidates = [];
      const partialCandidates = [];
      for (let i = 0; i < trimmedFile.length; i++) {
        const t = trimmedFile[i];
        if (!t) continue;
        if (t === probe.trimmed) {
          exactCandidates.push(i);
        } else if (probe.trimmed.length >= 10 && (t.includes(probe.trimmed) || (t.length >= 10 && probe.trimmed.includes(t)))) {
          partialCandidates.push(i);
        }
      }
      const candidates = exactCandidates.length ? exactCandidates : partialCandidates;
      if (candidates.length) {
        // Score each candidate window by how many non-empty trimmed lines of oldText appear nearby
        const windowRadius = Math.max(4, oldLines.length + 2);
        const scored = candidates.map(lineIdx => {
          const estStart = Math.max(0, lineIdx - probe.idx);
          const winFrom = Math.max(0, estStart - 2);
          const winTo = Math.min(trimmedFile.length, estStart + oldLines.length + 2);
          const winSet = new Set(trimmedFile.slice(winFrom, winTo));
          let hits = 0;
          for (const entry of nonEmptyOld) {
            if (winSet.has(entry.trimmed)) hits++;
          }
          return { lineIdx, estStart, hits };
        });
        scored.sort((a, b) => b.hits - a.hits || a.lineIdx - b.lineIdx);
        const near = scored.slice(0, 5).map(s => s.lineIdx + 1);
        const best = scored[0];
        const showHeight = Math.min(18, Math.max(9, oldLines.length + 4));
        const fromIdx = Math.max(0, Math.min(best.estStart, best.lineIdx) - 2);
        const toIdx = Math.min(fileLines.length, Math.max(fromIdx + showHeight, best.lineIdx + Math.min(6, windowRadius)));
        const width = String(toIdx).length;
        const snippet = fileLines
          .slice(fromIdx, toIdx)
          .map((l, idx) => `${String(fromIdx + idx + 1).padStart(width, ' ')}|${l.length > 160 ? l.slice(0, 159) + '…' : l}`)
          .join('\n');
        hint = ` Hint: similar line(s) found at line ${near.join(', ')} (check indentation/whitespace).\nContext around line ${best.lineIdx + 1}:\n${snippet}`;
      }
    }
    throw Error(`${labelPrefix}oldText was not found in ${local}. Read the file first and provide an exact match including indentation and whitespace.${hint}`);
  }
  if (occurrences > 1 && !replaceAll) {
    const matchLines = [];
    let scanPos = 0;
    while (true) {
      const idx = currentText.indexOf(search, scanPos);
      if (idx === -1) break;
      matchLines.push(currentText.slice(0, idx).split('\n').length);
      scanPos = idx + search.length;
    }
    const shownLines = matchLines.slice(0, 10).join(', ');
    const more = matchLines.length > 10 ? `, ... (+${matchLines.length - 10} more)` : '';
    throw Error(`${labelPrefix}oldText matched ${occurrences} times in ${local} (at lines ${shownLines}${more}). Include more surrounding context to make it unique, or pass replaceAll: true.`);
  }

  const firstIndex = currentText.indexOf(search);
  const afterText = replaceAll
    ? currentText.split(search).join(replacement)
    : currentText.slice(0, firstIndex) + replacement + currentText.slice(firstIndex + search.length);

  const startLine = currentText.slice(0, firstIndex).split('\n').length;
  const endLine = startLine + replacement.split('\n').length - 1;
  return {
    afterText,
    replacements: replaceAll ? occurrences : 1,
    startLine,
    endLine,
  };
}

export async function planEditWorkspaceFile(workspace, inputPath, { oldText, newText, replaceAll = false, expectedState = null, signal } = {}) {
  if (typeof oldText !== 'string' || !oldText.length) {
    throw Error('Expected non-empty oldText for edit_file.');
  }
  if (typeof newText !== 'string') {
    throw Error('Expected string newText for edit_file.');
  }
  if (typeof replaceAll !== 'boolean') {
    throw Error('replaceAll must be a boolean.');
  }
  if (oldText === newText) {
    throw Error('newText must differ from oldText.');
  }

  const { root, target, local } = await resolveWorkspacePath(workspace, inputPath);
  const info = await stat(target);
  if (!info.isFile()) {
    throw Error('Expected a regular file.');
  }
  if (info.size > maxWriteFileBytes) {
    throw Error(`File exceeds ${Math.round(maxWriteFileBytes / (1024 * 1024))} MiB limit for edit_file.`);
  }

  const beforeBuf = await readFile(target, signal ? { signal } : undefined);
  const beforeSha256 = sha256Hex(beforeBuf);
  checkStaleFileState(local, beforeSha256, expectedState);
  if (beforeBuf.includes(0)) {
    throw Error('Cannot edit a binary file with edit_file.');
  }
  let beforeText;
  try {
    beforeText = new TextDecoder('utf-8', { fatal: true }).decode(beforeBuf);
  } catch {
    throw Error('File is not valid UTF-8.');
  }

  const applied = applySingleTextEdit(beforeText, local, { oldText, newText, replaceAll });
  const afterBuf = Buffer.from(applied.afterText, 'utf8');
  if (afterBuf.length > maxWriteFileBytes) {
    throw Error(`Edited file exceeds ${Math.round(maxWriteFileBytes / (1024 * 1024))} MiB limit.`);
  }

  return {
    tool: 'edit_file',
    root,
    target,
    path: local,
    existed: true,
    change: 'modified',
    replacements: applied.replacements,
    startLine: applied.startLine,
    endLine: applied.endLine,
    totalLines: countLines(applied.afterText),
    beforeText,
    afterText: applied.afterText,
    beforeBytes: beforeBuf.length,
    bytes: afterBuf.length,
    beforeSha256,
    afterSha256: sha256Hex(afterBuf),
    beforeBinary: false,
  };
}

export async function planMultiEditWorkspaceFile(workspace, inputPath, { edits, expectedState = null, signal } = {}) {
  if (!Array.isArray(edits) || edits.length === 0 || edits.length > 50) {
    throw Error('Expected edits to be a non-empty array of 1 to 50 edit objects.');
  }
  const { root, target, local } = await resolveWorkspacePath(workspace, inputPath);
  const info = await stat(target);
  if (!info.isFile()) {
    throw Error('Expected a regular file.');
  }
  if (info.size > maxWriteFileBytes) {
    throw Error(`File exceeds ${Math.round(maxWriteFileBytes / (1024 * 1024))} MiB limit for multi_edit.`);
  }

  const beforeBuf = await readFile(target, signal ? { signal } : undefined);
  const beforeSha256 = sha256Hex(beforeBuf);
  checkStaleFileState(local, beforeSha256, expectedState);
  if (beforeBuf.includes(0)) {
    throw Error('Cannot edit a binary file with multi_edit.');
  }
  let beforeText;
  try {
    beforeText = new TextDecoder('utf-8', { fatal: true }).decode(beforeBuf);
  } catch {
    throw Error('File is not valid UTF-8.');
  }

  let currentText = beforeText;
  let totalReplacements = 0;
  let firstStartLine = null;
  let lastEndLine = null;

  for (let i = 0; i < edits.length; i++) {
    const item = edits[i];
    if (!item || typeof item !== 'object') {
      throw Error(`Edit #${i + 1}: expected an object with oldText and newText.`);
    }
    const res = applySingleTextEdit(
      currentText,
      local,
      { oldText: item.oldText, newText: item.newText, replaceAll: item.replaceAll ?? false },
      `Edit #${i + 1}: `,
    );
    currentText = res.afterText;
    totalReplacements += res.replacements;
    if (firstStartLine === null) firstStartLine = res.startLine;
    lastEndLine = res.endLine;
  }

  const afterBuf = Buffer.from(currentText, 'utf8');
  if (afterBuf.length > maxWriteFileBytes) {
    throw Error(`Edited file exceeds ${Math.round(maxWriteFileBytes / (1024 * 1024))} MiB limit.`);
  }

  return {
    tool: 'multi_edit',
    root,
    target,
    path: local,
    existed: true,
    change: currentText === beforeText ? 'unchanged' : 'modified',
    editsCount: edits.length,
    replacements: totalReplacements,
    startLine: firstStartLine,
    endLine: lastEndLine,
    totalLines: countLines(currentText),
    beforeText,
    afterText: currentText,
    beforeBytes: beforeBuf.length,
    bytes: afterBuf.length,
    beforeSha256,
    afterSha256: sha256Hex(afterBuf),
    beforeBinary: false,
  };
}

export async function applyMultiEditWorkspaceFile(plan, { signal } = {}) {
  if (plan.change !== 'unchanged') {
    await writeFile(plan.target, plan.afterText, { encoding: 'utf8', signal });
  }
  const snippet = buildPostEditSnippet(plan.afterText, plan.startLine, plan.endLine);
  return {
    path: plan.path,
    change: plan.change,
    editsCount: plan.editsCount,
    replacements: plan.replacements,
    startLine: plan.startLine,
    endLine: plan.endLine,
    totalLines: plan.totalLines,
    bytes: plan.bytes,
    beforeBytes: plan.beforeBytes,
    beforeText: plan.beforeText,
    afterText: plan.afterText,
    beforeSha256: plan.beforeSha256,
    afterSha256: plan.afterSha256,
    ...(snippet ? { snippet } : {}),
  };
}

export async function multiEditWorkspaceFile(workspace, inputPath, options = {}) {
  const plan = await planMultiEditWorkspaceFile(workspace, inputPath, options);
  return applyMultiEditWorkspaceFile(plan, options);
}

export async function planDeleteWorkspaceFile(workspace, inputPath, { signal } = {}) {
  if (typeof inputPath !== 'string' || !inputPath.trim() || inputPath.includes('\0') || protectedPath(inputPath)) {
    throw Error('Invalid or protected path.');
  }
  const root = await realpath(workspace);
  const candidate = resolve(root, inputPath);
  const candidateLocal = relative(root, candidate);
  if (!candidateLocal || candidateLocal === '.' || isAbsolute(candidateLocal) || candidateLocal === '..' || candidateLocal.startsWith('..' + sep) || protectedPath(candidateLocal)) {
    throw Error('Path outside the workspace or protected.');
  }
  const parentReal = await realpath(dirname(candidate));
  if (!isInsideRoot(root, parentReal)) {
    throw Error('Path outside the workspace or protected.');
  }
  const target = join(parentReal, basename(candidate));
  const local = relative(root, target);
  if (!local || local === '.' || isAbsolute(local) || local === '..' || local.startsWith('..' + sep) || protectedPath(local)) {
    throw Error('Path outside the workspace or protected.');
  }
  const linkInfo = await lstat(target);
  if (linkInfo.isDirectory()) {
    throw Error('Expected a regular file, not a directory.');
  }
  let beforeText = null;
  let beforeBytes = linkInfo.size;
  let beforeSha256 = null;
  let beforeBinary = false;

  if (linkInfo.isFile() && linkInfo.size <= maxWriteFileBytes) {
    const beforeBuf = await readFile(target, signal ? { signal } : undefined);
    beforeBytes = beforeBuf.length;
    beforeSha256 = sha256Hex(beforeBuf);
    if (beforeBuf.includes(0)) {
      beforeBinary = true;
    } else {
      try {
        beforeText = new TextDecoder('utf-8', { fatal: true }).decode(beforeBuf);
      } catch {
        beforeBinary = true;
      }
    }
  } else if (linkInfo.isFile()) {
    beforeBinary = true;
  }

  return {
    tool: 'delete_file',
    root,
    target,
    path: local,
    existed: true,
    change: 'deleted',
    beforeText,
    afterText: null,
    beforeBytes,
    bytes: 0,
    beforeSha256,
    afterSha256: null,
    beforeBinary,
    lines: beforeText ? countLines(beforeText) : 0,
  };
}

export async function applyDeleteWorkspaceFile(plan) {
  await unlink(plan.target);
  return {
    path: plan.path,
    change: 'deleted',
    beforeBytes: plan.beforeBytes,
    bytes: 0,
    beforeText: plan.beforeText,
    beforeSha256: plan.beforeSha256,
    beforeBinary: plan.beforeBinary,
  };
}

export async function deleteWorkspaceFile(workspace, inputPath, options = {}) {
  const plan = await planDeleteWorkspaceFile(workspace, inputPath, options);
  return applyDeleteWorkspaceFile(plan);
}

export async function planMoveWorkspaceFile(workspace, fromPath, toPath, { overwrite = false, signal } = {}) {
  if (typeof overwrite !== 'boolean') {
    throw Error('overwrite must be a boolean.');
  }
  const src = await resolveWorkspacePath(workspace, fromPath);
  if (!src.local || src.local === '.') {
    throw Error('Cannot move the workspace root.');
  }
  const srcInfo = await stat(src.target);
  if (!srcInfo.isFile()) {
    throw Error('Source path must be a regular file.');
  }
  const dst = await resolveWorkspaceWritePath(workspace, toPath);
  if (src.target === dst.target) {
    throw Error('Destination path must differ from source path.');
  }
  if (dst.existed && !overwrite) {
    throw Error(`Destination file ${dst.local} already exists. Pass overwrite: true to replace it.`);
  }

  let srcText = null;
  let srcBytes = srcInfo.size;
  let srcSha256 = null;
  let srcBinary = false;
  if (srcInfo.size <= maxWriteFileBytes) {
    const srcBuf = await readFile(src.target, signal ? { signal } : undefined);
    srcBytes = srcBuf.length;
    srcSha256 = sha256Hex(srcBuf);
    if (srcBuf.includes(0)) srcBinary = true;
    else {
      try {
        srcText = new TextDecoder('utf-8', { fatal: true }).decode(srcBuf);
      } catch {
        srcBinary = true;
      }
    }
  } else {
    srcBinary = true;
  }

  let dstBeforeText = null;
  let dstBeforeBytes = null;
  let dstBeforeSha256 = null;
  let dstBeforeBinary = false;
  if (dst.existed) {
    dstBeforeBytes = dst.statInfo.size;
    if (dst.statInfo.size <= maxWriteFileBytes) {
      const dstBuf = await readFile(dst.target, signal ? { signal } : undefined);
      dstBeforeBytes = dstBuf.length;
      dstBeforeSha256 = sha256Hex(dstBuf);
      if (dstBuf.includes(0)) dstBeforeBinary = true;
      else {
        try {
          dstBeforeText = new TextDecoder('utf-8', { fatal: true }).decode(dstBuf);
        } catch {
          dstBeforeBinary = true;
        }
      }
    } else {
      dstBeforeBinary = true;
    }
  }

  return {
    tool: 'move_file',
    root: src.root,
    fromTarget: src.target,
    toTarget: dst.target,
    fromPath: src.local,
    toPath: dst.local,
    path: dst.local,
    existed: dst.existed,
    change: 'moved',
    beforeText: srcText,
    afterText: srcText,
    beforeBytes: srcBytes,
    bytes: srcBytes,
    beforeSha256: srcSha256,
    afterSha256: srcSha256,
    beforeBinary: srcBinary,
    dstBeforeText,
    dstBeforeBytes,
    dstBeforeSha256,
    dstBeforeBinary,
  };
}

export async function applyMoveWorkspaceFile(plan) {
  await mkdir(dirname(plan.toTarget), { recursive: true });
  const dirReal = await realpath(dirname(plan.toTarget));
  if (!isInsideRoot(plan.root, dirReal)) {
    throw Error('Path outside the workspace or protected.');
  }
  await rename(plan.fromTarget, plan.toTarget);
  return {
    fromPath: plan.fromPath,
    toPath: plan.toPath,
    path: plan.toPath,
    change: 'moved',
    overwritten: Boolean(plan.existed),
    bytes: plan.bytes,
  };
}

export async function moveWorkspaceFile(workspace, fromPath, toPath, options = {}) {
  const plan = await planMoveWorkspaceFile(workspace, fromPath, toPath, options);
  return applyMoveWorkspaceFile(plan);
}

export async function applyEditWorkspaceFile(plan, { signal } = {}) {
  await writeFile(plan.target, plan.afterText, { encoding: 'utf8', signal });
  const snippet = buildPostEditSnippet(plan.afterText, plan.startLine, plan.endLine);
  return {
    path: plan.path,
    change: plan.change,
    replacements: plan.replacements,
    startLine: plan.startLine,
    endLine: plan.endLine,
    totalLines: plan.totalLines,
    bytes: plan.bytes,
    beforeBytes: plan.beforeBytes,
    beforeText: plan.beforeText,
    afterText: plan.afterText,
    beforeSha256: plan.beforeSha256,
    afterSha256: plan.afterSha256,
    ...(snippet ? { snippet } : {}),
  };
}

export async function editWorkspaceFile(workspace, inputPath, options = {}) {
  const plan = await planEditWorkspaceFile(workspace, inputPath, options);
  return applyEditWorkspaceFile(plan, options);
}

function writeCallPaths(call) {
  const paths = [];
  if (typeof call?.args?.path === 'string' && call.args.path.trim()) {
    paths.push(normalize(call.args.path.trim()).replace(/\\/g, '/'));
  }
  if (typeof call?.args?.from === 'string' && call.args.from.trim()) {
    paths.push(normalize(call.args.from.trim()).replace(/\\/g, '/'));
  }
  if (typeof call?.args?.to === 'string' && call.args.to.trim()) {
    paths.push(normalize(call.args.to.trim()).replace(/\\/g, '/'));
  }
  return paths;
}

export function groupToolCalls(calls, { parallelizeWrites = false } = {}) {
  const batches = [];
  for (const [index, call] of calls.entries()) {
    const isReadParallel = parallelTools.has(call.name);
    const isWriteParallel = parallelizeWrites && writeTools.has(call.name);
    const prev = batches.at(-1);

    if (isReadParallel) {
      if (prev?.kind === 'read' && prev.parallel) {
        prev.items.push({ call, index });
      } else {
        batches.push({ parallel: true, kind: 'read', items: [{ call, index }] });
      }
      continue;
    }

    if (isWriteParallel) {
      const callPaths = writeCallPaths(call);
      const canJoinPrev =
        prev?.kind === 'write' &&
        prev.parallel &&
        callPaths.length > 0 &&
        callPaths.every(p => !prev.paths.has(p));
      if (canJoinPrev) {
        for (const p of callPaths) prev.paths.add(p);
        prev.items.push({ call, index });
      } else {
        batches.push({
          parallel: callPaths.length > 0,
          kind: 'write',
          paths: new Set(callPaths),
          items: [{ call, index }],
        });
      }
      continue;
    }

    batches.push({ parallel: false, kind: 'serial', items: [{ call, index }] });
  }
  return batches.map(({ parallel, items }) => ({ parallel, items }));
}

export async function executeToolCalls(calls, runOne, { signal, onBatchStart, onError, onCancelled, onSkipped, isCancelled, shouldInterrupt = null, interruptReason = 'Skipped because the user sent mid-turn steering guidance — follow the new user guidance below.', log = console.error, parallelizeWrites = false } = {}) {
  const results = new Array(calls.length);
  const batches = groupToolCalls(calls, { parallelizeWrites });
  for (let b = 0; b < batches.length; b++) {
    const batch = batches[b];
    throwIfAborted(signal);
    if (b > 0 && typeof shouldInterrupt === 'function' && shouldInterrupt()) {
      for (let rest = b; rest < batches.length; rest++) {
        for (const item of batches[rest].items) {
          const skippedResult = { skipped: true, reason: interruptReason };
          results[item.index] = skippedResult;
          onSkipped?.(item.call, item.index, skippedResult);
        }
      }
      break;
    }
    onBatchStart?.(batch, calls.length);
    const runItem = async ({ call, index }) => {
      const buffered = batch.parallel && batch.items.length > 1;
      const logs = [];
      const emit = buffered ? line => logs.push(line) : line => log(line);
      try {
        const result = await runOne(call, index, { emit, buffered, parallel: batch.parallel });
        return { index, result, logs, cancelled: null };
      } catch (error) {
        if (isCancelled?.(error, signal)) {
          onCancelled?.(error, call, index, emit);
          return { index, result: null, logs, cancelled: error };
        }
        const fallback = onError ? onError(error, call, index, emit) : { error: error.message };
        return { index, result: fallback, logs, cancelled: null };
      }
    };

    const outcomes = batch.parallel && batch.items.length > 1
      ? await Promise.all(batch.items.map(runItem))
      : [await runItem(batch.items[0])];

    let cancelledError = null;
    for (const outcome of outcomes) {
      for (const line of outcome.logs) log(line);
      if (outcome.cancelled && !cancelledError) cancelledError = outcome.cancelled;
      results[outcome.index] = outcome.result;
    }
    if (cancelledError) throw cancelledError;
  }
  return results;
}

const maxWebFetchBytes = 2 * 1024 * 1024;
const maxWebFetchRedirects = 5;

function isPrivateOrLocalIp(ip) {
  const raw = String(ip || '').trim().replace(/^\[|\]$/g, '').toLowerCase();
  if (!raw) return true;
  if (raw.startsWith('::ffff:')) {
    return isPrivateOrLocalIp(raw.slice(7));
  }
  const family = isIP(raw);
  if (family === 4) {
    const parts = raw.split('.').map(Number);
    if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (family === 6) {
    if (raw === '::1' || raw === '::') return true;
    if (raw.startsWith('fc') || raw.startsWith('fd')) return true;
    if (/^fe[89ab]/.test(raw)) return true;
    return false;
  }
  return false;
}

async function assertSafeFetchUrl(rawUrl, { allowPrivate = false, checkDns = true } = {}) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    throw Error('Invalid URL. Expected an http:// or https:// URL.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw Error(`Unsupported URL scheme "${parsed.protocol}". Only http: and https: are allowed.`);
  }
  if (parsed.username || parsed.password) {
    throw Error('URLs with embedded credentials are not allowed.');
  }
  if (!allowPrivate) {
    const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
      throw Error(`Blocked private/local host "${host}" in web_fetch.`);
    }
    if (isIP(host)) {
      if (isPrivateOrLocalIp(host)) {
        throw Error(`Blocked private/local IP "${host}" in web_fetch.`);
      }
    } else if (checkDns) {
      let resolved;
      try {
        resolved = await lookup(host, { all: true });
      } catch (err) {
        throw Error(`DNS lookup failed for "${host}": ${err.message}`);
      }
      for (const entry of resolved) {
        if (isPrivateOrLocalIp(entry.address)) {
          throw Error(`Blocked private/local address (${entry.address}) resolved for "${host}".`);
        }
      }
    }
  }
  return parsed;
}

function decodeHtmlEntities(str) {
  const named = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    nbsp: ' ',
    mdash: '—',
    ndash: '–',
    hellip: '…',
    copy: '©',
    middot: '·',
  };
  return String(str || '').replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (match, body) => {
    const lower = body.toLowerCase();
    if (named[lower] !== undefined) return named[lower];
    if (lower.startsWith('#x')) {
      const cp = Number.parseInt(lower.slice(2), 16);
      if (Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff) {
        try { return String.fromCodePoint(cp); } catch { return match; }
      }
    } else if (lower.startsWith('#')) {
      const cp = Number.parseInt(lower.slice(1), 10);
      if (Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff) {
        try { return String.fromCodePoint(cp); } catch { return match; }
      }
    }
    return match;
  });
}

export function htmlToReadableText(html) {
  const raw = String(html || '');
  const titleMatch = raw.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? decodeHtmlEntities(titleMatch[1]).replace(/\s+/g, ' ').trim() : '';

  // Remove non-content blocks first.
  let body = raw
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|template|iframe)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');

  // Preserve <pre> code blocks cleanly.
  const preBlocks = [];
  body = body.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_m, inner) => {
    const code = decodeHtmlEntities(inner.replace(/<[^>]+>/g, '')).replace(/\r\n?/g, '\n').trim();
    const token = `\n@@PRE_BLOCK_${preBlocks.length}@@\n`;
    preBlocks.push(code ? `\n\`\`\`\n${code}\n\`\`\`\n` : '');
    return token;
  });

  // Inline code, links, headings, lists, and block breaks.
  body = body
    .replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_m, inner) => {
      const text = decodeHtmlEntities(inner.replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
      return text ? `\`${text}\`` : '';
    })
    .replace(/<a\b[^>]*href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a>/gi, (_m, h1, h2, h3, inner) => {
      const href = decodeHtmlEntities(h1 || h2 || h3 || '').trim();
      const label = decodeHtmlEntities(inner.replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
      if (!label) return '';
      if (!href || href.startsWith('#') || href.startsWith('javascript:') || href === label) return label;
      return `${label} (${href})`;
    })
    .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, lvl, inner) => {
      const text = decodeHtmlEntities(inner.replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
      return text ? `\n\n${'#'.repeat(Number(lvl))} ${text}\n` : '';
    })
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|section|article|header|footer|main|nav|aside|tr|blockquote|ul|ol|dl|dt|dd|table|figure|figcaption)>/gi, '\n')
    .replace(/<\/(?:td|th)>/gi, ' | ')
    .replace(/<[^>]+>/g, ' ');

  let text = decodeHtmlEntities(body)
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  for (let i = 0; i < preBlocks.length; i++) {
    text = text.replace(`@@PRE_BLOCK_${i}@@`, preBlocks[i]);
  }
  text = text.replace(/\n{3,}/g, '\n\n').trim();
  return { title, text };
}

async function readBoundedResponseBuffer(res, maxBytes, signal) {
  if (!res.body || typeof res.body.getReader !== 'function') {
    const buf = Buffer.from(await res.arrayBuffer());
    return { buffer: buf.subarray(0, maxBytes), bytesTruncated: buf.length > maxBytes };
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  let bytesTruncated = false;
  try {
    for (;;) {
      throwIfAborted(signal);
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || !value.byteLength) continue;
      const remaining = maxBytes - total;
      if (value.byteLength > remaining) {
        chunks.push(Buffer.from(value.buffer, value.byteOffset, remaining));
        total += remaining;
        bytesTruncated = true;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      total += value.byteLength;
    }
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  return { buffer: Buffer.concat(chunks, total), bytesTruncated };
}

export async function fetchWebPage(urlInput, {
  maxChars = 24000,
  timeoutSeconds = 20,
  fetchImpl = fetch,
  signal,
  allowPrivate = false,
} = {}) {
  if (typeof urlInput !== 'string' || !urlInput.trim()) {
    throw Error('Expected a non-empty http:// or https:// URL.');
  }
  const cappedChars = typeof maxChars === 'number' && Number.isFinite(maxChars)
    ? Math.max(1000, Math.min(60000, Math.trunc(maxChars)))
    : 24000;
  const timeoutMs = typeof timeoutSeconds === 'number' && Number.isFinite(timeoutSeconds)
    ? Math.max(1000, Math.min(60000, Math.trunc(timeoutSeconds * 1000)))
    : 20000;
  const checkDns = fetchImpl === fetch;

  let currentUrl = await assertSafeFetchUrl(urlInput, { allowPrivate, checkDns });
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

  let res = null;
  for (let hop = 0; hop <= maxWebFetchRedirects; hop++) {
    throwIfAborted(signal);
    res = await fetchImpl(currentUrl.toString(), {
      method: 'GET',
      redirect: 'manual',
      signal: combinedSignal,
      headers: {
        'user-agent': 'neon-relay/web-fetch',
        accept: 'text/markdown, text/html;q=0.9, application/json;q=0.8, text/plain;q=0.7, */*;q=0.1',
      },
    });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers?.get?.('location');
      if (!location) break;
      if (hop === maxWebFetchRedirects) {
        throw Error(`Too many redirects (>${maxWebFetchRedirects}).`);
      }
      try { await res.body?.cancel?.(); } catch {}
      const nextUrl = new URL(location, currentUrl);
      currentUrl = await assertSafeFetchUrl(nextUrl.toString(), { allowPrivate, checkDns });
      continue;
    }
    break;
  }

  const contentTypeRaw = res.headers?.get?.('content-type') || 'text/plain';
  const contentType = contentTypeRaw.split(';')[0].trim().toLowerCase();
  const isTextLike =
    contentType.startsWith('text/') ||
    contentType === 'application/json' ||
    contentType.endsWith('+json') ||
    contentType === 'application/xhtml+xml' ||
    contentType === 'application/xml' ||
    contentType.endsWith('+xml') ||
    contentType === 'application/javascript' ||
    contentType === 'text/javascript';
  if (!isTextLike) {
    try { await res.body?.cancel?.(); } catch {}
    throw Error(`Unsupported content-type "${contentType}" for web_fetch (expected HTML, Markdown, JSON, or plain text).`);
  }

  const { buffer, bytesTruncated } = await readBoundedResponseBuffer(res, maxWebFetchBytes, combinedSignal);
  const rawText = new TextDecoder('utf-8', { fatal: false }).decode(buffer);

  let title = '';
  let readable = rawText;
  if (contentType === 'text/html' || contentType === 'application/xhtml+xml') {
    const parsed = htmlToReadableText(rawText);
    title = parsed.title;
    readable = parsed.text;
  } else if (contentType === 'application/json' || contentType.endsWith('+json')) {
    try {
      readable = JSON.stringify(JSON.parse(rawText), null, 2);
    } catch {
      readable = rawText;
    }
  }

  const totalChars = readable.length;
  const truncated = bytesTruncated || totalChars > cappedChars;
  const content = totalChars > cappedChars ? readable.slice(0, cappedChars) : readable;

  return {
    url: currentUrl.toString(),
    status: res.status,
    ok: res.status >= 200 && res.status < 300,
    contentType,
    ...(title ? { title } : {}),
    content,
    chars: content.length,
    totalChars,
    truncated,
  };
}
