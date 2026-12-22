# Contrato de saída e códigos de erro

Cada comando responde um JSON no stdout.

```json
{"ok": false, "error": "ack_required", "message": "O checkout principal mudou fora do escopo...", "next_action": {"command": "regente finish --repo /repo --run fix --accepted yes --ack 3f...", "why": "Aceita o diff com ciência das mudanças..."}}
```

- `ok` é `true` só com código de saída 0.
- `error` aparece só na falha e é um código estável em `snake_case`, da lista abaixo. Decida por ele, nunca pelo texto.
- `message` é o texto para gente. Pode mudar entre versões. Alguns sucessos também trazem um.
- `next_action`, quando existe, é `{command, why}` ou uma lista de alternativas nesse formato. `regente` no `command` é `node <raiz>/scripts/dispatch.mjs`; o `--repo` da chamada já vem nele. Troque o que estiver entre `<>`. Leia o `why` antes de rodar: ele diz quando o passo depende do ok do usuário ou de outra ação, como chamar o subagente.
- `detail` traz a saída crua de uma ferramenta (git, setup). Outros campos dizem o que falhou: `field` (campo do contrato ou da config), `flag`, `files`, `paths`, `options`, `resets_at`.
- `warnings` é uma lista de `{code, message, ...}` e não muda o resultado.
- O mesmo par `error` e `message` aparece em cada item que falhou dentro de `answers` (painel), `runs` e `ranking` (best-of-n) e `failed` (`cleanup --merged`).

## Códigos de saída

| Saída | Quando |
| --- | --- |
| 0 | sucesso |
| 1 | o executor ou uma consulta falhou |
| 2 | uso, contrato, config ou estado que impede começar |
| 3 | `cap_reached` |
| 4 | limite de uso |
| 5 | guarda, na execução ou na revisão |
| 6 | executor, modelo, login ou sandbox indisponível |
| 7 | `agent_config_changed` |
| 8 | a etapa não pode avançar |
| 9 | `wait_timeout` |
| 124 | `timeout` do executor |

`wait` sai com o código da execução. Quando a CLI do executor falha, `run --wait` e `wait` repassam o código de saída dela.

## Uso e contrato

| Código | O que fazer |
| --- | --- |
| `unknown_command` | Rode `help`. |
| `invalid_arguments` | Corrija a opção em `flag`. |
| `invalid_contract` | Corrija o campo em `field`. |
| `unknown_field` | Tire o campo em `field`; `removed: true` diz que ele existia e saiu. |
| `invalid_config` | Corrija `field` no arquivo `file`. |
| `invalid_executor`, `invalid_model`, `invalid_effort` | Corrija o valor em `value`. |
| `executor_required` | Escolha um de `options` ou grave padrões com `init`. |
| `executor_forbidden` | A config proíbe (`reason`, `rule`). Escolha um de `options`. |
| `sensitive_file` | Tire o arquivo do contrato ou dos anexos. |
| `setup_command_refused` | Tire a operação destrutiva do `setup.command`. |
| `hidden_test_exposed` | Mude o que faria o executor ver o teste oculto. |
| `dirty_checkout` | Há mudança local no escopo (`paths`). Commite antes ou use `allow_dirty_base` com o ok do usuário. |

## Plano e preparo

| Código | O que fazer |
| --- | --- |
| `plan_not_found`, `plan_changed`, `new_plan_required`, `base_changed` | Faça um plano novo e peça o ok. |
| `approval_mismatch` | Gere a proposta do `amend` de novo e peça o ok. |
| `id_in_use` | Use outro `id` ou retome a execução. |
| `previous_work_pending` | Retome a execução em `run` antes de trocar de executor. |
| `cap_reached` | Pare e consulte o usuário sobre `max_attempts`. |
| `setup_failed` | Corrija o `setup.command`. A worktree foi removida. |
| `prepare_changed_main` | O setup escreveu no checkout principal. Mostre ao usuário. |

## Execução

| Código | O que fazer |
| --- | --- |
| `already_running`, `run_still_running` | Espere com `wait` ou encerre com `cancel`. |
| `run_not_startable`, `write_not_allowed` | Veja o estado em `status`. |
| `run_not_found`, `group_not_found`, `job_not_found` | Confira o id e o `--repo`. |
| `job_exists` | Use outro `--job`. |
| `group_not_started` | Veja o `error` de cada item de `runs`. |
| `run_not_running`, `group_not_running` | Não há o que cancelar. |
| `run_not_supervised` | Não há o que esperar: siga o `next_action`. |
| `run_changed_since_snapshot`, `repo_locked` | Outro comando usou a execução ao mesmo tempo. Leia o estado e repita. |
| `supervisor_failed`, `cancel_failed` | Confira os processos da máquina e repita. |
| `wait_timeout` | A execução continua. Espere de novo. |
| `cancelled`, `interrupted` | O diff parcial ficou: verifique, repita ou descarte. |
| `timeout`, `failed`, `permission_denied` | Leia o log e o diff parcial antes de repetir. |
| `limited`, `pool_limited` | Espere `resets_at` ou consulte o usuário sobre outro executor. |
| `needs_auth` | Peça ao usuário para entrar na CLI. |
| `unavailable`, `executor_unavailable`, `model_unavailable`, `model_not_in_plan` | Veja o que há em `doctor` e escolha outro. |
| `sandbox_unverified` | Leia `canary` e não use o executor até o teste passar. |
| `agent_config_changed` | Mostre `files` ao usuário antes de abrir a worktree com outro executor. |

## Guarda

