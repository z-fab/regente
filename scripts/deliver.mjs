import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { feedbackChecks, runCriteria } from "./acceptance.mjs";
import { sandboxFailed } from "./checks.mjs";
import { gitEnv, gitFailure, MAX_BUFFER, repoTop, runGit } from "./git.mjs";
import { guardFailed, guardStatus, snapshot, snapshotDiff } from "./guard.mjs";
import { AFTER_DELIVERY, pending, runningState, stopRun } from "./lifecycle.mjs";
import { fail, MESSAGES, step } from "./output.mjs";
import { readPlan } from "./plan.mjs";
import { onExit } from "./process.mjs";
import { dropBox, ensureDir, openBoxes, readRun, repoKey, stateRoot, updateRun, withLock, writeRun } from "./state.mjs";
import {
  assertLinkFile, assertSetupCommand, boundTo, computeDiffHash, linkDestination, makeLayeredLink, resolveSha, runLinks,
  runSetup, SAFE_GIT
} from "./workspace.mjs";

// Entrega do patch aceito no checkout principal.

// Patch do que está na pasta sobre um commit, por um índice temporário: inclui arquivos novos,
// remoções e binários, e deixa de fora os links do setup.symlink.
function patchOver(dir, base, links, gitArgs = []) {
  const indexFile = path.join(stateRoot(), "indexes", `deliver-${process.pid}-${crypto.randomBytes(3).toString("hex")}`);
  ensureDir(path.dirname(indexFile));
  const env = gitEnv({ ...process.env, GIT_INDEX_FILE: indexFile });
  const git = (args, encoding = "utf8") => {
    const result = spawnSync("git", [...SAFE_GIT, ...gitArgs, ...args], { cwd: dir, env, encoding, maxBuffer: MAX_BUFFER });
    if (result.status !== 0) fail("git_failed", gitFailure(args, result));
    return result.stdout;
  };
  try {
    git(["read-tree", base]);
    git(["add", "-A", "--", "."]);
    for (const link of links) git(["rm", "-r", "--cached", "-q", "--ignore-unmatch", "--", link.rel]);
    return git(["diff", "--cached", "--binary", base], "buffer");
  } finally {
    fs.rmSync(indexFile, { force: true });
  }
}

// A worktree descartável do deliver recebe os mesmos links e arquivos locais do prepare.
function linkBox(run, box) {
  for (const rel of run.setup_links || []) fs.copyFileSync(assertLinkFile(run.repo, rel), linkDestination(box, rel), fs.constants.COPYFILE_EXCL);
  for (const link of runLinks(run)) {
    const dest = path.join(box, link.rel);
    if (fs.lstatSync(dest, { throwIfNoEntry: false })) continue;
    ensureDir(path.dirname(dest));
    if (link.layered) makeLayeredLink(link.target, dest);
    else fs.symlinkSync(link.target, dest);
  }
}

const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");

