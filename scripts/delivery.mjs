import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { gitEnv, gitFailure, MAX_BUFFER, repoTop } from "./git.mjs";
import { fail } from "./output.mjs";
import { dropBox, ensureDir, pidAlive, readRun, runPath, stateRoot, withLock, writeRun } from "./state.mjs";
import { removeWorktreeDir, SAFE_GIT } from "./workspace.mjs";

// What a delivery writes to the main checkout, and the record that lets a later command finish one that
// died midway. A content map is { path: "<mode> <blob>" }, with null for a path that does not exist.

function git(cwd, args, { env = process.env, input, encoding = "utf8" } = {}) {
  const result = spawnSync("git", [...SAFE_GIT, ...args], { cwd, env: gitEnv(env), input, encoding, maxBuffer: MAX_BUFFER });
  if (result.status !== 0) fail("git_failed", gitFailure(args, result));
  return result.stdout;
}

// Runs `work` with a temporary index: the real one is never touched.
function withIndex(work) {
  const file = path.join(stateRoot(), "indexes", `deliver-${process.pid}-${crypto.randomBytes(3).toString("hex")}`);
  ensureDir(path.dirname(file));
  try {
    return work({ ...process.env, GIT_INDEX_FILE: file });
  } finally {
    fs.rmSync(file, { force: true });
  }
}

const entry = (mode, blob) => (/^0+$/.test(mode) ? null : `${mode} ${blob}`);

// Reads `--raw -z --no-renames --no-abbrev`: pairs of path and resulting entry.
function rawEntries(text) {
  const parts = text.split("\0");
  const found = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const [, mode, , blob] = parts[i].slice(1).split(" ");
    found.push([parts[i + 1], entry(mode, blob)]);
  }
  return found;
}

// A file or link git would see at the path: a directory, or anything reached through a link, does not count.
function onDisk(top, file) {
  const parts = file.split("/");
  for (let i = 1; i < parts.length; i += 1) {
    if (!fs.lstatSync(path.join(top, ...parts.slice(0, i)), { throwIfNoEntry: false })?.isDirectory()) return false;
  }
  const stat = fs.lstatSync(path.join(top, file), { throwIfNoEntry: false });
  return Boolean(stat) && !stat.isDirectory();
}

// Content map of what is on disk now.
export function diskContent(top, files) {
  const there = files.filter((file) => onDisk(top, file));
  const found = withIndex((env) => {
    if (!there.length) return new Map();
    git(top, ["update-index", "--add", "-z", "--stdin"], { env, input: `${there.join("\0")}\0` });
    return new Map(git(top, ["ls-files", "-s", "-z"], { env }).split("\0").filter(Boolean).map((line) => {
      const [meta, file] = line.split("\t");
      return [file, meta.split(" ").slice(0, 2).join(" ")];
    }));
  });
  return Object.fromEntries(files.map((file) => [file, found.get(file) ?? null]));
}

// Tracked files that differ on disk from the index in `env`, as git status would see them.
function modified(cwd, options, env) {
  // --refresh exits with 1 when something differs: only the list below matters.
  spawnSync("git", [...SAFE_GIT, ...options, "update-index", "-q", "--refresh"], { cwd, env: gitEnv(env), maxBuffer: MAX_BUFFER });
  return git(cwd, [...options, "diff-files", "--name-only", "-z", "--ignore-submodules=dirty"], { env }).split("\0").filter(Boolean);
}

// Paths whose content on disk is not the one in the map.
export function differing(top, content) {
  const files = Object.keys(content);
  const kept = files.filter((file) => content[file]);
  const changed = new Set(withIndex((env) => {
    if (!kept.length) return [];
    git(top, ["update-index", "-z", "--index-info"], { env, input: kept.map((file) => `${content[file]}\t${file}\0`).join("") });
    return modified(top, [], env);
  }));
  return files.filter((file) => (content[file] ? changed.has(file) : onDisk(top, file)));
}

function treeContent(top, ref) {
  return new Map(git(top, ["ls-tree", "-r", "-z", ref]).split("\0").filter(Boolean).map((line) => {
    const [meta, file] = line.split("\t");
    const [mode, , blob] = meta.split(" ");
    return [file, `${mode} ${blob}`];
  }));
}

