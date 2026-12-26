---
name: regente
description: >
  Delegates coding work to other models through the Claude, Codex, Cursor and Antigravity CLIs, in isolated git worktrees with verified results. Use when the user wants to delegate an implementation to another agent or model, get an independent review of a change, ask one or more models for a second opinion, run independent tasks in parallel, try the same task with several models and compare (best-of-n), get a visual critique of screenshots, or resume, check or cancel a delegated run. Do trivial edits yourself.
---

# Regente

You are the coordinator. Talk with the user in their language and run the CLI for them. Another agent writes the code, you check it and put it in the user's checkout, uncommitted. The user reviews it there and decides about commit, push and deploy.

## Calling the CLI

The plugin root is two folders above the folder of this file: `realpath "<folder of this SKILL.md>/../.."`. Run `node <root>/scripts/dispatch.mjs <command> --repo <repo>`. In `next_action`, `regente <verb>` means this same call. `<command> --help` lists the options and `--version` gives the version.

Every command prints JSON: `ok`, `error` (a stable code: decide by it, not by the text), `message`, `warnings` (`{code, message}`) and `next_action` (`{command, why}` or a list). Read the `why` before you run a suggested command: it says when you need the user's ok. Codes: [references/errors.md](references/errors.md).

If your environment blocks the call or the nested sandbox fails, ask for permission for that call.

## First time

Run `doctor` to see which executors are installed, their models and any active usage limit. If there is no config, run `init`: it returns questions. Ask them to the user, then save the answers with the `init` flags. One harness is enough: use different models to implement and to review. Details: [references/config.md](references/config.md).

## Delegate

`plan` → `run` → `wait` → `verify` → `review` → `finish` → `deliver` → `cleanup`

1. **Plan.** Send the contract on stdin to `plan --task -`:

   ```json
   {"id":"fix-login","brief":"Fix the return URL after login and test the redirect","allowed_paths":["src/auth/","tests/login.test.js"],"acceptance":[["node","--test","tests/login.test.js"]],"executor":"codex","risk":"high"}
   ```

   `executor` can be left out if the config has an `implement` default. Regente never picks one on its own. Use `risk: "high"` for security, real data, migrations, concurrency or money: it makes a review by another model mandatory. All fields: [references/contract.md](references/contract.md).
2. **Get the user's ok before the first write.** Show the `choice`, the scope, the acceptance criteria and the warnings, and say that the verified result will land in their checkout, uncommitted, for them to review. This ok covers the delivery. Show any `setup.command` word for word: it runs outside the sandbox. A changed plan needs a new ok.
3. **Run.** `run --approved <plan_id>` returns at once. A detached supervisor prepares the worktree, executes and verifies, even if this session ends. Follow it with `wait --run <id>` (in the background, or with `--timeout-sec N`; `wait_timeout` means it is still running) or `status --run <id>`. `cancel --run <id>` stops it and keeps the diff.
   - Inside Claude Code, a Claude run comes back as a `handoff`: call the Agent tool with `handoff.subagent_type` and the content of `handoff.prompt_file`, then run `verify --run <id>`.
   - To retry, `run --run <id>` uses the same worktree and sends the executor what failed. It counts towards `max_attempts` (default 4).
4. **Check.** `run` already verifies. Run `verify --run <id>` again after a handoff or any change in the worktree. Then read the whole diff yourself.
5. **Review.** Run `review --run <id>` when `review_required` is true or the user asks. Check each finding in the code. After a fix, review again. See [references/review.md](references/review.md).
6. **Finish.** `finish --run <id> --accepted yes --notes "..."`, or `--accepted no` with the reason, which goes to the executor on the next attempt. On `ack_required`, check that each item in `main_changes` is yours or the user's, then repeat with `--ack <ack_hash>`.
7. **Deliver in the same turn, without asking again.** `deliver --run <id> --yes` tests the accepted patch on the current HEAD and applies it to the main checkout, with no commit and no staging. If the project has `.kondo/`, record the delivery on the card now: [references/kondo.md](references/kondo.md). Then tell the user what changed, why, how it was checked, what is missing and how to try it. Something only they can check, such as a real device, goes in that summary and does not hold the delivery. Stop before delivering only if the user asked to see it first, or if a command refuses and its `next_action` needs them. `--setup-after-patch` runs the executor's code outside the sandbox: only with the user's ok, after showing them the files that control the installation. Commit, push and deploy only if the user authorized it.
   - **The user asks for an adjustment** to a delivery, committed or not: `plan` a new `id` with `"follows": "<delivered run>"` and the request as `brief`. It inherits the contract and starts from their checkout as it is now, with their own edits. If `follows.approval_needed` is empty, their request is the ok: run it and tell them what is in `follows.user_changes`. Otherwise show the plan and wait. See [references/contract.md](references/contract.md#adjustments).
8. **Clean up** after the commit: `finish --run <id> --cleanup`. `cleanup --merged --yes` is safe to run without asking: it only removes runs that were delivered, rejected or merged, or that have no changes. Anything that needs `--discard` needs the user's ok.

Independent tasks can run at the same time. A `scope_overlap` warning means another open run touches the same paths: tell the user.

## Suggest when it pays off

- **Tests the executor does not write**, for critical work or when a passing test does not prove the behavior. Write them first and pass them in `tests.visible` (read-only) or `tests.hidden` (the executor does not receive them). Never mention a hidden test in the brief. See [references/contract.md](references/contract.md#coordinator-tests) and [references/property-testing.md](references/property-testing.md).
- **Best-of-n**, when the solution is uncertain or the task is critical and there are tests to decide. It costs 2 to 3 times the usage: say so and wait for the user's ok. See [references/best-of-n.md](references/best-of-n.md).

## Ask other models

`ask --question -` reads the question from stdin and uses `--executor <e> [--model <m>]`, the config default, or a panel: `--panel e:m,e:m[,e:m]`. It does not edit code. Sum up where the answers agree and disagree. For screenshots, use `--attach`. See [references/review.md](references/review.md#ask).

The kondo plugin is optional: [references/kondo.md](references/kondo.md).
