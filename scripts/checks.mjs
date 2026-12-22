import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fail } from "./output.mjs";
import { dropBox, openBoxes, runWorktreesDir, scratchRoot, stateRoot } from "./state.mjs";

const text = value => typeof value === "string" && value.trim() && !value.includes("\0");
const fields = new Set("id task_key brief allowed_paths acceptance executor model effort risk max_attempts timeout_sec context_files allow_dirty_base setup tests candidates".split(" "));
const REMOVED = { role: "papel saiu: o executor e o modelo vêm do contrato ou da config", profile: "perfil saiu: informe executor e model",
  isolation: "toda execução roda em worktree", confirm_inplace: "inplace saiu", base_sha: "o plano parte sempre do HEAD", repo: "use --repo na linha de comando", brief_path: "ponha o pedido em brief",
  guard_ignore: "a guarda tem uma regra só: mudança fora de allowed_paths não bloqueia e o aceite pede --ack",
  guard_tolerate: "a guarda tem uma regra só: mudança fora de allowed_paths não bloqueia e o aceite pede --ack" };

// O caminho está dentro de allowed_paths (pasta com / no fim, ou o próprio arquivo), sem
// distinguir caixa nem forma Unicode: num disco sem distinção de caixa, SRC/x é src/x.
export function inScope(file, allowed = []) {
  const norm = (value) => value.normalize("NFC").toLowerCase();
  const f = norm(file);
  return allowed.some((item) => {
    const a = norm(item);
    return a.endsWith("/") ? f.startsWith(a) || f === a.slice(0, -1) : f === a || f.startsWith(a + "/");
  });
}

export function overlapsScope(a, b) {
  return inScope(a, [b]) || inScope(b, [a]);
}

export const relative = p => text(p) && !p.startsWith("/") && !/[\\*?]/.test(p) &&
  !p.replace(/\/$/, "").split("/").some(part => ["", ".", "..", ".git"].includes(part));

function checkTests(tests, allowed) {
  if (!tests || typeof tests !== "object" || Array.isArray(tests) || Object.keys(tests).some(key => !["visible", "hidden"].includes(key))) {
    fail("invalid_contract", "tests aceita visible e hidden.", { field: "tests" });
  }
  const { visible = [], hidden = [] } = tests;
  if (!Array.isArray(visible) || !visible.every(relative)) fail("invalid_contract", "tests.visible exige caminhos relativos do repositório.", { field: "tests.visible" });
  if (!Array.isArray(hidden) || hidden.some(item => !item || Object.keys(item).sort().join() !== "source,target" || !text(item.source) || !relative(item.target) || item.target.endsWith("/"))) {
    fail("invalid_contract", 'tests.hidden exige uma lista de {"source": "<arquivo>", "target": "<caminho relativo no repositório>"}.', { field: "tests.hidden" });
  }
  if (!visible.length && !hidden.length) fail("invalid_contract", "tests está vazio.", { field: "tests" });
  const open = visible.find(p => allowed.some(item => overlapsScope(p, item)));
  if (open) fail("invalid_contract", `tests.visible: ${open} cruza allowed_paths. O executor não pode alterar os testes do coordenador.`, { field: "tests.visible" });
  const targets = hidden.map(item => item.target);
  for (const target of targets) {
    if (targets.filter(other => overlapsScope(target, other)).length > 1) fail("invalid_contract", `tests.hidden: target repetido ou dentro de outro: ${target}.`, { field: "tests.hidden" });
    if (visible.some(p => overlapsScope(target, p))) fail("invalid_contract", `tests.hidden: ${target} cruza tests.visible.`, { field: "tests.hidden" });
    if (allowed.some(p => !p.endsWith("/") && overlapsScope(target, p))) fail("hidden_test_exposed", `tests.hidden: ${target} está em allowed_paths pelo caminho exato, e o executor leria esse caminho.`, { field: "tests.hidden" });
  }
}

