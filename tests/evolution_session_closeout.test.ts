import assert from "node:assert/strict";
import test from "node:test";
import { runEvolutionSession, type EvolutionTool } from "../packages/cognitive-harness/src/evolution_session.ts";

const call = (name: string, arguments_: Record<string, unknown> = {}) => ({ type: "toolCall", id: name, name, arguments: arguments_ });
const reply = (...content: any[]) => ({ role: "assistant", stopReason: "toolUse", content });
test("nested research receives the parent review cancellation signal", async () => {
  const controller = new AbortController();
  let childCancelled = false;
  const f = fixture([reply(call("research"))], { signal: controller.signal, tools: [{
    name: "research", description: "research", parameters: {},
    execute: async (_args, signal) => {
      assert.ok(signal);
      signal.addEventListener("abort", () => { childCancelled = true; }, { once: true });
      controller.abort();
      return { content: [{ type: "text", text: "cancelled" }], isError: true };
    },
  }] });
  const result = await runEvolutionSession(f.options);
  assert.equal(childCancelled, true);
  assert.equal(result.termination_reason, "abort");
  assert.equal(f.requests.length, 1);
});
function fixture(responses: any[], overrides: Partial<Parameters<typeof runEvolutionSession>[0]> = {}) {
  const events: any[] = [];
  const requests: any[] = [];
  const executed: string[] = [];
  const tool = (name: string, mutated = false): EvolutionTool => ({ name, description: name, parameters: {}, execute: async () => {
    executed.push(name);
    return { content: [{ type: "text", text: "ok" }], mutated };
  } });
  const options: Parameters<typeof runEvolutionSession>[0] = {
    model: { id: "scripted", provider: "fixture" },
    modelRegistry: { streamSimple: (_model: any, request: any) => {
      requests.push(structuredClone(request));
      return { result: async () => {
        const response = responses.shift();
        if (!response) throw new Error("unexpected extra provider round");
        if (response instanceof Error) throw response;
        return response;
      } };
    } },
    systemPrompt: "Review", dossier: "Evidence", tools: [tool("read"), tool("publish", true)],
    timeoutMs: 1000, maxRounds: 2, record: event => events.push(event), ...overrides,
  };
  return { options, events, requests, executed };
}

test("termination distinguishes explicit finish, text exit, and round exhaustion while retaining commits", async () => {
  for (const [last, reason, decision, note] of [
    [reply(call("finish_evolution", { note: "done", mutations: ["invented"] })), "explicit_finish", "evolved", "done"],
    [reply({ type: "text", text: "stopping" }), "text_exit", "incomplete", "stopping"],
    [reply(call("read")), "round_budget", "incomplete", ""],
  ] as const) {
    const f = fixture([reply(call("publish")), last]);
    const result = await runEvolutionSession(f.options);
    assert.equal(result.termination_reason, reason);
    assert.equal(result.decision, decision);
    assert.equal(result.note, note);
    assert.deepEqual(result.mutations, ["publish"]);
    assert.deepEqual(result.committed_mutations, ["publish"]);
    assert.deepEqual(f.events.at(-1), { type: "finish", ...result });
    assert.equal(f.requests.length, 2);
  }
});

test("finish seals the reply: later calls are rejected rather than silently mutating", async () => {
  for (const before of [false, true]) {
    const f = fixture([reply(
      ...(before ? [call("publish")] : []),
      call("finish_evolution", { note: "first", next_experiment: { hypothesis: "h", test: "t", expected: "e" } }),
      call("publish"), call("read"), call("finish_evolution", { note: "second" }),
    )]);
    const result = await runEvolutionSession(f.options);
    assert.deepEqual(f.executed, before ? ["publish"] : []);
    assert.equal(result.decision, before ? "evolved" : "no_change");
    assert.equal(result.note, "first");
    assert.equal(result.next_experiment?.hypothesis, "h");
    assert.equal(result.termination_reason, "explicit_finish");
    assert.equal(f.requests.length, 1);
    const rejected = f.events.filter(event => event.type === "tool" && !event.ok);
    assert.deepEqual(rejected.map(event => event.name), ["publish", "read", "finish_evolution"]);
    for (const event of rejected) assert.match(event.result.content[0].text, /not executed.*finish_evolution/);
  }
});

