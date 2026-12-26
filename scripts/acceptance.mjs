import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { inScope, overlapsScope, relative, runChecks, sandboxFailed } from "./checks.mjs";
import { MAX_BUFFER, gitEnv, gitFailure, repoTop, runGit } from "./git.mjs";
import { MESSAGES, fail } from "./output.mjs";
import { isSecret } from "./secrets.mjs";
import { dropBox, openBoxes, repoKey } from "./state.mjs";

// Coordinator tests (tests.visible and tests.hidden) and the acceptance criteria run with them. Hidden
// tests live only in the state and in disposable copies, in a root next to it: never in the executor's
// worktree, the prompt, the feedback, the git object database or the delivered patch.

const LIMIT = 5 * 1024 * 1024;
const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");
const escapeRe = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// Nothing there: also when a file took the place of a directory on the way.
export function lstat(file) {
  try {
    return fs.lstatSync(file, { throwIfNoEntry: false });
  } catch (error) {
    if (error.code === "ENOTDIR") return undefined;
    throw error;
  }
}

// Content of a path: a file by its hash, a link by its target.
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

// Names that give away a hidden test: the path, the file name (with and without extension), the dotted
// module and the directories the base lacks. What the base or the scope already shows the executor is no secret.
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
      // "login" from login.hidden.test.js is generic; "test_login" from test_login.py is not.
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
// In running text only a name that cannot be mistaken for a common word counts.
const distinctive = (name) => name.length > 4 && /[./_-]/.test(name);

