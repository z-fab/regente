import fs from "node:fs";
import { repoTop } from "./git.mjs";
import { guardStatus } from "./guard.mjs";
import { closeJob, poll, settle } from "./jobs.mjs";
import { handoffNext, nextAction, runningState, runWarnings, stopRun } from "./lifecycle.mjs";
import { errorResult, fail, MESSAGES, next, step } from "./output.mjs";
import { readRun, runPath, runsFor, updateRun, validId } from "./state.mjs";
import { jobActive, jobsFor, killSupervised, readJob, withJobLock } from "./supervisor.mjs";
import { boundTo, computeDiffHash } from "./workspace.mjs";

// Candidatos de um best-of-n e cancelamento.

function groupMembers(repo, group) {
  if (!validId(group)) fail("invalid_arguments", "--group exige um id válido.", { flag: "--group" });
  const ids = new Set([...jobsFor(repo), ...runsFor(repo)].filter((item) => item.group === group).map((item) => item.id));
  if (!ids.size) fail("group_not_found", `Grupo não encontrado: ${group}`, { group });
  return [...ids].sort().map((id) => {
    settle(repo, id);
    const job = readJob(repo, id);
    const run = fs.existsSync(runPath(repo, id)) ? readRun(repo, id) : null;
    const running = jobActive(job) || Boolean(run && runningState(run) === "active");
    const refused = run?.verdict?.accepted === false;
    return { id, job, run, state: running ? "running" : run?.status === "handoff" && !refused ? "handoff" : "ended" };
  });
}

// O que o ranking precisa saber de um candidato que terminou.
function candidateResult({ id, job, run }) {
  const out = (error, message = MESSAGES[error]) => ({ run: id, eligible: false, error, message });
  if (!run) return out(job?.result?.body.error || "failed", job?.result?.body.message);
  if (run.status === "cleaned") return out(run.delivered ? "already_delivered" : "worktree_removed");
  if (!run.verification?.passed) {
    const failed = run.verification?.checks.find((check) => check.exit_code !== 0);
    if (failed) return { ...out("checks_failed", `O critério ${JSON.stringify(failed.argv)} falhou${failed.hidden ? " num teste oculto" : ""}.`), criterion: failed.argv, hidden: Boolean(failed.hidden) };
    if (run.rejected) return out(run.rejected.error);
    return out(Object.hasOwn(MESSAGES, run.termination ?? "") ? run.termination : "verification_required");
  }
  try {
    const guard = guardStatus(run);
    if (!guard.ok) return out(guard.reason);
    const diff = computeDiffHash(run, { withSize: true });
    if (!boundTo(run.verification, run, diff)) return out("diff_changed_since_verification");
    return { run: id, eligible: true, lines: diff.lines, files: diff.paths.length };
  } catch (error) {
    const { body } = errorResult(error);
    return out(body.error, body.message);
  }
}

// Situação do grupo e, com todos terminados, o ranking. A escolha é do coordenador.
export function groupStatus(repo, group) {
  const members = groupMembers(repo, group);
  const runs = members.map(({ id, job, run, state }) => ({ run: id, executor: run?.executor, model: run?.model,
    status: state === "running" ? "running" : run?.status ?? job?.result?.body.run?.status ?? "failed",
    ...(state === "running" && job ? { phase: job.phase } : {}), ...(run?.termination ? { termination: run.termination } : {}),
    ...runWarnings(run), ...(run?.verdict ? { accepted: run.verdict.accepted } : {}) }));
  const body = { group, runs, done: members.every((item) => item.state === "ended") };
  if (members.some((item) => item.state === "running")) return { code: 0, body: { ...body, next_action: [step.waitGroup(group), next(`cancel --group ${group}`, "Encerra os candidatos que ainda rodam e preserva os diffs.")] } };
  const waiting = members.find((item) => item.state === "handoff");
  if (waiting) return { code: 0, body: { ...body, next_action: handoffNext(waiting.run) } };
  const ranking = rankCandidates(members.map(candidateResult));
  const eligible = ranking.filter((item) => item.eligible).map((item) => item.run);
  const chosen = members.find(({ run }) => run?.verdict?.accepted);
  const next_action = chosen ? nextAction(chosen.run)
    : eligible.length > 1 ? eligible.map((id) => step.review(id, "Mais de um candidato passou: revise cada um, leia os diffs e aceite um com finish, que recusa os demais."))
    : eligible.length ? nextAction(members.find((item) => item.id === eligible[0]).run)
    : [...members.filter((item) => item.run && !["cleaned", "delivered"].includes(item.run.status)).map((item) => step.retry(item.id)), step.plan("Ou refaça o plano, com o que o ranking mostrou.")];
  return { code: 0, body: { ...body, ranking, next_action } };
}

