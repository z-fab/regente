// Contrato de saída da CLI. Todo erro leva `error` (código estável) e `message` (texto para gente), e
// `next_action`, quando existe, é { command, why } ou uma lista deles. Quem decide algo olha o código,
// nunca o texto. Os códigos, com o que fazer em cada um, estão em skills/regente/references/errors.md.
export const MESSAGES = {
  // Uso e contrato
  unknown_command: "Comando desconhecido. Rode help para ver a lista.",
  invalid_arguments: "Argumento ausente, inválido ou incompatível com os outros.",
  invalid_contract: "O contrato da tarefa tem um campo inválido.",
  unknown_field: "O contrato tem um campo desconhecido ou que saiu.",
  invalid_config: "A config do Regente está inválida.",
  invalid_executor: "Executor inválido.",
  invalid_model: "Modelo inválido.",
  invalid_effort: "Esforço inválido.",
  executor_required: "Falta o executor: o pedido não traz um e a config não tem padrão para esta atividade.",
  executor_forbidden: "A config proíbe este executor ou modelo.",
  sensitive_file: "O arquivo parece um segredo e não é copiado nem enviado.",
  setup_command_refused: "O comando de setup contém uma operação destrutiva.",
  hidden_test_exposed: "O executor veria o teste oculto.",
  dirty_checkout: "O checkout principal tem mudanças locais dentro do escopo, e a worktree parte do HEAD.",
  // Plano e preparo
  plan_not_found: "Plano desconhecido neste repositório.",
  plan_changed: "O plano gravado mudou. Gere um novo plano.",
  new_plan_required: "Esta execução não tem um plano aprovado que sirva para continuar. Faça um novo plano.",
  approval_mismatch: "A aprovação não corresponde à proposta atual. Gere a proposta de novo e peça o ok do usuário.",
  id_in_use: "Já existe uma execução ou branch com este id.",
  base_changed: "O HEAD mudou desde o plano. Refaça o plano.",
  previous_work_pending: "Há trabalho de outro executor nesta tarefa.",
  cap_reached: "As tentativas deste task_key acabaram (max_attempts).",
  setup_failed: "O setup do plano falhou na worktree.",
  prepare_changed_main: "O preparo da worktree alterou o checkout principal.",
  // Execução
  already_running: "A execução já está rodando.",
  run_not_startable: "A execução não pode começar no estado atual.",
  write_not_allowed: "A execução não pode ser entregue ao subagente no estado atual.",
  run_not_found: "Execução não encontrada.",
  group_not_found: "Grupo não encontrado.",
  group_not_started: "Nenhum candidato do grupo pôde começar.",
  group_not_running: "Nenhum candidato do grupo está rodando.",
  job_not_found: "Job não encontrado.",
  job_exists: "Já existe um job com este id.",
  run_still_running: "A execução ainda está rodando.",
  run_not_running: "A execução não está rodando.",
  run_not_supervised: "A execução não tem supervisor para esperar.",
  run_changed_since_snapshot: "Outro comando gravou a execução ao mesmo tempo. Leia o estado de novo e repita.",
  repo_locked: "Outra operação do Regente está em andamento. Tente de novo.",
  supervisor_failed: "Não foi possível iniciar o supervisor.",
  wait_timeout: "O prazo do wait acabou e a execução continua.",
  cancel_failed: "O supervisor não encerrou.",
  cancelled: "A execução foi cancelada. O diff parcial fica na worktree.",
  interrupted: "A execução foi interrompida. O diff parcial fica na worktree.",
  timeout: "O executor passou do prazo.",
  failed: "O executor falhou.",
  permission_denied: "O executor não teve permissão para editar e não deixou diff.",
  limited: "O executor atingiu o limite de uso.",
  pool_limited: "O executor está com o limite de uso confirmado até resets_at.",
  needs_auth: "O executor precisa de login.",
  unavailable: "O executor não está disponível.",
  executor_unavailable: "A CLI do executor não está instalada.",
  model_unavailable: "O modelo não está disponível.",
  model_not_in_plan: "O modelo não está incluído no plano da conta.",
  sandbox_unverified: "O teste da sandbox do executor falhou: veja canary. Não use esse executor até resolver.",
  agent_config_changed: "A worktree tem configuração ou instrução de agente alterada. Mostre ao usuário antes de abrir com outro executor.",
  // Guarda
  guard_failed: "A guarda bloqueou: o checkout principal mudou dentro do escopo ou o git da worktree foi mexido.",
  main_in_scope: "O checkout principal mudou dentro de allowed_paths.",
  worktree_git_changed: "O .git ou o HEAD da worktree foi mexido de dentro dela.",
  worktree_modified: "A worktree mudou durante a revisão. Mostre o diff ao usuário e investigue antes de reutilizá-la.",
  worktree_unreachable: "A pasta da worktree está inacessível.",
  link_changed: "O executor trocou um link do setup.symlink. Mostre ao usuário.",
  ack_required: "O checkout principal mudou fora do escopo desde o preparo. Confira que cada item de main_changes é seu ou do usuário, e não do executor.",
  // Verificação
  execution_required: "O executor ainda não terminou uma execução.",
  collect_pending: "O diff mudou desde a última coleta.",
  empty_diff: "O diff está vazio.",
  outside_scope: "O diff tem arquivos fora de allowed_paths.",
  hidden_test_leaked: "O diff tem uma cópia de um teste oculto: o executor o leu. Mostre ao usuário e descarte a execução.",
  tests_tampered: "O diff mexe em testes do coordenador (tests.visible), que são só leitura.",
  acceptance_tampered: "O diff altera ou remove arquivos da base citados nos critérios sem que estejam em allowed_paths pelo caminho exato.",
  hidden_test_changed: "O teste oculto guardado no estado mudou. Gere um novo plano.",
  tests_run_not_verified: "A execução que escreveu os testes ainda não foi verificada.",
  no_test_files: "A execução indicada não tem arquivos de teste no diff.",
  checks_failed: "Um critério falhou.",
  acceptance_timeout: "Um critério passou do prazo.",
  verification_required: "O diff atual não foi verificado.",
  verification_mutated: "Os critérios mudaram arquivos (mutated, main_changed). Faça os testes escreverem fora do diff, numa pasta temporária ou ignorada pelo git.",
  verification_unavailable: "A sandbox do sistema não rodou os critérios. Confira a sandbox e a permissão do ambiente.",
  // Revisão
  review_required: "Falta uma revisão completa e independente do diff atual.",
  review_findings: "A revisão tem achados. Confira cada um e explique a decisão em --notes.",
  review_incomplete: "A revisão não cobriu o diff inteiro. Confira as limitações e os achados.",
  invalid_review: "O parecer não segue o schema de revisão.",
  review_invalidated: "A execução mudou durante a revisão, e o parecer não vale.",
  full_review_required: "A revisão incremental não se aplica. Faça uma revisão completa, sem --follow-up.",
  diff_changed_before_review: "O diff mudou depois que a revisão foi preparada.",
  visual_cap: "O limite de revisões visuais desta execução acabou. Mostre as imagens ao usuário.",
  // Consulta
  claude_uses_agent_tool: "Dentro do Claude Code, o Claude roda pela ferramenta Agent (subagente regente:review).",
  denied_actions: "O agy em modo plan para na primeira ação negada (comando de terminal). Repita pedindo só leitura de arquivos.",
  empty_answer: "O executor terminou sem resposta. Confira os logs e repita ou troque de modelo.",
  panel_failed: "Pelo menos uma consulta do painel falhou. Confira o error de cada resposta.",
  // Aceite, entrega e faxina
  verdict_required: "Falta aceitar o diff atual.",
  diff_changed_since_collect: "O diff mudou desde a última coleta.",
  diff_changed_since_verification: "O diff mudou depois da verificação.",
  diff_changed_since_acceptance: "A worktree mudou depois do aceite. Verifique e aceite o diff atual antes de entregar.",
  group_still_running: "Outro candidato do grupo ainda não terminou.",
  group_already_delivered: "Outro candidato do grupo já foi entregue.",
  no_eligible_candidate: "Nenhum candidato passou nos critérios. Confira os motivos no ranking.",
  already_delivered: "A execução já foi entregue.",
  deliver_conflict: "O patch aceito não aplica limpo sobre o checkout principal.",
  deliver_acceptance_failed: "Os critérios falham com o patch sobre o HEAD atual do checkout principal. Nada foi aplicado.",
  deliver_setup_failed: "O setup.command do plano falhou na worktree descartável, sobre o HEAD atual do checkout principal. Nada foi aplicado.",
  worktree_removed: "A worktree da execução já foi removida.",
  discard_required: "A worktree tem diff que não foi entregue nem recusado. Nada foi removido.",
  branch_unmerged: "A branch tem commits que não estão no HEAD. Nada foi removido.",
  // Ambiente
  not_a_repository: "O caminho não é um repositório git.",
  git_failed: "Um comando git falhou.",
  command_failed: "O comando falhou.",
  internal_error: "Erro inesperado do Regente.",
};

