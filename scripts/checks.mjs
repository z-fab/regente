import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const text = value => typeof value === "string" && value.trim() && !value.includes("\0");
const fields = new Set("id task_key repo role executor profile model effort isolation base_sha brief acceptance allowed_paths risk timeout_sec setup confirm_inplace allow_dirty_base guard_ignore guard_tolerate context_files".split(" "));

export function checkTask(task) {
  for (const key of Object.keys(task)) if (!fields.has(key)) throw new Error("Campo desconhecido: " + key);
  if (!text(task.brief)) throw new Error("Informe o objetivo em brief.");
  if (!["worktree", "inplace"].includes(task.isolation)) throw new Error("isolation inválida.");
  if (task.isolation === "inplace" && task.confirm_inplace !== true) throw new Error("inplace exige confirm_inplace true.");
  if (task.risk !== undefined && !["normal", "high"].includes(task.risk)) {
    throw new Error(`risk "${task.risk}" não existe: use "normal" (o padrão) ou "high" (segurança, dados reais, migração, concorrência, dinheiro).`);
  }
  if (task.timeout_sec !== undefined && (!Number.isSafeInteger(task.timeout_sec) || task.timeout_sec <= 0)) throw new Error("timeout_sec inválido.");
  if (task.role === "explore") {
    if (task.setup || task.isolation !== "worktree") throw new Error("explore exige worktree sem setup.");
    task.allowed_paths = [];
    task.acceptance = [];
    return;
  }
  const paths = task.allowed_paths;
  if (!Array.isArray(paths) || !paths.length || paths.some(p => !text(p) || p.startsWith("/") ||
      /[\\*?]/.test(p) || p.replace(/\/$/, "").split("/").some(part => ["", ".", "..", ".git"].includes(part)))) {
    throw new Error("allowed_paths exige arquivos ou pastas relativas, com / no fim das pastas.");
  }
  if (!Array.isArray(task.acceptance) || !task.acceptance.length ||
      task.acceptance.some(argv => !Array.isArray(argv) || !argv.length || !argv.every(text))) {
    throw new Error('acceptance exige comandos em listas de argumentos, por exemplo [["npm","test"]].');
  }
}

export function scopeError(run, paths) {
  if (!paths.length) return "empty_diff";
  if (paths.some(p => !run.allowed_paths.some(base => base.endsWith("/") ? p.startsWith(base) : p === base))) return "outside_scope";
}

export function reviewRequired(run, paths) {
  return run.risk === "high" || paths.some(p => /(^|[._/-])(auth|security|permissions?|migrations?|payments?|billing|wallet|secrets?|credentials?|prod|production)([._/-]|$)/i.test(p));
}

// Os comandos vêm do plano aprovado e rodam sem shell implícito. Se o isolamento
// do sistema não estiver disponível, nenhuma validação ganha um passe livre.
function isolated(argv, cwd, tmp) {
  if (process.platform === "darwin") {
    const allow = [cwd, tmp].map(dir => "(subpath " + JSON.stringify(dir) + ")").join(" ");
    const policy = "(version 1)(allow default)(deny network*)(deny file-write*)" +
      "(allow file-write* " + allow + " (literal \"/dev/null\"))(deny file-write* (subpath " + JSON.stringify(path.join(cwd, ".git")) + "))";
    return ["/usr/bin/sandbox-exec", "-p", policy, ...argv];
  }
  if (process.platform === "linux") {
    return ["bwrap", "--die-with-parent", "--unshare-all", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc",
      "--bind", cwd, cwd, "--ro-bind", path.join(cwd, ".git"), path.join(cwd, ".git"), "--bind", tmp, tmp, "--chdir", cwd, "--", ...argv];
  }
  throw new Error("Verificação isolada indisponível neste sistema.");
}

// Prazo de cada critério (ORCHESTRATOR_CHECK_TIMEOUT_SEC muda; o padrão é 300 s).
export function checkTimeoutSec(env = process.env) {
  const value = Number(env.ORCHESTRATOR_CHECK_TIMEOUT_SEC);
  return Number.isFinite(value) && value > 0 ? value : 300;
}

export function runChecks(run) {
  const cwd = fs.realpathSync(run.worktree);
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "regente-check-")));
  const env = { PATH: process.env.PATH, HOME: tmp, TMPDIR: tmp, CI: "true", LANG: process.env.LANG };
  const timeout = checkTimeoutSec() * 1000;
  const checks = [];
  try {
    for (const argv of run.acceptance) {
      const [bin, ...args] = isolated(argv, cwd, tmp);
      const start = Date.now();
      const result = spawnSync(bin, args, { cwd, env, encoding: "utf8", timeout, killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024 });
      // Estourar o prazo é falha do critério, não da sandbox.
      const timedOut = result.error?.code === "ETIMEDOUT";
      const detail = timedOut ? `Passou do prazo de ${timeout / 1000} s e foi encerrado.` : result.error?.message || (result.stderr || result.stdout || "").trim().slice(-1500);
      checks.push({ argv, exit_code: result.status, duration_ms: Date.now() - start, ...(timedOut && { timed_out: true }), ...(result.status !== 0 && { detail }) });
      if (result.status !== 0) break;
    }
    return checks;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
