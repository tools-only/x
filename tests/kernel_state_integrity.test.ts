import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { EvolutionEconomicsStore } from "../packages/cognitive-harness/src/kernel/evolution_economics.ts";
import { installPiHost } from "../packages/cognitive-harness/src/kernel/host_pi.ts";
import { createSelfEvolutionSystem } from "../packages/cognitive-harness/src/kernel/kernel_runtime.ts";
import { StateIntegrity, type StateFact } from "../packages/cognitive-harness/src/kernel/state_integrity.ts";

const GUARDED = ["evolution-economics-state.json", "trial-state.json"];
const sha = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const tempRoot = () => mkdtempSync(join(tmpdir(), "state-integrity-"));

const adapter = () => ({
  domainId: "dsl_test",
  describe: () => ({ taskPrompt: "", nativeTools: [{ name: "submit_candidate" }], unitName: "unit", budgets: {} }),
  onInput: (raw: any) => [{ unitId: 1, actor: "system" as const, kind: "input" as const, payload: { goalSummary: "task", ...raw } }],
  onReceipt: (raw: any) => [{ unitId: 1, actor: "system" as const, kind: "receipt" as const,
    payload: { ...(raw.receipt ?? raw), valid: true } }],
  closeUnit: () => ({ unitId: 1, valid: true, done: false, failures: 0, provenance: "evaluator" as const, summary: "settled" }),
});

function makeHost(root: string) {
  const tools = new Map<string, any>();
  const hooks = new Map<string, any>();
  const commands = new Map<string, any>();
  installPiHost({
    registerTool: (tool: any) => tools.set(tool.name, tool),
    on: (name: string, fn: any) => hooks.set(name, fn),
    registerCommand: (name: string, command: any) => commands.set(name, command),
  } as any, {
    root, adapter: adapter(), reviewPrompt: "review", prime: [true, true, true, true], evolutionEnabled: false,
    submission: { name: "submit_candidate", detailsKey: "candidate" }, queryMarker: "## Current task query",
  });
  return { tools, hooks, commands };
}

// The host refuses to resume with prior public events; a launcher restarting over a state dir clears them first.
function restartHost(root: string) {
  rmSync(join(root, "public-events.jsonl"), { force: true });
  return makeHost(root);
}

async function sync(host: ReturnType<typeof makeHost>, root: string, event: Record<string, unknown>) {
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify(event) + "\n");
  await host.commands.get("_cognitive_sync").handler(String(event.sequence));
}

const spend = (host: ReturnType<typeof makeHost>, tokens: number) =>
  host.hooks.get("message_end")({ message: { role: "assistant", usage: { total_tokens: tokens } } });

async function reflect(host: ReturnType<typeof makeHost>, args: Record<string, unknown>) {
  const out = await host.tools.get("reflect_component").execute("r", args);
  assert.equal(Boolean(out.isError), false, JSON.stringify(out));
}

const evidence = (root: string): Array<Record<string, any>> => {
  const path = join(root, "process-evidence.jsonl");
  return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
};
const stateFacts = (root: string) => evidence(root).filter(event => String(event.type).startsWith("state_integrity_"));
const recorded = (root: string) => stateFacts(root).map(({ sequence, unit_id, timestamp, ...fact }) => fact);

test("seal then verify with nothing touching the file reports verified", () => {
  const root = tempRoot();
  const file = join(root, "data.json");
  writeFileSync(file, "{\"n\":1}");
  const tracker = new StateIntegrity(join(root, "state-integrity.json"));
  tracker.seal(file);
  assert.deepEqual(tracker.verify(file), { outcome: "verified", expected: sha(file), actual: sha(file) });
});

test("an external byte change between seal and verify reports mismatch with both digests", () => {
  const root = tempRoot();
  const file = join(root, "data.json");
  writeFileSync(file, "{\"n\":1}");
  const seen: StateFact[] = [];
  const tracker = new StateIntegrity(join(root, "state-integrity.json"), fact => seen.push(fact));
  tracker.seal(file);
  const expected = sha(file);
  writeFileSync(file, "{\"n\":2}");
  assert.deepEqual(tracker.verify(file), { outcome: "mismatch", expected, actual: sha(file) });
  tracker.verify(file);
  assert.deepEqual(seen, [{ type: "state_integrity_mismatch", file: "data.json", expected_sha256: expected, actual_sha256: sha(file) }]);
});

