export function createTurnQueue({
  run,
  isCancelled = (_error, signal) => Boolean(signal?.aborted),
  createCancelError = () => Object.assign(new Error('Cancelled.'), { name: 'AbortError' }),
  shouldRun = null,
  onStateChange,
  onQueued,
  onStart,
  onComplete,
  onError,
  onCancel,
  onDrop,
}) {
  let nextId = 1;
  let active = null;
  const pending = [];
  let runningPromise = null;

  function snapshot() {
    return {
      busy: Boolean(active),
      active: active
        ? {
            id: active.id,
            label: active.label,
            startedAt: active.startedAt,
            ...(active.inputSource ? { inputSource: active.inputSource } : {}),
            ...(active.chatId !== undefined ? { chatId: active.chatId } : {}),
          }
        : null,
      pending: pending.map(item => ({
        id: item.id,
        label: item.label,
        ...(item.inputSource ? { inputSource: item.inputSource } : {}),
        ...(item.chatId !== undefined ? { chatId: item.chatId } : {}),
      })),
      pendingCount: pending.length,
    };
  }

  async function drain() {
    while (pending.length) {
      const item = pending.shift();
      if (typeof shouldRun === 'function') {
        let allowed = true;
        try { allowed = shouldRun(item) !== false; } catch { allowed = false; }
        if (!allowed) {
          onStateChange?.(snapshot());
          continue;
        }
      }
      const controller = new AbortController();
      active = { ...item, controller, startedAt: Date.now() };
      try {
        onStart?.(item, item.wasQueued);
        onStateChange?.(snapshot());
        const result = await run(item, controller.signal);
        if (controller.signal.aborted) {
          try {
            await onCancel?.(createCancelError(), item);
          } catch {}
        } else {
          await onComplete?.(result, item);
        }
      } catch (error) {
        if (isCancelled(error, controller.signal)) {
          try {
            await onCancel?.(error, item);
          } catch {}
        } else {
          try {
            await onError?.(error, item);
          } catch {}
        }
      } finally {
        active = null;
        onStateChange?.(snapshot());
      }
    }
  }

  function enqueue({ label = '', parts, ...meta }) {
    const wasQueued = Boolean(active || runningPromise);
    const item = { id: nextId++, label, parts, ...meta, wasQueued };
    pending.push(item);
    if (wasQueued) {
      const position = pending.length;
      onQueued?.(item, position);
      onStateChange?.(snapshot());
      return { queued: true, item, position };
    }
    const p = drain().finally(() => {
      if (runningPromise === p) runningPromise = null;
    });
    runningPromise = p;
    return { queued: false, item, position: 0 };
  }

  function cancelActive({ clearQueue = true } = {}) {
    const dropped = clearQueue ? pending.splice(0) : [];
    const clearedQueued = dropped.length;
    let cancelledActive = false;
    if (active && !active.controller.signal.aborted) {
      cancelledActive = true;
      active.controller.abort(createCancelError());
    }
    if (dropped.length) {
      try { onDrop?.(dropped, 'cancel'); } catch {}
    }
    if (cancelledActive || clearedQueued) onStateChange?.(snapshot());
    return { cancelledActive, clearedQueued };
  }

  function clearPending() {
    const dropped = pending.splice(0);
    const cleared = dropped.length;
    if (dropped.length) {
      try { onDrop?.(dropped, 'clear'); } catch {}
    }
    if (cleared) onStateChange?.(snapshot());
    return cleared;
  }

  function removePending(predicate) {
    if (typeof predicate !== 'function' || !pending.length) return [];
    const removed = [];
    for (let i = pending.length - 1; i >= 0; i--) {
      if (predicate(pending[i])) {
        removed.unshift(pending.splice(i, 1)[0]);
      }
    }
    if (removed.length) onStateChange?.(snapshot());
    return removed;
  }

  function waitForIdle() {
    return runningPromise ?? Promise.resolve();
  }

  return { enqueue, cancelActive, clearPending, removePending, snapshot, waitForIdle };
}
