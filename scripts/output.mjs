// CLI output contract. Every error carries `error` (stable code) and `message` (text for people), and
// `next_action`, when present, is { command, why } or a list of them. Decide on the code, never on the
// text. The codes, and what to do for each one, are in skills/regente/references/errors.md.
export const MESSAGES = {
  // Usage and contract
  unknown_command: "Unknown command. Run help to see the list.",
  invalid_arguments: "An argument is missing, invalid or incompatible with the others.",
  invalid_contract: "The task contract has an invalid field.",
  unknown_field: "The contract has an unknown or removed field.",
  invalid_config: "The Regente config is invalid.",
  invalid_executor: "Invalid executor.",
  invalid_model: "Invalid model.",
  invalid_effort: "Invalid effort.",
  executor_required: "No executor: the request does not name one and the config has no default for this activity.",
  executor_forbidden: "The config forbids this executor or model.",
  sensitive_file: "The file looks like a secret and is neither copied nor sent.",
  setup_command_refused: "The setup command contains a destructive operation.",
  hidden_test_exposed: "The executor would see the hidden test.",
  dirty_checkout: "The main checkout has local changes inside the scope, and the worktree starts from HEAD.",
  // Plan and prepare
  plan_not_found: "Unknown plan in this repository.",
  plan_changed: "The stored plan changed. Create a new plan.",
  new_plan_required: "This run has no approved plan it can continue from. Create a new plan.",
  approval_mismatch: "The approval does not match the current proposal. Generate the proposal again and ask the user for approval.",
  id_in_use: "A run or branch with this id already exists.",
  base_changed: "HEAD changed since the plan. Create the plan again.",
  follows_not_delivered: "follows takes a run that deliver applied to the main checkout. For one that was not delivered, retry it with run --run.",
  follows_outdated: "A later run already adjusted that delivery. Follow the last one.",
  follows_undone: "The delivery is no longer in the main checkout nor in a commit, so there is nothing to adjust. Create a plan without follows.",
  previous_work_pending: "This task has pending work from another executor.",
  cap_reached: "No attempts left for this task_key (max_attempts).",
  setup_failed: "The plan setup failed in the worktree.",
  prepare_changed_main: "Preparing the worktree changed the main checkout.",
  // Run
  already_running: "The run is already in progress.",
  run_not_startable: "The run cannot start in its current state.",
  write_not_allowed: "The run cannot be handed to the subagent in its current state.",
  run_not_found: "Run not found.",
  group_not_found: "Group not found.",
  group_not_started: "No candidate in the group could start.",
  group_not_running: "No candidate in the group is running.",
  job_not_found: "Job not found.",
  job_exists: "A job with this id already exists.",
  run_still_running: "The run is still in progress.",
  run_not_running: "The run is not in progress.",
  run_not_supervised: "The run has no supervisor to wait for.",
  run_changed_since_snapshot: "Another command wrote the run at the same time. Read the state again and retry.",
  repo_locked: "Another Regente operation is in progress. Try again.",
  supervisor_failed: "Could not start the supervisor.",
  wait_timeout: "The wait timed out and the run continues.",
  cancel_failed: "The supervisor did not stop.",
  cancelled: "The run was cancelled. The partial diff stays in the worktree.",
  interrupted: "The run was interrupted. The partial diff stays in the worktree.",
  timeout: "The executor timed out.",
  failed: "The executor failed.",
  permission_denied: "The executor was not allowed to edit and left no diff.",
  limited: "The executor hit its usage limit.",
  pool_limited: "The executor has a confirmed usage limit until resets_at.",
  needs_auth: "The executor needs a login.",
  unavailable: "The executor is not available.",
  executor_unavailable: "The executor CLI is not installed.",
  model_unavailable: "The model is not available.",
  model_not_in_plan: "The model is not included in the account plan.",
  sandbox_unverified: "The executor sandbox test failed: see canary. Do not use this executor until it is fixed.",
  agent_config_changed: "The worktree has agent configuration or instructions that changed since it was prepared. Show them to the user before opening it with an executor.",
  // Guard
  guard_failed: "The guard blocked: the main checkout changed inside the scope, or the worktree git was tampered with.",
  main_in_scope: "The main checkout changed inside allowed_paths.",
  worktree_git_changed: "The .git or HEAD of the worktree was changed from inside it.",
  worktree_modified: "The worktree changed during the review. Show the diff to the user and investigate before reusing it.",
  worktree_unreachable: "The worktree directory is unreachable.",
  worktree_replaced: "The worktree directory was replaced. Nothing was removed.",
  link_changed: "The executor replaced a setup.symlink link. Show it to the user.",
  ack_required: "The main checkout changed outside the scope since the prepare step. Check that each item in main_changes comes from you or the user, not from the executor.",
  // Verification
  execution_required: "The executor has not finished an attempt yet.",
  collect_pending: "The diff changed since it was last collected.",
  empty_diff: "The diff is empty.",
  outside_scope: "The diff has files outside allowed_paths.",
  hidden_test_leaked: "The diff has a copy of a hidden test: the executor read it. Show it to the user and discard the run.",
  tests_tampered: "The diff touches coordinator tests (tests.visible), which are read-only.",
  acceptance_tampered: "The diff changes or removes base files cited in the acceptance criteria that allowed_paths does not list by exact path.",
  submodule_changed: "The diff changes a submodule or adds a nested repository, which deliver does not write to the main checkout.",
  hidden_test_changed: "The hidden test kept in the state changed. Create a new plan.",
  hidden_test_conflict: "The run in --with-tests-from writes in the path of a hidden test from the plan or from another run, which is never replaced.",
  tests_run_not_verified: "The run that wrote the tests has not been verified yet.",
  no_test_files: "The given run has no test files in its diff.",
  checks_failed: "An acceptance criterion failed.",
  acceptance_timeout: "An acceptance criterion timed out.",
  verification_required: "The current diff has not been verified.",
  verification_mutated: "The acceptance criteria changed files (mutated, main_changed). Make the tests write outside the diff, in a temporary or git-ignored directory.",
  verification_unavailable: "The system sandbox did not run the acceptance criteria. Check the sandbox and the environment permissions.",
  // Review
  review_required: "The current diff needs a complete, independent review.",
  review_findings: "The review has findings. Check each one and explain the decision in --notes.",
  review_incomplete: "The review did not cover the whole diff. Check the limitations and the findings.",
  invalid_review: "The review does not follow the review schema.",
  review_invalidated: "The run changed during the review, so the review does not count.",
  full_review_required: "An incremental review does not apply. Do a complete review, without --follow-up.",
  diff_changed_before_review: "The diff changed after the review was prepared.",
  visual_cap: "This run reached its limit of visual reviews. Show the images to the user.",
  // Ask
  claude_uses_agent_tool: "Inside Claude Code, Claude runs through the Agent tool (subagent regente:review).",
  denied_actions: "agy in plan mode stops at the first denied action (a terminal command). Retry asking for file reads only.",
  empty_answer: "The executor finished without an answer. Check the logs, then retry or switch models.",
  panel_failed: "At least one panel consultation failed. Check the error of each answer.",
  // Acceptance, delivery and cleanup
  verdict_required: "The current diff has not been accepted.",
  diff_changed_since_collect: "The diff changed since it was last collected.",
  diff_changed_since_verification: "The diff changed after the verification.",
  diff_changed_since_acceptance: "The worktree changed after the acceptance. Verify and accept the current diff before delivering.",
  group_still_running: "Another candidate in the group has not finished yet.",
  group_already_delivered: "Another candidate in the group was already delivered.",
  no_eligible_candidate: "No candidate passed the acceptance criteria. Check the reasons in the ranking.",
  group_already_accepted: "Another candidate in the group is already accepted.",
  already_delivered: "The run was already delivered.",
  deliver_conflict: "The accepted patch does not apply cleanly to the main checkout.",
  deliver_acceptance_failed: "The acceptance criteria fail with the patch on the current HEAD of the main checkout. Nothing was applied.",
  deliver_setup_failed: "The plan setup.command failed in the disposable worktree, on the current HEAD of the main checkout. Nothing was applied.",
  deliver_outside_accepted: "On the current HEAD, the patch would change paths that are not in the accepted diff. Nothing was applied.",
  deliver_setup_changed_files: "The plan setup.command changed files that git tracks, so the acceptance criteria would not check what is delivered. Nothing was applied.",
  delivery_in_progress: "A delivery is writing this run to the main checkout. Try again when it finishes.",
  delivery_incomplete: "A delivery stopped halfway: some files in the main checkout have the delivered content and others do not.",
  worktree_removed: "The run worktree was already removed.",
  discard_required: "The worktree has a diff that was neither delivered nor refused. Nothing was removed.",
  branch_unmerged: "The branch has commits that are not in HEAD. Nothing was removed.",
  // Environment
  not_a_repository: "The path is not a git repository.",
  git_failed: "A git command failed.",
  command_failed: "The command failed.",
  internal_error: "Unexpected Regente error.",
};

