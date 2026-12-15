import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createTurnQueue } from './queue.mjs';

test('enqueue returns immediately while running turns sequentially in FIFO order', async () => {
  const started = [];
  const finished = [];
  const queuedEvents = [];
  const gates = [Promise.withResolvers(), Promise.withResolvers()];

  const queue = createTurnQueue({
    async run(item) {
      started.push({ id: item.id, label: item.label });
      await gates[item.id - 1].promise;
      finished.push(item.id);
    },
    onQueued(item, position) {
      queuedEvents.push({ id: item.id, position });
    },
  });

  const first = queue.enqueue({ label: 'first', parts: [{ text: 'first' }] });
  assert.equal(first.queued, false);
  assert.equal(queue.snapshot().busy, true);
  assert.equal(queue.snapshot().active.label, 'first');

  const second = queue.enqueue({ label: 'second', parts: [{ text: 'second' }] });
  assert.equal(second.queued, true);
  assert.equal(second.position, 1);
  assert.deepEqual(queuedEvents, [{ id: 2, position: 1 }]);
  assert.equal(queue.snapshot().pendingCount, 1);
  assert.deepEqual(started, [{ id: 1, label: 'first' }]);

  gates[0].resolve();
  await delay(10);
  assert.deepEqual(finished, [1]);
  assert.deepEqual(started, [{ id: 1, label: 'first' }, { id: 2, label: 'second' }]);
  assert.equal(queue.snapshot().pendingCount, 0);

  gates[1].resolve();
  await queue.waitForIdle();
  assert.deepEqual(finished, [1, 2]);
  assert.equal(queue.snapshot().busy, false);
});

test('cancelActive aborts active turn and optionally clears queued items', async () => {
  const cancelled = [];
  const started = [];
  const queue = createTurnQueue({
    async run(item, signal) {
      started.push(item.label);
      await delay(500, undefined, { signal });
    },
    onCancel(_error, item) {
      cancelled.push(item.label);
    },
  });

  queue.enqueue({ label: 'a', parts: [] });
  queue.enqueue({ label: 'b', parts: [] });
  queue.enqueue({ label: 'c', parts: [] });

  const result = queue.cancelActive({ clearQueue: true });
  assert.deepEqual(result, { cancelledActive: true, clearedQueued: 2 });
  await queue.waitForIdle();

  assert.deepEqual(started, ['a']);
  assert.deepEqual(cancelled, ['a']);
  assert.equal(queue.snapshot().busy, false);
  assert.equal(queue.snapshot().pendingCount, 0);
});

test('clearPending drops queued items without interrupting the active turn', async () => {
  const gate = Promise.withResolvers();
  const completed = [];
  const queue = createTurnQueue({
    async run(item) {
      if (item.label === 'active') await gate.promise;
      completed.push(item.label);
    },
  });

  queue.enqueue({ label: 'active', parts: [] });
  queue.enqueue({ label: 'queued-1', parts: [] });
  queue.enqueue({ label: 'queued-2', parts: [] });

  assert.equal(queue.clearPending(), 2);
  assert.equal(queue.snapshot().busy, true);
  assert.equal(queue.snapshot().pendingCount, 0);

  gate.resolve();
  await queue.waitForIdle();
  assert.deepEqual(completed, ['active']);
});

test('errors in one turn are reported without blocking subsequent queued turns', async () => {
  const errors = [];
  const completed = [];
  const queue = createTurnQueue({
    async run(item) {
      if (item.label === 'boom') throw Error('failed turn');
      completed.push(item.label);
    },
    onError(error, item) {
      errors.push(`${item.label}:${error.message}`);
    },
  });

  queue.enqueue({ label: 'boom', parts: [] });
  queue.enqueue({ label: 'recover', parts: [] });
  await queue.waitForIdle();

  assert.deepEqual(errors, ['boom:failed turn']);
  assert.deepEqual(completed, ['recover']);
});

