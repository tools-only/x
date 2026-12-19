/** Completed TASK tool waits. Wall time is the union of intervals, not the sum of overlapping calls. */
export type ToolWait = { tool?: string; start_ms?: number | null; end_ms?: number | null; elapsed_ms?: number | null };

export function summarizeToolWaits(calls: ToolWait[], pending = 0) {
  const intervals: Array<[number, number]> = [];
  let unknown = 0;
  let last: { tool: string; elapsed_s: number } | undefined;
  for (const call of calls) {
    const start = call.start_ms;
    const end = call.end_ms;
    if (typeof start !== "number" || !Number.isFinite(start)
      || typeof end !== "number" || !Number.isFinite(end) || end < start) {
      unknown++;
      continue;
    }
    intervals.push([start, end]);
    last = { tool: String(call.tool ?? "unknown"), elapsed_s: Math.round((end - start) / 1000) };
  }
  intervals.sort((a, b) => a[0] - b[0]);
  let wallMs = 0;
  let left = -Infinity;
  let right = -Infinity;
  for (const [start, end] of intervals) {
    if (start > right) {
      if (right !== -Infinity) wallMs += right - left;
      left = start;
      right = end;
    } else right = Math.max(right, end);
  }
  if (right !== -Infinity) wallMs += right - left;
  return { task_tool_wall_s: Math.round(wallMs / 1000), last_tool: last,
    pending_tools: pending, unknown_duration_tools: unknown };
}
