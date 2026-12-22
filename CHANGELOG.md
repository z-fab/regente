# Changelog

## Não lançado

### Sigilo dos testes ocultos
- A sandbox dos critérios nega a leitura de todo o estado do Regente, das outras worktrees do repositório, das cópias de outras rodadas e dos `source` dos ocultos. Antes, o código do executor podia ler o teste oculto ali e imprimi-lo na saída que volta para ele.
- As cópias descartáveis dos critérios e do `deliver`, com o `TMPDIR` deles, saem do estado e ficam numa pasta irmã (`<estado>-boxes`), que os executores não escrevem por padrão. Um link no lugar da pasta é recusado, e o Claude pela CLI não a lê nem escreve.
- Com ocultos, a rodada sem eles, cuja saída vai ao executor, roda antes da rodada com eles. Ao fim de cada critério, o grupo de processos dele é encerrado, e também se o Regente morrer no meio.
- Com ocultos, a sandbox do macOS fecha também memória compartilhada, preferências, área de transferência e a lista de processos entre uma tentativa e a próxima. Os critérios não abrem mais apps nem criam jobs do launchd.
- O `plan` avisa `hidden_tests_readable` quando a CLI do executor não impede a leitura do estado. `references/errors.md` ganhou a lista de avisos.

### Contrato de saída
- Todo erro traz `error` (código estável em `snake_case`) e `message` (o texto). Saíram `hint`, `fix` e o texto livre em `error`; `detail` fica só para a saída crua do git e do setup. Os códigos estão em `references/errors.md`.
- `next_action` é sempre `{command, why}` ou uma lista deles, com o comando completo e o `--repo` da chamada. Quando não há comando a sugerir, o campo não vem.
- Erros de uso e de contrato dizem onde: `flag`, `field`, `paths`, `value`. Arquivo de entrada ausente, contrato que não é JSON, pasta fora do git e job desconhecido ganharam código próprio.
- O `ranking` do best-of-n traz `error` e `message` por candidato no lugar de `reason`, e o painel com falha sai com `panel_failed`.
- O handoff do `run` traz `handoff.prompt_file` e `handoff.subagent_type` no lugar de `handoff_file`; o do `review` traz `record_file`, e o comando de registro fica em `next_action`, no lugar de `record_command`.
- `acceptance_tampered` só reprova quando o diff altera ou remove um arquivo da base citado num critério. Arquivo novo numa pasta permitida passa, e o `acceptance_file_not_listed` do `plan` segue a mesma regra.
- `cancel --group <id>` encerra todos os candidatos que ainda rodam.

### Testes do coordenador e best-of-n
- Contrato ganha `tests.visible` (na base, só leitura: diff que os toca reprova com `tests_tampered`) e `tests.hidden` (copiados para o estado no `plan`, com hash). O executor não recebe os ocultos na worktree, no prompt nem no feedback. Com `tests`, `verify` e `deliver` rodam os critérios numa cópia descartável, com os testes por cima; o patch nunca os leva. Diff com cópia de um oculto reprova com `hidden_test_leaked`.
- Diff que altera ou remove um arquivo da base citado num critério reprova com `acceptance_tampered`, a menos que `allowed_paths` o liste pelo caminho exato; o `plan` avisa com `acceptance_file_not_listed`. Vale também para o link, submódulo ou arquivo da base que está no caminho citado.
- Arquivo citado num critério e criado pelo executor gera aviso: `acceptance_file_missing` no `plan`, `acceptance_authored_by_executor` no `verify`, `wait` e `status`.
- Linha de base: antes do executor, os critérios rodam sobre a base (`baseline`), e os que já passam saem em `acceptance_passes_on_base`.
- `verify --with-tests-from <run>` usa como ocultos os testes escritos por outra execução verificada.
- Best-of-n: `candidates` (2 ou 3) no lugar de `executor` e `model` sobe uma execução por candidato, no mesmo `task_key`. `status --group` e `wait --group` acompanham e devolvem o `ranking`; aceitar um candidato recusa os demais.
- O feedback da nova tentativa leva também a nota da recusa, o diff que mexeu no que não podia e a falha do `deliver` (`deliver_conflict`, `deliver_acceptance_failed`).
- O Claude executor fora do Claude Code não lê a pasta de estado do repositório.
- `warnings` é sempre uma lista de objetos `{code, message, ...}`.
- Guia novo em `references/property-testing.md`.

