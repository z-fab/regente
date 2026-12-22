import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { repoTop } from "./git.mjs";
import { fail } from "./output.mjs";

export function stateRoot() {
  const legacy = path.join(os.homedir(), ".claude", "orchestrator-state");
  const home = path.join(os.homedir(), ".local", "share", "regente", "state");
  return path.resolve(process.env.ORCHESTRATOR_STATE_DIR || (fs.existsSync(legacy) && !fs.existsSync(home) ? legacy : home));
}

export const hash = value => crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");

// Nome de arquivo seguro a partir de um id ou modelo (sem barra, ponto inicial ou espaço).
export function safeName(value) {
  return String(value).replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[.-]+/, "").slice(0, 80) || "x";
}

export function repoKey(repo) {
  const top = fs.realpathSync(repoTop(repo));
  const slug = path.basename(top).replace(/[^a-zA-Z0-9._-]+/g, "-") || "repo";
  const hash = crypto.createHash("sha256").update(top).digest("hex").slice(0, 16);
  return { top, dir: path.join(stateRoot(), `${slug}-${hash}`) };
}

// Worktrees fora de ~/.claude: o Claude Code trata essa pasta como configuração protegida e
// nega edição nela quando não há quem aprove (claude -p como executor).
function worktreesRoot() {
  return process.env.ORCHESTRATOR_WORKTREES_DIR
    ? path.resolve(process.env.ORCHESTRATOR_WORKTREES_DIR)
    : path.join(os.homedir(), ".local", "share", "regente", "worktrees");
}

// Pasta das worktrees de execução de um repositório (o nome leva o hash do caminho, como o estado).
export function runWorktreesDir(top) {
  return path.join(worktreesRoot(), path.basename(repoKey(top).dir));
}

// Pasta só deste usuário. Uma que já existia passa pelo lstat: um link plantado ali é recusado.
function privateDir(dir) {
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid()) fail("verification_unavailable", `${dir} não é uma pasta deste usuário. Confira o que é e remova.`, { path: dir, exit: 8 });
  if (stat.mode & 0o077) fs.chmodSync(dir, 0o700);
  return dir;
}