test("a file with no recorded digest reports no_record, and a missing file reports absent", () => {
  const root = tempRoot();
  const file = join(root, "data.json");
  const seen: StateFact[] = [];
  const tracker = new StateIntegrity(join(root, "state-integrity.json"), fact => seen.push(fact));
  assert.deepEqual(tracker.verify(file), { outcome: "absent" });
  writeFileSync(file, "{}");
  assert.deepEqual(tracker.verify(file), { outcome: "no_record", actual: sha(file) });
  assert.deepEqual(seen, []);
});

test("a sealed file that is deleted is reported once as missing, not as a mismatch", () => {
  const root = tempRoot();
  const file = join(root, "data.json");
  writeFileSync(file, "{}");
  const seen: StateFact[] = [];
  const tracker = new StateIntegrity(join(root, "state-integrity.json"), fact => seen.push(fact));
  tracker.seal(file);
  const expected = sha(file);
  rmSync(file);
  assert.deepEqual(tracker.verify(file), { outcome: "absent" });
  assert.deepEqual(tracker.verify(file), { outcome: "absent" });
  assert.deepEqual(seen, [{ type: "state_integrity_missing", file: "data.json", expected_sha256: expected }]);
});

test("a tracker rebuilt from the sidecar still verifies an untouched file and still sees a changed one", () => {
  const root = tempRoot();
  const file = join(root, "data.json");
  const sidecar = join(root, "state-integrity.json");
  writeFileSync(file, "{\"n\":1}");
  new StateIntegrity(sidecar).seal(file);
  assert.equal(new StateIntegrity(sidecar).verify(file).outcome, "verified");
  writeFileSync(file, "{\"n\":2}");
  assert.equal(new StateIntegrity(sidecar).verify(file).outcome, "mismatch");
});

test("the host's own repeated write/read cycles never produce an integrity fact", async () => {
  const root = tempRoot();
  const sidecar = join(root, "state-integrity.json");
  const distinct = new Map(GUARDED.map(name => [name, new Set<string>()]));
  const assertSealed = (step: string) => {
    for (const name of GUARDED) {
      const path = join(root, name);
      if (!existsSync(path)) continue;
      assert.equal(new StateIntegrity(sidecar).verify(path).outcome, "verified", `${name} after ${step}`);
      distinct.get(name)!.add(sha(path));
    }
  };
  let component = 0;
  for (let life = 0; life < 3; life++) {
    const host = life === 0 ? makeHost(root) : restartHost(root);
    assertSealed(`start ${life}`);
    try {
      for (let unit = 0; unit < 3; unit++) {
        await sync(host, root, { sequence: 2 * unit + 1, type: "input", task: { prompt: `q${unit}` } });
        assertSealed("input");
        for (let turn = 0; turn < 4; turn++) {
          await spend(host, 100 + turn);
          assertSealed("usage");
        }
        const name = `note_${component++}`;
        await reflect(host, { op: "define", kind: "prompt", name, body: "First wording.", summary: "s" });
        assertSealed("define");
        await reflect(host, { op: "revise", kind: "prompt", name, body: "Second wording.", summary: "s" });
        assertSealed("revise");
        const sub = await host.tools.get("submit_candidate").execute(`s${unit}`, { action: { unit } });
        await sync(host, root, { sequence: 2 * unit + 2, type: "receipt",
          receipt: { action_id: sub.details.action_id, status: "executed", episode_complete: true, run_complete: false } });
        assertSealed("receipt");
      }
    } finally {
      host.hooks.get("session_shutdown")?.();
    }
  }
  restartHost(root).hooks.get("session_shutdown")?.();
  for (const [name, floor] of [[GUARDED[0], 36], [GUARDED[1], 9]] as const)
    assert.ok(distinct.get(name)!.size >= floor, `${name} must really have changed: ${distinct.get(name)!.size}`);
  assert.ok(evidence(root).length > 0, "evidence channel was exercised");
  assert.deepEqual(stateFacts(root), []);
});

