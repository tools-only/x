import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { serveHost } from "../packages/cognitive-harness/src/kernel/host_serve.ts";
import type { DomainAdapter } from "../packages/cognitive-harness/src/kernel/domain_adapter.ts";
import type { EvidenceRecord } from "../packages/cognitive-harness/src/layered_cognitive_core.ts";

// The W2M slice extracts the hardcoded run_process execution policy
// (/usr/bin/g++ whitelist, 4000 ms timeout cap, prompt wording) into an
// optional DomainAdapter.processPolicy(). These tests drive the real host
// runner as a child process. Options (adapter, evidence, ...) cross through a
// W2M_SERVE_OPTIONS_HOOK env branch below; a scripted model server returns
// run_process actions and asserts on the injected guidance at every turn so
// the runner dies before the next call if an assertion fails.

type Policy = ReturnType<NonNullable<DomainAdapter["processPolicy"]>>;

const runnerPath = resolve("tests/kernel_process_policy.test.ts");

type ServeOptions = Parameters<typeof serveHost>[0];

// In-process branch: this file doubles as the host runner. The test driver
// spawns `node --experimental-transform-types tests/kernel_process_policy.test.ts`
// with W2M_SERVE_OPTIONS_HOOK set and the request JSON on stdin (the same fd0
// protocol serveHost itself uses), and this branch runs that request with a
// stub adapter whose optional processPolicy comes from the hook.
if (process.env.W2M_SERVE_OPTIONS_HOOK) {
  const hook = JSON.parse(process.env.W2M_SERVE_OPTIONS_HOOK) as
    { executables?: readonly string[]; maxTimeoutMs?: number; promptHint?: string };
  const declared = hook.executables !== undefined || hook.maxTimeoutMs !== undefined || hook.promptHint !== undefined;
  const stubAdapter: DomainAdapter = {
    domainId: "test",
    describe: () => ({ taskPrompt: "", nativeTools: [], unitName: "test", budgets: {} }),
    onInput: () => [],
    onReceipt: () => [],
    closeUnit: () => ({ unitId: 0, valid: false, done: false, failures: 0,
      provenance: { source: "test" as never }, summary: "" }),
    ...(declared ? { processPolicy: () => hook } : {}),
  };
  await serveHost({
    adapter: () => stubAdapter,
    evidence: (request: { task: string }): EvidenceRecord => ({ scopeId: "test", contextKey: request.task,
      actionLabel: "test", valid: false, progressed: false, completed: false, failed: false, facts: [] }),
    domainFacts: () => ({}),
    validateControls: () => {},
    candidateFormat: () => "code",
    normalizeCandidate: () => {},
    workspaceInstructions: "",
    wslDistro: "ExoCLI",
  });
  process.exit(0); // the runner child must not fall through into the test definitions
} else if (!process.env.NODE_TEST_CONTEXT) process.stdin.resume();

function adapterWith(policy?: Policy): DomainAdapter {
  const stubAdapter: DomainAdapter = {
    domainId: "test",
    describe: () => ({ taskPrompt: "", nativeTools: [], unitName: "test", budgets: {} }),
    onInput: () => [],
    onReceipt: () => [],
    closeUnit: () => ({ unitId: 0, valid: false, done: false, failures: 0,
      provenance: { source: "test" as never }, summary: "" }),
  };
  return policy ? { ...stubAdapter, processPolicy: () => policy } : stubAdapter;
}

type Seen = Array<Array<{ role: string; content: string }>>;