// Paths whose content in the map is neither on disk, nor in HEAD, nor in a commit made after `since` on
// HEAD or, with `branches`, on a branch of the user.
export function lost(top, content, since, { branches = true } = {}) {
  const left = differing(top, content);
  if (!left.length) return left;
  const head = treeContent(top, "HEAD");
  const commits = git(top, ["rev-list", "HEAD", ...(branches ? ["--exclude=regente/*", "--branches"] : []), "--not", since]);
  const committed = new Set(!commits ? [] : rawEntries(git(top, ["diff-tree", "--stdin", "-r", "-m", "--root", "--raw", "-z", "--no-renames", "--no-abbrev", "--no-commit-id"], { input: commits }))
    .map(([file, item]) => `${item}\t${file}`));
  return left.filter((file) => (head.get(file) ?? null) !== content[file] && !committed.has(`${content[file]}\t${file}`));
}

// The accepted patch on top of `head`, computed by git alone, without a worktree: nothing the setup or
// the criteria write can enter it. The local changes the user has in its paths (allow_dirty_base) are part
// of what it goes on top of: the criteria check the files as they will be. Returns the resulting tree, the
// patch, the content of its paths and what they have now.
export function patchOn(repo, head, patch, paths) {
  const committed = treeContent(repo, head);
  const local = differing(repo, Object.fromEntries(paths.map((file) => [file, committed.get(file) ?? null])));
  const kept = Object.entries(diskContent(repo, local));
  return withIndex((env) => {
    git(repo, ["read-tree", head], { env });
    for (const [file] of kept) git(repo, ["update-index", "--force-remove", "--", file], { env });
    git(repo, ["update-index", "-z", "--index-info"], { env, input: kept.filter(([, item]) => item).map(([file, item]) => `${item}\t${file}\0`).join("") });
    const start = git(repo, ["write-tree"], { env }).trim();
    const applied = spawnSync("git", [...SAFE_GIT, "apply", "--cached", "--3way", "--whitespace=nowarn", "-"], { cwd: repo, env: gitEnv(env), input: patch, encoding: "utf8", maxBuffer: MAX_BUFFER });
    if (applied.status !== 0) return { conflict: `${applied.stderr || ""}${applied.stdout || ""}`.trim().slice(-2000) || gitFailure(["apply"], applied) };
    const content = Object.fromEntries(rawEntries(git(repo, ["diff-index", "--cached", "--raw", "-z", "--no-renames", "--no-abbrev", start], { env })));
    const now = treeContent(repo, start);
    return {
      tree: git(repo, ["write-tree"], { env }).trim(),
      patch: git(repo, ["diff-index", "--cached", "--binary", "--no-renames", "--no-ext-diff", "--no-textconv", start], { env, encoding: "buffer" }),
      content,
      before: Object.fromEntries(Object.keys(content).map((file) => [file, now.get(file) ?? null])),
    };
  });
}

const boxGit = (box, gitDir) => ["--git-dir", gitDir, "--work-tree", box];

// Puts the tracked files of the disposable worktree at `tree`, whatever the setup did to them.
export function checkoutTree(box, gitDir, tree) {
  git(box, [...boxGit(box, gitDir), "read-tree", "--reset", "-u", tree]);
}

// Paths of the disposable worktree that are not as in the tree that will be delivered.
export function boxDrift(box, gitDir, { tree, content }) {
  const options = boxGit(box, gitDir);
  git(box, [...options, "read-tree", tree]);
  return [...new Set([...modified(box, options, process.env), ...Object.keys(content).filter((file) => !content[file] && onDisk(box, file))])].sort();
}

// Paths of the main checkout where the delivered files cannot go: changed since the patch was computed,
// below a link or a file that stays, or taken by a directory that would not be empty.
export function obstructed(top, before, after) {
  const removed = (file) => file in after && !after[file];
  const empties = (dir) => fs.readdirSync(path.join(top, dir), { withFileTypes: true })
    .every((item) => (item.isDirectory() ? empties(`${dir}/${item.name}`) : removed(`${dir}/${item.name}`)));
  const blocked = Object.keys(after).filter((file) => after[file]).filter((file) => {
    const parts = file.split("/");
    for (let i = 1; i <= parts.length; i += 1) {
      const at = parts.slice(0, i).join("/");
      const stat = fs.lstatSync(path.join(top, at), { throwIfNoEntry: false });
      if (!stat) return false;
      if (i === parts.length) return stat.isDirectory() && !empties(at);
      if (!stat.isDirectory()) return !removed(at);
    }
    return false;
  });
  return [...new Set([...differing(top, before), ...blocked])].sort();
}

// Where the delivered files wait before they enter the main checkout: in its git dir, so on its disk.
export function stagingDir(repo) {
  return path.join(git(repo, ["rev-parse", "--absolute-git-dir"]).trim(), `regente-${process.pid}-${crypto.randomBytes(3).toString("hex")}`);
}