// Checks the contract tests against the base and keeps the hidden ones in the state, by content hash.
// `exposed` lists the checkout files and directories the contract already hands to the executor.
// `inherited` lists hidden tests an earlier run already stored: they keep their first source and its names.
export function storeTests(repo, base, task, { exposed = [], attached = false, inherited = [] } = {}) {
  const { visible = [], hidden = [] } = task.tests;
  const tree = baseTree(repo, base);
  const files = [...tree.keys()];
  for (const item of visible) {
    const found = files.filter((file) => (item.endsWith("/") ? file.startsWith(item) : file === item));
    if (!found.length) fail("invalid_contract", `tests.visible: ${item} does not exist in the base (${base.slice(0, 12)}). Commit the test or pass it in tests.hidden.`, { field: "tests.visible" });
  }
  const blobs = new Set([...tree.values()].map((item) => item.blob));
  const realRepo = fs.realpathSync(repo);
  const dir = path.join(repoKey(repo).dir, "hidden");
  const warnings = [];
  const stored = hidden.map(({ source, target }) => {
    const given = path.resolve(repo, source);
    if (!fs.existsSync(given) || !fs.statSync(given).isFile()) fail("invalid_contract", `tests.hidden: ${source} is not a file.`, { field: "tests.hidden" });
    const real = fs.realpathSync(given);
    if ([given, real].some((file) => isSecret(file))) fail("sensitive_file", `tests.hidden refuses a sensitive file: ${source}`, { field: "tests.hidden" });
    const data = fs.readFileSync(real);
    if (!data.length || data.length > LIMIT) fail("invalid_contract", `tests.hidden: ${source} is empty or larger than ${LIMIT / 1024 / 1024} MB.`, { field: "tests.hidden" });
    const rel = path.relative(realRepo, real);
    const inside = !rel.startsWith("..") && !path.isAbsolute(rel);
    if (inside && inScope(rel, task.allowed_paths)) fail("hidden_test_exposed", `tests.hidden: ${source} is inside allowed_paths.`, { field: "tests.hidden" });
    const blob = runGit(repo, ["hash-object", "--no-filters", "--", real]).trim();
    if ((inside && tree.has(rel)) || blobs.has(blob)) fail("hidden_test_exposed", `tests.hidden: ${source} is already in the base, so the executor would see it in the worktree.`, { field: "tests.hidden" });
    if (exposed.some((item) => real === item || real.startsWith(item + path.sep) || (fs.statSync(item).isFile() && sha256(fs.readFileSync(item)) === sha256(data)))) {
      fail("hidden_test_exposed", `tests.hidden: ${source} also goes to the executor through context_files or setup.`, { field: "tests.hidden" });
    }
    if (inside) warnings.push({ code: "hidden_test_in_checkout", source, message: `${source} is in the main checkout, which the executor can read. Regente already kept a copy: remove the file from there before the run.` });
    for (let parent = path.posix.dirname(target); parent !== "."; parent = path.posix.dirname(parent)) {
      if (tree.has(parent)) fail("invalid_contract", `tests.hidden: ${parent} is a link or file in the base; use the real path in target.`, { field: "tests.hidden" });
    }
    if (files.some((file) => file.startsWith(`${target}/`))) fail("invalid_contract", `tests.hidden: target ${target} is a directory in the base.`, { field: "tests.hidden" });
    const sha = sha256(data);
    const before = inherited.find((item) => item.target === target && item.sha256 === sha);
    if (before) {
      const first = path.resolve(repo, before.source);
      const places = [first, ...(fs.existsSync(first) ? [fs.realpathSync(first)] : [])];
      if (exposed.some((item) => places.some((file) => file === item || file.startsWith(item + path.sep)))) fail("hidden_test_exposed", `tests.hidden: the source of ${target} also goes to the executor through context_files or setup.`, { field: "tests.hidden" });
      return { ...before, names: [...new Set([...before.names, ...secretNames(tree, task.allowed_paths, target, [])])] };
    }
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
    if (named) fail("hidden_test_exposed", `The brief, allowed_paths or setup names a hidden test (${named}), and the executor would read it. Remove the mention.`, { field: "brief" });
  }
  return { tests: { visible, hidden: stored }, warnings };
}

function readHidden(repo, item) {
  const data = fs.readFileSync(path.join(repoKey(repo).dir, "hidden", item.sha256));
  if (sha256(data) !== item.sha256) fail("hidden_test_changed", `The hidden test for ${item.target} changed in the state. Create a new plan.`);
  return data;
}

const hiddenOf = (run) => run.tests?.hidden || [];

function citesHidden(run, argv) {
  return hiddenOf(run).some((item) => item.names.some((name) => argv.some((arg) => mentions(arg, name))));
}

// How a criterion appears to the executor and the reviewer: the command or, if it names a hidden test, only its number.
export function criterionName(run, argv) {
  return citesHidden(run, argv) ? `criterion ${run.acceptance.findIndex((item) => JSON.stringify(item) === JSON.stringify(argv)) + 1}` : JSON.stringify(argv);
}

export function criteriaLines(run) {
  return (run.acceptance || []).map((argv) => `- ${criterionName(run, argv)}${citesHidden(run, argv) ? ": checked later with coordinator tests that you do not receive" : ""}`);
}

// Removes the names and lines of hidden tests from a text that goes to the executor. Best effort: a line
// under 8 characters or only of punctuation says too little and would eat common text, and a paraphrase passes.
export function redact(run, text) {
  let out = text;
  for (const item of hiddenOf(run)) {
    const lines = readHidden(run.repo, item).toString("utf8").split("\n").map((line) => line.trim()).filter((line) => line.length >= 8 && /[\p{L}\p{N}]/u.test(line));
    // The longest first: a short line may be part of another.
    for (const line of [...new Set(lines)].sort((a, b) => b.length - a.length)) out = out.replaceAll(line, "[hidden test]");
  }
  const names = [...new Set(hiddenOf(run).flatMap((item) => item.names))].filter(distinctive).sort((a, b) => b.length - a.length);
  for (const name of names) out = out.replace(new RegExp(`(^|[^A-Za-z0-9_-])${escapeRe(name)}(?![A-Za-z0-9_-])`, "gi"), "$1[hidden test]");
  return out;
}

// Failed criteria, as the executor may see them. With hidden tests, only the output of the repeat run
// without them (check.visible) is sent; without that, only the criterion name.
export function feedbackChecks(run, checks) {
  return checks.filter((check) => check.exit_code !== 0 && !sandboxFailed(check)).map((check) => {
    const shown = hiddenOf(run).length ? check.visible : check;
    if (!shown) return { criterion: criterionName(run, check.argv), hidden: true };
    return { criterion: criterionName(run, shown.argv), exit_code: shown.exit_code, detail: String(shown.detail || "").slice(-1500) };
  });
}

// Also matches when the argument names something below `file` ("lib/a.sh" cites the link or submodule "lib").
const cites = (arg, file) => new RegExp(`(^|[^\\w./-])(\\./)?${escapeRe(file)}(?![\\w-]|\\.\\w)`, "i").test(arg);
const citedIn = (acceptance = [], files) => files.filter((file) => acceptance.some((argv) => argv.some((arg) => cites(arg, file))));

const same = (a, b) => inScope(a, [b]) && inScope(b, [a]);
const key = (file) => file.normalize("NFC").toLowerCase();

// What a path is in the base. `has`: file, link or submodule; `under`: it is below one of them, so it
// exists only if the executor replaces that with a directory; `dirs`: the directories.
function baseIndex(repo, base) {
  const files = [...baseTree(repo, base).keys()];
  const known = new Set(files.map(key));
  const parents = (file) => file.split("/").slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join("/"));
  return { files, dirs: new Set([...known].flatMap(parents)), has: (file) => known.has(key(file)), under: (file) => parents(key(file)).some((dir) => known.has(dir)) };
}

