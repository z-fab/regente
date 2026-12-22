import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { spawnSync } from "node:child_process";
import { isolated } from "./checks.mjs";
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
