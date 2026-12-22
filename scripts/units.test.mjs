import crypto from "node:crypto";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { spawnSync } from "node:child_process";
import { uncitedHidden } from "./acceptance.mjs";
import { checkSandbox, isolated, outputTail } from "./checks.mjs";
import { pidAlive, processStamp, processStart, startTicks } from "./state.mjs";
import { runBounded } from "./process.mjs";
import { killSupervised } from "./supervisor.mjs";
import { isSecret } from "./secrets.mjs";
import { parseReport, schemaErrors, schemaErrorsFromFile } from "./report.mjs";

const here = path.dirname(new URL(import.meta.url).pathname);
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "regente-units-"));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

test("on Linux, the sandbox covers what is closed before reopening the round's copy and temporary directory", () => {
  const closed = path.join(scratch, "closed");
  const cwd = path.join(closed, "copy");
  const tmp = path.join(closed, "tmp");
  const source = path.join(scratch, "hidden.sh");
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(source, "x");
  const args = isolated(["true"], { cwd, tmp, closed: [closed, source], platform: "linux" });
  const at = (...part) => args.findIndex((_, i) => part.every((item, k) => args[i + k] === item));
  assert(at("--tmpfs", closed) > at("--ro-bind", "/", "/"), args.join(" "));
  assert(at("--ro-bind", "/dev/null", source) > 0, args.join(" "));
  assert(at("--bind", cwd, cwd) > at("--tmpfs", closed) && at("--bind", tmp, tmp) > at("--tmpfs", closed), args.join(" "));
});

test("the sandbox check says what is missing", () => {
  const before = process.env.ORCHESTRATOR_STATE_DIR;
  process.env.ORCHESTRATOR_STATE_DIR = path.join(scratch, "sandbox-state");
  try {
    const none = checkSandbox({ platform: "linux", env: { PATH: path.join(scratch, "nothing-here") } });
    assert.equal(none.ok, false);
    assert.equal(none.missing, "bwrap");
    assert.match(none.detail, /bubblewrap/);
    assert.equal(checkSandbox({ platform: "win32" }).ok, false);
    assert.deepEqual(fs.readdirSync(path.join(scratch, "sandbox-state-boxes")), []);
  } finally {
    if (before === undefined) delete process.env.ORCHESTRATOR_STATE_DIR;
    else process.env.ORCHESTRATOR_STATE_DIR = before;
  }
});

test("on Linux with bwrap, the sandbox check passes", { skip: (process.platform !== "linux" || spawnSync("bwrap", ["--unshare-all", "--ro-bind", "/", "/", "true"]).status !== 0) && "needs Linux with a working bwrap" }, () => {
  assert.deepEqual(checkSandbox(), { ok: true });
});

test("a hidden test counts as cited by path, module or folder, not by a neighbor or a general command", () => {
  const hidden = [{ target: "tests/unit/edge.test.js", names: ["tests/unit/edge.test.js", "tests.unit.edge.test"] }];
  const cited = (...argv) => uncitedHidden([argv], hidden).length === 0;
  for (const argv of [["node", "--test", "tests/unit/edge.test.js"], ["pytest", "tests"], ["pytest", "./tests/"], ["sh", "-c", "for t in tests/unit/*.js; do node $t; done"],
    ["go", "test", "./..."], ["go", "test", "./tests/..."], ["python", "-m", "unittest", "tests.unit.edge.test"], ["pytest", "."]]) assert.ok(cited(...argv), argv.join(" "));
  for (const argv of [["npm", "test"], ["true"], ["node", "--test", "tests/unit/other.test.js"], ["pytest", "src/tests"], ["pytest", "tests2"]]) assert.ok(!cited(...argv), argv.join(" "));
  assert.deepEqual(uncitedHidden([["npm", "test"]]), []);
});

test("isSecret matches a file or directory name by pattern, not a fragment in the middle of the path", () => {
  for (const file of [".env", ".env.local", "app/.ENV.production", "server.pem", "tls.key", "id_rsa", "id_ed25519.pub",
    "credentials.json", "credentials", "secrets.yaml", "secrets", "client_secret.json", ".npmrc", "cert.P12"]) {
    assert.equal(isSecret(file), true, file);
  }
  for (const file of [".env.example", "docs/secretary.md", "my-secret-notes.md", "src/my_credentials_guide.md", "keyboard.js",
    "monkey.ts", "README.md", "secretsauce.txt", "src/env.ts"]) {
    assert.equal(isSecret(file), false, file);
  }
});