export class RegenteError extends Error {
  constructor(code, message, { exit = 2, ...body } = {}) {
    super(message || MESSAGES[code]);
    this.code = code;
    this.exit = exit;
    this.body = body;
  }
}

export function fail(code, message, body) {
  throw new RegenteError(code, message, body);
}

export function errorResult(error) {
  if (error instanceof RegenteError) return { code: error.exit, body: { error: error.code, message: error.message, ...error.body } };
  return { code: 2, body: { error: "internal_error", message: error?.message || String(error || "") || MESSAGES.internal_error } };
}

// Completa um resultado com falha: o código (o do run, se o comando não deu outro) e o texto dele.
export function complete({ code, body }) {
  if (!code) return { code, body };
  const ended = body.run?.termination;
  const error = body.error || (Object.hasOwn(MESSAGES, ended ?? "") ? ended : "command_failed");
  return { code, body: { ...body, error, message: body.message || MESSAGES[error] } };
}

export const quote = (value) => (/^[A-Za-z0-9_./:=@,+-]+$/.test(value) ? value : `'${String(value).replaceAll("'", "'\\''")}'`);

// O repositório do --repo recebido: entra nos comandos sugeridos, que assim valem de qualquer pasta.
let target = null;
export function commandsFor(repo) {
  target = repo;
}

