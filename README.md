# Regente

Peça no chat “delegue a correção da paginação e confira os testes” ou “consulte dois modelos sobre essa decisão”. O agente apresenta o plano, trabalha em uma worktree e resume a entrega na conversa. Você aprova o plano e decide quando integrar.

Use Node.js 20+, Git e uma CLI autenticada de Claude, Cursor, Codex ou Antigravity. Não há arquivo de configuração. A revisão cruzada exige outra família. Painéis automáticos escolhem famílias distintas. O Regente prefere um provedor externo ao da sessão. A disponibilidade e os custos dependem das contas conectadas.

O [skill](skills/regente/SKILL.md) orienta o agente. A CLI interna recebe JSON por stdin e devolve JSON. O contrato aprovado fixa a base, o objetivo, o executor, o escopo e os testes. Um hash permite conferir o contrato e não autentica quem deu o ok. O Regente não executa merge, push ou deploy.

## Como funciona

- A escolha automática consulta os catálogos de Cursor e Antigravity, usa aliases Claude e respeita o padrão da CLI do Codex. Modelos explícitos são validados pelo provedor. Variantes pagas exigem autorização específica. O plano mostra o saldo de quatro tentativas por tarefa. A única tentativa extra por tarefa via `amend` exige nova aprovação no chat.
- O agente pode reutilizar dependências ignoradas pelo Git com `setup.symlink` ou copiar arquivos locais ignorados pelo Git com `setup.link`. Não inclua segredos. O setup por comando exige aprovação explícita e roda no ambiente do coordenador.
- A verificação executa os comandos aprovados na worktree com ambiente reduzido, rede bloqueada e restrições de escrita. Exige `sandbox-exec` no macOS ou `bwrap` no Linux. Se não puder isolar, o aceite fica bloqueado. Essas restrições não impedem toda leitura do sistema de arquivos. Use apenas projetos e comandos confiáveis.
- Mudanças de risco exigem revisão de outra família sobre o diff atual. A checagem de caminhos complementa a avaliação do agente. O usuário continua responsável por autorizar o compartilhamento com provedores e a integração.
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