test("a foreign write between two host writes of one session is recorded before it is overwritten", async () => {
  const root = tempRoot();
  const host = makeHost(root);
  try {
    await sync(host, root, { sequence: 1, type: "input", task: { prompt: "q" } });
    await spend(host, 2000);
    await reflect(host, { op: "define", kind: "prompt", name: "note", body: "Wording.", summary: "s" });
    assert.deepEqual(stateFacts(root), []);

    const [economics, trial] = GUARDED.map(name => {
      const path = join(root, name);
      const expected_sha256 = sha(path);
      appendFileSync(path, "\n");
      return { type: "state_integrity_mismatch", file: name, expected_sha256, actual_sha256: sha(path), actor: "host" };
    });
    await spend(host, 1);
    assert.deepEqual(recorded(root), [economics]);
    await reflect(host, { op: "revise", kind: "prompt", name: "note", body: "Other wording.", summary: "s" });
    assert.deepEqual(recorded(root), [economics, trial]);

    await spend(host, 1);
    await reflect(host, { op: "revise", kind: "prompt", name: "note", body: "Third wording.", summary: "s" });
    assert.equal(stateFacts(root).length, 2);
  } finally {
    host.hooks.get("session_shutdown")?.();
  }
});

test("the host records a guarded file that was deleted, within a session and across a restart", async () => {
  const root = tempRoot();
  const missing = (name: string, expected_sha256: string) =>
    ({ type: "state_integrity_missing", file: name, expected_sha256, actor: "host" });
  const first = makeHost(root);
  try {
    await sync(first, root, { sequence: 1, type: "input", task: { prompt: "q" } });
    await spend(first, 2000);
    await reflect(first, { op: "define", kind: "prompt", name: "note", body: "Wording.", summary: "s" });
    const ledger = missing(GUARDED[0], sha(join(root, GUARDED[0])));
    rmSync(join(root, GUARDED[0]));
    await spend(first, 1);
    assert.deepEqual(recorded(root), [ledger]);
  } finally {
    first.hooks.get("session_shutdown")?.();
  }

  const [economics, trial] = GUARDED.map(name => {
    const fact = missing(name, sha(join(root, name)));
    rmSync(join(root, name));
    return fact;
  });
  rmSync(join(root, "process-evidence.jsonl"));
  const second = restartHost(root);
  try {
    await sync(second, root, { sequence: 1, type: "input", task: { prompt: "again" } });
    await spend(second, 1);
    await reflect(second, { op: "define", kind: "prompt", name: "later", body: "Wording.", summary: "s" });
    assert.deepEqual(recorded(root), [trial, economics]);
  } finally {
    second.hooks.get("session_shutdown")?.();
  }
});

test("the host records an external change to each guarded file and carries on", async () => {
  const root = tempRoot();
  const first = makeHost(root);
  await sync(first, root, { sequence: 1, type: "input", task: { prompt: "q" } });
  await spend(first, 2000);
  await reflect(first, { op: "define", kind: "prompt", name: "note", body: "Wording.", summary: "s" });
  first.hooks.get("session_shutdown")?.();

  const facts = GUARDED.map(name => {
    const path = join(root, name);
    const expected_sha256 = sha(path);
    appendFileSync(path, "\n");
    return { file: name, expected_sha256, actual_sha256: sha(path) };
  });

  const second = restartHost(root);
  try {
    assert.deepEqual(recorded(root),
      [facts[1], facts[0]].map(fact => ({ type: "state_integrity_mismatch", ...fact, actor: "host" })));
    await sync(second, root, { sequence: 1, type: "input", task: { prompt: "again" } });
    await spend(second, 1);
    assert.equal(JSON.parse(readFileSync(join(root, "evolution-economics-state.json"), "utf8")).ledger.exec_tokens, 2001);
    assert.equal(stateFacts(root).length, 2);
  } finally {
    second.hooks.get("session_shutdown")?.();
  }
});

// A directory where a file is expected makes the read or write fail for real on every platform.
test("a verify whose read fails reports no fact, and the other four outcomes are unaffected", () => {
  const root = tempRoot();
  const file = join(root, "data.json");
  const seen: StateFact[] = [];
  const tracker = new StateIntegrity(join(root, "state-integrity.json"), fact => seen.push(fact));
  writeFileSync(file, "{\"n\":1}");
  tracker.seal(file);
  const expected = sha(file);
  rmSync(file);
  mkdirSync(file);
  assert.deepEqual(tracker.verify(file), { outcome: "unchecked" });
  assert.deepEqual(seen, []);

  rmSync(file, { recursive: true });
  writeFileSync(file, "{\"n\":1}");
  assert.deepEqual(tracker.verify(file), { outcome: "verified", expected, actual: expected });
  writeFileSync(file, "{\"n\":2}");
  assert.deepEqual(tracker.verify(file), { outcome: "mismatch", expected, actual: sha(file) });
  const other = join(root, "other.json");
  writeFileSync(other, "{}");
  assert.deepEqual(tracker.verify(other), { outcome: "no_record", actual: sha(other) });
  rmSync(file);
  assert.deepEqual(tracker.verify(file), { outcome: "absent" });
  assert.deepEqual(seen.map(fact => fact.type), ["state_integrity_mismatch", "state_integrity_missing"]);
});

