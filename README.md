# Regente

Peça no chat “delegue a correção da paginação e confira os testes” ou “consulte dois modelos sobre essa decisão”. O agente apresenta o plano, trabalha em uma worktree e resume a entrega na conversa. Você aprova o plano e decide quando integrar.

Use Node.js 20+, Git e uma CLI autenticada de Claude, Cursor, Codex ou Antigravity. Na primeira vez, o agente roda `init` e grava em `~/.config/regente/config.json` os harnesses que você quer usar, o que nunca deve ser chamado e os padrões de cada atividade. Com um harness só, o Regente também funciona: a revisão e a consulta usam outro modelo do mesmo executor e registram o grau de independência. A disponibilidade e os custos dependem das contas conectadas.

O [skill](skills/regente/SKILL.md) orienta o agente. A CLI interna recebe JSON por stdin e devolve JSON. O contrato aprovado fixa a base, o objetivo, o executor, o escopo e os testes. Um hash permite conferir o contrato e não autentica quem deu o ok. O Regente não executa merge, push ou deploy.

## Como funciona

- Nada é escolhido sozinho: o executor e o modelo vêm do contrato ou dos padrões da config, e sem modelo vale o padrão da CLI. O `doctor` lista o que está instalado e os modelos disponíveis agora, com a família de cada um. O plano mostra o saldo de tentativas por tarefa (`max_attempts`, padrão 4). Ampliar o escopo com `amend` exige nova aprovação no chat.
- O agente pode reutilizar dependências ignoradas pelo Git com `setup.symlink` ou copiar arquivos locais ignorados pelo Git com `setup.link`. Não inclua segredos. O setup por comando exige aprovação explícita e roda no ambiente do coordenador.
- A execução roda num processo próprio, que continua se a sessão do agente cair. O agente acompanha com `status` e `wait` e pode encerrá-la com `cancel`, sem perder o diff. Ao repetir, o executor recebe os critérios que falharam, a nota da recusa e os achados da revisão, e retoma a sessão quando a CLI permite. O plano avisa quando o escopo cruza o de outra execução aberta.
- A verificação executa os comandos aprovados na worktree com ambiente reduzido, rede bloqueada e restrições de escrita. Exige `sandbox-exec` no macOS ou `bwrap` no Linux. Se não puder isolar, o aceite fica bloqueado. Essas restrições não impedem toda leitura do sistema de arquivos. Use apenas projetos e comandos confiáveis.
- O contrato aceita testes que o executor não escreveu: visíveis, que ele lê e não pode mudar, e ocultos, que só rodam na verificação e na entrega, numa cópia descartável. Os critérios rodam antes na base, e o que já passa ali vira aviso. O isolamento dos ocultos depende da sandbox de cada executor ([limites](skills/regente/references/contrato.md)).
- Uma tarefa incerta pode rodar em dois ou três executores ao mesmo tempo (best-of-n). O Regente compara quem passou nos critérios e o tamanho do diff; o agente escolhe com você, e os outros são recusados. Custa duas a três vezes a cota.
- A guarda do checkout principal bloqueia a verificação, a revisão, o aceite e a entrega quando algo muda no principal dentro do escopo da tarefa, ou quando o `.git` da worktree é mexido. Outras mudanças no principal só pedem ciência no aceite, presa a um hash do conjunto.
- A entrega (`deliver`) confere o patch aceito sobre o HEAD atual numa worktree descartável, com o setup do plano e os critérios na sandbox, e só então o aplica no checkout, sem commit nem stage. Quem commita é o agente coordenador, com o seu ok.
- Mudanças de risco exigem revisão sobre o diff atual, ao menos por outro modelo; o aceite avisa quando o revisor não é de outra família. A checagem de caminhos complementa a avaliação do agente. O usuário continua responsável por autorizar o compartilhamento com provedores e a integração.
- Estado e logs ficam em `~/.local/share/regente/state` ou no diretório anterior `~/.claude/orchestrator-state` quando já existe. Execuções antigas podem ser consultadas. Novas escritas exigem um plano do Regente. As worktrees novas ficam em `~/.local/share/regente/worktrees`.

## Novidades

**0.8** — O diagnóstico separa falhas de autenticação, argumentos, recusas, timeout e isolamento. Preparações concorrentes aguardam a vez, mantendo os executores em paralelo. O status distingue processo inacessível de processo encerrado e mostra atividade nos arquivos. A revisão recebe o diff e registra sua cobertura.

**0.9** — Peça no chat uma segunda opinião só sobre o texto, escolha modelos para o painel ou indique uma referência Git. O agente acompanha respostas individuais e pode repetir uma consulta após timeout. Pode também propor uma ampliação de escopo e conferir correções em revisão incremental. A guarda só acompanha automaticamente avanços limpos por commits de pai único com autorização registrada pelo SHA e sem sobreposição. A confirmação de leitura do patch suplementar é declarada pelo revisor. Dois marcadores no anexo identificam a leitura daquela rodada. Essa checagem não garante a qualidade da análise. O fechamento não cria commits.

Para desenvolvimento, execute `node --test scripts/*.test.mjs` na raiz deste repositório. Os testes usam CLIs simuladas e repositórios temporários.

## Instalar

Claude Code:

```bash
claude plugin marketplace add z-fab/regente
claude plugin install regente@regente --scope user
```

Codex:

```bash
codex plugin marketplace add z-fab/regente
codex plugin add regente@regente
```

Cursor: `agent plugin marketplace add https://github.com/z-fab/regente` e depois instale pela tela de plugins. Antigravity: clone o repositório e rode `agy plugin install <pasta-do-clone>`.
