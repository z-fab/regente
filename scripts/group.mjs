import fs from "node:fs";
import { repoTop } from "./git.mjs";
import { guardStatus } from "./guard.mjs";
import { closeJob, poll, settle } from "./jobs.mjs";
import { handoffNext, nextAction, retrySteps, runningState, runWarnings, stopRun } from "./lifecycle.mjs";
import { errorResult, fail, MESSAGES, next, step } from "./output.mjs";
import { readRun, runPath, runsFor, updateRun, validId } from "./state.mjs";
import { jobActive, jobsFor, killSupervised, readJob, withJobLock } from "./supervisor.mjs";
import { boundTo, computeDiffHash } from "./workspace.mjs";

// Best-of-n candidates and cancellation.

function groupMembers(repo, group) {
  if (!validId(group)) fail("invalid_arguments", "--group requires a valid id.", { flag: "--group" });
  const ids = new Set([...jobsFor(repo), ...runsFor(repo)].filter((item) => item.group === group).map((item) => item.id));
  if (!ids.size) fail("group_not_found", `Group not found: ${group}`, { group });
  return [...ids].sort().map((id) => {
    settle(repo, id);
    const job = readJob(repo, id);
    const run = fs.existsSync(runPath(repo, id)) ? readRun(repo, id) : null;
    const running = jobActive(job) || Boolean(run && runningState(run) === "active");
    const refused = run?.verdict?.accepted === false;
    return { id, job, run, state: running ? "running" : run?.status === "handoff" && !refused ? "handoff" : "ended" };
  });
}

// What the ranking needs to know about a finished candidate.
function candidateResult({ id, job, run }) {
  const out = (error, message = MESSAGES[error]) => ({ run: id, eligible: false, error, message });
  if (!run) return out(job?.result?.body.error || "failed", job?.result?.body.message);
  if (run.status === "cleaned") return out(run.delivered ? "already_delivered" : "worktree_removed");
  if (!run.verification?.passed) {
    const failed = run.verification?.checks.find((check) => check.exit_code !== 0);
    if (failed) return { ...out("checks_failed", `Criterion ${JSON.stringify(failed.argv)} failed${failed.hidden ? " in a hidden test" : ""}.`), criterion: failed.argv, hidden: Boolean(failed.hidden) };
    if (run.rejected) return out(run.rejected.error);
    return out(Object.hasOwn(MESSAGES, run.termination ?? "") ? run.termination : "verification_required");
  }
  try {
    const guard = guardStatus(run);
    if (!guard.ok) return out(guard.reason);
    const diff = computeDiffHash(run, { withSize: true });
    if (!boundTo(run.verification, run, diff)) return out("diff_changed_since_verification");
    return { run: id, eligible: true, lines: diff.lines, files: diff.paths.length };
  } catch (error) {
    const { body } = errorResult(error);
    return out(body.error, body.message);
  }
}

// State of the group and, once all have finished, the ranking. The choice is the coordinator's.
export function groupStatus(repo, group) {
  const members = groupMembers(repo, group);
  const runs = members.map(({ id, job, run, state }) => ({ run: id, executor: run?.executor, model: run?.model,
    status: state === "running" ? "running" : run?.status ?? job?.result?.body.run?.status ?? "failed",
    ...(state === "running" && job ? { phase: job.phase } : {}), ...(run?.termination ? { termination: run.termination } : {}),
    ...runWarnings(run), ...(run?.verdict ? { accepted: run.verdict.accepted } : {}) }));
  const body = { group, runs, done: members.every((item) => item.state === "ended") };
  if (members.some((item) => item.state === "running")) return { code: 0, body: { ...body, next_action: [step.waitGroup(group), next(`cancel --group ${group}`, "Stops the candidates still running and keeps the diffs.")] } };
  const waiting = members.find((item) => item.state === "handoff");
  if (waiting) return { code: 0, body: { ...body, next_action: handoffNext(waiting.run) } };
  const ranking = rankCandidates(members.map(candidateResult));
  const eligible = ranking.filter((item) => item.eligible).map((item) => item.run);
  const chosen = members.find(({ run }) => run?.verdict?.accepted);
  const next_action = chosen ? nextAction(chosen.run)
    : eligible.length > 1 ? eligible.map((id) => step.review(id, "More than one candidate passed: review each one, read the diffs and accept one with finish, which refuses the others."))
    : eligible.length ? nextAction(members.find((item) => item.id === eligible[0]).run)
    : [...members.filter((item) => item.run && !["cleaned", "delivered"].includes(item.run.status)).flatMap((item) => retrySteps(item.run)), step.plan("Or create the plan again, with what the ranking showed.")];
  return { code: 0, body: { ...body, ranking, next_action } };
}

