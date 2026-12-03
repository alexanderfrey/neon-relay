import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export const parallelTools = new Set(['list_directory', 'read_file', 'search_files', 'find_files']);
export const defaultIgnoredDirs = new Set([
  'node_modules', '.next', 'dist', 'build', 'coverage',
  '.cache', '__pycache__', 'target', 'vendor', '.venv', 'venv',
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

export async function listDirectory(workspace, inputPath) {
  const { target, local } = await resolveWorkspacePath(workspace, inputPath);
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

export async function readWorkspaceFile(workspace, inputPath, { startLine, endLine, lineNumbers = false, signal } = {}) {
  const reqStart = parseOptionalLine(startLine, 'startLine');
  const reqEnd = parseOptionalLine(endLine, 'endLine');
  if (typeof lineNumbers !== 'boolean') {
    throw Error('lineNumbers must be a boolean.');
  }
  if (reqStart !== null && reqEnd !== null && reqEnd < reqStart) {
    throw Error('endLine must be greater than or equal to startLine.');
  }
  const hasRange = reqStart !== null || reqEnd !== null;
  const { target, local } = await resolveWorkspacePath(workspace, inputPath);
  const info = await stat(target);
  if (!info.isFile()) {
    throw Error('Expected a regular file.');
  }
  if (!hasRange && info.size > maxReadSliceBytes) {
    throw Error('Expected a regular file up to 128 KiB. Pass startLine and endLine to read a line range, or propose a targeted shell command.');
  }
  if (hasRange && info.size > maxRangeFileBytes) {
    throw Error('File exceeds 10 MiB limit for read_file. Propose a targeted shell command.');
  }
  const data = await readFile(target, signal ? { signal } : undefined);
  const text = new TextDecoder('utf-8', { fatal: true }).decode(data);
  const lines = text.match(/[^\n]*\n|[^\n]+/g) || [];
  const totalLines = lines.length;

  if (!hasRange) {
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
    };
  }

  const sliceLines = lines.slice(from - 1, to);
  const slice = lineNumbers ? formatNumberedLines(sliceLines, from) : sliceLines.join('');
  const sliceBytes = Buffer.byteLength(slice, 'utf8');
  if (sliceBytes > maxReadSliceBytes) {
    throw Error(`Selected line range (${from}-${to}) exceeds 128 KiB (${sliceBytes.toLocaleString('en-US')} bytes). Request a smaller line range.`);
  }
  return {
    path: local,
    bytes: sliceBytes,
    fileBytes: data.length,
    startLine: from,
    endLine: to,
    totalLines,
    partial: from > 1 || to < totalLines,
    ...(lineNumbers ? { lineNumbers: true } : {}),
    text: slice,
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
  const re = new RegExp(regexStr, caseSensitive ? '' : 'i');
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

export async function findFiles(workspace, args = {}, { signal } = {}) {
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
  const { root, target, local } = await resolveWorkspacePath(workspace, inputPath);
  const { files, filesTruncated } = await walkWorkspaceFiles(root, target, local, { maxFiles: 10000, signal });
  const matched = [];
  for (const item of files) {
    const scopeRel = local === '.' ? item.relPath : relative(local, item.relPath);
    if (matcher.test(item.relPath) || (scopeRel && matcher.test(scopeRel))) {
      matched.push(item.relPath);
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

export async function searchFiles(workspace, args, { signal } = {}) {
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
  const { root, target, local } = await resolveWorkspacePath(workspace, inputPath);
  const maxFileBytes = 256 * 1024;
  const maxMatches = 100;
  const concurrency = 16;

  const { files: walkedFiles, filesTruncated } = await walkWorkspaceFiles(root, target, local, { maxFiles: 4000, signal });
  const files = fileGlob
    ? walkedFiles.filter(item => {
        const scopeRel = local === '.' ? item.relPath : relative(local, item.relPath);
        return fileGlob.test(item.relPath) || (scopeRel && fileGlob.test(scopeRel));
      })
    : walkedFiles;

  let nextIndex = 0;
  let filesScanned = 0;
  const allMatches = [];
  const capLine = s => (s.length > 240 ? s.slice(0, 239) + '…' : s);

  async function worker() {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    while (nextIndex < files.length) {
      throwIfAborted(signal);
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
          const entry = { path: item.relPath, line: i + 1, text: capLine(lines[i]) };
          if (contextLines > 0) {
            entry.before = lines.slice(Math.max(0, i - contextLines), i).map(capLine);
            entry.after = lines.slice(i + 1, Math.min(lines.length, i + 1 + contextLines)).map(capLine);
          }
          allMatches.push(entry);
        }
      }
    }
  }

  const workerCount = Math.min(concurrency, files.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  allMatches.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line);
  const truncated = allMatches.length > maxMatches || filesTruncated;
  return {
    path: local,
    matches: allMatches.slice(0, maxMatches),
    totalMatches: allMatches.length,
    filesScanned,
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

export async function planWriteWorkspaceFile(workspace, inputPath, content, { signal } = {}) {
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

export async function planEditWorkspaceFile(workspace, inputPath, { oldText, newText, replaceAll = false, signal } = {}) {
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
  if (beforeBuf.includes(0)) {
    throw Error('Cannot edit a binary file with edit_file.');
  }
  let beforeText;
  try {
    beforeText = new TextDecoder('utf-8', { fatal: true }).decode(beforeBuf);
  } catch {
    throw Error('File is not valid UTF-8.');
  }

  let search = oldText;
  let replacement = newText;
  let occurrences = countOccurrences(beforeText, search);

  // Gracefully match LF oldText against CRLF files while preserving CRLF line endings.
  if (occurrences === 0 && beforeText.includes('\r\n') && !oldText.includes('\r') && oldText.includes('\n')) {
    const crlfOld = oldText.replace(/\n/g, '\r\n');
    const crlfMatches = countOccurrences(beforeText, crlfOld);
    if (crlfMatches > 0) {
      search = crlfOld;
      replacement = newText.replace(/\r?\n/g, '\r\n');
      occurrences = crlfMatches;
    }
  }

  if (occurrences === 0) {
    const firstNonEmpty = oldText.split(/\r?\n/).map(l => l.trim()).find(Boolean) || '';
    let hint = '';
    if (firstNonEmpty) {
      const fileLines = beforeText.split(/\r?\n/);
      const exactTrimmed = [];
      const partialMatches = [];
      for (let i = 0; i < fileLines.length; i++) {
        const trimmed = fileLines[i].trim();
        if (!trimmed) continue;
        if (trimmed === firstNonEmpty) {
          exactTrimmed.push(i + 1);
        } else if (firstNonEmpty.length >= 10 && (trimmed.includes(firstNonEmpty) || (trimmed.length >= 10 && firstNonEmpty.includes(trimmed)))) {
          partialMatches.push(i + 1);
        }
      }
      const near = (exactTrimmed.length ? exactTrimmed : partialMatches).slice(0, 5);
      if (near.length) {
        hint = ` Hint: similar line(s) found at line ${near.join(', ')} (check indentation/whitespace or read that range).`;
      }
    }
    throw Error(`oldText was not found in ${local}. Read the file first and provide an exact match including indentation and whitespace.${hint}`);
  }
  if (occurrences > 1 && !replaceAll) {
    const matchLines = [];
    let scanPos = 0;
    while (true) {
      const idx = beforeText.indexOf(search, scanPos);
      if (idx === -1) break;
      matchLines.push(beforeText.slice(0, idx).split('\n').length);
      scanPos = idx + search.length;
    }
    const shownLines = matchLines.slice(0, 10).join(', ');
    const more = matchLines.length > 10 ? `, ... (+${matchLines.length - 10} more)` : '';
    throw Error(`oldText matched ${occurrences} times in ${local} (at lines ${shownLines}${more}). Include more surrounding context to make it unique, or pass replaceAll: true.`);
  }

  const firstIndex = beforeText.indexOf(search);
  const afterText = replaceAll
    ? beforeText.split(search).join(replacement)
    : beforeText.slice(0, firstIndex) + replacement + beforeText.slice(firstIndex + search.length);

  const afterBuf = Buffer.from(afterText, 'utf8');
  if (afterBuf.length > maxWriteFileBytes) {
    throw Error(`Edited file exceeds ${Math.round(maxWriteFileBytes / (1024 * 1024))} MiB limit.`);
  }

  const startLine = beforeText.slice(0, firstIndex).split('\n').length;
  const endLine = startLine + replacement.split('\n').length - 1;

  return {
    tool: 'edit_file',
    root,
    target,
    path: local,
    existed: true,
    change: 'modified',
    replacements: replaceAll ? occurrences : 1,
    startLine,
    endLine,
    totalLines: countLines(afterText),
    beforeText,
    afterText,
    beforeBytes: beforeBuf.length,
    bytes: afterBuf.length,
    beforeSha256: sha256Hex(beforeBuf),
    afterSha256: sha256Hex(afterBuf),
    beforeBinary: false,
  };
}

export async function applyEditWorkspaceFile(plan, { signal } = {}) {
  await writeFile(plan.target, plan.afterText, { encoding: 'utf8', signal });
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
  };
}

export async function editWorkspaceFile(workspace, inputPath, options = {}) {
  const plan = await planEditWorkspaceFile(workspace, inputPath, options);
  return applyEditWorkspaceFile(plan, options);
}

export function groupToolCalls(calls) {
  const batches = [];
  for (const [index, call] of calls.entries()) {
    const parallel = parallelTools.has(call.name);
    const prev = batches.at(-1);
    if (parallel && prev?.parallel) prev.items.push({ call, index });
    else batches.push({ parallel, items: [{ call, index }] });
  }
  return batches;
}

export async function executeToolCalls(calls, runOne, { signal, onBatchStart, onError, isCancelled, log = console.error } = {}) {
  const results = new Array(calls.length);
  for (const batch of groupToolCalls(calls)) {
    throwIfAborted(signal);
    onBatchStart?.(batch, calls.length);
    const runItem = async ({ call, index }) => {
      const buffered = batch.parallel && batch.items.length > 1;
      const logs = [];
      const emit = buffered ? line => logs.push(line) : line => log(line);
      try {
        const result = await runOne(call, index, { emit, buffered, parallel: batch.parallel });
        return { index, result, logs, cancelled: null };
      } catch (error) {
        if (isCancelled?.(error, signal)) return { index, result: null, logs, cancelled: error };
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
