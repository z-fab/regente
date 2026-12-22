import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { gitEnv, gitFailure, gitOk, MAX_BUFFER, plainDiff, repoTop, runGit } from "./git.mjs";
import { fail } from "./output.mjs";
import { isSecret } from "./secrets.mjs";
import { ensureDir, repoKey, safeName, stateRoot } from "./state.mjs";

// The worktree of a run: safe git, links, setup, context and the diff.

// Reads the status with -z: raw path, no quotes or escapes, and the pair of a rename.
export function porcelainZ(text) {
  const entries = new Map();
  const parts = String(text || "").split("\0");
  for (let i = 0; i < parts.length; i += 1) {
    const item = parts[i];
    if (item.length < 4) continue;
    const xy = item.slice(0, 2);
    entries.set(item.slice(3), xy);
    if (xy[0] === "R" || xy[0] === "C") {
      i += 1;
      // The source of a rename changed too (it left its place): without it, a `git mv src/x outside/x`
      // would show only the destination, outside the scope.
      if (xy[0] === "R" && parts[i]) entries.set(parts[i], "R<");
    }
  }
  return entries;
}

// Attachment read by its real path: a link with an innocent name to a .env, or .ENV on a
// case-insensitive disk, is a secret all the same.
export function secretAttachment(source) {
  const real = fs.realpathSync(source);
  return [source, real].some((file) => isSecret(file) || isSecret(path.join(path.dirname(file), path.basename(file).toLowerCase())));
}

// setup.link: a git-ignored file (local configuration) copied to the worktree, with the same rules as
// setup.symlink. A tracked file already comes in the worktree; copying it would put the local changes
// of the main checkout in the diff.
export function assertLinkFile(top, rel) {
  assertSafeLink(rel);
  for (const part of rel.split(/[\\/]/)) {
    if (isSecret(part)) fail("sensitive_file", `Link to a sensitive file refused: ${rel}`, { field: "setup" });
  }
  const source = path.join(top, rel);
  if (!fs.existsSync(source)) fail("invalid_contract", `File to link does not exist: ${rel}`, { field: "setup.link" });
  if (!fs.statSync(source).isFile()) fail("invalid_contract", `A link accepts only a regular file: ${rel}`, { field: "setup.link" });
  const realTop = fs.realpathSync(top);
  const real = fs.realpathSync(source);
  if (real !== realTop && !real.startsWith(`${realTop}${path.sep}`)) {
    fail("invalid_contract", `The link points outside the repository: ${rel}`, { field: "setup.link" });
  }
  if (!gitOk(top, ["check-ignore", "-q", rel])) {
    fail("invalid_contract", `setup.link accepts only a git-ignored file (local configuration): ${rel}`, { field: "setup.link" });
  }
  return source;
}

// The link destination stays inside the worktree, without overwriting anything already there.
export function linkDestination(worktree, rel) {
  const dest = path.join(worktree, rel);
  if (fs.lstatSync(dest, { throwIfNoEntry: false })) fail("invalid_contract", `setup.link: ${rel} already exists in the worktree.`, { field: "setup.link" });
  ensureDir(path.dirname(dest));
  const realWt = fs.realpathSync(worktree);
  const parent = fs.realpathSync(path.dirname(dest));
  if (parent !== realWt && !parent.startsWith(realWt + path.sep)) fail("invalid_contract", `setup.link: the destination of ${rel} leaves the worktree.`, { field: "setup.link" });
  return dest;
}

// setup.symlink: a heavy, git-ignored directory (node_modules, .venv) linked to the main checkout instead
// of installed again. The link stays out of the diff, of "uncommitted" and of the guard.
// A write through it lands in the main checkout: only for a dependency directory.
export function assertSymlinkSource(top, rel) {
  assertSafeLink(rel);
  for (const part of rel.split(/[\\/]/)) {
    if (isSecret(part)) fail("sensitive_file", `Link to a sensitive file refused: ${rel}`, { field: "setup" });
  }
  const source = path.join(top, rel);
  if (!fs.existsSync(source)) fail("invalid_contract", `setup.symlink: ${rel} does not exist in the main checkout.`, { field: "setup.symlink" });
  const realTop = fs.realpathSync(top);
  const real = fs.realpathSync(source);
  if (!real.startsWith(`${realTop}${path.sep}`)) fail("invalid_contract", `setup.symlink points outside the repository: ${rel}`, { field: "setup.symlink" });
  if (!gitOk(top, ["check-ignore", "-q", rel])) {
    fail("invalid_contract", `setup.symlink accepts only a git-ignored directory (such as node_modules or .venv): ${rel}`, { field: "setup.symlink" });
  }
  return source;
}

