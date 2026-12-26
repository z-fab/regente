import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { dropStaging, lost, settleDelivery } from "./delivery.mjs";
import { gitEnv, gitOk, MAX_BUFFER, repoTop, runGit } from "./git.mjs";
import { worktreeGitProblem } from "./guard.mjs";
import { deliveryProblem, legacyInplace, runningState, stopRun } from "./lifecycle.mjs";
import { errorResult, fail, next, step } from "./output.mjs";
import { dropBoxes, readRun, repoKey, runsFor, runWorktreesDir, withLock, writeRun } from "./state.mjs";
import { jobActive, jobsFor } from "./supervisor.mjs";
import {
  canonicalPath, computeDiffHash, pruneWorktreeMetadata, removeWorktreeDir, runLinks, SAFE_GIT, worktreeGit, worktreeStatus
} from "./workspace.mjs";

// Cleanup of worktrees and branches.

const PREPARED_STALE_MS = 4 * 60 * 60 * 1000;

function pathExistsStrict(target) {
  try {
    fs.lstatSync(target);
    return { exists: true };
  } catch (error) {
    if (error?.code === "ENOENT") return { exists: false };
    return { exists: null, error };
  }
}

function isIntegratedInHead(top, ref) {
  if (gitOk(top, ["merge-base", "--is-ancestor", ref, "HEAD"])) {
    return { integrated: true, via: "ancestor" };
  }
  const merged = spawnSync("git", [...SAFE_GIT, "merge-tree", "--write-tree", "HEAD", ref], {
    cwd: top,
    env: gitEnv(),
    encoding: "utf8",
    maxBuffer: MAX_BUFFER,
  });
  if (merged.status === 0) {
    const mergeTree = (merged.stdout || "").trim().split("\n")[0]?.trim();
    const headTree = runGit(top, ["rev-parse", "HEAD^{tree}"]).trim();
    if (mergeTree && mergeTree === headTree) {
      return { integrated: true, via: "tree" };
    }
  }
  return { integrated: false, via: null };
}

// Content staged in the worktree that is not on disk: the diff does not show it, and it would be lost.
function stagedOnly(run, blobs) {
  const parts = worktreeGit(run, ["diff-index", "--cached", "--raw", "-z", "--no-renames", "--no-abbrev", run.base_sha]).split("\0");
  // The links of setup.symlink, if someone staged them: only a link to where prepare pointed it.
  const ours = (file, mode, blob) => mode === "120000" && runLinks(run).some((link) => {
    const below = path.posix.relative(link.rel, file);
    if (below.startsWith("..") || (below && !link.layered)) return false;
    return worktreeGit(run, ["cat-file", "blob", blob]) === path.join(link.target, below);
  });
  const found = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const [, mode, , blob, state] = parts[i].slice(1).split(" ");
    const file = parts[i + 1];
    if ((mode === "000000" && state !== "U") || ours(file, mode, blob)) continue;
    if (blobs[file] !== `${mode} ${blob}`) found.push(file);
  }
  return found;
}

// Submodules and nested repositories with something inside. Local changes, commits and stashes in there do not
// show in the diff, and running git in a repository the executor could write to is not safe: only the user knows.
// One in an ignored directory is not in the diff at all, so the disk is searched too.
function filledSubmodules(run, blobs) {
  const base = worktreeGit(run, ["ls-tree", "-r", "-z", run.base_sha]).split("\0").filter((line) => line.startsWith("160000 ")).map((line) => line.slice(line.indexOf("\t") + 1));
  const now = Object.keys(blobs).filter((file) => blobs[file].startsWith("160000 "));
  const nested = (dir) => fs.readdirSync(path.join(run.worktree, dir), { withFileTypes: true }).flatMap((item) => {
    const file = path.posix.join(dir, item.name);
    if (item.name === ".git") return dir === "." ? [] : [dir];
    return item.isDirectory() ? nested(file) : [];
  });
  return [...new Set([...base, ...now, ...nested(".")])].filter((file) => {
    const full = path.join(run.worktree, file);
    return fs.lstatSync(full, { throwIfNoEntry: false })?.isDirectory() && fs.readdirSync(full).length > 0;
  });
}

const named = (files) => `${files.slice(0, 5).join(", ")}${files.length > 5 ? ` and ${files.length - 5} more` : ""}`;

