import fs from "node:fs";
import path from "node:path";
import { contentHash, tamperError } from "./acceptance.mjs";
import { reviewRequired, scopeError } from "./checks.mjs";
import { deliveryState, partialDelivery } from "./delivery.mjs";
import { guardFailed, guardNext, guardStatus } from "./guard.mjs";
import { blockingPool } from "./limits.mjs";
import { INDEPENDENCE, independence } from "./models.mjs";
import { MESSAGES, next, quote, step } from "./output.mjs";
import { failedChecks } from "./prompt.mjs";
import { hash, latestReviews, pidAlive, runsFor, writeRun } from "./state.mjs";
import { jobActive, readJob } from "./supervisor.mjs";
import { assertWorktreeGit, boundTo, computeDiffHash } from "./workspace.mjs";

// State of a run: what is missing, the warnings and the next step.

export const MAX_ATTEMPTS = 4;

// An adjustment (follows) has its own count: only the runs that adjust the same delivery.
export function budget(repo, task) {
  const key = task.task_key || task.id;
  const followed = task.follows && (task.follows.run.id ?? task.follows.run);
  const runs = runsFor(repo).filter(r => (r.task_key || r.id) === key && (!followed || r.follows?.run === followed));
  const attempts_used = runs.reduce((n, r) => n + (r.writes_used || 0), 0);
  const max_attempts = task.max_attempts ?? MAX_ATTEMPTS;
  return { attempts_used, max_attempts, remaining: Math.max(0, max_attempts - attempts_used) };
}

export const AFTER_DELIVERY = "The patch is in the main checkout, without commit or stage. Check git status and git diff and summarize the delivery for the user to review. After the commit, which needs their approval, this command removes the worktree and the branch.";

export const weakProof = (risk) => `this proof is weaker, because whoever made the change also wrote what checks it.${risk === "high" ? " With risk high, prefer your own tests in tests.hidden or tests.visible, in a new plan." : ""}`;

// Warnings about the last verified diff: criteria files the executor created and paths where a hidden test
// took the place of what the diff delivers.
export function diffWarnings(run) {
  const { authored, masked } = run?.verification || {};
  return [...(authored ? [{ code: "acceptance_authored_by_executor", paths: authored,
    message: `The executor created ${authored.join(", ")}, cited in the acceptance criteria: ${weakProof(run.risk)}` }] : []),
  ...(masked ? [{ code: "hidden_test_masks_diff", paths: masked,
    message: `The diff touches ${masked.join(", ")}, where a hidden test goes: the criteria ran with the hidden test in its place, and what the diff delivers there only by the round without it. Read it before you accept.` }] : [])];
}

// All the warnings of a run: those from prepare and those about the diff.
export function runWarnings(run) {
  const partial = run && deliveryState(run) === "stopped" ? [{ code: "delivery_incomplete", message: MESSAGES.delivery_incomplete, ...partialDelivery(run) }] : [];
  const warnings = [...(run?.warnings || []), ...diffWarnings(run), ...partial];
  return warnings.length ? { warnings } : {};
}

// How to call the subagent that receives a prompt stored in a file.
export function agentCall(type, model, file) {
  return `Call the Agent tool with subagent_type ${type}${model ? ` and model ${model}` : ""}, passing the content of ${file} as the prompt.`;
}

export function handoffNext(run) {
  return step.verify(run.id, `${agentCall("regente:build", run.model, run.handoff_file)} When the subagent finishes, run this command.`);
}

export function runningState(run) {
  // The supervisor is still preparing, executing or verifying, whatever status is already stored.
  if (jobActive(readJob(run.repo, run.id))) return "active";
  if (run.status !== "running" && run.exec_status !== "running") return null;
  return pidAlive(run.dispatcher_pid, run.dispatcher_stamp) !== false || pidAlive(run.pid, run.pid_stamp) !== false ? "active" : "interrupted";
}

export function interruptedRun(run) {
  return {
    ...run,
    status: "interrupted",
    termination: "interrupted",
    exec_status: undefined,
    exec_termination: undefined,
    pid: null,
    dispatcher_pid: null,
  };
}

