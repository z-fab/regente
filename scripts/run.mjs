import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runCriteria } from "./acceptance.mjs";
import {
  agyOutcome, canaryNext, claudeOutcome, commandFor, effectiveModel, errorEvents, insideClaudeCode, sessionIdFrom, sessionLost,
  sessionToResume
} from "./executors.mjs";
import { gitOk, repoTop, runGit } from "./git.mjs";
import { waitGroup } from "./group.mjs";
import { dirtySplit, guardFailed, guardStatus, mainChangesNote, snapshot, snapshotDiff } from "./guard.mjs";
import { assertFlag } from "./input.mjs";
import { finishJob, settle } from "./jobs.mjs";
import { suggestKondo } from "./kondo.mjs";
import { agentConfigChanges, agentConfigOnDisk, blockedRun, budget, handoffNext, interruptedRun, nextAction, retryNext, retrySteps, runningState, stopRun, unusableRun } from "./lifecycle.mjs";
import { blockingPool, detectAuth, detectLimit, markLimited, modelFailure } from "./limits.mjs";
import { complete, errorResult, fail, next, step } from "./output.mjs";
import { readPlan } from "./plan.mjs";
import { active, phase, runBounded, supervising } from "./process.mjs";
import { sameBase } from "./follow.mjs";
import { feedbackOf, promptFor, TAKE_FEEDBACK } from "./prompt.mjs";
import {
  acquireLock, dispatcherStamp, ensureDir, hash, pidAlive, processStamp, readRun, readText, repoKey, runPath, runsFor,
  runWorktreesDir, updateRun, withLock, writeRun
} from "./state.mjs";
import { waitRun } from "./status.mjs";
import { dropJob, jobActive, readJob, spawnSupervisor, withJobLock } from "./supervisor.mjs";
import { verify } from "./verify.mjs";
import {
  assertLinkFile, assertSetupCommand, assertSymlinkSource, computeDiffHash, contextFiles, copyContext, layeredLink,
  linkDestination, linkPrint, makeLayeredLink, removeCreatedWorktree, resolveSha, runSetup, submoduleWarnings
} from "./workspace.mjs";

// Run: worktree prepare, executor, verification and supervisor.

const SCHEMA_VERSION = 2;

const SELF = path.join(path.dirname(fileURLToPath(import.meta.url)), "dispatch.mjs");

// What blocks prepare, without writing anything: run checks it before starting the supervisor, which
// checks again under the lock.
function checkPrepare(top, task) {
  if (fs.existsSync(runPath(top, task.id))) fail("id_in_use", `This id already has a run. Use status --run ${task.id} or run --run ${task.id}.`, { next_action: step.status(task.id) });
  const quota = budget(top, task);
  if (!quota.remaining) fail("cap_reached", undefined, { exit: 3, ...quota });
  const dirty = !task.follows && dirtySplit(top, task.allowed_paths).in_scope.length > 0;
  if (dirty && (!task.dirty || task.allow_dirty_base !== true)) {
    fail("dirty_checkout", "Dirty checkout. The worktree would not receive these changes. Confirm allow_dirty_base or clean the checkout.");
  }
  const base = resolveSha(top, task.base_sha);
  if (task.follows && !sameBase(top, task)) fail("base_changed", "The main checkout changed since the plan. Create the plan again, so the adjustment starts from what is there now.");
  if (!task.follows && base !== resolveSha(top, "HEAD")) fail("base_changed", "The base changed. Create the plan again for HEAD.");
  for (const previous of runsFor(top).filter(r => r.task_key === task.task_key && r.status !== "cleaned" && !(task.follows && (task.follows.chain.includes(r.id) || r.verdict?.accepted === false)) && r.executor !== task.executor && !(task.group && r.group === task.group))) {
    if (runningState(previous) || computeDiffHash(previous).paths.length) {
      const done = previous.status === "delivered" || previous.verdict?.accepted === false;
      fail("previous_work_pending", `This task has earlier work in ${previous.id}. Finish or clean it up before switching executors.`, { run: previous.id,
        next_action: runningState(previous) === "active" ? step.wait(previous.id) : done ? step.cleanup(previous.id) : [...retrySteps(previous).filter((item) => item.command === step.retry(previous.id).command), step.verify(previous.id, "Uses the diff left in the worktree."), step.discard(previous.id)] });
    }
  }
  const worktree = path.join(runWorktreesDir(top), task.id);
  if (fs.existsSync(worktree) || gitOk(top, ["show-ref", "--verify", "--quiet", `refs/heads/regente/${task.id}`])) {
    fail("id_in_use", `A run or branch already exists for ${task.id}.`);
  }
  const links = (task.setup?.link || []).map((rel) => ({ rel, source: assertLinkFile(top, rel) }));
  const symlinks = (task.setup?.symlink || []).map((rel) => ({ rel, source: assertSymlinkSource(top, rel) }));
  if (task.setup?.command) assertSetupCommand(task.setup.command);
  return { base, dirty, worktree, links, symlinks, context: contextFiles(top, task.context_files) };
}