// Finished run: delivered by deliver or refused in finish, with the worktree still at the delivered or
// refused diff and its .git at the base. It has no work to lose if its index holds nothing else and, when
// delivered, if the delivered content still is in the main checkout or in a commit.
function settledState(top, run) {
  const delivered = run.status === "delivered";
  if ((!delivered && run.verdict?.accepted !== false) || worktreeGitProblem(run)) return null;
  const { diff_hash, blobs } = computeDiffHash(run);
  if (diff_hash !== (delivered ? run.delivered?.diff_hash : run.verdict.diff_hash)) return null;
  const staged = stagedOnly(run, blobs);
  if (staged.length) return { state: "staged_changes", safe_to_clean: false, reason: `The worktree index has content that is not on disk: ${named(staged)}.` };
  const filled = filledSubmodules(run, blobs);
  if (filled.length) return { state: "submodule_content", safe_to_clean: false, reason: `The worktree has submodules or nested repositories with files, and Regente does not check for work in them: ${named(filled)}.` };
  if (!delivered) return { state: "refused", safe_to_clean: true, reason: "Refused in finish; the worktree has not changed since." };
  // Runs delivered by an older version did not record the content: the diff of the worktree gives it.
  const content = run.delivered.after || Object.fromEntries(Object.entries(blobs).map(([file, item]) => [file, item.startsWith("000000") ? null : item]));
  const left = lost(top, content, run.delivered.head || run.base_sha);
  // An adjustment that started from this very content and was delivered replaced it on purpose.
  const later = left.length ? runsFor(top).filter((item) => item.delivered && item.follows?.chain.includes(run.id)) : [];
  const missing = left.filter((file) => !later.some((item) => item.follows.base[file] === content[file] && item.delivered.after && file in item.delivered.after));
  return missing.length
    ? { state: "delivery_lost", safe_to_clean: false, reason: `The delivered content of ${named(missing)} is no longer in the main checkout nor in a commit: this worktree may have the only copy.` }
    : { state: "delivered", safe_to_clean: true, reason: "Patch applied to the main checkout by deliver, and still there or committed; the worktree has not changed since." };
}

