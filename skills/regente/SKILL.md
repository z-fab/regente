---
name: regente
description: >
  Delega implementação, revisão independente, análise visual ou consulta a outros modelos entre Claude, Codex, Cursor e Antigravity. Use também para tarefas independentes em paralelo ou para retomar uma delegação. Resolva edições triviais diretamente.
---

# Regente

Converse com o usuário no chat e opere a CLI por ele, no idioma da conversa. A sessão atual coordena.

Resolva a raiz do plugin com `realpath "<diretório deste SKILL.md>/../.."` ou `${CLAUDE_PLUGIN_ROOT}` e rode `node <raiz>/scripts/dispatch.mjs <comando> --repo <repo>`. Cada chamada responde JSON: leia `ok`, `error` (código estável; decida por ele), `message` (o texto), `warnings` e `next_action` (`{command, why}` ou uma lista deles; `regente` no comando é este `node <raiz>/scripts/dispatch.mjs`, e o `why` diz quando falta o ok do usuário). Códigos em [references/errors.md](references/errors.md). `<comando> --help` lista as opções. Se o ambiente impedir a chamada ou a sandbox aninhada falhar, peça a permissão do ambiente para aquela chamada.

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
2. Apresente no chat o `choice` do plano (executor, modelo, `why`, `review_required`), o escopo e os critérios. Um aviso `scope_overlap` diz que outra execução aberta mexe nos mesmos caminhos: mostre ao usuário (não bloqueia). Todo aviso vem em `warnings` como `{code, message}`. Mostre literalmente qualquer `setup.command`, que roda fora da sandbox. Só rode `run --approved <plan_id>` depois do ok; plano mudado pede nova aprovação.
3. `run --approved` devolve o id na hora; um supervisor destacado prepara a worktree, executa e verifica, mesmo que esta sessão termine. Acompanhe com `wait --run <id>` (em segundo plano, ou com `--timeout-sec N` abaixo do limite do seu terminal: código 9 e `wait_timeout` querem dizer que continua rodando), `status --run <id>` (atividade e `next_action`) e `cancel --run <id>` (encerra e preserva o diff). O prazo é o `timeout_sec` do contrato. Várias execuções podem correr em paralelo.
   Dentro do Claude Code, uma execução pelo Claude fica em `handoff`, sem supervisor: chame a ferramenta Agent com `handoff.subagent_type` e o conteúdo de `handoff.prompt_file`, e rode `verify --run <id>` quando o subagente terminar.
   `run --run <id>` repete a execução na mesma worktree: o executor recebe os critérios que falharam, a nota da sua recusa, a falha do `deliver` e os achados abertos da última revisão, e a sessão dele é retomada quando a CLI permite. Conta em `max_attempts`.
4. Leia o diff completo e confira os critérios. Use `review --run <id>` em mudança de risco ou a pedido; sem `--executor`, vale o padrão `review` da config. A revisão registra a independência: `cross_family`, `same_family_other_model` ou `same_model_clean_context`. `risk: high` exige pelo menos outro modelo e avisa quando não é outra família. Dentro do Claude Code, o revisor Claude volta como `handoff.prompt_file`: chame a ferramenta Agent, grave o JSON em `handoff.record_file` e registre-o com o comando de `next_action`. Após correção, `verify` e `review --follow-up`.
5. Decida com `finish --run <id> --accepted yes --notes "..."` (ou `no`). Se o checkout principal mudou fora do escopo, a resposta traz `main_changes` e `ack_required`: confira que cada item é seu ou do usuário e repita com `--ack <ack_hash>`.
6. Resuma no chat o que mudou, por quê, como foi feito, o que foi verificado e o que falta. Com o ok do usuário para integrar, `deliver --run <id> --yes` confere o patch aceito sobre o HEAD atual numa worktree descartável (aplica limpo, roda o `setup.command` do plano e passa nos critérios) e o aplica no checkout principal, sem commit nem stage. Sem `--yes` só mostra os arquivos. O commit é seu; push e deploy só com autorização.
7. Depois de commitar, `finish --run <id> --cleanup` (ou `cleanup --run <id> --yes --delete-branch`) remove a worktree e a branch.

Fluxo: `plan` → `run` → `wait` → `review` → `finish` → `deliver` → `cleanup`.

## Testes que o executor não escreve

Em tarefa crítica, ou quando passar no teste não garante o comportamento, escreva os testes antes e passe-os no contrato: `"tests":{"visible":["tests/a.test.js"],"hidden":[{"source":"/fora/b.test.js","target":"tests/b.test.js"}]}`. O executor lê os visíveis e não pode mudá-los; os ocultos ele nunca vê e só rodam no `verify` e no `deliver`. Não cite um oculto no brief. Confira `acceptance_passes_on_base`: um critério que já passa na base não prova nada. Regras e limites em [references/contrato.md](references/contrato.md); testes de propriedade e testes em paralelo com a implementação (`verify --with-tests-from`) em [references/property-testing.md](references/property-testing.md).

## Best-of-n

Sugira só quando a solução é incerta ou a tarefa é crítica, e há testes que o executor não escreveu para decidir. Avise que custa 2 a 3 vezes a cota e só rode com o ok do usuário para isso. No contrato, `"candidates":["codex:<m>","cursor:<m>"]` (2 ou 3, de preferência de famílias diferentes) substitui `executor` e `model`. Depois do `run --approved`, `wait --group <id>` devolve o `ranking` com os motivos, e `cancel --group <id>` encerra os que ainda rodam. Se mais de um passou, desempate com `review`, leia os diffs e decida: `finish --run <escolhido> --accepted yes` recusa os demais.

## Consultar

- `ask --question -` (pergunta por stdin) usa `--executor <e> [--model <m>]` ou o padrão `ask` da config; duas ou três entradas viram painel. Painel explícito: `--panel e:m,e:m[,e:m]` (o mesmo executor com modelos diferentes vale). `--check` valida sem rodar. Mudança no checkout principal durante a consulta sai em `main_changes`. Dentro do Claude Code, cada entrada Claude volta como `handoff.prompt_file`.
- Para uma tela, passe prints com `--attach` em `review --only-attachments` ou `ask --only-attachments`. Isso não vale como revisão do código.

## Faxina

`cleanup --merged --yes` pode rodar sem perguntar: só remove worktrees entregues, recusadas, integradas ou vazias. Execução aceita e não entregue, ou com diff, exige `--discard`, e o descarte, a branch não integrada e os órfãos pedem confirmação. Guarda, escopo e recuperação: [references/contrato.md](references/contrato.md). Kondo: [references/kondo.md](references/kondo.md).