// Stores the change made on initialRun only if nobody wrote the run since that read.
export function saveRunSnapshot(repo, initialRun, updatedRun) {
  try {
    return writeRun(repo, { ...updatedRun, rev: initialRun.rev });
  } catch (error) {
    if (error.code === "repo_locked" || error.code === "run_changed_since_snapshot") return null;
    throw error;
  }
}

export function stopRun(error, next_action, run, message = MESSAGES[error]) {
  return { code: 8, body: { error, message, next_action, run } };
}

// Old runs in the checkout itself (a removed mode): their "worktree" is the main checkout.
export function legacyInplace(run) {
  return run.isolation === "inplace";
}

// A delivery that has not finished: its process is still at it, or died with part of the files written.
export function deliveryProblem(run) {
  const state = deliveryState(run);
  if (state === "active") return stopRun("delivery_in_progress", step.status(run.id, "Shows whether the delivery finished."), run);
  if (state !== "stopped") return null;
  return { code: 8, body: { error: "delivery_incomplete", ...partialDelivery(run), run, next_action: [
    step.status(run.id, "First show files and applied to the user. Once files have the delivered content (content gives the mode and blob of each one: git cat-file --filters --path=<file> <blob>), or applied are back to what they were, this command closes the delivery."),
    step.discard(run.id)] } };
}

// The run cannot be used, whatever its executor is doing: an old run in the main checkout or a delivery that
// has not finished.
export function unusableRun(run) {
  if (legacyInplace(run)) return stopRun("new_plan_required", step.plan("This run was made in the main checkout, a removed mode: check the local work and create a new plan."), run, "Old run in the main checkout: only status and cleanup accept it.");
  return deliveryProblem(run);
}

// What stops every command that uses the work of a run. Writing the run checks the delivery again.
export function blockedRun(run) {
  return runningState(run) === "active" ? stopRun("run_still_running", step.wait(run.id), run) : unusableRun(run);
}

const asNext = (steps) => (steps.length === 1 ? steps[0] : steps);

// Another attempt or, when it would be refused (no attempts left, or the executor at its usage limit), what
// can be done with the diff left in the worktree. Always a list.
export function retrySteps(run, why) {
  const { remaining } = budget(run.repo, run);
  if (remaining && !blockingPool(run.executor, run.model)) return [step.retry(run.id, why)];
  const kept = run.files_changed?.length;
  return [
    ...(kept ? [step.verify(run.id, "No other attempt is possible now. Checks the diff left in the worktree, as it is or after you fix it there.")] : []),
    step.discard(run.id, `${kept ? "Or discards the worktree with its diff: show it to the user and run this only with their approval." : "The worktree has no diff to use."}${remaining ? " Then a new plan with the same task_key can use another executor." : ""}`),
  ];
}

export const retryNext = (run, why) => asNext(retrySteps(run, why));

