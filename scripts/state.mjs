import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { repoTop } from "./git.mjs";
import { fail, step } from "./output.mjs";

export function stateRoot() {
  const legacy = path.join(os.homedir(), ".claude", "orchestrator-state");
  const home = path.join(os.homedir(), ".local", "share", "regente", "state");
  return path.resolve(process.env.ORCHESTRATOR_STATE_DIR || (fs.existsSync(legacy) && !fs.existsSync(home) ? legacy : home));
}

export const hash = value => crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");

// Safe file name from an id or model (no slash, leading dot or space).
export function safeName(value) {
  return String(value).replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[.-]+/, "").slice(0, 80) || "x";
}

export function repoKey(repo) {
  const top = fs.realpathSync(repoTop(repo));
  const slug = path.basename(top).replace(/[^a-zA-Z0-9._-]+/g, "-") || "repo";
  const hash = crypto.createHash("sha256").update(top).digest("hex").slice(0, 16);
  return { top, dir: path.join(stateRoot(), `${slug}-${hash}`) };
}

// Worktrees outside ~/.claude: Claude Code treats that directory as protected configuration and denies
// edits in it when nobody can approve them (claude -p as executor).
function worktreesRoot() {
  return process.env.ORCHESTRATOR_WORKTREES_DIR
    ? path.resolve(process.env.ORCHESTRATOR_WORKTREES_DIR)
    : path.join(os.homedir(), ".local", "share", "regente", "worktrees");
}

// Directory of a repository's run worktrees (the name carries the path hash, like the state).
export function runWorktreesDir(top) {
  return path.join(worktreesRoot(), path.basename(repoKey(top).dir));
}

// Directory for this user only. An existing one goes through lstat: a link planted there is refused.
function privateDir(dir) {
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid()) fail("verification_unavailable", `${dir} is not a directory of this user. Check what it is and remove it.`, { path: dir, exit: 8 });
  if (stat.mode & 0o077) fs.chmodSync(dir, 0o700);
  return dir;
}

// Root of the disposable copies and the criteria temporary files: next to the state, not in the system
// temporary directory, where executors can write and one could tamper with another's copy.
export function scratchRoot() {
  const state = stateRoot();
  ensureDir(path.dirname(state));
  return privateDir(path.join(fs.realpathSync(path.dirname(state)), `${path.basename(state)}-boxes`));
}

