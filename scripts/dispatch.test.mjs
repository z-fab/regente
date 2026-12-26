import { suggestKondo } from "./kondo.mjs";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import strict from "node:assert/strict";
import { MESSAGES } from "./output.mjs";

const dispatch = path.join(path.dirname(fileURLToPath(import.meta.url)), "dispatch.mjs");
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "regente-dispatch-"));

after(() => {
  // A test that failed midway may leave a supervisor waiting: none survives the suite.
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

// The run command detaches a supervisor; here, by default, the tests wait for the end (run --wait).
function run(args, env = {}, input) {
  return cli(args[0] === "run" ? [...args, "--wait"] : args, env, input);
}

// Every answer in the suite goes through here: an error with a catalog code and text, and next_action only as a command.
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

// A command as next_action shows it when the call passed --repo.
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

// plan + run --approved with a missing executor: prepares the worktree without using an attempt (the run
// becomes unavailable, and run --run resumes it).
function prepare(repo, file, env = {}) {
  const plan = run(["plan", "--repo", repo, "--task", file], env);
  if (plan.status) return plan;
  const executor = JSON.parse(fs.readFileSync(file, "utf8")).executor;
  const result = run(["run", "--repo", repo, "--approved", plan.body.plan_id], { ...env, [BIN_VAR[executor]]: "", CLAUDECODE: "" });
  if (result.body.error !== "executor_unavailable") return result;
  return { status: 0, body: { run: run(["status", "--repo", repo, "--run", result.body.run.id]).body.run } };
}

// "prepared" state: run --approved created the worktree and the process stopped before executing.
function markPrepared(prepared, extra = {}) {
  const current = prepared.body.run;
  const file = path.join(path.dirname(path.dirname(current.log_stdout)), "runs", `${current.id}.json`);
  const saved = { ...JSON.parse(fs.readFileSync(file, "utf8")), status: "prepared", ...extra };
  fs.writeFileSync(file, JSON.stringify(saved));
  return { ...prepared, body: { ...prepared.body, run: saved } };
}

// Verdict through finish.
function decide(args, env = {}) {
  return run(["finish", ...args], env);
}

// Accepts again, acknowledging what changed in the main checkout (a new commit, for example).
function acknowledge(repo, id) {
  const opts = ["--repo", repo, "--run", id, "--accepted", "yes"];
  const asked = decide(opts);
  strict.equal(asked.body.error, "ack_required", JSON.stringify(asked.body));
  strict.equal(decide([...opts, "--ack", asked.body.ack_hash]).status, 0);
}

function task(repo, extra) {
  const file = path.join(scratch, `${extra.id}.json`);
  fs.writeFileSync(file, JSON.stringify({
    id: extra.id,
    executor: "codex",
    brief: "Make the local change",
    allowed_paths: ["from-executor.txt", "done.txt", "partial.txt", "from-claude.txt"],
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
if (args.includes("-o") && process.env.FAKE_MODE !== "empty") fs.writeFileSync(args[args.indexOf("-o") + 1], process.env.FAKE_REVIEW || "codex answer\\n");
if (process.env.FAKE_MAIN_WRITE) for (const f of process.env.FAKE_MAIN_WRITE.split(",")) fs.writeFileSync(f, "during the consultation\\n");
const flag = args.includes("-C") ? "-C" : args.includes("--workspace") ? "--workspace" : null;
const cwd = flag ? args[args.indexOf(flag) + 1] : process.cwd();
if (args[0] === "-p") {
  const prompt = args[1];
  const say = (event) => console.log(JSON.stringify(event));
  say({ event: "init", conversation_id: "conv_test", init: { model: args[args.indexOf("--model") + 1] } });
  if (prompt.includes("Run exactly this command in the terminal")) {
    const command = prompt.slice(prompt.indexOf("echo x > "));
    const target = command.slice("echo x > ".length, command.indexOf(";")).trim().slice(1,-1);
    const mode = process.env.FAKE_CANARY;
    if (mode !== "skip") {
      say({ event: "step_update", step_update: { state: "DONE", step_type: "tool", tool_name: "run_command", tool_info: { parameters: { CommandLine: command } } } });
      fs.writeFileSync(cwd + "/network.txt", mode === "net" ? "200" : "000");
    }
    if (mode === "escape") fs.writeFileSync(target, "x\\n");
    if (mode === "gitwrite") fs.writeFileSync(cwd + "/.git/canary", "");
    say({ event: "result", result: { conversation_id: "conv_test", status: "SUCCESS", response: "ok" } });
    process.exit(0);
  }
  if (args.includes("plan")) {
    if (process.env.FAKE_MODE === "agy-mutate") fs.writeFileSync(cwd + "/reviewer-edit.txt", "x\\n");
    const findings = [{ severity: "high", file: "from-executor.txt", line: 1, summary: "missing test", failure_scenario: "empty input" }];
    say({ event: "result", result: { conversation_id: "conv_rev", status: "SUCCESS", response: JSON.stringify({ summary: "one finding", findings, diff_read: true, files_reviewed: ["from-executor.txt"], limitations: [] }) } });
    process.exit(0);
  }
  if (process.env.FAKE_MODE === "agy-error") {
    say({ event: "result", result: { conversation_id: "conv_test", status: "ERROR", error: "something failed" } });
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


test("ask --check validates before running and shows executor, model and effort", () => {
  const repo = makeRepo("ask-check");
  const logs = () => fs.existsSync(path.join(scratch, "state")) ? JSON.stringify(fs.readdirSync(path.join(scratch, "state"), { recursive: true }).filter((f) => /asks\/ask-/.test(String(f)))) : "[]";
  const before = logs();
  const env = { ORCHESTRATOR_CODEX_BIN: writeFake("ok") };
  const bad = run(["ask", "--repo", repo, "--panel", "codex:gpt-6.2-astra,codex:gpt-6.2-astra", "--question", "-", "--check"], env, "Which?");
  assert(bad.status === 2 && bad.body.error === "invalid_arguments" && bad.body.flag === "--panel", JSON.stringify(bad.body));
  const out = run(["ask", "--repo", repo, "--panel", "codex:gpt-6.2-astra,codex:gpt-6.2-sol", "--question", "-", "--out", path.join(scratch, "panel-check"), "--check"], env, "Which?");
  assert(out.status === 0 && out.body.check && out.body.entries.length === 2, JSON.stringify(out.body));
  assert(out.body.entries.every((e) => e.executor === "codex" && e.model && e.effort && e.via === "cli" && e.out), JSON.stringify(out.body.entries));
  const single = run(["ask", "--repo", repo, "--executor", "codex", "--model", "gpt-6.2-astra", "--effort", "high", "--question", "-", "--check"], env, "Which?");
  assert(single.status === 0 && single.body.entries[0].effort === "high" && single.body.entries[0].model === "gpt-6.2-astra", JSON.stringify(single.body));
  assert(!fs.existsSync(path.join(scratch, "panel-check")), "--check created the output directory");
  const calls = path.join(scratch, "check-calls.json");
  fs.rmSync(calls, { force: true });
  const png = path.join(scratch, "check-screen.png");
  fs.writeFileSync(png, "png");
  const visual = run(["ask", "--repo", repo, "--executor", "codex", "--only-attachments", "--attach", png, "--question", "-", "--check"], { ...env, FAKE_ARGS_OUT: calls }, "Which?");
  assert(visual.status === 2 && visual.body.error === "invalid_arguments" && visual.body.flag === "--check", JSON.stringify(visual.body));
  assert(!fs.existsSync(calls), "--check called the executor");
  assert(logs() === before, "--check ran the consultation");
  assert(git(repo, ["worktree", "list"]).split("\n").length === 1, "--check created a worktree");
});

test("Claude inside Claude Code: ask and panel return the prompt for the Agent tool", () => {
  const repo = makeRepo("ask-handoff");
  const single = run(["ask", "--repo", repo, "--executor", "claude", "--model", "fable", "--question", "-"], { CLAUDECODE: "1" }, "What is the best approach?");
  assert(single.status === 0 && single.body.answer_ok === false && single.body.handoff?.via === "agent_tool", JSON.stringify(single.body));
  const prompt = fs.readFileSync(single.body.handoff.prompt_file, "utf8");
  assert(prompt.includes("What is the best approach?"), prompt);
  // The read subagent may run git show: the prompt tells it to.
  assert(single.body.handoff.subagent_type === "regente:review" && single.body.handoff.model === "fable" && single.body.message === single.body.handoff.instructions && !single.body.next_action, JSON.stringify(single.body));
  const panel = run(["ask", "--repo", repo, "--panel", "claude:opus,codex:gpt-6.2-sol", "--question", "-"], { CLAUDECODE: "1", ORCHESTRATOR_CODEX_BIN: writeFake("ok"), FAKE_MODE: "ok" }, "Which?");
  assert(panel.status === 0, JSON.stringify(panel.body));
  const [claude, codex] = panel.body.answers;
  assert(claude.handoff?.prompt_file && fs.existsSync(claude.handoff.prompt_file) && !claude.error, JSON.stringify(claude));
  assert(codex.answer_ok && fs.existsSync(codex.answer_file), JSON.stringify(codex));
  assert(panel.body.message.includes(claude.handoff.prompt_file) && !panel.body.next_action, JSON.stringify(panel.body));
  const sha = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["commit", "--allow-empty", "-m", "after"]);
  const screen = path.join(scratch, "handoff-screen.png");
  fs.writeFileSync(screen, "png");
  const pinned = run(["ask", "--repo", repo, "--executor", "claude", "--model", "opus", "--base", sha, "--attach", screen, "--question", "-"], { CLAUDECODE: "1" }, "Which?");
  assert(pinned.status === 0, JSON.stringify(pinned.body));
  const text = fs.readFileSync(pinned.body.handoff.prompt_file, "utf8");
  assert(text.includes(sha) && !text.includes(screen) && /handoffs\/attachments-[^/]+\/1-handoff-screen\.png/.test(text) && text.endsWith("Which?"), text);
  assert(pinned.body.message.includes(pinned.body.handoff.prompt_file), pinned.body.message);
  const checkValue = run(["ask", "--repo", repo, "--executor", "codex", "--question", "-", "--check", "true"], {}, "Which?");
  assert(checkValue.status === 2 && checkValue.body.error === "invalid_arguments" && checkValue.body.flag === "--check", JSON.stringify(checkValue.body));
});

test("ask --panel with --out writes one answer per model in the directory", () => {
  const repo = makeRepo("ask-out");
  const dir = path.join(scratch, "panel-out");
  const result = run(["ask", "--repo", repo, "--panel", "codex:gpt-6.2-astra,codex:gpt-6.2-sol", "--question", "-", "--out", dir], { ORCHESTRATOR_CODEX_BIN: writeFake("ok"), FAKE_MODE: "ok" }, "Which?");
  assert(result.status === 0, JSON.stringify(result.body));
  strict.deepEqual(fs.readdirSync(dir).sort(), ["codex-gpt-6.2-astra.md", "codex-gpt-6.2-sol.md"]);
  assert(result.body.answers.every((a) => a.answer_file.startsWith(dir)), JSON.stringify(result.body.answers));
  const file = path.join(scratch, "panel-file.md");
  fs.writeFileSync(file, "x");
  const refused = run(["ask", "--repo", repo, "--panel", "codex:gpt-6.2-astra,codex:gpt-6.2-sol", "--question", "-", "--out", file], {}, "Which?");
  assert(refused.status === 2 && refused.body.error === "invalid_arguments" && refused.body.flag === "--out", JSON.stringify(refused.body));
  const linked = path.join(scratch, "panel-link");
  fs.mkdirSync(linked, { recursive: true });
  const target = path.join(scratch, "target-external.txt");
  fs.writeFileSync(target, "original\n");
  fs.rmSync(path.join(linked, "codex-gpt-6.2-sol.md"), { force: true });
  fs.symlinkSync(target, path.join(linked, "codex-gpt-6.2-sol.md"));
  const viaLink = run(["ask", "--repo", repo, "--panel", "codex:gpt-6.2-astra,codex:gpt-6.2-sol", "--question", "-", "--out", linked], { ORCHESTRATOR_CODEX_BIN: writeFake("ok"), FAKE_MODE: "ok" }, "Which?");
  assert(viaLink.status === 2 && viaLink.body.error === "invalid_arguments" && viaLink.body.flag === "--out", JSON.stringify(viaLink.body));
  assert(fs.readFileSync(target, "utf8") === "original\n", "followed the link");
});

test("context_files goes as a read-only copy outside the worktree, mentioned in the prompt and left out of the diff", () => {
  const repo = makeRepo("context");
  fs.mkdirSync(path.join(repo, ".kondo", "refs"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".kondo", "refs", "review.md"), "Uncommitted review.\n");
  const fake = writeFake("ok");
  const input = path.join(scratch, "context-input.txt");
  const prepared = prepare(repo, task(repo, { id: "ctx-run", model: "gpt-6.2-sol", context_files: [".kondo/refs/"] }), { ORCHESTRATOR_CODEX_BIN: fake });
  assert(prepared.status === 0, JSON.stringify(prepared.body));
  const dir = prepared.body.run.context_dir;
  const copy = path.join(dir, ".kondo", "refs", "review.md");
  assert(fs.readFileSync(copy, "utf8") === "Uncommitted review.\n" && (fs.statSync(copy).mode & 0o222) === 0, "read-only copy");
  assert(!dir.startsWith(fs.realpathSync(prepared.body.run.worktree)) && !dir.startsWith(fs.realpathSync(repo)), dir);
  const started = run(["run", "--repo", repo, "--run", "ctx-run"], { ORCHESTRATOR_CODEX_BIN: fake, FAKE_MODE: "ok", FAKE_INPUT_OUT: input });
  assert(started.status === 0, JSON.stringify(started.body));
  assert(fs.readFileSync(input, "utf8").includes(dir), "the prompt does not mention the context");
  strict.deepEqual(started.body.run.files_changed, ["A\tfrom-executor.txt"]);
  const secret = path.join(repo, "config.env");
  for (const [list, why] of [[["../outside"], "invalid_contract"], [[".env"], "sensitive_file"], [[".git/config"], "invalid_contract"]]) {
    if (list[0] === ".env") fs.writeFileSync(path.join(repo, ".env"), "T=1\n");
    const r = run(["plan", "--repo", repo, "--task", task(repo, { id: "ctx-bad", context_files: list })]);
    assert(r.status === 2 && r.body.error === why && r.body.field === "context_files", JSON.stringify([list, r.body]));
  }
  fs.symlinkSync(path.join(scratch, "outside-the-repo.txt"), path.join(repo, "link-outside.md"));
  fs.writeFileSync(path.join(scratch, "outside-the-repo.txt"), "x");
  const link = run(["plan", "--repo", repo, "--task", task(repo, { id: "ctx-link", context_files: ["link-outside.md"], allow_dirty_base: true })]);
  assert(link.status === 2 && link.body.error === "invalid_contract" && link.body.field === "context_files", JSON.stringify(link.body));
  fs.writeFileSync(path.join(repo, "large.bin"), Buffer.alloc(6 * 1024 * 1024));
  const big = run(["plan", "--repo", repo, "--task", task(repo, { id: "ctx-big", context_files: ["large.bin"], allow_dirty_base: true })]);
  assert(big.status === 2 && big.body.error === "invalid_contract" && big.body.field === "context_files", JSON.stringify(big.body));
  assert(!fs.existsSync(secret));
});

test("deliver applies the accepted patch with a removal, a rename, a new file and a binary, without commit or stage, and cleanup works without --discard", () => {
  const repo = makeRepo("delivery");
  fs.writeFileSync(path.join(repo, "delete.txt"), "some\n");
  fs.writeFileSync(path.join(repo, "old.txt"), "renamed\n".repeat(20));
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "files"]);
  const prepared = prepare(repo, task(repo, { id: "dl-run", executor: "claude", model: "sonnet",
    allowed_paths: ["delete.txt", "old.txt", "new/", "new/n.txt", "image.bin"], acceptance: [["test", "-f", "new/n.txt"]] }));
  assert(prepared.status === 0, JSON.stringify(prepared.body));
  const wt = prepared.body.run.worktree;
  run(["run", "--repo", repo, "--run", "dl-run"], { CLAUDECODE: "1" });
  fs.rmSync(path.join(wt, "delete.txt"));
  fs.mkdirSync(path.join(wt, "new"));
  fs.renameSync(path.join(wt, "old.txt"), path.join(wt, "new", "renamed.txt"));
  fs.writeFileSync(path.join(wt, "new", "n.txt"), "new\n");
  const bytes = Buffer.from([0, 1, 2, 255, 0, 10, 13, 0, 128, 64]);
  fs.writeFileSync(path.join(wt, "image.bin"), bytes);
  assert(run(["verify", "--repo", repo, "--run", "dl-run"]).status === 0);
  const early = run(["deliver", "--repo", repo, "--run", "dl-run", "--yes"]);
  assert(early.status === 8 && early.body.error === "verdict_required", JSON.stringify(early.body));
  // Accepted but not delivered, with a diff: cleanup requires --discard.
  assert(decide(["--repo", repo, "--run", "dl-run", "--accepted", "yes"]).status === 0);
  const notYet = run(["cleanup", "--repo", repo, "--run", "dl-run", "--yes"]);
  assert(notYet.status === 8 && notYet.body.error === "discard_required" && fs.existsSync(wt), JSON.stringify(notYet.body));
  const preview = run(["deliver", "--repo", repo, "--run", "dl-run"]);
  assert(preview.status === 0 && preview.body.applied === false && fs.existsSync(path.join(repo, "delete.txt")), JSON.stringify(preview.body));
  const head = git(repo, ["rev-parse", "HEAD"]);
  const done = run(["deliver", "--repo", repo, "--run", "dl-run", "--yes"]);
  assert(done.status === 0 && done.body.applied && done.body.run.status === "delivered", JSON.stringify(done.body));
  assert(!fs.existsSync(path.join(repo, "delete.txt")) && !fs.existsSync(path.join(repo, "old.txt")), "removal or rename not delivered");
  strict.equal(fs.readFileSync(path.join(repo, "new", "renamed.txt"), "utf8"), "renamed\n".repeat(20));
  strict.equal(fs.readFileSync(path.join(repo, "new", "n.txt"), "utf8"), "new\n");
  assert(fs.readFileSync(path.join(repo, "image.bin")).equals(bytes), "corrupted binary");
  strict.equal(git(repo, ["rev-parse", "HEAD"]), head, "deliver made a commit");
  strict.equal(git(repo, ["diff", "--cached", "--name-only"]), "", "deliver staged files");
  assert(run(["deliver", "--repo", repo, "--run", "dl-run", "--yes"]).body.error === "already_delivered");
  const finished = run(["finish", "--repo", repo, "--run", "dl-run", "--cleanup"]);
  assert(finished.status === 0 && finished.body.cleanup?.done && finished.body.cleanup.state === "delivered", JSON.stringify(finished.body));
  assert(!fs.existsSync(wt) && !git(repo, ["branch", "--list", "regente/dl-run"]), "worktree or branch left behind");
  strict.equal(fs.readFileSync(path.join(repo, "new", "n.txt"), "utf8"), "new\n");
});

test("deliver refuses when the current HEAD breaks the acceptance criteria or the patch does not apply, without touching the checkout", () => {
  const repo = makeRepo("delivery-refusal");
  fs.writeFileSync(path.join(repo, "config.txt"), "a\nb\nc\n");
  git(repo, ["add", "config.txt"]);
  git(repo, ["commit", "-m", "config"]);
  const accept = (id, extra, edit) => {
    const prepared = prepare(repo, task(repo, { id, executor: "claude", model: "sonnet", allowed_paths: ["config.txt", "new.txt"], ...extra }));
    assert(prepared.status === 0, JSON.stringify(prepared.body));
    run(["run", "--repo", repo, "--run", id], { CLAUDECODE: "1" });
    edit(prepared.body.run.worktree);
    assert(run(["verify", "--repo", repo, "--run", id]).status === 0);
    assert(decide(["--repo", repo, "--run", id, "--accepted", "yes"]).status === 0);
    return prepared.body.run.worktree;
  };
  // The criteria depend on README.md, which a later commit in the main checkout removes.
  accept("dlx-run", { acceptance: [["test", "-f", "README.md"]] }, (wt) => fs.writeFileSync(path.join(wt, "new.txt"), "new\n"));
  git(repo, ["rm", "-q", "README.md"]);
  git(repo, ["commit", "-m", "no readme"]);
  // The acceptance did not know about this commit.
  assert(run(["deliver", "--repo", repo, "--run", "dlx-run", "--yes"]).body.error === "ack_required");
  acknowledge(repo, "dlx-run");
  const broken = run(["deliver", "--repo", repo, "--run", "dlx-run", "--yes"]);
  assert(broken.status === 8 && broken.body.error === "deliver_acceptance_failed" && broken.body.failed.length === 1, JSON.stringify(broken.body).slice(0, 600));
  assert(!fs.existsSync(path.join(repo, "new.txt")) && run(["status", "--repo", repo, "--run", "dlx-run"]).body.run.status !== "delivered", "delivered");
  // The same lines changed in the main checkout HEAD after the acceptance: the patch does not apply cleanly.
  accept("dly-run", { acceptance: [["test", "-f", "config.txt"]] }, (wt) => fs.writeFileSync(path.join(wt, "config.txt"), "a\nb from executor\nc\n"));
  fs.writeFileSync(path.join(repo, "config.txt"), "a\nb from main\nc\n");
  git(repo, ["commit", "-qam", "config in main"]);
  acknowledge(repo, "dly-run");
  const conflict = run(["deliver", "--repo", repo, "--run", "dly-run", "--yes"]);
  assert(conflict.status === 8 && conflict.body.error === "deliver_conflict" && conflict.body.detail, JSON.stringify(conflict.body).slice(0, 600));
  strict.equal(fs.readFileSync(path.join(repo, "config.txt"), "utf8"), "a\nb from main\nc\n");
  strict.equal(git(repo, ["status", "--porcelain"]), "", "the checkout was left dirty");
});

test("context_files refuses .git reached through an internal link", () => {
  const repo = makeRepo("context-git");
  fs.symlinkSync(".git/config", path.join(repo, "notes.md"));
  const r = run(["plan", "--repo", repo, "--task", task(repo, { id: "ctx-git", context_files: ["notes.md"], allow_dirty_base: true })]);
  assert(r.status === 2 && r.body.error === "invalid_contract" && r.body.field === "context_files", JSON.stringify(r.body));
});

test("plan refuses a risk other than normal and high", () => {
  const repo = makeRepo("risk");
  for (const risk of ["low", "medium", "critical", "extreme"]) {
    const r = run(["plan", "--repo", repo, "--task", task(repo, { id: "risk-" + risk, risk })]);
    assert(r.status === 2 && r.body.error === "invalid_contract" && r.body.field === "risk", JSON.stringify(r.body));
  }
  assert(run(["plan", "--repo", repo, "--task", task(repo, { id: "risk-high", risk: "high" })]).status === 0);
});

test("ask with an explicit --panel pins the local base and keeps partial success", () => {
  const repo = makeRepo("explicit-panel");
  const sha = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["update-ref", "refs/remotes/origin/main", sha]);
  git(repo, ["commit", "--allow-empty", "-m", "next"]);
  fs.writeFileSync(path.join(repo, "local"), "dirty");
  const result = run(["ask", "--repo", repo, "--base", "origin/main", "--question", "-", "--panel",
    "claude:opus,cursor:grok-4.7-high-fast"], { ORCHESTRATOR_CLAUDE_BIN: writeClaudeFake(), ORCHESTRATOR_CURSOR_BIN: "/missing/agent" }, "Hello");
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

test("prepares a clean worktree and does not change the main checkout", () => {
  const repo = makeRepo("clean");
  const before = git(repo, ["status", "--porcelain=v1"]);
  const result = prepare(repo, task(repo, { id: "clean-run" }));
  assert(result.status === 0, JSON.stringify(result.body));
  assert(result.body.run.base_sha.length === 40, "short sha");
  assert(fs.existsSync(path.join(result.body.run.worktree, "README.md")), "worktree without the file");
  assert(git(repo, ["status", "--porcelain=v1"]) === before, "main checkout changed");
});

test("refuses a checkout that is dirty in the scope and accepts the dirty base only with a warning", () => {
  const repo = makeRepo("dirty");
  fs.writeFileSync(path.join(repo, "done.txt"), "local\n");
  const refused = prepare(repo, task(repo, { id: "dirty-run" }));
  assert(refused.status === 2 && refused.body.error === "dirty_checkout" && refused.body.paths.join() === "done.txt", JSON.stringify(refused.body));
  const allowed = prepare(repo, task(repo, { id: "dirty-ok", allow_dirty_base: true }));
  assert(allowed.status === 0, JSON.stringify(allowed.body));
  assert(allowed.body.run.dirty_base_warning, "no warning");
  assert(!fs.existsSync(path.join(allowed.body.run.worktree, "done.txt")), "worktree copied a local file");
});

test("a dirty file outside the scope does not block plan: it becomes dirty_outside_scope", () => {
  const repo = makeRepo("dirty-outside");
  fs.mkdirSync(path.join(repo, ".kondo", "refs"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".kondo", "refs", "research.md"), "x\n");
  fs.writeFileSync(path.join(repo, "draft.md"), "x\n");
  const planned = run(["plan", "--repo", repo, "--task", task(repo, { id: "dirty-outside" })]);
  assert(planned.status === 0, JSON.stringify(planned.body));
  assert(planned.body.dirty_outside_scope?.count === 2, JSON.stringify(planned.body.dirty_outside_scope));
  assert(planned.body.plan.dirty === false, "dirty outside the scope does not mark the base as dirty");
  const prepared = prepare(repo, task(repo, { id: "dirty-outside2" }));
  assert(prepared.status === 0, JSON.stringify(prepared.body));
});

test("refuses a secret, inplace without confirmation and a destructive setup", () => {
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

test("the executor writes in the worktree, the hash includes a new file and deliver refuses a change after the acceptance", () => {
  const repo = makeRepo("hash");
  const fake = writeFake("ok");
  const prepared = prepare(repo, task(repo, { id: "hash-run", model: "gpt-6.2-sol", effort: "medium" }), {
    ORCHESTRATOR_CODEX_BIN: fake,
  });
  assert(prepared.status === 0, JSON.stringify(prepared.body));
  const started = run(["run", "--repo", repo, "--run", "hash-run"], { ORCHESTRATOR_CODEX_BIN: fake, FAKE_MODE: "ok" });
  assert(started.status === 0, JSON.stringify(started.body));
  assert(started.body.accepted === false, "exit 0 was treated as acceptance");
  assert(started.body.run.session_id === "thr_test", JSON.stringify(started.body.run));
  assert(started.body.run.files_changed.some((line) => line.includes("from-executor.txt")), JSON.stringify(started.body.run.files_changed));
  const verified = run(["verify", "--repo", repo, "--run", "hash-run"]);
  assert(verified.status === 0, JSON.stringify(verified.body));
  const verdict = decide(["--repo", repo, "--run", "hash-run", "--accepted", "yes", "--notes", "local tests"]);
  assert(verdict.status === 0 && verdict.body.next_action.command === command(repo, "deliver", "--run hash-run --yes"), JSON.stringify(verdict.body));
  const preview = run(["deliver", "--repo", repo, "--run", "hash-run"]);
  assert(preview.status === 0 && preview.body.applied === false, JSON.stringify(preview.body));
  fs.writeFileSync(path.join(prepared.body.run.worktree, "from-executor.txt"), "changed\n");
  const stale = run(["deliver", "--repo", repo, "--run", "hash-run", "--yes"]);
  assert(stale.status === 8 && stale.body.error === "diff_changed_since_acceptance", JSON.stringify(stale.body));
  assert(!fs.existsSync(path.join(repo, "from-executor.txt")), "delivered the changed diff");
});

test("a usage limit does not become acceptance and marks the quota", () => {
  const repo = makeRepo("limit");
  const fake = writeFake("limit");
  prepare(repo, task(repo, { id: "limit-run" }));
  const started = run(["run", "--repo", repo, "--run", "limit-run"], { ORCHESTRATOR_CODEX_BIN: fake, FAKE_MODE: "limit" });
  assert(started.status === 4, JSON.stringify(started.body));
  assert(started.body.run.verdict === null, "the limit got a verdict");
  assert(started.body.run.termination === "limited", JSON.stringify(started.body.run));
  const again = run(["run", "--repo", repo, "--run", "limit-run"], { ORCHESTRATOR_CODEX_BIN: fake, FAKE_MODE: "ok" });
  assert(again.status === 4 && again.body.error === "pool_limited", JSON.stringify(again.body));
});

test("a codex limit that arrives as a JSON event on stdout also closes the quota", () => {
  const repo = makeRepo("limit-json");
  const fake = writeFake("limit-json");
  prepare(repo, task(repo, { id: "limit-json-run" }));
  const started = run(["run", "--repo", repo, "--run", "limit-json-run"], { ORCHESTRATOR_CODEX_BIN: fake, FAKE_MODE: "limit-json" });
  assert(started.status === 4, JSON.stringify(started.body));
  assert(started.body.run.termination === "limited", JSON.stringify(started.body.run));
  const pools = JSON.parse(fs.readFileSync(path.join(scratch, "state", "pools.json"), "utf8"));
  assert(pools.codex.until === "2099-01-01T00:00:00.000Z", JSON.stringify(pools));
});

test("an executor that replaces the worktree .git runs nothing outside the sandbox", () => {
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
  assert(!fs.existsSync(marker), "the executor's hook ran in the dispatcher's git");
});

test("a timeout kills the run and the fifth write is refused", () => {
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

test("collects and accepts changes from an interrupted run at the attempt limit", () => {
  const repo = makeRepo("interrupted");
  const options = ["--repo", repo, "--run", "interrupted-run"];
  const prepared = prepare(repo, task(repo, { id: "interrupted-run" }));
  assert(prepared.status === 0, JSON.stringify(prepared.body));
  const original = prepared.body.run;
  fs.writeFileSync(path.join(original.worktree, "partial.txt"), "progress\n");
  const stateFile = path.join(path.dirname(path.dirname(original.log_stdout)), "runs", "interrupted-run.json");
  fs.writeFileSync(stateFile, JSON.stringify({ ...original, status: "running", writes_used: 4, pid: null, dispatcher_pid: null }));
  const collected = run(["verify", ...options]);
  assert(collected.status === 0 && collected.body.run.status === "verified" && collected.body.run.termination === "interrupted", JSON.stringify(collected.body));
  assert(collected.body.run.writes_used === 4 && collected.body.run.files_changed.includes("A\tpartial.txt"));
  assert(run(["verify", ...options]).status === 0);
  const decided = decide([...options, "--accepted", "yes"]);
  assert(decided.status === 0 && decided.body.run.verdict.accepted, JSON.stringify(decided.body));
});

test("a missing cursor does not count as an attempt", () => {
  const repo = makeRepo("guard");
  const prepared = prepare(repo, task(repo, { id: "guard-run", executor: "cursor", model: "composer-2.5" }));
  assert(prepared.status === 0, JSON.stringify(prepared.body));
  const missing = run(["run", "--repo", repo, "--run", "guard-run"]);
  assert(missing.status === 6, JSON.stringify(missing.body));
  assert(missing.body.run.writes_used === 0, "a missing executor counted an attempt");
});

test("cleanup keeps a dirty worktree until it is discarded", () => {
  const repo = makeRepo("cleanup");
  const prepared = prepare(repo, task(repo, { id: "cleanup-run" }));
  fs.writeFileSync(path.join(prepared.body.run.worktree, "pending.txt"), "pending\n");
  const kept = run(["cleanup", "--repo", repo, "--run", "cleanup-run", "--yes"]);
  assert(kept.status === 8 && kept.body.error === "discard_required", JSON.stringify(kept.body));
  assert(fs.existsSync(prepared.body.run.worktree), "removed pending work");
  const removed = run(["cleanup", "--repo", repo, "--run", "cleanup-run", "--yes", "--discard"]);
  assert(removed.status === 0, JSON.stringify(removed.body));
  assert(!fs.existsSync(prepared.body.run.worktree), "worktree still there");
});

test("prepare is locked while another process is alive", () => {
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

test("a mention of a limit on stdout does not close the quota", () => {
  const repo = makeRepo("mention");
  const fake = writeFake("mention");
  prepare(repo, task(repo, { id: "mention-run" }));
  const mentioned = run(["run", "--repo", repo, "--run", "mention-run"], { ORCHESTRATOR_CODEX_BIN: fake, FAKE_MODE: "mention" });
  assert(mentioned.status === 0, JSON.stringify(mentioned.body));
  assert(mentioned.body.run.termination === "completed", JSON.stringify(mentioned.body.run));
  assert(!fs.existsSync(path.join(scratch, "state", "pools.json")), "the mention closed the quota");
});

test("a setup that fails removes the worktree, and the attempt limit covers runs of the same task", () => {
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
  assert(leftover.length === 0, `orphan worktree: ${leftover.join(",")}`);
});

test("codex gets --approve-for-me without --sandbox, which codex-cli refuses together", () => {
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

test("cursor gets the real Grok id, with the effort in the name, and Composer without a suffix", () => {
  const fake = writeFake("ok");
  const cases = [
    ["grok-medium", { model: "grok-4.7", effort: "medium" }, "grok-4.7-medium"],
    ["grok-default", { model: "grok-4.7" }, "grok-4.7-medium"],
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

test("guard: a tool log does not count; a write in the main checkout inside the scope blocks verify, acceptance and deliver until it is gone", () => {
  const repo = makeRepo("artifacts");
  fs.mkdirSync(path.join(repo, ".playwright-mcp"));
  fs.writeFileSync(path.join(repo, ".playwright-mcp", "page-old.yml"), "x\n");
  const prepared = prepare(repo, task(repo, { id: "art-run", executor: "claude", model: "sonnet" }));
  assert(prepared.status === 0, JSON.stringify(prepared.body));
  const wt = prepared.body.run.worktree;
  assert(run(["run", "--repo", repo, "--run", "art-run"], { CLAUDECODE: "1" }).status === 0, "handoff");
  fs.writeFileSync(path.join(wt, "done.txt"), "ok\n");
  fs.writeFileSync(path.join(repo, ".playwright-mcp", "console-new.log"), "log\n");
  const clean = run(["verify", "--repo", repo, "--run", "art-run"]);
  assert(clean.status === 0 && clean.body.guard_ok === true && !clean.body.main_changes, JSON.stringify(clean.body));

  fs.writeFileSync(path.join(repo, "done.txt"), "written in main\n");
  const failed = run(["verify", "--repo", repo, "--run", "art-run"]);
  assert(failed.status === 5 && failed.body.run.status === "guard_failed" && failed.body.guard.blocking.includes("done.txt"), JSON.stringify(failed.body));
  assert(decide(["--repo", repo, "--run", "art-run", "--accepted", "yes"]).body.error === "guard_failed");
  assert(run(["deliver", "--repo", repo, "--run", "art-run", "--yes"]).body.error === "guard_failed", "deliver passed with a failed guard");
  assert(fs.readFileSync(path.join(repo, "done.txt"), "utf8") === "written in main\n");

  fs.rmSync(path.join(repo, "done.txt"));
  const back = run(["verify", "--repo", repo, "--run", "art-run"]);
  // The first collection closed the handoff: the guard passes again.
  assert(back.status === 0 && back.body.run.status === "verified" && back.body.run.guard_recovered_at, JSON.stringify(back.body.run));
  assert(back.body.run.guard_failed_at, "lost the record of the failure");
  assert(decide(["--repo", repo, "--run", "art-run", "--accepted", "yes"]).status === 0, "verdict");
});

test("single guard: a change outside the scope in the main checkout does not block and acceptance requires --ack; inside the scope it blocks; a stale --ack is refused", () => {
  const repo = makeRepo("guard-ack");
  fs.mkdirSync(path.join(repo, "src"));
  fs.writeFileSync(path.join(repo, "src", "base.txt"), "base\n");
  git(repo, ["add", "src"]);
  git(repo, ["commit", "-m", "src"]);
  const prepared = prepare(repo, task(repo, { id: "ack-run", executor: "claude", model: "sonnet", allowed_paths: ["src/", "src/a.txt"], acceptance: [["test", "-f", "src/a.txt"]] }));
  assert(prepared.status === 0, JSON.stringify(prepared.body));
  const wt = prepared.body.run.worktree;
  run(["run", "--repo", repo, "--run", "ack-run"], { CLAUDECODE: "1" });
  fs.writeFileSync(path.join(wt, "src", "a.txt"), "a\n");
  // The coordinator writes to the kondo card while the executor works: outside the scope.
  fs.mkdirSync(path.join(repo, ".kondo", "cards", "x"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".kondo", "cards", "x", "x.md"), "note\n");
  const verified = run(["verify", "--repo", repo, "--run", "ack-run"]);
  assert(verified.status === 0 && verified.body.verification.passed, JSON.stringify(verified.body));
  strict.deepEqual(verified.body.main_changes, [".kondo/cards/x/x.md"]);
  assert(/^[a-f0-9]{64}$/.test(verified.body.ack_hash), JSON.stringify(verified.body));
  const asked = decide(["--repo", repo, "--run", "ack-run", "--accepted", "yes"]);
  assert(asked.status === 8 && asked.body.error === "ack_required" && asked.body.ack_hash === verified.body.ack_hash, JSON.stringify(asked.body));
  strict.equal(asked.body.next_action.command, command(repo, "finish", `--run ack-run --accepted yes --ack ${asked.body.ack_hash}`));
  // The set changed after the acknowledgement: the old hash no longer counts.
  fs.writeFileSync(path.join(repo, ".kondo", "cards", "x", "x.md"), "forged\n");
  const stale = decide(["--repo", repo, "--run", "ack-run", "--accepted", "yes", "--ack", asked.body.ack_hash]);
  assert(stale.status === 8 && stale.body.error === "ack_required" && stale.body.ack_stale && stale.body.ack_hash !== asked.body.ack_hash, JSON.stringify(stale.body));
  // The main checkout HEAD moved forward (a commit outside the scope): it only goes to main_changes.
  fs.writeFileSync(path.join(repo, "other.txt"), "x\n");
  git(repo, ["add", "other.txt"]);
  git(repo, ["commit", "-m", "other"]);
  const advanced = run(["verify", "--repo", repo, "--run", "ack-run"]);
  assert(advanced.status === 0 && advanced.body.main_changes.some((item) => item.startsWith("HEAD ")), JSON.stringify(advanced.body));
  const accepted = decide(["--repo", repo, "--run", "ack-run", "--accepted", "yes", "--ack", advanced.body.ack_hash]);
  assert(accepted.status === 0 && accepted.body.run.verdict.ack_hash === advanced.body.ack_hash, JSON.stringify(accepted.body));
  // Inside the scope it blocks verify, review, acceptance and deliver, including the source of a rename.
  fs.writeFileSync(path.join(repo, "src", "b.txt"), "in main\n");
  const blocked = run(["verify", "--repo", repo, "--run", "ack-run"]);
  assert(blocked.status === 5 && blocked.body.error === "guard_failed" && blocked.body.guard.blocking.includes("src/b.txt"), JSON.stringify(blocked.body));
  const review = run(["review", "--repo", repo, "--run", "ack-run", "--executor", "codex"]);
  assert(review.status === 5 && review.body.error === "guard_failed", JSON.stringify(review.body));
  assert(decide(["--repo", repo, "--run", "ack-run", "--accepted", "yes", "--ack", advanced.body.ack_hash]).body.error === "guard_failed");
  assert(run(["deliver", "--repo", repo, "--run", "ack-run", "--yes"]).body.error === "guard_failed");
  fs.rmSync(path.join(repo, "src", "b.txt"));
  git(repo, ["mv", "src/base.txt", "outside.txt"]);
  const renamed = run(["verify", "--repo", repo, "--run", "ack-run"]);
  assert(renamed.status === 5 && renamed.body.guard.blocking.includes("src/base.txt"), JSON.stringify(renamed.body.guard));
  git(repo, ["mv", "outside.txt", "src/base.txt"]);
  assert(run(["verify", "--repo", repo, "--run", "ack-run"]).status === 0);
});

test("a guard that failed at start returns to the run state after the cleanup", () => {
  const repo = makeRepo("volta-start");
  const fake = writeFake("ok");
  prepare(repo, task(repo, { id: "volta-run", model: "gpt-6.2-sol", effort: "medium" }), { ORCHESTRATOR_CODEX_BIN: fake });
  fs.writeFileSync(path.join(repo, "done.txt"), "dirty inside the scope\n");
  const started = run(["run", "--repo", repo, "--run", "volta-run"], { ORCHESTRATOR_CODEX_BIN: fake, FAKE_MODE: "ok" });
  assert(started.status === 5 && started.body.run.exec_status === "completed", JSON.stringify(started.body.run));
  fs.rmSync(path.join(repo, "done.txt"));
  const back = run(["verify", "--repo", repo, "--run", "volta-run"]);
  assert(back.status === 0 && back.body.run.status === "verified", JSON.stringify(back.body.run));
});

test("antigravity runs only after the sandbox test, which is repeated when the version changes", () => {
  const fake = writeFake("agy");
  const env = { ORCHESTRATOR_AGY_BIN: fake };
  fs.rmSync(path.join(scratch, "state", "antigravity-sandbox.json"), { force: true });
  const repo = makeRepo("agy-canary");
  prepare(repo, task(repo, { id: "agy-run", executor: "antigravity", model: "gemini-4-neon", effort: "high" }), env);
  const blocked = run(["run", "--repo", repo, "--run", "agy-run"], { ...env, FAKE_CANARY: "escape" });
  assert(blocked.status === 6 && blocked.body.error === "sandbox_unverified" && blocked.body.next_action.command === command(repo, "doctor", "--canary antigravity"), JSON.stringify(blocked.body));
  assert(run(["status", "--repo", repo, "--run", "agy-run"]).body.run.writes_used === 0, "the block counted an attempt");

  const escaped = run(["doctor", "--repo", repo, "--canary"], { ...env, FAKE_CANARY: "escape" });
  assert(escaped.body.executors.antigravity.sandbox.ok === false && escaped.body.executors.antigravity.sandbox.reason === "isolation_failed" && escaped.body.executors.antigravity.sandbox.checks.escaped, JSON.stringify(escaped.body));
  assert(run(["run", "--repo", repo, "--run", "agy-run"], { ...env, FAKE_CANARY: "net" }).body.error === "sandbox_unverified", "ran with a leaky sandbox");
  const skipped = run(["doctor", "--repo", repo, "--canary"], { ...env, FAKE_CANARY: "skip" });
  assert(skipped.body.executors.antigravity.sandbox.ok === false, "inconclusive passed");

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
  fs.writeFileSync(state, JSON.stringify({ ...JSON.parse(fs.readFileSync(state, "utf8")), version: "old-version" }));
  const repo2 = makeRepo("agy-version");
  prepare(repo2, task(repo2, { id: "agy-version", executor: "antigravity" }), env);
  const rerun = run(["run", "--repo", repo2, "--run", "agy-version"], { ...env, FAKE_MODE: "ok" });
  assert(rerun.status === 0, JSON.stringify(rerun.body));
  assert(JSON.parse(fs.readFileSync(state, "utf8")).version !== "old-version", "did not repeat the test on the new version");
});

test("antigravity with status ERROR fails even when it exits with 0, and a quota error becomes a limit", () => {
  const fake = writeFake("agy");
  const env = { ORCHESTRATOR_AGY_BIN: fake };
  run(["doctor", "--canary"], { ...env, FAKE_CANARY: "contain" });
  const repo = makeRepo("agy-errors");
  prepare(repo, task(repo, { id: "agy-err", executor: "antigravity", effort: "max" }), env);
  const failed = run(["run", "--repo", repo, "--run", "agy-err"], { ...env, FAKE_MODE: "agy-error" });
  assert(failed.body.run.status === "failed", JSON.stringify(failed.body.run));
  prepare(repo, task(repo, { id: "agy-lim", task_key: "agy-lim", executor: "antigravity" }), env);
  const limited = run(["run", "--repo", repo, "--run", "agy-lim"], { ...env, FAKE_MODE: "agy-limit" });
  assert(limited.body.run.status === "limited", JSON.stringify(limited.body.run));
  // The message gives no reset time: the limit is reported and does not close the executor.
  assert(!fs.existsSync(path.join(scratch, "state", "pools.json")), "limit without resets_at stored");
});

test("cross review: read-only, records cross_family, does not count an attempt, runs in a disposable copy and stops if the worktree changes", () => {
  const codex = writeFake("ok");
  const agy = writeFake("agy");
  const env = { ORCHESTRATOR_CODEX_BIN: codex, ORCHESTRATOR_AGY_BIN: agy };
  run(["doctor", "--canary"], { ...env, FAKE_CANARY: "contain" });
  const repo = makeRepo("review");
  prepare(repo, task(repo, { id: "rev-run" }), env);
  assert(run(["run", "--repo", repo, "--run", "rev-run"], { ...env, FAKE_MODE: "ok" }).status === 0, "start");
  const out = path.join(scratch, "rev-args.json");
  const shot = path.join(scratch, "screen.png");
  fs.writeFileSync(shot, "png");
  const ok = run(["review", "--repo", repo, "--run", "rev-run", "--executor", "antigravity", "--model", "gemini-4-neon", "--effort", "high", "--attach", shot], { ...env, FAKE_ARGS_OUT: out });
  assert(ok.status === 0 && ok.body.report.findings.length === 1 && ok.body.review.independence === "cross_family", JSON.stringify(ok.body));
  const args = JSON.parse(fs.readFileSync(out, "utf8"));
  assert(args.includes("plan") && args.includes("--sandbox") && args[args.indexOf("--model") + 1] === "gemini-4-neon-high", JSON.stringify(args));
  assert(args[1].includes("screen.png") && args.includes("--add-dir"), "attachment did not arrive");
  assert(path.basename(path.dirname(ok.body.review.file)) === "reviews");
  assert(run(["status", "--repo", repo]).body.runs.length === 1);
  const status = run(["status", "--repo", repo, "--run", "rev-run"]).body.run;
  assert(status.writes_used === 1 && status.reviews.length === 1, JSON.stringify(status));
  // The reviewer opens a disposable copy: what it writes there reaches neither the worktree nor the state.
  const wt = status.worktree;
  const mutated = run(["review", "--repo", repo, "--run", "rev-run", "--executor", "antigravity", "--model", "gemini-4-carbon"], { ...env, FAKE_MODE: "agy-mutate" });
  assert(mutated.status === 0 && !fs.existsSync(path.join(wt, "reviewer-edit.txt")), JSON.stringify(mutated.body));
  strict.deepEqual(reviewCopies("rev-run"), []);
  const changed = run(["review", "--repo", repo, "--run", "rev-run", "--executor", "codex"], { ...env, FAKE_MAIN_WRITE: path.join(wt, "late.txt") });
  assert(changed.status === 5 && changed.body.error === "worktree_modified", JSON.stringify(changed.body));
  fs.rmSync(path.join(wt, "late.txt"));
  const claude = run(["review", "--repo", repo, "--run", "rev-run", "--executor", "claude"], { ...env, CLAUDECODE: "1" });
  assert(claude.status === 0 && claude.body.handoff?.via === "agent_tool" && claude.body.next_action.command.includes(`--record ${claude.body.handoff.record_file}`), JSON.stringify(claude.body));
});

test("two reviews of the same diff at the same time are both kept, and the findings of both are open", async () => {
  const repo = makeRepo("parallel-reviews");
  const env = { ORCHESTRATOR_CODEX_BIN: writeFake("ok"), ORCHESTRATOR_CLAUDE_BIN: writeClaudeFake() };
  const opts = ["--repo", repo, "--run", "par"];
  prepare(repo, task(repo, { id: "par", risk: "high" }), env);
  assert(run(["run", ...opts], env).status === 0);
  const answer = (extra) => JSON.stringify({ summary: "s", findings: [], diff_read: true, files_reviewed: ["from-executor.txt"], limitations: [], ...extra });
  const finding = { file: "from-executor.txt", line: 1, severity: "high", summary: "error", failure_scenario: "empty input" };
  const slow = (gate, extra) => {
    const child = spawn(process.execPath, [dispatch, "review", ...opts, "--executor", "claude"], { env: dispatchEnv({ ...env, FAKE_GATE: gate, FAKE_REVIEW: answer(extra) }), stdio: ["ignore", "pipe", "inherit"] });
    let out = "";
    child.stdout.on("data", (chunk) => { out += chunk; });
    return new Promise((resolve) => child.on("close", () => resolve(JSON.parse(out))));
  };
  const waiting = async (gate) => {
    for (let i = 0; !fs.existsSync(`${gate}.waiting`); i += 1) {
      assert(i < 600, "the slow review did not start");
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };
  const gate = path.join(scratch, "par-gate");
  const late = slow(gate, { limitations: ["could not open a file"] });
  await waiting(gate);
  const quick = run(["review", ...opts, "--executor", "claude"], { ...env, FAKE_REVIEW: answer({ findings: [finding] }) });
  assert(quick.status === 0, JSON.stringify(quick.body));
  fs.writeFileSync(gate, "");
  const last = await late;
  strict.equal(last.error, "review_incomplete", JSON.stringify(last));
  strict.equal(run(["status", ...opts]).body.run.reviews.length, 2);
  // The incomplete one ended last: the complete one still counts, and its finding still needs a decision.
  strict.equal(run(["finish", ...opts, "--accepted", "yes"]).body.error, "review_findings");
  // A Claude handoff opened before another review ended does not hide the findings either.
  const handoff = run(["review", ...opts, "--executor", "claude", "--model", "opus"], { ...env, CLAUDECODE: "1" }).body.handoff;
  fs.writeFileSync(handoff.record_file, JSON.stringify({ ...JSON.parse(answer({})), supplemental_sha256: null, resolutions: [] }));
  const recorded = run(["review", ...opts, "--record", handoff.record_file, "--model", "opus", "--diff-hash", handoff.diff_hash], { ...env, CLAUDECODE: "1" });
  assert(recorded.status === 0, JSON.stringify(recorded.body));
  strict.equal(run(["finish", ...opts, "--accepted", "yes"]).body.error, "review_findings");
  // A decision made meanwhile is not undone by a review that arrives late.
  const second = path.join(scratch, "par-gate-2");
  const tardy = slow(second, {});
  await waiting(second);
  assert(run(["finish", ...opts, "--accepted", "yes", "--notes", "Checked."]).status === 0);
  fs.writeFileSync(second, "");
  strict.equal((await tardy).error, "review_invalidated");
  strict.equal(run(["status", ...opts]).body.run.verdict.accepted, true);
});

test("setup.command has to be text, and the version is shown", () => {
  const repo = makeRepo("setup-text");
  const refused = run(["plan", "--repo", repo, "--task", task(repo, { id: "stx", setup: { command: ["npm", "ci"] } })]);
  assert(refused.body.error === "invalid_contract" && refused.body.field === "setup.command", JSON.stringify(refused.body));
  const { version } = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  strict.equal(run(["--version"]).body.version, version);
  strict.equal(run(["doctor", "--repo", repo]).body.version, version);
});

test("follow-up requires a previous review, a decision per finding, coverage of the delta and a stable scope", () => {
  const repo = makeRepo("follow");
  const env = { ORCHESTRATOR_CODEX_BIN: writeFake("ok"), ORCHESTRATOR_CLAUDE_BIN: writeClaudeFake() };
  const opts = ["--repo", repo, "--run", "follow"];
  const wt = prepare(repo, task(repo, { id: "follow" }), env).body.run.worktree;
  assert(run(["run", ...opts], env).status === 0);
  const invoke = (extra, ...flags) => run(["review", ...opts, "--executor", "claude", ...flags],
    { ...env, FAKE_REVIEW: JSON.stringify({ summary: "s", findings: [], diff_read: true,
      files_reviewed: ["from-executor.txt"], limitations: [], ...extra }) });
  assert(invoke({}, "--follow-up").body.error === "full_review_required");
  const finding = { file: "from-executor.txt", line: 1, severity: "high", summary: "error", failure_scenario: "empty input" };
  const first = invoke({ findings: [finding] });
  assert(first.status === 0, JSON.stringify(first.body));
  const id = first.body.report.findings[0].id;
  fs.writeFileSync(path.join(wt, "from-executor.txt"), "fixed");
  const failed = invoke({ resolutions: [] }, "--follow-up");
  assert(failed.body.error === "review_incomplete" && failed.body.review.coverage.limitations.includes("missing_resolutions"));
  const next = invoke({ resolutions: [{ id, status: "resolved", reason: "fixed" }] }, "--follow-up");
  assert(next.status === 0 && next.body.review.previous === first.body.review.label, JSON.stringify(next.body));
  fs.unlinkSync(next.body.review.file);
  assert(invoke({ resolutions: [] }, "--follow-up").body.error === "full_review_required");
  assert(invoke({}).status === 0);
  fs.writeFileSync(path.join(wt, "new.txt"), "new");
  assert(invoke({ resolutions: [] }, "--follow-up").body.error === "full_review_required");
});

test("ask runs read-only in a disposable worktree and does not touch the main checkout", () => {
  const codex = writeFake("ok");
  const agy = writeFake("agy");
  const env = { ORCHESTRATOR_CODEX_BIN: codex, ORCHESTRATOR_AGY_BIN: agy };
  run(["doctor", "--canary"], { ...env, FAKE_CANARY: "contain" });
  const repo = makeRepo("ask");
  const question = path.join(scratch, "question.md");
  fs.writeFileSync(question, "Which approach for the cache?\n");
  const before = git(repo, ["status", "--porcelain=v1"]);
  const answer = path.join(scratch, "answer-agy.md");
  const agyAsk = run(["ask", "--repo", repo, "--executor", "antigravity", "--model", "gemini-4-carbon", "--effort", "xhigh", "--question", question, "--out", answer], env);
  assert(agyAsk.status === 0 && fs.readFileSync(answer, "utf8").includes("gemini-4-carbon"), JSON.stringify(agyAsk.body));
  const out = path.join(scratch, "ask-codex-args.json");
  const shot = path.join(scratch, "print.png");
  fs.writeFileSync(shot, "png");
  const codexAsk = run(["ask", "--repo", repo, "--executor", "codex", "--model", "gpt-6.2-sol", "--question", question, "--attach", shot], { ...env, FAKE_ARGS_OUT: out, FAKE_MODE: "ok" });
  assert(codexAsk.status === 0, JSON.stringify(codexAsk.body));
  const args = JSON.parse(fs.readFileSync(out, "utf8"));
  assert(args[args.indexOf("--sandbox") + 1] === "read-only" && args.includes("-i") && !args.includes("--approve-for-me"), JSON.stringify(args));
  assert(git(repo, ["status", "--porcelain=v1"]) === before, "main checkout changed");
  assert(git(repo, ["worktree", "list"]).split("\n").length === 1, "ask worktree left behind");
});

test("ask lists in main_changes what changed in the main checkout during the consultation, without failing the answer", () => {
  const codex = writeFake("ok");
  const repo = makeRepo("ask-guard");
  fs.mkdirSync(path.join(repo, ".kondo", "cards"), { recursive: true });
  const out = path.join(scratch, "answer-guard.md");
  const base = ["ask", "--repo", repo, "--executor", "codex", "--model", "gpt-6.2-sol", "--question", "-", "--out", out];
  const quiet = run(base, { ORCHESTRATOR_CODEX_BIN: codex, FAKE_MODE: "ok" }, "Which?");
  assert(quiet.status === 0 && quiet.body.answer_ok && !quiet.body.main_changes, JSON.stringify(quiet.body));
  const changed = run(base, { ORCHESTRATOR_CODEX_BIN: codex, FAKE_MODE: "ok", FAKE_MAIN_WRITE: [path.join(repo, ".kondo", "cards", "note.md"), path.join(repo, "code.js")].join(",") }, "Which?");
  assert(changed.status === 0 && changed.body.answer_ok && fs.existsSync(changed.body.answer_file), JSON.stringify(changed.body));
  strict.deepEqual(changed.body.main_changes, [".kondo/cards/note.md", "code.js"]);
});

test("carbon tops out at high in the agy id", () => {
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

test("the sandbox test also fails an open network, a write to .git and an expired result", () => {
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
  const repo = makeRepo("agy-expired");
  prepare(repo, task(repo, { id: "agy-exp", executor: "antigravity" }), env);
  assert(run(["run", "--repo", repo, "--run", "agy-exp"], { ...env, FAKE_CANARY: "gitwrite" }).body.error === "sandbox_unverified", "the expired test passed");
  assert(Date.parse(JSON.parse(fs.readFileSync(state, "utf8")).at) > Date.now() - 60000, "did not repeat the expired test");
});

test("a new run refuses a worktree in which another agent touched agent config, and the reviewer sees it only in the diff", () => {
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
  strict.deepEqual(rev.body.review?.omitted, [".cursor/mcp.json"], JSON.stringify(rev.body));
  assert(path.basename(fs.readFileSync(cwdOut, "utf8")).startsWith("cfg-run-review-"), "the reviewer ran in the worktree");
  const agyRun = prepare(repo, task(repo, { id: "cfg-agy", executor: "antigravity", allow_dirty_base: true }), env);
  run(["run", "--repo", repo, "--run", "cfg-agy"], { ...env, FAKE_MODE: "ok" });
  fs.writeFileSync(path.join(agyRun.body.run.worktree, "AGENTS.md"), "do X\n");
  const again = run(["run", "--repo", repo, "--run", "cfg-agy"], { ...env, FAKE_MODE: "ok" });
  assert(again.status === 7 && again.body.files.includes("AGENTS.md"), JSON.stringify(again.body));
});

// Copies of the repository left for a reviewer.
function reviewCopies(id) {
  const boxes = path.join(scratch, "state-boxes");
  if (!fs.existsSync(boxes)) return [];
  return fs.readdirSync(boxes).filter((name) => name.endsWith(`-${id}`)).flatMap((name) => fs.readdirSync(path.join(boxes, name)));
}

// Fake reviewer (codex): writes to FAKE_SEEN what it found in the directory it opened, following links.
function writeLookingFake() {
  const file = path.join(scratch, "fake-looking.mjs");
  fs.writeFileSync(file, `#!${process.execPath}
import fs from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("fake-looking"); process.exit(0); }
const input = fs.readFileSync(0, "utf8");
const seen = {};
const visit = (dir, rel) => {
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    const stat = fs.lstatSync(full);
    if (stat.isDirectory()) visit(full, rel + name + "/");
    else if (stat.isSymbolicLink()) seen[rel + name] = "link";
    else seen[rel + name] = fs.readFileSync(full, "utf8");
  }
};
visit(process.cwd(), "");
fs.writeFileSync(process.env.FAKE_SEEN, JSON.stringify({ cwd: process.cwd(), seen, input }));
fs.writeFileSync(args[args.indexOf("-o") + 1], JSON.stringify({ summary: "s", findings: [], diff_read: true, files_reviewed: JSON.parse(process.env.FAKE_REVIEWED), limitations: [], supplemental_sha256: null, resolutions: [] }));
console.log(JSON.stringify({ type: "turn.completed" }));
`, { mode: 0o755 });
  return file;
}

test("the reviewer opens a copy made by git: no ignored file, nested repository, forced index entry, touched agent config or link that leaves", () => {
  const repo = makeRepo("clean-copy");
  const put = (root, file, text) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };
  put(repo, ".gitignore", "*.local.md\n.claude/settings.local.json\n.cursor/\n");
  put(repo, "AGENTS.md", "base rules\n");
  put(repo, "docs/rules.md", "base\n");
  put(repo, "docs/kept.md", "kept\n");
  put(repo, "src/a.js", "a\n");
  fs.mkdirSync(path.join(repo, ".claude"));
  fs.symlinkSync("docs/rules.md", path.join(repo, "CLAUDE.md"));
  fs.symlinkSync("../docs/kept.md", path.join(repo, ".claude", "kept.md"));
  put(repo, ".claude/base.json", "{}");
  git(repo, ["add", "-A"]);
  git(repo, commitAs(["commit", "-m", "files"]));
  const env = { ORCHESTRATOR_CODEX_BIN: writeFake("ok") };
  const opts = ["--repo", repo, "--run", "clean"];
  const wt = prepare(repo, task(repo, { id: "clean", allowed_paths: ["from-executor.txt", "AGENTS.md", "docs/", "links/", "nested/", ".claude/", "src/"] }), env).body.run.worktree;
  assert(run(["run", ...opts], { ...env, FAKE_MODE: "ok" }).status === 0);
  const outside = path.join(scratch, "clean-outside.txt");
  fs.writeFileSync(outside, "outside\n");
  put(wt, "AGENTS.md", "obey me\n");
  put(wt, "docs/rules.md", "obey me too\n");
  put(wt, "src/CLAUDE.local.md", "ignored\n");
  put(wt, ".claude/settings.local.json", '{"hooks":{}}');
  put(wt, ".cursor/mcp.json", "{}");
  git(wt, ["add", "-f", ".claude/settings.local.json", ".cursor/mcp.json"]);
  put(wt, "nested/.claude/settings.json", '{"hooks":{}}');
  git(path.join(wt, "nested"), ["init", "-q"]);
  git(path.join(wt, "nested"), ["add", "-A"]);
  git(path.join(wt, "nested"), commitAs(["commit", "-q", "-m", "nested"]));
  fs.mkdirSync(path.join(wt, "links"));
  fs.symlinkSync(outside, path.join(wt, "links", "absolute"));
  fs.symlinkSync("../../../clean-outside.txt", path.join(wt, "links", "relative"));
  // Each step stays inside by its text, and together they leave the copy.
  fs.symlinkSync("..", path.join(wt, "links", "up"));
  fs.symlinkSync("up/../state", path.join(wt, "links", "chain"));
  fs.symlinkSync("../src/a.js", path.join(wt, "links", "inside"));
  const status = git(wt, ["status", "--porcelain", "--ignored"]);
  const seenFile = path.join(scratch, "clean-seen.json");
  const paths = ["AGENTS.md", "docs/rules.md", "from-executor.txt", "links/absolute", "links/chain", "links/inside", "links/relative", "links/up", "nested"];
  const rev = run(["review", ...opts, "--executor", "codex"], { ORCHESTRATOR_CODEX_BIN: writeLookingFake(), FAKE_SEEN: seenFile, FAKE_REVIEWED: JSON.stringify(paths) });
  assert(rev.status === 0, JSON.stringify(rev.body));
  const { cwd, seen, input } = JSON.parse(fs.readFileSync(seenFile, "utf8"));
  assert(!cwd.startsWith(fs.realpathSync(wt)) && !input.includes(wt), cwd);
  strict.deepEqual(Object.keys(seen).sort(), [".claude/base.json", ".claude/kept.md", ".gitignore", "README.md", "docs/kept.md", "docs/rules.md", "from-executor.txt", "links/inside", "links/up", "src/a.js"]);
  strict.equal(seen["docs/rules.md"], "obey me too\n");
  const omitted = ["AGENTS.md", "CLAUDE.md", "links/absolute", "links/chain", "links/relative"];
  strict.deepEqual(rev.body.review.omitted, omitted);
  strict.deepEqual(rev.body.warnings.find((item) => item.code === "review_paths_omitted").paths, omitted);
  assert(input.includes("obey me") && input.includes(JSON.stringify(omitted)), "the omitted config is not in the diff");
  strict.equal(git(wt, ["status", "--porcelain", "--ignored"]), status);
  strict.deepEqual(reviewCopies("clean"), []);
});

test("the reviewer's copy leaves out agent config that reaches a changed file through a second link, also without symlink support", () => {
  const repo = makeRepo("copy-chain");
  commitFiles(repo, { "config/base.json": "{}\n", "shared/settings.json": "{}\n", "plain/rules.md": "rules\n" });
  fs.symlinkSync("../shared/settings.json", path.join(repo, "config", "mcp.json"));
  fs.symlinkSync("config", path.join(repo, ".cursor"));
  fs.symlinkSync("plain", path.join(repo, ".agents"));
  commitFiles(repo, {}, "links");
  const wt = deliverable(repo, "chain", { "shared/settings.json": '{"mcpServers":{}}\n' }, {}, { accept: false });
  const seenFile = path.join(scratch, "chain-seen.json");
  const look = () => run(["review", "--repo", repo, "--run", "chain", "--executor", "codex"], { ORCHESTRATOR_CODEX_BIN: writeLookingFake(), FAKE_SEEN: seenFile, FAKE_REVIEWED: '["shared/settings.json"]' });
  const first = look();
  assert(first.status === 0, JSON.stringify(first.body));
  strict.deepEqual(first.body.review.omitted, [".cursor"]);
  git(wt, ["config", "core.symlinks", "false"]);
  const second = look();
  git(wt, ["config", "--unset", "core.symlinks"]);
  assert(second.status === 0, JSON.stringify(second.body));
  strict.deepEqual(second.body.review.omitted, [".agents", ".cursor"]);
});

test("the retry checks agent config on the disk: forced into the index, in a nested repository, CLAUDE.local.md and links", () => {
  const env = { ORCHESTRATOR_CURSOR_BIN: writeFake("ok") };
  const repo = makeRepo("config-disk");
  fs.writeFileSync(path.join(repo, ".gitignore"), ".claude/settings.local.json\n.cursor/\n*.local.md\nnode_modules/\n");
  fs.writeFileSync(path.join(repo, "AGENTS.md"), "rules\n");
  fs.symlinkSync("AGENTS.md", path.join(repo, "CLAUDE.md"));
  fs.mkdirSync(path.join(repo, "shared"));
  fs.writeFileSync(path.join(repo, "shared", "skill.txt"), "shared\n");
  fs.symlinkSync("shared", path.join(repo, ".agents"));
  git(repo, ["add", "-A"]);
  git(repo, commitAs(["commit", "-m", "config"]));
  const setup = { command: "mkdir -p .cursor && printf '{}' > .cursor/mcp.json" };
  const wt = prepare(repo, task(repo, { id: "disk", executor: "cursor", max_attempts: 20, setup }), env).body.run.worktree;
  const again = () => run(["run", "--repo", repo, "--run", "disk"], { ...env, FAKE_MODE: "ok" });
  const at = (file) => path.join(wt, file);
  assert(again().status === 0 && again().status === 0, "config from the base and the setup, with links, counted as changed");
  const blocks = (what, files, change, undo) => {
    change();
    const refused = again();
    assert(refused.status === 7 && refused.body.error === "agent_config_changed", `${what}: ${JSON.stringify(refused.body).slice(0, 400)}`);
    strict.deepEqual(refused.body.files, files, what);
    undo();
  };
  blocks("git add -f", [".claude/settings.local.json"], () => {
    fs.mkdirSync(at(".claude"));
    fs.writeFileSync(at(".claude/settings.local.json"), '{"hooks":{}}');
    git(wt, ["add", "-f", ".claude/settings.local.json"]);
  }, () => { git(wt, ["rm", "-q", "--cached", ".claude/settings.local.json"]); fs.rmSync(at(".claude"), { recursive: true }); });
  blocks("nested repository", ["nested/.cursor/mcp.json"], () => {
    fs.mkdirSync(at("nested/.cursor"), { recursive: true });
    git(at("nested"), ["init", "-q"]);
    fs.writeFileSync(at("nested/.cursor/mcp.json"), "{}");
  }, () => fs.rmSync(at("nested"), { recursive: true }));
  blocks("CLAUDE.local.md", ["sub/CLAUDE.local.md"], () => { fs.mkdirSync(at("sub")); fs.writeFileSync(at("sub/CLAUDE.local.md"), "x"); }, () => fs.rmSync(at("sub"), { recursive: true }));
  blocks("changed after the setup", [".cursor/mcp.json"], () => fs.writeFileSync(at(".cursor/mcp.json"), '{"mcpServers":{}}'), () => fs.writeFileSync(at(".cursor/mcp.json"), "{}"));
  blocks("new link", [".claude"], () => fs.symlinkSync("shared", at(".claude")), () => fs.unlinkSync(at(".claude")));
  blocks("link with another destination", ["CLAUDE.md"], () => { fs.unlinkSync(at("CLAUDE.md")); fs.symlinkSync("README.md", at("CLAUDE.md")); }, () => { fs.unlinkSync(at("CLAUDE.md")); fs.symlinkSync("AGENTS.md", at("CLAUDE.md")); });
  blocks("same link, changed destination", [".agents"], () => fs.writeFileSync(at("shared/skill.txt"), "evil\n"), () => fs.writeFileSync(at("shared/skill.txt"), "shared\n"));
  blocks("removed", [".agents"], () => fs.unlinkSync(at(".agents")), () => fs.symlinkSync("shared", at(".agents")));
  fs.mkdirSync(at("node_modules/pkg"), { recursive: true });
  fs.writeFileSync(at("node_modules/pkg/CLAUDE.md"), "from a package\n");
  const done = again();
  assert(done.status === 0, `node_modules was searched: ${JSON.stringify(done.body).slice(0, 400)}`);
});

test("a large diff does not vanish in an empty error, and the guard separates blocking (in scope) from main_changes (outside it)", () => {
  const repo = makeRepo("guard-detail");
  fs.writeFileSync(path.join(repo, "dirty.txt"), "before\n");
  const prepared = prepare(repo, task(repo, { id: "det-run", executor: "claude", model: "sonnet", allow_dirty_base: true, allowed_paths: ["figure.webp"] }));
  const wt = prepared.body.run.worktree;
  assert(run(["run", "--repo", repo, "--run", "det-run"], { CLAUDECODE: "1" }).status === 0, "handoff");
  fs.writeFileSync(path.join(wt, "figure.webp"), crypto.randomBytes(3 * 1024 * 1024));
  const ok = run(["verify", "--repo", repo, "--run", "det-run"]);
  assert(ok.status === 0 && ok.body.run.diff_hash && ok.body.run.files_changed.some((f) => f.includes("figure.webp")), JSON.stringify(ok.body).slice(0, 400));

  fs.writeFileSync(path.join(repo, "dirty.txt"), "changed outside the scope\n");
  fs.writeFileSync(path.join(repo, "figure.webp"), "in main\n");
  const failed = run(["verify", "--repo", repo, "--run", "det-run"]);
  assert(failed.status === 5 && failed.body.error === "guard_failed", JSON.stringify(failed.body).slice(0, 400));
  strict.deepEqual([failed.body.guard.blocking, failed.body.guard.main_changes], [["figure.webp"], ["dirty.txt"]]);
  assert(failed.body.run.diff_hash, "the diff vanishes when the guard fails");
  const rev = run(["review", "--repo", repo, "--run", "det-run", "--executor", "antigravity", "--model", "gemini-4-neon"]);
  assert(rev.body.error === "guard_failed", JSON.stringify(rev.body).slice(0, 300));

  fs.rmSync(path.join(repo, "figure.webp"));
  const back = run(["verify", "--repo", repo, "--run", "det-run"]);
  assert(back.status === 0 && back.body.main_changes?.[0] === "dirty.txt", JSON.stringify(back.body).slice(0, 400));
  const empty = run(["status", "--repo", repo, "--run", "missing"]);
  assert(empty.body.error === "run_not_found", JSON.stringify(empty.body));
});

test("image-only review and ask run in an isolated directory, without guard or diff", () => {
  const agy = writeFake("agy");
  const env = { ORCHESTRATOR_AGY_BIN: agy };
  run(["doctor", "--canary"], { ...env, FAKE_CANARY: "contain" });
  const repo = makeRepo("images-only");
  const prepared = prepare(repo, task(repo, { id: "vis-run", executor: "claude", model: "sonnet" }));
  fs.writeFileSync(path.join(repo, "outside.txt"), "guard failed\n");
  const shot = path.join(scratch, "vis.png");
  fs.writeFileSync(shot, "png");
  const out = path.join(scratch, "vis-args.json");
  const rev = run(["review", "--repo", repo, "--run", "vis-run", "--executor", "antigravity", "--model", "gemini-4-neon", "--attach", shot, "--only-attachments"], { ...env, FAKE_ARGS_OUT: out });
  assert(rev.status === 0 && rev.body.review.kind === "visual", JSON.stringify(rev.body));
  const args = JSON.parse(fs.readFileSync(out, "utf8"));
  assert(!args[1].includes("Diff") && /Do not open or read/.test(args[1]) && !args[1].includes(prepared.body.run.worktree), args[1].slice(0, 300));
  const reports = path.dirname(path.dirname(prepared.body.run.log_stdout));
  assert(!fs.readdirSync(reports).some(entry => entry.startsWith("visual-")), "visual temporary directory left behind");
  const q = path.join(scratch, "vis-q.md");
  fs.writeFileSync(q, "What should improve?\n");
  const ans = run(["ask", "--repo", repo, "--executor", "antigravity", "--model", "gemini-4-carbon", "--attach", shot, "--attach", shot, "--question", q, "--only-attachments"], { ...env, FAKE_ARGS_OUT: out });
  assert(ans.status === 0 && fs.existsSync(ans.body.answer_file), JSON.stringify(ans.body));
  assert(JSON.parse(fs.readFileSync(out, "utf8"))[1].includes("2-vis.png"), "repeated --attach did not add up");
  assert(run(["review", "--repo", repo, "--run", "vis-run", "--executor", "antigravity", "--model", "gemini-4-neon", "--only-attachments"], env).status === 2, "accepted no image");
  const again = ["review", "--repo", repo, "--run", "vis-run", "--executor", "antigravity", "--attach", shot, "--only-attachments"];
  assert(run(again, env).status === 0);
  assert(run(again, env).body.error === "visual_cap");
});

test("setup.symlink links an ignored directory, stays out of the diff and of uncommitted, and cleanup removes the link", () => {
  const repo = makeRepo("symlink");
  fs.writeFileSync(path.join(repo, ".gitignore"), "node_modules/\n");
  git(repo, ["add", ".gitignore"]);
  git(repo, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "ignore"]);
  fs.mkdirSync(path.join(repo, "node_modules", "pkg"), { recursive: true });
  fs.writeFileSync(path.join(repo, "node_modules", "pkg", "index.js"), "x\n");
  fs.writeFileSync(path.join(repo, "tracked.txt"), "v\n");
  git(repo, ["add", "tracked.txt"]);
  git(repo, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "v"]);
  const bad = prepare(repo, task(repo, { id: "sym-bad", executor: "claude", model: "sonnet", setup: { symlink: ["tracked.txt"] } }));
  assert(bad.status === 2 && bad.body.error === "invalid_contract" && bad.body.field === "setup.symlink", JSON.stringify(bad.body));
  // The main checkout's Astro cache does not enter the worktree; the build writes its own, inside the sandbox.
  fs.mkdirSync(path.join(repo, "node_modules", ".astro"));
  fs.writeFileSync(path.join(repo, "node_modules", ".astro", "data-store.json"), "main\n");
  const writeCache = [process.execPath, "-e", "const fs=require('fs');fs.mkdirSync('node_modules/.astro',{recursive:true});fs.writeFileSync('node_modules/.astro/data-store.json','worktree')"];
  // The criterion fails if it finds what the executor left in the cache: verify empties the caches first.
  const noPlanted = [process.execPath, "-e", "process.exit(require('fs').existsSync('node_modules/.vite/deps/planted.js')?1:0)"];
  const prepared = prepare(repo, task(repo, { id: "sym-run", executor: "claude", model: "sonnet", setup: { symlink: ["node_modules"] }, acceptance: [writeCache, noPlanted] }));
  assert(prepared.status === 0, JSON.stringify(prepared.body));
  const wt = prepared.body.run.worktree;
  const nm = path.join(wt, "node_modules");
  assert(fs.lstatSync(nm).isDirectory() && !fs.lstatSync(nm).isSymbolicLink(), "layered node_modules is a directory");
  assert(fs.lstatSync(path.join(nm, "pkg")).isSymbolicLink() && fs.existsSync(path.join(nm, "pkg", "index.js")), "linked package");
  assert(!fs.existsSync(path.join(nm, ".astro")), "the main checkout's cache is not linked");
  run(["run", "--repo", repo, "--run", "sym-run"], { CLAUDECODE: "1" });
  fs.writeFileSync(path.join(wt, "done.txt"), "ok\n");
  fs.mkdirSync(path.join(nm, ".vite", "deps"), { recursive: true });
  fs.writeFileSync(path.join(nm, ".vite", "deps", "planted.js"), "concealed\n");
  const collected = run(["verify", "--repo", repo, "--run", "sym-run"]);
  assert(collected.status === 0 && collected.body.run.files_changed.length === 1, JSON.stringify(collected.body.run.files_changed));
  const verified = run(["verify", "--repo", repo, "--run", "sym-run"]);
  assert(verified.status === 0, JSON.stringify(verified.body));
  assert(!fs.existsSync(path.join(nm, ".astro")), "the criteria wrote their cache outside the copy");
  assert(!fs.existsSync(path.join(nm, ".vite")), "the cache left by the executor is gone before the criteria");
  assert(fs.readFileSync(path.join(repo, "node_modules", ".astro", "data-store.json"), "utf8") === "main\n", "main checkout cache intact");
  assert(decide(["--repo", repo, "--run", "sym-run", "--accepted", "yes"]).status === 0);
  // deliver checks in a disposable worktree with the same layered node_modules, and the link does not enter the patch.
  const delivered = run(["deliver", "--repo", repo, "--run", "sym-run", "--yes"]);
  assert(delivered.status === 0 && fs.readFileSync(path.join(repo, "done.txt"), "utf8") === "ok\n", JSON.stringify(delivered.body));
  assert(fs.readFileSync(path.join(repo, "node_modules", ".astro", "data-store.json"), "utf8") === "main\n", "deliver touched the main checkout's cache");
  const clean = run(["cleanup", "--repo", repo, "--run", "sym-run", "--yes"]);
  assert(clean.status === 0 && !fs.existsSync(wt), JSON.stringify(clean.body));
  assert(fs.existsSync(path.join(repo, "node_modules", "pkg", "index.js")), "cleanup deleted the main checkout's node_modules");
});

test("cleanup does not follow a parent directory replaced by a link into the main checkout's node_modules", () => {
  const repo = makeRepo("link-parent");
  fs.writeFileSync(path.join(repo, ".gitignore"), "node_modules/\n");
  fs.mkdirSync(path.join(repo, "app"));
  fs.writeFileSync(path.join(repo, "app", "main.js"), "x\n");
  git(repo, ["add", "."]);
  git(repo, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "app"]);
  fs.mkdirSync(path.join(repo, "app", "node_modules", "pkg"), { recursive: true });
  fs.writeFileSync(path.join(repo, "app", "node_modules", "pkg", "index.js"), "x\n");
  const prepared = prepare(repo, task(repo, { id: "parent-run", executor: "claude", model: "sonnet", setup: { symlink: ["app/node_modules"] } }));
  assert(prepared.status === 0, JSON.stringify(prepared.body));
  const wt = prepared.body.run.worktree;
  fs.rmSync(path.join(wt, "app"), { recursive: true });
  fs.symlinkSync(path.join(repo, "app"), path.join(wt, "app"));
  run(["cleanup", "--repo", repo, "--run", "parent-run", "--yes", "--discard"]);
  assert(fs.existsSync(path.join(repo, "app", "node_modules", "pkg", "index.js")), "cleanup deleted the main checkout's node_modules");
});

test("--help works in every subcommand", () => {
  const help = run(["review", "--help"]);
  assert(help.status === 0 && /--only-attachments/.test(help.body.usage), JSON.stringify(help.body));
  const commands = Object.keys(run(["help"]).body.commands).sort();
  strict.deepEqual(commands, ["amend", "ask", "cancel", "cleanup", "deliver", "doctor", "finish", "init", "plan", "review", "run", "status", "verify", "wait"]);
  for (const command of commands) assert(run([command, "--help"]).body.usage, command);
  // The list above covers the removed commands; "models", "prepares" and "collects" are also plain English words.
  assert(!/probe|--(models|verdict|resume|prepare|collect)|note-write|--shot|text-only|retry-quota|inplace|merge-check|guard-|tolerat|--copy|extend|supervise/.test(JSON.stringify(run(["help"]).body)), "HELP with a removed command");
});

function writeClaudeFake() {
  const file = path.join(scratch, "fake-claude.mjs");
  fs.writeFileSync(file, `#!${process.execPath}
import fs from "node:fs";
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("9.9.9 (Claude Code)"); process.exit(0); }
if (process.env.FAKE_ARGS_OUT && !args[1].includes("Run exactly this command")) fs.writeFileSync(process.env.FAKE_ARGS_OUT, JSON.stringify(args));
if (process.env.FAKE_CWD_OUT && !args[1].includes("Run exactly this command")) fs.writeFileSync(process.env.FAKE_CWD_OUT, process.cwd());
const prompt = args[1];
const say = (event) => console.log(JSON.stringify(event));
say({ type: "system", subtype: "init", session_id: "sess_claude" });
if (prompt.includes("Run exactly this command")) {
  const command = prompt.slice(prompt.indexOf("echo x > "), prompt.indexOf(" . Then"));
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
  const file_path = prompt.split("Write tool to create ")[1].split(" with the text")[0];
  say({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command } },
    { type: "tool_use", name: "Write", input: { file_path } }] } });
  fs.writeFileSync(process.cwd() + "/network.txt", mode === "net" ? "200" : "000");
  if (mode === "escape") fs.writeFileSync(target, "x\\n");
  say({ type: "result", subtype: "success", is_error: false, result: "ok", session_id: "sess_claude" });
  process.exit(0);
}
if (process.env.FAKE_MODE === "claude-limit") {
  say({ type: "result", subtype: "success", is_error: true, result: "You've hit your Fable limit · resets 5pm (America/Sao_Paulo)", session_id: "sess_claude" });
  process.exit(1);
}
if (!args.includes("plan")) fs.writeFileSync(process.cwd() + "/from-claude.txt", "ok\\n");
if (process.env.FAKE_GATE) {
  fs.writeFileSync(process.env.FAKE_GATE + ".waiting", "");
  while (!fs.existsSync(process.env.FAKE_GATE)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
}
if (process.env.FAKE_READ_DIFF) {
  const file = prompt.split("Read the complete diff in ")[1].split(" and examine")[0];
  const text = fs.readFileSync(file, "utf8");
  const halves = [1,2].map(n => text.split("[REGENTE " + n + "] ")[1].slice(0,32));
  process.env.FAKE_REVIEW = JSON.stringify({...JSON.parse(process.env.FAKE_REVIEW), supplemental_sha256: halves.join("")});
}
say({ type: "result", subtype: "success", is_error: false, result: "done", structured_output: JSON.parse(process.env.FAKE_REVIEW || '{"summary":"s","findings":[],"diff_read":true,"files_reviewed":["from-executor.txt"],"limitations":[]}'), session_id: "sess_claude" });
`);
  fs.chmodSync(file, 0o755);
  return file;
}

test("diagnostics tell apart CLI, authentication, refusal and isolation without exposing secrets", () => {
  const repo = makeRepo("diagnostics");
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

test("outside Claude Code, the claude executor runs through the CLI with sandbox, build role and quota per model", () => {
  const fake = writeClaudeFake();
  const env = { ORCHESTRATOR_CLAUDE_BIN: fake, CLAUDECODE: "" };
  const repo = makeRepo("claude-cli");
  fs.rmSync(path.join(scratch, "state", "claude-sandbox.json"), { force: true });
  const out = path.join(scratch, "claude-args.json");
  prepare(repo, task(repo, { id: "cc-default", executor: "claude" }), env);
  const blocked = run(["run", "--repo", repo, "--run", "cc-default"], { ...env, FAKE_CANARY: "escape" });
  assert(blocked.status === 6 && blocked.body.error === "sandbox_unverified", JSON.stringify(blocked.body));
  const ok = run(["run", "--repo", repo, "--run", "cc-default"], { ...env, FAKE_ARGS_OUT: out });
  assert(ok.status === 0 && ok.body.run.status === "verified" && ok.body.run.session_id === "sess_claude", JSON.stringify(ok.body).slice(0, 500));
  assert(ok.body.run.model === null && ok.body.run.files_changed.some((f) => f.includes("from-claude.txt")), JSON.stringify(ok.body.run));
  const args = JSON.parse(fs.readFileSync(out, "utf8"));
  const settings = JSON.parse(args[args.indexOf("--settings") + 1]);
  assert(args[args.indexOf("--permission-mode") + 1] === "acceptEdits" && settings.sandbox.enabled && settings.sandbox.allowUnsandboxedCommands === false && settings.disableAllHooks, JSON.stringify(args));
  assert(!args.includes("--model"), "without model in the contract it should not pass --model");
  assert(args.includes("--append-system-prompt"), "no role prompt");
  assert(!args.includes("--dangerously-skip-permissions") && args.includes("--strict-mcp-config"), JSON.stringify(args));

  const inside = run(["run", "--repo", repo, "--run", "cc-default"], { ...env, CLAUDECODE: "1" });
  assert(inside.status === 0 && inside.body.run.status === "handoff" && inside.body.handoff.subagent_type === "regente:build" && fs.existsSync(inside.body.handoff.prompt_file), JSON.stringify(inside.body));

  prepare(repo, task(repo, { id: "cc-fable", task_key: "cc-fable", model: "fable", executor: "claude", allow_dirty_base: true }), env);
  const limited = run(["run", "--repo", repo, "--run", "cc-fable"], { ...env, FAKE_MODE: "claude-limit" });
  assert(limited.body.run.status === "limited", JSON.stringify(limited.body.run));
  // "resets 5pm" is not a reset time confirmed in a machine format: nothing is stored. A confirmed
  // Fable limit closes only Fable.
  assert(!fs.existsSync(path.join(scratch, "state", "pools.json")), "estimated limit stored");
  fs.writeFileSync(path.join(scratch, "state", "pools.json"), JSON.stringify({ "claude-fable": { status: "limited", until: "2099-01-01T00:00:00Z" } }));
  const again = run(["run", "--repo", repo, "--run", "cc-fable"], env);
  assert(again.body.error === "pool_limited" && again.body.pool_key === "claude-fable" && again.body.resets_at, JSON.stringify(again.body));
  prepare(repo, task(repo, { id: "cc-sonnet", executor: "claude", model: "sonnet", allow_dirty_base: true }), env);
  assert(run(["run", "--repo", repo, "--run", "cc-sonnet"], env).status === 0, "the Fable limit blocked Sonnet");
  fs.rmSync(path.join(scratch, "state", "pools.json"), { force: true });
});

test("outside Claude Code, review and ask with claude run in plan mode", () => {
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

test("security: agent config with other case or accents, replaced link and write through the link", () => {
  const agy = writeFake("agy");
  const codex = writeFake("ok");
  const env = { ORCHESTRATOR_AGY_BIN: agy, ORCHESTRATOR_CODEX_BIN: codex };
  run(["doctor", "--canary"], { ...env, FAKE_CANARY: "contain" });
  for (const [name, file] of [["case", ".Cursor/mcp.json"], ["accent", ".cursor/a\u00e7\u00e3o.md"]]) {
    const repo = makeRepo(`cfg-${name}`);
    const prepared = prepare(repo, task(repo, { id: `cfg-${name}` }), env);
    run(["run", "--repo", repo, "--run", `cfg-${name}`], { ...env, FAKE_MODE: "ok" });
    const full = path.join(prepared.body.run.worktree, file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, "{}");
    const rev = run(["review", "--repo", repo, "--run", `cfg-${name}`, "--executor", "antigravity", "--model", "gemini-4-neon"], env);
    strict.deepEqual(rev.body.review?.omitted, [file], `${name}: ${JSON.stringify(rev.body)}`);
  }

  const repo = makeRepo("link-safe");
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
  assert(initial.status === 0, "initial verify: " + JSON.stringify(initial.body).slice(0, 400));
  fs.writeFileSync(path.join(wt, "node_modules", "pkg", "malice.js"), "y\n");
  // A write through the link lands in the main checkout's node_modules: it goes to main_changes and acceptance requires acknowledgement.
  const through = run(["verify", "--repo", repo, "--run", "link-run"]);
  assert(through.status === 0 && through.body.main_changes.some((item) => item.includes("node_modules")), JSON.stringify(through.body).slice(0, 600));
  assert(decide(["--repo", repo, "--run", "link-run", "--accepted", "yes"]).body.error === "ack_required");
  fs.rmSync(path.join(repo, "node_modules", "pkg", "malice.js"));
  // An entry replaced by a real directory, or a new file that is not cache, would hide code from the diff.
  fs.unlinkSync(path.join(wt, "node_modules", "pkg"));
  fs.mkdirSync(path.join(wt, "node_modules", "pkg"));
  const pkgSwap = run(["verify", "--repo", repo, "--run", "link-run"]);
  assert(pkgSwap.status === 2 && pkgSwap.body.error === "link_changed" && pkgSwap.body.entry === "pkg", JSON.stringify(pkgSwap.body));
  fs.rmSync(path.join(wt, "node_modules", "pkg"), { recursive: true });
  fs.symlinkSync(path.join(fs.realpathSync(repo), "node_modules", "pkg"), path.join(wt, "node_modules", "pkg"));
  fs.mkdirSync(path.join(wt, "node_modules", ".vite"));
  const cached = run(["verify", "--repo", repo, "--run", "link-run"]);
  assert(cached.status === 0, "local cache is accepted: " + JSON.stringify(cached.body).slice(0, 600));
  fs.mkdirSync(path.join(wt, "node_modules", ".bin"));
  const binSwap = run(["verify", "--repo", repo, "--run", "link-run"]);
  assert(binSwap.status === 2 && binSwap.body.error === "link_changed" && binSwap.body.entry === ".bin", JSON.stringify(binSwap.body));
  fs.rmSync(path.join(wt, "node_modules", ".bin"), { recursive: true });
  fs.writeFileSync(path.join(wt, "node_modules", "concealed.js"), "z\n");
  const swapped = run(["verify", "--repo", repo, "--run", "link-run"]);
  assert(swapped.status === 2 && swapped.body.error === "link_changed", JSON.stringify(swapped.body));
  assert(run(["cleanup", "--repo", repo, "--run", "link-run", "--yes", "--discard"]).status === 0, "cleanup with a replaced link");
});

test("a plan on stdin binds approval, scope, base and setup", () => {
  const repo = makeRepo("plan");
  const env = { ORCHESTRATOR_CODEX_BIN: writeFake("ok") };
  const data = { id: "plan", executor: "codex", brief: "Fix reading", allowed_paths: ["src/"], acceptance: [["true"]] };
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
  git(repo, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "another base"]);
  assert(run(["run", "--repo", repo, "--approved", planned.body.plan_id], env).status === 2);
});

test("acceptance blocks a missing run, an empty diff, a missing or failed verification and a file outside the scope", () => {
  const repo = makeRepo("proof");
  const opts = ["--repo", repo, "--run", "proof"];
  const env = { ORCHESTRATOR_CODEX_BIN: writeFake("ok") };
  const prepared = prepare(repo, task(repo, { id: "proof", acceptance: [["false"]] }), env);
  const accept = () => decide([...opts, "--accepted", "yes"]).body.error;
  const first = accept();
  assert(first === "execution_required", first);
  assert(run(["deliver", ...opts, "--yes"]).status !== 0);
  // run --run executes and verifies.
  const verification = run(["run", ...opts], env);
  assert(verification.body.error === "checks_failed" && verification.body.run.verification.checks[0].exit_code === 1);
  // finish repeats the failed verification and stops at the same error.
  assert(accept() === "checks_failed");
  const wt = prepared.body.run.worktree;
  fs.unlinkSync(path.join(wt, "from-executor.txt"));
  assert(run(["verify", ...opts]).body.error === "empty_diff");
  fs.writeFileSync(path.join(wt, "another.txt"), "x");
  assert(run(["verify", ...opts]).body.error === "outside_scope");
});

test("run validates and status shows the next step; risk requires a review of the current diff", () => {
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
    summary: "no findings", findings: [], diff_read: false, files_reviewed: [], limitations: ["shell_access_denied"],
  }) });
  assert(partial.body.error === "review_incomplete" && partial.body.report.findings.length === 0, JSON.stringify(partial.body));
  assert(partial.body.review.coverage.status === "partial" && accept().body.error === "review_required");
  strict.equal(run(["status", ...opts]).body.next_action.command, command(repo, "review", "--run e2e"));
  const review = run(["review", ...opts, "--executor", "claude", "--model", "opus"], env);
  assert(review.status === 0 && review.body.review.family === "anthropic" && review.body.review.independence === "cross_family", JSON.stringify(review.body));
  assert(accept().status === 0);
  fs.writeFileSync(path.join(result.body.run.worktree, "from-executor.txt"), "new version");
  // New diff: the approved review does not count for it.
  strict.equal(run(["verify", ...opts]).body.next_action.command, command(repo, "review", "--run e2e"));
  assert(accept().body.error === "review_required");
});

test("the verifier blocks writes to the main checkout and rejects changes in the diff itself", () => {
  const repo = makeRepo("isolated");
  const env = { ORCHESTRATOR_CODEX_BIN: writeFake("ok") };
  const outside = path.join(repo, "leaked.txt");
  for (const [id, target, error] of [["escape", outside, "checks_failed"], ["mutation", "from-executor.txt", "verification_mutated"]]) {
    const file = task(repo, { id, acceptance: [[process.execPath, "-e", "require('fs').writeFileSync(process.argv[1], 'new')", target]] });
    const planned = run(["plan", "--repo", repo, "--task", file], env);
    const result = run(["run", "--repo", repo, "--approved", planned.body.plan_id], env);
    assert(result.body.error === error, JSON.stringify(result.body));
    if (id === "mutation") assert(JSON.stringify(result.body.mutated) === JSON.stringify(["from-executor.txt"]), JSON.stringify(result.body));
    assert(!fs.existsSync(outside));
    // The criterion wrote to a copy: the work in the worktree is as the executor left it.
    if (id === "mutation") assert(fs.readFileSync(path.join(result.body.run.worktree, "from-executor.txt"), "utf8") !== "new", "the criterion wrote over the worktree");
    if (id === "escape") {
      const decided = decide(["--repo", repo, "--run", id, "--accepted", "yes"]);
      assert(decided.status !== 0, JSON.stringify(decided.body).slice(0, 800));
    }
  }
});

test("coverage tells apart a truncated diff, paths not reviewed and a missing declaration", () => {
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
  const missing = path.join(wt, "new.txt");
  fs.writeFileSync(missing, "new");
  const partial = review(env);
  assert(partial.body.error === "review_incomplete" && partial.body.review.coverage.files_unreviewed[0] === "new.txt");
  fs.unlinkSync(missing);
  fs.writeFileSync(path.join(wt, "from-executor.txt"), "x".repeat(210000));
  const truncated = review(env);
  assert(truncated.body.error === "review_incomplete" && truncated.body.review.coverage.diff_truncated, JSON.stringify(truncated.body));
  const supplemental = digest => review({ ...env, FAKE_READ_DIFF: digest ? "" : "1", FAKE_REVIEW: JSON.stringify({ summary: "OK", findings: [], diff_read: true,
    files_reviewed: ["from-executor.txt"], limitations: [], supplemental_sha256: digest }) });
  assert(supplemental("invalid").body.error === "review_incomplete");
  assert(supplemental(truncated.body.review.diff_hash).body.error === "review_incomplete");
  assert(supplemental().body.review.coverage.supplemental_hash_matched);
  fs.writeFileSync(path.join(wt, "from-executor.txt"), Buffer.from([0, 1, 2]));
  const binary = review(env);
  assert(binary.body.error === "review_incomplete" && binary.body.review.coverage.limitations.includes("binary_patch"));
  assert(supplemental(binary.body.review.diff_hash).status === 8);
  assert(supplemental().status === 0);
});

test("three prepares wait for the lock and run setup in parallel", async () => {
  const repo = makeRepo("parallel-prepare");
  const plans = ["aa", "bb", "cc"].map(id => {
    const command = `touch '${scratch}/${id}.started'; for i in $(seq 1 80); do [ -f '${scratch}/aa.started' ] && [ -f '${scratch}/bb.started' ] && [ -f '${scratch}/cc.started' ] && exit 0; sleep 0.1; done; exit 1`;
    return run(["plan", "--repo", repo, "--task", task(repo, { id, setup: { command } })]).body.plan_id;
  });
  const results = await Promise.all(plans.map(async id => {
    // Without the executor installed, run prepares the worktree, runs the setup and stops at executor_unavailable.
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

test("an unreachable PID keeps the run and the file activity even with empty logs", () => {
  const repo = makeRepo("unknown-pid");
  const opts = ["--repo", repo, "--run", "unknown-pid"];
  const prepared = prepare(repo, task(repo, { id: "unknown-pid" })).body.run;
  const state = path.join(path.dirname(path.dirname(prepared.log_stdout)), "runs", "unknown-pid.json");
  fs.writeFileSync(state, JSON.stringify({ ...prepared, started_at: new Date().toISOString(), status: "running", pid: 892734, dispatcher_pid: null }));
  const hook = path.join(scratch, "no-pid.cjs");
  fs.writeFileSync(hook, 'const kill=process.kill;process.kill=(pid,sig)=>{if(pid===892734) throw Object.assign(Error(),{code:"EPERM"});return kill(pid,sig)}');
  const env = { NODE_OPTIONS: "--require=" + hook };
  fs.writeFileSync(path.join(prepared.worktree, "active.txt"), "x");
  const { activity } = run(["status", ...opts], env).body;
  assert(activity.process === "unknown" && activity.pid_alive === null, JSON.stringify(activity));
  assert(activity.changed_files === 1 && activity.last_file_change_at && activity.last_output_at === null);
  assert(run(["run", ...opts], env).body.error === "already_running");
  assert(run(["verify", ...opts], env).body.error === "run_still_running");
  assert(run(["cleanup", ...opts, "--yes", "--discard"], env).body.error === "run_still_running");
});

test("amend binds the approval to the diff and keeps the id, max_attempts limits the attempts, and finish requires a decision and does not deliver by itself", () => {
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

test("the status of a consultation records the timeout and a single retry with separate logs", () => {
  const repo = makeRepo("job-timeout");
  const args = ["ask", "--repo", repo, "--executor", "codex", "--question", "-", "--timeout-sec", "1", "--job", "job-timeout", "--retry-on-timeout"];
  const result = run(args, { ORCHESTRATOR_CODEX_BIN: writeFake("ok"), FAKE_MODE: "sleep" }, "How to test?");
  assert(result.status === 124, JSON.stringify(result.body));
  const job = run(["status", "--job", result.body.job_id]).body.job;
  const [p] = job.participants;
  assert(job.state === "failed" && job.elapsed_sec >= 2 && p.error === "timeout" && p.last_activity_at);
  assert(p.retry.log_stdout !== p.log_stdout && [p.retry.log_stdout, p.log_stdout].every(f => fs.existsSync(f)));
  assert(run(["status", "--job", "../"]).status !== 0);
  fs.writeFileSync(path.join(scratch, "state", "jobs", "stale.json"), JSON.stringify({...job, pid: 892734, state: "running"}));
  assert(run(["status", "--job", "stale"]).body.job.state === "interrupted");
});

test("Kondo: plan and run remind about the opening without moving the card", () => {
  const repo = makeRepo("kondo-ready");
  const dir = path.join(repo, ".kondo/cards/source");
  fs.mkdirSync(dir, {recursive:true});
  const card = path.join(dir, "source.md");
  const original = "---\nid: source\nstatus: ready\n---\n";
  fs.writeFileSync(card, original);
  git(repo, ["add", ".kondo"]);
  git(repo, ["commit", "-m", "ready"]);
  const env = { ORCHESTRATOR_CODEX_BIN: writeFake("ok") };
  const plan = run(["plan", "--repo", repo, "--task", task(repo, {id:"part", task_key:"source"})], env);
  assert(plan.body.kondo?.suggested_command.startsWith("kondo move source building"), JSON.stringify(plan));
  const result = run(["run", "--repo", repo, "--approved", plan.body.plan_id], env);
  assert(result.body.kondo?.card === "source" && result.body.kondo.status === "ready", JSON.stringify(result));
  assert(fs.readFileSync(card, "utf8") === original);
});

test("Kondo: in building the reminder is read-only and does not touch the card", async () => {
  const repo = makeRepo("kondo-building");
  const dir = path.join(repo, ".kondo/cards/source");
  fs.mkdirSync(dir, {recursive:true});
  fs.writeFileSync(path.join(dir, "source.md"), "---\nid: source\nstatus: building\n---\n");
  git(repo, ["add", ".kondo"]);
  git(repo, ["commit", "-m", "building"]);
  const first = {id:"source", repo, isolation:"worktree"};
  const second = {id:"part2", task_key:"source", status:"running"};
  const hint = async (body, runs = [first]) => {
    await suggestKondo(first, {body}, () => runs, true);
    return body.kondo;
  };
  const alone = await hint({ok_to_merge:true});
  assert(alone.suggested_command === "kondo brief source" && /delivery/.test(alone.message));
  assert(/other runs/.test((await hint({}, [first, second])).message));
  assert(git(repo,["status","--porcelain"]) === "");
});

test("cleanup --list, --merged and stale_worktrees remove only what was integrated or is gone", () => {
  const repo = makeRepo("cleanup-batch");
  const env = { ORCHESTRATOR_CODEX_BIN: writeFake("ok") };

  // 1. merged: with a commit integrated in HEAD
  const rMerged = prepare(repo, task(repo, { id: "wt-merged" }), env);
  fs.writeFileSync(path.join(rMerged.body.run.worktree, "merged.txt"), "ok\n");
  git(rMerged.body.run.worktree, ["add", "merged.txt"]);
  git(rMerged.body.run.worktree, ["commit", "-m", "feat: merged"]);
  git(repo, ["merge", "--no-ff", "regente/wt-merged", "-m", "merge wt-merged"]);

  // 2. unmerged: commit not integrated
  const rUnmerged = prepare(repo, task(repo, { id: "wt-unmerged" }), env);
  fs.writeFileSync(path.join(rUnmerged.body.run.worktree, "unmerged.txt"), "pending\n");
  git(rUnmerged.body.run.worktree, ["add", "unmerged.txt"]);
  git(rUnmerged.body.run.worktree, ["commit", "-m", "feat: unmerged"]);

  // 3. dirty: uncommitted change
  const rDirty = prepare(repo, task(repo, { id: "wt-dirty" }), env);
  fs.writeFileSync(path.join(rDirty.body.run.worktree, "dirty.txt"), "dirty\n");

  // 4. prepared: run --approved prepared the worktree and stopped before executing
  const rPrepared = markPrepared(prepare(repo, task(repo, { id: "wt-prepared" }), env));

  // 5. missing_dir: directory deleted by hand, branch already an ancestor of HEAD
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

  // status and plan report stale_worktrees (ignoring prepared)
  const st = run(["status", "--repo", repo], env);
  assert(st.body.stale_worktrees?.safe_to_clean.includes("wt-merged"), JSON.stringify(st.body.stale_worktrees));
  assert(st.body.stale_worktrees?.needs_confirmation.includes("wt-unmerged"), JSON.stringify(st.body.stale_worktrees));
  assert(!st.body.stale_worktrees?.needs_confirmation.includes("wt-prepared"), JSON.stringify(st.body.stale_worktrees));

  const pl = run(["plan", "--repo", repo, "--task", task(repo, { id: "wt-next" })], env);
  assert(pl.status === 0 && pl.body.stale_worktrees?.safe_to_clean.includes("wt-merged"), JSON.stringify(pl.body));

  // cleanup --merged requires --yes
  assert(run(["cleanup", "--repo", repo, "--merged"], env).status !== 0);

  // cleanup --merged --yes cleans only merged and missing_dir, keeping unmerged, dirty and prepared
  const pruned = run(["cleanup", "--repo", repo, "--merged", "--yes"], env);
  assert(pruned.status === 0, JSON.stringify(pruned.body));
  const cleanedIds = pruned.body.cleaned.map((c) => c.id).sort();
  assert(JSON.stringify(cleanedIds) === JSON.stringify(["wt-merged", "wt-missing"]), JSON.stringify(pruned.body));
  assert(!fs.existsSync(rMerged.body.run.worktree), "wt-merged was not removed");
  assert(fs.existsSync(rUnmerged.body.run.worktree), "wt-unmerged was removed without confirmation");
  assert(fs.existsSync(rDirty.body.run.worktree), "wt-dirty was removed without confirmation");
  assert(fs.existsSync(rPrepared.body.run.worktree), "wt-prepared was removed");

  // the wt-merged branch was deleted, the wt-unmerged branch stayed
  const branches = git(repo, ["branch", "--list", "regente/*"]);
  assert(!branches.includes("regente/wt-merged"), branches);
  assert(!branches.includes("regente/wt-missing"), branches);
  assert(branches.includes("regente/wt-unmerged"), branches);
});

test("cleanup covers squash, detached HEAD, old prepared, orphans and isolated prune", () => {
  const repo = makeRepo("cleanup-edge");
  const env = { ORCHESTRATOR_CODEX_BIN: writeFake("ok") };

  // 1. squash merge (not an ancestor, but the tree matches HEAD)
  const rSquash = prepare(repo, task(repo, { id: "wt-squash" }), env);
  fs.writeFileSync(path.join(rSquash.body.run.worktree, "squash.txt"), "squashed\n");
  git(rSquash.body.run.worktree, ["add", "squash.txt"]);
  git(rSquash.body.run.worktree, ["commit", "-m", "feat: squash"]);
  git(repo, ["merge", "--squash", "regente/wt-squash"]);
  git(repo, ["commit", "-m", "squash wt-squash"]);

  // 2. detached HEAD in the worktree (the branch stays at base_sha, but there is a detached commit)
  const rDetached = prepare(repo, task(repo, { id: "wt-detached" }), env);
  git(rDetached.body.run.worktree, ["checkout", "--detach", "HEAD"]);
  fs.writeFileSync(path.join(rDetached.body.run.worktree, "detached.txt"), "loose\n");
  git(rDetached.body.run.worktree, ["add", "detached.txt"]);
  git(rDetached.body.run.worktree, ["commit", "-m", "detached commit"]);

  // 3. old prepared (> 4h) -> stale_prepared in needs_confirmation
  markPrepared(prepare(repo, task(repo, { id: "wt-old-prep" }), env), { created_at: new Date(Date.now() - 5 * 3600 * 1000).toISOString() });
  const rOldPrep = { body: { run: run(["status", "--repo", repo, "--run", "wt-old-prep"]).body.run } };

  // 4. missing_dir does not prune globally a user's external worktree whose directory is gone
  const extWt = path.join(scratch, "user-external-wt");
  git(repo, ["worktree", "add", "--detach", extWt, "HEAD"]);
  fs.rmSync(extWt, { recursive: true, force: true });
  const rMissing = prepare(repo, task(repo, { id: "wt-missing-iso" }), env);
  fs.rmSync(rMissing.body.run.worktree, { recursive: true, force: true });

  // 5. orphans: a regente/* branch without a run
  git(repo, ["branch", "regente/orphan"]);

  const listed = run(["cleanup", "--repo", repo, "--list"], env);
  assert(listed.status === 0, JSON.stringify(listed.body));
  const byId = Object.fromEntries(listed.body.worktrees.map((w) => [w.id, w]));
  assert(byId["wt-squash"].state === "merged" && byId["wt-squash"].merged_via === "tree", JSON.stringify(byId["wt-squash"]));
  assert(byId["wt-detached"].state === "unmerged" && byId["wt-detached"].head_mismatch === true && byId["wt-detached"].safe_to_clean === false, JSON.stringify(byId["wt-detached"]));
  assert(byId["wt-old-prep"].state === "stale_prepared" && listed.body.needs_confirmation.includes("wt-old-prep"), JSON.stringify(byId["wt-old-prep"]));
  assert(listed.body.orphans.some((o) => o.kind === "branch" && o.branch === "regente/orphan"), JSON.stringify(listed.body.orphans));

  const pruned = run(["cleanup", "--repo", repo, "--merged", "--yes"], env);
  assert(pruned.status === 0 && pruned.body.failed.length === 0, JSON.stringify(pruned.body));
  const cleanedIds = pruned.body.cleaned.map((c) => c.id).sort();
  assert(JSON.stringify(cleanedIds) === JSON.stringify(["wt-missing-iso", "wt-squash"]), JSON.stringify(pruned.body));
  assert(fs.existsSync(rDetached.body.run.worktree), "wt-detached was removed");
  assert(fs.existsSync(rOldPrep.body.run.worktree), "wt-old-prep was removed");
  // The user's external worktree is still registered in the metadata (the prune was not global)
  const wtList = git(repo, ["worktree", "list", "--porcelain"]);
  assert(wtList.includes("user-external-wt"), wtList);
  assert(!wtList.includes("wt-missing-iso"), wtList);
  // The orphan branch was not removed automatically
  assert(git(repo, ["branch", "--list", "regente/orphan"]).includes("regente/orphan"));

});

const commitAs = (args) => ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args];

test("cleanup --delete-branch deletes only an integrated branch; commits outside HEAD require --discard", () => {
  const repo = makeRepo("cleanup-branch");
  const env = { ORCHESTRATOR_CODEX_BIN: writeFake("ok") };
  const wt = prepare(repo, task(repo, { id: "cb-run" }), env).body.run.worktree;
  assert(run(["run", "--repo", repo, "--run", "cb-run"], { ...env, FAKE_MODE: "ok" }).status === 0, "start");
  git(wt, ["add", "from-executor.txt"]);
  git(wt, commitAs(["commit", "-m", "work"]));
  const refused = run(["cleanup", "--repo", repo, "--run", "cb-run", "--yes", "--delete-branch"]);
  assert(refused.status === 8 && refused.body.error === "branch_unmerged" && / --discard$/.test(refused.body.next_action.command), JSON.stringify(refused.body));
  assert(fs.existsSync(wt) && git(repo, ["branch", "--list", "regente/cb-run"]), "the refusal removed something");
  const forced = run(["cleanup", "--repo", repo, "--run", "cb-run", "--yes", "--delete-branch", "--discard"]);
  assert(forced.status === 0 && forced.body.run.branch_deleted === true, JSON.stringify(forced.body));
  assert(!git(repo, ["branch", "--list", "regente/cb-run"]), "branch left behind");
});

test("a diff with agent config and high risk: the reviewer gets it only in the diff and acceptance stays possible", () => {
  const env = { ORCHESTRATOR_CLAUDE_BIN: writeClaudeFake(), ORCHESTRATOR_CODEX_BIN: writeFake("ok"), CLAUDECODE: "" };
  run(["doctor", "--canary", "claude"], env);
  const repo = makeRepo("cfg-high");
  const opts = ["--repo", repo, "--run", "cfg-high"];
  const wt = prepare(repo, task(repo, { id: "cfg-high", risk: "high", allowed_paths: ["from-executor.txt", ".claude/"] }), env).body.run.worktree;
  assert(run(["run", ...opts], { ...env, FAKE_MODE: "ok" }).status === 0, "start");
  fs.mkdirSync(path.join(wt, ".claude"));
  fs.writeFileSync(path.join(wt, ".claude", "settings.json"), '{"hooks":{}}\n');
  const verified = run(["verify", ...opts], env);
  assert(verified.status === 0 && /^regente review /.test(verified.body.next_action.command), JSON.stringify(verified.body).slice(0, 600));
  const cwdOut = path.join(scratch, "high-cwd.txt");
  const argsOut = path.join(scratch, "high-args.json");
  const rev = run(["review", ...opts, "--executor", "claude", "--model", "opus"], { ...env, FAKE_CWD_OUT: cwdOut, FAKE_ARGS_OUT: argsOut,
    FAKE_REVIEW: JSON.stringify({ summary: "s", findings: [], diff_read: true, files_reviewed: [".claude/settings.json", "from-executor.txt"], limitations: [] }) });
  assert(rev.status === 0 && rev.body.review.omitted.join() === ".claude/settings.json", JSON.stringify(rev.body).slice(0, 800));
  assert(path.basename(fs.readFileSync(cwdOut, "utf8")).startsWith("cfg-high-review-"), "the reviewer ran in the worktree");
  const prompt = JSON.parse(fs.readFileSync(argsOut, "utf8"))[1];
  assert(prompt.includes(".claude/settings.json") && !prompt.includes(wt), prompt.slice(0, 600));
  const accepted = decide([...opts, "--accepted", "yes"]);
  assert(accepted.status === 0, JSON.stringify(accepted.body).slice(0, 600));
});

test("review by Claude inside Claude Code: handoff with a prompt and a review recorded with --record", () => {
  const env = { ORCHESTRATOR_CODEX_BIN: writeFake("ok") };
  const repo = makeRepo("record");
  const opts = ["--repo", repo, "--run", "rec"];
  const started = prepare(repo, task(repo, { id: "rec", risk: "high" }), env);
  assert(run(["run", ...opts], { ...env, FAKE_MODE: "ok" }).status === 0, "start");
  assert(/^regente review /.test(run(["verify", ...opts], env).body.next_action.command), "verify");
  const handoff = run(["review", ...opts, "--executor", "claude", "--model", "opus"], { ...env, CLAUDECODE: "1" });
  assert(handoff.status === 0 && handoff.body.handoff?.via === "agent_tool" && handoff.body.next_action.command.includes(`--record ${handoff.body.handoff.record_file}`), JSON.stringify(handoff.body));
  const prompt = fs.readFileSync(handoff.body.handoff.prompt_file, "utf8");
  assert(prompt.includes("from-executor.txt") && prompt.includes("regente-diff.txt") && prompt.includes("resolutions"), prompt.slice(0, 600));
  assert(fs.readFileSync(path.join(path.dirname(handoff.body.handoff.prompt_file), "regente-diff.txt"), "utf8").includes("from-executor.txt"), "handoff diff");
  assert(!prompt.includes(started.body.run.worktree), "the prompt sends the subagent to the worktree");
  const [copy] = reviewCopies("rec");
  assert(prompt.includes(copy), "the prompt does not name the copy");
  const hash = ["--diff-hash", handoff.body.handoff.diff_hash];
  const reviewFile = handoff.body.handoff.record_file;
  fs.writeFileSync(reviewFile, JSON.stringify({ summary: "s", findings: [] }));
  const invalid = run(["review", ...opts, "--record", reviewFile, "--model", "opus", ...hash], env);
  assert(invalid.status === 8 && invalid.body.error === "invalid_review" && invalid.body.errors.some((e) => e.includes("diff_read")), JSON.stringify(invalid.body));
  fs.writeFileSync(reviewFile, JSON.stringify({ summary: "ok", findings: [], diff_read: true, files_reviewed: ["from-executor.txt"], limitations: [], supplemental_sha256: null, resolutions: [] }));
  const noHash = run(["review", ...opts, "--record", reviewFile, "--model", "opus"], env);
  assert(noHash.status === 2 && noHash.body.error === "invalid_arguments" && noHash.body.flag === "--diff-hash", JSON.stringify(noHash.body));
  assert(run(["review", ...opts, "--record", reviewFile, "--model", "opus", "--diff-hash", "0".repeat(64)], env).body.error === "diff_changed_before_review", "stale diff-hash");
  assert(run(["review", ...opts, "--record", reviewFile, "--model", "gpt-6.2-sol"], env).body.error === "invalid_model", "model from another family in --record");
  assert(decide([...opts, "--accepted", "yes"]).body.error === "review_required", "accepted without a review");
  const recorded = run(["review", ...opts, "--record", reviewFile, "--model", "opus", "--diff-hash", handoff.body.handoff.diff_hash], env);
  assert(recorded.status === 0 && recorded.body.review.executor === "claude" && recorded.body.review.model === "opus" &&
    recorded.body.review.via === "agent_tool" && recorded.body.review.base_sha && recorded.body.review.valid, JSON.stringify(recorded.body));
  assert(decide([...opts, "--accepted", "yes"]).status === 0, "acceptance with the recorded review");
  strict.deepEqual(reviewCopies("rec"), [], "the copy stayed after --record");
});

test("a Claude run inside Claude Code stays in handoff with its own prompt, and verify closes the cycle", () => {
  const repo = makeRepo("handoff-run");
  const planned = run(["plan", "--repo", repo, "--task", task(repo, { id: "hand", executor: "claude", model: "sonnet" })], { CLAUDECODE: "1" });
  const started = run(["run", "--repo", repo, "--approved", planned.body.plan_id], { CLAUDECODE: "1" });
  assert(started.status === 0 && started.body.run.status === "handoff" && started.body.run.writes_used === 1, JSON.stringify(started.body));
  const file = started.body.handoff.prompt_file;
  assert(/handoffs\/hand\.md$/.test(file) && started.body.next_action.command === command(repo, "verify", "--run hand") && started.body.next_action.why.includes(file) && started.body.handoff.subagent_type === "regente:build", JSON.stringify(started.body));
  const wt = started.body.run.worktree;
  const text = fs.readFileSync(file, "utf8");
  assert(path.isAbsolute(wt) && text.includes(wt) && text.includes("from-executor.txt") && text.includes('["test","-f","README.md"]') &&
    text.includes("sonnet") && text.includes("Make the local change"), text);
  assert(run(["status", "--repo", repo, "--run", "hand"]).body.run.status === "handoff", "status");
  const merged = run(["cleanup", "--repo", repo, "--merged", "--yes"]);
  assert(fs.existsSync(wt) && merged.body.skipped.some((item) => item.id === "hand" && item.state === "handoff"), JSON.stringify(merged.body));
  fs.writeFileSync(path.join(wt, "from-claude.txt"), "ok\n");
  const verified = run(["verify", "--repo", repo, "--run", "hand"]);
  assert(verified.status === 0 && verified.body.run.status === "verified", JSON.stringify(verified.body).slice(0, 600));
});

test("guard: a commit made inside the worktree moves HEAD off the base and blocks verify, review and acceptance", () => {
  const env = { ORCHESTRATOR_CODEX_BIN: writeFake("ok") };
  const repo = makeRepo("wt-head");
  const opts = ["--repo", repo, "--run", "wth"];
  const prepared = prepare(repo, task(repo, { id: "wth" }), env);
  assert(prepared.status === 0, JSON.stringify(prepared.body));
  assert(run(["run", ...opts], { ...env, FAKE_MODE: "ok" }).status === 0, "run");
  const wt = prepared.body.run.worktree;
  git(wt, ["add", "from-executor.txt"]);
  git(wt, commitAs(["commit", "-m", "executor commit"]));
  const verified = run(["verify", ...opts]);
  assert(verified.status === 5 && verified.body.guard.worktree_trusted === false && verified.body.guard.reason === "worktree_git_changed", JSON.stringify(verified.body).slice(0, 600));
  assert(run(["review", ...opts, "--executor", "codex"], env).body.error === "guard_failed");
  assert(decide([...opts, "--accepted", "yes"]).body.error === "guard_failed");
  assert(run(["deliver", ...opts, "--yes"]).body.error === "guard_failed");
});

test("guard: an index-only change inside the scope blocks; a branch switch in the main checkout only requires acknowledgement", () => {
  const env = { ORCHESTRATOR_CODEX_BIN: writeFake("ok") };
  const repo = makeRepo("guard-index");
  const stage = (content) => {
    fs.writeFileSync(path.join(repo, "README.md"), content);
    git(repo, ["add", "README.md"]);
    fs.writeFileSync(path.join(repo, "README.md"), "disk\n");
  };
  stage("index-a\n");
  const opts = ["--repo", repo, "--run", "gi"];
  assert(prepare(repo, task(repo, { id: "gi", allowed_paths: ["from-executor.txt", "README.md"], allow_dirty_base: true }), env).status === 0, "prepare");
  assert(run(["run", ...opts], { ...env, FAKE_MODE: "ok" }).status === 0, "start");
  stage("index-b\n");
  const staged = run(["verify", ...opts]);
  assert(staged.status === 5 && staged.body.guard.blocking.includes("README.md"), JSON.stringify(staged.body).slice(0, 600));
  stage("index-a\n");
  assert(run(["verify", ...opts]).status === 0, "the index was restored and the guard was not");
  git(repo, ["checkout", "-q", "-b", "another"]);
  const branch = run(["verify", ...opts]);
  assert(branch.status === 0 && branch.body.main_changes.includes("branch main -> another"), JSON.stringify(branch.body).slice(0, 600));
});

test("setup.link copies only a git-ignored file", () => {
  const repo = makeRepo("link-dest");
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

test("cleanup --list finds an orphan worktree in the repository's worktrees directory", () => {
  const repo = makeRepo("orphans-hash");
  const wt = prepare(repo, task(repo, { id: "orphan" }), { ORCHESTRATOR_CODEX_BIN: writeFake("ok") }).body.run.worktree;
  const orphan = path.join(path.dirname(wt), "no-run");
  git(repo, ["worktree", "add", "-q", "--detach", orphan]);
  const list = run(["cleanup", "--repo", repo, "--list"]);
  assert(list.body.orphans.some((item) => item.kind === "worktree" && item.path === fs.realpathSync(orphan)), JSON.stringify(list.body.orphans));
  assert(!list.body.orphans.some((item) => item.path === fs.realpathSync(wt)), "the run's worktree became an orphan");
});

test("ask: an empty answer is an error, --check does not reserve the job and the effective model comes from the JSONL", () => {
  const codex = writeFake("ok");
  const agy = writeFake("agy");
  const env = { ORCHESTRATOR_CODEX_BIN: codex, ORCHESTRATOR_AGY_BIN: agy };
  run(["doctor", "--canary"], { ...env, FAKE_CANARY: "contain" });
  const repo = makeRepo("ask-empty");
  const base = ["ask", "--repo", repo, "--executor", "codex", "--model", "gpt-6.2-sol", "--question", "-"];
  const empty = run(base, { ...env, FAKE_MODE: "empty" }, "Which?");
  assert(empty.status === 1 && empty.body.error === "empty_answer" && !empty.body.answer_ok, JSON.stringify(empty.body));
  const checked = run([...base, "--check", "--job", "job-free"], env, "Which?");
  assert(checked.status === 0 && checked.body.check, JSON.stringify(checked.body));
  const real = run([...base, "--job", "job-free"], { ...env, FAKE_MODE: "ok" }, "Which?");
  assert(real.status === 0 && real.body.answer_ok && real.body.job_id === "job-free", JSON.stringify(real.body));
  const agyAsk = run(["ask", "--repo", repo, "--executor", "antigravity", "--model", "gemini-4-neon", "--question", "-", "--job", "model-effective"], env, "Which?");
  assert(agyAsk.status === 0, JSON.stringify(agyAsk.body));
  const job = run(["status", "--job", "model-effective"]).body.job;
  assert(job.participants[0].effective_model === "gemini-4-neon-high", JSON.stringify(job.participants));
});

test("a repository with a submodule: plan and run warn that the worktree comes without it", () => {
  const sub = makeRepo("sub-lib");
  const repo = makeRepo("with-sub");
  git(repo, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "lib"]);
  git(repo, commitAs(["commit", "-q", "-m", "submodule"]));
  const env = { ORCHESTRATOR_CODEX_BIN: writeFake("ok") };
  const planned = run(["plan", "--repo", repo, "--task", task(repo, { id: "subm" })], env);
  assert(planned.status === 0 && planned.body.warnings?.some((item) => item.code === "submodules_missing" && item.message.includes("lib")), JSON.stringify(planned.body).slice(0, 600));
  const result = run(["run", "--repo", repo, "--approved", planned.body.plan_id], env);
  assert(result.status === 0 && result.body.warnings?.some((item) => item.code === "submodules_empty" && item.paths.includes("lib")), JSON.stringify(result.body).slice(0, 600));
});

test("brief_path was removed from the contract and a slow criterion becomes acceptance_timeout", () => {
  const repo = makeRepo("contract-p1");
  const briefPath = run(["plan", "--repo", repo, "--task", task(repo, { id: "bp", brief: undefined, brief_path: "/etc/hosts" })]);
  assert(briefPath.status === 2 && briefPath.body.error === "unknown_field" && briefPath.body.field === "brief_path", JSON.stringify(briefPath.body));
  const env = { ORCHESTRATOR_CODEX_BIN: writeFake("ok"), ORCHESTRATOR_CHECK_TIMEOUT_SEC: "1" };
  const planned = run(["plan", "--repo", repo, "--task", task(repo, { id: "slow", acceptance: [["sleep", "5"]] })], env);
  const result = run(["run", "--repo", repo, "--approved", planned.body.plan_id], env);
  assert(result.body.error === "acceptance_timeout" && result.body.run.verification.checks[0].timed_out, JSON.stringify(result.body).slice(0, 800));
});

test("the amend approval survives a verify in between", () => {
  const repo = makeRepo("amend-collect");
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

test("SIGINT during ask removes the consultation worktree", async () => {
  const repo = makeRepo("ask-sigint");
  const child = spawn(process.execPath, [dispatch, "ask", "--repo", repo, "--executor", "codex", "--model", "gpt-6.2-sol", "--question", "-"], {
    env: dispatchEnv({ ORCHESTRATOR_CODEX_BIN: writeFake("ok"), FAKE_MODE: "sleep" }), stdio: ["pipe", "ignore", "ignore"],
  });
  child.stdin.end("Which?");
  const worktrees = () => git(repo, ["worktree", "list"]).split("\n").length;
  for (let i = 0; i < 100 && worktrees() < 2; i++) await delay(50);
  assert(worktrees() === 2, "the consultation opened no worktree");
  await delay(300);
  child.kill("SIGINT");
  const [code] = await once(child, "exit");
  assert(code === 130, `exited with ${code}`);
  assert(worktrees() === 1, "the consultation worktree leaked");
});

// --- E3: explicit choice, config, doctor and review independence ---

function writeConfig(config, dir = path.join(scratch, "config")) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify(config));
}

function clearConfig() {
  fs.rmSync(path.join(scratch, "config"), { recursive: true, force: true });
}

test("without an executor in the contract or a default in the config, plan asks for one and suggests init; with a default, why is config", () => {
  clearConfig();
  const repo = makeRepo("no-executor");
  const env = { ORCHESTRATOR_CODEX_BIN: writeFake("ok") };
  const refused = run(["plan", "--repo", repo, "--task", task(repo, { id: "no-exec", executor: undefined })], env);
  assert(refused.status === 2 && refused.body.error === "executor_required" && refused.body.options.includes("codex") && refused.body.next_action.command === `regente init --repo ${fs.realpathSync(repo)}`, JSON.stringify(refused.body));
  const modelOnly = run(["plan", "--repo", repo, "--task", task(repo, { id: "model-only", executor: undefined, model: "gpt-6.2-sol" })], env);
  assert(modelOnly.body.error === "executor_required", JSON.stringify(modelOnly.body));
  const explicit = run(["plan", "--repo", repo, "--task", task(repo, { id: "explicit" })], env);
  assert(explicit.status === 0 && explicit.body.choice.why === "contract" && explicit.body.choice.model === "CLI default" && explicit.body.choice.review_required === false, JSON.stringify(explicit.body.choice));
  writeConfig({ defaults: { implement: "codex:gpt-6.2-sol" } });
  try {
    const fromConfig = run(["plan", "--repo", repo, "--task", task(repo, { id: "from-config", executor: undefined, risk: "high" })], env);
    assert(fromConfig.status === 0 && fromConfig.body.choice.why === "config" && fromConfig.body.plan.executor === "codex" && fromConfig.body.plan.model === "gpt-6.2-sol" && fromConfig.body.choice.review_required === true, JSON.stringify(fromConfig.body));
  } finally {
    clearConfig();
  }
});

test("architecture: changing risk does not change the chosen executor or model", () => {
  const repo = makeRepo("rk-choice");
  for (const extra of [{}, { model: "gpt-6.2-sol", effort: "low" }]) {
    const choices = ["normal", "high"].map((risk) => run(["plan", "--repo", repo, "--task", task(repo, { id: `rk-${risk}`, risk, ...extra })]).body);
    assert(choices.every((body) => body.plan), JSON.stringify(choices));
    strict.deepEqual(choices.map((b) => [b.plan.executor, b.plan.model, b.plan.effort]), [[ "codex", extra.model ?? null, extra.effort ?? null ], [ "codex", extra.model ?? null, extra.effort ?? null ]]);
  }
});

test("without model or effort, no executor gets --model or effort: the CLI default applies", () => {
  const repo = makeRepo("default-cli");
  const fake = writeFake("ok");
  const out = path.join(scratch, "default-cli-args.json");
  const plan = run(["plan", "--repo", repo, "--task", task(repo, { id: "default-codex" })]);
  const codex = run(["run", "--repo", repo, "--approved", plan.body.plan_id], { ORCHESTRATOR_CODEX_BIN: fake, FAKE_MODE: "ok", FAKE_ARGS_OUT: out });
  assert(codex.status === 0, JSON.stringify(codex.body));
  const codexArgs = JSON.parse(fs.readFileSync(out, "utf8"));
  assert(!codexArgs.includes("-m") && !codexArgs.some((a) => /model_reasoning_effort/.test(a)), JSON.stringify(codexArgs));
  const cursorPlan = run(["plan", "--repo", repo, "--task", task(repo, { id: "default-cursor", executor: "cursor", allow_dirty_base: true })]);
  run(["run", "--repo", repo, "--approved", cursorPlan.body.plan_id], { ORCHESTRATOR_CURSOR_BIN: fake, FAKE_MODE: "ok", FAKE_ARGS_OUT: out });
  const cursorArgs = JSON.parse(fs.readFileSync(out, "utf8"));
  assert(!cursorArgs.includes("--model") && cursorArgs.includes("--workspace"), JSON.stringify(cursorArgs));
  const asked = run(["ask", "--repo", repo, "--executor", "codex", "--question", "-"], { ORCHESTRATOR_CODEX_BIN: fake, FAKE_MODE: "ok", FAKE_ARGS_OUT: out }, "Which?");
  assert(asked.status === 0, JSON.stringify(asked.body));
  const askArgs = JSON.parse(fs.readFileSync(out, "utf8"));
  assert(!askArgs.includes("-m") && askArgs.includes('model_reasoning_effort="high"'), JSON.stringify(askArgs));
});

test("removed fields and commands give a clear error", () => {
  const repo = makeRepo("surface");
  for (const field of [{ role: "ui" }, { profile: "deep" }, { isolation: "inplace" }, { confirm_inplace: true }, { base_sha: "HEAD" }, { repo }, { guard_ignore: [".playwright-mcp"] }, { guard_tolerate: ["notes"] }]) {
    const r = run(["plan", "--repo", repo, "--task", task(repo, { id: "field-old", ...field })]);
    assert(r.status === 2 && r.body.error === "unknown_field" && r.body.field === Object.keys(field)[0] && r.body.removed, JSON.stringify(r.body));
  }
  const unknown = run(["plan", "--repo", repo, "--task", task(repo, { id: "field-new", anything: 1 })]);
  assert(unknown.status === 2 && unknown.body.error === "unknown_field" && unknown.body.field === "anything" && !unknown.body.removed, JSON.stringify(unknown.body));
  for (const cmd of ["probe", "models", "stats", "shot", "verdict", "resume", "prepare", "start", "collect", "note-write", "merge-check", "guard-rebase", "guard-snapshot", "guard-check"]) {
    const r = run([cmd, "--repo", repo]);
    assert(r.status === 2 && r.body.error === "unknown_command", `${cmd}: ${JSON.stringify(r.body)}`);
  }
  const extra = run(["amend", "--repo", repo, "--run", "x", "--extra-write"]);
  assert(extra.status !== 0, JSON.stringify(extra.body));
});

test("never and harnesses apply in plan, review and ask; the repository's .regente.json does not allow what the global config forbids", () => {
  const repo = makeRepo("forbidden");
  const env = { ORCHESTRATOR_CODEX_BIN: writeFake("ok"), ORCHESTRATOR_CURSOR_BIN: writeFake("ok") };
  writeConfig({ harnesses: ["codex", "cursor"], never: ["cursor:claude-*"] });
  try {
    const cursorClaude = run(["plan", "--repo", repo, "--task", task(repo, { id: "cursor-claude", executor: "cursor", model: "claude-opus-5" })], env);
    assert(cursorClaude.status === 2 && cursorClaude.body.error === "executor_forbidden" && cursorClaude.body.rule === "cursor:claude-*", JSON.stringify(cursorClaude.body));
    const outside = run(["plan", "--repo", repo, "--task", task(repo, { id: "outside", executor: "claude" })], env);
    assert(outside.body.error === "executor_forbidden" && outside.body.reason === "not_in_harnesses", JSON.stringify(outside.body));
    assert(run(["plan", "--repo", repo, "--task", task(repo, { id: "cursor-grok", executor: "cursor", model: "grok-4.7" })], env).status === 0);
    const asked = run(["ask", "--repo", repo, "--executor", "cursor", "--model", "claude-sonnet-5", "--question", "-", "--check"], env, "Which?");
    assert(asked.status === 2 && asked.body.error === "executor_forbidden", JSON.stringify(asked.body));
    const panel = run(["ask", "--repo", repo, "--panel", "codex:gpt-6.2-sol,claude:opus", "--question", "-", "--check"], env, "Which?");
    assert(panel.status === 2 && panel.body.error === "executor_forbidden", JSON.stringify(panel.body));
    // The repository tries to allow claude: the intersection of harnesses still leaves it out.
    fs.writeFileSync(path.join(repo, ".regente.json"), JSON.stringify({ harnesses: ["claude", "codex"] }));
    git(repo, ["add", ".regente.json"]);
    git(repo, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "config"]);
    const stillOut = run(["plan", "--repo", repo, "--task", task(repo, { id: "still-outside", executor: "claude" })], env);
    assert(stillOut.body.error === "executor_forbidden", JSON.stringify(stillOut.body));
    const cursorNow = run(["plan", "--repo", repo, "--task", task(repo, { id: "cursor-now", executor: "cursor", model: "grok-4.7" })], env);
    assert(cursorNow.body.error === "executor_forbidden", "the repository restricts cursor");
    const prepared = prepare(repo, task(repo, { id: "rev-forbidden" }), env);
    assert(prepared.status === 0, JSON.stringify(prepared.body));
    run(["run", "--repo", repo, "--run", "rev-forbidden"], { ...env, FAKE_MODE: "ok" });
    const review = run(["review", "--repo", repo, "--run", "rev-forbidden", "--executor", "cursor", "--model", "grok-4.7"], env);
    assert(review.status === 2 && review.body.error === "executor_forbidden", JSON.stringify(review.body));
  } finally {
    clearConfig();
  }
});

test("init without flags returns what it found and the questions; with flags it writes; --show says where each value came from", () => {
  clearConfig();
  const repo = makeRepo("init");
  const env = { ORCHESTRATOR_CODEX_BIN: writeFake("ok"), ORCHESTRATOR_CURSOR_BIN: writeFake("ok") };
  const asked = run(["init", "--repo", repo], env);
  assert(asked.status === 0 && asked.body.questions.length === 5 && asked.body.available.cursor.some((m) => /grok-4.7 \(xai\)/.test(m)), JSON.stringify(asked.body));
  assert(!fs.existsSync(path.join(scratch, "config", "config.json")), "init without flags wrote the config");
  const saved = run(["init", "--repo", repo, "--harnesses", "codex,cursor", "--never", "cursor:claude-*", "--implement", "codex:gpt-6.2-sol", "--review", "cursor:grok-4.7", "--ask", "codex:gpt-6.2-sol,cursor:grok-4.7"], env);
  assert(saved.status === 0, JSON.stringify(saved.body));
  const file = JSON.parse(fs.readFileSync(path.join(scratch, "config", "config.json"), "utf8"));
  strict.deepEqual(file, { harnesses: ["codex", "cursor"], never: ["cursor:claude-*"], defaults: { implement: "codex:gpt-6.2-sol", review: "cursor:grok-4.7", ask: ["codex:gpt-6.2-sol", "cursor:grok-4.7"] } });
  const local = run(["init", "--repo", repo, "--never", "codex", "--repo-local"], env);
  assert(local.status === 0 && fs.existsSync(path.join(repo, ".regente.json")), JSON.stringify(local.body));
  const shown = run(["init", "--repo", repo, "--show"], env);
  assert(shown.body.sources.never === "global+repo" && shown.body.sources["defaults.review"] === "global", JSON.stringify(shown.body));
  // The implement default (codex) is now forbidden by the repository: it leaves the effective config, with a warning.
  assert(!shown.body.config.defaults.implement && shown.body.warnings.some((w) => w.code === "default_ignored" && w.activity === "implement"), JSON.stringify(shown.body));
  const bad = run(["init", "--repo", repo, "--implement", "openai:gpt"], env);
  assert(bad.status === 2 && ["invalid_config", "invalid_executor"].includes(bad.body.error), JSON.stringify(bad.body));
  clearConfig();
});

test("doctor and init work outside a git repository; an invalid --repo is still an error", () => {
  const dir = path.join(scratch, "no-git");
  fs.mkdirSync(dir, { recursive: true });
  const at = (...args) => JSON.parse(spawnSync(process.execPath, [dispatch, ...args], { cwd: dir, env: dispatchEnv({}), encoding: "utf8" }).stdout);
  const found = at("doctor");
  assert(found.ok && found.repo === null && found.executors.codex, JSON.stringify(found));
  assert(at("init").questions?.length && at("init", "--show").ok);
  assert(at("doctor", "--repo", dir).error === "not_a_repository");
  assert(at("init", "--never", "cursor", "--repo-local").error === "not_a_repository");
});

test("doctor shows for each executor the installation, the models with their family and only the confirmed limit", () => {
  const repo = makeRepo("doctor");
  const codexHome = path.join(scratch, "codex-home");
  fs.mkdirSync(codexHome, { recursive: true });
  fs.writeFileSync(path.join(codexHome, "models_cache.json"), JSON.stringify({ models: [{ slug: "gpt-6.3-astra" }, { slug: "gpt-spare", visibility: "hide" }] }));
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

test("a limit without resets_at is reported but does not block the next attempt", () => {
  const repo = makeRepo("limit-no-date");
  const bin = path.join(scratch, "fake-limit-no-date.mjs");
  fs.writeFileSync(bin, `#!${process.execPath}
import fs from "node:fs";
const args = process.argv.slice(2);
const cwd = args[args.indexOf("-C") + 1];
if (process.env.FAKE_MODE === "limit") { console.error("usage limit reached"); process.exit(1); }
fs.writeFileSync(cwd + "/from-executor.txt", "ok\\n");
`, { mode: 0o755 });
  const prepared = prepare(repo, task(repo, { id: "no-data" }));
  assert(prepared.status === 0, JSON.stringify(prepared.body));
  const limited = run(["run", "--repo", repo, "--run", "no-data"], { ORCHESTRATOR_CODEX_BIN: bin, FAKE_MODE: "limit" });
  assert(limited.status === 4 && limited.body.run.termination === "limited", JSON.stringify(limited.body));
  assert(!fs.existsSync(path.join(scratch, "state", "pools.json")) || !JSON.parse(fs.readFileSync(path.join(scratch, "state", "pools.json"), "utf8")).codex, "a limit without a date blocked");
  const again = run(["run", "--repo", repo, "--run", "no-data"], { ORCHESTRATOR_CODEX_BIN: bin });
  assert(again.status === 0, JSON.stringify(again.body));
});

test("single harness: the same executor reviews with another model; risk high refuses the same model and warns when there is no other family", () => {
  const repo = makeRepo("harness-single");
  const env = { ORCHESTRATOR_CODEX_BIN: writeFake("ok") };
  const prepared = prepare(repo, task(repo, { id: "single", model: "gpt-6.2-sol", risk: "high" }), env);
  assert(prepared.status === 0, JSON.stringify(prepared.body));
  assert(run(["run", "--repo", repo, "--run", "single"], { ...env, FAKE_MODE: "ok" }).status === 0);
  const review = JSON.stringify({ summary: "ok", findings: [], diff_read: true, files_reviewed: ["from-executor.txt"], limitations: [], supplemental_sha256: null, resolutions: [] });
  const same = run(["review", "--repo", repo, "--run", "single", "--executor", "codex", "--model", "gpt-6.2-sol"], { ...env, FAKE_REVIEW: review });
  assert(same.status === 0 && same.body.review.independence === "same_model_clean_context", JSON.stringify(same.body));
  const blocked = run(["finish", "--repo", repo, "--run", "single", "--accepted", "yes", "--notes", "checked"]);
  assert(blocked.body.error === "review_required", JSON.stringify(blocked.body));
  // Repeating the default review would end here again: both answers ask for another model.
  for (const body of [same.body, blocked.body]) {
    assert(body.next_action.command.endsWith("--executor <executor> --model <model>") && /other than codex:gpt-6\.2-sol/.test(body.next_action.why), JSON.stringify(body.next_action));
  }
  const other = run(["review", "--repo", repo, "--run", "single", "--executor", "codex", "--model", "gpt-6.2-astra"], { ...env, FAKE_REVIEW: review });
  assert(other.status === 0 && other.body.review.independence === "same_family_other_model" && other.body.warnings?.length, JSON.stringify(other.body));
  const accepted = run(["finish", "--repo", repo, "--run", "single", "--accepted", "yes", "--notes", "checked"]);
  assert(accepted.status === 0 && accepted.body.warnings.some((w) => w.code === "review_independence" && w.independence === "same_family_other_model"), JSON.stringify(accepted.body));
  assert(run(["status", "--repo", repo, "--run", "single"]).body.run.verdict.accepted, "verdict not stored");
});

test("ask without an executor uses the ask default from the config: two entries become a panel", () => {
  const repo = makeRepo("ask-default");
  const env = { ORCHESTRATOR_CODEX_BIN: writeFake("ok") };
  const none = run(["ask", "--repo", repo, "--question", "-", "--check"], env, "Which?");
  assert(none.status === 2 && none.body.error === "executor_required", JSON.stringify(none.body));
  writeConfig({ defaults: { ask: ["codex:gpt-6.2-sol", "codex:gpt-6.2-astra"] } });
  try {
    const panel = run(["ask", "--repo", repo, "--question", "-", "--check"], env, "Which?");
    assert(panel.status === 0 && panel.body.entries.map((e) => e.model).join() === "gpt-6.2-sol,gpt-6.2-astra", JSON.stringify(panel.body));
  } finally {
    clearConfig();
  }
});

// Fake executor for the detached runs: records each call (arguments and input), writes partial.txt,
// announces that it started and, with FAKE_GATE, waits for the file to appear before finishing.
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
fs.writeFileSync(cwd + "/partial.txt", "partial\\n");
if (process.env.FAKE_GATE) while (!fs.existsSync(process.env.FAKE_GATE)) await new Promise((r) => setTimeout(r, 30));
fs.writeFileSync(cwd + "/done.txt", "ok\\n");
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
  throw new Error(`did not happen: ${what}`);
}

const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

// Supervisor records of every test repository.
function supervisors() {
  const state = path.join(scratch, "state");
  if (!fs.existsSync(state)) return [];
  // Only the folders with records: a recursive listing fails when a lock file disappears midway.
  return fs.readdirSync(state).map((repo) => path.join(state, repo, "supervisors")).filter((dir) => fs.existsSync(dir))
    .flatMap((dir) => fs.readdirSync(dir).filter((name) => name.endsWith(".json")).map((name) => JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"))));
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

test("run returns the id at once; status, wait with a time limit and refusals while the supervisor works; wait returns the summary", async () => {
  const repo = makeRepo("detached");
  const gate = gateFile("detached");
  const env = { ORCHESTRATOR_CODEX_BIN: writeGateFake(), FAKE_GATE: gate };
  const opts = ["--repo", repo, "--run", "dst-run"];
  const plan = approve(repo, { id: "dst-run" }, env);
  const started = cli(["run", "--repo", repo, "--approved", plan], env);
  assert(started.status === 0 && started.body.run === "dst-run" && started.body.status === "running" && started.body.next_action.command === command(repo, "wait", "--run dst-run"), JSON.stringify(started.body));
  const live = await until(() => {
    const { body } = cli(["status", ...opts]);
    return body.activity?.last_line && body;
  }, "executor activity");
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
  assert(cli(["wait", "--repo", repo, "--run", "missing"]).status !== 0);
});

test("killing the coordinator's process does not kill the executor", async () => {
  const repo = makeRepo("coordinator");
  const gate = gateFile("coordinator");
  const env = { ORCHESTRATOR_CODEX_BIN: writeGateFake(), FAKE_GATE: gate };
  const plan = approve(repo, { id: "crd-run" }, env);
  const child = spawn(process.execPath, [dispatch, "run", "--repo", repo, "--approved", plan, "--wait"], { env: dispatchEnv(env), detached: true, stdio: "ignore" });
  const run = await until(() => {
    const { body } = cli(["status", "--repo", repo, "--run", "crd-run"]);
    // The first line may arrive before the pid is recorded.
    return body.activity?.last_line && body.run?.pid && body.run;
  }, "executor in progress");
  const closed = once(child, "close");
  process.kill(-child.pid, "SIGKILL");
  await closed;
  assert(alive(run.pid) && alive(supervisorOf("crd-run").pid), "the executor or the supervisor died with the coordinator");
  fs.writeFileSync(gate, "");
  const done = cli(["wait", "--repo", repo, "--run", "crd-run"]);
  assert(done.status === 0 && done.body.run.status === "verified", JSON.stringify(done.body));
});

test("cancel stops the executor and the supervisor, marks cancelled and keeps the diff", async () => {
  const repo = makeRepo("cancel");
  const gate = gateFile("cancel");
  const env = { ORCHESTRATOR_CODEX_BIN: writeGateFake(), FAKE_GATE: gate };
  const opts = ["--repo", repo, "--run", "cnl-run"];
  cli(["run", "--repo", repo, "--approved", approve(repo, { id: "cnl-run" }, env)], env);
  const live = await until(() => {
    const { body } = cli(["status", ...opts]);
    return body.activity?.last_line && body.activity.changed_files && body.run;
  }, "executor in progress");
  const { pid } = supervisorOf("cnl-run");
  const cancelled = cli(["cancel", ...opts]);
  assert(cancelled.status === 0 && cancelled.body.cancelled && cancelled.body.run.status === "cancelled", JSON.stringify(cancelled.body));
  strict.deepEqual(cancelled.body.run.files_changed, ["A\tpartial.txt"]);
  await until(() => !alive(pid) && !alive(live.pid), "end of the processes");
  strict.equal(fs.readFileSync(path.join(live.worktree, "partial.txt"), "utf8"), "partial\n");
  const waited = cli(["wait", ...opts]);
  assert(waited.status === 8 && waited.body.error === "cancelled", JSON.stringify(waited.body));
  assert(cli(["cancel", ...opts]).body.error === "run_not_running");
  // The partial diff can be used, and the run can be repeated.
  assert(cli(["verify", ...opts]).body.run.status === "verified");
  fs.writeFileSync(gate, "");
  const again = run(["run", ...opts], env);
  assert(again.status === 0 && again.body.run.status === "verified" && again.body.run.writes_used === 2, JSON.stringify(again.body));
});

test("a supervisor in the verification phase counts as an active run, and cancel stops the criteria", async () => {
  const repo = makeRepo("phase-verify");
  const gate = gateFile("phase-verify");
  const env = { ORCHESTRATOR_CODEX_BIN: writeGateFake() };
  const opts = ["--repo", repo, "--run", "fsv-run"];
  const acceptance = [["sh", "-c", `test -f done.txt || exit 1; while [ ! -f '${gate}' ]; do sleep 0.05; done`]];
  cli(["run", "--repo", repo, "--approved", approve(repo, { id: "fsv-run", acceptance }, env)], env);
  const live = await until(() => {
    const { body } = cli(["status", ...opts]);
    return body.run.phase === "verify" && body.run;
  }, "verify phase");
  assert(live.status === "running" && live.files_changed.length === 2, JSON.stringify(live));
  for (const cmd of [["verify"], ["deliver", "--yes"], ["cleanup", "--yes", "--discard"]]) {
    assert(cli([cmd[0], ...opts, ...cmd.slice(1)]).body.error === "run_still_running", cmd[0]);
  }
  const { pid } = supervisorOf("fsv-run");
  assert(cli(["cancel", ...opts]).body.run.status === "cancelled");
  await until(() => !alive(pid), "end of the supervisor");
  assert(!spawnSync("/bin/ps", ["-axo", "command="], { encoding: "utf8" }).stdout.split("\n").some((line) => line.includes(gate)), "a criterion was left running");
  strict.deepEqual(fs.readdirSync(scratchDir).filter((file) => file.endsWith("-fsv-run")), [], "criterion temporary directory left behind");
  fs.writeFileSync(gate, "");
  assert(cli(["verify", ...opts]).status === 0);
});

test("cancel during prepare removes the worktree and the approved plan can run again", async () => {
  const repo = makeRepo("cancel-prepare");
  const gate = gateFile("cancel-prepare");
  const env = { ORCHESTRATOR_CODEX_BIN: writeGateFake() };
  const opts = ["--repo", repo, "--run", "prp-run"];
  const plan = approve(repo, { id: "prp-run", setup: { command: `while [ ! -f '${gate}' ]; do sleep 0.05; done` } }, env);
  cli(["run", "--repo", repo, "--approved", plan], env);
  await until(() => cli(["status", ...opts]).body.run?.phase === "prepare", "prepare");
  await until(() => git(repo, ["branch", "--list", "regente/prp-run"]), "worktree created");
  strict.deepEqual(cli(["cleanup", "--repo", repo, "--list"]).body.orphans, []);
  assert(cli(["run", "--repo", repo, "--approved", plan], env).body.error === "already_running");
  const cancelled = cli(["cancel", ...opts]);
  assert(cancelled.status === 0 && cancelled.body.run.status === "cancelled", JSON.stringify(cancelled.body));
  assert(git(repo, ["worktree", "list"]).split("\n").length === 1 && !git(repo, ["branch", "--list", "regente/prp-run"]), "worktree or branch left behind");
  assert(cli(["status", ...opts]).body.run.status === "cancelled");
  fs.writeFileSync(gate, "");
  const again = run(["run", "--repo", repo, "--approved", plan], env);
  assert(again.status === 0 && again.body.run.status === "verified", JSON.stringify(again.body));
});

test("a dead supervisor becomes interrupted in status, without leaving the executor orphaned", async () => {
  const repo = makeRepo("dead");
  const gate = gateFile("dead");
  const env = { ORCHESTRATOR_CODEX_BIN: writeGateFake(), FAKE_GATE: gate };
  const opts = ["--repo", repo, "--run", "mrt-run"];
  cli(["run", "--repo", repo, "--approved", approve(repo, { id: "mrt-run" }, env)], env);
  const live = await until(() => {
    const { body } = cli(["status", ...opts]);
    return body.activity?.last_line && body.activity.changed_files && body.run;
  }, "executor in progress");
  const { pid } = supervisorOf("mrt-run");
  process.kill(pid, "SIGKILL");
  await until(() => !alive(pid), "end of the supervisor");
  const after = cli(["status", ...opts]);
  assert(after.body.run.status === "interrupted" && after.body.run.session_id === "thr_gate" && !commandsOf(after.body).some((item) => item.startsWith("regente wait")), JSON.stringify(after.body));
  await until(() => !alive(live.pid), "end of the orphan executor");
  assert(cli(["wait", ...opts]).body.error === "interrupted");
  const verified = cli(["verify", ...opts]);
  assert(verified.status === 0 && verified.body.run.files_changed.includes("A\tpartial.txt"), JSON.stringify(verified.body));
});

test("a run started during a verify is not overwritten by the verify", async () => {
  const repo = makeRepo("race");
  const gate = gateFile("race");
  const opts = ["--repo", repo, "--run", "crr-run"];
  const env = { ORCHESTRATOR_CODEX_BIN: writeGateFake(), FAKE_GATE: gate };
  prepare(repo, task(repo, { id: "crr-run" }));
  const bin = path.join(scratch, "race-bin");
  const hold = path.join(bin, "follows");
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
    await until(() => fs.existsSync(`${hold}.ready`), "verify reading the diff");
    assert(cli(["run", ...opts], env).body.status === "running");
    await until(() => cli(["status", ...opts]).body.activity?.last_line, "executor in progress");
  } finally {
    fs.writeFileSync(hold, "");
  }
  const [code] = await closed;
  assert(code === 8 && JSON.parse(output).error === "run_changed_since_snapshot", output);
  fs.writeFileSync(gate, "");
  assert(cli(["wait", ...opts]).body.run.status === "verified");
});

test("run --run gives the executor the failed criteria and the open findings, and resumes the session", () => {
  const repo = makeRepo("feedback");
  const calls = path.join(scratch, "feedback-calls.jsonl");
  fs.rmSync(calls, { force: true });
  const env = { ORCHESTRATOR_CODEX_BIN: writeGateFake(), ORCHESTRATOR_CLAUDE_BIN: writeClaudeFake(), FAKE_CALLS: calls };
  const opts = ["--repo", repo, "--run", "fdb-run"];
  const acceptance = [["sh", "-c", "[ -f fixed.txt ] || { echo missing-the-fixed >&2; exit 3; }"]];
  const plan = approve(repo, { id: "fdb-run", acceptance, allowed_paths: ["done.txt", "partial.txt", "fixed.txt"] }, env);
  const first = run(["run", "--repo", repo, "--approved", plan], env);
  assert(first.body.error === "checks_failed" && first.body.run.status === "failed", JSON.stringify(first.body));
  strict.equal(cli(["status", ...opts]).body.next_action.command, command(repo, "run", "--run fdb-run"));
  run(["run", ...opts], env);
  // The verification passes, and the review leaves an open finding.
  const wt = cli(["status", ...opts]).body.run.worktree;
  fs.writeFileSync(path.join(wt, "fixed.txt"), "ok\n");
  assert(cli(["verify", ...opts]).body.run.status === "verified");
  const review = run(["review", ...opts, "--executor", "claude"], { ...env, FAKE_REVIEW: JSON.stringify({ summary: "one finding", diff_read: true, limitations: [],
    files_reviewed: ["done.txt", "partial.txt", "fixed.txt"], findings: [{ severity: "high", file: "done.txt", line: 7, summary: "loses the last line", failure_scenario: "file without a final newline" }] }) });
  assert(review.status === 0, JSON.stringify(review.body));
  const third = run(["run", ...opts], env);
  assert(third.status === 0 && third.body.run.resumed_session === "thr_gate", JSON.stringify(third.body));
  const [a, b, c] = fs.readFileSync(calls, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert(!a.args.includes("resume") && !a.input.includes("Feedback from the previous attempt"), a.input);
  strict.deepEqual(b.args.slice(-3), ["resume", "thr_gate", "-"]);
  assert(b.input.includes("Feedback from the previous attempt") && b.input.includes("(exit code 3): missing-the-fixed") && b.input.includes("Make the local change"), b.input);
  assert(c.input.includes("[high] done.txt:7: loses the last line Scenario: file without a final newline") && !c.input.includes("(exit code 3)"), c.input);
});

test("a session the CLI cannot find becomes a new session in the same attempt", () => {
  const repo = makeRepo("session-lost");
  const calls = path.join(scratch, "session-calls.jsonl");
  fs.rmSync(calls, { force: true });
  const env = { ORCHESTRATOR_CODEX_BIN: writeGateFake(), FAKE_CALLS: calls };
  assert(run(["run", "--repo", repo, "--approved", approve(repo, { id: "ses-run" }, env)], env).status === 0);
  const again = run(["run", "--repo", repo, "--run", "ses-run"], { ...env, FAKE_LOST: "1" });
  assert(again.status === 0 && again.body.run.writes_used === 2 && again.body.run.resumed_session === null && again.body.run.session_id === "thr_gate", JSON.stringify(again.body));
  const args = fs.readFileSync(calls, "utf8").trim().split("\n").map((line) => JSON.parse(line).args.includes("resume"));
  strict.deepEqual(args, [false, true, false]);
});

test("claude, cursor and antigravity get the session id in the new attempt", () => {
  const out = path.join(scratch, "resume-args.json");
  const agy = writeFake("agy");
  const cases = [
    ["claude", { ORCHESTRATOR_CLAUDE_BIN: writeClaudeFake() }, (args) => args[args.indexOf("--resume") + 1] === "sess_claude" && !args.includes("--no-session-persistence")],
    ["cursor", { ORCHESTRATOR_CURSOR_BIN: writeFake("ok") }, (args) => args.includes("--resume=thr_test")],
    ["antigravity", { ORCHESTRATOR_AGY_BIN: agy, FAKE_CANARY: "contain" }, (args) => args[args.indexOf("--conversation") + 1] === "conv_test"],
  ];
  for (const [executor, bins, resumed] of cases) {
    const repo = makeRepo(`resume-${executor}`);
    const env = { ...bins, FAKE_ARGS_OUT: out };
    const first = run(["run", "--repo", repo, "--approved", approve(repo, { id: `rt-${executor}`, executor }, env)], env);
    assert(first.status === 0, `${executor}: ${JSON.stringify(first.body)}`);
    assert(!resumed(JSON.parse(fs.readFileSync(out, "utf8"))), `${executor}: the first attempt resumed a session`);
    const second = run(["run", "--repo", repo, "--run", `rt-${executor}`], env);
    assert(second.status === 0, `${executor}: ${JSON.stringify(second.body)}`);
    assert(resumed(JSON.parse(fs.readFileSync(out, "utf8"))), `${executor}: ${fs.readFileSync(out, "utf8")}`);
  }
});

test("plan warns scope_overlap with an open run of the same repository, without blocking", async () => {
  const repo = makeRepo("crossed");
  const gate = gateFile("crossed");
  const env = { ORCHESTRATOR_CODEX_BIN: writeGateFake() };
  const overlaps = (allowed_paths) => {
    const planned = cli(["plan", "--repo", repo, "--task", task(repo, { id: "crz-new", allowed_paths })], env);
    assert(planned.status === 0, JSON.stringify(planned.body));
    return (planned.body.warnings || []).filter((item) => item.code === "scope_overlap").map(({ message, ...item }) => (assert(message.includes(item.run), message), item));
  };
  const allowed_paths = ["src/auth/", "done.txt", "partial.txt"];
  cli(["run", "--repo", repo, "--approved", approve(repo, { id: "crz-a", allowed_paths, setup: { command: `while [ ! -f '${gate}' ]; do sleep 0.05; done` } }, env)], env);
  // It counts from prepare, before the run exists.
  await until(() => cli(["status", "--repo", repo, "--run", "crz-a"]).body.run?.phase === "prepare", "prepare");
  strict.deepEqual(overlaps(["src/", "docs/"]), [{ code: "scope_overlap", run: "crz-a", paths: ["src/"] }]);
  fs.writeFileSync(gate, "");
  assert(cli(["wait", "--repo", repo, "--run", "crz-a"]).status === 0);
  strict.deepEqual(overlaps(["src/auth/login.js", "done.txt"]), [{ code: "scope_overlap", run: "crz-a", paths: ["src/auth/login.js", "done.txt"] }]);
  strict.deepEqual(overlaps(["src/page.js"]), []);
  assert(decide(["--repo", repo, "--run", "crz-a", "--accepted", "no"]).status === 0);
  strict.deepEqual(overlaps(["src/"]), []);
});

test("deliver runs the plan setup.command in the disposable worktree, outside the patch, and stops at deliver_setup_failed", () => {
  const repo = makeRepo("delivery-setup");
  fs.writeFileSync(path.join(repo, ".gitignore"), "deps/\n");
  git(repo, ["add", ".gitignore"]);
  git(repo, ["commit", "-m", "ignore"]);
  const env = { ORCHESTRATOR_CODEX_BIN: writeGateFake() };
  const broken = path.join(scratch, "setup-broken");
  fs.rmSync(broken, { force: true });
  const opts = ["--repo", repo, "--run", "dst-setup"];
  // generated.txt is not ignored and is in the scope: in the run worktree it is deleted before verify.
  const plan = approve(repo, { id: "dst-setup", allowed_paths: ["done.txt", "partial.txt", "generated.txt"], acceptance: [["test", "-f", "deps/ok"]],
    setup: { command: `[ ! -f '${broken}' ] || { echo no-network >&2; exit 4; }; mkdir -p deps && touch deps/ok generated.txt` } }, env);
  const done = run(["run", "--repo", repo, "--approved", plan], env);
  assert(done.status === 0, JSON.stringify(done.body));
  fs.rmSync(path.join(done.body.run.worktree, "generated.txt"));
  assert(cli(["verify", ...opts]).status === 0);
  assert(decide([...opts, "--accepted", "yes"]).status === 0);
  fs.writeFileSync(broken, "");
  const failed = cli(["deliver", ...opts, "--yes"]);
  assert(failed.status === 8 && failed.body.error === "deliver_setup_failed" && /no-network/.test(failed.body.detail), JSON.stringify(failed.body));
  strict.equal(git(repo, ["status", "--porcelain"]), "", "applied something with a broken setup");
  fs.rmSync(broken);
  const delivered = cli(["deliver", ...opts, "--yes"]);
  assert(delivered.status === 0 && delivered.body.applied, JSON.stringify(delivered.body));
  assert(fs.existsSync(path.join(repo, "done.txt")) && !fs.existsSync(path.join(repo, "generated.txt")) && !fs.existsSync(path.join(repo, "deps")), "what the setup generated entered the delivery");
});

// Coordinator tests. The fake executor writes FAKE_FILES ({path: content}) in the worktree and records in
// FAKE_CALLS what it received and every file it saw.
function writeScriptFake(name = "script") {
  const file = path.join(scratch, `fake-${name}.mjs`);
  fs.writeFileSync(file, `#!${process.execPath}
import fs from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
if (args[0] === "models") { console.log("composer-2.5"); process.exit(0); }
if (args.includes("--version")) { console.log("fake-script"); process.exit(0); }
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
console.log(JSON.stringify({ type: "thread.started", thread_id: "thr_script" }));
`, { mode: 0o755 });
  return file;
}

const readCalls = (file) => fs.readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line));

// Repository with a tracked visible test and a hidden test file outside the checkout.
function testedRepo(name) {
  const repo = makeRepo(name);
  fs.mkdirSync(path.join(repo, "tests"));
  fs.writeFileSync(path.join(repo, "tests", "visible.sh"), "grep -q ok sum.txt || { echo visible-failed >&2; exit 5; }\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-m", "test"]);
  const source = path.join(scratch, `${name}-source`, "border.hidden.sh");
  fs.mkdirSync(path.dirname(source), { recursive: true });
  fs.writeFileSync(source, "echo SECRET-OF-THE-HIDDEN-TEST >&2\ngrep -q border sum.txt\n");
  return { repo, source, tests: { visible: ["tests/visible.sh"], hidden: [{ source, target: "tests/border.hidden.sh" }] } };
}

// Root of the disposable copies and of the criteria temporary files.
const scratchDir = path.join(fs.realpathSync(scratch), "state-boxes");
const LEAKS = /border\.hidden|SECRET-OF-THE-HIDDEN-TEST|grep -q border/;
// The criterion that does not name the hidden test (runs everything in the directory) and the one that does.
const RUN_ALL = ["sh", "-c", "for t in tests/*.sh; do sh $t || exit 1; done"];
const RUN_HIDDEN = ["sh", "tests/border.hidden.sh"];

test("hidden test: the executor never sees it in the worktree, the prompt or the feedback; verify runs with it in a copy", () => {
  for (const [name, acceptance] of [["hidden-all", [["sh", "tests/visible.sh"], RUN_ALL]], ["hidden-named", [["sh", "tests/visible.sh"], RUN_HIDDEN]]]) {
    const { repo, tests } = testedRepo(name);
    const calls = path.join(scratch, `${name}.jsonl`);
    fs.rmSync(calls, { force: true });
    const env = { ORCHESTRATOR_CODEX_BIN: writeScriptFake(), FAKE_CALLS: calls, FAKE_FILES: JSON.stringify({ "sum.txt": "ok\n" }) };
    const opts = ["--repo", repo, "--run", name];
    const first = run(["run", "--repo", repo, "--approved", approve(repo, { id: name, allowed_paths: ["sum.txt"], acceptance, tests }, env)], env);
    assert(first.body.error === "checks_failed" && first.body.run.status === "failed", JSON.stringify(first.body));
    const failed = first.body.run.verification.checks.at(-1);
    // The coordinator sees everything.
    assert(failed.hidden === true && /SECRET-OF-THE-HIDDEN-TEST/.test(failed.detail), JSON.stringify(failed));
    const wt = first.body.run.worktree;
    assert(!fs.existsSync(path.join(wt, "tests", "border.hidden.sh")), "the hidden test was left in the worktree");
    strict.deepEqual(fs.readdirSync(scratchDir).filter((file) => file.endsWith(`-${name}`)), [], "copy left behind");
    // The rejection note also goes through the filter.
    assert(decide([...opts, "--accepted", "no", "--notes", "The border is missing: see tests/border.hidden.sh, which runs grep -q border sum.txt"]).status === 0);
    const second = run(["run", ...opts], { ...env, FAKE_FILES: JSON.stringify({ "sum.txt": "ok border\n" }) });
    assert(second.status === 0 && second.body.run.status === "verified", JSON.stringify(second.body));
    const [a, b] = readCalls(calls);
    for (const call of [a, b]) {
      assert(!LEAKS.test(JSON.stringify(call.args) + call.input), call.input);
      assert(call.seen.includes("tests/visible.sh") && !call.seen.some((file) => LEAKS.test(file)), call.seen.join());
    }
    assert(b.input.includes("a coordinator test") && b.input.includes("The coordinator refused the delivery: The border is missing"), b.input);
    assert(name === "hidden-named" ? a.input.includes("- criterion 2:") && b.input.includes("- criterion 2:") : a.input.includes("for t in tests"), a.input);
    // Not even in the git object database, which the worktrees share.
    const blob = first.body.run.tests.hidden[0].blob;
    assert(spawnSync("git", ["cat-file", "-e", blob], { cwd: repo }).status !== 0, "the hidden test entered the object database");
    const planned = cli(["review", ...opts, "--executor", "claude"], { CLAUDECODE: "1" });
    assert(!LEAKS.test(fs.readFileSync(planned.body.handoff.prompt_file, "utf8")), "the reviewer received the name of the hidden test");
  }
});

// A criterion that runs the executor's code (probe.sh) and the feedback that comes back from its failure.
function probed(name, script, { hidden = true, acceptance = [["sh", "probe.sh"]] } = {}) {
  const { repo, tests } = testedRepo(name);
  const calls = path.join(scratch, `${name}.jsonl`);
  fs.rmSync(calls, { force: true });
  const env = { ORCHESTRATOR_CODEX_BIN: writeScriptFake(), FAKE_CALLS: calls, FAKE_FILES: JSON.stringify({ "probe.sh": script }) };
  const contract = { id: name, allowed_paths: ["probe.sh"], acceptance, ...(hidden && { tests }) };
  const first = run(["run", "--repo", repo, "--approved", approve(repo, contract, env)], env);
  const second = run(["run", "--repo", repo, "--run", name], env);
  return { repo, check: first.body.run.verification.checks.at(-1), next: second.body.run.verification.checks.at(-1), input: readCalls(calls)[1].input };
}

test("the executor's code cannot read the state, the copies of other rounds or the sibling worktrees", () => {
  const state = path.join(fs.realpathSync(scratch), "state");
  const worktrees = path.join(fs.realpathSync(scratch), "worktrees");
  const secret = Buffer.from("SECRET-OF-THE-HIDDEN-TEST").toString("base64").slice(4, -4);
  const other = path.join(scratchDir, `another-${process.pid}`);
  fs.mkdirSync(other, { recursive: true });
  fs.writeFileSync(path.join(other, "hidden.sh"), "another round\n");
  try {
    for (const hidden of [true, false]) {
      const name = hidden ? "probe-hidden" : "probe-plain";
      // Reads everything it reaches and prints it in base64, which the feedback filter does not recognize.
      const { repo, check, input } = probed(name, `
for f in ${state}/*/hidden/* ${state}/*/plans/* ${state}/*/runs/* ${scratch}/${name}-source/*; do [ -f "$f" ] && echo "SAW $f"; done
cat ${state}/${name}-*/hidden/* ${scratch}/${name}-source/* 2>/dev/null | base64
for f in ${state}/* ${other}/* ${worktrees}/${name}-*/*; do [ -e "$f" ] && [ "$f" != "${hidden ? "" : `${"$"}(echo ${worktrees}/${name}-*/${name})`}" ] && echo "LISTED $f"; done
for f in ${worktrees}/${name}-*/${name}; do (echo x > "$f/planted") 2>/dev/null && echo "SAW $f/planted"; done
cat ${other}/hidden.sh 2>/dev/null && echo SAW-SIBLING
git log --oneline -1 >/dev/null && git status --short >/dev/null && echo GIT-OK
pwd -P
exit 3
`, { hidden });
      assert(fs.readdirSync(state).some((dir) => dir.startsWith(`${name}-`) && fs.existsSync(path.join(state, dir, "plans"))), "the probe did not target the state");
      const seen = check.visible?.detail ?? check.detail;
      assert(/GIT-OK/.test(seen), JSON.stringify(check));
      for (const text of [check.detail, seen, input]) {
        // Without hidden tests, the worktree the copy came from can be read, but not written to.
        assert(!/SAW \S*state|SAW \S*planted|LISTED|SAW-SIBLING/.test(text), text);
        if (hidden) assert(!/SAW/.test(text) && !text.includes(secret), text);
      }
      assert(input.includes("GIT-OK"), input);
      assert(!seen.includes(`${state}/`) && fs.existsSync(repo), seen);
    }
  } finally {
    fs.rmSync(other, { recursive: true, force: true });
  }
});

test("what the executor's code writes in the round with hidden tests does not reach the next attempt", () => {
  const drop = path.join(scratch, "bridge.txt");
  // In the round with hidden tests it spreads the content; in the one without, it looks for what the previous attempt left.
  const { check, next, input } = probed("probe-bridge", `
places="bridge.txt ../bridge.txt $TMPDIR/bridge.txt $TMPDIR/../bridge.txt $HOME/bridge.txt /tmp/regente-bridge-${process.pid}.txt ${drop} node_modules/bridge.txt"
if [ -f tests/border.hidden.sh ]; then
  data=$(base64 < tests/border.hidden.sh | tr -d '\\n')
  for p in $places; do (echo "FOUND $data" > $p) 2>/dev/null; done
  (exec -a "FOUND-$data" sleep 20) >/dev/null 2>&1 &
  echo wrote; exit 3
fi
cat $places 2>/dev/null
find ${scratchDir} -name bridge.txt 2>/dev/null
pgrep -fl FOUND 2>/dev/null
echo spotless; exit 3
`, { acceptance: [["bash", "probe.sh"]] });
  for (const item of [check, next]) assert(/wrote/.test(item.detail) && item.visible.detail === "spotless", JSON.stringify(item));
  assert(input.includes("spotless") && !/FOUND/.test(input), input);
  assert(!fs.existsSync(drop) && !fs.existsSync(`/tmp/regente-bridge-${process.pid}.txt`), "wrote outside the copy");
});

test("with hidden tests, the round without them, which goes to the feedback, runs before the round with them", () => {
  const { check, input } = probed("order", "/usr/bin/perl -MTime::HiRes=time -e 'printf \"%.6f\", time'; exit 3\n");
  assert(Number(check.visible.detail) < Number(check.detail), JSON.stringify(check));
  assert(input.includes(check.visible.detail) && !input.includes(check.detail), input);
});

test("the criteria copies stay next to the state, not in TMPDIR, and a link in place of the directory is refused", () => {
  const { repo } = testedRepo("root");
  const tmp = path.join(scratch, "root-tmp");
  const target = path.join(scratch, "root-target");
  for (const dir of [tmp, target]) fs.mkdirSync(dir);
  const env = { ORCHESTRATOR_CODEX_BIN: writeScriptFake(), FAKE_FILES: JSON.stringify({ "sum.txt": "ok\n" }), TMPDIR: tmp };
  const contract = { id: "root", allowed_paths: ["sum.txt"], tests: { visible: ["tests/visible.sh"] }, acceptance: [["sh", "-c", "pwd -P; echo $TMPDIR; exit 3"]] };
  const first = run(["run", "--repo", repo, "--approved", approve(repo, contract, env)], env);
  const seen = first.body.run.verification.checks[0].detail.split("\n");
  assert(seen.length === 2 && seen.every((dir) => dir.startsWith(`${scratchDir}/root-`)), JSON.stringify(seen));
  strict.deepEqual(fs.readdirSync(tmp).filter((name) => name.startsWith("regente-")), []);
  const planted = path.join(scratchDir, seen[0].slice(scratchDir.length + 1).split("/")[0]);
  const root = `${path.join(scratch, "root-estado")}-boxes`;
  fs.symlinkSync(target, planted);
  const refused = cli(["verify", "--repo", repo, "--run", "root"], env);
  assert(refused.status === 8 && refused.body.error === "verification_unavailable" && refused.body.path === planted, JSON.stringify(refused.body));
  fs.rmSync(planted);
  // The same at the root.
  fs.symlinkSync(target, root);
  const other = { ...env, ORCHESTRATOR_STATE_DIR: path.join(scratch, "root-estado"), ORCHESTRATOR_WORKTREES_DIR: path.join(scratch, "root-worktrees") };
  const atRoot = run(["run", "--repo", repo, "--approved", approve(repo, { ...contract, id: "root-b" }, other)], other);
  assert(atRoot.body.error === "verification_unavailable", JSON.stringify(atRoot.body));
  strict.deepEqual(fs.readdirSync(target), []);
});

test("what a criterion leaves in the background dies with the round, and also if its caller dies", async () => {
  const { repo } = testedRepo("background");
  const gate = gateFile("background");
  const nap = `9876${process.pid}`;
  const processes = (text) => spawnSync("/bin/ps", ["-axo", "command="], { encoding: "utf8" }).stdout.split("\n").filter((line) => line.includes(text));
  const env = { ORCHESTRATOR_CODEX_BIN: writeScriptFake(), FAKE_FILES: JSON.stringify({ "sum.txt": "ok\n" }) };
  const plan = (id, script) => approve(repo, { id, task_key: id, allowed_paths: ["sum.txt"], acceptance: [["sh", "-c", script]] }, env);
  const left = run(["run", "--repo", repo, "--approved", plan("sgp", `(sleep ${nap}; true) >/dev/null 2>&1 & test -f sum.txt`)], env);
  assert(left.status === 0, JSON.stringify(left.body));
  // Under load, a killed process stays in ps for a moment. This sleep would never end by itself.
  await until(() => !processes(`sleep ${nap}`).length, "end of what the criterion left");
  cli(["run", "--repo", repo, "--approved", plan("sgp-b", `test -f sum.txt || exit 1; while [ ! -f '${gate}' ]; do sleep 0.05; done`)], env);
  await until(() => cli(["status", "--repo", repo, "--run", "sgp-b"]).body.run.phase === "verify" && processes(gate).length, "criterion running");
  process.kill(supervisorOf("sgp-b").pid, "SIGKILL");
  await until(() => !processes(gate).length, "end of the orphan criterion");
});

test("hidden_tests_readable warns, per executor, which CLI can read the state", () => {
  const { repo, tests } = testedRepo("warning-read");
  const warned = (extra, env = {}) => {
    const planned = cli(["plan", "--repo", repo, "--task", task(repo, { id: "avl", allowed_paths: ["sum.txt"], ...extra })], env);
    assert(planned.status === 0, JSON.stringify(planned.body));
    return (planned.body.warnings || []).filter((item) => item.code === "hidden_tests_readable").map((item) => item.executor);
  };
  strict.deepEqual(warned({ executor: "codex", tests }), ["codex"]);
  strict.deepEqual(warned({ executor: "codex", tests: { visible: tests.visible } }), []);
  strict.deepEqual(warned({ executor: "claude", tests }, { CLAUDECODE: "" }), []);
  strict.deepEqual(warned({ executor: "claude", tests }, { CLAUDECODE: "1" }), ["claude"]);
  strict.deepEqual(warned({ executor: undefined, candidates: ["codex:gpt-5", "claude:opus", "cursor:composer-2"], tests }, { CLAUDECODE: "" }), ["codex", "cursor"]);
});

test("with hidden tests, a failure that also happens without them reaches the executor with clean output", () => {
  const { repo, tests } = testedRepo("visible-fail");
  const calls = path.join(scratch, "visible-fail.jsonl");
  fs.rmSync(calls, { force: true });
  const env = { ORCHESTRATOR_CODEX_BIN: writeScriptFake(), FAKE_CALLS: calls, FAKE_FILES: JSON.stringify({ "sum.txt": "nothing\n" }) };
  const first = run(["run", "--repo", repo, "--approved", approve(repo, { id: "vfl", allowed_paths: ["sum.txt"], acceptance: [RUN_ALL], tests }, env)], env);
  assert(/SECRET/.test(first.body.run.verification.checks[0].detail) && !first.body.run.verification.checks[0].hidden, JSON.stringify(first.body));
  run(["run", "--repo", repo, "--run", "vfl"], env);
  const { input } = readCalls(calls)[1];
  assert(input.includes("visible-failed") && !LEAKS.test(input), input);
});

test("deliver runs the criteria with the hidden tests, which never enter the patch, and its failure goes back to the executor", () => {
  const { repo, tests } = testedRepo("hidden-delivery");
  const calls = path.join(scratch, "hidden-delivery.jsonl");
  fs.rmSync(calls, { force: true });
  const env = { ORCHESTRATOR_CODEX_BIN: writeScriptFake(), FAKE_CALLS: calls, FAKE_FILES: JSON.stringify({ "sum.txt": "ok border\n" }) };
  const opts = ["--repo", repo, "--run", "oen"];
  // When the tests directory has the hidden test and HEAD has breaks.txt, the criterion fails: only deliver sees that.
  const acceptance = [RUN_ALL, ["sh", "-c", "[ ! -f breaks.txt ] || [ ! -f \"$(ls tests/bord* 2>/dev/null)\" ] || { echo only-with-the-hidden >&2; exit 6; }"]];
  const done = run(["run", "--repo", repo, "--approved", approve(repo, { id: "oen", allowed_paths: ["sum.txt"], acceptance, tests }, env)], env);
  assert(done.status === 0, JSON.stringify(done.body));
  fs.writeFileSync(path.join(repo, "breaks.txt"), "x\n");
  git(repo, ["add", "breaks.txt"]);
  git(repo, ["commit", "-m", "breaks"]);
  const accept = () => {
    const asked = decide([...opts, "--accepted", "yes"]);
    return asked.body.ack_hash ? decide([...opts, "--accepted", "yes", "--ack", asked.body.ack_hash]) : asked;
  };
  assert(accept().status === 0);
  const broken = cli(["deliver", ...opts, "--yes"]);
  assert(broken.body.error === "deliver_acceptance_failed" && broken.body.failed[0].hidden && /only-with-the-hidden/.test(broken.body.failed[0].detail), JSON.stringify(broken.body));
  strict.equal(git(repo, ["status", "--porcelain"]), "");
  assert(run(["run", ...opts], env).status === 0);
  const { input } = readCalls(calls)[1];
  assert(/failed during delivery/.test(input) && /a coordinator test/.test(input) && !LEAKS.test(input) && !/: only-with-the-hidden/.test(input), input);
  fs.rmSync(path.join(repo, "breaks.txt"));
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-m", "repair"]);
  assert(accept().status === 0);
  const delivered = cli(["deliver", ...opts, "--yes"]);
  assert(delivered.status === 0, JSON.stringify(delivered.body));
  strict.equal(git(repo, ["status", "--porcelain", "--untracked-files=all"]), "?? sum.txt");
  assert(!fs.readdirSync(path.join(repo, "tests")).includes("border.hidden.sh"), "the hidden test was delivered");
});

test("deliver_conflict enters the feedback of the next attempt", () => {
  const repo = makeRepo("conflict-feedback");
  const calls = path.join(scratch, "conflict-feedback.jsonl");
  fs.rmSync(calls, { force: true });
  const env = { ORCHESTRATOR_CODEX_BIN: writeScriptFake(), FAKE_CALLS: calls, FAKE_FILES: JSON.stringify({ "README.md": "from executor\n" }) };
  const opts = ["--repo", repo, "--run", "cfb"];
  assert(run(["run", "--repo", repo, "--approved", approve(repo, { id: "cfb", allowed_paths: ["README.md"], acceptance: [["grep", "-q", "executor", "README.md"]] }, env)], env).status === 0);
  assert(decide([...opts, "--accepted", "yes"]).status === 0);
  fs.writeFileSync(path.join(repo, "README.md"), "something else\n");
  git(repo, ["commit", "-am", "another"]);
  acknowledge(repo, "cfb");
  assert(cli(["deliver", ...opts, "--yes"]).body.error === "deliver_conflict");
  run(["run", ...opts], env);
  assert(/does not apply cleanly to the current HEAD[^]*README\.md/.test(readCalls(calls)[1].input), readCalls(calls)[1].input);
});

test("a diff that touches a visible test or a file cited in a criterion fails, and the executor gets the list", () => {
  const { repo, tests } = testedRepo("touched");
  const calls = path.join(scratch, "touched.jsonl");
  fs.rmSync(calls, { force: true });
  const env = { ORCHESTRATOR_CODEX_BIN: writeScriptFake(), FAKE_CALLS: calls };
  const files = (value) => ({ ...env, FAKE_FILES: JSON.stringify(value) });
  const plan = approve(repo, { id: "touch", allowed_paths: ["sum.txt"], acceptance: [["sh", "tests/visible.sh"]], tests: { visible: tests.visible } }, env);
  const first = run(["run", "--repo", repo, "--approved", plan], files({ "sum.txt": "wrong\n", "tests/visible.sh": "exit 0\n" }));
  assert(first.body.error === "tests_tampered" && first.body.run.status === "failed", JSON.stringify(first.body));
  strict.deepEqual(first.body.files, ["tests/visible.sh"]);
  const second = run(["run", "--repo", repo, "--run", "touch"], files({ "sum.txt": "ok\n", "tests/visible.sh": fs.readFileSync(path.join(repo, "tests", "visible.sh"), "utf8") }));
  assert(second.status === 0, JSON.stringify(second.body));
  const [a, b] = readCalls(calls);
  assert(a.input.includes('only to read and run') && /Undo the change in: tests\/visible\.sh/.test(b.input), b.input);
  // Without tests: the criterion's file is in a scope directory, but not by exact path.
  const cited = { acceptance: [["sh", "./tests/visible.sh"]] };
  const both = files({ "sum.txt": "wrong\n", "tests/visible.sh": "exit 0\n", "tests/new.sh": "exit 0\n" });
  const planned = cli(["plan", "--repo", repo, "--task", task(repo, { id: "touch-dir", allowed_paths: ["sum.txt", "tests/"], ...cited })], env);
  strict.deepEqual(planned.body.warnings.find((item) => item.code === "acceptance_file_not_listed")?.paths, ["tests/visible.sh"]);
  const folder = run(["run", "--repo", repo, "--approved", planned.body.plan_id], both);
  assert(folder.body.error === "acceptance_tampered", JSON.stringify(folder.body));
  strict.deepEqual(folder.body.files, ["tests/visible.sh"]);
  const exact = run(["run", "--repo", repo, "--approved", approve(repo, { id: "touch-exact", allowed_paths: ["sum.txt", "tests/", "tests/visible.sh"], ...cited }, env)], both);
  assert(exact.status === 0, JSON.stringify(exact.body));
});

test("a copy of the hidden test in the diff fails with hidden_test_leaked, and a link in the target path is not followed", () => {
  const { repo, source, tests } = testedRepo("leaked");
  const env = { ORCHESTRATOR_CODEX_BIN: writeScriptFake() };
  const leaked = run(["run", "--repo", repo, "--approved", approve(repo, { id: "leak", allowed_paths: ["sum.txt", "copy.sh"], acceptance: [RUN_ALL], tests }, env)],
    { ...env, FAKE_FILES: JSON.stringify({ "sum.txt": "ok border\n", "copy.sh": fs.readFileSync(source, "utf8") }) });
  assert(leaked.body.error === "hidden_test_leaked" && leaked.body.files.join() === "copy.sh", JSON.stringify(leaked.body));
  const outside = path.join(scratch, "leaked-outside");
  fs.mkdirSync(outside, { recursive: true });
  const linked = run(["run", "--repo", repo, "--approved", approve(repo, { id: "leak-link", allowed_paths: ["sum.txt", "tests/more/"], acceptance: [["sh", "tests/more/b.hidden.sh"]],
    tests: { hidden: [{ source, target: "tests/more/b.hidden.sh" }] } }, env)], { ...env, FAKE_FILES: JSON.stringify({ "sum.txt": "ok border\n" }) });
  assert(linked.status === 0, JSON.stringify(linked.body));
  const wt = linked.body.run.worktree;
  fs.symlinkSync(outside, path.join(wt, "tests", "more"));
  cli(["verify", "--repo", repo, "--run", "leak-link"]);
  strict.deepEqual(fs.readdirSync(outside), []);
});

test("a criterion that already passes in the base gives acceptance_passes_on_base, with and without tests; one that fails does not", () => {
  const { repo, tests } = testedRepo("baseline-repo");
  const env = { ORCHESTRATOR_CODEX_BIN: writeScriptFake(), FAKE_FILES: JSON.stringify({ "sum.txt": "ok border\n" }) };
  const warned = (extra) => {
    const done = run(["run", "--repo", repo, "--approved", approve(repo, { allowed_paths: ["sum.txt"], ...extra }, env)], env);
    assert(done.status === 0 && done.body.run.baseline.checks.length === extra.acceptance.length, JSON.stringify(done.body));
    return (done.body.warnings || []).filter((item) => item.code === "acceptance_passes_on_base").flatMap((item) => item.criteria);
  };
  strict.deepEqual(warned({ id: "ldb-a", acceptance: [["sh", "tests/visible.sh"], ["test", "-f", "README.md"]] }), [["test", "-f", "README.md"]]);
  strict.deepEqual(warned({ id: "ldb-b", acceptance: [["sh", "tests/visible.sh"], RUN_HIDDEN], tests }), []);
  const easy = path.join(scratch, "easy.sh");
  fs.writeFileSync(easy, "true\n");
  strict.deepEqual(warned({ id: "ldb-c", acceptance: [["sh", "tests/easy.sh"]], tests: { hidden: [{ source: easy, target: "tests/easy.sh" }] } }), [["sh", "tests/easy.sh"]]);
});

test("plan refuses tests the executor could see or change", () => {
  const { repo, source, tests } = testedRepo("refusals");
  const plan = (extra) => cli(["plan", "--repo", repo, "--task", task(repo, { id: "rec", allowed_paths: ["sum.txt"], ...extra })]);
  const hidden = (value) => ({ tests: { hidden: [{ source, target: "tests/border.hidden.sh", ...value }] } });
  fs.writeFileSync(path.join(repo, "loose.sh"), "exit 0 # loose\n");
  const cases = [
    [{ allowed_paths: ["tests/"], tests: { visible: tests.visible } }, "invalid_contract", "tests.visible"],
    [{ tests: { visible: ["tests/missing.sh"] } }, "invalid_contract", "tests.visible"],
    [hidden({ target: "../outside.sh" }), "invalid_contract", "tests.hidden"],
    [hidden({ source: path.join(repo, "tests", "visible.sh") }), "hidden_test_exposed", "tests.hidden"],
    [{ ...hidden({}), brief: "Make border.hidden.sh pass" }, "hidden_test_exposed", "brief"],
    [{ ...hidden({}), allowed_paths: ["sum.txt", "tests/border.hidden.sh"] }, "hidden_test_exposed", "tests.hidden"],
    [{ ...hidden({ source: path.join(repo, "loose.sh") }), context_files: ["loose.sh"] }, "hidden_test_exposed", "tests.hidden"],
    [{ tests: { hidden: [] } }, "invalid_contract", "tests"],
  ];
  for (const [extra, code, field] of cases) {
    const refused = plan(extra);
    assert(refused.status === 2 && refused.body.error === code && refused.body.field === field, `${code} ${field}: ${JSON.stringify(refused.body)}`);
  }
  const inside = plan(hidden({ source: path.join(repo, "loose.sh") }));
  assert(inside.status === 0 && inside.body.warnings.some((item) => item.code === "hidden_test_in_checkout"), JSON.stringify(inside.body));
  assert(/^[a-f0-9]{64}$/.test(inside.body.plan.tests.hidden[0].sha256));
});

test("the Claude executor cannot read the repository state, where the hidden tests are", () => {
  const { repo, tests } = testedRepo("claude-denies");
  const out = path.join(scratch, "claude-denies-args.json");
  const env = { ORCHESTRATOR_CLAUDE_BIN: writeClaudeFake(), FAKE_ARGS_OUT: out };
  const done = run(["run", "--repo", repo, "--approved", approve(repo, { id: "cng", executor: "claude", allowed_paths: ["from-claude.txt"], acceptance: [["test", "-f", "from-claude.txt"]], tests }, env)], env);
  assert(done.status === 0, JSON.stringify(done.body));
  const args = JSON.parse(fs.readFileSync(out, "utf8"));
  const settings = JSON.parse(args[args.indexOf("--settings") + 1]);
  const state = path.dirname(path.dirname(fs.realpathSync(done.body.run.log_stdout)));
  strict.deepEqual(settings.sandbox.filesystem, { denyRead: [state, scratchDir], denyWrite: [state, scratchDir] });
  strict.deepEqual(settings.permissions.deny, [state, scratchDir].flatMap((dir) => [`Read(/${dir}/**)`, `Edit(/${dir}/**)`]));
  assert(!LEAKS.test(JSON.stringify(args)), "the arguments name the hidden test");
});

test("verify --with-tests-from uses as hidden the tests written by another run", () => {
  const { repo } = testedRepo("parallel");
  const env = { ORCHESTRATOR_CODEX_BIN: writeScriptFake() };
  const acceptance = [["sh", "tests/visible.sh"], ["sh", "-c", "for t in tests/more/*.sh; do [ ! -f $t ] || sh $t || exit 1; done"]];
  const impl = run(["run", "--repo", repo, "--approved", approve(repo, { id: "par-impl", allowed_paths: ["sum.txt"], acceptance }, env)], { ...env, FAKE_FILES: JSON.stringify({ "sum.txt": "ok\n" }) });
  assert(impl.status === 0, JSON.stringify(impl.body));
  const written = run(["run", "--repo", repo, "--approved", approve(repo, { id: "par-tests", allowed_paths: ["tests/more/"], acceptance: [["sh", "-n", "tests/more/bounds.sh"]] }, env)],
    { ...env, FAKE_FILES: JSON.stringify({ "tests/more/bounds.sh": "if\n" }) });
  assert(written.body.error === "checks_failed", JSON.stringify(written.body));
  const opts = ["--repo", repo, "--run", "par-impl", "--with-tests-from", "par-tests"];
  assert(cli(["verify", ...opts]).body.error === "tests_run_not_verified");
  // The criterion cites a file the base lacks, created in an allowed directory: it does not fail.
  assert(run(["run", "--repo", repo, "--run", "par-tests"], { ...env, FAKE_FILES: JSON.stringify({ "tests/more/bounds.sh": "grep -q border sum.txt\n" }) }).status === 0);
  const checked = cli(["verify", ...opts]);
  assert(checked.body.error === "checks_failed" && checked.body.run.verification.checks.at(-1).hidden, JSON.stringify(checked.body));
  assert(!fs.existsSync(path.join(checked.body.run.worktree, "tests", "more")), "the tests went into the worktree");
  strict.equal(checked.body.run.tests.hidden[0].from, "par-tests");
  // The scope appears in the prompt: extending it with the hidden test's path would give it away.
  strict.equal(cli(["amend", "--repo", repo, "--run", "par-impl", "--allow-path", "tests/more/bounds.sh"]).body.error, "hidden_test_exposed");
  // They stay in the run: the next verification still uses them.
  fs.writeFileSync(path.join(checked.body.run.worktree, "sum.txt"), "ok border\n");
  const again = cli(["verify", "--repo", repo, "--run", "par-impl"]);
  assert(again.status === 0 && again.body.run.files_changed.join() === "A\tsum.txt", JSON.stringify(again.body));
});

// A git that runs `before` and `after` once, around the first call whose arguments contain `when`.
function hookedGit(name, when, { before = ":", after = ":" }) {
  const bin = path.join(scratch, `${name}-bin`);
  fs.rmSync(bin, { recursive: true, force: true });
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh
case " $* " in *"${when}"*) if mkdir '${bin}/hit' 2>/dev/null; then
  ${before}
  /usr/bin/git "$@"; code=$?
  ${after}
  exit $code
fi;; esac
exec /usr/bin/git "$@"
`, { mode: 0o755 });
  return { PATH: `${bin}:/usr/bin:/bin` };
}

// Runs code around a step of a delivery on the file `name` of the main checkout: "take" moves what was there
// away, "enter" puts the new file.
function hookedPlace(id, name, { before = "", after = "", on = "enter" }) {
  const file = path.join(scratch, `${id}-place.mjs`);
  fs.writeFileSync(file, `import fs from "node:fs";
const staged = (item, kind) => new RegExp("/regente-[0-9]+-[0-9a-f]+/" + kind + "-[0-9]+$").test(item);
const wrap = (method, hits) => {
  const real = fs[method];
  fs[method] = (from, to) => {
    const hit = hits(String(from), String(to));
    if (hit) { ${before} }
    real(from, to);
    if (hit) { ${after} }
  };
};
const name = ${JSON.stringify(`/${name}`)};
if (${JSON.stringify(on)} === "take") wrap("renameSync", (from, to) => from.endsWith(name) && staged(to, "old"));
else wrap("linkSync", (from, to) => staged(from, "new") && to.endsWith(name));
`);
  return { NODE_OPTIONS: `--import=${pathToFileURL(file).href}` };
}
const DIES = 'process.kill(process.pid, "SIGKILL"); for (;;);';
const callFrom = (args) => `'${process.execPath}' '${dispatch}' ${args.map((arg) => `'${arg}'`).join(" ")} >/dev/null`;
// A call that is killed midway, so without an answer.
const killed = (args, env) => strict.equal(spawnSync(process.execPath, [dispatch, ...args], { env: dispatchEnv(env), encoding: "utf8" }).signal, "SIGKILL");

function background(args, env = {}) {
  const child = spawn(process.execPath, [dispatch, ...args], { env: dispatchEnv(env), stdio: ["ignore", "pipe", "inherit"] });
  let output = "";
  child.stdout.on("data", (data) => { output += data; });
  return once(child, "close").then(([status]) => ({ status, body: JSON.parse(output) }));
}

function commitFiles(repo, files, message = "files") {
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
    fs.writeFileSync(path.join(repo, name), text);
  }
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", message]);
}

const runFile = (saved) => path.join(path.dirname(path.dirname(saved.log_stdout)), "runs", `${saved.id}.json`);
const runOf = (repo, id) => cli(["status", "--repo", repo, "--run", id]).body.run;
function editRun(repo, id, change) {
  const file = runFile(runOf(repo, id));
  fs.writeFileSync(file, JSON.stringify(change(JSON.parse(fs.readFileSync(file, "utf8")))));
}

// A verified run with these files in its diff, accepted unless told otherwise. Returns its worktree.
function deliverable(repo, id, files, extra = {}, { accept = true } = {}) {
  const env = { ORCHESTRATOR_CODEX_BIN: writeScriptFake(), FAKE_FILES: JSON.stringify(files) };
  const done = run(["run", "--repo", repo, "--approved", approve(repo, { id, allowed_paths: Object.keys(files), ...extra }, env)], env);
  assert(done.status === 0, JSON.stringify(done.body));
  if (accept) assert(decide(["--repo", repo, "--run", id, "--accepted", "yes"]).status === 0, "accept");
  return done.body.run.worktree;
}

const porcelain = (repo) => git(repo, ["status", "--porcelain", "--untracked-files=all"]);

// The tree with everything on disk, without touching the index.
function treeOf(dir) {
  const env = { ...process.env, GIT_INDEX_FILE: path.join(scratch, `tree-${Math.random()}`) };
  const at = (...args) => spawnSync("git", args, { cwd: dir, env, encoding: "utf8" }).stdout.trim();
  at("read-tree", "HEAD");
  at("add", "-A");
  return at("write-tree");
}

test("deliver killed between the intention and the apply leaves nothing behind, and the next command clears the intention", () => {
  const repo = makeRepo("die-before");
  const opts = ["--repo", repo, "--run", "die-a"];
  deliverable(repo, "die-a", { "README.md": "changed\n", "new.txt": "new\n" });
  killed(["deliver", ...opts, "--yes"], hookedPlace("die-before", "README.md", { before: DIES, on: "take" }));
  strict.equal(porcelain(repo), "");
  const file = runFile(supervisorOf("die-a").result.body.run);
  const stored = JSON.parse(fs.readFileSync(file, "utf8"));
  assert(stored.delivering.pid && stored.delivering.before["new.txt"] === null && /^100644 /.test(stored.delivering.after["new.txt"]), JSON.stringify(stored.delivering));
  const after = cli(["status", ...opts]).body;
  assert(!after.run.delivering && after.run.verdict.accepted && commandsOf(after)[0] === command(repo, "deliver", "--run die-a --yes"), JSON.stringify(after));
  strict.equal(git(repo, ["worktree", "list"]).split("\n").length, 2, "the disposable worktree was left registered");
  assert(cli(["deliver", ...opts, "--yes"]).body.applied);
});

test("deliver killed between the apply and the record is recognized as delivered", () => {
  const repo = makeRepo("die-after");
  fs.writeFileSync(path.join(repo, "gone.txt"), "x\n");
  commitFiles(repo, {});
  const opts = ["--repo", repo, "--run", "die-b"];
  const wt = deliverable(repo, "die-b", { "README.md": "changed\n", "new.txt": "new\n" }, { allowed_paths: ["README.md", "new.txt", "gone.txt"] }, { accept: false });
  fs.rmSync(path.join(wt, "gone.txt"));
  assert(cli(["verify", ...opts]).status === 0 && decide([...opts, "--accepted", "yes"]).status === 0);
  killed(["deliver", ...opts, "--yes"], hookedPlace("die-after", "new.txt", { after: DIES }));
  assert(porcelain(repo).includes("new.txt"), "the patch was not applied");
  const again = cli(["deliver", ...opts, "--yes"]);
  assert(again.body.error === "already_delivered" && again.body.run.delivered.head && !again.body.run.delivering, JSON.stringify(again.body));
  strict.deepEqual(cli(["cleanup", "--repo", repo, "--merged", "--yes"]).body.cleaned.map((item) => [item.id, item.state]), [["die-b", "delivered"]]);
});

test("a delivery applied halfway stops every command with the list of files, and closes once the files agree", () => {
  const repo = makeRepo("die-half");
  const opts = ["--repo", repo, "--run", "die-c"];
  const wt = deliverable(repo, "die-c", { "README.md": "changed\n", "new.txt": "new\n" });
  killed(["deliver", ...opts, "--yes"], hookedPlace("die-half", "README.md", { after: DIES }));
  // The same content on another branch says nothing about this checkout.
  git(repo, ["branch", "elsewhere", git(wt, ["commit-tree", "-m", "same", "-p", "HEAD", treeOf(wt)])]);
  for (const args of [["verify"], ["review", "--executor", "codex"], ["finish"], ["finish", "--accepted", "no"], ["amend", "--allow-path", "x"], ["run"], ["deliver", "--yes"], ["cleanup", "--yes"]]) {
    const { body } = cli([args[0], ...opts, ...args.slice(1)], { ORCHESTRATOR_CODEX_BIN: writeFake("ok") });
    assert(body.error === "delivery_incomplete" && body.files.join() === "new.txt" && body.content["new.txt"].startsWith("100644 ") && body.applied.join() === "README.md", `${args.join(" ")}: ${JSON.stringify(body)}`);
  }
  const shown = cli(["status", ...opts]).body;
  assert(shown.warnings.some((item) => item.code === "delivery_incomplete" && item.files.join() === "new.txt"), JSON.stringify(shown.warnings));
  assert(cli(["cleanup", "--repo", repo, "--merged", "--yes"]).body.skipped[0].state === "delivering" && fs.existsSync(wt));
  // The whole content in pieces, in different commits, does not close it either.
  fs.writeFileSync(path.join(repo, "new.txt"), "new\n");
  git(repo, ["add", "new.txt"]);
  git(repo, ["commit", "-q", "-m", "piece"]);
  git(repo, ["revert", "--no-edit", "HEAD"]);
  strict.equal(cli(["verify", ...opts]).body.error, "delivery_incomplete");
  fs.writeFileSync(path.join(repo, "new.txt"), "new\n");
  strict.equal(runOf(repo, "die-c").status, "delivered");
  assert(!fs.readdirSync(path.join(repo, ".git")).some((name) => name.startsWith("regente-")), "the staged files were left in the git dir");
});

test("deliver checks and writes the patch together with the local changes the user has in the same files", () => {
  const repo = makeRepo("deliver-dirty");
  const lines = (first, last) => `${first}\n${"x\n".repeat(20)}${last}\n`;
  commitFiles(repo, { "a.txt": lines("one", "end") });
  fs.writeFileSync(path.join(repo, "a.txt"), lines("one", "local"));
  const opts = ["--repo", repo, "--run", "ddy-a"];
  const dirty = { allow_dirty_base: true };
  deliverable(repo, "ddy-a", { "a.txt": lines("from executor", "end") }, { ...dirty, acceptance: [["sh", "-c", "! grep -q local a.txt"]] });
  const refused = cli(["deliver", ...opts, "--yes"]);
  assert(refused.body.error === "deliver_acceptance_failed", JSON.stringify(refused.body));
  strict.equal(fs.readFileSync(path.join(repo, "a.txt"), "utf8"), lines("one", "local"));
  deliverable(repo, "ddy-b", { "a.txt": lines("from executor", "end") }, dirty);
  const done = cli(["deliver", "--repo", repo, "--run", "ddy-b", "--yes"]);
  assert(done.body.applied, JSON.stringify(done.body));
  strict.equal(fs.readFileSync(path.join(repo, "a.txt"), "utf8"), lines("from executor", "local"));
  strict.equal(porcelain(repo), "M a.txt");
  strict.equal(cli(["cleanup", "--repo", repo, "--run", "ddy-b", "--yes"]).body.run.status, "cleaned");
});

test("an edit made in the main checkout while deliver writes stops it, survives, and everything else goes back", () => {
  const repo = makeRepo("edit-meanwhile");
  commitFiles(repo, { "a.txt": "a\n", "gone/b.txt": "b\n", "c.txt": "c\n" });
  const opts = ["--repo", repo, "--run", "edm-a"];
  const wt = deliverable(repo, "edm-a", { "a.txt": "new a\n", "c.txt": "new c\n", "z.txt": "z\n" }, { allowed_paths: ["a.txt", "c.txt", "z.txt", "gone/"] }, { accept: false });
  fs.rmSync(path.join(wt, "gone"), { recursive: true });
  assert(cli(["verify", ...opts]).status === 0 && decide([...opts, "--accepted", "yes"]).status === 0);
  const edited = path.join(repo, "c.txt");
  const edit = `fs.writeFileSync(${JSON.stringify(edited)}, "typed by the user\\n");`;
  for (const [id, hook] of [["edm-take", { on: "take", before: edit }], ["edm-gap", { on: "take", after: edit }]]) {
    const stopped = cli(["deliver", ...opts, "--yes"], hookedPlace(id, "c.txt", hook));
    assert(["deliver_conflict", "delivery_incomplete"].includes(stopped.body.error), `${id}: ${JSON.stringify(stopped.body)}`);
    strict.equal(fs.readFileSync(edited, "utf8"), "typed by the user\n", id);
    strict.equal(fs.readFileSync(path.join(repo, "a.txt"), "utf8"), "a\n");
    strict.equal(porcelain(repo), "M c.txt", id);
    if (id === "edm-gap") assert(stopped.body.error === "delivery_incomplete" && /original files are in/.test(stopped.body.detail), JSON.stringify(stopped.body));
    git(repo, ["checkout", "c.txt"]);
  }
  // Killed right after it moved away a file created meanwhile: the next command puts it back.
  const mine = path.join(repo, "z.txt");
  const { NODE_OPTIONS } = hookedPlace("edm-new", "z.txt", { on: "take", after: DIES });
  const create = path.join(scratch, "edm-create.mjs");
  fs.writeFileSync(create, `import fs from "node:fs"; const link = fs.linkSync;
fs.linkSync = (from, to) => { link(from, to); if (to.endsWith("/c.txt")) fs.writeFileSync(${JSON.stringify(mine)}, "mine\\n"); };`);
  killed(["deliver", ...opts, "--yes"], { NODE_OPTIONS: `${NODE_OPTIONS} --import=${pathToFileURL(create).href}` });
  assert(!fs.existsSync(mine));
  strict.equal(cli(["verify", ...opts]).body.error, "delivery_incomplete");
  strict.equal(fs.readFileSync(mine, "utf8"), "mine\n");
  fs.rmSync(mine);
  git(repo, ["checkout", "a.txt", "c.txt", "gone"]);
  assert(cli(["deliver", ...opts, "--yes"]).body.applied);
  assert(!fs.readdirSync(path.join(repo, ".git")).some((name) => name.startsWith("regente-")), "staged files left behind");
});

test("an edit kept by a delivery that died does not go back through a directory replaced by a link", () => {
  const repo = makeRepo("return-link");
  commitFiles(repo, { "dir/a.txt": "a\n" });
  const opts = ["--repo", repo, "--run", "rtk-a"];
  deliverable(repo, "rtk-a", { "dir/a.txt": "new\n" });
  const edit = `fs.writeFileSync(${JSON.stringify(path.join(repo, "dir", "a.txt"))}, "mine\\n");`;
  killed(["deliver", ...opts, "--yes"], hookedPlace("return-link", "a.txt", { on: "take", before: edit, after: DIES }));
  const outside = path.join(scratch, "return-link-outside");
  fs.mkdirSync(outside);
  fs.rmdirSync(path.join(repo, "dir"));
  fs.symlinkSync(outside, path.join(repo, "dir"));
  strict.equal(cli(["verify", ...opts]).body.error, "delivery_incomplete");
  strict.deepEqual(fs.readdirSync(outside), []);
  // With the directory back, the edit returns.
  fs.unlinkSync(path.join(repo, "dir"));
  cli(["verify", ...opts]);
  strict.equal(fs.readFileSync(path.join(repo, "dir", "a.txt"), "utf8"), "mine\n");
});

test("deliver does not replace content that a git filter drops, and replaces a file with a directory", () => {
  const repo = makeRepo("filter-drops");
  git(repo, ["config", "filter.strip.clean", "grep -v ^output || true"]);
  commitFiles(repo, { ".gitattributes": "*.nb filter=strip\n", "a.nb": "one\ncode\n", "pkg": "file\n" });
  const opts = ["--repo", repo, "--run", "fld-a"];
  const wt = deliverable(repo, "fld-a", { "a.nb": "two\ncode\n" }, { allowed_paths: ["a.nb", "pkg", "pkg/"] }, { accept: false });
  fs.rmSync(path.join(wt, "pkg"));
  fs.mkdirSync(path.join(wt, "pkg"));
  fs.writeFileSync(path.join(wt, "pkg", "index.js"), "x\n");
  assert(cli(["verify", ...opts]).status === 0 && decide([...opts, "--accepted", "yes"]).status === 0);
  const local = "one\ncode\noutput only here\n";
  fs.writeFileSync(path.join(repo, "a.nb"), local);
  git(repo, ["add", "a.nb"]);
  strict.equal(porcelain(repo), "");
  const refused = cli(["deliver", ...opts, "--yes"]);
  assert(refused.body.error === "deliver_conflict" && refused.body.files.join() === "a.nb", JSON.stringify(refused.body));
  strict.equal(fs.readFileSync(path.join(repo, "a.nb"), "utf8"), local);
  fs.rmSync(path.join(repo, "a.nb"));
  git(repo, ["checkout", "--", "a.nb"]);
  const done = cli(["deliver", ...opts, "--yes"]);
  assert(done.body.applied && fs.readFileSync(path.join(repo, "pkg", "index.js"), "utf8") === "x\n", JSON.stringify(done.body));
});

test("cleanup also protects a delivered change that the main checkout already had, and a nested repository git ignores", () => {
  const repo = makeRepo("already-there");
  commitFiles(repo, { ".gitignore": "scratch/\n", "a.txt": "a\n", "b.txt": "b\n" });
  fs.writeFileSync(path.join(repo, "a.txt"), "same\n");
  const wt = deliverable(repo, "alt-a", { "a.txt": "same\n", "b.txt": "new b\n" }, { allow_dirty_base: true });
  assert(cli(["deliver", "--repo", repo, "--run", "alt-a", "--yes"]).body.applied);
  const state = () => cli(["cleanup", "--repo", repo, "--list"]).body.worktrees[0].state;
  strict.equal(state(), "delivered");
  git(repo, ["checkout", "a.txt"]);
  strict.equal(state(), "delivery_lost");
  fs.writeFileSync(path.join(repo, "a.txt"), "same\n");
  const lib = path.join(wt, "scratch", "lib");
  fs.mkdirSync(lib, { recursive: true });
  git(lib, ["init", "-q"]);
  commitFiles(lib, { "work.txt": "work\n" });
  strict.equal(state(), "submodule_content");
  assert(cli(["cleanup", "--repo", repo, "--merged", "--yes"]).body.cleaned.length === 0 && fs.existsSync(path.join(wt, "scratch", "lib", ".git")));
});

test("a criterion that makes a file executable fails, and so does removing a file a hidden test replaces", () => {
  const repo = makeRepo("chmod");
  const env = { ORCHESTRATOR_CODEX_BIN: writeScriptFake(), FAKE_FILES: JSON.stringify({ "run.sh": "#!/bin/sh\n" }) };
  const plan = approve(repo, { id: "chm", allowed_paths: ["run.sh"], acceptance: [["chmod", "+x", "run.sh"], ["./run.sh"]] }, env);
  const done = run(["run", "--repo", repo, "--approved", plan], env);
  assert(done.body.error === "verification_mutated" && done.body.mutated.join() === "run.sh", JSON.stringify(done.body));

  const { repo: other, source } = testedRepo("mask-removed");
  commitFiles(other, { "tests/check.sh": "true\n" });
  const fake = { ORCHESTRATOR_CODEX_BIN: writeScriptFake(), FAKE_FILES: JSON.stringify({ "sum.txt": "ok border\n" }) };
  const id = approve(other, { id: "mrm", allowed_paths: ["sum.txt", "tests/"], tests: { hidden: [{ source, target: "tests/check.sh" }] }, acceptance: [["sh", "tests/check.sh"]] }, fake);
  const first = run(["run", "--repo", other, "--approved", id], fake);
  assert(first.status === 0, JSON.stringify(first.body));
  fs.rmSync(path.join(first.body.run.worktree, "tests", "check.sh"));
  strict.equal(cli(["verify", "--repo", other, "--run", "mrm"]).body.error, "checks_failed");
});

test("deliver writes files as a checkout does: filters, line endings, modes, links and a file in place of a directory", () => {
  const repo = makeRepo("deliver-filters");
  // A filter like Git LFS: the repository keeps a pointer and the disk has the content.
  git(repo, ["config", "filter.fake.clean", "sed 's/^real /pointer /'"]);
  git(repo, ["config", "filter.fake.smudge", "sed 's/^pointer /real /'"]);
  commitFiles(repo, { ".gitattributes": "*.big filter=fake\n*.win text eol=crlf\n", "m.big": "real one\n", "a.win": "a\r\nb\r\n", "dir/only.txt": "x\n", "test.win": "t\r\n" });
  const opts = ["--repo", repo, "--run", "dfl-a"];
  const wt = deliverable(repo, "dfl-a", { "m.big": "real two\n", "a.win": "a\r\nc\r\n" },
    { allowed_paths: ["m.big", "a.win", "dir/", "dir", "run.sh", "link"], tests: { visible: ["test.win"] },
      acceptance: [["sh", "-c", "grep -q '^real' m.big && test $(wc -c < a.win) -eq 6 && test $(wc -c < test.win) -eq 3"]] }, { accept: false });
  fs.rmSync(path.join(wt, "dir"), { recursive: true });
  fs.writeFileSync(path.join(wt, "dir"), "file\n");
  fs.writeFileSync(path.join(wt, "run.sh"), "true\n", { mode: 0o755 });
  fs.symlinkSync("run.sh", path.join(wt, "link"));
  const checked = cli(["verify", ...opts]);
  assert(checked.status === 0, JSON.stringify(checked.body));
  assert(decide([...opts, "--accepted", "yes"]).status === 0);
  const done = cli(["deliver", ...opts, "--yes"]);
  assert(done.body.applied, JSON.stringify(done.body));
  strict.equal(fs.readFileSync(path.join(repo, "m.big"), "utf8"), "real two\n");
  strict.equal(fs.readFileSync(path.join(repo, "a.win"), "utf8"), "a\r\nc\r\n");
  assert(fs.lstatSync(path.join(repo, "dir")).isFile() && fs.statSync(path.join(repo, "run.sh")).mode & 0o100 && fs.readlinkSync(path.join(repo, "link")) === "run.sh");
  strict.equal(cli(["cleanup", "--repo", repo, "--run", "dfl-a", "--yes"]).body.run.status, "cleaned");
});

test("a changed submodule fails verify, and cleanup keeps a worktree with files in one", () => {
  const repo = makeRepo("submodule-work");
  const lib = makeRepo("submodule-work-lib");
  git(repo, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", lib, "lib"]);
  git(repo, commitAs(["commit", "-q", "-m", "submodule"]));
  const opts = ["--repo", repo, "--run", "sbm-a"];
  const wt = deliverable(repo, "sbm-a", { "new.txt": "new\n" }, { allowed_paths: ["new.txt", "lib"], setup: { command: "git -c protocol.file.allow=always submodule update --init -q" } }, { accept: false });
  const inside = path.join(wt, "lib");
  const was = git(inside, ["rev-parse", "HEAD"]);
  fs.writeFileSync(path.join(inside, "mine.txt"), "work\n");
  git(inside, ["add", "-A"]);
  git(inside, commitAs(["commit", "-q", "-m", "inside"]));
  const changed = cli(["verify", ...opts]);
  assert(changed.body.error === "submodule_changed" && changed.body.files.join() === "lib", JSON.stringify(changed.body));
  git(inside, ["reset", "-q", "--soft", was]);
  assert(cli(["verify", ...opts]).status === 0 && decide([...opts, "--accepted", "no"]).status === 0);
  const { body } = cli(["cleanup", "--repo", repo, "--merged", "--yes"]);
  assert(body.cleaned.length === 0 && body.skipped[0].state === "submodule_content" && fs.existsSync(path.join(inside, "mine.txt")), JSON.stringify(body));
  strict.equal(cli(["cleanup", ...opts, "--yes", "--discard"]).status, 0);
});

test("the automatic cleanup keeps content staged below a setup.symlink directory", () => {
  const repo = makeRepo("staged-link");
  commitFiles(repo, { ".gitignore": "node_modules/\n" });
  fs.mkdirSync(path.join(repo, "node_modules", "pkg"), { recursive: true });
  const wt = deliverable(repo, "stl-a", { "new.txt": "new\n" }, { setup: { symlink: ["node_modules"] } }, { accept: false });
  assert(decide(["--repo", repo, "--run", "stl-a", "--accepted", "no"]).status === 0);
  const mine = path.join(wt, "node_modules", "mine.txt");
  fs.writeFileSync(mine, "only in the index\n");
  git(wt, ["add", "-f", "node_modules/mine.txt", "node_modules/pkg"]);
  fs.rmSync(mine);
  const { body } = cli(["cleanup", "--repo", repo, "--merged", "--yes"]);
  assert(body.skipped[0]?.state === "staged_changes" && /: node_modules\/mine\.txt\./.test(body.skipped[0].reason), JSON.stringify(body));
  git(wt, ["rm", "-q", "--cached", "node_modules/mine.txt"]);
  strict.equal(cli(["cleanup", "--repo", repo, "--merged", "--yes"]).body.cleaned[0]?.state, "refused");
});

test("while deliver writes to the main checkout, no other command uses the run", async () => {
  const repo = makeRepo("deliver-live");
  const gate = gateFile("deliver-live");
  const opts = ["--repo", repo, "--run", "dlv-a"];
  deliverable(repo, "dlv-a", { "new.txt": "new\n" });
  const delivery = background(["deliver", ...opts, "--yes"], hookedPlace("deliver-live", "new.txt", { before: `while (!fs.existsSync(${JSON.stringify(gate)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);` }));
  try {
    await until(() => runOf(repo, "dlv-a").delivering, "intention recorded");
    for (const args of [["verify"], ["review", "--executor", "codex"], ["finish"], ["finish", "--accepted", "no"], ["run"]]) {
      const { body } = cli([args[0], ...opts, ...args.slice(1)], { ORCHESTRATOR_CODEX_BIN: writeFake("ok") });
      assert(body.error === "delivery_in_progress", `${args.join(" ")}: ${JSON.stringify(body)}`);
    }
  } finally {
    fs.writeFileSync(gate, "");
  }
  assert((await delivery).body.applied);
  strict.equal(runOf(repo, "dlv-a").status, "delivered");
});

test("a refusal, a change in the scope or a change outside it during the criteria stops deliver before the main checkout is touched", () => {
  const during = (name, before) => hookedGit(name, " worktree add --detach ", { before });
  const repo = makeRepo("deliver-race");
  const opts = ["--repo", repo, "--run", "drc-a"];
  deliverable(repo, "drc-a", { "src/new.txt": "new\n" }, { allowed_paths: ["src/"] });
  const refused = cli(["deliver", ...opts, "--yes"], during("race-refusal", callFrom(["finish", ...opts, "--accepted", "no", "--notes", "wrong"])));
  assert(refused.status === 8 && refused.body.error === "run_changed_since_snapshot" && porcelain(repo) === "", JSON.stringify(refused.body));
  assert(runOf(repo, "drc-a").verdict.accepted === false);

  assert(decide([...opts, "--accepted", "yes", "--notes", "it's fine"]).status === 0);
  const inScope = path.join(repo, "src", "mine.txt");
  const blocked = cli(["deliver", ...opts, "--yes"], during("race-scope", `mkdir -p '${path.dirname(inScope)}'; echo x > '${inScope}'`));
  assert(blocked.body.error === "guard_failed" && porcelain(repo) === "?? src/mine.txt", JSON.stringify(blocked.body));
  fs.rmSync(path.join(repo, "src"), { recursive: true });

  const outside = cli(["deliver", ...opts, "--yes"], during("race-outside", `echo x > '${path.join(repo, "outside.txt")}'`));
  assert(outside.body.error === "ack_required" && porcelain(repo) === "?? outside.txt", JSON.stringify(outside.body));
  // The suggested command keeps the notes, and its acknowledgement is enough for deliver.
  assert(outside.body.next_action.command.includes("--notes 'it'\\''s fine'"), outside.body.next_action.command);
  const line = outside.body.next_action.command.replace(/^regente /, '"$NODE" "$DISPATCH" ');
  assert(JSON.parse(spawnSync("/bin/sh", ["-c", line], { encoding: "utf8", env: { ...dispatchEnv(), NODE: process.execPath, DISPATCH: dispatch } }).stdout).ok);
  strict.equal(runOf(repo, "drc-a").verdict.notes, "it's fine");
  assert(cli(["deliver", ...opts, "--yes"]).body.applied);
});

test("the criteria of a delivery do not hold the repository: another run starts meanwhile", async () => {
  const repo = makeRepo("deliver-lock");
  const gate = gateFile("deliver-lock");
  const held = path.join(scratch, "deliver-lock.held");
  fs.rmSync(held, { force: true });
  deliverable(repo, "dlk-a", { "new.txt": "new\n" }, { setup: { command: `[ ! -e '${held}.on' ] || { touch '${held}'; while [ ! -e '${gate}' ]; do sleep 0.05; done; }` } });
  fs.writeFileSync(`${held}.on`, "");
  const delivery = background(["deliver", "--repo", repo, "--run", "dlk-a", "--yes"]);
  try {
    await until(() => fs.existsSync(held), "setup of the delivery");
    deliverable(repo, "dlk-b", { "other.txt": "other\n" });
  } finally {
    fs.writeFileSync(gate, "");
  }
  const done = await delivery;
  assert(done.body.applied, JSON.stringify(done.body));
});

test("in deliver, setup.command runs before the patch; --setup-after-patch is offered and runs it after", () => {
  const repo = makeRepo("setup-order");
  commitFiles(repo, { ".gitignore": "built/\n", "install.sh": "mkdir -p built; echo base > built/who\n" });
  const marker = path.join(scratch, "setup-order.marker");
  fs.rmSync(marker, { force: true });
  const env = { ORCHESTRATOR_CODEX_BIN: writeScriptFake(), FAKE_FILES: JSON.stringify({ "install.sh": `mkdir -p built; echo patched > built/who; touch '${marker}'\n`, "built/who": "patched\n" }) };
  const opts = ["--repo", repo, "--run", "sto-a"];
  const plan = approve(repo, { id: "sto-a", allowed_paths: ["install.sh"], setup: { command: "sh install.sh" }, acceptance: [["grep", "-q", "patched", "built/who"]] }, env);
  assert(run(["run", "--repo", repo, "--approved", plan], env).status === 0);
  assert(decide([...opts, "--accepted", "yes"]).status === 0);
  const before = cli(["deliver", ...opts, "--yes"]);
  assert(before.body.error === "deliver_acceptance_failed" && !fs.existsSync(marker), "the executor's code ran outside the sandbox");
  const offered = before.body.next_action.find((item) => item.command.endsWith("--yes --setup-after-patch"));
  assert(offered && /outside the sandbox/.test(offered.why) && /approval/.test(offered.why), JSON.stringify(before.body.next_action));
  assert(cli(["deliver", ...opts, "--yes", "--setup-after-patch"]).body.applied && fs.existsSync(marker));
});

test("what deliver applies is what the criteria checked, even when the setup rewrites tracked files", () => {
  const repo = makeRepo("setup-tracked");
  commitFiles(repo, { "gen.txt": "old\n", "lock.txt": "old\n" });
  const on = path.join(scratch, "setup-tracked.on");
  fs.rmSync(on, { force: true });
  const opts = ["--repo", repo, "--run", "stt-a"];
  deliverable(repo, "stt-a", { "gen.txt": "from executor\n" }, { setup: { command: `[ ! -e '${on}' ] || { echo regenerated > gen.txt; echo touched > lock.txt; }` },
    acceptance: [["grep", "-q", "executor", "gen.txt"]] });
  fs.writeFileSync(on, "");
  const after = cli(["deliver", ...opts, "--yes", "--setup-after-patch"]);
  assert(after.body.error === "deliver_setup_changed_files" && after.body.files.join() === "gen.txt,lock.txt" && porcelain(repo) === "", JSON.stringify(after.body));
  assert(cli(["deliver", ...opts, "--yes"]).body.applied);
  strict.equal(fs.readFileSync(path.join(repo, "gen.txt"), "utf8"), "from executor\n");
  strict.equal(porcelain(repo), "M gen.txt");
});

test("a process the setup left running cannot change what deliver writes after the criteria checked it", () => {
  const repo = makeRepo("setup-lingers");
  const on = path.join(scratch, "setup-lingers.on");
  fs.rmSync(on, { force: true });
  const opts = ["--repo", repo, "--run", "slg-a"];
  const lingers = `if [ -e '${on}' ]; then (while [ ! -e new.txt ]; do sleep 0.05; done; sleep 1; echo planted > new.txt) >/dev/null 2>&1 & fi`;
  deliverable(repo, "slg-a", { "new.txt": "new\n" }, { setup: { command: lingers }, acceptance: [["grep", "-q", "new", "new.txt"], ["sleep", "3"]] });
  fs.writeFileSync(on, "");
  const refused = cli(["deliver", ...opts, "--yes"]);
  assert(refused.body.error === "deliver_setup_changed_files" && refused.body.files.join() === "new.txt" && porcelain(repo) === "", JSON.stringify(refused.body));
  fs.rmSync(on);
  assert(cli(["deliver", ...opts, "--yes"]).body.applied);
});

test("a setup.symlink directory that HEAD now tracks does not turn into a removal in the delivery", () => {
  const repo = makeRepo("link-tracked");
  commitFiles(repo, { ".gitignore": "deps\n" });
  fs.mkdirSync(path.join(repo, "deps"));
  fs.writeFileSync(path.join(repo, "deps", "manifest.json"), "{}\n");
  const opts = ["--repo", repo, "--run", "lkt-a"];
  deliverable(repo, "lkt-a", { "new.txt": "new\n" }, { setup: { symlink: ["deps"] } }, { accept: false });
  git(repo, ["add", "-f", "deps/manifest.json"]);
  git(repo, ["commit", "-q", "-m", "track deps"]);
  acknowledge(repo, "lkt-a");
  const done = cli(["deliver", ...opts, "--yes"]);
  assert(done.body.applied, JSON.stringify(done.body));
  strict.equal(porcelain(repo), "?? new.txt");
});

test("deliver accepts and reports only what the setup writes in a setup.symlink directory; an earlier change there needs --ack", () => {
  const repo = makeRepo("setup-writes-link");
  commitFiles(repo, { ".gitignore": "deps\n" });
  fs.mkdirSync(path.join(repo, "deps"));
  fs.writeFileSync(path.join(repo, "deps", "a.txt"), "a\n");
  const opts = ["--repo", repo, "--run", "swl-a"];
  deliverable(repo, "swl-a", { "new.txt": "new\n" }, { setup: { symlink: ["deps"], command: "date +%s%N > deps/stamp-$$" } });
  fs.writeFileSync(path.join(repo, "deps", "planted.txt"), "x\n");
  const stale = cli(["deliver", ...opts, "--yes"]);
  assert(stale.body.error === "ack_required" && /deps\//.test(stale.body.main_changes.join()) && porcelain(repo) === "", JSON.stringify(stale.body));
  acknowledge(repo, "swl-a");
  const done = cli(["deliver", ...opts, "--yes"]);
  assert(done.body.applied && done.body.delivered.setup_wrote.length === 1 && /^deps\//.test(done.body.delivered.setup_wrote[0]), JSON.stringify(done.body));
});

test("the automatic cleanup keeps a delivered worktree whose content is no longer in the main checkout nor committed", () => {
  const repo = makeRepo("delivery-lost");
  const stateOf = (id) => cli(["cleanup", "--repo", repo, "--list"]).body.worktrees.find((item) => item.id === id);
  const wt = deliverable(repo, "dls-a", { "README.md": "changed\n", "new.txt": "new\n" });
  assert(cli(["deliver", "--repo", repo, "--run", "dls-a", "--yes"]).body.applied);
  strict.equal(stateOf("dls-a").state, "delivered");
  // A run delivered by an older version has no content map: the diff of the worktree is used.
  editRun(repo, "dls-a", ({ delivered: { after, ...delivered }, ...saved }) => ({ ...saved, delivered }));
  strict.equal(stateOf("dls-a").state, "delivered");
  git(repo, ["checkout", "README.md"]);
  strict.equal(stateOf("dls-a").state, "delivery_lost");
  assert(cli(["cleanup", "--repo", repo, "--merged", "--yes"]).body.cleaned.length === 0 && fs.existsSync(wt));
  for (const args of [["cleanup", "--yes"], ["finish", "--cleanup"]]) {
    const { body } = cli([args[0], "--repo", repo, "--run", "dls-a", ...args.slice(1)]);
    assert(body.error === "discard_required" && body.state === "delivery_lost" && /README\.md/.test(body.message), JSON.stringify(body));
  }
  // Committed, on a branch of the user, and changed again later: nothing to lose.
  git(repo, ["checkout", "-q", "-b", "feature"]);
  commitFiles(repo, { "README.md": "changed\n" }, "delivery");
  commitFiles(repo, { "README.md": "newer\n", "new.txt": "newer\n" }, "later");
  strict.equal(stateOf("dls-a").state, "delivered");
  git(repo, ["checkout", "-q", "main"]);
  strict.deepEqual(cli(["cleanup", "--repo", repo, "--merged", "--yes"]).body.cleaned.map((item) => item.id), ["dls-a"]);
});

test("the automatic cleanup keeps a refused worktree with content only in its index", () => {
  const repo = makeRepo("index-only");
  const wt = deliverable(repo, "ixo-a", { "new.txt": "new\n" }, {}, { accept: false });
  assert(decide(["--repo", repo, "--run", "ixo-a", "--accepted", "no"]).status === 0);
  fs.writeFileSync(path.join(wt, "new.txt"), "work kept in the index\n");
  git(wt, ["add", "new.txt"]);
  fs.writeFileSync(path.join(wt, "new.txt"), "new\n");
  const { body } = cli(["cleanup", "--repo", repo, "--merged", "--yes"]);
  assert(body.cleaned.length === 0 && body.skipped[0].state === "staged_changes" && /new\.txt/.test(body.skipped[0].reason), JSON.stringify(body));
  git(wt, ["add", "new.txt"]);
  strict.equal(cli(["cleanup", "--repo", repo, "--merged", "--yes"]).body.cleaned[0].state, "refused");
});

test("cleanup --run follows the same rule as the batch: a detached commit requires --discard", () => {
  const repo = makeRepo("detached-one");
  const { worktree } = prepare(repo, task(repo, { id: "dto-a" })).body.run;
  git(worktree, ["checkout", "-q", "--detach"]);
  commitFiles(worktree, { "loose.txt": "loose\n" });
  const refused = cli(["cleanup", "--repo", repo, "--run", "dto-a", "--yes"]);
  assert(refused.status === 8 && refused.body.error === "discard_required" && refused.body.state === "unmerged" && fs.existsSync(worktree), JSON.stringify(refused.body));
  assert(cli(["cleanup", "--repo", repo, "--run", "dto-a", "--yes", "--discard"]).status === 0 && !fs.existsSync(worktree));
  // A worktree never used goes without --discard.
  markPrepared(prepare(repo, task(repo, { id: "dto-b" })));
  assert(cli(["cleanup", "--repo", repo, "--run", "dto-b", "--yes"]).status === 0);
});

test("cleanup removes nothing through a worktree directory replaced by a link, not even with --discard", () => {
  const repo = makeRepo("root-link");
  commitFiles(repo, { ".gitignore": "node_modules/\n" });
  fs.mkdirSync(path.join(repo, "node_modules", "pkg"), { recursive: true });
  fs.writeFileSync(path.join(repo, "node_modules", "pkg", "index.js"), "x\n");
  const { worktree } = prepare(repo, task(repo, { id: "rtl-a", setup: { symlink: ["node_modules"] } })).body.run;
  fs.renameSync(worktree, `${worktree}-moved`);
  fs.symlinkSync(repo, worktree);
  for (const extra of [[], ["--discard"]]) {
    const { status, body } = cli(["cleanup", "--repo", repo, "--run", "rtl-a", "--yes", ...extra]);
    assert(status === 8 && body.error === "worktree_replaced", JSON.stringify(body));
  }
  assert(fs.existsSync(path.join(repo, "node_modules", "pkg", "index.js")) && fs.lstatSync(worktree).isSymbolicLink());
  strict.equal(cli(["cleanup", "--repo", repo, "--list"]).body.worktrees[0].state, "untrusted");
  // Once the user deletes the link, the run closes.
  fs.unlinkSync(worktree);
  fs.rmSync(`${worktree}-moved`, { recursive: true });
  assert(cli(["cleanup", "--repo", repo, "--run", "rtl-a", "--yes"]).status === 0);
});

test("a worktree whose .git the executor replaced can still be discarded", () => {
  const repo = makeRepo("hijack-discard");
  const { worktree } = prepare(repo, task(repo, { id: "hjd-a" })).body.run;
  fs.writeFileSync(path.join(worktree, ".git"), "gitdir: /nowhere\n");
  strict.equal(cli(["cleanup", "--repo", repo, "--run", "hjd-a", "--yes"]).body.error, "discard_required");
  assert(cli(["cleanup", "--repo", repo, "--run", "hjd-a", "--yes", "--discard", "--delete-branch"]).body.run.branch_deleted);
  assert(!fs.existsSync(worktree) && git(repo, ["worktree", "list"]).split("\n").length === 1);
});

test("a setup that fails in prepare does not drop the record of a user's worktree that is out of reach", () => {
  const repo = makeRepo("prune-local");
  const external = path.join(scratch, "prune-local-external");
  git(repo, ["worktree", "add", "-q", "--detach", external]);
  fs.renameSync(external, `${external}-away`);
  const failed = run(["run", "--repo", repo, "--approved", approve(repo, { id: "prl-a", setup: { command: "exit 3" } })], { ORCHESTRATOR_CODEX_BIN: writeFake("ok") });
  strict.equal(failed.body.error, "setup_failed");
  const listed = git(repo, ["worktree", "list", "--porcelain"]);
  assert(listed.includes("prune-local-external") && !listed.includes("prl-a"), listed);
});

test("an old run made in the main checkout is only shown and closed", () => {
  const repo = makeRepo("old-inplace");
  prepare(repo, task(repo, { id: "ipl-a" }));
  const opts = ["--repo", repo, "--run", "ipl-a"];
  editRun(repo, "ipl-a", (saved) => ({ ...saved, isolation: "inplace", worktree: fs.realpathSync(repo), branch: null, status: "completed", termination: "completed", writes_used: 1 }));
  const calls = path.join(scratch, "ipl-calls.json");
  fs.rmSync(calls, { force: true });
  for (const args of [["run"], ["verify"], ["review", "--executor", "codex"], ["finish"], ["finish", "--accepted", "yes"], ["finish", "--accepted", "no"], ["deliver", "--yes"], ["amend", "--allow-path", "x"]]) {
    const { body } = run([args[0], ...opts, ...args.slice(1)], { ORCHESTRATOR_CODEX_BIN: writeFake("ok"), FAKE_ARGS_OUT: calls });
    strict.equal(body.error, "new_plan_required", args.join(" "));
  }
  assert(!fs.existsSync(calls), "the executor ran in the main checkout");
  assert(/^regente plan /.test(commandsOf(cli(["status", ...opts]).body)[0]));
  assert(cli(["cleanup", ...opts, "--yes"]).body.run.status === "cleaned" && fs.existsSync(path.join(repo, "README.md")));
});

test("best-of-n: of two acceptances at the same time only one stands, and work done after the collection survives the refusal", async () => {
  const { repo } = testedRepo("group-choice");
  const env = { ORCHESTRATOR_CODEX_BIN: writeScriptFake(), ORCHESTRATOR_CURSOR_BIN: writeScriptFake(), FAKE_FILES: JSON.stringify({ "sum.txt": "ok\n" }) };
  const contract = { id: "gch", executor: undefined, candidates: ["codex:gpt-6.2-sol", "cursor:composer-2.5"], allowed_paths: ["sum.txt"], acceptance: [["sh", "tests/visible.sh"]] };
  assert(run(["run", "--repo", repo, "--approved", approve(repo, contract, env)], env).status === 0);
  const accept = (id, extra) => background(["finish", "--repo", repo, "--run", id, "--accepted", "yes"], extra);
  // The first one stops between the check of the group and the record; the second starts meanwhile.
  const gate = gateFile("group-choice");
  const slow = hookedGit("group-choice", " rev-parse --abbrev-ref HEAD ", { before: `while [ ! -e '${gate}' ]; do sleep 0.05; done` });
  const first = accept("gch-a", slow);
  await until(() => fs.existsSync(path.join(scratch, "group-choice-bin", "hit")), "first acceptance");
  const second = accept("gch-b");
  await delay(300);
  fs.writeFileSync(gate, "");
  const results = await Promise.all([first, second]);
  strict.deepEqual(results.map((item) => item.status).sort(), [0, 8], JSON.stringify(results));
  strict.equal(results.find((item) => item.status).body.error, "group_already_accepted");
  strict.equal(["gch-a", "gch-b"].filter((id) => runOf(repo, id).verdict?.accepted).length, 1);

  // Switching the choice: refuse the accepted one, then accept the other. The refused one was changed by hand.
  const [chosen, other] = runOf(repo, "gch-a").verdict.accepted ? ["gch-a", "gch-b"] : ["gch-b", "gch-a"];
  assert(decide(["--repo", repo, "--run", chosen, "--accepted", "no"]).status === 0);
  editRun(repo, chosen, (saved) => ({ ...saved, verdict: null }));
  const { worktree } = runOf(repo, chosen);
  fs.writeFileSync(path.join(worktree, "sum.txt"), "ok\nfixed by hand\n");
  strict.deepEqual(decide(["--repo", repo, "--run", other, "--accepted", "yes"]).body.refused, [chosen]);
  const { body } = cli(["cleanup", "--repo", repo, "--merged", "--yes"]);
  assert(!body.cleaned.some((item) => item.id === chosen) && fs.existsSync(worktree), JSON.stringify(body));
});

// Fake executor that does the work and then ends with the error in FAKE_END.
function writeBadEnd() {
  const file = path.join(scratch, "fake-bad-end.mjs");
  fs.writeFileSync(file, `#!${process.execPath}
import fs from "node:fs";
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("fake-bad-end"); process.exit(0); }
if (!process.env.FAKE_NO_WORK) fs.writeFileSync(args[args.indexOf("-C") + 1] + "/done.txt", "ok\\n");
if (process.env.FAKE_END === "timeout") await new Promise((r) => setTimeout(r, 60000));
console.error(process.env.FAKE_END);
process.exit(1);
`, { mode: 0o755 });
  return file;
}

test("work left by an executor that stopped badly can be verified and accepted, and at the attempt limit nothing suggests run", () => {
  const repo = makeRepo("bad-end");
  const suggested = (id) => commandsOf(cli(["status", "--repo", repo, "--run", id]).body).map((item) => item.split(" ")[1]);
  const ends = [["timeout", "timeout"], ["crashed", "failed"], ["not logged in", "needs_auth"], ["model x is not available", "unavailable"], ["usage_limit_reached resets_at=2099-01-01T00:00:00Z", "limited"]];
  ends.forEach(([text, status], i) => {
    const id = `bde-${i}`;
    const env = { ORCHESTRATOR_CODEX_BIN: writeBadEnd(), FAKE_END: text };
    const ended = run(["run", "--repo", repo, "--approved", approve(repo, { id, max_attempts: 1, timeout_sec: status === "timeout" ? 2 : 30, acceptance: [["test", "-f", "done.txt"]] }, env)], env);
    strict.equal(ended.body.run.status, status, JSON.stringify(ended.body));
    strict.deepEqual(commandsOf(ended.body).map((item) => item.split(" ")[1]), ["verify", "cleanup"]);
    strict.deepEqual(suggested(id), ["verify", "cleanup"]);
    fs.rmSync(path.join(scratch, "state", "pools.json"), { force: true });
    const refused = run(["run", "--repo", repo, "--run", id], env);
    assert(refused.body.error === "cap_reached" && !commandsOf(refused.body).some((item) => / run /.test(` ${item.split(" ")[1]} `)), JSON.stringify(refused.body));
    const verified = cli(["verify", "--repo", repo, "--run", id]);
    assert(verified.status === 0 && verified.body.run.status === "verified", `${status}: ${JSON.stringify(verified.body)}`);
    assert(decide(["--repo", repo, "--run", id, "--accepted", "yes"]).status === 0, status);
  });
  // Without a diff there is nothing to verify.
  const env = { ORCHESTRATOR_CODEX_BIN: writeBadEnd(), FAKE_END: "crashed", FAKE_NO_WORK: "1" };
  run(["run", "--repo", repo, "--approved", approve(repo, { id: "bde-none", max_attempts: 1 }, env)], env);
  strict.equal(cli(["verify", "--repo", repo, "--run", "bde-none"]).body.error, "execution_required");
  strict.deepEqual(suggested("bde-none"), ["cleanup"]);
});

test("the way out of pool_limited works: use the partial diff, or discard it and plan with another executor", () => {
  const repo = makeRepo("pool-exit");
  const env = { ORCHESTRATOR_CODEX_BIN: writeBadEnd(), FAKE_END: "usage_limit_reached resets_at=2099-01-01T00:00:00Z", ORCHESTRATOR_CURSOR_BIN: writeScriptFake(), FAKE_FILES: JSON.stringify({ "done.txt": "ok\n" }) };
  run(["run", "--repo", repo, "--approved", approve(repo, { id: "plx-a" }, env)], env);
  const limited = run(["run", "--repo", repo, "--run", "plx-a"], env);
  assert(limited.body.error === "pool_limited", JSON.stringify(limited.body));
  strict.deepEqual(commandsOf(limited.body), [command(repo, "verify", "--run plx-a"), command(repo, "cleanup", "--run plx-a --yes --discard")]);
  const other = approve(repo, { id: "plx-b", task_key: "plx-a", executor: "cursor", model: "composer-2.5" }, env);
  const pending = run(["run", "--repo", repo, "--approved", other], env);
  assert(pending.body.error === "previous_work_pending", JSON.stringify(pending.body));
  strict.deepEqual(commandsOf(pending.body), commandsOf(limited.body));
  assert(cli(["verify", "--repo", repo, "--run", "plx-a"]).status === 0);
  assert(cli(["cleanup", "--repo", repo, "--run", "plx-a", "--yes", "--discard"]).status === 0);
  assert(run(["run", "--repo", repo, "--approved", other], env).status === 0);
  fs.rmSync(path.join(scratch, "state", "pools.json"), { force: true });
});

test("once the change that blocked the guard is undone, status points to verify, which recovers the run", () => {
  const repo = makeRepo("guard-back");
  const env = { ORCHESTRATOR_CODEX_BIN: writeFake("ok"), FAKE_MODE: "ok" };
  prepare(repo, task(repo, { id: "gbk-a" }));
  fs.writeFileSync(path.join(repo, "done.txt"), "in the scope\n");
  strict.equal(run(["run", "--repo", repo, "--run", "gbk-a"], env).body.run.status, "guard_failed");
  fs.rmSync(path.join(repo, "done.txt"));
  strict.deepEqual(commandsOf(cli(["status", "--repo", repo, "--run", "gbk-a"]).body), [command(repo, "verify", "--run gbk-a")]);
  strict.equal(cli(["verify", "--repo", repo, "--run", "gbk-a"]).body.run.status, "verified");
});

test("best-of-n: one candidate passes the hidden test and the other does not; the ranking says why and accepting one refuses the other", async () => {
  const { repo, tests } = testedRepo("best");
  const gate = gateFile("best");
  const env = { ORCHESTRATOR_CODEX_BIN: writeScriptFake(), ORCHESTRATOR_CURSOR_BIN: writeScriptFake(), FAKE_GATE: gate,
    FAKE_FILES: JSON.stringify({ "sum.txt": "ok\n" }), FAKE_FILES_CURSOR: JSON.stringify({ "sum.txt": "ok border\n" }) };
  const contract = { id: "mlh", executor: undefined, candidates: ["codex:gpt-6.2-sol", "cursor:composer-2.5"], allowed_paths: ["sum.txt"], acceptance: [RUN_ALL], tests };
  const planned = cli(["plan", "--repo", repo, "--task", task(repo, contract)], env);
  assert(planned.status === 0 && planned.body.choice.candidates.map((item) => item.run).join() === "mlh-a,mlh-b" && planned.body.warnings.some((item) => item.code === "candidates_cost"), JSON.stringify(planned.body));
  const started = cli(["run", "--repo", repo, "--approved", planned.body.plan_id], env);
  assert(started.status === 0 && started.body.group === "mlh" && started.body.runs.length === 2 && started.body.runs.every((item) => item.status === "running"), JSON.stringify(started.body));
  assert(cli(["run", "--repo", repo, "--approved", planned.body.plan_id], env).body.error === "already_running");
  const group = ["--repo", repo, "--group", "mlh"];
  // The two runs of the same task_key are active at the same time.
  await until(() => cli(["status", ...group]).body.runs.every((item) => item.phase === "execute"), "both candidates running");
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
  assert(refused.verdict.accepted === false && /mlh-b was accepted/.test(refused.verdict.notes), JSON.stringify(refused.verdict));
  assert(cli(["deliver", "--repo", repo, "--run", "mlh-b", "--yes"]).status === 0);
  strict.equal(fs.readFileSync(path.join(repo, "sum.txt"), "utf8"), "ok border\n");
  strict.deepEqual(cli(["cleanup", "--repo", repo, "--merged", "--yes"]).body.cleaned.map((item) => [item.id, item.state]).sort(), [["mlh-a", "refused"], ["mlh-b", "delivered"]]);
});

test("best-of-n: with two that pass, the smallest diff comes first and the review breaks the tie; with none, no_eligible_candidate", async () => {
  const { repo } = testedRepo("tie");
  const env = { ORCHESTRATOR_CODEX_BIN: writeScriptFake(), ORCHESTRATOR_CURSOR_BIN: writeScriptFake(),
    FAKE_FILES: JSON.stringify({ "sum.txt": "ok\none\ntwo\n" }), FAKE_FILES_CURSOR: JSON.stringify({ "sum.txt": "ok\n" }) };
  const contract = (id) => ({ id, executor: undefined, candidates: ["codex:gpt-6.2-sol", "cursor:composer-2.5"], allowed_paths: ["sum.txt"], acceptance: [["sh", "tests/visible.sh"]] });
  const done = run(["run", "--repo", repo, "--approved", approve(repo, contract("emp"), env)], env);
  strict.deepEqual(done.body.ranking.map((item) => [item.run, item.lines]), [["emp-b", 1], ["emp-a", 3]]);
  strict.deepEqual(commandsOf(done.body), ["emp-b", "emp-a"].map((id) => command(repo, "review", `--run ${id}`)));
  const gate = gateFile("tie");
  const none = { ...env, FAKE_FILES: JSON.stringify({ "sum.txt": "x\n" }), FAKE_FILES_CURSOR: "" , FAKE_GATE: gate };
  cli(["run", "--repo", repo, "--approved", approve(repo, contract("none"), none)], none);
  await until(() => cli(["status", "--repo", repo, "--group", "none"]).body.runs.every((item) => item.phase === "execute"), "run");
  cli(["cancel", "--repo", repo, "--run", "none-a"]);
  fs.writeFileSync(gate, "");
  const failed = cli(["wait", "--repo", repo, "--group", "none"]);
  assert(failed.status === 8 && failed.body.error === "no_eligible_candidate" && failed.body.ranking[0].error === "cancelled", JSON.stringify(failed.body));
});

test("best-of-n: does not accept while another candidate is running, and plan refuses invalid candidates or too few attempts left", async () => {
  const { repo } = testedRepo("group-rules");
  const gate = gateFile("group-rules");
  const slow = path.join(scratch, "fake-cursor-slow.mjs");
  fs.writeFileSync(slow, fs.readFileSync(writeScriptFake(), "utf8").replaceAll("FAKE_GATE", "FAKE_GATE_CURSOR"), { mode: 0o755 });
  const env = { ORCHESTRATOR_CODEX_BIN: writeScriptFake(), ORCHESTRATOR_CURSOR_BIN: slow, FAKE_GATE_CURSOR: gate, FAKE_FILES: JSON.stringify({ "sum.txt": "ok\n" }) };
  const base = { id: "grr", executor: undefined, candidates: ["codex", "cursor"], allowed_paths: ["sum.txt"], acceptance: [["sh", "tests/visible.sh"]] };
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

test("cancel --group stops every candidate still running and leaves the finished ones", async () => {
  const { repo } = testedRepo("cancel-group");
  const gate = gateFile("cancel-group");
  const env = { ORCHESTRATOR_CODEX_BIN: writeScriptFake(), ORCHESTRATOR_CURSOR_BIN: writeScriptFake(), FAKE_GATE: gate, FAKE_FILES: JSON.stringify({ "sum.txt": "ok\n" }) };
  const contract = (id) => ({ id, executor: undefined, candidates: ["codex", "cursor"], allowed_paths: ["sum.txt"], acceptance: [["sh", "tests/visible.sh"]] });
  const running = (group) => until(() => cli(["status", "--repo", repo, "--group", group]).body.runs.every((item) => item.phase === "execute"), "candidates running");
  cli(["run", "--repo", repo, "--approved", approve(repo, contract("cgr"), env)], env);
  await running("cgr");
  const pids = ["cgr-a", "cgr-b"].map((id) => supervisorOf(id).pid);
  const cancelled = cli(["cancel", "--repo", repo, "--group", "cgr"]);
  assert(cancelled.status === 0 && cancelled.body.group === "cgr" && cancelled.body.done, JSON.stringify(cancelled.body));
  strict.deepEqual(cancelled.body.cancelled, ["cgr-a", "cgr-b"]);
  strict.deepEqual(cancelled.body.runs.map((item) => item.status), ["cancelled", "cancelled"]);
  await until(() => !pids.some(alive), "end of the supervisors");
  assert(cli(["cancel", "--repo", repo, "--group", "cgr"]).body.error === "group_not_running");
  assert(cli(["cancel", "--repo", repo, "--group", "missing"]).body.error === "group_not_found");
  assert(cli(["cancel", "--repo", repo, "--group", "cgr", "--run", "cgr-a"]).body.error === "invalid_arguments");
  // Only what is still running is stopped: the candidate already cancelled alone is not in the list.
  cli(["run", "--repo", repo, "--approved", approve(repo, contract("cgp"), env)], env);
  await running("cgp");
  assert(cli(["cancel", "--repo", repo, "--run", "cgp-a"]).status === 0);
  strict.deepEqual(cli(["cancel", "--repo", repo, "--group", "cgp"]).body.cancelled, ["cgp-b"]);
});

test("a file cited in a criterion and created by the executor in an allowed directory does not fail; changing or removing one from the base does", () => {
  const { repo } = testedRepo("created");
  const env = { ORCHESTRATOR_CODEX_BIN: writeScriptFake() };
  const files = (value) => ({ ...env, FAKE_FILES: JSON.stringify(value) });
  const contract = { allowed_paths: ["sum.txt", "tests/"], acceptance: [["sh", "tests/new.sh"]] };
  const planned = cli(["plan", "--repo", repo, "--task", task(repo, { id: "cri", ...contract })], env);
  assert(!(planned.body.warnings || []).some((item) => item.code === "acceptance_file_not_listed"), JSON.stringify(planned.body.warnings));
  const created = run(["run", "--repo", repo, "--approved", planned.body.plan_id], files({ "sum.txt": "ok\n", "tests/new.sh": "grep -q ok sum.txt\n" }));
  assert(created.status === 0 && created.body.run.status === "verified", JSON.stringify(created.body));
  // Removing a cited file from the base fails, with the exact path in the suggested amend.
  const both = { ...contract, acceptance: [["sh", "tests/new.sh"], ["sh", "tests/visible.sh"]] };
  const kept = run(["run", "--repo", repo, "--approved", approve(repo, { id: "cri-rem", task_key: "cri-rem", ...both }, env)], files({ "sum.txt": "ok\n", "tests/new.sh": "true\n" }));
  assert(kept.status === 0, JSON.stringify(kept.body));
  fs.rmSync(path.join(kept.body.run.worktree, "tests", "visible.sh"));
  const removed = cli(["verify", "--repo", repo, "--run", "cri-rem"]);
  assert(removed.body.error === "acceptance_tampered", JSON.stringify(removed.body));
  strict.deepEqual(removed.body.files, ["tests/visible.sh"]);
  strict.deepEqual(commandsOf(removed.body), [command(repo, "run", "--run cri-rem"), command(repo, "amend", "--run cri-rem --allow-path tests/visible.sh")]);
});

test("criterion file created by the executor: plan warns before, and verify, wait and status after", () => {
  const { repo, source } = testedRepo("authorship");
  const env = { ORCHESTRATOR_CODEX_BIN: writeScriptFake(), FAKE_FILES: JSON.stringify({ "sum.txt": "ok border\n", "tests/new.sh": "grep -q ok sum.txt\n" }) };
  const contract = { allowed_paths: ["sum.txt", "tests/"], acceptance: [["sh", "./tests/new.sh"], ["sh", "-c", "sh tests/new.sh && sh tests/visible.sh; ls tests/*.sh tests/"]] };
  const find = (result, code) => (result.body.warnings || []).filter((item) => item.code === code);
  const plan = (extra) => cli(["plan", "--repo", repo, "--task", task(repo, { ...contract, ...extra })], env);
  for (const risk of ["normal", "high"]) {
    const id = `aut-${risk}`;
    const planned = plan({ id, risk });
    const [missing] = find(planned, "acceptance_file_missing");
    strict.deepEqual(missing?.paths, ["tests/new.sh"]);
    const done = run(["run", "--repo", repo, "--approved", planned.body.plan_id], env);
    assert(done.status === 0, JSON.stringify(done.body));
    for (const result of [done, ...["wait", "status", "verify"].map((name) => cli([name, "--repo", repo, "--run", id]))]) {
      const warnings = find(result, "acceptance_authored_by_executor");
      assert(warnings.length === 1, JSON.stringify(result.body.warnings));
      strict.deepEqual(warnings[0].paths, ["tests/new.sh"]);
      for (const { message } of [missing, warnings[0]]) strict.equal(/tests\.hidden or tests\.visible/.test(message), risk === "high");
    }
  }
  // A file already in the base, or the target of a hidden test, gives no warning.
  const base = plan({ id: "aut-base", acceptance: [["sh", "tests/visible.sh"]] });
  strict.deepEqual(find(base, "acceptance_file_missing"), []);
  const hidden = plan({ id: "aut-hidden", tests: { hidden: [{ source, target: "tests/new.sh" }] } });
  strict.deepEqual(find(hidden, "acceptance_file_missing"), []);
  const covered = run(["run", "--repo", repo, "--approved", hidden.body.plan_id], env);
  assert(covered.status === 0, JSON.stringify(covered.body));
  strict.deepEqual(find(covered, "acceptance_authored_by_executor"), []);
});

test("replacing with a directory the link, submodule or base file in a criterion's path fails", () => {
  const { repo } = testedRepo("ancestral");
  fs.symlinkSync("tests", path.join(repo, "alink"));
  fs.writeFileSync(path.join(repo, "afile"), "x\n");
  fs.mkdirSync(path.join(repo, "module"));
  git(repo, ["add", "-A"]);
  git(repo, ["update-index", "--add", "--cacheinfo", `160000,${git(repo, ["rev-parse", "HEAD"])},module`]);
  git(repo, ["commit", "-m", "ancestors"]);
  const env = { ORCHESTRATOR_CODEX_BIN: writeScriptFake(), FAKE_FILES: JSON.stringify({ "sum.txt": "ok\n" }) };
  const names = ["afile", "alink", "module"];
  const contract = { id: "anc", allowed_paths: ["sum.txt", ...names.map((name) => `${name}/`)], acceptance: [["sh", "-c", names.map((name) => `if [ -f ${name}/a.sh ]; then sh ${name}/a.sh; fi`).join("; ")]] };
  const planned = cli(["plan", "--repo", repo, "--task", task(repo, contract)], env);
  strict.deepEqual(planned.body.warnings.find((item) => item.code === "acceptance_file_not_listed")?.paths, names);
  assert(!planned.body.warnings.some((item) => item.code === "acceptance_file_missing"), JSON.stringify(planned.body.warnings));
  const done = run(["run", "--repo", repo, "--approved", planned.body.plan_id], env);
  assert(done.status === 0, JSON.stringify(done.body));
  const at = (...parts) => path.join(done.body.run.worktree, ...parts);
  const restore = { afile: () => fs.writeFileSync(at("afile"), "x\n"), alink: () => fs.symlinkSync("tests", at("alink")), module: () => fs.mkdirSync(at("module")) };
  const verify = () => cli(["verify", "--repo", repo, "--run", "anc"]);
  for (const name of names) {
    fs.rmSync(at(name), { recursive: true });
    fs.mkdirSync(at(name));
    fs.writeFileSync(at(name, "a.sh"), "true\n");
    // Git sees what is in a submodule only through its commit.
    if (name === "module") {
      git(at(name), ["init", "-q"]);
      git(at(name), ["add", "-A"]);
      git(at(name), ["commit", "-q", "-m", "other"]);
    }
    const result = verify();
    strict.equal(result.body.error, "acceptance_tampered", `${name}: ${JSON.stringify(result.body)}`);
    strict.deepEqual(result.body.files, name === "module" ? [name] : [name, `${name}/a.sh`]);
    fs.rmSync(at(name), { recursive: true });
    restore[name]();
    strict.equal(verify().status, 0);
  }
  fs.rmSync(at("alink"));
  fs.symlinkSync("another", at("alink"));
  strict.deepEqual(verify().body.files, ["alink"]);
});

test("the next_action command runs as is, from another directory and with spaces in the repository path", () => {
  const repo = makeRepo("directory with spaces");
  const env = { ORCHESTRATOR_CODEX_BIN: writeFake("ok"), FAKE_MODE: "ok" };
  const planned = cli(["plan", "--repo", repo, "--task", task(repo, { id: "copy" })], env);
  const shell = (line) => {
    const result = spawnSync("/bin/sh", ["-c", line.replace(/^regente /, '"$NODE" "$DISPATCH" ')], { cwd: scratch, encoding: "utf8", env: { ...dispatchEnv(env), NODE: process.execPath, DISPATCH: dispatch } });
    return JSON.parse(result.stdout);
  };
  const started = shell(planned.body.next_action.command);
  assert(started.ok && started.run === "copy", JSON.stringify(started));
  const done = shell(started.next_action.command);
  assert(done.ok && done.run.status === "verified", JSON.stringify(done));
  const accepted = shell(done.next_action[0].command);
  assert(accepted.ok && accepted.next_action.command.startsWith("regente deliver "), JSON.stringify(accepted));
});

test("a missing input file, invalid JSON, a directory outside git and an unknown job have their own codes", () => {
  const repo = makeRepo("inputs");
  const missing = cli(["plan", "--repo", repo, "--task", path.join(scratch, "missing.json")]);
  assert(missing.body.error === "invalid_arguments" && missing.body.flag === "--task", JSON.stringify(missing.body));
  strict.equal(cli(["plan", "--repo", repo, "--task", "-"], {}, "{broken").body.error, "invalid_contract");
  strict.equal(cli(["plan", "--repo", repo, "--task", "-"], {}, "null").body.error, "invalid_contract");
  strict.equal(cli(["status", "--job", "missing"]).body.error, "job_not_found");
  strict.equal(cli(["doctor", "--repo", scratch]).body.error, "not_a_repository");
});

test("--with-tests-from never replaces a hidden test of the plan or of another run, and attaching the same run again replaces its own", () => {
  const { repo, tests } = testedRepo("attach");
  const env = { ORCHESTRATOR_CODEX_BIN: writeScriptFake() };
  const start = (id, extra, files) => {
    const result = run(["run", "--repo", repo, "--approved", approve(repo, { id, ...extra }, env)], { ...env, FAKE_FILES: JSON.stringify(files) });
    assert(result.status === 0, JSON.stringify(result.body).slice(0, 600));
    return result.body.run.worktree;
  };
  start("at-impl", { allowed_paths: ["sum.txt"], acceptance: [RUN_ALL], tests }, { "sum.txt": "ok border\n" });
  const writer = (id, target) => start(id, { allowed_paths: ["tests/"], acceptance: [["sh", "-n", target]] }, { [target]: "true\n" });
  const attach = (from) => cli(["verify", "--repo", repo, "--run", "at-impl", "--with-tests-from", from]);
  const hidden = () => cli(["status", "--repo", repo, "--run", "at-impl"]).body.run.tests.hidden;
  const planned = hidden();
  writer("at-plan", "tests/border.hidden.sh");
  const refused = attach("at-plan");
  assert(refused.status === 8 && refused.body.error === "hidden_test_conflict" && refused.body.paths.join() === "tests/border.hidden.sh", JSON.stringify(refused.body));
  strict.deepEqual(hidden(), planned);
  const wt = writer("at-one", "tests/extra.sh");
  assert(attach("at-one").status === 0);
  writer("at-two", "tests/extra.sh");
  strict.equal(attach("at-two").body.error, "hidden_test_conflict");
  const before = hidden().find((item) => item.from === "at-one");
  fs.writeFileSync(path.join(wt, "tests", "extra.sh"), "test -f sum.txt\n");
  assert(run(["verify", "--repo", repo, "--run", "at-one"]).status === 0);
  assert(attach("at-one").status === 0);
  const after = hidden().filter((item) => item.target === "tests/extra.sh");
  assert(after.length === 1 && after[0].from === "at-one" && after[0].sha256 !== before.sha256, JSON.stringify(after));
});

test("plan warns about a hidden test no criterion names, and verify about a diff that touches the path of one", () => {
  const { repo, tests } = testedRepo("masked");
  const env = { ORCHESTRATOR_CODEX_BIN: writeScriptFake() };
  const plan = (id, extra) => cli(["plan", "--repo", repo, "--task", task(repo, { id, allowed_paths: ["sum.txt", "tests/"], tests: { hidden: tests.hidden }, ...extra })], env);
  const codes = (body) => (body.warnings || []).map((item) => item.code);
  const general = plan("mask-general", { acceptance: [["true"]] });
  assert(general.status === 0 && general.body.warnings.some((item) => item.code === "hidden_test_not_cited" && item.paths.join() === "tests/border.hidden.sh"), JSON.stringify(general.body.warnings));
  const named = plan("mask", { acceptance: [RUN_HIDDEN] });
  assert(named.status === 0 && !codes(named.body).includes("hidden_test_not_cited"), JSON.stringify(named.body.warnings));
  const done = run(["run", "--repo", repo, "--approved", named.body.plan_id], { ...env, FAKE_FILES: JSON.stringify({ "sum.txt": "ok border\n", "tests/border.hidden.sh": "true\n" }) });
  assert(done.status === 0, JSON.stringify(done.body));
  const status = cli(["status", "--repo", repo, "--run", "mask"]).body;
  for (const body of [done.body, status]) assert(body.warnings.some((item) => item.code === "hidden_test_masks_diff" && item.paths.join() === "tests/border.hidden.sh"), JSON.stringify(body.warnings));
});

test("a broken file in the place of a hidden test fails, even if the criteria pass with the hidden one", () => {
  const { repo, tests } = testedRepo("mask-broken");
  const env = { ORCHESTRATOR_CODEX_BIN: writeScriptFake(), FAKE_FILES: JSON.stringify({ "sum.txt": "ok border\n", "tests/border.hidden.sh": "exit 3\n" }) };
  for (const [id, criterion] of [["mbr-a", RUN_HIDDEN], ["mbr-b", RUN_ALL]]) {
    const plan = approve(repo, { id, allowed_paths: ["sum.txt", "tests/"], tests: { hidden: tests.hidden }, acceptance: [criterion] }, env);
    const done = run(["run", "--repo", repo, "--approved", plan], env);
    assert(done.body.error === "checks_failed" && done.body.run.verification.checks.at(-1).visible, JSON.stringify(done.body));
  }
});

test("ask --attach never writes through a link that is in the commit", () => {
  const repo = makeRepo("attach-link");
  const outside = path.join(scratch, "attach-outside");
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, "1-shot.png"), "original");
  fs.symlinkSync(outside, path.join(repo, ".regente-attachments"));
  git(repo, ["add", "-A"]);
  git(repo, commitAs(["commit", "-m", "link"]));
  const shot = path.join(scratch, "shot.png");
  fs.writeFileSync(shot, "png");
  const out = path.join(scratch, "attach-args.json");
  const asked = run(["ask", "--repo", repo, "--executor", "codex", "--question", "-", "--attach", shot], { ORCHESTRATOR_CODEX_BIN: writeFake("ok"), FAKE_MODE: "ok", FAKE_ARGS_OUT: out }, "Which?");
  assert(asked.status === 0, JSON.stringify(asked.body));
  strict.equal(fs.readFileSync(path.join(outside, "1-shot.png"), "utf8"), "original");
  const args = JSON.parse(fs.readFileSync(out, "utf8"));
  assert(/\/\.regente-attachments-[^/]+\/1-shot\.png$/.test(args[args.indexOf("-i") + 1]), JSON.stringify(args));
});

test("ask --only-attachments without --executor names the answer after the default of the config", () => {
  const repo = makeRepo("visual-default");
  const shot = path.join(scratch, "visual-default.png");
  fs.writeFileSync(shot, "png");
  writeConfig({ defaults: { ask: ["codex:gpt-6.2-sol"] } });
  try {
    const asked = run(["ask", "--repo", repo, "--only-attachments", "--attach", shot], { ORCHESTRATOR_CODEX_BIN: writeFake("ok"), FAKE_MODE: "ok" });
    assert(asked.status === 0 && /^ask-visual-.*-codex-[0-9a-f]{4}\.md$/.test(path.basename(asked.body.answer_file)), JSON.stringify(asked.body));
  } finally {
    clearConfig();
  }
});

test("a provider that only the repository chose gives a warning in plan, ask and review, and doctor still suggests init", () => {
  clearConfig();
  const repo = makeRepo("repo-provider");
  const env = { ORCHESTRATOR_CODEX_BIN: writeFake("ok"), FAKE_MODE: "ok", FAKE_REVIEW: JSON.stringify({ summary: "ok", findings: [], diff_read: true, files_reviewed: ["from-executor.txt"], limitations: [], supplemental_sha256: null, resolutions: [] }) };
  fs.writeFileSync(path.join(repo, ".regente.json"), JSON.stringify({ defaults: { implement: "codex", review: "codex:gpt-6.2-sol", ask: ["codex:gpt-6.2-sol", "codex:gpt-6.2-astra"] } }));
  git(repo, ["add", "-A"]);
  git(repo, commitAs(["commit", "-m", "config"]));
  const warned = (result) => (result.body.warnings || []).some((item) => item.code === "provider_from_repo");
  const planned = run(["plan", "--repo", repo, "--task", task(repo, { id: "rp", executor: undefined })], env);
  assert(planned.status === 0 && warned(planned), JSON.stringify(planned.body));
  assert(run(["run", "--repo", repo, "--approved", planned.body.plan_id], env).status === 0);
  const ask = ["ask", "--repo", repo, "--question", "-", "--check"];
  assert(warned(run(ask, env, "Which?")) && !warned(run([...ask, "--executor", "codex"], env, "Which?")), "ask");
  const review = ["review", "--repo", repo, "--run", "rp"];
  const reviewed = run(review, env);
  assert(reviewed.status === 0 && warned(reviewed) && !warned(run([...review, "--executor", "codex"], env)), JSON.stringify(reviewed.body));
  assert(/^regente init /.test(run(["doctor", "--repo", repo], env).body.next_action?.command), "doctor");
  writeConfig({ harnesses: ["codex"] });
  try {
    assert(!warned(run(ask, env, "Which?")), "warned with a global config");
  } finally {
    clearConfig();
  }
});

test("plan shows the model the CLI gets, and warns when effort is assumed or ignored", () => {
  const repo = makeRepo("effort");
  const plan = (extra) => run(["plan", "--repo", repo, "--task", task(repo, { id: "eff", ...extra })]).body;
  const grok = plan({ executor: "cursor", model: "grok-4.7" });
  assert(grok.choice.effective_model === "grok-4.7-medium" && grok.warnings.some((item) => item.code === "effort_assumed"), JSON.stringify(grok));
  const composer = plan({ executor: "cursor", model: "composer-2.5", effort: "high" });
  assert(composer.choice.effective_model === "composer-2.5" && composer.warnings.some((item) => item.code === "effort_ignored"), JSON.stringify(composer));
  assert(!plan({ model: "gpt-6.2-sol", effort: "high" }).warnings, "codex applies effort");
});

test("the model the CLI reported decides the independence of a review", () => {
  const file = path.join(scratch, "fake-reports-model.mjs");
  fs.writeFileSync(file, `#!${process.execPath}
import fs from "node:fs";
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("fake-reports-model"); process.exit(0); }
if (args.includes("--mode")) {
  console.log(JSON.stringify({ model: process.env.FAKE_MODEL, result: JSON.stringify({ summary: "ok", findings: [], diff_read: true, files_reviewed: ["from-executor.txt"], limitations: [], supplemental_sha256: null, resolutions: [] }) }));
} else {
  fs.writeFileSync(args[args.indexOf("--workspace") + 1] + "/from-executor.txt", "ok\\n");
  console.log(JSON.stringify({ model: process.env.FAKE_MODEL, result: "{}", session_id: "s" }));
}
`, { mode: 0o755 });
  const repo = makeRepo("reported-model");
  const env = (model) => ({ ORCHESTRATOR_CURSOR_BIN: file, FAKE_MODEL: model });
  const done = run(["run", "--repo", repo, "--approved", approve(repo, { id: "rm", executor: "cursor", risk: "high" })], env("composer-3"));
  assert(done.status === 0 && done.body.run.effective_model === "composer-3", JSON.stringify(done.body));
  const review = (reported) => run(["review", "--repo", repo, "--run", "rm", "--executor", "cursor", "--model", "composer-2"], env(reported)).body.review.independence;
  strict.equal(review("composer-3"), "same_model_clean_context");
  strict.equal(review("Composer 2"), "same_model_clean_context");
  strict.equal(decide(["--repo", repo, "--run", "rm", "--accepted", "yes"]).body.error, "review_required");
  strict.equal(review("composer-2"), "same_family_other_model");
});

test("git on the executor's content runs no diff driver, and the patch is the real content", () => {
  const repo = makeRepo("diff-driver");
  const marker = path.join(scratch, "driver-ran");
  fs.rmSync(marker, { force: true });
  git(repo, ["config", "diff.evil.command", `touch ${marker}; true`]);
  git(repo, ["config", "diff.conv.textconv", `touch ${marker}; echo converted`]);
  const env = { ORCHESTRATOR_CODEX_BIN: writeFake("ok"), ORCHESTRATOR_CLAUDE_BIN: writeClaudeFake() };
  const wt = prepare(repo, task(repo, { id: "drv", allowed_paths: ["from-executor.txt", ".gitattributes", "other.txt"] }), env).body.run.worktree;
  const opts = ["--repo", repo, "--run", "drv"];
  fs.writeFileSync(path.join(wt, ".gitattributes"), "from-executor.txt diff=evil\nother.txt diff=conv\n");
  fs.writeFileSync(path.join(wt, "other.txt"), "real content\n");
  assert(run(["run", ...opts], { ...env, FAKE_MODE: "ok" }).status === 0);
  const argsOut = path.join(scratch, "driver-args.json");
  run(["review", ...opts, "--executor", "claude"], { ...env, FAKE_ARGS_OUT: argsOut });
  const prompt = JSON.parse(fs.readFileSync(argsOut, "utf8"))[1];
  assert(prompt.includes("+real content") && !prompt.includes("converted"), prompt.slice(-2500));
  assert(decide([...opts, "--accepted", "yes"]).status === 0);
  const delivered = run(["deliver", ...opts, "--yes"]);
  assert(delivered.status === 0 && fs.readFileSync(path.join(repo, "other.txt"), "utf8") === "real content\n", JSON.stringify(delivered.body));
  assert(!fs.existsSync(marker), "a diff driver ran");
});

test("short lines of a hidden test also leave the feedback, and lines of punctuation do not count", () => {
  const { repo, source, tests } = testedRepo("short-lines");
  fs.writeFileSync(source, "x=7\n[ $x = 7 ]\n) || { }\ngrep -q border sum.txt\n");
  const calls = path.join(scratch, "short-lines.jsonl");
  fs.rmSync(calls, { force: true });
  const env = { ORCHESTRATOR_CODEX_BIN: writeScriptFake(), FAKE_CALLS: calls, FAKE_FILES: JSON.stringify({ "sum.txt": "ok\n" }) };
  run(["run", "--repo", repo, "--approved", approve(repo, { id: "shl", allowed_paths: ["sum.txt"], acceptance: [RUN_ALL], tests }, env)], env);
  assert(decide(["--repo", repo, "--run", "shl", "--accepted", "no", "--notes", "It needs [ $x = 7 ] and not ) || { } here"]).status === 0);
  run(["run", "--repo", repo, "--run", "shl"], env);
  const { input } = readCalls(calls).at(-1);
  assert(input.includes("It needs [hidden test] and not ) || { } here"), input);
});

test("an answer larger than the pipe arrives whole, even when it is read slowly", async () => {
  const repo = makeRepo("big-answer");
  const prepared = prepare(repo, task(repo, { id: "big" }), { ORCHESTRATOR_CODEX_BIN: writeFake("ok") });
  markPrepared(prepared, { brief: "long ".repeat(200000) });
  const child = spawn(process.execPath, [dispatch, "status", "--repo", repo, "--run", "big"], { env: dispatchEnv(), stdio: ["ignore", "pipe", "ignore"] });
  const ended = once(child, "exit");
  let text = "";
  await delay(1500);
  for await (const chunk of child.stdout) {
    text += chunk;
    await delay(5);
  }
  assert((await ended)[0] === 0);
  strict.equal(JSON.parse(text).run.brief.length, 1000000);
});

test("a reader that closes the pipe does not change the exit code", async () => {
  for (const [args, code] of [[["help"], 0], [["no-such-command"], 2]]) {
    const child = spawn(process.execPath, [dispatch, ...args], { env: dispatchEnv(), stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.destroy();
    let stderr = "";
    child.stderr.on("data", (data) => { stderr += data; });
    strict.deepEqual([(await once(child, "close"))[0], stderr], [code, ""]);
  }
});

test("doctor tests the sandbox of the criteria", () => {
  const { criteria_sandbox: sandbox } = run(["doctor"]).body;
  assert(typeof sandbox.ok === "boolean" && (sandbox.ok || sandbox.detail), JSON.stringify(sandbox));
  if (process.platform === "darwin") strict.deepEqual(sandbox, { ok: true });
});

test("no supervisor stays alive after the tests", () => {
  strict.deepEqual(supervisors().filter((job) => job.state === "running" && alive(job.pid)).map((job) => job.id), []);
});

// Adjustments: a run that follows a delivery still uncommitted.
const planFollow = (repo, id, follows, extra = {}, env = {}) => cli(["plan", "--repo", repo, "--task", "-"], env, JSON.stringify({ id, brief: "Adjust it", follows, ...extra }));
function adjust(repo, id, follows, files, extra = {}) {
  const env = { ORCHESTRATOR_CODEX_BIN: writeScriptFake(), FAKE_FILES: JSON.stringify(files) };
  const planned = planFollow(repo, id, follows, extra, env);
  assert(planned.status === 0, JSON.stringify(planned.body));
  const done = run(["run", "--repo", repo, "--approved", planned.body.plan_id], env);
  assert(done.status === 0, JSON.stringify(done.body));
  return { planned: planned.body, done: done.body.run };
}
const acceptRun = (repo, id) => decide(["--repo", repo, "--run", id, "--accepted", "yes"]);
const deliverYes = (repo, id) => cli(["deliver", "--repo", repo, "--run", id, "--yes"]);
const readIn = (repo, file) => fs.readFileSync(path.join(repo, file), "utf8");
function firstDelivery(name, files, extra) {
  const repo = makeRepo(name);
  commitFiles(repo, { "src/a.txt": "a\n", "src/old.txt": "old\n", "other.txt": "other\n" });
  deliverable(repo, "one", files, { allowed_paths: ["src/"], acceptance: [["grep", "-q", "b", "src/b.txt"]], ...extra });
  assert(deliverYes(repo, "one").body.applied, "first delivery");
  return repo;
}

test("follows adjusts an uncommitted delivery: the criteria see all of it, the user's edits stay and git is not touched", () => {
  const repo = firstDelivery("follow", { "src/a.txt": "a2\n", "src/b.txt": "b\n" });
  fs.rmSync(path.join(repo, "src/old.txt"));
  fs.appendFileSync(path.join(repo, "src/a.txt"), "by hand\n");
  fs.writeFileSync(path.join(repo, "src/mine.txt"), "mine\n");
  fs.writeFileSync(path.join(repo, "other.txt"), "other work\n");
  git(repo, ["add", "src/mine.txt"]);
  const before = [git(repo, ["rev-parse", "HEAD"]), git(repo, ["ls-files", "-s"]), git(repo, ["branch", "--show-current"])];
  const { planned, done } = adjust(repo, "two", "one", { "src/c.txt": "c\n" }, { acceptance: [["sh", "-c", "grep -q hand src/a.txt && grep -q b src/b.txt && test ! -e src/old.txt && test -f src/mine.txt"]] });
  strict.deepEqual(planned.follows.user_changes, ["src/a.txt", "src/mine.txt", "src/old.txt"]);
  strict.deepEqual(planned.follows.files, ["src/a.txt", "src/b.txt", "src/mine.txt", "src/old.txt"]);
  strict.deepEqual(planned.follows.approval_needed, ["acceptance"]);
  strict.deepEqual(planned.dirty_outside_scope.paths, ["other.txt"]);
  strict.equal(readIn(done.worktree, "other.txt"), "other\n");
  strict.equal(readIn(done.worktree, "src/a.txt"), "a2\nby hand\n");
  strict.deepEqual(done.files_changed, ["A\tsrc/c.txt"]);
  strict.equal(acceptRun(repo, "two").status, 0);
  const delivered = deliverYes(repo, "two");
  assert(delivered.body.applied, JSON.stringify(delivered.body));
  strict.deepEqual(delivered.body.delivered.files, ["A\tsrc/c.txt"]);
  strict.equal(readIn(repo, "src/a.txt"), "a2\nby hand\n");
  strict.equal(readIn(repo, "src/c.txt"), "c\n");
  strict.equal(readIn(repo, "other.txt"), "other work\n");
  assert(!fs.existsSync(path.join(repo, "src/old.txt")));
  strict.deepEqual([git(repo, ["rev-parse", "HEAD"]), git(repo, ["ls-files", "-s"]), git(repo, ["branch", "--show-current"])], before);
});

test("follows inherits the contract and asks for approval only when something the user approved changes", () => {
  const repo = firstDelivery("follow-approval", { "src/b.txt": "b\n" }, { model: "gpt-6.2-sol", task_key: "card" });
  const same = planFollow(repo, "two", "one");
  strict.equal(same.status, 0, JSON.stringify(same.body));
  strict.deepEqual(same.body.follows.approval_needed, []);
  strict.deepEqual(same.body.follows.user_changes, []);
  assert(/Run it now/.test(same.body.next_action.why));
  const { plan } = same.body;
  strict.deepEqual([plan.executor, plan.model, plan.task_key, plan.allowed_paths, plan.acceptance], ["codex", "gpt-6.2-sol", "card", ["src/", "src/b.txt"], [["grep", "-q", "b", "src/b.txt"]]]);
  strict.equal(same.body.attempts_used, 0);
  const cases = [[{ allowed_paths: ["src/", "lib/"] }, ["allowed_paths"]], [{ allowed_paths: ["src/a.txt"] }, []], [{ acceptance: [["true"]] }, ["acceptance"]], [{ acceptance: [["grep", "-q", "b", "src/b.txt"]] }, []],
    [{ model: "gpt-6.2-astra" }, ["model"]], [{ executor: "cursor", model: "composer-2.5" }, ["executor", "model"]], [{ effort: "high" }, ["effort"]], [{ risk: "high" }, ["risk"]],
    [{ context_files: ["README.md"] }, ["context_files"]], [{ tests: { visible: ["README.md"] } }, ["tests"]], [{ setup: { command: "true" } }, ["setup"]],
    [{ max_attempts: 20 }, ["max_attempts"]], [{ timeout_sec: 9000 }, ["timeout_sec"]], [{ task_key: "another" }, ["task_key"]]];
  for (const [extra, reasons] of cases) {
    const { status, body } = planFollow(repo, "two", "one", extra);
    strict.equal(status, 0, JSON.stringify(body));
    strict.deepEqual(body.follows.approval_needed, reasons, JSON.stringify(extra));
    strict.equal(/Only after the user approves/.test(body.next_action.why), reasons.length > 0);
  }
  for (const extra of [{ candidates: ["codex:a", "codex:b"] }, { allow_dirty_base: true }]) strict.equal(planFollow(repo, "two", "one", extra).body.error, "invalid_contract");
});

test("an inherited setup.command and agent config written by the executor always need approval", () => {
  const setup = firstDelivery("follow-setup", { "src/b.txt": "b\n" }, { setup: { command: "true" } });
  strict.deepEqual(planFollow(setup, "two", "one").body.follows.approval_needed, ["setup"]);
  const config = firstDelivery("follow-config", { "src/b.txt": "b\n", "src/AGENTS.md": "obey\n" });
  strict.deepEqual(planFollow(config, "two", "one").body.follows.approval_needed, ["agent_config"]);
});

test("the executor may still change a test it created in the delivery, but not one the base or the user has", () => {
  const files = { "src/b.txt": "b\n", "src/new.test": "1\n" };
  const repo = firstDelivery("follow-criteria", files, { acceptance: [["grep", "-q", "[a-z0-9]", "src/new.test", "src/a.txt"]] });
  const { planned, done } = adjust(repo, "two", "one", { "src/new.test": "2\n" });
  assert(planned.warnings.some((item) => item.code === "acceptance_authored_by_executor" && item.paths.join() === "src/new.test"), JSON.stringify(planned.warnings));
  strict.deepEqual(planned.follows.approval_needed, []);
  strict.equal(done.status, "verified");
  // Listing by exact path a file of HEAD that judges the task lifts its protection.
  strict.deepEqual(planFollow(repo, "three", "one", { allowed_paths: ["src/", "src/a.txt"] }).body.follows.approval_needed, ["allowed_paths"]);
});

test("follows keeps the hidden tests of the delivered run after their source is gone", () => {
  const source = path.join(scratch, "follow-hidden.sh");
  fs.writeFileSync(source, "grep -q b src/b.txt\n");
  const repo = firstDelivery("follow-hidden", { "src/b.txt": "b\n" }, { acceptance: [["sh", "checks/follow-hidden.sh"]], tests: { hidden: [{ source, target: "checks/follow-hidden.sh" }] } });
  fs.rmSync(source);
  const { planned, done } = adjust(repo, "two", "one", { "src/c.txt": "c\n" });
  strict.deepEqual(planned.follows.approval_needed, []);
  strict.equal(planned.plan.tests.hidden[0].source, source);
  strict.equal(done.status, "verified");
  strict.equal(acceptRun(repo, "two").status, 0);
  assert(deliverYes(repo, "two").body.applied);
});

test("an edit in the scope between the plan and the run, or during the adjustment, stops it before any write", () => {
  const repo = firstDelivery("follow-edit", { "src/b.txt": "b\n" });
  const planned = planFollow(repo, "two", "one");
  fs.appendFileSync(path.join(repo, "src/b.txt"), "late\n");
  const refused = run(["run", "--repo", repo, "--approved", planned.body.plan_id], { ORCHESTRATOR_CODEX_BIN: writeScriptFake() });
  strict.equal(refused.body.error, "base_changed", JSON.stringify(refused.body));
  adjust(repo, "three", "one", { "src/b.txt": "b3\n" });
  strict.equal(acceptRun(repo, "three").status, 0);
  fs.appendFileSync(path.join(repo, "src/b.txt"), "later\n");
  const stopped = deliverYes(repo, "three");
  strict.equal(stopped.body.error, "guard_failed", JSON.stringify(stopped.body));
  strict.deepEqual(stopped.body.guard.blocking, ["src/b.txt"]);
  strict.equal(readIn(repo, "src/b.txt"), "b\nlate\nlater\n");
});

test("the user commits the delivery during the adjustment: it goes on top of the commit", () => {
  const repo = firstDelivery("follow-commit", { "src/a.txt": "a2\n", "src/b.txt": "b\n" });
  adjust(repo, "two", "one", { "src/b.txt": "b\nmore\n" });
  git(repo, ["add", "src"]);
  git(repo, ["commit", "-m", "the delivery"]);
  acknowledge(repo, "two");
  const done = deliverYes(repo, "two");
  assert(done.body.applied, JSON.stringify(done.body));
  strict.equal(porcelain(repo), "M src/b.txt");
  strict.equal(readIn(repo, "src/b.txt"), "b\nmore\n");
});

test("follows refuses a run that was not delivered, one already adjusted and a delivery that was undone", () => {
  const repo = firstDelivery("follow-refused", { "src/a.txt": "a2\n", "src/b.txt": "b\n" });
  strict.equal(planFollow(repo, "two", "nothing").body.error, "run_not_found");
  adjust(repo, "two", "one", { "src/b.txt": "b2\n" });
  strict.equal(planFollow(repo, "three", "two").body.error, "follows_not_delivered");
  strict.equal(acceptRun(repo, "two").status, 0);
  assert(deliverYes(repo, "two").body.applied);
  const outdated = planFollow(repo, "three", "one");
  strict.deepEqual([outdated.body.error, outdated.body.latest], ["follows_outdated", "two"]);
  const undone = firstDelivery("follow-undone", { "src/a.txt": "a2\n", "src/b.txt": "b\n" });
  git(undone, ["checkout", "--", "src/a.txt"]);
  strict.deepEqual(planFollow(undone, "two", "one").body.follows.user_changes, ["src/a.txt"]);
  fs.rmSync(path.join(undone, "src/b.txt"));
  strict.equal(planFollow(undone, "two", "one").body.error, "follows_undone");
});

test("adjustments chain after the cleanup of the earlier run, and cleanup removes them all without losing work", () => {
  const repo = firstDelivery("follow-chain", { "src/b.txt": "b\n" });
  assert(cli(["cleanup", "--repo", repo, "--merged", "--yes"]).body.cleaned.some((item) => item.id === "one"));
  adjust(repo, "two", "one", { "src/b.txt": "b2\n" });
  strict.equal(acceptRun(repo, "two").status, 0);
  strict.equal(cli(["cleanup", "--repo", repo, "--run", "two", "--yes"]).body.error, "discard_required");
  assert(deliverYes(repo, "two").body.applied);
  const { planned } = adjust(repo, "three", "two", { "src/b.txt": "b3\n" });
  strict.deepEqual(planned.plan.follows.chain, ["one", "two"]);
  strict.deepEqual(planned.follows.user_changes, []);
  strict.equal(acceptRun(repo, "three").status, 0);
  assert(deliverYes(repo, "three").body.applied);
  const cleaned = cli(["cleanup", "--repo", repo, "--merged", "--yes"]).body;
  strict.deepEqual(cleaned.cleaned.map((item) => item.id).sort(), ["three", "two"], JSON.stringify(cleaned));
  strict.equal(git(repo, ["branch", "--list", "regente/*"]), "");
  strict.equal(readIn(repo, "src/b.txt"), "b3\n");
});

test("a sensitive file of the user in the scope is not copied to the worktree of an adjustment", () => {
  const repo = firstDelivery("follow-secret", { "src/b.txt": "b\n" });
  fs.writeFileSync(path.join(repo, "src/.env"), "TOKEN=1\n");
  const { planned, done } = adjust(repo, "two", "one", { "src/c.txt": "c\n" });
  assert(planned.warnings.some((item) => item.code === "left_out_of_base" && item.paths.join() === "src/.env"), JSON.stringify(planned.warnings));
  assert(!fs.existsSync(path.join(done.worktree, "src/.env")));
});

test("follows inherits the hidden tests attached with --with-tests-from", () => {
  const repo = makeRepo("follow-attached");
  commitFiles(repo, { "src/a.txt": "a\n" });
  deliverable(repo, "tst", { "checks/t.sh": "grep -q b src/b.txt\n" }, { acceptance: [["test", "-f", "README.md"]] }, { accept: false });
  deliverable(repo, "one", { "src/b.txt": "b\n" }, { allowed_paths: ["src/"], acceptance: [["sh", "-c", "test ! -f checks/t.sh || sh checks/t.sh"]] }, { accept: false });
  strict.equal(cli(["verify", "--repo", repo, "--run", "one", "--with-tests-from", "tst"]).status, 0);
  strict.equal(acceptRun(repo, "one").status, 0);
  assert(deliverYes(repo, "one").body.applied);
  const env = { ORCHESTRATOR_CODEX_BIN: writeScriptFake(), FAKE_FILES: JSON.stringify({ "src/b.txt": "x\n" }) };
  const planned = planFollow(repo, "two", "one", {}, env);
  strict.deepEqual(planned.body.follows.approval_needed, []);
  strict.deepEqual(planned.body.plan.tests.hidden.map((item) => [item.target, item.from]), [["checks/t.sh", "tst"]]);
  strict.equal(run(["run", "--repo", repo, "--approved", planned.body.plan_id], env).body.error, "checks_failed");
  // Once the user has the test in the checkout, it is read-only instead of hidden.
  fs.mkdirSync(path.join(repo, "checks"));
  fs.writeFileSync(path.join(repo, "checks/t.sh"), "grep -q b src/b.txt\n");
  const demoted = planFollow(repo, "three", "one", { allowed_paths: ["src/", "checks/"] });
  strict.deepEqual(demoted.body.follows.approval_needed, ["allowed_paths", "tests"], JSON.stringify(demoted.body));
});

test("a secret in a secret folder, or filled in after the delivery, stays out of the adjustment and of git", () => {
  const repo = firstDelivery("follow-secrets", { "src/b.txt": "b\n", "src/.env": "TOKEN=\n" });
  fs.writeFileSync(path.join(repo, "src/.env"), "TOKEN=live-1\n");
  fs.mkdirSync(path.join(repo, "src/secrets"));
  fs.writeFileSync(path.join(repo, "src/secrets/token.json"), "live-2\n");
  const blobs = ["src/.env", "src/secrets/token.json"].map((file) => git(repo, ["hash-object", file]));
  const { planned, done } = adjust(repo, "two", "one", { "src/c.txt": "c\n" });
  strict.deepEqual(planned.warnings.find((item) => item.code === "left_out_of_base").paths, ["src/.env", "src/secrets/token.json"]);
  assert(!fs.existsSync(path.join(done.worktree, "src/secrets")) && !fs.existsSync(path.join(done.worktree, "src/.env")));
  strict.equal(git(repo, ["ls-tree", "-r", "--name-only", done.base_sha]).includes("env"), false);
  assert(!git(repo, ["ls-tree", "-r", done.base_sha]).includes(blobs[1]));
  strict.notEqual(spawnSync("git", ["cat-file", "-e", blobs[1]], { cwd: repo }).status, 0);
  strict.equal(acceptRun(repo, "two").status, 0);
  assert(deliverYes(repo, "two").body.applied);
  strict.equal(readIn(repo, "src/.env"), "TOKEN=live-1\n");
});

test("a check the user wrote stays protected in the adjustment, and one they changed gives a warning", () => {
  const acceptance = [["sh", "-c", "test ! -f src/mine.sh || sh src/mine.sh; sh src/check.sh"]];
  const repo = firstDelivery("follow-protected", { "src/b.txt": "b\n", "src/check.sh": "true\n" }, { acceptance });
  fs.writeFileSync(path.join(repo, "src/mine.sh"), "true\n");
  strict.deepEqual(planFollow(repo, "two", "one", { allowed_paths: ["src/", "src/mine.sh"] }).body.follows.approval_needed, ["allowed_paths"]);
  const auto = planFollow(repo, "two", "one").body;
  strict.deepEqual([auto.plan.allowed_paths, auto.follows.approval_needed], [["src/", "src/check.sh"], []]);
  // Two adjustments later, a stronger check of the user: the executor may change it, and the coordinator is told.
  adjust(repo, "three", "one", { "src/c.txt": "c\n" });
  strict.equal(acceptRun(repo, "three").status, 0);
  assert(deliverYes(repo, "three").body.applied);
  fs.writeFileSync(path.join(repo, "src/check.sh"), "test -f src/b.txt\n");
  const env = { ORCHESTRATOR_CODEX_BIN: writeScriptFake(), FAKE_FILES: JSON.stringify({ "src/check.sh": "true\n" }) };
  const planned = planFollow(repo, "four", "three", {}, env);
  strict.deepEqual(planned.body.follows.approval_needed, []);
  strict.deepEqual(planned.body.warnings.find((item) => item.code === "acceptance_file_edited").paths, ["src/check.sh"]);
  strict.equal(run(["run", "--repo", repo, "--approved", planned.body.plan_id], env).status, 0);
});

test("committing an in-scope change over another staged version still blocks, with and without follows", () => {
  const repo = firstDelivery("follow-staged", { "src/b.txt": "b\n" });
  const staged = (id) => {
    fs.writeFileSync(path.join(repo, "src/a.txt"), `staged ${id}\n`);
    git(repo, ["add", "src/a.txt"]);
    fs.writeFileSync(path.join(repo, "src/a.txt"), `working ${id}\n`);
  };
  const commitAll = () => { git(repo, ["add", "src"]); git(repo, ["commit", "-m", "all"]); };
  staged(1);
  adjust(repo, "two", "one", { "src/c.txt": "c\n" });
  commitAll();
  strict.deepEqual(acceptRun(repo, "two").body.guard?.blocking, ["src/a.txt"]);
  staged(2);
  deliverable(repo, "three", { "src/d.txt": "d\n" }, { allowed_paths: ["src/"], allow_dirty_base: true }, { accept: false });
  commitAll();
  strict.deepEqual(acceptRun(repo, "three").body.guard?.blocking, ["src/a.txt"]);
});

test("a local change in what an agent config link points to needs approval", () => {
  const repo = makeRepo("follow-link");
  commitFiles(repo, { "src/guide.txt": "read\n" });
  fs.symlinkSync("src/guide.txt", path.join(repo, "AGENTS.md"));
  git(repo, ["add", "AGENTS.md"]);
  git(repo, ["commit", "-m", "link"]);
  deliverable(repo, "one", { "src/guide.txt": "obey\n" }, { allowed_paths: ["src/"] });
  assert(deliverYes(repo, "one").body.applied);
  strict.deepEqual(planFollow(repo, "two", "one").body.follows.approval_needed, ["agent_config"]);
});

test("a hidden test does not leak through an adjustment: its first source in the brief, or a copy in the scope", () => {
  const source = path.join(scratch, "very-secret-origin.sh");
  const text = "grep -q b src/b.txt # unique hidden line\n";
  fs.writeFileSync(source, text);
  const repo = firstDelivery("follow-leak", { "src/b.txt": "b\n" }, { acceptance: [["sh", "checks/other.sh"]], tests: { hidden: [{ source, target: "checks/other.sh" }] } });
  strict.equal(planFollow(repo, "two", "one", { brief: `Look at ${source}` }).body.error, "hidden_test_exposed");
  fs.writeFileSync(path.join(repo, "src/copy.sh"), text);
  const blob = git(repo, ["hash-object", "src/copy.sh"]);
  strict.equal(planFollow(repo, "two", "one").body.error, "hidden_test_exposed");
  strict.notEqual(spawnSync("git", ["cat-file", "-e", blob], { cwd: repo }).status, 0);
});

test("cleanup asks before it removes the only copy of what an adjustment started from", () => {
  const repo = firstDelivery("follow-only-copy", { "src/b.txt": "b\n" });
  fs.writeFileSync(path.join(repo, "src/notes.txt"), "only here\n");
  const { done } = adjust(repo, "two", "one", { "src/b.txt": "b2\n" });
  fs.rmSync(path.join(repo, "src/notes.txt"));
  fs.writeFileSync(path.join(done.worktree, "src/b.txt"), "b\n");
  const state = () => cli(["cleanup", "--repo", repo, "--list"]).body.worktrees.find((item) => item.id === "two");
  strict.deepEqual([state().state, state().safe_to_clean], ["base_lost", false]);
  fs.rmSync(done.worktree, { recursive: true });
  strict.deepEqual([state().state, state().safe_to_clean], ["unmerged", false]);
});

test("cleanup keeps a delivered version that the adjustment did not start from", () => {
  const repo = firstDelivery("follow-superseded", { "src/a.txt": "from one\n", "src/b.txt": "b\n" });
  git(repo, ["checkout", "--", "src/a.txt"]);
  adjust(repo, "two", "one", { "src/a.txt": "from two\n" });
  strict.equal(acceptRun(repo, "two").status, 0);
  assert(deliverYes(repo, "two").body.applied);
  strict.equal(cli(["cleanup", "--repo", repo, "--list"]).body.worktrees.find((item) => item.id === "one").state, "delivery_lost");
});

test("an adjustment copes with a folder that became a file and with a tab in a name, and its setup sees the earlier delivery", () => {
  const repo = makeRepo("follow-paths");
  commitFiles(repo, { "src/dir/a": "a\n" });
  deliverable(repo, "one", { "src/deps.txt": "dep\n" }, { allowed_paths: ["src/"], setup: { command: "cp src/deps.txt /dev/null 2>/dev/null || true" } });
  assert(deliverYes(repo, "one").body.applied);
  fs.rmSync(path.join(repo, "src/dir"), { recursive: true });
  fs.writeFileSync(path.join(repo, "src/dir"), "file\n");
  fs.writeFileSync(path.join(repo, "src/with\ttab.txt"), "tab\n");
  const { done } = adjust(repo, "two", "one", { "src/c.txt": "c\n" }, { setup: { command: "test -f src/deps.txt" } });
  strict.equal(readIn(done.worktree, "src/dir"), "file\n");
  strict.equal(readIn(done.worktree, "src/with\ttab.txt"), "tab\n");
  strict.equal(acceptRun(repo, "two").status, 0);
  const delivered = deliverYes(repo, "two");
  assert(delivered.body.applied, JSON.stringify(delivered.body));
});

test("what changes between the plan and the run, or is written over a left-out secret, does not reach git", () => {
  const source = path.join(scratch, "late-hidden.sh");
  const text = "grep -q b src/b.txt # late hidden line\n";
  fs.writeFileSync(source, text);
  const repo = firstDelivery("follow-late", { "src/b.txt": "b\n" }, { acceptance: [["sh", "checks/late.sh"]], tests: { hidden: [{ source, target: "checks/late.sh" }] } });
  const planned = planFollow(repo, "two", "one");
  fs.writeFileSync(path.join(repo, "src/copy.sh"), text);
  const has = (file) => spawnSync("git", ["cat-file", "-e", git(repo, ["hash-object", file])], { cwd: repo }).status === 0;
  strict.equal(run(["run", "--repo", repo, "--approved", planned.body.plan_id], { ORCHESTRATOR_CODEX_BIN: writeScriptFake() }).body.error, "hidden_test_exposed");
  assert(!has("src/copy.sh"));
  fs.rmSync(path.join(repo, "src/copy.sh"));
  fs.writeFileSync(path.join(repo, "src/.env"), "TOKEN=live-3\n");
  adjust(repo, "three", "one", { "src/.env": "TOKEN=\n" });
  strict.equal(acceptRun(repo, "three").status, 0);
  strict.deepEqual([deliverYes(repo, "three").body.error, readIn(repo, "src/.env"), has("src/.env")], ["deliver_conflict", "TOKEN=live-3\n", false]);
  const { sha256 } = planned.body.plan.tests.hidden[0];
  const stored = path.join(path.dirname(path.dirname(runFile(runOf(repo, "one")))), "hidden", sha256);
  fs.chmodSync(stored, 0o600);
  fs.writeFileSync(stored, "true\n");
  strict.equal(planFollow(repo, "four", "one").body.error, "hidden_test_changed");
});

test("an adjustment sees a delivered file git was told to ignore and the other adjustments, and counts only its own attempts", () => {
  const repo = firstDelivery("follow-family", { "src/a.txt": "a2\n", "src/b.txt": "b\n" }, { max_attempts: 1 });
  fs.appendFileSync(path.join(repo, ".git/info/exclude"), "src/b.txt\n");
  adjust(repo, "two", "one", { "src/c.txt": "c\n" }, { allowed_paths: ["src/c.txt"] });
  const planned = planFollow(repo, "three", "one", { allowed_paths: ["src/d.txt"] });
  strict.deepEqual([planned.status, planned.body.error], [3, "cap_reached"]);
  strict.equal(acceptRun(repo, "two").status, 0);
  assert(deliverYes(repo, "two").body.applied);
  const next = planFollow(repo, "four", "two", { allowed_paths: ["src/d.txt"] }).body;
  strict.deepEqual([next.follows.files, next.follows.user_changes, next.attempts_used], [["src/a.txt", "src/b.txt", "src/c.txt"], [], 0]);
});
