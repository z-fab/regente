import fs from "node:fs";
import path from "node:path";
import { contentHash, tamperError } from "./acceptance.mjs";
import { reviewRequired, scopeError } from "./checks.mjs";
import { guardFailed, guardNext, guardStatus } from "./guard.mjs";
import { INDEPENDENCE, independence } from "./models.mjs";
import { MESSAGES, next, quote, step } from "./output.mjs";
import { failedChecks } from "./prompt.mjs";
import { hash, pidAlive, runsFor, writeRun } from "./state.mjs";
import { jobActive, readJob } from "./supervisor.mjs";
import { assertWorktreeGit, boundTo, computeDiffHash } from "./workspace.mjs";

// State of a run: what is missing, the warnings and the next step.

export const MAX_ATTEMPTS = 4;

export function budget(repo, task) {
  const key = task.task_key || task.id;
  const runs = runsFor(repo).filter(r => (r.task_key || r.id) === key);
  const attempts_used = runs.reduce((n, r) => n + (r.writes_used || 0), 0);
  const max_attempts = task.max_attempts ?? MAX_ATTEMPTS;
  return { attempts_used, max_attempts, remaining: Math.max(0, max_attempts - attempts_used) };
}

export const AFTER_DELIVERY = "The patch is in the main checkout, without commit or stage. Check git status and git diff and commit; then this command removes the worktree and the branch.";

export const weakProof = (risk) => `this proof is weaker, because whoever made the change also wrote what checks it.${risk === "high" ? " With risk high, prefer your own tests in tests.hidden or tests.visible, in a new plan." : ""}`;

// Warnings about the last verified diff: criteria files the executor created and paths where a hidden test
// took the place of what the diff delivers.
export function diffWarnings(run) {
  const { authored, masked } = run?.verification || {};
  return [...(authored ? [{ code: "acceptance_authored_by_executor", paths: authored,
    message: `The executor created ${authored.join(", ")}, cited in the acceptance criteria: ${weakProof(run.risk)}` }] : []),
  ...(masked ? [{ code: "hidden_test_masks_diff", paths: masked,
    message: `The diff touches ${masked.join(", ")}, where a hidden test goes: the criteria ran with the hidden test in its place, so the version the diff delivers was not checked. Read it before you accept.` }] : [])];
}

// All the warnings of a run: those from prepare and those about the diff.
export function runWarnings(run) {
  const warnings = [...(run?.warnings || []), ...diffWarnings(run)];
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

export function pending(run, diff, stage) {
  if (!run.plan_id || !run.acceptance?.length) return stopRun("new_plan_required", step.plan(), run);
  if (runningState(run) === "active") return stopRun("run_still_running", step.wait(run.id), run);
  // termination says how the executor stopped; the status also covers what verification found.
  if (!run.writes_used || !(run.native || ["completed", "interrupted", "cancelled"].includes(run.termination))) {
    return stopRun("execution_required", step.retry(run.id, "Executes the task in the worktree already prepared."), run);
  }
  const guard = guardStatus(run);
  if (!guard.ok || run.status === "guard_failed") return guardFailed(run, guard);
  if (run.collected_hash !== diff.diff_hash) return stopRun("collect_pending", step.verify(run.id), run);
  const tampered = tamperError(run, diff);
  if (tampered) {
    const undo = step.retry(run.id, "The executor receives the list in files to undo the change.");
    const next_action = { hidden_test_leaked: step.discard(run.id), tests_tampered: undo,
      acceptance_tampered: [undo, next(`amend --run ${run.id} ${tampered.files.map((file) => `--allow-path ${quote(file)}`).join(" ")}`, "If the change is legitimate, proposes adding the exact path to the scope.")] }[tampered.error];
    return { code: 8, body: { ...tampered, next_action, run } };
  }
  const scope = scopeError(run, diff.paths);
  if (scope === "empty_diff") return stopRun(scope, step.retry(run.id), run);
  if (scope) {
    const files = diff.paths.filter((file) => scopeError(run, [file]));
    return { code: 8, body: { error: scope, message: `${MESSAGES[scope]} Fix the diff within the approved scope or propose extending it.`, files, next_action: [step.verify(run.id, "After removing from the diff what is in files."),
      next(`amend --run ${run.id} ${files.map((file) => `--allow-path ${quote(file)}`).join(" ")}`, "If these files are part of the task, proposes extending the scope.")], run } };
  }
  if (stage === "verify") return null;
  if (!run.verification?.passed || !boundTo(run.verification, run, diff)) return stopRun("verification_required", step.verify(run.id), run);
  if (reviewRequired(run, diff.paths)) {
    const latest = run.reviews?.findLast(item => item.kind !== "visual");
    // risk high requires at least another model; a sensitive path without risk high accepts any level.
    const minimum = run.risk === "high" ? "same_family_other_model" : "same_model_clean_context";
    if (!latest?.valid || latest.coverage?.status !== "complete" || !boundTo(latest, run, diff) ||
        INDEPENDENCE.indexOf(reviewLevel(run, latest)) < INDEPENDENCE.indexOf(minimum)) {
      return stopRun("review_required", step.review(run.id), run);
    }
    if (latest.findings && stage === "verdict" && !run.review_notes?.trim()) {
      return stopRun("review_findings", next(`finish --run ${run.id} --accepted yes --notes '<decision on each finding>'`, "Accepts with the explanation of the last review findings."), run);
    }
  }
  return null;
}

function reviewLevel(run, review) {
  return review.independence ?? independence(run, review);
}

// Warning when the review required by risk high is not from another family.
export function independenceWarning(run) {
  if (run.risk !== "high") return null;
  const latest = run.reviews?.findLast(item => item.kind !== "visual" && item.valid);
  if (!latest) return null;
  const level = reviewLevel(run, latest);
  return level === "cross_family" ? null
    : { code: "review_independence", independence: level, message: `The review by ${latest.executor}:${latest.model || "default"} has independence ${level}, not cross_family: with another harness or family available, a cross review is stronger.` };
}

// Next step of a run, shown in status. A closed run has no next step.
export function nextAction(run) {
  if (run.status === "cleaned") return undefined;
  if (!run.plan_id) return step.plan("Old run without a plan: check the local work and create a new plan.");
  if (runningState(run) === "active") return step.wait(run.id);
  if (run.status === "delivered") return step.cleanup(run.id, AFTER_DELIVERY);
  const guard = guardStatus(run);
  if (!guard.ok) return guardNext(run, guard);
  if (run.status === "handoff") return handoffNext(run);
  if (!run.writes_used) return step.retry(run.id, "Executes the task in the worktree already prepared.");
  if (["limited", "timeout", "cancelled"].includes(run.status) || (run.status === "failed" && run.termination !== "completed")) {
    return step.retry(run.id, "Check the partial diff before retrying in the same worktree.");
  }
  if (run.status === "failed" && failedChecks(run).length) return step.retry(run.id);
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
