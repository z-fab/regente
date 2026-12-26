import fs from "node:fs";
import path from "node:path";
import { missingCriteria, protectedCriteria, storeTests, uncitedHidden } from "./acceptance.mjs";
import { checkTask, overlapsScope, reviewRequired } from "./checks.mjs";
import { staleWorktreesSummary } from "./cleanup.mjs";
import { loadConfig, parseSpec, repoDefaultWarning } from "./config.mjs";
import { chooseSpec, insideClaudeCode } from "./executors.mjs";
import { followBase, inherit } from "./follow.mjs";
import { repoTop } from "./git.mjs";
import { dirtySplit } from "./guard.mjs";
import { loadTask } from "./input.mjs";
import { blockedRun, budget, stopRun, weakProof } from "./lifecycle.mjs";
import { cliModel, effortWarnings } from "./models.mjs";
import { fail, next, quote, step } from "./output.mjs";
import { ensureDir, hash, readRun, repoKey, runsFor, validId, withLock, writeRun } from "./state.mjs";
import { jobActive, jobsFor } from "./supervisor.mjs";
import { assertSetupCommand, computeDiffHash, contextFiles, resolveSha, submodulePaths } from "./workspace.mjs";

// Approved plan: contract, warnings and scope extension.

export function amend(opts) {
  const repo = repoTop(opts.repo || process.cwd());
  return withLock(repo, () => {
    const run = readRun(repo, opts.run);
    if (!run.plan_id || !fs.existsSync(run.worktree)) return stopRun("new_plan_required", step.plan(), run);
    const blocked = blockedRun(run);
    if (blocked) return blocked;
    const paths = [...new Set([...run.allowed_paths, ...[opts["allow-path"] ?? []].flat()])];
    if (paths.length === run.allowed_paths.length) fail("invalid_arguments", "Give --allow-path with a new path.", { flag: "--allow-path" });
    checkTask({ brief: run.brief, allowed_paths: paths, acceptance: run.acceptance, ...(run.tests?.visible.length && { tests: { visible: run.tests.visible } }) });
    if (run.tests?.hidden.some((item) => paths.some((file) => !file.endsWith("/") && overlapsScope(item.target, file)))) {
      fail("hidden_test_exposed", "--allow-path names a hidden test, and the executor would read that path in the scope.", { flag: "--allow-path" });
    }
    const added = paths.filter((file) => !run.allowed_paths.includes(file));
    const proposal = { run: run.id, task_key: run.task_key, previous: run.allowed_paths,
      allowed_paths: paths, diff_hash: computeDiffHash(run).diff_hash };
    // Only what the user approves: the run, the new scope and the diff they saw.
    const approval = hash({ run: run.id, allowed_paths: paths, diff_hash: proposal.diff_hash });
    if (!opts.approved) return { code: 0, body: { proposal, approval,
      next_action: next(`amend --run ${run.id} ${added.map((file) => `--allow-path ${quote(file)}`).join(" ")} --approved ${approval}`, "Only after the user approves the scope extension in the chat.") } };
    if (opts.approved !== approval) return stopRun("approval_mismatch", next(`amend --run ${run.id} ${added.map((file) => `--allow-path ${quote(file)}`).join(" ")}`, "Shows the current proposal and its hash."), run);
    const amendment = { ...proposal, approval, at: new Date().toISOString() };
    const saved = writeRun(repo, { ...run, allowed_paths: paths, amendments: [...(run.amendments || []), amendment],
      verification: null, verdict: null, reviews: [],
      archived_reviews: [...(run.archived_reviews || []), ...(run.reviews || [])] });
    return { code: 0, body: { amendment, budget: budget(repo, saved), next_action: step.verify(saved.id, "The scope changed: the previous verification and review no longer count.") } };
  });
}

// Checkout directories and files the contract hands to the executor: a hidden test must not be there.
function exposedPaths(repo, task, context) {
  const linked = [...(task.setup?.link || []), ...(task.setup?.symlink || [])].map((rel) => path.join(repo, String(rel)));
  return [...context.map((file) => file.real), ...linked.filter((file) => fs.existsSync(file)).map((file) => fs.realpathSync(file))];
}

function savePlan(repo, contract) {
  const id = hash(contract);
  const file = path.join(repoKey(repo).dir, "plans", id + ".json");
  ensureDir(path.dirname(file));
  fs.writeFileSync(file, JSON.stringify(contract), { mode: 0o600 });
  return id;
}

