import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { suggestKondo } from "./kondo.mjs";

import os from "node:os";

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "regente-kondo-"));
test.after(() => fs.rmSync(scratch, { recursive: true, force: true }));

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
  if (result.status !== 0) throw new Error(result.stderr || result.stdout);
  return result.stdout.trim();
}

function makeRepo(name) {
  const repo = path.join(scratch, name);
  fs.rmSync(repo, { recursive: true, force: true });
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ["init", "-b", "main"]);
  fs.writeFileSync(path.join(repo, "README.md"), "base\n");
  git(repo, ["add", "README.md"]);
  git(repo, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "base"]);
  return repo;
}

function writeCard(repo, id, status) {
  const dir = path.join(repo, ".kondo", "cards", id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.md`), `---\nid: ${id}\nstatus: ${status}\n---\n`);
}

test("suggestKondo: the task_key card counts; the id does not replace it", async () => {
  const repo = makeRepo("keys");
  writeCard(repo, "other", "building");
  writeCard(repo, "target", "ready");
  git(repo, ["add", ".kondo"]);
  git(repo, ["commit", "-m", "cards"]);
  const body = {};
  await suggestKondo({ id: "target", task_key: "other", repo }, { body }, () => [], false);
  assert.equal(body.kondo, undefined, "other is in building: nothing to remind at plan, and target does not take its place");
  const only = {};
  await suggestKondo({ id: "target", task_key: "absent", repo }, { body: only }, () => [], false);
  assert.equal(only.kondo?.card, "target", "without a card for the task_key, the id is the next candidate");
});

test("suggestKondo: run with a ready card repeats the building reminder", async () => {
  const repo = makeRepo("run-ready");
  writeCard(repo, "feat", "ready");
  git(repo, ["add", ".kondo"]);
  git(repo, ["commit", "-m", "ready"]);
  const body = {};
  await suggestKondo({ id: "feat", repo }, { body }, () => [], false);
  assert.equal(body.kondo?.status, "ready");
  assert.match(body.kondo.suggested_command, /move feat building/);
});
test("Regente imports nothing outside its own directory (kondo is optional)", () => {
  const dir = path.dirname(new URL(import.meta.url).pathname);
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".mjs") && !f.endsWith(".test.mjs"))) {
    const src = fs.readFileSync(path.join(dir, file), "utf8");
    assert.doesNotMatch(src, /import\(?\s*["']\.\.\//, file + " imports something outside scripts/");
  }
});

test("suggestKondo: building without the kondo plugin gives only the read reminder", async () => {
  const repo = makeRepo("no-plugin");
  writeCard(repo, "card", "building");
  const body = {};
  await suggestKondo({ id: "card", repo }, { body }, () => [], true);
  assert.equal(body.kondo?.suggested_command, "kondo brief card");
  const done = {};
  await suggestKondo({ id: "card", repo }, { body: done }, () => [], true, true);
  assert.match(done.kondo?.suggested_command, /^kondo move card review --ref checkout /, "after deliver, the hint is the move to review");
  const open = {};
  await suggestKondo({ id: "card", repo }, { body: open }, () => [{ id: "part2", task_key: "card", status: "running" }], true, true);
  assert.equal(open.kondo?.suggested_command, "kondo brief card", "with another run open, the card is not ready for review");
});
