# Contrato, guarda e recuperação

## Campos do contrato

Obrigatórios: `id`, `brief`, `allowed_paths` (caminhos relativos exatos ou pastas com barra final), `acceptance` (comandos como listas de argumentos) e `executor`, se a config não tiver padrão `implement`.

Opcionais: `model`, `effort` (`low`, `medium`, `high`, `xhigh`, `max`), `risk`, `task_key`, `max_attempts`, `timeout_sec`, `context_files`, `allow_dirty_base`, `setup` (`command`, `link`, `symlink`, `timeout_sec`), `guard_ignore` e `guard_tolerate`. Campo desconhecido é erro; `role`, `profile`, `isolation`, `base_sha` e `repo` saíram.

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

## Guarda do checkout principal

Enquanto o executor roda, você pode escrever em `.kondo/cards/`, `.kondo/refs/`, `.kondo/.cache/` e nas pastas de `guard_tolerate` (que não podem cruzar `allowed_paths`): a guarda lista o que tolerou em `main_tolerated` e o aceite pede `--tolerated <hash>`. Outra mudança no principal reprova a guarda; confira com `guard-rebase --run <id>` e só use `--yes` para mudança sua ou do usuário. Se a configuração de agente mudou na worktree, outro executor não a abre (`agent_config_changed`) e o revisor roda numa pasta neutra.

## Cotas e falhas

Só o limite confirmado pela CLI (com `resets_at`) bloqueia o executor até a data; `doctor` e `status` mostram os limites em vigor. Limite sem data é informado e não bloqueia. Com trabalho parcial, preserve o diff e consulte o usuário antes de trocar de executor (mantenha o `task_key`).
