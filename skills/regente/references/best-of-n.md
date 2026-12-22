# Best-of-n

The same contract runs once per candidate, in separate worktrees. You compare the results and accept one.

Suggest it only when the solution is uncertain or the task is critical, and there are tests that the executor did not write to decide. It costs 2 to 3 times the usage of one run. Say so and wait for the user's ok to that cost.

## Contract

`"candidates": ["codex:<model>", "cursor:<model>"]` takes the place of `executor` and `model`. Use two or three different entries, preferably from different families. `effort`, if given, applies to all.

The contract's `id` (up to 39 characters here) becomes the group, and the runs are `<id>-a`, `<id>-b` and `<id>-c`. Each candidate uses one attempt of `max_attempts`; `plan` refuses if there are not enough left.

## Flow

1. `run --approved <plan_id>` starts all candidates.
2. `wait --group <id>` or `status --group <id>` follows them. `cancel --group <id>` stops the ones still running.
3. When all have ended, `ranking` lists first those that passed the criteria, hidden tests included, from the smallest diff to the largest. The others come with the reason in `error` and `message`. If none passed, `wait` ends with `no_eligible_candidate`.
4. If more than one passed, run `review` on each and read the diffs. The ranking does not choose for you.
5. `finish --run <chosen> --accepted yes` rejects the others. It waits for all candidates to end (`group_still_running`); to skip one, use `cancel --run`. Only one can be accepted (`group_already_accepted`): to switch, reject it first. A rejected worktree you changed by hand stays out of the automatic cleanup.
6. Deliver the chosen run as usual. `cleanup --merged --yes` removes the rejected ones.

Inside Claude Code, a Claude candidate comes back as a `handoff`. Call the subagent and run `verify --run <candidate>`; until then the group is not done.

To try again, `run --run <candidate>` retries one candidate with its feedback.
