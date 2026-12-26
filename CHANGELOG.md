# Changelog

## 1.2.1 — 2026-12-26

### Changed
- With kondo, the command that `deliver --yes` returns names the files that the runs of the card delivered (`--file`, kondo 3.4.0), so that other work in the same folder does not undo the delivery.

## 1.2.0 — 2026-12-26

### Added
- Adjust a delivery without committing it first: a contract with `follows` starts from the main checkout as it is now, with the user's own edits, and inherits the contract of the delivered run. Only the adjustment is reviewed and delivered; the criteria run on everything together.
- `plan` lists what the user changed since the delivery (`follows.user_changes`) and what needs a new approval (`follows.approval_needed`). When nothing does, the user's request is the approval.

### Fixed
- `deliver` and `cleanup` read a file name with a tab whole.

## 1.1.1 — 2026-12-26

### Fixed
- The findings of every review of the current diff stay open until the acceptance explains them. A review recorded with `--record` (Claude inside Claude Code), or one repeated later, hid the findings of the others.

## 1.1.0 — 2026-12-26

### Changed
- The coordinator delivers an accepted run to the main checkout in the same turn, without asking again. The approval of the plan covers it, and the patch stays uncommitted for the user to review. Commit, push, deploy and `--setup-after-patch` still need the user's ok.
- With kondo, `deliver --yes` returns the command that moves the card to review, and the skill tells the coordinator to do it in the same turn.

### Added
- `--version`, and the version in `doctor`.

### Fixed
- Reviews of the same diff can run at the same time. The one that ended last was refused with `review_invalidated`; now all are kept and their findings are open together.
- `plan` refuses a `setup.command` that is not text. A list was accepted and failed only in the run.
- Reviewers are told that not running the code is not a limitation. Declaring it made a complete review come back as `review_incomplete`.

## 1.0.0 — 2026-12-22

### Breaking
- The skill, messages, prompts and documentation are in English. The coordinator still talks to the user in their language.
- No routing: the executor comes from the contract or from the config's `implement` default, and without either `plan` stops with `executor_required`. Without `model` or `effort`, the CLI's own default applies.
- Every error has `error` (a stable code) and `message`; `hint` and `fix` are gone. `next_action` is `{command, why}` or a list of them, with the full command. `warnings` is a list of `{code, message, ...}`. Codes are in `references/errors.md`.
- `run` returns at once and a detached supervisor does the work. Use `run --wait` or `wait` for the result.
- `deliver` applies the accepted patch to the main checkout with no commit and no staging. `merge-check`, `deliver --copy` and the commit in the worktree are gone.
- Contract fields removed, each with a clear error: `role`, `profile`, `isolation`, `confirm_inplace`, `base_sha`, `repo`, `brief_path`, `guard_ignore` and `guard_tolerate`. Unknown fields are refused. The `inplace` mode is gone.
- Commands removed: `probe`, `models`, `stats`, `shot`, `verdict` (use `finish --accepted yes|no`), `resume`, `prepare`, `start`, `collect`, `note-write`, `extend`, `guard-rebase`, `guard-snapshot` and `guard-check`. Options removed: `amend --extra-write`, `ask --text-only`, `--panel 2|3`, `--retry-quota`, `--tolerated` and `--authorized`.
- Roles are only `build` and `review`, with no fixed model. `ui`, `polish` and `explore` are gone.
- In handoffs, `prompt_file` and `record_file` replace `handoff_file` and `record_command`.

