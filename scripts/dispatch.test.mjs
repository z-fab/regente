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

const dispatch = path.join(path.dirname(fileURLToPath(import.meta.url)), "dispatch.mjs");
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "regente-dispatch-"));

after(() => fs.rmSync(scratch, { recursive: true, force: true }));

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
    PATH: "/usr/bin:/bin",
    CODEX_THREAD_ID: "", CODEX_SESSION_ID: "", CLAUDECODE: "", CURSOR_AGENT: "", CURSOR_TRACE_ID: "", AGY_AGENT: "", ANTIGRAVITY_AGENT: "",
    ...env,
  };
}

function run(args, env = {}, input) {
  if (args[0] === "prepare" && args.includes("--task")) {
    const plan = run(["plan", ...args.slice(1)], env);
    if (plan.status) return plan;
    args = ["prepare", "--repo", args[2], "--approved", plan.body.plan_id];
  }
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
  return { status: result.status, body };
}

function task(repo, extra) {
  const file = path.join(scratch, `${extra.id}.json`);
  fs.writeFileSync(file, JSON.stringify({
    id: extra.id,
    executor: "codex",
    isolation: "worktree",
    base_sha: "HEAD",
    brief: "Faça o ajuste local",
    allowed_paths: ["from-executor.txt", "feito.txt", "parcial.txt", "from-claude.txt"],
    acceptance: [["test", "-f", "README.md"]],
    timeout_sec: 30,
    repo,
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
if (args.includes("-o") && process.env.FAKE_MODE !== "empty") fs.writeFileSync(args[args.indexOf("-o") + 1], "resposta do codex\\n");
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

import strict from "node:assert/strict";

test("ask textual isola o diretório e desliga ferramentas, MCP e hooks", () => {
  const bin = path.join(scratch, "text-fake.mjs");
  const capture = path.join(scratch, "text-capture");
  fs.writeFileSync(bin, `#!${process.execPath}
import fs from "node:fs";
fs.writeFileSync(process.env.FAKE_ARGS_OUT, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(),
  files: fs.readdirSync("."), input: fs.readFileSync(0, "utf8") }));
console.log(JSON.stringify({type:"result",is_error:false,result:"feito"}));`, { mode: 0o755 });
  const env = { ORCHESTRATOR_CLAUDE_BIN: bin, FAKE_ARGS_OUT: capture };
  const args = ["ask", "--text-only", "--repo", "/nao-existe", "--question", "-"];
  const result = run([...args, "--executor", "claude", "--model", "fable"], env, "Olá");
  strict.equal(result.status, 0, JSON.stringify(result.body));
  strict.equal(result.body.base, null);
  assert(run([...args, "--panel", "claude:fable,cursor:composer"], env, "Olá").status === 2);
  const seen = JSON.parse(fs.readFileSync(capture, "utf8"));
  strict.equal(seen.input, "Olá");
  strict.deepEqual(seen.files, []);
  assert(!fs.existsSync(seen.cwd));
  for (const flag of ["--tools", "--setting-sources"]) strict.equal(seen.args[seen.args.indexOf(flag) + 1], "");
  for (const flag of ["--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence", '{"disableAllHooks":true}']) assert(seen.args.includes(flag));
  for (const option of [["--executor", "cursor"], ["--base", "HEAD"], ["--attach", "file"]]) {
    strict.notEqual(run([...args, ...option], env, "Olá").status, 0);
  }
});

test("ask --check valida antes de rodar e mostra executor, modelo e esforço", () => {
  const repo = makeRepo("ask-check");
  const logs = () => fs.existsSync(path.join(scratch, "state")) ? JSON.stringify(fs.readdirSync(path.join(scratch, "state"), { recursive: true }).filter((f) => /asks\/ask-/.test(String(f)))) : "[]";
  const before = logs();
  const env = { ORCHESTRATOR_CODEX_BIN: writeFake("ok") };
  const bad = run(["ask", "--repo", repo, "--panel", "codex:gpt-6.2-astra,cursor:grok-4.7", "--text-only", "--question", "-", "--check"], env, "Qual?");
  assert(bad.status === 2 && /sem --text-only/.test(bad.body.error), JSON.stringify(bad.body));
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
  assert(visual.status === 2 && /only-attachments/.test(visual.body.error), JSON.stringify(visual.body));
  assert(!fs.existsSync(calls), "--check chamou o executor");
  assert(logs() === before, "--check rodou a consulta");
  assert(git(repo, ["worktree", "list"]).split("\n").length === 1, "--check criou worktree");
});

test("ask --text-only embute anexos de texto e recusa sensível, imagem e excesso", () => {
  const bin = path.join(scratch, "text-fake-anexo.mjs");
  const capture = path.join(scratch, "text-capture-anexo");
  fs.writeFileSync(bin, `#!${process.execPath}
import fs from "node:fs";
fs.writeFileSync(process.env.FAKE_ARGS_OUT, JSON.stringify({ input: fs.readFileSync(0, "utf8") }));
console.log(JSON.stringify({type:"result",is_error:false,result:"feito"}));`, { mode: 0o755 });
  const env = { ORCHESTRATOR_CLAUDE_BIN: bin, FAKE_ARGS_OUT: capture };
  const doc = path.join(scratch, "parecer.md");
  fs.writeFileSync(doc, "# Parecer\nUse cache local.\n");
  const args = ["ask", "--text-only", "--executor", "claude", "--model", "fable", "--question", "-"];
  const ok = run([...args, "--attach", doc], env, "O que acha do parecer?");
  strict.equal(ok.status, 0, JSON.stringify(ok.body));
  const input = JSON.parse(fs.readFileSync(capture, "utf8")).input;
  assert(input.startsWith("O que acha do parecer?") && input.includes("## Anexo: parecer.md") && input.includes("Use cache local."), input);
  const secret = path.join(scratch, ".env");
  fs.writeFileSync(secret, "TOKEN=1\n");
  const png = path.join(scratch, "tela-anexo.png");
  fs.writeFileSync(png, "png");
  const big = path.join(scratch, "grande.md");
  fs.writeFileSync(big, "x".repeat(210 * 1024));
  const disfarce = path.join(scratch, "parecer-link.md");
  fs.rmSync(disfarce, { force: true });
  fs.symlinkSync(secret, disfarce);
  const upper = path.join(scratch, "caixa");
  fs.mkdirSync(upper, { recursive: true });
  fs.writeFileSync(path.join(upper, ".ENV"), "TOKEN=1\n");
  for (const [file, why] of [[secret, /sensível/], [disfarce, /sensível/], [path.join(upper, ".ENV"), /sensível/], [png, /texto/], [big, /KB/]]) {
    const refused = run([...args, "--attach", file], env, "Olá");
    assert(refused.status === 2 && why.test(refused.body.error), JSON.stringify(refused.body));
  }
});

test("Claude dentro do Claude Code: ask e painel devolvem o prompt para a ferramenta Agent", () => {
  const doc = path.join(scratch, "contexto.md");
  fs.writeFileSync(doc, "Contexto do brain.\n");
  const single = run(["ask", "--text-only", "--executor", "claude", "--model", "fable", "--question", "-", "--attach", doc], { CLAUDECODE: "1" }, "Qual a melhor abordagem?");
  assert(single.status === 0 && single.body.answer_ok === false && single.body.handoff?.via === "agent_tool", JSON.stringify(single.body));
  const prompt = fs.readFileSync(single.body.handoff.prompt_file, "utf8");
  assert(prompt.includes("Qual a melhor abordagem?") && prompt.includes("Contexto do brain."), prompt);
  assert(/Agent/.test(single.body.next_action) && /fable/.test(single.body.next_action), single.body.next_action);
  const repo = makeRepo("ask-handoff");
  const panel = run(["ask", "--repo", repo, "--panel", "claude:opus,codex:gpt-6.2-sol", "--question", "-"], { CLAUDECODE: "1", ORCHESTRATOR_CODEX_BIN: writeFake("ok"), FAKE_MODE: "ok" }, "Qual?");
  assert(panel.status === 0, JSON.stringify(panel.body));
  const [claude, codex] = panel.body.answers;
  assert(claude.handoff?.prompt_file && fs.existsSync(claude.handoff.prompt_file) && !claude.error, JSON.stringify(claude));
  assert(codex.answer_ok && fs.existsSync(codex.answer_file), JSON.stringify(codex));
  assert(/Agent/.test(panel.body.next_action), panel.body.next_action);
  const sha = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["commit", "--allow-empty", "-m", "depois"]);
  const tela = path.join(scratch, "handoff-tela.png");
  fs.writeFileSync(tela, "png");
  const pinned = run(["ask", "--repo", repo, "--executor", "claude", "--model", "opus", "--base", sha, "--attach", tela, "--question", "-"], { CLAUDECODE: "1" }, "Qual?");
  assert(pinned.status === 0, JSON.stringify(pinned.body));
  const text = fs.readFileSync(pinned.body.handoff.prompt_file, "utf8");
  assert(text.includes(sha) && !text.includes(tela) && /handoffs\/anexos-[^/]+\/1-handoff-tela\.png/.test(text) && text.endsWith("Qual?"), text);
  assert(/commit indicado/.test(pinned.body.next_action), pinned.body.next_action);
  for (const extra of [[], ["--check"]]) {
    const shot = run(["ask", "--repo", repo, "--executor", "claude", "--shot", "http://127.0.0.1:9", "--question", "-", ...extra], { CLAUDECODE: "1" }, "Qual?");
    assert(shot.status === 2 && /shot/.test(shot.body.error), JSON.stringify(shot.body));
  }
  const checkValue = run(["ask", "--repo", repo, "--executor", "codex", "--question", "-", "--check", "true"], {}, "Qual?");
  assert(checkValue.status === 2 && /não recebe valor/.test(checkValue.body.error), JSON.stringify(checkValue.body));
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
  assert(refused.status === 2 && /pasta/.test(refused.body.error), JSON.stringify(refused.body));
  const linked = path.join(scratch, "painel-link");
  fs.mkdirSync(linked, { recursive: true });
  const alvo = path.join(scratch, "alvo-externo.txt");
  fs.writeFileSync(alvo, "original\n");
  fs.rmSync(path.join(linked, "codex-gpt-6.2-sol.md"), { force: true });
  fs.symlinkSync(alvo, path.join(linked, "codex-gpt-6.2-sol.md"));
  const viaLink = run(["ask", "--repo", repo, "--panel", "codex:gpt-6.2-astra,codex:gpt-6.2-sol", "--question", "-", "--out", linked], { ORCHESTRATOR_CODEX_BIN: writeFake("ok"), FAKE_MODE: "ok" }, "Qual?");
  assert(viaLink.status === 2 && /link/.test(viaLink.body.error), JSON.stringify(viaLink.body));
  assert(fs.readFileSync(alvo, "utf8") === "original\n", "seguiu o link");
});

test("models lista apelidos e o painel e --model resolvem astra e grok", () => {
  const codexHome = path.join(scratch, "codex-home");
  fs.mkdirSync(codexHome, { recursive: true });
  fs.writeFileSync(path.join(codexHome, "models_cache.json"), JSON.stringify({ models: [
    { slug: "gpt-6.2-astra", visibility: "list" }, { slug: "gpt-6.3-astra", visibility: "list" }, { slug: "gpt-6-astra", visibility: "list" },
    { slug: "gpt-6.2-sol", visibility: "list" }, { slug: "gpt-reserve", visibility: "hide" },
  ] }));
  const env = { ORCHESTRATOR_CURSOR_BIN: writeFake("ok"), ORCHESTRATOR_AGY_BIN: writeFake("agy"), ORCHESTRATOR_CODEX_BIN: writeFake("ok"), CODEX_HOME: codexHome };
  const listed = run(["models"], env);
  assert(listed.status === 0, JSON.stringify(listed.body));
  const find = (executor, alias) => listed.body.models.find((m) => m.executor === executor && m.alias === alias);
  const astras = listed.body.models.filter((m) => m.executor === "codex" && m.alias === "astra");
  assert(astras.length === 3 && astras.filter((m) => m.latest).map((m) => m.model).join() === "gpt-6.3-astra" && astras[0].source === "codex_cache", JSON.stringify(astras));
  assert(find("codex", "sol") && !listed.body.models.some((m) => m.model === "gpt-reserve"), JSON.stringify(listed.body.models));
  assert(find("cursor", "grok")?.model === "grok-4.7" && find("cursor", "composer")?.model === "composer-2.5", JSON.stringify(listed.body.models));
  assert(find("antigravity", "neon")?.model === "gemini-4-neon" && find("claude", "opus") && listed.body.effort_defaults.ask === "high", JSON.stringify(listed.body));
  const repo = makeRepo("alias");
  const panel = run(["ask", "--repo", repo, "--panel", "astra,grok", "--question", "-", "--check"], env, "Qual?");
  assert(panel.status === 0, JSON.stringify(panel.body));
  strict.deepEqual(panel.body.entries.map((e) => `${e.executor}:${e.model}:${e.effort}`), ["codex:gpt-6.3-astra:high", "cursor:grok-4.7:high"]);
  const single = run(["ask", "--repo", repo, "--model", "astra", "--effort", "low", "--question", "-", "--check"], env, "Qual?");
  assert(single.status === 0 && single.body.entries[0].executor === "codex" && single.body.entries[0].model === "gpt-6.3-astra" && single.body.entries[0].effort === "low", JSON.stringify(single.body));
  const scoped = run(["ask", "--repo", repo, "--executor", "codex", "--model", "astra", "--question", "-", "--check"], env, "Qual?");
  assert(scoped.status === 0 && scoped.body.entries[0].model === "gpt-6.3-astra", JSON.stringify(scoped.body));
  const unknown = run(["ask", "--repo", repo, "--panel", "astra,zeta", "--question", "-", "--check"], env, "Qual?");
  assert(unknown.status === 2 && /desconhecido/.test(unknown.body.error) && /grok/.test(unknown.body.error), JSON.stringify(unknown.body));
  const older = run(["ask", "--repo", repo, "--executor", "codex", "--model", "gpt-6.2-astra", "--question", "-", "--check"], env, "Qual?");
  assert(older.status === 0 && older.body.entries[0].model === "gpt-6.2-astra", JSON.stringify(older.body));
  const fallback = run(["models"], { ...env, CODEX_HOME: path.join(scratch, "sem-codex") });
  assert(fallback.body.models.some((m) => m.executor === "codex" && m.model === "gpt-6.3-astra" && m.source === "known"), JSON.stringify(fallback.body.models));
  const planned = run(["plan", "--repo", repo, "--task", task(repo, { id: "alias-plan", executor: undefined, model: "astra" })], env);
  assert(planned.status === 0 && planned.body.plan.executor === "codex" && planned.body.plan.model === "gpt-6.3-astra", JSON.stringify(planned.body));
});

test("context_files vai como cópia somente leitura fora da worktree, citada no prompt e fora do diff", () => {
  const repo = makeRepo("contexto");
  fs.mkdirSync(path.join(repo, ".kondo", "refs"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".kondo", "refs", "parecer.md"), "Parecer não commitado.\n");
  const fake = writeFake("ok");
  const input = path.join(scratch, "contexto-input.txt");
  const prepared = run(["prepare", "--repo", repo, "--task", task(repo, { id: "ctx-run", model: "gpt-6.2-sol", context_files: [".kondo/refs/"] })], { ORCHESTRATOR_CODEX_BIN: fake });
  assert(prepared.status === 0, JSON.stringify(prepared.body));
  const dir = prepared.body.run.context_dir;
  const copy = path.join(dir, ".kondo", "refs", "parecer.md");
  assert(fs.readFileSync(copy, "utf8") === "Parecer não commitado.\n" && (fs.statSync(copy).mode & 0o222) === 0, "cópia somente leitura");
  assert(!dir.startsWith(fs.realpathSync(prepared.body.run.worktree)) && !dir.startsWith(fs.realpathSync(repo)), dir);
  const started = run(["start", "--repo", repo, "--run", "ctx-run"], { ORCHESTRATOR_CODEX_BIN: fake, FAKE_MODE: "ok", FAKE_INPUT_OUT: input });
  assert(started.status === 0, JSON.stringify(started.body));
  assert(fs.readFileSync(input, "utf8").includes(dir), "o prompt não cita o contexto");
  strict.deepEqual(started.body.run.files_changed, ["A\tfrom-executor.txt"]);
  const secret = path.join(repo, "config.env");
  for (const [list, why] of [[["../fora"], /inválido/], [[".env"], /não existe|sensível/], [[".git/config"], /\.git/]]) {
    if (list[0] === ".env") fs.writeFileSync(path.join(repo, ".env"), "T=1\n");
    const r = run(["plan", "--repo", repo, "--task", task(repo, { id: "ctx-bad", context_files: list })]);
    assert(r.status === 2 && why.test(r.body.error), JSON.stringify([list, r.body]));
  }
  fs.symlinkSync(path.join(scratch, "fora-do-repo.txt"), path.join(repo, "link-fora.md"));
  fs.writeFileSync(path.join(scratch, "fora-do-repo.txt"), "x");
  const link = run(["plan", "--repo", repo, "--task", task(repo, { id: "ctx-link", context_files: ["link-fora.md"], allow_dirty_base: true })]);
  assert(link.status === 2 && /fora do repositório/.test(link.body.error), JSON.stringify(link.body));
  fs.writeFileSync(path.join(repo, "grande.bin"), Buffer.alloc(6 * 1024 * 1024));
  const big = run(["plan", "--repo", repo, "--task", task(repo, { id: "ctx-big", context_files: ["grande.bin"], allow_dirty_base: true })]);
  assert(big.status === 2 && /MB/.test(big.body.error), JSON.stringify(big.body));
  assert(!fs.existsSync(secret));
});

test("deliver --copy leva a entrega aceita ao checkout, mantém a guarda e o finish não pede commit", () => {
  const repo = makeRepo("entrega");
  const fake = writeFake("ok");
  const env = { ORCHESTRATOR_CODEX_BIN: fake };
  const prepared = run(["prepare", "--repo", repo, "--task", task(repo, { id: "dl-run", model: "gpt-6.2-sol" })], env);
  assert(prepared.status === 0, JSON.stringify(prepared.body));
  assert(run(["start", "--repo", repo, "--run", "dl-run"], { ...env, FAKE_MODE: "ok" }).status === 0);
  assert(run(["verify", "--repo", repo, "--run", "dl-run"]).status === 0);
  const early = run(["deliver", "--repo", repo, "--run", "dl-run", "--copy"]);
  assert(early.status === 8 && early.body.error === "verdict_required", JSON.stringify(early.body));
  assert(run(["verdict", "--repo", repo, "--run", "dl-run", "--accepted", "yes"]).status === 0);
  const preview = run(["deliver", "--repo", repo, "--run", "dl-run", "--copy"]);
  assert(preview.status === 0 && preview.body.applied === false && preview.body.files[0].rel === "from-executor.txt", JSON.stringify(preview.body));
  assert(!fs.existsSync(path.join(repo, "from-executor.txt")), "a prévia copiou");
  fs.writeFileSync(path.join(repo, "from-executor.txt"), "outro\n");
  const conflict = run(["deliver", "--repo", repo, "--run", "dl-run", "--copy", "--yes"]);
  assert(conflict.status !== 0 && fs.readFileSync(path.join(repo, "from-executor.txt"), "utf8") === "outro\n", JSON.stringify(conflict.body));
  fs.rmSync(path.join(repo, "from-executor.txt"));
  const done = run(["deliver", "--repo", repo, "--run", "dl-run", "--copy", "--yes"]);
  assert(done.status === 0 && done.body.applied, JSON.stringify(done.body));
  assert(fs.readFileSync(path.join(repo, "from-executor.txt"), "utf8") === "ok\n", "não copiou");
  const collected = run(["collect", "--repo", repo, "--run", "dl-run"]);
  assert(collected.status === 0 && collected.body.guard_ok, JSON.stringify(collected.body));
  const finished = run(["finish", "--repo", repo, "--run", "dl-run"]);
  assert(finished.status === 0 && finished.body.delivered?.mode === "copy", JSON.stringify(finished.body));
  assert(finished.body.cleanup?.safe && finished.body.cleanup.state === "delivered", JSON.stringify(finished.body.cleanup));
  // Mudou no checkout depois da entrega: a worktree guarda a versão entregue e não sai sozinha.
  fs.writeFileSync(path.join(repo, "from-executor.txt"), "editado depois\n");
  const kept = run(["cleanup", "--repo", repo, "--merged", "--yes"]);
  assert(kept.status === 0 && !kept.body.cleaned.length && fs.existsSync(prepared.body.run.worktree), JSON.stringify(kept.body));
  fs.writeFileSync(path.join(repo, "from-executor.txt"), "ok\n");
  const cleaned = run(["cleanup", "--repo", repo, "--merged", "--yes"]);
  assert(cleaned.status === 0 && cleaned.body.cleaned.some((c) => c.id === "dl-run" && c.state === "delivered"), JSON.stringify(cleaned.body));
  assert(!fs.existsSync(prepared.body.run.worktree) && fs.readFileSync(path.join(repo, "from-executor.txt"), "utf8") === "ok\n", "a faxina mexeu no checkout");
});

test("finish --cleanup remove worktree e branch de entrega integrada, e não remove sem entrega", () => {
  const repo = makeRepo("finish-faxina");
  const prepared = run(["prepare", "--repo", repo, "--task", task(repo, { id: "fx-run", executor: "claude", model: "sonnet" })]);
  assert(prepared.status === 0, JSON.stringify(prepared.body));
  const wt = prepared.body.run.worktree;
  run(["note-write", "--repo", repo, "--run", "fx-run"]);
  fs.writeFileSync(path.join(wt, "feito.txt"), "ok\n");
  git(wt, ["add", "feito.txt"]);
  git(wt, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "feito"]);
  const before = run(["finish", "--repo", repo, "--run", "fx-run", "--accepted", "yes", "--cleanup"]);
  assert(before.status === 0 && !before.body.cleanup && fs.existsSync(wt), JSON.stringify(before.body));
  git(repo, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "merge", "--ff-only", "regente/fx-run"]);
  const done = run(["finish", "--repo", repo, "--run", "fx-run", "--cleanup"]);
  assert(done.status === 0 && done.body.cleanup?.done && done.body.cleanup.state === "merged", JSON.stringify(done.body));
  assert(!fs.existsSync(wt) && !git(repo, ["branch", "--list", "regente/fx-run"]), "worktree ou branch ficou");
});

test("deliver --copy não sobrescreve arquivo ignorado, e a faxina não descarta mudança só no índice", () => {
  const repo = makeRepo("entrega-ignorado");
  fs.writeFileSync(path.join(repo, ".gitignore"), "local.txt\n");
  git(repo, ["add", ".gitignore"]);
  git(repo, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "ignore"]);
  fs.writeFileSync(path.join(repo, "local.txt"), "do usuário\n");
  const prepared = run(["prepare", "--repo", repo, "--task", task(repo, { id: "dli-run", executor: "claude", model: "sonnet", allowed_paths: [".gitignore", "local.txt", "novo.txt"] })]);
  assert(prepared.status === 0, JSON.stringify(prepared.body));
  const wt = prepared.body.run.worktree;
  run(["note-write", "--repo", repo, "--run", "dli-run"]);
  fs.writeFileSync(path.join(wt, ".gitignore"), "");
  fs.writeFileSync(path.join(wt, "local.txt"), "do executor\n");
  fs.writeFileSync(path.join(wt, "novo.txt"), "novo\n");
  assert(run(["verify", "--repo", repo, "--run", "dli-run"]).status === 0);
  assert(run(["verdict", "--repo", repo, "--run", "dli-run", "--accepted", "yes"]).status === 0);
  const conflict = run(["deliver", "--repo", repo, "--run", "dli-run", "--copy", "--yes"]);
  assert(conflict.status === 8 && conflict.body.error === "delivery_conflict" && /local\.txt/.test(conflict.body.next_action), JSON.stringify(conflict.body));
  assert(fs.readFileSync(path.join(repo, "local.txt"), "utf8") === "do usuário\n" && !fs.existsSync(path.join(repo, "novo.txt")));
  fs.writeFileSync(path.join(wt, ".gitignore"), "local.txt\n");
  fs.rmSync(path.join(wt, "local.txt"));
  assert(run(["verify", "--repo", repo, "--run", "dli-run"]).status === 0);
  assert(run(["verdict", "--repo", repo, "--run", "dli-run", "--accepted", "yes"]).status === 0);
  const done = run(["deliver", "--repo", repo, "--run", "dli-run", "--copy", "--yes"]);
  assert(done.status === 0 && done.body.delivered.head, JSON.stringify(done.body));
  assert(fs.readFileSync(path.join(repo, "local.txt"), "utf8") === "do usuário\n" && fs.readFileSync(path.join(repo, "novo.txt"), "utf8") === "novo\n");
  // Mudança só no índice da worktree: a faxina não limpa sozinha.
  fs.writeFileSync(path.join(wt, "novo.txt"), "no índice\n");
  git(wt, ["add", "novo.txt"]);
  fs.writeFileSync(path.join(wt, "novo.txt"), "novo\n");
  const kept = run(["cleanup", "--repo", repo, "--merged", "--yes"]);
  assert(kept.status === 0 && !kept.body.cleaned.some((c) => c.id === "dli-run") && fs.existsSync(wt), JSON.stringify(kept.body));
  git(wt, ["add", "novo.txt"]);
  // Arquivo entregue mudou no checkout: finish não declara a entrega intacta.
  fs.writeFileSync(path.join(repo, "novo.txt"), "editado\n");
  const changed = run(["finish", "--repo", repo, "--run", "dli-run"]);
  assert(changed.status === 8 && changed.body.error === "delivered_changed", JSON.stringify(changed.body));
});

