# Security

## Reporting a problem

Report it privately from the **Security** tab of [z-fab/regente](https://github.com/z-fab/regente/security). If private reporting is not available, open an issue that only asks for a contact, without the details. Fixes go into the latest version.

## What Regente assumes

- **Trusted:** you, your main checkout, the plan you approved and your global config.
- **Not trusted:** the code an executor writes, the text a model returns, and files the executor leaves in its worktree.

## What it does about it

- Each executor works in its own worktree, with the sandbox of its own CLI where there is one.
- Acceptance criteria run in `sandbox-exec` (macOS) or `bubblewrap` (Linux): no network, writes only to a disposable copy, and no access to Regente's state or to other worktrees. Without hidden tests, they can read the worktree the copy came from. If the sandbox is not available, verification fails.
- Verification, review and acceptance are bound to the exact plan, base commit and diff.
- A guard blocks the flow when the main checkout changes inside the scope of the task or when the worktree's git data changes.
- Delivery applies only the accepted patch, after you say yes. Regente never commits, merges or pushes to your branches.

## Known limits

- An executor's own sandbox is only as strong as its CLI. Codex, Cursor and Antigravity can read files outside the worktree, including the state folder where hidden tests are stored.
- `setup.command` runs outside the sandbox, with your permissions. Approve only commands you would run yourself.
- The criteria sandbox does not block reading the rest of your disk.
- On macOS, a process that detaches itself from the group can outlive a criterion.
- Your code, prompts and attachments go to the providers you choose.
