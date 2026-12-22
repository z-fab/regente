import { spawnSync } from "node:child_process";
import { stripVTControlCharacters } from "node:util";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const EXECUTORS = ["claude", "codex", "cursor", "antigravity"];
export const LEVELS = ["low", "medium", "high", "xhigh", "max"];
const suffix = /-(low|medium|high|xhigh|max)(?:-fast)?$/;
const MODEL_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/;

// The coordinator's harness: used for the native handoff and to avoid recursion; it excludes no executor.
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

// Family from the vendor in the model id, not from the executor: a Cursor with grok and gpt has a
// cross review on its own. Without a recognizable vendor (or without a model, on the CLI default), the
// family is presumed from the executor and blocks nothing.
const SINGLE_VENDOR = { codex: "openai", claude: "anthropic" };

export function familyOf(executor, model) {
  const id = String(model || "").toLowerCase();
  const vendor = /^(?:gpt|o\d+|codex)(?:[-.]|$)/.test(id) ? "openai"
    : /^(?:claude|opus|sonnet|haiku|fable)(?:[-.]|$)/.test(id) ? "anthropic"
    : /^gemini(?:[-.]|$)/.test(id) ? "google"
    : /^grok(?:[-.]|$)/.test(id) ? "xai" : null;
  if (vendor) return { family: vendor, presumed: false };
  // Codex and Claude run only their own vendor's models: without a model (CLI default) the family is certain.
  if (!id && SINGLE_VENDOR[executor]) return { family: SINGLE_VENDOR[executor], presumed: false };
  return { family: `${executor}?`, presumed: true };
}

// Id without the effort suffix, only in executors that put the effort in the name (grok-4.7-high -> grok-4.7
// in Cursor, gemini-4-neon-high -> gemini-4-neon in Antigravity). In the others, -max is part of the id.
const nameEffort = /-(low|medium|high|xhigh)$/;
export function baseModel(id, executor) {
  if (executor === "cursor") return String(id).replace(/-fast$/, "").replace(nameEffort, "");
  if (executor === "antigravity") return String(id).replace(nameEffort, "");
  return String(id);
}

// Independence level of a review relative to the author.
export function independence(author, reviewer) {
  const a = familyOf(author.executor, author.model);
  const r = familyOf(reviewer.executor, reviewer.model);
  if (!a.presumed && !r.presumed && a.family !== r.family) return "cross_family";
  const id = (spec) => `${spec.executor}:${spec.model ? baseModel(spec.model, spec.executor) : "(default)"}`;
  const sameModel = author.model && reviewer.model
    ? baseModel(author.model, author.executor) === baseModel(reviewer.model, reviewer.executor)
    : id(author) === id(reviewer);
  return sameModel ? "same_model_clean_context" : "same_family_other_model";
}

export const INDEPENDENCE = ["same_model_clean_context", "same_family_other_model", "cross_family"];

// Cached only during the dispatcher call. Preferences and credentials are not persisted.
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

// The Claude CLI aliases always point to the newest version of each line.
export const CLAUDE_MODELS = ["opus", "sonnet", "haiku", "fable"];

// Codex keeps the account catalog in $CODEX_HOME/models_cache.json (default ~/.codex).
export function codexModels(env = process.env) {
  const home = env.CODEX_HOME || path.join(os.homedir(), ".codex");
  try {
    const data = JSON.parse(fs.readFileSync(path.join(home, "models_cache.json"), "utf8"));
    const ids = (Array.isArray(data.models) ? data.models : [])
      .filter((m) => m && validModel(m.slug) && m.visibility !== "hide")
      .map((m) => m.slug);
    if (ids.length) return { ids, source: "codex_cache" };
  } catch {
    // No readable catalog.
  }
  return { ids: [], source: "unavailable" };
}

// Models available now in an installed executor, with the family of each one.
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
