import { Type } from "typebox";

export type PinnedExperimentInput = {
  hypothesis: string;
  test: string;
  expected: string;
  falsifier?: string;
  ttl?: number;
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
}): Promise<EvolutionSessionResult> {
  const deadline = createSessionDeadline(options);
  const controller = { signal: deadline.signal };
  const messages: any[] = [{ role: "user", content: [{ type: "text", text: options.dossier }], timestamp: Date.now() }];
  const mutations: string[] = [];
  const grace = Math.max(0, options.formatGraceRounds ?? 2);
  let graced = 0;
  let spent = 0;
  let decision = "incomplete";
  let terminationReason: EvolutionTerminationReason = "round_budget";
  let note = "";
  let nextExperiment: PinnedExperimentInput | undefined;
  const READ_ONLY_ADAPT_TOOLS = new Set(["read_process_evidence", "read_workspace_file", "list_workspace_files", "read_component", "search_components", "python_inspect"]);
  const isAdapt = options.tools.some(t => t.name === "reflect_component");
  const readOnlyCutoff = options.maxRounds >= 6 ? Math.min(4, options.maxRounds - 2) : options.maxRounds >= 3 ? options.maxRounds - 2 : options.maxRounds - 1;
  try {
    for (let round = 1; options.maxRounds === 0 || spent < options.maxRounds; round++) {
      const stripReadOnly = isAdapt && options.maxRounds >= 2 && spent >= readOnlyCutoff;
      const finishOnly = isAdapt && options.maxRounds >= 3 && spent >= options.maxRounds - 1 && mutations.length > 0;
      const roundTools = finishOnly ? [] : stripReadOnly ? options.tools.filter(t => !READ_ONLY_ADAPT_TOOLS.has(t.name)) : options.tools;
      const reply: any = await deadline.run(() => {
        const request = {
        systemPrompt: options.systemPrompt,
        messages, tools: [...roundTools.map(({ name, description, parameters }) => ({ name, description, parameters })), {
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
            })) }),
        }],
        };
        options.captureRequest?.(JSON.parse(JSON.stringify({ round, model: options.model.id,
          provider: options.model.provider, reasoning: options.thinking ?? null, request })));
        return options.modelRegistry.streamSimple(options.model, request,
          { signal: controller.signal, ...(options.thinking ? { reasoning: options.thinking } : {}) }).result();
      });
      options.record({ type: "usage", round, model: options.model.id, provider: options.model.provider, usage: reply.usage ?? {}, stop_reason: reply.stopReason });
      if (controller.signal.aborted || reply.stopReason === "error" || reply.stopReason === "aborted") {
        terminationReason = deadline.terminationReason ?? (reply.stopReason === "aborted" ? "abort" : "error");
        throw new Error(reply.errorMessage ?? `ADAPT ${terminationReason}`);
      }
      messages.push(reply);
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
              const rawTtl = Number(rawExp.ttl);
              const ttl = Number.isFinite(rawTtl) ? Math.min(4, Math.max(1, Math.floor(rawTtl))) : 2;
              nextExperiment = {
                hypothesis,
                test,
                expected,
                ...(rawFalsifier ? { falsifier: rawFalsifier } : {}),
                ttl,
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
          }
        }
        if (!result.format_error) formatOnly = false;
        options.record({ type: "tool", round, name: call.name, arguments: call.arguments ?? {},
          ...(call.name === "read_process_evidence" ? {} : { result, preview: result.content[0]?.text?.slice(0, 300) }),
          ...(result.format_error ? { format_error: true } : {}),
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
        if (remaining > 0 && lastMsg?.role === "toolResult" && Array.isArray(lastMsg.content)) {
          if (remaining <= 2) {
            lastMsg.content = [
              ...lastMsg.content,
              {
                type: "text",
                text: remaining === 1
                  ? (mutations.length > 0 && isAdapt && options.maxRounds >= 3
                      ? `\n[adapt_budget: FINAL round (${options.maxRounds}/${options.maxRounds}) next; call finish_evolution now with your concise summary note and optional next_experiment]`
                      : `\n[adapt_budget: FINAL round (${options.maxRounds}/${options.maxRounds}) next; publish via reflect_component if needed, then call finish_evolution after all other tool calls in the same reply; publishing alone leaves the review incomplete]`)
                  : (isAdapt && options.maxRounds >= 3
                      ? `\n[adapt_budget: 2/${options.maxRounds} rounds left; read-only tools close next round — publish/act next, then call finish_evolution on the final round]`
                      : `\n[adapt_budget: ${remaining}/${options.maxRounds} rounds left; wrap up evidence reads and act or call finish_evolution]`),
              },
            ];
          } else if (isAdapt && nextSpent === readOnlyCutoff) {
            lastMsg.content = [
              ...lastMsg.content,
              {
                type: "text",
                text: `\n[adapt_budget: read-only inspection tools close next round (${remaining}/${options.maxRounds} rounds left); act via reflect_component/review_finding or call finish_evolution]`,
              },
            ];
          }
        }
      }
      if (formatOnly && graced < grace) {
        graced++;
        options.record({ type: "format_grace", round, graced, limit: grace, spent, max_rounds: options.maxRounds });
      } else spent++;
    }
  } catch (error) {
    terminationReason = deadline.terminationReason ?? (terminationReason === "abort" ? "abort" : "error");
    options.record({ type: "error", error: String(error), timed_out: terminationReason === "timeout", termination_reason: terminationReason });
    options.record({ type: "usage", model: options.model.id, provider: options.model.provider, usage: {}, incomplete: true });
  } finally {
    deadline.dispose();
  }
  const result: EvolutionSessionResult = { decision, mutations, note, termination_reason: terminationReason,
    committed_mutations: [...mutations], ...(nextExperiment ? { next_experiment: nextExperiment } : {}) };
  options.record({ type: "finish", ...result });
  return result;
}
