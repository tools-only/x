import { DEFAULT_REASONING_POLICY, plaintextReasoningAdapter } from "../arc_layered_reasoning.ts";

export type ServeMessage = {
  role: string;
  content: string;
  cycle_id?: string;
  action_id?: string;
  settled_content?: string;
  reasoning_content?: string;
  reasoning?: string;
  thinking?: string;
  signature?: string;
  encrypted_content?: string;
  redacted?: string;
  valid?: boolean;
  executed?: number;
};

export type ServeProjectionState = {
  removedCycles?: string[];
  lastAnchor?: string;
  noopAnchors?: number;
};

export function projectServeHistory(history: ServeMessage[], previous: ServeProjectionState = {},
  enabled = true, threshold = DEFAULT_REASONING_POLICY.charThreshold) {
  const completed = history.filter(message => message.role === "cycleResult" && message.valid === true
    && Number(message.executed) > 0 && message.cycle_id).map(message => message.cycle_id!);
  const settled = [...new Set(completed)];
  const anchor = settled.at(-1);
  const protectedCycles = new Set(settled.slice(-DEFAULT_REASONING_POLICY.keepRecentCompletedExchanges));
  const eligible = new Set(settled.filter(cycle => !protectedCycles.has(cycle)));
  const removed = new Set(previous.removedCycles ?? []);
  let detectedChars = 0;
  let protectedChars = 0;
  let eligibleChars = 0;
  for (const message of history) {
    for (const field of ["reasoning_content", "reasoning", "thinking"] as const) {
      const body = message[field];
      if (typeof body !== "string") continue;
      const part = { type: field, thinking: body, thinkingSignature: field,
        signature: message.signature, encrypted_content: message.encrypted_content, redacted: message.redacted };
      detectedChars += body.length;
      if (!plaintextReasoningAdapter.canStrip(part, DEFAULT_REASONING_POLICY)) protectedChars += body.length;
      else if (message.cycle_id && eligible.has(message.cycle_id) && !removed.has(message.cycle_id)) eligibleChars += body.length;
    }
  }
  let noopAnchors = previous.noopAnchors ?? 0;
  if (enabled && anchor && anchor !== previous.lastAnchor) {
    if (eligibleChars >= threshold) {
      for (const cycle of eligible) removed.add(cycle);
      noopAnchors = 0;
    } else if (detectedChars > 16000 && eligible.size > 0) noopAnchors++;
  }
  const lastScoredByCycle = new Map<string, number>();
  history.forEach((message, index) => {
    if (message.role === "cycleResult" && message.cycle_id) lastScoredByCycle.set(message.cycle_id, index);
  });
  const submissions = history.flatMap((message, index) => message.role === "assistant" && message.settled_content !== undefined
    && message.cycle_id && (lastScoredByCycle.get(message.cycle_id) ?? -1) > index ? [index] : []);
  const compactedSubmissions = new Set(submissions.slice(0, -DEFAULT_REASONING_POLICY.keepRecentCompletedExchanges));
  const cutoffIndex = submissions.length > DEFAULT_REASONING_POLICY.keepRecentCompletedExchanges
    ? submissions[submissions.length - DEFAULT_REASONING_POLICY.keepRecentCompletedExchanges]! : -1;
  let retiredReasoningChars = 0;
  if (enabled && cutoffIndex > 0) {
    for (let index = 0; index < cutoffIndex; index++) {
      const message = history[index];
      if (!message || (message.cycle_id && (removed.has(message.cycle_id) || protectedCycles.has(message.cycle_id)))) continue;
      for (const field of ["reasoning_content", "reasoning", "thinking"] as const) {
        const body = message[field];
        if (typeof body !== "string") continue;
        const part = { type: field, thinking: body, thinkingSignature: field,
          signature: message.signature, encrypted_content: message.encrypted_content, redacted: message.redacted };
        if (plaintextReasoningAdapter.canStrip(part, DEFAULT_REASONING_POLICY)) retiredReasoningChars += body.length;
      }
    }
  }
  const stripRetiredReasoning = enabled && retiredReasoningChars >= threshold;
  let removedChars = 0;
  const messages = history.map((message, index) => {
    if (message.role === "cycleResult") return { role: "user", content: `Settlement receipt: ${message.content}` };
    const { settled_content, cycle_id, valid, executed, ...view } = message;
    if (settled_content !== undefined && compactedSubmissions.has(index)
        && !DEFAULT_REASONING_POLICY.protectedFields.some(field => message[field as keyof ServeMessage])) {
      view.content = settled_content;
    }
    const shouldStrip = enabled && (
      (cycle_id && removed.has(cycle_id))
      || (stripRetiredReasoning && index < cutoffIndex && !(cycle_id && protectedCycles.has(cycle_id)))
    );
    if (shouldStrip) {
      for (const field of ["reasoning_content", "reasoning", "thinking"] as const) {
        const body = message[field];
        if (typeof body !== "string") continue;
        const part = { type: field, thinking: body, thinkingSignature: field,
          signature: message.signature, encrypted_content: message.encrypted_content, redacted: message.redacted };
        if (plaintextReasoningAdapter.canStrip(part, DEFAULT_REASONING_POLICY)) {
          removedChars += body.length;
          delete view[field];
        }
      }
    }
    return view;
  });
  return { messages, state: { removedCycles: [...removed], lastAnchor: enabled ? anchor : previous.lastAnchor, noopAnchors },
    metrics: { detectedChars, removedChars, protectedChars, completedCycles: settled.length,
      eligibleChars, noopAnchors, warning: enabled && noopAnchors >= 3 ? "settled_reasoning_projection_noop" : undefined } };
}
