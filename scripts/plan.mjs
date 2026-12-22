import fs from "node:fs";
import path from "node:path";
import { missingCriteria, protectedCriteria, storeTests } from "./acceptance.mjs";
import { checkTask, overlapsScope, reviewRequired } from "./checks.mjs";
import { staleWorktreesSummary } from "./cleanup.mjs";
import { loadConfig, parseSpec } from "./config.mjs";
import { chooseSpec, insideClaudeCode } from "./executors.mjs";
import { repoTop } from "./git.mjs";
import { dirtySplit } from "./guard.mjs";
import { loadTask } from "./input.mjs";
import { budget, runningState, stopRun, weakProof } from "./lifecycle.mjs";
import { fail, next, quote, step } from "./output.mjs";
import { ensureDir, hash, readRun, repoKey, runsFor, validId, withLock, writeRun } from "./state.mjs";
import { jobActive, jobsFor } from "./supervisor.mjs";
import { assertSetupCommand, computeDiffHash, contextFiles, resolveSha, submodulePaths } from "./workspace.mjs";

// Plano aprovado: contrato, avisos e ampliação de escopo.

export function amend(opts) {
  const repo = repoTop(opts.repo || process.cwd());
  return withLock(repo, () => {
    const run = readRun(repo, opts.run);
    if (!run.plan_id || !fs.existsSync(run.worktree)) return stopRun("new_plan_required", step.plan(), run);
    if (runningState(run) === "active") return stopRun("run_still_running", step.wait(run.id), run);
    const paths = [...new Set([...run.allowed_paths, ...[opts["allow-path"] ?? []].flat()])];
    if (paths.length === run.allowed_paths.length) fail("invalid_arguments", "Informe --allow-path com um caminho novo.", { flag: "--allow-path" });
    checkTask({ brief: run.brief, allowed_paths: paths, acceptance: run.acceptance, ...(run.tests?.visible.length && { tests: { visible: run.tests.visible } }) });
    if (run.tests?.hidden.some((item) => paths.some((file) => !file.endsWith("/") && overlapsScope(item.target, file)))) {
      fail("hidden_test_exposed", "--allow-path cita um teste oculto, e o executor leria esse caminho no escopo.", { flag: "--allow-path" });
    }
    const added = paths.filter((file) => !run.allowed_paths.includes(file));
    const proposal = { run: run.id, task_key: run.task_key, previous: run.allowed_paths,
      allowed_paths: paths, diff_hash: computeDiffHash(run).diff_hash };
    // Só o que o usuário aprova: a execução, o escopo novo e o diff que ele viu.
    const approval = hash({ run: run.id, allowed_paths: paths, diff_hash: proposal.diff_hash });
    if (!opts.approved) return { code: 0, body: { proposal, approval,
      next_action: next(`amend --run ${run.id} ${added.map((file) => `--allow-path ${quote(file)}`).join(" ")} --approved ${approval}`, "Só depois do ok do usuário no chat para ampliar o escopo.") } };
    if (opts.approved !== approval) return stopRun("approval_mismatch", next(`amend --run ${run.id} ${added.map((file) => `--allow-path ${quote(file)}`).join(" ")}`, "Mostra a proposta atual e o hash dela."), run);
    const amendment = { ...proposal, approval, at: new Date().toISOString() };
    const saved = writeRun(repo, { ...run, allowed_paths: paths, amendments: [...(run.amendments || []), amendment],
      verification: null, verdict: null, reviews: [],
      archived_reviews: [...(run.archived_reviews || []), ...(run.reviews || [])] });
    return { code: 0, body: { amendment, budget: budget(repo, saved), next_action: step.verify(saved.id, "O escopo mudou: a verificação e a revisão anteriores não valem.") } };
  });
}

// Pastas e arquivos do checkout que o contrato entrega ao executor: um teste oculto não pode estar ali.
function exposedPaths(repo, task, context) {
  const linked = [...(task.setup?.link || []), ...(task.setup?.symlink || [])].map((rel) => path.join(repo, String(rel)));
  return [...context.map((file) => file.real), ...linked.filter((file) => fs.existsSync(file)).map((file) => fs.realpathSync(file))];
}

