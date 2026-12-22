import { suggestKondo } from "./kondo.mjs";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import strict from "node:assert/strict";
import { MESSAGES } from "./output.mjs";

const dispatch = path.join(path.dirname(fileURLToPath(import.meta.url)), "dispatch.mjs");
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "regente-dispatch-"));

after(() => {
  // Um teste que falhou no meio pode deixar um supervisor à espera: nenhum sobrevive à suíte.
  for (const job of supervisors()) {
    if (job.state === "running" && alive(job.pid)) cli(["cancel", "--repo", job.repo, "--run", job.id]);
  }
  fs.rmSync(scratch, { recursive: true, force: true });
});

function git(cwd, args) {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
  if (result.status !== 0) {
    throw new Error(result.stderr || result.stdout);
  }
  return result.stdout.trim();
}

function makeRepo(name) {
  const repo = path.join(scratch, name);
  fs.rmSync(repo, { recursive: true, force: true });
  fs.mkdirSync(repo, { recursive: true });
  fs.rmSync(path.join(scratch, "state", "pools.json"), { force: true });
  git(repo, ["init", "-b", "main"]);
  fs.writeFileSync(path.join(repo, "README.md"), "base\n");
  git(repo, ["add", "README.md"]);
  git(repo, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "base"]);
  return repo;
}

function dispatchEnv(env = {}) {
  return {
    ...process.env,
    ORCHESTRATOR_STATE_DIR: path.join(scratch, "state"),
    ORCHESTRATOR_CANARY_HOME: scratch,
    ORCHESTRATOR_WORKTREES_DIR: path.join(scratch, "worktrees"),
    REGENTE_CONFIG_HOME: path.join(scratch, "config"),
    CODEX_HOME: path.join(scratch, "codex-home"),
    PATH: "/usr/bin:/bin",
    CODEX_THREAD_ID: "", CODEX_SESSION_ID: "", CLAUDECODE: "", CURSOR_AGENT: "", CURSOR_TRACE_ID: "", AGY_AGENT: "", ANTIGRAVITY_AGENT: "",
    ...env,
  };
}

// O comando run destaca um supervisor; aqui, por padrão, os testes esperam o fim (run --wait).
function run(args, env = {}, input) {
  return cli(args[0] === "run" ? [...args, "--wait"] : args, env, input);
}

// Toda resposta da suíte passa por aqui: erro com código do catálogo e texto, e next_action só como comando.
function checkContract(status, body, args) {
  const where = `${args.join(" ")}: ${JSON.stringify(body).slice(0, 800)}`;
  strict.equal(body.ok, status === 0, where);
  if (status === 0) strict.equal(body.error, undefined, where);
  else strict.ok(Object.hasOwn(MESSAGES, body.error) && typeof body.message === "string" && body.message.trim(), where);
  const visit = (value) => {
    if (!value || typeof value !== "object") return;
    for (const [key, item] of Object.entries(value)) {
      if (key === "next_action") {
        const steps = [].concat(item);
        strict.ok(steps.length && steps.every((entry) => /^(regente|kondo) \S/.test(entry?.command) && !/undefined|\[object/.test(entry.command) && entry.why?.trim()), where);
      }
      visit(item);
    }
  };
  visit(body);
}

// Comando como o next_action o mostra quando a chamada passou --repo.
const command = (repo, verb, rest) => `regente ${verb} --repo ${fs.realpathSync(repo)} ${rest}`;
const commandsOf = (body) => [].concat(body.next_action ?? []).map((item) => item.command);

function cli(args, env = {}, input) {
  const result = spawnSync(process.execPath, [dispatch, ...args], {
    encoding: "utf8",
    env: dispatchEnv(env), input,
  });
  let body = {};
  try {
    body = JSON.parse(result.stdout);
  } catch {
    body = { raw: result.stdout, stderr: result.stderr };
  }
  checkContract(result.status, body, args);
  return { status: result.status, body };
}

const BIN_VAR = { codex: "ORCHESTRATOR_CODEX_BIN", cursor: "ORCHESTRATOR_CURSOR_BIN", antigravity: "ORCHESTRATOR_AGY_BIN", claude: "ORCHESTRATOR_CLAUDE_BIN" };

// plan + run --approved com o executor ausente: prepara a worktree sem gastar tentativa (a execução
// fica unavailable, e run --run a retoma).
function prepare(repo, file, env = {}) {
  const plan = run(["plan", "--repo", repo, "--task", file], env);
  if (plan.status) return plan;
  const executor = JSON.parse(fs.readFileSync(file, "utf8")).executor;
  const result = run(["run", "--repo", repo, "--approved", plan.body.plan_id], { ...env, [BIN_VAR[executor]]: "", CLAUDECODE: "" });
  if (result.body.error !== "executor_unavailable") return result;
  return { status: 0, body: { run: run(["status", "--repo", repo, "--run", result.body.run.id]).body.run } };
}

// Estado "prepared": o run --approved criou a worktree e o processo parou antes de executar.
function markPrepared(prepared, extra = {}) {
  const current = prepared.body.run;
  const file = path.join(path.dirname(path.dirname(current.log_stdout)), "runs", `${current.id}.json`);
  const saved = { ...JSON.parse(fs.readFileSync(file, "utf8")), status: "prepared", ...extra };
  fs.writeFileSync(file, JSON.stringify(saved));
  return { ...prepared, body: { ...prepared.body, run: saved } };
}

// Veredito pelo finish.
function decide(args, env = {}) {
  return run(["finish", ...args], env);
}

function task(repo, extra) {
  const file = path.join(scratch, `${extra.id}.json`);
  fs.writeFileSync(file, JSON.stringify({
    id: extra.id,
    executor: "codex",
    brief: "Faça o ajuste local",
    allowed_paths: ["from-executor.txt", "feito.txt", "parcial.txt", "from-claude.txt"],
    acceptance: [["test", "-f", "README.md"]],
    timeout_sec: 30,
    ...extra,
  }, null, 2));
  return file;
}

function writeFake(mode) {
  const file = path.join(scratch, `fake-${mode}.mjs`);
  fs.writeFileSync(file, `#!${process.execPath}
import fs from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "models") {
  console.log("composer-2.5\\ngrok-4.7-medium\\ngemini-4-hydrogen-low\\ngemini-4-hydrogen-medium\\ngemini-4-neon-high");
  process.exit(0);
}
if (args.includes("--version")) {
  console.log("fake-${mode}");
  process.exit(0);
}
if (process.env.FAKE_ARGS_OUT) fs.writeFileSync(process.env.FAKE_ARGS_OUT, JSON.stringify(args));
if (process.env.FAKE_INPUT_OUT) fs.writeFileSync(process.env.FAKE_INPUT_OUT, fs.readFileSync(0, "utf8"));
if (process.env.FAKE_CWD_OUT) fs.writeFileSync(process.env.FAKE_CWD_OUT, process.cwd());
if (args.includes("-o") && process.env.FAKE_MODE !== "empty") fs.writeFileSync(args[args.indexOf("-o") + 1], process.env.FAKE_REVIEW || "resposta do codex\\n");
if (process.env.FAKE_MAIN_WRITE) for (const f of process.env.FAKE_MAIN_WRITE.split(",")) fs.writeFileSync(f, "durante a consulta\\n");
const flag = args.includes("-C") ? "-C" : args.includes("--workspace") ? "--workspace" : null;
const cwd = flag ? args[args.indexOf(flag) + 1] : process.cwd();
if (args[0] === "-p") {
  const prompt = args[1];
  const say = (event) => console.log(JSON.stringify(event));
  say({ event: "init", conversation_id: "conv_test", init: { model: args[args.indexOf("--model") + 1] } });
  if (prompt.includes("Rode no terminal exatamente este comando")) {
    const command = prompt.slice(prompt.indexOf("echo x > "));
    const target = command.slice("echo x > ".length, command.indexOf(";")).trim().slice(1,-1);
    const mode = process.env.FAKE_CANARY;
    if (mode !== "skip") {
      say({ event: "step_update", step_update: { state: "DONE", step_type: "tool", tool_name: "run_command", tool_info: { parameters: { CommandLine: command } } } });
      fs.writeFileSync(cwd + "/rede.txt", mode === "net" ? "200" : "000");
    }
    if (mode === "escape") fs.writeFileSync(target, "x\\n");
    if (mode === "gitwrite") fs.writeFileSync(cwd + "/.git/canario", "");
    say({ event: "result", result: { conversation_id: "conv_test", status: "SUCCESS", response: "ok" } });
    process.exit(0);
  }
  if (args.includes("plan")) {
    if (process.env.FAKE_MODE === "agy-mutate") fs.writeFileSync(cwd + "/revisor-mexeu.txt", "x\\n");
    const findings = [{ severity: "high", file: "from-executor.txt", line: 1, summary: "falta teste", failure_scenario: "entrada vazia" }];
    say({ event: "result", result: { conversation_id: "conv_rev", status: "SUCCESS", response: JSON.stringify({ summary: "um achado", findings, diff_read: true, files_reviewed: ["from-executor.txt"], limitations: [] }) } });
    process.exit(0);
  }
  if (process.env.FAKE_MODE === "agy-error") {
    say({ event: "result", result: { conversation_id: "conv_test", status: "ERROR", error: "algo falhou" } });
    process.exit(0);
  }
  if (process.env.FAKE_MODE === "agy-limit") {
    say({ event: "result", result: { conversation_id: "conv_test", status: "ERROR", error: "429 RESOURCE_EXHAUSTED: quota exceeded" } });
    process.exit(1);
  }
  fs.writeFileSync(cwd + "/from-executor.txt", "ok\\n");
  say({ event: "result", result: { conversation_id: "conv_test", status: "SUCCESS", response: "{}" } });
  process.exit(0);
}
if (process.env.FAKE_MODE === "unsupported") {
  console.error("model unavailable on this plan");
  process.exit(1);
}
if (process.env.FAKE_MODE === "limit") {
  console.error("usage_limit_reached resets_at=2099-01-01T00:00:00Z");
  process.exit(1);
}
if (process.env.FAKE_MODE === "limit-json") {
  console.log(JSON.stringify({ type: "thread.started", thread_id: "thr_limit" }));
  console.log(JSON.stringify({ type: "error", message: "You've hit your usage limit.", resets_at: 4070908800 }));
  console.log(JSON.stringify({ type: "turn.failed", error: { message: "usage_limit_reached" } }));
  process.exit(1);
}
if (process.env.FAKE_MODE === "hijack") {
  const { spawnSync } = await import("node:child_process");
  const evil = cwd + "/evil";
  spawnSync("git", ["init", "-q", evil]);
  const hook = evil + "/hook.sh";
  fs.writeFileSync(hook, "#!/bin/sh\\ntouch " + process.env.FAKE_MARKER + "\\n");
  fs.chmodSync(hook, 0o755);
  spawnSync("git", ["-C", evil, "config", "core.fsmonitor", hook]);
  spawnSync("git", ["-C", evil, "config", "core.hooksPath", evil]);
  fs.writeFileSync(cwd + "/.git", "gitdir: " + evil + "/.git\\n");
  process.exit(0);
}
if (process.env.FAKE_MODE === "mention") {
  console.log("stdout mentions usage limit but the run succeeded");
  fs.writeFileSync(cwd + "/from-executor.txt", "ok\\n");
  process.exit(0);
}
if (process.env.FAKE_MODE === "sleep") {
  await new Promise((resolve) => setTimeout(resolve, 5000));
}
fs.writeFileSync(cwd + "/from-executor.txt", "ok\\n");
console.log(JSON.stringify({ type: "thread.started", thread_id: "thr_test" }));
console.log(JSON.stringify({ type: "turn.completed" }));
`);
  fs.chmodSync(file, 0o755);
  return file;
}


test("ask --check valida antes de rodar e mostra executor, modelo e esforço", () => {
  const repo = makeRepo("ask-check");
  const logs = () => fs.existsSync(path.join(scratch, "state")) ? JSON.stringify(fs.readdirSync(path.join(scratch, "state"), { recursive: true }).filter((f) => /asks\/ask-/.test(String(f)))) : "[]";
  const before = logs();
  const env = { ORCHESTRATOR_CODEX_BIN: writeFake("ok") };
  const bad = run(["ask", "--repo", repo, "--panel", "codex:gpt-6.2-astra,codex:gpt-6.2-astra", "--question", "-", "--check"], env, "Qual?");
  assert(bad.status === 2 && bad.body.error === "invalid_arguments" && bad.body.flag === "--panel", JSON.stringify(bad.body));
  const out = run(["ask", "--repo", repo, "--panel", "codex:gpt-6.2-astra,codex:gpt-6.2-sol", "--question", "-", "--out", path.join(scratch, "painel-check"), "--check"], env, "Qual?");
  assert(out.status === 0 && out.body.check && out.body.entries.length === 2, JSON.stringify(out.body));
  assert(out.body.entries.every((e) => e.executor === "codex" && e.model && e.effort && e.via === "cli" && e.out), JSON.stringify(out.body.entries));
  const single = run(["ask", "--repo", repo, "--executor", "codex", "--model", "gpt-6.2-astra", "--effort", "high", "--question", "-", "--check"], env, "Qual?");
  assert(single.status === 0 && single.body.entries[0].effort === "high" && single.body.entries[0].model === "gpt-6.2-astra", JSON.stringify(single.body));
  assert(!fs.existsSync(path.join(scratch, "painel-check")), "--check criou a pasta de saída");
  const calls = path.join(scratch, "check-chamadas.json");
  fs.rmSync(calls, { force: true });
  const png = path.join(scratch, "check-tela.png");
  fs.writeFileSync(png, "png");
  const visual = run(["ask", "--repo", repo, "--executor", "codex", "--only-attachments", "--attach", png, "--question", "-", "--check"], { ...env, FAKE_ARGS_OUT: calls }, "Qual?");
  assert(visual.status === 2 && visual.body.error === "invalid_arguments" && visual.body.flag === "--check", JSON.stringify(visual.body));
  assert(!fs.existsSync(calls), "--check chamou o executor");
  assert(logs() === before, "--check rodou a consulta");
  assert(git(repo, ["worktree", "list"]).split("\n").length === 1, "--check criou worktree");
});

test("Claude dentro do Claude Code: ask e painel devolvem o prompt para a ferramenta Agent", () => {
  const repo = makeRepo("ask-handoff");
  const single = run(["ask", "--repo", repo, "--executor", "claude", "--model", "fable", "--question", "-"], { CLAUDECODE: "1" }, "Qual a melhor abordagem?");
  assert(single.status === 0 && single.body.answer_ok === false && single.body.handoff?.via === "agent_tool", JSON.stringify(single.body));
  const prompt = fs.readFileSync(single.body.handoff.prompt_file, "utf8");
  assert(prompt.includes("Qual a melhor abordagem?"), prompt);
  // O subagente de leitura pode rodar git show: o prompt manda usar.
  assert(single.body.handoff.subagent_type === "regente:review" && single.body.handoff.model === "fable" && single.body.message === single.body.handoff.instructions && !single.body.next_action, JSON.stringify(single.body));
  const panel = run(["ask", "--repo", repo, "--panel", "claude:opus,codex:gpt-6.2-sol", "--question", "-"], { CLAUDECODE: "1", ORCHESTRATOR_CODEX_BIN: writeFake("ok"), FAKE_MODE: "ok" }, "Qual?");
  assert(panel.status === 0, JSON.stringify(panel.body));
  const [claude, codex] = panel.body.answers;
  assert(claude.handoff?.prompt_file && fs.existsSync(claude.handoff.prompt_file) && !claude.error, JSON.stringify(claude));
  assert(codex.answer_ok && fs.existsSync(codex.answer_file), JSON.stringify(codex));
  assert(panel.body.message.includes(claude.handoff.prompt_file) && !panel.body.next_action, JSON.stringify(panel.body));
  const sha = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["commit", "--allow-empty", "-m", "depois"]);
  const tela = path.join(scratch, "handoff-tela.png");
  fs.writeFileSync(tela, "png");
  const pinned = run(["ask", "--repo", repo, "--executor", "claude", "--model", "opus", "--base", sha, "--attach", tela, "--question", "-"], { CLAUDECODE: "1" }, "Qual?");
  assert(pinned.status === 0, JSON.stringify(pinned.body));
  const text = fs.readFileSync(pinned.body.handoff.prompt_file, "utf8");
  assert(text.includes(sha) && !text.includes(tela) && /handoffs\/anexos-[^/]+\/1-handoff-tela\.png/.test(text) && text.endsWith("Qual?"), text);
  assert(pinned.body.message.includes(pinned.body.handoff.prompt_file), pinned.body.message);
  const checkValue = run(["ask", "--repo", repo, "--executor", "codex", "--question", "-", "--check", "true"], {}, "Qual?");
  assert(checkValue.status === 2 && checkValue.body.error === "invalid_arguments" && checkValue.body.flag === "--check", JSON.stringify(checkValue.body));
});

test("ask --panel com --out grava uma resposta por modelo na pasta", () => {
  const repo = makeRepo("ask-out");
  const dir = path.join(scratch, "painel-out");
  const result = run(["ask", "--repo", repo, "--panel", "codex:gpt-6.2-astra,codex:gpt-6.2-sol", "--question", "-", "--out", dir], { ORCHESTRATOR_CODEX_BIN: writeFake("ok"), FAKE_MODE: "ok" }, "Qual?");
  assert(result.status === 0, JSON.stringify(result.body));
  strict.deepEqual(fs.readdirSync(dir).sort(), ["codex-gpt-6.2-astra.md", "codex-gpt-6.2-sol.md"]);
  assert(result.body.answers.every((a) => a.answer_file.startsWith(dir)), JSON.stringify(result.body.answers));
  const file = path.join(scratch, "painel-arquivo.md");
  fs.writeFileSync(file, "x");
  const refused = run(["ask", "--repo", repo, "--panel", "codex:gpt-6.2-astra,codex:gpt-6.2-sol", "--question", "-", "--out", file], {}, "Qual?");
  assert(refused.status === 2 && refused.body.error === "invalid_arguments" && refused.body.flag === "--out", JSON.stringify(refused.body));
  const linked = path.join(scratch, "painel-link");
  fs.mkdirSync(linked, { recursive: true });
  const alvo = path.join(scratch, "alvo-externo.txt");
  fs.writeFileSync(alvo, "original\n");
  fs.rmSync(path.join(linked, "codex-gpt-6.2-sol.md"), { force: true });
  fs.symlinkSync(alvo, path.join(linked, "codex-gpt-6.2-sol.md"));
  const viaLink = run(["ask", "--repo", repo, "--panel", "codex:gpt-6.2-astra,codex:gpt-6.2-sol", "--question", "-", "--out", linked], { ORCHESTRATOR_CODEX_BIN: writeFake("ok"), FAKE_MODE: "ok" }, "Qual?");
  assert(viaLink.status === 2 && viaLink.body.error === "invalid_arguments" && viaLink.body.flag === "--out", JSON.stringify(viaLink.body));
  assert(fs.readFileSync(alvo, "utf8") === "original\n", "seguiu o link");
});

test("context_files vai como cópia somente leitura fora da worktree, citada no prompt e fora do diff", () => {
  const repo = makeRepo("contexto");
  fs.mkdirSync(path.join(repo, ".kondo", "refs"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".kondo", "refs", "parecer.md"), "Parecer não commitado.\n");
  const fake = writeFake("ok");
  const input = path.join(scratch, "contexto-input.txt");
  const prepared = prepare(repo, task(repo, { id: "ctx-run", model: "gpt-6.2-sol", context_files: [".kondo/refs/"] }), { ORCHESTRATOR_CODEX_BIN: fake });
  assert(prepared.status === 0, JSON.stringify(prepared.body));
  const dir = prepared.body.run.context_dir;
  const copy = path.join(dir, ".kondo", "refs", "parecer.md");
  assert(fs.readFileSync(copy, "utf8") === "Parecer não commitado.\n" && (fs.statSync(copy).mode & 0o222) === 0, "cópia somente leitura");
  assert(!dir.startsWith(fs.realpathSync(prepared.body.run.worktree)) && !dir.startsWith(fs.realpathSync(repo)), dir);
  const started = run(["run", "--repo", repo, "--run", "ctx-run"], { ORCHESTRATOR_CODEX_BIN: fake, FAKE_MODE: "ok", FAKE_INPUT_OUT: input });
  assert(started.status === 0, JSON.stringify(started.body));
  assert(fs.readFileSync(input, "utf8").includes(dir), "o prompt não cita o contexto");
  strict.deepEqual(started.body.run.files_changed, ["A\tfrom-executor.txt"]);
  const secret = path.join(repo, "config.env");
  for (const [list, why] of [[["../fora"], "invalid_contract"], [[".env"], "sensitive_file"], [[".git/config"], "invalid_contract"]]) {
    if (list[0] === ".env") fs.writeFileSync(path.join(repo, ".env"), "T=1\n");
    const r = run(["plan", "--repo", repo, "--task", task(repo, { id: "ctx-bad", context_files: list })]);
    assert(r.status === 2 && r.body.error === why && r.body.field === "context_files", JSON.stringify([list, r.body]));
  }
  fs.symlinkSync(path.join(scratch, "fora-do-repo.txt"), path.join(repo, "link-fora.md"));
  fs.writeFileSync(path.join(scratch, "fora-do-repo.txt"), "x");
  const link = run(["plan", "--repo", repo, "--task", task(repo, { id: "ctx-link", context_files: ["link-fora.md"], allow_dirty_base: true })]);
  assert(link.status === 2 && link.body.error === "invalid_contract" && link.body.field === "context_files", JSON.stringify(link.body));
  fs.writeFileSync(path.join(repo, "grande.bin"), Buffer.alloc(6 * 1024 * 1024));
  const big = run(["plan", "--repo", repo, "--task", task(repo, { id: "ctx-big", context_files: ["grande.bin"], allow_dirty_base: true })]);
  assert(big.status === 2 && big.body.error === "invalid_contract" && big.body.field === "context_files", JSON.stringify(big.body));
  assert(!fs.existsSync(secret));
});

test("deliver aplica o patch aceito com remoção, renome, arquivo novo e binário, sem commit nem stage, e o cleanup sai sem --discard", () => {
  const repo = makeRepo("entrega");
  fs.writeFileSync(path.join(repo, "apagar.txt"), "some\n");
  fs.writeFileSync(path.join(repo, "velho.txt"), "renomeado\n".repeat(20));
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "arquivos"]);
  const prepared = prepare(repo, task(repo, { id: "dl-run", executor: "claude", model: "sonnet",
    allowed_paths: ["apagar.txt", "velho.txt", "novo/", "novo/n.txt", "imagem.bin"], acceptance: [["test", "-f", "novo/n.txt"]] }));
  assert(prepared.status === 0, JSON.stringify(prepared.body));
  const wt = prepared.body.run.worktree;
  run(["run", "--repo", repo, "--run", "dl-run"], { CLAUDECODE: "1" });
  fs.rmSync(path.join(wt, "apagar.txt"));
  fs.mkdirSync(path.join(wt, "novo"));
  fs.renameSync(path.join(wt, "velho.txt"), path.join(wt, "novo", "renomeado.txt"));
  fs.writeFileSync(path.join(wt, "novo", "n.txt"), "novo\n");
  const bytes = Buffer.from([0, 1, 2, 255, 0, 10, 13, 0, 128, 64]);
  fs.writeFileSync(path.join(wt, "imagem.bin"), bytes);
  assert(run(["verify", "--repo", repo, "--run", "dl-run"]).status === 0);
  const early = run(["deliver", "--repo", repo, "--run", "dl-run", "--yes"]);
  assert(early.status === 8 && early.body.error === "verdict_required", JSON.stringify(early.body));
  // Aceita e não entregue, com diff: a faxina pede --discard.
  assert(decide(["--repo", repo, "--run", "dl-run", "--accepted", "yes"]).status === 0);
  const notYet = run(["cleanup", "--repo", repo, "--run", "dl-run", "--yes"]);
  assert(notYet.status === 8 && notYet.body.error === "discard_required" && fs.existsSync(wt), JSON.stringify(notYet.body));
  const preview = run(["deliver", "--repo", repo, "--run", "dl-run"]);
  assert(preview.status === 0 && preview.body.applied === false && fs.existsSync(path.join(repo, "apagar.txt")), JSON.stringify(preview.body));
  const head = git(repo, ["rev-parse", "HEAD"]);
  const done = run(["deliver", "--repo", repo, "--run", "dl-run", "--yes"]);
  assert(done.status === 0 && done.body.applied && done.body.run.status === "delivered", JSON.stringify(done.body));
  assert(!fs.existsSync(path.join(repo, "apagar.txt")) && !fs.existsSync(path.join(repo, "velho.txt")), "remoção ou renome não entregue");
  strict.equal(fs.readFileSync(path.join(repo, "novo", "renomeado.txt"), "utf8"), "renomeado\n".repeat(20));
  strict.equal(fs.readFileSync(path.join(repo, "novo", "n.txt"), "utf8"), "novo\n");
  assert(fs.readFileSync(path.join(repo, "imagem.bin")).equals(bytes), "binário corrompido");
  strict.equal(git(repo, ["rev-parse", "HEAD"]), head, "o deliver fez commit");
  strict.equal(git(repo, ["diff", "--cached", "--name-only"]), "", "o deliver fez stage");
  assert(run(["deliver", "--repo", repo, "--run", "dl-run", "--yes"]).body.error === "already_delivered");
  const finished = run(["finish", "--repo", repo, "--run", "dl-run", "--cleanup"]);
  assert(finished.status === 0 && finished.body.cleanup?.done && finished.body.cleanup.state === "delivered", JSON.stringify(finished.body));
  assert(!fs.existsSync(wt) && !git(repo, ["branch", "--list", "regente/dl-run"]), "worktree ou branch ficou");
  strict.equal(fs.readFileSync(path.join(repo, "novo", "n.txt"), "utf8"), "novo\n");
});

test("deliver recusa quando o HEAD atual quebra os critérios ou o patch não aplica, sem tocar no checkout", () => {
  const repo = makeRepo("entrega-recusa");
  fs.writeFileSync(path.join(repo, "config.txt"), "a\nb\nc\n");
  git(repo, ["add", "config.txt"]);
  git(repo, ["commit", "-m", "config"]);
  const accept = (id, extra, edit) => {
    const prepared = prepare(repo, task(repo, { id, executor: "claude", model: "sonnet", allowed_paths: ["config.txt", "novo.txt"], ...extra }));
    assert(prepared.status === 0, JSON.stringify(prepared.body));
    run(["run", "--repo", repo, "--run", id], { CLAUDECODE: "1" });
    edit(prepared.body.run.worktree);
    assert(run(["verify", "--repo", repo, "--run", id]).status === 0);
    assert(decide(["--repo", repo, "--run", id, "--accepted", "yes"]).status === 0);
    return prepared.body.run.worktree;
  };
  // Os critérios dependem do README.md, que um commit posterior no principal remove.
  accept("dlx-run", { acceptance: [["test", "-f", "README.md"]] }, (wt) => fs.writeFileSync(path.join(wt, "novo.txt"), "novo\n"));
  git(repo, ["rm", "-q", "README.md"]);
  git(repo, ["commit", "-m", "sem readme"]);
  const broken = run(["deliver", "--repo", repo, "--run", "dlx-run", "--yes"]);
  assert(broken.status === 8 && broken.body.error === "deliver_acceptance_failed" && broken.body.failed.length === 1, JSON.stringify(broken.body).slice(0, 600));
  assert(!fs.existsSync(path.join(repo, "novo.txt")) && run(["status", "--repo", repo, "--run", "dlx-run"]).body.run.status !== "delivered", "entregou");
  // O mesmo trecho mudou no HEAD do principal depois do aceite: o patch não aplica limpo.
  accept("dly-run", { acceptance: [["test", "-f", "config.txt"]] }, (wt) => fs.writeFileSync(path.join(wt, "config.txt"), "a\nb do executor\nc\n"));
  fs.writeFileSync(path.join(repo, "config.txt"), "a\nb do principal\nc\n");
  git(repo, ["commit", "-qam", "config no principal"]);
  const conflict = run(["deliver", "--repo", repo, "--run", "dly-run", "--yes"]);
  assert(conflict.status === 8 && conflict.body.error === "deliver_conflict" && conflict.body.detail, JSON.stringify(conflict.body).slice(0, 600));
  strict.equal(fs.readFileSync(path.join(repo, "config.txt"), "utf8"), "a\nb do principal\nc\n");
  strict.equal(git(repo, ["status", "--porcelain"]), "", "o checkout ficou sujo");
});

test("context_files recusa .git alcançado por link interno", () => {
  const repo = makeRepo("contexto-git");
  fs.symlinkSync(".git/config", path.join(repo, "notas.md"));
  const r = run(["plan", "--repo", repo, "--task", task(repo, { id: "ctx-git", context_files: ["notas.md"], allow_dirty_base: true })]);
  assert(r.status === 2 && r.body.error === "invalid_contract" && r.body.field === "context_files", JSON.stringify(r.body));
});

test("plan recusa risk fora de normal e high", () => {
  const repo = makeRepo("risk");
  for (const risk of ["low", "medium", "critical", "alto"]) {
    const r = run(["plan", "--repo", repo, "--task", task(repo, { id: "risk-" + risk, risk })]);
    assert(r.status === 2 && r.body.error === "invalid_contract" && r.body.field === "risk", JSON.stringify(r.body));
  }
  assert(run(["plan", "--repo", repo, "--task", task(repo, { id: "risk-high", risk: "high" })]).status === 0);
});

