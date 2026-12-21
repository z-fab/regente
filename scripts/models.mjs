import { spawnSync } from "node:child_process";
import { stripVTControlCharacters } from "node:util";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const visual = ["antigravity", "codex", "claude", "cursor"];
const routes = {
  fast: ["cursor", "antigravity", "claude", "codex"],
  balanced: ["cursor", "claude", "antigravity", "codex"],
  deep: ["claude", "codex", "antigravity", "cursor"],
  visual, vision: visual, review: visual,
};
const levels = ["low", "medium", "high", "xhigh", "max"];
const suffix = /-(low|medium|high|xhigh|max)(?:-fast)?$/;
const excluded = /\b(?:fast|premium|credits?|paid|unavailable|orchestrator|disabled|legacy|deprecated)\b/i;

export function origin(env = process.env) {
  if (env.CLAUDECODE === "1") return "claude";
  if (env.CURSOR_AGENT || env.CURSOR_TRACE_ID) return "cursor";
  if (env.AGY_AGENT || env.ANTIGRAVITY_AGENT) return "antigravity";
  if (env.CODEX_THREAD_ID || env.CODEX_SESSION_ID) return "codex";
  return null;
}

function profileFor(role, profile) {
  const key = profile ?? ({ explore: "fast", ui: "visual", polish: "visual", review: "review" }[role] || "balanced");
  if (typeof key !== "string" || !Object.hasOwn(routes, key)) throw new Error("Perfil inválido. Use " + Object.keys(routes).join(", "));
  return key;
}

export function choices(role, profile) {
  return [...routes[profileFor(role, profile)]];
}

export function familyOf(executor, model) {
  if (executor === "codex" && (model == null || /^(?:gpt|codex|o\d+)(?:-|$)/.test(model))) return "openai";
  if (executor === "claude" && /^(?:claude|haiku|sonnet|opus|fable)(?:-|$)/.test(model)) return "anthropic";
  if (executor === "antigravity" && /^gemini-/.test(model)) return "google";
  if (executor === "cursor" && /^grok-/.test(model)) return "xai";
  if (executor === "cursor" && /^composer(?:-|$)/.test(model)) return "cursor";
  return null;
}

// Na escolha explícita, o provedor valida a disponibilidade. Família sem
// mapeamento permanece nula e não habilita revisão cruzada.
function explicitModel(executor, id) {
  if (typeof id !== "string" || !/^[a-z0-9][a-z0-9._-]{0,127}$/.test(id)) return false;
  if (executor === "antigravity" && /^(?:claude|gpt-oss)(?:-|$)/.test(id)) return false;
  return !excluded.test(executor === "cursor" ? id.replace(/-fast$/, "") : id);
}

function eligible(executor, id) {
  return typeof id === "string" && /^[a-z0-9][a-z0-9.-]{0,127}$/.test(id) && !excluded.test(id) && familyOf(executor, id);
}

