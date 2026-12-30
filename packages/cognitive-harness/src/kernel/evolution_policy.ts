import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export type EvolutionLayer = "L1" | "L2" | "L3" | "L4" | "L5";
export const ALL_EVOLUTION_LAYERS: readonly EvolutionLayer[] = ["L1", "L2", "L3", "L4", "L5"];

export type LayerStats = {
  weight: number;
  tries: number;
  wins: number;
  reverts: number;
  stale_streak: number;
};

export type EvolutionComponentIdentity = { kind: string; name: string; version: number };

export type PendingReviewAttribution = {
  changed_components?: EvolutionComponentIdentity[];
  sequence: number;
  boundary: number;
  layers: EvolutionLayer[];
  window_remaining: number;
  had_mutation: boolean;
  baseline_error_rate: number;
  baseline_unit_tokens: number;
  window_improved: boolean;
  window_noisy?: boolean;
  window_reverted: boolean;
  window_invoked: boolean;
  window_material_exposed?: boolean;
  window_material_indexed?: boolean;
  window_errors: number;
  window_units: number;
  window_tokens_sum: number;
  window_comparable: boolean;
};

export type EvolutionRewardRecord = {
  sequence: number;
  boundary: number;
  reward: -1 | -0.5 | 0 | 1;
  reason: string;
  layers: EvolutionLayer[];
};

export type EvolutionPolicyMode = "normal" | "escalate_higher";

export type EvolutionPolicyState = {
  version: 1;
  eta: number;
  floor: number;
  allowed_layers: EvolutionLayer[];
  layers: Record<EvolutionLayer, LayerStats>;
  pending?: PendingReviewAttribution;
  last_reward?: EvolutionRewardRecord;
  low_stale_streak: number;
  mode: EvolutionPolicyMode;
  updates: number;
};

export type EvolutionPolicyObservation = {
  sequence: number;
  improved?: boolean;
  noisy?: boolean;
  comparable: boolean;
  valid: boolean;
  unitErrors: number;
  unitTokens: number;
  mutatedLayerInvoked: boolean;
  mutatedMaterialExposed?: boolean;
  mutatedMaterialIndexed?: boolean;
  trialReverted: boolean;
  revertedLayers?: readonly EvolutionLayer[];
};

export type EvolutionPolicyUpdateResult = {
  settled: boolean;
  reward?: -1 | -0.5 | 0 | 1;
  reason?: string;
  layers?: EvolutionLayer[];
  weights: Record<EvolutionLayer, number>;
  mode: EvolutionPolicyMode;
};

export type EvolutionPolicyDossierSnapshot = {
  mode: EvolutionPolicyMode;
  eta: number;
  floor: number;
  low_stale_streak: number;
  layer_weights: Record<EvolutionLayer, number>;
  recommended_layers: EvolutionLayer[];
  last_reward: EvolutionRewardRecord | null;
  pending_layers: EvolutionLayer[];
  layer_stats: Record<EvolutionLayer, LayerStats>;
};

const round4 = (n: number): number => Number(n.toFixed(4));

function normalizeLayers(raw?: readonly string[]): EvolutionLayer[] {
  const valid = new Set<string>(ALL_EVOLUTION_LAYERS);
  if (!raw || raw.length === 0) return [...ALL_EVOLUTION_LAYERS];
  const out: EvolutionLayer[] = [];
  for (const item of raw) {
    const upper = String(item ?? "").trim().toUpperCase();
    if (valid.has(upper) && !out.includes(upper as EvolutionLayer)) {
      out.push(upper as EvolutionLayer);
    }
  }
  return out.length > 0 ? out : [...ALL_EVOLUTION_LAYERS];
}

function initialLayers(allowed: readonly EvolutionLayer[]): Record<EvolutionLayer, LayerStats> {
  const u = round4(1 / allowed.length);
  const out = {} as Record<EvolutionLayer, LayerStats>;
  for (const layer of ALL_EVOLUTION_LAYERS) {
    out[layer] = {
      weight: allowed.includes(layer) ? u : 0,
      tries: 0,
      wins: 0,
      reverts: 0,
      stale_streak: 0,
    };
  }
  return out;
}