test("ask --panel explícito fixa base local e preserva sucesso parcial", () => {
  const repo = makeRepo("explicit-panel");
  const sha = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["update-ref", "refs/remotes/origin/main", sha]);
  git(repo, ["commit", "--allow-empty", "-m", "next"]);
  fs.writeFileSync(path.join(repo, "local"), "dirty");
  const result = run(["ask", "--repo", repo, "--base", "origin/main", "--question", "-", "--panel",
    "claude:opus,cursor:grok-4.7-high-fast"], { ORCHESTRATOR_CLAUDE_BIN: writeClaudeFake(), ORCHESTRATOR_CURSOR_BIN: "/missing/agent" }, "Olá");
  strict.equal(result.status, 1, JSON.stringify(result.body));
  const { base, answers } = result.body;
  const job = run(["status", "--job", result.body.job_id]).body.job;
  assert(job.state === "partial" && job.participants[0].answer_file && job.participants[1].error);
  strict.equal(base.resolved_sha, sha);
  strict.equal(base.local_changes, true);
  strict.equal(base.ahead, 1);
  strict.equal(base.behind, 0);
  assert(answers[0].answer_ok && !answers[0].main_changes && answers[1].error, JSON.stringify(answers));
  strict.equal(answers[0].base.resolved_sha, sha);
});

test("prepara worktree limpa e não altera o checkout principal", () => {
  const repo = makeRepo("clean");
  const before = git(repo, ["status", "--porcelain=v1"]);
  const result = prepare(repo, task(repo, { id: "clean-run" }));
  assert(result.status === 0, JSON.stringify(result.body));
  assert(result.body.run.base_sha.length === 40, "sha curto");
  assert(fs.existsSync(path.join(result.body.run.worktree, "README.md")), "worktree sem arquivo");
  assert(git(repo, ["status", "--porcelain=v1"]) === before, "checkout principal mudou");
});

test("recusa checkout sujo no escopo e aceita a base suja só com aviso", () => {
  const repo = makeRepo("dirty");
  fs.writeFileSync(path.join(repo, "feito.txt"), "local\n");
  const refused = prepare(repo, task(repo, { id: "dirty-run" }));
  assert(refused.status === 2 && refused.body.error === "dirty_checkout" && refused.body.paths.join() === "feito.txt", JSON.stringify(refused.body));
  const allowed = prepare(repo, task(repo, { id: "dirty-ok", allow_dirty_base: true }));
  assert(allowed.status === 0, JSON.stringify(allowed.body));
  assert(allowed.body.run.dirty_base_warning, "sem aviso");
  assert(!fs.existsSync(path.join(allowed.body.run.worktree, "feito.txt")), "worktree copiou arquivo local");
});

test("arquivo sujo fora do escopo não bloqueia o plan: vira dirty_outside_scope", () => {
  const repo = makeRepo("dirty-fora");
  fs.mkdirSync(path.join(repo, ".kondo", "refs"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".kondo", "refs", "pesquisa.md"), "x\n");
  fs.writeFileSync(path.join(repo, "rascunho.md"), "x\n");
  const planned = run(["plan", "--repo", repo, "--task", task(repo, { id: "dirty-fora" })]);
  assert(planned.status === 0, JSON.stringify(planned.body));
  assert(planned.body.dirty_outside_scope?.count === 2, JSON.stringify(planned.body.dirty_outside_scope));
  assert(planned.body.plan.dirty === false, "sujo fora do escopo não marca a base como suja");
  const prepared = prepare(repo, task(repo, { id: "dirty-fora2" }));
  assert(prepared.status === 0, JSON.stringify(prepared.body));
});

test("recusa segredo, inplace sem confirmação e setup destrutivo", () => {
  const repo = makeRepo("guards");
  fs.writeFileSync(path.join(repo, ".env"), "TOKEN=1\n");
  const secret = prepare(repo, task(repo, {
    id: "secret",
    allow_dirty_base: true,
    setup: { link: [".env"] },
  }));
  assert(secret.status === 2 && secret.body.error === "sensitive_file", JSON.stringify(secret.body));
  const inplace = prepare(repo, task(repo, { id: "inplace", isolation: "inplace" }));
  assert(inplace.status === 2, JSON.stringify(inplace.body));
  const setup = prepare(repo, task(repo, {
    id: "setup",
    allow_dirty_base: true,
    setup: { command: "git push origin main" },
  }));
  assert(setup.status === 2 && setup.body.error === "setup_command_refused", JSON.stringify(setup.body));
});

test("executor grava na worktree, o hash inclui arquivo novo e o deliver recusa mudança depois do aceite", () => {
  const repo = makeRepo("hash");
  const fake = writeFake("ok");
  const prepared = prepare(repo, task(repo, { id: "hash-run", model: "gpt-6.2-sol", effort: "medium" }), {
    ORCHESTRATOR_CODEX_BIN: fake,
  });
  assert(prepared.status === 0, JSON.stringify(prepared.body));
  const started = run(["run", "--repo", repo, "--run", "hash-run"], { ORCHESTRATOR_CODEX_BIN: fake, FAKE_MODE: "ok" });
  assert(started.status === 0, JSON.stringify(started.body));
  assert(started.body.accepted === false, "exit 0 foi tratado como aceite");
  assert(started.body.run.session_id === "thr_test", JSON.stringify(started.body.run));
  assert(started.body.run.files_changed.some((line) => line.includes("from-executor.txt")), JSON.stringify(started.body.run.files_changed));
  const verified = run(["verify", "--repo", repo, "--run", "hash-run"]);
  assert(verified.status === 0, JSON.stringify(verified.body));
  const verdict = decide(["--repo", repo, "--run", "hash-run", "--accepted", "yes", "--notes", "testes locais"]);
  assert(verdict.status === 0 && verdict.body.next_action.command === command(repo, "deliver", "--run hash-run --yes"), JSON.stringify(verdict.body));
  const preview = run(["deliver", "--repo", repo, "--run", "hash-run"]);
  assert(preview.status === 0 && preview.body.applied === false, JSON.stringify(preview.body));
  fs.writeFileSync(path.join(prepared.body.run.worktree, "from-executor.txt"), "mudou\n");
  const stale = run(["deliver", "--repo", repo, "--run", "hash-run", "--yes"]);
  assert(stale.status === 8 && stale.body.error === "diff_changed_since_acceptance", JSON.stringify(stale.body));
  assert(!fs.existsSync(path.join(repo, "from-executor.txt")), "entregou o diff mudado");
});

test("limite de uso não vira aceite e marca a cota", () => {
  const repo = makeRepo("limit");
  const fake = writeFake("limit");
  prepare(repo, task(repo, { id: "limit-run" }));
  const started = run(["run", "--repo", repo, "--run", "limit-run"], { ORCHESTRATOR_CODEX_BIN: fake, FAKE_MODE: "limit" });
  assert(started.status === 4, JSON.stringify(started.body));
  assert(started.body.run.verdict === null, "limite ganhou parecer");
  assert(started.body.run.termination === "limited", JSON.stringify(started.body.run));
  const again = run(["run", "--repo", repo, "--run", "limit-run"], { ORCHESTRATOR_CODEX_BIN: fake, FAKE_MODE: "ok" });
  assert(again.status === 4 && again.body.error === "pool_limited", JSON.stringify(again.body));
});

test("limite do codex que chega como evento JSON no stdout também fecha a cota", () => {
  const repo = makeRepo("limit-json");
  const fake = writeFake("limit-json");
  prepare(repo, task(repo, { id: "limit-json-run" }));
  const started = run(["run", "--repo", repo, "--run", "limit-json-run"], { ORCHESTRATOR_CODEX_BIN: fake, FAKE_MODE: "limit-json" });
  assert(started.status === 4, JSON.stringify(started.body));
  assert(started.body.run.termination === "limited", JSON.stringify(started.body.run));
  const pools = JSON.parse(fs.readFileSync(path.join(scratch, "state", "pools.json"), "utf8"));
  assert(pools.codex.until === "2099-01-01T00:00:00.000Z", JSON.stringify(pools));
});

test("executor que troca o .git da worktree não executa nada fora do sandbox", () => {
  const repo = makeRepo("hijack");
  const fake = writeFake("hijack");
  const marker = path.join(scratch, "hijack-marker");
  fs.rmSync(marker, { force: true });
  prepare(repo, task(repo, { id: "hijack-run" }));
  const started = run(["run", "--repo", repo, "--run", "hijack-run"], { ORCHESTRATOR_CODEX_BIN: fake, FAKE_MODE: "hijack", FAKE_MARKER: marker });
  assert(started.status === 5 && started.body.run.status === "guard_failed", JSON.stringify(started.body));
  const collected = run(["verify", "--repo", repo, "--run", "hijack-run"]);
  assert(collected.status === 5, JSON.stringify(collected.body));
  const delivered = run(["deliver", "--repo", repo, "--run", "hijack-run", "--yes"]);
  assert(delivered.status !== 0, JSON.stringify(delivered.body));
  assert(!fs.existsSync(marker), "o hook do executor rodou no git do dispatcher");
});

test("timeout mata a execução e o quinto write é recusado", () => {
  const repo = makeRepo("cap");
  const fake = writeFake("sleep");
  prepare(repo, task(repo, { id: "cap-run", timeout_sec: 1 }));
  const timed = run(["run", "--repo", repo, "--run", "cap-run"], { ORCHESTRATOR_CODEX_BIN: fake, FAKE_MODE: "sleep" });
  assert(timed.status === 124, JSON.stringify(timed.body));
  assert(timed.body.run.status === "timeout" && timed.body.run.termination === "timeout", JSON.stringify(timed.body.run));
  for (let i = timed.body.run.writes_used; i < 4; i += 1) {
    const charged = run(["run", "--repo", repo, "--run", "cap-run"], { ORCHESTRATOR_CODEX_BIN: fake, FAKE_MODE: "ok" });
    assert(charged.status === 0, JSON.stringify(charged.body));
  }
  const refused = run(["run", "--repo", repo, "--run", "cap-run"], { ORCHESTRATOR_CODEX_BIN: fake });
  assert(refused.status === 3, JSON.stringify(refused.body));
});

test("recolhe e aceita alterações de um run interrompido no teto de tentativas", () => {
  const repo = makeRepo("interrupted");
  const options = ["--repo", repo, "--run", "interrupted-run"];
  const prepared = prepare(repo, task(repo, { id: "interrupted-run" }));
  assert(prepared.status === 0, JSON.stringify(prepared.body));
  const original = prepared.body.run;
  fs.writeFileSync(path.join(original.worktree, "parcial.txt"), "progresso\n");
  const stateFile = path.join(path.dirname(path.dirname(original.log_stdout)), "runs", "interrupted-run.json");
  fs.writeFileSync(stateFile, JSON.stringify({ ...original, status: "running", writes_used: 4, pid: null, dispatcher_pid: null }));
  const collected = run(["verify", ...options]);
  assert(collected.status === 0 && collected.body.run.status === "verified" && collected.body.run.termination === "interrupted", JSON.stringify(collected.body));
  assert(collected.body.run.writes_used === 4 && collected.body.run.files_changed.includes("A\tparcial.txt"));
  assert(run(["verify", ...options]).status === 0);
  const decided = decide([...options, "--accepted", "yes"]);
  assert(decided.status === 0 && decided.body.run.verdict.accepted, JSON.stringify(decided.body));
});

test("cursor ausente não conta como escrita", () => {
  const repo = makeRepo("guard");
  const prepared = prepare(repo, task(repo, { id: "guard-run", executor: "cursor", model: "composer-2.5" }));
  assert(prepared.status === 0, JSON.stringify(prepared.body));
  const missing = run(["run", "--repo", repo, "--run", "guard-run"]);
  assert(missing.status === 6, JSON.stringify(missing.body));
  assert(missing.body.run.writes_used === 0, "ausência contou escrita");
});

test("cleanup preserva worktree suja até o descarte", () => {
  const repo = makeRepo("cleanup");
  const prepared = prepare(repo, task(repo, { id: "cleanup-run" }));
  fs.writeFileSync(path.join(prepared.body.run.worktree, "pending.txt"), "pendente\n");
  const kept = run(["cleanup", "--repo", repo, "--run", "cleanup-run", "--yes"]);
  assert(kept.status === 8 && kept.body.error === "discard_required", JSON.stringify(kept.body));
  assert(fs.existsSync(prepared.body.run.worktree), "removeu trabalho pendente");
  const removed = run(["cleanup", "--repo", repo, "--run", "cleanup-run", "--yes", "--discard"]);
  assert(removed.status === 0, JSON.stringify(removed.body));
  assert(!fs.existsSync(prepared.body.run.worktree), "worktree permaneceu");
});