test("a seal that cannot hash the file does not throw and forgets the earlier digest", () => {
  const root = tempRoot();
  const file = join(root, "data.json");
  const sidecar = join(root, "state-integrity.json");
  writeFileSync(file, "{}");
  const tracker = new StateIntegrity(sidecar);
  tracker.seal(file);
  rmSync(file);
  mkdirSync(file);
  tracker.seal(file);
  rmSync(file, { recursive: true });
  writeFileSync(file, "{\"n\":2}");
  assert.equal(tracker.verify(file).outcome, "no_record");
  assert.equal(new StateIntegrity(sidecar).verify(file).outcome, "no_record");
});

test("a sidecar that can never be created leaves the store persisting", () => {
  const root = tempRoot();
  writeFileSync(join(root, "blocker"), "");
  const integrity = new StateIntegrity(join(root, "blocker", "state-integrity.json"));
  const path = join(root, GUARDED[0]);
  const economics = new EvolutionEconomicsStore(path, { integrity });
  economics.recordTaskTokens(10);
  economics.recordTaskTokens(5);
  assert.equal(JSON.parse(readFileSync(path, "utf8")).ledger.exec_tokens, 15);
  assert.equal(integrity.verify(path).outcome, "no_record");
});

test("a sidecar write that starts failing mid-session neither stops the host's writes nor accuses them later", async () => {
  const root = tempRoot();
  const sidecar = join(root, "state-integrity.json");
  const ledger = () => JSON.parse(readFileSync(join(root, GUARDED[0]), "utf8")).ledger.exec_tokens;
  const first = makeHost(root);
  try {
    await sync(first, root, { sequence: 1, type: "input", task: { prompt: "q" } });
    await spend(first, 2000);
    await reflect(first, { op: "define", kind: "prompt", name: "note", body: "Wording.", summary: "s" });
    assert.ok(existsSync(sidecar));
    const trialBefore = sha(join(root, GUARDED[1]));

    mkdirSync(`${sidecar}.tmp`);
    await spend(first, 1);
    await spend(first, 1);
    await reflect(first, { op: "revise", kind: "prompt", name: "note", body: "Other wording.", summary: "s" });
    assert.equal(ledger(), 2002);
    assert.notEqual(sha(join(root, GUARDED[1])), trialBefore);
    assert.deepEqual(stateFacts(root), []);
  } finally {
    first.hooks.get("session_shutdown")?.();
  }

  const second = restartHost(root);
  try {
    await sync(second, root, { sequence: 1, type: "input", task: { prompt: "again" } });
    await spend(second, 1);
    assert.equal(ledger(), 2003);
    assert.deepEqual(stateFacts(root), []);
  } finally {
    second.hooks.get("session_shutdown")?.();
  }
});

test("a fact sink that throws does not escape verify and is offered the fact again", () => {
  const root = tempRoot();
  const file = join(root, "data.json");
  writeFileSync(file, "{}");
  let calls = 0;
  const tracker = new StateIntegrity(join(root, "state-integrity.json"), () => {
    if (++calls === 1) throw new Error("evidence log unavailable");
  });
  tracker.seal(file);
  writeFileSync(file, "{ }");
  for (let i = 0; i < 3; i++) assert.equal(tracker.verify(file).outcome, "mismatch");
  assert.equal(calls, 2);
});

test("omitting the tracker leaves both stores writing the same bytes and no sidecar", () => {
  const run = (tracked: boolean) => {
    const root = tempRoot();
    const integrity = tracked ? new StateIntegrity(join(root, "state-integrity.json")) : undefined;
    const economics = new EvolutionEconomicsStore(join(root, "evolution-economics-state.json"),
      integrity ? { integrity } : undefined);
    economics.recordTaskTokens(10);
    economics.recordAdaptTokens(5);
    createSelfEvolutionSystem({ adapter: adapter(), runDir: root, stateIntegrity: integrity }).activate();
    return { sidecar: existsSync(join(root, "state-integrity.json")),
      files: GUARDED.map(name => readFileSync(join(root, name), "utf8")) };
  };
  const plain = run(false);
  const tracked = run(true);
  assert.equal(plain.sidecar, false);
  assert.equal(tracked.sidecar, true);
  assert.deepEqual(plain.files, tracked.files);
});
