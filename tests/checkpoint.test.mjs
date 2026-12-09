import assert from 'node:assert/strict';
import test from 'node:test';

import {
  PROMPT_BASE_TOKENS, estimateFromCheckpoint, lastCheckpointIndex, measureContext, usageAfter, usageTokens,
} from '../src/trajectory.mjs';

const NOW = Date.UTC(2026, 11, 9, 12, 0, 0);

const planner = (usage) => ({ type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', metadata: { modelUsage: usage } });
const checkpoint = (usage) => ({ type: 'CORTEX_STEP_TYPE_CHECKPOINT', metadata: { modelUsage: usage }, checkpoint: {} });

/**
 * Synthesised from the real conversation `f57b9bb1…`: the user ran /compact at step 291 (433,763
 * tokens read, 4,906 written as the summary), then their next turn measured 23,490 tokens.
 */
const compactedTrail = [
  planner({ inputTokens: '3980', cacheReadTokens: '428000' }), // step 288 — dead after the checkpoint
  { type: 'CORTEX_STEP_TYPE_USER_INPUT', metadata: {} }, // 289
  { type: 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE', metadata: {} }, // 290
  checkpoint({ inputTokens: '433763', outputTokens: '4906', responseOutputTokens: '4816' }), // 291
  { type: 'CORTEX_STEP_TYPE_USER_INPUT', metadata: {} }, // 292
  planner({ inputTokens: '23490', outputTokens: '993' }), // 293 — the first post-compaction turn
  planner({ inputTokens: '26373', cacheReadTokens: '23491' }), // 301
];

test('the last checkpoint is found and everything before it is dead', () => {
  assert.equal(lastCheckpointIndex(compactedTrail, 0), 3);
  assert.equal(lastCheckpointIndex(compactedTrail.slice(4), 4), null, 'nothing newer than the checkpoint');
  assert.equal(lastCheckpointIndex([], 0), null);
});

test('usageTokens is the real request size: input + cached', () => {
  assert.equal(usageTokens({ inputTokens: '26373', cacheReadTokens: '23491' }), 49864);
  assert.equal(usageTokens({ inputTokens: '23490' }), 23490);
  assert.equal(usageTokens({}), null);
});

test('usageAfter only looks at steps newer than the checkpoint', () => {
  const after = usageAfter(compactedTrail, 3, 0);
  assert.equal(after.index, 6);
  assert.equal(after.tokens, 49864);
  assert.equal(usageAfter(compactedTrail, 6, 0), null);
});

test('the 472K → 27K drop is measured from the post-checkpoint request', () => {
  const measured = measureContext({ steps: compactedTrail, fromIndex: 0 });
  assert.equal(measured.checkpointIdx, 3);
  assert.equal(measured.source, 'usage');
  assert.equal(measured.tokens, 49864, 'the newest request after the compaction, not the 428K before it');
  assert.equal(measured.compactedRecently, false);

  // Right after the compaction the first turn is what matters, not the biggest number in the trail.
  const firstTurnOnly = measureContext({ steps: compactedTrail.slice(0, 6), fromIndex: 0 });
  assert.equal(firstTurnOnly.tokens, 23490);
});

test('a compaction with no turn after it is estimated from the checkpoint itself', () => {
  const justCompacted = [
    planner({ inputTokens: '2757', cacheReadTokens: '445278' }),
    { type: 'CORTEX_STEP_TYPE_USER_INPUT', metadata: {} },
    checkpoint({ inputTokens: '451302', outputTokens: '6073', responseOutputTokens: '5921' }),
  ];
  const measured = measureContext({ steps: justCompacted, fromIndex: 0 });
  assert.equal(measured.source, 'checkpoint');
  assert.equal(measured.compactedRecently, true);
  assert.equal(measured.tokens, 6073 + PROMPT_BASE_TOKENS, 'summary + fixed prompt base');
  assert.ok(measured.tokens > 15000 && measured.tokens < 30000, `estimate ${measured.tokens} stays in the 15K–30K band`);
  assert.equal(estimateFromCheckpoint(justCompacted[2]), 6073 + PROMPT_BASE_TOKENS);
});

test('a checkpoint whose summary is tiny still gets the prompt base', () => {
  assert.equal(estimateFromCheckpoint(checkpoint({ outputTokens: '200' })), 200 + PROMPT_BASE_TOKENS);
  assert.equal(estimateFromCheckpoint({ type: 'CORTEX_STEP_TYPE_CHECKPOINT' }), null);
});

test('without any checkpoint the newest request is the context', () => {
  const measured = measureContext({ steps: [planner({ inputTokens: '100', cacheReadTokens: '900' }), planner({ inputTokens: '50', cacheReadTokens: '1950' })] });
  assert.equal(measured.tokens, 2000);
  assert.equal(measured.checkpointIdx, null);
  assert.equal(measured.compactedRecently, false);
});

test('a page that starts after an older checkpoint still measures correctly', () => {
  // record.lastCheckpointIdx = 3, but we only fetched from index 4 onward.
  const tail = compactedTrail.slice(4);
  const measured = measureContext({ steps: tail, fromIndex: 4, checkpointIdx: 3 });
  assert.equal(measured.tokens, 49864);
  assert.equal(measured.checkpointIdx, 3);
});
