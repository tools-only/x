import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readSync, statSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { isTerminalJobState, type AsyncJobState, type AsyncJobSummary } from "./async_job_contract.ts";

export interface ManagedJobEvent {
  kind: "job_started" | "job_completed" | "job_canceled";
  job: AsyncJobSummary;
  reason?: string;
  executionFacts: { requested_wall_s: number; end_reason?: string };
}

export interface ManagedJobManagerOptions {
  cwd: string;
  logsDir: string;
  resolveCwd?: (rawCwd: unknown) => string;
  getEnv?: () => NodeJS.ProcessEnv;
  maxConcurrentJobs?: number;
  defaultJobWallSeconds?: number;
  maxJobWallSeconds?: number;
  maxWaitSeconds?: number;
  remainingWallSeconds?: () => number | undefined;
  onEvent?: (event: ManagedJobEvent) => void;
  executionFacts?: boolean;
}

interface ManagedJobRecord {
  id: string;
  label: string;
  command: string;
  commandPreview: string;
  state: AsyncJobState;
  startedAtMs: number;
  endedAtMs: number | null;
  maxWallS: number;
  requestedWallS: number;
  wallLimitReasons: string[];
  endReason?: string;
  exitCode: number | null;
  logRef: string;
  logPath: string;
  logBytes: number;
  lastReadBytes: number;
  tailBuffer: string;
  announced: boolean;
  child: ChildProcess | null;
  wallTimer: ReturnType<typeof setTimeout> | null;
  donePromise: Promise<void>;
  resolveDone: () => void;
  resultRef?: string;
  checkpointRef?: string;
  resumedFrom?: string;
  resultWritten?: boolean;
}

const TAIL_BUFFER_LIMIT = 4096;

function terminateChild(child: ChildProcess | null): void {
  if (!child) return;
  const pid = child.pid;
  if (process.platform === "win32") {
    if (pid) {
      try {
        spawnSync("taskkill", ["/F", "/T", "/PID", String(pid)], {
          timeout: 5000,
          stdio: "ignore",
          windowsHide: true,
        });
      } catch {
        // Ignore taskkill errors when the process already exited.
      }
    }
    try { child.kill(); } catch { /* already exited */ }
    return;
  }
  if (pid) {
    try { process.kill(-pid, "SIGTERM"); } catch { /* already exited */ }
    const killTimer = setTimeout(() => {
      try { process.kill(-pid, "SIGKILL"); } catch { /* already exited */ }
      try { child.kill("SIGKILL"); } catch { /* already exited */ }
    }, 200);
    killTimer.unref?.();
    return;
  }
  try { child.kill("SIGTERM"); } catch { /* already exited */ }
}

function lastLines(text: string, count: number): string {
  if (!text) return "";
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  return lines.slice(-count).join("\n");
}

function previewTail(buffer: string, maxChars = 220): string {
  const flat = buffer.replace(/\s+/g, " ").trim();
  if (!flat) return "";
  return flat.length <= maxChars ? flat : `...${flat.slice(-(maxChars - 3))}`;
}

