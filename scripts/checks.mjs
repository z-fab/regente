import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fail } from "./output.mjs";
import { dropBox, openBoxes, runWorktreesDir, scratchRoot, sleepMs, stateRoot } from "./state.mjs";

const text = value => typeof value === "string" && value.trim() && !value.includes("\0");
const fields = new Set("id task_key brief allowed_paths acceptance executor model effort risk max_attempts timeout_sec context_files allow_dirty_base setup tests candidates follows".split(" "));
const REMOVED = { role: "role was removed: the executor and model come from the contract or the config", profile: "profile was removed: give executor and model",
  isolation: "every run uses a worktree", confirm_inplace: "inplace was removed", base_sha: "the plan always starts from HEAD", repo: "use --repo on the command line", brief_path: "put the request in brief",
  guard_ignore: "the guard has a single rule: a change outside allowed_paths does not block, and acceptance requires --ack",
  guard_tolerate: "the guard has a single rule: a change outside allowed_paths does not block, and acceptance requires --ack" };

// The path is inside allowed_paths (a directory ending in /, or the file itself), ignoring case and
// Unicode form: on a case-insensitive disk, SRC/x is src/x.
export function inScope(file, allowed = []) {
  const norm = (value) => value.normalize("NFC").toLowerCase();
  const f = norm(file);
  return allowed.some((item) => {
    const a = norm(item);
    return a.endsWith("/") ? f.startsWith(a) || f === a.slice(0, -1) : f === a || f.startsWith(a + "/");
  });
}

export function overlapsScope(a, b) {
  return inScope(a, [b]) || inScope(b, [a]);
}

export const relative = p => text(p) && !p.startsWith("/") && !/[\\*?]/.test(p) &&
  !p.replace(/\/$/, "").split("/").some(part => ["", ".", "..", ".git"].includes(part));

function checkTests(tests, allowed) {
  if (!tests || typeof tests !== "object" || Array.isArray(tests) || Object.keys(tests).some(key => !["visible", "hidden"].includes(key))) {
    fail("invalid_contract", "tests accepts visible and hidden.", { field: "tests" });
  }
  const { visible = [], hidden = [] } = tests;
  if (!Array.isArray(visible) || !visible.every(relative)) fail("invalid_contract", "tests.visible requires paths relative to the repository.", { field: "tests.visible" });
  if (!Array.isArray(hidden) || hidden.some(item => !item || Object.keys(item).sort().join() !== "source,target" || !text(item.source) || !relative(item.target) || item.target.endsWith("/"))) {
    fail("invalid_contract", 'tests.hidden requires a list of {"source": "<file>", "target": "<path relative to the repository>"}.', { field: "tests.hidden" });
  }
  if (!visible.length && !hidden.length) fail("invalid_contract", "tests is empty.", { field: "tests" });
  const open = visible.find(p => allowed.some(item => overlapsScope(p, item)));
  if (open) fail("invalid_contract", `tests.visible: ${open} overlaps allowed_paths. The executor may not change the coordinator tests.`, { field: "tests.visible" });
  const targets = hidden.map(item => item.target);
  for (const target of targets) {
    if (targets.filter(other => overlapsScope(target, other)).length > 1) fail("invalid_contract", `tests.hidden: target repeated or inside another one: ${target}.`, { field: "tests.hidden" });
    if (visible.some(p => overlapsScope(target, p))) fail("invalid_contract", `tests.hidden: ${target} overlaps tests.visible.`, { field: "tests.hidden" });
    if (allowed.some(p => !p.endsWith("/") && overlapsScope(target, p))) fail("hidden_test_exposed", `tests.hidden: ${target} is in allowed_paths by exact path, and the executor would read that path.`, { field: "tests.hidden" });
  }
}

