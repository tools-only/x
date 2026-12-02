import { readFileSync } from 'node:fs';
import { COLOR_LEGEND } from './arc_layered_python.ts';
import type { ActionContextStripData, EvolutionIntent, LayeredEnvAdapter, LoopSignals } from './layered_env_adapter.ts';
import { parseLoopSpec, type LoopSpec } from './layered_loop.ts';

/** ARC display policy; ordinary Core orchestration text remains domain-neutral. */
export function parseArcLoopSpec(body: string): LoopSpec {
  const spec = parseLoopSpec(body);
  const hidden = /\b(?:reset|reset_policy|min_untried_before_reset|discovery_followup_min)\b/i;
  for (const key of ['goal', 'handoff', 'batch_hint'] as const) {
    if (spec[key] && hidden.test(spec[key])) delete spec[key];
  }
  if (spec.note) {
    const note = body.trim().split('\n').filter(line => !hidden.test(line)).join(' ').replace(/\s+/g, ' ').trim();
    if (note) spec.note = note.slice(0, 140);
    else delete spec.note;
  }
  return spec;
}

type ArcLoopState = {
  batch?: { steps?: Array<{ new?: boolean; death?: boolean }>; executed?: number; surprise?: boolean; level_changed?: boolean; game_over?: boolean } | null;
  state?: string;
  budget_left?: number;
  level_budget_left?: number;
};

export const arcEnvAdapter: LayeredEnvAdapter = {
  policy() {
    return {
      correctiveMax: Number(process.env.ARC_LAYERED_CORRECTIVE_MAX ?? 4),
      maxTimeoutsPerLevel: 3,
      maxHostAutoConsultsPerLevel: 1,
      deterministicGraphFriction: true,
      progressEvolution: process.env.ARC_LAYERED_PROGRESS_EVOLUTION !== '0',
    };
  },
  componentOptions() {
    return { verification: {
      maxExpressionChars: process.env.ARC_LAYERED_VERIFY_CAPACITY === '0' ? 320 : 800,
      maxRules: process.env.ARC_LAYERED_VERIFY_CAPACITY === '0' ? 6 : 8,
      falsificationWitnesses: process.env.ARC_LAYERED_VERIFY_WITNESSES === '0' ? 1 : 2,
    } };
  },
  evolutionPrompt(intent: EvolutionIntent, context) {
    const tasks: Record<EvolutionIntent, string> = {
      observation_offload: 'Consolidate repeated observation into one compact, read-only, zero-argument state tool. Validate it on recorded observations before binding.',
      strategy_repair: 'Check RESET_AUDIT, predictions, and Goal/Progress criteria. Repair any failing goal/reset-efficiency condition with a concrete Action Delta or bind an executable guard.',
      completion_check: 'Examine the transition before completion and the completed state; author a coordinate-free read-only completion_check tool and validate both via trial_at (before->False, after->True).',
      stall_reframe: 'Synthesize cross-attempt failures and GRAPH FRONTIER to isolate hidden shared assumptions, derive combinatorial/goal hypotheses, and pick a minimal divergence probe.',
    };
    return { intent, text: context.proseRewriteBlocked ? `${tasks[intent]} Do not rewrite prose strategy without executable evidence.` : tasks[intent], proseRewriteBlocked: context.proseRewriteBlocked };
  },
  renderActionContextStrip(data: ActionContextStripData) {
    return [
      data.stateDigest && `STATE DIGEST: ${data.stateDigest}`,
      data.continuity && `CONTINUITY: ${data.continuity}`,
      data.graphFrontier && `GRAPH FRONTIER: ${data.graphFrontier}`,
      data.knownEdgesHere && `KNOWN EDGES HERE: ${data.knownEdgesHere}`,
      data.pendingRecovery && `RECOVERY: ${data.pendingRecovery}`,
      data.reframerBriefing && `HOST REFRAMER BRIEFING: ${data.reframerBriefing}`,
    ].filter(Boolean).join('\n');
  },
  systemPrompt(flags, maxActionsPerCall, harnessProfile) {
    const name = harnessProfile ? 'arc_layered_system_harness.md' : 'arc_layered_system.md';
    return readFileSync(new URL(`./prompts/${name}`, import.meta.url), 'utf8')
      .replace(/\{\{\?(\w+)\}\}\n?([\s\S]*?)\{\{\/\1\}\}\n?/g, (_, flag, body) => flags[flag] ? body : '')
      .replaceAll('{{color_legend}}', COLOR_LEGEND)
      .replaceAll('{{max_actions_per_call}}', String(maxActionsPerCall));
  },
  loopSignals(state) {
    const s = (state ?? {}) as ArcLoopState;
    const steps = s.batch?.steps ?? [];
    const executed = s.batch?.executed ?? steps.length;
    return {
      executed,
      new_states: steps.filter(step => Boolean(step?.new)).length,
      failures: steps.filter(step => Boolean(step?.death)).length,
      surprises: s.batch?.surprise ? 1 : 0,
      completed: Boolean(s.batch?.level_changed) || s.state === "WIN",
      budget_exhausted: (s.budget_left ?? 1) === 0 || (s.level_budget_left ?? 1) === 0,
      time_exhausted: false,
      facts: [],
    } satisfies LoopSignals;
  },
};