export function checkTask(task) {
  for (const key of Object.keys(task)) {
    if (REMOVED[key]) fail("unknown_field", `Campo ${key} não existe mais no contrato: ${REMOVED[key]}.`, { field: key, removed: true });
    if (!fields.has(key)) fail("unknown_field", "Campo desconhecido: " + key, { field: key });
  }
  if (!text(task.brief)) fail("invalid_contract", "Informe o objetivo em brief.", { field: "brief" });
  if (task.risk !== undefined && !["normal", "high"].includes(task.risk)) {
    fail("invalid_contract", `risk "${task.risk}" não existe: use "normal" (o padrão) ou "high" (segurança, dados reais, migração, concorrência, dinheiro).`, { field: "risk" });
  }
  if (task.timeout_sec !== undefined && (!Number.isSafeInteger(task.timeout_sec) || task.timeout_sec <= 0)) fail("invalid_contract", "timeout_sec inválido.", { field: "timeout_sec" });
  if (task.max_attempts !== undefined && (!Number.isSafeInteger(task.max_attempts) || task.max_attempts <= 0 || task.max_attempts > 20)) {
    fail("invalid_contract", "max_attempts deve ser um inteiro entre 1 e 20.", { field: "max_attempts" });
  }
  const paths = task.allowed_paths;
  if (!Array.isArray(paths) || !paths.length || !paths.every(relative)) {
    fail("invalid_contract", "allowed_paths exige arquivos ou pastas relativas, com / no fim das pastas.", { field: "allowed_paths" });
  }
  if (!Array.isArray(task.acceptance) || !task.acceptance.length ||
      task.acceptance.some(argv => !Array.isArray(argv) || !argv.length || !argv.every(text))) {
    fail("invalid_contract", 'acceptance exige comandos em listas de argumentos, por exemplo [["npm","test"]].', { field: "acceptance" });
  }
  if (task.tests !== undefined) checkTests(task.tests, paths);
  if (task.candidates !== undefined) {
    if (task.executor !== undefined || task.model !== undefined) fail("invalid_contract", "candidates substitui executor e model: informe só candidates.", { field: "candidates" });
    if (!Array.isArray(task.candidates) || ![2, 3].includes(task.candidates.length) || !task.candidates.every(text) || new Set(task.candidates.map(item => item.trim())).size !== task.candidates.length) {
      fail("invalid_contract", 'candidates exige 2 ou 3 executor:modelo distintos, como ["codex:<m>", "cursor:<m>"].', { field: "candidates" });
    }
  }
}

export function scopeError(run, paths) {
  if (!paths.length) return "empty_diff";
  if (paths.some(p => !run.allowed_paths.some(base => base.endsWith("/") ? p.startsWith(base) : p === base))) return "outside_scope";
}

export function reviewRequired(run, paths) {
  return run.risk === "high" || paths.some(p => /(^|[._/-])(auth|security|permissions?|migrations?|payments?|billing|wallet|secrets?|credentials?|prod|production)([._/-]|$)/i.test(p));
}

const within = (file, dir) => file === dir || file.startsWith(dir + path.sep);

// Roda o comando com um vigia no mesmo grupo de processos: se quem chamou morrer, o grupo morre junto,
// como faz o --die-with-parent do bwrap.
const WATCHED = 'caller=$1; shift; (while kill -0 "$caller"; do sleep 1; done; kill -9 -$$) </dev/null >/dev/null 2>&1 & exec "$@"';

