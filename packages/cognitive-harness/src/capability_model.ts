/** Domain-neutral capability layers (L1-L5) orthogonal to harness component carriers. */

export const CAPABILITY_LAYERS = ["L1", "L2", "L3", "L4", "L5"] as const;
export type CapabilityLayer = (typeof CAPABILITY_LAYERS)[number];

export const CARRIER_KINDS = ["memory", "skill", "prompt", "tool", "subagent", "orchestration"] as const;
export type CarrierKind = (typeof CARRIER_KINDS)[number];

export type CanonicalScope = "local" | "run" | "library";
export type LegacyScope = "level" | "game" | "episode";
export type ScopeInput = CanonicalScope | LegacyScope;

const VALID_SCOPE_INPUTS = new Set<string>(["local", "run", "library", "level", "game", "episode"]);

export function isValidScopeInput(value: unknown): value is ScopeInput {
  return typeof value === "string" && VALID_SCOPE_INPUTS.has(value);
}

/** Normalize domain-neutral or legacy scope aliases to persisted storage values. */
export function normalizeScope(scope?: ScopeInput, fallback: "level" | "game" | "library" = "level"): "level" | "game" | "library" {
  if (scope === undefined) return fallback;
  if (scope === "library") return "library";
  if (scope === "local" || scope === "episode" || scope === "level") return "level";
  if (scope === "run" || scope === "game") return "game";
  throw Error("invalid component scope");
}

/** Convert persisted or input scope to domain-neutral canonical vocabulary. */
export function toCanonicalScope(scope?: ScopeInput): CanonicalScope {
  if (scope === "library") return "library";
  return scope === "run" || scope === "game" ? "run" : "local";
}

export const DEFAULT_LAYER_BY_CARRIER: Record<CarrierKind, CapabilityLayer> = {
  tool: "L1",
  memory: "L2",
  skill: "L3",
  prompt: "L3",
  subagent: "L4",
  orchestration: "L5",
};

export const CAPABILITY_LAYER_DESCRIPTIONS: Record<CapabilityLayer, { title: string; intent: string }> = {
  L1: {
    title: "Task Instruments & Reusable Computation",
    intent: "Executable local verification, benchmarking, bottleneck diagnostics, observation extraction, or reusable computation and solving primitives.",
  },
  L2: {
    title: "State, Invariants & Progress",
    intent: "Falsifiable task state, invariants, bottlenecks, dead ends, refuted hypotheses, or progress measures across attempts.",
  },
  L3: {
    title: "Mechanisms, Constraints & Procedures",
    intent: "Verified causal relationships, constraints, or concise reusable local solving and verification procedures.",
  },
  L4: {
    title: "Decision & Experiment Strategy",
    intent: "Acting on untested assumptions, weak experiment design, or unresolved competing explanations.",
  },
  L5: {
    title: "Meta-Control & Orchestration",
    intent: "Repeated stalls, poor budget/phase allocation, or findings/capabilities not entering the active loop.",
  },
};

export function isCapabilityLayer(value: unknown): value is CapabilityLayer {
  return typeof value === "string" && (CAPABILITY_LAYERS as readonly string[]).includes(value);
}

export function isCarrierKind(value: unknown): value is CarrierKind {
  return typeof value === "string" && (CARRIER_KINDS as readonly string[]).includes(value);
}

export function defaultLayerForCarrier(
  kind: CarrierKind,
  allowedLayers?: readonly CapabilityLayer[],
): CapabilityLayer | undefined {
  const preferred = DEFAULT_LAYER_BY_CARRIER[kind];
  if (!allowedLayers) return preferred;
  if (allowedLayers.includes(preferred)) return preferred;
  return allowedLayers[0];
}

export function resolveEvolutionLayer(input: {
  kind: unknown;
  requestedLayer?: unknown;
  allowedLayers?: readonly string[];
  allowedCarriers?: readonly CarrierKind[];
}): { ok: true; kind: CarrierKind; layer: CapabilityLayer } | { ok: false; error: string } {
  if (!isCarrierKind(input.kind)) {
    return { ok: false, error: "invalid component kind" };
  }
  const kind = input.kind;
  if (input.allowedCarriers && !input.allowedCarriers.includes(kind)) {
    return { ok: false, error: `component carrier disabled: ${kind}` };
  }
  const allowed = (input.allowedLayers ?? CAPABILITY_LAYERS).filter(isCapabilityLayer);
  if (input.requestedLayer !== undefined && input.requestedLayer !== null && input.requestedLayer !== "") {
    if (!isCapabilityLayer(input.requestedLayer)) {
      return { ok: false, error: `invalid evolution layer: ${String(input.requestedLayer)}` };
    }
    if (!allowed.includes(input.requestedLayer)) {
      return { ok: false, error: `evolution layer disabled: ${input.requestedLayer}` };
    }
    return { ok: true, kind, layer: input.requestedLayer };
  }
  const layer = defaultLayerForCarrier(kind, allowed);
  if (!layer) {
    return { ok: false, error: "evolution disabled: no allowed layers" };
  }
  return { ok: true, kind, layer };
}

export function renderCapabilityLayerGuide(allowedLayers?: readonly string[]): string {
  const allowed = (allowedLayers ?? CAPABILITY_LAYERS).filter(isCapabilityLayer);
  return allowed
    .map(layer => {
      const { title, intent } = CAPABILITY_LAYER_DESCRIPTIONS[layer];
      return `${layer} (${title}): ${intent}`;
    })
    .join("\n");
}