export function classifyCleanup(top, run) {
  const base = { id: run.id, status: run.status, branch: run.branch, worktree: run.worktree };
  try {
    if (runningState(run) === "active") {
      return { ...base, state: "active", safe_to_clean: false, reason: "Run in progress." };
    }
    if (run.status === "handoff" && run.verdict?.accepted !== false) {
      return { ...base, state: "handoff", safe_to_clean: false, reason: "A Claude subagent has the worktree (handoff). Run verify when it finishes." };
    }
    if (run.delivering) {
      return { ...base, state: "delivering", safe_to_clean: false, reason: `The delivery has not finished: status --run ${run.id} shows where it stands.` };
    }
    const branchRef = run.branch ? `refs/heads/${run.branch}` : null;
    const branchExists = Boolean(branchRef && gitOk(top, ["show-ref", "--verify", "--quiet", branchRef]));
    const dirCheck = run.worktree ? pathExistsStrict(run.worktree) : { exists: false };
    if (dirCheck.exists === null) {
      return { ...base, state: "untrusted", safe_to_clean: false, branch_exists: branchExists, reason: `Worktree directory unreachable (${dirCheck.error?.code || "error"}).` };
    }
    if (replacedByLink(run)) {
      return { ...base, state: "untrusted", safe_to_clean: false, branch_exists: branchExists, reason: "The worktree directory was replaced by a link." };
    }
    if (!dirCheck.exists) {
      if (branchExists) {
        // An adjustment starts from a commit of its own, with local changes of the user.
        const unused = run.follows && runGit(top, ["rev-parse", branchRef]).trim() === run.base_sha && !lost(top, run.follows.base, run.follows.head).length;
        const integration = unused ? { integrated: true, via: "base" } : isIntegratedInHead(top, branchRef);
        return integration.integrated
          ? { ...base, state: "missing_dir", safe_to_clean: true, branch_exists: true, branch_merged: true, merged_via: integration.via, reason: "Worktree already removed from disk and branch already integrated in HEAD." }
          : { ...base, state: "unmerged", safe_to_clean: false, branch_exists: true, branch_merged: false, dir_exists: false, reason: "Worktree missing, but the branch has commits outside the current HEAD." };
      }
      return { ...base, state: "missing_dir", safe_to_clean: true, branch_exists: false, branch_merged: null, reason: "Worktree and branch no longer exist." };
    }
    const settled = settledState(top, run);
    if (settled) return { ...base, branch_exists: branchExists, ...settled };
    let dirty;
    try {
      dirty = worktreeStatus(run).trim();
    } catch {
      return { ...base, state: "untrusted", safe_to_clean: false, branch_exists: branchExists, reason: "Worktree untrusted or corrupted; inspect it before discarding." };
    }
    if (dirty) {
      return { ...base, state: "dirty", safe_to_clean: false, branch_exists: branchExists, reason: "The worktree has an undelivered diff." };
    }
    const wtHead = worktreeGit(run, ["rev-parse", "HEAD"]).trim();
    let wtSymRef = null;
    try {
      wtSymRef = worktreeGit(run, ["symbolic-ref", "-q", "HEAD"]).trim();
    } catch {
      wtSymRef = null;
    }
    if (branchExists) {
      const branchSha = runGit(top, ["rev-parse", branchRef]).trim();
      if (wtSymRef !== branchRef || wtHead !== branchSha) {
        return { ...base, state: "unmerged", safe_to_clean: false, branch_exists: true, head_mismatch: true, reason: "The worktree HEAD differs from the expected branch (detached or another branch)." };
      }
    }
    const refToCheck = branchExists ? branchRef : wtHead;
    const integration = isIntegratedInHead(top, refToCheck);
    if (wtHead === run.base_sha) {
      if (run.status === "prepared") {
        const createdMs = Date.parse(run.created_at || "");
        const stalePrepared = Number.isFinite(createdMs) && Date.now() - createdMs >= PREPARED_STALE_MS;
        return stalePrepared
          ? { ...base, state: "stale_prepared", safe_to_clean: false, branch_exists: branchExists, reason: "Worktree prepared more than 4h ago and never run." }
          : { ...base, state: "prepared", safe_to_clean: false, branch_exists: branchExists, reason: "Worktree prepared and not run yet." };
      }
      const only = run.follows ? lost(top, run.follows.base, run.follows.head) : [];
      if (only.length) return { ...base, state: "base_lost", safe_to_clean: false, branch_exists: branchExists, reason: `The adjustment started from local changes of ${named(only)} that are no longer in the main checkout nor in a commit: this worktree may have the only copy.` };
      return { ...base, state: "empty", safe_to_clean: true, branch_exists: branchExists, branch_merged: integration.integrated, reason: "Clean worktree with no changes." };
    }
    if (integration.integrated) {
      return { ...base, state: "merged", safe_to_clean: true, branch_exists: branchExists, branch_merged: true, merged_via: integration.via, reason: "Branch already integrated in the current HEAD." };
    }
    return { ...base, state: "unmerged", safe_to_clean: false, branch_exists: branchExists, branch_merged: false, reason: "The branch has commits not integrated in the current HEAD." };
  } catch (error) {
    return { ...base, state: "error", safe_to_clean: false, reason: error.message };
  }
}

function findOrphans(top, knownRuns) {
  const orphans = [];
  const activeWorktrees = new Set(
    knownRuns
      .filter((r) => !legacyInplace(r) && r.status !== "cleaned" && r.worktree)
      .map((r) => canonicalPath(r.worktree)),
  );
  const activeBranches = new Set(
    knownRuns
      .filter((r) => !legacyInplace(r) && r.status !== "cleaned" && r.branch)
      .map((r) => r.branch),
  );
  // Worktree a supervisor is still preparing: the run exists only when the setup finishes.
  for (const job of jobsFor(top).filter(jobActive)) {
    if (job.worktree) activeWorktrees.add(canonicalPath(job.worktree));
    activeBranches.add(`regente/${job.id}`);
  }
  const topReal = canonicalPath(top);
  const repoWorktreesBase = canonicalPath(runWorktreesDir(top)) + path.sep;
  const repoAsksBase = canonicalPath(path.join(repoKey(top).dir, "asks")) + path.sep;
  try {
    const raw = runGit(top, ["worktree", "list", "--porcelain"]);
    for (const block of raw.split("\n\n")) {
      const wtLine = block.split("\n").find((line) => line.startsWith("worktree "));
      if (!wtLine) continue;
      const wtPath = canonicalPath(wtLine.slice("worktree ".length).trim());
      if (wtPath === topReal) continue;
      const isManaged = wtPath.startsWith(repoWorktreesBase) || wtPath.startsWith(repoAsksBase);
      if (isManaged && !activeWorktrees.has(wtPath)) {
        orphans.push({ kind: "worktree", path: wtPath, reason: "Worktree in the Regente directory without a matching active run." });
      }
    }
  } catch {
    // Do not break the inventory if git worktree list fails.
  }
  try {
    const raw = runGit(top, ["branch", "--list", "regente/*", "--format=%(refname:short)"]);
    for (const branch of raw.split("\n").map((line) => line.trim()).filter(Boolean)) {
      if (!activeBranches.has(branch)) {
        orphans.push({ kind: "branch", branch, reason: "Branch regente/* without a matching active run." });
      }
    }
  } catch {
    // Do not break the inventory if git branch --list fails.
  }
  return orphans;
}

