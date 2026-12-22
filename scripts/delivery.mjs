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

// Paths whose content in the map is neither on disk, nor in HEAD, nor in a commit made after `since` on
// HEAD or on a branch of the user.
export function lost(top, content, since) {
  const left = differing(top, content);
  if (!left.length) return left;
  const head = new Map(git(top, ["ls-tree", "-r", "-z", "HEAD"]).split("\0").filter(Boolean).map((line) => {
    const [meta, file] = line.split("\t");
    const [mode, , blob] = meta.split(" ");
    return [file, `${mode} ${blob}`];
  }));
  const commits = git(top, ["rev-list", "HEAD", "--exclude=regente/*", "--branches", "--not", since]);
  const committed = new Set(!commits ? [] : rawEntries(git(top, ["diff-tree", "--stdin", "-r", "-m", "--root", "--raw", "-z", "--no-renames", "--no-abbrev", "--no-commit-id"], { input: commits }))
    .map(([file, item]) => `${item}\t${file}`));
  return left.filter((file) => (head.get(file) ?? null) !== content[file] && !committed.has(`${content[file]}\t${file}`));
}

// The accepted patch on top of `head`, computed by git alone, without a worktree: nothing the setup or
// the criteria write can enter it. Returns the resulting tree, the patch and the content of its paths.
export function patchOn(repo, head, patch) {
  return withIndex((env) => {
    git(repo, ["read-tree", head], { env });
    const applied = spawnSync("git", [...SAFE_GIT, "apply", "--cached", "--3way", "--whitespace=nowarn", "-"], { cwd: repo, env: gitEnv(env), input: patch, encoding: "utf8", maxBuffer: MAX_BUFFER });
    if (applied.status !== 0) return { conflict: `${applied.stderr || ""}${applied.stdout || ""}`.trim().slice(-2000) || gitFailure(["apply"], applied) };
    return {
      tree: git(repo, ["write-tree"], { env }).trim(),
      patch: git(repo, ["diff-index", "--cached", "--binary", "--no-renames", "--no-ext-diff", "--no-textconv", head], { env, encoding: "buffer" }),
      content: Object.fromEntries(rawEntries(git(repo, ["diff-index", "--cached", "--raw", "-z", "--no-renames", "--no-abbrev", head], { env }))),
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
  const { pid, stamp, box, before, ...delivered } = run.delivering;
  return { ...run, status: "delivered", termination: "delivered", delivered, delivering: undefined, deliver_failure: undefined };
}

// What the main checkout says about an intention without a result: the delivered run, the run as it was
// before, or null when only part of the files was written.
export function closeDelivery(run) {
  const top = repoTop(run.repo);
  const { before, after, head } = run.delivering;
  if (!differing(top, after).length) return deliveredRun(run);
  if (!differing(top, before).length) return { ...run, delivering: undefined };
  // Committed and edited again after the process died: the commits hold the whole delivery.
  return lost(top, after, head).length ? null : deliveredRun(run);
}

// Files of a half-written delivery: `files` do not have the delivered content; `applied` do.
export function partialDelivery(run) {
  const files = differing(repoTop(run.repo), run.delivering.after);
  return { files, applied: Object.keys(run.delivering.after).filter((file) => !files.includes(file)) };
}

// Closes the delivery of a process that died, when the disk leaves no doubt. Runs, with settle, at the
// start of every command that takes --run.
export function settleDelivery(repo, id) {
  if (!fs.existsSync(runPath(repo, id)) || deliveryState(readRun(repo, id)) !== "stopped") return;
  withLock(repo, () => {
    const run = readRun(repo, id);
    if (deliveryState(run) !== "stopped") return;
    dropDeliveryBox(repo, run.delivering.box);
    const closed = closeDelivery(run);
    if (closed) writeRun(repo, closed);
  });
}
