export type AsyncJobState = "running" | "succeeded" | "failed" | "timed_out" | "canceled";

export interface AsyncJobSummary {
  job_id: string;
  label: string;
  state: AsyncJobState;
  elapsed_s: number;
  max_wall_s: number;
  requested_wall_s?: number;
  configured_max_wall_s?: number;
  wall_limit_reasons?: string[];
  end_reason?: string;
  exit_code: number | null;
  log_ref: string;
  log_bytes: number;
  unread_bytes: number;
  tail_preview: string;
  command_preview: string;
  /** Opaque ref to the persisted result JSON written on terminal transition. */
  result_ref?: string;
  /** Optional caller-supplied checkpoint artifact ref (provenance; not a resume protocol). */
  checkpoint_ref?: string;
  /** Optional lineage to an earlier job whose workspace/result this job continues. */
  resumed_from?: string;
}

export interface AsyncJobPolicy {
  enabled?: boolean;
  /** Experimental execution facts in existing job receipts; no permission or lifecycle change. */
  executionFacts?: boolean;
  maxConcurrentJobs?: number;
  defaultJobWallSeconds?: number;
  maxJobWallSeconds?: number;
  maxWaitSeconds?: number;
  maxWaitCallsPerUnit?: number;
  maxConsecutiveIdleWaits?: number;
  blockLongSleepSeconds?: number;
}

export function isTerminalJobState(state: AsyncJobState): boolean {
  return state !== "running";
}

function compactTail(raw: string, maxChars = 140): string {
  const flat = String(raw || "").replace(/\s+/g, " ").trim();
  if (!flat) return "";
  return flat.length <= maxChars ? flat : `...${flat.slice(-(maxChars - 3))}`;
}

export function formatBackgroundJobsBlock(
  jobs: readonly AsyncJobSummary[],
  unreadCompleted: readonly AsyncJobSummary[],
): string {
  if (jobs.length === 0 && unreadCompleted.length === 0) return "";
  const running = jobs.filter(job => job.state === "running");
  if (running.length === 0 && unreadCompleted.length === 0) return "";
  const lines: string[] = ["[Background Jobs]"];
  for (const job of running) {
    const refs = `${job.checkpoint_ref ? ` checkpoint_ref=${job.checkpoint_ref}` : ""}${job.resumed_from ? ` resumed_from=${job.resumed_from}` : ""}`;
    lines.push(
      `running: ${job.job_id} "${job.label}" ${job.elapsed_s.toFixed(1)}s/${job.max_wall_s}s +${job.unread_bytes}B log_ref=${job.log_ref}${refs}`,
    );
  }
  for (const job of unreadCompleted) {
    const tail = compactTail(job.tail_preview);
    const refs = `${job.result_ref ? ` result_ref=${job.result_ref}` : ""}${job.checkpoint_ref ? ` checkpoint_ref=${job.checkpoint_ref}` : ""}${job.resumed_from ? ` resumed_from=${job.resumed_from}` : ""}`;
    lines.push(
      `completed_unread: ${job.job_id} "${job.label}" state=${job.state} exit_code=${job.exit_code ?? "null"} ${job.elapsed_s.toFixed(1)}s log_ref=${job.log_ref}${refs}${job.end_reason ? ` end_reason=${job.end_reason}` : ""}${tail ? ` tail="${tail}"` : ""}`,
    );
  }
  return lines.join("\n");
}

export function formatJobCompletionNotice(completed: readonly AsyncJobSummary[]): string {
  if (completed.length === 0) return "";
  const lines: string[] = ["", "[background_job_completed]"];
  for (const job of completed) {
    const tail = compactTail(job.tail_preview);
    const refs = `${job.result_ref ? ` result_ref=${job.result_ref}` : ""}${job.checkpoint_ref ? ` checkpoint_ref=${job.checkpoint_ref}` : ""}${job.resumed_from ? ` resumed_from=${job.resumed_from}` : ""}`;
    lines.push(
      `job_id=${job.job_id} label="${job.label}" state=${job.state} exit_code=${job.exit_code ?? "null"} elapsed_s=${job.elapsed_s.toFixed(1)} log_ref=${job.log_ref}${refs}${job.end_reason ? ` end_reason=${job.end_reason}` : ""}${tail ? ` tail="${tail}"` : ""} (call read_folded_output(ref="${job.log_ref}", offset=0, max_chars=4000) for full log)`,
    );
  }
  return lines.join("\n");
}

const SLEEP_UNIT_MULT: Record<string, number> = {
  "": 1,
  s: 1,
  m: 60,
  h: 3600,
  d: 86400,
};