/**
 * Inner-loop online credit assignment over the five cognitive capability layers (MWLE).
 * Uses multiplicative weights (Hedge / Exponential Weights) over allowed layers with a
 * non-starvation floor, preserving tri-valued semantics when no comparable feedback exists.
 */
export class EvolutionPolicyStore {
  private readonly filePath: string;
  private state: EvolutionPolicyState;

  constructor(
    filePath: string,
    opts?: { allowedLayers?: readonly string[]; eta?: number; floor?: number },
  ) {
    this.filePath = filePath;
    const allowed = normalizeLayers(opts?.allowedLayers);
    const eta = typeof opts?.eta === "number" && Number.isFinite(opts.eta) && opts.eta >= 0 ? opts.eta : 0.7;
    const rawFloor = typeof opts?.floor === "number" && Number.isFinite(opts.floor) && opts.floor >= 0 ? opts.floor : 0.04;
    const floor = Math.min(rawFloor, 1 / Math.max(2, allowed.length * 2));
    const loaded = this.tryLoad();
    if (loaded && loaded.version === 1) {
      this.state = {
        ...loaded,
        eta,
        floor,
        allowed_layers: allowed,
      };
      this.renormalize();
    } else {
      this.state = {
        version: 1,
        eta,
        floor,
        allowed_layers: allowed,
        layers: initialLayers(allowed),
        low_stale_streak: 0,
        mode: "normal",
        updates: 0,
      };
    }
  }

  private tryLoad(): EvolutionPolicyState | undefined {
    if (!existsSync(this.filePath)) return undefined;
    try {
      return JSON.parse(readFileSync(this.filePath, "utf8")) as EvolutionPolicyState;
    } catch {
      return undefined;
    }
  }

