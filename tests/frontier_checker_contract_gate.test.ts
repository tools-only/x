import assert from "node:assert/strict";
import test from "node:test";
import { validateFrontierCheckerCandidate } from "../integrations/frontier_engineering/frontier_adapter.ts";

// P-7: the publish gate covered checker, preflight and invariant with one contract, but the host does
// not give them one. runRole (host_pi.ts) validates `typeof output.done === "boolean"` for a checker
// and hands it {task, draft, sequence}; the reflect_component description the agent reads states
// "preflight/invariant-> {'ok': bool}; checker-> {'done': bool}". Only the precheck is passed
// {'code': <source>}. So the gate was not merely strict about checkers, it was inverted: it rejected
// every checker written to the documented contract and admitted the ones runRole then marks invalid.
const gate = (role: string, name: string, body: string) =>
  validateFrontierCheckerCandidate({ kind: "tool", name, body, host: { auto_scope: { role } } } as never);

test("a checker written to the documented contract publishes, and one the host would reject does not", () => {
  const documented = gate("checker", "draft_done",
    "def draft_done(args):\n    draft = args.get('draft')\n    return {'done': bool(draft)}");
  assert.equal(documented.ok, true, `the documented checker contract must publish: ${documented.reason}`);

  // runRole validates `done`, so an ok-only checker is recorded invalid on every automatic run.
  // Admitting it at publish time is what made the two contracts mutually exclusive in practice.
  const okOnly = gate("checker", "ok_only", "def ok_only(args):\n    return {'ok': True}");
  assert.equal(okOnly.ok, false, "a checker that never returns `done` must not publish");
  assert.match(String(okOnly.reason), /containing boolean 'done'/);

  const bare = gate("checker", "bare_bool", "def bare_bool(args):\n    return len(args.get('code', '')) > 0");
  assert.equal(bare.ok, false, "a checker returning a bare bool must not publish");
  assert.match(String(bare.reason), /containing boolean 'done'/);
});

test("a checker is not held to the precheck argument contract it is never given", () => {
  // The host passes {task, draft, sequence} to a checker, so requiring it to read 'code' rejected
  // correct components. Reading task/draft must not be grounds for refusal.
  for (const [name, body] of [
    ["reads_task", "def reads_task(args):\n    return {'done': args['task'] is not None}"],
    ["reads_draft", "def reads_draft(args):\n    return {'done': 'x' in args['draft']}"],
  ] as const) {
    const got = gate("checker", name, body);
    assert.equal(got.ok, true, `${name} must publish: ${got.reason}`);
  }
});

test("preflight and invariant keep the ok contract and the code argument requirement", () => {
  assert.equal(gate("preflight", "pf_ok",
    "def pf_ok(args):\n    return {'ok': len(args.get('code', '')) > 0}").ok, true);

  const badArgs = gate("preflight", "pf_source",
    "def pf_source(args):\n    src = args.get('source', '')\n    return {'ok': len(src) > 0}");
  assert.equal(badArgs.ok, false);
  assert.match(String(badArgs.reason), /without reading 'code'/);

  // The key split is by role, not global: `done` is wrong for an invariant for the same reason
  // `ok` is wrong for a checker.
  const invDone = gate("invariant", "inv_done", "def inv_done(args):\n    return {'done': True}");
  assert.equal(invDone.ok, false);
  assert.match(String(invDone.reason), /containing boolean 'ok'/);
});

test("the gate still ignores kinds and roles it does not own", () => {
  assert.equal(gate("", "plain", "def plain(args):\n    return 1").ok, true);
  assert.equal(gate("sensor", "sense", "def sense(args):\n    return {'seen': True}").ok, true);
  assert.equal(validateFrontierCheckerCandidate(
    { kind: "memory", name: "note", body: "text", host: { auto_scope: { role: "checker" } } } as never).ok, true);
});
