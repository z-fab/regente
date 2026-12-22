import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { loadConfig, parseSpec } from "./config.mjs";
import { insideClaudeCode } from "./executors.mjs";
import { gitEnv, gitOk, repoTop, runGit } from "./git.mjs";
import { porcelain, snapshot, snapshotDiff } from "./guard.mjs";
import { assertFlag, readInput } from "./input.mjs";
import { agentCall } from "./lifecycle.mjs";
import { complete, errorResult, fail } from "./output.mjs";
import { onExit } from "./process.mjs";
import { activitySpec, copyAttachments, readOnlyHint, runReadOnly, visualOnly, warnRepoDefault } from "./readonly.mjs";
import { ensureDir, repoKey, safeName, stateRoot } from "./state.mjs";

// Consultation with one or more models.

// Writes the answer to an exclusive temporary file in the same directory and renames it into place: a
// link found there is replaced, never followed.
function writeAnswer(file, text) {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${crypto.randomBytes(4).toString("hex")}.tmp`);
  fs.writeFileSync(tmp, text, { flag: "wx", mode: 0o600 });
  fs.renameSync(tmp, file);
}

// Inside Claude Code, Claude does not run as a process: the consultation becomes a ready prompt for the
// subagent, through the Agent tool.
function claudeHandoff(spec, prompt) {
  const file = path.join(stateRoot(), "handoffs", `ask-${new Date().toISOString().replace(/[:.]/g, "-")}-${safeName(spec.model || "default")}-${crypto.randomBytes(2).toString("hex")}.md`);
  ensureDir(path.dirname(file));
  fs.writeFileSync(file, prompt, { mode: 0o600 });
  return { executor: "claude", model: spec.model, effort: spec.effort, via: "agent_tool", subagent_type: "regente:review", prompt_file: file,
    instructions: `${agentCall("regente:review", spec.model, file)} The subagent reads the code at the commit given in the prompt (git show, git ls-tree) and edits nothing; the answer is free text, not the review JSON.` };
}

function askContext(opts) {
  const top = repoTop(path.resolve(opts.repo || process.cwd()));
  if (opts["only-attachments"]) {
    if (opts.base) fail("invalid_arguments", "--base does not apply to --only-attachments.", { flag: "--base" });
    return { top };
  }
  const requested = opts.base ?? "HEAD";
  const resolved_sha = runGit(top, ["rev-parse", "--verify", "--end-of-options", requested + "^{commit}"]).trim();
  const comparison = opts.base ? requested : gitOk(top, ["rev-parse", "--verify", "@{upstream}"]) ? "@{upstream}" : null;
  const [ahead, behind] = comparison
    ? runGit(top, ["rev-list", "--left-right", "--count", "HEAD..." + (opts.base ? resolved_sha : comparison)]).trim().split(/\s+/).map(Number)
    : [null, null];
  return { top, base: { requested, resolved_sha, local_changes: Boolean(porcelain(top).trim()), comparison,
    ahead, behind, remote_freshness: "not_fetched" } };
}

// Panel: 2 or 3 consultations in parallel, with explicit executor:model (--panel) or the ask default from the config.
async function panel(opts, list) {
  assertFlag(opts, "check");
  if (opts.executor || opts.model || opts["only-attachments"]) fail("invalid_arguments", "Use --panel without --executor, --model or --only-attachments: the executors and models come from --panel itself. In a panel, --out is a directory.", { flag: "--panel" });
  if (!opts.question) fail("invalid_arguments", "Use --question - or --question <file>.", { flag: "--question" });
  const entries = list ?? String(opts.panel === true ? "" : opts.panel).split(",").map((entry) => entry.trim());
  if (![2, 3].includes(entries.length) || new Set(entries).size !== entries.length) {
    fail("invalid_arguments", "Use --panel with 2 or 3 distinct executor:model entries, such as codex:gpt-x,cursor:grok-y. The same executor with different models is allowed.", { flag: "--panel" });
  }
  const selected = entries.map((entry) => parseSpec(entry, "--panel"));
  const question = readInput("--question", opts.question).trim();
  if (!question) fail("invalid_arguments", "Empty question.", { flag: "--question" });
  const context = askContext(opts);
  const specs = selected.map((s) => activitySpec("ask", { ...opts, ...s }, context.top));
  let outDir = opts.out ? path.resolve(opts.out) : null;
  if (outDir && fs.existsSync(outDir) && !fs.statSync(outDir).isDirectory()) fail("invalid_arguments", "In a panel, --out is a directory (one answer per model).", { flag: "--out" });
  if (outDir && fs.existsSync(outDir)) outDir = fs.realpathSync(outDir);
  const entryOut = (s) => outDir ? path.join(outDir, `${s.executor}-${safeName(s.model || "default")}.md`) : undefined;
  for (const s of selected) {
    const file = entryOut(s);
    if (file && fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) fail("invalid_arguments", `--out: ${file} is a link. Use a new directory.`, { flag: "--out" });
  }
  if (opts.check === true) {
    const checked = specs.map((spec) => ({ executor: spec.executor, model: spec.model, effort: spec.effort, family: spec.family,
      via: spec.executor === "claude" && insideClaudeCode() ? "agent_tool" : "cli", ...(outDir ? { out: entryOut(spec) } : {}) }));
    return { code: 0, body: { check: true, entries: checked, base: context.base, message: "The combination is valid. Run the same command without --check." } };
  }
  if (outDir) ensureDir(outDir);
  const results = await Promise.allSettled(selected.map((s, i) => ask({ ...opts, ...s, out: entryOut(s) }, context, question, i)));
  const answers = results.map((r, i) => {
    const { body } = complete(r.status === "rejected" ? errorResult(r.reason) : r.value);
    return { answer_ok: false, ...selected[i], ...body };
  });
  answers.forEach((a,i) => opts.progress?.(i, {executor:a.executor, model:a.model,
    state:a.answer_ok ? "completed" : "failed", error:a.error, answer_file:a.answer_file}));
  const partial = answers.some(a => a.error) && answers.some(a => !a.error);
  const mainChanged = answers.some(a => a.main_changes?.length);
  const handoffs = answers.filter(a => a.handoff);
  const failed = answers.some(a => a.error);
  return { code: failed ? 1 : 0, body: { ...(failed && { error: "panel_failed" }), partial, base: context.base, answers,
    message: handoffs.length
      ? `Claude models run through the Agent tool: ${handoffs.map(a => a.handoff.instructions).join(" ")} Then combine them with the answers in answer_file and summarize consensus and disagreements.`
      : mainChanged
      ? "The main checkout changed during the consultation (main_changes): check that the changes come from you or the user. Then summarize consensus and disagreements."
      : "Read the valid answers and summarize consensus and disagreements." } };
}

// ask without --executor or --panel uses the ask default from the config: one entry is a single consultation, two or three are a panel.
export async function askOrPanel(opts) {
  if (opts.panel !== undefined) return panel(opts);
  if (opts.executor) return ask(opts);
  const repo = repoTop(path.resolve(opts.repo || process.cwd()));
  const list = opts.model || opts["only-attachments"] === true ? [] : [].concat(loadConfig(repo).config.defaults?.ask ?? []);
  return warnRepoDefault("ask", false, repo, await (list.length > 1 ? panel(opts, list) : ask(opts)));
}

async function ask(opts, { top, base } = askContext(opts), sharedQuestion, panelIndex = 0) {
  assertFlag(opts, "check");
  if (opts["only-attachments"] === true && opts.check === true) {
    fail("invalid_arguments", "--check does not apply to --only-attachments.", { flag: "--check" });
  }
  const spec = activitySpec("ask", opts, top);
  if (opts["only-attachments"] === true) {
    const label = `ask-visual-${new Date().toISOString().replace(/[:.]/g, "-")}-${spec.executor}-${crypto.randomBytes(2).toString("hex")}`;
    const outcome = await visualOnly(opts, { spec, repo: top, label, record: false });
    if (outcome.code !== 0) return outcome;
    const out = opts.out ? path.resolve(opts.out) : path.join(repoKey(top).dir, "asks", `${label}.md`);
    ensureDir(path.dirname(out));
    writeAnswer(out, `# ${spec.executor} ${spec.model || "default"} (${spec.effort || "default"})\n\n${outcome.answer}\n`);
    return { code: 0, body: { answer_file: out, executor: spec.executor, model: spec.model, effort: spec.effort } };
  }
  if (!opts.question) fail("invalid_arguments", "--question <file> is required.", { flag: "--question" });
  const question = sharedQuestion ?? readInput("--question", opts.question).trim();
  const dir = repoKey(top).dir;
  if (!question) fail("invalid_arguments", "Empty question.", { flag: "--question" });
  const agentTool = spec.executor === "claude" && insideClaudeCode();
  if (opts.check === true) {
    return { code: 0, body: { check: true, entries: [{ executor: spec.executor, model: spec.model, effort: spec.effort, family: spec.family, via: agentTool ? "agent_tool" : "cli" }],
      base, message: "The combination is valid. Run the same command without --check." } };
  }
  if (agentTool) {
    // Private copies of the attachments: the subagent reads what was checked now, not what is at the path later.
    let images = [];
    if (opts.attach) {
      ensureDir(path.join(stateRoot(), "handoffs"));
      images = copyAttachments(opts.attach, fs.mkdtempSync(path.join(stateRoot(), "handoffs", "attachments-")));
    }
    const pinned = `Read the code as it is at commit ${base.resolved_sha} (${base.requested}), with git show ${base.resolved_sha}:<path> and git ls-tree: the checkout at ${top} may have local changes or be at another commit.`;
    const prompt = [
      `Answer the question below about the repository at ${top}. ${readOnlyHint("claude")}`,
      pinned,
      "Be direct: say what you recommend and why, the risks, and what would change your mind. If you disagree with the premise, say so. Answer in the language of the question.",
      images.length ? `Attached images, read each one:\n${images.map((image) => `- ${image}`).join("\n")}` : "",
    ].filter(Boolean).join("\n") + "\n\n" + question;
    const handoff = claudeHandoff(spec, prompt);
    return { code: 0, body: { answer_ok: false, handoff, executor: "claude", model: spec.model, effort: spec.effort, base, message: handoff.instructions } };
  }
  const label = `ask-${new Date().toISOString().replace(/[:.]/g, "-")}-${spec.executor}-${crypto.randomBytes(2).toString("hex")}`;
  const wt = path.join(dir, "asks", label);
  const before = snapshot(top);
  ensureDir(path.dirname(wt));
  const dropWorktree = () => spawnSync("git", ["worktree", "remove", "--force", wt], { cwd: top, env: gitEnv(), encoding: "utf8" });
  // A SIGINT during the consultation ends through process.exit, which skips finally: the cleanup goes along.
  const unregister = onExit(dropWorktree);
  runGit(top, ["worktree", "add", "--detach", wt, base.resolved_sha]);
  try {
    // A new directory, with a name the commit cannot know: a link committed in its place would send the copy elsewhere.
    const images = opts.attach ? copyAttachments(opts.attach, fs.mkdtempSync(path.join(wt, ".regente-attachments-"))) : [];
    const prompt = [
      `Answer the question below about this repository. ${readOnlyHint(spec.executor)}`,
      "Be direct: say what you recommend and why, the risks, and what would change your mind. If you disagree with the premise, say so. Answer in the language of the question.",
      images.length ? `Attached images, read each one:\n${images.map((image) => `- ${image}`).join("\n")}` : "",
      "",
      question,
    ].filter((line) => line !== "").join("\n");
    const outcome = await runReadOnly({ ...spec, observe: opts, panelIndex, prompt, schema: null, images }, {
      cwd: wt, logBase: path.join(dir, "logs", label), timeoutSec: Number(opts["timeout-sec"]) || 1800,
    });
    if (outcome.code !== 0) return outcome;
    const out = opts.out ? path.resolve(opts.out) : path.join(dir, "asks", `${label}.md`);
    ensureDir(path.dirname(out));
    writeAnswer(out, `# ${spec.executor} ${spec.model || "default"} (${spec.effort || "default"})\n\n${outcome.answer}\n`);
    // The consultation runs in a disposable worktree and has no scope: what changed in the main checkout
    // during it is only listed.
    const main = snapshotDiff(before, snapshot(top));
    const changes = [...main.paths, ...(main.head_changed ? ["HEAD"] : []), ...(main.branch_changed ? ["branch"] : [])];
    return { code: 0, body: { answer_ok: true, answer_file: out, executor: spec.executor, model: spec.model, effort: spec.effort, base,
      ...(changes.length ? { main_changes: changes, main_changes_hint: "The main checkout changed during the consultation. Check that the changes come from you or the user." } : {}) } };
  } finally {
    unregister();
    dropWorktree();
  }
}
