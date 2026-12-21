import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fail } from "./output.mjs";
import { dispatcherStamp, ensureDir, pidAlive, processStamp, repoKey, sleepMs, validId, withLock } from "./state.mjs";

// Registro do processo supervisor de cada execução (supervisors/<id>.json no estado): quem é, em que
// fase está e o resultado final, que o wait devolve. Existe antes do run, durante o preparo da worktree.
function jobPath(repo, id) {
  if (!validId(id)) fail("invalid_arguments", "--run exige um id válido.", { flag: "--run" });
  return path.join(repoKey(repo).dir, "supervisors", `${id}.json`);
}

export function readJob(repo, id) {
  try {
    return JSON.parse(fs.readFileSync(jobPath(repo, id), "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

export function writeJob(repo, job) {
  const file = jobPath(repo, job.id);
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(job, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
  return job;
}

export function dropJob(repo, id) {
  fs.rmSync(jobPath(repo, id), { force: true });
}

export function jobsFor(repo) {
  const dir = path.join(repoKey(repo).dir, "supervisors");
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((name) => name.endsWith(".json")).map((name) => readJob(repo, name.slice(0, -5))).filter(Boolean);
}

export function withJobLock(repo, id, fn) {
  return withLock(repo, fn, `supervisor-${id}.lock`);
}

// Supervisor de outro processo ainda vivo (ou inacessível: na dúvida, vivo).
export function jobActive(job) {
  if (job?.state !== "running" || (job.pid === process.pid && job.stamp === dispatcherStamp)) return false;
  return pidAlive(job.pid, job.stamp) !== false;
}

export function jobDead(job) {
  return job?.state === "running" && pidAlive(job.pid, job.stamp) === false;
}

// Sobe o supervisor num grupo de processos próprio, com a saída em arquivo, e o solta: encerrar o
// comando que o iniciou não o encerra. Chamar com a trava do job, que o supervisor espera ao nascer.
export function spawnSupervisor(repo, script, fields) {
  const token = crypto.randomUUID();
  const log = path.join(repoKey(repo).dir, "logs", `${fields.id}.supervisor.log`);
  ensureDir(path.dirname(log));
  const fd = fs.openSync(log, "w", 0o600);
  try {
    const child = spawn(process.execPath, [script, "supervise", "--repo", repo, "--run", fields.id, "--token", token],
      { cwd: repo, detached: true, stdio: ["ignore", fd, fd] });
    child.on("error", () => {});
    if (!child.pid) fail("supervisor_failed", "Não foi possível iniciar o supervisor.");
    child.unref();
    return writeJob(repo, { ...fields, token, pid: child.pid, stamp: processStamp(child.pid), state: "running", phase: "start",
      started_at: new Date().toISOString(), log });
  } finally {
    fs.closeSync(fd);
  }
}

function signalGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
  } catch {
    // O grupo já saiu.
  }
}

// Grupos dos filhos diretos: o executor roda num grupo próprio e pode ainda não estar no run.
function childGroups(pid) {
  const result = spawnSync("/bin/ps", ["-axo", "ppid=,pgid="], { encoding: "utf8", timeout: 5000, env: { LC_ALL: "C" } });
  return String(result.stdout || "").split("\n").map((line) => line.trim().split(/\s+/).map(Number))
    .filter(([ppid, pgid]) => ppid === pid && pgid > 1 && pgid !== pid).map(([, pgid]) => pgid);
}

// Encerra o grupo do supervisor e o do executor. O supervisor é congelado antes da leitura dos
// filhos, para não criar outro no meio. Um PID reutilizado por outro processo não é tocado.
export function killSupervised(job, run) {
  const groups = new Set();
  if (pidAlive(job.pid, job.stamp) === true) {
    signalGroup(job.pid, "SIGSTOP");
    for (const group of childGroups(job.pid)) groups.add(group);
    groups.add(job.pid);
  } else if (pidAlive(job.pid) === false) {
    // O líder morreu, mas o grupo (setup, critérios) pode ter sobrado.
    groups.add(job.pid);
  }
  if (run?.dispatcher_pid === job.pid && run.pid && run.pid_stamp && processStamp(run.pid) === run.pid_stamp) groups.add(run.pid);
  for (const group of groups) signalGroup(group, "SIGKILL");
  for (let i = 0; i < 100 && pidAlive(job.pid, job.stamp) === true; i += 1) sleepMs(20);
}