export class RegenteError extends Error {
  constructor(code, message, { exit = 2, ...body } = {}) {
    super(message || MESSAGES[code]);
    this.code = code;
    this.exit = exit;
    this.body = body;
  }
}

export function fail(code, message, body) {
  throw new RegenteError(code, message, body);
}

export function errorResult(error) {
  if (error instanceof RegenteError) return { code: error.exit, body: { error: error.code, message: error.message, ...error.body } };
  return { code: 2, body: { error: "internal_error", message: error?.message || String(error || "") || MESSAGES.internal_error } };
}

// Completes a failed result: the code (the run's, if the command gave no other) and its text.
export function complete({ code, body }) {
  if (!code) return { code, body };
  const ended = body.run?.termination;
  const error = body.error || (Object.hasOwn(MESSAGES, ended ?? "") ? ended : "command_failed");
  return { code, body: { ...body, error, message: body.message || MESSAGES[error] } };
}

export const quote = (value) => (/^[A-Za-z0-9_./:=@,+-]+$/.test(value) ? value : `'${String(value).replaceAll("'", "'\\''")}'`);

// The repository given in --repo: it goes into the suggested commands, so they work from any directory.
let target = null;
export function commandsFor(repo) {
  target = repo;
}

export function next(command, why) {
  const [verb, ...rest] = command.split(" ");
  return { command: ["regente", verb, ...(target ? ["--repo", quote(target)] : []), ...rest].join(" "), why };
}