// Only for Claude through the CLI does Regente deny the executor access to the state.
function hiddenReadable(executors) {
  return [...new Set(executors)].filter((executor) => executor !== "claude" || insideClaudeCode()).map((executor) => ({ code: "hidden_tests_readable", executor,
    message: `${executor === "claude" ? "The Claude Code subagent" : `The ${executor} CLI`} does not block reads of the Regente state, where the hidden tests are. The executor is not given the path, but may find them if it searches the disk. Delete the source files after plan.` }));
}

export function plan(opts) {
  const repo = repoTop(opts.repo || process.cwd());
  let previous;
  const { candidates, ...task } = loadTask(opts.task, (given) => {
    if (given.follows === undefined) return given;
    const found = inherit(repo, given, (run) => readPlan({ repo, approved: run.plan_id }).task);
    previous = found.previous;
    return found.task;
  });
  const quota = budget(repo, { ...task, follows: previous });
  if (quota.remaining < (candidates?.length || 1)) {
    return { code: 3, body: { error: "cap_reached", ...quota, ...(candidates && { message: `Each candidate uses one attempt of the task_key: there are ${candidates.length}, and ${quota.remaining} left.` }) } };
  }
  if (candidates && !validId(`${task.id}-a`)) fail("invalid_contract", "With candidates, the id can have at most 39 characters: each run gets a suffix.", { field: "id" });
  const effective = loadConfig(repo);
  const { config } = effective;
  const requested = candidates ? candidates.map((item) => ({ ...parseSpec(item, "candidates"), effort: task.effort })) : [task];
  const choices = requested.map((item) => chooseSpec("implement", item, config));
  const followed = previous && followBase(repo, task, previous);
  if (followed) {
    task.allowed_paths = followed.allowed_paths;
    task.follows = followed.follows;
    if (followed.tests) task.tests = followed.tests;
    else delete task.tests;
  }
  const dirtyPaths = followed ? { in_scope: [], outside: followed.outside } : dirtySplit(repo, task.allowed_paths);
  const dirty = dirtyPaths.in_scope.length > 0;
  if (dirty && task.allow_dirty_base !== true) {
    fail("dirty_checkout", `Dirty checkout inside the task scope (${dirtyPaths.in_scope.slice(0, 5).join(", ")}). The worktree starts from HEAD and would not see these changes. Confirm in the chat whether the task can use only the committed base before setting allow_dirty_base.`, { paths: dirtyPaths.in_scope });
  }
  if (task.setup?.command) assertSetupCommand(task.setup.command);
  const context = contextFiles(repo, task.context_files);
  const base = followed ? followed.base : resolveSha(repo, "HEAD");
  const tests = task.tests && storeTests(repo, base, task, { exposed: exposedPaths(repo, task, context), inherited: previous?.run.tests?.hidden });
  const shared = { ...task, repo, base_sha: base, task_key: task.task_key ?? task.id, dirty, ...(tests && { tests: tests.tests }) };
  // Best-of-n: one contract per candidate, with its own id, and the group contract, which is the approved one.
  const contract = candidates
    ? { ...shared, group: task.id, candidates: choices.map(({ spec }, i) => {
        const id = `${task.id}-${"abc"[i]}`;
        return { id, ...spec, plan_id: savePlan(repo, { ...shared, ...spec, id, group: task.id }) };
      }) }
    : { ...shared, ...choices[0].spec };
  const id = savePlan(repo, contract);
  const stale = staleWorktreesSummary(repo);
  const outside = dirtyPaths.outside.length
    ? { dirty_outside_scope: { paths: dirtyPaths.outside.slice(0, 20), count: dirtyPaths.outside.length, note: "Outside allowed_paths: the worktree does not see these changes. If the executor needs any of them, commit first or mention it in the brief." } }
    : {};
  const contextSummary = context.length ? { context: { files: context.length, bytes: context.reduce((n, f) => n + f.bytes, 0), note: "Read-only copy of the current checkout, made in prepare." } } : {};
  const submodules = submodulePaths(repo);
  const warnings = [...effective.warnings, ...(choices[0].why === "config" ? repoDefaultWarning(effective, "implement") : []), ...choices.flatMap(({ spec }) => effortWarnings(spec)),
    ...(followed?.warnings || []), ...(tests?.warnings || []), ...uncitedHidden(task.acceptance, tests?.tests.hidden),
    ...(submodules.length ? [{ code: "submodules_missing", paths: submodules, message: `The repository has submodules (${submodules.join(", ")}): the worktree comes without them. If the task needs that code, use setup.command with git submodule update --init.` }] : []),
    ...(tests?.tests.hidden.length ? hiddenReadable(choices.map(({ spec }) => spec.executor)) : []),
    ...scopeOverlaps(repo, task.allowed_paths), ...unlistedCriteria(repo, base, task), ...missingFiles(repo, base, task),
    ...(candidates ? [{ code: "candidates_cost", message: `Best-of-n: ${candidates.length} executors do the same task, using ${candidates.length} times the quota of one run. Say so when you ask for approval.` }] : [])];
  const describe = ({ spec, why }) => ({ executor: spec.executor, model: spec.model ?? "CLI default", effective_model: cliModel(spec) ?? "CLI default", effort: spec.effort ?? "CLI default", why, family: spec.family });
  const review_required = reviewRequired(task, task.allowed_paths);
  const choice = candidates ? { candidates: choices.map((item, i) => ({ run: contract.candidates[i].id, ...describe(item) })), review_required } : { ...describe(choices[0]), review_required };
  const why = !followed || followed.shown.approval_needed.length ? "Only after the user approves this plan in the chat."
    : "Run it now: the request of the user covers it, because the scope, the criteria and the model are those they approved. Tell them what is in follows.user_changes.";
  return { code: 0, body: { plan: contract, plan_id: id, ...(followed ? { follows: followed.shown } : {}), choice, ...quota, ...outside, ...contextSummary, ...(warnings.length ? { warnings } : {}), ...(stale ? { stale_worktrees: stale } : {}), next_action: next(`run --approved ${id}`, why) } };
}