export async function waitGroup(repo, opts) {
  const result = await poll(opts, () => {
    const current = groupStatus(repo, opts.group);
    return current.body.runs.some((item) => item.status === "running") ? null : current;
  }, () => groupStatus(repo, opts.group).body);
  if (result.code || !result.body.done || result.body.ranking.some((item) => item.eligible)) return result;
  return { code: 8, body: { error: "no_eligible_candidate", ...result.body } };
}

// Accepting a candidate refuses the others. Before that, all must have finished and none be delivered.
export function groupProblem(repo, run) {
  if (!run.group) return null;
  const others = groupMembers(repo, run.group).filter((item) => item.id !== run.id);
  const open = others.find((item) => item.state !== "ended");
  if (open) {
    const release = open.state === "handoff" ? step.refuse(open.id, "Dismisses the candidate waiting for the subagent.") : next(`cancel --run ${open.id}`, "Stops the candidate still running.");
    return stopRun("group_still_running", [step.waitGroup(run.group), release], run);
  }
  const delivered = others.find((item) => item.run?.delivered);
  if (delivered) return stopRun("group_already_delivered", step.refuse(run.id, `Candidate ${delivered.id} was already delivered: refuse this one.`), run);
  const chosen = others.find((item) => item.run?.verdict?.accepted && item.run.status !== "cleaned");
  return chosen ? stopRun("group_already_accepted", [step.status(chosen.id, "Shows the next step of the accepted candidate."), step.refuse(chosen.id, "To switch: refuse the accepted candidate and then accept this one.")], run) : null;
}

// The refusal covers the diff already collected: work done in the worktree after that was not judged, and
// keeps it out of the automatic cleanup.
export function refuseSiblings(repo, run) {
  const refused = [];
  for (const { id, run: other } of groupMembers(repo, run.group)) {
    if (id === run.id || !other || other.status === "cleaned" || other.verdict?.accepted === false) continue;
    updateRun(repo, id, (current) => ({ ...current,
      verdict: { accepted: false, plan_id: current.plan_id, base_sha: current.base_sha, diff_hash: current.diff_hash ?? null,
        notes: `Refused automatically: ${run.id} was accepted in best-of-n ${run.group}.`, at: new Date().toISOString() } }));
    refused.push(id);
  }
  return refused;
}

// Stops every candidate in the group that is still running. One that finishes by itself before the signal
// keeps the result it wrote; a handoff has no process and keeps waiting for the subagent.
function cancelGroup(repo, group) {
  const active = groupMembers(repo, group).filter((item) => item.state === "running");
  if (!active.length) return { code: 8, body: { error: "group_not_running", ...groupStatus(repo, group).body } };
  const results = active.map(({ id }) => ({ id, ...cancel({ repo, run: id }) }));
  const cancelled = results.filter((item) => item.body.cancelled).map((item) => item.id);
  const stuck = results.filter((item) => item.body.error === "cancel_failed").map((item) => item.id);
  return { code: stuck.length ? 8 : 0, body: { ...(stuck.length ? { error: "cancel_failed", failed: stuck } : {}), cancelled, ...groupStatus(repo, group).body } };
}

export function cancel(opts) {
  const repo = repoTop(opts.repo || process.cwd());
  if (opts.group !== undefined) {
    if (opts.run !== undefined) fail("invalid_arguments", "Use cancel --run <id> or cancel --group <id>, not both.", { flag: "--group" });
    return cancelGroup(repo, opts.group);
  }
  return withJobLock(repo, opts.run, () => {
    const saved = () => (fs.existsSync(runPath(repo, opts.run)) ? readRun(repo, opts.run) : null);
    const idle = () => stopRun("run_not_running", step.status(opts.run), saved() || undefined);
    const job = readJob(repo, opts.run);
    if (!job) readRun(repo, opts.run);
    if (!jobActive(job)) return idle();
    killSupervised(job, saved());
    // It finished by itself before the signal: the result it wrote stands.
    const after = readJob(repo, opts.run);
    if (after.state === "finished") return idle();
    if (jobActive(after)) return stopRun("cancel_failed", step.status(opts.run), saved() || undefined);
    return { code: 0, body: { cancelled: true, ...closeJob(repo, after, "cancelled") } };
  });
}

// Orders the finished best-of-n candidates: first those that passed the acceptance criteria, from the
// smallest diff to the largest; then the others, with the reason. It does not choose: the coordinator accepts.
export function rankCandidates(results) {
  const order = (a, b) => Number(b.eligible) - Number(a.eligible) || (a.eligible ? a.lines - b.lines || a.files - b.files : 0) || a.run.localeCompare(b.run);
  return [...results].sort(order).map((item, i) => ({ position: i + 1, ...item,
    ...(item.eligible ? { message: `Passed the acceptance criteria with ${item.lines} line(s) in ${item.files} file(s).` } : {}) }));
}
