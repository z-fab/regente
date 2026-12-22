import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { gitEnv, gitFailure, gitOk, MAX_BUFFER, repoTop, runGit } from "./git.mjs";
import { fail } from "./output.mjs";
import { isSecret } from "./secrets.mjs";
import { ensureDir, repoKey, safeName, stateRoot } from "./state.mjs";

// A worktree de uma execução: git seguro, links, setup, contexto e o diff.

// Lê o status com -z: caminho cru, sem aspas nem escape, e o par de um rename.
export function porcelainZ(text) {
  const entries = new Map();
  const parts = String(text || "").split("\0");
  for (let i = 0; i < parts.length; i += 1) {
    const item = parts[i];
    if (item.length < 4) continue;
    const xy = item.slice(0, 2);
    entries.set(item.slice(3), xy);
    if (xy[0] === "R" || xy[0] === "C") {
      i += 1;
      // A origem de um rename também mudou (sumiu do lugar): sem ela, um `git mv src/x fora/x`
      // apareceria só como o destino, fora do escopo.
      if (xy[0] === "R" && parts[i]) entries.set(parts[i], "R<");
    }
  }
  return entries;
}

// Anexo lido pelo caminho real: um link com nome inocente para um .env, ou .ENV num disco sem
// distinção de caixa, é segredo do mesmo jeito.
export function secretAttachment(source) {
  const real = fs.realpathSync(source);
  return [source, real].some((file) => isSecret(file) || isSecret(path.join(path.dirname(file), path.basename(file).toLowerCase())));
}

// setup.link: arquivo ignorado pelo git (configuração local) copiado para a worktree, com as mesmas
// regras do setup.symlink. Um arquivo versionado já vem na worktree; copiá-lo poria no diff as
// mudanças locais do checkout principal.
export function assertLinkFile(top, rel) {
  assertSafeLink(rel);
  for (const part of rel.split(/[\\/]/)) {
    if (isSecret(part)) fail("sensitive_file", `Recusa de link para arquivo sensível: ${rel}`, { field: "setup" });
  }
  const source = path.join(top, rel);
  if (!fs.existsSync(source)) fail("invalid_contract", `Arquivo para link não existe: ${rel}`, { field: "setup.link" });
  if (!fs.statSync(source).isFile()) fail("invalid_contract", `Link só aceita arquivo regular: ${rel}`, { field: "setup.link" });
  const realTop = fs.realpathSync(top);
  const real = fs.realpathSync(source);
  if (real !== realTop && !real.startsWith(`${realTop}${path.sep}`)) {
    fail("invalid_contract", `Link aponta para fora do repositório: ${rel}`, { field: "setup.link" });
  }
  if (!gitOk(top, ["check-ignore", "-q", rel])) {
    fail("invalid_contract", `setup.link só aceita arquivo ignorado pelo git (configuração local): ${rel}`, { field: "setup.link" });
  }
  return source;
}

// O destino do link fica dentro da worktree, sem sobrescrever nada que já esteja lá.
export function linkDestination(worktree, rel) {
  const dest = path.join(worktree, rel);
  if (fs.lstatSync(dest, { throwIfNoEntry: false })) fail("invalid_contract", `setup.link: ${rel} já existe na worktree.`, { field: "setup.link" });
  ensureDir(path.dirname(dest));
  const realWt = fs.realpathSync(worktree);
  const parent = fs.realpathSync(path.dirname(dest));
  if (parent !== realWt && !parent.startsWith(realWt + path.sep)) fail("invalid_contract", `setup.link: o destino de ${rel} sai da worktree.`, { field: "setup.link" });
  return dest;
}

// setup.symlink: pasta pesada e ignorada pelo git (node_modules, .venv) ligada ao checkout
// principal em vez de instalada de novo. O link fica fora do diff, do "uncommitted" e da guarda.
// Escrita através dele cai no checkout principal: só para pasta de dependência.
export function assertSymlinkSource(top, rel) {
  assertSafeLink(rel);
  for (const part of rel.split(/[\\/]/)) {
    if (isSecret(part)) fail("sensitive_file", `Recusa de link para arquivo sensível: ${rel}`, { field: "setup" });
  }
  const source = path.join(top, rel);
  if (!fs.existsSync(source)) fail("invalid_contract", `setup.symlink: ${rel} não existe no checkout principal.`, { field: "setup.symlink" });
  const realTop = fs.realpathSync(top);
  const real = fs.realpathSync(source);
  if (!real.startsWith(`${realTop}${path.sep}`)) fail("invalid_contract", `setup.symlink aponta para fora do repositório: ${rel}`, { field: "setup.symlink" });
  if (!gitOk(top, ["check-ignore", "-q", rel])) {
    fail("invalid_contract", `setup.symlink só aceita pasta ignorada pelo git (como node_modules ou .venv): ${rel}`, { field: "setup.symlink" });
  }
  return source;
}

