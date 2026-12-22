import fs from "node:fs";
import path from "node:path";
import { activity } from "./activity.mjs";
import { staleWorktreesSummary } from "./cleanup.mjs";
import { repoTop } from "./git.mjs";
import { groupStatus, waitGroup } from "./group.mjs";
import { poll, settle } from "./jobs.mjs";
import { interruptedRun, nextAction, runningState, runWarnings, saveRunSnapshot, stopRun } from "./lifecycle.mjs";
import { activeLimits } from "./limits.mjs";
import { next, step } from "./output.mjs";
import { pidAlive, readRun, runPath, runsFor, stateRoot } from "./state.mjs";
import { jobActive, jobsFor, readJob } from "./supervisor.mjs";
import { computeDiffHash, porcelainZ, worktreeGit } from "./workspace.mjs";

// State of runs and waiting for them.

// Waits for the supervisor to finish and returns its result, with the same exit code.
export async function waitRun(opts) {
  const repo = repoTop(opts.repo || process.cwd());
  if (opts.group !== undefined) return waitGroup(repo, opts);
  return poll(opts, () => {
    settle(repo, opts.run);
    const job = readJob(repo, opts.run);
    if (!job) {
      const run = readRun(repo, opts.run);
      return stopRun("run_not_supervised", nextAction(run), run);
    }
    return job.state === "finished" ? job.result : null;
  }, () => ({ run: opts.run, status: "running", activity: status({ repo, run: opts.run }).body.activity,
    next_action: [step.wait(opts.run, "Keeps waiting."), next(`cancel --run ${opts.run}`, "Stops the run and keeps the diff.")] }));
}

// Last non-empty line of a log, read from the end of the file.
function lastLine(file) {
  const size = fs.statSync(file, { throwIfNoEntry: false })?.size;
  if (!size) return null;
  const length = Math.min(size, 16 * 1024);
  const buffer = Buffer.alloc(length);
  const fd = fs.openSync(file, "r");
  try {
    fs.readSync(fd, buffer, 0, length, size - length);
  } finally {
    fs.closeSync(fd);
  }
  return buffer.toString("utf8").split("\n").map((line) => line.trim()).filter(Boolean).at(-1)?.slice(-500) ?? null;
}

function runActivity(run) {
  const logs = [run.log_stdout, run.log_stderr].map((file) => {
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    return { file, bytes: stat?.size ?? 0, last_output_at: stat?.size ? stat.mtime.toISOString() : null };
  });
  const alive = pidAlive(run.pid, run.pid_stamp);
  return {
    pid_alive: alive,
    process: alive === null ? "unknown" : alive ? "alive" : "exited",
    elapsed_sec: Math.max(0, Math.floor((Date.now() - Date.parse(run.started_at)) / 1000)),
    last_output_at: logs.map(log => log.last_output_at).filter(Boolean).sort().at(-1) || null,
    last_line: lastLine(run.log_stdout) ?? lastLine(run.log_stderr),
    logs,
  };
}

// Execution without a run: the supervisor is still preparing the worktree, or stopped before it had one.
function preparingStatus(job) {
  if (job.state === "finished") return { ...job.result, body: { ...job.result.body, run: job.result.body.run || { id: job.id, status: "failed" } } };
  return { code: 0, body: { run: { id: job.id, status: "running", phase: job.phase },
    activity: { process: pidAlive(job.pid, job.stamp) ? "alive" : "unknown", elapsed_sec: Math.floor((Date.now() - Date.parse(job.started_at)) / 1000) },
    next_action: step.wait(job.id) } };
}

export function status(opts) {
  if (opts.job) return activity(stateRoot(), opts.job, pidAlive);
  const repo = path.resolve(opts.repo || process.cwd());
  if (opts.group !== undefined) return groupStatus(repoTop(repo), opts.group);
  if (opts.run) {
    const job = readJob(repo, opts.run);
    if (job && !fs.existsSync(runPath(repo, opts.run))) return preparingStatus(job);
    let run = readRun(repo, opts.run);
    const execution = runningState(run);
    if (execution === "interrupted") run = saveRunSnapshot(repo, run, interruptedRun(run)) || readRun(repo, opts.run);
    if (execution === "active") run = { ...run, status: "running", ...(job?.state === "running" ? { phase: job.phase } : {}) };
    const activity = run.started_at ? runActivity(run) : undefined;
    if (activity && execution === "active") {
      try {
        const changes = worktreeGit(run, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
        const files = [...porcelainZ(changes).keys()];
        const times = files.map(file => fs.lstatSync(path.join(run.worktree, file), { throwIfNoEntry: false })?.mtimeMs).filter(Number.isFinite);
        activity.changed_files = files.length;
        activity.last_file_change_at = times.length ? new Date(times.reduce((a, b) => Math.max(a, b))).toISOString() : null;
        if (opts.diff) {
          const { blobs, ...diff } = computeDiffHash(run);
          Object.assign(activity, diff);
        }
      } catch (error) {
        activity.diff_error = error.message;
      }
    }
    return { code: 0, body: { run, activity, limits: activeLimits(), ...runWarnings(run), next_action: nextAction(run) } };
  }
  const active = jobsFor(repo).filter(jobActive);
  const runs = runsFor(repo).map((run) => {
    const job = active.find((item) => item.id === run.id);
    return job ? { ...run, status: "running", phase: job.phase } : run;
  });
  const preparing = active.filter((job) => !runs.some((run) => run.id === job.id)).map((job) => ({ id: job.id, status: "running", phase: job.phase }));
  const stale = staleWorktreesSummary(repoTop(repo));
  return { code: 0, body: { runs: [...runs, ...preparing], limits: activeLimits(), ...(stale ? { stale_worktrees: stale } : {}) } };
}
