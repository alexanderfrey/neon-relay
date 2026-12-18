export const compressionThreshold = 400_000;
const retainedByteBudget = 200_000;
const memoryRequest = 'Recall the summary of our earlier conversation.';

export function effectiveCompactionThreshold(limit = compressionThreshold) {
  const safe = Number.isFinite(limit) && limit > 0 ? limit : compressionThreshold;
  const headroom = safe >= 16_384 ? Math.min(16_384, Math.floor(safe * 0.1)) : Math.floor(safe * 0.15);
  return Math.max(1024, safe - headroom);
}

export function pruneStaleToolOutputs(context, { keepRecentToolTurns = 4, minPruneBytes = 2048 } = {}) {
  const contents = context?.contents;
  if (!Array.isArray(contents) || contents.length < 4) {
    return { context, prunedCount: 0, bytesSaved: 0 };
  }

  // Locate indices of messages containing functionResponse parts.
  const toolRespIndices = [];
  for (let i = 0; i < contents.length; i++) {
    if (contents[i]?.role === 'user' && Array.isArray(contents[i].parts) && contents[i].parts.some(p => p?.functionResponse)) {
      toolRespIndices.push(i);
    }
  }
  if (toolRespIndices.length <= keepRecentToolTurns) {
    return { context, prunedCount: 0, bytesSaved: 0 };
  }

  const protectedStartIdx = toolRespIndices[toolRespIndices.length - keepRecentToolTurns];

  // Track the latest write/read index per file path so we know which older read_file outputs are superseded.
  const latestMutationByPath = new Map();
  const latestFullReadByPath = new Map();
  const callArgsByMsgIdx = new Map();

  for (let i = 0; i < contents.length; i++) {
    const msg = contents[i];
    if (msg?.role !== 'model' || !Array.isArray(msg.parts)) continue;
    const callsInMsg = [];
    for (const part of msg.parts) {
      const fc = part?.functionCall;
      if (!fc) continue;
      const info = { id: fc._auditCallId || fc.id || null, name: fc.name, args: fc.args || {} };
      callsInMsg.push(info);
      const p = fc.args?.path || fc.args?.from;
      if (p) {
        if (fc.name === 'edit_file' || fc.name === 'multi_edit' || fc.name === 'write_file' || fc.name === 'delete_file' || fc.name === 'move_file') {
          latestMutationByPath.set(p, i);
          if (fc.args?.to) latestMutationByPath.set(fc.args.to, i);
        } else if (fc.name === 'read_file' && fc.args?.startLine == null && fc.args?.endLine == null) {
          latestFullReadByPath.set(p, i);
        }
      }
    }
    if (callsInMsg.length) callArgsByMsgIdx.set(i, callsInMsg);
  }

  let prunedCount = 0;
  let bytesSaved = 0;
  let changed = false;
  const prunedItems = [];
  const toolOccurrenceCounter = new Map();
  let inlineMediaOccurrence = 0;

  const auditPausedSym = Symbol.for('neon.auditPaused');
  const nextContents = contents.map((msg, msgIdx) => {
    if (msg?.role === 'user' && Array.isArray(msg.parts) && msg.parts.some(p => p?.functionResponse)) {
      if (msgIdx >= protectedStartIdx) return msg;
    } else {
      return msg;
    }

    const isPausedMsg = Boolean(msg[auditPausedSym]);
    const prevCalls = callArgsByMsgIdx.get(msgIdx - 1) || [];
    const prevCallsById = new Map();
    const duplicatePrevIds = new Set();
    for (const pc of prevCalls) {
      if (!pc.id) continue;
      if (prevCallsById.has(pc.id)) duplicatePrevIds.add(pc.id);
      else prevCallsById.set(pc.id, pc);
    }
    let callCursor = 0;
    let msgChanged = false;

    const nextParts = msg.parts.map((part, partIndex) => {
      if (part?.inlineData?.data) {
        const mediaIdx = inlineMediaOccurrence++;
        const mime = String(part.inlineData.mimeType || 'application/octet-stream');
        const rawBytes = Buffer.byteLength(part.inlineData.data, 'base64');
        const stub = `[pruned (older turn): inline media ${mime} (${rawBytes.toLocaleString('en-US')} bytes) — re-read with read_file if needed]`;
        const estBefore = mime === 'application/pdf' ? 8000 : 4000;
        const saved = Math.max(0, estBefore - Buffer.byteLength(stub, 'utf8'));
        bytesSaved += saved;
        prunedCount++;
        msgChanged = true;
        if (!isPausedMsg) {
          prunedItems.push({ messageIndex: msgIdx, partIndex, mediaOccurrenceIndex: mediaIdx, kind: 'inlineData', mimeType: mime, replacement: stub });
        }
        return { text: stub };
      }
      const fr = part?.functionResponse;
      if (!fr || !fr.response || typeof fr.response !== 'object') return part;
      const frId = fr._auditCallId || fr.id || null;
      const byPrevId = frId && !duplicatePrevIds.has(frId) ? prevCallsById.get(frId) : null;
      const callInfo = byPrevId || prevCalls[callCursor] || null;
      callCursor++;
      const name = fr.name || callInfo?.name || '';
      const toolOccurrenceIndex = toolOccurrenceCounter.get(name) || 0;
      toolOccurrenceCounter.set(name, toolOccurrenceIndex + 1);
      const resp = fr.response;
      if (resp._pruned) return part;

      if (name === 'read_file' && typeof resp.text === 'string') {
        const textBytes = Buffer.byteLength(resp.text, 'utf8');
        const path = callInfo?.args?.path || resp.path || 'file';
        const superseded =
          (latestMutationByPath.get(path) ?? -1) > msgIdx ||
          (latestFullReadByPath.get(path) ?? -1) > msgIdx;
        if ((superseded && textBytes >= 512) || textBytes >= minPruneBytes) {
          const reason = superseded ? 'superseded by later edit/read' : 'older turn';
          const range = resp.startLine != null ? ` lines ${resp.startLine}-${resp.endLine}` : '';
          const stub = `[pruned (${reason}): read_file ${path}${range} · ${resp.totalLines ?? '?'} total lines, ${textBytes.toLocaleString('en-US')} bytes — re-read if needed]`;
          const saved = Math.max(0, textBytes - Buffer.byteLength(stub, 'utf8'));
          if (saved > 0) {
            bytesSaved += saved;
            prunedCount++;
            msgChanged = true;
            const nextResp = { ...resp, text: stub, _pruned: true };
            if (!isPausedMsg) {
              prunedItems.push({ messageIndex: msgIdx, partIndex, toolOccurrenceIndex, toolCallId: fr._auditCallId || fr.id || null, tool: name, response: nextResp });
            }
            return {
              ...part,
              functionResponse: {
                ...fr,
                response: nextResp,
              },
            };
          }
        }
        return part;
      }

      if (name === 'web_fetch' && typeof resp.content === 'string') {
        const contentBytes = Buffer.byteLength(resp.content, 'utf8');
        if (contentBytes >= minPruneBytes) {
          const urlLabel = resp.url || callInfo?.args?.url || 'url';
          const stub = `[pruned (older turn): web_fetch ${urlLabel} (${contentBytes.toLocaleString('en-US')} bytes) — fetch again if needed]`;
          const saved = Math.max(0, contentBytes - Buffer.byteLength(stub, 'utf8'));
          if (saved > 0) {
            bytesSaved += saved;
            prunedCount++;
            msgChanged = true;
            const nextResp = { ...resp, content: stub, _pruned: true };
            if (!isPausedMsg) {
              prunedItems.push({ messageIndex: msgIdx, partIndex, toolOccurrenceIndex, toolCallId: fr._auditCallId || fr.id || null, tool: name, response: nextResp });
            }
            return {
              ...part,
              functionResponse: {
                ...fr,
                response: nextResp,
              },
            };
          }
        }
        return part;
      }

      if (name === 'shell') {
        let nextResp = resp;
        let localSaved = 0;
        for (const field of ['stdout', 'stderr']) {
          if (typeof resp[field] === 'string') {
            const fieldBytes = Buffer.byteLength(resp[field], 'utf8');
            if (fieldBytes >= minPruneBytes) {
              const str = resp[field];
              const head = str.slice(0, 350);
              const tail = str.slice(-350);
              const omitted = Math.max(0, str.length - head.length - tail.length);
              const stub = `${head}\n...[pruned ${omitted.toLocaleString('en-US')} chars from earlier shell ${field}]...\n${tail}`;
              const saved = Math.max(0, fieldBytes - Buffer.byteLength(stub, 'utf8'));
              if (saved > 0) {
                nextResp = { ...nextResp, [field]: stub, _pruned: true };
                localSaved += saved;
              }
            }
          }
        }
        if (localSaved > 0) {
          bytesSaved += localSaved;
          prunedCount++;
          msgChanged = true;
          if (!isPausedMsg) {
            prunedItems.push({ messageIndex: msgIdx, partIndex, toolOccurrenceIndex, toolCallId: fr._auditCallId || fr.id || null, tool: name, response: nextResp });
          }
          return { ...part, functionResponse: { ...fr, response: nextResp } };
        }
        return part;
      }

      if ((name === 'search_files' && Array.isArray(resp.matches)) || (name === 'find_files' && Array.isArray(resp.files))) {
        const rawBytes = Buffer.byteLength(JSON.stringify(resp), 'utf8');
        if (rawBytes >= minPruneBytes) {
          const nextResp = name === 'search_files'
            ? { ...resp, matches: resp.matches.slice(0, 5), _pruned: true, prunedNote: `Pruned ${Math.max(0, resp.matches.length - 5)} older search matches.` }
            : { ...resp, files: resp.files.slice(0, 10), _pruned: true, prunedNote: `Pruned ${Math.max(0, resp.files.length - 10)} older file entries.` };
          const newBytes = Buffer.byteLength(JSON.stringify(nextResp), 'utf8');
          const saved = Math.max(0, rawBytes - newBytes);
          if (saved > 0) {
            bytesSaved += saved;
            prunedCount++;
            msgChanged = true;
            if (!isPausedMsg) {
              prunedItems.push({ messageIndex: msgIdx, partIndex, toolOccurrenceIndex, toolCallId: fr._auditCallId || fr.id || null, tool: name, response: nextResp });
            }
            return { ...part, functionResponse: { ...fr, response: nextResp } };
          }
        }
      }

      return part;
    });

    if (msgChanged) {
      changed = true;
      return { ...msg, parts: nextParts };
    }
    return msg;
  });

  if (!changed) {
    return { context, prunedCount: 0, bytesSaved: 0, prunedItems: [] };
  }

  const savedTokens = Math.floor(bytesSaved / 4);
  const nextContext = {
    ...context,
    contents: nextContents,
    tokens: Math.max(0, context.tokens - savedTokens),
    upperBound: Math.max(0, context.upperBound - savedTokens),
    estimated: true,
  };
  return { context: nextContext, prunedCount, bytesSaved, prunedItems };
}