export function pending(run, diff, stage) {
  if (!run.plan_id || !run.acceptance?.length) return stopRun("new_plan_required", step.plan(), run);
  const blocked = blockedRun(run);
  if (blocked) return blocked;
  // termination says how the executor stopped; the status also covers what verification found. One that
  // stopped badly (time limit, usage limit, error) may still have left the work done.
  const ended = run.native || ["completed", "interrupted", "cancelled"].includes(run.termination) || (run.termination && diff.paths.length > 0);
  if (!run.writes_used || !ended) return stopRun("execution_required", retryNext(run, "Executes the task in the worktree already prepared."), run);
  const guard = guardStatus(run);
  if (!guard.ok || run.status === "guard_failed") return guardFailed(run, guard);
  if (run.collected_hash !== diff.diff_hash) return stopRun("collect_pending", step.verify(run.id), run);
  const tampered = tamperError(run, diff);
  if (tampered) {
    const undo = retrySteps(run, "The executor receives the list in files to undo the change.");
    const next_action = { hidden_test_leaked: step.discard(run.id), tests_tampered: asNext(undo),
      acceptance_tampered: [...undo, next(`amend --run ${run.id} ${tampered.files.map((file) => `--allow-path ${quote(file)}`).join(" ")}`, "If the change is legitimate, proposes adding the exact path to the scope.")] }[tampered.error];
    return { code: 8, body: { ...tampered, next_action, run } };
  }
  if (diff.submodules?.length) {
    return { code: 8, body: { error: "submodule_changed", message: MESSAGES.submodule_changed, files: diff.submodules, run,
      next_action: asNext(retrySteps(run, "The executor receives the list in files to undo the change.")) } };
  }
  const scope = scopeError(run, diff.paths);
  if (scope === "empty_diff") return stopRun(scope, retryNext(run), run);
  if (scope) {
    const files = diff.paths.filter((file) => scopeError(run, [file]));
    return { code: 8, body: { error: scope, message: `${MESSAGES[scope]} Fix the diff within the approved scope or propose extending it.`, files, next_action: [step.verify(run.id, "After removing from the diff what is in files."),
      next(`amend --run ${run.id} ${files.map((file) => `--allow-path ${quote(file)}`).join(" ")}`, "If these files are part of the task, proposes extending the scope.")], run } };
  }
  if (stage === "verify") return null;
  if (!run.verification?.passed || !boundTo(run.verification, run, diff)) return stopRun("verification_required", step.verify(run.id), run);
  if (reviewRequired(run, diff.paths)) {
    const reviews = latestReviews(run);
    // risk high requires at least another model; a sensitive path without risk high accepts any level.
    const minimum = run.risk === "high" ? "same_family_other_model" : "same_model_clean_context";
    if (!reviews.some((item) => item.valid && item.coverage?.status === "complete" && boundTo(item, run, diff) &&
        INDEPENDENCE.indexOf(reviewLevel(run, item)) >= INDEPENDENCE.indexOf(minimum))) {
      return independenceProblem(run, reviews.at(-1), diff) || stopRun("review_required", step.review(run.id), run);
    }
    if (reviews.some((item) => item.findings) && stage === "verdict" && !run.review_notes?.trim()) {
      return stopRun("review_findings", next(`finish --run ${run.id} --accepted yes --notes '<decision on each finding>'`, "Accepts with the explanation of the last review findings."), run);
    }
  }
  return null;
}

function reviewLevel(run, review) {
  return review.independence ?? independence(run, review);
}

// A complete review that risk high does not accept, because the model that made the change did it. The default
// reviewer would be the same again: the next step asks for another one.
export function independenceProblem(run, review, diff) {
  if (run.risk !== "high" || !review?.valid || !boundTo(review, run, diff) || reviewLevel(run, review) !== "same_model_clean_context") return null;
  return stopRun("review_required", next(`review --run ${run.id} --executor <executor> --model <model>`, `Repeats the review with a model other than ${review.executor}:${review.model || "default"}, preferably of another family. doctor lists the available ones.`), run,
    `The complete review came from the model that made the change (${review.executor}:${review.model || "default"}), and risk high needs another one.`);
}

// Warning when the review required by risk high is not from another family.
export function independenceWarning(run) {
  if (run.risk !== "high") return null;
  const together = latestReviews(run).filter((item) => item.valid);
  const latest = together.find((item) => reviewLevel(run, item) === "cross_family") ?? together.at(-1) ??
    run.reviews?.findLast((item) => item.kind !== "visual" && item.valid);
  if (!latest) return null;
  const level = reviewLevel(run, latest);
  return level === "cross_family" ? null
    : { code: "review_independence", independence: level, message: `The review by ${latest.executor}:${latest.model || "default"} has independence ${level}, not cross_family: with another harness or family available, a cross review is stronger.` };
}

