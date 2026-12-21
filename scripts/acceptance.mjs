import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { inScope, overlapsScope, runChecks, sandboxFailed } from "./checks.mjs";
import { MAX_BUFFER, gitEnv, gitFailure, runGit } from "./git.mjs";
import { MESSAGES, fail } from "./output.mjs";
import { isSecret } from "./secrets.mjs";
import { ensureDir, repoKey } from "./state.mjs";

// Testes do coordenador (tests.visible e tests.hidden) e a execução dos critérios com eles. Os ocultos
// ficam só no estado e em cópias descartáveis, também no estado: nunca na worktree do executor, no
// prompt, no feedback, no banco de objetos do git nem no patch entregue.

const LIMIT = 5 * 1024 * 1024;
const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");
const escapeRe = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const lstat = (file) => fs.lstatSync(file, { throwIfNoEntry: false });

// Conteúdo de um caminho: arquivo pelo hash, link pelo destino.
export function contentHash(top, file) {
  const full = path.join(top, file);
  const stat = lstat(full);
  if (!stat) return "missing";
  if (stat.isSymbolicLink()) return `link:${fs.readlinkSync(full)}`;
  if (stat.isDirectory()) return "dir";
  if (stat.size > 200 * 1024 * 1024) return `size:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.ino}`;
  return sha256(fs.readFileSync(full));
}

function baseTree(repo, ref) {
  const tree = new Map();
  for (const line of runGit(repo, ["ls-tree", "-r", "-z", ref]).split("\0").filter(Boolean)) {
    const tab = line.indexOf("\t");
    const [mode, , blob] = line.slice(0, tab).split(" ");
    tree.set(line.slice(tab + 1), { mode, blob });
  }
  return tree;
}

// Nomes que denunciam um teste oculto: o caminho, o nome do arquivo (com e sem extensão), o módulo com
// pontos e as pastas que a base não tem. O que a base ou o escopo já mostram ao executor não é segredo.
function secretNames(tree, allowed, target, source) {
  const files = [...tree.keys()];
  const known = new Set(files.flatMap((file) => {
    const base = path.posix.basename(file);
    return [base, base.split(".")[0]];
  }));
  const names = new Set();
  const addFile = (file) => {
    const base = path.posix.basename(file);
    const parts = base.split(".");
    for (let i = parts.length; i > 0; i -= 1) {
      const name = parts.slice(0, i).join(".");
      // "login" de login.hidden.test.js é genérico; o "test_login" de test_login.py, não.
      if (name && (i > 1 || parts.length <= 2) && !known.has(name)) names.add(name);
    }
  };
  if (!tree.has(target)) {
    names.add(target);
    addFile(target);
    const module = target.replace(/\.[^./]+$/, "").split("/");
    if (module.length > 1) names.add(module.join("."));
  }
  for (const item of source) {
    names.add(item);
    addFile(item);
  }
  for (let dir = path.posix.dirname(target); dir !== "."; dir = path.posix.dirname(dir)) {
    if (!files.some((file) => file.startsWith(`${dir}/`)) && !inScope(dir, allowed)) names.add(dir);
  }
  return [...names];
}

const mentions = (text, name) => new RegExp(`(^|[^A-Za-z0-9_-])${escapeRe(name)}(?![A-Za-z0-9_-])`, "i").test(text);
// Num texto corrido só conta o nome que não se confunde com uma palavra comum.
const distinctive = (name) => name.length > 4 && /[./_-]/.test(name);