function savePlan(repo, contract) {
  const id = hash(contract);
  const file = path.join(repoKey(repo).dir, "plans", id + ".json");
  ensureDir(path.dirname(file));
  fs.writeFileSync(file, JSON.stringify(contract), { mode: 0o600 });
  return id;
}

// Só no Claude pela CLI o Regente nega ao executor a leitura do estado.
function hiddenReadable(executors) {
  return [...new Set(executors)].filter((executor) => executor !== "claude" || insideClaudeCode()).map((executor) => ({ code: "hidden_tests_readable", executor,
    message: `${executor === "claude" ? "O subagente do Claude Code" : `A CLI ${executor}`} não impede a leitura do estado do Regente, onde ficam os testes ocultos. O executor não recebe o caminho, mas pode achá-los se vasculhar o disco. Apague os source depois do plan.` }));
}

export function plan(opts) {
  const { candidates, ...task } = loadTask(opts.task);
  const repo = repoTop(opts.repo || process.cwd());
  const quota = budget(repo, task);
  if (quota.remaining < (candidates?.length || 1)) {
    return { code: 3, body: { error: "cap_reached", ...quota, ...(candidates && { message: `Cada candidato gasta uma tentativa do task_key: são ${candidates.length}, e restam ${quota.remaining}.` }) } };
  }
  if (candidates && !validId(`${task.id}-a`)) fail("invalid_contract", "Com candidates, o id precisa de no máximo 39 caracteres: cada execução ganha um sufixo.", { field: "id" });
  const { config, warnings: configWarnings } = loadConfig(repo);
  const requested = candidates ? candidates.map((item) => ({ ...parseSpec(item, "candidates"), effort: task.effort })) : [task];
  const choices = requested.map((item) => chooseSpec("implement", item, config));
  const dirtyPaths = dirtySplit(repo, task.allowed_paths);
  const dirty = dirtyPaths.in_scope.length > 0;
  if (dirty && task.allow_dirty_base !== true) {
    fail("dirty_checkout", `Checkout sujo dentro do escopo da tarefa (${dirtyPaths.in_scope.slice(0, 5).join(", ")}). A worktree parte do HEAD e não veria essas mudanças. Confirme no chat se a tarefa pode usar apenas a base commitada antes de marcar allow_dirty_base.`, { paths: dirtyPaths.in_scope });
  }
  if (task.setup?.command) assertSetupCommand(task.setup.command);
  const context = contextFiles(repo, task.context_files);
  const base = resolveSha(repo, "HEAD");
  const tests = task.tests && storeTests(repo, base, task, { exposed: exposedPaths(repo, task, context) });
  const shared = { ...task, repo, base_sha: base, task_key: task.task_key ?? task.id, dirty, ...(tests && { tests: tests.tests }) };
  // Best-of-n: um contrato por candidato, com id próprio, e o do grupo, que é o aprovado.
  const contract = candidates
    ? { ...shared, group: task.id, candidates: choices.map(({ spec }, i) => {
        const id = `${task.id}-${"abc"[i]}`;
        return { id, ...spec, plan_id: savePlan(repo, { ...shared, ...spec, id, group: task.id }) };
      }) }
    : { ...shared, ...choices[0].spec };
  const id = savePlan(repo, contract);
  const stale = staleWorktreesSummary(repo);
  const outside = dirtyPaths.outside.length
    ? { dirty_outside_scope: { paths: dirtyPaths.outside.slice(0, 20), count: dirtyPaths.outside.length, note: "Fora de allowed_paths: a worktree parte do HEAD e não vê esses arquivos. Se o executor precisar de algum, commite antes ou cite no brief." } }
    : {};
  const contextSummary = context.length ? { context: { files: context.length, bytes: context.reduce((n, f) => n + f.bytes, 0), note: "Cópia somente leitura do checkout atual, feita no prepare." } } : {};
  const submodules = submodulePaths(repo);
  const warnings = [...configWarnings, ...(tests?.warnings || []),
    ...(submodules.length ? [{ code: "submodules_missing", paths: submodules, message: `O repositório tem submódulos (${submodules.join(", ")}): a worktree vem sem eles. Se a tarefa precisar desse código, use setup.command com git submodule update --init.` }] : []),
    ...(tests?.tests.hidden.length ? hiddenReadable(choices.map(({ spec }) => spec.executor)) : []),
    ...scopeOverlaps(repo, task.allowed_paths), ...unlistedCriteria(repo, base, task), ...missingFiles(repo, base, task),
    ...(candidates ? [{ code: "candidates_cost", message: `Best-of-n: ${candidates.length} executores fazem a mesma tarefa, com ${candidates.length} vezes a cota de uma execução. Diga isso ao pedir o ok.` }] : [])];
  const describe = ({ spec, why }) => ({ executor: spec.executor, model: spec.model ?? "padrão da CLI", effort: spec.effort ?? "padrão da CLI", why, family: spec.family });
  const review_required = reviewRequired(task, task.allowed_paths);
  const choice = candidates ? { candidates: choices.map((item, i) => ({ run: contract.candidates[i].id, ...describe(item) })), review_required } : { ...describe(choices[0]), review_required };
  return { code: 0, body: { plan: contract, plan_id: id, choice, ...quota, ...outside, ...contextSummary, ...(warnings.length ? { warnings } : {}), ...(stale ? { stale_worktrees: stale } : {}), next_action: next(`run --approved ${id}`, "Só depois do ok do usuário no chat para este plano.") } };
}

