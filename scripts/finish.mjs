import path from "node:path";
import { classifyCleanup, removeRunWorktree } from "./cleanup.mjs";
import { repoTop } from "./git.mjs";
import { groupProblem, refuseSiblings } from "./group.mjs";
import { ackRequired, guardStatus } from "./guard.mjs";
import { AFTER_DELIVERY, blockedRun, independenceWarning, interruptedRun, pending, retrySteps, runningState, saveRunSnapshot, stopRun } from "./lifecycle.mjs";
import { fail, step } from "./output.mjs";
import { readRun, withLock } from "./state.mjs";
import { verify } from "./verify.mjs";
import { boundTo, computeDiffHash } from "./workspace.mjs";

// The coordinator's verdict.

// Cleanup in the same step as finish: once deliver applied the delivery, the worktree can go. Without
// --cleanup, it only gives the command.
function withCleanup(repo, run, opts, result) {
  const state = classifyCleanup(repo, run);
  if (state.state !== "delivered") {
    return opts.cleanup === true ? { code: 8, body: { error: "discard_required", message: `${state.reason} Nothing was removed.`, state: state.state, run, next_action: step.discard(run.id) } } : result;
  }
  if (opts.cleanup !== true) {
    result.body.cleanup = { safe: true, state: state.state, command: step.cleanup(run.id).command };
    return result;
  }
  const saved = withLock(repo, () => removeRunWorktree(repo, readRun(repo, run.id), { deleteBranch: true }));
  result.body.cleanup = { done: true, state: state.state, branch_deleted: Boolean(saved.branch_deleted) };
  result.body.message = "Delivery finished and worktree removed. The commit in the main checkout is up to the coordinator.";
  delete result.body.next_action;
  return result;
}

// finish with acceptance warns when a risk high review is not from another family.
export function finish(opts) {
  const result = finishRun(opts);
  if (opts.accepted === "yes" && result.body) {
    const run = readRun(repoTop(opts.repo || process.cwd()), opts.run);
    const warning = run.verdict?.accepted && independenceWarning(run);
    if (warning) result.body.warnings = [...(result.body.warnings || []), warning];
  }
  return result;
}

function finishRun(opts) {
  const repo = repoTop(opts.repo || process.cwd());
  if (opts.accepted !== undefined && !["yes", "no"].includes(opts.accepted)) fail("invalid_arguments", "--accepted yes or no.", { flag: "--accepted" });
  if (opts.accepted === "no") return recordVerdict(opts);
  let run = readRun(repo, opts.run);
  const blocked = blockedRun(run);
  if (blocked) return blocked;
  if (run.status === "cleaned") return { code: 0, body: { run, message: "Run closed: the worktree is already gone." } };
  if (run.status === "delivered") {
    return withCleanup(repo, run, opts, { code: 0, body: { delivered: run.delivered, run,
      next_action: step.cleanup(run.id, AFTER_DELIVERY) } });
  }
  const diff = computeDiffHash(run);
  if (!run.verification?.passed || !boundTo(run.verification, run, diff)) {
    const result = verify(opts);
    if (result.code) return result;
    run = result.body.run;
  }
  if (opts.accepted === "yes") return recordVerdict(opts);
  if (run.verdict?.accepted && boundTo(run.verdict, run, diff)) {
    return { code: 0, body: { run, accepted: true, next_action: step.deliver(run.id) } };
  }
  const problem = pending({ ...run, review_notes: opts.notes }, diff, "verdict");
  if (problem) return problem;
  return stopRun("verdict_required", step.decide(run.id), run);
}

// The coordinator's verdict on the current diff (finish --accepted). Acceptance requires --ack when the
// main checkout changed outside the scope.
function recordVerdict(opts) {
  const repo = path.resolve(opts.repo || process.cwd());
  const { group } = readRun(repo, opts.run);
  // One choice at a time in best-of-n: two acceptances at once would refuse each other.
  return opts.accepted === "yes" && group ? withLock(repo, () => decide(repo, opts), `group-${group}.lock`) : decide(repo, opts);
}

function decide(repo, opts) {
  const initialRun = readRun(repo, opts.run);
  const blocked = blockedRun(initialRun);
  if (blocked) return blocked;
  const run = runningState(initialRun) === "interrupted" ? interruptedRun(initialRun) : initialRun;
  const diff = computeDiffHash(run);
  if (run.diff_hash && run.diff_hash !== diff.diff_hash) {
    return { code: 8, body: { error: "diff_changed_since_collect", expected: run.diff_hash, actual: diff.diff_hash, next_action: step.verify(run.id) } };
  }
  const accepted = opts.accepted === "yes";
  let ackHash;
  if (accepted) {
    const problem = pending({ ...run, review_notes: opts.notes }, diff, "verdict");
    if (problem) return problem;
    const taken = groupProblem(repo, run);
    if (taken) return taken;
    const guard = guardStatus(run);
    const ack = ackRequired(run, guard, opts.ack, opts.notes);
    if (ack) return ack;
    ackHash = guard.ack_hash;
  }
  const saved = saveRunSnapshot(repo, initialRun, {
    ...run,
    diff_hash: diff.diff_hash,
    files_changed: diff.files_changed,
    // The rejection note goes to the executor in the next attempt.
    refusal: (!accepted && typeof opts.notes === "string" && opts.notes.trim()) || undefined,
    verdict: {
      accepted,
      plan_id: run.plan_id,
      base_sha: run.base_sha,
      diff_hash: diff.diff_hash,
      notes: opts.notes || "",
      ...(ackHash ? { ack_hash: ackHash } : {}),
      at: new Date().toISOString(),
    },
  });
  if (!saved) return stopRun("run_changed_since_snapshot", step.status(opts.run));
  const refused = accepted && run.group ? refuseSiblings(repo, saved) : [];
  return { code: 0, body: { run: saved, ...(refused.length ? { refused } : {}), ...(accepted
    ? { next_action: step.deliver(saved.id) }
    : { next_action: [...retrySteps(saved, "To fix it in the same worktree: the executor receives the rejection note."), step.cleanup(saved.id, "To close it: removes the refused worktree and branch.")] }) } };
}
