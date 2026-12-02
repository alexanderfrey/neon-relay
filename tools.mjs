import { readFile, readdir, realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';

export const parallelTools = new Set(['list_directory', 'read_file', 'search_files']);
const defaultIgnoredDirs = new Set([
  'node_modules', '.next', 'dist', 'build', 'coverage',
  '.cache', '__pycache__', 'target', 'vendor', '.venv', 'venv',
]);

export function protectedPath(path) {
  return path.split(sep).some(part => /^(?:\.env(?:$|\.)|\.git$|\.ssh$|\.npmrc$|id_(?:rsa|ed25519)|.*\.(?:pem|key|p12))$/i.test(part));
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

export async function readWorkspaceFile(workspace, inputPath, { signal } = {}) {
  const { target, local } = await resolveWorkspacePath(workspace, inputPath);
  const info = await stat(target);
  if (!info.isFile() || info.size > 131072) {
    throw Error('Expected a regular file up to 128 KiB. For larger files, propose a targeted shell command.');
  }
  const data = await readFile(target, signal ? { signal } : undefined);
  const text = new TextDecoder('utf-8', { fatal: true }).decode(data);
  return { path: local, bytes: data.length, text };
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw signal.reason ?? Object.assign(Error('Aborted.'), { name: 'AbortError' });
  }
}

export async function searchFiles(workspace, args, { signal } = {}) {
  const query = args?.query;
  if (typeof query !== 'string' || !query.length || query.length > 500) {
    throw Error('Expected a non-empty search query up to 500 characters.');
  }
  const inputPath = args?.path === undefined || args.path === '' ? '.' : args.path;
  const { root, target, local } = await resolveWorkspacePath(workspace, inputPath);
  const needle = query.toLowerCase();
  const maxFiles = 2000;
  const maxFileBytes = 256 * 1024;
  const maxMatches = 100;
  const concurrency = 16;

  const files = [];
  let filesTruncated = false;
  const rootStat = await stat(target);

  if (rootStat.isFile()) {
    files.push({ fullPath: target, relPath: local });
  } else if (rootStat.isDirectory()) {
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
  } else {
    throw Error('Expected a regular file or directory to search.');
  }

  let nextIndex = 0;
  let filesScanned = 0;
  const allMatches = [];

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
      if (!text.toLowerCase().includes(needle)) continue;
      const lines = text.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].toLowerCase().includes(needle)) {
          const lineText = lines[i].length > 240 ? lines[i].slice(0, 239) + '…' : lines[i];
          allMatches.push({ path: item.relPath, line: i + 1, text: lineText });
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