// Execuções do repositório ainda abertas (não limpas, entregues nem recusadas), inclusive as que o
// supervisor ainda prepara, com allowed_paths que cruzam os do plano. Só avisa.
function scopeOverlaps(repo, allowed) {
  const runs = runsFor(repo);
  const open = [...runs.filter((run) => !["cleaned", "delivered"].includes(run.status) && run.verdict?.accepted !== false),
    ...jobsFor(repo).filter((job) => jobActive(job) && !runs.some((run) => run.id === job.id))];
  return open.map((run) => ({ run: run.id, paths: allowed.filter((item) => (run.allowed_paths || []).some((other) => overlapsScope(item, other))) }))
    .filter((item) => item.paths.length)
    .map((item) => ({ code: "scope_overlap", ...item, message: `A execução ${item.run}, ainda aberta, também mexe em ${item.paths.join(", ")}.` }));
}

// Critério que cita um arquivo da base coberto só pela pasta: se o executor o mudar, o verify reprova
// com acceptance_tampered. Melhor saber antes de gastar a execução.
function unlistedCriteria(repo, base, task) {
  const paths = protectedCriteria(repo, base, task);
  return paths.length ? [{ code: "acceptance_file_not_listed", paths,
    message: `Os critérios citam ${paths.join(", ")}, que allowed_paths cobre só pela pasta: se o executor alterar ou remover um deles, o verify reprova. Se ele deve mudar o arquivo, liste o caminho exato.` }] : [];
}

// Critério que cita um arquivo que ainda não existe e que o executor pode criar.
function missingFiles(repo, base, task) {
  const paths = missingCriteria(repo, base, task);
  return paths.length ? [{ code: "acceptance_file_missing", paths,
    message: `Os critérios citam ${paths.join(", ")}, que não existe na base. Se o executor criar, ${weakProof(task.risk)}` }] : [];
}

export function readPlan(opts) {
  if (opts.task || typeof opts.approved !== "string" || !/^[a-f0-9]{64}$/.test(opts.approved)) {
    fail("invalid_arguments", "Use plan --task - e, após aprovação no chat, run --approved <plan_id>.", { flag: "--approved" });
  }
  const repo = repoTop(opts.repo || process.cwd());
  const file = path.join(repoKey(repo).dir, "plans", opts.approved + ".json");
  if (!fs.existsSync(file)) fail("plan_not_found", "Plano desconhecido neste repositório.");
  const task = JSON.parse(fs.readFileSync(file, "utf8"));
  if (hash(task) !== opts.approved || task.repo !== repo) fail("plan_changed", "Plano alterado. Gere um novo plano.");
  return { repo, task };
}
