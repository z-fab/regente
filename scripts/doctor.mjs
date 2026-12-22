import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { globalFile, loadConfig, readConfigFile, REPO_FILE, writeConfig } from "./config.mjs";
import { BINS, canaryNext, canaryValid, insideClaudeCode, readCanary, runCanary, toolVersion } from "./executors.mjs";
import { repoTop } from "./git.mjs";
import { MAX_ATTEMPTS } from "./lifecycle.mjs";
import { activeLimits } from "./limits.mjs";
import { EXECUTORS, modelsOf, origin } from "./models.mjs";
import { fail, next } from "./output.mjs";

// Diagnóstico dos executores e configuração inicial.

// Login detectável sem chamar a CLI: o Codex guarda a sessão em $CODEX_HOME/auth.json. Nos outros, null.
function authOf(executor) {
  if (executor !== "codex") return null;
  const home = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
  return fs.existsSync(path.join(home, "auth.json")) ? "logged_in" : "not_logged_in";
}

// Executores que aprovam ferramenta sozinhos e por isso só rodam com o teste de sandbox válido.
const CANARY_EXECUTORS = ["antigravity", "claude"];

// Por executor: instalado, versão, login (quando detectável), teste da sandbox, limite confirmado
// e os modelos disponíveis agora, com a família pelo fabricante no id.
// O diagnóstico e a config global valem em qualquer pasta. Só um --repo pedido precisa ser do git.
function currentRepo(opts) {
  try {
    return repoTop(path.resolve(opts.repo || process.cwd()));
  } catch (error) {
    if (opts.repo || opts["repo-local"] === true || error.code !== "not_a_repository") throw error;
    return null;
  }
}

export function doctor(opts) {
  const top = currentRepo(opts);
  const limits = activeLimits();
  const executors = {};
  for (const executor of EXECUTORS) {
    const bin = BINS[executor]();
    const entry = { installed: Boolean(bin) };
    if (bin) {
      entry.version = toolVersion(bin);
      entry.auth = authOf(executor);
      const native = executor === "claude" && insideClaudeCode();
      if (native) entry.via = "ferramenta Agent (subagentes regente:build e regente:review)";
      if (CANARY_EXECUTORS.includes(executor) && !native) {
        const canary = [true, executor].includes(opts.canary) ? runCanary(executor) : readCanary(executor);
        const valid = canaryValid(canary, bin);
        entry.sandbox = canary ? { ...canary, valid, ...(!valid && { next_action: canaryNext(executor) }) }
          : { valid: false, next_action: next(`doctor --canary ${executor}`, "Roda o teste da sandbox antes do primeiro uso.") };
      }
      Object.assign(entry, modelsOf(executor, bin));
    }
    const limited = Object.entries(limits).filter(([key]) => key === executor || key.startsWith(executor + "-"));
    if (limited.length) entry.limits = Object.fromEntries(limited);
    executors[executor] = entry;
  }
  const effective = loadConfig(top);
  const families = [...new Set(Object.values(executors).flatMap((entry) => (entry.models || []).filter((m) => !m.presumed).map((m) => m.family)))];
  return { code: 0, body: { repo: top, origin: origin(), executors, families, config: effective.config, config_files: effective.files,
    ...(effective.warnings.length ? { warnings: effective.warnings } : {}), max_attempts: MAX_ATTEMPTS,
    ...(!effective.files.global && !effective.files.repo ? { next_action: next("init", "Sem config: registre harnesses, proibidos e padrões.") } : {}) } };
}

const INIT_QUESTIONS = [
  { key: "harnesses", question: "Quais harnesses o Regente pode usar?", flag: "--harnesses a,b" },
  { key: "never", question: "Algum executor ou modelo nunca deve ser chamado? (executor ou executor:glob, como cursor:claude-*)", flag: "--never x,y" },
  { key: "implement", question: "Executor e modelo padrão para implementar?", flag: "--implement executor:modelo" },
  { key: "review", question: "Executor e modelo padrão para revisar?", flag: "--review executor:modelo" },
  { key: "ask", question: "Um a três executor:modelo padrão para consultar?", flag: "--ask executor:modelo,executor:modelo" },
];

const list = (value) => [].concat(value).flatMap((item) => String(item).split(",")).map((item) => item.trim()).filter(Boolean);

// init sem flags devolve o que o doctor achou e as perguntas; com flags grava o arquivo (global ou,
// com --repo-local, o .regente.json do repositório). --show mostra a config efetiva e a origem.
export function init(opts) {
  const top = currentRepo(opts);
  if (opts.show === true) {
    const effective = loadConfig(top);
    return { code: 0, body: { config: effective.config, sources: effective.sources, files: effective.files,
      ...(effective.warnings.length ? { warnings: effective.warnings } : {}) } };
  }
  const given = ["harnesses", "never", "implement", "review", "ask"].filter((key) => opts[key] !== undefined);
  if (!given.length) {
    const found = doctor({ repo: top || undefined }).body;
    const available = Object.fromEntries(Object.entries(found.executors).filter(([, entry]) => entry.installed)
      .map(([executor, entry]) => [executor, (entry.models || []).map((m) => `${m.id} (${m.family}${m.presumed ? ", presumida" : ""})`)]));
    return { code: 0, body: { available, families: found.families, current: found.config, questions: INIT_QUESTIONS,
      next_action: next(`init ${INIT_QUESTIONS.map((q) => q.flag).join(" ")}`, "Faça as perguntas de questions ao usuário e troque os valores pelas respostas; tire a flag sem resposta. --repo-local grava no repositório.") } };
  }
  const file = opts["repo-local"] === true ? path.join(top, REPO_FILE) : globalFile();
  const config = readConfigFile(file) || {};
  if (opts.harnesses !== undefined) config.harnesses = list(opts.harnesses);
  if (opts.never !== undefined) config.never = list(opts.never);
  for (const key of ["implement", "review", "ask"]) {
    if (opts[key] === undefined) continue;
    const values = list(opts[key]);
    if (key !== "ask" && values.length !== 1) fail("invalid_arguments", `--${key} recebe um executor:modelo.`, { flag: `--${key}` });
    config.defaults = { ...config.defaults, [key]: key === "ask" ? values : values[0] };
  }
  writeConfig(file, config);
  return { code: 0, body: { file, config, next_action: next("init --show", "Mostra a config efetiva e a origem de cada valor.") } };
}
