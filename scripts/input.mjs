import fs from "node:fs";
import path from "node:path";
import { checkTask } from "./checks.mjs";
import { fail } from "./output.mjs";
import { validId } from "./state.mjs";

// Reading of the command-line inputs.

// Content of a file given in a flag, or of stdin with "-".
export function readInput(flag, file) {
  if (file === "-") return fs.readFileSync(0, "utf8");
  if (typeof file !== "string" || !fs.statSync(path.resolve(file), { throwIfNoEntry: false })?.isFile()) {
    fail("invalid_arguments", `${flag}: file not found (${file === true ? "no value" : file}).`, { flag });
  }
  return fs.readFileSync(path.resolve(file), "utf8");
}

// `complete` may fill in the contract (follows) before it is checked.
export function loadTask(file, complete = (task) => task) {
  if (!file) fail("invalid_arguments", "Send the task JSON with --task - or --task <file>.", { flag: "--task" });
  const text = readInput("--task", file);
  let task;
  try {
    task = JSON.parse(text);
  } catch (error) {
    fail("invalid_contract", `The contract is not valid JSON: ${error.message}`);
  }
  if (!task || typeof task !== "object" || Array.isArray(task)) fail("invalid_contract", "The contract must be a JSON object.");
  if (!validId(task.id) || !validId(task.task_key ?? task.id)) fail("invalid_contract", "id and task_key take only lowercase letters, digits and hyphens.", { field: "id" });
  const whole = complete(task);
  checkTask(whole);
  return whole;
}

export function assertFlag(opts, name) {
  if (opts[name] !== undefined && opts[name] !== true) fail("invalid_arguments", `--${name} takes no value: use just --${name}.`, { flag: `--${name}` });
}