function readTailUtf8(filePath: string, maxBytes = 65536): string {
  const size = statSync(filePath).size;
  if (size <= 0) return "";
  const len = Math.min(size, maxBytes);
  const start = size - len;
  const buf = Buffer.allocUnsafe(len);
  const fd = openSync(filePath, "r");
  try {
    const read = readSync(fd, buf, 0, len, start);
    return buf.subarray(0, read).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

export class ManagedJobManager {
  private readonly cwd: string;
  private readonly logsDir: string;
  private readonly resolveCwd: (rawCwd: unknown) => string;
  private readonly getEnv: () => NodeJS.ProcessEnv;
  readonly maxConcurrentJobs: number;
  readonly defaultJobWallSeconds: number;
  readonly maxJobWallSeconds: number;
  readonly maxWaitSeconds: number;
  private readonly remainingWallSeconds: () => number | undefined;
  private readonly onEvent?: (event: ManagedJobEvent) => void;
  private readonly jobs = new Map<string, ManagedJobRecord>();
  private seq = 0;
  private readonly executionFacts: boolean;

  constructor(options: ManagedJobManagerOptions) {
    this.cwd = resolve(options.cwd);
    this.logsDir = resolve(options.logsDir);
    this.resolveCwd = options.resolveCwd ?? ((rawCwd: unknown) => (
      typeof rawCwd === "string" && rawCwd.trim() ? resolve(this.cwd, rawCwd.trim()) : this.cwd
    ));
    this.getEnv = options.getEnv ?? (() => process.env);
    this.maxConcurrentJobs = Math.max(1, Math.floor(options.maxConcurrentJobs ?? 2));
    this.defaultJobWallSeconds = Math.max(5, Math.floor(options.defaultJobWallSeconds ?? 300));
    this.maxJobWallSeconds = Math.max(this.defaultJobWallSeconds, Math.floor(options.maxJobWallSeconds ?? 600));
    this.maxWaitSeconds = Math.max(1, Math.floor(options.maxWaitSeconds ?? 60));
    this.remainingWallSeconds = options.remainingWallSeconds ?? (() => undefined);
    this.onEvent = options.onEvent;
    this.executionFacts = options.executionFacts === true;
  }

  private toSummary(record: ManagedJobRecord): AsyncJobSummary {
    const endMs = record.endedAtMs ?? Date.now();
    return {
      job_id: record.id,
      label: record.label,
      state: record.state,
      elapsed_s: Math.round(Math.max(0, endMs - record.startedAtMs) / 100) / 10,
      max_wall_s: record.maxWallS,
      ...(this.executionFacts ? {
        requested_wall_s: record.requestedWallS,
        configured_max_wall_s: this.maxJobWallSeconds,
        wall_limit_reasons: record.wallLimitReasons,
        ...(record.endReason ? { end_reason: record.endReason } : {}),
      } : {}),
      exit_code: record.exitCode,
      log_ref: record.logRef,
      log_bytes: record.logBytes,
      unread_bytes: Math.max(0, record.logBytes - record.lastReadBytes),
      tail_preview: previewTail(record.tailBuffer),
      command_preview: record.commandPreview,
      ...(record.resultRef ? { result_ref: record.resultRef } : {}),
      ...(record.checkpointRef ? { checkpoint_ref: record.checkpointRef } : {}),
      ...(record.resumedFrom ? { resumed_from: record.resumedFrom } : {}),
    };
  }

  /** Persist a small terminal result record; readable through read_folded_output(ref=result_ref).
   *  This stores results for reuse; it does not claim process/checkpoint resume support. */
  private finalizeResult(record: ManagedJobRecord): void {
    if (record.resultWritten) return;
    record.resultWritten = true;
    const endMs = record.endedAtMs ?? Date.now();
    const elapsedS = Math.round(Math.max(0, endMs - record.startedAtMs) / 100) / 10;
    const ref = `${record.id}_result`;
    const payload = {
      job_id: record.id,
      label: record.label,
      state: record.state,
      exit_code: record.exitCode,
      elapsed_s: elapsedS,
      max_wall_s: record.maxWallS,
      ...(this.executionFacts ? {
        requested_wall_s: record.requestedWallS,
        configured_max_wall_s: this.maxJobWallSeconds,
        wall_limit_reasons: record.wallLimitReasons,
        ...(record.endReason ? { end_reason: record.endReason } : {}),
      } : {}),
      log_ref: record.logRef,
      log_bytes: record.logBytes,
      command_preview: record.commandPreview,
      ...(record.checkpointRef ? { checkpoint_ref: record.checkpointRef } : {}),
      ...(record.resumedFrom ? { resumed_from: record.resumedFrom } : {}),
      result_ref: ref,
    };
    try {
      mkdirSync(this.logsDir, { recursive: true });
      writeFileSync(resolve(this.logsDir, `${ref}.txt`), JSON.stringify(payload), "utf8");
      record.resultRef = ref;
    } catch {
      /* result persistence is best-effort; the job lifecycle still settles */
    }
  }

  private appendLog(record: ManagedJobRecord, chunk: string): void {
    if (!chunk) return;
    try {
      appendFileSync(record.logPath, chunk, "utf8");
    } catch {
      // Ignore write failures after shutdown or directory removal.
    }
    record.logBytes += Buffer.byteLength(chunk, "utf8");
    const combined = record.tailBuffer + chunk;
    record.tailBuffer = combined.length > TAIL_BUFFER_LIMIT ? combined.slice(-TAIL_BUFFER_LIMIT) : combined;
  }

  private runningRecords(): ManagedJobRecord[] {
    return [...this.jobs.values()].filter(job => job.state === "running");
  }

  private emit(kind: ManagedJobEvent["kind"], record: ManagedJobRecord, reason?: string): void {
    if (!this.onEvent) return;
    try {
      this.onEvent({ kind, job: this.toSummary(record), ...(reason ? { reason } : {}), executionFacts: {
        requested_wall_s: record.requestedWallS, ...(record.endReason ? { end_reason: record.endReason } : {}),
      } });
    } catch {
      // Telemetry callbacks must never break job transitions.
    }
  }

  startJob(input: {
    command: string;
    label?: string;
    max_wall_s?: number;
    cwd?: string;
    unitId?: number;
    checkpoint_ref?: string;
    resumed_from?: string;
  }): AsyncJobSummary {
    const command = typeof input.command === "string" ? input.command.trim() : "";
    if (!command) throw new Error("start_job requires a non-empty command");
    const checkpointRef = typeof input.checkpoint_ref === "string" && input.checkpoint_ref.trim()
      ? input.checkpoint_ref.trim().slice(0, 160) : undefined;
    const resumedFrom = typeof input.resumed_from === "string" && input.resumed_from.trim()
      ? input.resumed_from.trim().slice(0, 96) : undefined;
    if (resumedFrom) {
      const known = this.jobs.has(resumedFrom)
        || existsSync(resolve(this.logsDir, `${resumedFrom}_result.txt`));
      if (!known) throw new Error(`unknown resumed_from job: ${resumedFrom}`);
    }
    const active = this.runningRecords();
    if (active.length >= this.maxConcurrentJobs) {
      const names = active.map(job => `${job.id} (${job.label})`).join(", ");
      throw new Error(
        `max_concurrent_jobs reached (${this.maxConcurrentJobs}): active=[${names}]. Wait for or cancel_job one first.`,
      );
    }
    const effCwd = input.cwd ? this.resolveCwd(input.cwd) : this.cwd;
    const requestedWall = typeof input.max_wall_s === "number" && Number.isFinite(input.max_wall_s) && input.max_wall_s > 0
      ? input.max_wall_s
      : this.defaultJobWallSeconds;
    let effWall = Math.max(1, Math.min(requestedWall, this.maxJobWallSeconds));
    const remWall = this.remainingWallSeconds();
    if (typeof remWall === "number" && Number.isFinite(remWall)) {
      effWall = Math.min(effWall, Math.max(1, remWall - 15));
    }

    const unitPart = Number.isFinite(input.unitId) ? Math.max(0, Math.floor(Number(input.unitId))) : 0;
    const id = `job_${unitPart}_${++this.seq}`;
    const label = (typeof input.label === "string" && input.label.trim() ? input.label.trim() : command)
      .replace(/\s+/g, " ")
      .slice(0, 48);
    mkdirSync(this.logsDir, { recursive: true });
    const logPath = resolve(this.logsDir, `${id}.txt`);
    writeFileSync(logPath, "", "utf8");

    let resolveDone!: () => void;
    const donePromise = new Promise<void>(resolvePromise => { resolveDone = resolvePromise; });
    const record: ManagedJobRecord = {
      id,
      label,
      command,
      commandPreview: command.replace(/\s+/g, " ").slice(0, 160),
      state: "running",
      startedAtMs: Date.now(),
      endedAtMs: null,
      maxWallS: Math.round(effWall * 100) / 100,
      requestedWallS: requestedWall,
      wallLimitReasons: [
        ...(requestedWall > this.maxJobWallSeconds ? ["configured_max"] : []),
        ...(typeof remWall === "number" && Number.isFinite(remWall) && Math.max(1, remWall - 15) < Math.max(1, Math.min(requestedWall, this.maxJobWallSeconds)) ? ["remaining_wall_reserve"] : []),
      ],
      exitCode: null,
      logRef: id,
      logPath,
      logBytes: 0,
      lastReadBytes: 0,
      tailBuffer: "",
      announced: false,
      child: null,
      wallTimer: null,
      donePromise,
      resolveDone,
      ...(checkpointRef ? { checkpointRef } : {}),
      ...(resumedFrom ? { resumedFrom } : {}),
    };

    const env = this.getEnv();
    const child = process.platform === "win32"
      ? spawn("cmd.exe", ["/d", "/s", "/c", `"${command}"`], {
        cwd: effCwd, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, windowsVerbatimArguments: true,
      })
      : spawn("bash", ["-lc", command], {
        cwd: effCwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"],
      });
    record.child = child;
    this.jobs.set(id, record);

    const onChunk = (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      this.appendLog(record, text);
    };
    child.stdout?.on("data", onChunk);
    child.stderr?.on("data", onChunk);

    child.on("error", err => {
      if (record.state !== "running") return;
      if (record.wallTimer) { clearTimeout(record.wallTimer); record.wallTimer = null; }
      this.appendLog(record, `\n[job_spawn_error: ${String(err)}]\n`);
      record.state = "failed";
      record.endReason = "spawn_error";
      record.endedAtMs = Date.now();
      record.child = null;
      this.finalizeResult(record);
      this.emit("job_completed", record, "spawn_error");
      record.resolveDone();
    });

    child.on("close", code => {
      if (record.state !== "running") return;
      if (record.wallTimer) { clearTimeout(record.wallTimer); record.wallTimer = null; }
      record.exitCode = typeof code === "number" ? code : null;
      record.state = code === 0 ? "succeeded" : "failed";
      record.endReason = code === 0 ? "exited_zero" : "nonzero_exit";
      record.endedAtMs = Date.now();
      record.child = null;
      this.finalizeResult(record);
      this.emit("job_completed", record);
      record.resolveDone();
    });

    record.wallTimer = setTimeout(() => {
      if (record.state !== "running") return;
      record.state = "timed_out";
      record.endReason = "wall_timeout";
      record.endedAtMs = Date.now();
      record.wallTimer = null;
      const proc = record.child;
      record.child = null;
      terminateChild(proc);
      this.appendLog(record, `\n[job_timed_out after ${record.maxWallS}s]\n`);
      this.finalizeResult(record);
      this.emit("job_completed", record, "wall_timeout");
      record.resolveDone();
    }, Math.max(50, Math.round(effWall * 1000)));
    record.wallTimer.unref?.();

    this.emit("job_started", record);
    return this.toSummary(record);
  }

  async waitJobs(input: { job_ids?: string[]; timeout_s?: number } = {}): Promise<{
    timed_out_wait: boolean;
    waited_s: number;
    new_bytes_total: number;
    completed_now: AsyncJobSummary[];
    jobs: AsyncJobSummary[];
  }> {
    let targets: ManagedJobRecord[];
    if (Array.isArray(input.job_ids) && input.job_ids.length > 0) {
      targets = input.job_ids.map(rawId => {
        const record = this.jobs.get(String(rawId));
        if (!record) throw new Error(`unknown job_id: ${rawId}`);
        return record;
      });
    } else {
      const running = this.runningRecords();
      targets = running.length > 0
        ? running
        : [...this.jobs.values()].filter(job => isTerminalJobState(job.state) && !job.announced);
    }

    if (targets.length === 0) {
      return { timed_out_wait: false, waited_s: 0, new_bytes_total: 0, completed_now: [], jobs: [] };
    }

    const startWait = Date.now();
    const alreadyDone = targets.filter(job => isTerminalJobState(job.state));
    let timedOutWait = false;

    if (alreadyDone.length === 0) {
      const remWall = this.remainingWallSeconds();
      const hardCap = typeof remWall === "number" && Number.isFinite(remWall)
        ? Math.min(this.maxWaitSeconds, Math.max(0.5, remWall - 10))
        : this.maxWaitSeconds;
      const requested = typeof input.timeout_s === "number" && Number.isFinite(input.timeout_s) && input.timeout_s > 0
        ? input.timeout_s
        : Math.min(30, hardCap);
      const waitS = Math.max(0.05, Math.min(requested, hardCap));

      let timer: ReturnType<typeof setTimeout> | null = null;
      const timerPromise = new Promise<"timeout">(resolvePromise => {
        timer = setTimeout(() => resolvePromise("timeout"), Math.round(waitS * 1000));
        timer.unref?.();
      });
      try {
        const outcome = await Promise.race([
          ...targets.map(job => job.donePromise.then(() => "done" as const)),
          timerPromise,
        ]);
        timedOutWait = outcome === "timeout";
      } finally {
        if (timer) clearTimeout(timer);
      }
    }

    let newBytesTotal = 0;
    const completedNow: AsyncJobSummary[] = [];
    const summaries: AsyncJobSummary[] = [];
    for (const job of targets) {
      newBytesTotal += Math.max(0, job.logBytes - job.lastReadBytes);
      const summary = this.toSummary(job);
      job.lastReadBytes = job.logBytes;
      if (isTerminalJobState(job.state)) {
        job.announced = true;
        completedNow.push(summary);
      }
      summaries.push(summary);
    }

    return {
      timed_out_wait: timedOutWait,
      waited_s: Math.round(Math.max(0, Date.now() - startWait) / 100) / 10,
      new_bytes_total: newBytesTotal,
      completed_now: completedNow,
      jobs: summaries,
    };
  }

  getJob(input: { job_id?: string; tail_lines?: number } = {}): {
    job?: AsyncJobSummary;
    jobs?: AsyncJobSummary[];
    tail?: string;
  } {
    if (!input.job_id) {
      return { jobs: this.listSummaries() };
    }
    const record = this.jobs.get(String(input.job_id));
    if (!record) throw new Error(`unknown job_id: ${input.job_id}`);
    const tailCount = Math.max(1, Math.min(100, Math.floor(input.tail_lines ?? 20)));
    let tail = "";
    try {
      if (existsSync(record.logPath)) {
        tail = lastLines(readTailUtf8(record.logPath), tailCount);
      }
    } catch {
      tail = lastLines(record.tailBuffer, tailCount);
    }
    const summary = this.toSummary(record);
    record.lastReadBytes = record.logBytes;
    if (isTerminalJobState(record.state)) record.announced = true;
    return { job: summary, tail };
  }

  cancelJob(jobId: string, reason = "agent_canceled"): AsyncJobSummary {
    const record = this.jobs.get(String(jobId));
    if (!record) throw new Error(`unknown job_id: ${jobId}`);
    if (isTerminalJobState(record.state)) {
      return this.toSummary(record);
    }
    if (record.wallTimer) { clearTimeout(record.wallTimer); record.wallTimer = null; }
    record.state = "canceled";
    record.endReason = reason;
    record.endedAtMs = Date.now();
    record.announced = this.executionFacts ? reason === "agent_canceled" : true;
    const proc = record.child;
    record.child = null;
    terminateChild(proc);
    this.appendLog(record, `\n[job_canceled: ${reason}]\n`);
    this.finalizeResult(record);
    this.emit("job_canceled", record, reason);
    record.resolveDone();
    return this.toSummary(record);
  }

  cancelAllRunning(reason: string): AsyncJobSummary[] {
    return this.runningRecords().map(job => this.cancelJob(job.id, reason));
  }

  hasRunningJobs(): boolean {
    return this.runningRecords().length > 0;
  }

  listSummaries(): AsyncJobSummary[] {
    return [...this.jobs.values()].map(job => this.toSummary(job));
  }

  peekUnreadCompleted(): AsyncJobSummary[] {
    return [...this.jobs.values()]
      .filter(job => isTerminalJobState(job.state) && !job.announced)
      .map(job => this.toSummary(job));
  }

  drainUnreadCompleted(limit = Infinity): AsyncJobSummary[] {
    const unread = [...this.jobs.values()].filter(job => isTerminalJobState(job.state) && !job.announced).slice(0, limit);
    const summaries = unread.map(job => this.toSummary(job));
    for (const job of unread) {
      job.announced = true;
      job.lastReadBytes = job.logBytes;
    }
    return summaries;
  }
}
