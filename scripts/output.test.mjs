import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { MESSAGES, RegenteError, commandsFor, complete, errorResult, fail, next } from "./output.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const sources = fs.readdirSync(here).filter((name) => name.endsWith(".mjs") && !name.endsWith(".test.mjs"))
  .map((name) => ({ name, text: fs.readFileSync(path.join(here, name), "utf8") }));

test("every code used is in the catalog, every catalog code is used, and errors.md documents them all", () => {
  const used = sources.flatMap(({ text }) => [...text.matchAll(/(?:\bfail\(|stopRun\(|\berror: |\bout\()"([^"]*)"/g)].map((match) => match[1]));
  for (const code of used) assert.ok(Object.hasOwn(MESSAGES, code), `not in the catalog: ${code}`);
  const others = sources.filter(({ name }) => name !== "output.mjs").map(({ text }) => text).join("\n");
  const doc = fs.readFileSync(path.join(here, "..", "skills", "regente", "references", "errors.md"), "utf8");
  const documented = new Set(doc.split("\n").filter((line) => /^\| `/.test(line)).flatMap((line) => [...line.split("|")[1].matchAll(/`([a-z_]+)`/g)].map((match) => match[1])));
  for (const code of Object.keys(MESSAGES)) {
    assert.match(code, /^[a-z]+(_[a-z]+)*$/);
    if (!["command_failed", "internal_error"].includes(code)) assert.ok(others.includes(`"${code}"`), `unused: ${code}`);
    assert.ok(documented.has(code), `undocumented: ${code}`);
  }
  for (const code of documented) assert.ok(Object.hasOwn(MESSAGES, code), `documented but not in the catalog: ${code}`);
});

test("no code decides by the text of an error or throws an Error without a code", () => {
  for (const { name, text } of sources) {
    assert.doesNotMatch(text, /\.test\([^)\n]*\.message|\.message\??\.(includes|match|startsWith|endsWith)|\.message ===/, name);
    assert.doesNotMatch(text, /new Error\(/, name);
  }
});

test("errorResult and complete always give a code and a text", () => {
  assert.throws(() => fail("cap_reached", undefined, { exit: 3, remaining: 0 }), RegenteError);
  assert.deepEqual(errorResult(new RegenteError("cap_reached", undefined, { exit: 3, remaining: 0 })),
    { code: 3, body: { error: "cap_reached", message: MESSAGES.cap_reached, remaining: 0 } });
  assert.deepEqual(errorResult(new TypeError("x")), { code: 2, body: { error: "internal_error", message: "x" } });
  assert.equal(errorResult(undefined).body.message, MESSAGES.internal_error);
  assert.equal(complete({ code: 124, body: { run: { termination: "timeout" } } }).body.error, "timeout");
  assert.equal(complete({ code: 1, body: { run: { termination: "completed" } } }).body.error, "command_failed");
  assert.deepEqual(complete({ code: 0, body: { a: 1 } }), { code: 0, body: { a: 1 } });
});

test("next builds the complete command, with the call's --repo quoted when needed", t => {
  t.after(() => commandsFor(null));
  assert.deepEqual(next("verify --run x", "a reason"), { command: "regente verify --run x", why: "a reason" });
  commandsFor("/tmp/my repo's");
  assert.equal(next("init", "w").command, `regente init --repo '/tmp/my repo'\\''s'`);
  assert.equal(next("verify --run x", "w").command, `regente verify --repo '/tmp/my repo'\\''s' --run x`);
});
