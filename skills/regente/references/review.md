# Review and ask

Both are read-only, do not count towards `max_attempts`, and use the same executors as a run. Without `--executor`, they use the config default for `review` or `ask`; without a default, they stop with `executor_required`.

## Review

`review --run <id> [--executor <e> [--model <m>]] [--effort <level>] [--focus "..."]`

The reviewer receives the brief, the criteria and the diff, and opens a disposable copy of the repository: the base with the verified diff, written by git. It never opens the executor's worktree, so ignored files, nested repositories and anything else outside the diff are not there. If the worktree changes during the review, the result is `worktree_modified`.

A criterion that cites a hidden test appears only as a number, because the findings go back to the executor. The answer is written in the language of the brief.

**Independence** is recorded in each review:

| Level | Reviewer |
| --- | --- |
| `cross_family` | A model from another vendor. |
| `same_family_other_model` | Another model, same vendor or unknown vendor. |
| `same_model_clean_context` | The same model in a new session, or a model that may be the same. |

A model left to the CLI's default is unknown: against the same executor or vendor, it gets the lowest level. If the CLI reports the model it used on both sides (`effective_model`), that one counts.

`risk: high` requires at least `same_family_other_model`, and warns with `review_independence` when it is not `cross_family`.

**Coverage.** A review only counts if the reviewer says it read the diff and every changed file, with no limitations. A limitation is something it could not read. Reviewers never run the code, so that is not one: what needs a real run goes in the summary. Otherwise the result is `review_incomplete`. It is tied to the current diff: any change requires a new review.

**In parallel.** Reviews of the same diff by different models can run at the same time, Claude's handoff included, and all of them are kept. One complete review with enough independence is enough to accept, and the findings of every review of that diff are open: a later review without findings does not close them. A follow-up replaces only the review it checked. Do not run `verify`, `finish` or a new attempt until they end.

**Findings.** Check each one in the code. When a review is required and has findings, accepting needs `--notes` with your decision on them. To have them fixed, `run --run <id>` sends the open ones to the executor.

**Follow-up.** After a fix and a `verify`, `review --run <id> --follow-up` checks the earlier findings and only what changed since then. It needs the same executor and model as the last valid review, the same plan and no new files in the diff. Otherwise it stops with `full_review_required`.

**Agent configuration.** Files such as `.claude/` or `AGENTS.md` that the diff changes, and links that lead outside the repository, are left out of the copy. The reviewer sees them only in the diff. The review lists them in `omitted`, with a `review_paths_omitted` warning: read them yourself.

### Claude inside Claude Code

The review comes back as a `handoff`:

1. Call the Agent tool with `handoff.subagent_type` and the content of `handoff.prompt_file`.
2. Save the JSON it returns in `handoff.record_file`.
3. Run the command in `next_action` (`review --run <id> --record <file> --diff-hash <hash> ...`). The hash is `handoff.diff_hash`: if the diff changed since then, the review is refused.

`--follow-up` does not work here: do a full review.

## Screenshots

- `review --run <id> --attach a.png,b.png` adds images to a code review.
- `review --run <id> --only-attachments --attach a.png` reviews only the images. It does not count as a code review. Each run has at most two.
- `ask --only-attachments --attach a.png` does the same without a run.

`--only-attachments` needs an executor run through its CLI. Inside Claude Code, Claude is refused with `claude_uses_agent_tool`: choose another executor, or show the images to a subagent yourself.

## Ask

`ask --question - [--executor <e> [--model <m>] | --panel e:m,e:m[,e:m]]`

- `--question` takes a file, or `-` for stdin. The answer comes in the language of the question.
- A panel has two or three different entries. The same executor with different models is fine. If the config's `ask` default has more than one entry, it becomes a panel.
- The model reads the committed code at HEAD, or at `--base <ref>`. It does not see uncommitted changes: `base.local_changes` tells you if there are any.
- The effort is `high` unless you pass `--effort`.
- The answer is saved in `answer_file`. Choose the place with `--out`: a file, or a folder for a panel.
- `--check` validates the choice without running it.
- `main_changes` lists what changed in the main checkout during the question. It does not invalidate the answer.
- If one entry of a panel fails, the result is `panel_failed`, but the other answers are valid.
- Inside Claude Code, each Claude entry comes back as a `handoff`. Call the Agent tool with `handoff.prompt_file`; the answer is plain text and there is nothing to record.

## Long calls

`review` and `ask` run in the foreground, with `--timeout-sec` (default 1800). `--retry-on-timeout` tries once more and asks for a shorter answer. To follow one from elsewhere, pass `--job <id>` and run `status --job <id>`.
