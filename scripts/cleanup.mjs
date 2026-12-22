import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { gitEnv, gitOk, MAX_BUFFER, repoTop, runGit } from "./git.mjs";
import { worktreeGitProblem } from "./guard.mjs";
import { runningState, stopRun } from "./lifecycle.mjs";
import { errorResult, fail, next, step } from "./output.mjs";
import { dropBoxes, readRun, repoKey, runsFor, runWorktreesDir, withLock, writeRun } from "./state.mjs";
import { jobActive, jobsFor } from "./supervisor.mjs";
import { computeDiffHash, runLinks, SAFE_GIT, trustedGitDir, worktreeGit, worktreeStatus } from "./workspace.mjs";

// Faxina de worktrees e branches.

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

function canonicalPath(target) {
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

function pruneWorktreeMetadata(top, run) {
  const common = canonicalPath(path.resolve(top, runGit(top, ["rev-parse", "--git-common-dir"]).trim()));
  const worktreesDir = path.join(common, "worktrees");
  const gitDir = canonicalPath(trustedGitDir(run));
  if (!gitDir.startsWith(worktreesDir + path.sep)) return false;
  if (!fs.existsSync(gitDir)) return false;
  const gitdirFile = path.join(gitDir, "gitdir");
  if (!fs.existsSync(gitdirFile)) return false;
  const pointed = canonicalPath(fs.readFileSync(gitdirFile, "utf8").trim());
  const expected = canonicalPath(path.join(run.worktree, ".git"));
  if (pointed !== expected) return false;
  fs.rmSync(gitDir, { recursive: true, force: true });
  return true;
}

// Execução encerrada sem trabalho a perder: entregue pelo deliver ou recusada no finish, com a
// worktree ainda no diff entregue ou recusado e o .git dela intacto.
function settledState(run) {
  if (run.status !== "delivered" && run.verdict?.accepted !== false) return null;
  if (worktreeGitProblem(run)) return null;
  const current = computeDiffHash(run).diff_hash;
  if (run.status === "delivered" && current === run.delivered?.diff_hash) return "delivered";
  if (run.status !== "delivered" && current === run.verdict.diff_hash) return "refused";
  return null;
}

export function classifyCleanup(top, run) {
  const base = { id: run.id, status: run.status, branch: run.branch, worktree: run.worktree };
  try {
    if (runningState(run) === "active") {
      return { ...base, state: "active", safe_to_clean: false, reason: "Execução em andamento." };
    }
    if (run.status === "handoff") {
      return { ...base, state: "handoff", safe_to_clean: false, reason: "Subagente do Claude com a worktree (handoff). Rode verify quando ele terminar." };
    }
    const branchRef = run.branch ? `refs/heads/${run.branch}` : null;
    const branchExists = Boolean(branchRef && gitOk(top, ["show-ref", "--verify", "--quiet", branchRef]));
    const dirCheck = run.worktree ? pathExistsStrict(run.worktree) : { exists: false };
    if (dirCheck.exists === null) {
      return { ...base, state: "untrusted", safe_to_clean: false, branch_exists: branchExists, reason: `Pasta da worktree inacessível (${dirCheck.error?.code || "erro"}).` };
    }
    if (!dirCheck.exists) {
      if (branchExists) {
        const integration = isIntegratedInHead(top, branchRef);
        return integration.integrated
          ? { ...base, state: "missing_dir", safe_to_clean: true, branch_exists: true, branch_merged: true, merged_via: integration.via, reason: "Worktree já removida do disco e branch já está integrada em HEAD." }
          : { ...base, state: "unmerged", safe_to_clean: false, branch_exists: true, branch_merged: false, dir_exists: false, reason: "Worktree ausente, mas a branch tem commits fora do HEAD atual." };
      }
      return { ...base, state: "missing_dir", safe_to_clean: true, branch_exists: false, branch_merged: null, reason: "Worktree e branch já não existem." };
    }
    const settled = settledState(run);
    if (settled) {
      return { ...base, state: settled, safe_to_clean: true, branch_exists: branchExists,
        reason: settled === "delivered" ? "Patch aplicado no checkout principal pelo deliver; a worktree não mudou depois." : "Recusada no finish; a worktree não mudou depois." };
    }
    let dirty;
    try {
      dirty = worktreeStatus(run).trim();
    } catch {
      return { ...base, state: "untrusted", safe_to_clean: false, branch_exists: branchExists, reason: "Worktree não confiável ou corrompida; revise antes de descartar." };
    }
    if (dirty) {
      return { ...base, state: "dirty", safe_to_clean: false, branch_exists: branchExists, reason: "Worktree tem diff não entregue." };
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
        return { ...base, state: "unmerged", safe_to_clean: false, branch_exists: true, head_mismatch: true, reason: "HEAD da worktree diverge da branch esperada (detached ou outra branch)." };
      }
    }
    const refToCheck = branchExists ? branchRef : wtHead;
    const integration = isIntegratedInHead(top, refToCheck);
    if (wtHead === run.base_sha) {
      if (run.status === "prepared") {
        const createdMs = Date.parse(run.created_at || "");
        const stalePrepared = Number.isFinite(createdMs) && Date.now() - createdMs >= PREPARED_STALE_MS;
        return stalePrepared
          ? { ...base, state: "stale_prepared", safe_to_clean: false, branch_exists: branchExists, reason: "Worktree preparada há mais de 4h e nunca executada." }
          : { ...base, state: "prepared", safe_to_clean: false, branch_exists: branchExists, reason: "Worktree preparada e ainda não executada." };
      }
      return { ...base, state: "empty", safe_to_clean: true, branch_exists: branchExists, branch_merged: integration.integrated, reason: "Worktree limpa sem alterações." };
    }
    if (integration.integrated) {
      return { ...base, state: "merged", safe_to_clean: true, branch_exists: branchExists, branch_merged: true, merged_via: integration.via, reason: "Branch já integrada no HEAD atual." };
    }
    return { ...base, state: "unmerged", safe_to_clean: false, branch_exists: branchExists, branch_merged: false, reason: "Branch tem commits não integrados no HEAD atual." };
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
  // Worktree que um supervisor ainda prepara: o run só existe quando o setup termina.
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
        orphans.push({ kind: "worktree", path: wtPath, reason: "Worktree sob diretório do Regente sem execução ativa correspondente." });
      }
    }
  } catch {
    // Não derruba o inventário se git worktree list falhar.
  }
  try {
    const raw = runGit(top, ["branch", "--list", "regente/*", "--format=%(refname:short)"]);
    for (const branch of raw.split("\n").map((line) => line.trim()).filter(Boolean)) {
      if (!activeBranches.has(branch)) {
        orphans.push({ kind: "branch", branch, reason: "Branch regente/* sem execução ativa correspondente." });
      }
    }
  } catch {
    // Não derruba o inventário se git branch --list falhar.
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
        ? next("cleanup --merged --yes", "Remove, sem precisar perguntar, as worktrees entregues, recusadas, integradas ou vazias. Consulte o usuário sobre as demais.")
        : next("cleanup --list", "Mostra as worktrees e branches antigas. Consulte o usuário antes de descartar."),
    };
  } catch {
    return null;
  }
}

