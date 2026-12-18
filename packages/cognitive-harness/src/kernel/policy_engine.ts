import type { Policy } from "../layered_orchestration_contract.ts";
import { validateResult } from "../layered_orchestration_contract.ts";
import { defaultPolicy } from "./default_policy.ts";

export type PolicyEvent = { kind: "activated" | "tools_completed" | "unit_closed" | "scope_changed"; id: number;
  signals?: Array<"invalid" | "contradiction" | "no_progress" | "duplicate" | "milestone" | "stage_shift" | "budget_low" | "improved" | "model_failure"> };
export class PolicyEngine {
  private unitsClosed = 0;
  constructor(private readonly policy: Policy = defaultPolicy, private readonly evaluatePolicy?: (event: PolicyEvent) => Promise<Policy>, unitsClosed = 0) { this.unitsClosed = unitsClosed; }
  async evaluate(event: PolicyEvent): Promise<{ policy: Policy; fallback?: boolean; due: boolean; reviewRounds: number; signals?: string[] }> {
    if (event.kind === "unit_closed") this.unitsClosed++;
    try {
      const evaluated = this.evaluatePolicy ? await this.evaluatePolicy(event) : this.policy;
      const policy = validateResult({ state: null, policy: evaluated }).policy;
      (this as unknown as { explicitOnEventsBackoffOff?: boolean }).explicitOnEventsBackoffOff = evaluated.explicitOnEventsBackoffOff === true;
      const evolution = policy.evolution;
      const periodic = event.kind === "unit_closed" && !!evolution?.everyNUnits && this.unitsClosed % evolution.everyNUnits === 0;
      const signals = event.kind === "unit_closed" ? (event.signals ?? []) : [];
      const signaled = signals.some(signal => evolution?.onEvents?.includes(signal));
      const due = evolution?.mode !== "in_task" && (evolution?.mode === "periodic" ? periodic
        : evolution?.mode === "on_events" ? signaled : periodic || signaled);
      const reviewRounds = due ? evolution?.maxRounds ?? 1 : 0;
      const explicitOnEventsBackoffOff = (this as unknown as { explicitOnEventsBackoffOff?: boolean }).explicitOnEventsBackoffOff === true;
      return { policy, due, reviewRounds, signals, explicitOnEventsBackoffOff } as { policy: Policy; due: boolean; reviewRounds: number; signals?: string[] };
    } catch (caught) {
      if (process.env.HOST_SERVE_DEBUG) console.error("POLICY_DEBUG", String(caught), (caught as Error)?.stack);
      return { policy: defaultPolicy, fallback: true, due: false, reviewRounds: 0 };
    }
  }
}
