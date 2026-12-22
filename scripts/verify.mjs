import fs from "node:fs";
import path from "node:path";
import { authoredCriteria, maskedByHidden, runCriteria, storeTests, uncitedHidden } from "./acceptance.mjs";
import { checkTask, checkTimeoutSec, overlapsScope, runChecks, sandboxFailed } from "./checks.mjs";
import { guardFailed, guardStatus, mainChangesNote, statusBeforeGuard } from "./guard.mjs";
import { diffWarnings, independenceWarning, interruptedRun, pending, runningState, saveRunSnapshot, stopRun } from "./lifecycle.mjs";
import { fail, step } from "./output.mjs";
import { readRun } from "./state.mjs";
import { boundTo, computeDiffHash, resetLinkCaches, trustedGitDir } from "./workspace.mjs";

// Collection and verification of a run's diff.

function collect(opts) {
  const repo = path.resolve(opts.repo || process.cwd());
  const initialRun = readRun(repo, opts.run);
  const run = runningState(initialRun) === "interrupted" ? interruptedRun(initialRun) : initialRun;
  const guard = guardStatus(run);
  const guardOk = guard.ok;
  // With a trusted worktree, the diff comes out even if the main checkout changed: the work can be read
  // while someone decides what to do about the change in the main checkout.
  const diff = guard.worktree_trusted ? computeDiffHash(run) : { diff_hash: null, files_changed: [] };
  const verdict = run.verdict && run.verdict.diff_hash === diff.diff_hash ? run.verdict : null;
  let state;
  if (!guardOk) {
    const before = run.status === "guard_failed" ? statusBeforeGuard(run) : { status: run.status, termination: run.termination };
    state = {
      status: "guard_failed",
      termination: "guard_failed",
      exec_status: before.status,
      exec_termination: before.termination,
      guard_failed_at: run.guard_failed_at || new Date().toISOString(),
    };
  } else if (run.status === "guard_failed") {
    state = { ...statusBeforeGuard(run), guard_recovered_at: new Date().toISOString() };
  } else if (run.status === "handoff") {
    // The subagent gave the turn back: collecting (in verify) closes the handoff cycle.
    state = { status: "completed", termination: "completed", handoff_closed_at: new Date().toISOString() };
  } else {
    state = { status: run.status, termination: run.termination };
  }
  const updated = { ...run, diff_hash: diff.diff_hash, files_changed: diff.files_changed,
    collected_hash: guardOk ? diff.diff_hash : null,
    verification: guardOk && run.verification?.diff_hash === diff.diff_hash ? run.verification : null,
    verdict: guardOk ? verdict : null, ...state };
  const saved = saveRunSnapshot(repo, initialRun, updated);
  if (!saved) return stopRun("run_changed_since_snapshot", step.status(opts.run));
  const body = {
    run: saved,
    accepted: guardOk && Boolean(verdict?.accepted),
    guard_ok: guardOk,
    ...mainChangesNote(guard),
  };
  if (!guardOk) Object.assign(body, guardFailed(saved, guard).body);
  return { code: guardOk ? 0 : 5, body };
}

// The files another verified run wrote come in as hidden tests of this one: that way the tests and the
// implementation can go in parallel. They stay in the run and also apply to the delivery.
function attachTests(repo, run, fromId) {
  if (typeof fromId !== "string" || fromId === run.id) fail("invalid_arguments", "--with-tests-from requires the id of the run that wrote the tests.", { flag: "--with-tests-from" });
  const from = readRun(repo, fromId);
  if (runningState(from) === "active") return stopRun("run_still_running", step.wait(from.id), from);
  const diff = computeDiffHash(from);
  if (!from.verification?.passed || !boundTo(from.verification, from, diff)) return stopRun("tests_run_not_verified", step.verify(from.id), from);
  const files = diff.paths.filter((file) => fs.lstatSync(path.join(from.worktree, file), { throwIfNoEntry: false })?.isFile());
  if (!files.length) fail("no_test_files", `Run ${from.id} has no test files in its diff.`);
  const visible = run.tests?.visible || [];
  const contract = { brief: run.brief, allowed_paths: run.allowed_paths, acceptance: run.acceptance,
    tests: { visible, hidden: files.map((target) => ({ source: path.join(from.worktree, target), target })) } };
  checkTask(contract);
  const { tests } = storeTests(repo, run.base_sha, contract, { attached: true });
  // Attaching the same run again replaces its tests. Those of the plan and of other runs are never replaced.
  const kept = (run.tests?.hidden || []).filter((item) => item.from !== from.id);
  const taken = kept.filter((item) => tests.hidden.some((other) => overlapsScope(item.target, other.target))).map((item) => item.target);
  if (taken.length) {
    return { code: 8, body: { error: "hidden_test_conflict", paths: taken, next_action: step.verify(run.id, "Verifies with the hidden tests the run already has.") } };
  }
  const saved = saveRunSnapshot(repo, run, { ...run, verification: null, verdict: null,
    tests: { visible, hidden: [...kept, ...tests.hidden.map((item) => ({ ...item, from: from.id }))] } });
  return saved ? null : stopRun("run_changed_since_snapshot", step.verify(run.id));
}

