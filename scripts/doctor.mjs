import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkSandbox } from "./checks.mjs";
import { globalFile, loadConfig, readConfigFile, REPO_FILE, writeConfig } from "./config.mjs";
import { BINS, canaryNext, canaryValid, insideClaudeCode, readCanary, runCanary, toolVersion } from "./executors.mjs";
import { repoTop } from "./git.mjs";
import { MAX_ATTEMPTS } from "./lifecycle.mjs";
import { activeLimits } from "./limits.mjs";
import { EXECUTORS, modelsOf, origin } from "./models.mjs";
import { fail, next } from "./output.mjs";

// Executor diagnostics and initial configuration.

export const VERSION = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

// Login detectable without calling the CLI: Codex keeps the session in $CODEX_HOME/auth.json. For the others, null.
function authOf(executor) {
  if (executor !== "codex") return null;
  const home = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
  return fs.existsSync(path.join(home, "auth.json")) ? "logged_in" : "not_logged_in";
}

// Executors that approve tools by themselves, so they run only with a valid sandbox test.
const CANARY_EXECUTORS = ["antigravity", "claude"];

// For each executor: installed, version, login (when detectable), sandbox test, confirmed usage limit
// and the models available now, with the family taken from the vendor in the id.
// The diagnostics and the global config work in any directory. Only a given --repo must be a git repository.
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
      if (native) entry.via = "Agent tool (subagents regente:build and regente:review)";
      if (CANARY_EXECUTORS.includes(executor) && !native) {
        const canary = [true, executor].includes(opts.canary) ? runCanary(executor) : readCanary(executor);
        const valid = canaryValid(canary, bin);
        entry.sandbox = canary ? { ...canary, valid, ...(!valid && { next_action: canaryNext(executor) }) }
          : { valid: false, next_action: next(`doctor --canary ${executor}`, "Runs the sandbox test before the first use.") };
      }
      Object.assign(entry, modelsOf(executor, bin));
    }
    const limited = Object.entries(limits).filter(([key]) => key === executor || key.startsWith(executor + "-"));
    if (limited.length) entry.limits = Object.fromEntries(limited);
    executors[executor] = entry;
  }
  const effective = loadConfig(top);
  const families = [...new Set(Object.values(executors).flatMap((entry) => (entry.models || []).filter((m) => !m.presumed).map((m) => m.family)))];
  return { code: 0, body: { version: VERSION, repo: top, origin: origin(), executors, families, criteria_sandbox: checkSandbox(), config: effective.config, config_files: effective.files,
    ...(effective.warnings.length ? { warnings: effective.warnings } : {}), max_attempts: MAX_ATTEMPTS,
    ...(!effective.files.global ? { next_action: next("init", "No global config: record harnesses, forbidden ones and defaults.") } : {}) } };
}

const INIT_QUESTIONS = [
  { key: "harnesses", question: "Which harnesses may Regente use?", flag: "--harnesses a,b" },
  { key: "never", question: "Is there an executor or model that must never be called? (executor or executor:glob, such as cursor:claude-*)", flag: "--never x,y" },
  { key: "implement", question: "Default executor and model to implement?", flag: "--implement executor:model" },
  { key: "review", question: "Default executor and model to review?", flag: "--review executor:model" },
  { key: "ask", question: "One to three default executor:model entries to consult?", flag: "--ask executor:model,executor:model" },
];

const list = (value) => [].concat(value).flatMap((item) => String(item).split(",")).map((item) => item.trim()).filter(Boolean);

// init without flags returns what doctor found and the questions; with flags it writes the file (global or,
// with --repo-local, the repository's .regente.json). --show prints the effective config and its origin.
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
      .map(([executor, entry]) => [executor, (entry.models || []).map((m) => `${m.id} (${m.family}${m.presumed ? ", presumed" : ""})`)]));
    return { code: 0, body: { available, families: found.families, current: found.config, questions: INIT_QUESTIONS,
      next_action: next(`init ${INIT_QUESTIONS.map((q) => q.flag).join(" ")}`, "Ask the user the questions in questions and replace the values with the answers; drop any flag without an answer. --repo-local writes to the repository.") } };
  }
  const file = opts["repo-local"] === true ? path.join(top, REPO_FILE) : globalFile();
  const config = readConfigFile(file) || {};
  if (opts.harnesses !== undefined) config.harnesses = list(opts.harnesses);
  if (opts.never !== undefined) config.never = list(opts.never);
  for (const key of ["implement", "review", "ask"]) {
    if (opts[key] === undefined) continue;
    const values = list(opts[key]);
    if (key !== "ask" && values.length !== 1) fail("invalid_arguments", `--${key} takes one executor:model.`, { flag: `--${key}` });
    config.defaults = { ...config.defaults, [key]: key === "ask" ? values : values[0] };
  }
  writeConfig(file, config);
  return { code: 0, body: { file, config, next_action: next("init --show", "Shows the effective config and where each value came from.") } };
}
