import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { contentHash, lstat } from "./acceptance.mjs";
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
      const tab = line.indexOf("\t");
      return [line.slice(tab + 1), line.slice(0, tab).split(" ").slice(0, 2).join(" ")];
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

// Map { path => "<mode> <blob>" } of a commit or tree.
export function treeContent(top, ref) {
  return new Map(git(top, ["ls-tree", "-r", "-z", ref]).split("\0").filter(Boolean).map((line) => {
    const tab = line.indexOf("\t");
    const [mode, , blob] = line.slice(0, tab).split(" ");
    return [line.slice(tab + 1), `${mode} ${blob}`];
  }));
}

// Paths whose content in the map is neither on disk, nor in HEAD, nor in a commit made after `since` on
// HEAD or on a branch of the user.
export function lost(top, content, since) {
  const left = differing(top, content);
  if (!left.length) return left;
  const head = treeContent(top, "HEAD");
  const commits = git(top, ["rev-list", "HEAD", "--exclude=regente/*", "--branches", "--not", since]);
  const committed = new Set(!commits ? [] : rawEntries(git(top, ["diff-tree", "--stdin", "-r", "-m", "--root", "--raw", "-z", "--no-renames", "--no-abbrev", "--no-commit-id"], { input: commits }))
    .map(([file, item]) => `${item}\t${file}`));
  return left.filter((file) => (head.get(file) ?? null) !== content[file] && !committed.has(`${content[file]}\t${file}`));
}

// A commit with `head` and what the main checkout has now in `files`, for a worktree to start from. No branch
// points to it, the real index is not touched, and the same content always gives the same commit. A directory
// (a submodule or a nested repository) is skipped.
export function checkoutBase(top, head, files) {
  const skipped = files.filter((file) => lstat(path.join(top, file))?.isDirectory());
  const wanted = [...new Set(files)].filter((file) => !skipped.includes(file)).sort();
  if (!wanted.length) return { base: head, content: {}, skipped };
  const content = diskContent(top, wanted);
  const tree = withIndex((env) => {
    git(top, ["read-tree", head], { env });
    for (const file of wanted) git(top, ["update-index", "--force-remove", "--", file], { env });
    git(top, ["update-index", "-z", "--index-info"], { env, input: wanted.filter((file) => content[file]).map((file) => `${content[file]}\t${file}\0`).join("") });
    return git(top, ["write-tree"], { env }).trim();
  });
  if (tree === git(top, ["rev-parse", `${head}^{tree}`]).trim()) return { base: head, content, skipped };
  const date = git(top, ["show", "-s", "--format=%ct +0000", head]).trim();
  const who = { NAME: "Regente", EMAIL: "regente@localhost", DATE: date };
  const env = { ...process.env, ...Object.fromEntries(["AUTHOR", "COMMITTER"].flatMap((role) => Object.entries(who).map(([key, value]) => [`GIT_${role}_${key}`, value]))) };
  return { base: git(top, ["commit-tree", tree, "-p", head, "-m", "State of the main checkout for an adjustment (Regente)"], { env }).trim(), content, skipped };
}

// What is left of a delivery: `lost` as above, and `gone` when every file is back to what HEAD has.
export function deliveredLeft(top, run) {
  const content = run.delivered.after;
  const files = Object.keys(content);
  const missing = lost(top, content, run.delivered.head || run.base_sha);
  if (!missing.length || missing.length < files.length) return { lost: missing, gone: false };
  const head = treeContent(top, "HEAD");
  return { lost: missing, gone: !differing(top, Object.fromEntries(files.map((file) => [file, head.get(file) ?? null]))).length };
}