// deliver: só para execução aceita. Numa worktree descartável no HEAD atual do checkout principal,
// aplica o patch aceito, roda o setup.command do plano e, na sandbox, os critérios; passando, aplica
// no checkout principal o resultado conferido, sem commit e sem stage. Quem commita é o coordenador.
// Sem --yes, só mostra.
export function deliver(opts) {
  const repo = repoTop(opts.repo || process.cwd());
  return withLock(repo, () => {
    const run = readRun(repo, opts.run);
    if (run.status === "delivered") return stopRun("already_delivered", step.cleanup(run.id, AFTER_DELIVERY), run);
    if (runningState(run) === "active") return stopRun("run_still_running", step.wait(run.id), run);
    const guard = guardStatus(run);
    if (!guard.ok) return guardFailed(run, guard);
    if (!run.verdict?.accepted) return stopRun("verdict_required", step.decide(run.id), run);
    const diff = computeDiffHash(run, { withPatch: true });
    if (!boundTo(run.verdict, run, diff)) {
      return { code: 8, body: { error: "diff_changed_since_acceptance", accepted: run.verdict.diff_hash, actual: diff.diff_hash, next_action: step.verify(run.id), run } };
    }
    const problem = pending(run, diff, "delivery");
    if (problem) return problem;
    if (opts.yes !== true) {
      return { code: 0, body: { applied: false, files: diff.files_changed, diff_hash: diff.diff_hash, next_action: step.deliver(run.id, "Mostre a lista de files ao usuário. Só com o ok dele para integrar.") } };
    }
    const head = resolveSha(repo, "HEAD");
    const dir = path.join(repoKey(repo).dir, "deliver");
    ensureDir(dir);
    const label = `${run.id}-${crypto.randomBytes(4).toString("hex")}`;
    const box = path.join(openBoxes(repo, run.id), label);
    const accepted = path.join(dir, `${label}.accepted.patch`);
    const tested = path.join(dir, `${label}.tested.patch`);
    const drop = () => {
      spawnSync("git", ["worktree", "remove", "--force", box], { cwd: repo, env: gitEnv(), encoding: "utf8" });
      dropBox(box);
      for (const file of [accepted, tested]) fs.rmSync(file, { force: true });
    };
    const unregister = onExit(drop);
    // O que falhou sobre o HEAD atual vai ao executor na próxima tentativa.
    const failed = (error, body, checks = []) => {
      const saved = updateRun(repo, run.id, (current) => ({ ...current, deliver_failure: { error, head, detail: body.detail, checks: feedbackChecks(run, checks) } }));
      return { code: 8, body: { error, head, ...body, next_action: step.retry(run.id, "O executor recebe o que falhou sobre o HEAD atual do repositório."), run: saved } };
    };
    try {
      fs.writeFileSync(accepted, diff.patch, { mode: 0o600 });
      runGit(repo, ["worktree", "add", "--detach", box, head]);
      const applied = spawnSync("git", [...SAFE_GIT, "apply", "--3way", "--whitespace=nowarn", accepted], { cwd: box, env: gitEnv(), encoding: "utf8" });
      if (applied.status !== 0) {
        return failed("deliver_conflict", { detail: `${applied.stderr || ""}${applied.stdout || ""}`.trim().slice(-2000),
          message: "O patch aceito não aplica limpo sobre o HEAD atual do checkout principal. Nada foi aplicado." });
      }
      linkBox(run, box);
      const result = patchOver(box, head, runLinks(run));
      // O patch entregue já está calculado: o que o setup.command gerar e os testes ocultos servem só
      // aos critérios, que rodam numa cópia.
      const { task } = readPlan({ repo, approved: run.plan_id });
      if (task.setup?.command) {
        assertSetupCommand(task.setup.command);
        const before = snapshot(repo);
        const failure = runSetup(task.setup, box) || (snapshotDiff(before, snapshot(repo)).clean ? null : "O checkout principal mudou durante o setup.command.");
        if (failure) {
          return { code: 8, body: { error: "deliver_setup_failed", head, command: task.setup.command, detail: failure, next_action: step.deliver(run.id, "Repete a entrega depois de corrigir o setup."), run } };
        }
      }
      const gitDir = runGit(box, ["rev-parse", "--absolute-git-dir"]).trim();
      const { checks, mutated } = runCriteria(run, box, { gitDir, ref: head });
      if (checks.some(sandboxFailed)) {
        return { code: 8, body: { error: "verification_unavailable", message: `${MESSAGES.verification_unavailable} Nada foi aplicado.`, checks, next_action: step.deliver(run.id, "Repete a entrega, com a permissão que faltou."), run } };
      }
      const failing = checks.filter((check) => check.exit_code !== 0);
      if (failing.length || mutated.length) {
        return failed("deliver_acceptance_failed", { failed: failing, ...(failing.length ? {} : { mutated, detail: "Os critérios mudaram arquivos do repositório enquanto rodavam." }) }, failing);
      }
      // A worktree e o checkout não podem ter mudado durante a conferência.
      if (computeDiffHash(run).diff_hash !== diff.diff_hash) return stopRun("diff_changed_since_acceptance", step.verify(run.id), run);
      if (resolveSha(repo, "HEAD") !== head) return stopRun("deliver_conflict", step.deliver(run.id, "Repete a entrega sobre o HEAD novo."), run, "O HEAD do checkout principal mudou durante a entrega. Nada foi aplicado.");
      fs.writeFileSync(tested, result, { mode: 0o600 });
      const check = spawnSync("git", [...SAFE_GIT, "apply", "--check", "--whitespace=nowarn", tested], { cwd: repo, env: gitEnv(), encoding: "utf8" });
      if (check.status !== 0) {
        return { code: 8, body: { error: "deliver_conflict", head, detail: `${check.stderr || ""}${check.stdout || ""}`.trim().slice(-2000),
          message: "O checkout principal tem mudanças locais nos caminhos do patch. Nada foi aplicado: mostre-as ao usuário.", next_action: step.deliver(run.id, "Repete a entrega depois de resolver as mudanças locais."), run } };
      }
      const apply = spawnSync("git", [...SAFE_GIT, "apply", "--whitespace=nowarn", tested], { cwd: repo, env: gitEnv(), encoding: "utf8" });
      if (apply.status !== 0) {
        return { code: 8, body: { error: "deliver_conflict", head, detail: `${apply.stderr || ""}${apply.stdout || ""}`.trim().slice(-2000),
          message: "O git apply falhou no checkout principal. Confira o git status com o usuário.", next_action: step.status(run.id), run } };
      }
      const delivered = { diff_hash: diff.diff_hash, head, patch_hash: sha256(result), files: diff.files_changed,
        checks: checks.map(({ argv, exit_code, duration_ms }) => ({ argv, exit_code, duration_ms })), at: new Date().toISOString() };
      const saved = writeRun(repo, { ...run, status: "delivered", termination: "delivered", delivered, deliver_failure: undefined });
      return { code: 0, body: { applied: true, delivered, run: { id: saved.id, status: saved.status }, next_action: step.cleanup(saved.id, AFTER_DELIVERY) } };
    } finally {
      unregister();
      drop();
    }
  });
}
