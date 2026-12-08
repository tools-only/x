export type ReasoningScope = "propose" | "evolve" | "consult" | "compaction";

export interface ModelReasoningProfile {
  readonly family: string;
  readonly supportedEfforts: readonly string[];
  readonly canDisableThinking: boolean;
  readonly defaultEffort: Partial<Record<ReasoningScope, string>>;
  readonly recoveryEffort?: string;
}

export interface RuntimeReasoningOverride {
  disabled?: boolean;
  supported?: string[];
}

export function resolveModelReasoningProfile(model: string): ModelReasoningProfile {
  const base = model.trim().split("/").pop() ?? model.trim();
  if (/^glm[-_]?5(?:\b|[._-])|^glm[-_]?4\.[5-9]|^glm.*flash/i.test(base)) {
    return {
      family: "glm-thinking",
      supportedEfforts: ["low", "high", "max"],
      canDisableThinking: false,
      defaultEffort: { propose: "low", evolve: "low", consult: "low" },
      recoveryEffort: "low",
    };
  }
  if (/^(?:qwen[-_]?3(?:\b|[._-])|qwq(?:\b|[._-]))/i.test(base)) {
    return {
      family: "qwen3",
      supportedEfforts: [],
      canDisableThinking: false,
      defaultEffort: {},
      recoveryEffort: undefined,
    };
  }
  if (/^deepseek[-_].*(?:r1|reasoner)/i.test(base)) {
    return {
      family: "deepseek-reasoner",
      supportedEfforts: [],
      canDisableThinking: false,
      defaultEffort: {},
      recoveryEffort: undefined,
    };
  }
  if (/^(?:o[134](?:\b|[-_.])|gpt-5(?:\b|[-_.]))/i.test(base)) {
    return {
      family: "openai-reasoning",
      supportedEfforts: ["low", "medium", "high"],
      canDisableThinking: false,
      defaultEffort: { evolve: "medium" },
      recoveryEffort: "low",
    };
  }
  if (/^claude(?:\b|[-_.])/i.test(base)) {
    return {
      family: "claude",
      supportedEfforts: ["low", "medium", "high"],
      canDisableThinking: true,
      defaultEffort: {},
      recoveryEffort: "low",
    };
  }
  return {
    family: "generic",
    supportedEfforts: ["low", "medium", "high"],
    canDisableThinking: false,
    defaultEffort: {},
    recoveryEffort: "low",
  };
}

export function mapReasoningEffort(requested: string | undefined, supported: readonly string[]): string | undefined {
  if (!requested || supported.length === 0) return undefined;
  const req = requested.trim().toLowerCase();
  if (!req) return undefined;
  if (supported.includes(req)) return req;
  if (["none", "off", "disabled", "minimal", "low", "medium"].includes(req)) {
    return ["low", "medium", "high", "max"].find(candidate => supported.includes(candidate)) ?? supported[0];
  }
  if (["high", "max", "xhigh"].includes(req)) {
    return ["high", "max", "medium", "low"].find(candidate => supported.includes(candidate)) ?? supported[0];
  }
  return supported[0];
}

export function resolveReasoningEffort(options: {
  model: string;
  scope: ReasoningScope;
  requested?: string;
  recovery?: boolean;
  runtimeOverride?: RuntimeReasoningOverride;
}): string | undefined {
  if (options.scope === "compaction" || options.runtimeOverride?.disabled) return undefined;
  const profile = resolveModelReasoningProfile(options.model);
  const supported = options.runtimeOverride?.supported ?? profile.supportedEfforts;
  if (supported.length === 0) return undefined;
  if (options.recovery) return mapReasoningEffort(profile.recoveryEffort ?? "low", supported);
  if (options.requested) return mapReasoningEffort(options.requested, supported);
  return mapReasoningEffort(profile.defaultEffort[options.scope], supported);
}

const KNOWN_EFFORT_TOKENS = ["minimal", "low", "medium", "high", "max", "xhigh"] as const;

export function parseUnsupportedReasoningEffortError(
  status: number,
  body: string,
): { matched: boolean; allowed?: string[] } {
  if (status !== 400) return { matched: false };
  if (!/reasoning_effort|disabling thinking|thinking.*not\s+support|unsupported.*effort/i.test(body)) {
    return { matched: false };
  }
  const hintMatch = body.match(/(?:please\s+use|allowed|supported|valid|one\s+of|must\s+be)[^.\n]{0,80}/i);
  if (!hintMatch) return { matched: true };
  const hint = hintMatch[0].toLowerCase();
  const matches: Array<{ index: number; token: string }> = [];
  for (const token of KNOWN_EFFORT_TOKENS) {
    const match = new RegExp(`\\b${token}\\b`).exec(hint);
    if (match) matches.push({ index: match.index, token });
  }
  matches.sort((a, b) => a.index - b.index);
  const allowed = matches.map(entry => entry.token);
  return { matched: true, allowed: allowed.length ? allowed : undefined };
}
