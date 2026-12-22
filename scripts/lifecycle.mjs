import fs from "node:fs";
import path from "node:path";
import { tamperError } from "./acceptance.mjs";
import { reviewRequired, scopeError } from "./checks.mjs";
import { guardFailed, guardNext, guardStatus } from "./guard.mjs";
import { INDEPENDENCE, independence } from "./models.mjs";
import { MESSAGES, next, quote, step } from "./output.mjs";
import { failedChecks } from "./prompt.mjs";
import { hash, pidAlive, runsFor, writeRun } from "./state.mjs";
import { jobActive, readJob } from "./supervisor.mjs";
import { boundTo, computeDiffHash, worktreeGit } from "./workspace.mjs";

// Situação de uma execução: o que falta, os avisos e o próximo passo.

export const MAX_ATTEMPTS = 4;

export function budget(repo, task) {
  const key = task.task_key || task.id;
  const runs = runsFor(repo).filter(r => (r.task_key || r.id) === key);
  const attempts_used = runs.reduce((n, r) => n + (r.writes_used || 0), 0);
  const max_attempts = task.max_attempts ?? MAX_ATTEMPTS;
  return { attempts_used, max_attempts, remaining: Math.max(0, max_attempts - attempts_used) };
}

export const AFTER_DELIVERY = "O patch está no checkout principal, sem commit nem stage. Confira git status e git diff e commite; depois este comando remove a worktree e a branch.";

export const weakProof = (risk) => `essa prova é mais fraca, porque quem fez a mudança escreveu também o que a confere.${risk === "high" ? " Com risk high, prefira testes seus em tests.hidden ou tests.visible, num plano novo." : ""}`;

// Avisos de uma execução: os da preparação e o dos arquivos dos critérios que o executor criou, que
// vale para o diff da última verificação.
export function authoredWarnings(run) {
  const paths = run?.verification?.authored;
  return paths ? [{ code: "acceptance_authored_by_executor", paths,
    message: `O executor criou ${paths.join(", ")}, citado nos critérios: ${weakProof(run.risk)}` }] : [];
}

export function runWarnings(run) {
  const warnings = [...(run?.warnings || []), ...authoredWarnings(run)];
  return warnings.length ? { warnings } : {};
}

// Como chamar o subagente que recebe um prompt gravado em arquivo.
export function agentCall(type, model, file) {
  return `Chame a ferramenta Agent com subagent_type ${type}${model ? ` e model ${model}` : ""}, passando o conteúdo de ${file} como prompt.`;
}

export function handoffNext(run) {
  return step.verify(run.id, `${agentCall("regente:build", run.model, run.handoff_file)} Quando o subagente terminar, rode este comando.`);
}

export function runningState(run) {
  // O supervisor ainda prepara, executa ou verifica, qualquer que seja o status já gravado.
  if (jobActive(readJob(run.repo, run.id))) return "active";
  if (run.status !== "running" && run.exec_status !== "running") return null;
  return pidAlive(run.dispatcher_pid, run.dispatcher_stamp) !== false || pidAlive(run.pid, run.pid_stamp) !== false ? "active" : "interrupted";
}

export function interruptedRun(run) {
  return {
    ...run,
    status: "interrupted",
    termination: "interrupted",
    exec_status: undefined,
    exec_termination: undefined,
    pid: null,
    dispatcher_pid: null,
  };
}

// Grava a mudança feita sobre initialRun só se ninguém gravou o run desde aquela leitura.
export function saveRunSnapshot(repo, initialRun, updatedRun) {
  try {
    return writeRun(repo, { ...updatedRun, rev: initialRun.rev });
  } catch (error) {
    if (error.code === "repo_locked" || error.code === "run_changed_since_snapshot") return null;
    throw error;
  }
}

export function stopRun(error, next_action, run, message = MESSAGES[error]) {
  return { code: 8, body: { error, message, next_action, run } };
}

export function pending(run, diff, stage) {
  if (!run.plan_id || !run.acceptance?.length) return stopRun("new_plan_required", step.plan(), run);
  if (runningState(run) === "active") return stopRun("run_still_running", step.wait(run.id), run);
  // termination diz como o executor parou; o status também conta o que a verificação achou.
  if (!run.writes_used || !(run.native || ["completed", "interrupted", "cancelled"].includes(run.termination))) {
    return stopRun("execution_required", step.retry(run.id, "Executa a tarefa na worktree já preparada."), run);
  }
  const guard = guardStatus(run);
  if (!guard.ok || run.status === "guard_failed") return guardFailed(run, guard);
  if (run.collected_hash !== diff.diff_hash) return stopRun("collect_pending", step.verify(run.id), run);
  const tampered = tamperError(run, diff);
  if (tampered) {
    const undo = step.retry(run.id, "O executor recebe a lista de files para desfazer a mudança.");
    const next_action = { hidden_test_leaked: step.discard(run.id), tests_tampered: undo,
      acceptance_tampered: [undo, next(`amend --run ${run.id} ${tampered.files.map((file) => `--allow-path ${quote(file)}`).join(" ")}`, "Se a mudança é legítima, propõe incluir o caminho exato no escopo.")] }[tampered.error];
    return { code: 8, body: { ...tampered, next_action, run } };
  }
  const scope = scopeError(run, diff.paths);
  if (scope === "empty_diff") return stopRun(scope, step.retry(run.id), run);
  if (scope) {
    const files = diff.paths.filter((file) => scopeError(run, [file]));
    return { code: 8, body: { error: scope, message: `${MESSAGES[scope]} Corrija o diff dentro do escopo aprovado ou proponha ampliá-lo.`, files, next_action: [step.verify(run.id, "Depois de tirar do diff o que está em files."),
      next(`amend --run ${run.id} ${files.map((file) => `--allow-path ${quote(file)}`).join(" ")}`, "Se esses arquivos fazem parte da tarefa, propõe ampliar o escopo.")], run } };
  }
  if (stage === "verify") return null;
  if (!run.verification?.passed || !boundTo(run.verification, run, diff)) return stopRun("verification_required", step.verify(run.id), run);
  if (reviewRequired(run, diff.paths)) {
    const latest = run.reviews?.findLast(item => item.kind !== "visual");
    // risk high pede pelo menos outro modelo; o caminho sensível sem risk high aceita qualquer nível.
    const minimum = run.risk === "high" ? "same_family_other_model" : "same_model_clean_context";
    if (!latest?.valid || latest.coverage?.status !== "complete" || !boundTo(latest, run, diff) ||
        INDEPENDENCE.indexOf(reviewLevel(run, latest)) < INDEPENDENCE.indexOf(minimum)) {
      return stopRun("review_required", step.review(run.id), run);
    }
    if (latest.findings && stage === "verdict" && !run.review_notes?.trim()) {
      return stopRun("review_findings", next(`finish --run ${run.id} --accepted yes --notes '<decisão sobre cada achado>'`, "Aceita com a explicação dos achados da última revisão."), run);
    }
  }
  return null;
}

