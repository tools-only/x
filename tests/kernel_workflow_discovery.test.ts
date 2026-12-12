import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { LayeredComponents, EvolutionGate, DEFAULT_WORKFLOW_V0 } from "../packages/cognitive-harness/src/index.ts";

for (const scenario of ["builtin", "published", "disabled", "unknown"] as const) {
  test(`workflow source discovery: ${scenario}`, async () => {
    const root = mkdtempSync(join(tmpdir(), "workflow-discovery-"));
    const name = scenario === "published" ? "custom" : scenario === "unknown" ? "missing" : "default";
    const store = new LayeredComponents(join(root, "harness", "components"));
    if (scenario === "published") await new EvolutionGate(store, {}).applyChanges([
      { op: "add", kind: "orchestration", name, body: DEFAULT_WORKFLOW_V0, layer: "L5",
        rationale: "Exercise published workflow discovery", use_when: "During source inspection",
        expectation: "Return the exact published source" },
    ]);
    let calls = 0;
    const server = createServer(async (req, res) => {
      for await (const _chunk of req) { /* drain HTTP body */ }
      const content = ++calls === 1
        ? JSON.stringify({ action: { op: "read_component", kind: "orchestration", name } })
        : JSON.stringify({ code: "int main() { return 0; }", decision: "Continue from the available source." });
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content } }] }));
    });
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    try {
      const payload = { root, op: "propose", task: "Improve a program", code: "int main() { return 1; }", history: "",
        model: "scripted", max_tokens: 1024, max_turns: 3, remaining_model_calls: 4,
        api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
        ...(scenario === "disabled" ? { allowed_carriers: ["memory", "tool"] } : {}) };
      const output = await new Promise<any>((done, fail) => {
        const child = spawn(process.execPath, ["--experimental-transform-types", resolve("integrations/frontier_engineering/runtime.ts")]);
        let stdout = "", stderr = "";
        child.stdout.setEncoding("utf8").on("data", chunk => stdout += chunk);
        child.stderr.setEncoding("utf8").on("data", chunk => stderr += chunk);
        child.on("error", fail);
        child.on("close", code => code === 0 ? done(JSON.parse(stdout)) : fail(Error(stderr || stdout)));
        child.stdin.end(JSON.stringify(payload));
      });
      const receipt = output.receipts[0]?.receipt;
      if (scenario === "disabled" || scenario === "unknown") {
        assert.equal(receipt.error, scenario === "disabled" ? "component layer disabled" : "component unavailable");
        assert.equal(receipt.body, undefined);
      } else {
        assert.equal(receipt.body, DEFAULT_WORKFLOW_V0);
        assert.match(receipt.api, /runAgent\(name: string, options: AgentOptions\)/);
        assert.match(receipt.api, /interface WorkflowCtx/);
        if (scenario === "builtin") {
          assert.equal(receipt.builtin, true);
          assert.ok(!output.used?.some((entry: string) => entry.startsWith("orchestration/")));
          assert.equal(new LayeredComponents(join(root, "harness", "components")).current("orchestration", "default"), undefined);
          const events = readFileSync(join(root, "harness", "process-evidence.jsonl"), "utf8");
          assert.match(events, /workflow_source_read/);
        }
      }
    } finally { server.close(); }
  });
}