export function next(command, why) {
  const [verb, ...rest] = command.split(" ");
  return { command: ["regente", verb, ...(target ? ["--repo", quote(target)] : []), ...rest].join(" "), why };
}

// Próximos passos de uma execução, usados em mais de um comando.
export const step = {
  plan: (why = "Envie o contrato por stdin e peça o ok do usuário para o plano novo.") => next("plan --task -", why),
  status: (id, why = "Mostra em que pé está a execução.") => next(`status --run ${id}`, why),
  wait: (id, why = "Espera a execução terminar e devolve o resultado dela.") => next(`wait --run ${id}`, why),
  waitGroup: (group, why = "Espera todos os candidatos e devolve o ranking.") => next(`wait --group ${group}`, why),
  verify: (id, why = "Coleta e confere o diff atual.") => next(`verify --run ${id}`, why),
  retry: (id, why = "Repete na mesma worktree, com o que falhou como feedback para o executor.") => next(`run --run ${id}`, why),
  review: (id, why = "Falta a revisão completa do diff atual.") => next(`review --run ${id}`, why),
  accept: (id, why = "Leia o diff inteiro e aceite se ele atende ao pedido.") => next(`finish --run ${id} --accepted yes`, why),
  refuse: (id, why = "Se não atende, recuse: a nota vai ao executor na próxima tentativa.") => next(`finish --run ${id} --accepted no --notes '<motivo>'`, why),
  decide: (id) => [step.accept(id), step.refuse(id)],
  deliver: (id, why = "Resuma a entrega no chat. Só com o ok do usuário para integrar: confere o patch sobre o HEAD atual e o aplica no checkout principal, sem commit.") => next(`deliver --run ${id} --yes`, why),
  cleanup: (id, why = "Remove a worktree e a branch da execução.") => next(`cleanup --run ${id} --yes --delete-branch`, why),
  discard: (id, why = "Descarta a worktree com o diff. Mostre o diff ao usuário e só rode com o ok dele.") => next(`cleanup --run ${id} --yes --discard`, why),
};