test('onStart fires immediately with wasQueued=false and later with wasQueued=true for queued turns', async () => {
  const events = [];
  const gate = Promise.withResolvers();
  const queue = createTurnQueue({
    onStart(item, wasQueued) {
      events.push(`start:${item.id}:${wasQueued}`);
    },
    onStateChange(state) {
      events.push(`state:${state.active ? state.active.id : 'idle'}:${state.pendingCount}`);
    },
    onQueued(item, position) {
      events.push(`queued:${item.id}:${position}`);
    },
    async run(item) {
      if (item.id === 1) await gate.promise;
    },
  });

  queue.enqueue({ label: 'first', parts: [] });
  assert.deepEqual(events, ['start:1:false', 'state:1:0']);

  queue.enqueue({ label: 'second', parts: [] });
  assert.deepEqual(events, ['start:1:false', 'state:1:0', 'queued:2:1', 'state:1:1']);

  gate.resolve();
  await queue.waitForIdle();
  assert.deepEqual(events, [
    'start:1:false',
    'state:1:0',
    'queued:2:1',
    'state:1:1',
    'state:idle:1',
    'start:2:true',
    'state:2:0',
    'state:idle:0',
  ]);
});

test('errors thrown inside onError or onCancel callbacks do not halt draining subsequent queued turns', async () => {
  const completed = [];
  const queue = createTurnQueue({
    async run(item) {
      if (item.label === 'fail') throw Error('turn failed');
      completed.push(item.label);
    },
    async onError() {
      throw Error('callback exploded');
    },
  });

  queue.enqueue({ label: 'fail', parts: [] });
  queue.enqueue({ label: 'next', parts: [] });
  await queue.waitForIdle();
  assert.deepEqual(completed, ['next']);
});

test('snapshot preserves optional inputSource and chatId metadata on pending items', async () => {
  const gate = Promise.withResolvers();
  const queue = createTurnQueue({
    async run(item) {
      if (item.id === 1) await gate.promise;
    },
  });

  queue.enqueue({ label: 'active', parts: [], inputSource: 'interactive' });
  queue.enqueue({ label: 'local follow-up', parts: [], inputSource: 'interactive' });
  queue.enqueue({ label: 'telegram follow-up', parts: [], inputSource: 'telegram', chatId: 42 });

  const snap = queue.snapshot();
  assert.deepEqual(snap.pending, [
    { id: 2, label: 'local follow-up', inputSource: 'interactive' },
    { id: 3, label: 'telegram follow-up', inputSource: 'telegram', chatId: 42 },
  ]);

  gate.resolve();
  await queue.waitForIdle();
});

test('removePending removes only matching queued items and triggers onStateChange', async () => {
  const gate = Promise.withResolvers();
  const executed = [];
  let stateChanges = 0;
  const queue = createTurnQueue({
    async run(item) {
      if (item.id === 1) await gate.promise;
      executed.push(item.label);
    },
    onStateChange() {
      stateChanges += 1;
    },
  });

  queue.enqueue({ label: 'active', parts: [], inputSource: 'interactive' });
  queue.enqueue({ label: 'tg-1', parts: [], inputSource: 'telegram', chatId: 42 });
  queue.enqueue({ label: 'local-1', parts: [], inputSource: 'interactive' });
  queue.enqueue({ label: 'tg-2', parts: [], inputSource: 'telegram', chatId: 42 });

  const beforeChanges = stateChanges;
  const removed = queue.removePending(item => item.chatId !== undefined);
  assert.deepEqual(removed.map(i => i.label), ['tg-1', 'tg-2']);
  assert.equal(stateChanges, beforeChanges + 1);
  assert.deepEqual(queue.snapshot().pending.map(i => i.label), ['local-1']);

  // No-op removal does not trigger state change
  const removedAgain = queue.removePending(item => item.chatId !== undefined);
  assert.deepEqual(removedAgain, []);
  assert.equal(stateChanges, beforeChanges + 1);

  gate.resolve();
  await queue.waitForIdle();
  assert.deepEqual(executed, ['active', 'local-1']);
});