function cleanupInventory(top) {
  const allRuns = runsFor(top);
  const worktrees = allRuns
    .filter((run) => !legacyInplace(run) && run.status !== "cleaned")
    .map((run) => classifyCleanup(top, run));
  const safe_to_clean = worktrees.filter((item) => item.safe_to_clean).map((item) => item.id);
  const needs_confirmation = worktrees
    .filter((item) => !item.safe_to_clean && !["active", "prepared", "handoff"].includes(item.state))
    .map((item) => item.id);
  const orphans = findOrphans(top, allRuns);
  return { worktrees, safe_to_clean, needs_confirmation, orphans };
}

export function staleWorktreesSummary(top) {
  try {
    const { safe_to_clean, needs_confirmation, orphans } = cleanupInventory(top);
    const count = safe_to_clean.length + needs_confirmation.length + orphans.length;
    if (!count) return null;
    return {
      count,
      safe_to_clean,
      needs_confirmation,
      ...(orphans.length ? { orphans_count: orphans.length } : {}),
      next_action: safe_to_clean.length
        ? next("cleanup --merged --yes", "Removes the delivered, refused, integrated or empty worktrees; no need to ask. Ask the user about the others.")
        : next("cleanup --list", "Shows the old worktrees and branches. Ask the user before discarding."),
    };
  } catch {
    return null;
  }
}

const replacedByLink = (run) => Boolean(run.worktree && fs.lstatSync(run.worktree, { throwIfNoEntry: false })?.isSymbolicLink());

// Without --discard, only what classifyCleanup considers safe goes, or a worktree that was never used.
function refuseUnsafe(run, item, deleteBranch) {
  if (item.safe_to_clean || ["prepared", "stale_prepared"].includes(item.state)) return;
  const commits = item.branch_merged === false && item.branch_exists;
  const flags = `${deleteBranch ? " --delete-branch" : ""} --discard`;
  fail(commits ? "branch_unmerged" : "discard_required", `${commits ? `Branch ${run.branch} has commits that are not in HEAD.` : item.reason} Nothing was removed.`, { exit: 8, state: item.state,
    ...(commits ? { branch: run.branch } : {}),
    next_action: next(`cleanup --run ${run.id} --yes${flags}`, commits
      ? `Show the user the branch commits (git log HEAD..${run.branch}); discard them only with their approval.`
      : "Discards the worktree with what is in it. Show it to the user and run this only with their approval.") });
}

