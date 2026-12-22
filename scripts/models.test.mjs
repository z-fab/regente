import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { origin, familyOf, independence, discover, modelsOf, codexModels, cursorModelId, agyModelId, baseModel } from "./models.mjs";

test("session origin", () => {
  assert.equal(origin({}), null);
  assert.equal(origin({ CODEX_THREAD_ID: "x" }), "codex");
  assert.equal(origin({ CLAUDECODE: "1" }), "claude");
  assert.equal(origin({ CURSOR_AGENT: "1" }), "cursor");
  assert.equal(origin({ AGY_AGENT: "1" }), "antigravity");
});

test("family from the vendor in the model id, not from the executor; without a vendor, presumed", () => {
  assert.deepEqual(familyOf("cursor", "gpt-6.3-astra"), { family: "openai", presumed: false });
  assert.deepEqual(familyOf("cursor", "grok-4.7-medium"), { family: "xai", presumed: false });
  assert.deepEqual(familyOf("cursor", "claude-opus-5"), { family: "anthropic", presumed: false });
  assert.deepEqual(familyOf("antigravity", "gemini-4-neon"), { family: "google", presumed: false });
  assert.deepEqual(familyOf("codex", "o4-mini"), { family: "openai", presumed: false });
  assert.deepEqual(familyOf("claude", "fable"), { family: "anthropic", presumed: false });
  assert.deepEqual(familyOf("cursor", "composer-2.5"), { family: "cursor?", presumed: true });
  // Without a model the CLI default applies: in Codex and Claude the vendor is certain; in Cursor it is not.
  assert.deepEqual(familyOf("codex", null), { family: "openai", presumed: false });
  assert.deepEqual(familyOf("claude", undefined), { family: "anthropic", presumed: false });
  assert.deepEqual(familyOf("cursor", null), { family: "cursor?", presumed: true });
});

test("review independence: another family, same family with another model, same model", () => {
  assert.equal(independence({ executor: "cursor", model: "grok-4.7" }, { executor: "cursor", model: "gpt-6.3-astra" }), "cross_family");
  assert.equal(independence({ executor: "claude", model: "sonnet" }, { executor: "claude", model: "opus" }), "same_family_other_model");
  assert.equal(independence({ executor: "codex", model: "gpt-6.3-astra" }, { executor: "codex", model: "gpt-6.3-astra" }), "same_model_clean_context");
  assert.equal(independence({ executor: "cursor", model: "grok-4.7-high" }, { executor: "cursor", model: "grok-4.7-low" }), "same_model_clean_context");
  // A presumed family does not count as cross-family.
  assert.equal(independence({ executor: "cursor", model: "composer-2" }, { executor: "cursor", model: "grok-4.7" }), "same_family_other_model");
  assert.equal(independence({ executor: "codex", model: null }, { executor: "codex", model: null }), "same_model_clean_context");
  assert.equal(independence({ executor: "codex", model: null }, { executor: "antigravity", model: "gemini-4-neon" }), "cross_family");
});

test("CLI catalogs without a word filter and with the family of each model", t => {
  const dir = mkdtempSync(join(tmpdir(), "regente-models-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "fake");
  writeFileSync(bin, `#!/bin/sh
[ "$1" = models ] || exit 1
cat <<'MODELS'
Available models:
  gemini-12-vista-high (enabled)
  gemini-12-vista-medium
  * composer-33 - Composer
  grok-47-medium
  gpt-9-paid
MODELS
`, { mode: 0o755 });
  assert.deepEqual(discover("cursor", bin), ["gemini-12-vista-high", "gemini-12-vista-medium", "composer-33", "grok-47-medium", "gpt-9-paid"]);
  const cursor = modelsOf("cursor", bin);
  assert.equal(cursor.source, "cursor_cli");
  assert.deepEqual(cursor.models.map((m) => m.id), ["gemini-12-vista", "composer-33", "grok-47", "gpt-9-paid"]);
  assert.equal(cursor.models.find((m) => m.id === "composer-33").presumed, true);
  assert.deepEqual(modelsOf("claude", "/bin/true").models.map((m) => m.id), ["opus", "sonnet", "haiku", "fable"]);
  assert.deepEqual(modelsOf("codex", null), { models: [], source: "not_installed" });
});

test("Codex reads the account catalog and, without it, does not invent models", t => {
  const home = mkdtempSync(join(tmpdir(), "regente-codex-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  assert.deepEqual(codexModels({ CODEX_HOME: home }), { ids: [], source: "unavailable" });
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "models_cache.json"), JSON.stringify({ models: [{ slug: "gpt-9-x" }, { slug: "gpt-9-hidden", visibility: "hide" }, { slug: "--help" }] }));
  assert.deepEqual(codexModels({ CODEX_HOME: home }), { ids: ["gpt-9-x"], source: "codex_cache" });
});

test("effort in the name only in executors that put it there, and -max is never an effort", () => {
  assert.equal(cursorModelId("grok-47", "max"), "grok-47-xhigh");
  assert.equal(cursorModelId("grok-47-high", "low"), "grok-47-high");
  assert.equal(cursorModelId("grok-47-high-fast", "low"), "grok-47-high-fast");
  assert.equal(agyModelId("gemini-8-carbon", "max"), "gemini-8-carbon-high");
  assert.equal(agyModelId(null), null);
  assert.equal(cursorModelId(null), null);
  assert.equal(baseModel("grok-4.7-high", "cursor"), "grok-4.7");
  assert.equal(baseModel("grok-4.7-high-fast", "cursor"), "grok-4.7");
  assert.equal(baseModel("gemini-4-neon-xhigh", "antigravity"), "gemini-4-neon");
  assert.equal(baseModel("gpt-6.3-max", "codex"), "gpt-6.3-max");
  assert.equal(baseModel("opus-max", "claude"), "opus-max");
});