// Paths cited in a criterion that are already in the base, or below one of its links, submodules or files,
// and that allowed_paths does not list by exact path: the executor may not change or remove them. What it
// creates in an allowed directory is not included. Without `paths`, checks every base path in the scope.
export function protectedCriteria(repo, base, { allowed_paths, acceptance }, paths) {
  const listed = (file) => allowed_paths.some((item) => !item.endsWith("/") && same(file, item));
  if (!paths) return citedIn(acceptance, baseIndex(repo, base).files.filter((file) => inScope(file, allowed_paths) && !listed(file)));
  const cited = citedIn(acceptance, paths).filter((file) => !listed(file));
  if (!cited.length) return cited;
  const index = baseIndex(repo, base);
  return cited.filter((file) => index.has(file) || index.under(file));
}

// Diff paths cited in a criterion and created by the executor. The target of a hidden test is not
// included: the criteria run with the coordinator's file in its place.
export function authoredCriteria(run, paths) {
  const cited = citedIn(run.acceptance, paths).filter((file) => !hiddenOf(run).some((item) => same(file, item.target)));
  if (!cited.length) return cited;
  const index = baseIndex(run.repo, run.base_sha);
  return cited.filter((file) => !index.has(file));
}

// Hidden tests that no criterion names by path, module or directory. A general command (npm test) may still
// run them, so this is only a warning.
export function uncitedHidden(acceptance, hidden = []) {
  const args = acceptance.flat();
  const folder = (dir) => (dir === "." ? /^\.\/?(\.\.\.)?$/ : new RegExp(`(^|[^\\w./-])(\\./)?${escapeRe(dir)}(/?($|[\\s"'\`;|&<>()=:,])|/[^\\s/]*(\\.\\.\\.|[*?{[]))`, "i"));
  const above = (target) => target.split("/").map((_, i, parts) => parts.slice(0, i).join("/") || ".");
  const named = (item) => args.some((arg) => cites(arg, item.target) || item.names.some((name) => mentions(arg, name)) || above(item.target).some((dir) => folder(dir).test(arg)));
  const targets = hidden.filter((item) => !named(item)).map((item) => item.target);
  return targets.length ? [{ code: "hidden_test_not_cited", paths: targets,
    message: `No criterion names ${targets.join(", ")} or its folder. If no command runs it, the hidden test checks nothing: confirm that one does, or add a criterion for it.` }] : [];
}

// Diff paths where a hidden test goes: the criteria run with the hidden test in place of what the diff delivers.
export function maskedByHidden(run, paths) {
  return paths.filter((file) => hiddenOf(run).some((item) => overlapsScope(file, item.target)));
}

