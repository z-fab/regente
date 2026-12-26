# Output and error codes

Every command prints one JSON object to stdout.

```json
{"ok": false, "error": "ack_required", "message": "The main checkout changed outside the scope...", "next_action": {"command": "regente finish --repo /repo --run fix --accepted yes --ack 3f...", "why": "Accepts the diff and acknowledges the changes..."}}
```

- `ok` is `true` only with exit code 0.
- `error` appears only on failure. It is a stable `snake_case` code from the lists below. Decide by it, never by the text.
- `message` is for people and can change between versions. Some successes also have one.
- `next_action`, when present, is `{command, why}` or a list of alternatives. `regente` is `node <root>/scripts/dispatch.mjs`, and the `--repo` of your call is already included. Replace anything between `<>`. Read the `why` first: it says when the step needs the user's ok or another action, such as calling a subagent.
- `detail` has the raw output of a tool (git, setup). Other fields point to what failed: `field` (contract or config), `flag`, `files`, `paths`, `options`, `resets_at`.
- `warnings` is a list of `{code, message, ...}` and does not change the result.
- Failed items inside `answers` (panel), `runs` and `ranking` (best-of-n) and `failed` (`cleanup --merged`) have their own `error` and `message`.

## Exit codes

| Exit | When |
| --- | --- |
| 0 | success |
| 1 | the executor, a review or a question failed |
| 2 | usage, contract, config or a state that prevents the start |
| 3 | `cap_reached` |
| 4 | usage limit |
| 5 | guard, in a run, `verify` or `review` |
| 6 | executor, model, login or sandbox test not available |
| 7 | `agent_config_changed` |
| 8 | the step cannot go on |
| 9 | `wait_timeout` |
| 124 | `timeout` of the executor, review or question |

`wait` exits with the code of the run. When the executor's CLI fails, `run --wait` and `wait` pass on its exit code, which can match one of these: check `error`.

## Usage and contract

| Code | What to do |
| --- | --- |
| `unknown_command` | Run `help`. |
| `invalid_arguments` | Fix the option in `flag`. |
| `invalid_contract` | Fix the field in `field`. |
| `unknown_field` | Remove the field in `field`. `removed: true` means it existed in an older version. |
| `invalid_config` | Fix `field` in the file in `file`. |
| `invalid_executor`, `invalid_model`, `invalid_effort` | Fix the value in `value`. |
| `executor_required` | Choose one of `options`, or save defaults with `init`. |
| `executor_forbidden` | The config forbids it (`reason`, `rule`). Choose one of `options`. |
| `sensitive_file` | Remove the file from the contract or the attachments. |
| `setup_command_refused` | Remove the destructive operation from `setup.command`. |
| `hidden_test_exposed` | Change what would let the executor see the hidden test. |
| `dirty_checkout` | There are local changes in the scope (`paths`). Commit them first, or use `allow_dirty_base` with the user's ok. |

## Plan and preparation

| Code | What to do |
| --- | --- |
| `follows_not_delivered` | `follows` takes only a delivered run. For another one, use `run --run`. |
| `follows_outdated` | Follow the run in `latest`. |
| `follows_undone` | The delivery was undone in the main checkout. Confirm with the user and make a plan without `follows`. |
| `plan_not_found`, `plan_changed`, `new_plan_required`, `base_changed` | Make a new plan and ask for the user's ok. An old `inplace` run also gives `new_plan_required`: only `status` and `cleanup` accept it. |
| `approval_mismatch` | Generate the `amend` proposal again and ask for the user's ok. |
| `id_in_use` | Use another `id` or resume the run. |
| `previous_work_pending` | Another executor's run of this task still has a diff. Follow `next_action`: finish the run in `run`, or clean it up with the user's ok. |
| `cap_reached` | No attempts left. Use the diff in the worktree with `verify`, or ask the user about a new plan with another `max_attempts`. |
| `setup_failed` | Fix `setup.command`. The worktree was removed. |
| `prepare_changed_main` | The setup wrote to the main checkout. Show it to the user. |

## Run