export function checkTask(task) {
  for (const key of Object.keys(task)) {
    if (REMOVED[key]) fail("unknown_field", `Field ${key} no longer exists in the contract: ${REMOVED[key]}.`, { field: key, removed: true });
    if (!fields.has(key)) fail("unknown_field", "Unknown field: " + key, { field: key });
  }
  if (!text(task.brief)) fail("invalid_contract", "Give the goal in brief.", { field: "brief" });
  if (task.risk !== undefined && !["normal", "high"].includes(task.risk)) {
    fail("invalid_contract", `risk "${task.risk}" does not exist: use "normal" (the default) or "high" (security, real data, migration, concurrency, money).`, { field: "risk" });
  }
  if (task.setup !== undefined && (!task.setup || typeof task.setup !== "object" || Array.isArray(task.setup))) fail("invalid_contract", 'setup requires an object, such as {"command": "npm ci"}.', { field: "setup" });
  if (task.setup?.command !== undefined && !text(task.setup.command)) fail("invalid_contract", 'setup.command requires one shell command as text, such as "npm ci", not a list.', { field: "setup.command" });
  if (task.timeout_sec !== undefined && (!Number.isSafeInteger(task.timeout_sec) || task.timeout_sec <= 0)) fail("invalid_contract", "Invalid timeout_sec.", { field: "timeout_sec" });
  if (task.max_attempts !== undefined && (!Number.isSafeInteger(task.max_attempts) || task.max_attempts <= 0 || task.max_attempts > 20)) {
    fail("invalid_contract", "max_attempts must be an integer from 1 to 20.", { field: "max_attempts" });
  }
  const paths = task.allowed_paths;
  if (!Array.isArray(paths) || !paths.length || !paths.every(relative)) {
    fail("invalid_contract", "allowed_paths requires relative files or directories, with / at the end of directories.", { field: "allowed_paths" });
  }
  if (!Array.isArray(task.acceptance) || !task.acceptance.length ||
      task.acceptance.some(argv => !Array.isArray(argv) || !argv.length || !argv.every(text))) {
    fail("invalid_contract", 'acceptance requires commands as argument lists, for example [["npm","test"]].', { field: "acceptance" });
  }
  if (task.tests !== undefined) checkTests(task.tests, paths);
  if (task.candidates !== undefined) {
    if (task.executor !== undefined || task.model !== undefined) fail("invalid_contract", "candidates replaces executor and model: give only candidates.", { field: "candidates" });
    if (!Array.isArray(task.candidates) || ![2, 3].includes(task.candidates.length) || !task.candidates.every(text) || new Set(task.candidates.map(item => item.trim())).size !== task.candidates.length) {
      fail("invalid_contract", 'candidates requires 2 or 3 distinct executor:model entries, such as ["codex:<m>", "cursor:<m>"].', { field: "candidates" });
    }
  }
}

export function scopeError(run, paths) {
  if (!paths.length) return "empty_diff";
  if (paths.some(p => !run.allowed_paths.some(base => base.endsWith("/") ? p.startsWith(base) : p === base))) return "outside_scope";
}

export function reviewRequired(run, paths) {
  return run.risk === "high" || paths.some(p => /(^|[._/-])(auth|security|permissions?|migrations?|payments?|billing|wallet|secrets?|credentials?|prod|production)([._/-]|$)/i.test(p));
}

const within = (file, dir) => file === dir || file.startsWith(dir + path.sep);

// Runs the command with a watcher in the same process group: if the caller dies, the group dies with it,
// as bwrap's --die-with-parent does.
const WATCHED = 'caller=$1; shift; (while kill -0 "$caller"; do sleep 1; done; kill -9 -$$) </dev/null >/dev/null 2>&1 & exec "$@"';

// The commands come from the approved plan and run without an implicit shell. If the system isolation is
// not available, no validation gets a free pass. The executor's code runs here: `closed` lists the
// directories and files it cannot read (only `cwd` and `tmp` are reopened inside them, and `source`, the
// directory `cwd` is a copy of, only to read: what was installed there may point to itself by absolute path). With `hidden`, also
// closes what could carry a hidden test from its round to the next attempt: shared memory, preferences and
// the pasteboard outlive the process; the process list and signals would reveal one that escaped the group
// (setsid). On Linux the namespaces already separate all this and nothing outlives the round.
export function isolated(argv, { cwd, tmp, source, closed = [], hidden = false, platform = process.platform }) {
  if (platform === "darwin") {
    const rule = (kind, dirs) => dirs.map((dir) => ` (${kind} ${JSON.stringify(dir)})`).join("");
    // Resolving the real path of cwd needs a stat of the directories above it, but not their listing.
    const above = [];
    for (const open of [cwd, tmp, ...(source ? [source] : [])]) {
      for (let dir = path.dirname(open); closed.some((item) => within(dir, item)); dir = path.dirname(dir)) above.push(dir);
    }
    const policy = "(version 1)(allow default)(deny network*)(deny job-creation)(deny lsopen)(deny appleevent-send)" +
      `(deny file-write*)(allow file-write*${rule("subpath", [cwd, tmp])} (literal "/dev/null"))(deny file-write*${rule("subpath", [path.join(cwd, ".git")])})` +
      (closed.length ? `(deny file-read*${rule("subpath", closed)})(allow file-read*${rule("subpath", [cwd, tmp, ...(source ? [source] : [])])})` : "") +
      (above.length ? `(allow file-read-metadata${rule("literal", above)})` : "") +
      (hidden ? "(deny ipc-posix-shm-write*)(deny ipc-sysv*)(deny user-preference-write)(deny mach-lookup (global-name \"com.apple.pasteboard.1\") (global-name \"com.apple.sysmond\"))" +
        "(deny process-info*)(allow process-info* (target self))(deny signal)(allow signal (target same-sandbox))(deny sysctl-read (sysctl-name-prefix \"kern.proc\"))" : "");
    return ["/bin/sh", "-c", WATCHED, "sh", String(process.pid), "/usr/bin/sandbox-exec", "-p", policy, ...argv];
  }
  if (platform === "linux") {
    const hide = closed.flatMap((item) => (fs.statSync(item).isDirectory() ? ["--tmpfs", item] : ["--ro-bind", "/dev/null", item]));
    return ["bwrap", "--die-with-parent", "--unshare-all", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", ...hide, ...(source ? ["--ro-bind", source, source] : []),
      "--bind", cwd, cwd, "--ro-bind", path.join(cwd, ".git"), path.join(cwd, ".git"), "--bind", tmp, tmp, "--chdir", cwd, "--", ...argv];
  }
  fail("verification_unavailable", "Isolated verification is not available on this system.", { exit: 8 });
}

