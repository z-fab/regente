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
import { activitySpec, collectImages, copyAttachments, readOnlyHint, runReadOnly, visualOnly } from "./readonly.mjs";
import { ensureDir, repoKey, safeName, stateRoot } from "./state.mjs";

// Consulta a um ou mais modelos.

// Grava a resposta num temporário exclusivo da mesma pasta e troca pelo nome final: um link que
// esteja no lugar é substituído, nunca seguido.
function writeAnswer(file, text) {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${crypto.randomBytes(4).toString("hex")}.tmp`);
  fs.writeFileSync(tmp, text, { flag: "wx", mode: 0o600 });
  fs.renameSync(tmp, file);
}

// Dentro do Claude Code o Claude não roda como processo: a consulta vira um prompt pronto para o
// subagente pela ferramenta Agent.
function claudeHandoff(spec, prompt) {
  const file = path.join(stateRoot(), "handoffs", `ask-${new Date().toISOString().replace(/[:.]/g, "-")}-${safeName(spec.model || "padrao")}-${crypto.randomBytes(2).toString("hex")}.md`);
  ensureDir(path.dirname(file));
  fs.writeFileSync(file, prompt, { mode: 0o600 });
  return { executor: "claude", model: spec.model, effort: spec.effort, via: "agent_tool", subagent_type: "regente:review", prompt_file: file,
    instructions: `${agentCall("regente:review", spec.model, file)} O subagente lê o código no commit indicado no prompt (git show, git ls-tree) e não edita nada; a resposta é texto livre, não o JSON de revisão.` };
}

function askContext(opts) {
  const top = repoTop(path.resolve(opts.repo || process.cwd()));
  if (opts["only-attachments"]) {
    if (opts.base) fail("invalid_arguments", "--base não se aplica a --only-attachments.", { flag: "--base" });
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

// Painel: 2 ou 3 consultas em paralelo, com executor:modelo explícitos (--panel) ou o padrão ask da config.
async function panel(opts, list) {
  assertFlag(opts, "check");
  if (opts.executor || opts.model || opts["only-attachments"]) fail("invalid_arguments", "Use --panel sem --executor, --model ou --only-attachments: os executores e modelos vêm do próprio --panel. --out, no painel, é uma pasta.", { flag: "--panel" });
  if (!opts.question) fail("invalid_arguments", "Use --question - ou --question <arquivo>.", { flag: "--question" });
  const entries = list ?? String(opts.panel === true ? "" : opts.panel).split(",").map((entry) => entry.trim());
  if (![2, 3].includes(entries.length) || new Set(entries).size !== entries.length) {
    fail("invalid_arguments", "Use --panel com 2 ou 3 entradas distintas executor:modelo, como codex:gpt-x,cursor:grok-y. O mesmo executor com modelos diferentes vale.", { flag: "--panel" });
  }
  const selected = entries.map((entry) => parseSpec(entry, "--panel"));
  const question = readInput("--question", opts.question).trim();
  if (!question) fail("invalid_arguments", "Pergunta vazia.", { flag: "--question" });
  const context = askContext(opts);
  const specs = selected.map((s) => activitySpec("ask", { ...opts, ...s }, context.top));
  let outDir = opts.out ? path.resolve(opts.out) : null;
  if (outDir && fs.existsSync(outDir) && !fs.statSync(outDir).isDirectory()) fail("invalid_arguments", "--out no painel é uma pasta (uma resposta por modelo).", { flag: "--out" });
  if (outDir && fs.existsSync(outDir)) outDir = fs.realpathSync(outDir);
  const entryOut = (s) => outDir ? path.join(outDir, `${s.executor}-${safeName(s.model || "padrao")}.md`) : undefined;
  for (const s of selected) {
    const file = entryOut(s);
    if (file && fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) fail("invalid_arguments", `--out: ${file} é um link. Use uma pasta nova.`, { flag: "--out" });
  }
  if (opts.check === true) {
    const checked = specs.map((spec) => ({ executor: spec.executor, model: spec.model, effort: spec.effort, family: spec.family,
      via: spec.executor === "claude" && insideClaudeCode() ? "agent_tool" : "cli", ...(outDir ? { out: entryOut(spec) } : {}) }));
    return { code: 0, body: { check: true, entries: checked, base: context.base, message: "A combinação é válida. Rode o mesmo comando sem --check." } };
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
      ? `Os modelos Claude rodam pela ferramenta Agent: ${handoffs.map(a => a.handoff.instructions).join(" ")} Depois junte com as respostas em answer_file e resuma consenso e divergências.`
      : mainChanged
      ? "O checkout principal mudou durante a consulta (main_changes): confira que as mudanças são suas ou do usuário. Depois resuma consenso e divergências."
      : "Leia as respostas válidas e resuma consenso e divergências." } };
}

// ask sem --executor nem --panel usa o padrão ask da config: uma entrada vira consulta, duas ou três, painel.
export function askOrPanel(opts) {
  if (opts.panel !== undefined) return panel(opts);
  if (!opts.executor && !opts.model && opts["only-attachments"] !== true) {
    const repo = repoTop(path.resolve(opts.repo || process.cwd()));
    const list = [].concat(loadConfig(repo).config.defaults?.ask ?? []);
    if (list.length > 1) return panel(opts, list);
  }
  return ask(opts);
}

async function ask(opts, { top, base } = askContext(opts), sharedQuestion, panelIndex = 0) {
  assertFlag(opts, "check");
  if (opts["only-attachments"] === true && opts.check === true) {
    fail("invalid_arguments", "--check não se aplica a --only-attachments.", { flag: "--check" });
  }
  if (opts["only-attachments"] === true) {
    const label = `ask-visual-${new Date().toISOString().replace(/[:.]/g, "-")}-${opts.executor}-${crypto.randomBytes(2).toString("hex")}`;
    const { spec, outcome } = await visualOnly(opts, { repo: top, label, record: false });
    if (outcome.code !== 0) return outcome;
    const out = opts.out ? path.resolve(opts.out) : path.join(repoKey(top).dir, "asks", `${label}.md`);
    ensureDir(path.dirname(out));
    writeAnswer(out, `# ${spec.executor} ${spec.model || "padrão"} (${spec.effort || "padrão"})\n\n${outcome.answer}\n`);
    return { code: 0, body: { answer_file: out, executor: spec.executor, model: spec.model, effort: spec.effort } };
  }
  const spec = activitySpec("ask", opts, top);
  if (!opts.question) fail("invalid_arguments", "--question <arquivo> é obrigatório.", { flag: "--question" });
  const question = sharedQuestion ?? readInput("--question", opts.question).trim();
  const dir = repoKey(top).dir;
  if (!question) fail("invalid_arguments", "Pergunta vazia.", { flag: "--question" });
  const agentTool = spec.executor === "claude" && insideClaudeCode();
  if (opts.check === true) {
    return { code: 0, body: { check: true, entries: [{ executor: spec.executor, model: spec.model, effort: spec.effort, family: spec.family, via: agentTool ? "agent_tool" : "cli" }],
      base, message: "A combinação é válida. Rode o mesmo comando sem --check." } };
  }
  if (agentTool) {
    // Cópias privadas dos anexos: o subagente lê o que foi conferido agora, não o que estiver no caminho depois.
    let images = [];
    if (opts.attach) {
      ensureDir(path.join(stateRoot(), "handoffs"));
      images = copyAttachments(opts.attach, fs.mkdtempSync(path.join(stateRoot(), "handoffs", "anexos-")));
    }
    const pinned = `Leia o código como está no commit ${base.resolved_sha} (${base.requested}), com git show ${base.resolved_sha}:<caminho> e git ls-tree: o checkout em ${top} pode ter mudanças locais ou estar em outro commit.`;
    const prompt = [
      `Responda à pergunta abaixo sobre o repositório em ${top}. ${readOnlyHint("claude")}`,
      pinned,
      "Seja direto: diga o que você recomenda e por quê, os riscos, e o que faria você mudar de ideia. Se discordar da premissa, diga.",
      images.length ? `Imagens anexadas, leia cada uma:\n${images.map((image) => `- ${image}`).join("\n")}` : "",
    ].filter(Boolean).join("\n") + "\n\n" + question;
    const handoff = claudeHandoff(spec, prompt);
    return { code: 0, body: { answer_ok: false, handoff, executor: "claude", model: spec.model, effort: spec.effort, base, message: handoff.instructions } };
  }
  const label = `ask-${new Date().toISOString().replace(/[:.]/g, "-")}-${spec.executor}-${crypto.randomBytes(2).toString("hex")}`;
  const wt = path.join(dir, "asks", label);
  const before = snapshot(top);
  ensureDir(path.dirname(wt));
  const dropWorktree = () => spawnSync("git", ["worktree", "remove", "--force", wt], { cwd: top, env: gitEnv(), encoding: "utf8" });
  // Um SIGINT no meio da consulta encerra por process.exit, que pula o finally: a faxina vai junto.
  const unregister = onExit(dropWorktree);
  runGit(top, ["worktree", "add", "--detach", wt, base.resolved_sha]);
  try {
    const images = collectImages(opts, path.join(wt, ".regente-anexos"));
    const prompt = [
      `Responda à pergunta abaixo sobre este repositório. ${readOnlyHint(spec.executor)}`,
      "Seja direto: diga o que você recomenda e por quê, os riscos, e o que faria você mudar de ideia. Se discordar da premissa, diga.",
      images.length ? `Imagens anexadas, leia cada uma:\n${images.map((image) => `- ${image}`).join("\n")}` : "",
      "",
      question,
    ].filter((line) => line !== "").join("\n");
    const outcome = await runReadOnly({ ...spec, observe: opts, panelIndex, prompt, schema: null, images }, {
      cwd: wt, logBase: path.join(dir, "logs", label), timeoutSec: Number(opts["timeout-sec"]) || 1800,
    });
    if (outcome.code !== 0) return outcome;
    const out = opts.out ? path.resolve(opts.out) : path.join(dir, "asks", `${label}.md`);
    ensureDir(path.dirname(out));
    writeAnswer(out, `# ${spec.executor} ${spec.model || "padrão"} (${spec.effort || "padrão"})\n\n${outcome.answer}\n`);
    // A consulta roda numa worktree descartável e não tem escopo: o que mudou no checkout principal
    // durante ela só é listado.
    const main = snapshotDiff(before, snapshot(top));
    const changes = [...main.paths, ...(main.head_changed ? ["HEAD"] : []), ...(main.branch_changed ? ["branch"] : [])];
    return { code: 0, body: { answer_ok: true, answer_file: out, executor: spec.executor, model: spec.model, effort: spec.effort, base,
      ...(changes.length ? { main_changes: changes, main_changes_hint: "O checkout principal mudou durante a consulta. Confira que as mudanças são suas ou do usuário." } : {}) } };
  } finally {
    unregister();
    dropWorktree();
  }
}