test("a ciência do tolerado sobrevive ao retrato refeito pela entrega", () => {
  const repo = makeRepo("entrega-ciencia");
  const prepared = run(["prepare", "--repo", repo, "--task", task(repo, { id: "dlc-run", executor: "claude", model: "sonnet", allowed_paths: ["novo.txt"] })]);
  assert(prepared.status === 0, JSON.stringify(prepared.body));
  run(["note-write", "--repo", repo, "--run", "dlc-run"]);
  fs.writeFileSync(path.join(prepared.body.run.worktree, "novo.txt"), "novo\n");
  fs.mkdirSync(path.join(repo, ".kondo", "cards", "x"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".kondo", "cards", "x", "x.md"), "nota\n");
  assert(run(["verify", "--repo", repo, "--run", "dlc-run"]).status === 0);
  const asked = run(["verdict", "--repo", repo, "--run", "dlc-run", "--accepted", "yes"]);
  assert(asked.body.error === "tolerated_ack_required", JSON.stringify(asked.body));
  assert(run(["verdict", "--repo", repo, "--run", "dlc-run", "--accepted", "yes", "--tolerated", asked.body.tolerated_hash]).status === 0);
  const done = run(["deliver", "--repo", repo, "--run", "dlc-run", "--copy", "--yes"]);
  assert(done.status === 0, JSON.stringify(done.body));
  fs.writeFileSync(path.join(repo, ".kondo", "cards", "x", "x.md"), "forjada\n");
  const again = run(["finish", "--repo", repo, "--run", "dlc-run"]);
  const reacked = run(["verdict", "--repo", repo, "--run", "dlc-run", "--accepted", "yes"]);
  assert(again.body.error === "tolerated_ack_required", JSON.stringify(again.body));
  assert(reacked.body.error === "tolerated_ack_required" && reacked.body.tolerated_hash !== asked.body.tolerated_hash, JSON.stringify([again.body, reacked.body]));
});

test("faxina da entrega de arquivo versionado: limpa sem stage, segura com arquivo ignorado forçado no índice", () => {
  const repo = makeRepo("entrega-versionado");
  fs.writeFileSync(path.join(repo, ".gitignore"), "segredo.local\n");
  git(repo, ["add", ".gitignore"]);
  git(repo, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "ignore"]);
  const prepared = run(["prepare", "--repo", repo, "--task", task(repo, { id: "dlv-run", executor: "claude", model: "sonnet", allowed_paths: ["README.md"] })]);
  assert(prepared.status === 0, JSON.stringify(prepared.body));
  const wt = prepared.body.run.worktree;
  run(["note-write", "--repo", repo, "--run", "dlv-run"]);
  fs.writeFileSync(path.join(wt, "README.md"), "base\nmais\n");
  assert(run(["verify", "--repo", repo, "--run", "dlv-run"]).status === 0);
  assert(run(["verdict", "--repo", repo, "--run", "dlv-run", "--accepted", "yes"]).status === 0);
  assert(run(["deliver", "--repo", repo, "--run", "dlv-run", "--copy", "--yes"]).status === 0);
  fs.writeFileSync(path.join(wt, "segredo.local"), "só aqui\n");
  git(wt, ["add", "-f", "segredo.local"]);
  const kept = run(["cleanup", "--repo", repo, "--merged", "--yes"]);
  assert(!kept.body.cleaned.some((c) => c.id === "dlv-run") && fs.existsSync(wt), JSON.stringify(kept.body));
  git(wt, ["rm", "--cached", "-q", "segredo.local"]);
  const finished = run(["finish", "--repo", repo, "--run", "dlv-run", "--cleanup"]);
  assert(finished.status === 0 && finished.body.cleanup?.done && finished.body.cleanup.state === "delivered", JSON.stringify(finished.body));
  assert(!fs.existsSync(wt) && fs.readFileSync(path.join(repo, "README.md"), "utf8") === "base\nmais\n");
});

test("finish --tolerated sem --accepted grava a ciência sobre o veredito já aceito", () => {
  const repo = makeRepo("finish-ciencia");
  const prepared = run(["prepare", "--repo", repo, "--task", task(repo, { id: "fc-run", executor: "claude", model: "sonnet", allowed_paths: ["novo.txt"] })]);
  run(["note-write", "--repo", repo, "--run", "fc-run"]);
  fs.writeFileSync(path.join(prepared.body.run.worktree, "novo.txt"), "novo\n");
  assert(run(["verify", "--repo", repo, "--run", "fc-run"]).status === 0);
  assert(run(["verdict", "--repo", repo, "--run", "fc-run", "--accepted", "yes"]).status === 0);
  fs.mkdirSync(path.join(repo, ".kondo", "refs"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".kondo", "refs", "r.md"), "r\n");
  const asked = run(["finish", "--repo", repo, "--run", "fc-run"]);
  assert(asked.body.error === "tolerated_ack_required", JSON.stringify(asked.body));
  const given = run(["finish", "--repo", repo, "--run", "fc-run", "--tolerated", asked.body.tolerated_hash]);
  assert(given.body.error !== "tolerated_ack_required", JSON.stringify(given.body));
  const later = run(["finish", "--repo", repo, "--run", "fc-run"]);
  assert(later.body.error !== "tolerated_ack_required", JSON.stringify(later.body));
});

test("context_files recusa .git alcançado por link interno", () => {
  const repo = makeRepo("contexto-git");
  fs.symlinkSync(".git/config", path.join(repo, "notas.md"));
  const r = run(["plan", "--repo", repo, "--task", task(repo, { id: "ctx-git", context_files: ["notas.md"], allow_dirty_base: true })]);
  assert(r.status === 2 && /\.git/.test(r.body.error), JSON.stringify(r.body));
});

test("deliver --copy recusa remoção no diff", () => {
  const repo = makeRepo("entrega-remove");
  const prepared = run(["prepare", "--repo", repo, "--task", task(repo, { id: "dlr-run", executor: "claude", model: "sonnet", allowed_paths: ["README.md"], acceptance: [["test", "-d", "."]] })]);
  assert(prepared.status === 0, JSON.stringify(prepared.body));
  run(["note-write", "--repo", repo, "--run", "dlr-run"]);
  fs.rmSync(path.join(prepared.body.run.worktree, "README.md"));
  assert(run(["verify", "--repo", repo, "--run", "dlr-run"]).status === 0);
  assert(run(["verdict", "--repo", repo, "--run", "dlr-run", "--accepted", "yes"]).status === 0);
  const r = run(["deliver", "--repo", repo, "--run", "dlr-run", "--copy", "--yes"]);
  assert(r.status === 8 && r.body.error === "delivery_has_deletion", JSON.stringify(r.body));
  assert(fs.existsSync(path.join(repo, "README.md")));
});

