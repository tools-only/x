import test from 'node:test';
import assert from 'node:assert/strict';
import { CognitiveCore, inferAutoBindRole } from '../demo/layered_cognitive_core.ts';

const budgets = { correctiveMax: 2, maxTimeoutsPerLevel: 2, maxHostAutoConsultsPerLevel: 1 };

test('validated zero-argument read-only tools bind by result shape without a purpose hint', () => {
  const valid = { validated: true, readOnly: true, requiredArgs: 0, active: true };
  assert.equal(inferAutoBindRole(valid, { phase: 'unknown' }), 'state_tool');
  assert.equal(inferAutoBindRole(valid, { done: false, progress: null }), 'completion_check');
  assert.equal(inferAutoBindRole({ ...valid, readOnly: false }, { phase: 'unknown' }), null);
  assert.equal(inferAutoBindRole({ ...valid, requiredArgs: 1 }, { phase: 'unknown' }), null);
  assert.equal(inferAutoBindRole(valid, {}), null);
  assert.equal(inferAutoBindRole(valid, { done: 'maybe' }), null);
});

test('a repeated observation skeleton offers offload on its first repetition and resets after binding', () => {
  const core = new CognitiveCore(budgets);
  assert.equal(core.recordObservation('read → count', false), false);
  assert.equal(core.recordObservation('read → count', false), true);
  assert.equal(core.recordObservation('read → count', false), false);
  assert.equal(core.recordObservation('read → locate', false), false);
  assert.equal(core.recordObservation('read → locate', false), true);
  assert.equal(core.recordObservation('read → locate', true), false);
  assert.equal(core.recordObservation('read → locate', false), false);
});

test('timed-out evolution retains quota and offers recovery at the next action without cooldown', () => {
  const core = new CognitiveCore(budgets);
  assert.equal(core.recordEvolutionResult({ boundary: 'stall', step: 5, timedOut: true, mutations: 0, finished: false }), false);
  assert.equal(core.correctiveCommitted, 0);
  assert.equal(core.canEvolve('stall', 5), true);
  assert.deepEqual(core.takePendingRecovery(), { boundary: 'stall', mode: 'fast_repair' });
  assert.equal(core.takePendingRecovery(), null);
  assert.equal(core.recordEvolutionResult({ boundary: 'stall', step: 5, timedOut: false, mutations: 1, finished: false }), true);
  assert.equal(core.correctiveCommitted, 1);
  assert.equal(core.canEvolve('stall', 5), false);
});

test('first same-state stall recommends a reframe, second auto-consults once within budget', () => {
  const core = new CognitiveCore(budgets);
  assert.equal(core.recordStall('a', false), 'recommend');
  assert.equal(core.recordStall('a', false), 'auto_consult');
  assert.equal(core.recordStall('a', false), null);
  core.newInteriorState('b');
  assert.equal(core.recordStall('b', false), 'recommend');
  assert.equal(core.recordStall('b', false), null);
  assert.equal(core.hostAutoConsults, 1);
});

test('an agent consult after the recommendation suppresses host auto-consult', () => {
  const core = new CognitiveCore(budgets);
  assert.equal(core.recordStall('a', false), 'recommend');
  assert.equal(core.recordStall('a', true), null);
  assert.equal(core.hostAutoConsults, 0);
});

test('a violation blocks the very next unsupported prose rewrite; new progress clears the ratchet', () => {
  const core = new CognitiveCore(budgets);
  core.recordStrategyAction({ newState: false, violation: true, proseRewrite: false });
  assert.equal(core.proseRewriteBlocked, true);
  core.recordStrategyAction({ newState: false, violation: false, proseRewrite: true });
  assert.equal(core.proseRewriteBlocked, true);
  core.recordStrategyAction({ newState: true, violation: false, proseRewrite: false });
  assert.equal(core.proseRewriteBlocked, false);
});
