/** Project settled plaintext reasoning while preserving signed provider payloads. */
export type ReasoningBlockKind = "plaintext" | "encrypted_signed" | "unknown";
export interface ReasoningProjectionPolicy {
  stripPlaintext: boolean;
  plaintextSignatures: readonly string[];
  protectedFields: readonly string[];
  keepRecentCompletedExchanges: number;
  charThreshold: number;
  enableForProviders: "all_plaintext" | readonly string[];
}
export interface ReasoningProjectionAdapter {
  readonly id: string;
  classifyPart(part: unknown): { kind: ReasoningBlockKind; chars: number };
  canStrip(part: unknown, policy: ReasoningProjectionPolicy): boolean;
}
export interface ReasoningProjectionMetrics {
  detectedChars: number; removedChars: number; protectedChars: number;
  strippedExchanges: number; completedExchanges: number; consecutiveNoopTurns: number;
}
export const DEFAULT_REASONING_POLICY: ReasoningProjectionPolicy = {
  stripPlaintext: true,
  plaintextSignatures: ["", "reasoning", "reasoning_content", "thought", "thinking"],
  protectedFields: ["signature", "encrypted_content", "redacted"],
  keepRecentCompletedExchanges: 2,
  charThreshold: 12000,
  enableForProviders: "all_plaintext",
};
export const plaintextReasoningAdapter: ReasoningProjectionAdapter = {
  id: "plaintext-reasoning",
  classifyPart(part) {
    if (!part || typeof part !== "object") return { kind: "unknown", chars: 0 };
    const value = part as Record<string, unknown>;
    if (!["thinking", "reasoning", "reasoning_content"].includes(String(value.type))) return { kind: "unknown", chars: 0 };
    const body = value.thinking ?? value.text ?? value.reasoning_content;
    const chars = typeof body === "string" ? body.length : 0;
    if (DEFAULT_REASONING_POLICY.protectedFields.some(field => Boolean(value[field]))) return { kind: "encrypted_signed", chars };
    const signature = String(value.thinkingSignature ?? "");
    return { kind: typeof body === "string" && DEFAULT_REASONING_POLICY.plaintextSignatures.includes(signature) ? "plaintext" : "unknown", chars };
  },
  canStrip(part, policy) {
    if (!policy.stripPlaintext || !part || typeof part !== "object") return false;
    const value = part as Record<string, unknown>;
    if (policy.protectedFields.some(field => Boolean(value[field]))) return false;
    return this.classifyPart(part).kind === "plaintext" && policy.plaintextSignatures.includes(String(value.thinkingSignature ?? ""));
  },
};

export class SettledReasoningProjection {
  private removed = new Set<string>();
  private lastActionId = "";
  private noopTurns = 0;
  constructor(private adapter: ReasoningProjectionAdapter = plaintextReasoningAdapter) {}

  project(messages: any[], threshold = DEFAULT_REASONING_POLICY.charThreshold, policy: ReasoningProjectionPolicy = DEFAULT_REASONING_POLICY) {
    const exchanges: Array<{ id: string; index: number; chars: number; complete: boolean }> = [];
    const lastAssistantIndex = messages.findLastIndex(message => message.role === "assistant");
    let lastActionIndex = -1, lastActionId = "", detectedChars = 0, protectedChars = 0;
    for (let index = 0; index < messages.length; index++) {
      const message = messages[index];
      if (message.role === "toolResult" && message.details?.acted?.executed > 0 && typeof message.toolCallId === "string") {
        lastActionIndex = index; lastActionId = message.toolCallId;
      }
      if (message.role !== "assistant" || !Array.isArray(message.content) || message.stopReason !== "toolUse") continue;
      const ids = message.content.filter((part: any) => part.type === "toolCall").map((part: any) => part.id);
      if (!ids.length || ids.some((id: any) => typeof id !== "string" || !id) || new Set(ids).size !== ids.length) continue;
      const receipts = new Set<string>();
      let valid = true;
      for (let next = index + 1; next < messages.length; next++) {
        const result = messages[next];
        if (result.role === "assistant" || result.role === "user" || result.role === "system") break;
        if (result.role !== "toolResult") continue;
        if (!ids.includes(result.toolCallId) || result.isError || result.details?.error || result.details?.environment_error || receipts.has(result.toolCallId)) valid = false;
        receipts.add(result.toolCallId);
      }
      let chars = 0;
      for (const part of message.content) {
        const classified = this.adapter.classifyPart(part);
        detectedChars += classified.chars;
        if (classified.kind === "encrypted_signed") protectedChars += classified.chars;
        if (this.adapter.canStrip(part, policy)) chars += classified.chars;
      }
      exchanges.push({ id: ids[0], index, chars, complete: valid && receipts.size === ids.length && index < lastAssistantIndex });
    }
    const completed = exchanges.filter(exchange => exchange.complete);
    const protectedIndex = completed.length > policy.keepRecentCompletedExchanges
      ? completed[completed.length - policy.keepRecentCompletedExchanges].index : -1;
    const candidates = completed.filter(exchange => exchange.index < protectedIndex && exchange.index < lastActionIndex && !this.removed.has(exchange.id) && exchange.chars > 0);
    let removedChars = 0, strippedExchanges = 0;
    if (lastActionId && lastActionId !== this.lastActionId) {
      this.lastActionId = lastActionId;
      if (candidates.reduce((sum, exchange) => sum + exchange.chars, 0) >= threshold) {
        for (const candidate of candidates) {
          this.removed.add(candidate.id); removedChars += candidate.chars; strippedExchanges += 1;
        }
      }
      this.noopTurns = detectedChars > 16000 && removedChars === 0 && completed.length > policy.keepRecentCompletedExchanges
        ? this.noopTurns + 1 : 0;
    }
    const projected = messages.map(message => {
      if (message.role !== "assistant" || !Array.isArray(message.content)) return message;
      const firstCall = message.content.find((part: any) => part.type === "toolCall");
      if (!firstCall || !this.removed.has(firstCall.id)) return message;
      return { ...message, content: message.content.filter((part: any) => !this.adapter.canStrip(part, policy)) };
    });
    return { messages: projected, removedChars, detectedChars, protectedChars, strippedExchanges,
      completedExchanges: completed.length, consecutiveNoopTurns: this.noopTurns } satisfies { messages: any[] } & ReasoningProjectionMetrics;
  }
}
