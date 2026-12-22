import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { configHome, loadConfig, forbidden, parseSpec, repoDefaultWarning, writeConfig, globalFile } from "./config.mjs";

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

test("config directory: test variable, XDG and default", () => {
  assert.equal(configHome({ REGENTE_CONFIG_HOME: "/x/y" }), "/x/y");
  assert.equal(configHome({ XDG_CONFIG_HOME: "/cfg" }), "/cfg/regente");
  assert.equal(configHome({}), path.join(os.homedir(), ".config", "regente"));
});

test("never accepts executor or executor:glob, and harnesses restricts", () => {
  const config = { harnesses: ["claude", "cursor"], never: ["cursor:claude-*", "antigravity"] };
  assert.equal(forbidden(config, "codex", "gpt-9").reason, "not_in_harnesses");
  assert.equal(forbidden(config, "cursor", "claude-opus-5").rule, "cursor:claude-*");
  assert.equal(forbidden(config, "cursor", "grok-4.7"), null);
  // The CLI default (no model) does not match a model glob.
  assert.equal(forbidden(config, "cursor", null), null);
  assert.equal(forbidden({ never: ["antigravity"] }, "antigravity", null).reason, "never");
  assert.deepEqual(parseSpec("codex:gpt-9"), { executor: "codex", model: "gpt-9" });
  assert.deepEqual(parseSpec("claude"), { executor: "claude", model: null });
  assert.throws(() => parseSpec("openai:gpt"), { code: "invalid_executor" });
});

test("no file gives an empty config; an invalid file gives a clear error", t => {
  const { env, repo } = setup(t);
  assert.deepEqual(loadConfig(repo, env).config, {});
  fs.writeFileSync(path.join(repo, ".regente.json"), JSON.stringify({ harnesses: ["openai"] }));
  assert.throws(() => loadConfig(repo, env), { code: "invalid_config", body: { file: path.join(repo, ".regente.json"), field: "harnesses" } });
  fs.writeFileSync(path.join(repo, ".regente.json"), JSON.stringify({ defaults: { build: "codex" } }));
  assert.throws(() => loadConfig(repo, env), { code: "invalid_config", body: { file: path.join(repo, ".regente.json"), field: "defaults.build" } });
});

test("the repository only restricts: it does not allow what the global config forbids", t => {
  const global = { harnesses: ["claude", "codex"], never: ["codex:gpt-9-mini"], defaults: { implement: "codex:gpt-9", review: "claude:opus" } };
  const local = { harnesses: ["codex", "cursor"], never: ["claude"], defaults: { implement: "cursor:grok-4.7", review: "codex:gpt-9-mini" } };
  const { env, repo } = setup(t, global, local);
  const { config, sources, warnings } = loadConfig(repo, env);
  // Intersection of harnesses: cursor stays out, even if the repository asks for it.
  assert.deepEqual(config.harnesses, ["codex"]);
  assert.deepEqual(config.never, ["codex:gpt-9-mini", "claude"]);
  assert.equal(sources.harnesses, "global+repo");
  // A repository default that violates the global config is ignored; the global one stays if still allowed.
  assert.equal(config.defaults.implement, "codex:gpt-9");
  assert.equal(sources["defaults.implement"], "global");
  // review: the repository default is forbidden by the global never and the global one (claude) by the repository never.
  assert.equal(config.defaults.review, undefined);
  assert.ok(warnings.some((w) => w.code === "default_ignored" && w.source === "repo" && w.activity === "implement"), warnings.join("\n"));
  assert.equal(forbidden(config, "cursor", "grok-4.7").reason, "not_in_harnesses");
});

test("a default from the repository without a global config gives a warning; with one, it does not", t => {
  const local = { defaults: { ask: ["codex:gpt-9", "cursor"] } };
  const alone = setup(t, null, local);
  const [warning] = repoDefaultWarning(loadConfig(alone.repo, alone.env), "ask");
  assert.equal(warning.code, "provider_from_repo");
  assert.match(warning.message, /codex:gpt-9, cursor/);
  assert.deepEqual(repoDefaultWarning(loadConfig(alone.repo, alone.env), "review"), []);
  const both = setup(t, { harnesses: ["codex", "cursor"] }, local);
  assert.deepEqual(repoDefaultWarning(loadConfig(both.repo, both.env), "ask"), []);
});

test("an allowed repository default replaces the global one", t => {
  const { env, repo } = setup(t, { defaults: { implement: "codex:gpt-9" } }, { defaults: { implement: "claude:sonnet", ask: ["codex:gpt-9", "claude:opus"] } });
  const { config, sources } = loadConfig(repo, env);
  assert.equal(config.defaults.implement, "claude:sonnet");
  assert.equal(sources["defaults.implement"], "repo");
  assert.deepEqual(config.defaults.ask, ["codex:gpt-9", "claude:opus"]);
});