### Execução destacada, repetição com feedback e escopo cruzado
- `run` devolve `{ run: <id>, status: "running" }` na hora. Um supervisor destacado prepara a worktree, executa com o prazo `timeout_sec`, coleta e verifica; encerrar o processo do coordenador não o encerra. `run --wait` espera o fim.
- Novos `wait --run <id> [--timeout-sec N]` (devolve o resultado da execução com o mesmo código de saída; código 9 e `wait_timeout` se só o prazo do wait acabou) e `cancel --run <id>` (encerra executor e supervisor, marca `cancelled` e preserva o diff; no preparo, remove a worktree).
- `status --run` mostra a fase, a última linha e os tempos. Supervisor morto vira `interrupted`, e o executor que sobrou é encerrado. Com o supervisor ativo, `verify`, `review`, `finish`, `amend`, `deliver` e `cleanup` recusam com `run_still_running`.
- O `status` do run passa a `verified` quando os critérios passam e a `failed` quando falham ou o diff está vazio ou fora do escopo; `termination` continua dizendo como o executor parou.
- Saiu `extend`, com o arquivo de prazo e o aviso de 30 minutos (`checkpoint_due`).
- `run --run <id>` leva ao executor os critérios que falharam (comando e fim da saída) e os achados abertos da última revisão, e retoma a sessão (`codex exec ... resume`, `claude --resume`, `cursor --resume`, `agy --conversation`). Sessão que a CLI não encontra vira sessão nova na mesma tentativa. O Claude executor passa a guardar a sessão.
- `plan` avisa `scope_overlap` (execução e caminhos) quando `allowed_paths` cruza o de outra execução aberta do repositório. Não bloqueia.
- `deliver` roda o `setup.command` do plano na worktree descartável, antes dos critérios; o que ele gera não entra na entrega, e a falha sai em `deliver_setup_failed`. Critério que passa do prazo ali conta como falha do critério, não da sandbox.

### Guarda única e entrega por patch
- A guarda tem uma regra só. Bloqueia `verify`, `review`, `finish --accepted yes` e `deliver` uma mudança no checkout principal dentro de `allowed_paths` (disco, índice, não rastreado, origem de rename) ou o `.git`/HEAD da worktree mexido de dentro dela (`worktree_git_changed`, inclusive commit na worktree). Qualquer outra mudança no principal (fora do escopo, HEAD que avançou, troca de branch, pasta de `setup.symlink`) não bloqueia: sai em `main_changes` com `ack_hash`, e `finish --accepted yes` exige `--ack <hash>` igual ao atual (`ack_required`; hash velho sai com `ack_stale`). O retrato é interno.
- Saíram `guard-rebase`, `guard-snapshot`, `guard-check`, `guard_ignore`, `guard_tolerate` (com erro claro no contrato), as pastas toleradas do kondo, `--tolerated`, o avanço aprovado da guarda e a detecção de rebase da worktree.
- `deliver --run <id> [--yes]` é a entrega: só para execução aceita, com o diff igual ao aceito (`diff_changed_since_acceptance`). Numa worktree descartável no HEAD atual do principal, aplica o patch aceito (`git apply --3way`) e roda os critérios na sandbox, com os mesmos `setup.link`/`setup.symlink`; falhando, recusa com `deliver_conflict` ou `deliver_acceptance_failed` e nada é aplicado. Passando, aplica no checkout principal o resultado conferido com `git apply` (remoções, renomes, arquivos novos e binários), sem commit nem stage; o commit é do coordenador. A execução fica `delivered`.
- Saíram `merge-check` (e `--authorized`), `deliver --copy` e o fluxo de commit do coordenador na worktree. O `finish` não depende de commit: o aceite aponta `deliver --run <id> --yes`, e depois da entrega `finish --cleanup` remove a worktree.
- `cleanup`: execução entregue ou recusada (com a worktree no diff entregue ou recusado) sai sem `--discard`, e a branch dela conta como integrada; aceita e não entregue, ou com diff, recusa com `discard_required`.
- `ask` não reprova mais a resposta quando o checkout principal muda durante a consulta: lista em `main_changes`.
- `doctor` e `init` funcionam fora de um repositório git. No Linux, processo zumbi (container sem init) conta como encerrado.
- Config de agente ignorada pelo git (`.claude/settings.local.json`, por exemplo) criada ou alterada pelo executor também leva a revisão à pasta neutra e barra a repetição. A que o preparo criou não conta.
- Kondo opcional: o Regente não importa mais o plugin vizinho; com `.kondo/` presente, só sugere o comando do cartão (`references/kondo.md`).

