import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { contentHash } from "./acceptance.mjs";
import { inScope } from "./checks.mjs";
import { gitEnv, repoTop, runGit } from "./git.mjs";
import { next, step } from "./output.mjs";
import { assertWorktreeGit, linkPrint, porcelainZ, runLinks, worktreeGit } from "./workspace.mjs";

// Guarda do checkout principal e da worktree: retrato, comparação e ciência.

// Retrato interno do checkout principal: branch, HEAD, status, conteúdo e índice de cada caminho sujo.
export function snapshot(repo) {
  const top = repoTop(repo);
  const entries = porcelainZ(runGit(top, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]));
  // Sem o hash do conteúdo, uma escrita num arquivo já modificado passaria despercebida (segue " M").
  const content = {};
  for (const file of entries.keys()) content[file] = contentHash(top, file);
  return { branch: runGit(top, ["rev-parse", "--abbrev-ref", "HEAD"]).trim(), head: runGit(top, ["rev-parse", "HEAD"]).trim(),
    entries: Object.fromEntries(entries), content, staged: stagedBlobs(top) };
}

// Modo e blob no índice de cada caminho preparado: uma troca só no índice (o disco igual, o status
// "MM" igual) também muda o retrato.
function stagedBlobs(top) {
  const parts = runGit(top, ["diff", "--cached", "--raw", "-z", "--no-renames", "--no-abbrev", "HEAD"]).split("\0");
  const staged = {};
  for (let i = 0; i + 1 < parts.length; i += 2) {
    if (!parts[i].startsWith(":")) continue;
    const [, mode, , blob] = parts[i].slice(1).split(" ");
    staged[parts[i + 1]] = `${mode} ${blob}`;
  }
  return staged;
}

// Pastas que ferramentas da própria sessão criam no diretório dela, que é o checkout principal
// (o Playwright MCP grava page-*.yml e console-*.log em .playwright-mcp/). Arquivo não versionado
// nelas não entra no retrato.
const TOOL_ARTIFACT_DIRS = [".playwright-mcp/"];

function snapshotEntries(snap) {
  const all = new Map(Object.entries(snap.entries || {}));
  for (const [file, xy] of [...all]) {
    if (xy === "??" && TOOL_ARTIFACT_DIRS.some((dir) => file.startsWith(dir))) all.delete(file);
  }
  return all;
}

// Caminhos que apareceram, sumiram ou mudaram (status, conteúdo ou índice) entre dois retratos,
// e se o HEAD ou a branch mudaram.
export function snapshotDiff(left, right) {
  const before = snapshotEntries(left);
  const after = snapshotEntries(right);
  const paths = new Set();
  for (const [file, xy] of after) {
    if (!before.has(file) || before.get(file) !== xy || left.content?.[file] !== right.content?.[file] ||
        (left.staged?.[file] || "") !== (right.staged?.[file] || "")) paths.add(file);
  }
  for (const file of before.keys()) if (!after.has(file)) paths.add(file);
  const head_changed = left.head !== right.head;
  // Trocar de branch no mesmo commit não move o HEAD, mas muda o que o checkout é.
  const branch_changed = Boolean(left.branch && right.branch && left.branch !== right.branch);
  return { paths: [...paths].sort(), head_changed, branch_changed, clean: !paths.size && !head_changed && !branch_changed };
}

// Caminhos sujos do checkout principal separados pelo escopo da tarefa.
export function dirtySplit(repo, allowed) {
  const paths = [...snapshotEntries({ entries: Object.fromEntries(porcelainZ(runGit(repoTop(repo), ["status", "--porcelain=v1", "-z", "--untracked-files=all"]))) }).keys()];
  const in_scope = paths.filter((file) => inScope(file, allowed));
  return { in_scope, outside: paths.filter((file) => !in_scope.includes(file)) };
}

export function porcelain(repo) {
  return runGit(repo, ["status", "--porcelain=v1", "--untracked-files=all"]);
}

// A guarda tem uma regra só. Bloqueia verify, review, o aceite e o deliver:
// - o .git da worktree trocado, ou o HEAD dela fora da branch da execução na base do prepare
//   (commit, reset ou checkout feitos de dentro da worktree);
// - mudança no checkout principal, desde o retrato do prepare, dentro de allowed_paths (disco,
//   índice ou arquivo não rastreado).
// Qualquer outra mudança no principal (fora do escopo, HEAD que avançou, troca de branch, pasta
// ligada por setup.symlink) não bloqueia: fica em main_changes, com um hash do conjunto, e o aceite
// pede --ack com esse hash. O hash leva o conteúdo e o índice de cada caminho: se o conjunto mudar
// depois, a ciência antiga deixa de valer.
export function worktreeGitProblem(run) {
  try {
    assertWorktreeGit(run);
    let ref = null;
    try {
      ref = worktreeGit(run, ["symbolic-ref", "-q", "HEAD"]).trim();
    } catch {
      ref = null;
    }
    const head = worktreeGit(run, ["rev-parse", "HEAD"]).trim();
    if ((run.branch && ref !== `refs/heads/${run.branch}`) || head !== run.base_sha) {
      return `O HEAD da worktree saiu da base do prepare (${ref || "detached"} em ${head.slice(0, 12)}): houve commit, reset ou checkout dentro dela.`;
    }
    return null;
  } catch (error) {
    return error.message;
  }
}