const POSIX_SLEEP_CMD_RE = /(?:^|[;&|()]\s*|\b(?:timeout\s+(?:-\S+\s+)*\S+)\s+)sleep\s+(\d+(?:\.\d+)?)([smhd]?)\b/gi;
const PS_SLEEP_CMD_RE = /(?:^|[;&|()]\s*)start-sleep\s+(?:(?:-s(?:econds)?\s+)?(\d+(?:\.\d+)?)|-m(?:illiseconds)?\s+(\d+(?:\.\d+)?))\b/gi;
const PY_INLINE_SLEEP_RE = /\bpython(?:3(?:\.\d+)?)?\b[^\n]*?\s-c\s+(?:"[^"]*\b(?:time\.)?sleep\(\s*(\d+(?:\.\d+)?)\s*\)[^"]*"|'[^']*\b(?:time\.)?sleep\(\s*(\d+(?:\.\d+)?)\s*\)[^']*')/gi;

function stripCommentLines(command: string): string {
  return command
    .split(/\r?\n/)
    .filter(line => !/^\s*#/.test(line))
    .join("\n");
}

function stripQuotedText(segment: string): string {
  // Replace quoted literals with empty placeholders so `echo "sleep 300"` does not false-positive.
  return segment
    .replace(/"(?:\\.|[^"\\])*"/g, '""')
    .replace(/'(?:\\.|[^'\\])*'/g, "''");
}

export function detectLongBlockingSleep(
  command: string,
  maxSleepSeconds = 60,
): { detected: boolean; maxSeconds: number } {
  const uncommented = stripCommentLines(String(command ?? ""));
  const active = stripQuotedText(uncommented);
  if (!uncommented.trim()) return { detected: false, maxSeconds: 0 };
  let maxSeconds = 0;

  POSIX_SLEEP_CMD_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = POSIX_SLEEP_CMD_RE.exec(active)) !== null) {
    const value = Number(match[1]);
    const unit = String(match[2] ?? "").toLowerCase();
    const mult = SLEEP_UNIT_MULT[unit] ?? 1;
    if (Number.isFinite(value) && value * mult > maxSeconds) {
      maxSeconds = value * mult;
    }
  }

  PS_SLEEP_CMD_RE.lastIndex = 0;
  while ((match = PS_SLEEP_CMD_RE.exec(active)) !== null) {
    const seconds = match[1] !== undefined ? Number(match[1]) : Number(match[2]) / 1000;
    if (Number.isFinite(seconds) && seconds > maxSeconds) {
      maxSeconds = seconds;
    }
  }

  PY_INLINE_SLEEP_RE.lastIndex = 0;
  while ((match = PY_INLINE_SLEEP_RE.exec(uncommented)) !== null) {
    const seconds = Number(match[1] ?? match[2]);
    if (Number.isFinite(seconds) && seconds > maxSeconds) {
      maxSeconds = seconds;
    }
  }

  return {
    detected: maxSeconds > maxSleepSeconds,
    maxSeconds: Math.round(maxSeconds * 100) / 100,
  };
}

const POLL_INSPECT_RE = /\b(?:ps|pgrep|ls|tail|grep|wc|cat|get-process|get-content|select-string)\b/i;
const WAIT_LOOP_RE = /\b(?:while|until|for)\b/i;

export function normalizeToolArgsForRepeat(toolName: string, args: unknown): unknown {
  if (toolName !== "bash" && toolName !== "powershell") return args;
  if (!args || typeof args !== "object" || Array.isArray(args)) return args;
  const record = args as Record<string, unknown>;
  if (typeof record.command !== "string") return args;

  const rawCommand = record.command;
  const active = stripQuotedText(stripCommentLines(rawCommand));
  const hasSleep = POSIX_SLEEP_CMD_RE.test(active) || PS_SLEEP_CMD_RE.test(active);
  POSIX_SLEEP_CMD_RE.lastIndex = 0;
  PS_SLEEP_CMD_RE.lastIndex = 0;
  const isStandalonePoll = /^\s*(?:tail|head)\b/i.test(active) || /\b(?:ps|pgrep)\b[^\n]*\|\s*grep\b/i.test(active);
  const isPollingLoop = hasSleep || isStandalonePoll || (POLL_INSPECT_RE.test(active) && WAIT_LOOP_RE.test(active));
  if (!isPollingLoop) return args;

  const normalizedCommand = rawCommand
    .replace(/\b(sleep)\s+\d+(?:\.\d+)?[smhd]?\b/gi, "$1 <N>")
    .replace(/\b(start-sleep)\s+(?:(?:-s(?:econds)?|-m(?:illiseconds)?)\s+)?\d+(?:\.\d+)?\b/gi, "$1 <N>")
    .replace(/\b(tail|head)\s+(-n\s*|-c\s*)?\d+\b/gi, "$1 $2<N>")
    .replace(/\s+/g, " ")
    .trim();

  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (key === "timeout") continue;
    out[key] = key === "command" ? normalizedCommand : value;
  }
  return out;
}