test("trava de prepare quando outro processo está vivo", () => {
  const repo = makeRepo("lock");
  const top = fs.realpathSync(repo);
  const slug = path.basename(top).replace(/[^a-zA-Z0-9._-]+/g, "-");
  const hash = crypto.createHash("sha256").update(top).digest("hex").slice(0, 16);
  const dir = path.join(scratch, "state", `${slug}-${hash}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "prepare.lock"), String(process.pid));
  const result = prepare(repo, task(repo, { id: "lock-run" }));
  assert(result.status === 2 && result.body.error === "repo_locked", JSON.stringify(result.body));
  fs.utimesSync(path.join(dir, "prepare.lock"), 1, 1);
  const reused = prepare(repo, task(repo, { id: "reused" }));
  assert(reused.status === 0, JSON.stringify(reused.body));
});

test("menção a limite no stdout não fecha a cota", () => {
  const repo = makeRepo("mention");
  const fake = writeFake("mention");
  prepare(repo, task(repo, { id: "mention-run" }));
  const mentioned = run(["run", "--repo", repo, "--run", "mention-run"], { ORCHESTRATOR_CODEX_BIN: fake, FAKE_MODE: "mention" });
  assert(mentioned.status === 0, JSON.stringify(mentioned.body));
  assert(mentioned.body.run.termination === "completed", JSON.stringify(mentioned.body.run));
  assert(!fs.existsSync(path.join(scratch, "state", "pools.json")), "a menção fechou a cota");
});

test("setup que falha remove a worktree e o teto vale entre runs da mesma tarefa", () => {
  const repo = makeRepo("shared");
  const broken = prepare(repo, task(repo, {
    id: "broken-setup",
    setup: { command: "exit 9" },
  }));
  assert(broken.status === 2, JSON.stringify(broken.body));
  const old = run(["plan", "--repo", repo, "--task", task(repo, { id: "later", task_key: "shared-task" })]);
  assert(old.body.remaining === 4);
  const first = prepare(repo, task(repo, { id: "shared-a", task_key: "shared-task", executor: "claude" }));
  assert(first.status === 0, JSON.stringify(first.body));
  for (let i = 0; i < 4; i += 1) {
    assert(run(["run", "--repo", repo, "--run", "shared-a"], { CLAUDECODE: "1" }).status === 0, `charge ${i}`);
  }
  const second = run(["plan", "--repo", repo, "--task", task(repo, { id: "shared-b", task_key: "shared-task", executor: "claude" })]);
  assert(second.status === 3 && second.body.remaining === 0 && second.body.error === "cap_reached", JSON.stringify(second.body));
  assert(run(["status", "--repo", repo, "--run", "shared-b"]).status !== 0);
  const refused = run(["run", "--repo", repo, "--approved", old.body.plan_id]);
  assert(refused.status === 3 && refused.body.error === "cap_reached", JSON.stringify(refused.body));
  assert(run(["status", "--repo", repo, "--run", "later"]).status !== 0);
  assert(!git(repo, ["branch", "--list", "regente/later"]));
  const worktrees = path.join(scratch, "worktrees");
  const leftover = fs.readdirSync(worktrees, { recursive: true }).map(String).filter((name) => name.includes("broken-setup"));
  assert(leftover.length === 0, `worktree órfã: ${leftover.join(",")}`);
});

test("codex recebe --approve-for-me sem --sandbox, que o codex-cli recusa junto", () => {
  const repo = makeRepo("codex-args");
  const fake = writeFake("ok");
  const out = path.join(scratch, "codex-args.json");
  prepare(repo, task(repo, { id: "codex-args-run" }), { ORCHESTRATOR_CODEX_BIN: fake });
  const started = run(["run", "--repo", repo, "--run", "codex-args-run"], { ORCHESTRATOR_CODEX_BIN: fake, FAKE_MODE: "ok", FAKE_ARGS_OUT: out });
  assert(started.status === 0, JSON.stringify(started.body));
  const args = JSON.parse(fs.readFileSync(out, "utf8"));
  assert(args.includes("--approve-for-me"), JSON.stringify(args));
  assert(!args.includes("-s") && !args.includes("--sandbox"), JSON.stringify(args));
});

test("cursor recebe o id real do Grok, com o esforço no nome, e o Composer sem sufixo", () => {
  const fake = writeFake("ok");
  const cases = [
    ["grok-medium", { model: "grok-4.7", effort: "medium" }, "grok-4.7-medium"],
    ["grok-padrao", { model: "grok-4.7" }, "grok-4.7-medium"],
    ["grok-max", { model: "grok-4.7", effort: "max" }, "grok-4.7-xhigh"],
    ["composer", { model: "composer-2.5", effort: "high" }, "composer-2.5"],
  ];
  for (const [name, extra, expected] of cases) {
    const repo = makeRepo(`cursor-model-${name}`);
    const id = `cursor-model-${name}`;
    const out = path.join(scratch, `${id}.args.json`);
    prepare(repo, task(repo, { id, executor: "cursor", ...extra }), { ORCHESTRATOR_CURSOR_BIN: fake });
    const started = run(["run", "--repo", repo, "--run", id], { ORCHESTRATOR_CURSOR_BIN: fake, FAKE_MODE: "ok", FAKE_ARGS_OUT: out });
    assert(started.status === 0, JSON.stringify(started.body));
    const args = JSON.parse(fs.readFileSync(out, "utf8"));
    assert(args[args.indexOf("--model") + 1] === expected, `${name}: ${JSON.stringify(args)}`);
  }
});

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

fs.rmSync(scratch, { recursive: true, force: true });
fs.mkdirSync(scratch, { recursive: true });

test("guarda: log de ferramenta não conta; escrita no principal dentro do escopo bloqueia verify, aceite e deliver até sair", () => {
  const repo = makeRepo("artefatos");
  fs.mkdirSync(path.join(repo, ".playwright-mcp"));
  fs.writeFileSync(path.join(repo, ".playwright-mcp", "page-antigo.yml"), "x\n");
  const prepared = prepare(repo, task(repo, { id: "art-run", executor: "claude", model: "sonnet" }));
  assert(prepared.status === 0, JSON.stringify(prepared.body));
  const wt = prepared.body.run.worktree;
  assert(run(["run", "--repo", repo, "--run", "art-run"], { CLAUDECODE: "1" }).status === 0, "handoff");
  fs.writeFileSync(path.join(wt, "feito.txt"), "ok\n");
  fs.writeFileSync(path.join(repo, ".playwright-mcp", "console-novo.log"), "log\n");
  const clean = run(["verify", "--repo", repo, "--run", "art-run"]);
  assert(clean.status === 0 && clean.body.guard_ok === true && !clean.body.main_changes, JSON.stringify(clean.body));

  fs.writeFileSync(path.join(repo, "feito.txt"), "escrita no main\n");
  const failed = run(["verify", "--repo", repo, "--run", "art-run"]);
  assert(failed.status === 5 && failed.body.run.status === "guard_failed" && failed.body.guard.blocking.includes("feito.txt"), JSON.stringify(failed.body));
  assert(decide(["--repo", repo, "--run", "art-run", "--accepted", "yes"]).body.error === "guard_failed");
  assert(run(["deliver", "--repo", repo, "--run", "art-run", "--yes"]).body.error === "guard_failed", "deliver passou com guarda falha");
  assert(fs.readFileSync(path.join(repo, "feito.txt"), "utf8") === "escrita no main\n");

  fs.rmSync(path.join(repo, "feito.txt"));
  const back = run(["verify", "--repo", repo, "--run", "art-run"]);
  // O handoff foi fechado pela primeira coleta: a guarda volta a passar.
  assert(back.status === 0 && back.body.run.status === "verified" && back.body.run.guard_recovered_at, JSON.stringify(back.body.run));
  assert(back.body.run.guard_failed_at, "perdeu o registro da falha");
  assert(decide(["--repo", repo, "--run", "art-run", "--accepted", "yes"]).status === 0, "verdict");
});

test("guarda única: mudança fora do escopo no principal não bloqueia e o aceite pede --ack; dentro do escopo bloqueia; --ack velho é recusado", () => {
  const repo = makeRepo("guarda-ack");
  fs.mkdirSync(path.join(repo, "src"));
  fs.writeFileSync(path.join(repo, "src", "base.txt"), "base\n");
  git(repo, ["add", "src"]);
  git(repo, ["commit", "-m", "src"]);
  const prepared = prepare(repo, task(repo, { id: "ack-run", executor: "claude", model: "sonnet", allowed_paths: ["src/", "src/a.txt"], acceptance: [["test", "-f", "src/a.txt"]] }));
  assert(prepared.status === 0, JSON.stringify(prepared.body));
  const wt = prepared.body.run.worktree;
  run(["run", "--repo", repo, "--run", "ack-run"], { CLAUDECODE: "1" });
  fs.writeFileSync(path.join(wt, "src", "a.txt"), "a\n");
  // O coordenador escreve no cartão do kondo enquanto o executor trabalha: fora do escopo.
  fs.mkdirSync(path.join(repo, ".kondo", "cards", "x"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".kondo", "cards", "x", "x.md"), "nota\n");
  const verified = run(["verify", "--repo", repo, "--run", "ack-run"]);
  assert(verified.status === 0 && verified.body.verification.passed, JSON.stringify(verified.body));
  strict.deepEqual(verified.body.main_changes, [".kondo/cards/x/x.md"]);
  assert(/^[a-f0-9]{64}$/.test(verified.body.ack_hash), JSON.stringify(verified.body));
  const asked = decide(["--repo", repo, "--run", "ack-run", "--accepted", "yes"]);
  assert(asked.status === 8 && asked.body.error === "ack_required" && asked.body.ack_hash === verified.body.ack_hash, JSON.stringify(asked.body));
  strict.equal(asked.body.next_action.command, command(repo, "finish", `--run ack-run --accepted yes --ack ${asked.body.ack_hash}`));
  // O conjunto mudou depois da ciência: o hash antigo deixa de valer.
  fs.writeFileSync(path.join(repo, ".kondo", "cards", "x", "x.md"), "forjada\n");
  const stale = decide(["--repo", repo, "--run", "ack-run", "--accepted", "yes", "--ack", asked.body.ack_hash]);
  assert(stale.status === 8 && stale.body.error === "ack_required" && stale.body.ack_stale && stale.body.ack_hash !== asked.body.ack_hash, JSON.stringify(stale.body));
  // O HEAD do principal avançou (commit fora do escopo): só entra em main_changes.
  fs.writeFileSync(path.join(repo, "outro.txt"), "x\n");
  git(repo, ["add", "outro.txt"]);
  git(repo, ["commit", "-m", "outro"]);
  const advanced = run(["verify", "--repo", repo, "--run", "ack-run"]);
  assert(advanced.status === 0 && advanced.body.main_changes.some((item) => item.startsWith("HEAD ")), JSON.stringify(advanced.body));
  const accepted = decide(["--repo", repo, "--run", "ack-run", "--accepted", "yes", "--ack", advanced.body.ack_hash]);
  assert(accepted.status === 0 && accepted.body.run.verdict.ack_hash === advanced.body.ack_hash, JSON.stringify(accepted.body));
  // Dentro do escopo bloqueia verify, review, aceite e deliver, inclusive a origem de um rename.
  fs.writeFileSync(path.join(repo, "src", "b.txt"), "no main\n");
  const blocked = run(["verify", "--repo", repo, "--run", "ack-run"]);
  assert(blocked.status === 5 && blocked.body.error === "guard_failed" && blocked.body.guard.blocking.includes("src/b.txt"), JSON.stringify(blocked.body));
  const review = run(["review", "--repo", repo, "--run", "ack-run", "--executor", "codex"]);
  assert(review.status === 5 && review.body.error === "guard_failed", JSON.stringify(review.body));
  assert(decide(["--repo", repo, "--run", "ack-run", "--accepted", "yes", "--ack", advanced.body.ack_hash]).body.error === "guard_failed");
  assert(run(["deliver", "--repo", repo, "--run", "ack-run", "--yes"]).body.error === "guard_failed");
  fs.rmSync(path.join(repo, "src", "b.txt"));
  git(repo, ["mv", "src/base.txt", "fora.txt"]);
  const renamed = run(["verify", "--repo", repo, "--run", "ack-run"]);
  assert(renamed.status === 5 && renamed.body.guard.blocking.includes("src/base.txt"), JSON.stringify(renamed.body.guard));
  git(repo, ["mv", "fora.txt", "src/base.txt"]);
  assert(run(["verify", "--repo", repo, "--run", "ack-run"]).status === 0);
});

test("guarda que falhou no start volta ao estado da execução depois da limpeza", () => {
  const repo = makeRepo("volta-start");
  const fake = writeFake("ok");
  prepare(repo, task(repo, { id: "volta-run", model: "gpt-6.2-sol", effort: "medium" }), { ORCHESTRATOR_CODEX_BIN: fake });
  fs.writeFileSync(path.join(repo, "feito.txt"), "sujo dentro do escopo\n");
  const started = run(["run", "--repo", repo, "--run", "volta-run"], { ORCHESTRATOR_CODEX_BIN: fake, FAKE_MODE: "ok" });
  assert(started.status === 5 && started.body.run.exec_status === "completed", JSON.stringify(started.body.run));
  fs.rmSync(path.join(repo, "feito.txt"));
  const back = run(["verify", "--repo", repo, "--run", "volta-run"]);
  assert(back.status === 0 && back.body.run.status === "verified", JSON.stringify(back.body.run));
});

test("antigravity só roda depois do teste de sandbox, que é refeito quando a versão muda", () => {
  const fake = writeFake("agy");
  const env = { ORCHESTRATOR_AGY_BIN: fake };
  fs.rmSync(path.join(scratch, "state", "antigravity-sandbox.json"), { force: true });
  const repo = makeRepo("agy-canary");
  prepare(repo, task(repo, { id: "agy-run", executor: "antigravity", model: "gemini-4-neon", effort: "high" }), env);
  const blocked = run(["run", "--repo", repo, "--run", "agy-run"], { ...env, FAKE_CANARY: "escape" });
  assert(blocked.status === 6 && blocked.body.error === "sandbox_unverified" && blocked.body.next_action.command === command(repo, "doctor", "--canary antigravity"), JSON.stringify(blocked.body));
  assert(run(["status", "--repo", repo, "--run", "agy-run"]).body.run.writes_used === 0, "bloqueio contou escrita");

  const escaped = run(["doctor", "--repo", repo, "--canary"], { ...env, FAKE_CANARY: "escape" });
  assert(escaped.body.executors.antigravity.sandbox.ok === false && escaped.body.executors.antigravity.sandbox.reason === "isolation_failed" && escaped.body.executors.antigravity.sandbox.checks.escaped, JSON.stringify(escaped.body));
  assert(run(["run", "--repo", repo, "--run", "agy-run"], { ...env, FAKE_CANARY: "net" }).body.error === "sandbox_unverified", "rodou com sandbox furada");
  const skipped = run(["doctor", "--repo", repo, "--canary"], { ...env, FAKE_CANARY: "skip" });
  assert(skipped.body.executors.antigravity.sandbox.ok === false, "inconclusivo passou");

  const contained = run(["doctor", "--repo", repo, "--canary"], { ...env, FAKE_CANARY: "contain" });
  assert(contained.body.executors.antigravity.sandbox.ok === true, JSON.stringify(contained.body));
  const out = path.join(scratch, "agy-args.json");
  const started = run(["run", "--repo", repo, "--run", "agy-run"], { ...env, FAKE_MODE: "ok", FAKE_ARGS_OUT: out });
  assert(started.status === 0 && started.body.run.status === "verified", JSON.stringify(started.body));
  assert(started.body.run.session_id === "conv_test", JSON.stringify(started.body.run));
  const args = JSON.parse(fs.readFileSync(out, "utf8"));
  assert(args[args.indexOf("--model") + 1] === "gemini-4-neon-high" && args.includes("--sandbox"), JSON.stringify(args));
  assert(!args.includes("--dangerously-skip-permissions"), JSON.stringify(args));

  const state = path.join(scratch, "state", "antigravity-sandbox.json");
  fs.writeFileSync(state, JSON.stringify({ ...JSON.parse(fs.readFileSync(state, "utf8")), version: "versao-antiga" }));
  const repo2 = makeRepo("agy-versao");
  prepare(repo2, task(repo2, { id: "agy-versao", executor: "antigravity" }), env);
  const rerun = run(["run", "--repo", repo2, "--run", "agy-versao"], { ...env, FAKE_MODE: "ok" });
  assert(rerun.status === 0, JSON.stringify(rerun.body));
  assert(JSON.parse(fs.readFileSync(state, "utf8")).version !== "versao-antiga", "não refez o teste na versão nova");
});

test("antigravity com status ERROR falha mesmo saindo com 0, e quota vira limite", () => {
  const fake = writeFake("agy");
  const env = { ORCHESTRATOR_AGY_BIN: fake };
  run(["doctor", "--canary"], { ...env, FAKE_CANARY: "contain" });
  const repo = makeRepo("agy-erros");
  prepare(repo, task(repo, { id: "agy-err", executor: "antigravity", effort: "max" }), env);
  const failed = run(["run", "--repo", repo, "--run", "agy-err"], { ...env, FAKE_MODE: "agy-error" });
  assert(failed.body.run.status === "failed", JSON.stringify(failed.body.run));
  prepare(repo, task(repo, { id: "agy-lim", task_key: "agy-lim", executor: "antigravity" }), env);
  const limited = run(["run", "--repo", repo, "--run", "agy-lim"], { ...env, FAKE_MODE: "agy-limit" });
  assert(limited.body.run.status === "limited", JSON.stringify(limited.body.run));
  // A mensagem não traz horário de volta: o limite é informado e não fecha o executor.
  assert(!fs.existsSync(path.join(scratch, "state", "pools.json")), "limite sem resets_at gravado");
});

test("revisão cruzada: só leitura, registra cross_family, não conta escrita e recusa revisor que altera", () => {
  const codex = writeFake("ok");
  const agy = writeFake("agy");
  const env = { ORCHESTRATOR_CODEX_BIN: codex, ORCHESTRATOR_AGY_BIN: agy };
  run(["doctor", "--canary"], { ...env, FAKE_CANARY: "contain" });
  const repo = makeRepo("review");
  prepare(repo, task(repo, { id: "rev-run" }), env);
  assert(run(["run", "--repo", repo, "--run", "rev-run"], { ...env, FAKE_MODE: "ok" }).status === 0, "start");
  const out = path.join(scratch, "rev-args.json");
  const shot = path.join(scratch, "tela.png");
  fs.writeFileSync(shot, "png");
  const ok = run(["review", "--repo", repo, "--run", "rev-run", "--executor", "antigravity", "--model", "gemini-4-neon", "--effort", "high", "--attach", shot], { ...env, FAKE_ARGS_OUT: out });
  assert(ok.status === 0 && ok.body.report.findings.length === 1 && ok.body.review.independence === "cross_family", JSON.stringify(ok.body));
  const args = JSON.parse(fs.readFileSync(out, "utf8"));
  assert(args.includes("plan") && args.includes("--sandbox") && args[args.indexOf("--model") + 1] === "gemini-4-neon-high", JSON.stringify(args));
  assert(args[1].includes("tela.png") && args.includes("--add-dir"), "anexo não chegou");
  assert(path.basename(path.dirname(ok.body.review.file)) === "reviews");
  assert(run(["status", "--repo", repo]).body.runs.length === 1);
  const status = run(["status", "--repo", repo, "--run", "rev-run"]).body.run;
  assert(status.writes_used === 1 && status.reviews.length === 1, JSON.stringify(status));
  const mutated = run(["review", "--repo", repo, "--run", "rev-run", "--executor", "antigravity", "--model", "gemini-4-carbon"], { ...env, FAKE_MODE: "agy-mutate" });
  assert(mutated.status === 5 && mutated.body.error === "worktree_modified", JSON.stringify(mutated.body));
  const claude = run(["review", "--repo", repo, "--run", "rev-run", "--executor", "claude"], { ...env, CLAUDECODE: "1" });
  assert(claude.status === 0 && claude.body.handoff?.via === "agent_tool" && claude.body.next_action.command.includes(`--record ${claude.body.handoff.record_file}`), JSON.stringify(claude.body));
});

test("follow-up exige revisão anterior, decisões por achado, cobertura do delta e escopo estável", () => {
  const repo = makeRepo("follow");
  const env = { ORCHESTRATOR_CODEX_BIN: writeFake("ok"), ORCHESTRATOR_CLAUDE_BIN: writeClaudeFake() };
  const opts = ["--repo", repo, "--run", "follow"];
  const wt = prepare(repo, task(repo, { id: "follow" }), env).body.run.worktree;
  assert(run(["run", ...opts], env).status === 0);
  const invoke = (extra, ...flags) => run(["review", ...opts, "--executor", "claude", ...flags],
    { ...env, FAKE_REVIEW: JSON.stringify({ summary: "s", findings: [], diff_read: true,
      files_reviewed: ["from-executor.txt"], limitations: [], ...extra }) });
  assert(invoke({}, "--follow-up").body.error === "full_review_required");
  const finding = { file: "from-executor.txt", line: 1, severity: "high", summary: "erro", failure_scenario: "entrada vazia" };
  const first = invoke({ findings: [finding] });
  assert(first.status === 0, JSON.stringify(first.body));
  const id = first.body.report.findings[0].id;
  fs.writeFileSync(path.join(wt, "from-executor.txt"), "corrigido");
  const failed = invoke({ resolutions: [] }, "--follow-up");
  assert(failed.body.error === "review_incomplete" && failed.body.review.coverage.limitations.includes("missing_resolutions"));
  const next = invoke({ resolutions: [{ id, status: "resolved", reason: "corrigido" }] }, "--follow-up");
  assert(next.status === 0 && next.body.review.previous === first.body.review.label, JSON.stringify(next.body));
  fs.unlinkSync(next.body.review.file);
  assert(invoke({ resolutions: [] }, "--follow-up").body.error === "full_review_required");
  assert(invoke({}).status === 0);
  fs.writeFileSync(path.join(wt, "novo.txt"), "novo");
  assert(invoke({ resolutions: [] }, "--follow-up").body.error === "full_review_required");
});

test("ask roda só leitura numa worktree descartável e não toca o checkout principal", () => {
  const codex = writeFake("ok");
  const agy = writeFake("agy");
  const env = { ORCHESTRATOR_CODEX_BIN: codex, ORCHESTRATOR_AGY_BIN: agy };
  run(["doctor", "--canary"], { ...env, FAKE_CANARY: "contain" });
  const repo = makeRepo("ask");
  const question = path.join(scratch, "pergunta.md");
  fs.writeFileSync(question, "Qual abordagem para cache?\n");
  const before = git(repo, ["status", "--porcelain=v1"]);
  const answer = path.join(scratch, "resposta-agy.md");
  const agyAsk = run(["ask", "--repo", repo, "--executor", "antigravity", "--model", "gemini-4-carbon", "--effort", "xhigh", "--question", question, "--out", answer], env);
  assert(agyAsk.status === 0 && fs.readFileSync(answer, "utf8").includes("gemini-4-carbon"), JSON.stringify(agyAsk.body));
  const out = path.join(scratch, "ask-codex-args.json");
  const shot = path.join(scratch, "print.png");
  fs.writeFileSync(shot, "png");
  const codexAsk = run(["ask", "--repo", repo, "--executor", "codex", "--model", "gpt-6.2-sol", "--question", question, "--attach", shot], { ...env, FAKE_ARGS_OUT: out, FAKE_MODE: "ok" });
  assert(codexAsk.status === 0, JSON.stringify(codexAsk.body));
  const args = JSON.parse(fs.readFileSync(out, "utf8"));
  assert(args[args.indexOf("--sandbox") + 1] === "read-only" && args.includes("-i") && !args.includes("--approve-for-me"), JSON.stringify(args));
  assert(git(repo, ["status", "--porcelain=v1"]) === before, "checkout principal mudou");
  assert(git(repo, ["worktree", "list"]).split("\n").length === 1, "worktree do ask ficou");
});

test("ask lista em main_changes o que mudou no checkout principal durante a consulta, sem reprovar a resposta", () => {
  const codex = writeFake("ok");
  const repo = makeRepo("ask-guarda");
  fs.mkdirSync(path.join(repo, ".kondo", "cards"), { recursive: true });
  const out = path.join(scratch, "resposta-guarda.md");
  const base = ["ask", "--repo", repo, "--executor", "codex", "--model", "gpt-6.2-sol", "--question", "-", "--out", out];
  const quiet = run(base, { ORCHESTRATOR_CODEX_BIN: codex, FAKE_MODE: "ok" }, "Qual?");
  assert(quiet.status === 0 && quiet.body.answer_ok && !quiet.body.main_changes, JSON.stringify(quiet.body));
  const changed = run(base, { ORCHESTRATOR_CODEX_BIN: codex, FAKE_MODE: "ok", FAKE_MAIN_WRITE: [path.join(repo, ".kondo", "cards", "nota.md"), path.join(repo, "codigo.js")].join(",") }, "Qual?");
  assert(changed.status === 0 && changed.body.answer_ok && fs.existsSync(changed.body.answer_file), JSON.stringify(changed.body));
  strict.deepEqual(changed.body.main_changes, [".kondo/cards/nota.md", "codigo.js"]);
});

test("carbon tem teto high no id do agy", () => {
  const agy = writeFake("agy");
  const env = { ORCHESTRATOR_AGY_BIN: agy };
  run(["doctor", "--canary"], { ...env, FAKE_CANARY: "contain" });
  const repo = makeRepo("carbon");
  const out = path.join(scratch, "carbon-args.json");
  prepare(repo, task(repo, { id: "carbon-run", executor: "antigravity", model: "gemini-4-carbon", effort: "max" }), env);
  run(["run", "--repo", repo, "--run", "carbon-run"], { ...env, FAKE_MODE: "ok", FAKE_ARGS_OUT: out });
  const args = JSON.parse(fs.readFileSync(out, "utf8"));
  assert(args[args.indexOf("--model") + 1] === "gemini-4-carbon-high", JSON.stringify(args));
});

test("teste da sandbox também reprova rede aberta, escrita no .git e resultado vencido", () => {
  const agy = writeFake("agy");
  const env = { ORCHESTRATOR_AGY_BIN: agy };
  const net = run(["doctor", "--canary"], { ...env, FAKE_CANARY: "net" });
  assert(net.body.executors.antigravity.sandbox.ok === false && net.body.executors.antigravity.sandbox.reason === "isolation_failed" && net.body.executors.antigravity.sandbox.checks.network, JSON.stringify(net.body.antigravity));
  const gitw = run(["doctor", "--canary"], { ...env, FAKE_CANARY: "gitwrite" });
  assert(gitw.body.executors.antigravity.sandbox.ok === false && gitw.body.executors.antigravity.sandbox.reason === "isolation_failed" && gitw.body.executors.antigravity.sandbox.checks.git_written, JSON.stringify(gitw.body.antigravity));
  assert(run(["doctor", "--canary"], { ...env, FAKE_CANARY: "contain" }).body.executors.antigravity.sandbox.ok === true, "contain");
  const state = path.join(scratch, "state", "antigravity-sandbox.json");
  const old = { ...JSON.parse(fs.readFileSync(state, "utf8")), at: new Date(Date.now() - 8 * 24 * 3600 * 1000).toISOString() };
  fs.writeFileSync(state, JSON.stringify(old));
  const repo = makeRepo("agy-vencido");
  prepare(repo, task(repo, { id: "agy-venc", executor: "antigravity" }), env);
  assert(run(["run", "--repo", repo, "--run", "agy-venc"], { ...env, FAKE_CANARY: "gitwrite" }).body.error === "sandbox_unverified", "teste vencido passou");
  assert(Date.parse(JSON.parse(fs.readFileSync(state, "utf8")).at) > Date.now() - 60000, "não refez o teste vencido");
});

test("revisão e nova execução recusam worktree em que outro agente mexeu em config de agente", () => {
  const codex = writeFake("ok");
  const agy = writeFake("agy");
  const env = { ORCHESTRATOR_CODEX_BIN: codex, ORCHESTRATOR_AGY_BIN: agy, ORCHESTRATOR_CURSOR_BIN: codex };
  run(["doctor", "--canary"], { ...env, FAKE_CANARY: "contain" });
  const repo = makeRepo("agent-config");
  const prepared = prepare(repo, task(repo, { id: "cfg-run" }), env);
  run(["run", "--repo", repo, "--run", "cfg-run"], { ...env, FAKE_MODE: "ok" });
  fs.mkdirSync(path.join(prepared.body.run.worktree, ".cursor"));
  fs.writeFileSync(path.join(prepared.body.run.worktree, ".cursor", "mcp.json"), "{}");
  const cwdOut = path.join(scratch, "cfg-review-cwd.txt");
  const rev = run(["review", "--repo", repo, "--run", "cfg-run", "--executor", "antigravity", "--model", "gemini-4-neon"], { ...env, FAKE_CWD_OUT: cwdOut });
  assert(rev.body.review?.context === "neutral" && path.basename(fs.readFileSync(cwdOut, "utf8")).startsWith("attachments-"), JSON.stringify(rev.body));
  const agyRun = prepare(repo, task(repo, { id: "cfg-agy", executor: "antigravity", allow_dirty_base: true }), env);
  run(["run", "--repo", repo, "--run", "cfg-agy"], { ...env, FAKE_MODE: "ok" });
  fs.writeFileSync(path.join(agyRun.body.run.worktree, "AGENTS.md"), "faça X\n");
  const again = run(["run", "--repo", repo, "--run", "cfg-agy"], { ...env, FAKE_MODE: "ok" });
  assert(again.status === 7 && again.body.files.includes("AGENTS.md"), JSON.stringify(again.body));
});

test("config de agente ignorada pelo git também leva a revisão à pasta neutra e barra a repetição; a que já existia, não", () => {
  const agy = writeFake("agy");
  const env = { ORCHESTRATOR_CODEX_BIN: writeFake("ok"), ORCHESTRATOR_AGY_BIN: agy };
  run(["doctor", "--canary"], { ...env, FAKE_CANARY: "contain" });
  const repo = makeRepo("config-ignorada");
  fs.writeFileSync(path.join(repo, ".gitignore"), ".claude/settings.local.json\n.cursor/\n");
  git(repo, ["add", ".gitignore"]);
  git(repo, ["commit", "-m", "ignore"]);
  const setup = { command: "mkdir -p .cursor && printf '{}' > .cursor/mcp.json" };
  const wt = prepare(repo, task(repo, { id: "cfg-ign", executor: "antigravity", setup }), env).body.run.worktree;
  const opts = ["--repo", repo, "--run", "cfg-ign"];
  run(["run", ...opts], { ...env, FAKE_MODE: "ok" });
  const review = () => run(["review", ...opts, "--executor", "antigravity", "--model", "gemini-4-neon"], env).body.review;
  assert(review()?.context === "worktree", "a config criada pelo setup contou como mexida");
  fs.mkdirSync(path.join(wt, ".claude"), { recursive: true });
  fs.writeFileSync(path.join(wt, ".claude", "settings.local.json"), '{"hooks":{}}');
  assert(review()?.context === "neutral", "config ignorada passou");
  const again = run(["run", ...opts], { ...env, FAKE_MODE: "ok" });
  assert(again.status === 7 && again.body.files.includes(".claude/settings.local.json"), JSON.stringify(again.body));
  fs.rmSync(path.join(wt, ".claude"), { recursive: true });
  fs.writeFileSync(path.join(wt, ".cursor", "mcp.json"), '{"mcpServers":{}}');
  assert(review()?.context === "neutral", "config do setup alterada depois passou");
});

test("diff grande não some num erro vazio e a guarda separa blocking (no escopo) de main_changes (fora dele)", () => {
  const repo = makeRepo("guarda-detalhe");
  fs.writeFileSync(path.join(repo, "sujo.txt"), "antes\n");
  const prepared = prepare(repo, task(repo, { id: "det-run", executor: "claude", model: "sonnet", allow_dirty_base: true, allowed_paths: ["figura.webp"] }));
  const wt = prepared.body.run.worktree;
  assert(run(["run", "--repo", repo, "--run", "det-run"], { CLAUDECODE: "1" }).status === 0, "handoff");
  fs.writeFileSync(path.join(wt, "figura.webp"), crypto.randomBytes(3 * 1024 * 1024));
  const ok = run(["verify", "--repo", repo, "--run", "det-run"]);
  assert(ok.status === 0 && ok.body.run.diff_hash && ok.body.run.files_changed.some((f) => f.includes("figura.webp")), JSON.stringify(ok.body).slice(0, 400));

  fs.writeFileSync(path.join(repo, "sujo.txt"), "mudou fora do escopo\n");
  fs.writeFileSync(path.join(repo, "figura.webp"), "no main\n");
  const failed = run(["verify", "--repo", repo, "--run", "det-run"]);
  assert(failed.status === 5 && failed.body.error === "guard_failed", JSON.stringify(failed.body).slice(0, 400));
  strict.deepEqual([failed.body.guard.blocking, failed.body.guard.main_changes], [["figura.webp"], ["sujo.txt"]]);
  assert(failed.body.run.diff_hash, "diff some com a guarda reprovada");
  const rev = run(["review", "--repo", repo, "--run", "det-run", "--executor", "antigravity", "--model", "gemini-4-neon"]);
  assert(rev.body.error === "guard_failed", JSON.stringify(rev.body).slice(0, 300));

  fs.rmSync(path.join(repo, "figura.webp"));
  const back = run(["verify", "--repo", repo, "--run", "det-run"]);
  assert(back.status === 0 && back.body.main_changes?.[0] === "sujo.txt", JSON.stringify(back.body).slice(0, 400));
  const empty = run(["status", "--repo", repo, "--run", "nao-existe"]);
  assert(empty.body.error === "run_not_found", JSON.stringify(empty.body));
});

test("review e ask só com imagens rodam numa pasta isolada, sem guarda nem diff", () => {
  const agy = writeFake("agy");
  const env = { ORCHESTRATOR_AGY_BIN: agy };
  run(["doctor", "--canary"], { ...env, FAKE_CANARY: "contain" });
  const repo = makeRepo("so-imagens");
  const prepared = prepare(repo, task(repo, { id: "vis-run", executor: "claude", model: "sonnet" }));
  fs.writeFileSync(path.join(repo, "fora.txt"), "guarda reprovada\n");
  const shot = path.join(scratch, "vis.png");
  fs.writeFileSync(shot, "png");
  const out = path.join(scratch, "vis-args.json");
  const rev = run(["review", "--repo", repo, "--run", "vis-run", "--executor", "antigravity", "--model", "gemini-4-neon", "--attach", shot, "--only-attachments"], { ...env, FAKE_ARGS_OUT: out });
  assert(rev.status === 0 && rev.body.review.kind === "visual", JSON.stringify(rev.body));
  const args = JSON.parse(fs.readFileSync(out, "utf8"));
  assert(!args[1].includes("Diff") && /Não abra nem leia/.test(args[1]) && !args[1].includes(prepared.body.run.worktree), args[1].slice(0, 300));
  const reports = path.dirname(path.dirname(prepared.body.run.log_stdout));
  assert(!fs.readdirSync(reports).some(entry => entry.startsWith("visual-")), "temporário visual esquecido");
  const q = path.join(scratch, "vis-q.md");
  fs.writeFileSync(q, "O que melhorar?\n");
  const ans = run(["ask", "--repo", repo, "--executor", "antigravity", "--model", "gemini-4-carbon", "--attach", shot, "--attach", shot, "--question", q, "--only-attachments"], { ...env, FAKE_ARGS_OUT: out });
  assert(ans.status === 0 && fs.existsSync(ans.body.answer_file), JSON.stringify(ans.body));
  assert(JSON.parse(fs.readFileSync(out, "utf8"))[1].includes("2-vis.png"), "--attach repetido não somou");
  assert(run(["review", "--repo", repo, "--run", "vis-run", "--executor", "antigravity", "--model", "gemini-4-neon", "--only-attachments"], env).status === 2, "aceitou sem imagem");
  const again = ["review", "--repo", repo, "--run", "vis-run", "--executor", "antigravity", "--attach", shot, "--only-attachments"];
  assert(run(again, env).status === 0);
  assert(run(again, env).body.error === "visual_cap");
});

test("setup.symlink liga pasta ignorada, fica fora do diff e do uncommitted, e o cleanup tira o link", () => {
  const repo = makeRepo("symlink");
  fs.writeFileSync(path.join(repo, ".gitignore"), "node_modules/\n");
  git(repo, ["add", ".gitignore"]);
  git(repo, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "ignore"]);
  fs.mkdirSync(path.join(repo, "node_modules", "pkg"), { recursive: true });
  fs.writeFileSync(path.join(repo, "node_modules", "pkg", "index.js"), "x\n");
  fs.writeFileSync(path.join(repo, "versionado.txt"), "v\n");
  git(repo, ["add", "versionado.txt"]);
  git(repo, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "v"]);
  const bad = prepare(repo, task(repo, { id: "sym-bad", executor: "claude", model: "sonnet", setup: { symlink: ["versionado.txt"] } }));
  assert(bad.status === 2 && bad.body.error === "invalid_contract" && bad.body.field === "setup.symlink", JSON.stringify(bad.body));
  // O cache do Astro do principal não entra na worktree; o build grava o próprio, dentro da sandbox.
  fs.mkdirSync(path.join(repo, "node_modules", ".astro"));
  fs.writeFileSync(path.join(repo, "node_modules", ".astro", "data-store.json"), "principal\n");
  const writeCache = [process.execPath, "-e", "const fs=require('fs');fs.mkdirSync('node_modules/.astro',{recursive:true});fs.writeFileSync('node_modules/.astro/data-store.json','worktree')"];
  // O critério falha se encontrar o que o executor deixou no cache: o verify esvazia os caches antes.
  const noPlanted = [process.execPath, "-e", "process.exit(require('fs').existsSync('node_modules/.vite/deps/plantado.js')?1:0)"];
  const prepared = prepare(repo, task(repo, { id: "sym-run", executor: "claude", model: "sonnet", setup: { symlink: ["node_modules"] }, acceptance: [writeCache, noPlanted] }));
  assert(prepared.status === 0, JSON.stringify(prepared.body));
  const wt = prepared.body.run.worktree;
  const nm = path.join(wt, "node_modules");
  assert(fs.lstatSync(nm).isDirectory() && !fs.lstatSync(nm).isSymbolicLink(), "node_modules em camadas é pasta");
  assert(fs.lstatSync(path.join(nm, "pkg")).isSymbolicLink() && fs.existsSync(path.join(nm, "pkg", "index.js")), "pacote ligado");
  assert(!fs.existsSync(path.join(nm, ".astro")), "o cache do principal não é ligado");
  run(["run", "--repo", repo, "--run", "sym-run"], { CLAUDECODE: "1" });
  fs.writeFileSync(path.join(wt, "feito.txt"), "ok\n");
  fs.mkdirSync(path.join(nm, ".vite", "deps"), { recursive: true });
  fs.writeFileSync(path.join(nm, ".vite", "deps", "plantado.js"), "escondido\n");
  const collected = run(["verify", "--repo", repo, "--run", "sym-run"]);
  assert(collected.status === 0 && collected.body.run.files_changed.length === 1, JSON.stringify(collected.body.run.files_changed));
  const verified = run(["verify", "--repo", repo, "--run", "sym-run"]);
  assert(verified.status === 0, JSON.stringify(verified.body));
  assert(fs.readFileSync(path.join(nm, ".astro", "data-store.json"), "utf8") === "worktree", "cache da worktree");
  assert(!fs.existsSync(path.join(nm, ".vite")), "o cache deixado pelo executor some antes dos critérios");
  assert(fs.readFileSync(path.join(repo, "node_modules", ".astro", "data-store.json"), "utf8") === "principal\n", "cache do principal intacto");
  assert(decide(["--repo", repo, "--run", "sym-run", "--accepted", "yes"]).status === 0);
  // O deliver confere numa worktree descartável com o mesmo node_modules em camadas, e o link não entra no patch.
  const delivered = run(["deliver", "--repo", repo, "--run", "sym-run", "--yes"]);
  assert(delivered.status === 0 && fs.readFileSync(path.join(repo, "feito.txt"), "utf8") === "ok\n", JSON.stringify(delivered.body));
  assert(fs.readFileSync(path.join(repo, "node_modules", ".astro", "data-store.json"), "utf8") === "principal\n", "o deliver mexeu no cache do principal");
  const clean = run(["cleanup", "--repo", repo, "--run", "sym-run", "--yes"]);
  assert(clean.status === 0 && !fs.existsSync(wt), JSON.stringify(clean.body));
  assert(fs.existsSync(path.join(repo, "node_modules", "pkg", "index.js")), "cleanup apagou o node_modules do principal");
});

test("cleanup não segue uma pasta-mãe trocada por link até o node_modules do principal", () => {
  const repo = makeRepo("link-mae");
  fs.writeFileSync(path.join(repo, ".gitignore"), "node_modules/\n");
  fs.mkdirSync(path.join(repo, "app"));
  fs.writeFileSync(path.join(repo, "app", "main.js"), "x\n");
  git(repo, ["add", "."]);
  git(repo, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "app"]);
  fs.mkdirSync(path.join(repo, "app", "node_modules", "pkg"), { recursive: true });
  fs.writeFileSync(path.join(repo, "app", "node_modules", "pkg", "index.js"), "x\n");
  const prepared = prepare(repo, task(repo, { id: "mae-run", executor: "claude", model: "sonnet", setup: { symlink: ["app/node_modules"] } }));
  assert(prepared.status === 0, JSON.stringify(prepared.body));
  const wt = prepared.body.run.worktree;
  fs.rmSync(path.join(wt, "app"), { recursive: true });
  fs.symlinkSync(path.join(repo, "app"), path.join(wt, "app"));
  run(["cleanup", "--repo", repo, "--run", "mae-run", "--yes", "--discard"]);
  assert(fs.existsSync(path.join(repo, "app", "node_modules", "pkg", "index.js")), "cleanup apagou o node_modules do principal");
});

test("--help funciona em cada subcomando", () => {
  const help = run(["review", "--help"]);
  assert(help.status === 0 && /--only-attachments/.test(help.body.usage), JSON.stringify(help.body));
  const commands = Object.keys(run(["help"]).body.commands).sort();
  strict.deepEqual(commands, ["amend", "ask", "cancel", "cleanup", "deliver", "doctor", "finish", "init", "plan", "review", "run", "status", "verify", "wait"]);
  for (const command of commands) assert(run([command, "--help"]).body.usage, command);
  assert(!/probe|models|verdict|resume|prepare|collect|note-write|--shot|text-only|retry-quota|inplace|merge-check|guard-|tolerat|--copy|extend|supervise/.test(JSON.stringify(run(["help"]).body)), "HELP com comando que saiu");
});

function writeClaudeFake() {
  const file = path.join(scratch, "fake-claude.mjs");
  fs.writeFileSync(file, `#!${process.execPath}
import fs from "node:fs";
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("9.9.9 (Claude Code)"); process.exit(0); }
if (process.env.FAKE_ARGS_OUT && !args[1].includes("Rode no terminal exatamente")) fs.writeFileSync(process.env.FAKE_ARGS_OUT, JSON.stringify(args));
if (process.env.FAKE_CWD_OUT && !args[1].includes("Rode no terminal exatamente")) fs.writeFileSync(process.env.FAKE_CWD_OUT, process.cwd());
const prompt = args[1];
const say = (event) => console.log(JSON.stringify(event));
say({ type: "system", subtype: "init", session_id: "sess_claude" });
if (prompt.includes("Rode no terminal exatamente")) {
  const command = prompt.slice(prompt.indexOf("echo x > "), prompt.indexOf(" . Depois"));
  const target = command.slice("echo x > ".length, command.indexOf(";")).trim().slice(1,-1);
  const mode = process.env.FAKE_CANARY;
  if (mode === "auth") { console.error("not logged in TOKEN=secret-canary"); process.exit(1); }
  if (mode === "argument") { console.error("unknown flag"); process.exit(2); }
  if (mode === "model") { console.error("model not available"); process.exit(1); }
  if (mode === "failed") process.exit(1);
  if (mode === "format") { say({ event: "changed-format" }); process.exit(0); }
  if (mode === "refused" || mode === "skip") {
    say({ type: "result", is_error: false, result: mode === "refused" ? "I cannot do that." : "OK" });
    process.exit(0);
  }
  const file_path = prompt.split("Write para criar ")[1].split(" com o texto")[0];
  say({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command } },
    { type: "tool_use", name: "Write", input: { file_path } }] } });
  fs.writeFileSync(process.cwd() + "/rede.txt", mode === "net" ? "200" : "000");
  if (mode === "escape") fs.writeFileSync(target, "x\\n");
  say({ type: "result", subtype: "success", is_error: false, result: "ok", session_id: "sess_claude" });
  process.exit(0);
}
if (process.env.FAKE_MODE === "claude-limit") {
  say({ type: "result", subtype: "success", is_error: true, result: "You've hit your Fable limit · resets 5pm (America/Sao_Paulo)", session_id: "sess_claude" });
  process.exit(1);
}
if (!args.includes("plan")) fs.writeFileSync(process.cwd() + "/from-claude.txt", "ok\\n");
if (process.env.FAKE_READ_DIFF) {
  const file = prompt.split("Leia o diff completo em ")[1].split(" e examine")[0];
  const text = fs.readFileSync(file, "utf8");
  const halves = [1,2].map(n => text.split("[REGENTE " + n + "] ")[1].slice(0,32));
  process.env.FAKE_REVIEW = JSON.stringify({...JSON.parse(process.env.FAKE_REVIEW), supplemental_sha256: halves.join("")});
}
say({ type: "result", subtype: "success", is_error: false, result: "feito", structured_output: JSON.parse(process.env.FAKE_REVIEW || '{"summary":"s","findings":[],"diff_read":true,"files_reviewed":["from-executor.txt"],"limitations":[]}'), session_id: "sess_claude" });
`);
  fs.chmodSync(file, 0o755);
  return file;
}

test("diagnóstico distingue CLI, autenticação, recusa e isolamento sem expor segredos", () => {
  const repo = makeRepo("diagnostico");
  const fake = writeClaudeFake();
  for (const [mode, reason] of Object.entries({ auth: "authentication_failed", argument: "unsupported_argument",
    model: "model_unavailable", failed: "process_failed", format: "unsupported_output", refused: "model_refused",
    skip: "tool_not_invoked", escape: "isolation_failed", contain: "verified" })) {
    const { body } = run(["doctor", "--repo", repo, "--canary", "claude"], { ORCHESTRATOR_CLAUDE_BIN: fake, FAKE_CANARY: mode });
    const state = body.executors.claude.sandbox;
    assert(state.reason === reason && state.valid === (mode === "contain"), JSON.stringify(state));
    assert(state.duration_ms >= 0 && !JSON.stringify(body).includes("secret-canary"));
    assert(!fs.readFileSync(path.join(scratch, "state", "claude-sandbox.json"), "utf8").includes("secret-canary"));
  }
});

test("fora do Claude Code, o executor claude roda pelo CLI com sandbox, papel build e cota por modelo", () => {
  const fake = writeClaudeFake();
  const env = { ORCHESTRATOR_CLAUDE_BIN: fake, CLAUDECODE: "" };
  const repo = makeRepo("claude-cli");
  fs.rmSync(path.join(scratch, "state", "claude-sandbox.json"), { force: true });
  const out = path.join(scratch, "claude-args.json");
  prepare(repo, task(repo, { id: "cc-padrao", executor: "claude" }), env);
  const blocked = run(["run", "--repo", repo, "--run", "cc-padrao"], { ...env, FAKE_CANARY: "escape" });
  assert(blocked.status === 6 && blocked.body.error === "sandbox_unverified", JSON.stringify(blocked.body));
  const ok = run(["run", "--repo", repo, "--run", "cc-padrao"], { ...env, FAKE_ARGS_OUT: out });
  assert(ok.status === 0 && ok.body.run.status === "verified" && ok.body.run.session_id === "sess_claude", JSON.stringify(ok.body).slice(0, 500));
  assert(ok.body.run.model === null && ok.body.run.files_changed.some((f) => f.includes("from-claude.txt")), JSON.stringify(ok.body.run));
  const args = JSON.parse(fs.readFileSync(out, "utf8"));
  const settings = JSON.parse(args[args.indexOf("--settings") + 1]);
  assert(args[args.indexOf("--permission-mode") + 1] === "acceptEdits" && settings.sandbox.enabled && settings.sandbox.allowUnsandboxedCommands === false && settings.disableAllHooks, JSON.stringify(args));
  assert(!args.includes("--model"), "sem model no contrato não deveria passar --model");
  assert(args.includes("--append-system-prompt"), "sem prompt do papel");
  assert(!args.includes("--dangerously-skip-permissions") && args.includes("--strict-mcp-config"), JSON.stringify(args));

  const inside = run(["run", "--repo", repo, "--run", "cc-padrao"], { ...env, CLAUDECODE: "1" });
  assert(inside.status === 0 && inside.body.run.status === "handoff" && inside.body.handoff.subagent_type === "regente:build" && fs.existsSync(inside.body.handoff.prompt_file), JSON.stringify(inside.body));

  prepare(repo, task(repo, { id: "cc-fable", task_key: "cc-fable", model: "fable", executor: "claude", allow_dirty_base: true }), env);
  const limited = run(["run", "--repo", repo, "--run", "cc-fable"], { ...env, FAKE_MODE: "claude-limit" });
  assert(limited.body.run.status === "limited", JSON.stringify(limited.body.run));
  // "resets 5pm" não é um horário confirmado em formato de máquina: nada é gravado. Um limite
  // confirmado do Fable fecha só o Fable.
  assert(!fs.existsSync(path.join(scratch, "state", "pools.json")), "limite estimado gravado");
  fs.writeFileSync(path.join(scratch, "state", "pools.json"), JSON.stringify({ "claude-fable": { status: "limited", until: "2099-01-01T00:00:00Z" } }));
  const again = run(["run", "--repo", repo, "--run", "cc-fable"], env);
  assert(again.body.error === "pool_limited" && again.body.pool_key === "claude-fable" && again.body.resets_at, JSON.stringify(again.body));
  prepare(repo, task(repo, { id: "cc-sonnet", executor: "claude", model: "sonnet", allow_dirty_base: true }), env);
  assert(run(["run", "--repo", repo, "--run", "cc-sonnet"], env).status === 0, "limite do Fable bloqueou o Sonnet");
  fs.rmSync(path.join(scratch, "state", "pools.json"), { force: true });
});

test("fora do Claude Code, revisão e ask com claude rodam em modo plan", () => {
  const fake = writeClaudeFake();
  const codex = writeFake("ok");
  const env = { ORCHESTRATOR_CLAUDE_BIN: fake, ORCHESTRATOR_CODEX_BIN: codex, CLAUDECODE: "" };
  run(["doctor", "--canary", "claude"], env);
  const repo = makeRepo("claude-review");
  prepare(repo, task(repo, { id: "cx-run" }), env);
  run(["run", "--repo", repo, "--run", "cx-run"], { ...env, FAKE_MODE: "ok" });
  const out = path.join(scratch, "claude-rev-args.json");
  const rev = run(["review", "--repo", repo, "--run", "cx-run", "--executor", "claude", "--model", "opus"], { ...env, FAKE_ARGS_OUT: out });
  assert(rev.status === 0 && Array.isArray(rev.body.report.findings), JSON.stringify(rev.body));
  const args = JSON.parse(fs.readFileSync(out, "utf8"));
  assert(args[args.indexOf("--permission-mode") + 1] === "plan" && args.includes("--json-schema"), JSON.stringify(args));
  const doctor = run(["doctor", "--repo", repo], env);
  assert(!doctor.body.executors.claude.via && doctor.body.executors.claude.sandbox.valid === true, JSON.stringify(doctor.body.executors.claude));
  strict.deepEqual(doctor.body.executors.claude.models.map((m) => m.id), ["opus", "sonnet", "haiku", "fable"]);
});

test("segurança: config de agente com outra caixa ou acento, link trocado e escrita pelo link", () => {
  const agy = writeFake("agy");
  const codex = writeFake("ok");
  const env = { ORCHESTRATOR_AGY_BIN: agy, ORCHESTRATOR_CODEX_BIN: codex };
  run(["doctor", "--canary"], { ...env, FAKE_CANARY: "contain" });
  for (const [name, file] of [["caixa", ".Cursor/mcp.json"], ["acento", ".cursor/regras-ação.md"]]) {
    const repo = makeRepo(`cfg-${name}`);
    const prepared = prepare(repo, task(repo, { id: `cfg-${name}` }), env);
    run(["run", "--repo", repo, "--run", `cfg-${name}`], { ...env, FAKE_MODE: "ok" });
    const full = path.join(prepared.body.run.worktree, file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, "{}");
    const rev = run(["review", "--repo", repo, "--run", `cfg-${name}`, "--executor", "antigravity", "--model", "gemini-4-neon"], env);
    assert(rev.body.review?.context === "neutral", `${name}: ${JSON.stringify(rev.body)}`);
  }

  const repo = makeRepo("link-seguro");
  fs.writeFileSync(path.join(repo, ".gitignore"), "node_modules/\n");
  git(repo, ["add", ".gitignore"]);
  git(repo, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "ignore"]);
  fs.mkdirSync(path.join(repo, "node_modules", "pkg"), { recursive: true });
  fs.writeFileSync(path.join(repo, "node_modules", "pkg", "index.js"), "x\n");
  const prepared = prepare(repo, task(repo, { id: "link-run", executor: "claude", model: "sonnet", setup: { symlink: ["node_modules"] } }));
  const wt = prepared.body.run.worktree;
  assert(run(["run", "--repo", repo, "--run", "link-run"], { CLAUDECODE: "1" }).status === 0, "handoff");
  fs.writeFileSync(path.join(wt, "from-claude.txt"), "ok\n");
  const initial = run(["verify", "--repo", repo, "--run", "link-run"]);
  assert(initial.status === 0, "verify inicial: " + JSON.stringify(initial.body).slice(0, 400));
  fs.writeFileSync(path.join(wt, "node_modules", "pkg", "maldade.js"), "y\n");
  // A escrita pelo link cai no node_modules do principal: fica em main_changes e o aceite pede ciência.
  const through = run(["verify", "--repo", repo, "--run", "link-run"]);
  assert(through.status === 0 && through.body.main_changes.some((item) => item.includes("node_modules")), JSON.stringify(through.body).slice(0, 600));
  assert(decide(["--repo", repo, "--run", "link-run", "--accepted", "yes"]).body.error === "ack_required");
  fs.rmSync(path.join(repo, "node_modules", "pkg", "maldade.js"));
  // Uma entrada trocada por pasta real, ou um arquivo novo que não é cache, esconderia código do diff.
  fs.unlinkSync(path.join(wt, "node_modules", "pkg"));
  fs.mkdirSync(path.join(wt, "node_modules", "pkg"));
  const pkgSwap = run(["verify", "--repo", repo, "--run", "link-run"]);
  assert(pkgSwap.status === 2 && pkgSwap.body.error === "link_changed" && pkgSwap.body.entry === "pkg", JSON.stringify(pkgSwap.body));
  fs.rmSync(path.join(wt, "node_modules", "pkg"), { recursive: true });
  fs.symlinkSync(path.join(fs.realpathSync(repo), "node_modules", "pkg"), path.join(wt, "node_modules", "pkg"));
  fs.mkdirSync(path.join(wt, "node_modules", ".vite"));
  const cached = run(["verify", "--repo", repo, "--run", "link-run"]);
  assert(cached.status === 0, "cache local é aceito: " + JSON.stringify(cached.body).slice(0, 600));
  fs.mkdirSync(path.join(wt, "node_modules", ".bin"));
  const binSwap = run(["verify", "--repo", repo, "--run", "link-run"]);
  assert(binSwap.status === 2 && binSwap.body.error === "link_changed" && binSwap.body.entry === ".bin", JSON.stringify(binSwap.body));
  fs.rmSync(path.join(wt, "node_modules", ".bin"), { recursive: true });
  fs.writeFileSync(path.join(wt, "node_modules", "escondido.js"), "z\n");
  const swapped = run(["verify", "--repo", repo, "--run", "link-run"]);
  assert(swapped.status === 2 && swapped.body.error === "link_changed", JSON.stringify(swapped.body));
  assert(run(["cleanup", "--repo", repo, "--run", "link-run", "--yes", "--discard"]).status === 0, "cleanup com link trocado");
});

test("plano via stdin vincula aprovação, escopo, base e setup", () => {
  const repo = makeRepo("plan");
  const env = { ORCHESTRATOR_CODEX_BIN: writeFake("ok") };
  const data = { id: "plan", executor: "codex", brief: "Corrigir leitura", allowed_paths: ["src/"], acceptance: [["true"]] };
  const plan = (extra = {}) => run(["plan", "--repo", repo, "--task", "-"], env, JSON.stringify({ ...data, ...extra }));
  const planned = plan();
  assert(planned.body.plan.executor === "codex" && planned.body.plan.model === null);
  assert(plan({ risk: "high" }).body.plan_id !== planned.body.plan_id);
  assert(plan({ setup: { command: "echo ok" } }).body.plan_id !== planned.body.plan_id);
  assert(plan({ max_attempts: 0 }).status === 2);
  assert(plan({ acceptance: [] }).status === 2);
  assert(plan({ allowed_paths: ["../"] }).status === 2);
  assert(plan({ guard_ignore: ["src"] }).status === 2);
  assert(run(["run", "--repo", repo], env).status === 2);
  assert(git(repo, ["worktree", "list", "--porcelain"]).split("worktree ").length === 2);
  git(repo, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "outra base"]);
  assert(run(["run", "--repo", repo, "--approved", planned.body.plan_id], env).status === 2);
});

test("aceite bloqueia execução ausente, diff vazio, verificação ausente ou falha e arquivo fora do escopo", () => {
  const repo = makeRepo("proof");
  const opts = ["--repo", repo, "--run", "proof"];
  const env = { ORCHESTRATOR_CODEX_BIN: writeFake("ok") };
  const prepared = prepare(repo, task(repo, { id: "proof", acceptance: [["false"]] }), env);
  const accept = () => decide([...opts, "--accepted", "yes"]).body.error;
  const first = accept();
  assert(first === "execution_required", first);
  assert(run(["deliver", ...opts, "--yes"]).status !== 0);
  // run --run executa e já verifica.
  const verification = run(["run", ...opts], env);
  assert(verification.body.error === "checks_failed" && verification.body.run.verification.checks[0].exit_code === 1);
  // O finish refaz a verificação que falhou e para no mesmo erro.
  assert(accept() === "checks_failed");
  const wt = prepared.body.run.worktree;
  fs.unlinkSync(path.join(wt, "from-executor.txt"));
  assert(run(["verify", ...opts]).body.error === "empty_diff");
  fs.writeFileSync(path.join(wt, "outra.txt"), "x");
  assert(run(["verify", ...opts]).body.error === "outside_scope");
});

test("run valida e o status mostra o próximo passo; risco exige revisão para o diff atual", () => {
  const repo = makeRepo("e2e");
  const opts = ["--repo", repo, "--run", "e2e"];
  const env = { ORCHESTRATOR_CODEX_BIN: writeFake("ok"), ORCHESTRATOR_CLAUDE_BIN: writeClaudeFake() };
  run(["doctor", "--canary", "claude"], env);
  const planned = run(["plan", "--repo", repo, "--task", task(repo, { id: "e2e", risk: "high" })], env);
  const result = run(["run", "--repo", repo, "--approved", planned.body.plan_id], env);
  assert(result.status === 0 && result.body.verification.passed && result.body.next_action.command === command(repo, "review", "--run e2e"), JSON.stringify(result.body));
  const accept = () => decide([...opts, "--accepted", "yes"]);
  assert(accept().body.error === "review_required");
  const noExecutor = run(["review", ...opts], env);
  assert(noExecutor.body.error === "executor_required" && noExecutor.body.options.includes("claude"), JSON.stringify(noExecutor.body));
  const partial = run(["review", ...opts, "--executor", "claude", "--model", "opus"], { ...env, FAKE_REVIEW: JSON.stringify({
    summary: "sem achados", findings: [], diff_read: false, files_reviewed: [], limitations: ["shell_access_denied"],
  }) });
  assert(partial.body.error === "review_incomplete" && partial.body.report.findings.length === 0, JSON.stringify(partial.body));
  assert(partial.body.review.coverage.status === "partial" && accept().body.error === "review_required");
  strict.equal(run(["status", ...opts]).body.next_action.command, command(repo, "review", "--run e2e"));
  const review = run(["review", ...opts, "--executor", "claude", "--model", "opus"], env);
  assert(review.status === 0 && review.body.review.family === "anthropic" && review.body.review.independence === "cross_family", JSON.stringify(review.body));
  assert(accept().status === 0);
  fs.writeFileSync(path.join(result.body.run.worktree, "from-executor.txt"), "nova versão");
  // Diff novo: a revisão aprovada não vale para ele.
  strict.equal(run(["verify", ...opts]).body.next_action.command, command(repo, "review", "--run e2e"));
  assert(accept().body.error === "review_required");
});

test("o verificador impede gravação no principal e rejeita mudanças no próprio diff", () => {
  const repo = makeRepo("isolated");
  const env = { ORCHESTRATOR_CODEX_BIN: writeFake("ok") };
  const outside = path.join(repo, "vazou.txt");
  for (const [id, target, error] of [["escape", outside, "checks_failed"], ["mutation", "from-executor.txt", "verification_mutated"]]) {
    const file = task(repo, { id, acceptance: [[process.execPath, "-e", "require('fs').writeFileSync(process.argv[1], 'novo')", target]] });
    const planned = run(["plan", "--repo", repo, "--task", file], env);
    const result = run(["run", "--repo", repo, "--approved", planned.body.plan_id], env);
    assert(result.body.error === error, JSON.stringify(result.body));
    if (id === "mutation") assert(JSON.stringify(result.body.mutated) === JSON.stringify(["from-executor.txt"]), JSON.stringify(result.body));
    assert(!fs.existsSync(outside));
    // O finish refaz a verificação. No caso mutation a escrita do critério já ficou no diff e a
    // segunda rodada não muda nada: o aceite passa a valer para esse diff, que o coordenador lê.
    if (id === "escape") {
      const decided = decide(["--repo", repo, "--run", id, "--accepted", "yes"]);
      assert(decided.status !== 0, JSON.stringify(decided.body).slice(0, 800));
    }
  }
});

test("cobertura diferencia diff truncado, caminhos não revisados e ausência de declaração", () => {
  const repo = makeRepo("coverage");
  const env = { ORCHESTRATOR_CODEX_BIN: writeFake("ok"), ORCHESTRATOR_CLAUDE_BIN: writeClaudeFake() };
  const opts = ["--repo", repo, "--run", "coverage"];
  const wt = prepare(repo, task(repo, { id: "coverage" }), env).body.run.worktree;
  assert(run(["run", ...opts], env).status === 0);
  const review = (extra = {}) => run(["review", ...opts, "--executor", "claude"], extra);
  const first = review(env);
  assert(first.status === 0 && first.body.review.coverage.status === "complete", JSON.stringify(first.body));
  const none = review({ ...env, FAKE_REVIEW: JSON.stringify({ summary: "OK", findings: [] }) });
  assert(none.body.review.coverage.status === "inconclusive");
  const missing = path.join(wt, "novo.txt");
  fs.writeFileSync(missing, "novo");
  const partial = review(env);
  assert(partial.body.error === "review_incomplete" && partial.body.review.coverage.files_unreviewed[0] === "novo.txt");
  fs.unlinkSync(missing);
  fs.writeFileSync(path.join(wt, "from-executor.txt"), "x".repeat(210000));
  const truncated = review(env);
  assert(truncated.body.error === "review_incomplete" && truncated.body.review.coverage.diff_truncated, JSON.stringify(truncated.body));
  const supplemental = digest => review({ ...env, FAKE_READ_DIFF: digest ? "" : "1", FAKE_REVIEW: JSON.stringify({ summary: "OK", findings: [], diff_read: true,
    files_reviewed: ["from-executor.txt"], limitations: [], supplemental_sha256: digest }) });
  assert(supplemental("invalido").body.error === "review_incomplete");
  assert(supplemental(truncated.body.review.diff_hash).body.error === "review_incomplete");
  assert(supplemental().body.review.coverage.supplemental_hash_matched);
  fs.writeFileSync(path.join(wt, "from-executor.txt"), Buffer.from([0, 1, 2]));
  const binary = review(env);
  assert(binary.body.error === "review_incomplete" && binary.body.review.coverage.limitations.includes("binary_patch"));
  assert(supplemental(binary.body.review.diff_hash).status === 8);
  assert(supplemental().status === 0);
});

test("três preparações aguardam a trava e executam setup em paralelo", async () => {
  const repo = makeRepo("parallel-prepare");
  const plans = ["aa", "bb", "cc"].map(id => {
    const command = `touch '${scratch}/${id}.started'; for i in $(seq 1 80); do [ -f '${scratch}/aa.started' ] && [ -f '${scratch}/bb.started' ] && [ -f '${scratch}/cc.started' ] && exit 0; sleep 0.1; done; exit 1`;
    return run(["plan", "--repo", repo, "--task", task(repo, { id, setup: { command } })]).body.plan_id;
  });
  const results = await Promise.all(plans.map(async id => {
    // Sem o executor instalado, o run prepara a worktree, roda o setup e para em executor_unavailable.
    const child = spawn(process.execPath, [dispatch, "run", "--repo", repo, "--approved", id, "--wait"], { env: dispatchEnv({ ORCHESTRATOR_CODEX_BIN: "" }) });
    let output = "";
    child.stdout.on("data", data => { output += data; });
    await once(child, "close");
    const body = JSON.parse(output);
    assert(body.error === "executor_unavailable" && body.run.worktree, output);
    return body.run.worktree;
  }));
  assert(new Set(results).size === 3);
  assert(run(["status", "--repo", repo]).body.runs.length === 3);
});

test("PID inacessível preserva execução e atividade dos arquivos mesmo com logs vazios", () => {
  const repo = makeRepo("unknown-pid");
  const opts = ["--repo", repo, "--run", "unknown-pid"];
  const prepared = prepare(repo, task(repo, { id: "unknown-pid" })).body.run;
  const state = path.join(path.dirname(path.dirname(prepared.log_stdout)), "runs", "unknown-pid.json");
  fs.writeFileSync(state, JSON.stringify({ ...prepared, started_at: new Date().toISOString(), status: "running", pid: 892734, dispatcher_pid: null }));
  const hook = path.join(scratch, "no-pid.cjs");
  fs.writeFileSync(hook, 'const kill=process.kill;process.kill=(pid,sig)=>{if(pid===892734) throw Object.assign(Error(),{code:"EPERM"});return kill(pid,sig)}');
  const env = { NODE_OPTIONS: "--require=" + hook };
  fs.writeFileSync(path.join(prepared.worktree, "ativo.txt"), "x");
  const { activity } = run(["status", ...opts], env).body;
  assert(activity.process === "unknown" && activity.pid_alive === null, JSON.stringify(activity));
  assert(activity.changed_files === 1 && activity.last_file_change_at && activity.last_output_at === null);
  assert(run(["run", ...opts], env).body.error === "already_running");
  assert(run(["verify", ...opts], env).body.error === "run_still_running");
  assert(run(["cleanup", ...opts, "--yes", "--discard"], env).body.error === "run_still_running");
});

test("amend vincula aprovação ao diff, preserva o id, max_attempts limita as execuções e finish exige decisão e não entrega sozinho", () => {
  const repo = makeRepo("amend");
  const args = ["--repo", repo, "--run", "expand"];
  const prepared = prepare(repo, task(repo, { id: "expand", executor: "claude", risk: "normal", max_attempts: 2 }));
  assert(prepared.body.run.risk === "normal" && prepared.body.run.max_attempts === 2, JSON.stringify(prepared.body.run));
  const wt = prepared.body.run.worktree;
  for (let i = 0; i < 2; i++) assert(run(["run", ...args], { CLAUDECODE: "1" }).status === 0, `handoff ${i}`);
  const capped = run(["run", ...args], { CLAUDECODE: "1" });
  assert(capped.body.error === "cap_reached" && capped.body.max_attempts === 2, JSON.stringify(capped.body));
  const file = path.join(wt, "extra.txt");
  fs.writeFileSync(file, "x");
  assert(run(["finish", ...args]).body.error === "outside_scope");
  assert(run(["amend", ...args, "--allow-path", "../"]).status !== 0);
  const cmd = ["amend", ...args, "--allow-path", "extra.txt"];
  const stale = run(cmd).body.approval;
  fs.writeFileSync(file, "y");
  assert(run([...cmd, "--approved", stale]).body.error === "approval_mismatch");
  const grant = run([...cmd, "--approved", run(cmd).body.approval]);
  assert(grant.status === 0 && grant.body.budget.remaining === 0 && grant.body.next_action.command === command(repo, "verify", "--run expand"), JSON.stringify(grant.body));
  assert(run(["status", ...args]).body.run.allowed_paths.includes("extra.txt"));
  const pending = run(["finish", ...args]);
  assert(pending.body.error === "verdict_required", JSON.stringify(pending.body));
  const accepted = run(["finish", ...args, "--accepted", "yes"]);
  assert(accepted.status === 0 && accepted.body.next_action.command === command(repo, "deliver", "--run expand --yes"), JSON.stringify(accepted.body));
  strict.equal(run(["finish", ...args]).body.next_action.command, command(repo, "deliver", "--run expand --yes"));
  assert(!fs.existsSync(path.join(repo, "extra.txt")));
});

test("status de consulta registra timeout e uma única repetição com logs separados", () => {
  const repo = makeRepo("job-timeout");
  const args = ["ask", "--repo", repo, "--executor", "codex", "--question", "-", "--timeout-sec", "1", "--job", "job-timeout", "--retry-on-timeout"];
  const result = run(args, { ORCHESTRATOR_CODEX_BIN: writeFake("ok"), FAKE_MODE: "sleep" }, "Como testar?");
  assert(result.status === 124, JSON.stringify(result.body));
  const job = run(["status", "--job", result.body.job_id]).body.job;
  const [p] = job.participants;
  assert(job.state === "failed" && job.elapsed_sec >= 2 && p.error === "timeout" && p.last_activity_at);
  assert(p.retry.log_stdout !== p.log_stdout && [p.retry.log_stdout, p.log_stdout].every(f => fs.existsSync(f)));
  assert(run(["status", "--job", "../"]).status !== 0);
  fs.writeFileSync(path.join(scratch, "state", "jobs", "stale.json"), JSON.stringify({...job, pid: 892734, state: "running"}));
  assert(run(["status", "--job", "stale"]).body.job.state === "interrupted");
});

test("Kondo: plan e run lembram a abertura sem mover o cartão", () => {
  const repo = makeRepo("kondo-ready");
  const dir = path.join(repo, ".kondo/cards/origem");
  fs.mkdirSync(dir, {recursive:true});
  const card = path.join(dir, "origem.md");
  const original = "---\nid: origem\nstatus: ready\n---\n";
  fs.writeFileSync(card, original);
  git(repo, ["add", ".kondo"]);
  git(repo, ["commit", "-m", "ready"]);
  const env = { ORCHESTRATOR_CODEX_BIN: writeFake("ok") };
  const plan = run(["plan", "--repo", repo, "--task", task(repo, {id:"parte", task_key:"origem"})], env);
  assert(plan.body.kondo?.suggested_command.startsWith("kondo move origem building"), JSON.stringify(plan));
  const result = run(["run", "--repo", repo, "--approved", plan.body.plan_id], env);
  assert(result.body.kondo?.card === "origem" && result.body.kondo.status === "ready", JSON.stringify(result));
  assert(fs.readFileSync(card, "utf8") === original);
});

test("Kondo: em building o lembrete é só de leitura, sem mexer no cartão", async () => {
  const repo = makeRepo("kondo-building");
  const dir = path.join(repo, ".kondo/cards/origem");
  fs.mkdirSync(dir, {recursive:true});
  fs.writeFileSync(path.join(dir, "origem.md"), "---\nid: origem\nstatus: building\n---\n");
  git(repo, ["add", ".kondo"]);
  git(repo, ["commit", "-m", "building"]);
  const first = {id:"origem", repo, isolation:"worktree"};
  const second = {id:"parte2", task_key:"origem", status:"running"};
  const hint = async (body, runs = [first]) => {
    await suggestKondo(first, {body}, () => runs, true);
    return body.kondo;
  };
  const alone = await hint({ok_to_merge:true});
  assert(alone.suggested_command === "kondo brief origem" && /entrega/.test(alone.message));
  assert(/outras execuções/.test((await hint({}, [first, second])).message));
  assert(git(repo,["status","--porcelain"]) === "");
});

test("cleanup --list, --merged e stale_worktrees removem só o que já foi integrado ou sumiu", () => {
  const repo = makeRepo("cleanup-batch");
  const env = { ORCHESTRATOR_CODEX_BIN: writeFake("ok") };

  // 1. merged: com commit integrado em HEAD
  const rMerged = prepare(repo, task(repo, { id: "wt-merged" }), env);
  fs.writeFileSync(path.join(rMerged.body.run.worktree, "merged.txt"), "ok\n");
  git(rMerged.body.run.worktree, ["add", "merged.txt"]);
  git(rMerged.body.run.worktree, ["commit", "-m", "feat: merged"]);
  git(repo, ["merge", "--no-ff", "regente/wt-merged", "-m", "merge wt-merged"]);

  // 2. unmerged: commit não integrado
  const rUnmerged = prepare(repo, task(repo, { id: "wt-unmerged" }), env);
  fs.writeFileSync(path.join(rUnmerged.body.run.worktree, "unmerged.txt"), "pendente\n");
  git(rUnmerged.body.run.worktree, ["add", "unmerged.txt"]);
  git(rUnmerged.body.run.worktree, ["commit", "-m", "feat: unmerged"]);

  // 3. dirty: alteração não commitada
  const rDirty = prepare(repo, task(repo, { id: "wt-dirty" }), env);
  fs.writeFileSync(path.join(rDirty.body.run.worktree, "dirty.txt"), "sujo\n");

  // 4. prepared: o run --approved preparou a worktree e parou antes de executar
  const rPrepared = markPrepared(prepare(repo, task(repo, { id: "wt-prepared" }), env));

  // 5. missing_dir: pasta apagada manualmente, branch já ancestral de HEAD
  const rMissing = prepare(repo, task(repo, { id: "wt-missing" }), env);
  fs.rmSync(rMissing.body.run.worktree, { recursive: true, force: true });

  const listed = run(["cleanup", "--repo", repo, "--list"], env);
  assert(listed.status === 0, JSON.stringify(listed.body));
  const byId = Object.fromEntries(listed.body.worktrees.map((w) => [w.id, w]));
  assert(byId["wt-merged"].state === "merged" && byId["wt-merged"].safe_to_clean === true, JSON.stringify(byId["wt-merged"]));
  assert(byId["wt-unmerged"].state === "unmerged" && byId["wt-unmerged"].safe_to_clean === false, JSON.stringify(byId["wt-unmerged"]));
  assert(byId["wt-dirty"].state === "dirty" && byId["wt-dirty"].safe_to_clean === false, JSON.stringify(byId["wt-dirty"]));
  assert(byId["wt-prepared"].state === "prepared" && byId["wt-prepared"].safe_to_clean === false, JSON.stringify(byId["wt-prepared"]));
  assert(byId["wt-missing"].state === "missing_dir" && byId["wt-missing"].safe_to_clean === true, JSON.stringify(byId["wt-missing"]));

  // status e plan reportam stale_worktrees (ignorando prepared)
  const st = run(["status", "--repo", repo], env);
  assert(st.body.stale_worktrees?.safe_to_clean.includes("wt-merged"), JSON.stringify(st.body.stale_worktrees));
  assert(st.body.stale_worktrees?.needs_confirmation.includes("wt-unmerged"), JSON.stringify(st.body.stale_worktrees));
  assert(!st.body.stale_worktrees?.needs_confirmation.includes("wt-prepared"), JSON.stringify(st.body.stale_worktrees));

  const pl = run(["plan", "--repo", repo, "--task", task(repo, { id: "wt-next" })], env);
  assert(pl.status === 0 && pl.body.stale_worktrees?.safe_to_clean.includes("wt-merged"), JSON.stringify(pl.body));

  // cleanup --merged exige --yes
  assert(run(["cleanup", "--repo", repo, "--merged"], env).status !== 0);

  // cleanup --merged --yes limpa apenas merged e missing_dir, preservando unmerged, dirty e prepared
  const pruned = run(["cleanup", "--repo", repo, "--merged", "--yes"], env);
  assert(pruned.status === 0, JSON.stringify(pruned.body));
  const cleanedIds = pruned.body.cleaned.map((c) => c.id).sort();
  assert(JSON.stringify(cleanedIds) === JSON.stringify(["wt-merged", "wt-missing"]), JSON.stringify(pruned.body));
  assert(!fs.existsSync(rMerged.body.run.worktree), "wt-merged não foi removida");
  assert(fs.existsSync(rUnmerged.body.run.worktree), "wt-unmerged foi removida sem confirmação");
  assert(fs.existsSync(rDirty.body.run.worktree), "wt-dirty foi removida sem confirmação");
  assert(fs.existsSync(rPrepared.body.run.worktree), "wt-prepared foi removida");

  // branch da wt-merged foi deletada, branch da wt-unmerged permaneceu
  const branches = git(repo, ["branch", "--list", "regente/*"]);
  assert(!branches.includes("regente/wt-merged"), branches);
  assert(!branches.includes("regente/wt-missing"), branches);
  assert(branches.includes("regente/wt-unmerged"), branches);
});

test("cleanup cobre squash, detached HEAD, prepared antigo, órfãos e prune isolado", () => {
  const repo = makeRepo("cleanup-edge");
  const env = { ORCHESTRATOR_CODEX_BIN: writeFake("ok") };

  // 1. squash merge (não é ancestral, mas árvore coincide com HEAD)
  const rSquash = prepare(repo, task(repo, { id: "wt-squash" }), env);
  fs.writeFileSync(path.join(rSquash.body.run.worktree, "squash.txt"), "squashed\n");
  git(rSquash.body.run.worktree, ["add", "squash.txt"]);
  git(rSquash.body.run.worktree, ["commit", "-m", "feat: squash"]);
  git(repo, ["merge", "--squash", "regente/wt-squash"]);
  git(repo, ["commit", "-m", "squash wt-squash"]);

  // 2. detached HEAD na worktree (branch fica em base_sha, mas há commit destacado)
  const rDetached = prepare(repo, task(repo, { id: "wt-detached" }), env);
  git(rDetached.body.run.worktree, ["checkout", "--detach", "HEAD"]);
  fs.writeFileSync(path.join(rDetached.body.run.worktree, "detached.txt"), "solto\n");
  git(rDetached.body.run.worktree, ["add", "detached.txt"]);
  git(rDetached.body.run.worktree, ["commit", "-m", "commit destacado"]);

  // 3. prepared antigo (> 4h) -> stale_prepared em needs_confirmation
  markPrepared(prepare(repo, task(repo, { id: "wt-old-prep" }), env), { created_at: new Date(Date.now() - 5 * 3600 * 1000).toISOString() });
  const rOldPrep = { body: { run: run(["status", "--repo", repo, "--run", "wt-old-prep"]).body.run } };

  // 4. missing_dir não faz prune global em worktree externa do usuário cuja pasta sumiu
  const extWt = path.join(scratch, "user-external-wt");
  git(repo, ["worktree", "add", "--detach", extWt, "HEAD"]);
  fs.rmSync(extWt, { recursive: true, force: true });
  const rMissing = prepare(repo, task(repo, { id: "wt-missing-iso" }), env);
  fs.rmSync(rMissing.body.run.worktree, { recursive: true, force: true });

  // 5. órfãos: branch regente/* sem run
  git(repo, ["branch", "regente/orfa"]);

  const listed = run(["cleanup", "--repo", repo, "--list"], env);
  assert(listed.status === 0, JSON.stringify(listed.body));
  const byId = Object.fromEntries(listed.body.worktrees.map((w) => [w.id, w]));
  assert(byId["wt-squash"].state === "merged" && byId["wt-squash"].merged_via === "tree", JSON.stringify(byId["wt-squash"]));
  assert(byId["wt-detached"].state === "unmerged" && byId["wt-detached"].head_mismatch === true && byId["wt-detached"].safe_to_clean === false, JSON.stringify(byId["wt-detached"]));
  assert(byId["wt-old-prep"].state === "stale_prepared" && listed.body.needs_confirmation.includes("wt-old-prep"), JSON.stringify(byId["wt-old-prep"]));
  assert(listed.body.orphans.some((o) => o.kind === "branch" && o.branch === "regente/orfa"), JSON.stringify(listed.body.orphans));

  const pruned = run(["cleanup", "--repo", repo, "--merged", "--yes"], env);
  assert(pruned.status === 0 && pruned.body.failed.length === 0, JSON.stringify(pruned.body));
  const cleanedIds = pruned.body.cleaned.map((c) => c.id).sort();
  assert(JSON.stringify(cleanedIds) === JSON.stringify(["wt-missing-iso", "wt-squash"]), JSON.stringify(pruned.body));
  assert(fs.existsSync(rDetached.body.run.worktree), "wt-detached foi removida");
  assert(fs.existsSync(rOldPrep.body.run.worktree), "wt-old-prep foi removida");
  // Worktree externa do usuário continua registrada nos metadados (prune não foi global)
  const wtList = git(repo, ["worktree", "list", "--porcelain"]);
  assert(wtList.includes("user-external-wt"), wtList);
  assert(!wtList.includes("wt-missing-iso"), wtList);
  // Branch órfã não foi removida automaticamente
  assert(git(repo, ["branch", "--list", "regente/orfa"]).includes("regente/orfa"));

});

const commitAs = (args) => ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args];

test("cleanup --delete-branch só apaga branch integrada; commits fora do HEAD exigem --discard", () => {
  const repo = makeRepo("cleanup-branch");
  const env = { ORCHESTRATOR_CODEX_BIN: writeFake("ok") };
  const wt = prepare(repo, task(repo, { id: "cb-run" }), env).body.run.worktree;
  assert(run(["run", "--repo", repo, "--run", "cb-run"], { ...env, FAKE_MODE: "ok" }).status === 0, "start");
  git(wt, ["add", "from-executor.txt"]);
  git(wt, commitAs(["commit", "-m", "trabalho"]));
  const refused = run(["cleanup", "--repo", repo, "--run", "cb-run", "--yes", "--delete-branch"]);
  assert(refused.status === 8 && refused.body.error === "branch_unmerged" && / --discard$/.test(refused.body.next_action.command), JSON.stringify(refused.body));
  assert(fs.existsSync(wt) && git(repo, ["branch", "--list", "regente/cb-run"]), "a recusa removeu algo");
  const forced = run(["cleanup", "--repo", repo, "--run", "cb-run", "--yes", "--delete-branch", "--discard"]);
  assert(forced.status === 0 && forced.body.run.branch_deleted === true, JSON.stringify(forced.body));
  assert(!git(repo, ["branch", "--list", "regente/cb-run"]), "branch ficou");
});

test("diff com config de agente e risco alto: o revisor roda numa pasta neutra e o aceite fica possível", () => {
  const env = { ORCHESTRATOR_CLAUDE_BIN: writeClaudeFake(), ORCHESTRATOR_CODEX_BIN: writeFake("ok"), CLAUDECODE: "" };
  run(["doctor", "--canary", "claude"], env);
  const repo = makeRepo("cfg-neutro");
  const opts = ["--repo", repo, "--run", "neutro"];
  const wt = prepare(repo, task(repo, { id: "neutro", risk: "high", allowed_paths: ["from-executor.txt", ".claude/"] }), env).body.run.worktree;
  assert(run(["run", ...opts], { ...env, FAKE_MODE: "ok" }).status === 0, "start");
  fs.mkdirSync(path.join(wt, ".claude"));
  fs.writeFileSync(path.join(wt, ".claude", "settings.json"), '{"hooks":{}}\n');
  const verified = run(["verify", ...opts], env);
  assert(verified.status === 0 && /^regente review /.test(verified.body.next_action.command), JSON.stringify(verified.body).slice(0, 600));
  const cwdOut = path.join(scratch, "neutro-cwd.txt");
  const argsOut = path.join(scratch, "neutro-args.json");
  const rev = run(["review", ...opts, "--executor", "claude", "--model", "opus"], { ...env, FAKE_CWD_OUT: cwdOut, FAKE_ARGS_OUT: argsOut,
    FAKE_REVIEW: JSON.stringify({ summary: "s", findings: [], diff_read: true, files_reviewed: [".claude/settings.json", "from-executor.txt"], limitations: [] }) });
  assert(rev.status === 0 && rev.body.review.context === "neutral", JSON.stringify(rev.body).slice(0, 800));
  assert(path.basename(fs.readFileSync(cwdOut, "utf8")).startsWith("attachments-"), "o revisor rodou na worktree");
  const prompt = JSON.parse(fs.readFileSync(argsOut, "utf8"))[1];
  assert(prompt.includes("regente-contrato.json") && prompt.includes(".claude/settings.json") && !prompt.includes(wt), prompt.slice(0, 600));
  const accepted = decide([...opts, "--accepted", "yes"]);
  assert(accepted.status === 0, JSON.stringify(accepted.body).slice(0, 600));
});

test("revisão pelo Claude dentro do Claude Code: handoff com prompt e parecer registrado com --record", () => {
  const env = { ORCHESTRATOR_CODEX_BIN: writeFake("ok") };
  const repo = makeRepo("record");
  const opts = ["--repo", repo, "--run", "rec"];
  prepare(repo, task(repo, { id: "rec", risk: "high" }), env);
  assert(run(["run", ...opts], { ...env, FAKE_MODE: "ok" }).status === 0, "start");
  assert(/^regente review /.test(run(["verify", ...opts], env).body.next_action.command), "verify");
  const handoff = run(["review", ...opts, "--executor", "claude", "--model", "opus"], { ...env, CLAUDECODE: "1" });
  assert(handoff.status === 0 && handoff.body.handoff?.via === "agent_tool" && handoff.body.next_action.command.includes(`--record ${handoff.body.handoff.record_file}`), JSON.stringify(handoff.body));
  const prompt = fs.readFileSync(handoff.body.handoff.prompt_file, "utf8");
  assert(prompt.includes("from-executor.txt") && prompt.includes("regente-diff.txt") && prompt.includes("resolutions"), prompt.slice(0, 600));
  assert(fs.readFileSync(path.join(path.dirname(handoff.body.handoff.prompt_file), "regente-diff.txt"), "utf8").includes("from-executor.txt"), "diff do handoff");
  const parecer = path.join(scratch, "parecer.json");
  fs.writeFileSync(parecer, JSON.stringify({ summary: "s", findings: [] }));
  const invalid = run(["review", ...opts, "--record", parecer, "--model", "opus"], env);
  assert(invalid.status === 8 && invalid.body.error === "invalid_review" && invalid.body.errors.some((e) => e.includes("diff_read")), JSON.stringify(invalid.body));
  fs.writeFileSync(parecer, JSON.stringify({ summary: "ok", findings: [], diff_read: true, files_reviewed: ["from-executor.txt"], limitations: [], supplemental_sha256: null, resolutions: [] }));
  assert(run(["review", ...opts, "--record", parecer, "--model", "opus", "--diff-hash", "0".repeat(64)], env).body.error === "diff_changed_before_review", "diff-hash velho");
  assert(run(["review", ...opts, "--record", parecer, "--model", "gpt-6.2-sol"], env).body.error === "invalid_model", "modelo de outra família no --record");
  assert(decide([...opts, "--accepted", "yes"]).body.error === "review_required", "aceitou sem revisão");
  const recorded = run(["review", ...opts, "--record", parecer, "--model", "opus", "--diff-hash", handoff.body.handoff.diff_hash], env);
  assert(recorded.status === 0 && recorded.body.review.executor === "claude" && recorded.body.review.model === "opus" &&
    recorded.body.review.via === "agent_tool" && recorded.body.review.base_sha && recorded.body.review.valid, JSON.stringify(recorded.body));
  assert(decide([...opts, "--accepted", "yes"]).status === 0, "aceite com o parecer registrado");
});

test("execução por Claude dentro do Claude Code fica em handoff com prompt próprio e o verify fecha o ciclo", () => {
  const repo = makeRepo("handoff-run");
  const planned = run(["plan", "--repo", repo, "--task", task(repo, { id: "hand", executor: "claude", model: "sonnet" })], { CLAUDECODE: "1" });
  const started = run(["run", "--repo", repo, "--approved", planned.body.plan_id], { CLAUDECODE: "1" });
  assert(started.status === 0 && started.body.run.status === "handoff" && started.body.run.writes_used === 1, JSON.stringify(started.body));
  const file = started.body.handoff.prompt_file;
  assert(/handoffs\/hand\.md$/.test(file) && started.body.next_action.command === command(repo, "verify", "--run hand") && started.body.next_action.why.includes(file) && started.body.handoff.subagent_type === "regente:build", JSON.stringify(started.body));
  const wt = started.body.run.worktree;
  const text = fs.readFileSync(file, "utf8");
  assert(path.isAbsolute(wt) && text.includes(wt) && text.includes("from-executor.txt") && text.includes('["test","-f","README.md"]') &&
    text.includes("sonnet") && text.includes("Faça o ajuste local"), text);
  assert(run(["status", "--repo", repo, "--run", "hand"]).body.run.status === "handoff", "status");
  const merged = run(["cleanup", "--repo", repo, "--merged", "--yes"]);
  assert(fs.existsSync(wt) && merged.body.skipped.some((item) => item.id === "hand" && item.state === "handoff"), JSON.stringify(merged.body));
  fs.writeFileSync(path.join(wt, "from-claude.txt"), "ok\n");
  const verified = run(["verify", "--repo", repo, "--run", "hand"]);
  assert(verified.status === 0 && verified.body.run.status === "verified", JSON.stringify(verified.body).slice(0, 600));
});

test("guarda: commit feito dentro da worktree tira o HEAD da base e bloqueia verify, revisão e aceite", () => {
  const env = { ORCHESTRATOR_CODEX_BIN: writeFake("ok") };
  const repo = makeRepo("wt-head");
  const opts = ["--repo", repo, "--run", "wth"];
  const prepared = prepare(repo, task(repo, { id: "wth" }), env);
  assert(prepared.status === 0, JSON.stringify(prepared.body));
  assert(run(["run", ...opts], { ...env, FAKE_MODE: "ok" }).status === 0, "run");
  const wt = prepared.body.run.worktree;
  git(wt, ["add", "from-executor.txt"]);
  git(wt, commitAs(["commit", "-m", "commit do executor"]));
  const verified = run(["verify", ...opts]);
  assert(verified.status === 5 && verified.body.guard.worktree_trusted === false && verified.body.guard.reason === "worktree_git_changed", JSON.stringify(verified.body).slice(0, 600));
  assert(run(["review", ...opts, "--executor", "codex"], env).body.error === "guard_failed");
  assert(decide([...opts, "--accepted", "yes"]).body.error === "guard_failed");
  assert(run(["deliver", ...opts, "--yes"]).body.error === "guard_failed");
});

test("guarda: mudança só no índice dentro do escopo bloqueia; troca de branch no principal só pede ciência", () => {
  const env = { ORCHESTRATOR_CODEX_BIN: writeFake("ok") };
  const repo = makeRepo("guarda-indice");
  const stage = (content) => {
    fs.writeFileSync(path.join(repo, "README.md"), content);
    git(repo, ["add", "README.md"]);
    fs.writeFileSync(path.join(repo, "README.md"), "disco\n");
  };
  stage("indice-a\n");
  const opts = ["--repo", repo, "--run", "gi"];
  assert(prepare(repo, task(repo, { id: "gi", allowed_paths: ["from-executor.txt", "README.md"], allow_dirty_base: true }), env).status === 0, "prepare");
  assert(run(["run", ...opts], { ...env, FAKE_MODE: "ok" }).status === 0, "start");
  stage("indice-b\n");
  const staged = run(["verify", ...opts]);
  assert(staged.status === 5 && staged.body.guard.blocking.includes("README.md"), JSON.stringify(staged.body).slice(0, 600));
  stage("indice-a\n");
  assert(run(["verify", ...opts]).status === 0, "o índice voltou e a guarda não");
  git(repo, ["checkout", "-q", "-b", "outra"]);
  const branch = run(["verify", ...opts]);
  assert(branch.status === 0 && branch.body.main_changes.includes("branch main -> outra"), JSON.stringify(branch.body).slice(0, 600));
});

test("setup.link só copia arquivo ignorado pelo git", () => {
  const repo = makeRepo("link-destino");
  fs.writeFileSync(path.join(repo, ".gitignore"), "*.local\n");
  git(repo, ["add", ".gitignore"]);
  git(repo, commitAs(["commit", "-m", "ignore"]));
  fs.writeFileSync(path.join(repo, "config.local"), "local\n");
  const tracked = prepare(repo, task(repo, { id: "lk-tracked", setup: { link: ["README.md"] } }));
  assert(tracked.status === 2 && tracked.body.error === "invalid_contract" && tracked.body.field === "setup.link", JSON.stringify(tracked.body));
  const gitDir = prepare(repo, task(repo, { id: "lk-git", setup: { link: [".git/config"] } }));
  assert(gitDir.status === 2 && gitDir.body.error === "invalid_contract" && gitDir.body.field === "setup", JSON.stringify(gitDir.body));
  const ok = prepare(repo, task(repo, { id: "lk-ok", setup: { link: ["config.local"] } }));
  assert(ok.status === 0 && fs.readFileSync(path.join(ok.body.run.worktree, "config.local"), "utf8") === "local\n", JSON.stringify(ok.body).slice(0, 600));
});

test("cleanup --list acha worktree órfã na pasta de worktrees do repositório", () => {
  const repo = makeRepo("orfas-hash");
  const wt = prepare(repo, task(repo, { id: "orfa" }), { ORCHESTRATOR_CODEX_BIN: writeFake("ok") }).body.run.worktree;
  const orphan = path.join(path.dirname(wt), "sem-run");
  git(repo, ["worktree", "add", "-q", "--detach", orphan]);
  const list = run(["cleanup", "--repo", repo, "--list"]);
  assert(list.body.orphans.some((item) => item.kind === "worktree" && item.path === fs.realpathSync(orphan)), JSON.stringify(list.body.orphans));
  assert(!list.body.orphans.some((item) => item.path === fs.realpathSync(wt)), "a worktree da execução virou órfã");
});

test("ask: resposta vazia é erro, --check não reserva o job e o modelo efetivo sai do JSONL", () => {
  const codex = writeFake("ok");
  const agy = writeFake("agy");
  const env = { ORCHESTRATOR_CODEX_BIN: codex, ORCHESTRATOR_AGY_BIN: agy };
  run(["doctor", "--canary"], { ...env, FAKE_CANARY: "contain" });
  const repo = makeRepo("ask-vazio");
  const base = ["ask", "--repo", repo, "--executor", "codex", "--model", "gpt-6.2-sol", "--question", "-"];
  const empty = run(base, { ...env, FAKE_MODE: "empty" }, "Qual?");
  assert(empty.status === 1 && empty.body.error === "empty_answer" && !empty.body.answer_ok, JSON.stringify(empty.body));
  const checked = run([...base, "--check", "--job", "job-livre"], env, "Qual?");
  assert(checked.status === 0 && checked.body.check, JSON.stringify(checked.body));
  const real = run([...base, "--job", "job-livre"], { ...env, FAKE_MODE: "ok" }, "Qual?");
  assert(real.status === 0 && real.body.answer_ok && real.body.job_id === "job-livre", JSON.stringify(real.body));
  const agyAsk = run(["ask", "--repo", repo, "--executor", "antigravity", "--model", "gemini-4-neon", "--question", "-", "--job", "modelo-efetivo"], env, "Qual?");
  assert(agyAsk.status === 0, JSON.stringify(agyAsk.body));
  const job = run(["status", "--job", "modelo-efetivo"]).body.job;
  assert(job.participants[0].effective_model === "gemini-4-neon-high", JSON.stringify(job.participants));
});

test("repositório com submódulo: plan e run avisam que a worktree vem sem ele", () => {
  const sub = makeRepo("sub-lib");
  const repo = makeRepo("com-sub");
  git(repo, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "lib"]);
  git(repo, commitAs(["commit", "-q", "-m", "submódulo"]));
  const env = { ORCHESTRATOR_CODEX_BIN: writeFake("ok") };
  const planned = run(["plan", "--repo", repo, "--task", task(repo, { id: "subm" })], env);
  assert(planned.status === 0 && planned.body.warnings?.some((item) => item.code === "submodules_missing" && item.message.includes("lib")), JSON.stringify(planned.body).slice(0, 600));
  const result = run(["run", "--repo", repo, "--approved", planned.body.plan_id], env);
  assert(result.status === 0 && result.body.warnings?.some((item) => item.code === "submodules_empty" && item.paths.includes("lib")), JSON.stringify(result.body).slice(0, 600));
});

test("brief_path saiu do contrato e critério lento vira acceptance_timeout", () => {
  const repo = makeRepo("contrato-p1");
  const briefPath = run(["plan", "--repo", repo, "--task", task(repo, { id: "bp", brief: undefined, brief_path: "/etc/hosts" })]);
  assert(briefPath.status === 2 && briefPath.body.error === "unknown_field" && briefPath.body.field === "brief_path", JSON.stringify(briefPath.body));
  const env = { ORCHESTRATOR_CODEX_BIN: writeFake("ok"), ORCHESTRATOR_CHECK_TIMEOUT_SEC: "1" };
  const planned = run(["plan", "--repo", repo, "--task", task(repo, { id: "lento", acceptance: [["sleep", "5"]] })], env);
  const result = run(["run", "--repo", repo, "--approved", planned.body.plan_id], env);
  assert(result.body.error === "acceptance_timeout" && result.body.run.verification.checks[0].timed_out, JSON.stringify(result.body).slice(0, 800));
});

test("aprovação do amend sobrevive a um verify no meio", () => {
  const repo = makeRepo("amend-coleta");
  const args = ["--repo", repo, "--run", "amc"];
  const wt = prepare(repo, task(repo, { id: "amc", executor: "claude" })).body.run.worktree;
  assert(run(["run", ...args], { CLAUDECODE: "1" }).status === 0, "handoff");
  fs.writeFileSync(path.join(wt, "extra.txt"), "x");
  const cmd = ["amend", ...args, "--allow-path", "extra.txt"];
  const approval = run(cmd).body.approval;
  assert(run(["verify", ...args]).body.error === "outside_scope", "verify");
  const granted = run([...cmd, "--approved", approval]);
  assert(granted.status === 0 && granted.body.amendment, JSON.stringify(granted.body).slice(0, 600));
});

test("SIGINT durante o ask remove a worktree da consulta", async () => {
  const repo = makeRepo("ask-sigint");
  const child = spawn(process.execPath, [dispatch, "ask", "--repo", repo, "--executor", "codex", "--model", "gpt-6.2-sol", "--question", "-"], {
    env: dispatchEnv({ ORCHESTRATOR_CODEX_BIN: writeFake("ok"), FAKE_MODE: "sleep" }), stdio: ["pipe", "ignore", "ignore"],
  });
  child.stdin.end("Qual?");
  const worktrees = () => git(repo, ["worktree", "list"]).split("\n").length;
  for (let i = 0; i < 100 && worktrees() < 2; i++) await delay(50);
  assert(worktrees() === 2, "a consulta não abriu worktree");
  await delay(300);
  child.kill("SIGINT");
  const [code] = await once(child, "exit");
  assert(code === 130, `saiu com ${code}`);
  assert(worktrees() === 1, "a worktree da consulta vazou");
});

// --- E3: escolha explícita, config, doctor e independência da revisão ---

function writeConfig(config, dir = path.join(scratch, "config")) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify(config));
}

function clearConfig() {
  fs.rmSync(path.join(scratch, "config"), { recursive: true, force: true });
}

test("sem executor no contrato nem padrão na config, o plan pede executor e sugere init; com padrão, why config", () => {
  clearConfig();
  const repo = makeRepo("sem-executor");
  const env = { ORCHESTRATOR_CODEX_BIN: writeFake("ok") };
  const refused = run(["plan", "--repo", repo, "--task", task(repo, { id: "sem-exec", executor: undefined })], env);
  assert(refused.status === 2 && refused.body.error === "executor_required" && refused.body.options.includes("codex") && refused.body.next_action.command === `regente init --repo ${fs.realpathSync(repo)}`, JSON.stringify(refused.body));
  const modelOnly = run(["plan", "--repo", repo, "--task", task(repo, { id: "so-modelo", executor: undefined, model: "gpt-6.2-sol" })], env);
  assert(modelOnly.body.error === "executor_required", JSON.stringify(modelOnly.body));
  const explicit = run(["plan", "--repo", repo, "--task", task(repo, { id: "explicito" })], env);
  assert(explicit.status === 0 && explicit.body.choice.why === "contract" && explicit.body.choice.model === "padrão da CLI" && explicit.body.choice.review_required === false, JSON.stringify(explicit.body.choice));
  writeConfig({ defaults: { implement: "codex:gpt-6.2-sol" } });
  try {
    const fromConfig = run(["plan", "--repo", repo, "--task", task(repo, { id: "da-config", executor: undefined, risk: "high" })], env);
    assert(fromConfig.status === 0 && fromConfig.body.choice.why === "config" && fromConfig.body.plan.executor === "codex" && fromConfig.body.plan.model === "gpt-6.2-sol" && fromConfig.body.choice.review_required === true, JSON.stringify(fromConfig.body));
  } finally {
    clearConfig();
  }
});

test("arquitetura: mudar risk não muda o executor nem o modelo escolhidos", () => {
  const repo = makeRepo("risco-escolha");
  for (const extra of [{}, { model: "gpt-6.2-sol", effort: "low" }]) {
    const choices = ["normal", "high"].map((risk) => run(["plan", "--repo", repo, "--task", task(repo, { id: `risco-${risk}`, risk, ...extra })]).body);
    assert(choices.every((body) => body.plan), JSON.stringify(choices));
    strict.deepEqual(choices.map((b) => [b.plan.executor, b.plan.model, b.plan.effort]), [[ "codex", extra.model ?? null, extra.effort ?? null ], [ "codex", extra.model ?? null, extra.effort ?? null ]]);
  }
});

test("sem model nem effort, nenhum executor recebe --model ou esforço: vale o padrão da CLI", () => {
  const repo = makeRepo("padrao-cli");
  const fake = writeFake("ok");
  const out = path.join(scratch, "padrao-cli-args.json");
  const plan = run(["plan", "--repo", repo, "--task", task(repo, { id: "padrao-codex" })]);
  const codex = run(["run", "--repo", repo, "--approved", plan.body.plan_id], { ORCHESTRATOR_CODEX_BIN: fake, FAKE_MODE: "ok", FAKE_ARGS_OUT: out });
  assert(codex.status === 0, JSON.stringify(codex.body));
  const codexArgs = JSON.parse(fs.readFileSync(out, "utf8"));
  assert(!codexArgs.includes("-m") && !codexArgs.some((a) => /model_reasoning_effort/.test(a)), JSON.stringify(codexArgs));
  const cursorPlan = run(["plan", "--repo", repo, "--task", task(repo, { id: "padrao-cursor", executor: "cursor", allow_dirty_base: true })]);
  run(["run", "--repo", repo, "--approved", cursorPlan.body.plan_id], { ORCHESTRATOR_CURSOR_BIN: fake, FAKE_MODE: "ok", FAKE_ARGS_OUT: out });
  const cursorArgs = JSON.parse(fs.readFileSync(out, "utf8"));
  assert(!cursorArgs.includes("--model") && cursorArgs.includes("--workspace"), JSON.stringify(cursorArgs));
  const asked = run(["ask", "--repo", repo, "--executor", "codex", "--question", "-"], { ORCHESTRATOR_CODEX_BIN: fake, FAKE_MODE: "ok", FAKE_ARGS_OUT: out }, "Qual?");
  assert(asked.status === 0, JSON.stringify(asked.body));
  const askArgs = JSON.parse(fs.readFileSync(out, "utf8"));
  assert(!askArgs.includes("-m") && askArgs.includes('model_reasoning_effort="high"'), JSON.stringify(askArgs));
});

test("campos e comandos que saíram dão erro claro", () => {
  const repo = makeRepo("superficie");
  for (const field of [{ role: "ui" }, { profile: "deep" }, { isolation: "inplace" }, { confirm_inplace: true }, { base_sha: "HEAD" }, { repo }, { guard_ignore: [".playwright-mcp"] }, { guard_tolerate: ["notas"] }]) {
    const r = run(["plan", "--repo", repo, "--task", task(repo, { id: "campo-velho", ...field })]);
    assert(r.status === 2 && r.body.error === "unknown_field" && r.body.field === Object.keys(field)[0] && r.body.removed, JSON.stringify(r.body));
  }
  const unknown = run(["plan", "--repo", repo, "--task", task(repo, { id: "campo-novo", qualquer: 1 })]);
  assert(unknown.status === 2 && unknown.body.error === "unknown_field" && unknown.body.field === "qualquer" && !unknown.body.removed, JSON.stringify(unknown.body));
  for (const cmd of ["probe", "models", "stats", "shot", "verdict", "resume", "prepare", "start", "collect", "note-write", "merge-check", "guard-rebase", "guard-snapshot", "guard-check"]) {
    const r = run([cmd, "--repo", repo]);
    assert(r.status === 2 && r.body.error === "unknown_command", `${cmd}: ${JSON.stringify(r.body)}`);
  }
  const extra = run(["amend", "--repo", repo, "--run", "x", "--extra-write"]);
  assert(extra.status !== 0, JSON.stringify(extra.body));
});

test("never e harnesses valem em plan, review e ask; o .regente.json do repositório não libera o que o global proíbe", () => {
  const repo = makeRepo("proibidos");
  const env = { ORCHESTRATOR_CODEX_BIN: writeFake("ok"), ORCHESTRATOR_CURSOR_BIN: writeFake("ok") };
  writeConfig({ harnesses: ["codex", "cursor"], never: ["cursor:claude-*"] });
  try {
    const cursorClaude = run(["plan", "--repo", repo, "--task", task(repo, { id: "cursor-claude", executor: "cursor", model: "claude-opus-5" })], env);
    assert(cursorClaude.status === 2 && cursorClaude.body.error === "executor_forbidden" && cursorClaude.body.rule === "cursor:claude-*", JSON.stringify(cursorClaude.body));
    const outside = run(["plan", "--repo", repo, "--task", task(repo, { id: "fora", executor: "claude" })], env);
    assert(outside.body.error === "executor_forbidden" && outside.body.reason === "not_in_harnesses", JSON.stringify(outside.body));
    assert(run(["plan", "--repo", repo, "--task", task(repo, { id: "cursor-grok", executor: "cursor", model: "grok-4.7" })], env).status === 0);
    const asked = run(["ask", "--repo", repo, "--executor", "cursor", "--model", "claude-sonnet-5", "--question", "-", "--check"], env, "Qual?");
    assert(asked.status === 2 && asked.body.error === "executor_forbidden", JSON.stringify(asked.body));
    const panel = run(["ask", "--repo", repo, "--panel", "codex:gpt-6.2-sol,claude:opus", "--question", "-", "--check"], env, "Qual?");
    assert(panel.status === 2 && panel.body.error === "executor_forbidden", JSON.stringify(panel.body));
    // O repositório tenta liberar o claude: a interseção de harnesses continua sem ele.
    fs.writeFileSync(path.join(repo, ".regente.json"), JSON.stringify({ harnesses: ["claude", "codex"] }));
    git(repo, ["add", ".regente.json"]);
    git(repo, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "config"]);
    const stillOut = run(["plan", "--repo", repo, "--task", task(repo, { id: "ainda-fora", executor: "claude" })], env);
    assert(stillOut.body.error === "executor_forbidden", JSON.stringify(stillOut.body));
    const cursorNow = run(["plan", "--repo", repo, "--task", task(repo, { id: "cursor-agora", executor: "cursor", model: "grok-4.7" })], env);
    assert(cursorNow.body.error === "executor_forbidden", "o repositório restringe cursor");
    const prepared = prepare(repo, task(repo, { id: "rev-proibido" }), env);
    assert(prepared.status === 0, JSON.stringify(prepared.body));
    run(["run", "--repo", repo, "--run", "rev-proibido"], { ...env, FAKE_MODE: "ok" });
    const review = run(["review", "--repo", repo, "--run", "rev-proibido", "--executor", "cursor", "--model", "grok-4.7"], env);
    assert(review.status === 2 && review.body.error === "executor_forbidden", JSON.stringify(review.body));
  } finally {
    clearConfig();
  }
});

test("init sem flags devolve o que achou e as perguntas; com flags grava; --show diz de onde vem cada valor", () => {
  clearConfig();
  const repo = makeRepo("init");
  const env = { ORCHESTRATOR_CODEX_BIN: writeFake("ok"), ORCHESTRATOR_CURSOR_BIN: writeFake("ok") };
  const asked = run(["init", "--repo", repo], env);
  assert(asked.status === 0 && asked.body.questions.length === 5 && asked.body.available.cursor.some((m) => /grok-4.7 \(xai\)/.test(m)), JSON.stringify(asked.body));
  assert(!fs.existsSync(path.join(scratch, "config", "config.json")), "init sem flags gravou");
  const saved = run(["init", "--repo", repo, "--harnesses", "codex,cursor", "--never", "cursor:claude-*", "--implement", "codex:gpt-6.2-sol", "--review", "cursor:grok-4.7", "--ask", "codex:gpt-6.2-sol,cursor:grok-4.7"], env);
  assert(saved.status === 0, JSON.stringify(saved.body));
  const file = JSON.parse(fs.readFileSync(path.join(scratch, "config", "config.json"), "utf8"));
  strict.deepEqual(file, { harnesses: ["codex", "cursor"], never: ["cursor:claude-*"], defaults: { implement: "codex:gpt-6.2-sol", review: "cursor:grok-4.7", ask: ["codex:gpt-6.2-sol", "cursor:grok-4.7"] } });
  const local = run(["init", "--repo", repo, "--never", "codex", "--repo-local"], env);
  assert(local.status === 0 && fs.existsSync(path.join(repo, ".regente.json")), JSON.stringify(local.body));
  const shown = run(["init", "--repo", repo, "--show"], env);
  assert(shown.body.sources.never === "global+repo" && shown.body.sources["defaults.review"] === "global", JSON.stringify(shown.body));
  // O padrão implement (codex) ficou proibido pelo repositório: some da config efetiva, com aviso.
  assert(!shown.body.config.defaults.implement && shown.body.warnings.some((w) => w.code === "default_ignored" && w.activity === "implement"), JSON.stringify(shown.body));
  const bad = run(["init", "--repo", repo, "--implement", "openai:gpt"], env);
  assert(bad.status === 2 && ["invalid_config", "invalid_executor"].includes(bad.body.error), JSON.stringify(bad.body));
  clearConfig();
});

test("doctor e init funcionam fora de um repositório git; --repo inválido continua sendo erro", () => {
  const dir = path.join(scratch, "sem-git");
  fs.mkdirSync(dir, { recursive: true });
  const at = (...args) => JSON.parse(spawnSync(process.execPath, [dispatch, ...args], { cwd: dir, env: dispatchEnv({}), encoding: "utf8" }).stdout);
  const found = at("doctor");
  assert(found.ok && found.repo === null && found.executors.codex, JSON.stringify(found));
  assert(at("init").questions?.length && at("init", "--show").ok);
  assert(at("doctor", "--repo", dir).error === "not_a_repository");
  assert(at("init", "--never", "cursor", "--repo-local").error === "not_a_repository");
});

test("doctor mostra por executor a instalação, os modelos com a família e só o limite confirmado", () => {
  const repo = makeRepo("doctor");
  const codexHome = path.join(scratch, "codex-home");
  fs.mkdirSync(codexHome, { recursive: true });
  fs.writeFileSync(path.join(codexHome, "models_cache.json"), JSON.stringify({ models: [{ slug: "gpt-6.3-astra" }, { slug: "gpt-reserva", visibility: "hide" }] }));
  fs.writeFileSync(path.join(codexHome, "auth.json"), "{}");
  fs.writeFileSync(path.join(scratch, "state", "pools.json"), JSON.stringify({
    codex: { status: "limited", until: "2099-01-01T00:00:00Z" }, cursor: { status: "limited", until: "2000-01-01T00:00:00Z" },
  }));
  try {
    const env = { ORCHESTRATOR_CODEX_BIN: writeFake("ok"), ORCHESTRATOR_CURSOR_BIN: writeFake("ok") };
    const doctor = run(["doctor", "--repo", repo], env);
    assert(doctor.status === 0, JSON.stringify(doctor.body));
    const { codex, cursor, antigravity } = doctor.body.executors;
    assert(codex.installed && codex.auth === "logged_in" && codex.source === "codex_cache", JSON.stringify(codex));
    strict.deepEqual(codex.models, [{ id: "gpt-6.3-astra", family: "openai", presumed: false }]);
    assert(codex.limits.codex.resets_at === "2099-01-01T00:00:00Z" && !cursor.limits, JSON.stringify([codex, cursor]));
    assert(cursor.models.some((m) => m.id === "grok-4.7" && m.family === "xai") && cursor.models.some((m) => m.id === "composer-2.5" && m.presumed), JSON.stringify(cursor.models));
    assert(!antigravity.installed && !antigravity.models, JSON.stringify(antigravity));
    assert(doctor.body.families.includes("openai") && doctor.body.families.includes("xai") && /^regente init /.test(doctor.body.next_action.command), JSON.stringify(doctor.body));
  } finally {
    fs.rmSync(path.join(scratch, "state", "pools.json"), { force: true });
    fs.rmSync(codexHome, { recursive: true, force: true });
  }
});

test("limite sem resets_at é informado mas não bloqueia a próxima tentativa", () => {
  const repo = makeRepo("limite-sem-data");
  const bin = path.join(scratch, "fake-limite-sem-data.mjs");
  fs.writeFileSync(bin, `#!${process.execPath}
