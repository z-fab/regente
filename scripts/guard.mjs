import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { contentHash } from "./acceptance.mjs";
import { inScope } from "./checks.mjs";
import { gitEnv, repoTop, runGit } from "./git.mjs";
import { next, quote, step } from "./output.mjs";
import { assertWorktreeGit, linkPrint, porcelainZ, runLinks, worktreeGit } from "./workspace.mjs";

// Guard of the main checkout and the worktree: snapshot, comparison and acknowledgement.

// Internal snapshot of the main checkout: branch, HEAD, status, content and index of each dirty path.
export function snapshot(repo) {
  const top = repoTop(repo);
  const entries = porcelainZ(runGit(top, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]));
  // Without the content hash, a write to an already modified file would go unnoticed (it stays " M").
  const content = {};
  for (const file of entries.keys()) content[file] = contentHash(top, file);
  return { branch: runGit(top, ["rev-parse", "--abbrev-ref", "HEAD"]).trim(), head: runGit(top, ["rev-parse", "HEAD"]).trim(),
    entries: Object.fromEntries(entries), content, staged: stagedBlobs(top) };
}

// Mode and blob in the index of each staged path: a change only in the index (same disk, same "MM"
// status) also changes the snapshot.
function stagedBlobs(top) {
  const parts = runGit(top, ["diff", "--cached", "--raw", "-z", "--no-renames", "--no-abbrev", "HEAD"]).split("\0");
  const staged = {};
  for (let i = 0; i + 1 < parts.length; i += 2) {
    if (!parts[i].startsWith(":")) continue;
    const [, mode, , blob] = parts[i].slice(1).split(" ");
    staged[parts[i + 1]] = `${mode} ${blob}`;
  }
  return staged;
}

// Directories that tools of the session itself create in its directory, which is the main checkout
// (Playwright MCP writes page-*.yml and console-*.log to .playwright-mcp/). Untracked files in them
// stay out of the snapshot.
const TOOL_ARTIFACT_DIRS = [".playwright-mcp/"];

function snapshotEntries(snap) {
  const all = new Map(Object.entries(snap.entries || {}));
  for (const [file, xy] of [...all]) {
    if (xy === "??" && TOOL_ARTIFACT_DIRS.some((dir) => file.startsWith(dir))) all.delete(file);
  }
  return all;
}

// Paths that appeared, disappeared or changed (status, content or index) between two snapshots, and
// whether HEAD or the branch changed.
export function snapshotDiff(left, right) {
  const before = snapshotEntries(left);
  const after = snapshotEntries(right);
  const paths = new Set();
  for (const [file, xy] of after) {
    if (!before.has(file) || before.get(file) !== xy || left.content?.[file] !== right.content?.[file] ||
        (left.staged?.[file] || "") !== (right.staged?.[file] || "")) paths.add(file);
  }
  for (const file of before.keys()) if (!after.has(file)) paths.add(file);
  const head_changed = left.head !== right.head;
  // Switching branches at the same commit does not move HEAD, but changes what the checkout is.
  const branch_changed = Boolean(left.branch && right.branch && left.branch !== right.branch);
  return { paths: [...paths].sort(), head_changed, branch_changed, clean: !paths.size && !head_changed && !branch_changed };
}

// Dirty paths of the main checkout split by the task scope.
export function dirtySplit(repo, allowed) {
  const paths = [...snapshotEntries({ entries: Object.fromEntries(porcelainZ(runGit(repoTop(repo), ["status", "--porcelain=v1", "-z", "--untracked-files=all"]))) }).keys()];
  const in_scope = paths.filter((file) => inScope(file, allowed));
  return { in_scope, outside: paths.filter((file) => !in_scope.includes(file)) };
}

export function porcelain(repo) {
  return runGit(repo, ["status", "--porcelain=v1", "--untracked-files=all"]);
}

// The guard has a single rule. These block verify, review, acceptance and deliver:
// - the worktree .git replaced, or its HEAD off the run branch at the prepare base (commit, reset
//   or checkout done from inside the worktree);
// - a change in the main checkout, since the prepare snapshot, inside allowed_paths (disk, index or
//   untracked file).
// Any other change in the main checkout (outside the scope, HEAD moved forward, branch switch, a
// directory linked by setup.symlink) does not block: it goes to main_changes, with a hash of the set, and
// acceptance requires --ack with that hash. The hash covers the content and index of each path: if the
// set changes later, the old acknowledgement no longer counts.
export function worktreeGitProblem(run) {
  try {
    assertWorktreeGit(run);
    let ref = null;
    try {
      ref = worktreeGit(run, ["symbolic-ref", "-q", "HEAD"]).trim();
    } catch {
      ref = null;
    }
    const head = worktreeGit(run, ["rev-parse", "HEAD"]).trim();
    if ((run.branch && ref !== `refs/heads/${run.branch}`) || head !== run.base_sha) {
      return `The worktree HEAD left the prepare base (${ref || "detached"} at ${head.slice(0, 12)}): there was a commit, reset or checkout inside it.`;
    }
    return null;
  } catch (error) {
    return error.message;
  }
}

