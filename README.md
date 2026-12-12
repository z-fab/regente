# Regente

Peça no chat “delegue a correção da paginação e confira os testes” ou “consulte dois modelos sobre essa decisão”. O agente apresenta o plano, trabalha em uma worktree e resume a entrega na conversa. Você aprova o plano e decide quando integrar.

[Instalação e migração](../../README.md). Use Node.js 20+, Git e uma CLI autenticada de Claude, Cursor, Codex ou Antigravity. Não há arquivo de configuração. Para revisão cruzada e painéis, são necessárias famílias diferentes. O Regente prefere um provedor externo ao da sessão. A disponibilidade e os custos dependem das contas conectadas.

O [skill](skills/regente/SKILL.md) orienta o agente. A CLI interna recebe JSON por stdin e devolve JSON. O contrato aprovado fixa a base, o objetivo, o executor, o escopo e os testes. Um hash permite conferir o contrato e não autentica quem deu o ok. O Regente não executa merge, push ou deploy.

## Como funciona

- A escolha automática consulta os catálogos de Cursor e Antigravity, usa aliases Claude e respeita o padrão da CLI do Codex. Para a mesma tarefa, o teto é quatro tentativas de escrita.
- O agente pode reutilizar dependências ignoradas pelo Git com `setup.symlink` ou copiar arquivos locais regulares com `setup.link`. Não inclua segredos. O setup por comando exige aprovação explícita e roda no ambiente do coordenador.
- A verificação executa os comandos aprovados na worktree com ambiente reduzido, rede bloqueada e restrições de escrita. Exige `sandbox-exec` no macOS ou `bwrap` no Linux. Se não puder isolar, o aceite fica bloqueado. Essas restrições não impedem toda leitura do sistema de arquivos. Use apenas projetos e comandos confiáveis.
- Mudanças de risco exigem revisão de outra família sobre o diff atual. A checagem de caminhos complementa a avaliação do agente. O usuário continua responsável por autorizar o compartilhamento com provedores e a integração.
- Estado e logs ficam em `~/.local/share/regente/state` ou no diretório anterior `~/.claude/orchestrator-state` quando já existe. Execuções antigas podem ser consultadas. Novas escritas exigem um plano do Regente. As worktrees novas ficam em `~/.local/share/regente/worktrees`.

Para desenvolvimento, execute `node --test plugins/regente/scripts/*.test.mjs` na raiz do repositório. Os testes usam CLIs simuladas e repositórios temporários.
