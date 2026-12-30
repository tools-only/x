import { Type } from "typebox";

export type PinnedExperimentInput = {
  hypothesis: string;
  test: string;
  expected: string;
  falsifier?: string;
  ttl?: number;
  recommended_components?: string[];
};

export function createSessionDeadline(options: {
  timeoutMs: number;
  signal?: AbortSignal;
  timeoutError?: () => Error;
}) {
  const controller = new AbortController();
  let terminationReason: "timeout" | "abort" | undefined;
  const error = () => options.timeoutError?.() ?? new Error(terminationReason === "abort" ? "ADAPT aborted" : "ADAPT timed out");
  const cancel = (reason: "timeout" | "abort") => {
    if (controller.signal.aborted) return;
    terminationReason = reason;
    controller.abort();
  };
  const abort = () => cancel("abort");
  options.signal?.addEventListener("abort", abort, { once: true });
  if (options.signal?.aborted) abort();
  const timer = setTimeout(() => cancel("timeout"), options.timeoutMs);
  return {
    signal: controller.signal,
    get terminationReason() { return terminationReason; },
    async run<T>(dispatch: () => Promise<T>): Promise<T> {
      if (controller.signal.aborted) throw error();
      let rejectOnAbort: () => void = () => {};
      const cancelled = new Promise<never>((_resolve, reject) => {
        rejectOnAbort = () => reject(error());
        controller.signal.addEventListener("abort", rejectOnAbort, { once: true });
      });
      try { return await Promise.race([dispatch(), cancelled]); }
      finally { controller.signal.removeEventListener("abort", rejectOnAbort); }
    },
    dispose() {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", abort);
    },
  };
}

export type EvolutionTool = {
  name: string;
  description: string;
  parameters: unknown;
  execute: (arguments_: Record<string, any>) => Promise<{ content: Array<{ type: string; text?: string }>; isError?: boolean; mutated?: boolean; format_error?: boolean }>;
};

export type EvolutionTerminationReason = "explicit_finish" | "text_exit" | "round_budget" | "error" | "timeout" | "abort";

export type EvolutionSessionResult = {
  decision: string;
  mutations: string[];
  note: string;
  next_experiment?: PinnedExperimentInput;
  termination_reason: EvolutionTerminationReason;
  /** Executed mutation tool names, not the model's claimed changes. May be nonempty for incomplete reviews. */
  committed_mutations: string[];
  /** Compact refs of read/inspect evidence gathered during the review (omitted when empty). */
  evidence_refs?: string[];
  /** Partial review findings or final text summary captured when incomplete (omitted when empty). */
  partial_findings?: string[];
  /** Error detail when termination_reason is error, timeout, or abort. */
  error_detail?: string;
};

