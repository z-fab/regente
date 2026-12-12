import { spawnSync } from "node:child_process";
import { stripVTControlCharacters } from "node:util";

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
