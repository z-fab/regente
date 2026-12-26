# Kondo (optional)

Regente works without the kondo plugin and never imports it. When the repository has `.kondo/` and the `task_key` or `id` matches a card, some results have a `kondo` field with a hint:

- Card in `ready`: the command to record the start, with the user's approval in their own words. It appears in `plan`, in `run` and when you accept.
- Card in `building`: in `finish --accepted yes`, `kondo brief <card>` and a reminder to deliver. In `deliver --yes`, the command to move the card to review, with the files that the runs of the card delivered.
- Card on hold: a reminder to check the user's decision before going on.

Regente never moves a card: you do, in the same turn as `deliver`, without asking. When every task of the card is finished, write the proofs in its Plan and run the command that `deliver` returned: `kondo move <card> review --ref checkout --file <path> --note "<what was delivered>"`. Add one `--file` for each file of the card that you changed outside Regente. Kondo before 3.4.0 has no `--file`: leave it out. Waiting for the user to try it, or to allow the commit, push or deploy, is what review is for. What you could not prove stays unchecked, and you say so. If the card still has tasks or other open runs, mark what is done and go on. Only the user approves `done`.

When the user asks for changes in a delivered card, run `kondo move <card> building --adjust "<change>" --user-said "<their words>"`, plan with `follows` (it keeps the `task_key`), and after `deliver` move the card to review again, in the same turn.

Without `.kondo/`, nothing changes.