export function guardStatus(run) {
  const problem = worktreeGitProblem(run);
  if (problem) return { ok: false, worktree_trusted: false, reason: "worktree_git_changed", detail: problem, blocking: [], main_changes: [], ack_hash: null };
  const top = repoTop(run.repo);
  const current = snapshot(top);
  const diff = snapshotDiff(run.main_snapshot, current);
  const blocking = diff.paths.filter((file) => inScope(file, run.allowed_paths));
  const changes = diff.paths.filter((file) => !blocking.includes(file))
    .map((file) => ({ label: file, id: `${file}\0${contentHash(top, file)}\0${indexBlob(top, file)}` }));
  if (diff.head_changed) changes.push({ label: `HEAD ${run.main_snapshot.head.slice(0, 12)} -> ${current.head.slice(0, 12)}`, id: `HEAD\0${current.head}` });
  if (diff.branch_changed) changes.push({ label: `branch ${run.main_snapshot.branch} -> ${current.branch}`, id: `branch\0${current.branch}` });
  for (const link of runLinks(run)) {
    if (!link.print) continue;
    const now = linkPrint(link.target);
    if (now.count !== link.print.count || now.newest !== link.print.newest) {
      changes.push({ label: `${link.rel}/ (pasta ligada por setup.symlink)`, id: `link\0${link.rel}\0${now.count}\0${now.newest}` });
    }
  }
  const main_changes = changes.map((item) => item.label);
  const ack_hash = changes.length ? crypto.createHash("sha256").update(changes.map((item) => item.id).sort().join("\n")).digest("hex") : null;
  if (blocking.length) return { ok: false, worktree_trusted: true, reason: "main_in_scope", blocking, main_changes, ack_hash };
  return { ok: true, worktree_trusted: true, blocking: [], main_changes, ack_hash };
}

// O que mudou fora do escopo, para o coordenador conferir antes do aceite.
export function mainChangesNote(guard) {
  if (!guard?.main_changes?.length) return {};
  return { main_changes: guard.main_changes, ack_hash: guard.ack_hash,
    main_changes_hint: "O checkout principal mudou fora do escopo desde o prepare. Confira que as mudanças são suas ou do usuário, e não do executor: o aceite pede --ack com ack_hash." };
}

// O aceite exige --ack igual ao hash atual do conjunto de mudanças fora do escopo.
export function ackRequired(run, guard, given) {
  if (!guard.ack_hash || given === guard.ack_hash) return null;
  return { code: 8, body: { error: "ack_required", main_changes: guard.main_changes, ack_hash: guard.ack_hash, ...(given !== undefined ? { ack_stale: true } : {}),
    next_action: next(`finish --run ${run.id} --accepted yes --ack ${guard.ack_hash}`, "Aceita o diff com ciência das mudanças em main_changes, depois de conferi-las.") } };
}

// Blob do caminho no índice (vazio se não estiver lá).
function indexBlob(cwd, rel) {
  return spawnSync("git", ["rev-parse", "--verify", "-q", `:${rel}`], { cwd, env: gitEnv(), encoding: "utf8" }).stdout.trim();
}

export function guardMessage(status) {
  if (!status.worktree_trusted) return "O .git ou o HEAD da worktree foi mexido de dentro dela. Não leia o diff com git: mostre ao usuário e descarte a execução.";
  return "O checkout principal mudou dentro de allowed_paths desde o prepare (veja blocking). Mostre as mudanças ao usuário: desfeitas no principal, a guarda volta a passar; senão, descarte a execução.";
}

export function guardNext(run, status) {
  return status.worktree_trusted ? step.verify(run.id, "Depois de desfeita a mudança no checkout principal, confere o diff de novo.") : step.discard(run.id);
}

export function guardFailed(run, guard, { code = 8, note = "", ...extra } = {}) {
  return { code, body: { error: "guard_failed", message: `${guardMessage(guard)}${note}`, guard, next_action: guardNext(run, guard), run, ...extra } };
}

// Estado da execução sem a guarda. Volta a valer quando a mudança que bloqueava sai do checkout
// principal (ex.: o usuário desfez o arquivo dentro do escopo).
export function statusBeforeGuard(run) {
  if (run.exec_status) return { status: run.exec_status, termination: run.exec_termination || run.exec_status };
  const failed = typeof run.exit_code === "number" && run.exit_code !== 0;
  return failed ? { status: "failed", termination: "failed" } : { status: "completed", termination: "completed" };
}
