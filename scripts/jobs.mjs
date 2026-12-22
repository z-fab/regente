import fs from "node:fs";
import { sessionIdFrom } from "./executors.mjs";
import { interruptedRun } from "./lifecycle.mjs";
import { complete, fail, MESSAGES, next, step } from "./output.mjs";
import { dropBoxes, readRun, readText, runPath, updateRun } from "./state.mjs";
import { jobDead, killSupervised, readJob, withJobLock, writeJob } from "./supervisor.mjs";
import { computeDiffHash, removeCreatedWorktree } from "./workspace.mjs";

// Fim do registro de um supervisor: concluído, cancelado ou morto no meio.

export function finishJob(repo, job, result) {
  writeJob(repo, { ...job, state: "finished", finished_at: new Date().toISOString(), result: summarize(complete(result)) });
}

// Fecha o registro de um supervisor que já não existe (cancelado ou morto no meio) e o run dele. O
// diff parcial e a sessão ficam; uma worktree sem run, de um preparo pela metade, sai.
export function closeJob(repo, job, status) {
  dropBoxes(repo, job.id);
  let run = null;
  if (fs.existsSync(runPath(repo, job.id))) {
    run = updateRun(repo, job.id, (current) => {
      // Parou antes de reservar a execução: o run continua como a tentativa anterior o deixou.
      if (current.dispatcher_pid !== job.pid && current.status !== "prepared") return null;
      let diff = {};
      try {
        const { diff_hash, files_changed } = computeDiffHash(current);
        diff = { diff_hash, files_changed };
      } catch {
        // Worktree não confiável: a guarda explica no verify.
      }
      return { ...interruptedRun(current), status, termination: status, verdict: null, ...diff,
        session_id: sessionIdFrom(readText(current.log_stdout)) || current.session_id };
    });
  } else if (job.worktree) {
    removeCreatedWorktree(repo, job.worktree, `regente/${job.id}`);
  }
  const next_action = run
    ? [step.verify(run.id, "Aproveita o diff parcial que ficou na worktree."), step.retry(run.id), step.discard(run.id)]
    : next(`run --approved ${job.approved}`, "Parou no preparo e a worktree saiu: o mesmo plano pode ser repetido.");
  const body = { run: run || { id: job.id, status }, next_action };
  finishJob(repo, job, { code: 8, body: { error: status, message: MESSAGES[status], ...body } });
  return body;
}

// Supervisor que morreu sem fechar o registro: encerra o que sobrou dele e marca interrupted. Roda
// no começo de todo comando que recebe --run.
export function settle(repo, id) {
  if (!jobDead(readJob(repo, id))) return;
  withJobLock(repo, id, () => {
    const job = readJob(repo, id);
    if (!jobDead(job)) return;
    killSupervised(job, fs.existsSync(runPath(repo, id)) ? readRun(repo, id) : null);
    closeJob(repo, job, "interrupted");
  });
}

const WAIT_EXPIRED = 9;

// Repete `probe` até ele devolver um resultado ou o prazo do wait acabar.
export async function poll(opts, probe, expired) {
  const limit = opts["timeout-sec"] === undefined ? Infinity : Number(opts["timeout-sec"]);
  if (!(limit > 0)) fail("invalid_arguments", "--timeout-sec precisa ser um número positivo.", { flag: "--timeout-sec" });
  const deadline = Date.now() + limit * 1000;
  for (let pause = 100; ; pause = Math.min(1000, pause * 1.5)) {
    const result = probe();
    if (result) return result;
    if (Date.now() >= deadline) return { code: WAIT_EXPIRED, body: { error: "wait_timeout", message: MESSAGES.wait_timeout, ...expired() } };
    await new Promise((resolve) => setTimeout(resolve, Math.min(pause, Math.max(1, deadline - Date.now()))));
  }
}

// O histórico completo fica no estado local. Não repita snapshots e logs a cada turno.
export function summarize(result) {
  if (!result.body.run?.id) return result;
  const { main_snapshot, git_dir, symlinks, stderr_tail, verification, ...summary } = result.body.run;
  return { ...result, body: { ...result.body, run: result.body.verification || !verification ? summary : { ...summary, verification } } };
}
