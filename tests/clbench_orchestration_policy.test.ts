import assert from "node:assert/strict";
import test from "node:test";
import { reviewPolicy } from "../integrations/continual_learning_bench/orchestration_policy.ts";

test("review policy supports author scheduling and default restoration", () => {
  assert.deepEqual(reviewPolicy("adapt_every: 4\nadapt_rounds: 8\nadapt_timeout_seconds: 90\nadapt_on_failure: false"),
    { adapt_every: 4, adapt_rounds: 8, adapt_timeout_seconds: 90, adapt_on_failure: false });
  assert.equal(reviewPolicy('{"adapt_every":0}').adapt_every, 0);
  assert.equal(reviewPolicy("goal: use evidence").adapt_every, 1);
  for (const body of ['{"adapt_rounds":-1}', '{"adapt_timeout_seconds":121}', '{"adapt_every":-1}', '{"adapt_every":null}', '{"adapt_on_failure":"yes"}', 'adapt_every:'])
    assert.throws(() => reviewPolicy(body));
});
