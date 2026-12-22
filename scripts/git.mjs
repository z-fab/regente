import { spawnSync } from "node:child_process";
import { fail } from "./output.mjs";

// A diff with an image easily exceeds 1 MB, the spawnSync default limit, and then git exits without a message.
export const MAX_BUFFER = 1024 * 1024 * 1024;

export function gitFailure(args, result) {
  const text = String(result.stderr || "").trim() || String(result.stdout || "").trim();
  if (result.error) return `git ${args.join(" ")}: ${result.error.code || result.error.message}${text ? `: ${text}` : ""}`;
  return text || `git ${args.join(" ")} failed (code ${result.status})`;
}

export function gitEnv(extra = process.env) {
  const clean = { ...extra, GIT_OPTIONAL_LOCKS: "0" };
  delete clean.GIT_DIR;
  delete clean.GIT_WORK_TREE;
  if (extra === process.env) delete clean.GIT_INDEX_FILE;
  return clean;
}

// A diff never runs the external or textconv drivers that .gitattributes, which the executor can write,
// selects. Filters stay on: Git LFS depends on them.
export const plainDiff = (args) => (args[0] === "diff" ? ["diff", "--no-ext-diff", "--no-textconv", ...args.slice(1)] : args);

export function runGit(cwd, args, env = process.env) {
  const result = spawnSync("git", plainDiff(args), { cwd, env: gitEnv(env), encoding: "utf8", maxBuffer: MAX_BUFFER });
  if (result.status !== 0) fail("git_failed", gitFailure(args, result));
  return result.stdout;
}

export function gitOk(cwd, args) {
  const result = spawnSync("git", args, { cwd, env: gitEnv(), encoding: "utf8" });
  return result.status === 0;
}

export function repoTop(repo) {
  const args = ["rev-parse", "--show-toplevel"];
  const result = spawnSync("git", args, { cwd: repo, env: gitEnv(), encoding: "utf8" });
  if (result.status !== 0) fail("not_a_repository", gitFailure(args, result), { path: repo });
  return result.stdout.trim();
}
