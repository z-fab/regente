import fs from "node:fs";
import path from "node:path";
import { ensureDir, stateRoot, withLock } from "./state.mjs";

// Limites, login e modelo recusado: o que as CLIs dizem e o que fica registrado.

function poolsFile() {
  return path.join(stateRoot(), "pools.json");
}

// Só limites confirmados pela CLI, com resets_at. Sem data de volta, nada fica bloqueado.
function readPools() {
  try {
    return JSON.parse(fs.readFileSync(poolsFile(), "utf8"));
  } catch {
    return {};
  }
}

function writePools(pools) {
  const file = poolsFile();
  ensureDir(path.dirname(file));
  const tmp = file + "." + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(pools, null, 2));
  fs.renameSync(tmp, file);
}

function poolOpen(pool) {
  return !pool?.until || pool.assumed || Date.parse(pool.until) <= Date.now();
}

// Limites ainda em vigor, para o doctor e o status.
export function activeLimits() {
  return Object.fromEntries(Object.entries(readPools()).filter(([, pool]) => !poolOpen(pool)).map(([key, pool]) => [key, { resets_at: pool.until, at: pool.at }]));
}

export function detectLimit(text) {
  if (!/usage_limit_reached|hit your [\w ]*limit|usage limit|rate limit exceeded|resource_exhausted|quota exceeded|exceeded your (current )?quota/i.test(text)) {
    return null;
  }
  const match = text.match(/resets_at["']?\s*[:=]\s*["']?([0-9T:Z.+-]+)/i);
  // O reset pode vir como data ISO ou como epoch em segundos.
  const raw = match ? match[1] : "";
  const parsed = /^\d{9,}$/.test(raw) ? Number(raw) * 1000 : Date.parse(raw);
  // Sem resets_at, o limite é informado mas não bloqueia nada: não há estimativa de volta.
  return { until: Number.isNaN(parsed) ? null : new Date(parsed).toISOString() };
}

export function modelFailure(text) {
  if (detectLimit(text)) return null;
  if (/model.{0,80}(unavailable|not available|not supported|not found|not allowed|does not exist|no access)|model_not_found|unsupported_model|do not have access to (?:the )?model/i.test(text))
    return /plan|account|subscription|tier/i.test(text) ? "model_not_in_plan" : "model_unavailable";
  return null;
}

export function detectAuth(text) {
  return /not logged in|not signed in|login required|authentication required|unauthenticated|please run \/login|^unauthorized\b/im.test(text);
}

export const CLAUDE_MODELS = new Set(["haiku", "sonnet", "opus", "fable"]);

// O Claude tem limite por modelo (ex.: "You've hit your Fable limit") além do geral.
function poolKeys(executor, model) {
  return executor === "claude" && model ? ["claude", `claude-${model}`] : [executor];
}

export function blockingPool(executor, model) {
  const pools = readPools();
  for (const key of poolKeys(executor, model)) {
    if (!poolOpen(pools[key])) return { key, pool: pools[key] };
  }
  return null;
}

// Grava só o limite confirmado (com resets_at). O limite sem data é devolvido sem bloquear.
export function markLimited(executor, model, limit, text) {
  const named = String(text || "").match(/hit your (\w+) limit/i)?.[1]?.toLowerCase();
  const key = executor === "claude" && named && CLAUDE_MODELS.has(named) ? `claude-${named}` : executor;
  const pool = { status: "limited", until: limit.until, at: new Date().toISOString() };
  if (!limit.until) return { key, pool };
  return withLock(null, () => {
    const pools = readPools();
    pools[key] = pool;
    writePools(pools);
    return { key, pool };
  }, "quota");
}
