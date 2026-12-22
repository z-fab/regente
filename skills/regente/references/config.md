# Config

Regente works without a config, but then each `plan`, `review` and `ask` must name an executor.

## doctor

`doctor` shows, for each executor: whether it is installed, its version, the login (detected only for Codex), the sandbox test, any confirmed usage limit with `resets_at`, and the models available now.

`criteria_sandbox` tells whether the sandbox of the acceptance criteria works here. If not, nothing can be verified: `detail` says why, and `missing: "bwrap"` means that bubblewrap has to be installed.

Each model has a `family`, taken from the vendor in its id. `presumed: true` means the vendor could not be recognized.

Antigravity, and Claude when it runs through its CLI, approve tools on their own, so they only run after a real sandbox test. The test calls the model once, so it uses some quota. It is valid for seven days and for that CLI version. Regente runs it when needed; `doctor --canary [executor]` runs it on request.

## init

`init` without flags returns what was found and the questions for the user. Save the answers with:

```bash
init --harnesses claude,codex --never 'cursor:claude-*' --implement codex:<model> --review claude:<model> --ask codex:<model>,claude:<model>
```

Leave out a flag to leave that value as it is. `--repo-local` writes to the repository instead. `init --show` prints the effective config and where each value comes from.

## Files

The global file is `~/.config/regente/config.json`, or `$XDG_CONFIG_HOME/regente/config.json`:

```json
{"harnesses":["claude","codex"],"never":["cursor:claude-*"],"defaults":{"implement":"codex:<model>","review":"claude:<model>","ask":["codex:<model>","claude:<model>"]}}
```

Everything is optional.

- `harnesses`: the only executors allowed.
- `never`: `executor` or `executor:model-glob`, with `*` and `?`. A model glob does not match a call without `model`, because the CLI's default is unknown.
- `defaults`: `executor` or `executor:model` for `implement` and `review`; one to three of them for `ask`.

`harnesses` and `never` apply to `plan`, `review` and `ask`. A forbidden choice stops with `executor_forbidden`.

A `.regente.json` at the root of the repository can only restrict: `harnesses` is the intersection of both files and `never` is the union. Its `defaults` win over the global ones when the rules allow them. A default that the rules forbid is ignored, with a `default_ignored` warning.

Without a global file, the defaults of the repository still apply, but then the repository alone chooses which provider gets the code: `plan`, `review` and `ask` warn with `provider_from_repo`, and `doctor` suggests `init`.

## One harness

With a single harness, use different models to implement and to review. With `risk: high`, the reviewer must be another model, and accepting warns that the review is not `cross_family`.