// Layered node_modules: the worktree gets its own directory with a link for each entry of the main
// checkout's node_modules, except the tool cache directories (.astro, .vite...), which stay local. That way
// the build writes its cache inside the worktree, where the verify sandbox allows it, and not in the main
// checkout through the link.
const LINK_CACHES = new Set([".astro", ".vite", ".vitest", ".cache", ".turbo", ".svelte-kit", ".next", ".nuxt", ".parcel-cache", ".tmp"]);
export const layeredLink = (rel) => path.basename(rel) === "node_modules";

export function makeLayeredLink(source, dest) {
  fs.mkdirSync(dest);
  for (const name of fs.readdirSync(source)) {
    if (LINK_CACHES.has(name)) continue;
    fs.symlinkSync(path.join(source, name), path.join(dest, name));
  }
}

export function runLinks(run) {
  return (run.symlinks || []).map((link) => (typeof link === "string" ? { rel: link, target: path.join(run.repo, link) } : link));
}

// Each link must still be the one from prepare. If the executor replaced it with a directory or pointed it
// elsewhere, what is there must not stay hidden from the diff.
function verifyLinks(run) {
  for (const link of runLinks(run)) {
    const dest = path.join(run.worktree, link.rel);
    const stat = fs.lstatSync(dest, { throwIfNoEntry: false });
    if (!stat) continue;
    if (link.layered) {
      // Each entry is still the link from prepare; only the known cache directories may be local (a local
      // .bin, for example, would run executables hidden from the diff in verify).
      const swapped = !stat.isDirectory() || stat.isSymbolicLink() ? link.rel : fs.readdirSync(dest).find((name) => {
        const entry = fs.lstatSync(path.join(dest, name));
        if (entry.isSymbolicLink()) return fs.readlinkSync(path.join(dest, name)) !== path.join(link.target, name);
        return !LINK_CACHES.has(name) || !entry.isDirectory();
      });
      if (swapped) {
        fail("link_changed", `setup.symlink: ${link.rel} is no longer the link to ${link.target} (${swapped === link.rel ? "the directory" : swapped}). Show it to the user: the executor replaced the link.`, { path: link.rel, entry: swapped });
      }
      continue;
    }
    if (!stat.isSymbolicLink() || fs.readlinkSync(dest) !== link.target) {
      fail("link_changed", `setup.symlink: ${link.rel} is no longer the link to ${link.target}. Show it to the user: the executor replaced the link.`, { path: link.rel });
    }
  }
}

// Before the acceptance criteria, the local cache directories are emptied: the executor can write to them,
// the diff does not see them, and some tools load code stored there (.vite/deps, for example).
export function resetLinkCaches(run) {
  verifyLinks(run);
  const root = fs.realpathSync(run.worktree);
  for (const link of runLinks(run)) {
    if (!link.layered) continue;
    const dest = path.join(run.worktree, link.rel);
    const stat = fs.lstatSync(dest, { throwIfNoEntry: false });
    if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) continue;
    if (fs.realpathSync(dest) !== path.join(root, link.rel)) {
      fail("link_changed", `setup.symlink: ${link.rel} left the worktree. Show it to the user: the executor replaced a directory with a link.`, { path: link.rel });
    }
    for (const name of LINK_CACHES) {
      const cache = path.join(dest, name);
      const entry = fs.lstatSync(cache, { throwIfNoEntry: false });
      if (entry && entry.isDirectory() && !entry.isSymbolicLink()) fs.rmSync(cache, { recursive: true, force: true });
    }
  }
}

// Removes only the link entry from the temporary index (a .gitignore with "node_modules/" does not match a link).
export function dropLinks(run, env) {
  verifyLinks(run);
  for (const link of runLinks(run)) {
    worktreeGit(run, ["rm", "--cached", "-q", "--ignore-unmatch", "--", link.rel], { env });
  }
}

export function worktreeStatus(run) {
  verifyLinks(run);
  const links = new Set(runLinks(run).map((link) => link.rel));
  const entries = porcelainZ(worktreeGit(run, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]));
  return [...entries].filter(([file, xy]) => !(xy === "??" && links.has(file.replace(/\/$/, "")))).map(([file, xy]) => `${xy} ${file}`).join("\n");
}

