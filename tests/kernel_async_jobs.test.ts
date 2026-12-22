import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  detectLongBlockingSleep,
  formatBackgroundJobsBlock,
  installPiHost,
  normalizeToolArgsForRepeat,
  type PiHostOptions,
} from "../packages/cognitive-harness/src/index.ts";

function makeAsyncHost(overrides: Partial<PiHostOptions> & { root: string; workspaceRoot: string }) {
  const tools = new Map<string, any>();
  const hooks = new Map<string, any>();
  const commands = new Map<string, any>();
  const pi: any = {
    registerTool: (tool: any) => tools.set(tool.name, tool),
    on: (name: string, fn: any) => hooks.set(name, fn),
    registerCommand: (name: string, command: any) => commands.set(name, command),
  };
  const { root, workspaceRoot, ...rest } = overrides;
  mkdirSync(workspaceRoot, { recursive: true });
  installPiHost(pi, {
    root,
    adapter: {
      domainId: "async_job_test",
      describe: () => ({ taskPrompt: "", nativeTools: [{ name: "submit_candidate" }], unitName: "unit", budgets: {} }),
      onInput: (raw: any) => [{ unitId: 1, actor: "system", kind: "input", payload: { goalSummary: "task", ...raw } }],
      onReceipt: (raw: any) => [{ unitId: 1, actor: "system", kind: "receipt", payload: raw.receipt ?? raw }],
      closeUnit: () => ({ unitId: 1, valid: true, done: false, failures: 0, provenance: "evaluator", summary: "ok" }),
    },
    reviewPrompt: "review",
    prime: [true, true, true, true],
    evolutionEnabled: false,
    submission: { name: "submit_candidate", detailsKey: "candidate" },
    queryMarker: "## Current task query",
    ...rest,
  });
  return { tools, hooks, commands };
}

function writeInput(root: string, sequence: number) {
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence, type: "input", task: { target: "x.py" } }) + "\n");
}

function parseToolJson(res: any): any {
  const text = Array.isArray(res?.content) ? res.content.map((p: any) => p.text).join("") : String(res);
  return JSON.parse(text);
}

test("detectLongBlockingSleep blocks long shell sleeps and ignores comments/quotes/short sleeps", () => {
  assert.deepEqual(detectLongBlockingSleep("sleep 300", 60), { detected: true, maxSeconds: 300 });
  assert.deepEqual(detectLongBlockingSleep("sleep 290 && grep best work/log.txt", 60), { detected: true, maxSeconds: 290 });
  assert.deepEqual(detectLongBlockingSleep("sleep 5m", 60), { detected: true, maxSeconds: 300 });
  assert.deepEqual(detectLongBlockingSleep("timeout 700 sleep 200", 60), { detected: true, maxSeconds: 200 });
  assert.deepEqual(detectLongBlockingSleep("Start-Sleep -Seconds 120", 60), { detected: true, maxSeconds: 120 });

  assert.equal(detectLongBlockingSleep("sleep 10", 60).detected, false);
  assert.equal(detectLongBlockingSleep("sleep 60", 60).detected, false);
  assert.equal(detectLongBlockingSleep("# sleep 300\necho ok", 60).detected, false);
  assert.equal(detectLongBlockingSleep('echo "sleep 300"', 60).detected, false);
  assert.equal(detectLongBlockingSleep("python -c \"asleep_300 = 1\"", 60).detected, false);
  assert.equal(detectLongBlockingSleep("Start-Sleep -Milliseconds 500", 60).detected, false);
});

test("normalizeToolArgsForRepeat collapses variable sleep/poll commands without hurting normal sweeps", () => {
  const a = normalizeToolArgsForRepeat("bash", { command: "sleep 300; grep best log.txt", timeout: 300 });
  const b = normalizeToolArgsForRepeat("bash", { command: "sleep 290; grep best log.txt", timeout: 295 });
  const c = normalizeToolArgsForRepeat("bash", { command: "sleep 280; grep best log.txt", timeout: 290 });
  assert.deepEqual(a, b);
  assert.deepEqual(b, c);
  assert.equal("timeout" in (a as Record<string, unknown>), false);

  // Non-polling parameter sweeps must keep distinct arguments.
  const s1 = normalizeToolArgsForRepeat("bash", { command: "python bench.py --seed 1" });
  const s2 = normalizeToolArgsForRepeat("bash", { command: "python bench.py --seed 2" });
  assert.notDeepEqual(s1, s2);
});