### Added
- `init` and a config with allowed harnesses, `never` rules and defaults per activity. A `.regente.json` in the repository can only restrict it.
- `doctor` finds the installed CLIs, their models and families, the sandbox tests (executors and criteria) and confirmed usage limits. It replaces `probe` and `models`. `doctor` and `init` also work outside a git repository.
- `wait`, `cancel` and `status` with the phase, last line and times. An interrupted or cancelled run keeps its diff.
- A retry sends the executor the failed criteria, the rejection note, the `deliver` failure and the open findings, and resumes its session when the CLI allows it.
- Coordinator tests: `tests.visible` (read-only) and `tests.hidden` (not given to the executor). `verify --with-tests-from <run>` uses tests written by another run.
- Baseline: the criteria run on the base before the executor, and `acceptance_passes_on_base` names those that already pass.
- Best-of-n: `candidates` runs the same contract with two or three executors. `wait`, `status` and `cancel` accept `--group`, and accepting one candidate rejects the others.
- `max_attempts` per `task_key`, from 1 to 20.
- `plan` warnings: `scope_overlap`, `submodules_missing`, `acceptance_file_not_listed`, `acceptance_file_missing` `hidden_tests_readable`, `hidden_test_not_cited`, `provider_from_repo`, `effort_assumed` and `effort_ignored`. Files cited in the criteria and created by the executor give `acceptance_authored_by_executor`. A diff in the path of a hidden test gives `hidden_test_masks_diff`.
- Inside Claude Code, runs and reviews by Claude go through subagents, and `review --record`, with the `--diff-hash` of the handoff, registers the review.
- Guides in `references/`: contract, review, config, best-of-n, property testing and errors.
- A logo, used in the README and in the Codex and Cursor plugin lists.

### Changed
- One guard rule: a change in the main checkout inside `allowed_paths`, or in the worktree's git, blocks. Any other change is listed in `main_changes` and accepting needs `--ack <hash>`.
- `deliver` checks the patch on the current HEAD in a disposable worktree, with the plan's setup and the criteria, before it applies it.
- One harness is enough: `review` and `ask` accept the author's executor with another model. Reviews record their independence, and `risk: high` requires at least another model.
- `ask --panel` takes an explicit list of `executor:model`. A change in the main checkout during a question no longer fails the answer.
- Only a usage limit confirmed by the CLI with a reset time blocks an executor.
- A run's `status` becomes `verified` or `failed` after verification. `termination` keeps how the executor stopped.
- `cleanup` removes delivered and rejected runs without `--discard`. A run with a diff that was not delivered needs it.
- Kondo is optional: Regente no longer imports the neighboring plugin and only suggests commands.
- `dispatch.mjs` was split into modules.

### Fixed
- `deliver` copies to the main checkout the files the criteria ran on, instead of running `git apply` there. Git LFS and converted line endings work, local changes in the same files are checked together with the patch, and nothing goes on writing if Regente dies. An edit made while it writes stops the delivery and is kept, and content that a git filter drops is not replaced.
- The criteria always run in a disposable copy, so they no longer write over work that exists only in the worktree.
- A diff that changes a submodule fails with `submodule_changed` instead of being reported as delivered. `cleanup` keeps a worktree with files in a submodule or in a nested repository, also an ignored one (`submodule_content`).
- A diff that touches the place of a hidden test must pass the criteria without it too. A criterion that makes a file executable gives `verification_mutated`.
- Replacing a folder with a file no longer breaks `verify`.
- A review by the model that made the change, with `risk: high`, suggests another model instead of the same review again.
- A failed criterion keeps the end of both stdout and stderr. A warning on stderr used to hide the failure printed on stdout.
- An executor that exits without reading its input no longer ends the supervisor: the run reports the real error instead of `interrupted`.
- `deliver` records its intention before it writes to the main checkout. A command that changes the run meanwhile stops the delivery before anything is applied, and one that died midway is recognized as delivered, cleared, or reported with its files (`delivery_incomplete`).
- `deliver` checks the guard and the `--ack` again right before it applies, applies exactly what the criteria checked, and does not hold the repository during the setup and the criteria.
- `cleanup` keeps a delivered worktree whose content is no longer in the main checkout nor in a commit (`delivery_lost`) and content that is only in the index (`staged_changes`). `cleanup --run` follows the same rule as `--merged`.
- `cleanup` removes nothing through a worktree folder replaced by a link (`worktree_replaced`), and `cleanup --discard` works on a worktree with a broken `.git`. A failed preparation no longer runs `git worktree prune` on the whole repository.
- Old `inplace` runs can only be shown and cleaned up.
- Best-of-n accepts a single candidate (`group_already_accepted`), and the automatic refusal of the others does not cover work done after their verification.
- The diff of a run that ended in `timeout`, `failed`, `limited`, `needs_auth` or `unavailable` can be verified, and `next_action` no longer suggests `run` when it would be refused.
- `ack_required` keeps the `--notes` in the suggested command.
- `cleanup --delete-branch` no longer deletes a branch with commits outside HEAD (`branch_unmerged`).
- The reviewer opens a disposable copy made by git and never the executor's worktree. Agent configuration the diff changes is left out of the copy, and no longer blocks acceptance with `risk: high`.
- A retry finds changed agent configuration on the disk, also when it is ignored by git, in a nested repository or behind a link.
- An unknown model no longer counts as another model in a review.
- `verify --with-tests-from` no longer replaces a hidden test of the plan or of another run.
- `ask --attach` no longer writes through a link in the commit.
- A background process that a criterion was starting when it ended no longer survives the round.
- Large JSON answers are no longer cut when the reader is slow.
- On Linux, processes are identified by `/proc`, and one that cannot be confirmed gets no signal.
- Concurrent writes to a run no longer overwrite each other (`run_changed_since_snapshot`).
- Verification, review and verdict are tied to the plan, the base and the diff.
- The guard sees staged-only changes and a branch switch on the same commit.
- `cleanup --list` finds orphan worktrees again, and an interrupted `ask` removes its worktree.
- A slow criterion gives `acceptance_timeout`, `verification_mutated` lists the changed files, and an empty answer gives `empty_answer`.
- Sensitive files are recognized by name, not by a piece of the path.
- `-max` in a model id is no longer read as effort.
- On Linux, a zombie process counts as ended.