// Cheap fingerprint of the linked directory (number of entries and latest mtime): a write through the
// link lands in the main checkout, in a directory git ignores and the guard does not see.
export function linkPrint(dir, cap = 400000) {
  let count = 0;
  let newest = 0;
  const stack = [dir];
  while (stack.length && count < cap) {
    const current = stack.pop();
    let items = [];
    try {
      items = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const item of items) {
      count += 1;
      const full = path.join(current, item.name);
      const stat = fs.lstatSync(full, { throwIfNoEntry: false });
      if (stat) newest = Math.max(newest, stat.mtimeMs, stat.ctimeMs);
      if (item.isDirectory()) stack.push(full);
    }
  }
  return { count, newest, capped: count >= cap };
}

function assertSafeLink(rel) {
  if (typeof rel !== "string" || !rel || path.isAbsolute(rel) || rel.split(/[\\/]/).some((part) => part === ".." || part === ".git")) {
    fail("invalid_contract", `Invalid link: ${rel}`, { field: "setup" });
  }
  if (isSecret(rel)) {
    fail("sensitive_file", `Link to a sensitive file refused: ${rel}`, { field: "setup" });
  }
}

// Catches obvious mistakes. It is not a barrier: the command runs outside the sandbox and needs the
// user's approval in the plan (see SKILL.md).
export function assertSetupCommand(command) {
  if (/git\s+push|reset\s+--hard|clean\s+-fd|rm\s+-rf\s+\//i.test(command)) {
    fail("setup_command_refused", "The setup command contains a destructive operation.");
  }
}

export function resolveSha(repo, base) {
  return runGit(repo, ["rev-parse", "--verify", base || "HEAD"]).trim();
}

