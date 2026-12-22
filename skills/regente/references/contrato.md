# Contrato, guarda e recuperação

## Campos do contrato

Obrigatórios: `id`, `brief`, `allowed_paths` (caminhos relativos exatos ou pastas com barra final), `acceptance` (comandos como listas de argumentos) e `executor`, se a config não tiver padrão `implement`.

Opcionais: `model`, `effort` (`low`, `medium`, `high`, `xhigh`, `max`), `risk`, `task_key`, `max_attempts`, `timeout_sec`, `context_files`, `allow_dirty_base`, `setup` (`command`, `link`, `symlink`, `timeout_sec`), `tests` e `candidates` (abaixo). Campo desconhecido é erro; `role`, `profile`, `isolation`, `base_sha`, `repo`, `guard_ignore` e `guard_tolerate` saíram.

- A worktree parte do HEAD. Mudança local dentro de `allowed_paths` bloqueia o `plan`: só use `allow_dirty_base: true` com o ok do usuário. Mudança fora do escopo sai como aviso em `dirty_outside_scope`.
- `context_files` leva arquivos não commitados como cópia somente leitura, fora da worktree, citada no prompt (até 5 MB, sem `.git` nem arquivo sensível).
- `setup.symlink` reaproveita dependências ignoradas pelo Git; `setup.link` copia arquivos ignorados. Não inclua segredos.
- `amend --run <id> --allow-path <caminho>` propõe ampliar o escopo; só repita com `--approved <hash>` após o ok no chat. Ampliar refaz verificação e revisão.

## Testes do coordenador

```json
"tests": {"visible": ["tests/login.test.js"], "hidden": [{"source": "/fora/do/repo/login.borda.test.js", "target": "tests/login.borda.test.js"}]}
```

- `visible`: arquivos ou pastas que já estão na base. O executor lê e roda; se o diff tocar um deles, `verify` reprova com `tests_tampered`. Não podem cruzar `allowed_paths`.
- `hidden`: o `plan` copia cada `source` para o estado e prende o conteúdo ao plano pelo hash. O executor não recebe o arquivo nem o caminho: o prompt e o feedback trocam o critério que os cita por "critério N", e a falha chega sem a saída. Você vê tudo em `verify` e `status`. O `plan` recusa um oculto que já esteja na base, em `context_files` ou citado no brief. Os critérios precisam rodá-lo (pelo `target` ou pela pasta).
- Com `tests`, os critérios do `verify` e do `deliver` rodam numa cópia descartável, com os visíveis originais e os ocultos por cima. O patch sai da worktree, então os ocultos nunca são entregues. Um diff com cópia de um oculto reprova com `hidden_test_leaked`.
- Um arquivo da base citado num critério só pode ser alterado ou removido se estiver em `allowed_paths` pelo caminho exato; coberto só pela pasta, reprova com `acceptance_tampered` (o `plan` avisa antes com `acceptance_file_not_listed`). O mesmo vale para um link, submódulo ou arquivo da base que esteja no caminho citado.
- Um arquivo citado que a base não tem, criado pelo executor numa pasta permitida, não reprova, mas prova menos: quem fez a mudança escreveu também o que a confere. O `plan` avisa com `acceptance_file_missing`; `verify`, `wait` e `status`, com `acceptance_authored_by_executor`. Em `risk: high`, prefira `tests.hidden` ou `tests.visible`.
- Antes do executor, o Regente roda os critérios na base, depois do setup, e grava em `baseline`. O que já passa sai em `acceptance_passes_on_base`, na resposta do `run --wait`, do `wait` e do `status`: não prova que a tarefa foi feita.
- A nota de `finish --accepted no --notes` vai ao executor na próxima tentativa. O Regente tira dela os nomes e as linhas dos ocultos, mas não uma descrição sua do que eles testam.

**Isolamento dos critérios.** O código do executor roda nos critérios, então a sandbox deles nega a leitura de todo o estado do Regente, das outras worktrees do repositório, das cópias e dos temporários de outras rodadas e dos `source` dos ocultos. As cópias e o `TMPDIR` dos critérios ficam numa pasta irmã do estado, com o nome dele mais `-boxes`, fora do que os executores escrevem por padrão. Com ocultos, há duas rodadas, a cada `verify` e `deliver`: primeiro sem eles, e só essa saída pode ir ao executor; depois com eles, e essa fica só para você. O tempo dos critérios dobra. Ao fim de cada critério, o grupo de processos dele é encerrado; no Linux, o namespace de processos também. Com ocultos, a sandbox do macOS nega ainda o que chegaria à próxima tentativa: memória compartilhada, preferências e área de transferência, que sobrevivem ao processo, e a lista de processos e os sinais, que mostrariam um que saiu do grupo com `setsid`. Um critério que dependa disso (`pgrep`, por exemplo) falha.

**Limite do isolamento.** As sandboxes dos executores costumam permitir leitura fora da worktree. No Claude rodado pela CLI, o Regente nega a leitura e a escrita do estado do repositório e das cópias. No Codex, no Cursor, no Antigravity e no subagente do Claude Code, ele não configura essa negação: o executor não recebe o caminho, mas um que vasculhe o disco pode encontrar o arquivo. Nesses casos o `plan` devolve o aviso `hidden_tests_readable`, com o `executor`. Guarde os `source` fora do checkout e apague-os depois do `plan`. O `setup.command` roda fora da sandbox. No macOS, semáforos POSIX nomeados continuam abertos entre as tentativas, e um processo que saiu do grupo com `setsid` pode sobreviver à rodada.