function startServer(respond: (turn: number, seen: Seen) => unknown) {
  const seen: Seen = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const payload = JSON.parse(body) as { messages: Array<{ role: string; content: string }> };
    seen.push(payload.messages);
    try {
      const content = JSON.stringify(respond(seen.length, seen));
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { content }, finish_reason: "stop" }] }));
    } catch (error) {
      // Assertion inside the script failed: fail this request so the runner
      // exits nonzero with the assertion text instead of scripting further.
      res.statusCode = 500;
      res.end(String(error));
    }
  });
  const listen = () => new Promise<void>(done => server.listen(0, "127.0.0.1", () => done()));
  const close = () => new Promise<void>(done => server.close(() => done()));
  const base = () => `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return { server, seen, listen, close, base };
}

type ServeResult = { code: number | null; stdout: string; stderr: string };

function runServe(request: Record<string, unknown>, policy?: Policy): Promise<ServeResult> {
  return new Promise(done => {
    const child = spawn(process.execPath, ["--experimental-transform-types", runnerPath],
      { cwd: resolve("."), stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, W2M_SERVE_OPTIONS_HOOK: JSON.stringify(policy ?? {}) } });
    child.stdin.end(JSON.stringify(request));
    let stdout = "", stderr = "";
    child.stdout.on("data", chunk => stdout += chunk);
    child.stderr.on("data", chunk => stderr += chunk);
    child.on("close", code => done({ code, stdout, stderr }));
  });
}

type ServeOutput = {
  runtime_error?: string;
  receipts?: Array<{ receipt: { error?: string; exit_code?: number } }>;
};

type TurnReceipt = { exit_code?: number; error?: string };

function lastContent(turn: number, seen: Seen): string {
  return seen[turn - 1]!.at(-1)!.content;
}

function systemContent(turn: number, seen: Seen): string {
  return seen[turn - 1]!.find(message => message.role === "system")!.content;
}

function parseTurnReceipt(turn: number, seen: Seen): TurnReceipt {
  // Receipt turns arrive as `Action receipt: <json>\nRemaining budget: <json>`.
  const content = lastContent(turn, seen);
  const start = content.indexOf("Action receipt: ");
  const end = content.indexOf("\nRemaining budget:");
  assert.ok(start >= 0 && end > start, `turn ${turn} is not a receipt turn: ${content.slice(0, 200)}`);
  return JSON.parse(content.slice(start + "Action receipt: ".length, end)) as TurnReceipt;
}

function baseRequest(root: string, base: string): Record<string, unknown> {
  // Seed candidate.cpp in the persistent scratch dir so accepted g++ runs
  // compile (mirroring what the frontier candidate workflow does).
  mkdirSync(join(root, "harness", "python-scratch"), { recursive: true });
  writeFileSync(join(root, "harness", "python-scratch", "candidate.cpp"), "int main(){return 0;}\n");
  return {
    root, op: "propose", task: "Improve a program", code: "int main(){return 0;}", history: "",
    model: "scripted", max_tokens: 512, remaining_model_calls: 6, max_turns: 8, seed_method_skill: false,
    python_workspace: true, api_base: base, wslDistro: "ExoCLI",
  };
}

test("default policy: guidance text, accepted g++ run, rejected /bin/sh, rejected 4001, accepted 4000", async () => {
  const root = mkdtempSync(join(tmpdir(), "process-policy-default-"));
  const { seen, listen, close, base } = startServer((turn, seenArg) => {
    if (turn === 1) {
      assert.ok(systemContent(1, seenArg).includes('Run a program in the same isolated /scratch workspace: {"action":{"op":"run_process","argv":["/usr/bin/g++","-O2","/scratch/candidate.cpp","-o","/scratch/candidate"],"timeout_ms":4000}}. Pass argv as an array, without a shell. The per-action process timeout is at most 4000 ms.'),
        "default run_process guidance must stay byte-identical");
      return { action: { op: "run_process", argv: ["/usr/bin/g++", "-O2", "/scratch/candidate.cpp", "-o", "/scratch/candidate"], timeout_ms: 4000 } };
    }
    if (turn === 2) {
      const receipt = parseTurnReceipt(2, seenArg);
      assert.ok(!receipt?.error, `g++ rejected: ${receipt?.error}`);
      assert.equal(receipt?.exit_code, 0);
      return { action: { op: "run_process", argv: ["/bin/sh", "-c", "echo hi"], timeout_ms: 4000 } };
    }
    if (turn === 3) {
      assert.equal(parseTurnReceipt(3, seenArg)?.error, "run_process executable must be /usr/bin/g++ or a direct /scratch file");
      return { action: { op: "run_process", argv: ["/usr/bin/g++", "-O2", "/scratch/candidate.cpp", "-o", "/scratch/candidate"], timeout_ms: 4001 } };
    }
    if (turn === 4) {
      assert.match(parseTurnReceipt(4, seenArg)?.error ?? "", /timeout_ms must be an integer between 1 and 4000/);
      return { code: "int main(){return 0;}", decision: "keep" };
    }
    if (turn === 5) return { code: "int main(){return 0;}", decision: "keep" }; // final submission call
    throw Error(`unexpected turn ${turn}`);
  });
  await listen();
  try {
    const { code, stdout, stderr } = await runServe(baseRequest(root, base()));
    assert.equal(code, 0, stderr);
    const result = JSON.parse(stdout) as ServeOutput;
    assert.equal(result.runtime_error, undefined);
    assert.equal(result.receipts?.length, 3);
    assert.ok(!result.receipts?.[0]?.receipt.error);
    assert.equal(result.receipts?.[0]?.receipt.exit_code, 0);
    assert.match(result.receipts?.[1]?.receipt.error ?? "", /must be \/usr\/bin\/g\+\+ or a direct \/scratch file/);
    assert.match(result.receipts?.[2]?.receipt.error ?? "", /timeout_ms must be an integer between 1 and 4000/);
    assert.equal(seen.length, 4); // three receipts + final submission call
  } finally { await close(); }
});

test("run_process forwards stdin, isolates its stdin, and kills timed-out process groups without losing the next turn", async () => {
  const root = mkdtempSync(join(tmpdir(), "process-policy-stdin-"));
  const { seen, listen, close, base } = startServer((turn, seenArg) => {
    if (turn === 1) return { action: { op: "run_process", argv: ["/usr/bin/g++", "-x", "c++", "-", "-o", "/scratch/from_stdin"], timeout_ms: 4000, stdin: "int main(){return 0;}\n" } };
    if (turn === 2) {
      const first = parseTurnReceipt(2, seenArg);
      assert.ok(!first?.error, `stdin compile failed: ${first?.error}`);
      assert.equal(first?.exit_code, 0);
      return { action: { op: "run_process", argv: ["/usr/bin/g++", "-x", "c++", "-", "-o", "/scratch/sleeper"], timeout_ms: 4000, stdin: "#include <unistd.h>\nint main(){sleep(30);return 0;}\n" } };
    }
    if (turn === 3) {
      const second = parseTurnReceipt(3, seenArg);
      assert.ok(!second?.error, `sleeper compile failed: ${second?.error}`);
      assert.equal(second?.exit_code, 0);
      return { action: { op: "run_process", argv: ["/scratch/sleeper"], timeout_ms: 1000 } };
    }
    if (turn === 4) {
      const timeout = parseTurnReceipt(4, seenArg);
      assert.match(timeout?.error ?? "", /timed out after 1(?:\.0+)? seconds?/);
      return { action: { op: "run_process", argv: ["/usr/bin/g++", "-x", "c++", "-", "-o", "/scratch/from_stdin2"], timeout_ms: 4000, stdin: "int main(){return 0;}\n" } };
    }
    if (turn === 5) {
      const after = parseTurnReceipt(5, seenArg);
      assert.ok(!after?.error, `kernel lost protocol after timeout: ${after?.error}`);
      assert.equal(after?.exit_code, 0);
      return { code: "int main(){return 0;}", decision: "keep" };
    }
    if (turn === 6) return { code: "int main(){return 0;}", decision: "keep" };
    throw Error(`unexpected turn ${turn}`);
  });
  await listen();
  try {
    const { code, stdout, stderr } = await runServe(baseRequest(root, base()));
    assert.equal(code, 0, stderr);
    const result = JSON.parse(stdout) as ServeOutput;
    assert.equal(result.runtime_error, undefined);
    assert.equal(result.receipts?.length, 4);
    assert.equal(seen.length, 5);
  } finally { await close(); }
});

test("custom policy: alternate executable accepted, g++ rejected, 2001 rejected, 2000 accepted", async () => {
  const root = mkdtempSync(join(tmpdir(), "process-policy-custom-"));
  const { seen, listen, close, base } = startServer((turn, seenArg) => {
    if (turn === 1) {
      assert.ok(systemContent(1, seenArg).includes('{"action":{"op":"run_process","argv":["/usr/bin/x86_64-linux-gnu-g++","-O2","/scratch/candidate.cpp","-o","/scratch/candidate"],"timeout_ms":2000}}'),
        "guidance must render the custom executable and timeout");
      assert.ok(!systemContent(1, seenArg).includes('["/usr/bin/g++"'), "default executable must not appear under a custom policy");
      return { action: { op: "run_process", argv: ["/usr/bin/x86_64-linux-gnu-g++", "-O2", "/scratch/candidate.cpp", "-o", "/scratch/candidate"], timeout_ms: 2000 } };
    }
    if (turn === 2) {
      const receipt = parseTurnReceipt(2, seenArg);
      assert.ok(!receipt?.error, `clang++ rejected: ${receipt?.error}`);
      assert.equal(receipt?.exit_code, 0);
      return { action: { op: "run_process", argv: ["/usr/bin/g++", "-O2", "/scratch/candidate.cpp", "-o", "/scratch/candidate"], timeout_ms: 2000 } };
    }
    if (turn === 3) {
      assert.match(parseTurnReceipt(3, seenArg)?.error ?? "", /must be \/usr\/bin\/x86_64-linux-gnu-g\+\+ or a direct \/scratch file/);
      return { action: { op: "run_process", argv: ["/usr/bin/x86_64-linux-gnu-g++", "-O2", "/scratch/candidate.cpp", "-o", "/scratch/candidate"], timeout_ms: 2001 } };
    }
    if (turn === 4) {
      assert.match(parseTurnReceipt(4, seenArg)?.error ?? "", /timeout_ms must be an integer between 1 and 2000/);
      return { code: "int main(){return 0;}", decision: "keep" };
    }
    if (turn === 5) return { code: "int main(){return 0;}", decision: "keep" }; // final submission call
    throw Error(`unexpected turn ${turn}`);
  });
  await listen();
  try {
    const { code, stdout, stderr } = await runServe(baseRequest(root, base()),
      { executables: ["/usr/bin/x86_64-linux-gnu-g++"], maxTimeoutMs: 2000 });
    assert.equal(code, 0, stderr);
    const result = JSON.parse(stdout) as ServeOutput;
    assert.equal(result.runtime_error, undefined);
    assert.equal(result.receipts?.length, 3);
    assert.ok(!result.receipts?.[0]?.receipt.error);
    assert.equal(result.receipts?.[0]?.receipt.exit_code, 0);
    assert.match(result.receipts?.[1]?.receipt.error ?? "", /must be \/usr\/bin\/x86_64-linux-gnu-g\+\+ or a direct \/scratch file/);
    assert.match(result.receipts?.[2]?.receipt.error ?? "", /timeout_ms must be an integer between 1 and 2000/);
    assert.equal(seen.length, 4); // three action/receipt pairs collapse into 3 receipts + final submission
  } finally { await close(); }
});

test("derived default hint follows a custom maxTimeoutMs without an explicit promptHint", async () => {
  const root = mkdtempSync(join(tmpdir(), "process-policy-derived-hint-"));
  const { seen, listen, close, base } = startServer(turn => {
    if (turn === 1) {
      assert.ok(systemContent(1, seen).includes("The per-action process timeout is at most 1500 ms."),
        "derived default hint must use maxTimeoutMs");
      assert.ok(!systemContent(1, seen).includes("4000 ms"), "stale 4000 ms hint must not appear when only maxTimeoutMs is overridden");
      return { code: "int main(){return 0;}", decision: "keep" };
    }
    throw Error(`unexpected turn ${turn}`);
  });
  await listen();
  try {
    const { code, stdout, stderr } = await runServe(baseRequest(root, base()), { maxTimeoutMs: 1500 });
    assert.equal(code, 0, stderr);
    assert.equal((JSON.parse(stdout) as ServeOutput).runtime_error, undefined);
    assert.equal(seen.length, 1);
  } finally { await close(); }
});

test("guidance renders the custom timeout and hint, and disappears entirely when executables are empty", async () => {
  const root = mkdtempSync(join(tmpdir(), "process-policy-prompt-"));
  const { seen, listen, close, base } = startServer(turn => {
    if (turn === 1) {
      assert.ok(systemContent(1, seen).includes('timeout_ms":1500'), "guidance must render maxTimeoutMs");
      assert.ok(systemContent(1, seen).includes("The per-action process timeout is at most 1500 ms."), "custom promptHint must render");
      assert.ok(!systemContent(1, seen).includes("The per-action process timeout is at most 4000 ms."), "default hint must not appear under a custom policy");
      return { code: "int main(){return 0;}", decision: "keep" };
    }
    throw Error(`unexpected turn ${turn}`);
  });
  await listen();
  try {
    const { code, stdout, stderr } = await runServe(baseRequest(root, base()),
      { executables: ["/usr/bin/g++"], maxTimeoutMs: 1500, promptHint: "The per-action process timeout is at most 1500 ms." });
    assert.equal(code, 0, stderr);
    assert.equal((JSON.parse(stdout) as ServeOutput).runtime_error, undefined);
    assert.equal(seen.length, 1); // a turn-1 submission ends the loop with no further calls

    const emptyServer = startServer(turn => {
      if (turn === 1) return { code: "int main(){return 0;}", decision: "keep" };
      throw Error(`unexpected turn ${turn}`);
    });
    await emptyServer.listen();
    try {
      const emptyRoot = mkdtempSync(join(tmpdir(), "process-policy-empty-"));
      const empty = await runServe(baseRequest(emptyRoot, emptyServer.base()), { executables: [] });
      assert.equal(empty.code, 0, empty.stderr);
      assert.equal((JSON.parse(empty.stdout) as ServeOutput).runtime_error, undefined);
      assert.ok(!emptyServer.seen[0]!.find(message => message.role === "system")!.content.includes("Run a program in the same isolated /scratch workspace:"),
        "run_process guidance must be absent when executables are empty");
      assert.ok(!emptyServer.seen[0]!.find(message => message.role === "system")!.content.includes("g++"));
    } finally { await emptyServer.close(); }
  } finally { await close(); }
});