// Real path of the part that exists, with the rest as given.
export function canonicalPath(target) {
  let cur = path.resolve(target);
  const tail = [];
  while (true) {
    try {
      const real = fs.realpathSync(cur);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return path.resolve(target);
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

// Deletes git's record of this worktree only. `git worktree prune` would also drop the record of any
// worktree of the user that is out of reach at the moment (an external disk, for example).
export function pruneWorktreeMetadata(top, worktree) {
  const dir = path.join(canonicalPath(path.resolve(top, runGit(top, ["rev-parse", "--git-common-dir"]).trim())), "worktrees");
  const expected = canonicalPath(path.join(worktree, ".git"));
  for (const name of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    const file = path.join(dir, name, "gitdir");
    if (!fs.existsSync(file) || canonicalPath(path.resolve(dir, name, fs.readFileSync(file, "utf8").trim())) !== expected) continue;
    fs.rmSync(path.join(dir, name), { recursive: true, force: true });
  }
}

// Removes a worktree with all its content, even if git refuses to. A link in its place is only unlinked.
export function removeWorktreeDir(top, worktree) {
  if (fs.lstatSync(worktree, { throwIfNoEntry: false })?.isDirectory()) {
    if (canonicalPath(worktree) === canonicalPath(top)) fail("worktree_replaced", `${worktree} is the main checkout. Nothing was removed.`);
    // Two --force: an interrupted git worktree add leaves the worktree locked ("initializing").
    spawnSync("git", [...SAFE_GIT, "worktree", "remove", "--force", "--force", worktree], { cwd: top, env: gitEnv(), encoding: "utf8" });
  }
  fs.rmSync(worktree, { recursive: true, force: true });
  pruneWorktreeMetadata(top, worktree);
}

export function removeCreatedWorktree(top, worktree, branch) {
  if (worktree && worktree !== top) removeWorktreeDir(top, worktree);
  if (branch && gitOk(top, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`])) {
    spawnSync("git", ["branch", "-D", branch], { cwd: top, env: gitEnv(), encoding: "utf8" });
  }
}

// After the executor ran, the worktree is not trusted: it can rewrite the `.git` file to point to a
// git dir with core.fsmonitor or hooks, and the dispatcher's git, which runs outside the sandbox,
// would execute that. So the git dir comes from what prepare recorded, the worktree `.git` is
// checked, and fsmonitor and hooks stay off.
export const SAFE_GIT = ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null"];

export function trustedGitDir(run) {
  if (run.git_dir) return run.git_dir;
  const top = repoTop(run.repo);
  const common = path.resolve(top, runGit(top, ["rev-parse", "--git-common-dir"]).trim());
  return path.join(common, "worktrees", run.id);
}

export function assertWorktreeGit(run) {
  const gitDir = trustedGitDir(run);
  const dotGit = path.join(run.worktree, ".git");
  const stat = fs.lstatSync(dotGit, { throwIfNoEntry: false });
  if (!stat || !stat.isFile()) {
    fail("worktree_git_changed", `The worktree .git was replaced: ${dotGit} is no longer a regular file.`);
  }
  const pointed = fs.readFileSync(dotGit, "utf8").trim().replace(/^gitdir:\s*/, "");
  if (fs.realpathSync(path.resolve(run.worktree, pointed)) !== fs.realpathSync(gitDir)) {
    fail("worktree_git_changed", `The worktree .git points to another git dir: ${pointed}`);
  }
  return gitDir;
}

// `workTree` writes to another directory with the same git dir.
export function worktreeGit(run, args, { env = process.env, encoding = "utf8", workTree = run.worktree, input } = {}) {
  const gitDir = assertWorktreeGit(run);
  const result = spawnSync("git", [...SAFE_GIT, "--git-dir", gitDir, "--work-tree", workTree, ...plainDiff(args)], {
    cwd: workTree,
    input,
    env: gitEnv(env),
    encoding,
    maxBuffer: MAX_BUFFER,
  });
  if (result.status !== 0) fail("git_failed", gitFailure(args, result));
  return result.stdout;
}

// Verification, review and verdict count only for the plan, base and diff they were made on.
export function boundTo(item, run, diff) {
  return Boolean(item) && item.diff_hash === diff.diff_hash && item.base_sha === run.base_sha && (item.plan_id ?? run.plan_id) === run.plan_id;
}

export function computeDiffHash(run, { withPatch = false, withSize = false } = {}) {
  const indexDir = path.join(stateRoot(), "indexes");
  ensureDir(indexDir);
  const indexFile = path.join(indexDir, `${path.basename(run.worktree)}-${process.pid}-${crypto.randomBytes(3).toString("hex")}`);
  const env = { ...process.env, GIT_INDEX_FILE: indexFile };
  try {
    const base = run.base_sha;
    worktreeGit(run, ["read-tree", base], { env });
    worktreeGit(run, ["add", "-A", "--", "."], { env });
    dropLinks(run, env);
    const diff = worktreeGit(run, ["diff", "--cached", "--binary", base], { env, encoding: "buffer" });
    const names = worktreeGit(run, ["diff", "--cached", "--name-status", base], { env });
    const raw = worktreeGit(run, ["diff", "--cached", "--raw", "-z", "--no-renames", "--no-abbrev", base], { env }).split("\0");
    // Mode and blob of each path at the end of the diff: shows what changed between two computations.
    const paths = [];
    const blobs = {};
    const submodules = [];
    for (let i = 0; i + 1 < raw.length; i += 2) {
      if (!raw[i].startsWith(":")) continue;
      const [was, mode, , blob] = raw[i].slice(1).split(" ");
      if (was === "160000" || mode === "160000") submodules.push(raw[i + 1]);
      paths.push(raw[i + 1]);
      blobs[raw[i + 1]] = `${mode} ${blob}`;
    }
    return {
      diff_hash: crypto.createHash("sha256").update(diff).digest("hex"),
      files_changed: names.split("\n").map((line) => line.trim()).filter(Boolean),
      paths,
      blobs,
      submodules,
      ...(withPatch ? { patch: diff } : {}),
      // Added and removed lines; a binary counts as one.
      ...(withSize ? { lines: worktreeGit(run, ["diff", "--cached", "--numstat", base], { env }).split("\n").filter(Boolean)
        .reduce((total, line) => total + (line.startsWith("-") ? 1 : Number(line.split("\t")[0]) + Number(line.split("\t")[1])), 0) } : {}),
    };
  } finally {
    fs.rmSync(indexFile, { force: true });
  }
}

// context_files: main checkout files (with local changes) the executor needs to read. They go as a
// read-only copy to the Regente state, outside the worktree and the diff.
const CONTEXT_LIMIT = 5 * 1024 * 1024;

export function contextFiles(top, list) {
  if (list === undefined) return [];
  if (!Array.isArray(list) || !list.length) fail("invalid_contract", "context_files must be a list of relative paths.", { field: "context_files" });
  const realTop = fs.realpathSync(top);
  const files = [];
  let total = 0;
  const visit = (rel) => {
    const parts = rel.split("/");
    if (parts.some((part) => part === ".git")) fail("invalid_contract", `context_files does not accept .git: ${rel}`, { field: "context_files" });
    if (parts.some((part) => isSecret(part) || isSecret(part.toLowerCase()))) fail("sensitive_file", `context_files refuses a sensitive file: ${rel}`, { field: "context_files" });
    const full = path.join(top, rel);
    const stat = fs.lstatSync(full, { throwIfNoEntry: false });
    if (!stat) fail("invalid_contract", `context_files: ${rel} does not exist in the checkout.`, { field: "context_files" });
    const real = fs.realpathSync(full);
    if (real !== realTop && !real.startsWith(realTop + path.sep)) fail("invalid_contract", `context_files points outside the repository: ${rel}`, { field: "context_files" });
    const realParts = path.relative(realTop, real).split(path.sep);
    if (realParts.includes(".git")) fail("invalid_contract", `context_files does not accept .git (not even through a link): ${rel}`, { field: "context_files" });
    if (realParts.some((part) => isSecret(part) || isSecret(part.toLowerCase()))) fail("sensitive_file", `context_files refuses a sensitive file: ${rel}`, { field: "context_files" });
    if (secretAttachment(full)) fail("sensitive_file", `context_files refuses a sensitive file: ${rel}`, { field: "context_files" });
    const target = fs.statSync(real);
    if (target.isDirectory()) {
      for (const name of fs.readdirSync(real).sort()) visit(rel.replace(/\/$/, "") + "/" + name);
      return;
    }
    if (!target.isFile()) return;
    total += target.size;
    if (total > CONTEXT_LIMIT) fail("invalid_contract", `context_files is larger than ${CONTEXT_LIMIT / 1024 / 1024} MB. Choose fewer files.`, { field: "context_files" });
    files.push({ rel, real, bytes: target.size });
  };
  for (const item of list) {
    if (typeof item !== "string" || !item.trim() || path.isAbsolute(item) || item.split("/").includes("..")) {
      fail("invalid_contract", `Invalid context_files: ${item}. Use paths relative to the repository.`, { field: "context_files" });
    }
    visit(item.replace(/^\.\//, ""));
  }
  return files;
}

export function copyContext(top, task, files) {
  if (!files.length) return null;
  const dir = path.join(stateRoot(), "context", path.basename(repoKey(top).dir), safeName(task.id));
  fs.rmSync(dir, { recursive: true, force: true });
  for (const file of files) {
    const dest = path.join(dir, file.rel);
    ensureDir(path.dirname(dest));
    fs.copyFileSync(file.real, dest);
    fs.chmodSync(dest, 0o444);
  }
  return dir;
}

// Paths of the submodules declared in the directory's .gitmodules (empty without submodules).
export function submodulePaths(dir) {
  if (!fs.existsSync(path.join(dir, ".gitmodules"))) return [];
  const result = spawnSync("git", ["config", "-f", ".gitmodules", "--get-regexp", "^submodule\\..*\\.path$"], { cwd: dir, env: gitEnv(), encoding: "utf8" });
  return String(result.stdout || "").split("\n").map((line) => line.split(" ").slice(1).join(" ").trim()).filter(Boolean);
}

// The worktree starts without the submodules (git worktree add does not initialize them): warns without failing.
export function submoduleWarnings(worktree) {
  const empty = submodulePaths(worktree).filter((rel) => {
    const full = path.join(worktree, rel);
    return !fs.existsSync(full) || !fs.statSync(full).isDirectory() || fs.readdirSync(full).length === 0;
  });
  return empty.length ? [{ code: "submodules_empty", paths: empty, message: `Empty submodules in the worktree: ${empty.join(", ")}. The executor does not see that code; if the task needs it, use setup.command with git submodule update --init.` }] : [];
}

// setup.command approved in the plan, in the coordinator's environment. Returns the failure reason or null.
export function runSetup(setup, cwd) {
  const timeoutSec = setup.timeout_sec || 900;
  const result = spawnSync("sh", ["-c", setup.command], { cwd, encoding: "utf8", timeout: timeoutSec * 1000, maxBuffer: MAX_BUFFER });
  if (result.status === 0) return null;
  if (result.error?.code === "ETIMEDOUT") return `Timed out after ${timeoutSec} s.`;
  return (result.stderr || result.stdout || "").trim().slice(-2000) || result.error?.message || `exit code ${result.status}`;
}