// node_modules em camadas: a worktree ganha uma pasta própria com um link para cada entrada do
// node_modules do checkout principal, menos as pastas de cache das ferramentas (.astro, .vite...),
// que ficam locais. Assim o build grava o cache dentro da worktree, onde a sandbox do verify deixa
// gravar, e não no checkout principal através do link.
const LINK_CACHES = new Set([".astro", ".vite", ".vitest", ".cache", ".turbo", ".svelte-kit", ".next", ".nuxt", ".parcel-cache", ".tmp"]);
export const layeredLink = (rel) => path.basename(rel) === "node_modules";

export function makeLayeredLink(source, dest) {
  fs.mkdirSync(dest);
  for (const name of fs.readdirSync(source)) {
    if (LINK_CACHES.has(name)) continue;
    fs.symlinkSync(path.join(source, name), path.join(dest, name));
  }
}

export function runLinks(run) {
  return (run.symlinks || []).map((link) => (typeof link === "string" ? { rel: link, target: path.join(run.repo, link) } : link));
}

// Cada link tem de continuar sendo o link do prepare. Se o executor o trocou por uma pasta ou
// apontou para outro lugar, o que está ali não pode ficar escondido do diff.
function verifyLinks(run) {
  for (const link of runLinks(run)) {
    const dest = path.join(run.worktree, link.rel);
    const stat = fs.lstatSync(dest, { throwIfNoEntry: false });
    if (!stat) continue;
    if (link.layered) {
      // Cada entrada continua sendo o link do prepare; só as pastas de cache conhecidas podem ser locais
      // (um .bin local, por exemplo, rodaria executáveis escondidos do diff no verify).
      const swapped = !stat.isDirectory() || stat.isSymbolicLink() ? link.rel : fs.readdirSync(dest).find((name) => {
        const entry = fs.lstatSync(path.join(dest, name));
        if (entry.isSymbolicLink()) return fs.readlinkSync(path.join(dest, name)) !== path.join(link.target, name);
        return !LINK_CACHES.has(name) || !entry.isDirectory();
      });
      if (swapped) {
        fail("link_changed", `setup.symlink: ${link.rel} deixou de ser o link para ${link.target} (${swapped === link.rel ? "a pasta" : swapped}). Mostre ao usuário: o executor trocou o link.`, { path: link.rel, entry: swapped });
      }
      continue;
    }
    if (!stat.isSymbolicLink() || fs.readlinkSync(dest) !== link.target) {
      fail("link_changed", `setup.symlink: ${link.rel} deixou de ser o link para ${link.target}. Mostre ao usuário: o executor trocou o link.`, { path: link.rel });
    }
  }
}

// Antes dos critérios, as pastas de cache locais voltam vazias: o executor pode gravar nelas, o diff
// não as vê, e algumas ferramentas carregam código guardado ali (o .vite/deps, por exemplo).
export function resetLinkCaches(run) {
  verifyLinks(run);
  const root = fs.realpathSync(run.worktree);
  for (const link of runLinks(run)) {
    if (!link.layered) continue;
    const dest = path.join(run.worktree, link.rel);
    const stat = fs.lstatSync(dest, { throwIfNoEntry: false });
    if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) continue;
    if (fs.realpathSync(dest) !== path.join(root, link.rel)) {
      fail("link_changed", `setup.symlink: ${link.rel} saiu da worktree. Mostre ao usuário: o executor trocou uma pasta por link.`, { path: link.rel });
    }
    for (const name of LINK_CACHES) {
      const cache = path.join(dest, name);
      const entry = fs.lstatSync(cache, { throwIfNoEntry: false });
      if (entry && entry.isDirectory() && !entry.isSymbolicLink()) fs.rmSync(cache, { recursive: true, force: true });
    }
  }
}

