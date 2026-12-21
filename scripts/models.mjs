import { spawnSync } from "node:child_process";
import { stripVTControlCharacters } from "node:util";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const EXECUTORS = ["claude", "codex", "cursor", "antigravity"];
export const LEVELS = ["low", "medium", "high", "xhigh", "max"];
const suffix = /-(low|medium|high|xhigh|max)(?:-fast)?$/;
const MODEL_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/;

// Harness do coordenador: serve para o handoff nativo e para evitar recursão, não exclui executor.
export function origin(env = process.env) {
  if (env.CLAUDECODE === "1") return "claude";
  if (env.CURSOR_AGENT || env.CURSOR_TRACE_ID) return "cursor";
  if (env.AGY_AGENT || env.ANTIGRAVITY_AGENT) return "antigravity";
  if (env.CODEX_THREAD_ID || env.CODEX_SESSION_ID) return "codex";
  return null;
}

export function validModel(id) {
  return typeof id === "string" && MODEL_ID.test(id);
}

// Família pelo fabricante no id do modelo, não pelo executor: um Cursor com grok e gpt tem
// revisão cruzada sozinho. Sem fabricante reconhecível (ou sem modelo, no padrão da CLI), a
// família é presumida pelo executor e não trava nada.
const SINGLE_VENDOR = { codex: "openai", claude: "anthropic" };

export function familyOf(executor, model) {
  const id = String(model || "").toLowerCase();
  const vendor = /^(?:gpt|o\d+|codex)(?:[-.]|$)/.test(id) ? "openai"
    : /^(?:claude|opus|sonnet|haiku|fable)(?:[-.]|$)/.test(id) ? "anthropic"
    : /^gemini(?:[-.]|$)/.test(id) ? "google"
    : /^grok(?:[-.]|$)/.test(id) ? "xai" : null;
  if (vendor) return { family: vendor, presumed: false };
  // Codex e Claude só rodam modelos do próprio fabricante: sem modelo (padrão da CLI) a família é certa.
  if (!id && SINGLE_VENDOR[executor]) return { family: SINGLE_VENDOR[executor], presumed: false };
  return { family: `${executor}?`, presumed: true };
}

// Id sem o sufixo de esforço, só nos executores que põem o esforço no nome (grok-4.7-high -> grok-4.7
// no Cursor, gemini-4-neon-high -> gemini-4-neon no Antigravity). Nos outros, -max é parte do id.
const nameEffort = /-(low|medium|high|xhigh)$/;
export function baseModel(id, executor) {
  if (executor === "cursor") return String(id).replace(/-fast$/, "").replace(nameEffort, "");
  if (executor === "antigravity") return String(id).replace(nameEffort, "");
  return String(id);
}

// Nível de independência de uma revisão em relação ao autor.
export function independence(author, reviewer) {
  const a = familyOf(author.executor, author.model);
  const r = familyOf(reviewer.executor, reviewer.model);
  if (!a.presumed && !r.presumed && a.family !== r.family) return "cross_family";
  const id = (spec) => `${spec.executor}:${spec.model ? baseModel(spec.model, spec.executor) : "(padrão)"}`;
  const sameModel = author.model && reviewer.model
    ? baseModel(author.model, author.executor) === baseModel(reviewer.model, reviewer.executor)
    : id(author) === id(reviewer);
  return sameModel ? "same_model_clean_context" : "same_family_other_model";
}

export const INDEPENDENCE = ["same_model_clean_context", "same_family_other_model", "cross_family"];

// Cache só durante a chamada do dispatcher. Não persiste preferências nem credenciais.
const catalogs = new Map();
export function discover(executor, bin) {
  if (!bin || !["cursor", "antigravity"].includes(executor)) return [];
  const key = executor + ":" + bin;
  if (!catalogs.has(key)) {
    const { status, stdout } = spawnSync(bin, ["models"], { encoding: "utf8", timeout: 5000, killSignal: "SIGKILL" });
    const lines = status === 0 ? stripVTControlCharacters(stdout).split(/\r?\n/) : [];
    const ids = lines.map(line => line.match(/^[\s*•✓>-]*([a-z0-9][a-z0-9.-]*)(?=\s|:|$)/)?.[1])
      .filter(id => validModel(id) && /\d|-/.test(id));
    catalogs.set(key, [...new Set(ids)]);
  }
  return [...catalogs.get(key)];
}

export function cursorModelId(model, effort = "medium") {
  if (!model?.startsWith("grok-") || suffix.test(model) || model.endsWith("-fast")) return model;
  return model + "-" + (effort === "max" ? "xhigh" : effort);
}

export function agyModelId(model, effort = "medium") {
  if (!model?.startsWith("gemini-") || suffix.test(model)) return model;
  const level = effort === "max" ? "xhigh" : effort;
  return model + "-" + (model.endsWith("-carbon") && level === "xhigh" ? "high" : level);
}

// Os apelidos da CLI do Claude sempre apontam para a versão mais nova de cada linha.
export const CLAUDE_MODELS = ["opus", "sonnet", "haiku", "fable"];

// O Codex guarda o catálogo da conta em $CODEX_HOME/models_cache.json (padrão ~/.codex).
export function codexModels(env = process.env) {
  const home = env.CODEX_HOME || path.join(os.homedir(), ".codex");
  try {
    const data = JSON.parse(fs.readFileSync(path.join(home, "models_cache.json"), "utf8"));
    const ids = (Array.isArray(data.models) ? data.models : [])
      .filter((m) => m && validModel(m.slug) && m.visibility !== "hide")
      .map((m) => m.slug);
    if (ids.length) return { ids, source: "codex_cache" };
  } catch {
    // Sem catálogo legível.
  }
  return { ids: [], source: "unavailable" };
}

// Modelos disponíveis agora em um executor instalado, com a família de cada um.
export function modelsOf(executor, bin, env = process.env) {
  if (!bin) return { models: [], source: "not_installed" };
  let ids, source;
  if (executor === "claude") ({ ids, source } = { ids: CLAUDE_MODELS, source: "claude_aliases" });
  else if (executor === "codex") ({ ids, source } = codexModels(env));
  else {
    ids = [...new Set(discover(executor, bin).map((id) => baseModel(id, executor)))];
    source = ids.length ? `${executor}_cli` : "unavailable";
  }
  return { models: ids.map((id) => ({ id, ...familyOf(executor, id) })), source };
}