| Code | What to do |
| --- | --- |
| `already_running`, `run_still_running` | Wait with `wait` or stop it with `cancel`. |
| `run_not_startable`, `write_not_allowed` | Check the state with `status`. |
| `run_not_found`, `group_not_found`, `job_not_found` | Check the id and `--repo`. |
| `job_exists` | Use another `--job`. |
| `group_not_started` | Check the `error` of each item in `runs`. |
| `run_not_running`, `group_not_running` | There is nothing to cancel. |
| `run_not_supervised` | There is nothing to wait for: follow `next_action`. |
| `run_changed_since_snapshot`, `repo_locked` | Another command used the run at the same time. Read the state and try again. |
| `supervisor_failed`, `cancel_failed` | Check the processes on the machine and try again. |
| `wait_timeout` | The run goes on. Wait again. |
| `cancelled`, `interrupted` | The partial diff was kept: verify, retry or discard it. |
| `timeout`, `failed`, `permission_denied` | Read the log and the partial diff. If the work is there, `verify` checks it; otherwise retry. |
| `limited`, `pool_limited` | Wait until `resets_at`, use the partial diff with `verify`, or discard it with the user's ok and plan with another executor. |
| `needs_auth` | Ask the user to log in to the CLI. A partial diff can also be verified. |
| `unavailable`, `executor_unavailable`, `model_unavailable`, `model_not_in_plan` | See what `doctor` shows and choose another. |
| `sandbox_unverified` | Read `canary`. Do not use the executor until the test passes. |
| `agent_config_changed` | Show `files` to the user. They changed since the worktree was prepared, including ignored files and nested repositories. The executor will not open it while the change is there. |

## Guard

| Code | What to do |
| --- | --- |
| `guard_failed` | Read `guard.reason`: one of the two below. |
| `main_in_scope` | Show `guard.blocking` to the user. Once the change is undone, the guard passes again. |
| `worktree_git_changed` | Do not read the diff with git. Show it to the user and discard the run. |
| `worktree_modified` | The worktree changed during the review. Investigate before you use it again. |
| `worktree_replaced` | The worktree folder is now a link, or is the main checkout. Nothing was removed. Show it to the user; after they delete the link, `cleanup` closes the run. |
| `worktree_unreachable` | Check the folder's permissions. |
| `link_changed` | The executor replaced the link in `path`. Show it to the user. |
| `ack_required` | Check each item in `main_changes` and repeat with `--ack`. `ack_stale` means the set changed. `deliver` also gives it when the main checkout changed after the acceptance: accept again with the new hash. |

## Verification

| Code | What to do |
| --- | --- |
| `execution_required` | Run the task first. |
| `collect_pending`, `verification_required` | Run `verify`. |
| `empty_diff` | The executor changed nothing. Retry. |
| `outside_scope` | Take `files` out of the diff or propose an `amend`. |
| `tests_tampered` | Retry: the executor gets the list to undo. |
| `acceptance_tampered` | The diff changed or removed a base file cited in a criterion, or replaced a link, submodule or file on the way to it. Retry or, if the change is right, `amend` with the exact path. |
| `hidden_test_leaked` | Show it to the user and discard the run. |
| `hidden_test_changed` | Make a new plan. |
| `hidden_test_conflict` | Each path in `paths` already has a hidden test from the plan or from another run. Have the tests written in another path. |
| `tests_run_not_verified`, `no_test_files` | Fix the run passed in `--with-tests-from`. |
| `checks_failed` | Read `run.verification.checks` and retry. |
| `acceptance_timeout` | Fix what blocks the criterion, or split it. |
| `submodule_changed` | The diff changes a submodule or adds a nested repository (`files`). `deliver` does not write those: retry so the executor undoes it, and update the submodule by hand. |
| `verification_mutated` | The criteria wrote to `mutated` or `main_changed`. Change the test. |
| `verification_unavailable` | Ask for the permission the sandbox lacked and repeat. |

## Review and ask

| Code | What to do |
| --- | --- |
| `review_required` | Run `review` until it covers the current diff with the required independence. |
| `review_findings` | Check the findings and accept with `--notes`. |
| `review_incomplete` | Read `review.coverage` and repeat. |
| `invalid_review` | The review does not follow the schema (`errors`). Repeat. |
| `review_invalidated`, `diff_changed_before_review` | The diff or the run changed. Review again. Another review of the same diff does not cause this. |
| `full_review_required` | Review without `--follow-up`. |
| `visual_cap` | Show the images to the user. |
| `claude_uses_agent_tool` | Use the Agent tool, or another executor. |
| `denied_actions` | Repeat and ask only for file reads. |
| `empty_answer` | Check the logs and repeat. |
| `panel_failed` | Check the `error` of each item in `answers`. The other answers are valid. |

## Accept, deliver and clean up