// Tira do índice temporário só a entrada do link (o .gitignore com "node_modules/" não pega um link).
export function dropLinks(run, env) {
  verifyLinks(run);
  for (const link of runLinks(run)) {
    worktreeGit(run, ["rm", "--cached", "-q", "--ignore-unmatch", "--", link.rel], { env });
  }
}

export function worktreeStatus(run) {
  verifyLinks(run);
  const links = new Set(runLinks(run).map((link) => link.rel));
  const entries = porcelainZ(worktreeGit(run, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]));
  return [...entries].filter(([file, xy]) => !(xy === "??" && links.has(file.replace(/\/$/, "")))).map(([file, xy]) => `${xy} ${file}`).join("\n");
}

// Impressão barata da pasta ligada (quantidade de entradas e mtime mais recente): escrita
// através do link cai no checkout principal, numa pasta que o git ignora e a guarda não vê.
export function linkPrint(dir, cap = 400000) {
  let count = 0;
  let newest = 0;
  const stack = [dir];
  while (stack.length && count < cap) {
    const current = stack.pop();
    let items = [];
    try {
      items = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const item of items) {
      count += 1;
      const full = path.join(current, item.name);
      const stat = fs.lstatSync(full, { throwIfNoEntry: false });
      if (stat) newest = Math.max(newest, stat.mtimeMs, stat.ctimeMs);
      if (item.isDirectory()) stack.push(full);
    }
  }
  return { count, newest, capped: count >= cap };
}

function assertSafeLink(rel) {
  if (typeof rel !== "string" || !rel || path.isAbsolute(rel) || rel.split(/[\\/]/).some((part) => part === ".." || part === ".git")) {
    fail("invalid_contract", `Link inválido: ${rel}`, { field: "setup" });
  }
  if (isSecret(rel)) {
    fail("sensitive_file", `Recusa de link para arquivo sensível: ${rel}`, { field: "setup" });
  }
}

// Pega engano óbvio. Não é barreira: o comando roda fora do sandbox e precisa da
// aprovação do usuário no plano (ver SKILL.md).
export function assertSetupCommand(command) {
  if (/git\s+push|reset\s+--hard|clean\s+-fd|rm\s+-rf\s+\//i.test(command)) {
    fail("setup_command_refused", "O comando de setup contém uma operação destrutiva.");
  }
}

export function resolveSha(repo, base) {
  return runGit(repo, ["rev-parse", "--verify", base || "HEAD"]).trim();
}