export function removeRunWorktree(top, run, { discard = false, deleteBranch = false } = {}) {
  if (legacyInplace(run)) {
    dropBoxes(top, run.id);
    return writeRun(top, { ...run, status: "cleaned", worktree_removed: false });
  }
  const dirCheck = run.worktree ? pathExistsStrict(run.worktree) : { exists: false };
  if (dirCheck.exists === null) {
    fail("worktree_unreachable", `Worktree directory unreachable (${dirCheck.error?.code || "error"}).`);
  }
  if (replacedByLink(run)) {
    fail("worktree_replaced", `${run.worktree} is now a link to ${fs.readlinkSync(run.worktree)}. Nothing was removed.`, { exit: 8, path: run.worktree,
      next_action: step.cleanup(run.id, "Show it to the user. Only after they delete the link by hand: closes the run.") });
  }
  const item = discard ? null : classifyCleanup(top, run);
  if (item) refuseUnsafe(run, item, deleteBranch);
  dropBoxes(top, run.id);
  if (dirCheck.exists) {
    for (const link of runLinks(run)) {
      const dest = path.join(run.worktree, link.rel);
      const stat = fs.lstatSync(dest, { throwIfNoEntry: false });
      // A path component replaced by a link would lead outside the worktree (as far as the main checkout).
      const inside = stat && fs.realpathSync(path.dirname(dest)) === path.join(fs.realpathSync(run.worktree), path.dirname(link.rel));
      if (!inside) continue;
      if (stat.isSymbolicLink()) fs.unlinkSync(dest);
      // The layered directory has only links and local cache: rmSync deletes the links, not their targets.
      else if (link.layered && stat.isDirectory()) fs.rmSync(dest, { recursive: true, force: true });
    }
    // With --discard it goes even if the executor broke its .git; otherwise git still checks it is clean.
    if (discard) removeWorktreeDir(top, run.worktree);
    else runGit(top, ["worktree", "remove", run.worktree, ...(["delivered", "refused"].includes(item.state) ? ["--force"] : [])]);
  } else {
    pruneWorktreeMetadata(top, run.worktree);
  }
  dropStaging(run);
  let saved = writeRun(top, { ...run, status: "cleaned", worktree_removed: true, delivering: undefined });
  if (deleteBranch) {
    const exists = Boolean(run.branch) && gitOk(top, ["show-ref", "--verify", "--quiet", `refs/heads/${run.branch}`]);
    if (exists) runGit(top, ["branch", "-D", run.branch]);
    saved = writeRun(top, { ...saved, branch_deleted: exists });
  }
  return saved;
}

export function cleanup(opts) {
  const repo = repoTop(path.resolve(opts.repo || process.cwd()));
  if (opts.list === true) {
    const { worktrees, safe_to_clean, needs_confirmation, orphans } = cleanupInventory(repo);
    const message = needs_confirmation.length || orphans.length
      ? "Confirm with the user before discarding unmerged worktrees or orphans."
      : safe_to_clean.length ? undefined : "No worktree waiting for cleanup.";
    return { code: 0, body: { message, repo, worktrees, safe_to_clean, needs_confirmation, orphans,
      ...(safe_to_clean.length ? { next_action: next("cleanup --merged --yes", "Removes the delivered, refused, integrated or empty worktrees.") } : {}) } };
  }
  if (opts.yes !== true) fail("invalid_arguments", "cleanup requires --yes.", { flag: "--yes" });
  if (opts.merged === true) for (const run of runsFor(repo).filter((item) => item.delivering)) settleDelivery(repo, run.id);
  return withLock(repo, () => {
    if (opts.merged === true) {
      const { worktrees, orphans } = cleanupInventory(repo);
      const cleaned = [];
      const skipped = [];
      const failed = [];
      for (const item of worktrees) {
        if (!item.safe_to_clean) {
          skipped.push({ id: item.id, state: item.state, reason: item.reason });
          continue;
        }
        try {
          const run = readRun(repo, item.id);
          const saved = removeRunWorktree(repo, run, { discard: false, deleteBranch: true });
          cleaned.push({ id: saved.id, state: item.state, branch_deleted: Boolean(saved.branch_deleted) });
        } catch (error) {
          const { error: reason, message } = errorResult(error).body;
          failed.push({ id: item.id, state: item.state, error: reason, message });
        }
      }
      const message = failed.length
        ? "Some items failed to clean up; check failed."
        : skipped.some((s) => !["active", "prepared", "handoff"].includes(s.state)) || orphans.length
          ? "Safe worktrees removed. Ask the user about the remaining items before discarding."
          : cleaned.length
            ? "Cleanup finished."
            : "No worktree eligible for automatic cleanup.";
      return { code: 0, body: { message, repo, cleaned, skipped, failed, orphans } };
    }
    const run = readRun(repo, opts.run);
    if (runningState(run) === "active") return stopRun("run_still_running", step.wait(run.id), run);
    // A delivery that stopped halfway can be given up with --discard: what it wrote stays in the main checkout.
    const delivery = deliveryProblem(run);
    if (delivery && !(delivery.body.error === "delivery_incomplete" && opts.discard === true)) return delivery;
    return { code: 0, body: { run: removeRunWorktree(repo, run, { discard: opts.discard === true, deleteBranch: opts["delete-branch"] === true }) } };
  });
}
