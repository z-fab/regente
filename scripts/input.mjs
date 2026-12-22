import fs from "node:fs";
import path from "node:path";
import { checkTask } from "./checks.mjs";
import { fail } from "./output.mjs";
import { validId } from "./state.mjs";

// Leitura das entradas da linha de comando.

// Conteúdo de um arquivo passado numa flag, ou do stdin com "-".
export function readInput(flag, file) {
  if (file === "-") return fs.readFileSync(0, "utf8");
  if (typeof file !== "string" || !fs.statSync(path.resolve(file), { throwIfNoEntry: false })?.isFile()) {
    fail("invalid_arguments", `${flag}: arquivo não encontrado (${file === true ? "sem valor" : file}).`, { flag });
  }
  return fs.readFileSync(path.resolve(file), "utf8");
}

export function loadTask(file) {
  if (!file) fail("invalid_arguments", "Envie o JSON da tarefa com --task - ou --task <arquivo>.", { flag: "--task" });
  const text = readInput("--task", file);
  let task;
  try {
    task = JSON.parse(text);
  } catch (error) {
    fail("invalid_contract", `O contrato não é um JSON válido: ${error.message}`);
  }
  if (!task || typeof task !== "object" || Array.isArray(task)) fail("invalid_contract", "O contrato precisa ser um objeto JSON.");
  if (!validId(task.id) || !validId(task.task_key ?? task.id)) fail("invalid_contract", "id e task_key precisam de minúsculas, números e hífen.", { field: "id" });
  checkTask(task);
  return task;
}

export function assertFlag(opts, name) {
  if (opts[name] !== undefined && opts[name] !== true) fail("invalid_arguments", `--${name} não recebe valor: use só --${name}.`, { flag: `--${name}` });
}