### Correções de aceite e isolamento
- `cleanup --run <id> --delete-branch` só apaga branch integrada no HEAD (ou sem commits próprios). Com commits fora dele, recusa com `branch_unmerged` sem remover nada; `--discard` confirma o descarte.
- Diff que mexe em configuração de agente (`.claude/`, `AGENTS.md`...) não trava mais o aceite com `risk: high`: o `review` roda o revisor numa pasta neutra, só com o diff e o contrato, e registra `context: "neutral"`.
- Dentro do Claude Code, `review --executor claude` devolve o prompt do subagente (`handoff.prompt_file`, com o diff em arquivo) e `review --run <id> --record <arquivo.json> --model <m> [--diff-hash <h>]` registra o parecer: o JSON passa pelo schema de revisão e fica preso ao diff e à base.
- A execução pelo Claude dentro do Claude Code fica em `handoff`, com o prompt do subagente em `handoffs/<id>.md` no estado (worktree absoluta, escopo, critérios, modelo); `run --run <id>` grava o mesmo prompt, e o `verify` fecha o ciclo.
- Verificação, revisão e veredito ficam presos ao plano, à base e ao diff.
- A guarda do checkout principal vê mudança só no índice (o blob preparado de cada caminho) e troca de branch no mesmo commit.
- Toda gravação de execução passa por uma trava do run e confere a versão (`rev`): uma gravação sobre uma leitura velha é recusada com `run_changed_since_snapshot`, em vez de apagar a outra.
- `setup.link` só copia arquivo ignorado pelo Git, sem `..` nem `.git`, e não sobrescreve nada na worktree.

### Outras correções
- `cleanup --list` volta a achar worktrees órfãs (a pasta das worktrees leva o hash do repositório).
- `ask` com resposta vazia sai com `empty_answer`; `ask --check --job <id>` não reserva o id; um SIGINT no meio do `ask` remove a worktree da consulta.
- `plan` e `run` avisam (`warnings`) quando o repositório tem submódulos, que a worktree não traz.
- O modelo efetivo do Codex e do Antigravity sai dos eventos JSONL.
- O parecer é o último objeto JSON válido da resposta, sem regex gulosa.
- Arquivo sensível é reconhecido pelo nome (`.env`, `.env.*`, `*.pem`, `*.key`, `id_rsa*`, `credentials*`, `secrets*`), não por trecho no meio do caminho.
- `brief_path` saiu do contrato.
- O id de modelo só perde o sufixo de esforço no executor que o põe no nome; `-max` nunca é esforço.
- Critério que passa do prazo (`ORCHESTRATOR_CHECK_TIMEOUT_SEC`, padrão 300 s) sai como `acceptance_timeout`, e `verification_mutated` lista os arquivos mudados (`mutated`).
- A aprovação do `amend` vale para a execução, o escopo novo e o diff, e não cai com um `verify` no meio.