// Cache apenas durante a chamada do dispatcher. Não persiste preferências nem credenciais.
const catalogs = new Map();
export function discover(executor, bin) {
  if (!bin || !["cursor", "antigravity"].includes(executor)) return [];
  const key = executor + ":" + bin;
  if (!catalogs.has(key)) {
    const { status, stdout } = spawnSync(bin, ["models"], { encoding: "utf8", timeout: 5000, killSignal: "SIGKILL" });
    const lines = status === 0 ? stripVTControlCharacters(stdout).split(/\r?\n/) : [];
    const ids = lines.filter(line => !excluded.test(line))
      .map(line => line.match(/^[\s*•✓>-]*([a-z0-9][a-z0-9.-]*)(?=\s|:|$)/)?.[1])
      .filter(id => eligible(executor, id));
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

export function resolveModel(task, bin) {
  const { executor, role } = task;
  const profile = profileFor(role, task.profile);
  const strong = !["fast", "balanced"].includes(profile);
  let effort = task.effort ?? (profile === "fast" ? "low" : strong ? "high" : "medium");
  if (!levels.includes(effort)) throw new Error("Esforço inválido.");
  let model = task.model;
  if (model != null) {
    if (!explicitModel(executor, model)) throw new Error("Modelo inválido ou não permitido para " + executor);
  } else if (executor === "codex") {
    model = null;
  } else if (executor === "claude") {
    model = profile === "fast" ? "haiku" : strong ? "opus" : "sonnet";
  } else {
    const ids = discover(executor, bin);
    const level = effort === "max" ? "xhigh" : effort;
    const preferred = executor === "cursor" ? (strong ? "xai" : "cursor") : "google";
    const score = id => 2 * Number(familyOf(executor, id) === preferred) + Number(id.endsWith("-" + level));
    // Em empate respeita a ordem da CLI, sem comparar versões como strings.
    model = ids.sort((a, b) => score(b) - score(a))[0];
    if (!model) throw new Error("Catálogo de " + executor + " indisponível ou sem modelo compatível. Escolha outro executor ou informe um modelo.");
  }
  if (executor === "cursor" || executor === "antigravity") {
    const id = executor === "cursor" ? cursorModelId(model, effort) : agyModelId(model, effort);
    effort = id.match(suffix)?.[1] ?? effort;
  }
  return { model, effort };
}

// Claude não tem catálogo na CLI: os apelidos dela são estáveis.
export const CLAUDE_MODELS = ["haiku", "sonnet", "opus", "fable"];
// Reserva do Codex, só quando o catálogo dele não existe ou não abre.
export const CODEX_KNOWN = ["gpt-6.3-astra", "gpt-6.2-sol"];

// O Codex guarda o catálogo da conta em $CODEX_HOME/models_cache.json (padrão ~/.codex). Lê os
// modelos visíveis; sem o arquivo, usa a reserva.
export function codexModels(env = process.env) {
  const home = env.CODEX_HOME || path.join(os.homedir(), ".codex");
  try {
    const data = JSON.parse(fs.readFileSync(path.join(home, "models_cache.json"), "utf8"));
    const ids = (Array.isArray(data.models) ? data.models : [])
      .filter((m) => m && typeof m.slug === "string" && m.visibility !== "hide" && /^[a-z0-9][a-z0-9._-]*$/.test(m.slug))
      .map((m) => m.slug);
    if (ids.length) return { ids, source: "codex_cache" };
  } catch {
    // Sem catálogo legível: reserva.
  }
  return { ids: CODEX_KNOWN, source: "known" };
}

// Versão numérica do id (gpt-6.3-astra -> [6, 3]; gpt-6-astra -> [6]), para achar o mais novo.
function versionOf(id) {
  const match = String(id).match(/-(\d+(?:\.\d+)*)(?:-|$)/);
  return match ? match[1].split(".").map(Number) : [];
}

function newer(a, b) {
  const va = versionOf(a), vb = versionOf(b);
  for (let i = 0; i < Math.max(va.length, vb.length); i++) {
    const d = (va[i] ?? 0) - (vb[i] ?? 0);
    if (d) return d > 0;
  }
  return false;
}
const VENDOR = new Set(["gpt", "gemini", "claude", "codex"]);

// Id sem o sufixo de esforço, só nos executores que põem o esforço no nome (grok-4.7-high -> grok-4.7
// no Cursor, gemini-4-neon-high -> gemini-4-neon no Antigravity). Nos outros, -max é parte do id.
// O esforço no nome vai até xhigh (max vira xhigh no id): -max nunca é sufixo de esforço.
const nameEffort = /-(low|medium|high|xhigh)$/;
export function baseModel(id, executor) {
  if (executor === "cursor") return String(id).replace(/-fast$/, "").replace(nameEffort, "");
  if (executor === "antigravity") return String(id).replace(nameEffort, "");
  return String(id);
}

// Apelido: a última palavra do id que não é número nem fabricante (gpt-6.2-astra -> astra,
// grok-4.7 -> grok, gemini-4-neon -> neon).
export function aliasOf(id, executor) {
  const base = baseModel(id, executor);
  const words = base.split("-").filter((w) => w && !/^\d/.test(w) && !VENDOR.has(w));
  return words.length ? words[words.length - 1] : base;
}

// Catálogo atual: Claude e Codex conhecidos, Cursor e Antigravity pela CLI.
export function catalog(bins) {
  const entries = [];
  const add = (executor, id) => {
    const model = baseModel(id, executor);
    if (entries.some((e) => e.executor === executor && e.model === model)) return;
    entries.push({ executor, model, alias: aliasOf(model, executor), family: familyOf(executor, model), available: Boolean(bins[executor]) });
  };
  for (const id of CLAUDE_MODELS) add("claude", id);
  const codex = codexModels();
  for (const id of codex.ids) add("codex", id);
  for (const executor of ["cursor", "antigravity"]) for (const id of discover(executor, bins[executor])) add(executor, id);
  // O apelido aponta para o modelo mais novo da família em cada executor; os outros só pelo id.
  for (const entry of entries) {
    entry.latest = !entries.some((other) => other !== entry && other.executor === entry.executor && other.alias === entry.alias && newer(other.model, entry.model));
    if (entry.executor === "codex") entry.source = codex.source;
  }
  return entries;
}

// Resolve um nome dito pelo usuário (apelido ou id) para executor e modelo. Restrito ao executor,
// se ele vier. Ambíguo ou desconhecido: erro com as opções.
export function resolveAlias(name, entries, executor) {
  const pool = executor ? entries.filter((e) => e.executor === executor) : entries;
  const exact = pool.filter((e) => e.model === name);
  const found = exact.length ? exact : pool.filter((e) => e.alias === name && e.latest !== false);
  if (found.length === 1) return found[0];
  const options = (found.length ? found : pool).map((e) => `${e.alias} (${e.executor}:${e.model})`).join(", ");
  if (found.length > 1) throw new Error(`"${name}" é ambíguo: ${options}. Use executor:modelo.`);
  throw new Error(`Modelo "${name}" desconhecido${executor ? " para " + executor : ""}. Opções: ${options}. Rode models para ver a lista.`);
}