export function emptyContext() {
  return { contents: [], tokens: 0, upperBound: 0, estimated: false, hasSummary: false };
}

export function reportedTokens(usage) {
  if (!usage || typeof usage !== 'object') return null;
  // Hidden reasoning is billed but does not become an ordinary replayed reply.
  const reported = Number.isSafeInteger(usage.promptTokenCount)
    ? usage.promptTokenCount + (usage.candidatesTokenCount || 0)
    : usage.totalTokenCount - (usage.thoughtsTokenCount || 0) - (usage.toolUsePromptTokenCount || 0);
  return Number.isSafeInteger(reported) && reported >= 0 ? reported : null;
}

function estimateMessageSize(message) {
  if (!message || !Array.isArray(message.parts) || !message.parts.some(p => p?.inlineData?.data)) {
    const bytes = Buffer.byteLength(JSON.stringify(message));
    return { tokens: Math.ceil(bytes / 4), upperBound: bytes };
  }
  let textBytes = 0;
  let mediaTokens = 0;
  for (const part of message.parts) {
    if (part?.inlineData?.data) {
      const mime = String(part.inlineData.mimeType || '').toLowerCase();
      mediaTokens += mime === 'application/pdf' ? 2000 : 1000;
    } else {
      textBytes += Buffer.byteLength(JSON.stringify(part));
    }
  }
  return {
    tokens: Math.ceil(textBytes / 4) + mediaTokens,
    upperBound: textBytes + mediaTokens * 4,
  };
}

