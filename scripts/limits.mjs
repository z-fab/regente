import fs from "node:fs";
import path from "node:path";
import { ensureDir, stateRoot, withLock } from "./state.mjs";

// Usage limits, login and refused model: what the CLIs say and what is recorded.

function poolsFile() {
  return path.join(stateRoot(), "pools.json");
}

// Only limits confirmed by the CLI, with resets_at. Without a reset date, nothing is blocked.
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

// Limits still in force, for doctor and status.
export function activeLimits() {
  return Object.fromEntries(Object.entries(readPools()).filter(([, pool]) => !poolOpen(pool)).map(([key, pool]) => [key, { resets_at: pool.until, at: pool.at }]));
}

export function detectLimit(text) {
  if (!/usage_limit_reached|hit your [\w ]*limit|usage limit|rate limit exceeded|resource_exhausted|quota exceeded|exceeded your (current )?quota/i.test(text)) {
    return null;
  }
  const match = text.match(/resets_at["']?\s*[:=]\s*["']?([0-9T:Z.+-]+)/i);
  // The reset may come as an ISO date or as an epoch in seconds.
  const raw = match ? match[1] : "";
  const parsed = /^\d{9,}$/.test(raw) ? Number(raw) * 1000 : Date.parse(raw);
  // Without resets_at, the limit is reported but blocks nothing: the reset is not estimated.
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

// Claude has a limit per model (for example "You've hit your Fable limit") besides the general one.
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

// Stores only the confirmed limit (with resets_at). A limit without a date is returned without blocking.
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
