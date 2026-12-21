---
name: regente
description: >
  Delega implementação, revisão independente, análise visual ou consulta a outros modelos entre Claude, Codex, Cursor e Antigravity. Use também para tarefas independentes em paralelo ou para retomar uma delegação. Resolva edições triviais diretamente.
---

# Regente

Converse com o usuário no chat e opere a CLI por ele, no idioma da conversa. A sessão atual coordena.

Resolva a raiz do plugin com `realpath "<diretório deste SKILL.md>/../.."` ou `${CLAUDE_PLUGIN_ROOT}` e rode `node <raiz>/scripts/dispatch.mjs <comando> --repo <repo>`. Cada chamada responde JSON: leia `ok`, `error`, `warnings` e `next_action`. `<comando> --help` lista as opções. Se o ambiente impedir a chamada ou a sandbox aninhada falhar, peça a permissão do ambiente para aquela chamada.

## Primeira vez no repositório

1. Rode `doctor`: ele mostra, por executor, se está instalado, a versão, o login quando detectável, o teste da sandbox, o limite confirmado (com `resets_at`) e os modelos disponíveis agora, com a família de cada um (pelo fabricante no id; `presumed: true` quando não dá para saber).
2. Sem config (`next_action` sugere `init`), rode `init`: ele devolve o que achou e as perguntas. Faça as perguntas ao usuário (harnesses permitidos, executores ou modelos proibidos, padrões para implementar, revisar e consultar) e grave com `init --harnesses a,b --never x,cursor:claude-* --implement e:m --review e:m --ask e:m,e:m`. `--repo-local` grava `.regente.json` no repositório, que só restringe a config global. `init --show` mostra a config efetiva e a origem de cada valor.
3. Funciona com um harness só: use modelos diferentes para implementar e revisar.

## Delegar

1. Envie o contrato por stdin para `plan --task -`:
   ```json
   {"id":"corrigir-login","brief":"Corrigir o retorno após login e testar o redirecionamento","allowed_paths":["src/auth/","tests/login.test.js"],"acceptance":[["node","--test","tests/login.test.js"]],"executor":"codex","risk":"high"}
   ```
   `executor` é obrigatório se a config não tiver padrão `implement` (sem ele, `executor_required` lista as opções). `model` e `effort` são opcionais: sem eles vale o padrão da CLI. O Regente nunca escolhe executor sozinho e recusa com `executor_forbidden` o que a config proíbe. `risk` é `normal` (padrão) ou `high` (segurança, dados reais, migração, concorrência, dinheiro). O `id` é a execução; o `task_key` liga as execuções da mesma tarefa, com `max_attempts` (padrão 4). Detalhes do contrato em [references/contrato.md](references/contrato.md).
2. Apresente no chat o `choice` do plano (executor, modelo, `why`, `review_required`), o escopo e os critérios. Mostre literalmente qualquer `setup.command`, que roda fora da sandbox. Só rode `run --approved <plan_id>` depois do ok; plano mudado pede nova aprovação.
3. `run --approved` prepara a worktree, executa e verifica. Dentro do Claude Code, uma execução pelo Claude fica em `handoff`: chame a ferramenta Agent como diz `next_action` e rode `verify --run <id>` quando o subagente terminar. `run --run <id>` repete a execução na mesma worktree. `status --run <id>` traz o `next_action`; use `extend` antes do prazo se precisar.
4. Leia o diff completo e confira os critérios. Use `review --run <id>` em mudança de risco ou a pedido; sem `--executor`, vale o padrão `review` da config. A revisão registra a independência: `cross_family`, `same_family_other_model` ou `same_model_clean_context`. `risk: high` exige pelo menos outro modelo e avisa quando não é outra família. Dentro do Claude Code, o revisor Claude volta como `handoff.prompt_file`: chame a ferramenta Agent e registre o JSON com o `record_command`. Após correção, `verify` e `review --follow-up`.
5. Decida com `finish --run <id> --accepted yes --notes "..."` (ou `no`). Com `main_tolerated`, confira os caminhos e repita com `--tolerated <hash>`.
6. Resuma no chat o que mudou, por quê, como foi feito, o que foi verificado e o que falta. Commit, merge, push e deploy só com autorização. Depois do commit, `finish` confere o `merge-check`; após integrar, `finish --cleanup`. Entrega sem commit: `deliver --run <id> --copy` (com `--yes` após o ok).

## Consultar

- `ask --question -` (pergunta por stdin) usa `--executor <e> [--model <m>]` ou o padrão `ask` da config; duas ou três entradas viram painel. Painel explícito: `--panel e:m,e:m[,e:m]` (o mesmo executor com modelos diferentes vale). `--check` valida sem rodar. Leia `answer_ok` separado de `guard_ok`. Dentro do Claude Code, cada entrada Claude volta como `handoff.prompt_file`.
- Para uma tela, passe prints com `--attach` em `review --only-attachments` ou `ask --only-attachments`. Isso não vale como revisão do código.

## Faxina

`cleanup --merged --yes` pode rodar sem perguntar: só remove worktrees integradas ou vazias. Descarte de trabalho não integrado (`--discard`), branch não integrada e órfãos pedem confirmação. Guarda, escopo e recuperação: [references/contrato.md](references/contrato.md). Kondo: [references/kondo.md](references/kondo.md).