export function guardStatus(run) {
  const problem = worktreeGitProblem(run);
  if (problem) return { ok: false, worktree_trusted: false, reason: "worktree_git_changed", detail: problem, blocking: [], main_changes: [], ack_hash: null };
  const top = repoTop(run.repo);
  const current = snapshot(top);
  const diff = snapshotDiff(run.main_snapshot, current);
  // In an adjustment, the user may commit what it started from: the same mode and blob, now in HEAD and on disk,
  // with nothing else staged before that the commit would have lost.
  const started = run.follows?.base || {};
  const committed = (file) => diff.head_changed && file in started && !(file in current.entries) && (headEntry(top, file) === started[file])
    && [undefined, started[file] ?? `000000 ${"0".repeat(40)}`].includes(run.main_snapshot.staged?.[file]);
  diff.paths = diff.paths.filter((file) => !committed(file));
  const blocking = diff.paths.filter((file) => inScope(file, run.allowed_paths));
  const changes = diff.paths.filter((file) => !blocking.includes(file))
    .map((file) => ({ label: file, id: `${file}\0${contentHash(top, file)}\0${indexBlob(top, file)}` }));
  if (diff.head_changed) changes.push({ label: `HEAD ${run.main_snapshot.head.slice(0, 12)} -> ${current.head.slice(0, 12)}`, id: `HEAD\0${current.head}` });
  if (diff.branch_changed) changes.push({ label: `branch ${run.main_snapshot.branch} -> ${current.branch}`, id: `branch\0${current.branch}` });
  for (const link of runLinks(run)) {
    if (!link.print) continue;
    const now = linkPrint(link.target);
    if (now.count !== link.print.count || now.newest !== link.print.newest) {
      changes.push({ label: `${link.rel}/ (directory linked by setup.symlink)`, id: `link\0${link.rel}\0${now.count}\0${now.newest}` });
    }
  }
  const main_changes = changes.map((item) => item.label);
  const hashOf = (items) => (items.length ? crypto.createHash("sha256").update(items.map((item) => item.id).sort().join("\n")).digest("hex") : null);
  const ack_hash = hashOf(changes);
  // The same without the setup.symlink directories, which the setup.command of a delivery may write to.
  const linked = changes.filter((item) => item.id.startsWith("link\0"));
  const rest_hash = hashOf(changes.filter((item) => !linked.includes(item)));
  if (blocking.length) return { ok: false, worktree_trusted: true, reason: "main_in_scope", blocking, main_changes, ack_hash };
  return { ok: true, worktree_trusted: true, blocking: [], main_changes, ack_hash, rest_hash, linked };
}

// What changed outside the scope, for the coordinator to check before acceptance.
export function mainChangesNote(guard) {
  if (!guard?.main_changes?.length) return {};
  return { main_changes: guard.main_changes, ack_hash: guard.ack_hash,
    main_changes_hint: "The main checkout changed outside the scope since prepare. Check that the changes come from you or the user, not from the executor: acceptance requires --ack with ack_hash." };
}

// Acceptance requires --ack equal to the current hash of the set of changes outside the scope, and deliver
// requires that the acceptance acknowledged the current set. The suggested command keeps the notes given.
export function ackRequired(run, guard, given, notes) {
  if (!guard.ack_hash || given === guard.ack_hash) return null;
  return { code: 8, body: { error: "ack_required", main_changes: guard.main_changes, ack_hash: guard.ack_hash, ...(given !== undefined ? { ack_stale: true } : {}),
    next_action: next(`finish --run ${run.id} --accepted yes${typeof notes === "string" && notes ? ` --notes ${quote(notes)}` : ""} --ack ${guard.ack_hash}`, "Accepts the diff and acknowledges the changes in main_changes, after you have checked them.") } };
}

// "<mode> <blob>" of the path in HEAD, or null.
function headEntry(top, file) {
  const line = runGit(top, ["ls-tree", "-z", "HEAD", "--", `:(top,literal)${file}`]).split("\0")[0];
  const [mode, , blob] = line.split("\t")[0].split(" ");
  return line ? `${mode} ${blob}` : null;
}

// Blob of the path in the index (empty if it is not there).
function indexBlob(cwd, rel) {
  return spawnSync("git", ["rev-parse", "--verify", "-q", `:${rel}`], { cwd, env: gitEnv(), encoding: "utf8" }).stdout.trim();
}

export function guardMessage(status) {
  if (!status.worktree_trusted) return "The .git or HEAD of the worktree was changed from inside it. Do not read the diff with git: show it to the user and discard the run.";
  return "The main checkout changed inside allowed_paths since prepare (see blocking). Show the changes to the user: once undone in the main checkout, the guard passes again; otherwise, discard the run.";
}

export function guardNext(run, status) {
  return status.worktree_trusted ? step.verify(run.id, "After the change in the main checkout is undone, checks the diff again.") : step.discard(run.id);
}

export function guardFailed(run, guard, { code = 8, note = "", ...extra } = {}) {
  return { code, body: { error: "guard_failed", message: `${guardMessage(guard)}${note}`, guard, next_action: guardNext(run, guard), run, ...extra } };
}

// State of the run without the guard. It applies again when the blocking change leaves the main checkout
// (for example, the user undid the file inside the scope).
export function statusBeforeGuard(run) {
  if (run.exec_status) return { status: run.exec_status, termination: run.exec_termination || run.exec_status };
  const failed = typeof run.exit_code === "number" && run.exit_code !== 0;
  return failed ? { status: "failed", termination: "failed" } : { status: "completed", termination: "completed" };
}