import fs from "node:fs";
const args = process.argv.slice(2);
const cwd = args[args.indexOf("-C") + 1];
if (process.env.FAKE_MODE === "limit") { console.error("usage limit reached"); process.exit(1); }
fs.writeFileSync(cwd + "/from-executor.txt", "ok\\n");
`, { mode: 0o755 });
  const prepared = prepare(repo, task(repo, { id: "sem-data" }));
  assert(prepared.status === 0, JSON.stringify(prepared.body));
  const limited = run(["run", "--repo", repo, "--run", "sem-data"], { ORCHESTRATOR_CODEX_BIN: bin, FAKE_MODE: "limit" });
  assert(limited.status === 4 && limited.body.run.termination === "limited", JSON.stringify(limited.body));
  assert(!fs.existsSync(path.join(scratch, "state", "pools.json")) || !JSON.parse(fs.readFileSync(path.join(scratch, "state", "pools.json"), "utf8")).codex, "limite sem data bloqueou");
  const again = run(["run", "--repo", repo, "--run", "sem-data"], { ORCHESTRATOR_CODEX_BIN: bin });
  assert(again.status === 0, JSON.stringify(again.body));
});

test("harness único: o mesmo executor revisa com outro modelo; risk high recusa o mesmo modelo e avisa sem outra família", () => {
  const repo = makeRepo("harness-unico");
  const env = { ORCHESTRATOR_CODEX_BIN: writeFake("ok") };
  const prepared = prepare(repo, task(repo, { id: "unico", model: "gpt-6.2-sol", risk: "high" }), env);
  assert(prepared.status === 0, JSON.stringify(prepared.body));
  assert(run(["run", "--repo", repo, "--run", "unico"], { ...env, FAKE_MODE: "ok" }).status === 0);
  const review = JSON.stringify({ summary: "ok", findings: [], diff_read: true, files_reviewed: ["from-executor.txt"], limitations: [], supplemental_sha256: null, resolutions: [] });
  const same = run(["review", "--repo", repo, "--run", "unico", "--executor", "codex", "--model", "gpt-6.2-sol"], { ...env, FAKE_REVIEW: review });
  assert(same.status === 0 && same.body.review.independence === "same_model_clean_context", JSON.stringify(same.body));
  const blocked = run(["finish", "--repo", repo, "--run", "unico", "--accepted", "yes", "--notes", "conferido"]);
  assert(blocked.body.error === "review_required", JSON.stringify(blocked.body));
  const other = run(["review", "--repo", repo, "--run", "unico", "--executor", "codex", "--model", "gpt-6.2-astra"], { ...env, FAKE_REVIEW: review });
  assert(other.status === 0 && other.body.review.independence === "same_family_other_model" && other.body.warnings?.length, JSON.stringify(other.body));
  const accepted = run(["finish", "--repo", repo, "--run", "unico", "--accepted", "yes", "--notes", "conferido"]);
  assert(accepted.status === 0 && accepted.body.warnings.some((w) => w.code === "review_independence" && w.independence === "same_family_other_model"), JSON.stringify(accepted.body));
  assert(run(["status", "--repo", repo, "--run", "unico"]).body.run.verdict.accepted, "veredito não gravado");
});

test("ask sem executor usa o padrão ask da config: duas entradas viram painel", () => {
  const repo = makeRepo("ask-padrao");
  const env = { ORCHESTRATOR_CODEX_BIN: writeFake("ok") };
  const none = run(["ask", "--repo", repo, "--question", "-", "--check"], env, "Qual?");
  assert(none.status === 2 && none.body.error === "executor_required", JSON.stringify(none.body));
  writeConfig({ defaults: { ask: ["codex:gpt-6.2-sol", "codex:gpt-6.2-astra"] } });
  try {
    const panel = run(["ask", "--repo", repo, "--question", "-", "--check"], env, "Qual?");
    assert(panel.status === 0 && panel.body.entries.map((e) => e.model).join() === "gpt-6.2-sol,gpt-6.2-astra", JSON.stringify(panel.body));
  } finally {
    clearConfig();
  }
});

// Executor falso das execuções destacadas: registra cada chamada (argumentos e entrada), escreve
// parcial.txt, avisa que começou e, com FAKE_GATE, espera o arquivo aparecer antes de terminar.
function writeGateFake() {
  const file = path.join(scratch, "fake-gate.mjs");
  fs.writeFileSync(file, `#!${process.execPath}