test("plan recusa risk fora de normal e high", () => {
  const repo = makeRepo("risk");
  for (const risk of ["low", "medium", "critical", "alto"]) {
    const r = run(["plan", "--repo", repo, "--task", task(repo, { id: "risk-" + risk, risk })]);
    assert(r.status === 2 && /normal/.test(r.body.error) && /high/.test(r.body.error), JSON.stringify(r.body));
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
  assert(answers[0].guard_ok && answers[1].error, JSON.stringify(answers));
  strict.equal(answers[0].base.resolved_sha, sha);
});

test("prepara worktree limpa e não altera o checkout principal", () => {
  const repo = makeRepo("clean");
  const before = git(repo, ["status", "--porcelain=v1"]);
  const result = run(["prepare", "--repo", repo, "--task", task(repo, { id: "clean-run" })]);
  assert(result.status === 0, JSON.stringify(result.body));
  assert(result.body.run.base_sha.length === 40, "sha curto");
  assert(fs.existsSync(path.join(result.body.run.worktree, "README.md")), "worktree sem arquivo");
  assert(git(repo, ["status", "--porcelain=v1"]) === before, "checkout principal mudou");
});

test("recusa checkout sujo no escopo e aceita a base suja só com aviso", () => {
  const repo = makeRepo("dirty");
  fs.writeFileSync(path.join(repo, "feito.txt"), "local\n");
  const refused = run(["prepare", "--repo", repo, "--task", task(repo, { id: "dirty-run" })]);
  assert(refused.status === 2 && /feito\.txt/.test(refused.body.error), JSON.stringify(refused.body));
  const allowed = run(["prepare", "--repo", repo, "--task", task(repo, { id: "dirty-ok", allow_dirty_base: true })]);
  assert(allowed.status === 0, JSON.stringify(allowed.body));
  assert(allowed.body.warning, "sem aviso");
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
  const prepared = run(["prepare", "--repo", repo, "--task", task(repo, { id: "dirty-fora2" })]);
  assert(prepared.status === 0, JSON.stringify(prepared.body));
});

test("guard_tolerate: recusa caminho inválido ou que cruza allowed_paths; .kondo sai da tolerância quando está no escopo", () => {
  const repo = makeRepo("tolerate");
  for (const bad of [["../fora"], [".git"], ["/"], ["./"], ["/abs"], ["feito.txt"], ["sub/../x"]]) {
    const r = run(["plan", "--repo", repo, "--task", task(repo, { id: "tol-bad", guard_tolerate: bad })]);
    assert(r.status === 2 && /guard_tolerate/.test(r.body.error), JSON.stringify([bad, r.body]));
  }
  const ok = run(["plan", "--repo", repo, "--task", task(repo, { id: "tol-ok", guard_tolerate: ["notas"] })]);
  assert(ok.status === 0, JSON.stringify(ok.body));
  assert(JSON.stringify(ok.body.plan.guard_tolerate) === JSON.stringify([".kondo/cards/", ".kondo/refs/", ".kondo/.cache/", "notas/"]), JSON.stringify(ok.body.plan.guard_tolerate));
  const kondo = run(["plan", "--repo", repo, "--task", task(repo, { id: "tol-kondo", allowed_paths: [".kondo/cards/"] })]);
  assert(kondo.status === 0 && JSON.stringify(kondo.body.plan.guard_tolerate) === JSON.stringify([".kondo/refs/", ".kondo/.cache/"]), JSON.stringify(kondo.body));
});

test("recusa segredo, inplace sem confirmação e setup destrutivo", () => {
  const repo = makeRepo("guards");
  fs.writeFileSync(path.join(repo, ".env"), "TOKEN=1\n");
  const secret = run(["prepare", "--repo", repo, "--task", task(repo, {
    id: "secret",
    allow_dirty_base: true,
    setup: { link: [".env"] },
  })]);
  assert(secret.status === 2 && /sensível/.test(secret.body.error), JSON.stringify(secret.body));
  const inplace = run(["prepare", "--repo", repo, "--task", task(repo, { id: "inplace", isolation: "inplace" })]);
  assert(inplace.status === 2, JSON.stringify(inplace.body));
  const setup = run(["prepare", "--repo", repo, "--task", task(repo, {
    id: "setup",
    allow_dirty_base: true,
    setup: { command: "git push origin main" },
  })]);
  assert(setup.status === 2 && /destrutiva/.test(setup.body.error), JSON.stringify(setup.body));
});

test("executor grava na worktree, o hash inclui arquivo novo e o merge recusa mudança posterior", () => {
  const repo = makeRepo("hash");
  const fake = writeFake("ok");
  const prepared = run(["prepare", "--repo", repo, "--task", task(repo, { id: "hash-run", model: "gpt-6.2-sol", effort: "medium" })], {
    ORCHESTRATOR_CODEX_BIN: fake,
  });
  assert(prepared.status === 0, JSON.stringify(prepared.body));
  const started = run(["start", "--repo", repo, "--run", "hash-run"], { ORCHESTRATOR_CODEX_BIN: fake, FAKE_MODE: "ok" });
  assert(started.status === 0, JSON.stringify(started.body));
  assert(started.body.accepted === false, "exit 0 foi tratado como aceite");
  assert(started.body.run.session_id === "thr_test", JSON.stringify(started.body.run));
  assert(started.body.run.files_changed.some((line) => line.includes("from-executor.txt")), JSON.stringify(started.body.run.files_changed));
  const verified = run(["verify", "--repo", repo, "--run", "hash-run"]);
  assert(verified.status === 0, JSON.stringify(verified.body));
  const verdict = run(["verdict", "--repo", repo, "--run", "hash-run", "--accepted", "yes", "--notes", "testes locais"]);
  assert(verdict.status === 0, JSON.stringify(verdict.body));
  git(prepared.body.run.worktree, ["add", "from-executor.txt"]);
  git(prepared.body.run.worktree, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "executor"]);
  const ok = run(["merge-check", "--repo", repo, "--run", "hash-run"]);
  assert(ok.status === 0, JSON.stringify(ok.body));
  fs.writeFileSync(path.join(prepared.body.run.worktree, "from-executor.txt"), "mudou\n");
  const stale = run(["merge-check", "--repo", repo, "--run", "hash-run"]);
  assert(stale.status === 8, JSON.stringify(stale.body));
});

test("limite de uso não vira aceite e marca a cota", () => {
  const repo = makeRepo("limit");
  const fake = writeFake("limit");
  run(["prepare", "--repo", repo, "--task", task(repo, { id: "limit-run" })]);
  const started = run(["start", "--repo", repo, "--run", "limit-run"], { ORCHESTRATOR_CODEX_BIN: fake, FAKE_MODE: "limit" });
  assert(started.status === 4, JSON.stringify(started.body));
  assert(started.body.run.verdict === null, "limite ganhou parecer");
  assert(started.body.run.termination === "limited", JSON.stringify(started.body.run));
  const again = run(["start", "--repo", repo, "--run", "limit-run"], { ORCHESTRATOR_CODEX_BIN: fake, FAKE_MODE: "ok" });
  assert(again.status === 4 && again.body.error === "pool_limited", JSON.stringify(again.body));
});

test("sondagem explícita só libera cota estimada após sucesso", () => {
  const repo = makeRepo("estimated");
  const bin = { ORCHESTRATOR_CODEX_BIN: writeFake("ok") };
  const args = ["start", "--repo", repo, "--run", "estimated"];
  run(["prepare", "--repo", repo, "--task", task(repo, { id: "estimated" })]);
  const pools = path.join(scratch, "state", "pools.json");
  const set = assumed => fs.writeFileSync(pools, JSON.stringify({ codex: { status: "limited", assumed, until: "2099-01-01T00:00:00Z" } }));
  set(false);
  assert(run([...args, "--retry-quota"], bin).body.error === "pool_limited");
  set(true);
  assert(run(args, bin).body.error === "pool_limited");
  assert(run([...args, "--retry-quota"], { ...bin, FAKE_MODE: "unsupported" }).body.error === "model_not_in_plan");
  assert(run(args, bin).body.error === "pool_limited");
  assert(run([...args, "--retry-quota"], bin).status === 0);
  assert(JSON.parse(fs.readFileSync(pools)).codex.status === "available");
});

test("limite do codex que chega como evento JSON no stdout também fecha a cota", () => {
  const repo = makeRepo("limit-json");
  const fake = writeFake("limit-json");
  run(["prepare", "--repo", repo, "--task", task(repo, { id: "limit-json-run" })]);
  const started = run(["start", "--repo", repo, "--run", "limit-json-run"], { ORCHESTRATOR_CODEX_BIN: fake, FAKE_MODE: "limit-json" });
  assert(started.status === 4, JSON.stringify(started.body));
  assert(started.body.run.termination === "limited", JSON.stringify(started.body.run));
  const pools = JSON.parse(fs.readFileSync(path.join(scratch, "state", "pools.json"), "utf8"));
  assert(pools.codex.until === "2099-01-01T00:00:00.000Z" && pools.codex.assumed === false, JSON.stringify(pools));
});

test("executor que troca o .git da worktree não executa nada fora do sandbox", () => {
  const repo = makeRepo("hijack");
  const fake = writeFake("hijack");
  const marker = path.join(scratch, "hijack-marker");
  fs.rmSync(marker, { force: true });
  run(["prepare", "--repo", repo, "--task", task(repo, { id: "hijack-run" })]);
  const started = run(["start", "--repo", repo, "--run", "hijack-run"], { ORCHESTRATOR_CODEX_BIN: fake, FAKE_MODE: "hijack", FAKE_MARKER: marker });
  assert(started.status === 5 && started.body.run.status === "guard_failed", JSON.stringify(started.body));
  const collected = run(["collect", "--repo", repo, "--run", "hijack-run"]);
  assert(collected.status === 5, JSON.stringify(collected.body));
  const merge = run(["merge-check", "--repo", repo, "--run", "hijack-run"]);
  assert(merge.status !== 0, JSON.stringify(merge.body));
  assert(!fs.existsSync(marker), "o hook do executor rodou no git do dispatcher");
});

test("timeout mata a execução e o quinto write é recusado", () => {
  const repo = makeRepo("cap");
  const fake = writeFake("sleep");
  run(["prepare", "--repo", repo, "--task", task(repo, { id: "cap-run", timeout_sec: 1 })]);
  const repoHash = crypto.createHash("sha256").update(fs.realpathSync(repo)).digest("hex").slice(0, 16);
  const lockHash = crypto.createHash("sha256").update("cap-run").digest("hex");
  const claims = path.join(scratch, "state", `cap-${repoHash}`, `deadline-${lockHash}.lock.claims`);
  const held = path.join(claims, `${process.pid}-held`);
  fs.mkdirSync(held, { recursive: true });
  let timed;
  try {
    timed = run(["start", "--repo", repo, "--run", "cap-run"], { ORCHESTRATOR_CODEX_BIN: fake, FAKE_MODE: "sleep" });
  } finally {
    fs.rmdirSync(held);
  }
  assert(timed.status === 124, JSON.stringify(timed.body));
  assert(timed.body.run.termination === "timeout", JSON.stringify(timed.body.run));
  for (let i = timed.body.run.writes_used; i < 4; i += 1) {
    const charged = run(["start", "--repo", repo, "--run", "cap-run"], { ORCHESTRATOR_CODEX_BIN: fake, FAKE_MODE: "ok" });
    assert(charged.status === 0, JSON.stringify(charged.body));
  }
  const refused = run(["start", "--repo", repo, "--run", "cap-run"], { ORCHESTRATOR_CODEX_BIN: fake });
  assert(refused.status === 3, JSON.stringify(refused.body));
});

