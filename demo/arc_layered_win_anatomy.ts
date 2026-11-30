export interface WinTransition {
  step: number;
  level: number;
  action: string;
  before: number[][];
  after: number[][];
}

export interface MonotonicFeatureCandidate {
  feature: string;
  startValue: number;
  preWinValue: number;
  postWinValue: number;
  direction: "decreasing" | "increasing";
}

export interface WinAnatomyPacket {
  completedLevel: number;
  totalActionsOnLevel: number;
  finalTransitions: WinTransition[];
  winningAnimationSummary: string | null;
  invariantRegionsExcluded: string[];
  monotonicFeatureCandidates: MonotonicFeatureCandidate[];
}

function valid(frame: number[][]): boolean {
  return frame.length > 0 && frame[0].length > 0 && frame.every(row => row.length === frame[0].length);
}

function changed(before: number[][], after: number[][]): string[] {
  const positions: string[] = [];
  for (let y = 0; y < before.length; y++) for (let x = 0; x < before[y].length; x++) {
    if (before[y][x] !== after[y]?.[x]) positions.push(`${x},${y}`);
  }
  return positions;
}

function modal(frame: number[][]): number {
  const counts = new Map<number, number>();
  for (const row of frame) for (const value of row) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0][0];
}

function regions(frame: number[][], excluded: Set<string>): number {
  const background = modal(frame), seen = new Set<string>();
  let count = 0;
  for (let y = 0; y < frame.length; y++) for (let x = 0; x < frame[y].length; x++) {
    const key = `${x},${y}`;
    if (frame[y][x] === background || seen.has(key) || excluded.has(key)) continue;
    count++;
    const pending: Array<[number, number]> = [[x, y]];
    seen.add(key);
    while (pending.length) {
      const [cx, cy] = pending.pop()!;
      for (const [nx, ny] of [[cx - 1, cy], [cx + 1, cy], [cx, cy - 1], [cx, cy + 1]]) {
        const neighbor = `${nx},${ny}`;
        if (frame[ny]?.[nx] !== frame[cy][cx] || seen.has(neighbor) || excluded.has(neighbor)) continue;
        seen.add(neighbor);
        pending.push([nx, ny]);
      }
    }
  }
  return count;
}

export function buildWinAnatomy(level: number, transitions: WinTransition[], totalActions: number): WinAnatomyPacket {
  const finalTransitions = transitions.filter(t => t.level === level).slice(-5);
  const packet: WinAnatomyPacket = { completedLevel: level, totalActionsOnLevel: totalActions, finalTransitions,
    winningAnimationSummary: null, invariantRegionsExcluded: [], monotonicFeatureCandidates: [] };
  const lastReset = transitions.findLastIndex(t => t.action === "RESET");
  const evidence = transitions.slice(lastReset + 1).filter(t => t.level === level);
  if (!evidence.length || evidence.some(t => !valid(t.before) || !valid(t.after) ||
    t.before.length !== t.after.length || t.before[0].length !== t.after[0].length)) return packet;
  const final = finalTransitions.at(-1);
  if (final && valid(final.before) && valid(final.after) &&
    final.before.length === final.after.length && final.before[0].length === final.after[0].length) {
    packet.winningAnimationSummary = `${finalTransitions.length} frame transition${finalTransitions.length === 1 ? "" : "s"}; ` +
      `${changed(final.before, final.after).length} changed cells on final action`;
  }
  const tiles = new Map<string, Map<string, Set<string>>>();
  for (const t of evidence) {
    for (const pos of changed(t.before, t.after)) {
      const [x, y] = pos.split(",").map(Number), tile = `${Math.floor(x / 4) * 4},${Math.floor(y / 4) * 4}`;
      const actions = tiles.get(tile) ?? new Map<string, Set<string>>();
      const positions = actions.get(pos) ?? new Set<string>();
      positions.add(t.action);
      actions.set(pos, positions);
      tiles.set(tile, actions);
    }
  }
  const excluded = new Set<string>();
  for (const [tile, positions] of tiles) {
    const recurring = [...positions].filter(([position, actions]) => actions.size >= 2 &&
      evidence.filter(t => changed(t.before, t.after).includes(position)).length >= 3);
    if (!recurring.length) continue;
    for (const [position] of recurring) excluded.add(position);
    packet.invariantRegionsExcluded.push(`tile(${tile}): ${recurring.length} recurring positions`);
  }
  const frames = [evidence[0].before, ...evidence.map(t => t.after)];
  const values = frames.map(f => regions(f, excluded));
  const preWin = values.slice(0, -1);
  if (preWin.length > 1) {
    const decreasing = preWin.every((v, i) => !i || v <= preWin[i - 1]);
    const increasing = preWin.every((v, i) => !i || v >= preWin[i - 1]);
    if ((decreasing || increasing) && preWin.some(v => v !== preWin[0])) packet.monotonicFeatureCandidates.push({
      feature: "non_modal_regions", startValue: values[0], preWinValue: values.at(-2)!, postWinValue: values.at(-1)!,
      direction: decreasing ? "decreasing" : "increasing",
    });
  }
  return packet;
}
