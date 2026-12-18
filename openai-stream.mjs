// OpenAI-compatible Chat Completions adapter for vLLM, OpenRouter, and other OpenAI-compatible servers.

export const openRouterDefaultBaseUrl = 'https://openrouter.ai/api/v1';
export const vllmDefaultBaseUrl = 'http://localhost:8000/v1';
export const openAiDefaultBaseUrl = 'https://api.openai.com/v1';

export function normalizeBaseUrl(url) {
  return String(url || '').trim().replace(/\/+$/, '');
}

export function normalizeJsonSchema(schema) {
  if (!schema || typeof schema !== 'object') return schema;
  if (Array.isArray(schema)) return schema.map(normalizeJsonSchema);
  const out = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === 'type' && typeof value === 'string') {
      out.type = value.toLowerCase();
    } else if (key === 'properties' && value && typeof value === 'object') {
      const props = {};
      for (const [propName, propSchema] of Object.entries(value)) {
        props[propName] = normalizeJsonSchema(propSchema);
      }
      out.properties = props;
    } else if (key === 'items' && value && typeof value === 'object') {
      out.items = normalizeJsonSchema(value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

export function toOpenAiTools(declarations = [], { cacheControl = false } = {}) {
  const tools = declarations.map(decl => ({
    type: 'function',
    function: {
      name: decl.name,
      description: decl.description,
      parameters: normalizeJsonSchema(decl.parameters),
    },
  }));
  if (cacheControl && tools.length > 0) {
    tools[tools.length - 1] = {
      ...tools[tools.length - 1],
      cache_control: { type: 'ephemeral' },
    };
  }
  return tools;
}

export function supportsPromptCaching(provider, modelName = '') {
  if (provider !== 'openrouter') return false;
  return /^(?:anthropic\/)?claude/i.test(String(modelName || '').trim());
}

function applyCacheControlToMessage(msg) {
  if (!msg) return;
  if (typeof msg.content === 'string') {
    if (!msg.content) return;
    msg.content = [{ type: 'text', text: msg.content, cache_control: { type: 'ephemeral' } }];
  } else if (Array.isArray(msg.content) && msg.content.length > 0) {
    const lastIdx = msg.content.length - 1;
    msg.content = msg.content.map((part, idx) =>
      idx === lastIdx && part && typeof part === 'object'
        ? { ...part, cache_control: { type: 'ephemeral' } }
        : part,
    );
  }
}

function inferAudioFormat(mimeType = '') {
  const mime = String(mimeType).toLowerCase();
  if (mime.includes('wav')) return 'wav';
  if (mime.includes('mp3') || mime.includes('mpeg')) return 'mp3';
  if (mime.includes('flac')) return 'flac';
  if (mime.includes('ogg') || mime.includes('opus')) return 'ogg';
  if (mime.includes('m4a') || mime.includes('mp4') || mime.includes('aac')) return 'mp4';
  return 'ogg';
}

function buildOpenAiContentParts(parts = []) {
  const contentParts = [];
  for (const part of parts) {
    if (typeof part?.text === 'string' && part.text) {
      contentParts.push({ type: 'text', text: part.text });
    } else if (part?.inlineData?.data) {
      const mime = String(part.inlineData.mimeType || 'application/octet-stream');
      const data = part.inlineData.data;
      if (mime.startsWith('image/')) {
        contentParts.push({
          type: 'image_url',
          image_url: { url: `data:${mime};base64,${data}` },
        });
      } else if (mime.startsWith('audio/')) {
        contentParts.push({
          type: 'input_audio',
          input_audio: { data, format: inferAudioFormat(mime) },
        });
      } else {
        const ext = mime === 'application/pdf' ? 'pdf' : 'bin';
        contentParts.push({
          type: 'file',
          file: {
            filename: `attachment.${ext}`,
            file_data: `data:${mime};base64,${data}`,
          },
        });
      }
    }
  }
  return contentParts;
}

export function toOpenAiMessages(contents = [], systemInstruction = '', { cacheControl = false } = {}) {
  const messages = [];
  if (systemInstruction) {
    messages.push({
      role: 'system',
      content: cacheControl
        ? [{ type: 'text', text: systemInstruction, cache_control: { type: 'ephemeral' } }]
        : systemInstruction,
    });
  }

  let fallbackCallCounter = 0;
  const lastModelCallIds = [];
  const lastModelDeduplicatedIds = new Set();

  for (const entry of contents) {
    if (!entry || !Array.isArray(entry.parts)) continue;

    if (entry.role === 'model' || entry.role === 'assistant') {
      let visibleText = '';
      const toolCalls = [];
      const seenMsgCallIds = new Set();
      lastModelCallIds.length = 0;
      lastModelDeduplicatedIds.clear();

      for (const part of entry.parts) {
        if (!part || part.thought) continue;
        if (typeof part.text === 'string' && part.text) {
          visibleText += part.text;
        } else if (part.functionCall) {
          const fc = part.functionCall;
          const origId = fc._auditCallId || fc.id || null;
          let id = origId || `call_${++fallbackCallCounter}`;
          if (seenMsgCallIds.has(id)) {
            if (origId) lastModelDeduplicatedIds.add(origId);
            while (seenMsgCallIds.has(id)) {
              id = `call_${++fallbackCallCounter}`;
            }
          }
          seenMsgCallIds.add(id);
          lastModelCallIds.push({ name: fc.name, id });
          toolCalls.push({
            id,
            type: 'function',
            function: {
              name: fc.name,
              arguments: JSON.stringify(fc.args ?? {}),
            },
          });
        }
      }

      const msg = {
        role: 'assistant',
        content: visibleText || (toolCalls.length ? null : ''),
      };
      if (toolCalls.length) msg.tool_calls = toolCalls;
      messages.push(msg);
      continue;
    }

    // User role: either tool results (functionResponse) or user content (text/multimodal).
    const toolResponses = entry.parts.filter(p => p?.functionResponse);
    if (toolResponses.length) {
      let matchIdx = 0;
      const seenRespIds = new Set();
      const modelCallIdSet = new Set(lastModelCallIds.map(m => m.id));
      for (const part of toolResponses) {
        const fr = part.functionResponse;
        const matched = lastModelCallIds[matchIdx++];
        let toolCallId = null;
        if (fr._auditCallId && !seenRespIds.has(fr._auditCallId)) {
          toolCallId = fr._auditCallId;
        } else if (fr.id && !seenRespIds.has(fr.id) && !lastModelDeduplicatedIds.has(fr.id) && modelCallIdSet.has(fr.id)) {
          toolCallId = fr.id;
        } else if (matched?.id && !seenRespIds.has(matched.id)) {
          toolCallId = matched.id;
        } else {
          toolCallId = fr.id || `call_${++fallbackCallCounter}`;
        }
        while (seenRespIds.has(toolCallId)) {
          toolCallId = `call_${++fallbackCallCounter}`;
        }
        seenRespIds.add(toolCallId);
        messages.push({
          role: 'tool',
          tool_call_id: toolCallId,
          ...(fr.name ? { name: fr.name } : {}),
          content: JSON.stringify(fr.response ?? {}),
        });
      }
      // Preserve any trailing user text (e.g. mid-turn steering) and/or inline media (e.g. multimodal read_file)
      // attached alongside tool responses by emitting a follow-up user message after the tool results.
      const trailingParts = entry.parts.filter(p => !p?.functionResponse);
      const trailingHasInline = trailingParts.some(p => p?.inlineData?.data);
      if (trailingHasInline) {
        const contentParts = buildOpenAiContentParts(trailingParts);
        if (contentParts.length) {
          messages.push({ role: 'user', content: contentParts });
        }
      } else {
        const extraText = trailingParts
          .filter(p => typeof p?.text === 'string' && p.text)
          .map(p => p.text)
          .join('\n');
        if (extraText) {
          messages.push({ role: 'user', content: extraText });
        }
      }
      continue;
    }

    const hasInline = entry.parts.some(p => p?.inlineData);
    if (!hasInline) {
      const text = entry.parts
        .filter(p => typeof p?.text === 'string' && p.text)
        .map(p => p.text)
        .join('\n');
      messages.push({ role: 'user', content: text });
      continue;
    }

    const contentParts = buildOpenAiContentParts(entry.parts);
    messages.push({ role: 'user', content: contentParts });
  }

  if (cacheControl && messages.length > 1) {
    // Place up to 2 ephemeral breakpoints on recent user messages (keeping role:'tool' content as a strict string).
    let marked = 0;
    for (let i = messages.length - 1; i >= 1 && marked < 2; i--) {
      const m = messages[i];
      if (m.role === 'user') {
        applyCacheControlToMessage(m);
        marked++;
      }
    }
  }

  return messages;
}

export function normalizeOpenAiUsage(rawUsage) {
  if (!rawUsage || typeof rawUsage !== 'object') return null;
  const prompt = Number.isSafeInteger(rawUsage.prompt_tokens) && rawUsage.prompt_tokens >= 0
    ? rawUsage.prompt_tokens
    : null;
  const completion = Number.isSafeInteger(rawUsage.completion_tokens) && rawUsage.completion_tokens >= 0
    ? rawUsage.completion_tokens
    : null;
  const total = Number.isSafeInteger(rawUsage.total_tokens) && rawUsage.total_tokens >= 0
    ? rawUsage.total_tokens
    : null;
  const cached = Number.isSafeInteger(rawUsage.prompt_tokens_details?.cached_tokens) && rawUsage.prompt_tokens_details.cached_tokens >= 0
    ? rawUsage.prompt_tokens_details.cached_tokens
    : 0;
  const reasoning = Number.isSafeInteger(rawUsage.completion_tokens_details?.reasoning_tokens) && rawUsage.completion_tokens_details.reasoning_tokens >= 0
    ? rawUsage.completion_tokens_details.reasoning_tokens
    : 0;

  // In OpenAI/OpenRouter/vLLM, completion_tokens includes reasoning_tokens.
  // Split into visible output + thoughts so downstream usageTracker & reportedTokens don't double-count.
  const visibleCompletion = completion !== null
    ? Math.max(0, completion - reasoning)
    : null;

  const out = {};
  if (prompt !== null) out.promptTokenCount = prompt;
  if (visibleCompletion !== null) out.candidatesTokenCount = visibleCompletion;
  if (reasoning > 0) out.thoughtsTokenCount = reasoning;
  if (cached > 0) out.cachedContentTokenCount = cached;
  if (total !== null) out.totalTokenCount = total;
  if (typeof rawUsage.cost === 'number' && Number.isFinite(rawUsage.cost) && rawUsage.cost >= 0) {
    out.costUsd = rawUsage.cost;
  }
  return Object.keys(out).length ? out : null;
}

function extractReasoningText(delta) {
  if (!delta || typeof delta !== 'object') return '';
  // OpenRouter frequently returns both `reasoning` and `reasoning_details` with identical text;
  // prefer the direct string fields and only fall back to `reasoning_details` when neither is present.
  let text = '';
  if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) text += delta.reasoning_content;
  if (typeof delta.reasoning === 'string' && delta.reasoning && delta.reasoning !== delta.reasoning_content) {
    text += delta.reasoning;
  }
  if (!text && Array.isArray(delta.reasoning_details)) {
    for (const item of delta.reasoning_details) {
      if (typeof item?.text === 'string' && item.text) text += item.text;
      else if (typeof item?.summary === 'string' && item.summary) text += item.summary;
    }
  }
  return text;
}

function collectReasoningDetails(target, rawDetails) {
  if (!Array.isArray(rawDetails)) return;
  for (const item of rawDetails) {
    if (!item || typeof item !== 'object') continue;
    const type = typeof item.type === 'string' ? item.type : 'reasoning';
    const last = target.at(-1);
    const sameBucket = last && last.type === type && (item.id == null || last.id === item.id) && (item.index == null || last.index === item.index);
    if (sameBucket) {
      if (typeof item.text === 'string' && item.text) last.text = (last.text || '') + item.text;
      if (typeof item.summary === 'string' && item.summary) last.summary = (last.summary || '') + item.summary;
    } else {
      target.push({
        type,
        ...(item.id != null ? { id: item.id } : {}),
        ...(item.index != null ? { index: item.index } : {}),
        ...(item.format != null ? { format: item.format } : {}),
        ...(typeof item.text === 'string' ? { text: item.text } : {}),
        ...(typeof item.summary === 'string' ? { summary: item.summary } : {}),
        ...(typeof item.data === 'string' ? { encryptedBytes: Buffer.byteLength(item.data, 'utf8') } : {}),
      });
    }
  }
}

function createStreamIdleTimeoutError(idleTimeoutMs) {
  const secs = Math.max(1, Math.round(idleTimeoutMs / 1000));
  const err = new Error(`Stream stalled (no data received for ${secs}s).`);
  err.name = 'TimeoutError';
  err.code = 'UND_ERR_BODY_TIMEOUT';
  err.timeoutKind = 'stream_idle';
  return err;
}

function createStreamProgressTimeoutError(progressTimeoutMs) {
  const secs = Math.max(1, Math.round(progressTimeoutMs / 1000));
  const err = new Error(`Stream stalled (no model progress for ${secs}s).`);
  err.name = 'TimeoutError';
  err.code = 'UND_ERR_BODY_TIMEOUT';
  err.timeoutKind = 'stream_progress';
  return err;
}

function attachProviderErrorFields(err, { httpStatus = null, errorObj = null } = {}) {
  if (Number.isInteger(httpStatus) && httpStatus >= 400 && httpStatus <= 599) {
    err.status = httpStatus;
  }
  if (errorObj && typeof errorObj === 'object') {
    if (errorObj.code !== undefined && errorObj.code !== null) {
      err.providerCode = errorObj.code;
      const numCode = Number(errorObj.code);
      if (!err.status && Number.isInteger(numCode) && numCode >= 400 && numCode <= 599) {
        err.status = numCode;
      }
    }
    if (typeof errorObj.status === 'string' && errorObj.status) {
      err.providerStatus = errorObj.status;
    }
    if (typeof errorObj.type === 'string' && errorObj.type) {
      err.providerType = errorObj.type;
    }
  }
  return err;
}

async function* readDecodedChunks(body, { idleTimeoutMs = 0, signal = null, onTimeout = null } = {}) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const useIdleTimeout = Number.isFinite(idleTimeoutMs) && idleTimeoutMs > 0;
  let streamDone = false;

  const readNext = () => {
    if (!useIdleTimeout && !signal) return reader.read();
    if (signal?.aborted) {
      const reason = signal.reason instanceof Error
        ? signal.reason
        : Object.assign(new Error('Aborted'), { name: 'AbortError' });
      reader.cancel(reason).catch(() => {});
      return Promise.reject(reason);
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      const cleanup = () => {
        if (timer) { clearTimeout(timer); timer = null; }
        signal?.removeEventListener?.('abort', onAbort);
      };
      const finishResolve = val => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(val);
      };
      const finishReject = err => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };
      const onAbort = () => {
        const reason = signal.reason instanceof Error
          ? signal.reason
          : Object.assign(new Error('Aborted'), { name: 'AbortError' });
        reader.cancel(reason).catch(() => {});
        finishReject(reason);
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      if (useIdleTimeout) {
        timer = setTimeout(() => {
          const timeoutErr = createStreamIdleTimeoutError(idleTimeoutMs);
          try { onTimeout?.(timeoutErr); } catch {}
          reader.cancel(timeoutErr).catch(() => {});
          finishReject(timeoutErr);
        }, idleTimeoutMs);
      }
      reader.read().then(finishResolve, finishReject);
    });
  };

  try {
    while (true) {
      const { value, done } = await readNext();
      if (done) {
        streamDone = true;
        break;
      }
      const text = typeof value === 'string' ? value : decoder.decode(value, { stream: true });
      if (text) yield text;
    }
    const tail = decoder.decode();
    if (tail) yield tail;
  } finally {
    if (!streamDone) reader.cancel().catch(() => {});
    try { reader.releaseLock(); } catch {}
  }
}