| Código | O que fazer |
| --- | --- |
| `guard_failed` | Leia `guard.reason`, que é um dos dois abaixo. |
| `main_in_scope` | Mostre `guard.blocking` ao usuário. Desfeita a mudança, a guarda volta a passar. |
| `worktree_git_changed` | Não leia o diff com git. Mostre ao usuário e descarte. |
| `worktree_modified` | A worktree mudou durante a revisão. Investigue antes de reutilizá-la. |
| `worktree_unreachable` | Confira a permissão da pasta. |
| `link_changed` | O executor trocou o link em `path`. Mostre ao usuário. |
| `ack_required` | Confira cada item de `main_changes` e repita com `--ack`. `ack_stale` diz que o conjunto mudou. |

## Verificação

| Código | O que fazer |
| --- | --- |
| `execution_required` | Rode a execução. |
| `collect_pending`, `verification_required` | Rode `verify`. |
| `empty_diff` | O executor não mudou nada. Repita. |
| `outside_scope` | Tire `files` do diff ou proponha `amend`. |
| `tests_tampered` | Repita: o executor recebe a lista para desfazer. |
| `acceptance_tampered` | O diff alterou ou removeu um arquivo da base citado num critério, ou trocou um link, submódulo ou arquivo que está no caminho dele. Repita ou, se a mudança é legítima, `amend` com o caminho exato. Arquivo criado numa pasta permitida não causa este erro, só o aviso `acceptance_authored_by_executor`. |
| `hidden_test_leaked` | Mostre ao usuário e descarte. |
| `hidden_test_changed` | Faça um plano novo. |
| `tests_run_not_verified`, `no_test_files` | Corrija a execução passada em `--with-tests-from`. |
| `checks_failed` | Leia `run.verification.checks` e repita. |
| `acceptance_timeout` | Resolva o que trava o critério ou divida-o. |
| `verification_mutated` | Os critérios escreveram em `mutated` ou `main_changed`. Mude o teste. |
| `verification_unavailable` | Peça a permissão que faltou à sandbox e repita. |

## Revisão e consulta

| Código | O que fazer |
| --- | --- |
| `review_required` | Rode `review` até cobrir o diff atual com a independência pedida. |
| `review_findings` | Confira os achados e aceite com `--notes`. |
| `review_incomplete` | Veja `review.coverage` e repita. |
| `invalid_review` | O parecer não segue o schema (`errors`). Repita. |
| `review_invalidated`, `diff_changed_before_review` | O diff ou o run mudou. Revise de novo. |
| `full_review_required` | Revise sem `--follow-up`. |
| `visual_cap` | Mostre as imagens ao usuário. |
| `claude_uses_agent_tool` | Use a ferramenta Agent. |
| `denied_actions` | Repita pedindo só leitura de arquivos. |
| `empty_answer` | Confira os logs e repita. |
| `panel_failed` | Veja o `error` de cada item de `answers`; as outras respostas valem. |

## Aceite, entrega e faxina

| Código | O que fazer |
| --- | --- |
| `verdict_required` | Leia o diff e decida com `finish`. |
| `diff_changed_since_collect`, `diff_changed_since_verification`, `diff_changed_since_acceptance` | Verifique e decida sobre o diff atual. |
| `group_still_running` | Espere ou encerre o outro candidato. |
| `group_already_delivered` | Recuse este candidato. |
| `no_eligible_candidate` | Leia o `ranking` e repita um candidato ou refaça o plano. |
| `already_delivered` | Só falta a faxina. |
| `deliver_conflict` | Nada foi aplicado. Siga o `next_action`. |
| `deliver_acceptance_failed` | Repita: o executor recebe o que falhou sobre o HEAD atual. |
| `deliver_setup_failed` | Corrija o setup e repita a entrega. |
| `worktree_removed` | A execução já foi encerrada. |
| `discard_required` | Mostre o diff e só descarte com o ok do usuário. |
| `branch_unmerged` | Mostre os commits de `branch` e só descarte com o ok do usuário. |

## Ambiente

| Código | O que fazer |
| --- | --- |
| `not_a_repository` | Passe em `--repo` a pasta de um repositório git. |
| `git_failed` | Leia a mensagem do git. |
| `command_failed`, `internal_error` | Falha sem código próprio. Leia `message` e o log. |

## Avisos

Vêm em `warnings` e não mudam o resultado.

- `hidden_tests_readable`: a CLI em `executor` não impede a leitura do estado, onde ficam os testes ocultos. Apague os `source` depois do `plan`; se o sigilo for essencial, use o Claude pela CLI.
- `hidden_test_in_checkout`: o `source` está no checkout principal. Tire-o de lá antes do `run`.
- `acceptance_file_not_listed`: um critério cita um arquivo da base coberto só pela pasta. Se o executor deve alterá-lo, liste o caminho exato em `allowed_paths`.
- `acceptance_file_missing`: um critério cita um arquivo que a base não tem, numa pasta que o executor pode escrever. Se ele o criar, a prova é mais fraca; em `risk: high`, prefira `tests.hidden` ou `tests.visible`.
- `acceptance_authored_by_executor`: o executor criou os arquivos de `paths`, citados nos critérios. Leia-os antes de aceitar; em `risk: high`, prefira um plano novo com `tests.hidden` ou `tests.visible`.
- `acceptance_passes_on_base`: o critério já passa sem a mudança e não prova que a tarefa foi feita.
- `scope_overlap`: outra execução aberta mexe nos mesmos caminhos.
- `submodules_missing`, `submodules_empty`: a worktree vem sem os submódulos. Se a tarefa precisar deles, inicialize-os no `setup.command`.
- `candidates_cost`: o best-of-n gasta a cota de uma execução por candidato. Diga isso ao pedir o ok.
- `default_ignored`: um padrão da config não pôde ser usado.
- `review_independence`: a revisão foi feita pela mesma família ou pelo mesmo modelo do autor.
