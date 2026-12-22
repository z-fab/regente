import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EXECUTORS, validModel } from "./models.mjs";
import { fail } from "./output.mjs";

// User preferences: allowed harnesses, forbidden ones and defaults per activity. The global file
// applies to every repository; the .regente.json at the repository root can only restrict.
export const ACTIVITIES = ["implement", "review", "ask"];
export const REPO_FILE = ".regente.json";

export function configHome(env = process.env) {
  if (env.REGENTE_CONFIG_HOME) return path.resolve(env.REGENTE_CONFIG_HOME);
  return path.join(env.XDG_CONFIG_HOME ? path.resolve(env.XDG_CONFIG_HOME) : path.join(os.homedir(), ".config"), "regente");
}

export function globalFile(env = process.env) {
  return path.join(configHome(env), "config.json");
}

// "executor" or "executor:model" (the model is optional: without it the CLI default applies).
export function parseSpec(text, what = "executor:model") {
  if (typeof text !== "string" || !text.trim()) fail("invalid_executor", `${what} is empty.`, { value: text });
  const [executor, model, extra] = text.trim().split(":");
  if (extra !== undefined || !EXECUTORS.includes(executor) || (model !== undefined && !validModel(model))) {
    fail("invalid_executor", `Invalid ${what}: "${text}". Use executor or executor:model, with executor one of ${EXECUTORS.join(", ")}.`, { value: text });
  }
  return { executor, model: model ?? null };
}

function validRule(rule) {
  if (typeof rule !== "string") return false;
  const [executor, glob, extra] = rule.split(":");
  return extra === undefined && EXECUTORS.includes(executor) && (glob === undefined || /^[a-z0-9._*?-]+$/.test(glob));
}

export function validate(config, file) {
  const bad = (detail, field) => fail("invalid_config", `Invalid configuration in ${file}: ${detail}`, { file, field });
  if (!config || typeof config !== "object" || Array.isArray(config)) bad("expected a JSON object.");
  for (const key of Object.keys(config)) if (!["harnesses", "never", "defaults"].includes(key)) bad(`unknown field ${key}.`, key);
  if (config.harnesses !== undefined && (!Array.isArray(config.harnesses) || config.harnesses.some((h) => !EXECUTORS.includes(h)))) {
    bad(`harnesses accepts ${EXECUTORS.join(", ")}.`, "harnesses");
  }
  if (config.never !== undefined && (!Array.isArray(config.never) || !config.never.every(validRule))) {
    bad('never accepts "executor" or "executor:model-glob", such as "cursor:claude-*".', "never");
  }
  const defaults = config.defaults ?? {};
  if (typeof defaults !== "object" || Array.isArray(defaults)) bad("defaults must be an object.", "defaults");
  for (const [key, value] of Object.entries(defaults)) {
    if (!ACTIVITIES.includes(key)) bad(`defaults.${key} does not exist: use ${ACTIVITIES.join(", ")}.`, `defaults.${key}`);
    const list = key === "ask" ? value : [value];
    if (!Array.isArray(list) || !list.length || list.length > 3) bad(`defaults.${key} is invalid.`, `defaults.${key}`);
    for (const item of list) {
      try { parseSpec(item, `defaults.${key}`); } catch (error) { bad(error.message, `defaults.${key}`); }
    }
  }
  return config;
}

function readConfig(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  let config;
  try { config = JSON.parse(text); } catch (error) { fail("invalid_config", `Unreadable configuration in ${file}: ${error.message}`, { file }); }
  return validate(config, file);
}

const globRe = (glob) => new RegExp("^" + glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$");

// The rule that refuses ({ reason, message }), or null. A model pattern does not reach the CLI default (no model).
export function forbidden(config, executor, model) {
  if (config.harnesses && !config.harnesses.includes(executor)) {
    return { reason: "not_in_harnesses", message: `${executor} is not in harnesses (${config.harnesses.join(", ")}).` };
  }
  for (const rule of config.never || []) {
    const [ruleExecutor, glob] = rule.split(":");
    if (ruleExecutor !== executor) continue;
    if (glob === undefined) return { reason: "never", rule, message: `${executor} is in never.` };
    if (model && globRe(glob).test(model)) return { reason: "never", rule, message: `${executor}:${model} matches the never rule "${rule}".` };
  }
  return null;
}

// Effective config: the global one, restricted by the repository's. Each value says where it came from.
export function loadConfig(repo, env = process.env) {
  const files = { global: globalFile(env), repo: repo ? path.join(repo, REPO_FILE) : null };
  const global = readConfig(files.global);
  const local = files.repo ? readConfig(files.repo) : null;
  const config = {};
  const sources = {};
  const warnings = [];
  if (global?.harnesses || local?.harnesses) {
    config.harnesses = global?.harnesses && local?.harnesses
      ? global.harnesses.filter((h) => local.harnesses.includes(h))
      : (global?.harnesses || local.harnesses);
    sources.harnesses = global?.harnesses && local?.harnesses ? "global+repo" : global?.harnesses ? "global" : "repo";
  }
  const never = [...new Set([...(global?.never || []), ...(local?.never || [])])];
  if (never.length) {
    config.never = never;
    sources.never = global?.never?.length && local?.never?.length ? "global+repo" : global?.never?.length ? "global" : "repo";
  }
  const defaults = {};
  for (const key of ACTIVITIES) {
    const fromRepo = local?.defaults?.[key];
    const repoOk = fromRepo !== undefined && [].concat(fromRepo).every((item) => {
      const spec = parseSpec(item);
      const refusal = forbidden(config, spec.executor, spec.model);
      if (refusal) warnings.push({ code: "default_ignored", source: "repo", activity: key, message: `defaults.${key} from the repository ignored: ${refusal.message}` });
      return !refusal;
    });
    if (repoOk) {
      defaults[key] = fromRepo;
      sources[`defaults.${key}`] = "repo";
    } else if (global?.defaults?.[key] !== undefined) {
      const ok = [].concat(global.defaults[key]).every((item) => {
        const spec = parseSpec(item);
        const refusal = forbidden(config, spec.executor, spec.model);
        if (refusal) warnings.push({ code: "default_ignored", source: "global", activity: key, message: `global defaults.${key} ignored: ${refusal.message}` });
        return !refusal;
      });
      if (ok) {
        defaults[key] = global.defaults[key];
        sources[`defaults.${key}`] = "global";
      }
    }
  }
  if (Object.keys(defaults).length) config.defaults = defaults;
  return { config, sources, files: { global: global ? files.global : null, repo: local ? files.repo : null }, warnings };
}

// Without a global config, the repository alone decides where the code and the question go: say so.
export function repoDefaultWarning({ config, sources, files }, activity) {
  if (files.global || sources[`defaults.${activity}`] !== "repo") return [];
  const chosen = [].concat(config.defaults[activity]).join(", ");
  return [{ code: "provider_from_repo", activity, message: `${chosen} came from the repository's ${REPO_FILE}, and there is no global config that allows or forbids it. Confirm the provider with the user, or record their choice with init.` }];
}

export function writeConfig(file, config) {
  validate(config, file);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2) + "\n");
  fs.renameSync(tmp, file);
  return file;
}

export function readConfigFile(file) {
  return readConfig(file);
}