// The acceptance criteria on the base, before the executor: one that already passes proves nothing about the task.
function baselineOf(run, worktree, gitDir) {
  phase("baseline");
  const { checks } = runCriteria(run, worktree, { gitDir, all: true });
  const passing = checks.filter((check) => check.exit_code === 0).map((check) => check.argv);
  const warnings = passing.length ? [{ code: "acceptance_passes_on_base", criteria: passing,
    message: `Already passes in the base, before any change: ${passing.map((argv) => JSON.stringify(argv)).join(", ")}. Such a criterion does not prove the task was done.` }] : [];
  return { baseline: { passed: passing.length === checks.length, checks, at: new Date().toISOString() }, warnings };
}

function prepare(opts) {
  const { repo, task } = readPlan(opts);
  const { model, effort } = task;
  // Only this ID stays reserved during setup. Other worktrees may already start.
  return withLock(repo, () => withLock(repo, release => {
    const top = repoTop(repo);
    const { base, dirty, worktree, links, symlinks, context } = checkPrepare(top, task);
    const { dir } = repoKey(top);
    const mainSnapshot = snapshot(top);
    const contextDir = copyContext(top, task, context);
    let created = false;
    let gitDir = null;
    let warnings = [];
    let baseline;
    let agentFiles;
    try {
      ensureDir(path.dirname(worktree));
      phase("prepare", { worktree });
      runGit(top, ["worktree", "add", "-b", `regente/${task.id}`, worktree, base]);
      created = true;
      // Read before any setup or executor, while the worktree is still trusted.
      gitDir = runGit(worktree, ["rev-parse", "--absolute-git-dir"]).trim();
      release();
      for (const link of links) fs.copyFileSync(link.source, linkDestination(worktree, link.rel), fs.constants.COPYFILE_EXCL);
      for (const link of symlinks) {
        const dest = path.join(worktree, link.rel);
        if (fs.lstatSync(dest, { throwIfNoEntry: false })) fail("invalid_contract", `setup.symlink: ${link.rel} already exists in the worktree.`, { field: "setup.symlink" });
        ensureDir(path.dirname(dest));
        if (layeredLink(link.rel)) makeLayeredLink(link.source, dest);
        else fs.symlinkSync(link.source, dest);
      }
      if (task.setup?.command) {
        const failure = runSetup(task.setup, worktree);
        if (failure) fail("setup_failed", `Setup failed: ${failure}`);
      }
      if (!snapshotDiff(mainSnapshot, snapshot(top)).clean) {
        fail("prepare_changed_main", "Prepare changed the main checkout.");
      }
      const measured = baselineOf({ ...task, repo: top }, worktree, gitDir);
      baseline = measured.baseline;
      agentFiles = agentConfigOnDisk(worktree);
      warnings = [...submoduleWarnings(worktree), ...measured.warnings];
    } catch (error) {
      if (created) removeCreatedWorktree(top, worktree, `regente/${task.id}`);
      throw error;
    }
    const run = writeRun(top, {
      schema_version: SCHEMA_VERSION,
      id: task.id,
      task_key: task.task_key || task.id,
      ...(task.group ? { group: task.group } : {}),
      ...(task.follows ? { follows: task.follows } : {}),
      repo: top,
      status: "prepared",
      executor: task.executor,
      model,
      effort,
      base_sha: base,
      branch: `regente/${task.id}`,
      worktree,
      git_dir: gitDir,
      brief: task.brief,
      plan_id: opts.approved,
      risk: task.risk || "normal",
      allowed_paths: task.allowed_paths,
      family: task.family,
      presumed_family: task.presumed || undefined,
      max_attempts: task.max_attempts,
      acceptance: task.acceptance || [],
      ...(task.tests ? { tests: task.tests } : {}),
      baseline,
      agent_files: agentFiles,
      timeout_sec: task.timeout_sec || 3600,
      writes_used: 0,
      exit_code: null,
      termination: null,
      session_id: null,
      log_stdout: path.join(dir, "logs", `${task.id}.stdout`),
      log_stderr: path.join(dir, "logs", `${task.id}.stderr`),
      diff_hash: null,
      files_changed: [],
      verdict: null,
      main_snapshot: mainSnapshot,
      ...(contextDir ? { context_dir: contextDir, context_files: task.context_files } : {}),
      ...(links.length ? { setup_links: links.map((link) => link.rel) } : {}),
      symlinks: symlinks.map((link) => ({ rel: link.rel, target: link.source, print: linkPrint(link.source), ...(layeredLink(link.rel) ? { layered: true } : {}) })),
      dirty_base_warning: Boolean(dirty && task.allow_dirty_base),
      ...(warnings.length ? { warnings } : {}),
      created_at: new Date().toISOString(),
    });
    return { run, warning: run.dirty_base_warning ? "The worktree does not contain the uncommitted local changes." : null };
  }), "id-" + hash(task.id));
}

