export const compressionThreshold = 400_000;
const retainedByteBudget = 200_000;
const memoryRequest = 'Recall the summary of our earlier conversation.';
const counts = new Intl.NumberFormat('en-US');

export function emptyContext() {
  return { contents: [], tokens: 0, upperBound: 0, estimated: false, hasSummary: false };
}

export function reportedTokens(usage) {
  // Hidden reasoning is billed but does not become an ordinary replayed reply.
  const reported = Number.isSafeInteger(usage.promptTokenCount)
    ? usage.promptTokenCount + (usage.candidatesTokenCount || 0)
    : usage.totalTokenCount - (usage.thoughtsTokenCount || 0) - (usage.toolUsePromptTokenCount || 0);
  return Number.isSafeInteger(reported) && reported >= 0 ? reported : null;
}

export function appendMessage(context, message, usage = {}) {
  const contents = [...context.contents, message];
  const reported = reportedTokens(usage);
  if (reported !== null) {
    return { ...context, contents, tokens: reported, upperBound: reported, estimated: false };
  }
  const bytes = Buffer.byteLength(JSON.stringify(message));
  return { ...context, contents, tokens: context.tokens + Math.ceil(bytes / 4),
    upperBound: context.upperBound + bytes, estimated: true };
}

export function contextBar({ tokens, estimated }, columns = 80, threshold = compressionThreshold) {
  const limit = Number.isFinite(threshold) && threshold > 0 ? threshold : compressionThreshold;
  const filled = Math.min(10, Math.floor(10 * tokens / limit));
  const limitLabel = limit >= 1000 ? Math.round(limit / 1000) + 'k' : String(limit);
  const amount = (estimated ? '~' : '') + counts.format(tokens) + ' / ' + limitLabel;
  if (columns < amount.length + 9) return amount;
  if (columns < 52) return 'Context  ' + amount;
  const percent = tokens > 0 && tokens < limit / 100 ? '<1' : Math.floor(100 * tokens / limit);
  return 'Context  ' + '━'.repeat(filled) + '─'.repeat(10 - filled) + '  ' + amount + ' tokens · ' + percent + '%';
}

function summaryPlan({ contents, hasSummary }) {
  const request = contents.findLastIndex(message => message.role === 'user' && !message.parts.some(p => p.functionResponse));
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
  onCompressed(context.tokens, tokens, summary);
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
        if (result) onUpdate?.(result.context, result.notice || null);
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
