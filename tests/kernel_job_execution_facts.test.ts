import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ManagedJobManager } from "../packages/cognitive-harness/src/kernel/host_pi_jobs.ts";

test("optional job facts explain clipping and retain cancellation in persisted receipt", async t => {
  const root = mkdtempSync(join(tmpdir(), "job-facts-"));
  const manager = new ManagedJobManager({ cwd: root, logsDir: root, executionFacts: true,
    remainingWallSeconds: () => 35, defaultJobWallSeconds: 30, maxJobWallSeconds: 60 });
  t.after(() => { manager.cancelAllRunning("test_cleanup"); rmSync(root, { recursive: true, force: true }); });
  const job = manager.startJob({ command: 'node -e "setTimeout(()=>{},10000)"', max_wall_s: 3000 });
  assert.equal(job.requested_wall_s, 3000);
  assert.equal(job.max_wall_s, 20);
  assert.deepEqual(job.wall_limit_reasons, ["configured_max", "remaining_wall_reserve"]);
  const canceled = manager.cancelJob(job.job_id, "new_unit_started");
  assert.equal(canceled.end_reason, "new_unit_started");
  assert.equal(manager.drainUnreadCompleted().length, 1);
  assert.equal(manager.drainUnreadCompleted().length, 0);
  const saved = JSON.parse(readFileSync(join(root, canceled.result_ref + ".txt"), "utf8"));
  assert.equal(saved.end_reason, "new_unit_started");
  assert.equal(saved.requested_wall_s, 3000);
  assert.equal(manager.cancelJob(job.job_id).end_reason, "new_unit_started");
});

test("job execution facts are off by default", t => {
  const root = mkdtempSync(join(tmpdir(), "job-facts-off-"));
  const manager = new ManagedJobManager({ cwd: root, logsDir: root });
  t.after(() => { manager.cancelAllRunning("test_cleanup"); rmSync(root, { recursive: true, force: true }); });
  const job = manager.startJob({ command: "echo done", max_wall_s: 3000 });
  assert.equal(job.requested_wall_s, undefined);
  assert.equal(job.max_wall_s, 600);
});