// Next steps of a run, used by more than one command.
export const step = {
  plan: (why = "Send the contract on stdin and ask the user to approve the new plan.") => next("plan --task -", why),
  status: (id, why = "Shows where the run stands.") => next(`status --run ${id}`, why),
  wait: (id, why = "Waits for the run to finish and returns its result.") => next(`wait --run ${id}`, why),
  waitGroup: (group, why = "Waits for all candidates and returns the ranking.") => next(`wait --group ${group}`, why),
  verify: (id, why = "Collects and checks the current diff.") => next(`verify --run ${id}`, why),
  retry: (id, why = "Retries in the same worktree, with what failed as feedback for the executor.") => next(`run --run ${id}`, why),
  review: (id, why = "The current diff needs a complete review.") => next(`review --run ${id}`, why),
  accept: (id, why = "Read the whole diff and accept it if it meets the request.") => next(`finish --run ${id} --accepted yes`, why),
  refuse: (id, why = "If it does not, refuse it: the note goes to the executor in the next attempt.") => next(`finish --run ${id} --accepted no --notes '<reason>'`, why),
  decide: (id) => [step.accept(id), step.refuse(id)],
  deliver: (id, why = "Run it now: the approval of the plan covers it, unless the user asked to see the result first. Checks the patch on the current HEAD and applies it to the main checkout, without a commit. Then summarize the delivery in the chat.") => next(`deliver --run ${id} --yes`, why),
  deliverAfterPatch: (id) => next(`deliver --run ${id} --yes --setup-after-patch`, "If the criteria need setup.command to see the patch (new dependencies, for example): runs it after the patch, so it executes the executor's code outside the sandbox. Show the user the files in the diff that control the installation (manifests, lockfiles, scripts) and run this only with their approval."),
  cleanup: (id, why = "Removes the run worktree and branch.") => next(`cleanup --run ${id} --yes --delete-branch`, why),
  discard: (id, why = "Discards the worktree with its diff. Show the diff to the user and run this only with their approval.") => next(`cleanup --run ${id} --yes --discard`, why),
};