async function readBodyTextWithTimeout(response, { idleTimeoutMs = 0, progressTimeoutMs = undefined, signal = null, onTimeout = null } = {}) {
  const totalDeadlineMs = progressTimeoutMs !== undefined
    ? progressTimeoutMs
    : (Number.isFinite(idleTimeoutMs) && idleTimeoutMs > 0 ? Math.max(idleTimeoutMs * 2, 60_000) : 0);
  const useTotalDeadline = Number.isFinite(totalDeadlineMs) && totalDeadlineMs > 0;
  const totalController = useTotalDeadline ? new AbortController() : null;
  let totalTimer = null;
  if (useTotalDeadline) {
    totalTimer = setTimeout(() => {
      const timeoutErr = createStreamProgressTimeoutError(totalDeadlineMs);
      try { onTimeout?.(timeoutErr); } catch {}
      totalController.abort(timeoutErr);
    }, totalDeadlineMs);
  }
  const combinedSignal = totalController
    ? (signal ? AbortSignal.any([signal, totalController.signal]) : totalController.signal)
    : signal;

  try {
    if (!response?.body) {
      const useIdleTimeout = Number.isFinite(idleTimeoutMs) && idleTimeoutMs > 0;
      if (!useIdleTimeout && !combinedSignal) return await response.text();
      return await new Promise((resolve, reject) => {
        let settled = false;
        let timer = null;
        const cleanup = () => {
          if (timer) { clearTimeout(timer); timer = null; }
          combinedSignal?.removeEventListener?.('abort', onAbort);
        };
        const onAbort = () => {
          if (settled) return;
          settled = true;
          cleanup();
          const reason = combinedSignal.reason instanceof Error
            ? combinedSignal.reason
            : Object.assign(new Error('Aborted'), { name: 'AbortError' });
          reject(reason);
        };
        if (combinedSignal) {
          if (combinedSignal.aborted) { onAbort(); return; }
          combinedSignal.addEventListener('abort', onAbort, { once: true });
        }
        if (useIdleTimeout) {
          timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            cleanup();
            const timeoutErr = createStreamIdleTimeoutError(idleTimeoutMs);
            try { onTimeout?.(timeoutErr); } catch {}
            reject(timeoutErr);
          }, idleTimeoutMs);
        }
        Promise.resolve(response.text()).then(
          val => { if (!settled) { settled = true; cleanup(); resolve(val); } },
          err => { if (!settled) { settled = true; cleanup(); reject(err); } },
        );
      });
    }
    let text = '';
    for await (const chunk of readDecodedChunks(response.body, { idleTimeoutMs, signal: combinedSignal, onTimeout })) {
      text += chunk;
    }
    return text;
  } finally {
    if (totalTimer) {
      clearTimeout(totalTimer);
      totalTimer = null;
    }
  }
}

