import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { errorResult, fail } from "./output.mjs";

export async function observe(root, cmd, opts, stamp, action) {
  const id = opts.job ?? crypto.randomUUID();
  const file = jobFile(root, id);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const job = { id, pid: process.pid, stamp, command: cmd, state: "running", started_at: Date.now(), participants: [] };
  const write = () => {
    job.updated_at = Date.now();
    fs.writeFileSync(file + ".tmp", JSON.stringify(job), {mode: 0o600});
    fs.renameSync(file + ".tmp", file);
  };
  try {
    fs.writeFileSync(file, JSON.stringify(job), {flag: "wx", mode: 0o600});
  } catch (error) {
    if (error.code === "EEXIST") fail("job_exists", undefined, { job: id });
    throw error;
  }
  process.stderr.write(JSON.stringify({job_id: id}) + "\n");
  opts.progress = (index, fields) => {
    job.participants[index] = {...job.participants[index], ...fields, updated_at: Date.now()};
    write();
  };
  try {
    const result = await action(opts);
    job.state = result.body.partial ? "partial" : result.code ? "failed" : "completed";
    job.error = result.body.error;
    result.body.job_id = id;
    if (job.participants.some(p => p?.retry)) result.body.retries = job.participants.map(p => p?.retry);
    return result;
  } catch (error) {
    job.state = "failed";
    job.error = errorResult(error).body.error;
    throw error;
  } finally {
    job.finished_at = Date.now();
    write();
  }
}

function jobFile(root, id) {
  if (typeof id !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(id)) fail("invalid_arguments", "--job inválido.", { flag: "--job" });
  return path.join(root, "jobs", id + ".json");
}

export function activity(root, id, pidAlive) {
  const file = jobFile(root, id);
  if (!fs.existsSync(file)) fail("job_not_found", undefined, { job: id });
  const job = JSON.parse(fs.readFileSync(file, "utf8"));
  if (job.state === "running") {
    const live = pidAlive(job.pid, job.stamp);
    if (live !== true) {
      job.state = live === false ? "interrupted" : "unknown";
      for (const p of job.participants.filter(Boolean)) if (p.state === "running") p.state = job.state;
    }
  }
  job.elapsed_sec = Math.floor(((job.finished_at || Date.now()) - job.started_at) / 1000);
  for (const p of job.participants.filter(Boolean)) {
    const times = [p.log_stdout, p.log_stderr].map(f => f && fs.statSync(f, {throwIfNoEntry:false})?.mtimeMs || 0);
    p.last_activity_at = new Date(Math.max(p.updated_at, ...times)).toISOString();
  }
  return {code: 0, body: {job}};
}