export function removeCreatedWorktree(top, worktree, branch) {
  if (worktree && worktree !== top && fs.existsSync(worktree)) {
    // Dois --force: um git worktree add interrompido deixa a worktree travada ("initializing").
    spawnSync("git", ["worktree", "remove", "--force", "--force", worktree], { cwd: top, env: gitEnv(), encoding: "utf8" });
    fs.rmSync(worktree, { recursive: true, force: true });
    spawnSync("git", ["worktree", "prune"], { cwd: top, env: gitEnv(), encoding: "utf8" });
  }
  if (branch && gitOk(top, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`])) {
    spawnSync("git", ["branch", "-D", branch], { cwd: top, env: gitEnv(), encoding: "utf8" });
  }
}

// Depois que o executor rodou, a worktree não é confiável: ele pode reescrever o arquivo
// `.git` para apontar um git dir com core.fsmonitor ou hooks, e o git do dispatcher, que
// roda fora do sandbox, executaria isso. Então o git dir vem do que foi gravado no prepare,
// o `.git` da worktree é conferido, e fsmonitor e hooks ficam desligados.
export const SAFE_GIT = ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null"];

export function trustedGitDir(run) {
  if (run.git_dir) return run.git_dir;
  const top = repoTop(run.repo);
  const common = path.resolve(top, runGit(top, ["rev-parse", "--git-common-dir"]).trim());
  return path.join(common, "worktrees", run.id);
}

export function assertWorktreeGit(run) {
  const gitDir = trustedGitDir(run);
  const dotGit = path.join(run.worktree, ".git");
  const stat = fs.lstatSync(dotGit, { throwIfNoEntry: false });
  if (!stat || !stat.isFile()) {
    fail("worktree_git_changed", `O .git da worktree foi trocado: ${dotGit} não é mais um arquivo regular.`);
  }
  const pointed = fs.readFileSync(dotGit, "utf8").trim().replace(/^gitdir:\s*/, "");
  if (fs.realpathSync(path.resolve(run.worktree, pointed)) !== fs.realpathSync(gitDir)) {
    fail("worktree_git_changed", `O .git da worktree aponta para outro git dir: ${pointed}`);
  }
  return gitDir;
}

export function worktreeGit(run, args, { env = process.env, encoding = "utf8" } = {}) {
  const gitDir = assertWorktreeGit(run);
  const result = spawnSync("git", [...SAFE_GIT, "--git-dir", gitDir, "--work-tree", run.worktree, ...args], {
    cwd: run.worktree,
    env: gitEnv(env),
    encoding,
    maxBuffer: MAX_BUFFER,
  });
  if (result.status !== 0) fail("git_failed", gitFailure(args, result));
  return result.stdout;
}

// Verificação, revisão e veredito valem só para o plano, a base e o diff em que foram feitos.
export function boundTo(item, run, diff) {
  return Boolean(item) && item.diff_hash === diff.diff_hash && item.base_sha === run.base_sha && (item.plan_id ?? run.plan_id) === run.plan_id;
}

export function computeDiffHash(run, { withPatch = false, withSize = false } = {}) {
  const indexDir = path.join(stateRoot(), "indexes");
  ensureDir(indexDir);
  const indexFile = path.join(indexDir, `${path.basename(run.worktree)}-${process.pid}-${crypto.randomBytes(3).toString("hex")}`);
  const env = { ...process.env, GIT_INDEX_FILE: indexFile };
  try {
    const base = run.base_sha;
    worktreeGit(run, ["read-tree", base], { env });
    worktreeGit(run, ["add", "-A", "--", "."], { env });
    dropLinks(run, env);
    const diff = worktreeGit(run, ["diff", "--cached", "--binary", base], { env, encoding: "buffer" });
    const names = worktreeGit(run, ["diff", "--cached", "--name-status", base], { env });
    const raw = worktreeGit(run, ["diff", "--cached", "--raw", "-z", "--no-renames", "--no-abbrev", base], { env }).split("\0");
    // Modo e blob de cada caminho no fim do diff: mostra o que mudou entre dois cálculos.
    const paths = [];
    const blobs = {};
    for (let i = 0; i + 1 < raw.length; i += 2) {
      if (!raw[i].startsWith(":")) continue;
      const [, mode, , blob] = raw[i].slice(1).split(" ");
      paths.push(raw[i + 1]);
      blobs[raw[i + 1]] = `${mode} ${blob}`;
    }
    return {
      diff_hash: crypto.createHash("sha256").update(diff).digest("hex"),
      files_changed: names.split("\n").map((line) => line.trim()).filter(Boolean),
      paths,
      blobs,
      ...(withPatch ? { patch: diff } : {}),
      // Linhas acrescentadas e removidas; um binário conta como uma.
      ...(withSize ? { lines: worktreeGit(run, ["diff", "--cached", "--numstat", base], { env }).split("\n").filter(Boolean)
        .reduce((total, line) => total + (line.startsWith("-") ? 1 : Number(line.split("\t")[0]) + Number(line.split("\t")[1])), 0) } : {}),
    };
  } finally {
    fs.rmSync(indexFile, { force: true });
  }
}

// context_files: arquivos do checkout principal (com mudanças locais) que o executor precisa ler.
// Vão como cópia somente leitura para o estado do Regente, fora da worktree e do diff.
const CONTEXT_LIMIT = 5 * 1024 * 1024;

export function contextFiles(top, list) {
  if (list === undefined) return [];
  if (!Array.isArray(list) || !list.length) fail("invalid_contract", "context_files deve ser uma lista de caminhos relativos.", { field: "context_files" });
  const realTop = fs.realpathSync(top);
  const files = [];
  let total = 0;
  const visit = (rel) => {
    const parts = rel.split("/");
    if (parts.some((part) => part === ".git")) fail("invalid_contract", `context_files não aceita .git: ${rel}`, { field: "context_files" });
    if (parts.some((part) => isSecret(part) || isSecret(part.toLowerCase()))) fail("sensitive_file", `context_files recusa arquivo sensível: ${rel}`, { field: "context_files" });
    const full = path.join(top, rel);
    const stat = fs.lstatSync(full, { throwIfNoEntry: false });
    if (!stat) fail("invalid_contract", `context_files: ${rel} não existe no checkout.`, { field: "context_files" });
    const real = fs.realpathSync(full);
    if (real !== realTop && !real.startsWith(realTop + path.sep)) fail("invalid_contract", `context_files aponta para fora do repositório: ${rel}`, { field: "context_files" });
    const realParts = path.relative(realTop, real).split(path.sep);
    if (realParts.includes(".git")) fail("invalid_contract", `context_files não aceita .git (nem por link): ${rel}`, { field: "context_files" });
    if (realParts.some((part) => isSecret(part) || isSecret(part.toLowerCase()))) fail("sensitive_file", `context_files recusa arquivo sensível: ${rel}`, { field: "context_files" });
    if (secretAttachment(full)) fail("sensitive_file", `context_files recusa arquivo sensível: ${rel}`, { field: "context_files" });
    const target = fs.statSync(real);
    if (target.isDirectory()) {
      for (const name of fs.readdirSync(real).sort()) visit(rel.replace(/\/$/, "") + "/" + name);
      return;
    }
    if (!target.isFile()) return;
    total += target.size;
    if (total > CONTEXT_LIMIT) fail("invalid_contract", `context_files passa de ${CONTEXT_LIMIT / 1024 / 1024} MB. Escolha menos arquivos.`, { field: "context_files" });
    files.push({ rel, real, bytes: target.size });
  };
  for (const item of list) {
    if (typeof item !== "string" || !item.trim() || path.isAbsolute(item) || item.split("/").includes("..")) {
      fail("invalid_contract", `context_files inválido: ${item}. Use caminhos relativos ao repositório.`, { field: "context_files" });
    }
    visit(item.replace(/^\.\//, ""));
  }
  return files;
}

export function copyContext(top, task, files) {
  if (!files.length) return null;
  const dir = path.join(stateRoot(), "context", path.basename(repoKey(top).dir), safeName(task.id));
  fs.rmSync(dir, { recursive: true, force: true });
  for (const file of files) {
    const dest = path.join(dir, file.rel);
    ensureDir(path.dirname(dest));
    fs.copyFileSync(file.real, dest);
    fs.chmodSync(dest, 0o444);
  }
  return dir;
}

// Caminhos dos submódulos declarados no .gitmodules da pasta (vazio sem submódulos).
export function submodulePaths(dir) {
  if (!fs.existsSync(path.join(dir, ".gitmodules"))) return [];
  const result = spawnSync("git", ["config", "-f", ".gitmodules", "--get-regexp", "^submodule\\..*\\.path$"], { cwd: dir, env: gitEnv(), encoding: "utf8" });
  return String(result.stdout || "").split("\n").map((line) => line.split(" ").slice(1).join(" ").trim()).filter(Boolean);
}

// A worktree nasce sem os submódulos (git worktree add não os inicializa): avisa sem falhar.
export function submoduleWarnings(worktree) {
  const empty = submodulePaths(worktree).filter((rel) => {
    const full = path.join(worktree, rel);
    return !fs.existsSync(full) || !fs.statSync(full).isDirectory() || fs.readdirSync(full).length === 0;
  });
  return empty.length ? [{ code: "submodules_empty", paths: empty, message: `Submódulos vazios na worktree: ${empty.join(", ")}. O executor não vê esse código; se a tarefa precisar dele, use setup.command com git submodule update --init.` }] : [];
}

// setup.command aprovado no plano, no ambiente do coordenador. Devolve o motivo da falha ou null.
export function runSetup(setup, cwd) {
  const timeoutSec = setup.timeout_sec || 900;
  const result = spawnSync("sh", ["-c", setup.command], { cwd, encoding: "utf8", timeout: timeoutSec * 1000, maxBuffer: MAX_BUFFER });
  if (result.status === 0) return null;
  if (result.error?.code === "ETIMEDOUT") return `Passou do prazo de ${timeoutSec} s.`;
  return (result.stderr || result.stdout || "").trim().slice(-2000) || result.error?.message || `saída ${result.status}`;
}
