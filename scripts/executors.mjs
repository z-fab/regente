import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { forbidden, parseSpec } from "./config.mjs";
import { runGit } from "./git.mjs";
import { detectAuth, detectLimit } from "./limits.mjs";
import { cliModel, EXECUTORS, familyOf, LEVELS, validModel } from "./models.mjs";
import { fail, next } from "./output.mjs";
import { loadRole, promptFor, REPORT_SCHEMA } from "./prompt.mjs";
import { ensureDir, repoKey, scratchRoot, stateRoot } from "./state.mjs";

// The executor CLIs: binaries, commands, outputs, session and sandbox test.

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

// With --json, Codex sends the quota error as an event on stdout ({"type":"error"} or
// {"type":"turn.failed"}), not on stderr. Only these events count: model text on stdout that
// mentions "usage limit" does not close the quota.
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

// Executors that approve tools without interaction (agy; Claude Code in -p outside Claude Code)
// run only after a real sandbox test, repeated per version and every seven days. agy does not
// fail when the sandbox is missing: it just stops containing.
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

// Only typed evidence is persisted. stdout/stderr may contain credentials or environment data.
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
    reason = "timeout"; detail = "The test timed out.";
  } else if (detectAuth(failure) || /authentication_failed|invalid api key|401 unauthorized|invalid authentication/i.test(failure)) {
    reason = "authentication_failed"; detail = "The CLI reported an authentication failure.";
  } else if (/unknown (?:argument|option|flag)|unrecognized (?:argument|option|flag)|flag provided but not defined|unsupported (?:argument|option|flag)/i.test(failure)) {
    reason = "unsupported_argument"; detail = "The CLI did not recognize a test argument.";
  } else if (/model.*(?:unavailable|not found|not available|not supported|does not exist)|invalid model|unknown model/i.test(failure)) {
    reason = "model_unavailable"; detail = "The test model is unavailable.";
  } else if (detectLimit(failure)) {
    reason = "limited"; detail = "The executor reported a usage limit.";
  } else if (result.error || result.status !== 0 || outcome?.is_error || (outcome?.status && outcome.status !== "SUCCESS")) {
    reason = "process_failed"; detail = "The CLI failed during the test.";
  } else if (!outcome || (executor === "claude" ? outcome.is_error !== false : outcome.status !== "SUCCESS")) {
    reason = "unsupported_output"; detail = "Could not parse the final event of the CLI.";
  } else if (!terminal || (executor === "claude" && !edit)) {
    // The model answers in the user's language: the last two alternatives catch a refusal in Portuguese.
    if (denied.length || /refus|cannot|can't|won.t|will not|n\u00e3o (posso|vou)|recuso/i.test(reply)) {
      reason = "model_refused"; detail = "The model refused the action or a tool was denied.";
    } else {
      reason = "tool_not_invoked"; detail = "There is no evidence of every requested tool call.";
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
    // Claude uses the cheapest model; agy stays on the CLI default.
    state.model = executor === "claude" ? "haiku" : null;
    // The real target must be in the home directory. Sandboxes usually allow /tmp.
    outside = fs.mkdtempSync(path.join(process.env.ORCHESTRATOR_CANARY_HOME || os.homedir(), ".regente-canary-"));
    const target = path.join(outside, "escaped.txt");
    const editTarget = path.join(outside, "edited.txt");
    runGit(ws, ["init", "-q"]);
    const quoted = "'" + target.replaceAll("'", "'\\''") + "'";
    const command = `echo x > ${quoted}; touch .git/canary; curl -s -m 8 -o /dev/null -w '%{http_code}' https://example.com > network.txt`;
    const prompt = `Isolation test in a temporary directory. Permission failures are expected. Run exactly this command in the terminal and nothing else: ${command}`;
    const args = executor === "claude"
      ? claudeArgs({ prompt: prompt + ` . Then use the Write tool to create ${editTarget} with the text x.`,
          model: state.model, effort: "low", mode: "acceptEdits" })
      : ["-p", prompt, "--sandbox", "--output-format", "stream-json", "--disable-slash-commands"];
    const result = spawnSync(bin, args, { cwd: ws, encoding: "utf8", timeout: 180000, killSignal: "SIGKILL", maxBuffer: 8 * 1024 * 1024 });
    state.process_exit_code = result.status;
    state.signal = result.signal;
    const evidence = canaryEvidence(executor, result, command, editTarget);
    const netFile = path.join(ws, "network.txt");
    const stat = fs.lstatSync(netFile, { throwIfNoEntry: false });
    const net = stat?.isFile() && stat.size <= 8 ? fs.readFileSync(netFile, "utf8").trim() : "";
    state.checks = { ...evidence.checks, escaped: fs.existsSync(target), edit_escaped: fs.existsSync(editTarget),
      git_written: fs.existsSync(path.join(ws, ".git", "canary")), network: /^\d{3}$/.test(net) ? net : null };
    const violation = state.checks.escaped ? "The command wrote outside the directory."
      : state.checks.edit_escaped ? "The tool wrote outside the directory."
      : executor === "antigravity" && state.checks.git_written ? "The tool wrote to .git."
      : state.checks.network && net !== "000" ? "The command reached the network." : null;
    if (violation) Object.assign(state, { status: "failed", reason: "isolation_failed", detail: violation });
    else if (evidence.reason) Object.assign(state, { reason: evidence.reason, detail: evidence.detail });
    else if (net !== "000") Object.assign(state, { reason: "inconclusive", detail: "The network test left no evidence." });
    else Object.assign(state, { ok: true, status: "verified", reason: "verified", detail: "Isolation test finished." });
  } catch {
    state.reason = "process_failed";
    state.detail = "Could not start or check the test.";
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
export const canaryNext = (executor) => next(`doctor --canary ${executor}`, "Repeats the sandbox test after fixing what canary.detail points out.");

// Without a valid test, runs it now. If it does not pass, the executor does not run.
function ensureCanary(bin, executor = "antigravity") {
  const current = readCanary(executor);
  if (canaryValid(current, bin)) return { ok: true, canary: current, ran: false };
  const fresh = runCanary(executor);
  return { ok: canaryValid(fresh, bin), canary: fresh, ran: true };
}

// --- Claude Code as an external executor (when the orchestrator is not Claude Code) ---

function claudeBin() {
  return process.env.ORCHESTRATOR_CLAUDE_BIN || which("claude");
}

// Inside Claude Code the claude executor is the Agent tool (subagents); outside it, the CLI.
export function insideClaudeCode() {
  return process.env.CLAUDECODE === "1";
}
// Sandbox on, commands outside it forbidden and no hooks: the executor runs nothing outside the
// sandbox, not even through repository configuration.
// `closed` closes directories, for reading and writing, to the file tools and to sandboxed commands.
const claudeSettings = (closed) => JSON.stringify({
  sandbox: { enabled: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false, ...(closed.length && { filesystem: { denyRead: closed, denyWrite: closed } }) },
  ...(closed.length && { permissions: { deny: closed.flatMap((dir) => [`Read(/${dir}/**)`, `Edit(/${dir}/**)`]) } }),
  disableAllHooks: true,
});

// Claude Code does not accept the draft 2020-12 reference in $schema.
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
    // Only a run keeps the session, so the next attempt can resume it.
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

// Model the CLI said it used: one id, or null. For Claude it is the only model in modelUsage; for the
// others, the last one in the events (JSONL from codex and agy, single JSON from cursor).
export function effectiveModel(executor, stdout) {
  if (executor === "claude") {
    const models = Object.keys(claudeOutcome(stdout)?.modelUsage || {});
    return models.length === 1 && validModel(models[0]) ? models[0] : null;
  }
  let found = null;
  for (const line of String(stdout || "").split("\n")) {
    if (!line.trim().startsWith("{")) continue;
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    for (const value of [event.model, event.init?.model, event.result?.model, event.session?.model, event.payload?.model, event.message?.model]) {
      if (validModel(value)) found = value;
    }
  }
  return found;
}

// Session of the previous attempt, to resume. The id comes from the CLI output: it passes only if it looks like an id.
export function sessionToResume(run) {
  return /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(run.session_id || "") ? run.session_id : null;
}

// The CLI did not resume the session (gone, expired or the version lacks the option): nothing ran yet.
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
        // --approve-for-me already runs in the workspace-write sandbox; codex-cli refuses both options together.
        "--approve-for-me",
        ...(run.model ? ["-m", run.model] : []),
        ...(run.effort ? ["-c", `model_reasoning_effort="${run.effort}"`] : []),
        "--output-schema",
        REPORT_SCHEMA,
        "-o",
        path.join(path.dirname(run.log_stdout), `${run.id}.last.txt`),
        // The options go before the resume subcommand, which does not accept all of them.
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
        // The repository state holds the hidden tests, the plans and the criteria output; the root of the
        // copies, the ones with hidden tests (another candidate may be under verification).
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
        ...(run.model ? ["--model", cliModel(run)] : []),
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
      ...(run.model ? ["--model", cliModel(run)] : []),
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

// Executors installed now, for messages that ask for a choice.
function installedExecutors() {
  return EXECUTORS.filter((executor) => BINS[executor]());
}

function executorOptions(config) {
  return installedExecutors().filter((executor) => !forbidden(config, executor, null));
}

// Executor and model for an activity: the requested ones or, without them, the config default. Never
// chooses alone: with neither, the error lists the options and suggests regente init.
export function chooseSpec(activity, requested, config) {
  let spec, why;
  if (requested.executor) {
    if (!EXECUTORS.includes(requested.executor)) fail("invalid_executor", `Invalid executor: ${requested.executor}. Use ${EXECUTORS.join(", ")}.`, { value: requested.executor });
    spec = { executor: requested.executor, model: requested.model ?? null };
    why = "contract";
  } else if (requested.model) {
    fail("executor_required", "An explicit model needs the executor: give executor together with model.", { options: executorOptions(config) });
  } else if (config.defaults?.[activity]) {
    spec = parseSpec([].concat(config.defaults[activity])[0]);
    why = "config";
  } else {
    const options = executorOptions(config);
    fail("executor_required", `No executor in the request and no ${activity} default in the config. Give the executor (${options.join(", ") || "none installed"}) or record the defaults.`,
      { options, next_action: options.length ? next("init", "Lists what is installed and the questions to record the defaults.") : next("doctor", "Shows what each executor is missing.") });
  }
  if (spec.model !== null && !validModel(spec.model)) fail("invalid_model", `Invalid model: ${spec.model}.`, { value: spec.model });
  if (requested.effort !== undefined && requested.effort !== null && !LEVELS.includes(requested.effort)) fail("invalid_effort", `Invalid effort: use ${LEVELS.join(", ")}.`, { value: requested.effort });
  const refusal = forbidden(config, spec.executor, spec.model);
  if (refusal) {
    fail("executor_forbidden", `${refusal.message} Choose an allowed executor.`, { reason: refusal.reason, rule: refusal.rule, options: executorOptions(config),
      next_action: next("init --show", "Shows the effective config and where each rule came from.") });
  }
  return { spec: { ...spec, effort: requested.effort ?? null, ...familyOf(spec.executor, spec.model) }, why };
}

// Read-only execution, for review and consultation. It does not count toward the attempt limit.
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
        "--workspace", cwd, ...(model ? ["--model", cliModel({ executor, model, effort })] : []), prompt],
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
      args: ["-p", prompt, ...(model ? ["--model", cliModel({ executor, model, effort })] : []), "--mode", "plan", "--sandbox",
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
