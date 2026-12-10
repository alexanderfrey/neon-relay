import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  appendMessage,
  compactNow,
  compressIfNeeded,
  contextBar,
  createBackgroundCompactor,
  effectiveCompactionThreshold,
  emptyContext,
  pruneStaleToolOutputs,
  reportedTokens,
  transcriptParts,
} from './context.mjs';

const user = text => ({ role: 'user', parts: [{ text }] });
const model = text => ({ role: 'model', parts: [{ text }] });
const call = { role: 'model', parts: [{ functionCall: { name: 'read_file', id: '1' }, thoughtSignature: 'signed' }] };
const result = { role: 'user', parts: [{ functionResponse: { name: 'read_file', id: '1', response: { text: 'data' } } }] };
const compact = (state, overrides = {}) => compressIfNeeded(state, {
  count: async () => 540, summarize: async () => 'Earlier decisions', onCompressed() {}, ...overrides,
});

test('counts one active context and compresses at exactly 400,000', async () => {
  let state = appendMessage(emptyContext(), user('first'));
  state = appendMessage(state, model('one'), { promptTokenCount: 399990, candidatesTokenCount: 9, thoughtsTokenCount: 5000 });
  assert.equal(await compact(state, { summarize: assert.fail }), state);
  const recent = [user('next'), model('two')];
  state = appendMessage(appendMessage(state, recent[0]), recent[1], { promptTokenCount: 399995, candidatesTokenCount: 5 });
  const compressed = await compact(state, { summarize: async prefix => {
    assert.deepEqual(prefix, [user('first'), model('one')]);
    return 'Earlier decisions';
  } });
  assert.deepEqual(compressed.contents.slice(2), recent);
  assert.equal(compressed.tokens, 540);
  assert.equal(contextBar(compressed), 'Context  ──────────');
  assert.equal(contextBar({ tokens: 200_000 }), 'Context  ━━━━━─────');
  assert.equal(contextBar({ tokens: 200_000 }, 40), 'ctx ━━━━━─────');
  assert.equal(contextBar({ tokens: 200_000 }, 0), '━━━━━─────');
  assert.equal(compressed.estimated, false);
});

test('checks new tool results before the follow-up and preserves the active call and response', async () => {
  const request = user('original wording');
  let state = [request, call, result, call].reduce((state, message) => appendMessage(state, message), emptyContext());
  state = appendMessage({ ...state, tokens: 399999, upperBound: 399999 }, result);
  const counts = [400050, 320];
  const compressed = await compact(state, { count: async () => counts.shift(), summarize: async prefix => {
    assert.deepEqual(prefix, [request, call, result]);
    return 'First file already read';
  } });
  assert.equal(counts.length, 0);
  assert.deepEqual(compressed.contents.slice(2), [request, call, result]);
  assert.equal(compressed.tokens, 320);
});

test('keeps an oversized pending prompt and uses the measured size for estimates', async () => {
  const state = appendMessage(emptyContext(), user('a'.repeat(410000)));
  assert.equal(state.estimated, true);
  assert.equal(contextBar(state), 'Context  ━━────────');
  for (const measured of [110000, 410000]) {
    const checked = await compact(state, { count: async () => measured, summarize: assert.fail });
    assert.equal(checked.contents, state.contents);
    assert.equal(checked.tokens, measured);
  }
});

test('failed or larger summaries leave the original history usable', async () => {
  const state = appendMessage(appendMessage(emptyContext(), user('task')), model('done'), { totalTokenCount: 410000 });
  await assert.rejects(compact(state, { summarize: async () => '  ' }), /empty summary/);
  await assert.rejects(compact(state, { count: async () => 420000 }), /did not reduce/);
  assert.deepEqual(state.contents, [user('task'), model('done')]);
  assert.equal(state.tokens, 410000);
});