// The accepted patch on top of `head`, computed by git alone, without a worktree: nothing the setup or
// the criteria write can enter it. The local changes the user has in its paths (allow_dirty_base) are part
// of what it goes on top of: the criteria check the files as they will be. Returns the resulting tree, the
// patch and, for every accepted path, its content (`content`) and what it has now (`before`): the same in
// both when the main checkout already has the change. `around` lists other files whose local changes the patch
// was made on (follows): they enter the tree, so the criteria see them, but are never written.
export function patchOn(repo, head, patch, paths, around = []) {
  const committed = treeContent(repo, head);
  const local = differing(repo, Object.fromEntries([...new Set([...paths, ...around])].map((file) => [file, committed.get(file) ?? null])));
  const kept = Object.entries(diskContent(repo, local));
  return withIndex((env) => {
    git(repo, ["read-tree", head], { env });
    for (const [file] of kept) git(repo, ["update-index", "--force-remove", "--", file], { env });
    git(repo, ["update-index", "-z", "--index-info"], { env, input: kept.filter(([, item]) => item).map(([file, item]) => `${item}\t${file}\0`).join("") });
    const start = git(repo, ["write-tree"], { env }).trim();
    const applied = spawnSync("git", [...SAFE_GIT, "apply", "--cached", "--3way", "--whitespace=nowarn", "-"], { cwd: repo, env: gitEnv(env), input: patch, encoding: "utf8", maxBuffer: MAX_BUFFER });
    if (applied.status !== 0) return { conflict: `${applied.stderr || ""}${applied.stdout || ""}`.trim().slice(-2000) || gitFailure(["apply"], applied) };
    const tree = git(repo, ["write-tree"], { env }).trim();
    const changed = rawEntries(git(repo, ["diff-index", "--cached", "--raw", "-z", "--no-renames", "--no-abbrev", start], { env })).map(([file]) => file);
    const [now, then] = [start, tree].map((ref) => treeContent(repo, ref));
    const contentOf = (map) => Object.fromEntries([...new Set([...paths, ...changed])].map((file) => [file, map.get(file) ?? null]));
    return {
      start,
      tree,
      patch: git(repo, ["diff-index", "--cached", "--binary", "--no-renames", "--no-ext-diff", "--no-textconv", start], { env, encoding: "buffer" }),
      content: contentOf(then),
      before: contentOf(now),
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

// The exact bytes on disk of these paths, to notice later any change, also one that git does not see.
export const rawContent = (top, files) => Object.fromEntries(files.map((file) => [file, contentHash(top, file)]));

const written = (before, after) => Object.keys(after).filter((file) => after[file] !== before[file]);

// Files the delivery replaces whose content on disk git would not give back: a clean filter drops part of it
// (the output of a notebook, for example). Line endings do not count.
export function unfaithful(top, before, after) {
  const files = written(before, after).filter((file) => before[file]?.startsWith("100"));
  const plain = (data) => data.toString("latin1").replaceAll("\r\n", "\n");
  const found = [];
  for (let i = 0; i < files.length; i += 500) {
    const part = files.slice(i, i + 500);
    const blobs = git(top, ["hash-object", "--no-filters", "--", ...part]).trim().split("\n");
    found.push(...part.filter((file, n) => {
      const blob = before[file].split(" ")[1];
      return blobs[n] !== blob && plain(git(top, ["cat-file", "--filters", `--path=${file}`, blob], { encoding: "buffer" })) !== plain(fs.readFileSync(path.join(top, file)));
    }));
  }
  return found;
}

// Paths of the main checkout where the delivered files cannot go: changed since the patch was computed,
// below a link or a file that stays, or taken by a directory that would not be empty.
export function obstructed(top, raw, before, after) {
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
  return [...new Set([...Object.keys(raw).filter((file) => contentHash(top, file) !== raw[file]), ...differing(top, before), ...blocked])].sort();
}

// Where the delivered files wait before they enter the main checkout: in its git dir, so on its disk.
export function stagingDir(repo) {
  return path.join(git(repo, ["rev-parse", "--absolute-git-dir"]).trim(), `regente-${process.pid}-${crypto.randomBytes(3).toString("hex")}`);
}

// Copies to `staging` the files as they are in the disposable worktree, with the filters git applied there
// (Git LFS, line endings): the same bytes the criteria read.
export function stageFiles(box, staging, before, after) {
  fs.mkdirSync(staging);
  written(before, after).forEach((file, i) => {
    if (after[file]) putNew(path.join(box, file), path.join(staging, `new-${i}`));
  });
}

// Staged files that are not what the criteria checked: a process the setup left running may have changed the
// disposable worktree after the first check. The staged copy must be equal to it, and it to the delivered tree.
export function stagedDrift(box, gitDir, staging, made) {
  const { before, content: after } = made;
  const differs = written(before, after).filter((file, i) => {
    if (!after[file]) return false;
    const [a, b] = [path.join(staging, `new-${i}`), path.join(box, file)];
    const [x, y] = [lstat(a), lstat(b)];
    if (!y || x.isSymbolicLink() !== y.isSymbolicLink() || (x.mode & 0o111) !== (y.mode & 0o111)) return true;
    return x.isSymbolicLink() ? fs.readlinkSync(a) !== fs.readlinkSync(b) : spawnSync("cmp", ["-s", a, b]).status !== 0;
  });
  return [...new Set([...differs, ...boxDrift(box, gitDir, made)])].sort();
}

// Copies a file or link to a path where nothing may exist.
function putNew(from, dest) {
  if (fs.lstatSync(from).isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(from), dest);
  else fs.copyFileSync(from, dest, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE);
}

// Moves whatever is at `from` to a path where nothing may exist, whole.
function take(from, dest) {
  try {
    fs.renameSync(from, dest);
  } catch (error) {
    if (error.code !== "EXDEV") throw error;
    // The git dir is on another disk: out of its place first, so an edit saved meanwhile is not deleted.
    const near = `${from}.regente-${crypto.randomBytes(3).toString("hex")}`;
    fs.renameSync(from, near);
    putNew(near, dest);
    fs.unlinkSync(near);
  }
}

// Creates the directories above a path of the main checkout, never through a link.
function makeParents(top, file) {
  const parts = file.split("/").slice(0, -1);
  parts.forEach((_, i) => {
    const dir = path.join(top, ...parts.slice(0, i + 1));
    const stat = lstat(dir);
    if (!stat) fs.mkdirSync(dir);
    else if (!stat.isDirectory()) fail("deliver_conflict", `${parts.slice(0, i + 1).join("/")} is not a directory in the main checkout: ${file} was not written.`);
  });
}

// Puts a staged file in its place, whole, without ever replacing what someone else put there meanwhile.
function enter(from, dest) {
  if (fs.lstatSync(from).isSymbolicLink()) return fs.symlinkSync(fs.readlinkSync(from), dest);
  try {
    fs.linkSync(from, dest);
  } catch (error) {
    if (error.code === "EEXIST") throw error;
    fs.copyFileSync(from, dest, fs.constants.COPYFILE_EXCL); // Another disk, or one without hard links.
    return undefined;
  }
  return fs.unlinkSync(from);
}

// A very large file is known by its size and times: moving it changes the last two of them.
const steady = (print) => (print.startsWith("size:") ? print.split(":").slice(0, 3).join(":") : print);

// Writes the delivery to the main checkout in this process: if it dies, nothing goes on writing. Each file
// that was there first moves to `staging` and must have the bytes in `raw`: an edit made meanwhile stops the
// delivery and everything goes back. An error with `partial` means that something could not go back.
export function placeFiles(top, staging, raw, before, after) {
  const files = written(before, after);
  const undo = [];
  const at = (file) => path.join(top, file);
  const kept = (file) => `old-${files.indexOf(file)}`;
  const unchanged = (file) => {
    if (steady(contentHash(staging, kept(file))) !== steady(raw[file])) fail("deliver_conflict", `${file} changed in the main checkout during the delivery.`);
  };
  const moveAway = (file) => {
    if (!onDisk(top, file)) return;
    take(at(file), path.join(staging, kept(file)));
    undo.push(() => { makeParents(top, file); enter(path.join(staging, kept(file)), at(file)); });
    unchanged(file);
  };
  try {
    for (const file of files.filter((item) => !after[item])) {
      moveAway(file);
      for (let dir = path.dirname(file); dir !== "."; dir = path.dirname(dir)) {
        try { fs.rmdirSync(at(dir)); } catch { break; } // Not empty.
      }
    }
    files.forEach((file, i) => {
      if (!after[file]) return;
      moveAway(file);
      // Empty directories left where a file goes.
      if (lstat(at(file))?.isDirectory()) removeEmpty(at(file));
      makeParents(top, file);
      const put = steady(contentHash(staging, `new-${i}`));
      enter(path.join(staging, `new-${i}`), at(file));
      undo.push(() => {
        if (steady(contentHash(top, file)) !== put) fail("deliver_conflict", `${file} was edited after it was delivered.`);
        fs.unlinkSync(at(file));
      });
    });
    // An editor that had the file open may have written to it after it moved.
    for (const file of files) if (lstat(path.join(staging, kept(file)))) unchanged(file);
  } catch (error) {
    for (const back of undo.reverse()) {
      try { back(); } catch (failure) { error.partial = true; error.message += ` ${failure.message}`; }
    }
    throw error;
  }
}

function removeEmpty(dir) {
  for (const name of fs.readdirSync(dir)) removeEmpty(path.join(dir, name));
  fs.rmdirSync(dir);
}

// The process may have died right after it moved away a file the user had just edited: that edit is only in
// staging. It goes back if its place is free. True when one could not go back, so staging must stay.
function returnEdits(run) {
  const { staging, raw, before, after } = run.delivering;
  if (!raw || !fs.existsSync(staging)) return false;
  return written(before, after).filter((file, i) => {
    const print = contentHash(staging, `old-${i}`);
    if (print === "missing" || steady(print) === steady(raw[file])) return false;
    const top = repoTop(run.repo);
    try {
      makeParents(top, file);
      enter(path.join(staging, `old-${i}`), path.join(top, file));
      return false;
    } catch {
      return true;
    }
  }).length > 0;
}

export function dropStaging(run) {
  if (run.delivering?.staging) fs.rmSync(run.delivering.staging, { recursive: true, force: true });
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
  const { pid, stamp, box, staging, raw, before, ...delivered } = run.delivering;
  return { ...run, status: "delivered", termination: "delivered", delivered, delivering: undefined, deliver_failure: undefined };
}

// What the main checkout says about an intention without a result: the delivered run, the run as it was
// before, or null when only part of the files was written.
export function closeDelivery(run) {
  const top = repoTop(run.repo);
  const { before, after, head } = run.delivering;
  if (!differing(top, after).length) return deliveredRun(run);
  if (!differing(top, before).length) return { ...run, delivering: undefined };
  // Committed and edited again after the process died: one commit of this checkout holds the whole delivery.
  // Pieces from different commits, or from another branch, prove nothing.
  const whole = git(top, ["rev-list", "--max-count=1000", "HEAD", "--not", head]).split("\n").filter(Boolean).some((commit) => {
    const tree = treeContent(top, commit);
    return Object.keys(after).every((file) => (tree.get(file) ?? null) === after[file]);
  });
  return whole ? deliveredRun(run) : null;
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
    const kept = returnEdits(run);
    const closed = closeDelivery(run);
    if (!closed) return; // The staged originals stay.
    if (!kept) dropStaging(run);
    writeRun(repo, kept ? { ...closed, originals: run.delivering.staging } : closed);
  });
}
