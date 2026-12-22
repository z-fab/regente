import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// The published plugin is in English. CHANGELOG.md is out: its old versions stay as they were written.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TARGETS = ["scripts", "roles", "skills", "schemas", "README.md", ".claude-plugin", ".codex-plugin", ".cursor-plugin", ".antigravity-plugin"];
// This file lists the words it looks for. Test data that needs an accent uses an escape (\u00e7).
const SKIP = new Set([fileURLToPath(import.meta.url)]);

const ACCENT = /[áàâãéêíóôõúüç]/i;
// Common Portuguese words, without accents, that are neither English nor code.
const WORDS = `ainda antes aos aqui arquivo arquivos atividade cada com coordenador criterio criterios depois deve dentro devolve ela ele encerra erro
  escopo essa esse esta execucao falha falhou ficou fim foi fora linha mais mesma mesmo mostra mudou nada nao nem nenhum nenhuma nova novo onde outra
  outro para parecer passou pasta pede pela pelo pode porque qual quando que revisao roda rode rodou saiu sao seu sem sempre teste
  tambem tentativa todas todos um uma usuario vazio voce`.trim().split(/\s+/);
// Whole words only, not a piece of a path, option, domain or identifier.
const WORD = new RegExp(`(?<![\\w.$/\\\\-])(?:${WORDS.join("|")})(?![\\w$/-]|\\.\\w)`, "i");

function filesUnder(target) {
  const full = path.join(ROOT, target);
  if (!fs.statSync(full).isDirectory()) return [full];
  return fs.readdirSync(full, { withFileTypes: true, recursive: true })
    .filter((item) => item.isFile() && /\.(mjs|js|json|md|toml|ya?ml)$/.test(item.name))
    .map((item) => path.join(item.parentPath, item.name));
}

const portuguese = (line) => line.match(ACCENT)?.[0] ?? line.match(WORD)?.[0];

test("the detector finds Portuguese and leaves English and code alone", () => {
  for (const line of ["// Lê o contrato", "a execucao falhou", "Rode o comando", "texto para o executor"]) assert.ok(portuguese(line), line);
  for (const line of ["Runs the command.", "user@example.com", "params.para(1)", "/tmp/pasta/x", "--sem-x", "caf\\u00e9"]) assert.equal(portuguese(line), undefined, line);
});

test("code, prompts, schemas, documentation and manifests are in English", () => {
  const found = TARGETS.flatMap(filesUnder).filter((file) => !SKIP.has(file)).flatMap((file) => fs.readFileSync(file, "utf8").split("\n")
    .map((line, i) => ({ word: portuguese(line), at: `${path.relative(ROOT, file)}:${i + 1}`, line })).filter((item) => item.word)
    .map(({ word, at, line }) => `${at} [${word}] ${line.trim().slice(0, 120)}`));
  assert.deepEqual(found, [], `Portuguese text:\n${found.join("\n")}`);
});
