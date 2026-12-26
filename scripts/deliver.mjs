import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { feedbackChecks, runCriteria } from "./acceptance.mjs";
import { sandboxFailed } from "./checks.mjs";
import { boxDrift, checkoutTree, deliveredRun, dropDeliveryBox, obstructed, patchOn, placeFiles, rawContent, stagedDrift, stageFiles, stagingDir, unfaithful } from "./delivery.mjs";
import { repoTop, runGit } from "./git.mjs";
import { ackRequired, guardFailed, guardStatus, snapshot, snapshotDiff } from "./guard.mjs";
import { assertFlag } from "./input.mjs";
import { AFTER_DELIVERY, blockedRun, deliveryProblem, pending, retrySteps, saveRunSnapshot, stopRun } from "./lifecycle.mjs";
import { fail, MESSAGES, step } from "./output.mjs";
import { readPlan } from "./plan.mjs";
import { onExit } from "./process.mjs";
import { dispatcherStamp, ensureDir, openBoxes, readRun, updateRun, withLock, writeRun } from "./state.mjs";
import {
  assertLinkFile, assertSetupCommand, boundTo, computeDiffHash, linkDestination, makeLayeredLink, resolveSha, runLinks,
  runSetup
} from "./workspace.mjs";

// Delivery of the accepted patch to the main checkout.

// The disposable deliver worktree gets the same links and local files as prepare.
function linkBox(run, box) {
  for (const rel of run.setup_links || []) fs.copyFileSync(assertLinkFile(run.repo, rel), linkDestination(box, rel), fs.constants.COPYFILE_EXCL);
  for (const link of runLinks(run)) {
    const dest = path.join(box, link.rel);
    if (fs.lstatSync(dest, { throwIfNoEntry: false })) continue;
    ensureDir(path.dirname(dest));
    if (link.layered) makeLayeredLink(link.target, dest);
    else fs.symlinkSync(link.target, dest);
  }
}

// deliver: only for an accepted run. In a disposable worktree at the current HEAD of the main checkout, runs
// the plan setup.command, puts the accepted patch on top and runs, in the sandbox, the acceptance criteria;
// if they pass, copies the files they ran on to the main checkout, without commit or stage. The coordinator commits.
// Without --yes, it only shows. The setup and the criteria may take long: they hold only the delivery lock,
// and the rest of the repository goes on.
export function deliver(opts) {
  const repo = repoTop(opts.repo || process.cwd());
  assertFlag(opts, "setup-after-patch");
  return withLock(repo, () => deliverRun(repo, opts), "deliver.lock");
}

