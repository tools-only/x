import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { LayeredComponents } from "../demo/arc_layered_components.ts";
const format = "loop-policy-ts-v1" as const;
const fresh = () => { const root = mkdtempSync(join(tmpdir(), "policy-source-")); return { root, store: new LayeredComponents(root) }; };

test("TS source versions use byte limits and restore their format", () => {
  const { store } = fresh();
  const source = "//" + "界".repeat(4095) + "x"; // 12288 UTF-8 bytes
  const a = store.reflect("define", "orchestration", "policy", source, "", undefined, undefined, { format });
  assert.equal(a.format, format);
  assert.throws(() => store.reflect("revise", "orchestration", "policy", source + "x", "", undefined, undefined, { format }), /12288/);
  store.reflect("revise", "orchestration", "policy", "legacy");
  assert.equal(store.current("orchestration", "policy")?.format, undefined);
  const restored = store.reflect("restore", "orchestration", "policy", undefined, "", 1);
  assert.equal(restored.format, format);
  assert.equal(restored.hash, a.hash);
  assert.equal(store.reflect("retire", "orchestration", "policy").format, format);
});

test("legacy hashes remain unchanged and source format is integrity protected", () => {
  const { root, store } = fresh();
  const a = store.reflect("define", "orchestration", "policy", "source");
  assert.equal(a.hash, createHash("sha256").update("source").digest("hex"));
  const b = store.reflect("revise", "orchestration", "policy", "source", "", undefined, undefined, { format });
  assert.notEqual(b.hash, a.hash);
  const path = join(root, "orchestration", "policy", "v2.json");
  const saved = JSON.parse(readFileSync(path, "utf8"));
  delete saved.format;
  writeFileSync(path, JSON.stringify(saved));
  assert.throws(() => store.read("orchestration", "policy", 2), /integrity/);
});

test("source format is only valid for orchestration and legacy limit is retained", () => {
  const { store } = fresh();
  assert.throws(() => store.reflect("define", "prompt", "policy", "body", "", undefined, undefined, { format }), /format/);
  assert.throws(() => store.reflect("define", "orchestration", "policy", "x".repeat(801)), /800/);
  assert.throws(() => store.reflect("define", "orchestration", "policy", "body", "", undefined, undefined, { format: "unknown" as typeof format }), /format/);
});
