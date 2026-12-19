import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import * as core from "../packages/cognitive-harness/src/index.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

test("a receipt's status and its explicit valid flag are read the same way everywhere", () => {
  const read = core.settlementOf;
  // The bridge's own verdicts need no flag.
  assert.deepEqual(read({ status: "executed" }), { status: "executed", settled: true, valid: true, failed: false, duplicate: false });
  assert.deepEqual(read({ status: "rejected" }), { status: "rejected", settled: true, valid: false, failed: true, duplicate: false });
  assert.deepEqual(read({ status: "environment_error" }), { status: "environment_error", settled: true, valid: false, failed: true, duplicate: false });
  // `executed` outranks a contradicting flag: the bridge derived it from the same evaluation.
  assert.equal(read({ status: "executed", valid: false }).valid, true);
  // The status list is closed: an unrecognized spelling is `unknown`, not a new vocabulary.
  assert.equal(read({ status: "PROBABLY_FINE" }).status, "unknown");
  assert.equal(read({ status: 7 }).status, "unknown");
  assert.equal(read(undefined).status, "unknown");
});

test("an unknown status is only a verdict when the receipt states a boolean verdict", () => {
  // A bridge that reports "turn ended without a submission" states a failure outright.
  const failed = core.settlementOf({ status: "unknown", summary: "turn ended without a submission", valid: false });
  assert.deepEqual([failed.settled, failed.valid, failed.failed], [true, false, true]);
  // The same receipt with no flag carries no verdict: no success, no failure, no streak movement
  // (audit #05).
  const ungraded = core.settlementOf({ status: "unknown", feedback: "uncertain" });
  assert.deepEqual([ungraded.settled, ungraded.valid, ungraded.failed], [false, false, false]);
  assert.equal(core.settlementOf({ status: "unknown", valid: true }).valid, true);
  // A `valid` flag without any status is still the bridge's word about the unit.
  assert.equal(core.settlementOf({ valid: false }).failed, true);
});

test("a resubmission is recorded as a duplicate rather than as progress", () => {
  assert.equal(core.settlementOf({ status: "executed", duplicate: true }).duplicate, true);
  assert.equal(core.settlementOf({ status: "executed", decision: "duplicate_submission" }).duplicate, true);
  assert.equal(core.settlementOf({ status: "executed" }).duplicate, false);
  // `duplicate_submission` is not a status: it says nothing about which way the unit settled.
  assert.equal(core.settlementOf({ status: "unknown", decision: "duplicate_submission" }).settled, false);
});

test("the default event subscription is one list, mirrored into the Python launcher", () => {
  // The launcher cannot import TypeScript, so the two lists are compared literally. Adding a
  // signal to one side without the other fails here rather than silently in a run.
  const source = readFileSync(join(ROOT, "integrations/frontier_engineering/algorithm.py"), "utf8");
  const line = source.split("\n").find(item => item.includes('"onEvents"'));
  assert.ok(line, "algorithm.py states its default onEvents");
  const python = JSON.parse((/"onEvents":\s*(\[[^\]]*\])/.exec(line)?.[1] ?? "[]").replace(/'/g, '"'));
  assert.deepEqual(python, [...core.DEFAULT_ON_EVENTS]);
  // Every default signal is one the orchestration contract accepts.
  for (const signal of core.DEFAULT_ON_EVENTS) assert.ok((core.UNIT_SIGNALS as readonly string[]).includes(signal));
  assert.deepEqual([...core.RECEIPT_STATUSES], ["executed", "rejected", "environment_error", "unknown"]);
});
