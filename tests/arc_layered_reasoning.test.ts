import { strict as assert } from "node:assert";
import { test } from "node:test";
import { SettledReasoningProjection } from "../demo/arc_layered_reasoning.ts";

function exchange(id: string, action = false, extra: Record<string, unknown> = {}) {
  return [
    { role: "assistant", stopReason: "toolUse", content: [{ type: "thinking", thinking: "x".repeat(5000), ...extra }, { type: "toolCall", id, name: "python" }] },
    { role: "toolResult", toolCallId: id, details: { acted: action ? { executed: 1 } : null }, content: [{ type: "text", text: "ok" }] },
  ];
}

test("settled reasoning advances only at a new action and protects two exchanges", () => {
  const projection = new SettledReasoningProjection();
  const history = [...exchange("a"), ...exchange("b"), ...exchange("c"), ...exchange("d", true), ...exchange("e")];
  const result = projection.project(history, 10000);
  assert.equal(result.removedChars, 10000);
  assert.equal(result.messages[0].content.length, 1);
  assert.equal(result.messages[6].content.length, 2);
  assert.equal(history[0].content.length, 2);
  assert.deepEqual(projection.project(history, 10000).messages, result.messages);
  const appended = [...history, ...exchange("f")];
  assert.equal(projection.project(appended, 1).removedChars, 0);
  const next = [...appended, ...exchange("g", true), ...exchange("h")];
  assert.ok(projection.project(next, 1).removedChars > 0);
});

test("failed, unpaired and signed reasoning remains intact", () => {
  const projection = new SettledReasoningProjection();
  const bad = exchange("bad"); bad[1].isError = true;
  const signed = exchange("signed", false, { thinkingSignature: "signature" });
  const history = [...bad, ...signed, ...exchange("a"), ...exchange("b"), ...exchange("c", true), ...exchange("d")];
  const output = projection.project(history, 1).messages;
  assert.equal(output[0].content.length, 2);
  assert.equal(output[2].content.length, 2);
  assert.equal(output[4].content.length, 1);
});



test("Pi Chat Completions serialization preserves tool pairing after projection", async () => {
  const { convertMessages } = await import("../node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js");
  const model: any = { id: "qwen3.8-27b", provider: "az", api: "openai-completions", reasoning: true, input: ["text"], contextWindow: 100000, maxTokens: 4096 };
  const compat: any = { supportsMidConvoSystemMessages: false, supportsMidConvoToolAdditions: false, requiresAssistantAfterToolResult: false, requiresThinkingAsText: false, requiresReasoningContentOnAssistantMessages: false, supportsDeveloperRole: false };
  const messages: any[] = [{ role: "user", content: [{ type: "text", text: "start" }], timestamp: 1 }];
  for (let i = 0; i < 5; i++) {
    const [assistant, result] = exchange(`t${i}`, i === 3, { thinkingSignature: "reasoning_content" });
    Object.assign(assistant, { api: model.api, provider: model.provider, model: model.id, timestamp: i + 2, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
    assistant.content[1].arguments = { code: "x" };
    Object.assign(result, { toolName: "python", isError: false, timestamp: i + 3 });
    messages.push(assistant, result);
  }
  const projected = new SettledReasoningProjection().project(messages, 10000).messages;
  const serialized = convertMessages(model, { messages: projected }, compat);
  assert.equal(serialized[1].role, "assistant");
  assert.equal(serialized[1].reasoning_content, undefined);
  assert.equal(serialized[1].tool_calls[0].id, "t0");
  assert.equal(serialized[2].role, "tool");
  assert.equal(serialized[2].tool_call_id, "t0");
  assert.ok(serialized[5].reasoning_content);
});


test("older plaintext signatures are projected while signed and recent blocks survive", () => {
  const projection = new SettledReasoningProjection();
  const history = [
    ...exchange("a", false, { thinkingSignature: "reasoning" }),
    ...exchange("signed", false, { thinkingSignature: "reasoning", signature: "opaque" }),
    ...exchange("b", false, { thinkingSignature: "thought" }),
    ...exchange("c"), ...exchange("act", true), ...exchange("latest"),
  ];
  const result = projection.project(history, 1);
  assert.equal(result.messages[0].content.length, 1);
  assert.equal(result.messages[2].content.length, 2);
  assert.equal(result.messages[4].content.length, 1);
  assert.equal(result.messages[8].content.length, 2);
});

test("incomplete exchanges and zero-execution receipts do not advance the anchor", () => {
  const projection = new SettledReasoningProjection();
  const a = exchange("a");
  const incomplete = exchange("partial");
  incomplete[0].content.push({ type: "toolCall", id: "missing", name: "python" });
  const zero = exchange("zero");
  zero[1].details = { acted: { executed: 0 } };
  const prefix = [...a, ...incomplete, ...zero, ...exchange("b"), ...exchange("c")];
  assert.equal(projection.project(prefix, 1).removedChars, 0);
  const after = [...prefix, ...exchange("action", true), ...exchange("later")];
  const projected = projection.project(after, 1);
  assert.equal(projected.messages[0].content.length, 1);
  assert.equal(projected.messages[2].content.length, 3);
});
