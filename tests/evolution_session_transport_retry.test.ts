import assert from "node:assert/strict";
import test from "node:test";
import { runEvolutionSession, type EvolutionTool } from "../packages/cognitive-harness/src/evolution_session.ts";

const call = (name: string, arguments_: Record<string, unknown> = {}) => ({ type: "toolCall", id: name, name, arguments: arguments_ });
const reply = (...content: any[]) => ({ role: "assistant", stopReason: "toolUse", content });

function fixture(responses: any[], overrides: Partial<Parameters<typeof runEvolutionSession>[0]> = {}) {
  const events: any[] = [];
  const requests: any[] = [];
  const captured: any[] = [];
  const executed: string[] = [];
  const publish: EvolutionTool = { name: "publish", description: "publish", parameters: {}, execute: async () => {
    executed.push("publish");
    return { content: [{ type: "text", text: "committed" }], mutated: true };
  } };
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
    systemPrompt: "Review", dossier: "Evidence", tools: [publish],
    captureRequest: snapshot => captured.push(structuredClone(snapshot)),
    timeoutMs: 1000, maxRounds: 2, record: event => events.push(event), ...overrides,
  };
  return { options, events, requests, captured, executed };
}

test("one session-level retry recovers a transient stream error without executing its tool calls", async () => {
  const failed = { ...reply(call("publish", { changed: true })), stopReason: "error", errorMessage: "Stream ended without finish_reason" };
  const f = fixture([failed, reply(call("publish"), call("finish_evolution", { note: "recovered" }))]);
  const result = await runEvolutionSession(f.options);
  assert.equal(result.termination_reason, "explicit_finish");
  assert.equal(result.note, "recovered");
  assert.deepEqual(f.executed, ["publish"]);
  assert.equal(f.requests.length, 2);
  assert.deepEqual(f.captured.map(snapshot => snapshot.transport_attempt), [1, 2]);
  const retries = f.events.filter(event => event.type === "transport_retry");
  assert.equal(retries.length, 1);
  assert.match(retries[0].error, /Stream ended/);
  const unknown = f.events.filter(event => event.type === "usage" && event.incomplete);
  assert.equal(unknown.length, 1);
});

test("a second transient failure ends the review after the one retry is spent", async () => {
  const failed = { ...reply(call("publish", { changed: true })), stopReason: "error", errorMessage: "502 upstream" };
  const f = fixture([failed, failed]);
  const result = await runEvolutionSession(f.options);
  assert.equal(result.termination_reason, "error");
  assert.deepEqual(result.committed_mutations, []);
  assert.equal(f.executed.length, 0);
  assert.equal(f.requests.length, 2);
  assert.match(f.events.find(event => event.type === "error").error, /502/);
});

test("generic provider errors and caller cancellation do not consume transport recovery", async () => {
  const generic = fixture([reply(call("publish")), new Error("provider failed")]);
  const genericResult = await runEvolutionSession(generic.options);
  assert.equal(genericResult.termination_reason, "error");
  assert.equal(generic.requests.length, 2);
  assert.equal(generic.events.filter(event => event.type === "transport_retry").length, 0);

  const controller = new AbortController();
  const cancelled = fixture([new Error("503 unavailable")], { signal: controller.signal });
  const pending = runEvolutionSession(cancelled.options);
  controller.abort();
  const cancelledResult = await pending;
  assert.equal(cancelledResult.termination_reason, "abort");
  assert.equal(cancelled.requests.length, 1);
  assert.equal(cancelled.events.filter(event => event.type === "transport_retry").length, 0);
});