test("parseReport takes the last valid report, with text and other objects around it", () => {
  const report = { summary: "ok", findings: [{ severity: "low", file: "a.js", line: null, summary: "stray { brace", failure_scenario: "}" }] };
  const text = `Before {"x": 1} and then ${JSON.stringify(report)} and at the end {not json`;
  assert.deepEqual(parseReport(text), report);
  const two = `${JSON.stringify({ summary: "first", findings: [] })}\n${JSON.stringify({ summary: "last", findings: [] })}`;
  assert.equal(parseReport(two).summary, "last");
  assert.equal(parseReport("no json"), null);
  assert.equal(parseReport('{"summary": 1, "findings": []}'), null);
});

test("schemaErrors checks type, required, enum, item and unexpected field of the review schema", () => {
  const schema = path.join(here, "..", "schemas", "review-report.schema.json");
  const good = { summary: "s", findings: [], diff_read: true, files_reviewed: ["a"], limitations: [], supplemental_sha256: null, resolutions: [] };
  assert.deepEqual(schemaErrorsFromFile(schema, good), []);
  const bad = { ...good, findings: [{ severity: "grave", file: "a", line: 1.5, summary: "x", failure_scenario: "y", extra: 1 }], diff_read: "yes" };
  delete bad.resolutions;
  const errors = schemaErrorsFromFile(schema, bad).join("\n");
  for (const piece of ["$.resolutions: required", "$.diff_read: expected boolean", "severity: value not in", "line: expected integer or null", "extra: unexpected field"]) {
    assert.ok(errors.includes(piece), `${piece}\n${errors}`);
  }
  assert.deepEqual(schemaErrors({ type: "array" }, {}), ["$: expected array"]);
});

test("writeRun refuses a stale version and updateRun does not lose concurrent changes", async () => {
  const repo = path.join(scratch, "repo");
  fs.mkdirSync(repo);
  spawnSync("git", ["init", "-q", repo]);
  const stateDir = path.join(scratch, "state");
  const script = path.join(scratch, "mutate.mjs");
  fs.writeFileSync(script, `
import { updateRun, writeRun, readRun } from ${JSON.stringify(path.join(here, "state.mjs"))};
const [repo, field, times] = process.argv.slice(2);
if (field === "init") writeRun(repo, { id: "race", repo, a: 0, b: 0 });
else for (let i = 0; i < Number(times); i++) updateRun(repo, "race", (run) => ({ ...run, [field]: run[field] + 1 }));
`);
  const env = { ...process.env, ORCHESTRATOR_STATE_DIR: stateDir };
  assert.equal(spawnSync(process.execPath, [script, repo, "init"], { env }).status, 0);
  const workers = ["a", "b"].map((field) => spawn(process.execPath, [script, repo, field, "25"], { env, stdio: "inherit" }));
  const codes = await Promise.all(workers.map((child) => once(child, "exit").then(([code]) => code)));
  assert.deepEqual(codes, [0, 0]);
  const probe = path.join(scratch, "probe.mjs");
  fs.writeFileSync(probe, `
import { writeRun, readRun } from ${JSON.stringify(path.join(here, "state.mjs"))};
const repo = process.argv[2];
const run = readRun(repo, "race");
let stale = "accepted";
try { writeRun(repo, { ...run, rev: run.rev - 1, a: -1 }); } catch (error) { stale = error.code; }
console.log(JSON.stringify({ run: readRun(repo, "race"), stale }));
`);
  const out = JSON.parse(spawnSync(process.execPath, [probe, repo], { env, encoding: "utf8" }).stdout);
  assert.equal(out.run.a, 25);
  assert.equal(out.run.b, 25);
  assert.equal(out.run.rev, 51);
  assert.equal(out.stale, "run_changed_since_snapshot");
});

test("on Linux, a zombie process counts as ended", { skip: process.platform !== "linux" && "Linux only" }, () => {
  // sh becomes sleep through exec and never reaps the child, which ends and stays a zombie.
  const code = `import { pidAlive } from ${JSON.stringify(path.join(here, "state.mjs"))};
    import { spawn } from "node:child_process";
    const parent = spawn("sh", ["-c", "true & echo $!; exec sleep 5"], { stdio: ["ignore", "pipe", "ignore"] });
    parent.stdout.once("data", (data) => setTimeout(() => { console.log(pidAlive(Number(data)), pidAlive(parent.pid)); parent.kill(); }, 300));`;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8", env: { ...process.env, ORCHESTRATOR_STATE_DIR: path.join(scratch, "zombie") } });
  assert.equal(result.stdout.trim(), "false true", result.stderr);
});