export async function runEvolutionSession(options: {
  model: any;
  modelRegistry: any;
  thinking?: string;
  systemPrompt: string;
  dossier: string;
  tools: EvolutionTool[];
  signal?: AbortSignal;
  timeoutMs: number;
  maxRounds: number;
  /** Rounds whose tool calls only hit protocol/format rejections do not consume maxRounds,
   *  at most this many times (default 2). A spelling or envelope slip must not cost the
   *  meta-thinking rounds; a semantic rejection still does. */
  formatGraceRounds?: number;
  record: (event: Record<string, unknown>) => void;
  /** Local audit sink only; never re-injected into model context. */
  captureRequest?: (snapshot: Record<string, unknown>) => void;
  /** Fold older large tool results before resending them. Every result stays in `messages` and is
   *  resent on every later round, so without this the cost of a review grows with what its early
   *  rounds pulled in. The host supplies the same fold its native ADAPT turn already uses, which
   *  leaves a recoverable ref rather than dropping text. */
  foldMessages?: (messages: any[]) => any[];
}): Promise<EvolutionSessionResult> {
  const deadline = createSessionDeadline(options);
  const controller = { signal: deadline.signal };
  const messages: any[] = [{ role: "user", content: [{ type: "text", text: options.dossier }], timestamp: Date.now() }];
  const mutations: string[] = [];
  const evidenceRefs: string[] = [];
  const partialFindings: string[] = [];
  let lastAssistantText = "";
  let errorDetail: string | undefined;
  const grace = Math.max(0, options.formatGraceRounds ?? 2);
  let graced = 0;
  let spent = 0;
  let decision = "incomplete";
  let terminationReason: EvolutionTerminationReason = "round_budget";
  let note = "";
  let nextExperiment: PinnedExperimentInput | undefined;
  try {
    for (let round = 1; options.maxRounds === 0 || spent < options.maxRounds; round++) {
      // Every tool result stays in `messages` and is resent on every later round, so the cost of a
      // review grows with what earlier rounds pulled in. Recording the size actually sent is the only
      // way to attribute that cost; the dossier is capped and cannot account for it.
      if (options.foldMessages) {
        const folded = options.foldMessages(messages);
        // Written back in place: later rounds push onto this same array.
        if (folded !== messages) messages.splice(0, messages.length, ...folded);
      }
      let promptChars = 0;
      const reply: any = await deadline.run(() => {
        const request = {
        systemPrompt: options.systemPrompt,
        messages, tools: [...options.tools.map(({ name, description, parameters }) => ({ name, description, parameters })), {
          name: "finish_evolution", description: "End this review and return to the task.",
          parameters: Type.Object({ decision: Type.Union([Type.Literal("evolved"), Type.Literal("no_change"), Type.Literal("applied")]),
            note: Type.String(), mutations: Type.Optional(Type.Array(Type.String())),
            changed_components: Type.Optional(Type.Array(Type.String())),
            next_experiment: Type.Optional(Type.Object({
              hypothesis: Type.String(),
              test: Type.String(),
              expected: Type.String(),
              falsifier: Type.Optional(Type.String()),
              ttl: Type.Optional(Type.Number()),
              recommended_components: Type.Optional(Type.Array(Type.String())),
            })) }),
        }],
        };
        promptChars = options.systemPrompt.length + JSON.stringify(messages).length;
        options.captureRequest?.(JSON.parse(JSON.stringify({ round, model: options.model.id,
          provider: options.model.provider, reasoning: options.thinking ?? null, request })));
        return options.modelRegistry.streamSimple(options.model, request,
          { signal: controller.signal, ...(options.thinking ? { reasoning: options.thinking } : {}) }).result();
      });
      options.record({ type: "usage", round, model: options.model.id, provider: options.model.provider, usage: reply.usage ?? {}, stop_reason: reply.stopReason,
        prompt_chars: promptChars, messages_count: messages.length });
      if (controller.signal.aborted || reply.stopReason === "error" || reply.stopReason === "aborted") {
        terminationReason = deadline.terminationReason ?? (reply.stopReason === "aborted" ? "abort" : "error");
        throw new Error(reply.errorMessage ?? `ADAPT ${terminationReason}`);
      }
      messages.push(reply);
      const replyText = (reply.content ?? []).filter((part: any) => part.type === "text" && typeof part.text === "string").map((part: any) => part.text).join(" ").replace(/\s+/g, " ").trim();
      if (replyText) lastAssistantText = replyText.slice(0, 160);
      const calls = (reply.content ?? []).filter((part: any) => part.type === "toolCall");
      if (!calls.length) { terminationReason = "text_exit"; note = (reply.content ?? []).filter((part: any) => part.type === "text").map((part: any) => part.text).join(" "); break; }
      let formatOnly = calls.length > 0;
      for (const call of calls) {
        if (controller.signal.aborted && terminationReason !== "explicit_finish") throw new Error(`ADAPT ${deadline.terminationReason === "abort" ? "aborted" : "timed out"}`);
        let result: { content: Array<{ type: string; text?: string }>; isError?: boolean; mutated?: boolean; format_error?: boolean };
        if (terminationReason === "explicit_finish") {
          result = { content: [{ type: "text", text: "not executed: finish_evolution already ended this review" }], isError: true };
        } else if (call.name === "finish_evolution") {
          formatOnly = false;
          terminationReason = "explicit_finish";
          decision = mutations.length ? "evolved" : "no_change";
          note = String(call.arguments?.note ?? "");
          const rawExp = call.arguments?.next_experiment;
          if (rawExp && typeof rawExp === "object" && !Array.isArray(rawExp)) {
            const hypothesis = String(rawExp.hypothesis ?? "").trim();
            const test = String(rawExp.test ?? "").trim();
            const expected = String(rawExp.expected ?? "").trim();
            if (hypothesis && test && expected) {
              const rawFalsifier = typeof rawExp.falsifier === "string" ? rawExp.falsifier.trim() : "";
              const hasExplicitTtl = rawExp.ttl !== undefined && rawExp.ttl !== null && Number.isFinite(Number(rawExp.ttl));
              const ttl = hasExplicitTtl ? Math.min(6, Math.max(1, Math.floor(Number(rawExp.ttl)))) : undefined;
              const recommended = Array.isArray(rawExp.recommended_components)
                ? rawExp.recommended_components.filter((item: unknown): item is string => typeof item === "string" && item.trim().length > 0)
                  .slice(0, 6).map((item: string) => item.trim().slice(0, 80))
                : [];
              nextExperiment = {
                hypothesis,
                test,
                expected,
                ...(rawFalsifier ? { falsifier: rawFalsifier } : {}),
                ...(ttl !== undefined ? { ttl } : {}),
                ...(recommended.length ? { recommended_components: recommended } : {}),
              };
            }
          }
          result = { content: [{ type: "text", text: `review finished: ${decision}${nextExperiment ? " (pinned next_experiment)" : ""}` }] };
        } else {
          const tool = options.tools.find(item => item.name === call.name);
          if (!tool) result = { content: [{ type: "text", text: "tool unavailable in ADAPT" }], isError: true, format_error: true };
          else {
            try { result = await tool.execute(call.arguments ?? {}); }
            catch (error) { result = { content: [{ type: "text", text: String(error) }], isError: true, format_error: true }; }
            if (result.mutated || !result.isError && call.name === "reflect_component") mutations.push(call.name);
            if (!result.isError) {
              const pushRef = (ref: string, bucket: string[], cap: number) => {
                if (ref && !bucket.includes(ref) && bucket.length < cap) bucket.push(ref);
              };
              const a = call.arguments ?? {};
              if (call.name === "read_workspace_file" && typeof a.path === "string" && a.path.trim()) {
                pushRef(`file:${a.path.trim().slice(0, 80)}`, evidenceRefs, 8);
              } else if (call.name === "read_component" && (a.kind || a.name)) {
                pushRef(`component:${String(a.kind ?? "?")}/${String(a.name ?? "?")}`.slice(0, 80), evidenceRefs, 8);
              } else if (call.name === "read_process_evidence") {
                pushRef(`evidence:${String(a.source ?? "process")}${a.event_type ? `:${String(a.event_type)}` : ""}`.slice(0, 80), evidenceRefs, 8);
              } else if (call.name === "list_workspace_files") {
                pushRef(`workspace_files:${String(a.dir ?? a.path ?? ".")}`.slice(0, 80), evidenceRefs, 8);
              } else if (call.name === "search_components") {
                pushRef(`search_components:${String(a.query ?? a.kind ?? "*")}`.slice(0, 80), evidenceRefs, 8);
              } else if (call.name === "review_finding" && typeof a.statement === "string" && a.statement.trim()) {
                pushRef(a.statement.replace(/\s+/g, " ").trim().slice(0, 140), partialFindings, 4);
              }
            }
          }
        }
        if (!result.format_error) formatOnly = false;
        options.record({ type: "tool", round, name: call.name, arguments: call.arguments ?? {},
          ...(call.name === "read_process_evidence" ? {} : { result, preview: result.content[0]?.text?.slice(0, 300) }),
          ...(result.format_error ? { format_error: true } : {}),
          // Full size, not the preview: this is what joins `messages` and is resent every later round.
          result_chars: JSON.stringify(result.content ?? []).length,
          ok: !result.isError });
        messages.push({ role: "toolResult", toolCallId: call.id, toolName: call.name, content: result.content, isError: Boolean(result.isError), timestamp: Date.now() });
      }
      if (decision === "incomplete" && controller.signal.aborted) throw new Error(`ADAPT ${deadline.terminationReason}`);
      // A round that only produced protocol/format rejections is free, up to the grace count;
      // after that it is an ordinary round so repeated slips still cost the budget.
      if (decision !== "incomplete") { break; }
      const nextSpent = (formatOnly && graced < grace) ? spent : spent + 1;
      if (options.maxRounds > 0) {
        const remaining = options.maxRounds - nextSpent;
        const lastMsg = messages.at(-1);
        if (remaining > 0 && remaining <= 2 && lastMsg?.role === "toolResult" && Array.isArray(lastMsg.content)) {
          lastMsg.content = [
            ...lastMsg.content,
            {
              type: "text",
              text: remaining === 1
                ? `\n[adapt_budget: FINAL round (${options.maxRounds}/${options.maxRounds}) next; publish via reflect_component if needed, then call finish_evolution after all other tool calls in the same reply; publishing alone leaves the review incomplete]`
                : `\n[adapt_budget: ${remaining}/${options.maxRounds} rounds left; wrap up evidence reads and act or call finish_evolution]`,
            },
          ];
        }
      }
      if (formatOnly && graced < grace) {
        graced++;
        options.record({ type: "format_grace", round, graced, limit: grace, spent, max_rounds: options.maxRounds });
      } else spent++;
    }
  } catch (error) {
    terminationReason = deadline.terminationReason ?? (terminationReason === "abort" ? "abort" : "error");
    errorDetail = String(error).slice(0, 500);
    options.record({ type: "error", error: String(error), timed_out: terminationReason === "timeout", termination_reason: terminationReason });
    options.record({ type: "usage", model: options.model.id, provider: options.model.provider, usage: {}, incomplete: true });
  } finally {
    deadline.dispose();
  }
  if (decision === "incomplete" && lastAssistantText && !partialFindings.includes(lastAssistantText) && partialFindings.length < 4) {
    partialFindings.push(lastAssistantText);
  }
  const result: EvolutionSessionResult = { decision, mutations, note, termination_reason: terminationReason,
    committed_mutations: [...mutations], ...(nextExperiment ? { next_experiment: nextExperiment } : {}),
    ...(evidenceRefs.length ? { evidence_refs: evidenceRefs } : {}),
    ...(partialFindings.length ? { partial_findings: partialFindings } : {}),
    ...(errorDetail ? { error_detail: errorDetail } : {}) };
  options.record({ type: "finish", ...result });
  return result;
}