### Security
- In `deliver`, `setup.command` runs before the patch, so it no longer executes the executor's code outside the sandbox. `--setup-after-patch` brings the old order back, with the user's ok.
- The criteria's sandbox cannot read Regente's state, other worktrees, other copies or the sources of hidden tests. On macOS, with hidden tests, it also closes shared memory, preferences, the clipboard and the process list.
- The copies used by the criteria are in a private folder next to the state, and only the output of a round without hidden tests can reach the executor.
- The process group of each criterion is killed at the end, even if Regente dies.
- A diff that changes a visible test, copies a hidden one, or changes a base file cited in a criterion fails (`tests_tampered`, `hidden_test_leaked`, `acceptance_tampered`).
- Agent configuration created by the executor, even if git ignores it, never reaches the reviewer and blocks a retry.
- `setup.link` only copies files that git ignores, and never overwrites.

## 0.11.1 — 2026-12-20

- Os modelos do Codex vêm do catálogo da conta (`~/.codex/models_cache.json`, ou `$CODEX_HOME`), sem os ocultos, em vez de uma lista fixa. A lista fixa da 0.11.0 levava `astra` ao `gpt-6.2-astra` mesmo com o 6.3 disponível. Sem o catálogo, a reserva já traz o `gpt-6.3-astra`.
- O apelido aponta para o modelo mais novo da família em cada executor (`latest: true` no `models`). Os anteriores seguem disponíveis pelo id completo, como `--executor codex --model gpt-6.2-astra`.

## 0.11.0 — 2026-12-16

### Aceite e guarda
- Quando a guarda tolerou mudanças em `.kondo/cards/`, `.kondo/refs/` ou `.kondo/.cache/` durante a execução, `verdict`, `finish`, `merge-check` e `deliver` param com `tolerated_ack_required` e a lista. O coordenador confere que foi ele ou o usuário quem escreveu e repete com `--tolerated <hash>`. O hash é do conteúdo atual, incluindo o índice: se essas mudanças mudarem, a ciência é pedida de novo, mesmo depois de um avanço autorizado ou de uma entrega por cópia. A verificação não é zerada.

### Contexto e entrega sem commit
- `context_files` no contrato: arquivos ou pastas do checkout principal (com mudanças não commitadas) vão como cópia somente leitura para uma pasta fora da worktree, citada no prompt e passada em `--add-dir` ao Claude e ao Antigravity. Recusa `.git`, arquivo sensível, link para fora do repositório e mais de 5 MB.
- `deliver --run <id> --copy [--yes]`: entrega sem commit. Exige o veredito aceito e a verificação no diff atual. Copia os arquivos para o checkout principal e refaz o retrato da guarda. Recusa remoção, link, destino fora do repositório e destino que não está como na base (conteúdo, índice, permissão ou arquivo ignorado do usuário). Copia para temporários e confere que o diff e cada arquivo continuam os aceitos antes de instalar. O retrato só é refeito se o checkout mudou apenas nos caminhos entregues; senão sai `main_changed_during_delivery` e a guarda segue reprovando. Uma parada no meio sai como `delivery_partial` com a lista do que foi copiado. Sem `--yes`, só mostra a lista.

