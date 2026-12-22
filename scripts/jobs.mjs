import fs from "node:fs";
import { settleDelivery } from "./delivery.mjs";
import { sessionIdFrom } from "./executors.mjs";
import { interruptedRun, retrySteps } from "./lifecycle.mjs";
import { complete, fail, MESSAGES, next, step } from "./output.mjs";
import { dropBoxes, readRun, readText, runPath, updateRun } from "./state.mjs";
import { jobDead, killSupervised, readJob, withJobLock, writeJob } from "./supervisor.mjs";
import { computeDiffHash, removeCreatedWorktree } from "./workspace.mjs";

// End of a supervisor record: finished, cancelled or dead midway.

export function finishJob(repo, job, result) {
  writeJob(repo, { ...job, state: "finished", finished_at: new Date().toISOString(), result: summarize(complete(result)) });
}

// Closes the record of a supervisor that no longer exists (cancelled or dead midway) and its run. The
// partial diff and the session stay; a worktree without a run, from a half-done prepare, is removed.
export function closeJob(repo, job, status) {
  dropBoxes(repo, job.id);
  let run = null;
  if (fs.existsSync(runPath(repo, job.id))) {
    run = updateRun(repo, job.id, (current) => {
      // It stopped before reserving the run: the run stays as the previous attempt left it.
      if (current.dispatcher_pid !== job.pid && current.status !== "prepared") return null;
      let diff = {};
      try {
        const { diff_hash, files_changed } = computeDiffHash(current);
        diff = { diff_hash, files_changed };
      } catch {
        // Untrusted worktree: the guard explains it in verify.
      }
      return { ...interruptedRun(current), status, termination: status, verdict: null, ...diff,
        session_id: sessionIdFrom(readText(current.log_stdout)) || current.session_id };
    });
  } else if (job.worktree) {
    removeCreatedWorktree(repo, job.worktree, `regente/${job.id}`);
  }
  const next_action = run
    ? [step.verify(run.id, "Uses the partial diff left in the worktree."), ...retrySteps(run).filter((item) => item.command === step.retry(run.id).command), step.discard(run.id)]
    : next(`run --approved ${job.approved}`, "It stopped during prepare and the worktree is gone: the same plan can be repeated.");
  const body = { run: run || { id: job.id, status }, next_action };
  finishJob(repo, job, { code: 8, body: { error: status, message: MESSAGES[status], ...body } });
  return body;
}

// A supervisor that died without closing its record: stops what is left of it and marks interrupted; a
// delivery that died midway: closes it. Runs at the start of every command that takes --run.
export function settle(repo, id) {
  settleDelivery(repo, id);
  if (!jobDead(readJob(repo, id))) return;
  withJobLock(repo, id, () => {
    const job = readJob(repo, id);
    if (!jobDead(job)) return;
    killSupervised(job, fs.existsSync(runPath(repo, id)) ? readRun(repo, id) : null);
    closeJob(repo, job, "interrupted");
  });
}

const WAIT_EXPIRED = 9;

// Repeats `probe` until it returns a result or the wait times out.
export async function poll(opts, probe, expired) {
  const limit = opts["timeout-sec"] === undefined ? Infinity : Number(opts["timeout-sec"]);
  if (!(limit > 0)) fail("invalid_arguments", "--timeout-sec must be a positive number.", { flag: "--timeout-sec" });
  const deadline = Date.now() + limit * 1000;
  for (let pause = 100; ; pause = Math.min(1000, pause * 1.5)) {
    const result = probe();
    if (result) return result;
    if (Date.now() >= deadline) return { code: WAIT_EXPIRED, body: { error: "wait_timeout", message: MESSAGES.wait_timeout, ...expired() } };
    await new Promise((resolve) => setTimeout(resolve, Math.min(pause, Math.max(1, deadline - Date.now()))));
  }
}

// The full history stays in the local state. Do not repeat snapshots and logs every turn.
export function summarize(result) {
  if (!result.body.run?.id) return result;
  const { main_snapshot, agent_files, git_dir, symlinks, stderr_tail, verification, ...summary } = result.body.run;
  return { ...result, body: { ...result.body, run: result.body.verification || !verification ? summary : { ...summary, verification } } };
}