// Open runs of the repository (not cleaned, delivered or refused), including those the supervisor is
// still preparing, whose allowed_paths overlap the plan's. Only warns.
function scopeOverlaps(repo, allowed) {
  const runs = runsFor(repo);
  const open = [...runs.filter((run) => !["cleaned", "delivered"].includes(run.status) && run.verdict?.accepted !== false),
    ...jobsFor(repo).filter((job) => jobActive(job) && !runs.some((run) => run.id === job.id))];
  return open.map((run) => ({ run: run.id, paths: allowed.filter((item) => (run.allowed_paths || []).some((other) => overlapsScope(item, other))) }))
    .filter((item) => item.paths.length)
    .map((item) => ({ code: "scope_overlap", ...item, message: `Run ${item.run}, still open, also touches ${item.paths.join(", ")}.` }));
}

// A criterion that cites a base file covered only by its directory: if the executor changes it, verify
// fails with acceptance_tampered. Better to know before spending the run.
function unlistedCriteria(repo, base, task) {
  const paths = protectedCriteria(repo, base, task);
  return paths.length ? [{ code: "acceptance_file_not_listed", paths,
    message: `The acceptance criteria cite ${paths.join(", ")}, which allowed_paths covers only by directory: if the executor changes or removes one of them, verify fails. If it should change the file, list the exact path.` }] : [];
}

// A criterion that cites a file that does not exist yet and that the executor may create.
function missingFiles(repo, base, task) {
  const paths = missingCriteria(repo, base, task);
  return paths.length ? [{ code: "acceptance_file_missing", paths,
    message: `The acceptance criteria cite ${paths.join(", ")}, which does not exist in the base. If the executor creates it, ${weakProof(task.risk)}` }] : [];
}

export function readPlan(opts) {
  if (opts.task || typeof opts.approved !== "string" || !/^[a-f0-9]{64}$/.test(opts.approved)) {
    fail("invalid_arguments", "Use plan --task - and, after approval in the chat, run --approved <plan_id>.", { flag: "--approved" });
  }
  const repo = repoTop(opts.repo || process.cwd());
  const file = path.join(repoKey(repo).dir, "plans", opts.approved + ".json");
  if (!fs.existsSync(file)) fail("plan_not_found", "Unknown plan in this repository.");
  const task = JSON.parse(fs.readFileSync(file, "utf8"));
  if (hash(task) !== opts.approved || task.repo !== repo) fail("plan_changed", "The plan changed. Create a new plan.");
  return { repo, task };
}
