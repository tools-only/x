import { readFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { installPiHost } from "../../packages/cognitive-harness/src/kernel/host_pi.ts";
import type { DomainAdapter, UnitOutcome } from "../../packages/cognitive-harness/src/kernel/domain_adapter.ts";

export class CLBenchAdapter implements DomainAdapter {
  readonly domainId = "continual_learning_bench";
  private unitId = 1;
  describe() { return { taskPrompt: "", nativeTools: [{ name: "submit_response" }], unitName: "instance", budgets: {} }; }
  onInput(raw: any) {
    return [{ unitId: this.unitId, actor: "system" as const, kind: "input" as const, payload: { goalSummary: String(raw.task?.prompt ?? ""), ...raw } }];
  }
  onReceipt(raw: any) {
    const receipt = raw.receipt ?? raw;
    const status = String(receipt.status ?? "unknown");
    // Only these three statuses carry a verdict. `proposed` and `unknown` keep their source status
    // and settle nothing, so a missing verdict is never read as success or failure (audit #05).
    const graded = ["executed", "rejected", "environment_error"].includes(status);
    return [{ unitId: this.unitId, actor: "system" as const, kind: "receipt" as const,
      provenance: graded ? "evaluator" as const : "host" as const,
      payload: { ...receipt, status, ...(graded ? { valid: status === "executed" } : {}),
        summary: String(receipt.feedback ?? status) } }];
  }
  closeUnit(raw: any): UnitOutcome {
    const receipt = raw.receipt ?? raw;
    const status = String(receipt.status ?? "unknown");
    const graded = ["executed", "rejected", "environment_error"].includes(status);
    const outcome: UnitOutcome = { unitId: this.unitId++, valid: status === "executed", done: Boolean(receipt.run_complete),
      failures: Number(["rejected", "environment_error"].includes(status)), provenance: graded ? "evaluator" : "host",
      score: typeof receipt.score === "number" ? receipt.score : undefined, summary: String(receipt.feedback ?? status) };
    // An ungraded unit settles its boundary without claiming success or failure.
    if (!graded) delete (outcome as { valid?: boolean }).valid;
    return outcome;
  }
}

export default function clBenchCognitiveExtension(pi: ExtensionAPI) {
  const root = process.env.CLBENCH_RUN_ROOT;
  if (!root) throw Error("CLBENCH_RUN_ROOT is required");
  return installPiHost(pi, { root, adapter: new CLBenchAdapter(), reviewPrompt: readFileSync(new URL("./adapt_prompt.md", import.meta.url), "utf8"),
    prime: [1, 2, 3, 4].map(number => process.env[`CLBENCH_PRIME_P${number}`] === "1"),
    projectionThreshold: Number(process.env.CLBENCH_REASONING_PROJECTION_THRESHOLD ?? 12000),
    projectionEnabled: process.env.CLBENCH_REASONING_PROJECTION === "1", settlementEnabled: process.env.CLBENCH_ACTION_CYCLE_SETTLEMENT === "1",
    evolutionEnabled: process.env.CLBENCH_EVOLUTION === "1", submission: { name: "submit_response", detailsKey: "clbench_action" }, queryMarker: "## Current task query",
    ...(process.env.CLBENCH_EVOLUTION_MODE === "on_events" ? {
      defaultEvolution: {
        mode: "on_events" as const,
        onEvents: ["invalid", "tool_error", "contradiction"],
        warmupUnits: Number(process.env.CLBENCH_WARMUP_UNITS ?? 3),
        milestoneEveryN: Number(process.env.CLBENCH_MILESTONE_EVERY_N ?? 10),
        milestoneRequiresScoredFeedback: true,
        maxRounds: Number(process.env.CLBENCH_ADAPT_MAX_ROUNDS ?? 4),
      },
    } : {}),
    // adapt_prompt.md is written against the legacy dossier JSON, so this integration pins the rollback
    // value explicitly now that the host default is compact_dual_track.
    dossierMode: "legacy",
    validateControls(controls) {
      if (Object.keys(controls).some(key => !["mode", "phase", "verifyBeforeSubmit", "effort", "compactThresholdRatio"].includes(key))
        || controls.mode !== undefined && !["EXPLORE", "EXPLOIT", "REFRAME"].includes(String(controls.mode))
        || controls.phase !== undefined && !["EXPLORE", "VERIFY", "EXPLOIT", "REFRAME"].includes(String(controls.phase))
        || controls.verifyBeforeSubmit !== undefined && typeof controls.verifyBeforeSubmit !== "boolean"
        || controls.effort !== undefined && !["low", "high"].includes(String(controls.effort))
        || controls.compactThresholdRatio !== undefined && (typeof controls.compactThresholdRatio !== "number" || controls.compactThresholdRatio < 0.5 || controls.compactThresholdRatio > 0.95))
        throw Error("invalid CL-Bench policy controls");
    } });
}
