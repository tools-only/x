import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createSessionDeadline } from "../packages/cognitive-harness/src/evolution_session.ts";

test("session deadline rejects a non-cooperative child and aborts transport", async () => {
  const deadline = createSessionDeadline({ timeoutMs: 15, timeoutError: () => new Error("expired") });
  try {
    await assert.rejects(deadline.run(() => new Promise(() => {})), /expired/);
    assert.equal(deadline.signal.aborted, true);
  } finally { deadline.dispose(); }
});

test("session deadline cancels from the parent and never starts an already cancelled child", async () => {
  const parent = new AbortController();
  parent.abort();
  const deadline = createSessionDeadline({ timeoutMs: 1000, signal: parent.signal });
  let started = false;
  try {
    await assert.rejects(deadline.run(async () => { started = true; }), /timed out/);
    assert.equal(started, false);
  } finally { deadline.dispose(); }
});

test("completed session disposes its timer and propagates child failures", async () => {
  const deadline = createSessionDeadline({ timeoutMs: 15 });
  assert.equal(await deadline.run(async () => 7), 7);
  await assert.rejects(deadline.run(async () => { throw Error("child failure"); }), /child failure/);
  deadline.dispose();
  await delay(30);
  assert.equal(deadline.signal.aborted, false);
});
