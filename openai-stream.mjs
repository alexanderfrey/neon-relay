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

  for (const entry of contents) {
    if (!entry || !Array.isArray(entry.parts)) continue;

    if (entry.role === 'model' || entry.role === 'assistant') {
      let visibleText = '';
      const toolCalls = [];
      lastModelCallIds.length = 0;

      for (const part of entry.parts) {
        if (!part || part.thought) continue;
        if (typeof part.text === 'string' && part.text) {
          visibleText += part.text;
        } else if (part.functionCall) {
          const fc = part.functionCall;
          const id = fc.id || `call_${++fallbackCallCounter}`;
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
      for (const part of toolResponses) {
        const fr = part.functionResponse;
        const matched = lastModelCallIds[matchIdx++];
        const toolCallId = fr.id || matched?.id || `call_${++fallbackCallCounter}`;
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
    }
  }
  return text;
}

async function* sseEvents(body, meta = null) {
  let buffer = '';
  for await (const chunk of body.pipeThrough(new TextDecoderStream())) {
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

function parseToolArguments(rawArgs, toolName) {
  const trimmed = String(rawArgs ?? '').trim();
  if (!trimmed) return { ok: true, args: {} };
  try {
    const parsed = JSON.parse(trimmed);
    const args = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : { value: parsed };
    return { ok: true, args };
  } catch (error) {
    return {
      ok: false,
      args: {},
      error: `Model returned invalid JSON arguments for tool "${toolName}": ${error.message}`,
      raw: trimmed.slice(0, 500),
    };
  }
}

export async function readOpenAiStream(response, onText, onUsage) {
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    const msg = data?.error?.message || data?.message || response.statusText || 'Request failed';
    throw Error(`Backend HTTP ${response.status}: ${msg}`);
  }

  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  if (contentType.includes('application/json')) {
    const data = await response.json();
    if (data?.error) throw Error(data.error.message || 'Backend returned an error.');
    if (data?.usage) {
      const normalized = normalizeOpenAiUsage(data.usage);
      if (normalized) onUsage?.(normalized);
    }
    const msg = data?.choices?.[0]?.message;
    if (!msg) throw Error('Backend returned no choices.');
    const parts = [];
    const thought = extractReasoningText(msg);
    if (thought) parts.push({ thought: true, text: thought });
    if (typeof msg.content === 'string' && msg.content) {
      onText?.(msg.content);
      parts.push({ text: msg.content });
    }
    for (const tc of msg.tool_calls || []) {
      const name = tc?.function?.name;
      if (!name) continue;
      const parsedArgs = parseToolArguments(tc.function.arguments, name);
      parts.push({
        functionCall: {
          ...(tc.id ? { id: tc.id } : {}),
          name,
          args: parsedArgs.args,
          ...(!parsedArgs.ok ? { invalidArgsError: parsedArgs.error, rawArgs: parsedArgs.raw } : {}),
        },
      });
    }
    if (!parts.length) throw Error('Backend returned an empty response.');
    const out = { role: 'model', parts };
    if (data?.choices?.[0]?.finish_reason === 'length') {
      out.finishReason = 'length';
      out.truncated = true;
    }
    return out;
  }

  if (!response.body) throw Error('Backend returned an empty stream.');

  let visibleText = '';
  let thoughtText = '';
  let finishReason = null;
  const sseMeta = { sawDone: false };
  const toolCallsByIndex = new Map();

  for await (const event of sseEvents(response.body, sseMeta)) {
    if (event?.error) {
      throw Error(event.error.message || 'Backend stream failed.');
    }
    if (event?.usage) {
      const normalized = normalizeOpenAiUsage(event.usage);
      if (normalized) onUsage?.(normalized);
    }
    const choice = event?.choices?.[0];
    if (!choice) continue;

    const delta = choice.delta;
    if (delta) {
      const thoughtChunk = extractReasoningText(delta);
      if (thoughtChunk) thoughtText += thoughtChunk;

      if (typeof delta.content === 'string' && delta.content) {
        visibleText += delta.content;
        onText?.(delta.content);
      }

      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const idx = Number.isInteger(tc.index)
            ? tc.index
            : ((tc.id || tc.function?.name || toolCallsByIndex.size === 0)
                ? toolCallsByIndex.size
                : toolCallsByIndex.size - 1);
          let entry = toolCallsByIndex.get(idx);
          if (!entry) {
            entry = { id: '', name: '', arguments: '' };
            toolCallsByIndex.set(idx, entry);
          }
          if (typeof tc.id === 'string' && tc.id) entry.id = tc.id;
          if (typeof tc.function?.name === 'string' && tc.function.name) entry.name += tc.function.name;
          if (typeof tc.function?.arguments === 'string' && tc.function.arguments) entry.arguments += tc.function.arguments;
        }
      }
    }

    if (choice.finish_reason) finishReason = choice.finish_reason;
  }

  if (finishReason === 'content_filter') {
    throw Error('Backend blocked the response due to content filter.');
  }
  if (!finishReason && !sseMeta.sawDone) {
    throw Error('Backend stream ended before the response was complete.');
  }

  const parts = [];
  if (thoughtText) parts.push({ thought: true, text: thoughtText });
  if (visibleText) parts.push({ text: visibleText });

  const sortedIndices = [...toolCallsByIndex.keys()].sort((a, b) => a - b);
  for (const idx of sortedIndices) {
    const entry = toolCallsByIndex.get(idx);
    if (!entry.name) continue;
    const parsedArgs = parseToolArguments(entry.arguments, entry.name);
    parts.push({
      functionCall: {
        ...(entry.id ? { id: entry.id } : {}),
        name: entry.name,
        args: parsedArgs.args,
        ...(!parsedArgs.ok ? { invalidArgsError: parsedArgs.error, rawArgs: parsedArgs.raw } : {}),
      },
    });
  }

  if (!parts.length) {
    throw Error('Backend returned no content.');
  }
  const out = { role: 'model', parts };
  if (finishReason === 'length') {
    out.finishReason = 'length';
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