// Copies to `staging` the files as they are in the disposable worktree, with the filters git applied there
// (Git LFS, line endings): the same bytes the criteria read.
export function stageFiles(box, staging, after) {
  fs.mkdirSync(staging);
  Object.keys(after).forEach((file, i) => {
    if (!after[file]) return;
    const from = path.join(box, file);
    if (fs.lstatSync(from).isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(from), path.join(staging, String(i)));
    else fs.copyFileSync(from, path.join(staging, String(i)), fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE);
  });
}

// Writes the delivery to the main checkout, one rename per file, in this process: if it dies, nothing goes
// on writing.
export function placeFiles(top, staging, after) {
  const files = Object.keys(after);
  for (const file of files.filter((item) => !after[item])) {
    if (!onDisk(top, file)) continue;
    fs.unlinkSync(path.join(top, file));
    for (let dir = path.dirname(file); dir !== "."; dir = path.dirname(dir)) {
      try { fs.rmdirSync(path.join(top, dir)); } catch { break; } // Not empty.
    }
  }
  files.forEach((file, i) => {
    if (!after[file]) return;
    const dest = path.join(top, file);
    // Empty directories left where a file goes.
    if (fs.lstatSync(dest, { throwIfNoEntry: false })?.isDirectory()) removeEmpty(dest);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    moveFile(path.join(staging, String(i)), dest);
  });
}

function moveFile(from, dest) {
  try {
    fs.renameSync(from, dest);
  } catch (error) {
    if (error.code !== "EXDEV") throw error;
    // The git dir is on another disk: the copy still enters whole, by a rename next to its place.
    const near = `${dest}.regente-${crypto.randomBytes(3).toString("hex")}`;
    if (fs.lstatSync(from).isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(from), near);
    else fs.copyFileSync(from, near, fs.constants.COPYFILE_EXCL);
    fs.renameSync(near, dest);
  }
}

function removeEmpty(dir) {
  for (const name of fs.readdirSync(dir)) removeEmpty(path.join(dir, name));
  fs.rmdirSync(dir);
}

export function dropDeliveryBox(repo, box) {
  removeWorktreeDir(repo, box);
  dropBox(box);
}

// A delivery records its intention in the run (`delivering`) before it touches the main checkout, and
// clears it when it records the result. "active": its process is alive; "stopped": it died in between.
export function deliveryState(run) {
  if (!run.delivering) return null;
  return pidAlive(run.delivering.pid, run.delivering.stamp) !== false ? "active" : "stopped";
}

export function deliveredRun(run) {
  const { pid, stamp, box, staging, before, ...delivered } = run.delivering;
  return { ...run, status: "delivered", termination: "delivered", delivered, delivering: undefined, deliver_failure: undefined };
}

// What the main checkout says about an intention without a result: the delivered run, the run as it was
// before, or null when only part of the files was written.
export function closeDelivery(run) {
  const top = repoTop(run.repo);
  const { before, after, head } = run.delivering;
  if (!differing(top, after).length) return deliveredRun(run);
  if (!differing(top, before).length) return { ...run, delivering: undefined };
  // Committed and edited again after the process died: the commits of this checkout hold the whole delivery.
  // Another branch with the same content proves nothing about it.
  return lost(top, after, head, { branches: false }).length ? null : deliveredRun(run);
}

// Files of a half-written delivery: `files` do not have the delivered content, which is in `content`
// ("<mode> <blob>", or null when the delivery removes the file); `applied` do.
export function partialDelivery(run) {
  const { after } = run.delivering;
  const files = differing(repoTop(run.repo), after);
  return { files, content: Object.fromEntries(files.map((file) => [file, after[file]])), applied: Object.keys(after).filter((file) => !files.includes(file)) };
}

// Closes the delivery of a process that died, when the disk leaves no doubt. Runs, with settle, at the
// start of every command that takes --run.
export function settleDelivery(repo, id) {
  if (!fs.existsSync(runPath(repo, id)) || deliveryState(readRun(repo, id)) !== "stopped") return;
  withLock(repo, () => {
    const run = readRun(repo, id);
    if (deliveryState(run) !== "stopped") return;
    dropDeliveryBox(repo, run.delivering.box);
    if (run.delivering.staging) fs.rmSync(run.delivering.staging, { recursive: true, force: true });
    const closed = closeDelivery(run);
    if (closed) writeRun(repo, closed);
  });
}
