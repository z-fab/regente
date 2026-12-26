import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { contentHash, protectedCriteria } from "./acceptance.mjs";
import { inScope, overlapsScope } from "./checks.mjs";
import { checkoutBase, deliveredLeft, differing, treeContent } from "./delivery.mjs";
import { dirtySplit } from "./guard.mjs";
import { isAgentConfig, weakProof } from "./lifecycle.mjs";
import { fail, step } from "./output.mjs";
import { isSecret } from "./secrets.mjs";
import { readRun, repoKey, runsFor } from "./state.mjs";
import { resolveSha } from "./workspace.mjs";

// follows: an adjustment to a delivery that may still be uncommitted. The contract comes from the delivered
// run and the worktree starts from the main checkout as it is now, not from HEAD.

const INHERITED = ["acceptance", "executor", "model", "effort", "risk", "timeout_sec", "max_attempts", "context_files", "setup"];
// What the user approved in the delivered run: changing any of these needs a new approval.
const APPROVED = ["acceptance", "tests", "executor", "model", "effort", "risk", "context_files", "timeout_sec", "max_attempts", "task_key"];

const equal = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const covered = (item, allowed) => allowed.some((base) => (base.endsWith("/") ? item.startsWith(base) : item === base));
const unique = (list) => [...new Set(list)].sort();
const secretPath = (file) => file.split("/").some(isSecret);

// The delivered run and those it followed, from the oldest.
const chainOf = (repo, chain) => chain.map((id) => readRun(repo, id));

const byDelivery = (a, b) => a.delivered.at.localeCompare(b.delivered.at);

// The deliveries that make up what is in the checkout: the run, those it followed and other adjustments of them.
function familyOf(repo, run) {
  const line = [...(run.follows?.chain || []), run.id];
  return runsFor(repo).filter((item) => item.delivered?.after && (line.includes(item.id) || item.follows?.chain.some((id) => line.includes(id)))).sort(byDelivery).map((item) => item.id);
}

function deliveredBefore(repo, id) {
  const runs = runsFor(repo);
  const run = runs.find((item) => item.id === id);
  if (!run) fail("run_not_found", `follows: there is no run ${id} in this repository.`, { field: "follows" });
  if (!["delivered", "cleaned"].includes(run.status) || !run.delivered?.after || !run.plan_id) {
    fail("follows_not_delivered", undefined, { run: id, next_action: step.status(id) });
  }
  const latest = runs.filter((item) => item.delivered && item.follows?.chain.includes(id)).sort(byDelivery).at(-1);
  if (latest) fail("follows_outdated", `Run ${latest.id} already adjusted the delivery of ${id}. Follow that one.`, { run: id, latest: latest.id });
  return run;
}

// Completes a contract that has `follows` with what the delivered run had, its attached tests included.
// `readContract` gives the plan of a run.
export function inherit(repo, given, readContract) {
  const { follows: id, ...task } = given;
  if (typeof id !== "string") fail("invalid_contract", "follows requires the id of a delivered run.", { field: "follows" });
  for (const field of ["candidates", "allow_dirty_base"]) {
    if (task[field] !== undefined) fail("invalid_contract", `${field} does not go with follows.`, { field });
  }
  const run = deliveredBefore(repo, id);
  const before = readContract(run);
  const old = Object.fromEntries(INHERITED.filter((field) => before[field] !== undefined).map((field) => [field, before[field]]));
  // A model belongs to its executor.
  if (task.executor !== undefined && task.executor !== old.executor) {
    delete old.model;
    delete old.effort;
  }
  for (const item of run.tests?.hidden || []) {
    const file = path.join(repoKey(repo).dir, "hidden", item.sha256);
    if (!fs.existsSync(file) || contentHash(path.dirname(file), item.sha256) !== item.sha256) fail("hidden_test_changed", `The hidden test for ${item.target} changed in the state. Give tests again.`, { field: "tests.hidden" });
  }
  if (run.tests) {
    old.tests = { ...(run.tests.visible.length ? { visible: run.tests.visible } : {}),
      ...(run.tests.hidden.length ? { hidden: run.tests.hidden.map((item) => ({ source: path.join(repoKey(repo).dir, "hidden", item.sha256), target: item.target })) } : {}) };
  }
  // The exact paths an earlier plan added by itself are worked out again on the new base.
  const allowed_paths = run.allowed_paths.filter((item) => !run.follows?.authored.includes(item));
  const approved = { ...before, tests: old.tests, task_key: run.task_key };
  const changed = APPROVED.filter((field) => task[field] !== undefined && !equal(task[field], approved[field]));
  return { task: { ...old, allowed_paths, task_key: run.task_key, ...task },
    previous: { run, allowed_paths, contract: before, changed, chain: familyOf(repo, run) } };
}

