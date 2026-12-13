---
name: regente
description: >
  Delega implementação, revisão independente, análise visual ou consulta a outros modelos entre Claude, Codex, Cursor e Antigravity. Use também para tarefas independentes em paralelo ou para retomar uma delegação. Resolva edições triviais diretamente.
---

# Regente

Converse com o usuário no chat e opere a CLI por ele. Use o idioma da conversa. Preserve a sessão atual como coordenadora. Não peça configuração, escolha rotineira de modelo ou comandos ao usuário.

Resolva a raiz do plugin com `realpath "<diretório deste SKILL.md>/../.."` ou `${CLAUDE_PLUGIN_ROOT}`. Execute `node <raiz>/scripts/dispatch.mjs <comando> --repo <repo>`. Cada chamada responde JSON. Leia `ok`, `error` e `next_action`. Use `<comando> --help` para opções. A CLI usa estado local, Git e os logins dos executores instalados. Se o ambiente impedir acesso ou a sandbox aninhada falhar, solicite a permissão do ambiente para a chamada específica.

## Delegação

1. Confira `doctor` quando precisar diagnosticar provedores. Respeite as permissões do projeto para compartilhar código com cada destino. Não autorize créditos extras, chaves ou troca para um destino não autorizado. Sem executor compatível, informe a limitação.
2. Envie o contrato por stdin para `plan --task -`. Um exemplo de entrada é:
   ```json
   {"id":"corrigir-login","brief":"Corrigir o retorno após login e testar o redirecionamento","allowed_paths":["src/auth/","tests/login.test.js"],"acceptance":[["node","--test","tests/login.test.js"]],"risk":"high"}
   ```
   Liste caminhos relativos exatos ou pastas com barra final e critérios executáveis como listas de argumentos. Marque `risk: "high"` para segurança, dados reais, migração, concorrência e dinheiro. Em projetos com kondo, use o id do item em `id` ou `task_key`. Use ids distintos para partes independentes.
3. O padrão é `build` em worktree, com escolha automática. Para interface use `role: "ui"` ou `"polish"`. Para leitura prefira `ask`. Respeite escolhas explícitas de executor e modelo. Se houver mudanças locais, explique que a worktree usa HEAD e só use `allow_dirty_base: true` após confirmação. Só use `inplace` com pedido explícito e `confirm_inplace: true`.
4. Apresente objetivo, escopo, executor e critérios no chat. Mostre qualquer `setup.command` literalmente, pois roda fora da sandbox. Aguarde aprovação antes da primeira escrita. O `plan_id` identifica o plano e não comprova consentimento. Se o plano mudar, obtenha nova aprovação.
5. Se `plan` indicar `kondo.status: ready`, registre o início antes de executar, usando `kondo move <id> building --user-said "<aprovação literal>"` e `kondo focus <id>`. Respeite pausas e bloqueios. Se a alteração local invalidar o plano, confira novamente a base e a guarda. Execute `run --approved <plan_id>`. Ele prepara, executa, coleta e verifica. Para chamada nativa do Claude, siga `next_action`, informe ao subagente a worktree absoluta, objetivo e escopo, depois rode `verify --run <id>`. Nas chamadas seguintes use `--run <id>`.
6. Leia o diff completo, inclusive arquivos novos, e confira os critérios. Use `review` em mudanças de risco ou a pedido. Confira cada achado. Após correção, rode `verify` e use `review --follow-up` para conferir mudanças e achados anteriores. Faça revisão completa se o escopo ou risco mudar, a cobertura for parcial ou a base anterior estiver indisponível. Só então use `finish --accepted yes --notes "..."` com as verificações e a decisão sobre os achados. Se houver pendência, recuse com `--accepted no`.
7. Resuma no chat **o que mudou, por quê, como foi feito, como verificou e o que falta**. Só faça commit, merge, push ou deploy com autorização correspondente. Após o commit autorizado, repita `finish` para conferir o `merge-check` e o SHA aprovado. Só após o ok de integração, registre `merge-check --authorized <sha>` com o SHA exato antes de integrar. Isso permite que outras guardas reconheçam o avanço. Leia o campo opcional `kondo` de `plan`, `run` e `finish`. O Regente nunca move o cartão. Depois de conferir todas as execuções, tarefas e evidências do cartão, registre a entrega completa em Review sem esperar outro pedido. Use a referência real disponível no projeto. Só use `--ref checkout` para trabalho presente no checkout do usuário. Uma worktree isolada ainda não integrada precisa ser identificada pela referência apropriada. A aprovação para Done cabe ao usuário. Use `cleanup --yes` apenas ao terminar. Descarte de trabalho e remoção de branch exigem confirmação específica.

## Consultas e recuperação

- Para decisão difícil, use `ask --panel 2 --question -` com a pergunta via stdin. Leia cada `answer_file` válido, compare consenso e divergências e dê sua recomendação. Para nomes explícitos use `--panel executor:modelo,executor:modelo`. Relate falhas parciais. Confirme custos antes de usar variantes como `-fast`. Famílias desconhecidas impedem revisão cruzada.
- A consulta usa HEAD ou `--base origin/main`. Confira SHA, mudanças locais e divergência. A referência remota é a cópia local, sem fetch. Para consultar somente a pergunta, use `ask --executor claude --text-only --question -`, sem ferramentas, repositório ou anexos. Não use uma consulta textual como revisão de código.
- Em `ask` e `review`, use `--job <id-único>` ou leia `job_id` no stderr e acompanhe com `status --job <id>`. Confira modelo efetivo quando informado, última atividade e respostas parciais. Com autorização para outra chamada, `--retry-on-timeout` permite uma repetição mais concisa no mesmo modelo, mantendo os critérios. Use `--retry-quota` apenas para reconferir cota estimada. Limites confirmados continuam valendo.
- Para incluir caminhos ou liberar a única tentativa extra por tarefa com saldo esgotado, apresente a proposta de `amend --run <id> --allow-path <caminho>` ou `--extra-write`. Só após aprovação explícita no chat repita com `--approved <hash>`. Preserve o id e a chave. Ampliação exige nova verificação e revisão de risco.
- Para uma tela, use `review --run <id> --only-attachments --shot <url>` ou `--attach <print>`. Confirme os defeitos e limite o polimento a duas rodadas. Avaliação de imagens não vale como revisão do código.
- `resume --run <id>` indica o próximo passo. `status --run <id> --diff` mostra atividade. Confira após 30 minutos e use `extend` antes do prazo se necessário. `start` repete a execução aprovada e exige `verify` depois. Em troca de executor mantenha `task_key`. Com trabalho parcial, preserve o diff e consulte o usuário.
- A guarda acompanha apenas avanços limpos e disjuntos comprovados por `merge-check`. Se HEAD da worktree ou conteúdo mudar durante a revisão, pare e mostre o diff ao usuário. Em falha da guarda, confira os caminhos com `guard-rebase`. Só acrescente `--yes` para mudanças reconhecidas e intencionais. Nunca apague trabalho desconhecido. Se a configuração de agente mudou, não abra outro executor no diff. Informe a limitação e revise localmente.