  private persist(): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.state, null, 2), "utf8");
    renameSync(tmp, this.filePath);
  }

  private renormalize(): void {
    const allowed = this.state.allowed_layers;
    const k = allowed.length;
    if (k === 0) return;
    const floor = Math.min(this.state.floor, 1 / (k * 2));
    let sum = 0;
    for (const layer of ALL_EVOLUTION_LAYERS) {
      if (!allowed.includes(layer)) {
        this.state.layers[layer].weight = 0;
      } else {
        const w = this.state.layers[layer].weight;
        sum += Number.isFinite(w) && w > 0 ? w : 1;
      }
    }
    if (sum <= 0) sum = k;
    for (const layer of allowed) {
      const raw = this.state.layers[layer].weight;
      const prob = (Number.isFinite(raw) && raw > 0 ? raw : 1) / sum;
      this.state.layers[layer].weight = round4((1 - k * floor) * prob + floor);
    }
  }

  private computeMode(): EvolutionPolicyMode {
    const lowLayers = this.state.allowed_layers.filter(l => l === "L1" || l === "L2" || l === "L3");
    const highLayers = this.state.allowed_layers.filter(l => l === "L4" || l === "L5");
    if (highLayers.length === 0 || lowLayers.length === 0 || this.state.low_stale_streak < 2) return "normal";
    const avgLow = lowLayers.reduce((s, l) => s + this.state.layers[l].weight, 0) / lowLayers.length;
    const avgHigh = highLayers.reduce((s, l) => s + this.state.layers[l].weight, 0) / highLayers.length;
    return avgHigh > avgLow ? "escalate_higher" : "normal";
  }

  private weightsMap(): Record<EvolutionLayer, number> {
    return {
      L1: this.state.layers.L1.weight,
      L2: this.state.layers.L2.weight,
      L3: this.state.layers.L3.weight,
      L4: this.state.layers.L4.weight,
      L5: this.state.layers.L5.weight,
    };
  }

  private applyReward(
    layers: EvolutionLayer[],
    reward: -1 | -0.5 | 0 | 1,
    reason: string,
    sequence: number,
    boundary: number,
  ): void {
    const validLayers = layers.filter(l => this.state.allowed_layers.includes(l));
    if (validLayers.length === 0) return;

    const eta = this.state.eta;
    for (const layer of validLayers) {
      const stat = this.state.layers[layer];
      stat.tries += 1;
      if (reward > 0) {
        stat.wins += 1;
        stat.stale_streak = 0;
      } else if (reward < 0) {
        if (reason === "reverted_or_harm" || reason === "harm_or_error_increase") stat.reverts += 1;
        stat.stale_streak += 1;
      }
      if (reward !== 0 && eta > 0) {
        const current = stat.weight > 0 ? stat.weight : 1 / this.state.allowed_layers.length;
        stat.weight = current * Math.exp(eta * reward);
      }
    }
    if (reward !== 0 && eta > 0) {
      this.renormalize();
    }

    const touchedLow = validLayers.some(l => l === "L1" || l === "L2" || l === "L3");
    const touchedHigh = validLayers.some(l => l === "L4" || l === "L5");
    if (reward > 0) {
      this.state.low_stale_streak = 0;
    } else if (reward < 0 && touchedLow && !touchedHigh) {
      this.state.low_stale_streak += 1;
    } else if (touchedHigh) {
      this.state.low_stale_streak = 0;
    }

    this.state.mode = this.computeMode();
    this.state.updates += 1;
    this.state.last_reward = { sequence, boundary, reward, reason, layers: validLayers };
    this.state.pending = undefined;
    this.persist();
  }

  get mode(): EvolutionPolicyMode {
    return this.state.mode;
  }

  get pendingLayers(): EvolutionLayer[] {
    return this.state.pending ? [...this.state.pending.layers] : [];
  }

  wasChangedComponentUsed(used: readonly EvolutionComponentIdentity[]): boolean {
    // Legacy pending state has no exact identity evidence; never infer it from a layer.
    return (this.state.pending?.changed_components ?? []).some(changed =>
      used.some(item => item.kind === changed.kind && item.name === changed.name && item.version === changed.version));
  }

  recordReviewCompleted(info: {
    changedComponents?: readonly EvolutionComponentIdentity[];
    sequence: number;
    boundary: number;
    changedLayers: readonly EvolutionLayer[];
    decision: string;
    window?: number;
    baselineErrorRate?: number;
    baselineUnitTokens?: number;
  }): void {
    const layers = [...new Set(info.changedLayers)].filter(l => this.state.allowed_layers.includes(l));
    if (layers.length === 0) return;

    if (layers.some(l => l === "L4" || l === "L5")) {
      this.state.low_stale_streak = 0;
      this.state.mode = "normal";
    }

    const windowSize = Math.max(1, Math.min(10, Math.floor(info.window ?? 2)));
    this.state.pending = {
      changed_components: (info.changedComponents ?? []).map(({ kind, name, version }) => ({ kind, name, version })),
      sequence: info.sequence,
      boundary: info.boundary,
      layers,
      window_remaining: windowSize,
      had_mutation: true,
      baseline_error_rate: Math.max(0, Number(info.baselineErrorRate ?? 0) || 0),
      baseline_unit_tokens: Math.max(0, Number(info.baselineUnitTokens ?? 0) || 0),
      window_improved: false,
      window_reverted: false,
      window_invoked: false,
      window_errors: 0,
      window_units: 0,
      window_tokens_sum: 0,
      window_comparable: false,
    };
    this.persist();
  }

  observeUnit(obs: EvolutionPolicyObservation): EvolutionPolicyUpdateResult {
    const pending = this.state.pending;
    if (obs.trialReverted) {
      const revertLayers = obs.revertedLayers && obs.revertedLayers.length > 0
        ? [...new Set(obs.revertedLayers)]
        : pending ? [...pending.layers] : [];
      if (revertLayers.length > 0) {
        this.applyReward(
          revertLayers,
          -1,
          "reverted_or_harm",
          pending?.sequence ?? obs.sequence,
          pending?.boundary ?? 0,
        );
        return {
          settled: true,
          reward: -1,
          reason: "reverted_or_harm",
          layers: revertLayers,
          weights: this.weightsMap(),
          mode: this.state.mode,
        };
      }
    }

    if (!pending) {
      return { settled: false, weights: this.weightsMap(), mode: this.state.mode };
    }

    pending.window_units += 1;
    pending.window_remaining -= 1;
    pending.window_errors += Math.max(0, Number(obs.unitErrors ?? 0) || 0);
    pending.window_tokens_sum += Math.max(0, Number(obs.unitTokens ?? 0) || 0);
    if (obs.comparable) pending.window_comparable = true;
    if (obs.improved === true) pending.window_improved = true;
    if (obs.noisy === true) pending.window_noisy = true;
    if (obs.mutatedLayerInvoked) pending.window_invoked = true;
    if (obs.mutatedMaterialExposed) pending.window_material_exposed = true;
    if (obs.mutatedMaterialIndexed) pending.window_material_indexed = true;
    if (obs.trialReverted) pending.window_reverted = true;

    if (pending.window_remaining > 0) {
      this.persist();
      return { settled: false, weights: this.weightsMap(), mode: this.state.mode };
    }

    const avgErrorRate = pending.window_errors / Math.max(1, pending.window_units);
    const avgTokens = pending.window_tokens_sum / Math.max(1, pending.window_units);
    const tokenReduced = pending.baseline_unit_tokens > 0 && avgTokens <= pending.baseline_unit_tokens * 0.9;
    const errorReduced = avgErrorRate < pending.baseline_error_rate;
    const errorIncreased = avgErrorRate > pending.baseline_error_rate;

    let reward: -1 | -0.5 | 0 | 1;
    let reason: string;
    if (pending.window_reverted) {
      reward = -1;
      reason = "reverted_or_harm";
    } else if (pending.window_improved && pending.window_invoked) {
      reward = 1;
      reason = "confirmed_win";
    } else if (!pending.window_comparable && pending.window_invoked && (errorReduced || (tokenReduced && !errorIncreased))) {
      reward = 1;
      reason = "confirmed_win_efficiency";
    } else if (pending.window_improved) {
      // An uninvoked layer gets no credit for the gain, but a gain is not evidence of harm either.
      reward = 0;
      reason = "inconclusive_improved_without_invocation";
    } else if (errorIncreased) {
      reward = -1;
      reason = "harm_or_error_increase";
    } else if (pending.window_material_exposed && !pending.window_invoked) {
      // Injected text has no invocation receipt. Neither silent use nor non-use is established.
      reward = 0;
      reason = "inconclusive_material_exposure";
    } else if (!pending.window_comparable && pending.window_material_indexed && !pending.window_invoked) {
      // Host consistency gate kept unverified memory on-demand; without comparable feedback, non-use is inconclusive.
      reward = 0;
      reason = "inconclusive_material_indexed";
    } else if (pending.window_noisy) {
      // Noisy evaluations should not thrash layer weights.
      reward = 0;
      reason = "inconclusive_noisy_eval";
    } else if (pending.window_comparable || !pending.window_invoked) {
      reward = -0.5;
      reason = pending.window_invoked ? "stale_no_improvement" : "stale_or_dangling";
    } else {
      reward = 0;
      reason = "inconclusive_unscored";
    }

    const layers = [...pending.layers];
    this.applyReward(layers, reward, reason, pending.sequence, pending.boundary);
    return {
      settled: true,
      reward,
      reason,
      layers,
      weights: this.weightsMap(),
      mode: this.state.mode,
    };
  }

  recommendedLayers(): EvolutionLayer[] {
    return [...this.state.allowed_layers]
      .sort((a, b) => {
        const weightOrder = this.state.layers[b].weight - this.state.layers[a].weight;
        if (weightOrder !== 0 || this.state.mode !== "escalate_higher") return weightOrder;
        const high = (layer: EvolutionLayer): number => Number(layer === "L4" || layer === "L5");
        return high(b) - high(a);
      })
      .slice(0, 2);
  }

  snapshotForDossier(): EvolutionPolicyDossierSnapshot {
    return {
      mode: this.state.mode,
      eta: this.state.eta,
      floor: this.state.floor,
      low_stale_streak: this.state.low_stale_streak,
      layer_weights: this.weightsMap(),
      recommended_layers: this.recommendedLayers(),
      last_reward: this.state.last_reward ?? null,
      pending_layers: this.pendingLayers,
      layer_stats: {
        L1: { ...this.state.layers.L1 },
        L2: { ...this.state.layers.L2 },
        L3: { ...this.state.layers.L3 },
        L4: { ...this.state.layers.L4 },
        L5: { ...this.state.layers.L5 },
      },
    };
  }
}