test('summary input preserves tool outcomes and audio while omitting internal model parts', () => {
  const audio = { inlineData: { mimeType: 'audio/flac', data: 'c2FtcGxl' } };
  const transcript = transcriptParts([{ role: 'user', parts: [audio] }, call, result,
    { role: 'model', parts: [{ text: 'private', thought: true }, { text: 'done' }] }]);
  assert.ok(transcript.some(part => part.inlineData === audio.inlineData));
  assert.match(JSON.stringify(transcript), /read_file/);
  assert.match(JSON.stringify(transcript), /data/);
  assert.doesNotMatch(JSON.stringify(transcript), /private|signed/);
});

test('background compactor runs asynchronously, updates on completion, and supports awaiting or cancelling', async () => {
  const big = { ...emptyContext(), tokens: 410000, upperBound: 410000 };
  const small = { ...emptyContext(), tokens: 1200, upperBound: 1200 };
  let updated = null;
  let notice = null;
  let waited = [];

  const compactor = createBackgroundCompactor(async (_ctx, signal) => {
    await delay(25, undefined, { signal });
    return { context: small, notice: 'compressed' };
  });

  // Below threshold does not start.
  assert.equal(compactor.start(small), false);
  assert.equal(compactor.running, false);

  // Above threshold runs in background and can be awaited.
  assert.equal(compactor.start(big, {
    onUpdate(next, msg) { updated = next; notice = msg; },
  }), true);
  assert.equal(compactor.running, true);
  await compactor.awaitPending(undefined, {
    onWaitStart: () => waited.push('start'),
    onWaitEnd: () => waited.push('end'),
  });
  assert.equal(compactor.running, false);
  assert.deepEqual(waited, ['start', 'end']);
  assert.equal(updated, small);
  assert.equal(notice, 'compressed');

  // Cancelling aborts in-flight compression and ignores late results.
  let staleUpdate = false;
  let aborted = false;
  const cancellable = createBackgroundCompactor(async (_ctx, signal) => {
    signal.addEventListener('abort', () => { aborted = true; }, { once: true });
    await delay(30);
    return { context: small, notice: 'stale' };
  });
  cancellable.start(big, { onUpdate() { staleUpdate = true; } });
  cancellable.cancel();
  assert.equal(cancellable.running, false);
  assert.equal(aborted, true);
  await delay(40);
  assert.equal(staleUpdate, false);

  // Aborting awaitPending cancels background work and rejects.
  const turnAbort = new AbortController();
  const abortable = createBackgroundCompactor(async (_ctx, signal) => {
    await delay(100, undefined, { signal });
    return { context: small };
  });
  abortable.start(big);
  setTimeout(() => turnAbort.abort(Error('cancelled')), 10);
  await assert.rejects(abortable.awaitPending(turnAbort.signal), /cancelled/);
  assert.equal(abortable.running, false);
});

test('compactNow summarizes conversation on demand, guards empty/already-compact/unreduced histories', async () => {
  const emptyRes = await compactNow(emptyContext(), {
    count: async () => 0,
    summarize: async () => 'unused',
  });
  assert.equal(emptyRes.compacted, false);
  assert.equal(emptyRes.reason, 'empty');

  let ctx = emptyContext();
  ctx = appendMessage(ctx, { role: 'user', parts: [{ text: 'First question' }] });
  ctx = appendMessage(ctx, { role: 'model', parts: [{ text: 'Detailed answer '.repeat(200) }] }, { promptTokenCount: 1000, candidatesTokenCount: 500 });

  // Not reduced -> preserves original context
  const unreduced = await compactNow(ctx, {
    count: async () => 2000,
    summarize: async () => 'Too long summary',
  });
  assert.equal(unreduced.compacted, false);
  assert.equal(unreduced.reason, 'not_reduced');
  assert.equal(unreduced.context.contents.length, 2);

  // Reduced -> replaces with summary handoff
  let recorded = null;
  const reduced = await compactNow(ctx, {
    count: async () => 200,
    summarize: async () => 'Concise handoff summary.',
    onCompressed: (before, after, summary) => { recorded = { before, after, summary }; },
  });
  assert.equal(reduced.compacted, true);
  assert.equal(reduced.before, 1500);
  assert.equal(reduced.after, 200);
  assert.equal(reduced.context.hasSummary, true);
  assert.equal(reduced.context.tokens, 200);
  assert.deepEqual(recorded, { before: 1500, after: 200, summary: 'Concise handoff summary.' });

  // Calling again when already compacted skips redundant work
  const again = await compactNow(reduced.context, {
    count: async () => 50,
    summarize: async () => { throw Error('should not run'); },
  });
  assert.equal(again.compacted, false);
  assert.equal(again.reason, 'already_compact');
});

