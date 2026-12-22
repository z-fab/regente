import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fail } from "./output.mjs";
import { dispatcherStamp, ensureDir, oldStamp, pidAlive, processStamp, repoKey, sleepMs, validId, withLock } from "./state.mjs";

// Record of each run's supervisor process (supervisors/<id>.json in the state): who it is, its phase and
// the final result, which wait returns. It exists before the run, while the worktree is prepared.
function jobPath(repo, id) {
  if (!validId(id)) fail("invalid_arguments", "--run requires a valid id.", { flag: "--run" });
  return path.join(repoKey(repo).dir, "supervisors", `${id}.json`);
}

export function readJob(repo, id) {
  try {
    return JSON.parse(fs.readFileSync(jobPath(repo, id), "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

export function writeJob(repo, job) {
  const file = jobPath(repo, job.id);
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(job, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
  return job;
}

export function dropJob(repo, id) {
  fs.rmSync(jobPath(repo, id), { force: true });
}

export function jobsFor(repo) {
  const dir = path.join(repoKey(repo).dir, "supervisors");
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((name) => name.endsWith(".json")).map((name) => readJob(repo, name.slice(0, -5))).filter(Boolean);
}

export function withJobLock(repo, id, fn) {
  return withLock(repo, fn, `supervisor-${id}.lock`);
}

// Supervisor of another process still alive (or unreachable: when in doubt, alive).
export function jobActive(job) {
  if (job?.state !== "running" || (job.pid === process.pid && job.stamp === dispatcherStamp)) return false;
  return pidAlive(job.pid, job.stamp) !== false;
}

export function jobDead(job) {
  return job?.state === "running" && pidAlive(job.pid, job.stamp) === false;
}

// Starts the supervisor in its own process group, with output to a file, and releases it: ending the
// command that started it does not end it. Call with the job lock held; the supervisor waits for it at birth.
export function spawnSupervisor(repo, script, fields) {
  const token = crypto.randomUUID();
  const log = path.join(repoKey(repo).dir, "logs", `${fields.id}.supervisor.log`);
  ensureDir(path.dirname(log));
  const fd = fs.openSync(log, "w", 0o600);
  try {
    const child = spawn(process.execPath, [script, "supervise", "--repo", repo, "--run", fields.id, "--token", token],
      { cwd: repo, detached: true, stdio: ["ignore", fd, fd] });
    child.on("error", () => {});
    if (!child.pid) fail("supervisor_failed", "Could not start the supervisor.");
    child.unref();
    return writeJob(repo, { ...fields, token, pid: child.pid, stamp: processStamp(child.pid), state: "running", phase: "start",
      started_at: new Date().toISOString(), log });
  } finally {
    fs.closeSync(fd);
  }
}

function signalGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
  } catch {
    // The group is already gone.
  }
}

// Groups of the direct children: the executor runs in its own group and may not be in the run yet.
function childGroups(pid) {
  const result = spawnSync("/bin/ps", ["-axo", "ppid=,pgid="], { encoding: "utf8", timeout: 5000, env: { LC_ALL: "C" } });
  return String(result.stdout || "").split("\n").map((line) => line.trim().split(/\s+/).map(Number))
    .filter(([ppid, pgid]) => ppid === pid && pgid > 1 && pgid !== pid).map(([, pgid]) => pgid);
}

// Stops the supervisor group and the executor group. The supervisor is frozen before its children are
// read, so it cannot create another meanwhile. A live PID gets a signal only if its stamp confirms that it is
// the same process: one reused by another process, or that cannot be confirmed, is left alone.
export function killSupervised(job, run) {
  const groups = new Set();
  const confirmed = (pid, stamp) => Boolean(stamp) && (processStamp(pid) === stamp || oldStamp(pid, stamp));
  if (confirmed(job.pid, job.stamp) && pidAlive(job.pid) === true) {
    signalGroup(job.pid, "SIGSTOP");
    for (const group of childGroups(job.pid)) groups.add(group);
    groups.add(job.pid);
  } else if (pidAlive(job.pid) === false) {
    // The leader died, but the group (setup, acceptance criteria) may be left over.
    groups.add(job.pid);
  }
  if (run?.dispatcher_pid === job.pid && run.pid && confirmed(run.pid, run.pid_stamp)) groups.add(run.pid);
  for (const group of groups) signalGroup(group, "SIGKILL");
  if (groups.has(job.pid)) for (let i = 0; i < 100 && pidAlive(job.pid, job.stamp) === true; i += 1) sleepMs(20);
}