export function appendMessage(context, message, usage = {}) {
  const contents = [...context.contents, message];
  const reported = reportedTokens(usage);
  if (reported !== null) {
    return { ...context, contents, tokens: reported, upperBound: reported, estimated: false };
  }
  const est = estimateMessageSize(message);
  return {
    ...context,
    contents,
    tokens: context.tokens + est.tokens,
    upperBound: context.upperBound + est.upperBound,
    estimated: true,
  };
}

export function contextBar({ tokens }, columns = 80, threshold = compressionThreshold) {
  const limit = Number.isFinite(threshold) && threshold > 0 ? threshold : compressionThreshold;
  const filled = Math.min(10, Math.max(0, Math.floor(10 * (Number(tokens) || 0) / limit)));
  const bar = '━'.repeat(filled) + '─'.repeat(10 - filled);
  if (columns < 14) return bar;
  if (columns < 52) return 'ctx ' + bar;
  return 'Context  ' + bar;
}

function summaryPlan({ contents, hasSummary }) {
  if (!Array.isArray(contents) || !contents.length) return null;
  const request = contents.findLastIndex(message => message.role === 'user' && !message.parts.some(p => p.functionResponse));
  if (request < 0) return { prefix: contents, keep: [] };
  const recent = contents.slice(request);
  const summaryLength = hasSummary ? 2 : 0;
  // Keep the latest ordinary turn intact when it leaves substantial headroom.
  const fits = messages => Buffer.byteLength(JSON.stringify(messages)) < retainedByteBudget;
  if (request > summaryLength && (recent.length === 1 || fits(recent))) {
    return { prefix: contents.slice(0, request), keep: recent };
  }
  const last = contents.at(-1);
  if (last.role === 'model') return { prefix: contents, keep: [] };
  if (recent.length === 1) return null; // Only the pending request (and possibly a summary) remains.

  // A tool response must be replayed with its signed call and the original request.
  const pair = contents.slice(-2);
  if (fits(pair)) {
    if (request === summaryLength && recent.length === 3) return null;
    return { prefix: contents.slice(0, -2), keep: [contents[request], ...pair] };
  }
  return { prefix: contents, keep: [contents[request]] };
}