// Whether the sandbox of the criteria works here, with a harmless command, and what is missing if not.
export function checkSandbox({ platform = process.platform, env = process.env } = {}) {
  let box;
  try {
    box = fs.mkdtempSync(path.join(scratchRoot(), "sandbox-"));
    const [cwd, tmp] = ["cwd", "tmp"].map((name) => path.join(box, name));
    fs.mkdirSync(path.join(cwd, ".git"), { recursive: true });
    fs.mkdirSync(tmp);
    const [bin, ...args] = isolated(["true"], { cwd, tmp, platform });
    const result = spawnSync(bin, args, { cwd, env, encoding: "utf8", timeout: 20000, killSignal: "SIGKILL" });
    if (result.status === 0) return { ok: true };
    const missing = platform === "linux" && result.error?.code === "ENOENT";
    return { ok: false, ...(missing ? { missing: "bwrap" } : {}), detail: missing
      ? "bwrap is not installed. Install bubblewrap: without it, verify and deliver do not accept anything."
      : `${(result.stderr || result.error?.message || `exit code ${result.status}`).trim().slice(-500)}${platform === "linux" ? " (the system may block user namespaces, which bwrap needs)" : ""}` };
  } catch (error) {
    return { ok: false, detail: error.message };
  } finally {
    if (box) fs.rmSync(box, { recursive: true, force: true });
  }
}

// What the acceptance criteria cannot read: the whole state, the copies and temporary files of other
// rounds, the other worktrees of the repository and the files the hidden tests came from.
function closedPaths(run) {
  const sources = (run.tests?.hidden || []).map((item) => path.resolve(run.repo, item.source));
  return [stateRoot(), scratchRoot(), runWorktreesDir(run.repo), ...sources].filter((item) => fs.existsSync(item)).map((item) => fs.realpathSync(item));
}

// Time limit of each criterion (ORCHESTRATOR_CHECK_TIMEOUT_SEC changes it; the default is 300 s).
export function checkTimeoutSec(env = process.env) {
  const value = Number(env.ORCHESTRATOR_CHECK_TIMEOUT_SEC);
  return Number.isFinite(value) && value > 0 ? value : 300;
}

// The end of both outputs: many test runners report the failure on stdout, and a warning on stderr must not hide it.
export function outputTail(stdout, stderr, max = 1500) {
  const [out, err] = [stdout, stderr].map((text) => (text || "").trim());
  if (!out || !err) return (out || err).slice(-max);
  const half = Math.floor(max / 2);
  const room = Math.max(half, max - err.length - 1);
  return `${out.slice(-room)}\n${err.slice(-(max - Math.min(out.length, room) - 1))}`;
}

// The criterion never ran because the sandbox failed.
export const sandboxFailed = check => !check.timed_out && (check.exit_code === null || /sandbox-exec:|sandbox_apply:|^bwrap:/m.test(check.detail || ""));

// A process that was being forked when the signal came escapes it: repeats until the group is gone.
export function killWholeGroup(pid) {
  try {
    for (let i = 0; i < 200; i += 1) {
      process.kill(-pid, "SIGKILL");
      sleepMs(5);
    }
  } catch { /* The group is gone. */ }
}

// Stops at the first criterion that fails; with `all`, runs every one.
export function runChecks(run, { all = false, source } = {}) {
  const cwd = fs.realpathSync(run.worktree);
  // In the run directory: if it dies midway, the temporary directory goes away with the copies.
  const tmp = fs.mkdtempSync(path.join(openBoxes(run.repo, run.id), "check-"));
  const env = { PATH: process.env.PATH, HOME: tmp, TMPDIR: tmp, CI: "true", LANG: process.env.LANG };
  const timeout = checkTimeoutSec() * 1000;
  const checks = [];
  const box = { cwd, tmp, ...(source && !run.tests?.hidden?.length ? { source: fs.realpathSync(source) } : {}), closed: closedPaths(run), hidden: Boolean(run.tests?.hidden?.length) };
  try {
    for (const argv of run.acceptance) {
      const [bin, ...args] = isolated(argv, box);
      const start = Date.now();
      const result = spawnSync(bin, args, { cwd, env, encoding: "utf8", timeout, killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024, detached: true });
      // Own group: what the criterion left in the background does not reach the next round.
      if (result.pid) killWholeGroup(result.pid);
      // A timeout is a criterion failure, not a sandbox failure.
      const timedOut = result.error?.code === "ETIMEDOUT";
      const detail = timedOut ? `Timed out after ${timeout / 1000} s and was stopped.` : result.error?.message || outputTail(result.stdout, result.stderr);
      checks.push({ argv, exit_code: result.status, duration_ms: Date.now() - start, ...(timedOut && { timed_out: true }), ...(result.status !== 0 && { detail }) });
      if (result.status !== 0 && !all) break;
    }
    return checks;
  } finally {
    dropBox(tmp);
  }
}
