import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EXECUTORS, validModel } from "./models.mjs";

// Preferências do usuário: harnesses permitidos, proibidos e padrões por atividade. O arquivo
// global vale para todos os repositórios; o .regente.json na raiz do repositório só restringe.
export const ACTIVITIES = ["implement", "review", "ask"];
export const REPO_FILE = ".regente.json";

export function configHome(env = process.env) {
  if (env.REGENTE_CONFIG_HOME) return path.resolve(env.REGENTE_CONFIG_HOME);
  return path.join(env.XDG_CONFIG_HOME ? path.resolve(env.XDG_CONFIG_HOME) : path.join(os.homedir(), ".config"), "regente");
}

export function globalFile(env = process.env) {
  return path.join(configHome(env), "config.json");
}

// "executor" ou "executor:modelo" (o modelo é opcional: sem ele vale o padrão da CLI).
export function parseSpec(text, what = "executor:modelo") {
  if (typeof text !== "string" || !text.trim()) throw new Error(`${what} vazio.`);
  const [executor, model, extra] = text.trim().split(":");
  if (extra !== undefined || !EXECUTORS.includes(executor) || (model !== undefined && !validModel(model))) {
    throw new Error(`${what} inválido: "${text}". Use executor ou executor:modelo, com executor ${EXECUTORS.join(", ")}.`);
  }
  return { executor, model: model ?? null };
}

function validRule(rule) {
  if (typeof rule !== "string") return false;
  const [executor, glob, extra] = rule.split(":");
  return extra === undefined && EXECUTORS.includes(executor) && (glob === undefined || /^[a-z0-9._*?-]+$/.test(glob));
}

export function validate(config, file) {
  const fail = (detail) => { throw new Error(`Configuração inválida em ${file}: ${detail}`); };
  if (!config || typeof config !== "object" || Array.isArray(config)) fail("esperado um objeto JSON.");
  for (const key of Object.keys(config)) if (!["harnesses", "never", "defaults"].includes(key)) fail(`campo desconhecido ${key}.`);
  if (config.harnesses !== undefined && (!Array.isArray(config.harnesses) || config.harnesses.some((h) => !EXECUTORS.includes(h)))) {
    fail(`harnesses aceita ${EXECUTORS.join(", ")}.`);
  }
  if (config.never !== undefined && (!Array.isArray(config.never) || !config.never.every(validRule))) {
    fail('never aceita "executor" ou "executor:glob-de-modelo", como "cursor:claude-*".');
  }
  const defaults = config.defaults ?? {};
  if (typeof defaults !== "object" || Array.isArray(defaults)) fail("defaults deve ser um objeto.");
  for (const [key, value] of Object.entries(defaults)) {
    if (!ACTIVITIES.includes(key)) fail(`defaults.${key} não existe: use ${ACTIVITIES.join(", ")}.`);
    const list = key === "ask" ? value : [value];
    if (!Array.isArray(list) || !list.length || list.length > 3) fail(`defaults.${key} inválido.`);
    for (const item of list) {
      try { parseSpec(item, `defaults.${key}`); } catch (error) { fail(error.message); }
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
  try { config = JSON.parse(text); } catch (error) { throw new Error(`Configuração ilegível em ${file}: ${error.message}`); }
  return validate(config, file);
}

const globRe = (glob) => new RegExp("^" + glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$");

// Motivo da recusa, ou null. Um padrão de modelo não alcança o padrão da CLI (modelo ausente).
export function forbidden(config, executor, model) {
  if (config.harnesses && !config.harnesses.includes(executor)) {
    return `${executor} está fora de harnesses (${config.harnesses.join(", ")}).`;
  }
  for (const rule of config.never || []) {
    const [ruleExecutor, glob] = rule.split(":");
    if (ruleExecutor !== executor) continue;
    if (glob === undefined) return `${executor} está em never.`;
    if (model && globRe(glob).test(model)) return `${executor}:${model} casa com a regra never "${rule}".`;
  }
  return null;
}

// Config efetiva: a global, restringida pela do repositório. Cada valor diz de onde veio.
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
      const reason = forbidden(config, spec.executor, spec.model);
      if (reason) warnings.push({ code: "default_ignored", message: `defaults.${key} do repositório ignorado: ${reason}` });
      return !reason;
    });
    if (repoOk) {
      defaults[key] = fromRepo;
      sources[`defaults.${key}`] = "repo";
    } else if (global?.defaults?.[key] !== undefined) {
      const ok = [].concat(global.defaults[key]).every((item) => {
        const spec = parseSpec(item);
        const reason = forbidden(config, spec.executor, spec.model);
        if (reason) warnings.push({ code: "default_ignored", message: `defaults.${key} global ignorado: ${reason}` });
        return !reason;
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
