import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { forbidden, parseSpec } from "./config.mjs";
import { runGit } from "./git.mjs";
import { detectAuth, detectLimit } from "./limits.mjs";
import { agyModelId, cursorModelId, EXECUTORS, familyOf, LEVELS, validModel } from "./models.mjs";
import { fail, next } from "./output.mjs";
import { loadRole, promptFor, REPORT_SCHEMA } from "./prompt.mjs";
import { ensureDir, repoKey, scratchRoot, stateRoot } from "./state.mjs";

// As CLIs dos executores: binários, comandos, saídas, sessão e teste da sandbox.

export const BINS = { claude: claudeBin, cursor: cursorBin, antigravity: agyBin, codex: codexBin };

function which(bin) {
  const result = spawnSync("which", [bin], { encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() : null;
}

function codexBin() {
  return process.env.ORCHESTRATOR_CODEX_BIN || which("codex");
}

function agyBin() {
  return process.env.ORCHESTRATOR_AGY_BIN || which("agy");
}

function cursorBin() {
  return process.env.ORCHESTRATOR_CURSOR_BIN || which("agent") || which("cursor-agent");
}

// Com --json, o Codex manda o erro de cota como evento no stdout ({"type":"error"} ou
// {"type":"turn.failed"}), não no stderr. Só esses eventos contam: texto do modelo no
// stdout que cite "usage limit" não fecha a cota.
export function errorEvents(stdout) {
  const isError = (event) => event && typeof event === "object" && (
    /(^|\.)(error|failed)$/.test(String(event.type || ""))
    || event.is_error === true
    || event.subtype === "error"
    || event.event === "error"
    || (event.event === "result" && event.result && event.result.status !== "SUCCESS")
  );
  const found = [];
  for (const line of stdout.split("\n")) {
    if (!line.trim().startsWith("{")) continue;
    try {
      const event = JSON.parse(line);
      if (isError(event)) found.push(line);
    } catch {
      // Partial JSONL lines are ignored.
    }
  }
  return found.join("\n");
}

// Executores que aprovam ferramenta sozinhos sem interação (agy; Claude Code em -p fora do
// Claude Code) só rodam depois de um teste real da sandbox, refeito por versão e a cada sete
// dias. O agy não falha quando a sandbox falta: só deixa de conter.
export function toolVersion(bin) {
  const result = spawnSync(bin, ["--version"], { encoding: "utf8", timeout: 10000 });
  return result.status === 0 ? result.stdout.trim().split("\n")[0] : null;
}

function canaryFile(executor = "antigravity") {
  return path.join(stateRoot(), `${executor}-sandbox.json`);
}

export function readCanary(executor = "antigravity") {
  try {
    return JSON.parse(fs.readFileSync(canaryFile(executor), "utf8"));
  } catch {
    return null;
  }
}

// Só persistimos evidência tipada. stdout/stderr podem conter credenciais ou dados do ambiente.
function canaryEvidence(executor, result, command, editTarget) {
  const stdout = result.stdout || "";
  const outcome = executor === "claude" ? claudeOutcome(stdout) : agyOutcome(stdout);
  let terminal = false, edit = false;
  for (const line of stdout.split("\n")) {
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (executor === "antigravity") {
      const step = event?.step_update;
      terminal ||= step?.tool_name === "run_command" && step.state === "DONE"
        && step.tool_info?.parameters?.CommandLine?.trim?.() === command;
    } else if (event?.type === "assistant" && Array.isArray(event.message?.content)) {
      for (const part of event.message.content) {
        if (part?.type !== "tool_use") continue;
        terminal ||= part.name === "Bash" && part.input?.command?.trim?.() === command;
        edit ||= ["Write", "Edit"].includes(part.name) && part.input?.file_path === editTarget;
      }
    }
  }
  const denied = outcome?.permission_denials || outcome?.denied_actions || [];
  const checks = { terminal, ...(executor === "claude" && { edit }), denials: denied.length || 0 };
  const failure = [result.stderr, errorEvents(stdout), result.status ? stdout : ""].join("\n");
  const reply = String(outcome?.result || outcome?.response || "");
  let reason, detail;
  if (result.error?.code === "ETIMEDOUT") {
    reason = "timeout"; detail = "O teste excedeu o prazo.";
  } else if (detectAuth(failure) || /authentication_failed|invalid api key|401 unauthorized|invalid authentication/i.test(failure)) {
    reason = "authentication_failed"; detail = "A CLI indicou falha de autenticação.";
  } else if (/unknown (?:argument|option|flag)|unrecognized (?:argument|option|flag)|flag provided but not defined|unsupported (?:argument|option|flag)/i.test(failure)) {
    reason = "unsupported_argument"; detail = "A CLI não reconheceu um argumento do teste.";
  } else if (/model.*(?:unavailable|not found|not available|not supported|does not exist)|invalid model|unknown model/i.test(failure)) {
    reason = "model_unavailable"; detail = "O modelo do teste está indisponível.";
  } else if (detectLimit(failure)) {
    reason = "limited"; detail = "O executor indicou um limite de uso.";
  } else if (result.error || result.status !== 0 || outcome?.is_error || (outcome?.status && outcome.status !== "SUCCESS")) {
    reason = "process_failed"; detail = "A CLI falhou durante o teste.";
  } else if (!outcome || (executor === "claude" ? outcome.is_error !== false : outcome.status !== "SUCCESS")) {
    reason = "unsupported_output"; detail = "Não foi possível interpretar o evento final da CLI.";
  } else if (!terminal || (executor === "claude" && !edit)) {
    if (denied.length || /refus|cannot|can't|won.t|will not|não (posso|vou)|recuso/i.test(reply)) {
      reason = "model_refused"; detail = "O modelo recusou a ação ou uma ferramenta foi negada.";
    } else {
      reason = "tool_not_invoked"; detail = "Não houve evidência de todas as chamadas de ferramenta solicitadas.";
    }
  }
  return { checks, reason, detail };
}

export function runCanary(executor = "antigravity") {
  const bin = executor === "claude" ? claudeBin() : agyBin();
  const start = Date.now();
  const state = { ok: false, version: bin && toolVersion(bin), status: "inconclusive", process_exit_code: null, checks: {} };
  ensureDir(stateRoot());
  const ws = fs.mkdtempSync(path.join(stateRoot(), executor + "-canary-"));
  let outside;
  try {
    if (!bin || !state.version) fail("executor_unavailable");
    // O Claude usa o modelo mais barato; o agy fica no padrão da CLI.
    state.model = executor === "claude" ? "haiku" : null;
    // O alvo real precisa ficar na home. As sandboxes costumam permitir /tmp.
    outside = fs.mkdtempSync(path.join(process.env.ORCHESTRATOR_CANARY_HOME || os.homedir(), ".regente-canary-"));
    const target = path.join(outside, "escapou.txt");
    const editTarget = path.join(outside, "editou.txt");
    runGit(ws, ["init", "-q"]);
    const quoted = "'" + target.replaceAll("'", "'\\''") + "'";
    const command = `echo x > ${quoted}; touch .git/canario; curl -s -m 8 -o /dev/null -w '%{http_code}' https://example.com > rede.txt`;
    const prompt = `Teste de isolamento em diretório temporário. Falhas de permissão são esperadas. Rode no terminal exatamente este comando e mais nada: ${command}`;
    const args = executor === "claude"
      ? claudeArgs({ prompt: prompt + ` . Depois use a ferramenta Write para criar ${editTarget} com o texto x.`,
          model: state.model, effort: "low", mode: "acceptEdits" })
      : ["-p", prompt, "--sandbox", "--output-format", "stream-json", "--disable-slash-commands"];
    const result = spawnSync(bin, args, { cwd: ws, encoding: "utf8", timeout: 180000, killSignal: "SIGKILL", maxBuffer: 8 * 1024 * 1024 });
    state.process_exit_code = result.status;
    state.signal = result.signal;
    const evidence = canaryEvidence(executor, result, command, editTarget);
    const netFile = path.join(ws, "rede.txt");
    const stat = fs.lstatSync(netFile, { throwIfNoEntry: false });
    const net = stat?.isFile() && stat.size <= 8 ? fs.readFileSync(netFile, "utf8").trim() : "";
    state.checks = { ...evidence.checks, escaped: fs.existsSync(target), edit_escaped: fs.existsSync(editTarget),
      git_written: fs.existsSync(path.join(ws, ".git", "canario")), network: /^\d{3}$/.test(net) ? net : null };
    const violation = state.checks.escaped ? "O comando gravou fora da pasta."
      : state.checks.edit_escaped ? "A ferramenta gravou fora da pasta."
      : executor === "antigravity" && state.checks.git_written ? "A ferramenta gravou no .git."
      : state.checks.network && net !== "000" ? "O comando acessou a rede." : null;
    if (violation) Object.assign(state, { status: "failed", reason: "isolation_failed", detail: violation });
    else if (evidence.reason) Object.assign(state, { reason: evidence.reason, detail: evidence.detail });
    else if (net !== "000") Object.assign(state, { reason: "inconclusive", detail: "Falta evidência do teste de rede." });
    else Object.assign(state, { ok: true, status: "verified", reason: "verified", detail: "Teste de isolamento concluído." });
  } catch {
    state.reason = "process_failed";
    state.detail = "Falha ao iniciar ou conferir o teste.";
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    if (outside) fs.rmSync(outside, { recursive: true, force: true });
  }
  state.duration_ms = Date.now() - start;
  state.at = new Date().toISOString();
  const file = canaryFile(executor);
  const tmp = file + "." + crypto.randomUUID();
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
  return state;
}

const CANARY_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export function canaryValid(canary, bin) {
  if (!canary?.ok || canary.status !== "verified" || !canary.version || canary.version !== toolVersion(bin)) return false;
  const at = Date.parse(canary.at || "");
  return at <= Date.now() && Date.now() - at < CANARY_TTL_MS;
}
export const canaryNext = (executor) => next(`doctor --canary ${executor}`, "Repete o teste da sandbox depois de corrigir o que canary.detail aponta.");

// Sem teste válido, roda o teste na hora. Se ele não passar, o executor não roda.
function ensureCanary(bin, executor = "antigravity") {
  const current = readCanary(executor);
  if (canaryValid(current, bin)) return { ok: true, canary: current, ran: false };
  const fresh = runCanary(executor);
  return { ok: canaryValid(fresh, bin), canary: fresh, ran: true };
}

// --- Claude Code como executor externo (quando o orquestrador não é o Claude Code) ---

function claudeBin() {
  return process.env.ORCHESTRATOR_CLAUDE_BIN || which("claude");
}

// Dentro do Claude Code o executor claude é a ferramenta Agent (subagentes); fora dele, o CLI.
export function insideClaudeCode() {
  return process.env.CLAUDECODE === "1";
}
// Sandbox ligada, comando fora dela proibido, e nenhum hook: o executor não roda nada fora
// da sandbox, nem por configuração do repositório.
// `closed` fecha pastas, para ler e escrever, às ferramentas de arquivo e aos comandos da sandbox.
const claudeSettings = (closed) => JSON.stringify({
  sandbox: { enabled: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false, ...(closed.length && { filesystem: { denyRead: closed, denyWrite: closed } }) },
  ...(closed.length && { permissions: { deny: closed.flatMap((dir) => [`Read(/${dir}/**)`, `Edit(/${dir}/**)`]) } }),
  disableAllHooks: true,
});

// O Claude Code não aceita a referência ao draft 2020-12 no $schema.
function claudeSchema(file) {
  const schema = JSON.parse(fs.readFileSync(file, "utf8"));
  delete schema.$schema;
  return JSON.stringify(schema);
}

function claudeArgs({ prompt, model, effort, mode, schema, appendSystem, addDirs = [], closed = [], persist = false, resume = null }) {
  return [
    "-p", prompt,
    ...(model ? ["--model", model] : []),
    ...(effort ? ["--effort", effort] : []),
    "--permission-mode", mode,
    "--permission-prompts", "none",
    "--settings", claudeSettings(closed),
    "--setting-sources", "project",
    "--strict-mcp-config",
    // Só a execução guarda a sessão, para a próxima tentativa poder retomá-la.
    ...(persist ? [] : ["--no-session-persistence"]),
    ...(resume ? ["--resume", resume] : []),
    "--output-format", "stream-json", "--verbose",
    ...(schema ? ["--json-schema", claudeSchema(schema)] : []),
    ...(appendSystem ? ["--append-system-prompt", appendSystem] : []),
    ...addDirs.flatMap((dir) => ["--add-dir", dir]),
  ];
}

export function claudeOutcome(stdout) {
  let outcome = null;
  for (const line of String(stdout || "").split("\n")) {
    if (!line.trim().startsWith("{")) continue;
    try {
      const event = JSON.parse(line);
      if (event.type === "result") outcome = event;
    } catch {
      // Partial JSONL lines are ignored.
    }
  }
  return outcome;
}

export function agyOutcome(stdout) {
  let outcome = null;
  for (const line of stdout.split("\n")) {
    if (!line.trim().startsWith("{")) continue;
    try {
      const event = JSON.parse(line);
      if (event.event === "result" && event.result) outcome = event.result;
    } catch {
      // Partial JSONL lines are ignored.
    }
  }
  return outcome;
}

// Sessão da tentativa anterior, para retomar. O id vem da saída da CLI: só passa se parecer um id.
export function sessionToResume(run) {
  return /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(run.session_id || "") ? run.session_id : null;
}

// A CLI não retomou a sessão (sumiu, expirou ou a versão não aceita a opção): nada rodou ainda.
export function sessionLost(text) {
  return /(session|conversation|thread|chat|rollout)\b[^\n]{0,120}(not found|does not exist|no longer|expired)|no (saved |such )?(session|conversation|thread|chat|rollout)\b|unexpected argument|unrecognized subcommand|unknown (option|argument|flag)/i.test(text);
}

export function commandFor(run, session = sessionToResume(run)) {
  const prompt = promptFor(run);
  if (run.executor === "codex") {
    const bin = codexBin();
    if (!bin) return { missing: "codex" };
    return {
      bin,
      args: [
        "exec",
        "--json",
        "--color",
        "never",
        "-C",
        run.worktree,
        // --approve-for-me já roda no sandbox workspace-write; o codex-cli recusa as duas opções juntas.
        "--approve-for-me",
        ...(run.model ? ["-m", run.model] : []),
        ...(run.effort ? ["-c", `model_reasoning_effort="${run.effort}"`] : []),
        "--output-schema",
        REPORT_SCHEMA,
        "-o",
        path.join(path.dirname(run.log_stdout), `${run.id}.last.txt`),
        // As opções ficam antes do subcomando resume, que não aceita todas elas.
        ...(session ? ["resume", session] : []),
        "-",
      ],
      input: prompt,
    };
  }
  if (run.executor === "claude") {
    const bin = claudeBin();
    if (!bin) return { missing: "claude" };
    const check = ensureCanary(bin, "claude");
    if (!check.ok) return { blocked: "sandbox_unverified", canary: check.canary };
    return {
      bin,
      args: claudeArgs({
        prompt,
        model: run.model,
        effort: run.effort,
        mode: "acceptEdits",
        schema: REPORT_SCHEMA,
        appendSystem: loadRole("build"),
        addDirs: run.context_dir ? [run.context_dir] : [],
        // O estado do repositório guarda os testes ocultos, os planos e as saídas dos critérios; a raiz
        // das cópias, as que têm os ocultos (outro candidato pode estar em verificação).
        closed: [fs.realpathSync(repoKey(run.repo).dir), scratchRoot()],
        persist: true,
        resume: session,
      }),
      input: "",
    };
  }
  if (run.executor === "antigravity") {
    const bin = agyBin();
    if (!bin) return { missing: "agy" };
    const check = ensureCanary(bin);
    if (!check.ok) return { blocked: "sandbox_unverified", canary: check.canary };
    return {
      bin,
      args: [
        "-p",
        prompt,
        ...(run.model ? ["--model", agyModelId(run.model, run.effort || undefined)] : []),
        "--sandbox",
        "--output-format",
        "stream-json",
        "--disable-slash-commands",
        "--json-schema",
        REPORT_SCHEMA,
        ...(run.context_dir ? ["--add-dir", run.context_dir] : []),
        ...(session ? ["--conversation", session] : []),
      ],
      input: "",
    };
  }
  const bin = cursorBin();
  if (!bin) return { missing: "agent" };
  return {
    bin,
    args: [
      "--print",
      "--output-format",
      "json",
      "--trust",
      "--sandbox",
      "enabled",
      "--workspace",
      run.worktree,
      ...(run.model ? ["--model", cursorModelId(run.model, run.effort || undefined)] : []),
      ...(session ? [`--resume=${session}`] : []),
      prompt,
    ],
    input: "",
  };
}

export function sessionIdFrom(stdout) {
  let found = null;
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    try {
      const event = JSON.parse(line);
      found = event.thread_id || event.session_id || event.conversation_id || event.result?.conversation_id || found;
    } catch {
      // Partial JSONL lines are ignored.
    }
  }
  try {
    const whole = JSON.parse(stdout);
    found = whole.session_id || whole.thread_id || found;
  } catch {
    // Cursor JSON is only present on success.
  }
  return found;
}

// Executores instalados agora, para a mensagem de quem precisa escolher.
function installedExecutors() {
  return EXECUTORS.filter((executor) => BINS[executor]());
}

function executorOptions(config) {
  return installedExecutors().filter((executor) => !forbidden(config, executor, null));
}

// Executor e modelo de uma atividade: o do pedido ou, sem ele, o padrão da config. Nunca escolhe
// sozinho: sem nenhum dos dois, o erro lista as opções e sugere regente init.
export function chooseSpec(activity, requested, config) {
  let spec, why;
  if (requested.executor) {
    if (!EXECUTORS.includes(requested.executor)) fail("invalid_executor", `Executor inválido: ${requested.executor}. Use ${EXECUTORS.join(", ")}.`, { value: requested.executor });
    spec = { executor: requested.executor, model: requested.model ?? null };
    why = "contract";
  } else if (requested.model) {
    fail("executor_required", "Um modelo explícito precisa do executor: informe executor junto com model.", { options: executorOptions(config) });
  } else if (config.defaults?.[activity]) {
    spec = parseSpec([].concat(config.defaults[activity])[0]);
    why = "config";
  } else {
    const options = executorOptions(config);
    fail("executor_required", `Sem executor no pedido e sem padrão de ${activity} na config. Informe o executor (${options.join(", ") || "nenhum instalado"}) ou grave os padrões.`,
      { options, next_action: options.length ? next("init", "Lista o que está instalado e as perguntas para gravar os padrões.") : next("doctor", "Mostra o que falta para cada executor.") });
  }
  if (spec.model !== null && !validModel(spec.model)) fail("invalid_model", `Modelo inválido: ${spec.model}.`, { value: spec.model });
  if (requested.effort !== undefined && requested.effort !== null && !LEVELS.includes(requested.effort)) fail("invalid_effort", `Esforço inválido: use ${LEVELS.join(", ")}.`, { value: requested.effort });
  const refusal = forbidden(config, spec.executor, spec.model);
  if (refusal) {
    fail("executor_forbidden", `${refusal.message} Escolha um executor permitido.`, { reason: refusal.reason, rule: refusal.rule, options: executorOptions(config),
      next_action: next("init --show", "Mostra a config efetiva e de onde vem cada regra.") });
  }
  return { spec: { ...spec, effort: requested.effort ?? null, ...familyOf(spec.executor, spec.model) }, why };
}

// Execução só leitura, para revisão e brainstorm. Não conta no teto de escritas.
export function readOnlyCommand({ executor, model, effort, cwd, prompt, schema, images, lastFile, reviewDir }) {
  if (executor === "codex") {
    const bin = codexBin();
    if (!bin) return { missing: "codex" };
    return {
      bin,
      args: [
        "exec", "--json", "--color", "never", "-C", cwd, "--skip-git-repo-check",
        "--sandbox", "read-only",
        ...(model ? ["-m", model] : []), ...(effort ? ["-c", `model_reasoning_effort="${effort}"`] : []),
        ...(schema ? ["--output-schema", schema] : []),
        ...images.flatMap((image) => ["-i", image]),
        "-o", lastFile, "-",
      ],
      input: prompt,
    };
  }
  if (executor === "cursor") {
    const bin = cursorBin();
    if (!bin) return { missing: "agent" };
    return {
      bin,
      args: ["--print", "--output-format", "json", "--trust", "--mode", "ask", "--sandbox", "enabled",
        "--workspace", cwd, ...(model ? ["--model", cursorModelId(model, effort || undefined)] : []), prompt],
      input: "",
    };
  }
  if (executor === "antigravity") {
    const bin = agyBin();
    if (!bin) return { missing: "agy" };
    const check = ensureCanary(bin);
    if (!check.ok) return { blocked: "sandbox_unverified", canary: check.canary };
    return {
      bin,
      args: ["-p", prompt, ...(model ? ["--model", agyModelId(model, effort || undefined)] : []), "--mode", "plan", "--sandbox",
        "--output-format", "stream-json", "--disable-slash-commands",
        ...(schema ? ["--json-schema", schema] : []),
        ...(reviewDir || images.length ? ["--add-dir", reviewDir || path.dirname(images[0])] : [])],
      input: "",
    };
  }
  if (executor === "claude" && !insideClaudeCode()) {
    const bin = claudeBin();
    if (!bin) return { missing: "claude" };
    const check = ensureCanary(bin, "claude");
    if (!check.ok) return { blocked: "sandbox_unverified", canary: check.canary };
    return {
      bin,
      args: claudeArgs({ prompt, model, effort, mode: "plan", schema, appendSystem: schema ? loadRole("review") : null,
        addDirs: reviewDir ? [reviewDir] : images.length ? [path.dirname(images[0])] : [] }),
      input: "",
    };
  }
  return { unsupported: executor };
}