// A branch tem commits próprios que o HEAD não contém (nem por squash). Sem branch, nada a perder.
function branchUnmerged(top, run) {
  const ref = run.branch ? `refs/heads/${run.branch}` : null;
  if (!ref || !gitOk(top, ["show-ref", "--verify", "--quiet", ref])) return false;
  if (runGit(top, ["rev-parse", ref]).trim() === run.base_sha) return false;
  return !isIntegratedInHead(top, ref).integrated;
}

// Execuções antigas no próprio checkout (modo que saiu): a "worktree" delas é o checkout principal.
function legacyInplace(run) {
  return run.isolation === "inplace";
}

export function removeRunWorktree(top, run, { discard = false, deleteBranch = false } = {}) {
  dropBoxes(top, run.id);
  let saved = run;
  if (!legacyInplace(run)) {
    // Entregue ou recusada com o mesmo diff: a worktree e a branch não guardam nada a perder.
    const settled = Boolean(run.worktree && fs.existsSync(run.worktree) && ["delivered", "refused"].includes(classifyCleanup(top, run).state));
    // git branch -D apaga o que não foi integrado: só com --discard explícito.
    if (deleteBranch && !discard && !settled && branchUnmerged(top, run)) {
      fail("branch_unmerged", `A branch ${run.branch} tem commits que não estão no HEAD. Nada foi removido.`, { exit: 8, branch: run.branch,
        next_action: next(`cleanup --run ${run.id} --yes --delete-branch --discard`, `Mostre ao usuário os commits da branch (git log HEAD..${run.branch}); só com o ok dele para descartá-los.`) });
    }
    const dirCheck = run.worktree ? pathExistsStrict(run.worktree) : { exists: false };
    if (dirCheck.exists === null) {
      fail("worktree_unreachable", `Pasta da worktree inacessível (${dirCheck.error?.code || "erro"}).`);
    }
    if (dirCheck.exists) {
      if (settled) discard = true;
      const dirty = discard ? "" : worktreeStatus(run).trim();
      if (dirty && !discard) {
        fail("discard_required", undefined, { exit: 8, next_action: step.discard(run.id) });
      }
      for (const link of runLinks(run)) {
        const dest = path.join(run.worktree, link.rel);
        const stat = fs.lstatSync(dest, { throwIfNoEntry: false });
        // Um componente do caminho trocado por link levaria para fora da worktree (até o principal).
        const inside = stat && fs.realpathSync(path.dirname(dest)) === path.join(fs.realpathSync(run.worktree), path.dirname(link.rel));
        if (!inside) continue;
        if (stat.isSymbolicLink()) fs.unlinkSync(dest);
        // A pasta em camadas só tem links e cache local: rmSync apaga os links, não o que apontam.
        else if (link.layered && stat.isDirectory()) fs.rmSync(dest, { recursive: true, force: true });
      }
      const args = ["worktree", "remove", run.worktree];
      if (discard) args.push("--force");
      runGit(top, args);
    } else {
      pruneWorktreeMetadata(top, run);
    }
    saved = writeRun(top, { ...run, status: "cleaned", worktree_removed: true });
    if (deleteBranch && run.branch && gitOk(top, ["show-ref", "--verify", "--quiet", `refs/heads/${run.branch}`])) {
      runGit(top, ["branch", "-D", run.branch]);
      saved = writeRun(top, { ...saved, branch_deleted: true });
    } else if (deleteBranch) {
      saved = writeRun(top, { ...saved, branch_deleted: false });
    }
    return saved;
  }
  return writeRun(top, { ...run, status: "cleaned", worktree_removed: false });
}