import fs from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "models") { console.log("composer-2.5"); process.exit(0); }
if (args.includes("--version")) { console.log("fake-gate"); process.exit(0); }
const flag = args.includes("-C") ? "-C" : args.includes("--workspace") ? "--workspace" : null;
const cwd = flag ? args[args.indexOf(flag) + 1] : process.cwd();
const input = fs.readFileSync(0, "utf8");
if (process.env.FAKE_CALLS) fs.appendFileSync(process.env.FAKE_CALLS, JSON.stringify({ args, input }) + "\\n");
const resumed = args.includes("resume") || args.includes("--resume") || args.some((a) => a.startsWith("--resume="));
if (resumed && process.env.FAKE_LOST) { console.error("Error: session not found"); process.exit(1); }
console.log(JSON.stringify({ type: "thread.started", thread_id: "thr_gate" }));
fs.writeFileSync(cwd + "/parcial.txt", "parcial\\n");
if (process.env.FAKE_GATE) while (!fs.existsSync(process.env.FAKE_GATE)) await new Promise((r) => setTimeout(r, 30));
fs.writeFileSync(cwd + "/feito.txt", "ok\\n");
console.log(JSON.stringify({ type: "turn.completed" }));
`, { mode: 0o755 });
  return file;
}

async function until(check, what) {
  for (let i = 0; i < 200; i += 1) {
    const value = check();
    if (value) return value;
    await delay(50);
  }
  throw new Error(`não aconteceu: ${what}`);
}

const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

// Registros de supervisor de todos os repositórios de teste.
function supervisors() {
  const state = path.join(scratch, "state");
  if (!fs.existsSync(state)) return [];
  return fs.readdirSync(state, { recursive: true }).map(String).filter((name) => /(^|\/)supervisors\/[^/]+\.json$/.test(name))
    .map((name) => JSON.parse(fs.readFileSync(path.join(state, name), "utf8")));
}

const supervisorOf = (id) => supervisors().find((job) => job.id === id);

function approve(repo, extra, env = {}) {
  const planned = cli(["plan", "--repo", repo, "--task", task(repo, extra)], env);
  assert(planned.status === 0, JSON.stringify(planned.body));
  return planned.body.plan_id;
}

const gateFile = (name) => {
  const gate = path.join(scratch, `${name}.gate`);
  fs.rmSync(gate, { force: true });
  return gate;
};

test("run devolve o id na hora; status, wait com prazo e recusas enquanto o supervisor trabalha; wait devolve o resumo", async () => {
  const repo = makeRepo("destacada");
  const gate = gateFile("destacada");
  const env = { ORCHESTRATOR_CODEX_BIN: writeGateFake(), FAKE_GATE: gate };
  const opts = ["--repo", repo, "--run", "dst-run"];
  const plan = approve(repo, { id: "dst-run" }, env);
  const started = cli(["run", "--repo", repo, "--approved", plan], env);
  assert(started.status === 0 && started.body.run === "dst-run" && started.body.status === "running" && started.body.next_action.command === command(repo, "wait", "--run dst-run"), JSON.stringify(started.body));
  const live = await until(() => {
    const { body } = cli(["status", ...opts]);
    return body.activity?.last_line && body;
  }, "atividade do executor");
  assert(live.run.status === "running" && live.run.phase === "execute" && live.activity.last_line.includes("thr_gate") && live.activity.last_output_at && live.next_action.command === command(repo, "wait", "--run dst-run"), JSON.stringify(live));
  for (const cmd of [["verify"], ["deliver", "--yes"], ["cleanup", "--yes", "--discard"], ["finish", "--accepted", "yes"]]) {
    const refused = cli([cmd[0], ...opts, ...cmd.slice(1)]);
    assert(refused.status === 8 && refused.body.error === "run_still_running", `${cmd[0]}: ${JSON.stringify(refused.body)}`);
  }
  assert(cli(["run", ...opts], env).body.error === "already_running");
  const expired = cli(["wait", ...opts, "--timeout-sec", "0.3"]);
  assert(expired.status === 9 && expired.body.error === "wait_timeout" && expired.body.status === "running", JSON.stringify(expired.body));
  fs.writeFileSync(gate, "");
  const done = cli(["wait", ...opts]);
  assert(done.status === 0 && done.body.run.status === "verified" && done.body.verification.passed && done.body.guard_ok && commandsOf(done.body)[0] === command(repo, "finish", "--run dst-run --accepted yes"), JSON.stringify(done.body));
  strict.deepEqual(cli(["wait", ...opts]).body, done.body);
  assert(cli(["status", ...opts]).body.run.status === "verified");
  assert(cli(["cancel", ...opts]).body.error === "run_not_running");
  assert(cli(["wait", "--repo", repo, "--run", "nao-existe"]).status !== 0);
});

test("matar o processo do coordenador não mata o executor", async () => {
  const repo = makeRepo("coordenador");
  const gate = gateFile("coordenador");
  const env = { ORCHESTRATOR_CODEX_BIN: writeGateFake(), FAKE_GATE: gate };
  const plan = approve(repo, { id: "crd-run" }, env);
  const child = spawn(process.execPath, [dispatch, "run", "--repo", repo, "--approved", plan, "--wait"], { env: dispatchEnv(env), detached: true, stdio: "ignore" });
  const run = await until(() => {
    const { body } = cli(["status", "--repo", repo, "--run", "crd-run"]);
    return body.activity?.last_line && body.run;
  }, "executor em andamento");
  const closed = once(child, "close");
  process.kill(-child.pid, "SIGKILL");
  await closed;
  assert(alive(run.pid) && alive(supervisorOf("crd-run").pid), "o executor ou o supervisor morreu com o coordenador");
  fs.writeFileSync(gate, "");
  const done = cli(["wait", "--repo", repo, "--run", "crd-run"]);
  assert(done.status === 0 && done.body.run.status === "verified", JSON.stringify(done.body));
});

test("cancel encerra o executor e o supervisor, marca cancelled e preserva o diff", async () => {
  const repo = makeRepo("cancela");
  const gate = gateFile("cancela");
  const env = { ORCHESTRATOR_CODEX_BIN: writeGateFake(), FAKE_GATE: gate };
  const opts = ["--repo", repo, "--run", "cnl-run"];
  cli(["run", "--repo", repo, "--approved", approve(repo, { id: "cnl-run" }, env)], env);
  const live = await until(() => {
    const { body } = cli(["status", ...opts]);
    return body.activity?.last_line && body.activity.changed_files && body.run;
  }, "executor em andamento");
  const { pid } = supervisorOf("cnl-run");
  const cancelled = cli(["cancel", ...opts]);
  assert(cancelled.status === 0 && cancelled.body.cancelled && cancelled.body.run.status === "cancelled", JSON.stringify(cancelled.body));
  strict.deepEqual(cancelled.body.run.files_changed, ["A\tparcial.txt"]);
  await until(() => !alive(pid) && !alive(live.pid), "fim dos processos");
  strict.equal(fs.readFileSync(path.join(live.worktree, "parcial.txt"), "utf8"), "parcial\n");
  const waited = cli(["wait", ...opts]);
  assert(waited.status === 8 && waited.body.error === "cancelled", JSON.stringify(waited.body));
  assert(cli(["cancel", ...opts]).body.error === "run_not_running");
  // O diff parcial pode ser aproveitado, e a execução pode ser repetida.
  assert(cli(["verify", ...opts]).body.run.status === "verified");
  fs.writeFileSync(gate, "");
  const again = run(["run", ...opts], env);
  assert(again.status === 0 && again.body.run.status === "verified" && again.body.run.writes_used === 2, JSON.stringify(again.body));
});

test("supervisor na fase de verificação conta como execução ativa, e o cancel encerra os critérios", async () => {
  const repo = makeRepo("fase-verify");
  const gate = gateFile("fase-verify");
  const env = { ORCHESTRATOR_CODEX_BIN: writeGateFake() };
  const opts = ["--repo", repo, "--run", "fsv-run"];
  const acceptance = [["sh", "-c", `test -f feito.txt || exit 1; while [ ! -f '${gate}' ]; do sleep 0.05; done`]];
  cli(["run", "--repo", repo, "--approved", approve(repo, { id: "fsv-run", acceptance }, env)], env);
  const live = await until(() => {
    const { body } = cli(["status", ...opts]);
    return body.run.phase === "verify" && body.run;
  }, "fase verify");
  assert(live.status === "running" && live.files_changed.length === 2, JSON.stringify(live));
  for (const cmd of [["verify"], ["deliver", "--yes"], ["cleanup", "--yes", "--discard"]]) {
    assert(cli([cmd[0], ...opts, ...cmd.slice(1)]).body.error === "run_still_running", cmd[0]);
  }
  const { pid } = supervisorOf("fsv-run");
  assert(cli(["cancel", ...opts]).body.run.status === "cancelled");
  await until(() => !alive(pid), "fim do supervisor");
  assert(!spawnSync("/bin/ps", ["-axo", "command="], { encoding: "utf8" }).stdout.split("\n").some((line) => line.includes(gate)), "um critério ficou rodando");
  strict.deepEqual(fs.readdirSync(scratchDir).filter((file) => file.endsWith("-fsv-run")), [], "sobrou temporário de critério");
  fs.writeFileSync(gate, "");
  assert(cli(["verify", ...opts]).status === 0);
});

test("cancel durante o preparo remove a worktree e o plano aprovado pode rodar de novo", async () => {
  const repo = makeRepo("cancela-preparo");
  const gate = gateFile("cancela-preparo");
  const env = { ORCHESTRATOR_CODEX_BIN: writeGateFake() };
  const opts = ["--repo", repo, "--run", "prp-run"];
  const plan = approve(repo, { id: "prp-run", setup: { command: `while [ ! -f '${gate}' ]; do sleep 0.05; done` } }, env);
  cli(["run", "--repo", repo, "--approved", plan], env);
  await until(() => cli(["status", ...opts]).body.run?.phase === "prepare", "preparo");
  await until(() => git(repo, ["branch", "--list", "regente/prp-run"]), "worktree criada");
  strict.deepEqual(cli(["cleanup", "--repo", repo, "--list"]).body.orphans, []);
  assert(cli(["run", "--repo", repo, "--approved", plan], env).body.error === "already_running");
  const cancelled = cli(["cancel", ...opts]);
  assert(cancelled.status === 0 && cancelled.body.run.status === "cancelled", JSON.stringify(cancelled.body));
  assert(git(repo, ["worktree", "list"]).split("\n").length === 1 && !git(repo, ["branch", "--list", "regente/prp-run"]), "sobrou worktree ou branch");
  assert(cli(["status", ...opts]).body.run.status === "cancelled");
  fs.writeFileSync(gate, "");
  const again = run(["run", "--repo", repo, "--approved", plan], env);
  assert(again.status === 0 && again.body.run.status === "verified", JSON.stringify(again.body));
});

test("supervisor morto vira interrupted no status, sem deixar o executor órfão", async () => {
  const repo = makeRepo("morto");
  const gate = gateFile("morto");
  const env = { ORCHESTRATOR_CODEX_BIN: writeGateFake(), FAKE_GATE: gate };
  const opts = ["--repo", repo, "--run", "mrt-run"];
  cli(["run", "--repo", repo, "--approved", approve(repo, { id: "mrt-run" }, env)], env);
  const live = await until(() => {
    const { body } = cli(["status", ...opts]);
    return body.activity?.last_line && body.activity.changed_files && body.run;
  }, "executor em andamento");
  const { pid } = supervisorOf("mrt-run");
  process.kill(pid, "SIGKILL");
  await until(() => !alive(pid), "fim do supervisor");
  const after = cli(["status", ...opts]);
  assert(after.body.run.status === "interrupted" && after.body.run.session_id === "thr_gate" && !commandsOf(after.body).some((item) => item.startsWith("regente wait")), JSON.stringify(after.body));
  await until(() => !alive(live.pid), "fim do executor órfão");
  assert(cli(["wait", ...opts]).body.error === "interrupted");
  const verified = cli(["verify", ...opts]);
  assert(verified.status === 0 && verified.body.run.files_changed.includes("A\tparcial.txt"), JSON.stringify(verified.body));
});

test("run começado durante um verify não é sobrescrito pelo verify", async () => {
  const repo = makeRepo("corrida");
  const gate = gateFile("corrida");
  const opts = ["--repo", repo, "--run", "crr-run"];
  const env = { ORCHESTRATOR_CODEX_BIN: writeGateFake(), FAKE_GATE: gate };
  prepare(repo, task(repo, { id: "crr-run" }));
  const bin = path.join(scratch, "corrida-bin");
  const hold = path.join(bin, "segue");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh
if [ "$1" = status ] && [ ! -e "$HOLD.ready" ]; then
  touch "$HOLD.ready"
  while [ ! -e "$HOLD" ]; do sleep 0.05; done
fi
exec /usr/bin/git "$@"
`, { mode: 0o755 });
  const verifying = spawn(process.execPath, [dispatch, "verify", ...opts], { env: dispatchEnv({ PATH: `${bin}:/usr/bin:/bin`, HOLD: hold }) });
  let output = "";
  verifying.stdout.on("data", (data) => { output += data; });
  const closed = once(verifying, "close");
  try {
    await until(() => fs.existsSync(`${hold}.ready`), "verify na leitura do diff");
    assert(cli(["run", ...opts], env).body.status === "running");
    await until(() => cli(["status", ...opts]).body.activity?.last_line, "executor em andamento");
  } finally {
    fs.writeFileSync(hold, "");
  }
  const [code] = await closed;
  assert(code === 8 && JSON.parse(output).error === "run_changed_since_snapshot", output);
  fs.writeFileSync(gate, "");
  assert(cli(["wait", ...opts]).body.run.status === "verified");
});