// Next step of a run, shown in status. A closed run has no next step.
export function nextAction(run) {
  if (run.status === "cleaned") return undefined;
  const unfinished = unusableRun(run);
  if (unfinished) return unfinished.body.next_action;
  if (!run.plan_id) return step.plan("Old run without a plan: check the local work and create a new plan.");
  if (runningState(run) === "active") return step.wait(run.id);
  if (run.status === "delivered") return step.cleanup(run.id, AFTER_DELIVERY);
  const guard = guardStatus(run);
  if (!guard.ok) return guardNext(run, guard);
  if (run.status === "handoff") return handoffNext(run);
  // The change that blocked the guard is gone: verify brings back the status from before it.
  if (run.status === "guard_failed") return step.verify(run.id, "The guard passes again: checks the current diff.");
  if (!run.writes_used) return step.retry(run.id, "Executes the task in the worktree already prepared.");
  if (["limited", "timeout", "cancelled", "needs_auth", "unavailable"].includes(run.status) || (run.status === "failed" && run.termination !== "completed")) {
    const steps = retrySteps(run, "Check the partial diff before retrying in the same worktree.");
    // The diff may be good even though the executor stopped badly.
    if (steps[0].command === step.retry(run.id).command && run.files_changed?.length) steps.push(step.verify(run.id, "Or uses the diff left in the worktree."));
    return asNext(steps);
  }
  if (run.status === "failed" && failedChecks(run).length) return retryNext(run);
  const diff = computeDiffHash(run);
  return pending(run, diff, "delivery")?.body.next_action ||
    (run.verdict?.accepted && boundTo(run.verdict, run, diff) ? step.deliver(run.id) : step.decide(run.id));
}

// Files an agent loads as configuration or instructions when it opens the directory: MCP server,
// rules, hooks. Written by another agent, they must not be opened by an agent with --trust.
// Case-insensitive (APFS treats .Cursor and .cursor as the same directory).
const AGENT_CONFIG = /(^|\/)(\.cursor|\.codex|\.gemini|\.agents|\.agent|\.claude|\.vscode|\.antigravity|\.windsurf)(\/|$)|(^|\/)(\.mcp\.json|\.cursorrules|\.windsurfrules|(CLAUDE|AGENTS|GEMINI)(\.[^/]+)?\.md)$/i;

export const isAgentConfig = (file) => AGENT_CONFIG.test(String(file).normalize("NFC"));

// Agent config on the worktree disk, with a fingerprint of each file. It reads the disk and not git, whose
// index the executor can change (git add -f hides an ignored file), enters nested repositories and does not
// follow links while searching. A link counts with what it points to: inside the worktree, the content;
// outside, only the path. It does not enter .git or node_modules.
export function agentConfigOnDisk(worktree) {
  const root = fs.realpathSync(worktree);
  const lstat = (file) => fs.lstatSync(file, { throwIfNoEntry: false });
  const skipped = (name, stat) => stat?.isDirectory() && [".git", "node_modules"].includes(name);
  const targets = new Map(); // Each link target is read once, which also ends a loop of links.
  const print = (full) => {
    try {
      const stat = lstat(full);
      if (stat?.isSymbolicLink()) return `link:${fs.readlinkSync(full)}:${targetPrint(full)}`;
      if (stat?.isDirectory()) {
        return hash(fs.readdirSync(full).sort().filter((name) => !skipped(name, lstat(path.join(full, name)))).map((name) => [name, print(path.join(full, name))]));
      }
      return stat?.isFile() ? contentHash(path.dirname(full), path.basename(full)) : "special";
    } catch {
      return "unreadable";
    }
  };
  const targetPrint = (link) => {
    let real;
    try { real = fs.realpathSync(link); } catch { return "missing"; }
    if (real !== root && !real.startsWith(root + path.sep)) return real;
    if (!targets.has(real)) {
      targets.set(real, "loop");
      targets.set(real, print(real));
    }
    return targets.get(real);
  };
  const found = {};
  const visit = (dir, rel) => {
    let names;
    try { names = fs.readdirSync(dir).sort(); } catch { found[`${rel}/`] = "unreadable"; return; }
    for (const name of names) {
      const full = path.join(dir, name);
      const file = rel ? `${rel}/${name}` : name;
      const stat = lstat(full);
      if (skipped(name, stat)) continue;
      if (stat?.isDirectory()) visit(full, file);
      else if (isAgentConfig(file)) found[file] = print(full);
    }
  };
  visit(root, "");
  return found;
}

// Agent config created, changed or removed in the worktree since prepare, which recorded what was there.
export function agentConfigChanges(run) {
  assertWorktreeGit(run);
  const known = run.agent_files || {};
  const current = agentConfigOnDisk(run.worktree);
  const changed = Object.keys({ ...known, ...current }).filter((file) => known[file] !== current[file]);
  return [...new Set(changed.map((file) => file.normalize("NFC")))].sort();
}