export function verify(opts) {
  const result = verifyRun(opts);
  const attached = opts["with-tests-from"] !== undefined && result.body.run?.tests?.hidden.filter((item) => item.from === opts["with-tests-from"]);
  const warnings = [...(result.body.warnings || []), ...diffWarnings(result.body.run), ...(attached ? uncitedHidden(result.body.run.acceptance, attached) : [])];
  return warnings.length ? { ...result, body: { ...result.body, warnings } } : result;
}

function verifyRun(opts) {
  const repo = path.resolve(opts.repo || process.cwd());
  const initial = readRun(repo, opts.run);
  if (runningState(initial) === "active") return stopRun("run_still_running", step.wait(initial.id), initial);
  if (opts["with-tests-from"] !== undefined) {
    const refused = attachTests(repo, initial, opts["with-tests-from"]);
    if (refused) return refused;
  }
  const collected = collect(opts);
  if (collected.code) return collected;
  const run = collected.body.run;
  const diff = computeDiffHash(run);
  const problem = pending(run, diff, "verify");
  if (problem) {
    const { error, files, message } = problem.body;
    if (!["empty_diff", "outside_scope", "hidden_test_leaked", "tests_tampered", "acceptance_tampered"].includes(error)) return problem;
    const failed = saveRunSnapshot(repo, run, { ...run, status: "failed", rejected: files && error !== "outside_scope" ? { error, files, message } : undefined });
    return failed ? { ...problem, body: { ...problem.body, run: failed } } : stopRun("run_changed_since_snapshot", step.verify(run.id));
  }
  resetLinkCaches(run);
  // With coordinator tests, the acceptance criteria run in a copy: in the worktree, the tests and the traces
  // they leave (cache, report) would be visible to the next attempt.
  const { checks, mutated: boxed } = run.tests ? runCriteria(run, run.worktree, { gitDir: trustedGitDir(run) }) : { checks: runChecks(run), mutated: [] };
  const after = computeDiffHash(run);
  const guardAfter = guardStatus(run);
  const changed = boxed.length > 0 || after.diff_hash !== diff.diff_hash || !guardAfter.ok;
  const passed = !changed && checks.every(check => check.exit_code === 0);
  const authored = authoredCriteria(run, diff.paths);
  const masked = maskedByHidden(run, diff.paths);
  const verification = { plan_id: run.plan_id, base_sha: run.base_sha, diff_hash: diff.diff_hash, passed, checks,
    ...(authored.length ? { authored } : {}), ...(masked.length ? { masked } : {}), at: new Date().toISOString() };
  // Without a sandbox there was no verification: the run keeps its status.
  const unavailable = !changed && checks.some(sandboxFailed);
  const saved = saveRunSnapshot(repo, run, { ...run, status: passed ? "verified" : unavailable ? run.status : "failed", feedback: undefined, rejected: undefined, verification, verdict: null });
  if (!saved) return stopRun("run_changed_since_snapshot", step.verify(run.id));
  const slow = checks.find(c => c.timed_out);
  if (!changed && slow) {
    return stopRun("acceptance_timeout", step.verify(saved.id, "Repeats the verification after fixing what makes the criterion hang."), saved,
      `Criterion ${JSON.stringify(slow.argv)} took more than ${checkTimeoutSec()} s. Check whether it hangs or waits for input, or split it into smaller criteria.`);
  }
  if (unavailable) {
    return stopRun("verification_unavailable", step.verify(run.id, "Repeats only the verification, with the missing permission."), saved);
  }
  if (changed) {
    // The acceptance criteria wrote in the diff (or outside the worktree): say where.
    const mutated = [...boxed, ...[...new Set([...diff.paths, ...after.paths])].filter((file) => diff.blobs[file] !== after.blobs[file]).sort()];
    return { code: 8, body: { error: "verification_mutated", mutated, ...(guardAfter.ok ? {} : { main_changed: guardAfter.blocking }),
      next_action: step.verify(saved.id), run: saved } };
  }
  if (!passed) return stopRun("checks_failed", step.retry(saved.id, "Retries in the same worktree: the executor receives the failed acceptance criteria."), saved);
  const missing = pending(saved, diff, "delivery");
  const warning = !missing && independenceWarning(saved);
  return { code: 0, body: { run: saved, verification, accepted: false, guard_ok: true, ...mainChangesNote(guardAfter),
    ...(warning ? { warnings: [warning] } : {}),
    next_action: missing?.body.next_action || step.decide(saved.id) } };
}