function reviewLevel(run, review) {
  return review.independence ?? independence(run, review);
}

// Aviso quando a revisão obrigatória de risk high não é de outra família.
export function independenceWarning(run) {
  if (run.risk !== "high") return null;
  const latest = run.reviews?.findLast(item => item.kind !== "visual" && item.valid);
  if (!latest) return null;
  const level = reviewLevel(run, latest);
  return level === "cross_family" ? null
    : { code: "review_independence", independence: level, message: `A revisão de ${latest.executor}:${latest.model || "padrão"} tem independência ${level}, não cross_family: com outro harness ou família disponível, uma revisão cruzada é mais forte.` };
}

// Próximo passo de uma execução, mostrado no status. Encerrada, não tem próximo passo.
export function nextAction(run) {
  if (run.status === "cleaned") return undefined;
  if (!run.plan_id) return step.plan("Execução antiga, sem plano: confira o trabalho local e faça um plano novo.");
  if (runningState(run) === "active") return step.wait(run.id);
  if (run.status === "delivered") return step.cleanup(run.id, AFTER_DELIVERY);
  const guard = guardStatus(run);
  if (!guard.ok) return guardNext(run, guard);
  if (run.status === "handoff") return handoffNext(run);
  if (!run.writes_used) return step.retry(run.id, "Executa a tarefa na worktree já preparada.");
  if (["limited", "timeout", "cancelled"].includes(run.status) || (run.status === "failed" && run.termination !== "completed")) {
    return step.retry(run.id, "Confira o diff parcial antes de repetir na mesma worktree.");
  }
  if (run.status === "failed" && failedChecks(run).length) return step.retry(run.id);
  const diff = computeDiffHash(run);
  return pending(run, diff, "delivery")?.body.next_action ||
    (run.verdict?.accepted && boundTo(run.verdict, run, diff) ? step.deliver(run.id) : step.decide(run.id));
}

// Arquivos que um agente carrega como configuração ou instrução ao abrir a pasta: servidor MCP,
// regras, hooks. Escritos por outro agente, não podem ser abertos por um revisor com --trust.
// Sem distinção de caixa (o APFS trata .Cursor e .cursor como a mesma pasta) e com o caminho
// cru do git (-z), sem as aspas que ele põe em nome com acento.
const AGENT_CONFIG = /(^|\/)(\.cursor|\.codex|\.gemini|\.agents|\.agent|\.claude|\.vscode|\.antigravity|\.windsurf)(\/|$)|(^|\/)(\.mcp\.json|\.cursorrules|\.windsurfrules|AGENTS\.md|GEMINI\.md|CLAUDE\.md)$/i;

const isAgentConfig = (file) => AGENT_CONFIG.test(String(file).normalize("NFC"));

// Config de agente fora do git na worktree, inclusive a ignorada (.claude/settings.local.json), que
// não aparece no diff. O preparo registra a que já existia, para só a nova ou alterada contar.
export function untrackedAgentConfig(run) {
  const files = worktreeGit(run, ["ls-files", "--others", "-z"]).split("\0").filter((file) => file && isAgentConfig(file));
  return Object.fromEntries(files.map((file) => {
    const full = path.join(run.worktree, file);
    const stat = fs.lstatSync(full, { throwIfNoEntry: false });
    // Pasta aqui é repositório git aninhado: o git não a abre, então nunca conta como inalterada.
    const print = stat?.isSymbolicLink() ? `link:${fs.readlinkSync(full)}` : stat?.isFile() ? hash(fs.readFileSync(full)) : null;
    return [file, print];
  }));
}

// Config de agente que o executor criou ou alterou na worktree, pelo diff ou fora dele.
export function agentConfigChanges(run, paths) {
  const known = run.agent_config || {};
  const outside = Object.entries(untrackedAgentConfig(run)).filter(([file, print]) => print === null || known[file] !== print).map(([file]) => file);
  return [...new Set([...(paths || []).filter(isAgentConfig), ...outside].map((file) => file.normalize("NFC")))];
}