// A Claude run inside Claude Code: Claude does not run as a Regente process. The attempt is counted, the
// subagent prompt is stored in a file and the run stays in `handoff` until verify.
function handoffPrompt(run, file) {
  return [
    `# Tarefa ${run.id} (Regente)`,
    "",
    `Work only in the worktree ${run.worktree} (paths relative to it). Do not edit the main checkout at ${run.repo}.`,
    `Model: ${run.model || "default"}${run.effort ? ` (effort ${run.effort})` : ""}.`,
    "Do not commit: the coordinator checks and integrates the diff.",
    "",
    promptFor({ ...run, executor: "claude" }).replace("End with a JSON object that follows the requested schema.", "End with a summary of what changed and what you ran."),
    "",
    `(Prompt stored in ${file}.)`,
  ].join("\n");
}

function handoff(opts) {
  const repo = path.resolve(opts.repo || process.cwd());
  return withLock(repo, () => {
    const run = readRun(repo, opts.run);
    const blocked = blockedRun(run);
    if (blocked) return blocked;
    if (!run.plan_id || run.executor !== "claude" || !STARTABLE.has(run.status)) {
      return stopRun("write_not_allowed", step.status(run.id), run);
    }
    const quota = budget(repo, run);
    if (!quota.remaining) return { code: 3, body: { error: "cap_reached", ...quota, next_action: retryNext(run), run } };
    const file = path.join(repoKey(repo).dir, "handoffs", `${run.id}.md`);
    ensureDir(path.dirname(file));
    fs.writeFileSync(file, handoffPrompt(run, file), { mode: 0o600 });
    const started = writeRun(repo, { ...run, native: true, status: "handoff", termination: null, handoff_file: file,
      writes_used: run.writes_used + 1, effective_model: null, collected_hash: null, verification: null, verdict: null, feedback: feedbackOf(run), ...TAKE_FEEDBACK });
    return { code: 0, body: { run: started, attempts_used: quota.attempts_used + 1,
      handoff: { executor: "claude", model: run.model, effort: run.effort, via: "agent_tool", subagent_type: "regente:build", prompt_file: file }, next_action: handoffNext(started) } };
  });
}

const STARTABLE = new Set(["prepared", "handoff", "completed", "verified", "failed", "timeout", "cancelled", "limited", "unavailable", "needs_auth", "interrupted"]);