// Hidden tests of the contract, by the content of their source.
function hiddenContents(repo, task) {
  return (task.tests?.hidden || []).flatMap(({ source, target }) => {
    const file = path.resolve(repo, source);
    return fs.statSync(file, { throwIfNoEntry: false })?.isFile() ? [{ target, sha: crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex") }] : [];
  });
}

// The state of the main checkout the worktree starts from: HEAD, the local changes in the scope and the files
// of the deliveries it follows. The same checkout always gives the same commit.
function currentBase(repo, chain, allowed, hidden = []) {
  const head = resolveSha(repo, "HEAD");
  const delivered = new Set(chain.flatMap((run) => Object.keys(run.delivered.after)));
  const { in_scope, outside } = dirtySplit(repo, allowed);
  const committed = treeContent(repo, head);
  // From the disk and not from git status: the user may have told git to ignore a delivered file.
  const changed = differing(repo, Object.fromEntries([...delivered].map((file) => [file, committed.get(file) ?? null])));
  const wanted = unique([...in_scope, ...changed]);
  // Also one that a run created: the user may have filled it in since.
  const secret = wanted.filter(secretPath);
  const files = wanted.filter((file) => !secret.includes(file));
  // Before anything enters the git object database, which the executor can read.
  if (hidden.length) {
    const copy = files.find((file) => hidden.some((item) => item.target !== file && item.sha === contentHash(repo, file)));
    if (copy) fail("hidden_test_exposed", `${copy}, in the scope, is a copy of a hidden test, and the executor would read it. Remove it first.`, { field: "tests.hidden" });
  }
  const { base, content, skipped } = checkoutBase(repo, head, files);
  return { head, base, content, left_out: unique([...secret, ...skipped]), outside: outside.filter((file) => !delivered.has(file)) };
}

// True while the checkout is as it was in the plan.
export function sameBase(repo, task) {
  return currentBase(repo, chainOf(repo, task.follows.chain), task.allowed_paths, (task.tests?.hidden || []).map((item) => ({ target: item.target, sha: item.sha256 }))).base === task.base_sha;
}

// Local changes that an agent would obey: its config files, or what a link among them points to.
function touchesAgentConfig(repo, tree, files) {
  const top = fs.realpathSync(repo);
  const links = [...tree].filter(([file, item]) => item.startsWith("120000 ") && isAgentConfig(file) && fs.existsSync(path.join(top, file)))
    .map(([file]) => path.relative(top, fs.realpathSync(path.join(top, file)))).filter(Boolean);
  return files.some((file) => isAgentConfig(file) || links.some((target) => inScope(file, [target])));
}

// The base of an adjustment, what the user changed since the delivery and what needs their approval.
export function followBase(repo, task, previous) {
  const { run, chain, contract } = previous;
  const runs = chainOf(repo, chain);
  const content = Object.assign({}, ...runs.map((item) => item.delivered.after));
  const { gone, lost } = deliveredLeft(repo, run);
  if (gone) fail("follows_undone", undefined, { run: run.id, files: Object.keys(run.delivered.after) });
  const state = currentBase(repo, runs, task.allowed_paths, hiddenContents(repo, task));
  const files = Object.keys(state.content);
  const tree = treeContent(repo, state.base);
  const touched = new Set([...files, ...state.left_out, ...lost]);
  const user_changes = unique([...differing(repo, content).filter((file) => touched.has(file)), ...files.filter((file) => !(file in content))]);

  // A hidden test already in the checkout, at its place, is not hidden any more: the executor may only read it.
  const known = (item) => run.tests?.hidden.find((old) => old.target === item.target && path.basename(item.source) === old.sha256);
  const shown = (task.tests?.hidden || []).filter((item) => known(item) && tree.get(item.target)?.endsWith(` ${known(item).blob}`)).map((item) => item.target);
  const locked = shown.filter((file) => !task.allowed_paths.some((item) => overlapsScope(file, item)));
  const hidden = (task.tests?.hidden || []).filter((item) => !shown.includes(item.target));
  const visible = [...(task.tests?.visible || []), ...locked];
  const tests = hidden.length || visible.length ? { ...(visible.length ? { visible } : {}), ...(hidden.length ? { hidden } : {}) } : undefined;

  // Files the criteria cite that the executor may not change, by scope.
  const cited = (base, allowed_paths) => protectedCriteria(repo, base, { allowed_paths, acceptance: task.acceptance });
  const kept = cited(state.base, task.allowed_paths);
  // One that an earlier run of this chain created was the executor's to write and still is. If the user changed
  // it since, that is a warning for the coordinator, who reads the diff: the file may be the check or the product.
  const committed = new Set(treeContent(repo, state.head).keys());
  const authored = kept.filter((file) => !committed.has(file) && content[file] && !hidden.some((item) => inScope(file, [item.target])));
  const opened = cited(state.base, previous.allowed_paths).filter((file) => !kept.includes(file) && inScope(file, task.allowed_paths));
  const wider = task.allowed_paths.some((item) => !covered(item, previous.allowed_paths));

  const approval_needed = unique([
    ...(wider || opened.length ? ["allowed_paths"] : []), ...previous.changed, ...(locked.length < shown.length ? ["tests"] : []),
    // Both would run or obey, outside the sandbox, what an executor wrote and the user has not approved yet.
    ...(task.setup !== undefined && (task.setup.command || !equal(task.setup, contract.setup)) ? ["setup"] : []),
    ...(touchesAgentConfig(repo, tree, files) ? ["agent_config"] : []),
  ]);
  const edited = authored.filter((file) => tree.get(file) !== content[file]);
  const warnings = [
    ...(edited.length ? [{ code: "acceptance_file_edited", paths: edited, message: `The user changed ${edited.join(", ")}, which an earlier run created and the acceptance criteria cite, and the executor may change it again. If it is a test, check in the diff that nothing the user added was weakened before you accept.` }] : []),
    ...(state.left_out.length ? [{ code: "left_out_of_base", paths: state.left_out, message: `Not copied to the worktree: ${state.left_out.join(", ")}. Regente does not copy sensitive files, submodules or nested repositories.` }] : []),
    ...(authored.length ? [{ code: "acceptance_authored_by_executor", paths: authored, message: `The acceptance criteria cite ${authored.join(", ")}, created by an earlier run: ${weakProof(task.risk)}` }] : []),
  ];
  return { base: state.base, allowed_paths: [...task.allowed_paths, ...authored], tests, outside: state.outside, warnings,
    // base: "<mode> <blob>" of each file that did not come from HEAD, or null when it is not there.
    follows: { run: run.id, chain, head: state.head, base: state.content, authored, left_out: state.left_out }, shown: { run: run.id, files, user_changes, approval_needed } };
}
