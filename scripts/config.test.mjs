import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { configHome, loadConfig, forbidden, parseSpec, writeConfig, globalFile } from "./config.mjs";

function setup(t, global, local) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "regente-config-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { REGENTE_CONFIG_HOME: path.join(dir, "home") };
  const repo = path.join(dir, "repo");
  fs.mkdirSync(repo);
  if (global) writeConfig(globalFile(env), global);
  if (local) fs.writeFileSync(path.join(repo, ".regente.json"), JSON.stringify(local));
  return { env, repo, dir };
}

test("pasta da config: variável de teste, XDG e padrão", () => {
  assert.equal(configHome({ REGENTE_CONFIG_HOME: "/x/y" }), "/x/y");
  assert.equal(configHome({ XDG_CONFIG_HOME: "/cfg" }), "/cfg/regente");
  assert.equal(configHome({}), path.join(os.homedir(), ".config", "regente"));
});

test("never aceita executor ou executor:glob, e harnesses restringe", () => {
  const config = { harnesses: ["claude", "cursor"], never: ["cursor:claude-*", "antigravity"] };
  assert.match(forbidden(config, "codex", "gpt-9"), /fora de harnesses/);
  assert.match(forbidden(config, "cursor", "claude-opus-5"), /never/);
  assert.equal(forbidden(config, "cursor", "grok-4.7"), null);
  // O padrão da CLI (sem modelo) não casa com um glob de modelo.
  assert.equal(forbidden(config, "cursor", null), null);
  assert.match(forbidden({ never: ["antigravity"] }, "antigravity", null), /never/);
  assert.deepEqual(parseSpec("codex:gpt-9"), { executor: "codex", model: "gpt-9" });
  assert.deepEqual(parseSpec("claude"), { executor: "claude", model: null });
  assert.throws(() => parseSpec("openai:gpt"), /inválido/);
});

test("sem arquivo, config vazia; arquivo inválido dá erro claro", t => {
  const { env, repo } = setup(t);
  assert.deepEqual(loadConfig(repo, env).config, {});
  fs.writeFileSync(path.join(repo, ".regente.json"), JSON.stringify({ harnesses: ["openai"] }));
  assert.throws(() => loadConfig(repo, env), /harnesses aceita/);
  fs.writeFileSync(path.join(repo, ".regente.json"), JSON.stringify({ defaults: { build: "codex" } }));
  assert.throws(() => loadConfig(repo, env), /defaults.build não existe/);
});

test("o repositório só restringe: não libera o que o global proíbe", t => {
  const global = { harnesses: ["claude", "codex"], never: ["codex:gpt-9-mini"], defaults: { implement: "codex:gpt-9", review: "claude:opus" } };
  const local = { harnesses: ["codex", "cursor"], never: ["claude"], defaults: { implement: "cursor:grok-4.7", review: "codex:gpt-9-mini" } };
  const { env, repo } = setup(t, global, local);
  const { config, sources, warnings } = loadConfig(repo, env);
  // Interseção de harnesses: cursor não entra, mesmo pedido pelo repositório.
  assert.deepEqual(config.harnesses, ["codex"]);
  assert.deepEqual(config.never, ["codex:gpt-9-mini", "claude"]);
  assert.equal(sources.harnesses, "global+repo");
  // O padrão do repositório que viola o global é ignorado; o global segue se ainda for permitido.
  assert.equal(config.defaults.implement, "codex:gpt-9");
  assert.equal(sources["defaults.implement"], "global");
  // review: o do repositório é proibido pelo never global e o global (claude) é proibido pelo never do repositório.
  assert.equal(config.defaults.review, undefined);
  assert.ok(warnings.some((w) => /defaults.implement do repositório ignorado/.test(w.message)), warnings.join("\n"));
  assert.match(forbidden(config, "cursor", "grok-4.7"), /fora de harnesses/);
});

test("padrão do repositório permitido vale no lugar do global", t => {
  const { env, repo } = setup(t, { defaults: { implement: "codex:gpt-9" } }, { defaults: { implement: "claude:sonnet", ask: ["codex:gpt-9", "claude:opus"] } });
  const { config, sources } = loadConfig(repo, env);
  assert.equal(config.defaults.implement, "claude:sonnet");
  assert.equal(sources["defaults.implement"], "repo");
  assert.deepEqual(config.defaults.ask, ["codex:gpt-9", "claude:opus"]);
});
