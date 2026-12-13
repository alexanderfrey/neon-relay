// Transport chunks can split both UTF-8 characters and SSE events.
async function* events(body) {
  let buffer = '';
  for await (const chunk of body.pipeThrough(new TextDecoderStream())) {
    buffer += chunk;
    let boundary;
    while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
      const frame = buffer.slice(0, boundary.index);
      buffer = buffer.slice(boundary.index + boundary[0].length);
      const data = frame.split(/\r?\n/)
        .filter(line => line === 'data' || line.startsWith('data:'))
        .map(line => line.slice(5).replace(/^ /, '')).join('\n');
      if (data) yield JSON.parse(data);
    }
  }
  if (buffer.trim()) throw Error('Gemini stream ended during an event.');
}

export async function readGeminiStream(response, onText, onUsage) {
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw Error('Gemini HTTP ' + response.status + ': ' + (data?.error?.message || response.statusText));
  }
  if (!response.body) throw Error('Gemini returned an empty stream.');
  const content = { role: 'model', parts: [] };
  let finishReason;
  const attachPartial = error => {
    if (content.parts.length) error.partialContent = content;
    if (finishReason) error.finishReason = finishReason;
    return error;
  };
  try {
    for await (const event of events(response.body)) {
      if (event.error) throw attachPartial(Error(event.error.message || 'Gemini stream failed.'));
      if (event.promptFeedback?.blockReason) throw attachPartial(Error('Gemini blocked the prompt: ' + event.promptFeedback.blockReason));
      if (event.usageMetadata) onUsage?.(event.usageMetadata);
      const candidate = event.candidates?.[0];
      for (const part of candidate?.content?.parts || []) {
        content.parts.push(part); // Replay signatures, thoughts and calls in their original order.
        if (part.text && !part.thought) onText(part.text);
      }
      if (candidate?.finishReason) finishReason = candidate.finishReason;
    }
  } catch (error) {
    throw attachPartial(error);
  }
  if (!finishReason) throw attachPartial(Error('Gemini stream ended before the response was complete.'));
  if (finishReason === 'MAX_TOKENS') {
    const hasToolCalls = content.parts.some(p => p?.functionCall);
    const hasVisibleText = content.parts.some(p => !p?.thought && typeof p?.text === 'string' && p.text);
    if (hasToolCalls || !hasVisibleText) {
      throw attachPartial(Error('Gemini stopped with ' + finishReason));
    }
    content.finishReason = 'MAX_TOKENS';
    content.truncated = true;
    return content;
  }
  if (finishReason !== 'STOP') throw attachPartial(Error('Gemini stopped with ' + finishReason));
  if (!content.parts.length) throw Error('Gemini returned no content.');
  Object.defineProperty(content, 'finishReason', { value: finishReason, enumerable: false, configurable: true });
  return content;
}

// Emit immediately except for a suffix that might start a key split across events.
export function streamedReply(key, write) {
  let pending = '';
  let needsNewline = false;
  function emit(text) {
    if (!text) return;
    write(text);
    needsNewline = !text.endsWith('\n');
  }
  return {
    append(text) {
      if (!key) { emit(text); return; }
      const safe = (pending + text).replaceAll(key, '[redacted]');
      let held = Math.min(key.length - 1, safe.length);
      while (held && !safe.endsWith(key.slice(0, held))) held--;
      const split = safe.length - held;
      emit(safe.slice(0, split));
      pending = safe.slice(split);
    },
    finish() {
      emit(pending);
      pending = '';
      if (needsNewline) write('\n');
    },
  };
}