Quando usar, testes de propriedade e testes em paralelo com a implementação: [property-testing.md](property-testing.md).

## Best-of-n

`"candidates": ["codex:<m>", "cursor:<m>"]` (2 ou 3 distintos, no lugar de `executor` e `model`) faz o mesmo contrato rodar uma vez por candidato, em worktrees irmãs, com ids `<id>-a`, `<id>-b`... e o `id` do contrato como grupo. Cada candidato gasta uma tentativa de `max_attempts`.

- `wait --group <id>` e `status --group <id>` acompanham. Com todos terminados, `ranking` traz primeiro quem passou nos critérios (ocultos inclusive), do menor diff para o maior, e o motivo de cada um (`message`, com o código em `error` para quem não passou). `no_eligible_candidate` (código 8) diz que nenhum passou.
- Com mais de um aprovado, desempate com `review`. O Regente não escolhe: `finish --run <escolhido> --accepted yes` recusa os demais, com nota. Ele só aceita depois que todos terminarem (`group_still_running`); para não esperar, use `cancel --run`. `cancel --group <id>` encerra todos os que ainda rodam.

## Config

`~/.config/regente/config.json` (ou `$XDG_CONFIG_HOME/regente/config.json`):

```json
{"harnesses":["claude","codex"],"never":["cursor:claude-*"],"defaults":{"implement":"codex:<modelo>","review":"claude:<modelo>","ask":["codex:<m>","claude:<m>"]}}
```

Tudo é opcional. `never` aceita `executor` ou `executor:glob-de-modelo`; um glob de modelo não alcança o padrão da CLI (sem `model`). O `.regente.json` do repositório só restringe: interseção de `harnesses`, união de `never`, e seus `defaults` valem só se a config global permitir. `harnesses` e `never` valem em `plan`, `review` e `ask`.

## Execução destacada

O `run` devolve `{"run":"<id>","status":"running"}` e um supervisor em outro processo faz o resto; o log dele fica em `logs/<id>.supervisor.log`, no estado. Enquanto ele vive (preparo, linha de base, execução ou verificação, em `phase`), `verify`, `review`, `finish`, `amend`, `deliver` e `cleanup` recusam a execução com `run_still_running`.

- `status` do run no fim: `verified` (critérios passaram), `failed` (executor, critérios ou escopo), `timeout`, `cancelled`, `interrupted` (o supervisor morreu), além de `limited`, `needs_auth`, `unavailable` e `guard_failed`. `completed` quer dizer executado e não verificado. `termination` diz como o executor parou.
- `wait` devolve o resultado da execução com o mesmo código de saída. Código 9 (`wait_timeout`) é só o prazo do próprio `wait`.
- Depois de `cancelled` ou `interrupted`, o diff parcial fica na worktree: `verify` para aproveitá-lo, `run --run` para repetir ou `cleanup --discard` para descartar. Se parou durante o preparo, a worktree sai e o `run --approved` pode ser repetido.
- Na repetição, se a CLI não encontrar a sessão anterior, o Regente abre uma nova na mesma tentativa, com o mesmo feedback.

## Guarda do checkout principal

Uma regra só, a partir do retrato que o `run` tira do checkout principal na preparação:

- **Bloqueia** `verify`, `review`, `finish --accepted yes` e `deliver`: mudança no principal dentro de `allowed_paths` (disco, índice ou arquivo não rastreado, inclusive a origem de um rename), ou o `.git`/HEAD da worktree mexido de dentro dela (commit, reset, checkout). A resposta traz `guard.blocking`. Se a mudança no principal for desfeita, a guarda volta a passar; com o `.git` da worktree mexido, descarte a execução.
- **Pede ciência**: qualquer outra mudança no principal (fora do escopo, HEAD que avançou, troca de branch, escrita pela pasta de `setup.symlink`) sai em `main_changes` com `ack_hash`. O aceite exige `--ack <ack_hash>` igual ao atual; se o conjunto mudar depois, o hash antigo é recusado (`ack_required`, com `ack_stale`).

O `deliver` aplica o patch sobre o HEAD atual, então commits do coordenador no principal durante a execução não atrapalham: se o patch não aplicar limpo, a resposta é `deliver_conflict`; se o `setup.command` do plano, que roda de novo na worktree descartável, falhar, `deliver_setup_failed`; se os critérios falharem sobre o HEAD atual, `deliver_acceptance_failed`. Nos três casos nada é aplicado. Se a configuração de agente mudou na worktree, outro executor não a abre (`agent_config_changed`) e o revisor roda numa pasta neutra.

## Cotas e falhas

Só o limite confirmado pela CLI (com `resets_at`) bloqueia o executor até a data; `doctor` e `status` mostram os limites em vigor. Limite sem data é informado e não bloqueia. Com trabalho parcial, preserve o diff e consulte o usuário antes de trocar de executor (mantenha o `task_key`).