| Code | What to do |
| --- | --- |
| `verdict_required` | Read the diff and decide with `finish`. |
| `diff_changed_since_collect`, `diff_changed_since_verification`, `diff_changed_since_acceptance` | Verify and decide on the current diff. |
| `group_still_running` | Wait for the other candidate or stop it. |
| `group_already_delivered` | Reject this candidate. |
| `group_already_accepted` | Only one candidate can be accepted. To switch, reject the accepted one first. |
| `no_eligible_candidate` | Read the `ranking`, then retry a candidate or make a new plan. |
| `already_delivered` | Only the cleanup is left. |
| `deliver_conflict` | The patch does not apply to the main checkout. Read `message` and follow `next_action`. |
| `deliver_acceptance_failed` | Retry: the executor gets what failed on the current HEAD. |
| `deliver_setup_failed` | Fix the setup and deliver again. |
| `deliver_setup_changed_files` | The setup changed the tracked `files`, so the criteria would not check what is delivered. Deliver without `--setup-after-patch`, or fix the setup. |
| `deliver_outside_accepted` | The patch would change `files`, which are not in the accepted diff. Show it to the user. |
| `delivery_in_progress` | Another process is writing this run to the main checkout. Wait and try again. |
| `delivery_incomplete` | A delivery died halfway: `applied` have the delivered content, `files` do not. Show both to the user. Complete `files` with what `content` gives (`git cat-file --filters --path=<file> <blob>`), or undo `applied`, and run `status`: it closes the delivery. `cleanup --discard` gives up on it and leaves the main checkout as it is. |
| `worktree_removed` | The run was already closed. |
| `discard_required` | Read `message` and `state`: something in the worktree would be lost. Show it. Discard only with the user's ok. |
| `branch_unmerged` | Show the commits of `branch`. Discard only with the user's ok. |

## Environment

| Code | What to do |
| --- | --- |
| `not_a_repository` | Pass the folder of a git repository in `--repo`. |
| `git_failed` | Read the git message. |
| `command_failed`, `internal_error` | A failure without its own code. Read `message` and the log. |

## Warnings

They come in `warnings` and do not change the result.

- `hidden_tests_readable`: the CLI in `executor` does not block reads of the state, where the hidden tests are. Delete the `source` files after `plan`. If secrecy matters, use Claude through its CLI.
- `hidden_test_in_checkout`: the `source` is in the main checkout. Move it out before `run`.
- `hidden_test_not_cited`: no criterion names the hidden tests in `paths` or their folder. A general command such as `npm test` may still run them: confirm it, or add a criterion.
- `hidden_test_masks_diff`: the diff touches `paths`, where a hidden test goes. The criteria ran with the hidden test there, so read the version the diff delivers.
- `acceptance_file_not_listed`: a criterion cites a base file that `allowed_paths` covers only by its folder. If the executor should change it, list the exact path.
- `acceptance_file_missing`: a criterion cites a file that the base does not have, in a folder the executor can write to. If the executor creates it, the proof is weaker. With `risk: high`, prefer `tests.hidden` or `tests.visible`.
- `acceptance_authored_by_executor`: the executor created the files in `paths`, which the criteria cite. Read them before you accept. With `risk: high`, prefer a new plan with `tests.hidden` or `tests.visible`.
- `acceptance_file_edited`: the user changed `paths` after an earlier run created them, and the criteria cite them. If one is a test, check in the diff that the adjustment did not weaken what the user added.
- `left_out_of_base`: sensitive files, submodules or nested repositories in `paths` were not copied to the worktree of an adjustment.
- `acceptance_passes_on_base`: the criterion already passes without the change and does not prove that the task was done.
- `scope_overlap`: another open run touches the same paths.
- `submodules_missing`, `submodules_empty`: the worktree comes without the submodules. If the task needs them, initialize them in `setup.command`.
- `delivery_incomplete`: `status` found a delivery that died halfway. See the error with the same code.
- `candidates_cost`: best-of-n uses the quota of one run per candidate. Say so when you ask for the user's ok.
- `default_ignored`: a default in the config could not be used.
- `provider_from_repo`: the executor came from the repository's `.regente.json` and there is no global config. Confirm the provider with the user, or run `init`.
- `effort_assumed`: without `effort`, the model runs at `medium`, as `choice.effective_model` shows.
- `effort_ignored`: the `effort` has no effect on this model.
- `review_independence`: the reviewer is not from another known family.
- `review_paths_omitted`: the reviewer saw `paths` only in the diff. Read them yourself.