test("formatBackgroundJobsBlock returns empty string when there are no active or unread jobs", () => {
  assert.equal(formatBackgroundJobsBlock([], []), "");
  assert.equal(formatBackgroundJobsBlock([{
    job_id: "job_1_1", label: "done", state: "succeeded", elapsed_s: 1, max_wall_s: 60,
    exit_code: 0, log_ref: "job_1_1", log_bytes: 10, unread_bytes: 0, tail_preview: "ok", command_preview: "echo ok",
  }], []), "");
});

test("async job lifecycle: non-killing wait timeout, completion, log recovery via read_folded_output", async () => {
  const root = mkdtempSync(join(tmpdir(), "async-job-life-"));
  const workspaceRoot = join(root, "ws");
  const { tools, hooks, commands } = makeAsyncHost({
    root,
    workspaceRoot,
    workspacePolicy: {
      workspaceRoot,
      enableWorkTool: false,
      enablePythonTool: false,
      asyncJobs: { enabled: true, maxConcurrentJobs: 2, maxJobWallSeconds: 30, maxWaitSeconds: 60 },
    },
  });
  writeInput(root, 1);
  await commands.get("_cognitive_sync").handler("1");

  const startRes = await tools.get("start_job").execute("s1", {
    label: "delayed_ok",
    command: `node -e "console.log('BOOT'); setTimeout(() => { console.log('RESULT_42'); }, 350);"`,
    max_wall_s: 15,
  });
  const started = parseToolJson(startRes);
  assert.equal(started.state, "running");
  assert.ok(started.log_ref);

  // Short wait_job times out returning running WITHOUT killing the job.
  const firstWait = parseToolJson(await tools.get("wait_job").execute("w1", {
    job_ids: [started.job_id],
    timeout_s: 0.1,
  }));
  assert.equal(firstWait.timed_out_wait, true);
  assert.equal(firstWait.jobs[0].state, "running");

  // before_agent_start injects [Background Jobs] while running.
  const promptWhileRunning = await hooks.get("before_agent_start")({ systemPrompt: "BASE" }, {});
  assert.match(promptWhileRunning.systemPrompt, /\[Background Jobs\]/);
  assert.match(promptWhileRunning.systemPrompt, new RegExp(started.job_id));

  // Second wait finishes and captures stdout in log_ref.
  const secondWait = parseToolJson(await tools.get("wait_job").execute("w2", {
    job_ids: [started.job_id],
    timeout_s: 5,
  }));
  assert.equal(secondWait.timed_out_wait, false);
  assert.equal(secondWait.completed_now.length, 1);
  assert.equal(secondWait.completed_now[0].state, "succeeded");
  assert.equal(secondWait.completed_now[0].exit_code, 0);

  // Log is directly readable via existing read_folded_output.
  const log = parseToolJson(await tools.get("read_folded_output").execute("r1", {
    ref: started.log_ref,
    offset: 0,
    max_chars: 4000,
  }));
  assert.match(log.content, /BOOT/);
  assert.match(log.content, /RESULT_42/);

  // No running/unread jobs -> [Background Jobs] block disappears (zero prompt tax).
  const promptAfter = await hooks.get("before_agent_start")({ systemPrompt: "BASE" }, {});
  assert.doesNotMatch(promptAfter.systemPrompt, /\[Background Jobs\]/);

  // Process evidence recorded job_started and job_completed.
  const proc = readFileSync(join(root, "process-evidence.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l));
  assert.ok(proc.some(e => e.type === "job_started" && e.job_id === started.job_id));
  assert.ok(proc.some(e => e.type === "job_completed" && e.job_id === started.job_id && e.state === "succeeded"));
});

test("concurrency cap, cancel_job, and wall-clock timed_out transition", async () => {
  const root = mkdtempSync(join(tmpdir(), "async-job-cap-"));
  const workspaceRoot = join(root, "ws");
  const { tools, hooks, commands } = makeAsyncHost({
    root,
    workspaceRoot,
    workspacePolicy: {
      workspaceRoot,
      enableWorkTool: false,
      enablePythonTool: false,
      asyncJobs: { enabled: true, maxConcurrentJobs: 2, maxJobWallSeconds: 20, maxWaitSeconds: 60 },
    },
  });
  writeInput(root, 1);
  await commands.get("_cognitive_sync").handler("1");

  const longCmd = `node -e "setTimeout(() => {}, 20000);"`;
  const j1 = parseToolJson(await tools.get("start_job").execute("s1", { label: "j1", command: longCmd }));
  const j2 = parseToolJson(await tools.get("start_job").execute("s2", { label: "j2", command: longCmd }));
  const j3 = await tools.get("start_job").execute("s3", { label: "j3", command: longCmd });
  assert.equal(Boolean(j3.isError), true);
  assert.match(j3.content[0].text, /max_concurrent_jobs reached/);

  const canceled = parseToolJson(await tools.get("cancel_job").execute("c1", { job_id: j1.job_id, reason: "free_slot" }));
  assert.equal(canceled.state, "canceled");

  // Slot is freed immediately; short wall-clock job transitions to timed_out.
  const timed = parseToolJson(await tools.get("start_job").execute("s4", {
    label: "too_slow",
    command: `node -e "setTimeout(() => {}, 10000);"`,
    max_wall_s: 0.25,
  }));
  const waited = parseToolJson(await tools.get("wait_job").execute("w1", { job_ids: [timed.job_id], timeout_s: 3 }));
  assert.equal(waited.jobs[0].state, "timed_out");

  // Cleanup remaining running job via session_shutdown.
  await hooks.get("session_shutdown")();
  const status = parseToolJson(await tools.get("get_job").execute("g1", { job_id: j2.job_id }));
  assert.equal(status.job.state, "canceled");
});

test("automatic one-shot completion notice injects on next tool_result without wait_job", async () => {
  const root = mkdtempSync(join(tmpdir(), "async-job-notice-"));
  const workspaceRoot = join(root, "ws");
  const { tools, hooks, commands } = makeAsyncHost({
    root,
    workspaceRoot,
    workspacePolicy: {
      workspaceRoot,
      enableWorkTool: false,
      enablePythonTool: false,
      asyncJobs: { enabled: true, maxConcurrentJobs: 2, maxJobWallSeconds: 20, maxWaitSeconds: 60 },
    },
  });
  writeInput(root, 1);
  await commands.get("_cognitive_sync").handler("1");

  const fast = parseToolJson(await tools.get("start_job").execute("s1", {
    label: "fast_done",
    command: `node -e "console.log('FAST_OK')"`,
  }));
  await new Promise(resolve => setTimeout(resolve, 400));

  const toolResultHook = hooks.get("tool_result");
  const patched = await toolResultHook({
    toolName: "read",
    toolCallId: "r1",
    content: [{ type: "text", text: "file contents" }],
  });
  const combined = patched?.content?.map((p: any) => p.text).join("\n") ?? "";
  assert.match(combined, /\[background_job_completed\]/);
  assert.match(combined, new RegExp(fast.job_id));
  assert.match(combined, /FAST_OK/);

  // Second tool_result must NOT repeat the notice.
  const second = await toolResultHook({
    toolName: "read",
    toolCallId: "r2",
    content: [{ type: "text", text: "file contents 2" }],
  });
  assert.equal(second, undefined);
});

test("bash long sleep blocked, normalized poll repeats trip breaker, wait_job exempt from unit turn cap, submit cancels running job", async () => {
  const root = mkdtempSync(join(tmpdir(), "async-job-guards-"));
  const workspaceRoot = join(root, "ws");
  const { tools, hooks, commands } = makeAsyncHost({
    root,
    workspaceRoot,
    controlBudgets: { maxIdenticalToolRepeats: 2 },
    workspacePolicy: {
      workspaceRoot,
      enableWorkTool: false,
      enablePythonTool: false,
      maxToolCallsPerUnit: 1,
      asyncJobs: {
        enabled: true,
        maxConcurrentJobs: 2,
        maxWaitCallsPerUnit: 5,
        maxConsecutiveIdleWaits: 2,
        blockLongSleepSeconds: 60,
      },
    },
  });
  writeInput(root, 1);
  await commands.get("_cognitive_sync").handler("1");

  const toolCall = hooks.get("tool_call");
  const toolEnd = hooks.get("tool_execution_end");

  // Long sleep blocked immediately.
  const blockedSleep = await toolCall({ toolName: "bash", input: { command: "sleep 300 && grep x log" } });
  assert.equal(blockedSleep?.block, true);
  assert.match(blockedSleep?.reason ?? "", /start_job/);

  // Normalized polling commands trip maxIdenticalToolRepeats=2 even with different sleep durations.
  assert.equal(await toolCall({ toolName: "bash", input: { command: "sleep 30; grep x log" } }), undefined);
  await hooks.get("tool_execution_start")({ toolName: "bash", toolCallId: "b1", args: { command: "sleep 30; grep x log" } });
  await toolEnd({ toolName: "bash", toolCallId: "b1", isError: false, result: {} });
  // Exhausted unit turn cap=1 does not stop wait_job exemption, so test repeat breaker on fresh unit.
  writeInput(root, 2);
  await commands.get("_cognitive_sync").handler("2");

  // Run repeat breaker test with ample turn cap on separate host instance.
  const root2 = mkdtempSync(join(tmpdir(), "async-job-repeat-"));
  const host2 = makeAsyncHost({
    root: root2,
    workspaceRoot: join(root2, "ws"),
    controlBudgets: { maxIdenticalToolRepeats: 2 },
    workspacePolicy: {
      workspaceRoot: join(root2, "ws"),
      enableWorkTool: false,
      enablePythonTool: false,
      asyncJobs: { enabled: true, maxConcurrentJobs: 2, blockLongSleepSeconds: 60 },
    },
  });
  const tc2 = host2.hooks.get("tool_call");
  const ts2 = host2.hooks.get("tool_execution_start");
  const te2 = host2.hooks.get("tool_execution_end");
  for (const [id, sec] of [["p1", 30], ["p2", 25]] as const) {
    assert.equal(await tc2({ toolName: "bash", input: { command: `sleep ${sec}; grep x log` } }), undefined);
    await ts2({ toolName: "bash", toolCallId: id, args: { command: `sleep ${sec}; grep x log` } });
    await te2({ toolName: "bash", toolCallId: id, isError: false, result: {} });
  }
  const thirdPoll = await tc2({ toolName: "bash", input: { command: "sleep 20; grep x log" } });
  assert.equal(thirdPoll?.block, true);
  assert.match(thirdPoll?.reason ?? "", /repeated_tool_call_circuit_breaker/);

  // Wait-call budget exemption + idle_wait_warning + auto-cancel on submit_candidate.
  const longJob = parseToolJson(await tools.get("start_job").execute("lj", {
    label: "silent_long",
    command: `node -e "setTimeout(() => {}, 20000);"`,
  }));
  assert.equal(await toolCall({ toolName: "wait_job", input: { job_ids: [longJob.job_id], timeout_s: 0.08 } }), undefined);
  const iw1 = parseToolJson(await tools.get("wait_job").execute("iw1", { job_ids: [longJob.job_id], timeout_s: 0.08 }));
  assert.equal(iw1.idle_wait_warning, undefined);
  assert.equal(await toolCall({ toolName: "wait_job", input: { job_ids: [longJob.job_id], timeout_s: 0.08 } }), undefined);
  const iw2 = parseToolJson(await tools.get("wait_job").execute("iw2", { job_ids: [longJob.job_id], timeout_s: 0.08 }));
  assert.match(String(iw2.idle_wait_warning ?? ""), /consecutive wait_job/);

  await tools.get("submit_candidate").execute("sub", { action: { ok: true } });
  const afterSubmit = parseToolJson(await tools.get("get_job").execute("chk", { job_id: longJob.job_id }));
  assert.equal(afterSubmit.job.state, "canceled");
  const proc = readFileSync(join(root, "process-evidence.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l));
  assert.ok(proc.some(e => e.type === "blocking_sleep_blocked"));
  assert.ok(proc.some(e => e.type === "job_canceled" && e.reason === "unit_submitted"));
});

test("Direction 1: inline python sleep blocked, standalone tail/ps|grep normalized, bounded getJob tail read, and verifyBeforeSubmit respects localVerificationTools", async () => {
  // Inline python sleep detection.
  assert.deepEqual(detectLongBlockingSleep('python -c "import time; time.sleep(300)"', 60), { detected: true, maxSeconds: 300 });
  assert.deepEqual(detectLongBlockingSleep("python3 -c 'from time import sleep; sleep(120)'", 60), { detected: true, maxSeconds: 120 });
  assert.equal(detectLongBlockingSleep('python -c "import time; time.sleep(5)"', 60).detected, false);
  assert.equal(detectLongBlockingSleep('echo "sleep 300"', 60).detected, false);
  assert.equal(detectLongBlockingSleep('python -c "asleep_300 = 1"', 60).detected, false);

  // Standalone tail and ps | grep normalization collapse without affecting normal python runs.
  const t1 = normalizeToolArgsForRepeat("bash", { command: "tail -n 20 work/log.txt" });
  const t2 = normalizeToolArgsForRepeat("bash", { command: "tail -n 30 work/log.txt" });
  assert.deepEqual(t1, t2);
  const p1 = normalizeToolArgsForRepeat("bash", { command: "ps aux | grep solver" });
  const p2 = normalizeToolArgsForRepeat("bash", { command: "ps aux | grep solver", timeout: 120 });
  assert.deepEqual(p1, p2);
  const s1 = normalizeToolArgsForRepeat("bash", { command: "python bench.py --seed 1" });
  const s2 = normalizeToolArgsForRepeat("bash", { command: "python bench.py --seed 2" });
  assert.notDeepEqual(s1, s2);

  // verifyBeforeSubmit must NOT be satisfied by a succeeded job when bash/powershell is not in localVerificationTools.
  const root = mkdtempSync(join(tmpdir(), "async-job-verify-gate-"));
  const workspaceRoot = join(root, "ws");
  const { tools, commands } = makeAsyncHost({
    root,
    workspaceRoot,
    workspacePolicy: {
      workspaceRoot,
      enableWorkTool: false,
      enablePythonTool: false,
      localVerificationTools: ["python"],
      asyncJobs: { enabled: true, maxConcurrentJobs: 2, maxJobWallSeconds: 20, maxWaitSeconds: 60 },
    },
  });
  await tools.get("reflect_component").execute("vgate", {
    op: "define",
    kind: "orchestration",
    name: "verify_gate",
    body: JSON.stringify({ policy: { controls: { verifyBeforeSubmit: true } } }),
  });
  writeInput(root, 1);
  await commands.get("_cognitive_sync").handler("1");
  const job = parseToolJson(await tools.get("start_job").execute("s1", {
    label: "echo_ok",
    command: `node -e "console.log('line1\\n'.repeat(3000) + 'TAIL_END_MARKER')"`,
  }));
  await tools.get("wait_job").execute("w1", { job_ids: [job.job_id], timeout_s: 5 });
  const info = parseToolJson(await tools.get("get_job").execute("g1", { job_id: job.job_id, tail_lines: 3 }));
  assert.match(info.tail, /TAIL_END_MARKER/);
  const blocked = await tools.get("submit_candidate").execute("sub", { action: { ok: true } });
  assert.equal(Boolean(blocked.isError), true);
  assert.match(blocked.content[0].text, /verifyBeforeSubmit/);
});