export async function waitGroup(repo, opts) {
  const result = await poll(opts, () => {
    const current = groupStatus(repo, opts.group);
    return current.body.runs.some((item) => item.status === "running") ? null : current;
  }, () => groupStatus(repo, opts.group).body);
  if (result.code || !result.body.done || result.body.ranking.some((item) => item.eligible)) return result;
  return { code: 8, body: { error: "no_eligible_candidate", ...result.body } };
}

// Aceitar um candidato recusa os demais. Antes, todos precisam ter terminado, e nenhum estar entregue.
export function groupProblem(repo, run) {
  if (!run.group) return null;
  const others = groupMembers(repo, run.group).filter((item) => item.id !== run.id);
  const open = others.find((item) => item.state !== "ended");
  if (open) {
    const release = open.state === "handoff" ? step.refuse(open.id, "Dispensa o candidato que espera o subagente.") : next(`cancel --run ${open.id}`, "Encerra o candidato que ainda roda.");
    return stopRun("group_still_running", [step.waitGroup(run.group), release], run);
  }
  const delivered = others.find((item) => item.run?.delivered);
  return delivered ? stopRun("group_already_delivered", step.refuse(run.id, `O candidato ${delivered.id} já foi entregue: recuse este.`), run) : null;
}

export function refuseSiblings(repo, run) {
  const refused = [];
  for (const { id, run: other } of groupMembers(repo, run.group)) {
    if (id === run.id || !other || other.status === "cleaned" || other.verdict?.accepted === false) continue;
    let diff = null;
    try {
      diff = computeDiffHash(other);
    } catch {
      // Worktree não confiável: a faxina dela pede --discard.
    }
    updateRun(repo, id, (current) => ({ ...current, ...(diff && { diff_hash: diff.diff_hash, files_changed: diff.files_changed }),
      verdict: { accepted: false, plan_id: current.plan_id, base_sha: current.base_sha, diff_hash: diff?.diff_hash ?? null,
        notes: `Recusada automaticamente: ${run.id} foi aceita no best-of-n ${run.group}.`, at: new Date().toISOString() } }));
    refused.push(id);
  }
  return refused;
}

// Encerra todos os candidatos do grupo que ainda rodam. Um que termina sozinho antes do sinal fica com
// o resultado que gravou; um handoff não tem processo e continua esperando o subagente.
function cancelGroup(repo, group) {
  const active = groupMembers(repo, group).filter((item) => item.state === "running");
  if (!active.length) return { code: 8, body: { error: "group_not_running", ...groupStatus(repo, group).body } };
  const results = active.map(({ id }) => ({ id, ...cancel({ repo, run: id }) }));
  const cancelled = results.filter((item) => item.body.cancelled).map((item) => item.id);
  const stuck = results.filter((item) => item.body.error === "cancel_failed").map((item) => item.id);
  return { code: stuck.length ? 8 : 0, body: { ...(stuck.length ? { error: "cancel_failed", failed: stuck } : {}), cancelled, ...groupStatus(repo, group).body } };
}

export function cancel(opts) {
  const repo = repoTop(opts.repo || process.cwd());
  if (opts.group !== undefined) {
    if (opts.run !== undefined) fail("invalid_arguments", "Use cancel --run <id> ou cancel --group <id>, não os dois.", { flag: "--group" });
    return cancelGroup(repo, opts.group);
  }
  return withJobLock(repo, opts.run, () => {
    const saved = () => (fs.existsSync(runPath(repo, opts.run)) ? readRun(repo, opts.run) : null);
    const idle = () => stopRun("run_not_running", step.status(opts.run), saved() || undefined);
    const job = readJob(repo, opts.run);
    if (!job) readRun(repo, opts.run);
    if (!jobActive(job)) return idle();
    killSupervised(job, saved());
    // Terminou sozinha antes do sinal: vale o resultado que ela gravou.
    const after = readJob(repo, opts.run);
    if (after.state === "finished") return idle();
    if (jobActive(after)) return stopRun("cancel_failed", step.status(opts.run), saved() || undefined);
    return { code: 0, body: { cancelled: true, ...closeJob(repo, after, "cancelled") } };
  });
}

// Ordena os candidatos de um best-of-n que terminaram: primeiro os que passaram nos critérios, do menor
// diff para o maior; depois os outros, com o motivo. Não escolhe: quem aceita é o coordenador.
export function rankCandidates(results) {
  const order = (a, b) => Number(b.eligible) - Number(a.eligible) || (a.eligible ? a.lines - b.lines || a.files - b.files : 0) || a.run.localeCompare(b.run);
  return [...results].sort(order).map((item, i) => ({ position: i + 1, ...item,
    ...(item.eligible ? { message: `Passou nos critérios com ${item.lines} linha(s) em ${item.files} arquivo(s).` } : {}) }));
}
