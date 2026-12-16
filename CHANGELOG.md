# Changelog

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