// Checks whether the run can start and, with the command ready, counts the attempt and marks it as in
// progress. Without a command, it only checks and returns the run snapshot.
function reserve(repo, id, snapshot, command) {
  return withLock(repo, () => {
    let current = readRun(repo, id);
    if (snapshot && hash(current) !== snapshot) return stopRun("run_changed_since_snapshot", step.status(current.id), current);
    const before = hash(current);
    if (!current.plan_id) return stopRun("new_plan_required", step.plan(), current);
    const unusable = unusableRun(current);
    if (unusable) return unusable;
    if (current.status === "running") {
      if (pidAlive(current.dispatcher_pid, current.dispatcher_stamp) !== false || pidAlive(current.pid, current.pid_stamp) !== false) {
        return { code: 2, body: { error: "already_running", pid: current.pid, next_action: step.wait(current.id), run: current } };
      }
      current = { ...current, status: "interrupted", termination: "interrupted", pid: null };
    }
    if (!STARTABLE.has(current.status)) {
      return { code: 2, body: { error: "run_not_startable", next_action: step.status(current.id), run: current } };
    }
    const blocked = blockingPool(current.executor, current.model);
    if (blocked) {
      return { code: 4, body: { error: "pool_limited", pool_key: blocked.key, resets_at: blocked.pool.until, next_action: retryNext(current), run: current } };
    }
    const quota = budget(repo, current);
    if (!quota.remaining) return { code: 3, body: { error: "cap_reached", ...quota, next_action: retryNext(current) } };
    // Cursor (--trust) and agy load agent config from the directory. In a worktree another executor already
    // changed, that config may have come from it.
    if (["cursor", "antigravity", "claude"].includes(current.executor) && current.status !== "prepared") {
      const touched = agentConfigChanges(current);
      if (touched.length) {
        return { code: 7, body: { error: "agent_config_changed", files: touched, run: current } };
      }
    }
    if (!command) return { snapshot: before, current };
    if (command.blocked) {
      return { code: 6, body: { error: command.blocked, canary: command.canary, next_action: canaryNext(current.executor), run: current } };
    }
    if (command.missing) {
      const run = writeRun(repo, { ...current, status: "unavailable", termination: "unavailable", pid: null });
      return { code: 6, body: { error: "executor_unavailable", missing: command.missing, next_action: next("doctor", "Shows what is installed."), run } };
    }
    const startedAt = Date.now();
    const run = writeRun(repo, {
      ...current,
      execution_id: crypto.randomUUID(),
      dispatcher_pid: process.pid, dispatcher_stamp: dispatcherStamp,
      started_at: new Date(startedAt).toISOString(),
      deadline_at: new Date(startedAt + current.timeout_sec * 1000).toISOString(),
      status: "running",
      termination: null,
      pid: null,
      writes_used: current.writes_used + 1,
      native: false, effective_model: null, collected_hash: null, verification: null, verdict: null,
      feedback: feedbackOf(current), ...TAKE_FEEDBACK, resumed_session: command.session,
    });
    return { code: 0, run, command };
  });
}

async function start(opts) {
  const repo = path.resolve(opts.repo || process.cwd());
  const first = readRun(repo, opts.run);
  if (first.executor === "claude" && insideClaudeCode() && first.plan_id) return handoff(opts);
  phase("execute");
  // The real isolation test may take minutes. Run it outside the lock and check the state and the
  // attempt limit again before counting an attempt.
  const preflight = reserve(repo, opts.run);
  if (!preflight.snapshot) return preflight;
  const session = sessionToResume(preflight.current);
  const reserved = reserve(repo, opts.run, preflight.snapshot, { ...commandFor(preflight.current), session });
  if (reserved.code !== 0) return reserved;
  active.repo = repo;
  active.run = reserved.run;
  ensureDir(path.dirname(reserved.run.log_stdout));
  const launchExecutor = (command) => runBounded(command.bin, command.args, {
    cwd: reserved.run.worktree,
    input: command.input,
    timeoutSec: Math.max(1, (Date.parse(reserved.run.deadline_at) - Date.now()) / 1000),
    stdoutFile: reserved.run.log_stdout,
    stderrFile: reserved.run.log_stderr,
    onPid: (pid) => {
      active.run = updateRun(repo, reserved.run.id, (current) => ({ ...current, pid, pid_stamp: processStamp(pid) }));
    },
  });
  let result = await launchExecutor(reserved.command);
  if (session && !result.timedOut && executorFailed(reserved.run, result)) {
    const stdout = readText(reserved.run.log_stdout);
    if (sessionLost(`${readText(reserved.run.log_stderr)}\n${errorEvents(stdout)}`)) {
      updateRun(repo, reserved.run.id, (current) => ({ ...current, session_id: null, resumed_session: null }));
      result = await launchExecutor(commandFor(preflight.current, null));
    }
  }
  const finishedRun = finishExecution(repo, readRun(repo, reserved.run.id), result);
  active.run = null;
  active.repo = null;
  return finishedRun;
}

// agy may exit with 0 and still end with status ERROR; Claude, with is_error.
function executorFailed(run, result) {
  if (result.code !== 0) return true;
  if (run.executor === "antigravity") return agyOutcome(readText(run.log_stdout))?.status !== "SUCCESS";
  return run.executor === "claude" && claudeOutcome(readText(run.log_stdout))?.is_error !== false;
}

