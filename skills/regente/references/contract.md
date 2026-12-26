# Contract, runs and guard

## Fields

Required:

- `id`: the run. Lowercase letters, digits and hyphens, up to 41 characters.
- `brief`: the goal.
- `allowed_paths`: exact relative paths, or folders with a trailing slash.
- `acceptance`: commands as argument lists, such as `[["npm","test"]]`. There is no implicit shell.
- `executor`: `claude`, `codex`, `cursor` or `antigravity`. Optional if the config has an `implement` default. `candidates` replaces it.

Optional:

| Field | Meaning |
| --- | --- |
| `model` | Without it, the CLI uses its own default. |
| `effort` | `low`, `medium`, `high`, `xhigh` or `max`. Passed to Claude and Codex. On Cursor and Antigravity it only applies to `grok-*` and `gemini-*` models respectively, as a suffix of the model id (`medium` if you give none). Other models there ignore it. `plan` shows the resulting id in `choice.effective_model` and warns with `effort_assumed` or `effort_ignored`. |
| `risk` | `normal` (default) or `high`. `high` requires a review by at least another model. |
| `task_key` | Links runs of the same task. Defaults to `id`. |
| `max_attempts` | 1 to 20 per `task_key`. Default 4. |
| `timeout_sec` | Time limit of the executor. Default 3600. |
| `context_files` | Files or folders of the main checkout, even uncommitted, given as a read-only copy outside the worktree. Up to 5 MB. |
| `allow_dirty_base` | Accepts local changes inside `allowed_paths`. |
| `setup` | `command` (one shell command as text, such as `"npm ci"`), `link`, `symlink`, `timeout_sec` (default 900). |
| `tests` | Tests written by the coordinator. See below. |
| `candidates` | See [best-of-n.md](best-of-n.md). |
| `follows` | The id of a delivered run to adjust. See [Adjustments](#adjustments). |

An unknown field is an error.

- The worktree starts at HEAD. Local changes inside `allowed_paths` block the plan with `dirty_checkout`. Use `allow_dirty_base: true` only with the user's ok: the executor will not see those changes. Changes outside the scope are listed in `dirty_outside_scope`.
- `setup.symlink` reuses dependencies that git ignores, such as `node_modules`. `setup.link` copies single files that git ignores. Both refuse sensitive files.
- `setup.command` runs outside the sandbox, in your environment, before the executor and again in `deliver`, there on the current HEAD without the patch. Always show it to the user.
- A review is also required when a path has a sensitive name as a segment: auth, security, permissions, migrations, payments, billing, wallet, secrets, credentials or production. Without `risk: high`, any level of independence is enough.
- To widen the scope, `amend --run <id> --allow-path <path>` returns a proposal and its hash. Repeat with `--approved <hash>` only after the user's ok. The previous verification, reviews and verdict stop counting.

## Adjustments

```json
{"id": "fix-login-2", "follows": "fix-login", "brief": "Keep the query string in the return URL"}
```

`follows` continues a delivery that may still be uncommitted. Everything but `id` and `brief` comes from the delivered run; what you give replaces it. A new `executor` without `model` uses that CLI's default. The attempts start again from zero. It does not go with `candidates` or `allow_dirty_base`.

- **Where it starts.** The worktree has HEAD plus what is now in the main checkout: the local changes inside `allowed_paths` and the files of the earlier deliveries. The user's own edits are included and listed in `follows.user_changes`: tell the user. Changes elsewhere stay out, in `dirty_outside_scope`. Sensitive files, submodules and nested repositories stay out, in `left_out_of_base`.
- **No commit for the user.** That state is a commit only on the `regente/<id>` branch, which `cleanup` removes. The user's branch, HEAD and index do not change. Do not push `regente/*` branches: they may hold uncommitted work.
- **When it needs the user's ok.** `follows.approval_needed` lists why. It is empty when nothing the user approved changes: scope, criteria, tests, executor, model, effort, risk, context, limits and `task_key`. `setup` is always there when the contract has a `setup.command`, and `agent_config` when the uncommitted work touches agent configuration: both would use, outside the sandbox, what an executor wrote and nobody approved yet.
- **Tests.** Hidden tests come along, also those attached with `--with-tests-from`. One that is already in the checkout, at its place, becomes read-only instead of hidden.
- **What is checked.** The diff, the review and the delivery have only the adjustment. The criteria run on the earlier delivery plus the adjustment.
- **If the checkout changes.** An edit in the scope after the plan gives `base_changed`, and after the run starts the guard blocks. Committing the delivery meanwhile is fine: acknowledge the new HEAD and deliver.
- **Next adjustment.** Follow the last delivered run (`follows_outdated` names it). It works after the earlier worktree was cleaned up.

## Acceptance criteria

`verify` and `deliver` run them in the system sandbox (`sandbox-exec` on macOS, `bwrap` on Linux): no network, a reduced environment, and writes only in the working folder and a temporary folder. If the sandbox is not available, nothing passes (`verification_unavailable`). Each criterion has 300 s, or `ORCHESTRATOR_CHECK_TIMEOUT_SEC`. The first failure stops the list.

- **Baseline.** Before the executor starts, the criteria run on the base, after the setup. A criterion that already passes there gives `acceptance_passes_on_base`: it does not prove that the task was done.
- **Cited files in the base.** The diff cannot change or remove a base file cited in a criterion unless `allowed_paths` lists its exact path. Otherwise `verify` fails with `acceptance_tampered`. The same goes for a link, submodule or file of the base that is on the way to the cited path. `plan` warns first with `acceptance_file_not_listed`.
- **Cited files the executor creates.** These do not fail, but prove less: the author of the change also wrote its check. `plan` warns with `acceptance_file_missing`; `verify`, `wait` and `status` warn with `acceptance_authored_by_executor`. With `risk: high`, prefer coordinator tests.

## Coordinator tests

```json
"tests": {"visible": ["tests/login.test.js"], "hidden": [{"source": "/outside/the/repo/login.edge.test.js", "target": "tests/login.edge.test.js"}]}
```

**Visible.** Files or folders already in the base. The executor can read and run them. A diff that touches one fails with `tests_tampered`. They cannot overlap `allowed_paths`.

**Hidden.** `plan` stores a copy of each `source` and ties its hash to the plan. The executor receives neither the file nor its path: in the prompt and in the feedback, a criterion that cites it becomes a number. You see everything in `verify` and `status`.

- `plan` refuses a hidden test that the executor would see: already in the base, inside `allowed_paths`, in `context_files` or `setup`, or named in the brief.
- The criteria must run it, by its `target` or by its folder. If none names either, `plan` warns with `hidden_test_not_cited`.
- If the diff touches the path of a hidden test, `verify` warns with `hidden_test_masks_diff`: the criteria ran your test, not the file the diff delivers.
- `verify --with-tests-from <run>` never replaces a hidden test of the plan or of another run (`hidden_test_conflict`). Attaching the same run again replaces its own.
- Keep the `source` outside the checkout and delete it after `plan`.
- A diff with an exact copy of a hidden test fails with `hidden_test_leaked`.
- The note of `finish --accepted no --notes` goes to the executor. Regente removes the names of the hidden tests and their lines of 8 characters or more. This is best effort: shorter lines and your own description of what they check go through.

The criteria always run in a disposable copy of the worktree, with your tests on top: what they write never reaches the worktree. Without hidden tests, they can also read the original worktree, for an environment installed there with absolute paths, but not write to it. The delivered patch never contains the hidden tests.

If the diff touches the place of a hidden test, every criterion must also pass without the hidden tests, because the diff delivers that file, or its removal.

### How hidden tests are isolated

The executor's code runs inside the criteria, so their sandbox cannot read Regente's state, the other worktrees of the repository, the copies of other rounds or the `source` files. The copies live in a folder next to the state, with `-boxes` added to its name.

With hidden tests, the criteria that do not cite them run first without them, and only that output can reach the executor. Then all of them run with the hidden tests, for you only. This can double the time. When a criterion ends, its process group is killed. On macOS the sandbox also blocks shared memory, preferences, the clipboard, the process list and signals to processes outside the sandbox, so a criterion that needs them (`pgrep`, for example) fails.

### Limits

- The executor's own sandbox usually allows reads outside the worktree. Regente denies access to the repository's state and to the copies only for Claude run through its CLI. With Codex, Cursor, Antigravity and Claude Code subagents, an executor that searches the disk could find the file. `plan` then warns with `hidden_tests_readable`.
- On macOS, named POSIX semaphores stay open between attempts, and a process that left its group with `setsid` can outlive the round.
- `setup.command` runs outside the sandbox.

## Detached runs

`run` returns `{"run":"<id>","status":"running"}` and a supervisor in another process does the rest. Its log is `logs/<id>.supervisor.log`, in the state folder. While it is active, in any `phase`, `verify`, `review`, `finish`, `amend`, `deliver` and `cleanup` refuse with `run_still_running`.

Final `status` of a run:

| Status | Meaning |
| --- | --- |
| `verified` | The criteria passed. |
| `completed` | Executed, not verified. |
| `failed` | The executor failed, a criterion failed, or the diff is empty, out of scope or touches what it cannot. |
| `timeout`, `limited`, `needs_auth`, `unavailable` | Why the executor stopped. |
| `cancelled`, `interrupted` | You cancelled it, or the supervisor died. |
| `guard_failed` | See the guard below. |
| `handoff` | Waiting for a Claude Code subagent, with no supervisor. |
| `delivered`, `cleaned` | Applied to the main checkout; worktree removed. |

`termination` keeps how the executor stopped.

- However the executor stopped, its partial diff stays in the worktree. Use `verify` to keep it, `run --run` to retry, or `cleanup --discard` to drop it, with the user's ok. If it stopped during preparation, the worktree is removed and the same `run --approved` works again.
- `run --run <id>` sends the executor the failed criteria, your rejection note, the `deliver` failure and the open findings of the last review. It resumes the executor's session when the CLI allows it. If the session is gone, a new one starts within the same attempt.
- If agent configuration in the worktree (`.claude/`, `.cursor/`, `AGENTS.md`, `CLAUDE.local.md`, `.mcp.json` and similar) changed since it was prepared, a retry through the Claude, Cursor or Antigravity CLI stops with `agent_config_changed`. The check reads the disk, with ignored files, nested repositories and what links point to, but not `node_modules`.

## Usage limits and changing executor

Only a limit confirmed by the CLI, with `resets_at`, blocks the executor until that time. `doctor` and `status` show the active ones. A limit without a date is reported and does not block.

If a run stops with partial work, keep the diff and ask the user before changing executor. A run by another executor with the same `task_key` is refused with `previous_work_pending` while the earlier one still has a diff in its worktree: finish that one, or clean it up with the user's ok. Attempts already used still count.

## Guard

`run` takes a snapshot of the main checkout before the executor starts. There is one rule:

- **Blocks** `verify`, `review`, `finish --accepted yes` and `deliver`: a change in the main checkout inside `allowed_paths` (on disk, staged, untracked, or the source of a rename), or a change to the `.git` or HEAD of the worktree from inside it (commit, reset, checkout). See `guard.blocking`. Once the change in the main checkout is undone, the guard passes again. If the worktree's git was changed, discard the run.
- **Asks for acknowledgement**: any other change in the main checkout (outside the scope, a new HEAD, another branch, writes through a `setup.symlink` folder). It appears in `main_changes` with an `ack_hash`, and accepting requires `--ack <ack_hash>`. If the set changes later, the old hash is refused with `ack_stale`. `deliver` checks the same thing before it applies the patch: a commit made after the acceptance needs a new `--ack`.

## Delivery

`deliver` only works on an accepted run whose diff did not change. Without `--yes` it only lists the files. With `--yes`, in a disposable worktree at the current HEAD, it runs `setup.command` again, puts the patch on top and runs the criteria. Only then does it check the guard again and copy the files the criteria ran on to the main checkout, with no commit and no staging. If the user has local changes in the same files (`allow_dirty_base`), the criteria run with them included, and they stay. New commits in the main checkout are fine as long as you acknowledged them and the patch still applies. Other runs can go on during the setup and the criteria.

The setup runs before the patch because it is outside the sandbox: the executor's code does not run there. If the criteria need the setup to see the patch, such as new dependencies, `deliver_acceptance_failed` suggests `deliver --yes --setup-after-patch`. That runs code from the executor outside the sandbox: show the user the files in the diff that control the installation and wait for their ok.

If Regente dies while it writes to the main checkout, the next command that takes the run compares the files on disk: with everything written the run becomes `delivered`, with nothing written it stays accepted, and in between it stops with `delivery_incomplete`.

If a check fails, nothing is applied: `deliver_conflict` (the patch does not apply, the files changed meanwhile, or a git filter does not keep what they have on disk), `deliver_setup_failed`, `deliver_setup_changed_files` or `deliver_acceptance_failed`.

## Cleanup

`cleanup --merged --yes`, and `cleanup --run <id> --yes` without `--discard`, only remove a worktree with nothing to lose. A delivered one counts only while the delivered content is in the main checkout or in a commit; otherwise its state is `delivery_lost`. An adjustment without a diff counts only while the local changes it started from are still there; otherwise it is `base_lost`. Content that is only in the worktree's index gives `staged_changes`, a submodule or nested repository with files gives `submodule_content` (Regente does not look for work inside it), and a commit on a detached HEAD gives `unmerged`. These need `--discard`, with the user's ok.
