/** Project completed, settled exchanges while retaining the canonical session. */
export class SettledReasoningProjection {
  private removed = new Set<string>();
  private lastActionId = "";

  project(messages: any[], threshold = 12000) {
    const exchanges: Array<{ id: string; index: number; chars: number; complete: boolean }> = [];
    const lastAssistantIndex = messages.findLastIndex(message => message.role === "assistant");
    let lastActionIndex = -1;
    let lastActionId = "";
    for (let index = 0; index < messages.length; index++) {
      const message = messages[index];
      if (message.role === "toolResult" && message.details?.acted?.executed > 0 && typeof message.toolCallId === "string") {
        lastActionIndex = index;
        lastActionId = message.toolCallId;
      }
      if (message.role !== "assistant" || !Array.isArray(message.content) || message.stopReason !== "toolUse") continue;
      const calls = message.content.filter((part: any) => part.type === "toolCall");
      const ids = calls.map((part: any) => part.id);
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
      const laterAssistant = index < lastAssistantIndex;
      const chars = message.content.reduce((sum: number, part: any) => sum + (part.type === "thinking" && (!part.thinkingSignature || part.thinkingSignature === "reasoning_content") && !part.signature && !part.encrypted_content && !part.redacted && typeof part.thinking === "string" ? part.thinking.length : 0), 0);
      exchanges.push({ id: ids[0], index, chars, complete: valid && receipts.size === ids.length && laterAssistant });
    }
    const completed = exchanges.filter(exchange => exchange.complete);
    const protectedIndex = completed.length >= 2 ? completed[completed.length - 2].index : -1;
    const candidates = completed.filter(exchange => exchange.index < protectedIndex && exchange.index < lastActionIndex && !this.removed.has(exchange.id) && exchange.chars > 0);
    let removedChars = 0;
    if (lastActionId && lastActionId !== this.lastActionId) {
      this.lastActionId = lastActionId;
      if (candidates.reduce((sum, exchange) => sum + exchange.chars, 0) >= threshold) {
        for (const candidate of candidates) {
          this.removed.add(candidate.id);
          removedChars += candidate.chars;
        }
      }
    }
    const projected = messages.map(message => {
      if (message.role !== "assistant" || !Array.isArray(message.content)) return message;
      const firstCall = message.content.find((part: any) => part.type === "toolCall");
      if (!firstCall || !this.removed.has(firstCall.id)) return message;
      return { ...message, content: message.content.filter((part: any) => !(part.type === "thinking" && (!part.thinkingSignature || part.thinkingSignature === "reasoning_content") && !part.signature && !part.encrypted_content && !part.redacted && typeof part.thinking === "string")) };
    });
    return { messages: projected, removedChars };
  }
}
