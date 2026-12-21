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

test("suggestKondo: o cartão do task_key vale; o id não o substitui", async () => {
  const repo = makeRepo("keys");
  writeCard(repo, "outro", "building");
  writeCard(repo, "alvo", "ready");
  git(repo, ["add", ".kondo"]);
  git(repo, ["commit", "-m", "cards"]);
  const body = {};
  await suggestKondo({ id: "alvo", task_key: "outro", repo }, { body }, () => [], false);
  assert.equal(body.kondo, undefined, "outro está em building: nada a lembrar no plan, e alvo não entra no lugar");
  const only = {};
  await suggestKondo({ id: "alvo", task_key: "inexistente", repo }, { body: only }, () => [], false);
  assert.equal(only.kondo?.card, "alvo", "sem cartão para o task_key, o id é o candidato seguinte");
});

test("suggestKondo: run com cartão ready repete o lembrete de building", async () => {
  const repo = makeRepo("run-ready");
  writeCard(repo, "feat", "ready");
  git(repo, ["add", ".kondo"]);
  git(repo, ["commit", "-m", "ready"]);
  const body = {};
  await suggestKondo({ id: "feat", repo }, { body }, () => [], false);
  assert.equal(body.kondo?.status, "ready");
  assert.match(body.kondo.suggested_command, /move feat building/);
});
test("o Regente não importa nada fora da própria pasta (kondo é opcional)", () => {
  const dir = path.dirname(new URL(import.meta.url).pathname);
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".mjs") && !f.endsWith(".test.mjs"))) {
    const src = fs.readFileSync(path.join(dir, file), "utf8");
    assert.doesNotMatch(src, /import\(?\s*["']\.\.\//, file + " importa algo fora de scripts/");
  }
});

test("suggestKondo: building sem o plugin kondo dá só o lembrete de leitura", async () => {
  const repo = makeRepo("sem-plugin");
  writeCard(repo, "card", "building");
  const body = {};
  await suggestKondo({ id: "card", repo }, { body }, () => [], true);
  assert.equal(body.kondo?.suggested_command, "kondo brief card");
});
