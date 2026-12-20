# Changelog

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
