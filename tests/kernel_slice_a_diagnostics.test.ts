import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runEvolutionSession } from "../packages/cognitive-harness/src/evolution_session.ts";
import { installPiHost, type PiHostOptions } from "../packages/cognitive-harness/src/kernel/host_pi.ts";

function makeHost(overrides: Partial<PiHostOptions> & { root: string; workspaceRoot?: string }) {
  const tools = new Map<string, any>();
  const hooks = new Map<string, any>();
  const commands = new Map<string, any>();
  const pi: any = {
    registerTool: (tool: any) => tools.set(tool.name, tool),
    on: (name: string, fn: any) => hooks.set(name, fn),
    registerCommand: (name: string, command: any) => commands.set(name, command),
  };
  const { root, workspaceRoot, ...rest } = overrides;
  const options: PiHostOptions = {
    root,
    adapter: {
      domainId: "slice_a_test",
      describe: () => ({ taskPrompt: "", nativeTools: [{ name: "submit_candidate" }], unitName: "unit", budgets: {} }),
      onInput: (raw: any) => [{ unitId: 1, actor: "system", kind: "input", payload: { goalSummary: "task", ...raw } }],
      onReceipt: (raw: any) => [{
        unitId: 1,
        actor: "system",
        kind: "receipt",
        payload: { ...(raw.receipt ?? raw), valid: (raw.receipt ?? raw).status === "executed" },
      }],
      closeUnit: (raw: any) => ({
        unitId: 1,
        valid: (raw.receipt ?? raw).status === "executed",
        done: false,
        failures: 0,
        provenance: "evaluator",
        summary: "settled",
      }),
    },
    reviewPrompt: "ADAPT review",
    prime: [true, true, true, true],
    evolutionEnabled: false,
    submission: { name: "submit_candidate", detailsKey: "candidate" },
    queryMarker: "## Current task query",
    ...(workspaceRoot ? { workspacePolicy: { workspaceRoot } } : {}),
    ...rest,
  };
  installPiHost(pi, options);
  return { tools, hooks, commands };
}

test("runEvolutionSession appends adapt_budget warnings on the last 2 rounds", async () => {
  const capturedMessages: any[][] = [];
  let callIndex = 0;
  const modelRegistry = {
    streamSimple: (_model: any, input: any) => ({
      result: async () => {
        capturedMessages.push(JSON.parse(JSON.stringify(input.messages)));
        callIndex++;
        return {
          role: "assistant",
          stopReason: "toolUse",
          usage: { input: 10, output: 5 },
          content: [{ type: "toolCall", id: `c${callIndex}`, name: "read_more", arguments: {} }],
        };
      },
    }),
  };
  const result = await runEvolutionSession({
    modelRegistry,
    model: { id: "mock", provider: "mock" },
    systemPrompt: "review",
    dossier: "{}",
    maxRounds: 4,
    timeoutMs: 10_000,
    tools: [{
      name: "read_more",
      description: "read",
      parameters: { type: "object", properties: {} },
      execute: async () => ({ content: [{ type: "text", text: "evidence chunk" }] }),
    }],
    record: () => undefined,
  });
  assert.equal(result.decision, "incomplete");
  assert.equal(capturedMessages.length, 4);

  const lastText = (msgs: any[]) => {
    const toolMsg = msgs.at(-1);
    return Array.isArray(toolMsg?.content) ? toolMsg.content.map((p: any) => p.text ?? "").join("") : "";
  };
  assert.doesNotMatch(lastText(capturedMessages[1]), /adapt_budget:/);
  assert.match(lastText(capturedMessages[2]), /\[adapt_budget: 2\/4 rounds left; wrap up evidence reads and act or call finish_evolution\]/);
  assert.match(lastText(capturedMessages[3]), /\[adapt_budget: FINAL round \(4\/4\) next; publish via reflect_component if needed, then call finish_evolution after all other tool calls in the same reply; publishing alone leaves the review incomplete\]/);
});