test('effectiveCompactionThreshold reserves output headroom and pruneStaleToolOutputs masks old bulky/superseded results', () => {
  assert.equal(effectiveCompactionThreshold(400_000), 383_616);
  assert.equal(effectiveCompactionThreshold(32_768), 29_492);

  const bigFileText = 'line\n'.repeat(1200);
  const bigShellOut = 'log-row\n'.repeat(800);
  let ctx = emptyContext();
  ctx = appendMessage(ctx, user('inspect and edit'));
  // Older read of app.js (later edited -> superseded)
  ctx = appendMessage(ctx, { role: 'model', parts: [{ functionCall: { id: 'c1', name: 'read_file', args: { path: 'app.js' } } }] });
  ctx = appendMessage(ctx, { role: 'user', parts: [{ functionResponse: { id: 'c1', name: 'read_file', response: { text: bigFileText, totalLines: 1200, startLine: 1, endLine: 1200 } } }] });
  // Older bulky shell output
  ctx = appendMessage(ctx, { role: 'model', parts: [{ functionCall: { id: 'c2', name: 'shell', args: { command: 'npm test' } } }] });
  ctx = appendMessage(ctx, { role: 'user', parts: [{ functionResponse: { id: 'c2', name: 'shell', response: { exitCode: 0, stdout: bigShellOut, stderr: '' } } }] });
  // Recent edit + 4 recent tool turns (should be kept verbatim)
  ctx = appendMessage(ctx, { role: 'model', parts: [{ functionCall: { id: 'c3', name: 'edit_file', args: { path: 'app.js', oldText: 'a', newText: 'b' } } }] });
  ctx = appendMessage(ctx, { role: 'user', parts: [{ functionResponse: { id: 'c3', name: 'edit_file', response: { path: 'app.js', additions: 1, deletions: 1 } } }] });
  for (let i = 4; i <= 6; i++) {
    ctx = appendMessage(ctx, { role: 'model', parts: [{ functionCall: { id: `c${i}`, name: 'read_file', args: { path: `recent${i}.js` } } }] });
    ctx = appendMessage(ctx, { role: 'user', parts: [{ functionResponse: { id: `c${i}`, name: 'read_file', response: { text: bigFileText, totalLines: 1200 } } }] });
  }

  const beforeTokens = ctx.tokens;
  const { context: pruned, prunedCount, bytesSaved } = pruneStaleToolOutputs(ctx, { keepRecentToolTurns: 4 });
  assert.equal(prunedCount, 2);
  assert.ok(bytesSaved > 8000);
  assert.ok(pruned.tokens < beforeTokens);
  // Old read_file was masked as superseded
  assert.match(pruned.contents[2].parts[0].functionResponse.response.text, /pruned \(superseded/);
  // Old shell output was masked with head+tail
  assert.match(pruned.contents[4].parts[0].functionResponse.response.stdout, /pruned .* chars from earlier shell stdout/);
  // Recent read_file remained completely verbatim
  assert.equal(pruned.contents.at(-1).parts[0].functionResponse.response.text, bigFileText);
});

test('reportedTokens guards nullish input and compactNow handles histories without an ordinary user message', async () => {
  assert.equal(reportedTokens(null), null);
  assert.equal(reportedTokens(undefined), null);

  // History containing only a model + tool-response exchange (no ordinary user prompt)
  const weird = {
    contents: [call, result],
    tokens: 5000,
    upperBound: 5000,
    estimated: false,
    hasSummary: false,
  };
  const res = await compactNow(weird, {
    count: async () => 120,
    summarize: async () => 'Compacted tool exchange',
  });
  assert.equal(res.compacted, true);
  assert.equal(res.context.hasSummary, true);
  assert.ok(res.context.contents.every(Boolean));
});

test('appendMessage estimates inlineData tokens realistically and pruneStaleToolOutputs drops old tool media', () => {
  const hugePngBase64 = Buffer.alloc(600_000, 0x41).toString('base64'); // ~800 KB base64
  let ctx = emptyContext();
  ctx = appendMessage(ctx, user('inspect chart'));
  ctx = appendMessage(ctx, { role: 'model', parts: [{ functionCall: { id: 'c_img', name: 'read_file', args: { path: 'chart.png' } } }] });
  ctx = appendMessage(ctx, {
    role: 'user',
    parts: [
      { functionResponse: { id: 'c_img', name: 'read_file', response: { media: true, path: 'chart.png', mimeType: 'image/png' } } },
      { text: '[Attached media from read_file: chart.png (image/png)]' },
      { inlineData: { mimeType: 'image/png', data: hugePngBase64 } },
    ],
  });
  // Token estimate for 600 KB PNG must be realistic (~1k), not ~200k from base64 length
  assert.ok(ctx.tokens < 5000, `Expected realistic media token estimate, got ${ctx.tokens}`);

  // Add 4 more recent tool turns so the old media falls outside keepRecentToolTurns
  for (let i = 1; i <= 4; i++) {
    ctx = appendMessage(ctx, { role: 'model', parts: [{ functionCall: { id: `c${i}`, name: 'read_file', args: { path: `f${i}.js` } } }] });
    ctx = appendMessage(ctx, { role: 'user', parts: [{ functionResponse: { id: `c${i}`, name: 'read_file', response: { text: 'ok' } } }] });
  }

  const { context: pruned, prunedCount } = pruneStaleToolOutputs(ctx, { keepRecentToolTurns: 4 });
  assert.equal(prunedCount, 1);
  assert.equal(pruned.contents[2].parts[2].inlineData, undefined);
  assert.match(pruned.contents[2].parts[2].text, /pruned \(older turn\): inline media image\/png/);

  // Older bulky web_fetch content is also pruned
  let wctx = emptyContext();
  wctx = appendMessage(wctx, user('fetch docs'));
  wctx = appendMessage(wctx, { role: 'model', parts: [{ functionCall: { id: 'cw1', name: 'web_fetch', args: { url: 'https://example.com/docs' } } }] });
  wctx = appendMessage(wctx, { role: 'user', parts: [{ functionResponse: { id: 'cw1', name: 'web_fetch', response: { url: 'https://example.com/docs', status: 200, content: 'doc '.repeat(1200) } } }] });
  for (let i = 1; i <= 4; i++) {
    wctx = appendMessage(wctx, { role: 'model', parts: [{ functionCall: { id: `r${i}`, name: 'read_file', args: { path: `a${i}.js` } } }] });
    wctx = appendMessage(wctx, { role: 'user', parts: [{ functionResponse: { id: `r${i}`, name: 'read_file', response: { text: 'ok' } } }] });
  }
  const webPruned = pruneStaleToolOutputs(wctx, { keepRecentToolTurns: 4 });
  assert.equal(webPruned.prunedCount, 1);
  assert.match(webPruned.context.contents[2].parts[0].functionResponse.response.content, /pruned \(older turn\): web_fetch https:\/\/example\.com\/docs/);
});