// Paths cited in a criterion that the base lacks and that fit in an allowed directory.
export function missingCriteria(repo, base, { allowed_paths, acceptance, tests }) {
  const index = baseIndex(repo, base);
  const cited = acceptance.flat().flatMap((arg) => arg.split(/[\s"'`;|&<>()=:,]+/)).map((word) => word.replace(/^(\.\/)+/, ""));
  return [...new Set(cited)].filter((file) => relative(file) && !file.endsWith("/") && !/[${}]/.test(file)
    && allowed_paths.some((item) => inScope(file, [item]) && !same(file, item))
    && !index.has(file) && !index.under(file) && !index.dirs.has(key(file))
    && !tests?.hidden?.some((item) => same(file, item.target)));
}

// A diff that touches what judges it: a visible test, a protected path cited in a criterion or a copy of
// a hidden test.
export function tamperError(run, diff) {
  const hidden = hiddenOf(run);
  const found = (error, files) => (files.length ? { error, message: MESSAGES[error], files } : null);
  return found("hidden_test_leaked", diff.paths.filter((file) => hidden.some((item) => diff.blobs[file]?.endsWith(` ${item.blob}`))))
    || found("tests_tampered", diff.paths.filter((file) => inScope(file, run.tests?.visible)))
    || found("acceptance_tampered", protectedCriteria(run.repo, run.base_sha, run, diff.paths).filter((file) => !hidden.some((item) => same(file, item.target))));
}

// Writes inside the copy without following links: a link or file along the path is replaced by a directory.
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

// Disposable copy of a worktree, with the visible tests as they are in `ref` and, if asked, the hidden ones.
function makeBox(run, source, ref, withHidden) {
  const box = fs.mkdtempSync(path.join(openBoxes(run.repo, run.id), "box-"));
  try {
    fs.cpSync(source, box, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true, mode: fs.constants.COPYFILE_FICLONE,
      filter: (file) => { const stat = lstat(file); return Boolean(stat) && (stat.isFile() || stat.isDirectory() || stat.isSymbolicLink()); } });
    if (run.tests?.visible.length) {
      for (const [file, { mode, blob }] of baseTree(run.repo, ref)) {
        if (!mode.startsWith("100") || !run.tests.visible.some((item) => (item.endsWith("/") ? file.startsWith(item) : file === item))) continue;
        // As a checkout would write it (line endings, Git LFS), with the attributes of the main checkout.
        const args = ["cat-file", "--filters", `--path=${file}`, blob];
        const show = spawnSync("git", args, { cwd: repoTop(run.repo), env: gitEnv(), maxBuffer: MAX_BUFFER });
        if (show.status !== 0) fail("git_failed", gitFailure(args, show));
        place(box, file, show.stdout, mode === "100755");
      }
    }
    if (withHidden) for (const item of hiddenOf(run)) place(box, item.target, readHidden(run.repo, item), item.executable);
    return box;
  } catch (error) {
    dropBox(box);
    throw error;
  }
}

// Fingerprint of the files in the copy. Read-only: a `git add` here would write the hidden tests to the
// object database, which the executor can reach.
function fingerprint(run, box, gitDir) {
  const args = ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "--git-dir", gitDir, "--work-tree", box, "ls-files", "-z", "-co", "--exclude-standard"];
  const result = spawnSync("git", args, { cwd: box, env: gitEnv(), encoding: "utf8", maxBuffer: MAX_BUFFER });
  if (result.status !== 0) fail("git_failed", gitFailure(args, result));
  const files = new Set([...result.stdout.split("\0").filter(Boolean), ...hiddenOf(run).map((item) => item.target)]);
  // A criterion that only makes a file executable also changes what is delivered.
  return new Map([...files].map((file) => {
    const stat = lstat(path.join(box, file));
    return [file, `${stat?.isFile() && stat.mode & 0o111 ? "x:" : ""}${contentHash(box, file)}`];
  }));
}

// Runs the acceptance criteria in a disposable copy of `source`, with the coordinator tests on top. With
// hidden tests, the criteria that do not name them run first in a copy without them, and only that output
// may go to the executor: nothing left by the hidden round reaches it. If a criterion fails only with them,
// the hidden test is the cause. If `paths`, those of the diff, include the place of a hidden test, every
// criterion runs first without the hidden ones and must pass: the diff delivers that file, or its removal. `all` is the
// baseline, without feedback. `mutated` lists what the criteria changed.
export function runCriteria(run, source, { gitDir, ref = run.base_sha, all = false, paths = [] }) {
  const inBox = (withHidden, work) => {
    const box = makeBox(run, source, ref, withHidden);
    try {
      return work({ ...run, worktree: box }, box);
    } finally {
      dropBox(box);
    }
  };
  const replaced = !all && maskedByHidden(run, paths).length > 0;
  const open = !all && hiddenOf(run).length ? run.acceptance.filter((argv) => replaced || !citesHidden(run, argv)) : [];
  const measured = (target, box) => {
    const before = fingerprint(run, box, gitDir);
    const done = runChecks(target, { all, source });
    const after = fingerprint(run, box, gitDir);
    return { checks: done, mutated: [...new Set([...before.keys(), ...after.keys()])].filter((file) => before.get(file) !== after.get(file)).sort() };
  };
  const { checks: plain, mutated: early } = open.length ? inBox(false, (target, box) => measured({ ...target, acceptance: open }, box)) : { checks: [], mutated: [] };
  const { checks, mutated: late } = inBox(true, measured);
  const mutated = replaced ? [...new Set([...early, ...late])].sort() : late;
  const failed = checks.find((check) => check.exit_code !== 0);
  const seen = plain.at(-1);
  const sameArgv = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  if (replaced && !failed && seen.exit_code !== 0) {
    const shown = { argv: seen.argv, exit_code: seen.exit_code, detail: seen.detail };
    return { checks: checks.map((check) => (sameArgv(check.argv, seen.argv) ? { ...seen, visible: shown } : check)), mutated };
  }
  if (all || !failed || !hiddenOf(run).length || sandboxFailed(failed)) return { checks, mutated };
  const position = (argv) => run.acceptance.findIndex((item) => sameArgv(item, argv));
  if (!citesHidden(run, failed.argv) && seen.exit_code !== 0 && !sandboxFailed(seen) && position(seen.argv) <= position(failed.argv)) {
    failed.visible = { argv: seen.argv, exit_code: seen.exit_code, detail: seen.detail };
  } else {
    failed.hidden = true;
  }
  return { checks, mutated };
}
