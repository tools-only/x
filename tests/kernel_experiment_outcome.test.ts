import assert from 'node:assert/strict';
import test from 'node:test';
import { formatExperimentOutcome } from '../packages/cognitive-harness/src/kernel/host_pi_compact_dossier.ts';

for (const [status, statement] of [
  ['resolved', 'followed plan'], ['resolved', 'skipped; budget unchanged'],
  ['resolved', 'different experiment'], ['resolved', undefined],
  ['resolved', 'duplicate'], ['expired', undefined],
] as const) {
  test(`experiment facts remain distinct: ${status}/${statement}`, () => {
    const value = formatExperimentOutcome({ id:'exp@2', status, test:'reduce budget to 40s',
      submitted_hypothesis:statement, receipt_status:'executed', valid:true, score:96.5, eval_s:15 });
    assert.match(value, /plan:reduce budget to 40s/);
    assert.ok(value.includes(`submitter:${statement ?? 'execution unconfirmed'}`));
    assert.match(value, /receipt:executed valid score=96.5 eval=15s/);
    assert.ok(value.includes("hypothesis:"));
  });
}
test('legacy and oversized fields remain bounded and mark omission without inferring success', () => {
  assert.match(formatExperimentOutcome({}), /submitter:execution unconfirmed/);
  const value = formatExperimentOutcome({ id:'x'.repeat(100), status:'resolved', test:'"\\\n'.repeat(100),
    submitted_hypothesis:'skipped '.repeat(1000), receipt_status:'unknown', score:NaN });
  assert.ok(value.length < 7000);
  assert.match(value, /submitter:skipped/);
  assert.match(value, /…|\.\.\./);
  assert.doesNotMatch(value, /NaN/);
});

test('ordinary fields beyond old caps remain complete', () => {
 const hypothesis='old input assertion '.repeat(9); const plan='next discriminating check '.repeat(8);const statement='different actual submission '.repeat(9);
 const value=formatExperimentOutcome({id:'exp@2',status:'resolved',hypothesis,test:plan,expected:hypothesis,falsifier:plan,submitted_hypothesis:statement});
 for(const field of [hypothesis,plan,statement]) assert.ok(value.includes(field.trim()));assert.doesNotMatch(value,/truncated/);
});