// Os comandos vêm do plano aprovado e rodam sem shell implícito. Se o isolamento do sistema não estiver
// disponível, nenhuma validação ganha um passe livre. O código do executor roda aqui: `closed` são as
// pastas e os arquivos que ele não lê (só `cwd` e `tmp` reabrem dentro deles). Com `hidden`, fecha também
// o que passaria um teste oculto da rodada com ele para a próxima tentativa: memória compartilhada,
// preferências e área de transferência sobrevivem ao processo; a lista de processos e os sinais mostrariam
// um que escapou do grupo (setsid). No Linux os namespaces já separam isso e nada sobrevive à rodada.
export function isolated(argv, { cwd, tmp, closed = [], hidden = false, platform = process.platform }) {
  if (platform === "darwin") {
    const rule = (kind, dirs) => dirs.map((dir) => ` (${kind} ${JSON.stringify(dir)})`).join("");
    // Resolver o caminho real de cwd exige o stat das pastas acima dele, mas não a listagem.
    const above = [];
    for (const open of [cwd, tmp]) {
      for (let dir = path.dirname(open); closed.some((item) => within(dir, item)); dir = path.dirname(dir)) above.push(dir);
    }
    const policy = "(version 1)(allow default)(deny network*)(deny job-creation)(deny lsopen)(deny appleevent-send)" +
      `(deny file-write*)(allow file-write*${rule("subpath", [cwd, tmp])} (literal "/dev/null"))(deny file-write*${rule("subpath", [path.join(cwd, ".git")])})` +
      (closed.length ? `(deny file-read*${rule("subpath", closed)})(allow file-read*${rule("subpath", [cwd, tmp])})` : "") +
      (above.length ? `(allow file-read-metadata${rule("literal", above)})` : "") +
      (hidden ? "(deny ipc-posix-shm-write*)(deny ipc-sysv*)(deny user-preference-write)(deny mach-lookup (global-name \"com.apple.pasteboard.1\") (global-name \"com.apple.sysmond\"))" +
        "(deny process-info*)(allow process-info* (target self))(deny signal)(allow signal (target same-sandbox))(deny sysctl-read (sysctl-name-prefix \"kern.proc\"))" : "");
    return ["/bin/sh", "-c", WATCHED, "sh", String(process.pid), "/usr/bin/sandbox-exec", "-p", policy, ...argv];
  }
  if (platform === "linux") {
    const hide = closed.flatMap((item) => (fs.statSync(item).isDirectory() ? ["--tmpfs", item] : ["--ro-bind", "/dev/null", item]));
    return ["bwrap", "--die-with-parent", "--unshare-all", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", ...hide,
      "--bind", cwd, cwd, "--ro-bind", path.join(cwd, ".git"), path.join(cwd, ".git"), "--bind", tmp, tmp, "--chdir", cwd, "--", ...argv];
  }
  fail("verification_unavailable", "Verificação isolada indisponível neste sistema.", { exit: 8 });
}

// O que os critérios não leem: todo o estado, as cópias e os temporários de outras rodadas, as outras
// worktrees do repositório e os arquivos de onde vieram os testes ocultos.
function closedPaths(run) {
  const sources = (run.tests?.hidden || []).map((item) => path.resolve(run.repo, item.source));
  return [stateRoot(), scratchRoot(), runWorktreesDir(run.repo), ...sources].filter((item) => fs.existsSync(item)).map((item) => fs.realpathSync(item));
}

// Prazo de cada critério (ORCHESTRATOR_CHECK_TIMEOUT_SEC muda; o padrão é 300 s).
export function checkTimeoutSec(env = process.env) {
  const value = Number(env.ORCHESTRATOR_CHECK_TIMEOUT_SEC);
  return Number.isFinite(value) && value > 0 ? value : 300;
}

// O critério não chegou a rodar por falha da sandbox.
export const sandboxFailed = check => !check.timed_out && (check.exit_code === null || /sandbox-exec:|sandbox_apply:|^bwrap:/m.test(check.detail || ""));

// Para no primeiro critério que falha; com `all`, roda todos.
export function runChecks(run, { all = false } = {}) {
  const cwd = fs.realpathSync(run.worktree);
  // Na pasta da execução: se ela morrer no meio, o temporário sai junto com as cópias.
  const tmp = fs.mkdtempSync(path.join(openBoxes(run.repo, run.id), "check-"));
  const env = { PATH: process.env.PATH, HOME: tmp, TMPDIR: tmp, CI: "true", LANG: process.env.LANG };
  const timeout = checkTimeoutSec() * 1000;
  const checks = [];
  const box = { cwd, tmp, closed: closedPaths(run), hidden: Boolean(run.tests?.hidden?.length) };
  try {
    for (const argv of run.acceptance) {
      const [bin, ...args] = isolated(argv, box);
      const start = Date.now();
      const result = spawnSync(bin, args, { cwd, env, encoding: "utf8", timeout, killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024, detached: true });
      // Grupo próprio: o que o critério deixou em segundo plano não chega à próxima rodada.
      if (result.pid) try { process.kill(-result.pid, "SIGKILL"); } catch { /* O grupo já saiu. */ }
      // Estourar o prazo é falha do critério, não da sandbox.
      const timedOut = result.error?.code === "ETIMEDOUT";
      const detail = timedOut ? `Passou do prazo de ${timeout / 1000} s e foi encerrado.` : result.error?.message || (result.stderr || result.stdout || "").trim().slice(-1500);
      checks.push({ argv, exit_code: result.status, duration_ms: Date.now() - start, ...(timedOut && { timed_out: true }), ...(result.status !== 0 && { detail }) });
      if (result.status !== 0 && !all) break;
    }
    return checks;
  } finally {
    dropBox(tmp);
  }
}
