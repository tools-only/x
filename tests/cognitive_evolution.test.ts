import assert from "node:assert/strict";
import test from "node:test";
import { runEvolutionSession } from "../packages/cognitive-harness/src/evolution_session.ts";

test("ADAPT uses the selected model, changes multiple components, and finishes without an action tool", async () => {
  const events: any[] = [];
  const calls: any[] = [];
  const model = { id: "selected", provider: "fixture" };
  const responses = [
    { stopReason: "toolUse", usage: { input: 4, output: 2 }, content: [
      { type: "toolCall", id: "a", name: "reflect_component", arguments: { name: "finding" } },
      { type: "toolCall", id: "b", name: "reflect_component", arguments: { name: "second" } },
    ] },
    { stopReason: "toolUse", usage: { input: 5, output: 2 }, content: [
      { type: "toolCall", id: "c", name: "finish_evolution", arguments: { decision: "evolved", note: "saved" } },
    ] },
  ];
  const review = await runEvolutionSession({ model, modelRegistry: { streamSimple: (selected: any, request: any) => {
    assert.equal(selected, model);
    assert.equal(request.systemPrompt, "Review the evidence.");
    assert.deepEqual(request.tools.map((tool: any) => tool.name), ["reflect_component", "finish_evolution"]);
    return { result: async () => responses.shift() };
  } }, systemPrompt: "Review the evidence.", dossier: "public evidence", timeoutMs: 1000, maxRounds: 3, record: event => events.push(event),
  tools: [{ name: "reflect_component", description: "save", parameters: {}, execute: async args => {
    calls.push(args); return { content: [{ type: "text", text: "saved" }] };
  } }], });
  assert.deepEqual(calls, [{ name: "finding" }, { name: "second" }]);
  assert.deepEqual(review, { decision: "evolved", mutations: ["reflect_component", "reflect_component"], note: "saved",
    termination_reason: "explicit_finish", committed_mutations: ["reflect_component", "reflect_component"] });
  assert.equal(events.filter(event => event.type === "usage").length, 2);
  assert.equal(events.filter(event => event.type === "tool" && event.name === "reflect_component" && event.ok).length, 2);
});

test("ADAPT can stop without inventing a component or environment action", async () => {
  const review = await runEvolutionSession({ model: { id: "fixture" }, modelRegistry: {
    streamSimple: () => ({ result: async () => ({ stopReason: "toolUse", usage: {}, content: [
      { type: "toolCall", id: "finish", name: "finish_evolution", arguments: { decision: "evolved", note: "no reusable work" } },
    ] }) }),
  }, systemPrompt: "Review the evidence.", dossier: "receipt", tools: [], timeoutMs: 1000, maxRounds: 1, record: () => undefined });
  assert.equal(review.decision, "no_change");
  assert.deepEqual(review.mutations, []);
});

test("ADAPT retains mutations but reports an unfinished review at the round limit", async () => {
  const review = await runEvolutionSession({ model: { id: "fixture" }, modelRegistry: {
    streamSimple: () => ({ result: async () => ({ stopReason: "toolUse", usage: {}, content: [
      { type: "toolCall", id: "change", name: "reflect_component", arguments: {} },
    ] }) }),
  }, systemPrompt: "Review the evidence.", dossier: "receipt", tools: [{ name: "reflect_component", description: "change", parameters: {},
    execute: async () => ({ content: [{ type: "text", text: "saved" }] }) }],
  timeoutMs: 1000, maxRounds: 1, record: () => undefined });
  assert.equal(review.decision, "incomplete");
  assert.deepEqual(review.mutations, ["reflect_component"]);
});

test("ADAPT zero round limit permits evidence retrieval beyond three rounds", async () => {
  let rounds = 0;
  const review = await runEvolutionSession({ model: { id: "fixture" }, modelRegistry: {
    streamSimple: () => ({ result: async () => ({ stopReason: "toolUse", usage: {}, content: [
      ++rounds === 5 ? { type: "toolCall", id: "finish", name: "finish_evolution", arguments: { note: "reviewed" } }
        : { type: "toolCall", id: `read-${rounds}`, name: "read", arguments: {} },
    ] }) }),
  }, systemPrompt: "Review", dossier: "public", tools: [{ name: "read", description: "read", parameters: {},
    execute: async () => ({ content: [{ type: "text", text: "evidence" }] }) }],
  timeoutMs: 1000, maxRounds: 0, record: () => undefined });
  assert.equal(rounds, 5);
  assert.equal(review.decision, "no_change");
});

test("a protocol-only round costs no review round, but a semantic rejection does", async () => {
  const events: any[] = [];
  let rounds = 0;
  const review = await runEvolutionSession({ model: { id: "fixture" }, modelRegistry: {
    streamSimple: () => ({ result: async () => {
      rounds++;
      if (rounds === 1) return { stopReason: "toolUse", usage: {}, content: [
        { type: "toolCall", id: "fmt", name: "reflect_component", arguments: { op: "define" } },
      ] };
      if (rounds === 2) return { stopReason: "toolUse", usage: {}, content: [
        { type: "toolCall", id: "fin", name: "finish_evolution", arguments: { decision: "no_change", note: "after a format slip" } },
      ] };
      return { stopReason: "toolUse", usage: {}, content: [] };
    } }),
  }, systemPrompt: "Review", dossier: "public", tools: [{ name: "reflect_component", description: "change", parameters: {},
    execute: async () => ({ content: [{ type: "text", text: "component name is required" }], isError: true, format_error: true }) }],
  timeoutMs: 1000, maxRounds: 1, record: event => events.push(event) });
  // max_rounds is 1: the format-only round is free, so the second round still runs.
  assert.equal(rounds, 2);
  assert.equal(review.decision, "no_change");
  assert.equal(events.filter(event => event.type === "format_grace").length, 1);
});

test("exhausting the grace budget makes a repeated format slip an ordinary round", async () => {
  let rounds = 0;
  const review = await runEvolutionSession({ model: { id: "fixture" }, modelRegistry: {
    streamSimple: () => ({ result: async () => {
      rounds++;
      return { stopReason: "toolUse", usage: {}, content: [
        { type: "toolCall", id: `fmt-${rounds}`, name: "reflect_component", arguments: {} },
      ] };
    } }),
  }, systemPrompt: "Review", dossier: "public", tools: [{ name: "reflect_component", description: "change", parameters: {},
    execute: async () => ({ content: [{ type: "text", text: "component name is required" }], isError: true, format_error: true }) }],
  timeoutMs: 1000, maxRounds: 1, record: () => undefined });
  // Two free format rounds (the default grace) plus one charged round, then the budget is spent.
  assert.equal(rounds, 3);
  assert.equal(review.decision, "incomplete");
});