// Raiz das cópias descartáveis e dos temporários dos critérios: irmã do estado, e não a pasta temporária
// do sistema, onde os executores podem escrever e um deles adulteraria a cópia de outro.
export function scratchRoot() {
  const state = stateRoot();
  ensureDir(path.dirname(state));
  return privateDir(path.join(fs.realpathSync(path.dirname(state)), `${path.basename(state)}-boxes`));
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

const boxesDir = (repo, id) => path.join(scratchRoot(), `${path.basename(repoKey(repo).dir)}-${id}`);

// Pasta das cópias e dos temporários dos critérios de uma execução, criada ou conferida.
export function openBoxes(repo, id) {
  return privateDir(boxesDir(repo, id));
}

export function dropBoxes(repo, id) {
  removeTree(boxesDir(repo, id));
}

// Apaga uma cópia e, se foi a última, a pasta da execução.
export function dropBox(box) {
  removeTree(box);
  try { fs.rmdirSync(path.dirname(box)); } catch { /* Outra cópia em uso, ou já apagada. */ }
}

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

export function validId(id) {
  return typeof id === "string" && /^[a-z0-9][a-z0-9-]{0,40}$/.test(id);
}

export function readText(file) {
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
}

export function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function runPath(repo, id) {
  if (!validId(id)) fail("invalid_arguments", "--run exige um id válido.", { flag: "--run" });
  return path.join(repoKey(repo).dir, "runs", `${id}.json`);
}

export function readRun(repo, id) {
  const file = runPath(repo, id);
  if (!fs.existsSync(file)) {
    fail("run_not_found", `Run não encontrado: ${id}`, { run: id });
  }
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function persistRun(file, next, previousRev) {
  ensureDir(path.dirname(file));
  const saved = { ...next, rev: previousRev + 1, updated_at: new Date().toISOString() };
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(saved, null, 2));
  fs.renameSync(tmp, file);
  return saved;
}

function currentRun(file) {
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
}

const runLock = (id) => `run-${id}.lock`;

// Toda gravação de run passa por aqui: sob a trava do run e só se ninguém gravou desde a leitura
// (a versão `rev` do objeto é a do arquivo). Senão, recusa em vez de perder a outra mudança.
export function writeRun(repo, run) {
  const file = runPath(repo, run.id);
  return withLock(repo, () => {
    const current = currentRun(file);
    const actual = current?.rev ?? 0;
    if ((run.rev ?? 0) !== actual) {
      fail("run_changed_since_snapshot", `O run ${run.id} mudou desde a leitura (versão ${run.rev ?? 0}, atual ${actual}). Leia o estado de novo e repita.`, { exit: 8 });
    }
    return persistRun(file, run, actual);
  }, runLock(run.id));
}

// Lê, aplica e grava sob a trava do run: duas mutações concorrentes não se perdem.
export function updateRun(repo, id, change) {
  const file = runPath(repo, id);
  return withLock(repo, () => {
    const current = currentRun(file);
    if (!current) fail("run_not_found", `Run não encontrado: ${id}`, { run: id });
    const next = change(current);
    return next ? persistRun(file, next, current.rev ?? 0) : current;
  }, runLock(id));
}

export function runsFor(repo) {
  const dir = path.join(repoKey(repo).dir, "runs");
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(name => name.endsWith(".json") && !name.endsWith(".handoff.json"))
    .map(name => JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")))
    .filter(run => run.id && run.repo);
}

// EPERM é inconclusivo. Um início posterior à trava comprova reutilização do PID.
export function processStart(pid) {
  const result = spawnSync("/bin/ps", ["-p", String(pid), "-o", "lstart="], {
    encoding: "utf8", timeout: 1000, env: { LC_ALL: "C", TZ: "UTC" }
  });
  return result.status === 0 ? Date.parse(result.stdout.trim() + " UTC") : NaN;
}

export function processStamp(pid) {
  const start = processStart(pid);
  return Number.isFinite(start) ? crypto.createHash("sha256").update(String(start)).digest("hex").slice(0, 16) : null;
}

export const dispatcherStamp = processStamp(process.pid);

// Num container sem init, o processo encerrado fica como zumbi e ainda responde ao sinal 0.
function isZombie(pid) {
  if (process.platform !== "linux") return false;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z");
  } catch {
    return false;
  }
}

export function pidAlive(pid, stamp) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (stamp) {
    const live = processStamp(pid);
    if (live && live !== stamp) return false;
  }
  try {
    process.kill(pid, 0);
    return !isZombie(pid);
  } catch (error) {
    return error.code === "ESRCH" ? false : null;
  }
}

export function acquireLock(repo, lockName = "prepare.lock") {
  const dir = lockName === "quota" ? stateRoot() : repoKey(repo).dir;
  const claims = path.join(dir, `${lockName}.claims`);
  ensureDir(claims);
  const name = `${process.pid}-${dispatcherStamp || ""}-${crypto.randomUUID()}`;
  const claim = path.join(claims, name);
  const deadline = Date.now() + 10000;
  for (;;) {
    const legacy = path.join(dir, lockName);
    let owner = Number(readText(legacy));
    if (Number.isSafeInteger(owner) && owner > 0 && processStart(owner) > fs.statSync(legacy, {throwIfNoEntry:false})?.mtimeMs) owner = null;
    fs.mkdirSync(claim);
    let held = true;
    const release = () => {
      if (held) fs.rmdirSync(claim);
      held = false;
    };
    try {
      if (pidAlive(owner) === false) {
        owner = null;
        for (const other of fs.readdirSync(claims)) {
          if (other === name) continue;
          const pid = Number(other.split("-")[0]);
          if (pidAlive(pid, other.match(/^[0-9]+-([a-f0-9]{16})-/)?.[1]) !== false) { owner = pid; break; }
          try {
            fs.rmdirSync(path.join(claims, other));
          } catch (error) {
            if (error.code !== "ENOENT") throw error;
          }
        }
      }
      if (!owner) return release;
    } catch (error) {
      release();
      throw error;
    }
    release();
    if (Date.now() >= deadline) {
      fail("repo_locked", `Operação em andamento (${lockName}, PID ${owner}). Tente novamente.`, { lock: lockName, pid: owner });
    }
    sleepMs(30 + Math.floor(Math.random() * 60));
  }
}

export function withLock(repo, fn, lockName) {
  const release = acquireLock(repo, lockName);
  try { return fn(release); } finally { release(); }
}
