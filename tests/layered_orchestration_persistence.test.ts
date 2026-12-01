import assert from "node:assert/strict";
import test from "node:test";
import { createPolicyPersistence } from "../demo/layered_orchestration_persistence.ts";

test("Pi-shaped session entries preserve atomic records and reject stale writers", () => {
  const entries: unknown[] = [];
  const store = createPolicyPersistence({
    entries: () => entries,
    append: (customType, data) => entries.push({ type: "custom", customType, data }),
  });
  assert.equal(store.load(), null);
  // The adapter owns the envelope/CAS; coordinator owns policy validation.
  const record = { revision: 1, eventId: 4, state: { counter: 2 } } as any;
  store.commit(0, record);
  assert.deepEqual(store.load(), record);
  assert.throws(() => store.commit(0, { ...record, revision: 2 }), /revision|CAS/);
  const loaded = store.load()!;
  loaded.state = null;
  assert.deepEqual(store.load()?.state, { counter: 2 });
});

test("corrupt terminal entry fails closed rather than recovering an older record", () => {
  const entries: unknown[] = [];
  const store = createPolicyPersistence({ entries: () => entries, append: (customType, data) => entries.push({ type: "custom", customType, data }) });
  store.commit(0, { revision: 1 } as any);
  entries.push({ type: "custom", customType: "layered-orchestration-state", data: { partial: true } });
  assert.throws(() => store.load(), /corrupt|integrity/);
});