test("the start time in /proc/<pid>/stat is found after a name with spaces and parentheses", () => {
  const fields = ["S", ...Array.from({ length: 18 }, (_, i) => i + 4), 987654, 1, 2];
  assert.equal(startTicks(`42 (a b) c) ${fields.join(" ")}\n`), "987654");
});

test("on Linux, the stamp of a process comes from /proc and is confirmed without ps", { skip: process.platform !== "linux" && "Linux only" }, async () => {
  const child = spawn("sleep", ["30"], { stdio: "ignore" });
  try {
    const stamp = processStamp(child.pid);
    assert.match(stamp, /^[a-f0-9]{16}$/);
    assert.equal(processStamp(child.pid), stamp);
    // Started in the same second: ps, which only shows the second, gave both the same stamp.
    await new Promise((resolve) => setTimeout(resolve, 50));
    const other = spawn("sleep", ["30"], { stdio: "ignore" });
    const second = processStamp(other.pid);
    other.kill("SIGKILL");
    assert.notEqual(second, stamp);
  } finally {
    child.kill("SIGKILL");
  }
  assert.equal(processStamp(2 ** 22 + 1), null);
});

test("on Linux, a process recorded by a version that took the stamp from ps is still alive", { skip: process.platform !== "linux" && "Linux only" }, () => {
  const old = (start) => crypto.createHash("sha256").update(String(start)).digest("hex").slice(0, 16);
  assert.equal(pidAlive(process.pid, old(processStart(process.pid))), true);
  assert.equal(pidAlive(process.pid, old(processStart(process.pid) - 60000)), false);
  const child = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
  killSupervised({ pid: child.pid, stamp: old(processStart(child.pid)) }, null);
  assert.equal(pidAlive(child.pid), false, "cancel did not stop it");
});

test("a live process gets a signal only when its stamp confirms who it is", async () => {
  const child = spawn("sleep", ["30"], { stdio: "ignore", detached: true });
  const gone = once(child, "exit");
  try {
    for (const stamp of [null, "0".repeat(16)]) {
      killSupervised({ pid: child.pid, stamp }, null);
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(child.exitCode ?? child.signalCode, null, `signaled with stamp ${stamp}`);
    }
    killSupervised({ pid: child.pid, stamp: processStamp(child.pid) }, null);
    await gone;
    assert.equal(child.signalCode, "SIGKILL");
  } finally {
    child.kill("SIGKILL");
  }
});

test("a process being forked when its group is killed does not survive", async () => {
  const nap = `9875${process.pid}`;
  const rounds = Array.from({ length: 8 }, () => spawn(process.execPath, ["--input-type=module", "-e", `
import { spawnSync } from "node:child_process";
import { killWholeGroup } from ${JSON.stringify(path.join(here, "checks.mjs"))};
for (let i = 0; i < 25; i += 1) killWholeGroup(spawnSync("sh", ["-c", "(sleep ${nap}; true) >/dev/null 2>&1 & true"], { detached: true }).pid);
`], { stdio: "ignore" }));
  await Promise.all(rounds.map((child) => once(child, "exit")));
  const left = spawnSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" }).stdout.split("\n").filter((line) => line.endsWith(`sleep ${nap}`));
  for (const line of left) process.kill(Number.parseInt(line, 10), "SIGKILL");
  assert.deepEqual(left, []);
});

test("an executor that exits without reading its input does not take the supervisor down", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "regente-stdin-"));
  try {
    const files = { stdoutFile: path.join(dir, "out"), stderrFile: path.join(dir, "err") };
    // The executor is gone before the input is written, as when it refuses to start.
    const onPid = () => { spawnSync("sleep", ["0.3"]); };
    for (const [bin, code] of [["true", 0], ["false", 1]]) {
      const result = await runBounded(bin, [], { cwd: dir, input: "x".repeat(4 * 1024 * 1024), timeoutSec: 20, onPid, ...files });
      assert.equal(result.code, code);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the detail of a failed criterion keeps stdout and stderr, within the limit", () => {
  assert.equal(outputTail("1 test failed\n", "warning: no cache\n"), "1 test failed\nwarning: no cache");
  assert.equal(outputTail("", " only this "), "only this");
  assert.equal(outputTail(null, undefined), "");
  for (const [out, err] of [[5000, 5000], [5000, 10], [10, 5000]]) {
    const tail = outputTail(`${"o".repeat(out)}O`, `${"e".repeat(err)}E`, 100);
    assert.equal(tail.length, 100);
    assert.match(tail, /O\n.*E$/);
  }
});
