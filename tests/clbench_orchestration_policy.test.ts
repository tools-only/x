import assert from "node:assert/strict";
import test from "node:test";
import { reviewPolicy } from "../packages/cognitive-harness/src/kernel/legacy_review_policy.ts";

test("review policy supports author scheduling and default restoration", () => {
  assert.deepEqual(reviewPolicy("adapt_every: 4\nadapt_rounds: 8\nadapt_timeout_seconds: 90\nadapt_on_failure: false"),
    { adapt_every: 4, adapt_rounds: 8, adapt_timeout_seconds: 90, adapt_on_failure: false });
  assert.equal(reviewPolicy('{"adapt_every":0}').adapt_every, 0);
  assert.equal(reviewPolicy("goal: use evidence").adapt_every, 1);
  assert.equal(reviewPolicy("goal: use evidence").adapt_timeout_seconds, 600);
  assert.equal(reviewPolicy('{"adapt_timeout_seconds":1800}').adapt_timeout_seconds, 1800);
  for (const body of ['{"adapt_rounds":-1}', '{"adapt_timeout_seconds":0}', '{"adapt_timeout_seconds":1801}', '{"adapt_every":-1}', '{"adapt_every":null}', '{"adapt_on_failure":"yes"}', 'adapt_every:'])
    assert.throws(() => reviewPolicy(body));
});
