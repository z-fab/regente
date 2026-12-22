import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";

const read = (file) => JSON.parse(fs.readFileSync(new URL(`../${file}`, import.meta.url), "utf8"));

test("package.json, the plugin manifests and the marketplaces have the same version and license", () => {
  const { version, license } = read("package.json");
  for (const harness of ["claude", "codex", "cursor", "antigravity"]) {
    const manifest = read(`.${harness}-plugin/plugin.json`);
    assert.deepEqual([manifest.version, manifest.license], [version, license], harness);
  }
  for (const harness of ["claude", "cursor"]) {
    const [plugin] = read(`.${harness}-plugin/marketplace.json`).plugins;
    if (plugin.version !== undefined) assert.equal(plugin.version, version, `${harness} marketplace`);
  }
  assert.match(fs.readFileSync(new URL("../CHANGELOG.md", import.meta.url), "utf8"), new RegExp(`^## \\[?${version.replaceAll(".", "\\.")}`, "m"));
});
