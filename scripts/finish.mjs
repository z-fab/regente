import path from "node:path";
import { classifyCleanup, removeRunWorktree } from "./cleanup.mjs";
import { repoTop } from "./git.mjs";
import { groupProblem, refuseSiblings } from "./group.mjs";
import { ackRequired, guardStatus } from "./guard.mjs";
import { AFTER_DELIVERY, independenceWarning, interruptedRun, pending, runningState, saveRunSnapshot, stopRun } from "./lifecycle.mjs";
import { fail, step } from "./output.mjs";
import { readRun, withLock } from "./state.mjs";
import { verify } from "./verify.mjs";
import { boundTo, computeDiffHash } from "./workspace.mjs";

// Veredito do coordenador.

// Faxina no mesmo passo do finish: com a entrega aplicada pelo deliver, a worktree pode sair. Sem
// --cleanup, só diz o comando.
function withCleanup(repo, run, opts, result) {
  const state = classifyCleanup(repo, run);
  if (!state.safe_to_clean || state.state !== "delivered") return result;
  if (opts.cleanup !== true) {
    result.body.cleanup = { safe: true, state: state.state, command: step.cleanup(run.id).command };
    return result;
  }
  const saved = withLock(repo, () => removeRunWorktree(repo, readRun(repo, run.id), { deleteBranch: true }));
  result.body.cleanup = { done: true, state: state.state, branch_deleted: Boolean(saved.branch_deleted) };
  result.body.message = "Entrega concluída e worktree removida. O commit no checkout principal é do coordenador.";
  delete result.body.next_action;
  return result;
}

// finish com aceite avisa quando a revisão de risk high não é de outra família.
export function finish(opts) {
  const result = finishRun(opts);
  if (opts.accepted === "yes" && result.body) {
    const run = readRun(repoTop(opts.repo || process.cwd()), opts.run);
    const warning = run.verdict?.accepted && independenceWarning(run);
    if (warning) result.body.warnings = [...(result.body.warnings || []), warning];
  }
  return result;
}

function finishRun(opts) {
  const repo = repoTop(opts.repo || process.cwd());
  if (opts.accepted !== undefined && !["yes", "no"].includes(opts.accepted)) fail("invalid_arguments", "--accepted yes ou no.", { flag: "--accepted" });
  if (opts.accepted === "no") return recordVerdict(opts);
  let run = readRun(repo, opts.run);
  if (runningState(run) === "active") return stopRun("run_still_running", step.wait(run.id), run);
  if (run.status === "cleaned") return { code: 0, body: { run, message: "Execução encerrada: a worktree já saiu." } };
  if (run.status === "delivered") {
    return withCleanup(repo, run, opts, { code: 0, body: { delivered: run.delivered, run,
      next_action: step.cleanup(run.id, AFTER_DELIVERY) } });
  }
  const diff = computeDiffHash(run);
  if (!run.verification?.passed || !boundTo(run.verification, run, diff)) {
    const result = verify(opts);
    if (result.code) return result;
    run = result.body.run;
  }
  if (opts.accepted === "yes") return recordVerdict(opts);
  if (run.verdict?.accepted && boundTo(run.verdict, run, diff)) {
    return { code: 0, body: { run, accepted: true, next_action: step.deliver(run.id) } };
  }
  const problem = pending({ ...run, review_notes: opts.notes }, diff, "verdict");
  if (problem) return problem;
  return stopRun("verdict_required", step.decide(run.id), run);
}

// Veredito do coordenador sobre o diff atual (finish --accepted). O aceite pede --ack quando o
// checkout principal mudou fora do escopo.
function recordVerdict(opts) {
  const repo = path.resolve(opts.repo || process.cwd());
  const initialRun = readRun(repo, opts.run);
  const execution = runningState(initialRun);
  const run = execution === "interrupted" ? interruptedRun(initialRun) : initialRun;
  if (execution === "active") {
    return stopRun("run_still_running", step.wait(run.id), run);
  }
  const diff = computeDiffHash(run);
  if (run.diff_hash && run.diff_hash !== diff.diff_hash) {
    return { code: 8, body: { error: "diff_changed_since_collect", expected: run.diff_hash, actual: diff.diff_hash, next_action: step.verify(run.id) } };
  }
  const accepted = opts.accepted === "yes";
  let ackHash;
  if (accepted) {
    const problem = pending({ ...run, review_notes: opts.notes }, diff, "verdict");
    if (problem) return problem;
    const blocked = groupProblem(repo, run);
    if (blocked) return blocked;
    const guard = guardStatus(run);
    const ack = ackRequired(run, guard, opts.ack);
    if (ack) return ack;
    ackHash = guard.ack_hash;
  }
  const saved = saveRunSnapshot(repo, initialRun, {
    ...run,
    diff_hash: diff.diff_hash,
    files_changed: diff.files_changed,
    // A nota da recusa vai ao executor na próxima tentativa.
    refusal: (!accepted && typeof opts.notes === "string" && opts.notes.trim()) || undefined,
    verdict: {
      accepted,
      plan_id: run.plan_id,
      base_sha: run.base_sha,
      diff_hash: diff.diff_hash,
      notes: opts.notes || "",
      ...(ackHash ? { ack_hash: ackHash } : {}),
      at: new Date().toISOString(),
    },
  });
  if (!saved) return stopRun("run_changed_since_snapshot", step.status(opts.run));
  const refused = accepted && run.group ? refuseSiblings(repo, saved) : [];
  return { code: 0, body: { run: saved, ...(refused.length ? { refused } : {}), ...(accepted
    ? { next_action: step.deliver(saved.id) }
    : { next_action: [step.retry(saved.id, "Para corrigir na mesma worktree: o executor recebe a nota da recusa."), step.cleanup(saved.id, "Para encerrar: remove a worktree e a branch recusadas.")] }) } };
}