function deliverRun(repo, opts) {
  const run = readRun(repo, opts.run);
  if (run.status === "delivered") return stopRun("already_delivered", step.cleanup(run.id, AFTER_DELIVERY), run);
  const blocked = blockedRun(run);
  if (blocked) return blocked;
  const guard = guardStatus(run);
  if (!guard.ok) return guardFailed(run, guard);
  if (!run.verdict?.accepted) return stopRun("verdict_required", step.decide(run.id), run);
  const diff = computeDiffHash(run, { withPatch: true });
  if (!boundTo(run.verdict, run, diff)) {
    return { code: 8, body: { error: "diff_changed_since_acceptance", accepted: run.verdict.diff_hash, actual: diff.diff_hash, next_action: step.verify(run.id), run } };
  }
  const problem = pending(run, diff, "delivery");
  if (problem) return problem;
  let setupWrote;
  let acknowledged = run.verdict.ack_hash;
  const unknown = ackRequired(run, guard, acknowledged, run.verdict.notes);
  if (unknown) return unknown;
  if (opts.yes !== true) {
    return { code: 0, body: { applied: false, files: diff.files_changed, diff_hash: diff.diff_hash, next_action: step.deliver(run.id, "Applies the files in the list to the main checkout, without a commit. The approval of the plan covers it.") } };
  }
  const { setup } = readPlan({ repo, approved: run.plan_id }).task;
  const afterPatch = opts["setup-after-patch"] === true;
  if (afterPatch && !setup?.command) fail("invalid_arguments", "The plan has no setup.command: deliver without --setup-after-patch.", { flag: "--setup-after-patch" });
  const head = resolveSha(repo, "HEAD");
  const stop = (error, body) => ({ code: 8, body: { error, head, ...body, run } });
  // What failed on the current HEAD goes to the executor in the next attempt.
  const failed = (error, body, checks = [], more = []) => {
    const saved = saveRunSnapshot(repo, run, { ...run, deliver_failure: { error, head, detail: body.detail, checks: feedbackChecks(run, checks) } });
    if (!saved) return changedMeanwhile(run);
    return { code: 8, body: { error, head, ...body, next_action: [...retrySteps(run, "The executor receives what failed on the current HEAD of the repository."), ...more], run: saved } };
  };
  // What stayed out of the worktree of an adjustment is not read here either.
  const apart = diff.paths.filter((file) => run.follows?.left_out.includes(file));
  if (apart.length) return stop("deliver_conflict", { files: apart, message: "The diff writes files the main checkout already has and that were not copied to the worktree, such as a sensitive file. Nothing was applied.", next_action: retrySteps(run, "The executor has to leave these files alone: refuse the diff with that reason first.") });
  const raw = rawContent(repo, diff.paths);
  const made = patchOn(repo, head, diff.patch, diff.paths, Object.keys(run.follows?.base || {}));
  if (made.conflict) {
    return failed("deliver_conflict", { detail: made.conflict, message: "The accepted patch does not apply cleanly to the current HEAD of the main checkout, with the local changes it has in the same files. Nothing was applied." });
  }
  const files = Object.keys(made.content);
  const outside = files.filter((file) => !diff.paths.includes(file));
  if (outside.length) return stop("deliver_outside_accepted", { files: outside, next_action: step.verify(run.id) });
  const partly = unfaithful(repo, made.before, made.content);
  if (partly.length) {
    return stop("deliver_conflict", { files: partly, message: "A git filter does not keep part of what these files have in the main checkout, and the delivery would replace it. Nothing was applied: show them to the user.",
      next_action: step.deliver(run.id, "Repeats the delivery after the user saves that content elsewhere and restores the files from git (delete them, then git checkout -- <file>).") });
  }

  const box = path.join(openBoxes(repo, run.id), `${run.id}-${crypto.randomBytes(4).toString("hex")}`);
  const drop = () => dropDeliveryBox(repo, box);
  const unregister = onExit(drop);
  try {
    withLock(repo, () => runGit(repo, ["worktree", "add", "--detach", box, head]));
    const gitDir = runGit(box, ["rev-parse", "--absolute-git-dir"]).trim();
    linkBox(run, box);
    if (afterPatch) checkoutTree(box, gitDir, made.tree);
    // An adjustment was approved with the setup running on the deliveries it follows, and prepare already did it.
    else if (run.follows) checkoutTree(box, gitDir, made.start);
    if (setup?.command) {
      assertSetupCommand(setup.command);
      // The checkout may have changed while the box was created: from here on, only the setup may touch the links.
      const start = guardStatus(run);
      if (!start.ok) return guardFailed(run, start);
      const stale = ackRequired(run, start, acknowledged, run.verdict.notes);
      if (stale) return stale;
      const before = snapshot(repo);
      const failure = runSetup(setup, box) || (snapshotDiff(before, snapshot(repo)).clean ? null : "The main checkout changed during setup.command.");
      if (failure) {
        return stop("deliver_setup_failed", { command: setup.command, detail: failure, next_action: afterPatch
          ? [step.deliverAfterPatch(run.id), step.deliver(run.id, "Or runs setup.command before the patch.")]
          : step.deliver(run.id, "Repeats the delivery after the setup is fixed.") });
      }
      // The setup may write through a setup.symlink directory: the user approved that command. Only this is
      // acknowledged here, and the result says so. Anything else goes through ackRequired in integrate.
      const end = guardStatus(run);
      if (end.ok && end.rest_hash === start.rest_hash && end.ack_hash !== start.ack_hash) {
        acknowledged = end.ack_hash;
        // Only the directories that changed during the setup, not those already acknowledged.
        setupWrote = end.linked.filter((item) => !start.linked.some((other) => other.id === item.id)).map((item) => item.label);
      }
    }
    // What the setup did to tracked files does not count: the criteria check the tree that is delivered.
    if (!afterPatch) checkoutTree(box, gitDir, made.tree);
    const drift = boxDrift(box, gitDir, made);
    if (drift.length) return stop("deliver_setup_changed_files", { files: drift, next_action: step.deliver(run.id, "Runs setup.command before the patch, or repeats after the setup stops changing files.") });
    const { checks, mutated } = runCriteria(run, box, { gitDir, ref: run.follows ? made.tree : head, paths: files });
    if (checks.some(sandboxFailed)) {
      return stop("verification_unavailable", { message: `${MESSAGES.verification_unavailable} Nothing was applied.`, checks, next_action: step.deliver(run.id, "Repeats the delivery, with the missing permission.") });
    }
    const failing = checks.filter((check) => check.exit_code !== 0);
    if (failing.length || mutated.length) {
      return failed("deliver_acceptance_failed", { failed: failing, ...(failing.length ? {} : { mutated, detail: "The acceptance criteria changed repository files while running." }) }, failing,
        setup?.command && !afterPatch ? [step.deliverAfterPatch(run.id)] : []);
    }
    const delivered = { diff_hash: diff.diff_hash, head, patch_hash: crypto.createHash("sha256").update(made.patch).digest("hex"), files: diff.files_changed,
      checks: checks.map(({ argv, exit_code, duration_ms }) => ({ argv, exit_code, duration_ms })), at: new Date().toISOString(), after: made.content,
      ...(setupWrote ? { setup_wrote: setupWrote } : {}) };
    return withLock(repo, () => integrate(repo, run, { box, gitDir, head, acknowledged, raw, made, delivered }));
  } finally {
    unregister();
    drop();
  }
}

