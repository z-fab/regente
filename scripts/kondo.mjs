import fs from "node:fs";
import path from "node:path";

// Read-only hints. Never run commands from the checkout, move cards or change the run result
// when Kondo is not installed or the record is unreadable.
export async function suggestKondo(task, result, runsFor, finishing = false, delivered = false) {
  if (!task || task.role === "explore") return;
  try {
    const repo = task.repo;
    for (const card of new Set([task.task_key, task.id])) {
      if (!card || !/^[a-z0-9][a-z0-9-]*$/.test(card)) continue;
      const file = path.join(repo, ".kondo", "cards", card, card + ".md");
      if (!fs.existsSync(file) || fs.realpathSync(file) !== path.join(fs.realpathSync(repo), ".kondo", "cards", card, card + ".md") || !fs.statSync(file).isFile()) continue;
      const header = fs.readFileSync(file, "utf8").split(/^---\s*$/m)[1] || "";
      const status = /^status:[ \t]*"?(ready|building)"?[ \t]*$/m.exec(header)?.[1];
      if (!status || (!finishing && status !== "ready")) return;
      const hint = result.body.kondo = { card, status, suggested_command: "kondo brief " + card,
        message: "Check the whole card, its tasks and evidence before moving on." };
      if (/^hold:[ \t]*\S/m.test(header)) {
        hint.message = "Card on hold. Check the user's decision before resuming.";
        return;
      }
      if (status === "ready") {
        hint.message = "Card in Ready. After approval, record the start with the user's literal words.";
        hint.suggested_command = 'kondo move ' + card + ' building --user-said "<literal approval>"';
        return;
      }
      // A review covers only this run. Do not mistake a worktree without a commit for a delivery that is
      // already in the main checkout.
      if (runsFor(repo).some(r => r.id !== task.id && !task.follows?.chain.includes(r.id) && r.role !== "explore" &&
          r.status !== "cleaned" && !(task.group && r.group === task.group) && (r.task_key === card || r.id === card))) {
        hint.message = "The card has other runs. Check the combined delivery and its evidence.";
        return;
      }
      if (delivered) {
        hint.message = "The delivery is in the main checkout. If the card has no task left, write its evidence and move it to review now, without asking. Final approval stays with the user.";
        hint.suggested_command = "kondo move " + card + ' review --ref checkout --note "<what was delivered>"';
        return;
      }
      hint.message = "Run the delivery, then record it on the card in the same turn with what was verified. Final approval stays with the user.";
      return;
    }
  } catch {
    // The integration is optional, even across different plugin versions.
  }
}