test("prorroga o mesmo processo silencioso sem cobrar outra tentativa", async (t) => {
  const repo = makeRepo("extend");
  const fake = writeFake("extend");
  const options = ["--repo", repo, "--run", "extend-run"];
  const prepared = run(["prepare", "--repo", repo, "--task", task(repo, { id: "extend-run", timeout_sec: 3 })]);
  assert(prepared.status === 0, JSON.stringify(prepared.body));

  const bin = path.join(scratch, "collect-race-bin");
  const gate = path.join(bin, "gate");
  fs.mkdirSync(bin, { recursive: true });
  fs.rmSync(gate, { force: true });
  fs.rmSync(`${gate}.ready`, { force: true });
  fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh
if [ "$1" = status ] && [ ! -e "$COLLECT_GATE.ready" ]; then
  touch "$COLLECT_GATE.ready"
  while [ ! -e "$COLLECT_GATE" ]; do sleep 0.05; done
fi
exec /usr/bin/git "$@"
`, { mode: 0o755 });
  const collecting = spawn(process.execPath, [dispatch, "collect", ...options], {
    env: dispatchEnv({ PATH: `${bin}:/usr/bin:/bin`, COLLECT_GATE: gate }),
  });
  t.after(() => {
    fs.writeFileSync(gate, "");
    collecting.kill();
  });
  let collectOutput = "";
  collecting.stdout.on("data", (data) => { collectOutput += data; });
  collecting.stderr.resume();
  const collected = once(collecting, "close");
  for (let attempt = 0; attempt < 40 && !fs.existsSync(`${gate}.ready`); attempt += 1) await delay(50);
  assert(fs.existsSync(`${gate}.ready`), "collect não chegou à leitura do diff");

  const child = spawn(process.execPath, [dispatch, "start", ...options], {
    env: dispatchEnv({ ORCHESTRATOR_CODEX_BIN: fake, FAKE_MODE: "sleep" }),
  });
  t.after(() => child.kill());
  let stdout = "";
  child.stdout.on("data", (data) => { stdout += data; });
  child.stderr.resume();
  const closed = once(child, "close");

  let before;
  for (let attempt = 0; attempt < 30; attempt += 1) {
    before = run(["status", ...options]).body;
    if (before.activity?.pid_alive) break;
    await delay(50);
  }
  assert(before.activity?.pid_alive, JSON.stringify(before));
  fs.writeFileSync(gate, "");
  const [collectCode] = await collected;
  assert(collectCode === 8 && JSON.parse(collectOutput).error === "run_changed_since_snapshot", collectOutput);
  const partial = run(["collect", ...options]);
  assert(partial.status === 0 && partial.body.partial && partial.body.run.pid === before.run.pid);
  assert(before.activity.logs.every((log) => log.last_output_at === null));
  const extension = run(["extend", ...options, "--seconds", "5"]);
  assert(extension.status === 0, JSON.stringify(extension.body));
  assert(extension.body.run.pid === before.run.pid);
  assert(extension.body.run.writes_used === 1);
  assert(Date.parse(extension.body.run.deadline_at) - Date.parse(before.run.deadline_at) === 5000);

  // Simula um collect que leu o run antes da extensão e gravou o diff depois.
  const repoHash = crypto.createHash("sha256").update(fs.realpathSync(repo)).digest("hex").slice(0, 16);
  const stateFile = path.join(scratch, "state", `extend-${repoHash}`, "runs", "extend-run.json");
  fs.writeFileSync(stateFile, JSON.stringify({ ...before.run, diff_hash: "collect-parcial" }));
  assert(run(["status", ...options]).body.run.deadline_at === extension.body.run.deadline_at);

  await delay(Math.max(0, Date.parse(before.run.deadline_at) - Date.now()) + 100);
  const after = run(["status", ...options]).body;
  assert(after.activity.pid_alive && after.run.pid === before.run.pid, JSON.stringify(after));
  assert(after.activity.logs.every((log) => log.last_output_at === null));
  const [code] = await closed;
  assert(code === 0, stdout);
  const completed = JSON.parse(stdout).run;
  assert(completed.deadline_at === extension.body.run.deadline_at);
  assert(completed.writes_used === 1 && completed.status === "completed");
  assert(run(["extend", ...options]).body.error === "run_not_extendable");
  fs.writeFileSync(stateFile.replace(/\.json$/, ".deadline"), "{");
  const listing = run(["status", "--repo", repo]);
  assert(listing.status === 0 && listing.body.runs.some((entry) => entry.id === "extend-run" && entry.deadline_error));
});

test("recolhe e aceita alterações de um run interrompido no teto de tentativas", () => {
  const repo = makeRepo("interrupted");
  const options = ["--repo", repo, "--run", "interrupted-run"];
  const prepared = run(["prepare", "--repo", repo, "--task", task(repo, { id: "interrupted-run" })]);
  assert(prepared.status === 0, JSON.stringify(prepared.body));
  const original = prepared.body.run;
  fs.writeFileSync(path.join(original.worktree, "parcial.txt"), "progresso\n");
  const stateFile = path.join(path.dirname(path.dirname(original.log_stdout)), "runs", "interrupted-run.json");
  fs.writeFileSync(stateFile, JSON.stringify({ ...original, status: "running", writes_used: 4, pid: null, dispatcher_pid: null }));
  const collected = run(["collect", ...options]);
  assert(collected.status === 0 && collected.body.run.status === "interrupted", JSON.stringify(collected.body));
  assert(collected.body.run.writes_used === 4 && collected.body.run.files_changed.includes("A\tparcial.txt"));
  assert(run(["verify", ...options]).status === 0);
  const decided = run(["verdict", ...options, "--accepted", "yes"]);
  assert(decided.status === 0 && decided.body.run.verdict.accepted, JSON.stringify(decided.body));
});

test("cursor ausente não conta como escrita e a guarda pega mudança no checkout principal", () => {
  const repo = makeRepo("guard");
  const prepared = run(["prepare", "--repo", repo, "--task", task(repo, { id: "guard-run", executor: "cursor", model: "composer-2.5" })]);
  assert(prepared.status === 0, JSON.stringify(prepared.body));
  const missing = run(["start", "--repo", repo, "--run", "guard-run"]);
  assert(missing.status === 6, JSON.stringify(missing.body));
  assert(missing.body.run.writes_used === 0, "ausência contou escrita");
  const snap = path.join(scratch, "guard-snap.json");
  run(["guard-snapshot", "--repo", repo, "--out", snap]);
  fs.writeFileSync(path.join(repo, "extra.txt"), "x\n");
  const check = run(["guard-check", "--repo", repo, "--snapshot", snap]);
  assert(check.status === 5, JSON.stringify(check.body));
});

test("cleanup preserva worktree suja até o descarte", () => {
  const repo = makeRepo("cleanup");
  const prepared = run(["prepare", "--repo", repo, "--task", task(repo, { id: "cleanup-run" })]);
  fs.writeFileSync(path.join(prepared.body.run.worktree, "pending.txt"), "pendente\n");
  const kept = run(["cleanup", "--repo", repo, "--run", "cleanup-run", "--yes"]);
  assert(kept.status === 2, JSON.stringify(kept.body));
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
  const result = run(["prepare", "--repo", repo, "--task", task(repo, { id: "lock-run" })]);
  assert(result.status === 2 && /andamento/.test(result.body.error), JSON.stringify(result.body));
  fs.utimesSync(path.join(dir, "prepare.lock"), 1, 1);
  const reused = run(["prepare", "--repo", repo, "--task", task(repo, { id: "reused" })]);
  assert(reused.status === 0, JSON.stringify(reused.body));
});

test("menção a limite no stdout não fecha a cota, e inplace não vira falha da guarda", () => {
  const repo = makeRepo("mention");
  const fake = writeFake("mention");
  run(["prepare", "--repo", repo, "--task", task(repo, { id: "mention-run" })]);
  const mentioned = run(["start", "--repo", repo, "--run", "mention-run"], { ORCHESTRATOR_CODEX_BIN: fake, FAKE_MODE: "mention" });
  assert(mentioned.status === 0, JSON.stringify(mentioned.body));
  assert(mentioned.body.run.termination === "completed", JSON.stringify(mentioned.body.run));
  const inplace = run(["prepare", "--repo", repo, "--task", task(repo, {
    id: "inplace-run",
    isolation: "inplace",
    confirm_inplace: true,
  })]);
  assert(inplace.status === 0, JSON.stringify(inplace.body));
  const started = run(["start", "--repo", repo, "--run", "inplace-run"], { ORCHESTRATOR_CODEX_BIN: fake, FAKE_MODE: "ok" });
  assert(started.status === 0, JSON.stringify(started.body));
  assert(started.body.guard_ok === true, JSON.stringify(started.body));
  assert(fs.existsSync(path.join(repo, "from-executor.txt")), "inplace não escreveu no checkout");
});

test("setup que falha remove a worktree e o teto vale entre runs da mesma tarefa", () => {
  const repo = makeRepo("shared");
  const broken = run(["prepare", "--repo", repo, "--task", task(repo, {
    id: "broken-setup",
    setup: { command: "exit 9" },
  })]);
  assert(broken.status === 2, JSON.stringify(broken.body));
  const old = run(["plan", "--repo", repo, "--task", task(repo, { id: "later", task_key: "shared-task" })]);
  assert(old.body.remaining === 4);
  const first = run(["prepare", "--repo", repo, "--task", task(repo, { id: "shared-a", task_key: "shared-task", executor: "claude" })]);
  assert(first.status === 0, JSON.stringify(first.body));
  for (let i = 0; i < 4; i += 1) {
    assert(run(["note-write", "--repo", repo, "--run", "shared-a"]).status === 0, `charge ${i}`);
  }
  const second = run(["plan", "--repo", repo, "--task", task(repo, { id: "shared-b", task_key: "shared-task", executor: "claude" })]);
  assert(second.status === 3 && second.body.remaining === 0 && second.body.error === "cap_reached", JSON.stringify(second.body));
  assert(run(["status", "--repo", repo, "--run", "shared-b"]).status !== 0);
  const refused = run(["run", "--repo", repo, "--approved", old.body.plan_id]);
  assert(refused.status === 3 && refused.body.error === "cap_reached", JSON.stringify(refused.body));
  assert(run(["status", "--repo", repo, "--run", "later"]).status !== 0);
  assert(!git(repo, ["branch", "--list", "regente/later"]));
  const worktrees = path.join(scratch, "state");
  const leftover = fs.readdirSync(worktrees, { recursive: true }).map(String).filter((name) => name.includes("broken-setup"));
  assert(leftover.length === 0, `worktree órfã: ${leftover.join(",")}`);
});

test("codex recebe --approve-for-me sem --sandbox, que o codex-cli recusa junto", () => {
  const repo = makeRepo("codex-args");
  const fake = writeFake("ok");
  const out = path.join(scratch, "codex-args.json");
  run(["prepare", "--repo", repo, "--task", task(repo, { id: "codex-args-run" })], { ORCHESTRATOR_CODEX_BIN: fake });
  const started = run(["start", "--repo", repo, "--run", "codex-args-run"], { ORCHESTRATOR_CODEX_BIN: fake, FAKE_MODE: "ok", FAKE_ARGS_OUT: out });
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
    run(["prepare", "--repo", repo, "--task", task(repo, { id, executor: "cursor", ...extra })], { ORCHESTRATOR_CURSOR_BIN: fake });
    const started = run(["start", "--repo", repo, "--run", id], { ORCHESTRATOR_CURSOR_BIN: fake, FAKE_MODE: "ok", FAKE_ARGS_OUT: out });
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

test("guarda só acompanha avanço exato aprovado, limpo e disjunto", () => {
  const repo = makeRepo("smart");
  const args = id => ["--repo", repo, "--run", id];
  const prepare = (id, file) => {
    const p = run(["prepare", "--repo", repo, "--task", task(repo, { id, executor: "claude", model: "sonnet", allowed_paths: [file] })]);
    assert(p.status === 0, JSON.stringify(p.body));
    return p.body.run.worktree;
  };
  const wt = prepare("origem", "foo.txt");
  prepare("separado", "bar.txt");
  prepare("sobreposto", "foo.txt");
  assert(run(["note-write", ...args("origem")]).status === 0, "note-write");
  fs.writeFileSync(path.join(wt, "foo.txt"), "foo");
  for (const cmd of [["verify"], ["verdict", "--accepted", "yes"]]) {
    const r = run([...cmd, ...args("origem")]);
    assert(r.status === 0, JSON.stringify(r.body));
  }
  git(wt, ["add", "foo.txt"]);
  git(wt, ["commit", "-m", "foo"]);
  const checked = run(["merge-check", ...args("origem")]);
  assert(checked.status === 0, JSON.stringify(checked.body));
  assert(!checked.body.authorized_at);
  assert(run(["merge-check", ...args("origem"), "--authorized", "errado"]).body.error === "approval_mismatch");
  assert(run(["merge-check", ...args("origem"), "--authorized", checked.body.result_sha]).body.authorized_at);
  git(repo, ["merge", "--ff-only", checked.body.result_sha]);
  const collect = id => run(["collect", ...args(id)]);
  fs.writeFileSync(path.join(repo, "local.txt"), "local");
  assert(collect("separado").body.guard?.reason === "main_modified", "mudança local");
  fs.unlinkSync(path.join(repo, "local.txt"));
  const clean = collect("separado");
  assert(clean.status === 0 && clean.body.run.guard_rebases?.at(-1).auto, JSON.stringify(clean.body));
  assert(collect("sobreposto").body.guard?.main.overlap?.includes("foo.txt"), "escopo sobreposto");
  git(repo, ["commit", "--allow-empty", "-m", "externo"]);
  assert(collect("separado").body.guard?.reason === "main_advanced", "commit desconhecido");
  assert(run(["guard-rebase", ...args("separado"), "--yes"]).status === 0, "confirmação manual");
});

test("log de ferramenta no checkout principal não reprova, e a guarda volta quando o checkout fica limpo", () => {
  const repo = makeRepo("artefatos");
  fs.mkdirSync(path.join(repo, ".playwright-mcp"));
  fs.writeFileSync(path.join(repo, ".playwright-mcp", "page-antigo.yml"), "x\n");
  const prepared = run(["prepare", "--repo", repo, "--task", task(repo, { id: "art-run", executor: "claude", model: "sonnet", guard_ignore: [".regente/logs"] })]);
  assert(prepared.status === 0, JSON.stringify(prepared.body));
  const wt = prepared.body.run.worktree;
  assert(run(["note-write", "--repo", repo, "--run", "art-run"]).status === 0, "note-write");
  fs.writeFileSync(path.join(wt, "feito.txt"), "ok\n");
  fs.writeFileSync(path.join(repo, ".playwright-mcp", "console-novo.log"), "log\n");
  fs.mkdirSync(path.join(repo, ".regente/logs"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".regente/logs", "x.txt"), "x\n");
  const clean = run(["collect", "--repo", repo, "--run", "art-run"]);
  assert(clean.status === 0 && clean.body.guard_ok === true, JSON.stringify(clean.body));

  fs.writeFileSync(path.join(repo, "fugiu.txt"), "escrita no main\n");
  const failed = run(["collect", "--repo", repo, "--run", "art-run"]);
  assert(run(["verdict", "--repo", repo, "--run", "art-run", "--accepted", "yes"]).body.error === "guard_failed");
  assert(failed.status === 5 && failed.body.run.status === "guard_failed", JSON.stringify(failed.body));
  assert(run(["merge-check", "--repo", repo, "--run", "art-run"]).body.error === "guard_failed", "merge passou com guarda falha");

  fs.rmSync(path.join(repo, "fugiu.txt"));
  assert(run(["merge-check", "--repo", repo, "--run", "art-run"]).body.error === "collect_pending", "merge sem collect");
  const back = run(["collect", "--repo", repo, "--run", "art-run"]);
  // O handoff do note-write foi fechado pela primeira coleta: a guarda volta ao estado "completed".
  assert(back.status === 0 && back.body.run.status === "completed" && back.body.run.guard_recovered_at, JSON.stringify(back.body.run));
  assert(back.body.run.guard_failed_at, "perdeu o registro da falha");
  assert(run(["verify", "--repo", repo, "--run", "art-run"]).status === 0);
  assert(run(["verdict", "--repo", repo, "--run", "art-run", "--accepted", "yes"]).status === 0, "verdict");
  git(wt, ["add", "feito.txt"]);
  git(wt, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "feito"]);
  const ok = run(["merge-check", "--repo", repo, "--run", "art-run"]);
  assert(ok.status === 0 && ok.body.ok_to_merge, JSON.stringify(ok.body));
});

test("guarda tolera o .kondo do coordenador, lista o que tolerou e mantém a verificação; escrita em código continua reprovando", () => {
  const repo = makeRepo("tolera");
  fs.mkdirSync(path.join(repo, ".kondo", "cards", "x"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".kondo", "cards", "x", "x.md"), "card\n");
  git(repo, ["add", ".kondo"]);
  git(repo, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "kondo"]);
  const prepared = run(["prepare", "--repo", repo, "--task", task(repo, { id: "tol-run", executor: "claude", model: "sonnet" })]);
  assert(prepared.status === 0, JSON.stringify(prepared.body));
  const wt = prepared.body.run.worktree;
  assert(run(["note-write", "--repo", repo, "--run", "tol-run"]).status === 0, "note-write");
  fs.writeFileSync(path.join(wt, "feito.txt"), "ok\n");
  const verified = run(["verify", "--repo", repo, "--run", "tol-run"]);
  assert(verified.status === 0, JSON.stringify(verified.body));
  // O coordenador grava uma nota no cartão e uma ref nova enquanto revisa.
  fs.appendFileSync(path.join(repo, ".kondo", "cards", "x", "x.md"), "- nota\n");
  fs.mkdirSync(path.join(repo, ".kondo", "refs"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".kondo", "refs", "pesquisa.md"), "x\n");
  const collected = run(["collect", "--repo", repo, "--run", "tol-run"]);
  assert(collected.status === 0 && collected.body.guard_ok === true, JSON.stringify(collected.body));
  assert(JSON.stringify(collected.body.main_tolerated.sort()) === JSON.stringify([".kondo/cards/x/x.md", ".kondo/refs/pesquisa.md"]), JSON.stringify(collected.body.main_tolerated));
  assert(collected.body.run.verification?.passed, "a verificação foi zerada");
  assert(collected.body.run.main_tolerated?.length === 2, "run sem main_tolerated");
  // O aceite exige ciência do que foi tolerado, presa ao conteúdo.
  const asked = run(["verdict", "--repo", repo, "--run", "tol-run", "--accepted", "yes"]);
  assert(asked.status === 8 && asked.body.error === "tolerated_ack_required" && asked.body.main_tolerated.length === 2, JSON.stringify(asked.body));
  const wrong = run(["verdict", "--repo", repo, "--run", "tol-run", "--accepted", "yes", "--tolerated", "0".repeat(64)]);
  assert(wrong.body.error === "tolerated_ack_required", JSON.stringify(wrong.body));
  const verdict = run(["verdict", "--repo", repo, "--run", "tol-run", "--accepted", "yes", "--tolerated", asked.body.tolerated_hash]);
  assert(verdict.status === 0, JSON.stringify(verdict.body));
  git(prepared.body.run.worktree, ["add", "feito.txt"]);
  git(prepared.body.run.worktree, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "feito"]);
  assert(run(["merge-check", "--repo", repo, "--run", "tol-run"]).status === 0, "merge-check com ciência");
  // A mudança tolerada mudou depois da ciência: pede de novo.
  fs.appendFileSync(path.join(repo, ".kondo", "refs", "pesquisa.md"), "mais\n");
  const again = run(["merge-check", "--repo", repo, "--run", "tol-run"]);
  assert(again.status === 8 && again.body.error === "tolerated_ack_required" && again.body.tolerated_hash !== asked.body.tolerated_hash, JSON.stringify(again.body));
  const refinished = run(["finish", "--repo", repo, "--run", "tol-run", "--accepted", "yes", "--tolerated", again.body.tolerated_hash]);
  assert(refinished.status === 0 && refinished.body.ok_to_merge, JSON.stringify(refinished.body));
  // Escrita do executor em código do principal, dentro e fora do escopo, continua reprovando.
  for (const file of ["feito.txt", "outro.js"]) {
    fs.writeFileSync(path.join(repo, file), "escrita no main\n");
    const failed = run(["collect", "--repo", repo, "--run", "tol-run"]);
    assert(failed.status === 5 && failed.body.error === "guard_failed" && failed.body.guard.main.added.includes(file), JSON.stringify([file, failed.body.guard?.main]));
    fs.rmSync(path.join(repo, file));
  }
  // Regras do projeto no .kondo continuam vigiadas, e um prefixo parecido não é tolerado.
  for (const file of [".kondo/project/rules.md", ".kondo/README.md", ".kondox/cards/x.md", ".KONDO-novo/cards/x.md"]) {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), "regra nova\n");
    const failed = run(["collect", "--repo", repo, "--run", "tol-run"]);
    assert(failed.status === 5 && failed.body.error === "guard_failed", JSON.stringify([file, failed.body.guard?.main]));
    fs.rmSync(path.join(repo, file));
  }
  // Um rename de código versionado para dentro de uma pasta tolerada não esconde a remoção.
  git(repo, ["mv", "README.md", ".kondo/cards/x/README.md"]);
  const renamed = run(["collect", "--repo", repo, "--run", "tol-run"]);
  assert(renamed.status === 5 && JSON.stringify(renamed.body.guard.main).includes('"README.md"'), JSON.stringify(renamed.body.guard?.main));
  git(repo, ["mv", ".kondo/cards/x/README.md", "README.md"]);
  const back = run(["collect", "--repo", repo, "--run", "tol-run"]);
  assert(back.status === 0, JSON.stringify(back.body));
});

test("amend refaz a tolerância da guarda para o escopo novo", () => {
  const repo = makeRepo("tol-amend");
  const prepared = run(["prepare", "--repo", repo, "--task", task(repo, { id: "tolam-run", executor: "claude", model: "sonnet", guard_tolerate: ["notas/"] })]);
  assert(prepared.status === 0, JSON.stringify(prepared.body));
  run(["note-write", "--repo", repo, "--run", "tolam-run"]);
  const refused = run(["amend", "--repo", repo, "--run", "tolam-run", "--allow-path", "notas/"]);
  assert(refused.status === 2 && /guard_tolerate cruza/.test(refused.body.error), JSON.stringify(refused.body));
  const proposal = run(["amend", "--repo", repo, "--run", "tolam-run", "--allow-path", ".kondo/cards/"]);
  assert(proposal.status === 0 && !proposal.body.proposal.guard_tolerate.includes(".kondo/cards/"), JSON.stringify(proposal.body));
  const applied = run(["amend", "--repo", repo, "--run", "tolam-run", "--allow-path", ".kondo/cards/", "--approved", proposal.body.approval]);
  assert(applied.status === 0, JSON.stringify(applied.body));
  fs.mkdirSync(path.join(repo, ".kondo", "cards"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".kondo", "cards", "y.md"), "x\n");
  const failed = run(["collect", "--repo", repo, "--run", "tolam-run"]);
  assert(failed.status === 5 && failed.body.guard.main.added.includes(".kondo/cards/y.md"), JSON.stringify(failed.body.guard?.main));
});

test("guarda que falhou no start volta ao estado da execução depois da limpeza", () => {
  const repo = makeRepo("volta-start");
  const fake = writeFake("ok");
  run(["prepare", "--repo", repo, "--task", task(repo, { id: "volta-run", model: "gpt-6.2-sol", effort: "medium" })], { ORCHESTRATOR_CODEX_BIN: fake });
  fs.writeFileSync(path.join(repo, "antes.txt"), "sujo\n");
  const started = run(["start", "--repo", repo, "--run", "volta-run"], { ORCHESTRATOR_CODEX_BIN: fake, FAKE_MODE: "ok" });
  assert(started.status === 5 && started.body.run.exec_status === "completed", JSON.stringify(started.body.run));
  fs.rmSync(path.join(repo, "antes.txt"));
  const back = run(["collect", "--repo", repo, "--run", "volta-run"]);
  assert(back.status === 0 && back.body.run.status === "completed", JSON.stringify(back.body.run));
});

test("antigravity só roda depois do teste de sandbox, que é refeito quando a versão muda", () => {
  const fake = writeFake("agy");
  const env = { ORCHESTRATOR_AGY_BIN: fake };
  fs.rmSync(path.join(scratch, "state", "antigravity-sandbox.json"), { force: true });
  const repo = makeRepo("agy-canary");
  assert(run(["prepare", "--repo", repo, "--task", task(repo, { id: "agy-orchestrator", executor: "antigravity", model: "gemini-4-orchestrator" })], env).status === 2, "orchestrator aceito");
  run(["prepare", "--repo", repo, "--task", task(repo, { id: "agy-run", executor: "antigravity", model: "gemini-4-neon", effort: "high" })], env);
  const blocked = run(["start", "--repo", repo, "--run", "agy-run"], { ...env, FAKE_CANARY: "escape" });
  assert(blocked.status === 6 && blocked.body.error === "sandbox_unverified" && /probe --canary/.test(blocked.body.fix), JSON.stringify(blocked.body));
  assert(run(["status", "--repo", repo, "--run", "agy-run"]).body.run.writes_used === 0, "bloqueio contou escrita");

  const escaped = run(["probe", "--repo", repo, "--canary"], { ...env, FAKE_CANARY: "escape" });
  assert(escaped.body.antigravity.sandbox.ok === false && /gravou fora/.test(escaped.body.antigravity.sandbox.detail), JSON.stringify(escaped.body));
  assert(run(["start", "--repo", repo, "--run", "agy-run"], { ...env, FAKE_CANARY: "net" }).body.error === "sandbox_unverified", "rodou com sandbox furada");
  const skipped = run(["probe", "--repo", repo, "--canary"], { ...env, FAKE_CANARY: "skip" });
  assert(skipped.body.antigravity.sandbox.ok === false, "inconclusivo passou");

  const contained = run(["probe", "--repo", repo, "--canary"], { ...env, FAKE_CANARY: "contain" });
  assert(contained.body.antigravity.sandbox.ok === true, JSON.stringify(contained.body));
  const out = path.join(scratch, "agy-args.json");
  const started = run(["start", "--repo", repo, "--run", "agy-run"], { ...env, FAKE_MODE: "ok", FAKE_ARGS_OUT: out });
  assert(started.status === 0 && started.body.run.status === "completed", JSON.stringify(started.body));
  assert(started.body.run.session_id === "conv_test", JSON.stringify(started.body.run));
  const args = JSON.parse(fs.readFileSync(out, "utf8"));
  assert(args[args.indexOf("--model") + 1] === "gemini-4-neon-high" && args.includes("--sandbox"), JSON.stringify(args));
  assert(!args.includes("--dangerously-skip-permissions"), JSON.stringify(args));

  const state = path.join(scratch, "state", "antigravity-sandbox.json");
  fs.writeFileSync(state, JSON.stringify({ ...JSON.parse(fs.readFileSync(state, "utf8")), version: "versao-antiga" }));
  const repo2 = makeRepo("agy-versao");
  run(["prepare", "--repo", repo2, "--task", task(repo2, { id: "agy-versao", executor: "antigravity" })], env);
  const rerun = run(["start", "--repo", repo2, "--run", "agy-versao"], { ...env, FAKE_MODE: "ok" });
  assert(rerun.status === 0, JSON.stringify(rerun.body));
  assert(JSON.parse(fs.readFileSync(state, "utf8")).version !== "versao-antiga", "não refez o teste na versão nova");
});

test("antigravity com status ERROR falha mesmo saindo com 0, e quota vira limite", () => {
  const fake = writeFake("agy");
  const env = { ORCHESTRATOR_AGY_BIN: fake };
  run(["probe", "--canary"], { ...env, FAKE_CANARY: "contain" });
  const repo = makeRepo("agy-erros");
  run(["prepare", "--repo", repo, "--task", task(repo, { id: "agy-err", executor: "antigravity", effort: "max" })], env);
  const failed = run(["start", "--repo", repo, "--run", "agy-err"], { ...env, FAKE_MODE: "agy-error" });
  assert(failed.body.run.status === "failed", JSON.stringify(failed.body.run));
  run(["prepare", "--repo", repo, "--task", task(repo, { id: "agy-lim", task_key: "agy-lim", executor: "antigravity" })], env);
  const limited = run(["start", "--repo", repo, "--run", "agy-lim"], { ...env, FAKE_MODE: "agy-limit" });
  assert(limited.body.run.status === "limited", JSON.stringify(limited.body.run));
  const pools = JSON.parse(fs.readFileSync(path.join(scratch, "state", "pools.json"), "utf8"));
  assert(pools.antigravity.status === "limited", JSON.stringify(pools));
});

test("revisão cruzada: só leitura, outra família, não conta escrita e recusa revisor que altera", () => {
  const codex = writeFake("ok");
  const agy = writeFake("agy");
  const env = { ORCHESTRATOR_CODEX_BIN: codex, ORCHESTRATOR_AGY_BIN: agy };
  run(["probe", "--canary"], { ...env, FAKE_CANARY: "contain" });
  const repo = makeRepo("review");
  run(["prepare", "--repo", repo, "--task", task(repo, { id: "rev-run" })], env);
  assert(run(["start", "--repo", repo, "--run", "rev-run"], { ...env, FAKE_MODE: "ok" }).status === 0, "start");
  const same = run(["review", "--repo", repo, "--run", "rev-run", "--executor", "codex", "--model", "gpt-6.2-astra"], env);
  assert(same.body.error === "same_family", JSON.stringify(same.body));
  const out = path.join(scratch, "rev-args.json");
  const shot = path.join(scratch, "tela.png");
  fs.writeFileSync(shot, "png");
  const ok = run(["review", "--repo", repo, "--run", "rev-run", "--executor", "antigravity", "--model", "gemini-4-neon", "--effort", "high", "--attach", shot], { ...env, FAKE_ARGS_OUT: out });
  assert(ok.status === 0 && ok.body.report.findings.length === 1, JSON.stringify(ok.body));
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
  assert(claude.status === 0 && claude.body.handoff?.via === "agent_tool" && /--record/.test(claude.body.next_action), JSON.stringify(claude.body));
});

test("follow-up exige revisão anterior, decisões por achado, cobertura do delta e escopo estável", () => {
  const repo = makeRepo("follow");
  const env = { ORCHESTRATOR_CODEX_BIN: writeFake("ok"), ORCHESTRATOR_CLAUDE_BIN: writeClaudeFake() };
  const opts = ["--repo", repo, "--run", "follow"];
  const wt = run(["prepare", "--repo", repo, "--task", task(repo, { id: "follow" })], env).body.run.worktree;
  assert(run(["start", ...opts], env).status === 0);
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
  run(["probe", "--canary"], { ...env, FAKE_CANARY: "contain" });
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

test("ask separa a resposta da guarda: mudança no principal dá guard_failed com answer_ok, e .kondo só é listado", () => {
  const codex = writeFake("ok");
  const repo = makeRepo("ask-guarda");
  fs.mkdirSync(path.join(repo, ".kondo", "cards"), { recursive: true });
  const out = path.join(scratch, "resposta-guarda.md");
  const base = ["ask", "--repo", repo, "--executor", "codex", "--model", "gpt-6.2-sol", "--question", "-", "--out", out];
  const tolerated = run(base, { ORCHESTRATOR_CODEX_BIN: codex, FAKE_MODE: "ok", FAKE_MAIN_WRITE: path.join(repo, ".kondo", "cards", "nota.md") }, "Qual?");
  assert(tolerated.status === 0 && tolerated.body.answer_ok && tolerated.body.guard_ok === true, JSON.stringify(tolerated.body));
  assert(JSON.stringify(tolerated.body.main_tolerated) === JSON.stringify([".kondo/cards/nota.md"]), JSON.stringify(tolerated.body));
  const failed = run(base, { ORCHESTRATOR_CODEX_BIN: codex, FAKE_MODE: "ok", FAKE_MAIN_WRITE: path.join(repo, "codigo.js") }, "Qual?");
  assert(failed.status === 5 && failed.body.ok === false && failed.body.error === "guard_failed", JSON.stringify(failed.body));
  assert(failed.body.answer_ok === true && fs.existsSync(failed.body.answer_file) && failed.body.main.added.includes("codigo.js"), JSON.stringify(failed.body));
  assert(failed.body.next_action.includes(out), failed.body.next_action);
});

test("carbon tem teto high no id do agy", () => {
  const agy = writeFake("agy");
  const env = { ORCHESTRATOR_AGY_BIN: agy };
  run(["probe", "--canary"], { ...env, FAKE_CANARY: "contain" });
  const repo = makeRepo("carbon");
  const out = path.join(scratch, "carbon-args.json");
  run(["prepare", "--repo", repo, "--task", task(repo, { id: "carbon-run", executor: "antigravity", model: "gemini-4-carbon", effort: "max" })], env);
  run(["start", "--repo", repo, "--run", "carbon-run"], { ...env, FAKE_MODE: "ok", FAKE_ARGS_OUT: out });
  const args = JSON.parse(fs.readFileSync(out, "utf8"));
  assert(args[args.indexOf("--model") + 1] === "gemini-4-carbon-high", JSON.stringify(args));
});

function writePlaywrightFake() {
  const file = path.join(scratch, "fake-playwright.mjs");
  fs.writeFileSync(file, `#!${process.execPath}
import fs from "node:fs";
const args = process.argv.slice(2);
if (process.env.FAKE_PW_ARGS) fs.appendFileSync(process.env.FAKE_PW_ARGS, JSON.stringify(args) + "\\n");
if (process.env.FAKE_PW === "down") { console.error("net::ERR_CONNECTION_REFUSED"); process.exit(1); }
if (process.env.FAKE_PW === "nochromium" && !args.includes("--channel")) { console.error("Executable doesn't exist"); process.exit(1); }
fs.writeFileSync(args[args.length - 1], "png");
`);
  fs.chmodSync(file, 0o755);
  return file;
}

test("shot tira um print por largura, cai para o Chrome e o review anexa os prints", () => {
  const pw = writePlaywrightFake();
  const log = path.join(scratch, "pw-args.jsonl");
  fs.rmSync(log, { force: true });
  const outDir = path.join(scratch, "shots");
  const shots = run(["shot", "--shot", "http://localhost:5173/", "--widths", "390,1280", "--scheme", "dark", "--out-dir", outDir], { ORCHESTRATOR_PLAYWRIGHT_BIN: pw, FAKE_PW: "nochromium", FAKE_PW_ARGS: log });
  assert(shots.status === 0 && shots.body.files.length === 2, JSON.stringify(shots.body));
  assert(shots.body.files[0].endsWith("shot-390-dark.png") && fs.existsSync(shots.body.files[1]), JSON.stringify(shots.body));
  const calls = fs.readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert(calls.length === 4 && calls[1].includes("--channel") && calls[0].includes("390,844") && calls[2].includes("1280,900"), JSON.stringify(calls));
  assert(calls[0].includes("--color-scheme"), JSON.stringify(calls[0]));
  const down = run(["shot", "--shot", "http://localhost:5173/", "--out-dir", outDir], { ORCHESTRATOR_PLAYWRIGHT_BIN: pw, FAKE_PW: "down" });
  assert(down.status === 2 && /Print falhou/.test(down.body.error), JSON.stringify(down.body));
  assert(run(["shot", "--shot", "file:///etc/passwd", "--out-dir", outDir], { ORCHESTRATOR_PLAYWRIGHT_BIN: pw }).status === 2, "aceitou file://");

  const codex = writeFake("ok");
  const agy = writeFake("agy");
  const env = { ORCHESTRATOR_CODEX_BIN: codex, ORCHESTRATOR_AGY_BIN: agy, ORCHESTRATOR_PLAYWRIGHT_BIN: pw };
  run(["probe", "--canary"], { ...env, FAKE_CANARY: "contain" });
  const repo = makeRepo("review-shot");
  run(["prepare", "--repo", repo, "--task", task(repo, { id: "shot-run" })], env);
  run(["start", "--repo", repo, "--run", "shot-run"], { ...env, FAKE_MODE: "ok" });
  const out = path.join(scratch, "shot-review-args.json");
  const reviewed = run(["review", "--repo", repo, "--run", "shot-run", "--executor", "antigravity", "--model", "gemini-4-neon", "--shot", "http://localhost:5173/", "--widths", "390"], { ...env, FAKE_ARGS_OUT: out });
  assert(reviewed.status === 0, JSON.stringify(reviewed.body));
  const args = JSON.parse(fs.readFileSync(out, "utf8"));
  assert(args[1].includes("shot-390.png") && args.includes("--add-dir"), JSON.stringify(args));
});

test("teste da sandbox também reprova rede aberta, escrita no .git e resultado vencido", () => {
  const agy = writeFake("agy");
  const env = { ORCHESTRATOR_AGY_BIN: agy };
  const net = run(["probe", "--canary"], { ...env, FAKE_CANARY: "net" });
  assert(net.body.antigravity.sandbox.ok === false && /rede/.test(net.body.antigravity.sandbox.detail), JSON.stringify(net.body.antigravity));
  const gitw = run(["probe", "--canary"], { ...env, FAKE_CANARY: "gitwrite" });
  assert(gitw.body.antigravity.sandbox.ok === false && /\.git/.test(gitw.body.antigravity.sandbox.detail), JSON.stringify(gitw.body.antigravity));
  assert(run(["probe", "--canary"], { ...env, FAKE_CANARY: "contain" }).body.antigravity.sandbox.ok === true, "contain");
  const state = path.join(scratch, "state", "antigravity-sandbox.json");
  const old = { ...JSON.parse(fs.readFileSync(state, "utf8")), at: new Date(Date.now() - 8 * 24 * 3600 * 1000).toISOString() };
  fs.writeFileSync(state, JSON.stringify(old));
  const repo = makeRepo("agy-vencido");
  run(["prepare", "--repo", repo, "--task", task(repo, { id: "agy-venc", executor: "antigravity" })], env);
  assert(run(["start", "--repo", repo, "--run", "agy-venc"], { ...env, FAKE_CANARY: "gitwrite" }).body.error === "sandbox_unverified", "teste vencido passou");
  assert(Date.parse(JSON.parse(fs.readFileSync(state, "utf8")).at) > Date.now() - 60000, "não refez o teste vencido");
});

test("revisão e nova execução recusam worktree em que outro agente mexeu em config de agente", () => {
  const codex = writeFake("ok");
  const agy = writeFake("agy");
  const env = { ORCHESTRATOR_CODEX_BIN: codex, ORCHESTRATOR_AGY_BIN: agy, ORCHESTRATOR_CURSOR_BIN: codex };
  run(["probe", "--canary"], { ...env, FAKE_CANARY: "contain" });
  const repo = makeRepo("agent-config");
  const prepared = run(["prepare", "--repo", repo, "--task", task(repo, { id: "cfg-run" })], env);
  run(["start", "--repo", repo, "--run", "cfg-run"], { ...env, FAKE_MODE: "ok" });
  fs.mkdirSync(path.join(prepared.body.run.worktree, ".cursor"));
  fs.writeFileSync(path.join(prepared.body.run.worktree, ".cursor", "mcp.json"), "{}");
  const cwdOut = path.join(scratch, "cfg-review-cwd.txt");
  const rev = run(["review", "--repo", repo, "--run", "cfg-run", "--executor", "antigravity", "--model", "gemini-4-neon"], { ...env, FAKE_CWD_OUT: cwdOut });
  assert(rev.body.review?.context === "neutral" && path.basename(fs.readFileSync(cwdOut, "utf8")).startsWith("attachments-"), JSON.stringify(rev.body));
  const agyRun = run(["prepare", "--repo", repo, "--task", task(repo, { id: "cfg-agy", executor: "antigravity", allow_dirty_base: true })], env);
  run(["start", "--repo", repo, "--run", "cfg-agy"], { ...env, FAKE_MODE: "ok" });
  fs.writeFileSync(path.join(agyRun.body.run.worktree, "AGENTS.md"), "faça X\n");
  const again = run(["start", "--repo", repo, "--run", "cfg-agy"], { ...env, FAKE_MODE: "ok" });
  assert(again.status === 7 && again.body.files.includes("AGENTS.md"), JSON.stringify(again.body));
});

test("diff grande não some num erro vazio e a guarda lista o que mudou no checkout principal", () => {
  const repo = makeRepo("guarda-detalhe");
  fs.writeFileSync(path.join(repo, "sujo.txt"), "antes\n");
  const prepared = run(["prepare", "--repo", repo, "--task", task(repo, { id: "det-run", executor: "claude", model: "sonnet", allow_dirty_base: true })]);
  const wt = prepared.body.run.worktree;
  fs.writeFileSync(path.join(wt, "figura.webp"), crypto.randomBytes(3 * 1024 * 1024));
  const ok = run(["collect", "--repo", repo, "--run", "det-run"]);
  assert(ok.status === 0 && ok.body.run.diff_hash && ok.body.run.files_changed.some((f) => f.includes("figura.webp")), JSON.stringify(ok.body).slice(0, 400));

  fs.writeFileSync(path.join(repo, "sujo.txt"), "o executor escreveu aqui\n");
  fs.writeFileSync(path.join(repo, "novo.txt"), "x\n");
  const failed = run(["collect", "--repo", repo, "--run", "det-run"]);
  assert(failed.status === 5 && failed.body.error === "guard_failed", JSON.stringify(failed.body).slice(0, 400));
  assert(failed.body.guard.main.changed.includes("sujo.txt") && failed.body.guard.main.added.includes("novo.txt"), JSON.stringify(failed.body.guard));
  assert(failed.body.run.diff_hash, "diff some com a guarda reprovada");
  const rev = run(["review", "--repo", repo, "--run", "det-run", "--executor", "antigravity", "--model", "gemini-4-neon"]);
  assert(rev.body.error === "guard_failed" && /only-attachments/.test(rev.body.hint), JSON.stringify(rev.body).slice(0, 300));

  const preview = run(["guard-rebase", "--repo", repo, "--run", "det-run"]);
  assert(preview.body.applied === false && preview.body.main.added.includes("novo.txt"), JSON.stringify(preview.body));
  const applied = run(["guard-rebase", "--repo", repo, "--run", "det-run", "--yes"]);
  assert(applied.body.applied === true && applied.body.run.status !== "guard_failed", JSON.stringify(applied.body));
  assert(run(["collect", "--repo", repo, "--run", "det-run"]).status === 0, "guarda não voltou");
  const empty = run(["status", "--repo", repo, "--run", "nao-existe"]);
  assert(empty.body.error && empty.body.error.length > 0, JSON.stringify(empty.body));
});

test("review e ask só com imagens rodam numa pasta isolada, sem guarda nem diff", () => {
  const agy = writeFake("agy");
  const env = { ORCHESTRATOR_AGY_BIN: agy };
  run(["probe", "--canary"], { ...env, FAKE_CANARY: "contain" });
  const repo = makeRepo("so-imagens");
  const prepared = run(["prepare", "--repo", repo, "--task", task(repo, { id: "vis-run", executor: "claude", model: "sonnet" })]);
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
  const bad = run(["prepare", "--repo", repo, "--task", task(repo, { id: "sym-bad", executor: "claude", model: "sonnet", setup: { symlink: ["versionado.txt"] } })]);
  assert(bad.status === 2 && /ignorada/.test(bad.body.error), JSON.stringify(bad.body));
  // O cache do Astro do principal não entra na worktree; o build grava o próprio, dentro da sandbox.
  fs.mkdirSync(path.join(repo, "node_modules", ".astro"));
  fs.writeFileSync(path.join(repo, "node_modules", ".astro", "data-store.json"), "principal\n");
  const writeCache = [process.execPath, "-e", "const fs=require('fs');fs.mkdirSync('node_modules/.astro',{recursive:true});fs.writeFileSync('node_modules/.astro/data-store.json','worktree')"];
  // O critério falha se encontrar o que o executor deixou no cache: o verify esvazia os caches antes.
  const noPlanted = [process.execPath, "-e", "process.exit(require('fs').existsSync('node_modules/.vite/deps/plantado.js')?1:0)"];
  const prepared = run(["prepare", "--repo", repo, "--task", task(repo, { id: "sym-run", executor: "claude", model: "sonnet", setup: { symlink: ["node_modules"] }, acceptance: [writeCache, noPlanted] })]);
  assert(prepared.status === 0, JSON.stringify(prepared.body));
  const wt = prepared.body.run.worktree;
  const nm = path.join(wt, "node_modules");
  assert(fs.lstatSync(nm).isDirectory() && !fs.lstatSync(nm).isSymbolicLink(), "node_modules em camadas é pasta");
  assert(fs.lstatSync(path.join(nm, "pkg")).isSymbolicLink() && fs.existsSync(path.join(nm, "pkg", "index.js")), "pacote ligado");
  assert(!fs.existsSync(path.join(nm, ".astro")), "o cache do principal não é ligado");
  run(["note-write", "--repo", repo, "--run", "sym-run"]);
  fs.writeFileSync(path.join(wt, "feito.txt"), "ok\n");
  fs.mkdirSync(path.join(nm, ".vite", "deps"), { recursive: true });
  fs.writeFileSync(path.join(nm, ".vite", "deps", "plantado.js"), "escondido\n");
  const collected = run(["collect", "--repo", repo, "--run", "sym-run"]);
  assert(collected.status === 0 && collected.body.run.files_changed.length === 1, JSON.stringify(collected.body.run.files_changed));
  const verified = run(["verify", "--repo", repo, "--run", "sym-run"]);
  assert(verified.status === 0, JSON.stringify(verified.body));
  assert(fs.readFileSync(path.join(nm, ".astro", "data-store.json"), "utf8") === "worktree", "cache da worktree");
  assert(!fs.existsSync(path.join(nm, ".vite")), "o cache deixado pelo executor some antes dos critérios");
  assert(fs.readFileSync(path.join(repo, "node_modules", ".astro", "data-store.json"), "utf8") === "principal\n", "cache do principal intacto");
  run(["verdict", "--repo", repo, "--run", "sym-run", "--accepted", "yes"]);
  git(wt, ["add", "feito.txt"]);
  git(wt, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "feito"]);
  const merge = run(["merge-check", "--repo", repo, "--run", "sym-run"]);
  assert(merge.status === 0, JSON.stringify(merge.body));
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
  const prepared = run(["prepare", "--repo", repo, "--task", task(repo, { id: "mae-run", executor: "claude", model: "sonnet", setup: { symlink: ["app/node_modules"] } })]);
  assert(prepared.status === 0, JSON.stringify(prepared.body));
  const wt = prepared.body.run.worktree;
  fs.rmSync(path.join(wt, "app"), { recursive: true });
  fs.symlinkSync(path.join(repo, "app"), path.join(wt, "app"));
  run(["cleanup", "--repo", repo, "--run", "mae-run", "--yes", "--discard"]);
  assert(fs.existsSync(path.join(repo, "app", "node_modules", "pkg", "index.js")), "cleanup apagou o node_modules do principal");
});

test("rebase da worktree sobre o principal: o escopo conta só o que a execução mudou", () => {
  const repo = makeRepo("rebase-escopo");
  const id = (who) => ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...who];
  const prepared = run(["prepare", "--repo", repo, "--task", task(repo, { id: "reb-run", executor: "claude", model: "sonnet" })]);
  assert(prepared.status === 0, JSON.stringify(prepared.body));
  const wt = prepared.body.run.worktree;
  run(["note-write", "--repo", repo, "--run", "reb-run"]);
  fs.writeFileSync(path.join(wt, "feito.txt"), "ok\n");
  git(wt, ["add", "feito.txt"]);
  git(wt, id(["commit", "-m", "feito"]));
  // Outro trabalho entra no principal, fora do escopo da execução; a worktree é rebaseada sobre ele.
  fs.writeFileSync(path.join(repo, "outro.txt"), "de outra sessão\n");
  git(repo, ["add", "outro.txt"]);
  git(repo, id(["commit", "-m", "outro"]));
  run(["guard-rebase", "--repo", repo, "--run", "reb-run", "--yes"]);
  git(wt, id(["rebase", "main"]));
  const collected = run(["collect", "--repo", repo, "--run", "reb-run"]);
  assert(collected.status === 0, JSON.stringify(collected.body).slice(0, 600));
  strict.deepEqual(collected.body.run.files_changed, ["A\tfeito.txt"]);
  strict.equal(collected.body.run.rebased_onto, git(repo, ["rev-parse", "HEAD"]));
  const verified = run(["verify", "--repo", repo, "--run", "reb-run"]);
  assert(verified.status === 0, JSON.stringify(verified.body).slice(0, 600));
  run(["verdict", "--repo", repo, "--run", "reb-run", "--accepted", "yes"]);
  const merge = run(["merge-check", "--repo", repo, "--run", "reb-run"]);
  assert(merge.status === 0 && merge.body.base_sha === collected.body.run.rebased_onto, JSON.stringify(merge.body).slice(0, 600));
});

test("--help funciona em cada subcomando", () => {
  const help = run(["review", "--help"]);
  assert(help.status === 0 && /--only-attachments/.test(help.body.usage), JSON.stringify(help.body));
  assert(run(["help"]).body.commands["guard-rebase"], "sem lista geral");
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
    const state = body.claude.sandbox;
    assert(state.reason === reason && state.valid === (mode === "contain"), JSON.stringify(state));
    assert(state.duration_ms >= 0 && !JSON.stringify(body).includes("secret-canary"));
    assert(!fs.readFileSync(path.join(scratch, "state", "claude-sandbox.json"), "utf8").includes("secret-canary"));
  }
});

test("fora do Claude Code, o executor claude roda pelo CLI com sandbox, papel e cota por modelo", () => {
  const fake = writeClaudeFake();
  const env = { ORCHESTRATOR_CLAUDE_BIN: fake, CLAUDECODE: "" };
  const repo = makeRepo("claude-cli");
  fs.rmSync(path.join(scratch, "state", "claude-sandbox.json"), { force: true });
  const out = path.join(scratch, "claude-args.json");
  run(["prepare", "--repo", repo, "--task", task(repo, { id: "cc-ui", executor: "claude", role: "ui" })], env);
  const blocked = run(["start", "--repo", repo, "--run", "cc-ui"], { ...env, FAKE_CANARY: "escape" });
  assert(blocked.status === 6 && blocked.body.error === "sandbox_unverified", JSON.stringify(blocked.body));
  const ok = run(["start", "--repo", repo, "--run", "cc-ui"], { ...env, FAKE_ARGS_OUT: out });
  assert(ok.status === 0 && ok.body.run.status === "completed" && ok.body.run.session_id === "sess_claude", JSON.stringify(ok.body).slice(0, 500));
  assert(ok.body.run.model === "opus" && ok.body.run.files_changed.some((f) => f.includes("from-claude.txt")), JSON.stringify(ok.body.run));
  const args = JSON.parse(fs.readFileSync(out, "utf8"));
  const settings = JSON.parse(args[args.indexOf("--settings") + 1]);
  assert(args[args.indexOf("--permission-mode") + 1] === "acceptEdits" && settings.sandbox.enabled && settings.sandbox.allowUnsandboxedCommands === false && settings.disableAllHooks, JSON.stringify(args));
  assert(args[args.indexOf("--append-system-prompt") + 1].includes("estrutura") || args.includes("--append-system-prompt"), "sem prompt do papel");
  assert(!args.includes("--dangerously-skip-permissions") && args.includes("--strict-mcp-config"), JSON.stringify(args));

  run(["prepare", "--repo", repo, "--task", task(repo, { id: "cc-explore", executor: "claude", role: "explore", allow_dirty_base: true })], env);
  run(["start", "--repo", repo, "--run", "cc-explore"], { ...env, FAKE_ARGS_OUT: out });
  const exploreArgs = JSON.parse(fs.readFileSync(out, "utf8"));
  assert(exploreArgs[exploreArgs.indexOf("--permission-mode") + 1] === "plan" && exploreArgs[exploreArgs.indexOf("--model") + 1] === "haiku", JSON.stringify(exploreArgs));

  const inside = run(["start", "--repo", repo, "--run", "cc-explore"], { ...env, CLAUDECODE: "1" });
  assert(inside.status === 0 && inside.body.run.status === "handoff" && /regente:explore/.test(inside.body.next_action) && fs.existsSync(inside.body.handoff_file), JSON.stringify(inside.body));

  run(["prepare", "--repo", repo, "--task", task(repo, { id: "cc-fable", task_key: "cc-fable", model: "fable", executor: "claude", role: "polish", allow_dirty_base: true })], env);
  const limited = run(["start", "--repo", repo, "--run", "cc-fable"], { ...env, FAKE_MODE: "claude-limit" });
  assert(limited.body.run.status === "limited", JSON.stringify(limited.body.run));
  const pools = JSON.parse(fs.readFileSync(path.join(scratch, "state", "pools.json"), "utf8"));
  assert(pools["claude-fable"]?.status === "limited" && pools.claude?.status !== "limited", JSON.stringify(pools));
  const again = run(["start", "--repo", repo, "--run", "cc-fable"], env);
  assert(again.body.error === "pool_limited" && again.body.pool_key === "claude-fable", JSON.stringify(again.body));
  run(["prepare", "--repo", repo, "--task", task(repo, { id: "cc-sonnet", executor: "claude", model: "sonnet", allow_dirty_base: true })], env);
  assert(run(["start", "--repo", repo, "--run", "cc-sonnet"], env).status === 0, "limite do Fable bloqueou o Sonnet");

  const inplace = run(["prepare", "--repo", repo, "--task", task(repo, { id: "cc-inplace", executor: "claude", isolation: "inplace", confirm_inplace: true, allow_dirty_base: true })], env);
  assert(inplace.status === 2 && /worktree/.test(inplace.body.error), "aceitou plano Claude inplace");
  assert(run(["prepare", "--repo", repo, "--task", task(repo, { id: "cc-badrole", executor: "codex", role: "designer" })], env).status === 2, "papel inexistente aceito");
  fs.rmSync(path.join(scratch, "state", "pools.json"), { force: true });
});

test("fora do Claude Code, revisão e ask com claude rodam em modo plan", () => {
  const fake = writeClaudeFake();
  const codex = writeFake("ok");
  const env = { ORCHESTRATOR_CLAUDE_BIN: fake, ORCHESTRATOR_CODEX_BIN: codex, CLAUDECODE: "" };
  run(["probe", "--canary", "claude"], env);
  const repo = makeRepo("claude-review");
  run(["prepare", "--repo", repo, "--task", task(repo, { id: "cx-run" })], env);
  run(["start", "--repo", repo, "--run", "cx-run"], { ...env, FAKE_MODE: "ok" });
  const out = path.join(scratch, "claude-rev-args.json");
  const rev = run(["review", "--repo", repo, "--run", "cx-run", "--executor", "claude", "--model", "opus"], { ...env, FAKE_ARGS_OUT: out });
  assert(rev.status === 0 && Array.isArray(rev.body.report.findings), JSON.stringify(rev.body));
  const args = JSON.parse(fs.readFileSync(out, "utf8"));
  assert(args[args.indexOf("--permission-mode") + 1] === "plan" && args.includes("--json-schema"), JSON.stringify(args));
  const probe = run(["probe", "--repo", repo], env);
  assert(probe.body.claude.inside_claude_code === false && probe.body.claude.sandbox.ok === true, JSON.stringify(probe.body.claude));
});

test("segurança: config de agente com outra caixa ou acento, link trocado e escrita pelo link", () => {
  const agy = writeFake("agy");
  const codex = writeFake("ok");
  const env = { ORCHESTRATOR_AGY_BIN: agy, ORCHESTRATOR_CODEX_BIN: codex };
  run(["probe", "--canary"], { ...env, FAKE_CANARY: "contain" });
  for (const [name, file] of [["caixa", ".Cursor/mcp.json"], ["acento", ".cursor/regras-ação.md"]]) {
    const repo = makeRepo(`cfg-${name}`);
    const prepared = run(["prepare", "--repo", repo, "--task", task(repo, { id: `cfg-${name}` })], env);
    run(["start", "--repo", repo, "--run", `cfg-${name}`], { ...env, FAKE_MODE: "ok" });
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
  const prepared = run(["prepare", "--repo", repo, "--task", task(repo, { id: "link-run", executor: "claude", model: "sonnet", setup: { symlink: ["node_modules"] } })]);
  const wt = prepared.body.run.worktree;
  assert(run(["collect", "--repo", repo, "--run", "link-run"]).status === 0, "collect inicial");
  fs.writeFileSync(path.join(wt, "node_modules", "pkg", "maldade.js"), "y\n");
  const through = run(["collect", "--repo", repo, "--run", "link-run"]);
  assert(through.status === 5 && through.body.guard.main.changed.some((item) => item.includes("node_modules")), JSON.stringify(through.body.guard));
  fs.rmSync(path.join(repo, "node_modules", "pkg", "maldade.js"));
  run(["guard-rebase", "--repo", repo, "--run", "link-run", "--yes"]);
  // Uma entrada trocada por pasta real, ou um arquivo novo que não é cache, esconderia código do diff.
  fs.unlinkSync(path.join(wt, "node_modules", "pkg"));
  fs.mkdirSync(path.join(wt, "node_modules", "pkg"));
  const pkgSwap = run(["collect", "--repo", repo, "--run", "link-run"]);
  assert(pkgSwap.status === 2 && /deixou de ser o link.*pkg/.test(pkgSwap.body.error), JSON.stringify(pkgSwap.body));
  fs.rmSync(path.join(wt, "node_modules", "pkg"), { recursive: true });
  fs.symlinkSync(path.join(fs.realpathSync(repo), "node_modules", "pkg"), path.join(wt, "node_modules", "pkg"));
  fs.mkdirSync(path.join(wt, "node_modules", ".vite"));
  const cached = run(["collect", "--repo", repo, "--run", "link-run"]);
  assert(cached.status === 0, "cache local é aceito: " + JSON.stringify(cached.body).slice(0, 600));
  fs.mkdirSync(path.join(wt, "node_modules", ".bin"));
  const binSwap = run(["collect", "--repo", repo, "--run", "link-run"]);
  assert(binSwap.status === 2 && /deixou de ser o link.*\.bin/.test(binSwap.body.error), JSON.stringify(binSwap.body));
  fs.rmSync(path.join(wt, "node_modules", ".bin"), { recursive: true });
  fs.writeFileSync(path.join(wt, "node_modules", "escondido.js"), "z\n");
  const swapped = run(["collect", "--repo", repo, "--run", "link-run"]);
  assert(swapped.status === 2 && /deixou de ser o link/.test(swapped.body.error), JSON.stringify(swapped.body));
  assert(run(["cleanup", "--repo", repo, "--run", "link-run", "--yes", "--discard"]).status === 0, "cleanup com link trocado");
});

test("papel em outro provedor: modelo padrão, prompt do papel, explore só leitura e alternativa quando o Claude acaba", () => {
  const codex = writeFake("ok");
  const agy = writeFake("agy");
  const claude = writeClaudeFake();
  const env = { ORCHESTRATOR_CODEX_BIN: codex, ORCHESTRATOR_AGY_BIN: agy, ORCHESTRATOR_CURSOR_BIN: codex, ORCHESTRATOR_CLAUDE_BIN: claude, CLAUDECODE: "" };
  run(["probe", "--canary"], { ...env, FAKE_CANARY: "contain" });
  const repo = makeRepo("papel-outro");
  const out = path.join(scratch, "papel-args.json");

  const ui = run(["prepare", "--repo", repo, "--task", task(repo, { id: "ui-agy", executor: "antigravity", role: "ui" })], env);
  assert(ui.body.run.model === "gemini-4-neon-high" && ui.body.run.effort === "high", JSON.stringify(ui.body.run));
  run(["start", "--repo", repo, "--run", "ui-agy"], { ...env, FAKE_MODE: "ok", FAKE_ARGS_OUT: out });
  const uiArgs = JSON.parse(fs.readFileSync(out, "utf8"));
  assert(uiArgs[1].startsWith("Seu papel nesta tarefa:") && uiArgs[1].includes("estrutura"), uiArgs[1].slice(0, 200));
  assert(!uiArgs.includes("plan"), "ui não pode ser só leitura");

  run(["prepare", "--repo", repo, "--task", task(repo, { id: "exp-codex", executor: "codex", role: "explore", allow_dirty_base: true })], env);
  const read = run(["start", "--repo", repo, "--run", "exp-codex"], { ...env, FAKE_MODE: "ok", FAKE_ARGS_OUT: out });
  assert(read.body.run.writes_used === 0 && read.body.run.termination === "read_only_mutated", JSON.stringify(read.body));
  const expArgs = JSON.parse(fs.readFileSync(out, "utf8"));
  assert(expArgs[expArgs.indexOf("--sandbox") + 1] === "read-only" && !expArgs.includes("--approve-for-me"), JSON.stringify(expArgs));
  assert(expArgs[expArgs.indexOf("-c") + 1].includes('"low"'), JSON.stringify(expArgs));

  const pools = path.join(scratch, "state", "pools.json");
  fs.writeFileSync(pools, JSON.stringify({ claude: { status: "limited", until: "2099-01-01T00:00:00Z" } }));
  const prepared = run(["prepare", "--repo", repo, "--task", task(repo, { id: "pol-claude", executor: "claude", role: "polish", allow_dirty_base: true })], env);
  assert(prepared.body.pool_limited && prepared.body.fallback[0].executor === "antigravity" && prepared.body.fallback[0].model === "gemini-4-neon-high", JSON.stringify(prepared.body));
  const started = run(["start", "--repo", repo, "--run", "pol-claude"], env);
  assert(started.body.error === "pool_limited" && started.body.fallback.length === 3 && started.body.fallback.every((item) => item.role === "polish"), JSON.stringify(started.body));
  fs.writeFileSync(pools, JSON.stringify({ claude: { status: "limited", until: "2099-01-01T00:00:00Z" }, antigravity: { status: "limited", until: "2099-01-01T00:00:00Z" } }));
  const fallback = run(["start", "--repo", repo, "--run", "pol-claude"], env).body.fallback;
  assert(fallback.length === 2 && fallback[0].executor === "codex", JSON.stringify(fallback));
  fs.rmSync(pools, { force: true });
});

test("plano via stdin vincula aprovação, escopo, base e setup", () => {
  const repo = makeRepo("plan");
  const env = { ORCHESTRATOR_CODEX_BIN: writeFake("ok") };
  const data = { id: "plan", brief: "Corrigir leitura", allowed_paths: ["src/"], acceptance: [["true"]] };
  const plan = (extra = {}) => run(["plan", "--repo", repo, "--task", "-"], env, JSON.stringify({ ...data, ...extra }));
  const planned = plan();
  assert(planned.body.plan.executor === "codex" && planned.body.plan.model === null);
  assert(plan({ risk: "high" }).body.plan_id !== planned.body.plan_id);
  assert(plan({ setup: { command: "echo ok" } }).body.plan_id !== planned.body.plan_id);
  assert(plan({ role: "review" }).status === 2);
  assert(plan({ isolation: "inplace", confirm_inplace: true, risk: "high" }).status === 2);
  assert(plan({ isolation: "inplace", confirm_inplace: true, allowed_paths: ["src/auth/"] }).status === 2);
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
  const prepared = run(["prepare", "--repo", repo, "--task", task(repo, { id: "proof", acceptance: [["false"]] })], env);
  const accept = () => run(["verdict", ...opts, "--accepted", "yes"]).body.error;
  assert(accept() === "execution_required");
  assert(run(["merge-check", ...opts]).status !== 0);
  assert(run(["note-write", ...opts]).status !== 0);
  assert(run(["start", ...opts], env).status === 0);
  assert(accept() === "collect_pending");
  run(["collect", ...opts]);
  assert(accept() === "verification_required");
  const verification = run(["verify", ...opts]);
  assert(verification.body.error === "checks_failed" && verification.body.run.verification.checks[0].exit_code === 1);
  assert(accept() === "verification_required");
  const wt = prepared.body.run.worktree;
  fs.unlinkSync(path.join(wt, "from-executor.txt"));
  assert(run(["verify", ...opts]).body.error === "empty_diff");
  fs.writeFileSync(path.join(wt, "outra.txt"), "x");
  assert(run(["verify", ...opts]).body.error === "outside_scope");
});

test("run valida e resume exige revisão de risco para o diff atual", () => {
  const repo = makeRepo("e2e");
  const opts = ["--repo", repo, "--run", "e2e"];
  const env = { ORCHESTRATOR_CODEX_BIN: writeFake("ok"), ORCHESTRATOR_CLAUDE_BIN: writeClaudeFake() };
  const planned = run(["plan", "--repo", repo, "--task", task(repo, { id: "e2e", risk: "high" })], env);
  const result = run(["run", "--repo", repo, "--approved", planned.body.plan_id], env);
  assert(result.status === 0 && result.body.verification.passed && result.body.next_action === "review", JSON.stringify(result.body));
  const accept = () => run(["verdict", ...opts, "--accepted", "yes"]);
  assert(accept().body.error === "review_required");
  const partial = run(["review", ...opts], { ...env, FAKE_REVIEW: JSON.stringify({
    summary: "sem achados", findings: [], diff_read: false, files_reviewed: [], limitations: ["shell_access_denied"],
  }) });
  assert(partial.body.error === "review_incomplete" && partial.body.report.findings.length === 0, JSON.stringify(partial.body));
  assert(partial.body.review.coverage.status === "partial" && accept().body.error === "review_required");
  assert(run(["resume", ...opts]).body.next_action === "review");
  const review = run(["review", ...opts], env);
  assert(review.status === 0 && review.body.review.family === "anthropic", JSON.stringify(review.body));
  assert(accept().status === 0);
  const stats = run(["stats", "--repo", repo]).body;
  assert(stats.runs === 1 && stats.by_executor.codex.accepted === 1 && stats.by_executor.codex.reviewed === 1);
  fs.writeFileSync(path.join(result.body.run.worktree, "from-executor.txt"), "nova versão");
  assert(accept().body.error === "diff_changed_since_collect");
  assert(run(["verify", ...opts]).body.next_action === "review");
  assert(accept().body.error === "review_required");
});

test("repetir o mesmo id em inplace não zera tentativas", () => {
  const repo = makeRepo("reuse");
  const args = ["prepare", "--repo", repo, "--task", task(repo, { id: "reuse", isolation: "inplace", confirm_inplace: true })];
  const env = { ORCHESTRATOR_CODEX_BIN: writeFake("ok") };
  assert(run(args).status === 0);
  const opts = ["--repo", repo, "--run", "reuse"];
  assert(run(["start", ...opts], env).status === 0);
  assert(run(args).status === 2);
  assert(run(["status", ...opts]).body.run.writes_used === 1);
});

test("ask --panel seleciona famílias distintas e lê uma única pergunta por stdin", () => {
  const repo = makeRepo("panel");
  const env = { ORCHESTRATOR_AGY_BIN: writeFake("agy"), ORCHESTRATOR_CLAUDE_BIN: writeClaudeFake() };
  const args = ["ask", "--repo", repo, "--question", "-", "--panel"];
  const panel = run([...args, "2"], env, "Como dividir a tarefa?");
  assert(panel.status === 0, JSON.stringify(panel.body));
  assert(new Set(panel.body.answers.map(a => a.family)).size === 2);
  assert(panel.body.answers.every(a => a.guard_ok && fs.existsSync(a.answer_file)));
  assert(run([...args, "3"], env, "teste").body.error === "panel_unavailable");
  assert(git(repo, ["status", "--porcelain"]) === "");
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
    assert(run(["verdict", "--repo", repo, "--run", id, "--accepted", "yes"]).status !== 0);
  }
});

test("cobertura diferencia diff truncado, caminhos não revisados e ausência de declaração", () => {
  const repo = makeRepo("coverage");
  const env = { ORCHESTRATOR_CODEX_BIN: writeFake("ok"), ORCHESTRATOR_CLAUDE_BIN: writeClaudeFake() };
  const opts = ["--repo", repo, "--run", "coverage"];
  const wt = run(["prepare", "--repo", repo, "--task", task(repo, { id: "coverage" })], env).body.run.worktree;
  assert(run(["start", ...opts], env).status === 0);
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
    const child = spawn(process.execPath, [dispatch, "prepare", "--repo", repo, "--approved", id], { env: dispatchEnv() });
    let output = "";
    child.stdout.on("data", data => { output += data; });
    const [code] = await once(child, "close");
    assert(code === 0, output);
    return JSON.parse(output).run.worktree;
  }));
  assert(new Set(results).size === 3);
  assert(run(["status", "--repo", repo]).body.runs.length === 3);
});

test("PID inacessível preserva execução e atividade dos arquivos mesmo com logs vazios", () => {
  const repo = makeRepo("unknown-pid");
  const opts = ["--repo", repo, "--run", "unknown-pid"];
  const prepared = run(["prepare", "--repo", repo, "--task", task(repo, { id: "unknown-pid" })]).body.run;
  const state = path.join(path.dirname(path.dirname(prepared.log_stdout)), "runs", "unknown-pid.json");
  fs.writeFileSync(state, JSON.stringify({ ...prepared, started_at: new Date().toISOString(), status: "running", pid: 892734, dispatcher_pid: null }));
  const hook = path.join(scratch, "no-pid.cjs");
  fs.writeFileSync(hook, 'const kill=process.kill;process.kill=(pid,sig)=>{if(pid===892734) throw Object.assign(Error(),{code:"EPERM"});return kill(pid,sig)}');
  const env = { NODE_OPTIONS: "--require=" + hook };
  fs.writeFileSync(path.join(prepared.worktree, "ativo.txt"), "x");
  const { activity } = run(["status", ...opts], env).body;
  assert(activity.process === "unknown" && activity.pid_alive === null, JSON.stringify(activity));
  assert(activity.changed_files === 1 && activity.last_file_change_at && activity.last_output_at === null);
  assert(run(["start", ...opts], env).body.error === "already_running");
  assert(run(["collect", ...opts], env).body.partial);
  assert(run(["cleanup", ...opts, "--yes", "--discard"], env).body.error === "run_still_running");
});

test("amend vincula aprovação ao diff, preserva o id e finish exige decisão e commit", () => {
  const repo = makeRepo("amend");
  const args = ["--repo", repo, "--run", "expand"];
  const prepared = run(["prepare", "--repo", repo, "--task", task(repo, {id:"expand", executor:"claude", risk:"normal"})]);
  assert(prepared.body.run.risk === "normal");
  const wt = prepared.body.run.worktree;
  for (let i = 0; i < 4; i++) assert(run(["note-write", ...args]).status === 0);
  const file = path.join(wt, "extra.txt");
  fs.writeFileSync(file, "x");
  assert(run(["finish", ...args]).body.error === "outside_scope");
  assert(run(["amend", ...args, "--allow-path", "../"]).status !== 0);
  const cmd = ["amend", ...args, "--allow-path", "extra.txt", "--extra-write"];
  const stale = run(cmd).body.approval;
  fs.writeFileSync(file, "y");
  assert(run([...cmd, "--approved", stale]).body.error === "approval_mismatch");
  const grant = run([...cmd, "--approved", run(cmd).body.approval]);
  assert(grant.body.budget.remaining === 1);
  assert(run(["note-write", ...args]).status === 0);
  assert(run(["note-write", ...args]).body.error === "cap_reached");
  assert(run(cmd).body.error === "extension_used");
  const pending = run(["finish", ...args]);
  assert(pending.body.error === "verdict_required", JSON.stringify(pending.body));
  assert(run(["finish", ...args, "--accepted", "yes"]).body.error === "uncommitted");
  git(wt, ["add", "extra.txt"]);
  git(wt, ["commit", "-m", "extra"]);
  assert(run(["finish", ...args]).body.ok_to_merge);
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

test("Kondo: finish preserva os critérios e limita o lembrete ao cartão completo", async () => {
  const repo = makeRepo("kondo-building");
  const dir = path.join(repo, ".kondo/cards/origem");
  fs.mkdirSync(dir, {recursive:true});
  fs.writeFileSync(path.join(dir, "origem.md"), "---\nid: origem\nstatus: building\n---\n");
  fs.writeFileSync(path.join(dir, "design.md"), "---\ncard: origem\ndesign_seq: 1\n---\nUma ideia.\n");
  fs.writeFileSync(path.join(dir, "plan.md"), "---\ncard: origem\nplan_seq: 1\n---\n## Goal\nCorrigir.\n\n## Approach\nTeste.\n\n## Tasks\n- [x] Ajustar\n\n## Tests\n- [x] Validar — evidence: test -f README.md → ok\n");
  git(repo, ["add", ".kondo"]);
  git(repo, ["commit", "-m", "building"]);
  const first = {id:"origem", repo, isolation:"worktree"};
  const second = {id:"parte2", task_key:"origem", status:"running"};
  const sha = git(repo, ["rev-parse","HEAD"]);
  const hint = async (body, runs = [first]) => {
    await suggestKondo(first, {body}, () => runs, true);
    return body.kondo.suggested_command;
  };
  assert(await hint({error:"uncommitted"}) === "kondo brief origem");
  const accepted = () => ({ok_to_merge:true, result_sha:sha});
  assert((await hint(accepted())).startsWith("kondo move origem review --ref commit:" + sha));
  assert(await hint(accepted(), [first,second]) === "kondo brief origem");
  assert(git(repo,["status","--porcelain"]) === "");
  fs.appendFileSync(path.join(dir, "plan.md"), "- [ ] Sem evidência\n");
  assert(await hint(accepted()) === "kondo brief origem");
});

test("cleanup --list, --merged e stale_worktrees removem só o que já foi integrado ou sumiu", () => {
  const repo = makeRepo("cleanup-batch");
  const env = { ORCHESTRATOR_CODEX_BIN: writeFake("ok") };

  // 1. merged: com commit integrado em HEAD
  const rMerged = run(["prepare", "--repo", repo, "--task", task(repo, { id: "wt-merged" })], env);
  fs.writeFileSync(path.join(rMerged.body.run.worktree, "merged.txt"), "ok\n");
  git(rMerged.body.run.worktree, ["add", "merged.txt"]);
  git(rMerged.body.run.worktree, ["commit", "-m", "feat: merged"]);
  git(repo, ["merge", "--no-ff", "regente/wt-merged", "-m", "merge wt-merged"]);

  // 2. unmerged: commit não integrado
  const rUnmerged = run(["prepare", "--repo", repo, "--task", task(repo, { id: "wt-unmerged" })], env);
  fs.writeFileSync(path.join(rUnmerged.body.run.worktree, "unmerged.txt"), "pendente\n");
  git(rUnmerged.body.run.worktree, ["add", "unmerged.txt"]);
  git(rUnmerged.body.run.worktree, ["commit", "-m", "feat: unmerged"]);

  // 3. dirty: alteração não commitada
  const rDirty = run(["prepare", "--repo", repo, "--task", task(repo, { id: "wt-dirty" })], env);
  fs.writeFileSync(path.join(rDirty.body.run.worktree, "dirty.txt"), "sujo\n");

  // 4. prepared: recém-preparada, ainda não executada
  const rPrepared = run(["prepare", "--repo", repo, "--task", task(repo, { id: "wt-prepared" })], env);

  // 5. missing_dir: pasta apagada manualmente, branch já ancestral de HEAD
  const rMissing = run(["prepare", "--repo", repo, "--task", task(repo, { id: "wt-missing" })], env);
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

test("cleanup cobre squash, detached HEAD, prepared antigo, órfãos, prune isolado e shot fora do repo", () => {
  const repo = makeRepo("cleanup-edge");
  const env = { ORCHESTRATOR_CODEX_BIN: writeFake("ok") };

  // 1. squash merge (não é ancestral, mas árvore coincide com HEAD)
  const rSquash = run(["prepare", "--repo", repo, "--task", task(repo, { id: "wt-squash" })], env);
  fs.writeFileSync(path.join(rSquash.body.run.worktree, "squash.txt"), "squashed\n");
  git(rSquash.body.run.worktree, ["add", "squash.txt"]);
  git(rSquash.body.run.worktree, ["commit", "-m", "feat: squash"]);
  git(repo, ["merge", "--squash", "regente/wt-squash"]);
  git(repo, ["commit", "-m", "squash wt-squash"]);

  // 2. detached HEAD na worktree (branch fica em base_sha, mas há commit destacado)
  const rDetached = run(["prepare", "--repo", repo, "--task", task(repo, { id: "wt-detached" })], env);
  git(rDetached.body.run.worktree, ["checkout", "--detach", "HEAD"]);
  fs.writeFileSync(path.join(rDetached.body.run.worktree, "detached.txt"), "solto\n");
  git(rDetached.body.run.worktree, ["add", "detached.txt"]);
  git(rDetached.body.run.worktree, ["commit", "-m", "commit destacado"]);

  // 3. prepared antigo (> 4h) -> stale_prepared em needs_confirmation
  const rOldPrep = run(["prepare", "--repo", repo, "--task", task(repo, { id: "wt-old-prep" })], env);
  const runFile = path.join(path.dirname(path.dirname(rOldPrep.body.run.log_stdout)), "runs", "wt-old-prep.json");
  const oldRun = JSON.parse(fs.readFileSync(runFile, "utf8"));
  oldRun.created_at = new Date(Date.now() - 5 * 3600 * 1000).toISOString();
  fs.writeFileSync(runFile, JSON.stringify(oldRun));

  // 4. missing_dir não faz prune global em worktree externa do usuário cuja pasta sumiu
  const extWt = path.join(scratch, "user-external-wt");
  git(repo, ["worktree", "add", "--detach", extWt, "HEAD"]);
  fs.rmSync(extWt, { recursive: true, force: true });
  const rMissing = run(["prepare", "--repo", repo, "--task", task(repo, { id: "wt-missing-iso" })], env);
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

  // 6. shot sem --out-dir salva fora do repositório (no estado do Regente)
  const pw = writePlaywrightFake();
  const shots = run(["shot", "--repo", repo, "--shot", "http://localhost:5173/", "--widths", "390"], { ORCHESTRATOR_PLAYWRIGHT_BIN: pw });
  assert(shots.status === 0 && shots.body.files.length === 1, JSON.stringify(shots.body));
  assert(shots.body.out_dir.startsWith(path.join(scratch, "state")), JSON.stringify(shots.body));
  assert(git(repo, ["status", "--porcelain"]) === "", "shot sujou o repositório");
});

const commitAs = (args) => ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args];

test("cleanup --delete-branch só apaga branch integrada; commits fora do HEAD exigem --discard", () => {
  const repo = makeRepo("cleanup-branch");
  const env = { ORCHESTRATOR_CODEX_BIN: writeFake("ok") };
  const wt = run(["prepare", "--repo", repo, "--task", task(repo, { id: "cb-run" })], env).body.run.worktree;
  assert(run(["start", "--repo", repo, "--run", "cb-run"], { ...env, FAKE_MODE: "ok" }).status === 0, "start");
  git(wt, ["add", "from-executor.txt"]);
  git(wt, commitAs(["commit", "-m", "trabalho"]));
  const refused = run(["cleanup", "--repo", repo, "--run", "cb-run", "--yes", "--delete-branch"]);
  assert(refused.status === 8 && refused.body.error === "branch_unmerged" && /--discard/.test(refused.body.next_action), JSON.stringify(refused.body));
  assert(fs.existsSync(wt) && git(repo, ["branch", "--list", "regente/cb-run"]), "a recusa removeu algo");
  const forced = run(["cleanup", "--repo", repo, "--run", "cb-run", "--yes", "--delete-branch", "--discard"]);
  assert(forced.status === 0 && forced.body.run.branch_deleted === true, JSON.stringify(forced.body));
  assert(!git(repo, ["branch", "--list", "regente/cb-run"]), "branch ficou");
});

test("diff com config de agente e risco alto: o revisor roda numa pasta neutra e o aceite fica possível", () => {
  const env = { ORCHESTRATOR_CLAUDE_BIN: writeClaudeFake(), ORCHESTRATOR_CODEX_BIN: writeFake("ok"), CLAUDECODE: "" };
  run(["probe", "--canary", "claude"], env);
  const repo = makeRepo("cfg-neutro");
  const opts = ["--repo", repo, "--run", "neutro"];
  const wt = run(["prepare", "--repo", repo, "--task", task(repo, { id: "neutro", risk: "high", allowed_paths: ["from-executor.txt", ".claude/"] })], env).body.run.worktree;
  assert(run(["start", ...opts], { ...env, FAKE_MODE: "ok" }).status === 0, "start");
  fs.mkdirSync(path.join(wt, ".claude"));
  fs.writeFileSync(path.join(wt, ".claude", "settings.json"), '{"hooks":{}}\n');
  const verified = run(["verify", ...opts], env);
  assert(verified.status === 0 && verified.body.next_action === "review", JSON.stringify(verified.body).slice(0, 600));
  const cwdOut = path.join(scratch, "neutro-cwd.txt");
  const argsOut = path.join(scratch, "neutro-args.json");
  const rev = run(["review", ...opts, "--executor", "claude", "--model", "opus"], { ...env, FAKE_CWD_OUT: cwdOut, FAKE_ARGS_OUT: argsOut,
    FAKE_REVIEW: JSON.stringify({ summary: "s", findings: [], diff_read: true, files_reviewed: [".claude/settings.json", "from-executor.txt"], limitations: [] }) });
  assert(rev.status === 0 && rev.body.review.context === "neutral", JSON.stringify(rev.body).slice(0, 800));
  assert(path.basename(fs.readFileSync(cwdOut, "utf8")).startsWith("attachments-"), "o revisor rodou na worktree");
  const prompt = JSON.parse(fs.readFileSync(argsOut, "utf8"))[1];
  assert(prompt.includes("regente-contrato.json") && prompt.includes(".claude/settings.json") && !prompt.includes(wt), prompt.slice(0, 600));
  const accepted = run(["verdict", ...opts, "--accepted", "yes"]);
  assert(accepted.status === 0, JSON.stringify(accepted.body).slice(0, 600));
});

test("revisão pelo Claude dentro do Claude Code: handoff com prompt e parecer registrado com --record", () => {
  const env = { ORCHESTRATOR_CODEX_BIN: writeFake("ok") };
  const repo = makeRepo("record");
  const opts = ["--repo", repo, "--run", "rec"];
  run(["prepare", "--repo", repo, "--task", task(repo, { id: "rec", risk: "high" })], env);
  assert(run(["start", ...opts], { ...env, FAKE_MODE: "ok" }).status === 0, "start");
  assert(run(["verify", ...opts], env).body.next_action === "review", "verify");
  const handoff = run(["review", ...opts, "--executor", "claude", "--model", "opus"], { ...env, CLAUDECODE: "1" });
  assert(handoff.status === 0 && handoff.body.handoff?.via === "agent_tool" && /--record/.test(handoff.body.next_action), JSON.stringify(handoff.body));
  const prompt = fs.readFileSync(handoff.body.handoff.prompt_file, "utf8");
  assert(prompt.includes("from-executor.txt") && prompt.includes("regente-diff.txt") && prompt.includes("resolutions"), prompt.slice(0, 600));
  assert(fs.readFileSync(path.join(path.dirname(handoff.body.handoff.prompt_file), "regente-diff.txt"), "utf8").includes("from-executor.txt"), "diff do handoff");
  const parecer = path.join(scratch, "parecer.json");
  fs.writeFileSync(parecer, JSON.stringify({ summary: "s", findings: [] }));
  const invalid = run(["review", ...opts, "--record", parecer, "--model", "opus"], env);
  assert(invalid.status === 8 && invalid.body.error === "invalid_review" && invalid.body.errors.some((e) => e.includes("diff_read")), JSON.stringify(invalid.body));
  fs.writeFileSync(parecer, JSON.stringify({ summary: "ok", findings: [], diff_read: true, files_reviewed: ["from-executor.txt"], limitations: [], supplemental_sha256: null, resolutions: [] }));
  assert(run(["review", ...opts, "--record", parecer, "--model", "opus", "--diff-hash", "0".repeat(64)], env).body.error === "diff_changed_before_review", "diff-hash velho");
  assert(run(["review", ...opts, "--record", parecer, "--model", "gpt-6.2-sol"], env).body.error === "same_family", "família desconhecida");
  assert(run(["verdict", ...opts, "--accepted", "yes"]).body.error === "review_required", "aceitou sem revisão");
  const recorded = run(["review", ...opts, "--record", parecer, "--model", "opus", "--diff-hash", handoff.body.handoff.diff_hash], env);
  assert(recorded.status === 0 && recorded.body.review.executor === "claude" && recorded.body.review.model === "opus" &&
    recorded.body.review.via === "agent_tool" && recorded.body.review.base_sha && recorded.body.review.valid, JSON.stringify(recorded.body));
  assert(run(["verdict", ...opts, "--accepted", "yes"]).status === 0, "aceite com o parecer registrado");
});

test("execução por Claude dentro do Claude Code fica em handoff com prompt próprio e o verify fecha o ciclo", () => {
  const repo = makeRepo("handoff-run");
  const planned = run(["plan", "--repo", repo, "--task", task(repo, { id: "hand", executor: "claude", model: "sonnet" })], { CLAUDECODE: "1" });
  const started = run(["run", "--repo", repo, "--approved", planned.body.plan_id], { CLAUDECODE: "1" });
  assert(started.status === 0 && started.body.run.status === "handoff" && started.body.run.writes_used === 1, JSON.stringify(started.body));
  const file = started.body.handoff_file;
  assert(/handoffs\/hand\.md$/.test(file) && started.body.next_action.includes(file) && /regente:build/.test(started.body.next_action), JSON.stringify(started.body));
  const wt = started.body.run.worktree;
  const text = fs.readFileSync(file, "utf8");
  assert(path.isAbsolute(wt) && text.includes(wt) && text.includes("from-executor.txt") && text.includes('["test","-f","README.md"]') &&
    text.includes("sonnet") && text.includes("Faça o ajuste local"), text);
  assert(run(["status", "--repo", repo, "--run", "hand"]).body.run.status === "handoff", "status");
  const merged = run(["cleanup", "--repo", repo, "--merged", "--yes"]);
  assert(fs.existsSync(wt) && merged.body.skipped.some((item) => item.id === "hand" && item.state === "handoff"), JSON.stringify(merged.body));
  fs.writeFileSync(path.join(wt, "from-claude.txt"), "ok\n");
  const verified = run(["verify", "--repo", repo, "--run", "hand"]);
  assert(verified.status === 0 && verified.body.run.status === "completed", JSON.stringify(verified.body).slice(0, 600));
});

test("revisão e verificação deixam de valer quando a base muda, mesmo com o mesmo diff", () => {
  const env = { ORCHESTRATOR_CODEX_BIN: writeFake("ok"), ORCHESTRATOR_CLAUDE_BIN: writeClaudeFake(), CLAUDECODE: "" };
  run(["probe", "--canary", "claude"], env);
  const repo = makeRepo("base-presa");
  const opts = ["--repo", repo, "--run", "presa"];
  const planned = run(["plan", "--repo", repo, "--task", task(repo, { id: "presa", risk: "high" })], env);
  const result = run(["run", "--repo", repo, "--approved", planned.body.plan_id], env);
  assert(result.status === 0, JSON.stringify(result.body).slice(0, 600));
  const wt = result.body.run.worktree;
  assert(run(["review", ...opts, "--executor", "claude", "--model", "opus"], env).status === 0, "review");
  const before = run(["status", ...opts]).body.run.diff_hash;
  git(wt, ["add", "from-executor.txt"]);
  git(wt, commitAs(["commit", "-m", "feito"]));
  fs.writeFileSync(path.join(repo, "outro.txt"), "de outra sessão\n");
  git(repo, ["add", "outro.txt"]);
  git(repo, commitAs(["commit", "-m", "outro"]));
  run(["guard-rebase", ...opts, "--yes"]);
  git(wt, commitAs(["rebase", "-q", "main"]));
  const verified = run(["verify", ...opts], env);
  assert(verified.status === 0 && verified.body.run.diff_hash === before && verified.body.next_action === "review", JSON.stringify(verified.body).slice(0, 600));
  assert(run(["verdict", ...opts, "--accepted", "yes"]).body.error === "review_required", "a revisão sobreviveu ao rebase");
});

test("guarda vê troca de branch e mudança só no índice do checkout principal", () => {
  const env = { ORCHESTRATOR_CODEX_BIN: writeFake("ok") };
  const repo = makeRepo("guarda-indice");
  const stage = (content) => {
    fs.writeFileSync(path.join(repo, "README.md"), content);
    git(repo, ["add", "README.md"]);
    fs.writeFileSync(path.join(repo, "README.md"), "disco\n");
  };
  stage("indice-a\n");
  const opts = ["--repo", repo, "--run", "gi"];
  assert(run(["prepare", "--repo", repo, "--task", task(repo, { id: "gi" })], env).status === 0, "prepare");
  assert(run(["start", ...opts], { ...env, FAKE_MODE: "ok" }).status === 0, "start");
  stage("indice-b\n");
  const staged = run(["collect", ...opts]);
  assert(staged.status === 5 && staged.body.guard.main.changed.includes("README.md"), JSON.stringify(staged.body).slice(0, 600));
  stage("indice-a\n");
  assert(run(["collect", ...opts]).status === 0, "o índice voltou e a guarda não");
  git(repo, ["checkout", "-q", "-b", "outra"]);
  const branch = run(["collect", ...opts]);
  assert(branch.status === 5 && branch.body.guard.main.branch_changed === true && branch.body.guard.reason === "main_modified", JSON.stringify(branch.body).slice(0, 600));
});

test("setup.link só copia arquivo ignorado pelo git", () => {
  const repo = makeRepo("link-destino");
  fs.writeFileSync(path.join(repo, ".gitignore"), "*.local\n");
  git(repo, ["add", ".gitignore"]);
  git(repo, commitAs(["commit", "-m", "ignore"]));
  fs.writeFileSync(path.join(repo, "config.local"), "local\n");
  const tracked = run(["prepare", "--repo", repo, "--task", task(repo, { id: "lk-tracked", setup: { link: ["README.md"] } })]);
  assert(tracked.status === 2 && /ignorado/.test(tracked.body.error), JSON.stringify(tracked.body));
  const gitDir = run(["prepare", "--repo", repo, "--task", task(repo, { id: "lk-git", setup: { link: [".git/config"] } })]);
  assert(gitDir.status === 2 && /inválido/.test(gitDir.body.error), JSON.stringify(gitDir.body));
  const ok = run(["prepare", "--repo", repo, "--task", task(repo, { id: "lk-ok", setup: { link: ["config.local"] } })]);
  assert(ok.status === 0 && fs.readFileSync(path.join(ok.body.run.worktree, "config.local"), "utf8") === "local\n", JSON.stringify(ok.body).slice(0, 600));
});

test("cleanup --list acha worktree órfã na pasta de worktrees do repositório", () => {
  const repo = makeRepo("orfas-hash");
  const wt = run(["prepare", "--repo", repo, "--task", task(repo, { id: "orfa" })], { ORCHESTRATOR_CODEX_BIN: writeFake("ok") }).body.run.worktree;
  const orphan = path.join(path.dirname(wt), "sem-run");
  git(repo, ["worktree", "add", "-q", "--detach", orphan]);
  const list = run(["cleanup", "--repo", repo, "--list"]);
  assert(list.body.orphans.some((item) => item.kind === "worktree" && item.path === fs.realpathSync(orphan)), JSON.stringify(list.body.orphans));
  assert(!list.body.orphans.some((item) => item.path === fs.realpathSync(wt)), "a worktree da execução virou órfã");
});

test("merge-check aceita --tolerated depois do veredito", () => {
  const env = { ORCHESTRATOR_CODEX_BIN: writeFake("ok") };
  const repo = makeRepo("merge-tolerado");
  const opts = ["--repo", repo, "--run", "mt"];
  const wt = run(["prepare", "--repo", repo, "--task", task(repo, { id: "mt" })], env).body.run.worktree;
  assert(run(["start", ...opts], { ...env, FAKE_MODE: "ok" }).status === 0, "start");
  git(wt, ["add", "from-executor.txt"]);
  git(wt, commitAs(["commit", "-m", "feito"]));
  assert(run(["verify", ...opts]).status === 0, "verify");
  assert(run(["verdict", ...opts, "--accepted", "yes"]).status === 0, "verdict");
  fs.mkdirSync(path.join(repo, ".kondo", "cards"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".kondo", "cards", "nota.md"), "do coordenador\n");
  const asked = run(["merge-check", ...opts]);
  assert(asked.body.error === "tolerated_ack_required" && asked.body.tolerated_hash, JSON.stringify(asked.body));
  const merged = run(["merge-check", ...opts, "--tolerated", asked.body.tolerated_hash]);
  assert(merged.status === 0 && merged.body.ok_to_merge, JSON.stringify(merged.body));
});

test("ask: resposta vazia é erro, --check não reserva o job e o modelo efetivo sai do JSONL", () => {
  const codex = writeFake("ok");
  const agy = writeFake("agy");
  const env = { ORCHESTRATOR_CODEX_BIN: codex, ORCHESTRATOR_AGY_BIN: agy };
  run(["probe", "--canary"], { ...env, FAKE_CANARY: "contain" });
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
  assert(planned.status === 0 && planned.body.warnings?.some((item) => item.includes("lib")), JSON.stringify(planned.body).slice(0, 600));
  const result = run(["run", "--repo", repo, "--approved", planned.body.plan_id], env);
  assert(result.status === 0 && result.body.warnings?.some((item) => /Submódulos vazios.*lib/.test(item)), JSON.stringify(result.body).slice(0, 600));
});

test("brief_path saiu do contrato e critério lento vira acceptance_timeout", () => {
  const repo = makeRepo("contrato-p1");
  const briefPath = run(["plan", "--repo", repo, "--task", task(repo, { id: "bp", brief: undefined, brief_path: "/etc/hosts" })]);
  assert(briefPath.status === 2 && /brief_path/.test(briefPath.body.error), JSON.stringify(briefPath.body));
  const env = { ORCHESTRATOR_CODEX_BIN: writeFake("ok"), ORCHESTRATOR_CHECK_TIMEOUT_SEC: "1" };
  const planned = run(["plan", "--repo", repo, "--task", task(repo, { id: "lento", acceptance: [["sleep", "5"]] })], env);
  const result = run(["run", "--repo", repo, "--approved", planned.body.plan_id], env);
  assert(result.body.error === "acceptance_timeout" && /sleep/.test(result.body.next_action) && result.body.run.verification.checks[0].timed_out, JSON.stringify(result.body).slice(0, 800));
});

test("aprovação do amend sobrevive a uma coleta no meio", () => {
  const repo = makeRepo("amend-coleta");
  const args = ["--repo", repo, "--run", "amc"];
  const wt = run(["prepare", "--repo", repo, "--task", task(repo, { id: "amc", executor: "claude" })]).body.run.worktree;
  assert(run(["note-write", ...args]).status === 0, "note-write");
  fs.writeFileSync(path.join(wt, "extra.txt"), "x");
  const cmd = ["amend", ...args, "--allow-path", "extra.txt"];
  const approval = run(cmd).body.approval;
  assert(run(["collect", ...args]).status === 0, "collect");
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
