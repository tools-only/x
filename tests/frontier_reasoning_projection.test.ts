import test from "node:test";
import assert from "node:assert/strict";
import { projectServeHistory as projectFrontierHistory, type ServeMessage as FrontierMessage } from "../packages/cognitive-harness/src/kernel/reasoning_projection.ts";

test("valid cycles batch-project plaintext while preserving canonical, recent and failed work", () => {
  const history: FrontierMessage[] = [];
  for (let index = 0; index < 5; index++) {
    history.push({ role: "assistant", content: `decision ${index}`, cycle_id: `cycle-${index}`,
      reasoning: "draft".repeat(3000) });
    history.push({ role: "user", content: "receipt", cycle_id: `cycle-${index}` });
    history.push({ role: "cycleResult", content: "scored", cycle_id: `cycle-${index}`, valid: index !== 1, executed: 1 });
  }
  history.push({ role: "assistant", content: "pending", cycle_id: "pending", thinking: "pending draft" });
  const canonical = JSON.stringify(history);
  const result = projectFrontierHistory(history);
  assert.equal(result.messages[0].reasoning, undefined);
  assert.ok(result.messages.find(message => message.content === "decision 1")?.reasoning);
  assert.ok(result.messages.find(message => message.content === "decision 3")?.reasoning);
  assert.ok(result.messages.at(-1)?.thinking);
  assert.equal(JSON.stringify(history), canonical);
  assert.equal(result.metrics.removedChars, 30000);
  assert.deepEqual(projectFrontierHistory(history, result.state).messages, result.messages);
});

test("signed blocks stay intact and projection waits for a batch threshold", () => {
  const history: FrontierMessage[] = [];
  for (let index = 0; index < 4; index++) {
    history.push({ role: "assistant", content: "visible", cycle_id: String(index), reasoning_content: "draft" });
    history.push({ role: "cycleResult", content: "ok", cycle_id: String(index), valid: true, executed: 1 });
  }
  history[0].signature = "protected";
  const below = projectFrontierHistory(history);
  assert.equal(below.metrics.removedChars, 0);
  const projected = projectFrontierHistory(history, {}, true, 1);
  assert.equal(projected.messages[0].reasoning_content, "draft");
  assert.equal(projected.messages[2].reasoning_content, undefined);
  assert.equal(projected.metrics.protectedChars, 5);
});

test("settled submission views retain decisions without rewriting canonical code or signed payloads", () => {
  const history: FrontierMessage[] = [];
  for (let index = 0; index < 4; index++) {
    history.push({ role: "assistant", content: "full candidate source", settled_content: "decision: test B", cycle_id: String(index),
      thinking: "draft".repeat(3000), ...(index === 1 ? { encrypted_content: "opaque" } : {}) });
    history.push({ role: "cycleResult", content: "ok", cycle_id: String(index), valid: true, executed: 1 });
  }
  const result = projectFrontierHistory(history);
  assert.equal(result.messages[0].content, "decision: test B");
  assert.equal(result.messages[2].content, "full candidate source");
  assert.equal(result.messages[2].encrypted_content, "opaque");
  assert.equal(history[0].content, "full candidate source");
  assert.ok(result.messages.every(message => !("settled_content" in message) && !("cycle_id" in message)));
  assert.equal(projectFrontierHistory(history, result.state, false).messages[0].thinking, history[0].thinking);
});

test("settled candidate sources leave the prompt after two passes even without reasoning projection", () => {
  const history: FrontierMessage[] = [];
  for (let index = 0; index < 5; index++) {
    history.push({ role: "assistant", content: `full source ${index}`, settled_content: `candidate ${index}`,
      cycle_id: `cycle-${index}` });
    history.push({ role: "cycleResult", content: `scored ${index}`, cycle_id: `cycle-${index}`,
      valid: true, executed: 1 });
  }
  const projected = projectFrontierHistory(history, {}, false);
  assert.equal(projected.messages[0].content, "candidate 0");
  assert.equal(projected.messages[4].content, "candidate 2");
  assert.equal(projected.messages[6].content, "full source 3");
  assert.equal(history[0].content, "full source 0");
  assert.equal(projected.metrics.removedChars, 0);
});

test("failed candidates share a cycle but old sources still retire after scoring", () => {
  const history: FrontierMessage[] = [];
  for (let index = 0; index < 5; index++) {
    history.push({ role: "assistant", content: `source ${index}`, settled_content: `attempt ${index}`,
      cycle_id: "retry-1", reasoning: `uncertainty ${index}` });
    history.push({ role: "cycleResult", content: `invalid ${index}`, cycle_id: "retry-1",
      valid: false, executed: 0 });
  }
  const projected = projectFrontierHistory(history, {}, true);
  assert.equal(projected.messages[0].content, "attempt 0");
  assert.equal(projected.messages[4].content, "attempt 2");
  assert.equal(projected.messages[6].content, "source 3");
  assert.equal(projected.messages[0].reasoning, "uncertainty 0");
  assert.equal(projected.metrics.removedChars, 0);
});

test("observation and invalid receipts do not advance the anchor; warnings count distinct valid anchors", () => {
  const history: FrontierMessage[] = [];
  let state = {};
  for (let index = 0; index < 6; index++) {
    history.push({ role: "assistant", content: "visible", cycle_id: String(index), thinking: "draft".repeat(4000), signature: "signed" });
    history.push({ role: "cycleResult", content: "ok", cycle_id: String(index), valid: true, executed: 1 });
    const result = projectFrontierHistory(history, state);
    state = result.state;
  }
  const before = projectFrontierHistory(history, state);
  assert.equal(before.metrics.warning, "settled_reasoning_projection_noop");
  history.push({ role: "cycleResult", content: "observation", cycle_id: "observation", valid: true, executed: 0 });
  history.push({ role: "cycleResult", content: "invalid", cycle_id: "invalid", valid: false, executed: 1 });
  assert.deepEqual(projectFrontierHistory(history, state).state, before.state);
});

test("large failed-cycle retired submissions strip older reasoning while keeping last two scored attempts", () => {
  const history: FrontierMessage[] = [];
  for (let index = 0; index < 5; index++) {
    history.push({ role: "assistant", content: "", cycle_id: "retry-1", reasoning_content: "pre-" + "x".repeat(3000) });
    history.push({ role: "user", content: "retry", cycle_id: "retry-1" });
    history.push({ role: "assistant", content: `source ${index}`, settled_content: `attempt ${index}`,
      cycle_id: "retry-1", reasoning_content: "tail-" + "y".repeat(3000) });
    history.push({ role: "cycleResult", content: `invalid ${index}`, cycle_id: "retry-1", valid: false, executed: 0 });
  }
  const projected = projectFrontierHistory(history, {}, true);
  assert.equal(projected.messages[0].reasoning_content, undefined);
  assert.equal(projected.messages[2].reasoning_content, undefined);
  assert.equal(projected.messages[2].content, "attempt 0");
  // Last two scored submissions (indices 12..19 -> 14 and 18 in history) keep their reasoning intact.
  const assistantMessages = projected.messages.filter(msg => msg.role === "assistant");
  assert.ok(assistantMessages.at(-1)?.reasoning_content);
  assert.ok(assistantMessages.at(-3)?.reasoning_content);
  assert.ok(projected.metrics.removedChars >= 18000);
});