async function* sseEvents(body, meta = null, options = {}) {
  let buffer = '';
  for await (const chunk of readDecodedChunks(body, options)) {
    buffer += chunk;
    let boundary;
    while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
      const frame = buffer.slice(0, boundary.index);
      buffer = buffer.slice(boundary.index + boundary[0].length);
      const dataLines = frame
        .split(/\r?\n/)
        .filter(line => line === 'data' || line.startsWith('data:'))
        .map(line => line.slice(5).replace(/^ /, ''));
      if (!dataLines.length) continue;
      const data = dataLines.join('\n').trim();
      if (!data) continue;
      if (data === '[DONE]') {
        if (meta) meta.sawDone = true;
        return;
      }
      yield JSON.parse(data);
    }
  }
  const trailing = buffer.trim();
  if (trailing) {
    const dataLines = trailing
      .split(/\r?\n/)
      .filter(line => line === 'data' || line.startsWith('data:'))
      .map(line => line.slice(5).replace(/^ /, ''));
    const data = dataLines.join('\n').trim();
    if (data === '[DONE]') {
      if (meta) meta.sawDone = true;
    } else if (data) {
      yield JSON.parse(data);
    }
  }
}

function sliceUtf8Bytes(str, maxBytes) {
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return { text: str, truncated: false };
  let bytes = 0;
  let i = 0;
  while (i < str.length) {
    const cp = str.codePointAt(i);
    const charLen = cp > 0xffff ? 2 : 1;
    const cpBytes = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    if (bytes + cpBytes > maxBytes) break;
    bytes += cpBytes;
    i += charLen;
  }
  return { text: str.slice(0, i), truncated: true };
}