function removeTree(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // A directory without write permission (a module cache, for example).
    spawnSync("chmod", ["-R", "u+w", dir]);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const boxesDir = (repo, id) => path.join(scratchRoot(), `${path.basename(repoKey(repo).dir)}-${id}`);

// Directory of a run's copies and criteria temporary files, created or checked.
export function openBoxes(repo, id) {
  return privateDir(boxesDir(repo, id));
}

export function dropBoxes(repo, id) {
  removeTree(boxesDir(repo, id));
}

// Deletes a copy and, if it was the last one, the run directory.
export function dropBox(box) {
  removeTree(box);
  try { fs.rmdirSync(path.dirname(box)); } catch { /* Another copy in use, or already deleted. */ }
}

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

export function validId(id) {
  return typeof id === "string" && /^[a-z0-9][a-z0-9-]{0,40}$/.test(id);
}

export function readText(file) {
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
}

export function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function runPath(repo, id) {
  if (!validId(id)) fail("invalid_arguments", "--run requires a valid id.", { flag: "--run" });
  return path.join(repoKey(repo).dir, "runs", `${id}.json`);
}

export function readRun(repo, id) {
  const file = runPath(repo, id);
  if (!fs.existsSync(file)) {
    fail("run_not_found", `Run not found: ${id}`, { run: id });
  }
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function persistRun(file, next, previousRev) {
  ensureDir(path.dirname(file));
  const saved = { ...next, rev: previousRev + 1, updated_at: new Date().toISOString() };
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(saved, null, 2));
  fs.renameSync(tmp, file);
  return saved;
}

function currentRun(file) {
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
}

const runLock = (id) => `run-${id}.lock`;

// While a delivery has its intention recorded, only its own process writes the run. Once it is dead, a write
// must close the intention: otherwise what is in the main checkout would lose its only record.
function assertNotDelivering(current, next) {
  const item = current?.delivering;
  if (!item || (item.pid === process.pid && item.stamp === dispatcherStamp)) return;
  const live = pidAlive(item.pid, item.stamp) !== false;
  if (live || next.delivering) fail(live ? "delivery_in_progress" : "delivery_incomplete", undefined, { exit: 8, next_action: step.status(next.id) });
}

// Every run write goes through here: under the run lock and only if nobody wrote since the read (the
// object's `rev` is the file's). Otherwise it refuses instead of losing the other change.
export function writeRun(repo, run) {
  const file = runPath(repo, run.id);
  return withLock(repo, () => {
    const current = currentRun(file);
    const actual = current?.rev ?? 0;
    if ((run.rev ?? 0) !== actual) {
      fail("run_changed_since_snapshot", `Run ${run.id} changed since it was read (version ${run.rev ?? 0}, current ${actual}). Read the state again and retry.`, { exit: 8 });
    }
    assertNotDelivering(current, run);
    return persistRun(file, run, actual);
  }, runLock(run.id));
}

// Reads, applies and writes under the run lock: two concurrent changes are not lost.
export function updateRun(repo, id, change) {
  const file = runPath(repo, id);
  return withLock(repo, () => {
    const current = currentRun(file);
    if (!current) fail("run_not_found", `Run not found: ${id}`, { run: id });
    const next = change(current);
    if (!next) return current;
    assertNotDelivering(current, next);
    return persistRun(file, next, current.rev ?? 0);
  }, runLock(id));
}

// Every code review of the diff the last one read. Together they decide, whichever ended last, and the findings
// of all of them are open. Only a follow-up replaces a review: the one it checked.
export function latestReviews(run) {
  const code = (run.reviews || []).filter((item) => item.kind !== "visual");
  const latest = code.at(-1);
  const replaced = new Set(code.filter((item) => item.valid && item.previous).map((item) => item.previous));
  return code.filter((item) => item === latest || (!replaced.has(item.label) &&
    ["plan_id", "base_sha", "diff_hash"].every((key) => item[key] === latest[key])));
}

export function runsFor(repo) {
  const dir = path.join(repoKey(repo).dir, "runs");
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(name => name.endsWith(".json") && !name.endsWith(".handoff.json"))
    .map(name => JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")))
    .filter(run => run.id && run.repo);
}

// EPERM is inconclusive. A start later than the lock proves the PID was reused.
export function processStart(pid) {
  const result = spawnSync("/bin/ps", ["-p", String(pid), "-o", "lstart="], {
    encoding: "utf8", timeout: 1000, env: { LC_ALL: "C", TZ: "UTC" }
  });
  return result.status === 0 ? Date.parse(result.stdout.trim() + " UTC") : NaN;
}

// Start time of a process in /proc/<pid>/stat, in clock ticks since boot. The name, between parentheses, may
// have spaces and parentheses.
export const startTicks = (stat) => stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];

// Identity of a process: a PID alone may already belong to another. On Linux it comes from /proc, because ps
// may be missing and only has the second; the boot id keeps a PID from before a restart apart.
function processIdentity(pid) {
  if (process.platform !== "linux") return processStart(pid);
  try {
    const ticks = startTicks(fs.readFileSync(`/proc/${pid}/stat`, "utf8"));
    return Number(ticks) > 0 ? `${fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()}:${ticks}` : null;
  } catch {
    return null;
  }
}

export function processStamp(pid) {
  const start = processIdentity(pid);
  return typeof start === "string" || Number.isFinite(start) ? stampOf(start) : null;
}

// Up to 0.11 the stamp on Linux came from ps, whose second may vary by one: a process started by that version
// is still alive after an update.
export function oldStamp(pid, stamp) {
  if (process.platform !== "linux") return false;
  const start = processStart(pid);
  return [-1000, 0, 1000].some((gap) => stampOf(start + gap) === stamp);
}

const stampOf = (start) => crypto.createHash("sha256").update(String(start)).digest("hex").slice(0, 16);

export const dispatcherStamp = processStamp(process.pid);

// In a container without init, the ended process stays as a zombie and still answers signal 0.
function isZombie(pid) {
  if (process.platform !== "linux") return false;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z");
  } catch {
    return false;
  }
}

export function pidAlive(pid, stamp) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (stamp) {
    const live = processStamp(pid);
    if (live && live !== stamp && !oldStamp(pid, stamp)) return false;
  }
  try {
    process.kill(pid, 0);
    return !isZombie(pid);
  } catch (error) {
    return error.code === "ESRCH" ? false : null;
  }
}

export function acquireLock(repo, lockName = "prepare.lock") {
  const dir = lockName === "quota" ? stateRoot() : repoKey(repo).dir;
  const claims = path.join(dir, `${lockName}.claims`);
  ensureDir(claims);
  const name = `${process.pid}-${dispatcherStamp || ""}-${crypto.randomUUID()}`;
  const claim = path.join(claims, name);
  const deadline = Date.now() + 10000;
  for (;;) {
    const legacy = path.join(dir, lockName);
    let owner = Number(readText(legacy));
    if (Number.isSafeInteger(owner) && owner > 0 && processStart(owner) > fs.statSync(legacy, {throwIfNoEntry:false})?.mtimeMs) owner = null;
    fs.mkdirSync(claim);
    let held = true;
    const release = () => {
      if (held) fs.rmdirSync(claim);
      held = false;
    };
    try {
      if (pidAlive(owner) === false) {
        owner = null;
        for (const other of fs.readdirSync(claims)) {
          if (other === name) continue;
          const pid = Number(other.split("-")[0]);
          if (pidAlive(pid, other.match(/^[0-9]+-([a-f0-9]{16})-/)?.[1]) !== false) { owner = pid; break; }
          try {
            fs.rmdirSync(path.join(claims, other));
          } catch (error) {
            if (error.code !== "ENOENT") throw error;
          }
        }
      }
      if (!owner) return release;
    } catch (error) {
      release();
      throw error;
    }
    release();
    if (Date.now() >= deadline) {
      fail("repo_locked", `Operation in progress (${lockName}, PID ${owner}). Try again.`, { lock: lockName, pid: owner });
    }
    sleepMs(30 + Math.floor(Math.random() * 60));
  }
}

export function withLock(repo, fn, lockName) {
  const release = acquireLock(repo, lockName);
  try { return fn(release); } finally { release(); }
}
