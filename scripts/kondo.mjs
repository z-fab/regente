import fs from "node:fs";
import path from "node:path";

// Dicas de leitura. Nunca executar comandos do checkout, mover cartões ou alterar o
// resultado da execução se o Kondo não estiver instalado ou o registro for ilegível.
export async function suggestKondo(task, result, runsFor, finishing = false) {
  if (!task || task.role === "explore") return;
  try {
    const repo = task.repo;
    for (const card of new Set([task.task_key, task.id])) {
      if (!card || !/^[a-z0-9][a-z0-9-]*$/.test(card)) continue;
      const file = path.join(repo, ".kondo", "cards", card, card + ".md");
      if (!fs.existsSync(file) || fs.realpathSync(file) !== path.join(fs.realpathSync(repo), ".kondo", "cards", card, card + ".md") || !fs.statSync(file).isFile()) continue;
      const header = fs.readFileSync(file, "utf8").split(/^---\s*$/m)[1] || "";
      const status = /^status:[ \t]*"?(ready|building)"?[ \t]*$/m.exec(header)?.[1];
      if (!status || (!finishing && status !== "ready")) return;
      const hint = result.body.kondo = { card, status, suggested_command: "kondo brief " + card,
        message: "Confira o cartão inteiro, suas tarefas e evidências antes de avançar." };
      if (/^hold:[ \t]*\S/m.test(header)) {
        hint.message = "Cartão em pausa. Confira a decisão do usuário antes de retomar.";
        return;
      }
      if (status === "ready") {
        hint.message = "Cartão em Ready. Após a aprovação, registre o início com a fala literal do usuário.";
        hint.suggested_command = 'kondo move ' + card + ' building --user-said "<aprovação literal>"';
        return;
      }
      // Um parecer cobre só esta execução. Não confundir uma worktree sem
      // commit com uma entrega que já está no checkout principal.
      if (runsFor(repo).some(r => r.id !== task.id && r.role !== "explore" &&
          r.status !== "cleaned" && !(task.group && r.group === task.group) && (r.task_key === card || r.id === card))) {
        hint.message = "Há outras execuções do cartão. Confira a entrega conjunta e suas evidências.";
        return;
      }
      hint.message = "Quando a entrega estiver completa e conferida, registre-a no cartão com o que foi verificado. A aprovação final continua com o usuário.";
      return;
    }
  } catch {
    // A integração é opcional, inclusive em versões diferentes dos plugins.
  }
}
