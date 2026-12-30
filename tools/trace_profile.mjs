#!/usr/bin/env node
/**
 * Zero-dependency run-trace telemetry profiler for cognitive-harness runs.
 * Reports L1-L5 active layer balance, tool/orchestration/supported-memory counts,
 * revised unsupported memories, action ops, control-plane blocks, and model call telemetry.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_LAYER_BY_KIND = {
  tool: "L1",
  memory: "L2",
  prompt: "L3",
  skill: "L3",
  subagent: "L4",
  orchestration: "L5",
};

function readJsonSafe(filePath) {
  if (!existsSync(filePath)) return undefined;
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return undefined;
  }
}

function readJsonlSafe(filePath) {
  if (!existsSync(filePath)) return [];
  const text = readFileSync(filePath, "utf8");
  const rows = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      rows.push(JSON.parse(trimmed));
    } catch {
      // Ignore malformed trailing lines in partial traces.
    }
  }
  return rows;
}

function collectCandidateRoots(runDir) {
  const root = resolve(runDir);
  const roots = [root];
  for (const sub of ["harness", "01-full", join("01-full", "harness")]) {
    const candidate = join(root, sub);
    if (existsSync(candidate) && !roots.includes(candidate)) roots.push(candidate);
  }
  return roots;
}

function readActiveComponents(roots) {
  for (const base of roots) {
    const state = readJsonSafe(join(base, "state.json"));
    if (state?.capability?.activeRefs && Array.isArray(state.capability.activeRefs)) {
      return state.capability.activeRefs;
    }
  }
  const refs = [];
  for (const base of roots) {
    const compDir = join(base, "components");
    const heads = readJsonSafe(join(compDir, "HEAD.json"));
    if (!heads || typeof heads !== "object") continue;
    for (const [key, version] of Object.entries(heads)) {
      const slash = key.indexOf("/");
      if (slash <= 0) continue;
      const kind = key.slice(0, slash);
      const name = key.slice(slash + 1);
      const item = readJsonSafe(join(compDir, kind, name, `v${version}.json`));
      if (!item || item.retired || item.status === "dormant" || item.status === "quarantined") continue;
      refs.push({
        kind: item.kind ?? kind,
        name: item.name ?? name,
        version: item.version ?? version,
        hash: item.hash ?? "",
        layer: item.layer,
        status: item.status ?? "active",
        verification: item._host?.proof?.outcome ?? (Object.keys(item.verify ?? {}).length ? "pending" : "unverified"),
      });
    }
    if (refs.length > 0) break;
  }
  return refs;
}

function bump(map, key, amount = 1) {
  map[key] = (map[key] ?? 0) + amount;
}

export function profileRunDir(runDir) {
  const roots = collectCandidateRoots(runDir);
  const eventsFiles = roots.map(base => join(base, "events.jsonl")).filter(existsSync);
  const processFiles = roots.map(base => join(base, "process-events.jsonl")).filter(existsSync);
  const modelTraceFiles = roots.map(base => join(base, "model-trace.jsonl")).filter(existsSync);
  const runtimeStatePath = roots.map(base => join(base, "runtime-state.json")).find(existsSync);

  const events = eventsFiles.flatMap(readJsonlSafe);
  const processEvents = processFiles.flatMap(readJsonlSafe);
  const modelTrace = modelTraceFiles.flatMap(readJsonlSafe);
  const runtimeState = runtimeStatePath ? readJsonSafe(runtimeStatePath) : undefined;
  const activeRefs = readActiveComponents(roots);

  const activeByLayer = { L1: 0, L2: 0, L3: 0, L4: 0, L5: 0 };
  let toolOrchestrationOrSupportedMemoryCount = 0;
  let otherComponentCount = 0;
  const revisedUnsupportedMemories = [];
  for (const ref of activeRefs) {
    const layer = ref.layer && Object.hasOwn(activeByLayer, ref.layer)
      ? ref.layer
      : DEFAULT_LAYER_BY_KIND[ref.kind] ?? "L2";
    activeByLayer[layer]++;
    const toolOrchestrationOrSupportedMemory = ref.kind === "tool"
      || ref.kind === "orchestration"
      || (ref.kind === "memory" && ref.verification === "supported");
    if (toolOrchestrationOrSupportedMemory) toolOrchestrationOrSupportedMemoryCount++;
    else otherComponentCount++;
    if (ref.kind === "memory" && ref.verification !== "supported" && Number(ref.version ?? 1) >= 2) {
      revisedUnsupportedMemories.push(`${ref.kind}/${ref.name}@v${ref.version ?? 1}:${ref.hash ?? ""}`);
    }
  }

  const actionsByOp = {};
  let blockedActions = 0;
  let unsupportedActions = 0;
  let verifyBeforeSubmitBlocks = 0;
  let repeatCircuitBlocks = 0;
  const seenActionRows = new Set();
  for (const row of [...events, ...processEvents]) {
    const isActionEvent = row.kind === "action" || row.type === "action";
    if (!isActionEvent) continue;
    const payload = row.payload ?? row;
    const actionObj = payload.action && typeof payload.action === "object" ? payload.action : undefined;
    const op = String(actionObj?.op ?? payload.action ?? "unknown");
    const dedupeKey = `${row.seq ?? row.ts ?? ""}:${op}:${JSON.stringify(payload.receipt ?? "")}`;
    if (seenActionRows.has(dedupeKey)) continue;
    seenActionRows.add(dedupeKey);
    bump(actionsByOp, op);
    const err = String(payload.receipt?.error ?? "");
    if (err === "unsupported action") unsupportedActions++;
    if (err.includes("blocked")) blockedActions++;
    if (err.includes("verifyBeforeSubmit")) verifyBeforeSubmitBlocks++;
    if (err.includes("circuit breaker")) repeatCircuitBlocks++;
  }

  const boundUsesByKind = {};
  let boundUsesTotal = 0;
  let boundUsesOk = 0;
  const componentChangesByKind = {};
  let componentChangesTotal = 0;
  let exposureCount = 0;
  let reviewsCompleted = 0;
  let outcomesValid = 0;
  let outcomesInvalid = 0;

  for (const event of events) {
    if (event.kind === "component_exposure") {
      exposureCount += Array.isArray(event.payload?.components) ? event.payload.components.length : 1;
    } else if (event.kind === "bound_use") {
      boundUsesTotal++;
      if (event.payload?.ok !== false) boundUsesOk++;
      const kind = String(event.payload?.component?.kind ?? "unknown");
      bump(boundUsesByKind, kind);
    } else if (event.kind === "component_change") {
      componentChangesTotal++;
      bump(componentChangesByKind, String(event.payload?.kind ?? "unknown"));
    } else if (event.kind === "review" && event.payload?.completed) {
      reviewsCompleted++;
    } else if (event.kind === "unit_outcome") {
      if (event.payload?.valid === true) outcomesValid++;
      else if (event.payload?.valid === false) outcomesInvalid++;
    }
  }

  for (const row of processEvents) {
    if (row.type === "bound_use" && events.length === 0) {
      boundUsesTotal++;
      if (row.ok !== false) boundUsesOk++;
      bump(boundUsesByKind, String(row.component?.kind ?? "unknown"));
    } else if (row.type === "component_change" && events.length === 0) {
      componentChangesTotal++;
      bump(componentChangesByKind, String(row.kind ?? "unknown"));
    }
  }

  let modelCalls = 0;
  let modelHttp400 = 0;
  let modelErrors = 0;
  let reasoningAdapted = 0;
  let modelElapsedMs = 0;
  for (const row of modelTrace) {
    if (row.kind === "response") {
      modelCalls++;
      if (typeof row.elapsed_ms === "number") modelElapsedMs += row.elapsed_ms;
      if (row.status === 400) modelHttp400++;
      if (typeof row.status === "number" && row.status >= 400) modelErrors++;
    }
  }
  for (const row of processEvents) {
    if (row.type === "reasoning_effort_adapted") reasoningAdapted++;
    if (row.type === "model_response" && modelTrace.length === 0) {
      modelCalls++;
      if (typeof row.elapsed_ms === "number") modelElapsedMs += row.elapsed_ms;
      if (row.status === 400) modelHttp400++;
      if (typeof row.status === "number" && row.status >= 400) modelErrors++;
    }
  }

  const totalActions = Object.values(actionsByOp).reduce((a, b) => a + b, 0);
  return {
    runDir: resolve(runDir),
    sources: {
      eventsFiles: eventsFiles.length,
      processFiles: processFiles.length,
      modelTraceFiles: modelTraceFiles.length,
      hasRuntimeState: Boolean(runtimeStatePath),
      activeComponents: activeRefs.length,
    },
    cognitiveProfile: {
      activeByLayer,
      toolOrchestrationOrSupportedMemoryCount,
      otherComponentCount,
      toolOrchestrationOrSupportedMemoryRatio: activeRefs.length > 0
        ? Number((toolOrchestrationOrSupportedMemoryCount / activeRefs.length).toFixed(3)) : 0,
      revisedUnsupportedMemories,
    },
    telemetry: {
      componentChanges: { total: componentChangesTotal, byKind: componentChangesByKind },
      exposures: exposureCount,
      boundUses: { total: boundUsesTotal, ok: boundUsesOk, failed: boundUsesTotal - boundUsesOk, byKind: boundUsesByKind },
      actions: {
        total: totalActions,
        byOp: actionsByOp,
        blocked: blockedActions,
        verifyBeforeSubmitBlocks,
        repeatCircuitBlocks,
        unsupported: unsupportedActions,
      },
      modelCalls: {
        total: modelCalls,
        http400: modelHttp400,
        errors: modelErrors,
        reasoningAdapted,
        totalElapsedMs: modelElapsedMs,
      },
      outcomes: { valid: outcomesValid, invalid: outcomesInvalid },
      reviewsCompleted,
      activeControls: runtimeState?.policyEvaluation?.result?.controls ?? null,
    },
  };
}

function formatSummary(profile) {
  const { cognitiveProfile: cp, telemetry: t } = profile;
  return [
    `Run Directory: ${profile.runDir}`,
    `Sources: events=${profile.sources.eventsFiles}, process=${profile.sources.processFiles}, model_trace=${profile.sources.modelTraceFiles}, active_components=${profile.sources.activeComponents}`,
    `Layers (L1-L5): L1=${cp.activeByLayer.L1} L2=${cp.activeByLayer.L2} L3=${cp.activeByLayer.L3} L4=${cp.activeByLayer.L4} L5=${cp.activeByLayer.L5}`,
    `Components: tools_orchestrations_or_supported_memories=${cp.toolOrchestrationOrSupportedMemoryCount} other_components=${cp.otherComponentCount} ratio=${cp.toolOrchestrationOrSupportedMemoryRatio} revised_unsupported_memories=${cp.revisedUnsupportedMemories.length}`,
    `Component Changes: total=${t.componentChanges.total} ${JSON.stringify(t.componentChanges.byKind)}`,
    `Bound Uses: ok=${t.boundUses.ok}/${t.boundUses.total} exposures=${t.exposures} ${JSON.stringify(t.boundUses.byKind)}`,
    `Actions: total=${t.actions.total} blocked=${t.actions.blocked} (verify=${t.actions.verifyBeforeSubmitBlocks}, repeat=${t.actions.repeatCircuitBlocks}) unsupported=${t.actions.unsupported} ops=${JSON.stringify(t.actions.byOp)}`,
    `Model Calls: total=${t.modelCalls.total} errors=${t.modelCalls.errors} http400=${t.modelCalls.http400} reasoning_adapted=${t.modelCalls.reasoningAdapted} elapsed_ms=${t.modelCalls.totalElapsedMs}`,
    `Outcomes: valid=${t.outcomes.valid} invalid=${t.outcomes.invalid} reviews_completed=${t.reviewsCompleted}`,
    ...(t.activeControls ? [`Active L5 Controls: ${JSON.stringify(t.activeControls)}`] : []),
  ].join("\n");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const asJson = args.includes("--json");
  const target = args.find(arg => !arg.startsWith("--"));
  if (!target) {
    process.stderr.write("Usage: node tools/trace_profile.mjs <run_dir> [--json]\n");
    process.exitCode = 1;
  } else {
    const profile = profileRunDir(target);
    process.stdout.write((asJson ? JSON.stringify(profile, null, 2) : formatSummary(profile)) + "\n");
  }
}