export async function compressIfNeeded(context, { count, summarize, onCompressed, threshold = compressionThreshold }) {
  const limit = Number.isFinite(threshold) && threshold > 0 ? threshold : compressionThreshold;
  if (context.upperBound < limit) return context;
  if (context.estimated) {
    const tokens = await count(context.contents);
    context = { ...context, tokens, upperBound: tokens, estimated: false };
  }
  if (context.tokens < limit) return context;
  const plan = summaryPlan(context);
  if (!plan) return context;
  const summary = (await summarize(plan.prefix)).trim();
  if (!summary) throw Error('Gemini returned an empty summary.');
  const contents = [
    { role: 'user', parts: [{ text: memoryRequest }] },
    { role: 'model', parts: [{ text: summary }] },
    ...plan.keep,
  ];
  const tokens = await count(contents);
  if (tokens >= context.tokens) throw Error('The summary did not reduce context size.');
  onCompressed(context.tokens, tokens, summary, { keptCount: plan.keep.length, keptMessages: plan.keep });
  return { contents, tokens, upperBound: tokens, estimated: false, hasSummary: true };
}

export async function compactNow(context, { count, summarize, onCompressed }) {
  if (!context?.contents?.length) {
    return { compacted: false, reason: 'empty', before: 0, after: 0, context };
  }
  if (context.hasSummary && context.contents.length <= 2) {
    return { compacted: false, reason: 'already_compact', before: context.tokens, after: context.tokens, context };
  }
  let current = context;
  if (current.estimated) {
    const tokens = await count(current.contents);
    current = { ...current, tokens, upperBound: tokens, estimated: false };
  }
  const summary = (await summarize(current.contents)).trim();
  if (!summary) throw Error('Model returned an empty summary.');
  const contents = [
    { role: 'user', parts: [{ text: memoryRequest }] },
    { role: 'model', parts: [{ text: summary }] },
  ];
  const after = await count(contents);
  if (after >= current.tokens) {
    return { compacted: false, reason: 'not_reduced', before: current.tokens, after, context: current };
  }
  const next = { contents, tokens: after, upperBound: after, estimated: false, hasSummary: true };
  onCompressed?.(current.tokens, after, summary);
  return { compacted: true, reason: 'compacted', before: current.tokens, after, context: next };
}