const changedMeanwhile = (run) => stopRun("run_changed_since_snapshot", step.status(run.id), undefined, "Another command wrote the run during the delivery. Nothing was applied.");

// Final step, under the repository lock: checks again what may have changed during the criteria, records the
// intention, applies and records the result. The run must still be the one read at the start: a refusal, a
// review or a verification made meanwhile stops the delivery before it touches the main checkout.
function integrate(repo, run, { box, gitDir, head, acknowledged, raw, made, delivered }) {
  const { before } = made;
  if (computeDiffHash(run).diff_hash !== delivered.diff_hash) return stopRun("diff_changed_since_acceptance", step.verify(run.id), run);
  if (resolveSha(repo, "HEAD") !== head) return stopRun("deliver_conflict", step.deliver(run.id, "Repeats the delivery on the new HEAD."), run, "The HEAD of the main checkout changed during the delivery. Nothing was applied.");
  const guard = guardStatus(run);
  if (!guard.ok) return guardFailed(run, guard);
  const unknown = ackRequired(run, guard, acknowledged, run.verdict.notes);
  if (unknown) return unknown;
  // Nothing to write when HEAD already has the whole change.
  const { after } = delivered;
  const taken = obstructed(repo, raw, before, after);
  if (taken.length) {
    return { code: 8, body: { error: "deliver_conflict", head, files: taken, message: "The files in the list changed in the main checkout during the delivery, or something else is in their place. Nothing was applied: show them to the user.",
      next_action: step.deliver(run.id, "Repeats the delivery after the local changes are resolved."), run } };
  }
  const staging = stagingDir(repo);
  const drop = () => fs.rmSync(staging, { recursive: true, force: true });
  const unregister = onExit(drop);
  let keep = false;
  try {
    stageFiles(box, staging, before, after);
    const drift = stagedDrift(box, gitDir, staging, made);
    if (drift.length) {
      return { code: 8, body: { error: "deliver_setup_changed_files", head, files: drift, message: "The files in the list changed in the disposable worktree after the criteria started: setup.command may have left a process running. Nothing was applied.",
        next_action: step.deliver(run.id, "Repeats the delivery after the setup stops leaving processes behind."), run } };
    }
    const intent = saveRunSnapshot(repo, run, { ...run, delivering: { pid: process.pid, stamp: dispatcherStamp, box, staging, raw, before, ...delivered } });
    if (!intent) return changedMeanwhile(run);
    try {
      placeFiles(repo, staging, raw, before, after);
    } catch (error) {
      if (error.partial) {
        keep = true;
        return { code: 8, body: { ...deliveryProblem({ ...intent, delivering: { ...intent.delivering, pid: 0 } }).body, head, detail: `${error.message} The original files are in ${staging}.`, run: intent } };
      }
      return { code: 8, body: { error: "deliver_conflict", head, detail: error.message, message: "The files could not be written to the main checkout, which is as it was.", next_action: step.deliver(run.id, "Repeats the delivery after the cause in detail is resolved."), run: writeRun(repo, { ...intent, delivering: undefined }) } };
    }
  } finally {
    unregister();
    if (!keep) drop();
  }
  const saved = updateRun(repo, run.id, deliveredRun);
  const { after: written, ...shown } = delivered;
  return { code: 0, body: { applied: true, delivered: shown, run: { id: saved.id, status: saved.status }, next_action: step.cleanup(saved.id, AFTER_DELIVERY) } };
}
