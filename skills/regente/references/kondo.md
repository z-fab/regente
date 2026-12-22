# Kondo (optional)

Regente works without the kondo plugin and never imports it. When the repository has `.kondo/` and the `task_key` or `id` matches a card, some results have a `kondo` field with a hint:

- Card in `ready`: the command to record the start, with the user's approval in their own words. It appears in `plan`, in `run` and when you accept.
- Card in `building`: `kondo brief <card>`, with a reminder to record the checked delivery. It appears only in `finish --accepted yes`.
- Card on hold: a reminder to check the user's decision before going on.

Regente never moves a card. Without `.kondo/`, nothing changes.