function finishExecution(repo, run, result) {
  const stdout = readText(run.log_stdout);
  const stderr = readText(run.log_stderr);
  if (!result.timedOut && result.code === 0 && executorFailed(run, result)) result = { ...result, code: 1 };
  const failure = `${stderr}\n${errorEvents(stdout)}`;
  const modelError = result.code !== 0 && !result.timedOut && modelFailure(failure);
  const limit = result.code !== 0 && !result.timedOut && !modelError ? detectLimit(failure) : null;
  const auth = result.code !== 0 && !result.timedOut ? detectAuth(failure) : false;
  let status = "completed";
  let termination = "completed";
  let code = 0;
  if (result.timedOut) {
    status = "timeout";
    termination = "timeout";
    code = 124;
  } else if (limit) {
    status = "limited";
    termination = "limited";
    code = 4;
    markLimited(run.executor, run.model, limit, failure);
  } else if (modelError) {
    status = "unavailable";
    termination = modelError;
    code = 6;
  } else if (auth) {
    status = "needs_auth";
    termination = "needs_auth";
    code = 6;
  } else if (result.code !== 0) {
    status = "failed";
    termination = "failed";
    code = result.code || 1;
  }
  // Claude Code in -p denies what would need approval and goes on; its report may claim it was done.
  const denials = run.executor === "claude" ? claudeOutcome(stdout)?.permission_denials || [] : agyOutcome(stdout)?.denied_actions || [];
  let diff = { diff_hash: null, files_changed: [] };
  try {
    diff = computeDiffHash(run);
  } catch (error) {
    diff = { diff_hash: null, files_changed: [], diff_error: error.message };
  }
  const editDenied = denials.some((item) => /^(Edit|Write|MultiEdit|NotebookEdit)$/.test(item.tool_name || ""));
  if (status === "completed" && editDenied && diff.files_changed.length === 0) {
    status = "failed";
    termination = "permission_denied";
    code = 1;
  }
  const guard = guardStatus(run);
  const guardOk = guard.ok;
  if (!guardOk) {
    run = { ...run, exec_status: status, exec_termination: termination, guard_failed_at: new Date().toISOString() };
    status = "guard_failed";
    termination = "guard_failed";
    code = 5;
  }
  const saved = writeRun(repo, {
    ...run,
    status,
    termination,
    exec_status: guardOk ? undefined : run.exec_status,
    pid: null,
    exit_code: result.code,
    permission_denials: denials.length ? denials.map((item) => ({ tool: item.tool_name || item.display_name || item.action, input: item.tool_input?.file_path || item.tool_input?.command || null })) : undefined,
    session_id: sessionIdFrom(stdout) || run.session_id,
    effective_model: effectiveModel(run.executor, stdout),
    diff_hash: diff.diff_hash,
    files_changed: diff.files_changed,
    verdict: null,
    stderr_tail: stderr.slice(-4000),
    stderr_tail_truncated: stderr.length > 4000,
  });
  return {
    code,
    body: {
      run: saved,
      accepted: false,
      guard_ok: guardOk,
      ...mainChangesNote(guard),
      ...(guardOk ? (code ? { next_action: nextAction(saved) } : {}) : guardFailed(saved, guard).body),
      log_stdout: saved.log_stdout,
      log_stderr: saved.log_stderr,
    },
  };
}

// The work of a run, in the supervisor (or, in the Claude handoff inside Claude Code, in the command
// itself): prepares the worktree if it is the first time, executes and verifies.
async function execute(opts) {
  const check = (params) => {
    phase("verify");
    return verify(params);
  };
  if (opts.run !== undefined) {
    const params = { repo: opts.repo, run: opts.run };
    const result = await start(params);
    return result.code || result.body.run?.status === "handoff" ? result : check(params);
  }
  // The same task_key shares the attempt limit until the reservation. Release it before waiting for the
  // executor. Best-of-n candidates prepare in parallel: plan already checked the limit for all of them.
  const { repo, task } = readPlan(opts);
  const release = acquireLock(repo, "task-" + hash(task.group ? task.id : task.task_key));
  try {
    const { run } = prepare(opts);
    const params = { repo, run: run.id };
    const withWarnings = (result) => (run.warnings?.length ? { ...result, body: { ...result.body, warnings: [...run.warnings, ...(result.body.warnings || [])] } } : result);
    if (run.executor === "claude" && insideClaudeCode()) return withWarnings(handoff(params));
    const execution = start(params);
    release();
    const result = await execution;
    if (result.code) return withWarnings(result);
    return withWarnings(check(params));
  } finally {
    release();
  }
}

