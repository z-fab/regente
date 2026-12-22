import { spawn } from "node:child_process";
import fs from "node:fs";
import { finished } from "node:stream/promises";
import { updateRun } from "./state.mjs";
import { writeJob } from "./supervisor.mjs";

// Child processes, cleanup on exit and the record of the current supervisor.

const activeChildren = new Set();
// Cleanup that must run even when a signal ends the process (process.exit skips finally).
const exitCleanups = new Set();
export function onExit(fn) {
  exitCleanups.add(fn);
  return () => exitCleanups.delete(fn);
}
// The run in progress in this process, which a signal marks as interrupted.
export const active = { repo: null, run: null };
// Set only in the supervisor process: the repository and its record.
export const supervising = { repo: null, job: null };

function killGroup(child) {
  if (!child.pid) return;
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      // The process already exited.
    }
  }
}

export function runBounded(bin, args, { cwd, input, timeoutSec, stdoutFile, stderrFile, onPid }) {
  return new Promise((resolve) => {
    const stdout = fs.createWriteStream(stdoutFile);
    const stderr = fs.createWriteStream(stderrFile);
    const child = spawn(bin, args, { cwd, detached: true, stdio: ["pipe", "pipe", "pipe"] });
    activeChildren.add(child);
    if (onPid) onPid(child.pid);
    let settled = false;
    const finish = async (code, timedOut) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stdout.end();
      stderr.end();
      await Promise.allSettled([finished(stdout), finished(stderr)]);
      activeChildren.delete(child);
      resolve({ code, timedOut, pid: child.pid });
    };
    const timer = setTimeout(() => {
      killGroup(child);
      finish(124, true);
    }, Math.min(timeoutSec * 1000, 2 ** 31 - 1));
    child.stdout.pipe(stdout);
    child.stderr.pipe(stderr);
    child.on("error", (error) => {
      stderr.write(`${error.message}\n`);
      finish(127, false);
    });
    child.on("close", (code) => {
      finish(code ?? 1, false);
    });
    // An executor may exit without reading its input (no login, for example): its exit code says why.
    child.stdin.on("error", () => {});
    if (input) child.stdin.end(input);
    else child.stdin.end();
  });
}

export function phase(name, fields = {}) {
  if (supervising.job) supervising.job = writeJob(supervising.repo, { ...supervising.job, phase: name, ...fields });
}

export function stopActive(signal) {
  for (const child of activeChildren) killGroup(child);
  for (const cleanup of exitCleanups) {
    try { cleanup(); } catch { /* Cleanup goes on with the other items. */ }
  }
  if (active.repo && active.run) {
    try {
      updateRun(active.repo, active.run.id, (current) => ({ ...current, status: "interrupted", termination: "interrupted", pid: null }));
    } catch {
      // The run file may not exist yet.
    }
  }
  process.exit(signal === "SIGINT" ? 130 : 143);
}
