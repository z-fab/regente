import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { origin, choices, resolveModel, familyOf, discover, cursorModelId, agyModelId, baseModel, aliasOf } from "./models.mjs";

test("defaults sem versão e origem da sessão", () => {
  assert.equal(origin({}), null);
  assert.equal(origin({ CODEX_THREAD_ID: "x" }), "codex");
  assert.equal(origin({ CLAUDECODE: "1" }), "claude");
  assert.equal(origin({ CURSOR_AGENT: "1" }), "cursor");
  assert.equal(origin({ AGY_AGENT: "1" }), "antigravity");
  assert.equal(choices("build")[0], "cursor");
  assert.equal(choices("polish")[0], "antigravity");
  assert.throws(() => choices("build", "toString"));
  assert.deepEqual(resolveModel({ executor: "codex", role: "explore" }), { model: null, effort: "low" });
  assert.equal(resolveModel({ executor: "claude", profile: "deep" }).model, "opus");
  assert.equal(resolveModel({ executor: "claude", role: "explore" }).model, "haiku");
});

test("catálogo simulado preserva IDs novos completos, filtrando famílias estranhas e custo extra", t => {
  const dir = mkdtempSync(join(tmpdir(), "regente-models-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "fake");
  writeFileSync(bin, `#!/bin/sh
[ "$1" = models ] || exit 1
cat <<'MODELS'
Available models:
  gemini-12-orchestrator
  gemini-12-vista-high (enabled)
  gemini-12-vista-medium
  gemini-12-basic-low
  composer-42 (unavailable)
  composer-45 - paid
  * composer-33 - Composer
  grok-47-fast-medium
  grok-47-medium
  unknown-7
MODELS
`, { mode: 0o755 });
  assert.deepEqual(discover("cursor", bin), ["composer-33", "grok-47-medium"]);
  assert.equal(resolveModel({ executor: "cursor" }, bin).model, "composer-33");
  assert.equal(resolveModel({ executor: "cursor", role: "review" }, bin).model, "grok-47-medium");
  const ui = resolveModel({ executor: "antigravity", role: "ui" }, bin);
  assert.equal(agyModelId(ui.model, ui.effort), "gemini-12-vista-high");
  assert.equal(resolveModel({ executor: "antigravity", profile: "fast" }, bin).model, "gemini-12-basic-low");
  assert.equal(familyOf("cursor", "grok-47-medium"), "xai");
  assert.equal(familyOf("cursor", "unknown-7"), null);
});

test("override sem catálogo, sem duplicar sufixo nem aceitar modelo de terceiros", () => {
  assert.throws(() => resolveModel({ executor: "cursor" }));
  assert.throws(() => resolveModel({ executor: "antigravity", model: "claude-opus-x" }));
  assert.equal(resolveModel({ executor: "cursor", model: "grok-47-fast" }).model, "grok-47-fast");
  const fast = resolveModel({ executor: "cursor", model: "grok-47-high-fast" });
  assert.equal(cursorModelId(fast.model, fast.effort), "grok-47-high-fast");
  assert.equal(fast.effort, "high");
  const future = resolveModel({ executor: "cursor", model: "new_model-42" });
  assert.equal(familyOf("cursor", future.model), null);
  assert.throws(() => resolveModel({ executor: "cursor", model: "grok-47-paid-fast" }));
  assert.throws(() => resolveModel({ executor: "codex", model: "--help" }));
  assert.equal(resolveModel({ executor: "codex", model: "gpt-42-mini" }).model, "gpt-42-mini");
  assert.equal(cursorModelId("grok-47", "max"), "grok-47-xhigh");
  assert.equal(cursorModelId("grok-47-high", "low"), "grok-47-high");
  assert.equal(agyModelId("gemini-8-carbon", "max"), "gemini-8-carbon-high");
  assert.equal(agyModelId(null), null);
  assert.equal(cursorModelId(null), null);
});

test("baseModel só tira o esforço do nome no executor que o põe ali, e -max nunca é esforço", () => {
  assert.equal(baseModel("grok-4.7-high", "cursor"), "grok-4.7");
  assert.equal(baseModel("grok-4.7-high-fast", "cursor"), "grok-4.7");
  assert.equal(baseModel("gemini-4-neon-xhigh", "antigravity"), "gemini-4-neon");
  assert.equal(baseModel("gpt-6.3-max", "codex"), "gpt-6.3-max");
  assert.equal(baseModel("gpt-6.3-high", "codex"), "gpt-6.3-high");
  assert.equal(baseModel("opus-max", "claude"), "opus-max");
  assert.equal(baseModel("composer-max", "cursor"), "composer-max");
  assert.equal(aliasOf("gpt-6.3-max", "codex"), "max");
  assert.equal(aliasOf("grok-4.7-high", "cursor"), "grok");
});
