import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("render prioritizes counterexamples with evidence references over newer hypotheses", async () => {
  const { FactLedger } = await import("../packages/cognitive-harness/src/index.ts");
  const root = mkdtempSync(join(tmpdir(), "fact-evidence-"));
  try {
    const ledger = new FactLedger(join(root, "facts.json"));
    ledger.record({ scope: "run", kind: "refuted", key: "claim", text: "Negative input disproves monotonicity",
      step: 1, sourceRef: "events.jsonl#1", refutes: ["memory/monotonic@v1"], evidenceRefs: ["receipt#1"] });
    for (let step = 2; step < 8; step++) ledger.record({ scope: "run", kind: "hypothesis",
      key: `guess${step}`, text: "Unverified guess", step });
    const restored = new FactLedger(join(root, "facts.json"));
    const view = restored.render({ scope: "run", maxChars: 1000 });
    assert.match(view, /Negative input disproves monotonicity/);
    assert.match(view, /events.jsonl#1/);
    assert.match(view, /memory\/monotonic@v1/);
    assert.match(view, /receipt#1/);
    assert.ok(view.indexOf("[refuted") < view.indexOf("[hypothesis"));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("settled failure facts survive restart, update by key and remain bounded per scope", async () => {
  const exports = await import("../packages/cognitive-harness/src/index.ts") as Record<string, any>;
  assert.equal(typeof exports.FactLedger, "function", "Core must expose a persisted fact ledger");
  const root = mkdtempSync(join(tmpdir(), "fact-ledger-"));
  try {
    const file = join(root, "facts.json");
    const ledger = new exports.FactLedger(file, 2);
    ledger.record({ scope: "run", kind: "failure", key: "compile", text: "first error", step: 1 });
    ledger.record({ scope: "run", kind: "failure", key: "compile", text: "syntax error", step: 2 });
    ledger.record({ scope: "run", kind: "constraint", key: "budget", text: "budget reached", step: 3 });
    ledger.record({ scope: "other", kind: "confirmed", key: "different", text: "other scope", step: 3 });
    ledger.record({ scope: "run", kind: "refuted", key: "guess", text: "disproved", step: 4 });
    const restored = new exports.FactLedger(file, 2);
    assert.equal(restored.list({ scope: "run" }).length, 2);
    assert.ok(restored.render({ scope: "run" }).includes("disproved"));
    assert.ok(restored.render({ scope: "run" }).includes("budget reached"));
    assert.ok(!restored.render({ scope: "run" }).includes("syntax error"));
    assert.ok(restored.render({ scope: "other" }).includes("other scope"));
    assert.ok(!existsSync(`${file}.tmp`));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("eviction within one scope preserves interleaved facts in another", async () => {
  const exports = await import("../packages/cognitive-harness/src/index.ts") as Record<string, any>;
  const root = mkdtempSync(join(tmpdir(), "fact-ledger-"));
  try {
    const ledger = new exports.FactLedger(join(root, "facts.json"), 2);
    ledger.record({ scope: "a", kind: "failure", key: "first", text: "old", step: 1 });
    ledger.record({ scope: "b", kind: "confirmed", key: "keep", text: "independent", step: 2 });
    ledger.record({ scope: "a", kind: "failure", key: "second", text: "middle", step: 3 });
    ledger.record({ scope: "a", kind: "failure", key: "third", text: "new", step: 4 });
    assert.deepEqual(ledger.list({ scope: "a" }).map((item: { key: string }) => item.key), ["second", "third"]);
    assert.equal(ledger.list({ scope: "b" })[0]?.text, "independent");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("render reserves space for recent facts when an older one is long", async () => {
  const exports = await import("../packages/cognitive-harness/src/index.ts") as Record<string, any>;
  assert.equal(typeof exports.FactLedger, "function");
  const root = mkdtempSync(join(tmpdir(), "fact-ledger-"));
  try {
    const ledger = new exports.FactLedger(join(root, "facts.json"));
    ledger.record({ scope: "run", kind: "failure", key: "old", text: "x".repeat(5000), step: 1 });
    ledger.record({ scope: "run", kind: "failure", key: "new", text: "new diagnostic", step: 2 });
    const view = ledger.render({ scope: "run", kinds: ["failure"], maxChars: 180 });
    assert.ok(view.length <= 180);
    assert.ok(view.includes("new diagnostic"), view);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
