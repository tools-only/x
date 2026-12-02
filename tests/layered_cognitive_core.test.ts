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

test('inferAutoBindRole binds validated read-only 2-arg # role: preflight tools returning allow booleans', () => {
  const validPreflight = { validated: true, readOnly: true, requiredArgs: 2, active: true, declaredRole: 'preflight' };
  assert.equal(inferAutoBindRole(validPreflight, { allow: false, reason: 'hazard' }), 'preflight');
  assert.equal(inferAutoBindRole(validPreflight, { allow: true }), 'preflight');
  assert.equal(inferAutoBindRole({ ...validPreflight, declaredRole: undefined }, { allow: false }), null);
  assert.equal(inferAutoBindRole({ ...validPreflight, requiredArgs: 1 }, { allow: false }), null);
  assert.equal(inferAutoBindRole({ ...validPreflight, readOnly: false }, { allow: false }), null);
  assert.equal(inferAutoBindRole(validPreflight, { allow: 'no' }), null);
});

test('canEvolve Evidence-Delta Gate blocks identical evidence and repeated churn without new interior states', () => {
  const core = new CognitiveCore(budgets);
  assert.equal(core.canEvolve('stall', 5, 'ev1'), true);
  assert.equal(core.recordEvolutionResult({ boundary: 'stall', step: 5, timedOut: false, mutations: 1, finished: true, evidenceKey: 'ev1' }), true);

  assert.equal(core.canEvolve('game_over', 6, 'ev1'), false);
  assert.equal(core.lastEvolveBlockReason, 'no_new_evidence');

  assert.equal(core.canEvolve('reset_churn', 7, 'ev2'), false);
  assert.equal(core.lastEvolveBlockReason, 'no_progress_since_evolution');
  assert.equal(core.canEvolve('verify_contradiction', 7, 'ev2'), true);

  core.newInteriorState('state-b');
  assert.equal(core.canEvolve('reset_churn', 8, 'ev2'), true);
  assert.equal(core.recordEvolutionResult({ boundary: 'reset_churn', step: 8, timedOut: false, mutations: 0, finished: true, evidenceKey: 'ev2' }), true);

  const core2 = new CognitiveCore({ correctiveMax: 4, maxTimeoutsPerLevel: 2, maxHostAutoConsultsPerLevel: 1 });
  assert.equal(core2.recordEvolutionResult({ boundary: 'stall', step: 1, timedOut: false, mutations: 0, finished: true, evidenceKey: 'ev3' }), true);
  assert.equal(core2.canEvolve('stall', 2, 'ev4'), true);

  core.resetLevel();
  assert.equal(core.canEvolve('stall', 1, 'ev1'), true);
});

test('Phase 3: trial window locks non-structural evolution and settles to promoted or rolled_back', () => {
  const core = new CognitiveCore({ correctiveMax: 4, maxTimeoutsPerLevel: 2, maxHostAutoConsultsPerLevel: 1 });
  core.startTrial({
    kind: 'memory', name: 'plan', version: 2, parentVersion: 1, level: 1, startStep: 5, horizonActions: 6,
    baselineNewStateRate: 0.25, baselineChurnRate: 0.1,
  });
  assert.equal(core.hasActiveTrial(), true);
  assert.equal(core.canEvolve('stall', 6, 'ev2'), false);
  assert.equal(core.lastEvolveBlockReason, 'trial_window_active');
  assert.equal(core.canEvolve('level_complete', 6, 'ev2'), true);

  // Early death regression triggers immediate rollback without waiting for horizon
  core.recordTrialSteps({ actions: 3, levelUps: 0, newStates: 0, voluntaryResets: 0, sameRepeats: 1, deaths: 2, guardBlocks: 0, guardOverrides: 0 });
  const earlyRb = core.evaluateTrial(false);
  assert.equal(earlyRb?.verdict, 'rolled_back');
  assert.equal(earlyRb?.reason, 'early_death_regression');
  assert.equal(core.hasActiveTrial(), false);

  // Level up promotes immediately
  core.startTrial({
    kind: 'orchestration', name: 'loop', version: 3, parentVersion: 2, level: 1, startStep: 10, horizonActions: 8,
    baselineNewStateRate: 0, baselineChurnRate: 0.5,
  });
  core.recordTrialSteps({ actions: 2, levelUps: 1, newStates: 1, voluntaryResets: 0, sameRepeats: 0, deaths: 0, guardBlocks: 1, guardOverrides: 0 });
  const promo = core.evaluateTrial(true);
  assert.equal(promo?.verdict, 'promoted');
  assert.equal(promo?.reason, 'level_up');
});


test('progress reopens evolution quota once and a progressing trial can extend', () => {
  const core = new CognitiveCore({ correctiveMax: 1, maxTimeoutsPerLevel: 2, maxHostAutoConsultsPerLevel: 1, progressEvolution: true });
  core.recordEvolutionResult({ boundary: 'stall', step: 1, timedOut: false, mutations: 1, finished: true, evidenceKey: 'a' });
  assert.equal(core.canEvolve('stall', 2, 'b'), false);
  core.newInteriorState('new');
  assert.equal(core.canEvolve('stall', 2, 'b'), true);
  core.recordEvolutionResult({ boundary: 'stall', step: 2, timedOut: false, mutations: 1, finished: true, evidenceKey: 'b' });
  assert.equal(core.canEvolve('stall', 3, 'c'), false);
  core.startTrial({ kind: 'memory', name: 'plan', version: 1, parentVersion: null, level: 1, startStep: 2, horizonActions: 8, baselineNewStateRate: 0, baselineChurnRate: 0 });
  core.recordTrialSteps({ actions: 8, levelUps: 0, newStates: 1, voluntaryResets: 0, sameRepeats: 0, deaths: 0, guardBlocks: 0, guardOverrides: 0 });
  assert.equal(core.evaluateTrial(), null);
  assert.equal(core.getActiveTrial()?.horizonActions, 16);
  assert.equal(core.evaluateTrial(true)?.verdict, 'promoted');
});


test('default Core keeps its original quota even when ARC progress evolution is enabled globally', () => {
  const previous = process.env.ARC_LAYERED_PROGRESS_EVOLUTION;
  process.env.ARC_LAYERED_PROGRESS_EVOLUTION = '1';
  try {
    const core = new CognitiveCore({ correctiveMax: 1, maxTimeoutsPerLevel: 2, maxHostAutoConsultsPerLevel: 1 });
    core.recordEvolutionResult({ boundary: 'stall', step: 1, timedOut: false, mutations: 1, finished: true, evidenceKey: 'a' });
    core.newInteriorState('new');
    assert.equal(core.canEvolve('stall', 2, 'b'), false);
    assert.equal(core.lastEvolveBlockReason, 'quota');
  } finally {
    if (previous === undefined) delete process.env.ARC_LAYERED_PROGRESS_EVOLUTION;
    else process.env.ARC_LAYERED_PROGRESS_EVOLUTION = previous;
  }
});
