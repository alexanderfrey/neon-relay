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

export async function readResponseTextWithTimeout(response, { idleTimeoutMs = 0, progressTimeoutMs = undefined, signal = null, onTimeout = null } = {}) {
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

// Transport chunks can split both UTF-8 characters and SSE events.
async function* events(body, options = {}) {
  let buffer = '';
  for await (const chunk of readDecodedChunks(body, options)) {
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

export async function readGeminiStream(response, onText, onUsage, options = {}) {
  if (!response.ok) {
    let raw = '';
    try {
      raw = await readResponseTextWithTimeout(response, options);
    } catch (readErr) {
      if (readErr && typeof readErr === 'object' && !readErr.status) {
        readErr.status = response.status;
      }
      throw readErr;
    }
    let data = null;
    try { data = raw ? JSON.parse(raw) : null; } catch {}
    const err = Error('Gemini HTTP ' + response.status + ': ' + (data?.error?.message || response.statusText));
    throw attachProviderErrorFields(err, { httpStatus: response.status, errorObj: data?.error });
  }
  if (!response.body) throw Error('Gemini returned an empty stream.');
  const content = { role: 'model', parts: [] };
  let finishReason;
  const attachPartial = error => {
    if (content.parts.length) error.partialContent = content;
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
    for await (const event of events(response.body, streamOptions)) {
      if (event.error) {
        const err = Error(event.error.message || 'Gemini stream failed.');
        throw attachPartial(attachProviderErrorFields(err, { errorObj: event.error }));
      }
      if (event.promptFeedback?.blockReason) {
        throw attachPartial(Error('Gemini blocked the prompt: ' + event.promptFeedback.blockReason));
      }
      const candidate = event.candidates?.[0];
      const parts = candidate?.content?.parts || [];
      const hasMeaningfulPart = parts.some(p => p && (
        (typeof p.text === 'string' && p.text.length > 0) ||
        Boolean(p.functionCall && typeof p.functionCall.name === 'string' && p.functionCall.name.length > 0) ||
        Boolean(p.inlineData?.data)
      ));
      if (hasMeaningfulPart || candidate?.finishReason) {
        noteProgress();
      }
      if (event.usageMetadata) onUsage?.(event.usageMetadata);
      for (const part of parts) {
        content.parts.push(part); // Replay signatures, thoughts and calls in their original order.
        if (part.text && !part.thought) onText(part.text);
      }
      if (candidate?.finishReason) finishReason = candidate.finishReason;
    }
  } catch (error) {
    throw attachPartial(error);
  } finally {
    if (progressTimer) {
      clearTimeout(progressTimer);
      progressTimer = null;
    }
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