### Escolha explícita, config e superfície menor
- Sem roteamento: o executor vem do contrato ou do padrão `implement` da config; sem nenhum dos dois, o `plan` para em `executor_required` com os executores instalados e sugere `init`. `model` e `effort` são opcionais: sem eles nenhuma CLI recebe `--model` nem esforço, e vale o padrão dela. O `plan` mostra `choice` (executor, modelo ou "padrão da CLI", `why: contract|config`, `review_required`). O `risk` não muda o executor nem o modelo.
- Saíram do contrato `role`, `profile`, `isolation`, `confirm_inplace`, `base_sha`, `repo` (o `plan` grava a base e o repositório) e `brief_path`, cada um com erro claro; campo desconhecido também é recusado. Toda execução roda em worktree: o modo `inplace` saiu. Novo campo `max_attempts` (1 a 20, padrão 4) por `task_key`; a tentativa extra do `amend` saiu.
- Papéis: só `roles/build.md` e `roles/review.md`, sem modelo fixo. O `review.md` serve à revisão e à consulta e permite comandos de leitura no Bash. `ui`, `polish` e `explore` saíram.
- `doctor` absorve `probe` e `models`: por executor, instalação, versão, autenticação quando detectável, teste de sandbox (`doctor --canary [executor]`), limite confirmado com `resets_at` e os modelos disponíveis agora (Codex pelo `models_cache.json`, Cursor e Antigravity pela listagem da CLI, Claude pelos apelidos opus, sonnet, haiku e fable). A família sai do fabricante no id do modelo (`gpt`/`o<n>`/`codex` → openai, `claude`/`opus`/`sonnet`/`haiku`/`fable` → anthropic, `gemini` → google, `grok` → xai); sem fabricante reconhecível fica `"<executor>?"` com `presumed: true`. A lista fixa de modelos do Codex saiu.
- Cotas: só o limite confirmado pela CLI, com horário de volta, bloqueia o executor. Limite sem horário é informado e não bloqueia. Saíram as estimativas e o `--retry-quota`.
- `init` e config: `~/.config/regente/config.json` (respeita `XDG_CONFIG_HOME`) com `harnesses`, `never` e `defaults` (`implement`, `review`, `ask`). `init` sem flags devolve o que o `doctor` achou e as perguntas; com `--harnesses --never --implement --review --ask [--repo-local]` grava; `--show` mostra a config efetiva e a origem de cada valor. O `.regente.json` do repositório só restringe (interseção de `harnesses`, união de `never`, padrão do repositório só se o global permitir). `never` e `harnesses` valem em `plan`, `review` e `ask` (`executor_forbidden`). O filtro por palavra no id (premium, paid...) saiu: nada é escolhido sozinho, e o `never` cobre o que não deve ser chamado.
- Um harness só: `review` e `ask` aceitam o executor do autor com outro modelo. A revisão registra a independência (`cross_family`, `same_family_other_model` ou `same_model_clean_context`). Com `risk: high`, o aceite exige ao menos `same_family_other_model` e avisa quando não é `cross_family`. `review` sem `--executor` usa o padrão da config ou para com as opções.
- `ask --panel` recebe a lista explícita `executor:modelo` (duas ou três entradas distintas; o mesmo executor com modelos diferentes vale). O painel automático (`--panel 2|3`) e o `ask --text-only` saíram. Sem `--executor` nem `--panel`, o `ask` usa o padrão `ask` da config.
- Comandos que saíram: `probe`, `models`, `stats`, `shot` (e `--shot`), `verdict` (use `finish --accepted yes|no`), `resume` (o `status --run` traz `next_action`), `prepare` e `start` (use `run --approved` e `run --run <id>`), `collect` (o `verify` coleta), `note-write` e `amend --extra-write`.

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