export function cleanup(opts) {
  const repo = repoTop(path.resolve(opts.repo || process.cwd()));
  if (opts.list === true) {
    const { worktrees, safe_to_clean, needs_confirmation, orphans } = cleanupInventory(repo);
    const message = needs_confirmation.length || orphans.length
      ? "Confirme com o usuário antes de descartar worktrees não integradas ou órfãos."
      : safe_to_clean.length ? undefined : "Nenhuma worktree pendente de limpeza.";
    return { code: 0, body: { message, repo, worktrees, safe_to_clean, needs_confirmation, orphans,
      ...(safe_to_clean.length ? { next_action: next("cleanup --merged --yes", "Remove as worktrees entregues, recusadas, integradas ou vazias.") } : {}) } };
  }
  if (opts.yes !== true) fail("invalid_arguments", "cleanup exige --yes.", { flag: "--yes" });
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
        ? "Alguns itens falharam na limpeza; confira failed."
        : skipped.some((s) => !["active", "prepared", "handoff"].includes(s.state)) || orphans.length
          ? "Worktrees seguras removidas. Consulte o usuário sobre os itens restantes antes de descartar."
          : cleaned.length
            ? "Limpeza concluída."
            : "Nenhuma worktree elegível para limpeza automática.";
      return { code: 0, body: { message, repo, cleaned, skipped, failed, orphans } };
    }
    const run = readRun(repo, opts.run);
    if (runningState(run) === "active") return stopRun("run_still_running", step.wait(run.id), run);
    return { code: 0, body: { run: removeRunWorktree(repo, run, { discard: opts.discard === true, deleteBranch: opts["delete-branch"] === true }) } };
  });
}