### Faxina
- `finish` reconhece a entrega integrada no HEAD ou copiada e diz o comando de limpeza. Com `--cleanup`, remove a worktree e a branch no mesmo passo.
- `cleanup` trata a entrega copiada e intacta como segura para remover, sem `--discard`: o diff é o entregue, os arquivos no checkout continuam iguais, o HEAD é o da entrega e nada fica só no índice da worktree. Se um arquivo entregue mudou no checkout, `finish` devolve `delivered_changed`.

### Modelos
- Novo comando `models`: lista executores e modelos com apelido (astra, sol, grok, composer, neon, opus...), família e esforço padrão por papel.
- O apelido vale em `--panel astra,grok`, em `--model astra` sem `--executor` e no `model` do contrato. Um apelido ambíguo ou desconhecido é recusado com as opções.
- `ask` usa esforço `high` por padrão. O `status --job` mostra o esforço de cada participante.

## 0.10.0 — 2026-12-16

### Guarda e checkout sujo
- Enquanto o executor roda, o coordenador pode escrever em `.kondo/cards/`, `.kondo/refs/` e `.kondo/.cache/` no checkout principal sem reprovar a guarda. As mudanças nessas pastas saem em `main_tolerated` e não zeram a verificação nem o veredito. `.kondo/project/`, o README e a config do kondo continuam vigiados.
- Novo campo `guard_tolerate` no contrato, para tolerar outras pastas. Ele recusa `..`, `.git`, a raiz e pastas que cruzem `allowed_paths`. O `amend` refaz a tolerância quando o escopo cresce.
- A origem de um rename conta como mudança. Um `git mv` de código para uma pasta tolerada não esconde a remoção.
- `plan` e `prepare` só recusam checkout sujo quando o caminho cruza `allowed_paths`. Mudança fora do escopo vira o aviso `dirty_outside_scope`.

### Consultas (`ask`)
- O resultado separa `answer_ok` de `guard_ok`. Se o checkout principal mudou durante a consulta, o erro é `guard_failed`, com os caminhos em `main`, e a resposta continua em `answer_file`.
- `--check` valida a combinação sem chamar modelo e mostra executor, modelo e esforço de cada entrada.
- `--text-only` aceita `--attach` de arquivos de texto, até 200 KB no total, e os embute no prompt. Anexos são conferidos pelo caminho real e sem distinção de caixa, então um link para `.env` é recusado.
- Dentro do Claude Code, uma consulta ao Claude devolve `handoff.prompt_file` para a ferramenta Agent, em vez de falhar. O prompt fixa o commit da consulta e leva cópias privadas das imagens. No painel, as outras entradas rodam normalmente.
- No painel, `--out` é uma pasta, com uma resposta por modelo. A gravação é atômica e não segue links.
- As mensagens de recusa dizem a alternativa: painel só-texto com Codex ou Cursor, `--panel` com `--executor` e `--shot` no repasse ao Agent.

### Contrato
- `risk` aceita só `normal` ou `high`. Antes, `low`, `medium` e `critical` eram convertidos sem aviso.
- O `--help` e o SKILL.md explicam o papel de cada campo: `task_key` liga as execuções da mesma tarefa (o cartão do kondo) e `id` identifica uma execução.

## 0.9.4 — 2026-12-16
- O verify esvazia as pastas de cache locais do `node_modules` em camadas antes de rodar os critérios.

## 0.9.3 — 2026-12-16
- `setup.symlink` de `node_modules` vira uma pasta da worktree com um link por pacote. Os caches de build ficam locais e a sandbox do verify consegue gravá-los.
- O collect reconhece o rebase da worktree sobre o principal, e o escopo conta só o que a execução mudou.
