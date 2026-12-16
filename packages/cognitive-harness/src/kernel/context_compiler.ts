import type { ServeMessage } from "./reasoning_projection.ts";

export type EpisodeWorkingTrace = {
  unitId: number;
  op: "propose";
  decision?: string;
  keyProbes: Array<{ op: string; summary: string; ok: boolean }>;
  failure?: { kind: "model_failure" | "protocol_failure" | "invalid"; detail: string };
  usedComponents: string[];
  ts: string;
};

const preview = (value: unknown, limit: number) => {
  const text = typeof value === "string" ? value : JSON.stringify(value) ?? "";
  return text.length <= limit ? text : `${text.slice(0, Math.floor(limit * .7))} … ${text.slice(-Math.floor(limit * .2))}`;
};

// Only move facts already present in the action receipts and the Agent's own decision.
export function extractWorkingTrace(unitId: number, decision: unknown, receipts: Array<Record<string, unknown>>,
  used: string[], failure?: EpisodeWorkingTrace["failure"]): EpisodeWorkingTrace {
  const trace: EpisodeWorkingTrace = {
    unitId, op: "propose", ...(typeof decision === "string" ? { decision: preview(decision, 400) } : {}),
    keyProbes: receipts.slice(-4).map(entry => {
      const action = entry.action as Record<string, unknown> | undefined;
      const receipt = entry.receipt as Record<string, unknown> | undefined;
      return { op: String(action?.op ?? "unknown"), ok: !receipt?.error,
        summary: preview(receipt?.error ?? receipt?.stdout ?? receipt?.value ?? receipt, 260) };
    }),
    ...(failure ? { failure: { kind: failure.kind, detail: preview(failure.detail, 300) } } : {}),
    usedComponents: used.slice(-8), ts: new Date().toISOString(),
  };
  while (JSON.stringify(trace).length > 1500 && trace.keyProbes.length) trace.keyProbes.shift();
  while (JSON.stringify(trace).length > 1500 && trace.usedComponents.length) trace.usedComponents.shift();
  if (JSON.stringify(trace).length > 1500 && trace.decision) trace.decision = preview(trace.decision, 100);
  return trace;
}

// Retain the recent exchange verbatim. Old receipts and settled assistant turns are
// represented by their bounded factual previews; the persisted transcript is untouched.
const compactMessage = (message: ServeMessage): ServeMessage => {
  const { reasoning_content: _rc, reasoning: _r, thinking: _t, signature: _s,
    encrypted_content: _e, settled_content: _settled, ...rest } = message;
  return { ...rest, content: message.role === "assistant"
    ? preview(message.settled_content ?? message.content, 300)
    : message.content.startsWith("Settlement receipt:")
      ? `Settlement receipt: ${preview(message.content.slice(19), 200)}`
      : `[prior receipt: ${preview(message.content, 240)}]` };
};

export function compactPriorMessages(messages: ServeMessage[], budgetChars: number): ServeMessage[] {
  const lastCycle = messages.at(-1)?.cycle_id;
  const cycles = [...new Set(messages.map(message => message.cycle_id).filter((id): id is string => id !== undefined))];
  const oldCycles = new Set(cycles.slice(0, -2));
  const projected: ServeMessage[] = [];
  const summarizedCycles = new Set<string>();
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]!;
    if (message.cycle_id && oldCycles.has(message.cycle_id)) {
      if (summarizedCycles.has(message.cycle_id)) continue;
      summarizedCycles.add(message.cycle_id);
      const members = messages.filter(entry => entry.cycle_id === message.cycle_id);
      const decision = members.filter(entry => entry.role === "assistant" && entry.settled_content !== undefined).at(-1)
        ?? members.filter(entry => entry.role === "assistant").at(-1);
      let decisionText = decision?.settled_content ?? decision?.content ?? "none";
      try {
        const parsed = JSON.parse(decisionText) as Record<string, unknown>;
        decisionText = typeof parsed.decision === "string" ? parsed.decision : decisionText;
      } catch { /* A plain-text decision is already a useful preview. */ }
      const settlement = members.filter(entry => entry.role === "user" && entry.content.startsWith("Settlement receipt:")).at(-1);
      const scoreOrError = settlement?.content.match(/(?:score|error|valid)\s*[=:]\s*[^,;\s}]+/gi)?.join("; ")
        ?? settlement?.content.slice("Settlement receipt:".length).trim() ?? "not settled";
      projected.push({ role: "user", cycle_id: message.cycle_id,
        content: `[prior cycle ${message.cycle_id}: decision=${preview(decisionText, 120)}; settlement=${preview(scoreOrError, 120)}]` });
      continue;
    }
    projected.push((cycles.length ? message.cycle_id === cycles.at(-1) : i === messages.length - 1)
      ? message : compactMessage(message));
  }
  let total = projected.reduce((n, message) => n + message.content.length, 0);
  // If an action-heavy recent cycle pushes the prompt past budgetChars, compact its earlier turns
  // (and its final submission when settled_content exists) before evicting compressed older cycles.
  const lastCycleStart = lastCycle !== undefined ? projected.findIndex(message => message.cycle_id === lastCycle) : -1;
  if (lastCycleStart >= 0 && total > budgetChars - 100) {
    const tailKeepStart = Math.max(lastCycleStart, projected.length - 2);
    for (let i = lastCycleStart; i < tailKeepStart && total > budgetChars - 100; i++) {
      const compacted = compactMessage(projected[i]!);
      total -= projected[i]!.content.length - compacted.content.length;
      projected[i] = compacted;
    }
    const finalAssistantIdx = projected.length - 2;
    if (total > budgetChars - 100 && finalAssistantIdx >= lastCycleStart && projected[finalAssistantIdx]?.settled_content !== undefined) {
      const compacted = compactMessage(projected[finalAssistantIdx]!);
      total -= projected[finalAssistantIdx]!.content.length - compacted.content.length;
      projected[finalAssistantIdx] = compacted;
    }
  }
  let removed = 0;
  while (total > budgetChars - 100 && projected.length > 1) {
    total -= projected.shift()!.content.length;
    removed++;
  }
  if (total > budgetChars - 100 && projected.length) {
    const last = projected[0]!;
    projected[0] = { role: last.role, content: preview(last.content, Math.max(0, budgetChars - 100)) };
  }
  if (removed) projected.unshift({ role: "user", content: `[${removed} older messages omitted; consult indexed evidence for full receipts]` });
  return projected;
}
