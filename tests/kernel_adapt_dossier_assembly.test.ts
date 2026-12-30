import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { installPiHost, type PiHostOptions } from "../packages/cognitive-harness/src/kernel/host_pi.ts";

function host(t: TestContext, overrides: Partial<PiHostOptions> = {}) {
  const root = mkdtempSync(join(tmpdir(), "dossier-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const tools = new Map<string, any>(), commands = new Map<string, any>(), hooks = new Map<string, any>();
  installPiHost({ registerTool: (tool: any) => tools.set(tool.name, tool), on: (name: string, fn: any) => hooks.set(name, fn),
    registerCommand: (name: string, command: any) => commands.set(name, command) } as any, {
    root, adapter: {
      domainId: "dossier_test",
      describe: () => ({ taskPrompt: "", nativeTools: [{ name: "submit_candidate" }], unitName: "unit", budgets: {} }),
      onInput: (raw: any) => [{ unitId: 1, actor: "system", kind: "input", payload: { goalSummary: "task", ...raw } }],
      onReceipt: (raw: any) => [{ unitId: 1, actor: "system", kind: "receipt",
        payload: { ...(raw.receipt ?? raw), valid: (raw.receipt ?? raw).status === "executed" } }],
      closeUnit: (raw: any) => ({ unitId: 1, valid: (raw.receipt ?? raw).status === "executed", done: false,
        failures: 0, provenance: "evaluator", summary: "settled" }),
    },
    reviewPrompt: "ADAPT review", prime: [true, true, true, true], evolutionEnabled: true,
    submission: { name: "submit_candidate", detailsKey: "candidate" }, queryMarker: "## Current task query",
    workspacePolicy: { workspaceRoot, enableWorkTool: false },
    ...overrides,
  } as PiHostOptions);
  const rows = (file: string) => readFileSync(join(root, file), "utf8").trim().split("\n").map(line => JSON.parse(line));
  const append = (event: object) => appendFileSync(join(root, "public-events.jsonl"), JSON.stringify(event) + "\n");

  // Reaches an ADAPT boundary the same way the existing codeact dossier test does.
  // `script` replies per round; the default finishes immediately in one round.
  async function reviewOnce(script?: (round: number) => Array<Record<string, unknown>>) {
    append({ sequence: 1, type: "input", task: { target: "x.py" } });
    await commands.get("_cognitive_sync").handler("1");
    const action = await tools.get("submit_candidate").execute("a1", { action: { answer: "a" } });
    assert.ok(!action.isError, JSON.stringify(action));
    append({ sequence: 2, type: "receipt", receipt: { action_id: action.details.action_id, action: { answer: "a" },
      status: "executed", episode_complete: true, run_complete: false, score: 1 } });
    await commands.get("_cognitive_sync").handler("2");
    assert.equal(JSON.parse(readFileSync(join(root, "sync-2.json"), "utf8")).adapt_due, true);

    const finish = [{ type: "toolCall", id: "fin", name: "finish_evolution", arguments: { decision: "no_change", note: "done" } }];
    let delivered = "";
    let round = 0;
    await commands.get("_cognitive_adapt").handler("", { model: { id: "fixture", provider: "fixture" }, modelRegistry: {
      streamSimple: (_model: any, request: any) => {
        if (++round === 1) delivered = request.messages?.[0]?.content?.[0]?.text ?? request.messages?.[0]?.content ?? "";
        const content = script?.(round) ?? finish;
        return { result: async () => ({ stopReason: "toolUse", usage: {}, content }) };
      },
    } });
    assert.ok(delivered.length > 0, "the review must have received a dossier");
    return delivered;
  }
  return { root, rows, reviewOnce };
}

// The dossier is the ADAPT counterpart of the TASK system prompt and has the same defect V-2 named on
// the TASK side: adapt-requests.jsonl records its total size and the *names* of its sections, but no
// section has a measured size. 形态 B (737k ADAPT tokens with shown=11 / used=0) is spent here, and
// without per-section sizes neither an assembly budget nor a drop order has data to be designed against.
function assertAccountsForEverySection(record: any, delivered: string) {
  assert.ok(record, "expected an adapt_dossier_assembly record");
  // Ties the measurement to the text that actually reached the review model, not to an intermediate value.
  assert.equal(record.total_chars, delivered.length);

  const sections = record.section_chars as Record<string, number>;
  assert.ok(sections && typeof sections === "object", `expected section_chars, got ${JSON.stringify(record)}`);
  const names = Object.keys(sections);
  assert.ok(names.length > 0, "expected at least one measured section");
  for (const [name, chars] of Object.entries(sections)) {
    assert.ok(Number.isInteger(chars) && chars > 0, `section ${name} must report a positive char count, got ${chars}`);
  }
  // Sections are top-level JSON keys, so the accounting is exact rather than approximate: anything
  // other than zero means a section was missed or double-counted.
  assert.equal(record.residual_chars, 0,
    `section_chars plus JSON punctuation must account for the whole dossier: ${JSON.stringify(sections)}`);
  assert.deepEqual(names, Object.keys(JSON.parse(delivered)), "every delivered section must be measured, in order");
}

test("the compact ADAPT dossier reports its delivered size and accounts for it section by section", async t => {
  const { rows, reviewOnce } = host(t);
  const delivered = await reviewOnce();

  const record = rows("process-evidence.jsonl").findLast((event: any) => event.type === "adapt_dossier_assembly");
  assert.equal(record?.mode, "compact");
  assert.equal(record?.actor, "adapt", "the dossier is built before evolutionController is set, so the actor must be explicit");
  assert.equal(record?.boundary_sequence, 2);
  assertAccountsForEverySection(record, delivered);
});

// The dossier is capped at 12000 chars, so it cannot be where a 737k-token review goes. What is
// uncapped is the review conversation: every tool result stays in `messages` and is resent on every
// later round. Without the resent size per round, and without the pass a round belongs to, the cost
// of a review cannot be attributed to anything -- which is the measurement failure mode B needs.
test("ADAPT usage is attributable to a pass and reports the context resent on each round", async t => {
  const { rows, reviewOnce } = host(t);
  await reviewOnce(round => round === 1
    ? [{ type: "toolCall", id: "r1", name: "read_process_evidence", arguments: { source: "process", limit: 5 } }]
    : [{ type: "toolCall", id: "fin", name: "finish_evolution", arguments: { decision: "no_change", note: "done" } }]);

  const usage = rows("process-evidence.jsonl").filter((event: any) => event.type === "usage" && event.actor === "adapt" && event.round);
  assert.equal(usage.length, 2, `expected one usage record per round, got ${JSON.stringify(usage.map((u: any) => u.round))}`);
  for (const record of usage) {
    assert.equal(record.pass, 1, `usage must name its pass: ${JSON.stringify(record)}`);
    assert.ok(typeof record.reflect_track === "string" && record.reflect_track,
      `usage must name its track, otherwise rounds from different passes are indistinguishable: ${JSON.stringify(record)}`);
    assert.ok(Number.isInteger(record.prompt_chars) && record.prompt_chars > 0,
      `usage must report the context actually resent, got ${record.prompt_chars}`);
  }
  // The whole point: round 2 carries round 1's tool result as well, so the resent context grows.
  assert.ok(usage[1].prompt_chars > usage[0].prompt_chars,
    `the resent context must be observed growing across rounds: ${usage.map((u: any) => u.prompt_chars).join(" -> ")}`);

  // A tool result is counted at full size, not at the 300-char preview the trace keeps.
  const toolRecord = rows("process-evidence.jsonl").find((event: any) => event.type === "tool" && event.actor === "adapt");
  assert.ok(toolRecord, "expected an adapt tool record");
  assert.ok(Number.isInteger(toolRecord.result_chars) && toolRecord.result_chars > 0,
    `tool records must size their result, got ${JSON.stringify(toolRecord.result_chars)}`);
});

// G-FOLD. host_pi already folds older large tool results for the native_turn ADAPT path (the
// pi.on("context") branch guarded by activeAdaptTurn), but the model-driven path builds its own
// message array and never passes through that hook, so nothing bounded it: a scripted 8-round review
// sent 103,906 chars to read 21,672. The fold is lossless here because ADAPT already holds
// read_folded_output and can recover any folded result verbatim.
test("the model-driven review folds older tool results instead of resending them whole", async t => {
  const { rows, reviewOnce } = host(t, { intraEpisodeToolFold: { keepRecent: 1, minChars: 200, batchChars: 200 } } as Partial<PiHostOptions>);
  await reviewOnce(round => round >= 6
    ? [{ type: "toolCall", id: "fin", name: "finish_evolution", arguments: { decision: "no_change", note: "done" } }]
    : [{ type: "toolCall", id: `r${round}`, name: "read_process_evidence", arguments: { source: "process", limit: 50, raw: true } }]);

  const usage = rows("process-evidence.jsonl").filter((event: any) => event.type === "usage" && event.actor === "adapt" && event.round);
  assert.ok(usage.length >= 4, `expected several rounds, got ${usage.length}`);

  const fold = rows("process-evidence.jsonl").find((event: any) => event.type === "intra_episode_tool_fold");
  assert.ok(fold, "the model-driven path must reach the same fold the native_turn path uses");
  assert.ok(Array.isArray(fold.refs) && fold.refs.length > 0, `folded results must stay recoverable: ${JSON.stringify(fold)}`);
  assert.ok(fold.removed_chars > 0, `the fold must actually remove resent chars: ${JSON.stringify(fold)}`);

  // The point is the growth rate, not any single round: with only the most recent result kept whole,
  // a later round must not resend everything every earlier round pulled in.
  const pulled = rows("process-evidence.jsonl")
    .filter((event: any) => event.type === "tool" && event.actor === "adapt" && typeof event.result_chars === "number")
    .reduce((sum: number, event: any) => sum + event.result_chars, 0);
  assert.ok(usage.at(-1)!.prompt_chars < pulled,
    `the last round must no longer carry every earlier result in full: resent ${usage.at(-1)!.prompt_chars} vs ${pulled} pulled`);
});

test("the legacy ADAPT dossier is measured on the same terms", async t => {
  const { rows, reviewOnce } = host(t, { dossierMode: "legacy" } as Partial<PiHostOptions>);
  const delivered = await reviewOnce();

  const record = rows("process-evidence.jsonl").findLast((event: any) => event.type === "adapt_dossier_assembly");
  assert.equal(record?.mode, "legacy");
  assertAccountsForEverySection(record, delivered);
});