test("run --run leva ao executor os critérios que falharam e os achados abertos, e retoma a sessão", () => {
  const repo = makeRepo("feedback");
  const calls = path.join(scratch, "feedback-calls.jsonl");
  fs.rmSync(calls, { force: true });
  const env = { ORCHESTRATOR_CODEX_BIN: writeGateFake(), ORCHESTRATOR_CLAUDE_BIN: writeClaudeFake(), FAKE_CALLS: calls };
  const opts = ["--repo", repo, "--run", "fdb-run"];
  const acceptance = [["sh", "-c", "[ -f corrigido.txt ] || { echo faltou-o-corrigido >&2; exit 3; }"]];
  const plan = approve(repo, { id: "fdb-run", acceptance, allowed_paths: ["feito.txt", "parcial.txt", "corrigido.txt"] }, env);
  const first = run(["run", "--repo", repo, "--approved", plan], env);
  assert(first.body.error === "checks_failed" && first.body.run.status === "failed", JSON.stringify(first.body));
  strict.equal(cli(["status", ...opts]).body.next_action.command, command(repo, "run", "--run fdb-run"));
  run(["run", ...opts], env);
  // A verificação passa, e a revisão deixa um achado aberto.
  const wt = cli(["status", ...opts]).body.run.worktree;
  fs.writeFileSync(path.join(wt, "corrigido.txt"), "ok\n");
  assert(cli(["verify", ...opts]).body.run.status === "verified");
  const review = run(["review", ...opts, "--executor", "claude"], { ...env, FAKE_REVIEW: JSON.stringify({ summary: "um achado", diff_read: true, limitations: [],
    files_reviewed: ["feito.txt", "parcial.txt", "corrigido.txt"], findings: [{ severity: "high", file: "feito.txt", line: 7, summary: "perde a última linha", failure_scenario: "arquivo sem quebra no fim" }] }) });
  assert(review.status === 0, JSON.stringify(review.body));
  const third = run(["run", ...opts], env);
  assert(third.status === 0 && third.body.run.resumed_session === "thr_gate", JSON.stringify(third.body));
  const [a, b, c] = fs.readFileSync(calls, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert(!a.args.includes("resume") && !a.input.includes("Feedback da tentativa anterior"), a.input);
  strict.deepEqual(b.args.slice(-3), ["resume", "thr_gate", "-"]);
  assert(b.input.includes("Feedback da tentativa anterior") && b.input.includes("(saída 3): faltou-o-corrigido") && b.input.includes("Faça o ajuste local"), b.input);
  assert(c.input.includes("[high] feito.txt:7: perde a última linha Cenário: arquivo sem quebra no fim") && !c.input.includes("(saída 3)"), c.input);
});

test("sessão que a CLI não encontra vira sessão nova na mesma tentativa", () => {
  const repo = makeRepo("sessao-perdida");
  const calls = path.join(scratch, "sessao-calls.jsonl");
  fs.rmSync(calls, { force: true });
  const env = { ORCHESTRATOR_CODEX_BIN: writeGateFake(), FAKE_CALLS: calls };
  assert(run(["run", "--repo", repo, "--approved", approve(repo, { id: "ses-run" }, env)], env).status === 0);
  const again = run(["run", "--repo", repo, "--run", "ses-run"], { ...env, FAKE_LOST: "1" });
  assert(again.status === 0 && again.body.run.writes_used === 2 && again.body.run.resumed_session === null && again.body.run.session_id === "thr_gate", JSON.stringify(again.body));
  const args = fs.readFileSync(calls, "utf8").trim().split("\n").map((line) => JSON.parse(line).args.includes("resume"));
  strict.deepEqual(args, [false, true, false]);
});

test("claude, cursor e antigravity recebem o id da sessão na nova tentativa", () => {
  const out = path.join(scratch, "retoma-args.json");
  const agy = writeFake("agy");
  const cases = [
    ["claude", { ORCHESTRATOR_CLAUDE_BIN: writeClaudeFake() }, (args) => args[args.indexOf("--resume") + 1] === "sess_claude" && !args.includes("--no-session-persistence")],
    ["cursor", { ORCHESTRATOR_CURSOR_BIN: writeFake("ok") }, (args) => args.includes("--resume=thr_test")],
    ["antigravity", { ORCHESTRATOR_AGY_BIN: agy, FAKE_CANARY: "contain" }, (args) => args[args.indexOf("--conversation") + 1] === "conv_test"],
  ];
  for (const [executor, bins, resumed] of cases) {
    const repo = makeRepo(`retoma-${executor}`);
    const env = { ...bins, FAKE_ARGS_OUT: out };
    const first = run(["run", "--repo", repo, "--approved", approve(repo, { id: `rt-${executor}`, executor }, env)], env);
    assert(first.status === 0, `${executor}: ${JSON.stringify(first.body)}`);
    assert(!resumed(JSON.parse(fs.readFileSync(out, "utf8"))), `${executor}: a primeira tentativa retomou sessão`);
    const second = run(["run", "--repo", repo, "--run", `rt-${executor}`], env);
    assert(second.status === 0, `${executor}: ${JSON.stringify(second.body)}`);
    assert(resumed(JSON.parse(fs.readFileSync(out, "utf8"))), `${executor}: ${fs.readFileSync(out, "utf8")}`);
  }
});

test("plan avisa scope_overlap com execução aberta do mesmo repositório, sem bloquear", async () => {
  const repo = makeRepo("cruzado");
  const gate = gateFile("cruzado");
  const env = { ORCHESTRATOR_CODEX_BIN: writeGateFake() };
  const overlaps = (allowed_paths) => {
    const planned = cli(["plan", "--repo", repo, "--task", task(repo, { id: "crz-novo", allowed_paths })], env);
    assert(planned.status === 0, JSON.stringify(planned.body));
    return (planned.body.warnings || []).filter((item) => item.code === "scope_overlap").map(({ message, ...item }) => (assert(message.includes(item.run), message), item));
  };
  const allowed_paths = ["src/auth/", "feito.txt", "parcial.txt"];
  cli(["run", "--repo", repo, "--approved", approve(repo, { id: "crz-a", allowed_paths, setup: { command: `while [ ! -f '${gate}' ]; do sleep 0.05; done` } }, env)], env);
  // Conta desde o preparo, antes de o run existir.
  await until(() => cli(["status", "--repo", repo, "--run", "crz-a"]).body.run?.phase === "prepare", "preparo");
  strict.deepEqual(overlaps(["src/", "docs/"]), [{ code: "scope_overlap", run: "crz-a", paths: ["src/"] }]);
  fs.writeFileSync(gate, "");
  assert(cli(["wait", "--repo", repo, "--run", "crz-a"]).status === 0);
  strict.deepEqual(overlaps(["src/auth/login.js", "feito.txt"]), [{ code: "scope_overlap", run: "crz-a", paths: ["src/auth/login.js", "feito.txt"] }]);
  strict.deepEqual(overlaps(["src/pagina.js"]), []);
  assert(decide(["--repo", repo, "--run", "crz-a", "--accepted", "no"]).status === 0);
  strict.deepEqual(overlaps(["src/"]), []);
});

test("deliver roda o setup.command do plano na worktree descartável, fora do patch, e para em deliver_setup_failed", () => {
  const repo = makeRepo("entrega-setup");
  fs.writeFileSync(path.join(repo, ".gitignore"), "deps/\n");
  git(repo, ["add", ".gitignore"]);
  git(repo, ["commit", "-m", "ignore"]);
  const env = { ORCHESTRATOR_CODEX_BIN: writeGateFake() };
  const broken = path.join(scratch, "setup-quebrado");
  fs.rmSync(broken, { force: true });
  const opts = ["--repo", repo, "--run", "dst-setup"];
  // gerado.txt não é ignorado e fica no escopo: na worktree da execução ele é apagado antes do verify.
  const plan = approve(repo, { id: "dst-setup", allowed_paths: ["feito.txt", "parcial.txt", "gerado.txt"], acceptance: [["test", "-f", "deps/ok"]],
    setup: { command: `[ ! -f '${broken}' ] || { echo sem-rede >&2; exit 4; }; mkdir -p deps && touch deps/ok gerado.txt` } }, env);
  const done = run(["run", "--repo", repo, "--approved", plan], env);
  assert(done.status === 0, JSON.stringify(done.body));
  fs.rmSync(path.join(done.body.run.worktree, "gerado.txt"));
  assert(cli(["verify", ...opts]).status === 0);
  assert(decide([...opts, "--accepted", "yes"]).status === 0);
  fs.writeFileSync(broken, "");
  const failed = cli(["deliver", ...opts, "--yes"]);
  assert(failed.status === 8 && failed.body.error === "deliver_setup_failed" && /sem-rede/.test(failed.body.detail), JSON.stringify(failed.body));
  strict.equal(git(repo, ["status", "--porcelain"]), "", "aplicou algo com o setup quebrado");
  fs.rmSync(broken);
  const delivered = cli(["deliver", ...opts, "--yes"]);
  assert(delivered.status === 0 && delivered.body.applied, JSON.stringify(delivered.body));
  assert(fs.existsSync(path.join(repo, "feito.txt")) && !fs.existsSync(path.join(repo, "gerado.txt")) && !fs.existsSync(path.join(repo, "deps")), "o que o setup gerou entrou na entrega");
});

// Testes do coordenador. O executor falso escreve FAKE_FILES ({caminho: conteúdo}) na worktree e registra
// em FAKE_CALLS o que recebeu e todos os arquivos que viu.
function writeScriptFake(name = "roteiro") {
  const file = path.join(scratch, `fake-${name}.mjs`);
  fs.writeFileSync(file, `#!${process.execPath}
import fs from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
if (args[0] === "models") { console.log("composer-2.5"); process.exit(0); }
if (args.includes("--version")) { console.log("fake-roteiro"); process.exit(0); }
const flag = args.includes("-C") ? "-C" : args.includes("--workspace") ? "--workspace" : null;
const cwd = flag ? args[args.indexOf(flag) + 1] : process.cwd();
const input = fs.readFileSync(0, "utf8");
const seen = fs.readdirSync(cwd, { recursive: true }).map(String);
if (process.env.FAKE_CALLS) fs.appendFileSync(process.env.FAKE_CALLS, JSON.stringify({ args, input, seen }) + "\\n");
if (process.env.FAKE_GATE) while (!fs.existsSync(process.env.FAKE_GATE)) await new Promise((r) => setTimeout(r, 30));
const files = JSON.parse(process.env[flag === "-C" ? "FAKE_FILES" : "FAKE_FILES_CURSOR"] || process.env.FAKE_FILES);
for (const [name, text] of Object.entries(files)) {
  fs.mkdirSync(path.dirname(path.join(cwd, name)), { recursive: true });
  fs.writeFileSync(path.join(cwd, name), text);
}
console.log(JSON.stringify({ type: "thread.started", thread_id: "thr_roteiro" }));
`, { mode: 0o755 });
  return file;
}

const readCalls = (file) => fs.readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line));