// run: checks what can be checked at once, starts the supervisor and returns the id. --wait waits for the end.
export async function launch(opts) {
  assertFlag(opts, "wait");
  const again = opts.run !== undefined;
  if (again && opts.approved !== undefined) fail("invalid_arguments", "Use run --approved <plan_id> or run --run <id>, not both.", { flag: "--approved" });
  const repo = repoTop(opts.repo || process.cwd());
  const task = again ? readRun(repo, opts.run) : readPlan(opts).task;
  if (task.candidates) return launchGroup(repo, task, opts);
  const { id } = task;
  const busy = (job) => ({ code: 2, body: { error: "already_running", pid: job.pid, run: again ? task : { id, status: "running" }, next_action: step.wait(id) } });
  settle(repo, id);
  const current = readJob(repo, id);
  if (jobActive(current)) return busy(current);
  if (!again) checkPrepare(repo, task);
  if (task.executor === "claude" && insideClaudeCode() && (!again || task.plan_id)) {
    const result = await execute(again ? { repo, run: id } : { repo, approved: opts.approved });
    if (!result.code) dropJob(repo, id);
    await suggestKondo(result.body.run, result, runsFor);
    return result;
  }
  if (again) {
    const unusable = unusableRun(task);
    if (unusable) return unusable;
    const preflight = reserve(repo, id);
    if (!preflight.snapshot) return preflight;
  }
  const started = withJobLock(repo, id, () => {
    const other = readJob(repo, id);
    if (jobActive(other)) return busy(other);
    spawnSupervisor(repo, SELF, { id, repo, ...(task.group ? { group: task.group } : {}), allowed_paths: task.allowed_paths, ...(again ? {} : { approved: opts.approved }) });
    return null;
  });
  if (started) return started;
  if (opts.wait === true) return waitRun({ repo, run: id });
  const result = { code: 0, body: { run: id, status: "running", next_action: step.wait(id) } };
  await suggestKondo(task, result, runsFor);
  return result;
}

// Internal command, in the detached process that run starts. The result stays in the record for wait.
export async function supervise(opts) {
  const { repo, run: id } = opts;
  // run writes the record under the lock: whoever gets it later already finds the record.
  const job = withJobLock(repo, id, () => readJob(repo, id));
  if (!job || job.token !== opts.token || job.pid !== process.pid || job.state !== "running") fail("unknown_command", "supervise is internal: use run.");
  Object.assign(supervising, { repo, job });
  let result;
  try {
    result = await execute(job.approved ? { repo, approved: job.approved } : { repo, run: id });
    await suggestKondo(result.body.run, result, runsFor);
  } catch (error) {
    result = errorResult(error);
    if (fs.existsSync(runPath(repo, id))) updateRun(repo, id, (current) => (current.status === "running" ? interruptedRun(current) : null));
  }
  finishJob(repo, supervising.job, result);
}

// Best-of-n: checks the candidates before starting the first one and starts one supervisor for each.
async function launchGroup(repo, plan, opts) {
  const group = plan.group;
  for (const item of plan.candidates) {
    settle(repo, item.id);
    if (jobActive(readJob(repo, item.id))) return { code: 2, body: { error: "already_running", group, next_action: step.waitGroup(group) } };
    checkPrepare(repo, readPlan({ repo, approved: item.plan_id }).task);
  }
  // The Claude handoff prepares the worktree in this process: the others go first.
  const native = (item) => Number(item.executor === "claude" && insideClaudeCode());
  const runs = [];
  for (const item of [...plan.candidates].sort((a, b) => native(a) - native(b))) {
    const { code, body } = complete(await launch({ repo, approved: item.plan_id }).catch(errorResult));
    runs.push({ run: item.id, executor: item.executor, model: item.model, status: body.run?.status ?? body.status ?? "failed",
      ...(code ? { error: body.error, message: body.message } : {}), ...(body.run?.status === "handoff" ? { next_action: body.next_action } : {}) });
  }
  if (opts.wait === true) return waitGroup(repo, { group });
  const failed = runs.every((item) => item.error);
  const result = { code: failed ? 2 : 0, body: { group, status: failed ? "failed" : "running", runs, ...(failed ? { error: "group_not_started" } : { next_action: step.waitGroup(group) }) } };
  await suggestKondo(plan, result, runsFor);
  return result;
}