// Present tool exchanges as historical data. Keep audio in its native format.
export function transcriptParts(contents) {
  const transcript = [];
  for (const { role, parts } of contents) {
    transcript.push({ text: '\n[' + role + ']\n' });
    for (const part of parts) {
      if (part.thought) continue;
      if (part.inlineData) transcript.push({ inlineData: part.inlineData });
      else {
        const tool = part.functionCall || part.functionResponse;
        const text = tool ? '\n' + JSON.stringify(tool) + '\n' : part.text;
        if (!text) continue;
        if (transcript.at(-1).text !== undefined) transcript.at(-1).text += text;
        else transcript.push({ text });
      }
    }
  }
  return transcript;
}

export function createBackgroundCompactor(run, { threshold = compressionThreshold } = {}) {
  const limit = Number.isFinite(threshold) && threshold > 0 ? threshold : compressionThreshold;
  let active = null;
  let generation = 0;

  function cancel() {
    generation++;
    if (active) {
      active.controller.abort();
      active = null;
    }
  }

  function start(current, { onUpdate, onSettled } = {}) {
    if (current.upperBound < limit) return false;
    cancel();
    const gen = generation;
    const controller = new AbortController();
    const promise = (async () => run(current, controller.signal))()
      .then(result => {
        if (gen !== generation) return;
        active = null;
        if (result) onUpdate?.(result.context, result.notice || null, result);
        else onSettled?.();
      })
      .catch(() => {
        if (gen !== generation) return;
        active = null;
        onSettled?.();
      });
    active = { promise, controller, gen };
    return true;
  }

  async function awaitPending(signal, { onWaitStart, onWaitEnd } = {}) {
    const job = active;
    if (!job) return;
    if (signal?.aborted) {
      cancel();
      throw signal.reason ?? Object.assign(Error('Aborted.'), { name: 'AbortError' });
    }
    const onAbort = () => cancel();
    signal?.addEventListener('abort', onAbort, { once: true });
    onWaitStart?.();
    try {
      await job.promise;
    } finally {
      signal?.removeEventListener('abort', onAbort);
      onWaitEnd?.();
    }
    if (signal?.aborted) {
      throw signal.reason ?? Object.assign(Error('Aborted.'), { name: 'AbortError' });
    }
  }

  return {
    get running() { return Boolean(active); },
    start,
    awaitPending,
    cancel,
  };
}