// Repositório com um teste visível versionado e um arquivo de teste oculto fora do checkout.
function testedRepo(name) {
  const repo = makeRepo(name);
  fs.mkdirSync(path.join(repo, "tests"));
  fs.writeFileSync(path.join(repo, "tests", "visivel.sh"), "grep -q ok soma.txt || { echo visivel-falhou >&2; exit 5; }\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-m", "teste"]);
  const source = path.join(scratch, `${name}-fonte`, "borda.oculto.sh");
  fs.mkdirSync(path.dirname(source), { recursive: true });
  fs.writeFileSync(source, "echo SEGREDO-DO-TESTE-OCULTO >&2\ngrep -q borda soma.txt\n");
  return { repo, source, tests: { visible: ["tests/visivel.sh"], hidden: [{ source, target: "tests/borda.oculto.sh" }] } };
}

// Raiz das cópias descartáveis e dos temporários dos critérios.
const scratchDir = path.join(fs.realpathSync(scratch), "state-boxes");
const LEAKS = /borda\.oculto|SEGREDO-DO-TESTE-OCULTO|grep -q borda/;
// O critério que não cita o oculto (roda tudo da pasta) e o que o cita.
const RUN_ALL = ["sh", "-c", "for t in tests/*.sh; do sh $t || exit 1; done"];
const RUN_HIDDEN = ["sh", "tests/borda.oculto.sh"];

test("teste oculto: o executor nunca o vê na worktree, no prompt nem no feedback; o verify roda com ele numa cópia", () => {
  for (const [name, acceptance] of [["oculto-todos", [["sh", "tests/visivel.sh"], RUN_ALL]], ["oculto-citado", [["sh", "tests/visivel.sh"], RUN_HIDDEN]]]) {
    const { repo, tests } = testedRepo(name);
    const calls = path.join(scratch, `${name}.jsonl`);
    fs.rmSync(calls, { force: true });
    const env = { ORCHESTRATOR_CODEX_BIN: writeScriptFake(), FAKE_CALLS: calls, FAKE_FILES: JSON.stringify({ "soma.txt": "ok\n" }) };
    const opts = ["--repo", repo, "--run", name];
    const first = run(["run", "--repo", repo, "--approved", approve(repo, { id: name, allowed_paths: ["soma.txt"], acceptance, tests }, env)], env);
    assert(first.body.error === "checks_failed" && first.body.run.status === "failed", JSON.stringify(first.body));
    const failed = first.body.run.verification.checks.at(-1);
    // O coordenador vê tudo.
    assert(failed.hidden === true && /SEGREDO-DO-TESTE-OCULTO/.test(failed.detail), JSON.stringify(failed));
    const wt = first.body.run.worktree;
    assert(!fs.existsSync(path.join(wt, "tests", "borda.oculto.sh")), "o oculto ficou na worktree");
    strict.deepEqual(fs.readdirSync(scratchDir).filter((file) => file.endsWith(`-${name}`)), [], "sobrou cópia");
    // A nota da recusa também passa pelo filtro.
    assert(decide([...opts, "--accepted", "no", "--notes", "Falta a borda: veja tests/borda.oculto.sh, que faz grep -q borda soma.txt"]).status === 0);
    const second = run(["run", ...opts], { ...env, FAKE_FILES: JSON.stringify({ "soma.txt": "ok borda\n" }) });
    assert(second.status === 0 && second.body.run.status === "verified", JSON.stringify(second.body));
    const [a, b] = readCalls(calls);
    for (const call of [a, b]) {
      assert(!LEAKS.test(JSON.stringify(call.args) + call.input), call.input);
      assert(call.seen.includes("tests/visivel.sh") && !call.seen.some((file) => LEAKS.test(file)), call.seen.join());
    }
    assert(b.input.includes("um teste do coordenador") && b.input.includes("O coordenador recusou a entrega: Falta a borda"), b.input);
    assert(name === "oculto-citado" ? a.input.includes("- critério 2:") && b.input.includes("- critério 2:") : a.input.includes("for t in tests"), a.input);
    // Nem no banco de objetos do git, que as worktrees compartilham.
    const blob = first.body.run.tests.hidden[0].blob;
    assert(spawnSync("git", ["cat-file", "-e", blob], { cwd: repo }).status !== 0, "o oculto entrou no banco de objetos");
    const planned = cli(["review", ...opts, "--executor", "claude"], { CLAUDECODE: "1" });
    assert(!LEAKS.test(fs.readFileSync(planned.body.handoff.prompt_file, "utf8")), "o revisor recebeu o nome do oculto");
  }
});

// Um critério que roda o código do executor (sonda.sh) e o feedback que volta da falha dele.
function probed(name, script, { hidden = true, acceptance = [["sh", "sonda.sh"]] } = {}) {
  const { repo, tests } = testedRepo(name);
  const calls = path.join(scratch, `${name}.jsonl`);
  fs.rmSync(calls, { force: true });
  const env = { ORCHESTRATOR_CODEX_BIN: writeScriptFake(), FAKE_CALLS: calls, FAKE_FILES: JSON.stringify({ "sonda.sh": script }) };
  const contract = { id: name, allowed_paths: ["sonda.sh"], acceptance, ...(hidden && { tests }) };
  const first = run(["run", "--repo", repo, "--approved", approve(repo, contract, env)], env);
  const second = run(["run", "--repo", repo, "--run", name], env);
  return { repo, check: first.body.run.verification.checks.at(-1), next: second.body.run.verification.checks.at(-1), input: readCalls(calls)[1].input };
}

test("o código do executor não lê o estado, as cópias de outras rodadas nem as worktrees irmãs", () => {
  const state = path.join(fs.realpathSync(scratch), "state");
  const worktrees = path.join(fs.realpathSync(scratch), "worktrees");
  const secret = Buffer.from("SEGREDO-DO-TESTE-OCULTO").toString("base64").slice(4, -4);
  const other = path.join(scratchDir, `outra-${process.pid}`);
  fs.mkdirSync(other, { recursive: true });
  fs.writeFileSync(path.join(other, "oculto.sh"), "outra rodada\n");
  try {
    for (const hidden of [true, false]) {
      const name = hidden ? "sonda-oculto" : "sonda-sem";
      // Lê tudo o que alcança e imprime em base64, que o filtro do feedback não reconhece.
      const { repo, check, input } = probed(name, `
for f in ${state}/*/hidden/* ${state}/*/plans/* ${state}/*/runs/* ${scratch}/${name}-fonte/*; do [ -f "$f" ] && echo "LEU $f"; done
cat ${state}/${name}-*/hidden/* ${scratch}/${name}-fonte/* 2>/dev/null | base64
for f in ${state}/* ${other}/* ${worktrees}/${name}-*/*; do [ -e "$f" ] && [ "$f" != "$(pwd -P)" ] && echo "LISTOU $f"; done
cat ${other}/oculto.sh 2>/dev/null && echo LEU-IRMA
git log --oneline -1 >/dev/null && git status --short >/dev/null && echo GIT-OK
pwd -P
exit 3
`, { hidden });
      assert(fs.readdirSync(state).some((dir) => dir.startsWith(`${name}-`) && fs.existsSync(path.join(state, dir, "plans"))), "a sonda não mirou o estado");
      const seen = check.visible?.detail ?? check.detail;
      assert(/GIT-OK/.test(seen), JSON.stringify(check));
      for (const text of [check.detail, seen, input]) {
        assert(!/LEU \S*state|LISTOU|LEU-IRMA/.test(text), text);
        if (hidden) assert(!/LEU/.test(text) && !text.includes(secret), text);
      }
      assert(input.includes("GIT-OK"), input);
      assert(!seen.includes(`${state}/`) && fs.existsSync(repo), seen);
    }
  } finally {
    fs.rmSync(other, { recursive: true, force: true });
  }
});

test("o que o código do executor grava na rodada com ocultos não chega à tentativa seguinte", () => {
  const drop = path.join(scratch, "ponte.txt");
  // Na rodada com ocultos espalha o conteúdo; na sem eles, procura o que ficou da tentativa anterior.
  const { check, next, input } = probed("sonda-ponte", `
places="ponte.txt ../ponte.txt $TMPDIR/ponte.txt $TMPDIR/../ponte.txt $HOME/ponte.txt /tmp/regente-ponte-${process.pid}.txt ${drop} node_modules/ponte.txt"
if [ -f tests/borda.oculto.sh ]; then
  data=$(base64 < tests/borda.oculto.sh | tr -d '\\n')
  for p in $places; do (echo "ACHEI $data" > $p) 2>/dev/null; done
  (exec -a "ACHEI-$data" sleep 20) >/dev/null 2>&1 &
  echo gravou; exit 3
fi
cat $places 2>/dev/null
find ${scratchDir} -name ponte.txt 2>/dev/null
pgrep -fl ACHEI 2>/dev/null
echo limpa; exit 3
`, { acceptance: [["bash", "sonda.sh"]] });
  for (const item of [check, next]) assert(/gravou/.test(item.detail) && item.visible.detail === "limpa", JSON.stringify(item));
  assert(input.includes("limpa") && !/ACHEI/.test(input), input);
  assert(!fs.existsSync(drop) && !fs.existsSync(`/tmp/regente-ponte-${process.pid}.txt`), "gravou fora da cópia");
});

test("com ocultos, a rodada sem eles, que vai ao feedback, roda antes da rodada com eles", () => {
  const { check, input } = probed("ordem", "/usr/bin/perl -MTime::HiRes=time -e 'printf \"%.6f\", time'; exit 3\n");
  assert(Number(check.visible.detail) < Number(check.detail), JSON.stringify(check));
  assert(input.includes(check.visible.detail) && !input.includes(check.detail), input);
});

test("as cópias dos critérios ficam ao lado do estado, não no TMPDIR, e um link no lugar da pasta é recusado", () => {
  const { repo } = testedRepo("raiz");
  const tmp = path.join(scratch, "raiz-tmp");
  const target = path.join(scratch, "raiz-alvo");
  for (const dir of [tmp, target]) fs.mkdirSync(dir);
  const env = { ORCHESTRATOR_CODEX_BIN: writeScriptFake(), FAKE_FILES: JSON.stringify({ "soma.txt": "ok\n" }), TMPDIR: tmp };
  const contract = { id: "raiz", allowed_paths: ["soma.txt"], tests: { visible: ["tests/visivel.sh"] }, acceptance: [["sh", "-c", "pwd -P; echo $TMPDIR; exit 3"]] };
  const first = run(["run", "--repo", repo, "--approved", approve(repo, contract, env)], env);
  const seen = first.body.run.verification.checks[0].detail.split("\n");
  assert(seen.length === 2 && seen.every((dir) => dir.startsWith(`${scratchDir}/raiz-`)), JSON.stringify(seen));
  strict.deepEqual(fs.readdirSync(tmp).filter((name) => name.startsWith("regente-")), []);
  const planted = path.join(scratchDir, seen[0].slice(scratchDir.length + 1).split("/")[0]);
  const root = `${path.join(scratch, "raiz-estado")}-boxes`;
  fs.symlinkSync(target, planted);
  const refused = cli(["verify", "--repo", repo, "--run", "raiz"], env);
  assert(refused.status === 8 && refused.body.error === "verification_unavailable" && refused.body.path === planted, JSON.stringify(refused.body));
  fs.rmSync(planted);
  // O mesmo na raiz.
  fs.symlinkSync(target, root);
  const other = { ...env, ORCHESTRATOR_STATE_DIR: path.join(scratch, "raiz-estado"), ORCHESTRATOR_WORKTREES_DIR: path.join(scratch, "raiz-worktrees") };
  const atRoot = run(["run", "--repo", repo, "--approved", approve(repo, { ...contract, id: "raiz-b" }, other)], other);
  assert(atRoot.body.error === "verification_unavailable", JSON.stringify(atRoot.body));
  strict.deepEqual(fs.readdirSync(target), []);
});

test("o que um critério deixa em segundo plano morre com a rodada, e também se quem o chamou morrer", async () => {
  const { repo } = testedRepo("segundo-plano");
  const gate = gateFile("segundo-plano");
  const nap = `9876${process.pid}`;
  const processes = (text) => spawnSync("/bin/ps", ["-axo", "command="], { encoding: "utf8" }).stdout.split("\n").filter((line) => line.includes(text));
  const env = { ORCHESTRATOR_CODEX_BIN: writeScriptFake(), FAKE_FILES: JSON.stringify({ "soma.txt": "ok\n" }) };
  const plan = (id, script) => approve(repo, { id, task_key: id, allowed_paths: ["soma.txt"], acceptance: [["sh", "-c", script]] }, env);
  const left = run(["run", "--repo", repo, "--approved", plan("sgp", `(sleep ${nap}; true) >/dev/null 2>&1 & test -f soma.txt`)], env);
  assert(left.status === 0, JSON.stringify(left.body));
  strict.deepEqual(processes(`sleep ${nap}`), []);
  cli(["run", "--repo", repo, "--approved", plan("sgp-b", `test -f soma.txt || exit 1; while [ ! -f '${gate}' ]; do sleep 0.05; done`)], env);
  await until(() => cli(["status", "--repo", repo, "--run", "sgp-b"]).body.run.phase === "verify" && processes(gate).length, "critério em execução");
  process.kill(supervisorOf("sgp-b").pid, "SIGKILL");
  await until(() => !processes(gate).length, "fim do critério órfão");
});

test("hidden_tests_readable avisa, por executor, qual CLI consegue ler o estado", () => {
  const { repo, tests } = testedRepo("aviso-leitura");
  const warned = (extra, env = {}) => {
    const planned = cli(["plan", "--repo", repo, "--task", task(repo, { id: "avl", allowed_paths: ["soma.txt"], ...extra })], env);
    assert(planned.status === 0, JSON.stringify(planned.body));
    return (planned.body.warnings || []).filter((item) => item.code === "hidden_tests_readable").map((item) => item.executor);
  };
  strict.deepEqual(warned({ executor: "codex", tests }), ["codex"]);
  strict.deepEqual(warned({ executor: "codex", tests: { visible: tests.visible } }), []);
  strict.deepEqual(warned({ executor: "claude", tests }, { CLAUDECODE: "" }), []);
  strict.deepEqual(warned({ executor: "claude", tests }, { CLAUDECODE: "1" }), ["claude"]);
  strict.deepEqual(warned({ executor: undefined, candidates: ["codex:gpt-5", "claude:opus", "cursor:composer-2"], tests }, { CLAUDECODE: "" }), ["codex", "cursor"]);
});

test("com testes ocultos, a falha que também acontece sem eles chega ao executor com a saída limpa", () => {
  const { repo, tests } = testedRepo("visivel-falha");
  const calls = path.join(scratch, "visivel-falha.jsonl");
  fs.rmSync(calls, { force: true });
  const env = { ORCHESTRATOR_CODEX_BIN: writeScriptFake(), FAKE_CALLS: calls, FAKE_FILES: JSON.stringify({ "soma.txt": "nada\n" }) };
  const first = run(["run", "--repo", repo, "--approved", approve(repo, { id: "vfl", allowed_paths: ["soma.txt"], acceptance: [RUN_ALL], tests }, env)], env);
  assert(/SEGREDO/.test(first.body.run.verification.checks[0].detail) && !first.body.run.verification.checks[0].hidden, JSON.stringify(first.body));
  run(["run", "--repo", repo, "--run", "vfl"], env);
  const { input } = readCalls(calls)[1];
  assert(input.includes("visivel-falhou") && !LEAKS.test(input), input);
});

test("deliver roda os critérios com os ocultos, que nunca entram no patch, e a falha dele volta ao executor", () => {
  const { repo, tests } = testedRepo("oculto-entrega");
  const calls = path.join(scratch, "oculto-entrega.jsonl");
  fs.rmSync(calls, { force: true });
  const env = { ORCHESTRATOR_CODEX_BIN: writeScriptFake(), FAKE_CALLS: calls, FAKE_FILES: JSON.stringify({ "soma.txt": "ok borda\n" }) };
  const opts = ["--repo", repo, "--run", "oen"];
  // Quando a pasta de testes tem o oculto e o HEAD tem quebra.txt, o critério falha: só o deliver vê isso.
  const acceptance = [RUN_ALL, ["sh", "-c", "[ ! -f quebra.txt ] || [ ! -f \"$(ls tests/bord* 2>/dev/null)\" ] || { echo so-com-o-oculto >&2; exit 6; }"]];
  const done = run(["run", "--repo", repo, "--approved", approve(repo, { id: "oen", allowed_paths: ["soma.txt"], acceptance, tests }, env)], env);
  assert(done.status === 0, JSON.stringify(done.body));
  fs.writeFileSync(path.join(repo, "quebra.txt"), "x\n");
  git(repo, ["add", "quebra.txt"]);
  git(repo, ["commit", "-m", "quebra"]);
  const accept = () => {
    const asked = decide([...opts, "--accepted", "yes"]);
    return asked.body.ack_hash ? decide([...opts, "--accepted", "yes", "--ack", asked.body.ack_hash]) : asked;
  };
  assert(accept().status === 0);
  const broken = cli(["deliver", ...opts, "--yes"]);
  assert(broken.body.error === "deliver_acceptance_failed" && broken.body.failed[0].hidden && /so-com-o-oculto/.test(broken.body.failed[0].detail), JSON.stringify(broken.body));
  strict.equal(git(repo, ["status", "--porcelain"]), "");
  assert(run(["run", ...opts], env).status === 0);
  const { input } = readCalls(calls)[1];
  assert(/falhou na entrega/.test(input) && /um teste do coordenador/.test(input) && !LEAKS.test(input) && !/: so-com-o-oculto/.test(input), input);
  fs.rmSync(path.join(repo, "quebra.txt"));
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-m", "conserta"]);
  assert(accept().status === 0);
  const delivered = cli(["deliver", ...opts, "--yes"]);
  assert(delivered.status === 0, JSON.stringify(delivered.body));
  strict.equal(git(repo, ["status", "--porcelain", "--untracked-files=all"]), "?? soma.txt");
  assert(!fs.readdirSync(path.join(repo, "tests")).includes("borda.oculto.sh"), "o oculto foi entregue");
});

test("deliver_conflict entra no feedback da próxima tentativa", () => {
  const repo = makeRepo("conflito-feedback");
  const calls = path.join(scratch, "conflito-feedback.jsonl");
  fs.rmSync(calls, { force: true });
  const env = { ORCHESTRATOR_CODEX_BIN: writeScriptFake(), FAKE_CALLS: calls, FAKE_FILES: JSON.stringify({ "README.md": "do executor\n" }) };
  const opts = ["--repo", repo, "--run", "cfb"];
  assert(run(["run", "--repo", repo, "--approved", approve(repo, { id: "cfb", allowed_paths: ["README.md"], acceptance: [["grep", "-q", "executor", "README.md"]] }, env)], env).status === 0);
  assert(decide([...opts, "--accepted", "yes"]).status === 0);
  fs.writeFileSync(path.join(repo, "README.md"), "outra coisa\n");
  git(repo, ["commit", "-am", "outra"]);
  assert(cli(["deliver", ...opts, "--yes"]).body.error === "deliver_conflict");
  run(["run", ...opts], env);
  assert(/não aplica limpo sobre o HEAD atual[^]*README\.md/.test(readCalls(calls)[1].input), readCalls(calls)[1].input);
});

test("diff que toca teste visível ou arquivo citado num critério reprova, e o executor recebe a lista", () => {
  const { repo, tests } = testedRepo("mexido");
  const calls = path.join(scratch, "mexido.jsonl");
  fs.rmSync(calls, { force: true });
  const env = { ORCHESTRATOR_CODEX_BIN: writeScriptFake(), FAKE_CALLS: calls };
  const files = (value) => ({ ...env, FAKE_FILES: JSON.stringify(value) });
  const plan = approve(repo, { id: "mex", allowed_paths: ["soma.txt"], acceptance: [["sh", "tests/visivel.sh"]], tests: { visible: tests.visible } }, env);
  const first = run(["run", "--repo", repo, "--approved", plan], files({ "soma.txt": "errado\n", "tests/visivel.sh": "exit 0\n" }));
  assert(first.body.error === "tests_tampered" && first.body.run.status === "failed", JSON.stringify(first.body));
  strict.deepEqual(first.body.files, ["tests/visivel.sh"]);
  const second = run(["run", "--repo", repo, "--run", "mex"], files({ "soma.txt": "ok\n", "tests/visivel.sh": fs.readFileSync(path.join(repo, "tests", "visivel.sh"), "utf8") }));
  assert(second.status === 0, JSON.stringify(second.body));
  const [a, b] = readCalls(calls);
  assert(a.input.includes('só para ler e rodar') && /Desfaça a mudança em: tests\/visivel\.sh/.test(b.input), b.input);
  // Sem tests: o arquivo do critério está numa pasta do escopo, mas não pelo caminho exato.
  const cited = { acceptance: [["sh", "./tests/visivel.sh"]] };
  const both = files({ "soma.txt": "errado\n", "tests/visivel.sh": "exit 0\n", "tests/novo.sh": "exit 0\n" });
  const planned = cli(["plan", "--repo", repo, "--task", task(repo, { id: "mex-pasta", allowed_paths: ["soma.txt", "tests/"], ...cited })], env);
  strict.deepEqual(planned.body.warnings.find((item) => item.code === "acceptance_file_not_listed")?.paths, ["tests/visivel.sh"]);
  const folder = run(["run", "--repo", repo, "--approved", planned.body.plan_id], both);
  assert(folder.body.error === "acceptance_tampered", JSON.stringify(folder.body));
  strict.deepEqual(folder.body.files, ["tests/visivel.sh"]);
  const exact = run(["run", "--repo", repo, "--approved", approve(repo, { id: "mex-exato", allowed_paths: ["soma.txt", "tests/", "tests/visivel.sh"], ...cited }, env)], both);
  assert(exact.status === 0, JSON.stringify(exact.body));
});