test("provider error and aborted replies retain commits but never close the review", async () => {
  for (const [response, reason] of [
    [new Error("provider failed"), "error"],
    [{ ...reply(call("finish_evolution")), stopReason: "error" }, "error"],
    [{ ...reply(call("finish_evolution")), stopReason: "aborted" }, "abort"],
  ] as const) {
    const f = fixture([reply(call("publish")), response]);
    const result = await runEvolutionSession(f.options);
    assert.equal(result.termination_reason, reason);
    assert.equal(result.decision, "incomplete");
    assert.deepEqual(result.committed_mutations, ["publish"]);
    assert.equal(f.events.find(event => event.type === "error").timed_out, false);
  }
});

test("deadline timeout and caller abort have distinct causes without an extra request", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const mode of ["timeout", "abort", "pre_aborted"] as const) {
    const controller = new AbortController();
    if (mode === "pre_aborted") controller.abort();
    let requests = 0;
    const f = fixture([], { signal: controller.signal, modelRegistry: {
      streamSimple: () => { requests++; return { result: () => new Promise(() => {}) }; },
    } });
    const pending = runEvolutionSession(f.options);
    if (mode === "timeout") {
      t.mock.timers.tick(1000);
      controller.abort(); // The first cancellation source must win.
    } else controller.abort();
    const result = await pending;
    assert.equal(result.termination_reason, mode === "timeout" ? "timeout" : "abort");
    assert.equal(result.decision, "incomplete");
    assert.deepEqual(result.committed_mutations, []);
    assert.equal(requests, mode === "pre_aborted" ? 0 : 1);
    const errorEvent = f.events.find(event => event.type === "error");
    assert.equal(errorEvent.timed_out, mode === "timeout");
    assert.match(errorEvent.error, mode === "timeout" ? /timed out/ : /aborted/);
  }
});

test("cancellation during the last mutation retains its receipt and reports cancellation, not budget", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const reason of ["abort", "timeout"] as const) {
    const controller = new AbortController();
    const f = fixture([reply(call("publish"))], { maxRounds: 1, signal: controller.signal, tools: [{
      name: "publish", description: "publish", parameters: {}, execute: async () => {
        if (reason === "abort") controller.abort(); else t.mock.timers.tick(1000);
        return { content: [{ type: "text", text: "committed" }], mutated: true };
      },
    }] });
    const result = await runEvolutionSession(f.options);
    assert.equal(result.termination_reason, reason);
    assert.equal(result.decision, "incomplete");
    assert.deepEqual(result.committed_mutations, ["publish"]);
    assert.equal(f.events.find(event => event.type === "tool").ok, true);
  }
});

test("publishing on the sole round is committed but incomplete and does not buy a finish round", async () => {
  const f = fixture([reply(call("publish"))], { maxRounds: 1 });
  const result = await runEvolutionSession(f.options);
  assert.equal(result.termination_reason, "round_budget");
  assert.equal(result.decision, "incomplete");
  assert.deepEqual(result.committed_mutations, ["publish"]);
  assert.equal(f.requests.length, 1);
});

test("committed mutations exclude failed publishes and retain explicitly reported partial commits", async () => {
  const f = fixture([reply(call("reflect_component"), call("partial"), call("finish_evolution", { mutations: ["invented"] }))], {
    tools: [
      { name: "reflect_component", description: "reject", parameters: {}, execute: async () => ({ content: [], isError: true }) },
      { name: "partial", description: "partial commit", parameters: {}, execute: async () => ({ content: [], isError: true, mutated: true }) },
    ],
  });
  const result = await runEvolutionSession(f.options);
  assert.equal(result.decision, "evolved");
  assert.deepEqual(result.committed_mutations, ["partial"]);
  assert.deepEqual(result.mutations, ["partial"]);
});

test("final-round guidance requests publish then finish, without adding a closeout round", async () => {
  const f = fixture([reply(call("read")), reply(call("publish"), call("finish_evolution", { note: "saved" }))]);
  const result = await runEvolutionSession(f.options);
  const finalInput = JSON.stringify(f.requests[1].messages);
  assert.match(finalInput, /publish via reflect_component if needed, then call finish_evolution/);
  assert.match(finalInput, /same reply/);
  assert.match(finalInput, /publishing alone leaves the review incomplete/);
  assert.equal(f.requests.length, 2);
  assert.equal(result.decision, "evolved");
});