function parseToolArguments(rawArgs, toolName) {
  const trimmed = String(rawArgs ?? '').trim();
  if (!trimmed) return { ok: true, args: {} };
  try {
    const parsed = JSON.parse(trimmed);
    const args = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : { value: parsed };
    return { ok: true, args };
  } catch (error) {
    const sliced = sliceUtf8Bytes(trimmed, 65536);
    return {
      ok: false,
      args: {},
      error: `Model returned invalid JSON arguments for tool "${toolName}": ${error.message}`,
      raw: sliced.text,
      ...(sliced.truncated ? { rawTruncated: true } : {}),
    };
  }
}

export async function readOpenAiStream(response, onText, onUsage, options = {}) {
  if (!response.ok) {
    let raw = '';
    try {
      raw = await readBodyTextWithTimeout(response, options);
    } catch (readErr) {
      if (readErr && typeof readErr === 'object' && !readErr.status) {
        readErr.status = response.status;
      }
      throw readErr;
    }
    let data = null;
    try { data = raw ? JSON.parse(raw) : null; } catch {}
    const msg = data?.error?.message || data?.message || response.statusText || 'Request failed';
    const err = Error(`Backend HTTP ${response.status}: ${msg}`);
    throw attachProviderErrorFields(err, { httpStatus: response.status, errorObj: data?.error });
  }

  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  if (contentType.includes('application/json')) {
    const raw = await readBodyTextWithTimeout(response, options);
    const data = JSON.parse(raw);
    if (data?.error) {
      const err = Error(data.error.message || 'Backend returned an error.');
      throw attachProviderErrorFields(err, { errorObj: data.error });
    }
    options.onProgress?.();
    if (data?.usage) {
      const normalized = normalizeOpenAiUsage(data.usage);
      if (normalized) onUsage?.(normalized);
    }
    const msg = data?.choices?.[0]?.message;
    if (!msg) throw Error('Backend returned no choices.');
    const parts = [];
    const thought = extractReasoningText(msg);
    if (thought) parts.push({ thought: true, text: thought });
    const reasoningDetails = [];
    collectReasoningDetails(reasoningDetails, msg.reasoning_details);
    if (typeof msg.content === 'string' && msg.content) {
      onText?.(msg.content);
      parts.push({ text: msg.content });
    }
    for (const tc of msg.tool_calls || []) {
      const name = typeof tc?.function?.name === 'string' ? tc.function.name.trim() : '';
      if (!name) {
        const sliced = sliceUtf8Bytes(String(tc?.function?.arguments ?? ''), 65536);
        parts.push({
          functionCall: {
            ...(tc?.id ? { id: tc.id } : {}),
            name: '',
            args: {},
            invalidArgsError: 'Model returned a tool call without a function name.',
            ...(sliced.text ? { rawArgs: sliced.text } : {}),
            ...(sliced.truncated ? { rawTruncated: true } : {}),
          },
        });
        continue;
      }
      const parsedArgs = parseToolArguments(tc.function.arguments, name);
      parts.push({
        functionCall: {
          ...(tc.id ? { id: tc.id } : {}),
          name,
          args: parsedArgs.args,
          ...(!parsedArgs.ok ? {
            invalidArgsError: parsedArgs.error,
            rawArgs: parsedArgs.raw,
            ...(parsedArgs.rawTruncated ? { rawTruncated: true } : {}),
          } : {}),
        },
      });
    }
    if (!parts.length) throw Error('Backend returned an empty response.');
    const out = { role: 'model', parts };
    if (reasoningDetails.length) out.reasoningDetails = reasoningDetails;
    if (data?.choices?.[0]?.finish_reason) out.finishReason = data.choices[0].finish_reason;
    if (data?.choices?.[0]?.finish_reason === 'length') {
      out.truncated = true;
    }
    return out;
  }

  if (!response.body) throw Error('Backend returned an empty stream.');

  const streamedParts = [];
  const appendStreamPart = (isThought, chunk) => {
    if (!chunk) return;
    const last = streamedParts.at(-1);
    if (last && Boolean(last.thought) === Boolean(isThought) && typeof last.text === 'string') {
      last.text += chunk;
    } else {
      streamedParts.push(isThought ? { thought: true, text: chunk } : { text: chunk });
    }
  };
  let finishReason = null;
  const sseMeta = { sawDone: false };
  const toolCallsByIndex = new Map();
  const toolCallIndexById = new Map();
  const reasoningDetails = [];
  let nextAutoIndex = 0;

  const buildParts = () => {
    const parts = streamedParts.map(p => ({ ...p }));
    const sortedIndices = [...toolCallsByIndex.keys()].sort((a, b) => a - b);
    for (const idx of sortedIndices) {
      const entry = toolCallsByIndex.get(idx);
      const name = String(entry.name || '').trim();
      if (!name) {
        if (!entry.id && !entry.arguments) continue;
        const sliced = sliceUtf8Bytes(String(entry.arguments ?? ''), 65536);
        parts.push({
          functionCall: {
            ...(entry.id ? { id: entry.id } : {}),
            name: '',
            args: {},
            invalidArgsError: 'Model returned a tool call without a function name.',
            ...(sliced.text ? { rawArgs: sliced.text } : {}),
            ...(sliced.truncated ? { rawTruncated: true } : {}),
          },
        });
        continue;
      }
      const parsedArgs = parseToolArguments(entry.arguments, name);
      parts.push({
        functionCall: {
          ...(entry.id ? { id: entry.id } : {}),
          name,
          args: parsedArgs.args,
          ...(!parsedArgs.ok ? {
            invalidArgsError: parsedArgs.error,
            rawArgs: parsedArgs.raw,
            ...(parsedArgs.rawTruncated ? { rawTruncated: true } : {}),
          } : {}),
        },
      });
    }
    return parts;
  };

  const attachPartial = error => {
    const partialParts = buildParts();
    if (partialParts.length) {
      error.partialContent = {
        role: 'model',
        parts: partialParts,
        ...(reasoningDetails.length ? { reasoningDetails } : {}),
      };
    }
    if (finishReason) error.finishReason = finishReason;
    return error;
  };

  const idleTimeoutMs = options.idleTimeoutMs ?? 0;
  const progressTimeoutMs = options.progressTimeoutMs !== undefined
    ? options.progressTimeoutMs
    : (Number.isFinite(idleTimeoutMs) && idleTimeoutMs > 0 ? Math.max(idleTimeoutMs * 2, 300_000) : 0);
  const useProgressTimeout = Number.isFinite(progressTimeoutMs) && progressTimeoutMs > 0;
  const progressController = useProgressTimeout ? new AbortController() : null;
  let progressTimer = null;
  const armProgressTimer = () => {
    if (!useProgressTimeout) return;
    if (progressTimer) clearTimeout(progressTimer);
    progressTimer = setTimeout(() => {
      const timeoutErr = createStreamProgressTimeoutError(progressTimeoutMs);
      try { options.onTimeout?.(timeoutErr); } catch {}
      progressController.abort(timeoutErr);
    }, progressTimeoutMs);
  };
  const combinedSignal = progressController
    ? (options.signal ? AbortSignal.any([options.signal, progressController.signal]) : progressController.signal)
    : (options.signal ?? null);
  const streamOptions = { ...options, signal: combinedSignal };
  let sawProgress = false;
  const noteProgress = () => {
    armProgressTimer();
    if (!sawProgress) {
      sawProgress = true;
      options.onProgress?.();
    }
  };
  armProgressTimer();

  try {
    for await (const event of sseEvents(response.body, sseMeta, streamOptions)) {
      if (event?.error) {
        const err = Error(event.error.message || 'Backend stream failed.');
        throw attachPartial(attachProviderErrorFields(err, { errorObj: event.error }));
      }
      if (event?.usage) {
        const normalized = normalizeOpenAiUsage(event.usage);
        if (normalized) {
          onUsage?.(normalized);
        }
      }
      const choice = event?.choices?.[0];
      if (!choice) continue;

      const delta = choice.delta;
      if (delta) {
        const thoughtChunk = extractReasoningText(delta);
        if (thoughtChunk) {
          noteProgress();
          appendStreamPart(true, thoughtChunk);
        }
        if (Array.isArray(delta.reasoning_details) && delta.reasoning_details.length) {
          noteProgress();
          collectReasoningDetails(reasoningDetails, delta.reasoning_details);
        }

        if (typeof delta.content === 'string' && delta.content) {
          noteProgress();
          appendStreamPart(false, delta.content);
          onText?.(delta.content);
        }

        if (Array.isArray(delta.tool_calls)) {
          const hasMeaningfulToolDelta = delta.tool_calls.some(tc => tc && (
            (typeof tc.id === 'string' && tc.id.length > 0) ||
            (typeof tc.function?.name === 'string' && tc.function.name.length > 0) ||
            (typeof tc.function?.arguments === 'string' && tc.function.arguments.length > 0)
          ));
          if (hasMeaningfulToolDelta) noteProgress();
          for (const tc of delta.tool_calls) {
            let idx;
            if (Number.isInteger(tc.index)) {
              idx = tc.index;
              if (idx >= nextAutoIndex) nextAutoIndex = idx + 1;
            } else if (typeof tc.id === 'string' && tc.id && toolCallIndexById.has(tc.id)) {
              idx = toolCallIndexById.get(tc.id);
            } else if (typeof tc.id === 'string' && tc.id) {
              idx = nextAutoIndex++;
            } else if (toolCallsByIndex.size === 0) {
              idx = nextAutoIndex++;
            } else {
              const lastIdx = [...toolCallsByIndex.keys()].at(-1);
              const lastEntry = toolCallsByIndex.get(lastIdx);
              if (typeof tc.function?.name === 'string' && tc.function.name && lastEntry?.name && lastEntry.arguments) {
                idx = nextAutoIndex++;
              } else {
                idx = lastIdx;
              }
            }
            let entry = toolCallsByIndex.get(idx);
            if (!entry) {
              entry = { id: '', name: '', arguments: '' };
              toolCallsByIndex.set(idx, entry);
            }
            if (typeof tc.id === 'string' && tc.id) {
              entry.id = tc.id;
              toolCallIndexById.set(tc.id, idx);
            }
            if (typeof tc.function?.name === 'string' && tc.function.name) {
              // Avoid duplicating repeated full tool names on continuation chunks carrying the same id/index.
              if (entry.name !== tc.function.name) {
                entry.name += tc.function.name;
              }
            }
            if (typeof tc.function?.arguments === 'string' && tc.function.arguments) entry.arguments += tc.function.arguments;
          }
        }
      }

      if (choice.finish_reason) {
        noteProgress();
        finishReason = choice.finish_reason;
      }
    }
  } catch (error) {
    throw attachPartial(error);
  } finally {
    if (progressTimer) {
      clearTimeout(progressTimer);
      progressTimer = null;
    }
  }

  if (finishReason === 'content_filter') {
    throw attachPartial(Error('Backend blocked the response due to content filter.'));
  }
  if (!finishReason && !sseMeta.sawDone) {
    throw attachPartial(Error('Backend stream ended before the response was complete.'));
  }

  const parts = buildParts();

  if (!parts.length) {
    throw Error('Backend returned no content.');
  }
  const out = { role: 'model', parts };
  if (reasoningDetails.length) out.reasoningDetails = reasoningDetails;
  if (finishReason) out.finishReason = finishReason;
  if (finishReason === 'length') {
    out.truncated = true;
  }
  return out;
}

export async function discoverOpenAiModel(baseUrl, { key = '', fetchImpl = fetch, signal } = {}) {
  const endpoint = normalizeBaseUrl(baseUrl) + '/models';
  const reqSignal = signal
    ? AbortSignal.any([AbortSignal.timeout(10000), signal])
    : AbortSignal.timeout(10000);
  const headers = key ? { authorization: `Bearer ${key}` } : {};
  const response = await fetchImpl(endpoint, { method: 'GET', headers, signal: reqSignal });
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    throw Error(`Could not query models from ${endpoint} (HTTP ${response.status}): ${data?.error?.message || response.statusText}`);
  }
  const first = Array.isArray(data?.data) ? data.data[0] : null;
  if (!first?.id) {
    throw Error(`No models returned by ${endpoint}. Pass --model <name> explicitly.`);
  }
  const maxModelLen = Number.isSafeInteger(first.max_model_len) && first.max_model_len > 0
    ? first.max_model_len
    : Number.isSafeInteger(first.context_length) && first.context_length > 0
      ? first.context_length
      : null;
  return { id: first.id, maxModelLen };
}