// Confere os testes do contrato contra a base e guarda os ocultos no estado, pelo hash do conteúdo.
// `exposed` são os arquivos e pastas do checkout que o contrato já entrega ao executor.
export function storeTests(repo, base, task, { exposed = [], attached = false } = {}) {
  const { visible = [], hidden = [] } = task.tests;
  const tree = baseTree(repo, base);
  const files = [...tree.keys()];
  for (const item of visible) {
    const found = files.filter((file) => (item.endsWith("/") ? file.startsWith(item) : file === item));
    if (!found.length) fail("invalid_contract", `tests.visible: ${item} não existe na base (${base.slice(0, 12)}). Commite o teste ou passe-o em tests.hidden.`, { field: "tests.visible" });
  }
  const blobs = new Set([...tree.values()].map((item) => item.blob));
  const realRepo = fs.realpathSync(repo);
  const dir = path.join(repoKey(repo).dir, "hidden");
  const warnings = [];
  const stored = hidden.map(({ source, target }) => {
    const given = path.resolve(repo, source);
    if (!fs.existsSync(given) || !fs.statSync(given).isFile()) fail("invalid_contract", `tests.hidden: ${source} não é um arquivo.`, { field: "tests.hidden" });
    const real = fs.realpathSync(given);
    if ([given, real].some((file) => isSecret(file))) fail("sensitive_file", `tests.hidden recusa arquivo sensível: ${source}`, { field: "tests.hidden" });
    const data = fs.readFileSync(real);
    if (!data.length || data.length > LIMIT) fail("invalid_contract", `tests.hidden: ${source} está vazio ou passa de ${LIMIT / 1024 / 1024} MB.`, { field: "tests.hidden" });
    const rel = path.relative(realRepo, real);
    const inside = !rel.startsWith("..") && !path.isAbsolute(rel);
    if (inside && inScope(rel, task.allowed_paths)) fail("hidden_test_exposed", `tests.hidden: ${source} está dentro de allowed_paths.`, { field: "tests.hidden" });
    const blob = runGit(repo, ["hash-object", "--no-filters", "--", real]).trim();
    if ((inside && tree.has(rel)) || blobs.has(blob)) fail("hidden_test_exposed", `tests.hidden: ${source} já está na base, e o executor o veria na worktree.`, { field: "tests.hidden" });
    if (exposed.some((item) => real === item || real.startsWith(item + path.sep) || (fs.statSync(item).isFile() && sha256(fs.readFileSync(item)) === sha256(data)))) {
      fail("hidden_test_exposed", `tests.hidden: ${source} também vai ao executor por context_files ou setup.`, { field: "tests.hidden" });
    }
    if (inside) warnings.push({ code: "hidden_test_in_checkout", source, message: `${source} está no checkout principal, que o executor pode ler. O Regente já guardou uma cópia: tire o arquivo de lá antes do run.` });
    for (let parent = path.posix.dirname(target); parent !== "."; parent = path.posix.dirname(parent)) {
      if (tree.has(parent)) fail("invalid_contract", `tests.hidden: ${parent} é um link ou arquivo na base; use o caminho real em target.`, { field: "tests.hidden" });
    }
    if (files.some((file) => file.startsWith(`${target}/`))) fail("invalid_contract", `tests.hidden: target ${target} é uma pasta na base.`, { field: "tests.hidden" });
    const sha = sha256(data);
    const file = path.join(dir, sha);
    if (!fs.existsSync(file)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString("hex")}`;
      fs.writeFileSync(tmp, data, { mode: 0o400 });
      fs.renameSync(tmp, file);
    }
    return { source, target, sha256: sha, blob, executable: Boolean(fs.statSync(real).mode & 0o111),
      names: secretNames(tree, task.allowed_paths, target, attached ? [] : [...new Set([source, real])]) };
  });
  if (!attached) {
    const shown = [task.brief, task.setup?.command || "", ...task.allowed_paths].join("\n");
    const named = stored.flatMap((item) => item.names).find((name) => distinctive(name) && mentions(shown, name));
    if (named) fail("hidden_test_exposed", `O brief, o allowed_paths ou o setup cita um teste oculto (${named}), e o executor leria. Tire a menção.`, { field: "brief" });
  }
  return { tests: { visible, hidden: stored }, warnings };
}

function readHidden(repo, item) {
  const data = fs.readFileSync(path.join(repoKey(repo).dir, "hidden", item.sha256));
  if (sha256(data) !== item.sha256) fail("hidden_test_changed", `O teste oculto de ${item.target} mudou no estado. Gere um novo plano.`);
  return data;
}

const hiddenOf = (run) => run.tests?.hidden || [];

function citesHidden(run, argv) {
  return hiddenOf(run).some((item) => item.names.some((name) => argv.some((arg) => mentions(arg, name))));
}

// Como um critério aparece para o executor e o revisor: o comando ou, se ele cita um teste oculto, só o número.
export function criterionName(run, argv) {
  return citesHidden(run, argv) ? `critério ${run.acceptance.findIndex((item) => JSON.stringify(item) === JSON.stringify(argv)) + 1}` : JSON.stringify(argv);
}

export function criteriaLines(run) {
  return (run.acceptance || []).map((argv) => `- ${criterionName(run, argv)}${citesHidden(run, argv) ? ": conferido depois com testes do coordenador, que você não recebe" : ""}`);
}

// Tira de um texto que vai ao executor os nomes e as linhas dos testes ocultos.
export function redact(run, text) {
  let out = text;
  for (const item of hiddenOf(run)) {
    const lines = readHidden(run.repo, item).toString("utf8").split("\n").map((line) => line.trim()).filter((line) => line.length >= 16);
    for (const line of new Set(lines)) out = out.replaceAll(line, "[teste oculto]");
  }
  const names = [...new Set(hiddenOf(run).flatMap((item) => item.names))].filter(distinctive).sort((a, b) => b.length - a.length);
  for (const name of names) out = out.replace(new RegExp(`(^|[^A-Za-z0-9_-])${escapeRe(name)}(?![A-Za-z0-9_-])`, "gi"), "$1[teste oculto]");
  return out;
}

// Critérios que falharam, como o executor pode vê-los. Com testes ocultos, só vai a saída da repetição
// feita sem eles (check.visible); sem ela, só o nome do critério.
export function feedbackChecks(run, checks) {
  return checks.filter((check) => check.exit_code !== 0 && !sandboxFailed(check)).map((check) => {
    const shown = hiddenOf(run).length ? check.visible : check;
    if (!shown) return { criterion: criterionName(run, check.argv), hidden: true };
    return { criterion: criterionName(run, shown.argv), exit_code: shown.exit_code, detail: String(shown.detail || "").slice(-1500) };
  });
}

const cites = (arg, file) => new RegExp(`(^|[^\\w./-])(\\./)?${escapeRe(file)}(?![\\w/-]|\\.\\w)`, "i").test(arg);

const same = (a, b) => inScope(a, [b]) && inScope(b, [a]);

// Arquivos que já estão na base, são citados num critério e não aparecem em allowed_paths pelo caminho
// exato: o executor não pode alterá-los nem removê-los. O que ele cria numa pasta permitida não entra.
// Sem `paths`, confere todos os da base que o escopo cobre.
export function protectedCriteria(repo, base, { allowed_paths, acceptance = [] }, paths) {
  const key = (file) => file.normalize("NFC").toLowerCase();
  const inBase = () => [...baseTree(repo, base).keys()];
  const cited = (paths ?? inBase().filter((file) => inScope(file, allowed_paths))).filter((file) =>
    !allowed_paths.some((item) => !item.endsWith("/") && same(file, item)) && acceptance.some((argv) => argv.some((arg) => cites(arg, file))));
  if (!paths || !cited.length) return cited;
  const known = new Set(inBase().map(key));
  return cited.filter((file) => known.has(key(file)));
}

// Diff que mexe no que o julga: teste visível, arquivo da base citado num critério ou uma cópia de
// teste oculto.
export function tamperError(run, diff) {
  const hidden = hiddenOf(run);
  const found = (error, files) => (files.length ? { error, message: MESSAGES[error], files } : null);
  return found("hidden_test_leaked", diff.paths.filter((file) => hidden.some((item) => diff.blobs[file]?.endsWith(` ${item.blob}`))))
    || found("tests_tampered", diff.paths.filter((file) => inScope(file, run.tests?.visible)))
    || found("acceptance_tampered", protectedCriteria(run.repo, run.base_sha, run, diff.paths).filter((file) => !hidden.some((item) => same(file, item.target))));
}

export function boxesDir(repo, id) {
  return path.join(repoKey(repo).dir, "boxes", id);
}

function removeTree(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Pasta sem permissão de escrita (cache de módulos, por exemplo).
    spawnSync("chmod", ["-R", "u+w", dir]);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export function dropBoxes(repo, id) {
  removeTree(boxesDir(repo, id));
}

// Grava dentro da cópia sem seguir link: um link ou arquivo no meio do caminho dá lugar a uma pasta.
function place(box, rel, data, executable) {
  const parts = rel.split("/");
  let dir = box;
  for (const part of parts.slice(0, -1)) {
    dir = path.join(dir, part);
    const stat = lstat(dir);
    if (stat && !stat.isDirectory()) fs.unlinkSync(dir);
    if (!stat?.isDirectory()) fs.mkdirSync(dir);
  }
  const file = path.join(dir, parts.at(-1));
  fs.rmSync(file, { recursive: true, force: true });
  fs.writeFileSync(file, data, { flag: "wx" });
  fs.chmodSync(file, executable ? 0o755 : 0o644);
}

// Cópia descartável de uma worktree, com os testes visíveis como estão em `ref` e, se pedido, os ocultos.
function makeBox(run, source, ref, withHidden) {
  const dir = boxesDir(run.repo, run.id);
  ensureDir(dir);
  const box = path.join(dir, crypto.randomBytes(4).toString("hex"));
  try {
    fs.cpSync(source, box, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true, mode: fs.constants.COPYFILE_FICLONE,
      filter: (file) => { const stat = lstat(file); return Boolean(stat) && (stat.isFile() || stat.isDirectory() || stat.isSymbolicLink()); } });
    if (run.tests?.visible.length) {
      for (const [file, { mode, blob }] of baseTree(run.repo, ref)) {
        if (!mode.startsWith("100") || !run.tests.visible.some((item) => (item.endsWith("/") ? file.startsWith(item) : file === item))) continue;
        const show = spawnSync("git", ["cat-file", "blob", blob], { cwd: run.repo, env: gitEnv(), maxBuffer: MAX_BUFFER });
        if (show.status !== 0) fail("git_failed", gitFailure(["cat-file", "blob", blob], show));
        place(box, file, show.stdout, mode === "100755");
      }
    }
    if (withHidden) for (const item of hiddenOf(run)) place(box, item.target, readHidden(run.repo, item), item.executable);
    return box;
  } catch (error) {
    removeTree(box);
    throw error;
  }
}

// Retrato dos arquivos da cópia. Só lê: um `git add` aqui gravaria os ocultos no banco de objetos, que
// o executor alcança.
function fingerprint(run, box, gitDir) {
  const args = ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "--git-dir", gitDir, "--work-tree", box, "ls-files", "-z", "-co", "--exclude-standard"];
  const result = spawnSync("git", args, { cwd: box, env: gitEnv(), encoding: "utf8", maxBuffer: MAX_BUFFER });
  if (result.status !== 0) fail("git_failed", gitFailure(args, result));
  const files = new Set([...result.stdout.split("\0").filter(Boolean), ...hiddenOf(run).map((item) => item.target)]);
  return new Map([...files].map((file) => [file, contentHash(box, file)]));
}

// Roda os critérios numa cópia descartável de `source`, com os testes do coordenador por cima. Um
// critério que falha com os ocultos e não os cita roda de novo numa cópia sem eles: se passa, a culpa é
// do teste oculto; se falha, essa saída pode ir ao executor. `mutated` lista o que os critérios mudaram.
export function runCriteria(run, source, { gitDir, ref = run.base_sha, all = false }) {
  const box = makeBox(run, source, ref, true);
  let checks, mutated;
  try {
    const before = fingerprint(run, box, gitDir);
    checks = runChecks({ ...run, worktree: box }, { all });
    const after = fingerprint(run, box, gitDir);
    mutated = [...new Set([...before.keys(), ...after.keys()])].filter((file) => before.get(file) !== after.get(file)).sort();
  } finally {
    removeTree(box);
  }
  const index = checks.findIndex((check) => check.exit_code !== 0);
  const failed = checks[index];
  if (all || !failed || !hiddenOf(run).length || sandboxFailed(failed)) return { checks, mutated };
  if (citesHidden(run, failed.argv)) failed.hidden = true;
  else if (failed.timed_out) failed.visible = { argv: failed.argv, exit_code: failed.exit_code, detail: failed.detail };
  else {
    const plain = makeBox(run, source, ref, false);
    try {
      const again = runChecks({ worktree: plain, acceptance: run.acceptance.slice(0, index + 1).filter((argv) => !citesHidden(run, argv)) });
      const visible = again.find((check) => check.exit_code !== 0 && !sandboxFailed(check));
      if (visible) failed.visible = { argv: visible.argv, exit_code: visible.exit_code, detail: visible.detail };
      else failed.hidden = true;
    } finally {
      removeTree(plain);
    }
  }
  return { checks, mutated };
}
