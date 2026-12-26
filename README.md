<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/mark-dark.svg">
    <img src="assets/mark-light.svg" alt="Regente: an orrery, one large sphere holding four smaller ones on its arms" width="140">
  </picture>
</p>

# Regente

[![CI](https://github.com/z-fab/regente/actions/workflows/ci.yml/badge.svg)](https://github.com/z-fab/regente/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/badge/license-MIT-7E66BE)](LICENSE) ![Node.js 22+](https://img.shields.io/badge/node-22%2B-7E66BE)

**Your coding agent conducts. Other agents play. You approve the plan. Only verified work reaches your checkout, uncommitted, for you to review.**

Regente ("conductor" in Portuguese) is a plugin that lets the agent you already use delegate work to Claude Code, Codex, Cursor or Antigravity. Each task runs in its own git worktree, has to pass the checks you agreed on, and lands in your checkout as an uncommitted patch.

You only talk to your agent, in your language:

> *"Delegate the pagination fix to Codex and check the tests."*
>
> *"Have another model review that change before you deliver it."*
>
> *"Ask two models which of these designs they would pick."*

[Install](#install) · [How it works](#how-it-works) · [What you can do](#what-you-can-do) · [Example](#an-example) · [Limits](#what-it-does-not-protect-against) · [Documentation](#documentation)

## Why use it

- **"Done" means the checks passed.** Regente runs the agreed commands itself. An executor that only says it finished does not count.
- **Your checkout stays yours.** Agents work in separate worktrees. Regente never commits, merges, pushes or deploys.
- **A second pair of eyes.** Another model can review the diff, and has to when the change is risky.
- **You choose who does what.** Regente never picks a model or provider on its own.
- **Closing the session does not lose the work.** Runs continue in the background, and a retry starts from what failed.

## Requirements

- Node.js 22 or later, and Git.
- At least one CLI, logged in: Claude Code, Codex, Cursor or Antigravity.
- macOS or Linux. The acceptance criteria run in `sandbox-exec` (part of macOS) or `bwrap` (install it on Linux). Windows has neither, so it is not supported; WSL 2 should work as Linux, but it is not tested.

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

```mermaid
flowchart LR
  A[Plan] -->|you approve| B[Run in a worktree]
  B --> C[Verify]
  C -->|failed| B
  C -->|passed| D[Review]
  D -->|rejected| B
  D -->|accepted| E[Deliver]
  E --> F[Uncommitted patch in your checkout]
  F -->|you review| G[Commit]
```

1. **Plan.** A contract sets the goal, the executor, the paths it may change and the commands that must pass. Nothing is chosen for you: the executor comes from the contract or your config. You approve this exact plan.
2. **Run.** The executor works in its own worktree, in a process that keeps going if your session ends. A retry sends it what failed.
3. **Verify.** The approved commands run in a sandbox with no network and restricted writes. If the sandbox is not available, nothing passes.
4. **Review.** Another model reviews the diff. This is mandatory for risky changes, and Regente records how independent the reviewer was.
5. **Accept and deliver.** Regente tests the accepted patch on your current HEAD and then applies it to your checkout, with no commit and no staging. It never merges, pushes or deploys.

If something changes in your main checkout inside the task's scope, Regente blocks verification, review, acceptance and delivery. Other changes only need an acknowledgement.

## What you can do

| Ask for | What happens |
| --- | --- |
| A delegated task | One executor does it in a worktree, and it is verified and delivered as above. |
| An adjustment | You ask for a change in what was delivered, committed or not. A new run starts from your checkout as it is, with your own edits, and delivers only the adjustment. |
| Parallel tasks | Independent tasks run at the same time. You are warned if two touch the same paths. |
| A review of a delegated change | Another model reads the diff and reports findings, which your agent checks in the code. |
| A second opinion | One model or a panel of up to three answers a question without editing code. It can also look at screenshots. |
| Tests the executor does not write | You or your agent write them first, visible or hidden. How well hidden tests stay hidden depends on each executor's sandbox: see the [limits](skills/regente/references/contract.md#limits). |
| Best-of-n | Two or three models do the same task and you pick one. It costs two to three times the usage. |

## An example

Your agent runs these commands for you. `regente` stands for `node <plugin>/scripts/dispatch.mjs`.

```bash
regente plan --repo . --task - <<'JSON'
{"id": "fix-pagination",
 "brief": "The last page repeats the first item. Fix it and add a test.",
 "executor": "codex",
 "allowed_paths": ["src/pagination/", "tests/pagination.test.js"],
 "acceptance": [["node", "--test", "tests/pagination.test.js"]]}
JSON

# You approve the plan. The run works in its own worktree and is verified at the end.
regente run --repo . --approved <plan_id>
regente wait --repo . --run fix-pagination

# Another model reads the diff. Your agent reads it too, and accepts or rejects it.
regente review --repo . --run fix-pagination --executor cursor --model <model>
regente finish --repo . --run fix-pagination --accepted yes --notes "Read the diff; the new test covers the last page."

# Your agent delivers it. The patch lands in your checkout, not committed, for you to review.
regente deliver --repo . --run fix-pagination --yes
```

## Harnesses

| | Claude Code | Codex | Cursor | Antigravity |
| --- | --- | --- | --- | --- |
| Can coordinate | Yes | Yes | Yes | Yes |
| Can execute, review and answer | Yes | Yes | Yes | Yes |
| Sandbox while it writes | Its own, tested by Regente first | Its own | Its own | Its own, tested by Regente first |
| Resumes its session on a retry | Yes | Yes | Yes | Yes |
| Models that `doctor` lists | Aliases (`opus`, `sonnet`, ...) | From the account catalog on disk | From the CLI | From the CLI |

When Claude Code coordinates and also executes, Regente hands the task to a subagent instead of starting another process.

## What it does not protect against

- The sandbox does not block every read of your disk. Use it only with projects and commands you trust.
- `setup.command` runs outside the sandbox. The agent must show it to you first.
- The plan's hash shows that the plan did not change. It does not prove who approved it.

The full list is in [SECURITY.md](SECURITY.md).

## Where things are kept

State and logs are in `~/.local/share/regente/state`, and worktrees in `~/.local/share/regente/worktrees`. If only the older `~/.claude/orchestrator-state` exists, Regente keeps using it for state.

## Documentation

The agent reads the [skill](skills/regente/SKILL.md). Details are in the references: [contract](skills/regente/references/contract.md), [review and ask](skills/regente/references/review.md), [config](skills/regente/references/config.md), [best-of-n](skills/regente/references/best-of-n.md), [property testing](skills/regente/references/property-testing.md) and [error codes](skills/regente/references/errors.md).

## Development

Run `npm test`. There is nothing to install: Regente has no dependencies. The tests use fake CLIs and temporary repositories, and run on Linux and macOS in CI.

## License

[MIT](LICENSE)