test("tool_result warns proportionally at 5/25, preserves 3/5, and warns when wall clock is tight", async () => {
  const root25 = mkdtempSync(join(tmpdir(), "slice-a-25-"));
  const ws25 = join(root25, "ws");
  mkdirSync(ws25, { recursive: true });
  const h25 = makeHost({
    root: root25,
    workspaceRoot: ws25,
    workspacePolicy: { workspaceRoot: ws25, enableWorkTool: false, enablePythonTool: false, maxToolCallsPerUnit: 25 },
  });
  for (let i = 1; i <= 19; i++) {
    await h25.hooks.get("tool_call")({ toolName: "bash", input: { command: `echo ${i}` } });
  }
  // 6 remaining out of 25 -> silent
  assert.equal(await h25.hooks.get("tool_result")({ toolName: "bash", content: [{ type: "text", text: "ok" }] }), undefined);
  // 5 remaining out of 25 -> warn
  await h25.hooks.get("tool_call")({ toolName: "bash", input: { command: "echo 20" } });
  const warn25 = await h25.hooks.get("tool_result")({ toolName: "bash", content: [{ type: "text", text: "ok" }] });
  assert.match(warn25?.content?.at(-1)?.text ?? "", /\[budget: 5\/25 unit turns left; wrap up edits and call submit_candidate\]/);

  const rootWall = mkdtempSync(join(tmpdir(), "slice-a-wall-"));
  const wsWall = join(rootWall, "ws");
  mkdirSync(wsWall, { recursive: true });
  const hWall = makeHost({
    root: rootWall,
    workspaceRoot: wsWall,
    controlBudgets: { maxWallMs: 60_000 },
    workspacePolicy: { workspaceRoot: wsWall, enableWorkTool: false, enablePythonTool: false, maxToolCallsPerUnit: 25 },
  });
  await hWall.hooks.get("tool_call")({ toolName: "bash", input: { command: "echo 1" } });
  const warnWall = await hWall.hooks.get("tool_result")({ toolName: "bash", content: [{ type: "text", text: "ok" }] });
  assert.match(warnWall?.content?.at(-1)?.text ?? "", /wall_left_s=\d+s; wrap up edits and call submit_candidate/);
});

test("continuity-state episodic.episodesRef points to existing episode-index.json", async () => {
  const root = mkdtempSync(join(tmpdir(), "slice-a-ep-"));
  const ws = join(root, "ws");
  mkdirSync(ws, { recursive: true });
  const { tools, commands } = makeHost({ root, workspaceRoot: ws });
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 1, type: "input", task: { target: "x.py" } }) + "\n");
  await commands.get("_cognitive_sync").handler("1");
  const sub = await tools.get("submit_candidate").execute("s1", { action: { answer: "v1" } });
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({
    sequence: 2,
    type: "receipt",
    receipt: { action_id: sub.details.action_id, status: "executed", valid: true, score: 1.0, episode_complete: true },
  }) + "\n");
  await commands.get("_cognitive_sync").handler("2");

  const continuity = JSON.parse(readFileSync(join(root, "continuity-state.json"), "utf8"));
  const ref: string = continuity?.episodic?.episodesRef ?? "";
  assert.ok(ref.endsWith("episode-index.json"), `expected episodesRef to point to episode-index.json, got ${ref}`);
  assert.equal(existsSync(ref), true, `episodesRef target must exist on disk: ${ref}`);
  assert.equal(existsSync(join(root, "episodes.json")), false, "unused episodes.json should not be created");
});