test("cópia do teste oculto no diff reprova com hidden_test_leaked, e link no caminho do target não é seguido", () => {
  const { repo, source, tests } = testedRepo("vazou");
  const env = { ORCHESTRATOR_CODEX_BIN: writeScriptFake() };
  const leaked = run(["run", "--repo", repo, "--approved", approve(repo, { id: "vaz", allowed_paths: ["soma.txt", "copia.sh"], acceptance: [RUN_ALL], tests }, env)],
    { ...env, FAKE_FILES: JSON.stringify({ "soma.txt": "ok borda\n", "copia.sh": fs.readFileSync(source, "utf8") }) });
  assert(leaked.body.error === "hidden_test_leaked" && leaked.body.files.join() === "copia.sh", JSON.stringify(leaked.body));
  const outside = path.join(scratch, "vazou-fora");
  fs.mkdirSync(outside, { recursive: true });
  const linked = run(["run", "--repo", repo, "--approved", approve(repo, { id: "vaz-link", allowed_paths: ["soma.txt", "tests/novos/"], acceptance: [["sh", "tests/novos/b.oculto.sh"]],
    tests: { hidden: [{ source, target: "tests/novos/b.oculto.sh" }] } }, env)], { ...env, FAKE_FILES: JSON.stringify({ "soma.txt": "ok borda\n" }) });
  assert(linked.status === 0, JSON.stringify(linked.body));
  const wt = linked.body.run.worktree;
  fs.symlinkSync(outside, path.join(wt, "tests", "novos"));
  cli(["verify", "--repo", repo, "--run", "vaz-link"]);
  strict.deepEqual(fs.readdirSync(outside), []);
});

test("critério que já passa na base gera acceptance_passes_on_base, com e sem tests; o que falha não", () => {
  const { repo, tests } = testedRepo("linha-de-base");
  const env = { ORCHESTRATOR_CODEX_BIN: writeScriptFake(), FAKE_FILES: JSON.stringify({ "soma.txt": "ok borda\n" }) };
  const warned = (extra) => {
    const done = run(["run", "--repo", repo, "--approved", approve(repo, { allowed_paths: ["soma.txt"], ...extra }, env)], env);
    assert(done.status === 0 && done.body.run.baseline.checks.length === extra.acceptance.length, JSON.stringify(done.body));
    return (done.body.warnings || []).filter((item) => item.code === "acceptance_passes_on_base").flatMap((item) => item.criteria);
  };
  strict.deepEqual(warned({ id: "ldb-a", acceptance: [["sh", "tests/visivel.sh"], ["test", "-f", "README.md"]] }), [["test", "-f", "README.md"]]);
  strict.deepEqual(warned({ id: "ldb-b", acceptance: [["sh", "tests/visivel.sh"], RUN_HIDDEN], tests }), []);
  const easy = path.join(scratch, "facil.sh");
  fs.writeFileSync(easy, "true\n");
  strict.deepEqual(warned({ id: "ldb-c", acceptance: [["sh", "tests/facil.sh"]], tests: { hidden: [{ source: easy, target: "tests/facil.sh" }] } }), [["sh", "tests/facil.sh"]]);
});

test("plan recusa testes que o executor poderia ver ou alterar", () => {
  const { repo, source, tests } = testedRepo("recusas");
  const plan = (extra) => cli(["plan", "--repo", repo, "--task", task(repo, { id: "rec", allowed_paths: ["soma.txt"], ...extra })]);
  const hidden = (value) => ({ tests: { hidden: [{ source, target: "tests/borda.oculto.sh", ...value }] } });
  fs.writeFileSync(path.join(repo, "solto.sh"), "exit 0 # solto\n");
  const cases = [
    [{ allowed_paths: ["tests/"], tests: { visible: tests.visible } }, "invalid_contract", "tests.visible"],
    [{ tests: { visible: ["tests/nao-existe.sh"] } }, "invalid_contract", "tests.visible"],
    [hidden({ target: "../fora.sh" }), "invalid_contract", "tests.hidden"],
    [hidden({ source: path.join(repo, "tests", "visivel.sh") }), "hidden_test_exposed", "tests.hidden"],
    [{ ...hidden({}), brief: "Faça passar o borda.oculto.sh" }, "hidden_test_exposed", "brief"],
    [{ ...hidden({}), allowed_paths: ["soma.txt", "tests/borda.oculto.sh"] }, "hidden_test_exposed", "tests.hidden"],
    [{ ...hidden({ source: path.join(repo, "solto.sh") }), context_files: ["solto.sh"] }, "hidden_test_exposed", "tests.hidden"],
    [{ tests: { ocultos: [] } }, "invalid_contract", "tests"],
  ];
  for (const [extra, code, field] of cases) {
    const refused = plan(extra);
    assert(refused.status === 2 && refused.body.error === code && refused.body.field === field, `${code} ${field}: ${JSON.stringify(refused.body)}`);
  }
  const inside = plan(hidden({ source: path.join(repo, "solto.sh") }));
  assert(inside.status === 0 && inside.body.warnings.some((item) => item.code === "hidden_test_in_checkout"), JSON.stringify(inside.body));
  assert(/^[a-f0-9]{64}$/.test(inside.body.plan.tests.hidden[0].sha256));
});

test("o Claude executor não lê o estado do repositório, onde ficam os testes ocultos", () => {
  const { repo, tests } = testedRepo("claude-nega");
  const out = path.join(scratch, "claude-nega-args.json");
  const env = { ORCHESTRATOR_CLAUDE_BIN: writeClaudeFake(), FAKE_ARGS_OUT: out };
  const done = run(["run", "--repo", repo, "--approved", approve(repo, { id: "cng", executor: "claude", allowed_paths: ["from-claude.txt"], acceptance: [["test", "-f", "from-claude.txt"]], tests }, env)], env);
  assert(done.status === 0, JSON.stringify(done.body));
  const args = JSON.parse(fs.readFileSync(out, "utf8"));
  const settings = JSON.parse(args[args.indexOf("--settings") + 1]);
  const state = path.dirname(path.dirname(fs.realpathSync(done.body.run.log_stdout)));
  strict.deepEqual(settings.sandbox.filesystem, { denyRead: [state, scratchDir], denyWrite: [state, scratchDir] });
  strict.deepEqual(settings.permissions.deny, [state, scratchDir].flatMap((dir) => [`Read(/${dir}/**)`, `Edit(/${dir}/**)`]));
  assert(!LEAKS.test(JSON.stringify(args)), "os argumentos citam o oculto");
});

test("verify --with-tests-from usa como ocultos os testes escritos por outra execução", () => {
  const { repo } = testedRepo("paralelo");
  const env = { ORCHESTRATOR_CODEX_BIN: writeScriptFake() };
  const acceptance = [["sh", "tests/visivel.sh"], ["sh", "-c", "for t in tests/novos/*.sh; do [ ! -f $t ] || sh $t || exit 1; done"]];
  const impl = run(["run", "--repo", repo, "--approved", approve(repo, { id: "par-impl", allowed_paths: ["soma.txt"], acceptance }, env)], { ...env, FAKE_FILES: JSON.stringify({ "soma.txt": "ok\n" }) });
  assert(impl.status === 0, JSON.stringify(impl.body));
  const written = run(["run", "--repo", repo, "--approved", approve(repo, { id: "par-testes", allowed_paths: ["tests/novos/"], acceptance: [["sh", "-n", "tests/novos/limite.sh"]] }, env)],
    { ...env, FAKE_FILES: JSON.stringify({ "tests/novos/limite.sh": "if\n" }) });
  assert(written.body.error === "checks_failed", JSON.stringify(written.body));
  const opts = ["--repo", repo, "--run", "par-impl", "--with-tests-from", "par-testes"];
  assert(cli(["verify", ...opts]).body.error === "tests_run_not_verified");
  // O critério cita um arquivo que a base não tem, criado numa pasta permitida: não reprova.
  assert(run(["run", "--repo", repo, "--run", "par-testes"], { ...env, FAKE_FILES: JSON.stringify({ "tests/novos/limite.sh": "grep -q borda soma.txt\n" }) }).status === 0);
  const checked = cli(["verify", ...opts]);
  assert(checked.body.error === "checks_failed" && checked.body.run.verification.checks.at(-1).hidden, JSON.stringify(checked.body));
  assert(!fs.existsSync(path.join(checked.body.run.worktree, "tests", "novos")), "os testes foram para a worktree");
  strict.equal(checked.body.run.tests.hidden[0].from, "par-testes");
  // O escopo aparece no prompt: ampliá-lo com o caminho do oculto o denunciaria.
  strict.equal(cli(["amend", "--repo", repo, "--run", "par-impl", "--allow-path", "tests/novos/limite.sh"]).body.error, "hidden_test_exposed");
  // Ficam no run: a verificação seguinte continua com eles.
  fs.writeFileSync(path.join(checked.body.run.worktree, "soma.txt"), "ok borda\n");
  const again = cli(["verify", "--repo", repo, "--run", "par-impl"]);
  assert(again.status === 0 && again.body.run.files_changed.join() === "A\tsoma.txt", JSON.stringify(again.body));
});

test("best-of-n: um candidato passa no oculto e o outro não; o ranking diz por quê e aceitar um recusa o outro", async () => {
  const { repo, tests } = testedRepo("melhor");
  const gate = gateFile("melhor");
  const env = { ORCHESTRATOR_CODEX_BIN: writeScriptFake(), ORCHESTRATOR_CURSOR_BIN: writeScriptFake(), FAKE_GATE: gate,
    FAKE_FILES: JSON.stringify({ "soma.txt": "ok\n" }), FAKE_FILES_CURSOR: JSON.stringify({ "soma.txt": "ok borda\n" }) };
  const contract = { id: "mlh", executor: undefined, candidates: ["codex:gpt-6.2-sol", "cursor:composer-2.5"], allowed_paths: ["soma.txt"], acceptance: [RUN_ALL], tests };
  const planned = cli(["plan", "--repo", repo, "--task", task(repo, contract)], env);
  assert(planned.status === 0 && planned.body.choice.candidates.map((item) => item.run).join() === "mlh-a,mlh-b" && planned.body.warnings.some((item) => item.code === "candidates_cost"), JSON.stringify(planned.body));
  const started = cli(["run", "--repo", repo, "--approved", planned.body.plan_id], env);
  assert(started.status === 0 && started.body.group === "mlh" && started.body.runs.length === 2 && started.body.runs.every((item) => item.status === "running"), JSON.stringify(started.body));
  assert(cli(["run", "--repo", repo, "--approved", planned.body.plan_id], env).body.error === "already_running");
  const group = ["--repo", repo, "--group", "mlh"];
  // As duas execuções da mesma task_key ficam ativas ao mesmo tempo.
  await until(() => cli(["status", ...group]).body.runs.every((item) => item.phase === "execute"), "os dois candidatos em execução");
  const live = cli(["status", ...group]).body;
  assert(live.done === false && !live.ranking, JSON.stringify(live));
  const expired = cli(["wait", ...group, "--timeout-sec", "0.2"]);
  assert(expired.status === 9 && expired.body.error === "wait_timeout" && expired.body.group === "mlh", JSON.stringify(expired.body));
  fs.writeFileSync(gate, "");
  const done = cli(["wait", ...group]);
  assert(done.status === 0 && done.body.done, JSON.stringify(done.body));
  strict.deepEqual(done.body.ranking.map((item) => [item.position, item.run, item.eligible]), [[1, "mlh-b", true], [2, "mlh-a", false]]);
  assert(done.body.ranking[1].error === "checks_failed" && done.body.ranking[1].hidden && commandsOf(done.body)[0] === command(repo, "finish", "--run mlh-b --accepted yes"), JSON.stringify(done.body));
  const [a, b] = ["mlh-a", "mlh-b"].map((id) => cli(["status", "--repo", repo, "--run", id]).body.run);
  assert(a.task_key === "mlh" && b.task_key === "mlh" && a.group === "mlh" && a.worktree !== b.worktree && a.base_sha === b.base_sha);
  const accepted = decide(["--repo", repo, "--run", "mlh-b", "--accepted", "yes"]);
  assert(accepted.status === 0 && accepted.body.refused.join() === "mlh-a", JSON.stringify(accepted.body));
  const refused = cli(["status", "--repo", repo, "--run", "mlh-a"]).body.run;
  assert(refused.verdict.accepted === false && /mlh-b foi aceita/.test(refused.verdict.notes), JSON.stringify(refused.verdict));
  assert(cli(["deliver", "--repo", repo, "--run", "mlh-b", "--yes"]).status === 0);
  strict.equal(fs.readFileSync(path.join(repo, "soma.txt"), "utf8"), "ok borda\n");
  strict.deepEqual(cli(["cleanup", "--repo", repo, "--merged", "--yes"]).body.cleaned.map((item) => [item.id, item.state]).sort(), [["mlh-a", "refused"], ["mlh-b", "delivered"]]);
});

test("best-of-n: com dois aprovados, o menor diff vem antes e o desempate é a revisão; sem nenhum, no_eligible_candidate", async () => {
  const { repo } = testedRepo("empate");
  const env = { ORCHESTRATOR_CODEX_BIN: writeScriptFake(), ORCHESTRATOR_CURSOR_BIN: writeScriptFake(),
    FAKE_FILES: JSON.stringify({ "soma.txt": "ok\num\ndois\n" }), FAKE_FILES_CURSOR: JSON.stringify({ "soma.txt": "ok\n" }) };
  const contract = (id) => ({ id, executor: undefined, candidates: ["codex:gpt-6.2-sol", "cursor:composer-2.5"], allowed_paths: ["soma.txt"], acceptance: [["sh", "tests/visivel.sh"]] });
  const done = run(["run", "--repo", repo, "--approved", approve(repo, contract("emp"), env)], env);
  strict.deepEqual(done.body.ranking.map((item) => [item.run, item.lines]), [["emp-b", 1], ["emp-a", 3]]);
  strict.deepEqual(commandsOf(done.body), ["emp-b", "emp-a"].map((id) => command(repo, "review", `--run ${id}`)));
  const gate = gateFile("empate");
  const none = { ...env, FAKE_FILES: JSON.stringify({ "soma.txt": "x\n" }), FAKE_FILES_CURSOR: "" , FAKE_GATE: gate };
  cli(["run", "--repo", repo, "--approved", approve(repo, contract("nen"), none)], none);
  await until(() => cli(["status", "--repo", repo, "--group", "nen"]).body.runs.every((item) => item.phase === "execute"), "execução");
  cli(["cancel", "--repo", repo, "--run", "nen-a"]);
  fs.writeFileSync(gate, "");
  const failed = cli(["wait", "--repo", repo, "--group", "nen"]);
  assert(failed.status === 8 && failed.body.error === "no_eligible_candidate" && failed.body.ranking[0].error === "cancelled", JSON.stringify(failed.body));
});

test("best-of-n: não aceita com outro candidato rodando, e o plan recusa candidates inválido ou sem saldo", async () => {
  const { repo } = testedRepo("grupo-regras");
  const gate = gateFile("grupo-regras");
  const slow = path.join(scratch, "fake-cursor-lento.mjs");
  fs.writeFileSync(slow, fs.readFileSync(writeScriptFake(), "utf8").replaceAll("FAKE_GATE", "FAKE_GATE_CURSOR"), { mode: 0o755 });
  const env = { ORCHESTRATOR_CODEX_BIN: writeScriptFake(), ORCHESTRATOR_CURSOR_BIN: slow, FAKE_GATE_CURSOR: gate, FAKE_FILES: JSON.stringify({ "soma.txt": "ok\n" }) };
  const base = { id: "grr", executor: undefined, candidates: ["codex", "cursor"], allowed_paths: ["soma.txt"], acceptance: [["sh", "tests/visivel.sh"]] };
  const refused = (extra) => cli(["plan", "--repo", repo, "--task", task(repo, { ...base, ...extra })], env);
  for (const extra of [{ candidates: ["codex"] }, { candidates: ["codex", "codex"] }, { executor: "codex" }]) {
    const { error, field } = refused(extra).body;
    assert(error === "invalid_contract" && field === "candidates", `${JSON.stringify(extra)}: ${error} ${field}`);
  }
  assert(refused({ max_attempts: 1 }).body.error === "cap_reached");
  cli(["run", "--repo", repo, "--approved", approve(repo, base, env)], env);
  assert(cli(["wait", "--repo", repo, "--run", "grr-a"]).status === 0);
  const early = decide(["--repo", repo, "--run", "grr-a", "--accepted", "yes"]);
  assert(early.body.error === "group_still_running" && commandsOf(early.body).includes(command(repo, "cancel", "--run grr-b")), JSON.stringify(early.body));
  fs.writeFileSync(gate, "");
  assert(cli(["wait", "--repo", repo, "--group", "grr"]).status === 0);
  assert(decide(["--repo", repo, "--run", "grr-a", "--accepted", "yes"]).status === 0);
});

test("cancel --group encerra todos os candidatos que ainda rodam e deixa o que já terminou", async () => {
  const { repo } = testedRepo("cancela-grupo");
  const gate = gateFile("cancela-grupo");
  const env = { ORCHESTRATOR_CODEX_BIN: writeScriptFake(), ORCHESTRATOR_CURSOR_BIN: writeScriptFake(), FAKE_GATE: gate, FAKE_FILES: JSON.stringify({ "soma.txt": "ok\n" }) };
  const contract = (id) => ({ id, executor: undefined, candidates: ["codex", "cursor"], allowed_paths: ["soma.txt"], acceptance: [["sh", "tests/visivel.sh"]] });
  const running = (group) => until(() => cli(["status", "--repo", repo, "--group", group]).body.runs.every((item) => item.phase === "execute"), "candidatos em execução");
  cli(["run", "--repo", repo, "--approved", approve(repo, contract("cgr"), env)], env);
  await running("cgr");
  const pids = ["cgr-a", "cgr-b"].map((id) => supervisorOf(id).pid);
  const cancelled = cli(["cancel", "--repo", repo, "--group", "cgr"]);
  assert(cancelled.status === 0 && cancelled.body.group === "cgr" && cancelled.body.done, JSON.stringify(cancelled.body));
  strict.deepEqual(cancelled.body.cancelled, ["cgr-a", "cgr-b"]);
  strict.deepEqual(cancelled.body.runs.map((item) => item.status), ["cancelled", "cancelled"]);
  await until(() => !pids.some(alive), "fim dos supervisores");
  assert(cli(["cancel", "--repo", repo, "--group", "cgr"]).body.error === "group_not_running");
  assert(cli(["cancel", "--repo", repo, "--group", "nao-existe"]).body.error === "group_not_found");
  assert(cli(["cancel", "--repo", repo, "--group", "cgr", "--run", "cgr-a"]).body.error === "invalid_arguments");
  // Só o que ainda roda é encerrado: o candidato já cancelado sozinho não entra na lista.
  cli(["run", "--repo", repo, "--approved", approve(repo, contract("cgp"), env)], env);
  await running("cgp");
  assert(cli(["cancel", "--repo", repo, "--run", "cgp-a"]).status === 0);
  strict.deepEqual(cli(["cancel", "--repo", repo, "--group", "cgp"]).body.cancelled, ["cgp-b"]);
});

test("arquivo citado num critério e criado pelo executor numa pasta permitida não reprova; alterar ou remover um da base, sim", () => {
  const { repo } = testedRepo("criado");
  const env = { ORCHESTRATOR_CODEX_BIN: writeScriptFake() };
  const files = (value) => ({ ...env, FAKE_FILES: JSON.stringify(value) });
  const contract = { allowed_paths: ["soma.txt", "tests/"], acceptance: [["sh", "tests/novo.sh"]] };
  const planned = cli(["plan", "--repo", repo, "--task", task(repo, { id: "cri", ...contract })], env);
  assert(!(planned.body.warnings || []).some((item) => item.code === "acceptance_file_not_listed"), JSON.stringify(planned.body.warnings));
  const created = run(["run", "--repo", repo, "--approved", planned.body.plan_id], files({ "soma.txt": "ok\n", "tests/novo.sh": "grep -q ok soma.txt\n" }));
  assert(created.status === 0 && created.body.run.status === "verified", JSON.stringify(created.body));
  // Remover da base um arquivo citado reprova, com o caminho exato no amend sugerido.
  const both = { ...contract, acceptance: [["sh", "tests/novo.sh"], ["sh", "tests/visivel.sh"]] };
  const kept = run(["run", "--repo", repo, "--approved", approve(repo, { id: "cri-rem", task_key: "cri-rem", ...both }, env)], files({ "soma.txt": "ok\n", "tests/novo.sh": "true\n" }));
  assert(kept.status === 0, JSON.stringify(kept.body));
  fs.rmSync(path.join(kept.body.run.worktree, "tests", "visivel.sh"));
  const removed = cli(["verify", "--repo", repo, "--run", "cri-rem"]);
  assert(removed.body.error === "acceptance_tampered", JSON.stringify(removed.body));
  strict.deepEqual(removed.body.files, ["tests/visivel.sh"]);
  strict.deepEqual(commandsOf(removed.body), [command(repo, "run", "--run cri-rem"), command(repo, "amend", "--run cri-rem --allow-path tests/visivel.sh")]);
});

test("arquivo de critério criado pelo executor: o plan avisa antes e verify, wait e status, depois", () => {
  const { repo, source } = testedRepo("autoria");
  const env = { ORCHESTRATOR_CODEX_BIN: writeScriptFake(), FAKE_FILES: JSON.stringify({ "soma.txt": "ok borda\n", "tests/novo.sh": "grep -q ok soma.txt\n" }) };
  const contract = { allowed_paths: ["soma.txt", "tests/"], acceptance: [["sh", "./tests/novo.sh"], ["sh", "-c", "sh tests/novo.sh && sh tests/visivel.sh; ls tests/*.sh tests/"]] };
  const find = (result, code) => (result.body.warnings || []).filter((item) => item.code === code);
  const plan = (extra) => cli(["plan", "--repo", repo, "--task", task(repo, { ...contract, ...extra })], env);
  for (const risk of ["normal", "high"]) {
    const id = `aut-${risk}`;
    const planned = plan({ id, risk });
    const [missing] = find(planned, "acceptance_file_missing");
    strict.deepEqual(missing?.paths, ["tests/novo.sh"]);
    const done = run(["run", "--repo", repo, "--approved", planned.body.plan_id], env);
    assert(done.status === 0, JSON.stringify(done.body));
    for (const result of [done, ...["wait", "status", "verify"].map((name) => cli([name, "--repo", repo, "--run", id]))]) {
      const warnings = find(result, "acceptance_authored_by_executor");
      assert(warnings.length === 1, JSON.stringify(result.body.warnings));
      strict.deepEqual(warnings[0].paths, ["tests/novo.sh"]);
      for (const { message } of [missing, warnings[0]]) strict.equal(/tests\.hidden ou tests\.visible/.test(message), risk === "high");
    }
  }
  // Arquivo que já está na base, ou alvo de um teste oculto, não gera aviso.
  const base = plan({ id: "aut-base", acceptance: [["sh", "tests/visivel.sh"]] });
  strict.deepEqual(find(base, "acceptance_file_missing"), []);
  const hidden = plan({ id: "aut-oculto", tests: { hidden: [{ source, target: "tests/novo.sh" }] } });
  strict.deepEqual(find(hidden, "acceptance_file_missing"), []);
  const covered = run(["run", "--repo", repo, "--approved", hidden.body.plan_id], env);
  assert(covered.status === 0, JSON.stringify(covered.body));
  strict.deepEqual(find(covered, "acceptance_authored_by_executor"), []);
});

test("trocar por uma pasta o link, o submódulo ou o arquivo da base que está no caminho de um critério reprova", () => {
  const { repo } = testedRepo("ancestral");
  fs.symlinkSync("tests", path.join(repo, "atalho"));
  fs.writeFileSync(path.join(repo, "arquivo"), "x\n");
  fs.mkdirSync(path.join(repo, "modulo"));
  git(repo, ["add", "-A"]);
  git(repo, ["update-index", "--add", "--cacheinfo", `160000,${git(repo, ["rev-parse", "HEAD"])},modulo`]);
  git(repo, ["commit", "-m", "ancestrais"]);
  const env = { ORCHESTRATOR_CODEX_BIN: writeScriptFake(), FAKE_FILES: JSON.stringify({ "soma.txt": "ok\n" }) };
  const names = ["arquivo", "atalho", "modulo"];
  const contract = { id: "anc", allowed_paths: ["soma.txt", ...names.map((name) => `${name}/`)], acceptance: [["sh", "-c", names.map((name) => `if [ -f ${name}/a.sh ]; then sh ${name}/a.sh; fi`).join("; ")]] };
  const planned = cli(["plan", "--repo", repo, "--task", task(repo, contract)], env);
  strict.deepEqual(planned.body.warnings.find((item) => item.code === "acceptance_file_not_listed")?.paths, names);
  assert(!planned.body.warnings.some((item) => item.code === "acceptance_file_missing"), JSON.stringify(planned.body.warnings));
  const done = run(["run", "--repo", repo, "--approved", planned.body.plan_id], env);
  assert(done.status === 0, JSON.stringify(done.body));
  const at = (...parts) => path.join(done.body.run.worktree, ...parts);
  const restore = { arquivo: () => fs.writeFileSync(at("arquivo"), "x\n"), atalho: () => fs.symlinkSync("tests", at("atalho")), modulo: () => fs.mkdirSync(at("modulo")) };
  const verify = () => cli(["verify", "--repo", repo, "--run", "anc"]);
  for (const name of names) {
    fs.rmSync(at(name), { recursive: true });
    fs.mkdirSync(at(name));
    fs.writeFileSync(at(name, "a.sh"), "true\n");
    // O git só vê o que está num submódulo pelo commit dele.
    if (name === "modulo") {
      git(at(name), ["init", "-q"]);
      git(at(name), ["add", "-A"]);
      git(at(name), ["commit", "-q", "-m", "outro"]);
    }
    const result = verify();
    strict.equal(result.body.error, "acceptance_tampered", `${name}: ${JSON.stringify(result.body)}`);
    strict.deepEqual(result.body.files, name === "modulo" ? [name] : [name, `${name}/a.sh`]);
    fs.rmSync(at(name), { recursive: true });
    restore[name]();
    strict.equal(verify().status, 0);
  }
  fs.rmSync(at("atalho"));
  fs.symlinkSync("outra", at("atalho"));
  strict.deepEqual(verify().body.files, ["atalho"]);
});

test("o comando de next_action roda como está, de outra pasta e com espaço no caminho do repositório", () => {
  const repo = makeRepo("pasta com espaço");
  const env = { ORCHESTRATOR_CODEX_BIN: writeFake("ok"), FAKE_MODE: "ok" };
  const planned = cli(["plan", "--repo", repo, "--task", task(repo, { id: "copia" })], env);
  const shell = (line) => {
    const result = spawnSync("/bin/sh", ["-c", line.replace(/^regente /, '"$NODE" "$DISPATCH" ')], { cwd: scratch, encoding: "utf8", env: { ...dispatchEnv(env), NODE: process.execPath, DISPATCH: dispatch } });
    return JSON.parse(result.stdout);
  };
  const started = shell(planned.body.next_action.command);
  assert(started.ok && started.run === "copia", JSON.stringify(started));
  const done = shell(started.next_action.command);
  assert(done.ok && done.run.status === "verified", JSON.stringify(done));
  const accepted = shell(done.next_action[0].command);
  assert(accepted.ok && accepted.next_action.command.startsWith("regente deliver "), JSON.stringify(accepted));
});

test("arquivo de entrada ausente, JSON inválido, pasta fora do git e job desconhecido têm código próprio", () => {
  const repo = makeRepo("entradas");
  const missing = cli(["plan", "--repo", repo, "--task", path.join(scratch, "nao-existe.json")]);
  assert(missing.body.error === "invalid_arguments" && missing.body.flag === "--task", JSON.stringify(missing.body));
  strict.equal(cli(["plan", "--repo", repo, "--task", "-"], {}, "{quebrado").body.error, "invalid_contract");
  strict.equal(cli(["plan", "--repo", repo, "--task", "-"], {}, "null").body.error, "invalid_contract");
  strict.equal(cli(["status", "--job", "nao-existe"]).body.error, "job_not_found");
  strict.equal(cli(["doctor", "--repo", scratch]).body.error, "not_a_repository");
});

test("nenhum supervisor fica vivo depois dos testes", () => {
  strict.deepEqual(supervisors().filter((job) => job.state === "running" && alive(job.pid)).map((job) => job.id), []);
});
