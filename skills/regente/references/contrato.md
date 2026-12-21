# Contrato, guarda e recuperação

## Campos do contrato

Obrigatórios: `id`, `brief`, `allowed_paths` (caminhos relativos exatos ou pastas com barra final), `acceptance` (comandos como listas de argumentos) e `executor`, se a config não tiver padrão `implement`.

Opcionais: `model`, `effort` (`low`, `medium`, `high`, `xhigh`, `max`), `risk`, `task_key`, `max_attempts`, `timeout_sec`, `context_files`, `allow_dirty_base`, e `setup` (`command`, `link`, `symlink`, `timeout_sec`). Campo desconhecido é erro; `role`, `profile`, `isolation`, `base_sha`, `repo`, `guard_ignore` e `guard_tolerate` saíram.

- A worktree parte do HEAD. Mudança local dentro de `allowed_paths` bloqueia o `plan`: só use `allow_dirty_base: true` com o ok do usuário. Mudança fora do escopo sai como aviso em `dirty_outside_scope`.
- `context_files` leva arquivos não commitados como cópia somente leitura, fora da worktree, citada no prompt (até 5 MB, sem `.git` nem arquivo sensível).
- `setup.symlink` reaproveita dependências ignoradas pelo Git; `setup.link` copia arquivos ignorados. Não inclua segredos.
- `amend --run <id> --allow-path <caminho>` propõe ampliar o escopo; só repita com `--approved <hash>` após o ok no chat. Ampliar refaz verificação e revisão.

## Config

`~/.config/regente/config.json` (ou `$XDG_CONFIG_HOME/regente/config.json`):

```json
{"harnesses":["claude","codex"],"never":["cursor:claude-*"],"defaults":{"implement":"codex:<modelo>","review":"claude:<modelo>","ask":["codex:<m>","claude:<m>"]}}
```

Tudo é opcional. `never` aceita `executor` ou `executor:glob-de-modelo`; um glob de modelo não alcança o padrão da CLI (sem `model`). O `.regente.json` do repositório só restringe: interseção de `harnesses`, união de `never`, e seus `defaults` valem só se a config global permitir. `harnesses` e `never` valem em `plan`, `review` e `ask`.

## Execução destacada

O `run` devolve `{"run":"<id>","status":"running"}` e um supervisor em outro processo faz o resto; o log dele fica em `logs/<id>.supervisor.log`, no estado. Enquanto ele vive (preparo, execução ou verificação, em `phase`), `verify`, `review`, `finish`, `amend`, `deliver` e `cleanup` recusam a execução com `run_still_running`.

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
