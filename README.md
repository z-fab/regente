# Regente

Regente lets your coding agent delegate work to other agents. It runs Claude, Codex, Cursor or Antigravity in an isolated git worktree, checks the result, and applies it to your checkout only after you approve.

You talk to your agent in the chat, in your language: "delegate the pagination fix and check the tests" or "ask two models about this decision". The agent shows you a plan, runs it, and sums up the result. You approve the plan and decide when to integrate.

## Requirements

- Node.js 20 or later, and Git.
- At least one CLI, logged in: Claude Code, Codex, Cursor or Antigravity.
- `sandbox-exec` (part of macOS) or `bwrap` on Linux, to run the acceptance criteria.

One harness is enough: reviews and questions can use another model of the same CLI. Models and costs depend on your accounts. Your code is sent to the providers you choose.

## Install

Claude Code:

```bash
claude plugin marketplace add z-fab/regente
claude plugin install regente@regente --scope user
```

Codex:

```bash
codex plugin marketplace add z-fab/regente
codex plugin add regente@regente
```

Cursor: run `agent plugin marketplace add https://github.com/z-fab/regente`, then install it from the plugins screen.

Antigravity: clone the repository and run `agy plugin install <clone-folder>`.

The first time, the agent asks which harnesses you want to use, what must never be called and your defaults, and saves the answers in `~/.config/regente/config.json`.

## How it works

1. **Plan.** A contract sets the goal, the executor, the paths it may change and the commands that must pass. Nothing is chosen for you: the executor comes from the contract or your config. You approve this exact plan.
2. **Run.** The executor works in its own worktree, in a process that keeps going if your session ends. A retry sends it what failed.
3. **Verify.** The approved commands run in a sandbox with no network and restricted writes. If the sandbox is not available, nothing passes.
4. **Review.** Another model reviews the diff. This is mandatory for risky changes, and Regente records how independent the reviewer was.
5. **Accept and deliver.** Regente tests the accepted patch on your current HEAD and then applies it to your checkout, with no commit and no staging. It never merges, pushes or deploys.

It also supports:

- **Tests the executor does not write**, visible or hidden. How well hidden tests stay hidden depends on each executor's sandbox: see the [limits](skills/regente/references/contract.md#limits).
- **Best-of-n**: two or three models do the same task, and you pick one. It costs two to three times the usage.
- **Questions** to one model or a panel, and visual reviews of screenshots.

If something changes in your main checkout inside the task's scope, Regente blocks verification, review, acceptance and delivery. Other changes only need an acknowledgement.

## What it does not protect against

- The sandbox does not block every read of your disk. Use it only with projects and commands you trust.
- `setup.command` runs outside the sandbox. The agent must show it to you first.
- The plan's hash shows that the plan did not change. It does not prove who approved it.

## Where things are kept

State and logs are in `~/.local/share/regente/state`, and worktrees in `~/.local/share/regente/worktrees`. If only the older `~/.claude/orchestrator-state` exists, Regente keeps using it for state.

## Documentation

The agent reads the [skill](skills/regente/SKILL.md). Details are in the references: [contract](skills/regente/references/contract.md), [review and ask](skills/regente/references/review.md), [config](skills/regente/references/config.md), [best-of-n](skills/regente/references/best-of-n.md), [property testing](skills/regente/references/property-testing.md) and [error codes](skills/regente/references/errors.md).

## Development

Run `node --test scripts/*.test.mjs` at the root of the repository. The tests use fake CLIs and temporary repositories.