test("intra-episode tool fold batches older large outputs while keeping recent outputs and KV-cache stability", async () => {
  const root = mkdtempSync(join(tmpdir(), "slice-a-fold-"));
  const ws = join(root, "ws");
  mkdirSync(ws, { recursive: true });
  const { hooks, commands } = makeHost({
    root,
    workspaceRoot: ws,
    intraEpisodeToolFold: { enabled: true, keepRecent: 2, minChars: 500, batchChars: 1500 },
  });
  const contextHook = hooks.get("context");
  const makeToolMsg = (id: string, tag: string) => ({
    role: "toolResult",
    toolCallId: id,
    toolName: "bash",
    isError: false,
    content: [{ type: "text", text: `HEAD_${tag}_` + "x".repeat(960) + `_TAIL_${tag}` }],
  });
  const msgs = [
    { role: "user", content: "## Current task query\nrun bench" },
    makeToolMsg("t1", "ONE"),
    makeToolMsg("t2", "TWO"),
    makeToolMsg("t3", "THREE"),
    makeToolMsg("t4", "FOUR"),
  ];
  // 2 older eligible (2 * ~980 >= 1500) -> triggers batch fold of t1, t2; t3, t4 stay verbatim.
  const firstPass = contextHook({ messages: msgs });
  assert.ok(firstPass?.messages);
  assert.match(firstPass.messages[1].content[0].text, /folded \d+ chars of older bash output/);
  assert.match(firstPass.messages[1].content[0].text, /^HEAD_ONE_/);
  assert.match(firstPass.messages[1].content[0].text, /_TAIL_ONE$/);
  assert.equal(firstPass.messages[1].toolCallId, "t1");
  assert.match(firstPass.messages[2].content[0].text, /folded \d+ chars of older bash output/);
  assert.equal(firstPass.messages[3].content[0].text, msgs[3].content[0].text);
  assert.equal(firstPass.messages[4].content[0].text, msgs[4].content[0].text);

  const foldedT1 = firstPass.messages[1].content[0].text;
  const foldedT2 = firstPass.messages[2].content[0].text;

  // Add t5 -> only 1 newly eligible (t3, ~980 < 1500) -> hysteresis keeps t3 verbatim & t1/t2 byte-identical.
  const msgs5 = [...msgs, makeToolMsg("t5", "FIVE")];
  const secondPass = contextHook({ messages: msgs5 });
  assert.ok(secondPass?.messages);
  assert.equal(secondPass.messages[1].content[0].text, foldedT1);
  assert.equal(secondPass.messages[2].content[0].text, foldedT2);
  assert.equal(secondPass.messages[3].content[0].text, msgs5[3].content[0].text);
  assert.equal(secondPass.messages[4].content[0].text, msgs5[4].content[0].text);
  assert.equal(secondPass.messages[5].content[0].text, msgs5[5].content[0].text);

  // Add t6 -> 2 newly eligible (t3, t4: ~1960 >= 1500) -> second batch folds t3, t4; t5, t6 stay verbatim.
  const msgs6 = [...msgs5, makeToolMsg("t6", "SIX")];
  const thirdPass = contextHook({ messages: msgs6 });
  assert.ok(thirdPass?.messages);
  assert.equal(thirdPass.messages[1].content[0].text, foldedT1);
  assert.equal(thirdPass.messages[2].content[0].text, foldedT2);
  assert.match(thirdPass.messages[3].content[0].text, /folded \d+ chars of older bash output/);
  assert.match(thirdPass.messages[4].content[0].text, /folded \d+ chars of older bash output/);
  assert.equal(thirdPass.messages[5].content[0].text, msgs6[5].content[0].text);
  assert.equal(thirdPass.messages[6].content[0].text, msgs6[6].content[0].text);

  // Confirm folding events logged to process-evidence.jsonl.
  const foldLogs = readFileSync(join(root, "process-evidence.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map(line => JSON.parse(line))
    .filter(ev => ev.type === "intra_episode_tool_fold");
  assert.equal(foldLogs.length, 2);
  assert.equal(foldLogs[0].folded_count, 2);
  assert.equal(foldLogs[1].folded_count, 2);

  // Sync a new input -> foldedToolCallIds resets cleanly.
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 1, type: "input", task: { target: "x.py" } }) + "\n");
  await commands.get("_cognitive_sync").handler("1");
  const afterReset = contextHook({ messages: [msgs[0], makeToolMsg("t1", "ONE"), makeToolMsg("t2", "TWO")] });
  assert.equal(afterReset, undefined);
});
