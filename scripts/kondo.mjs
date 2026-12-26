import fs from "node:fs";
import path from "node:path";
import { differing, treeContent } from "./delivery.mjs";
import { runGit } from "./git.mjs";

const quoted = (text) => /^[\w./@%+,:-]+$/.test(text) ? text : `'${text.replaceAll("'", "'\\''")}'`;
const fileOption = (file) => `--file ${quoted(file.startsWith("-") ? `./${file}` : file)} `;

// What the runs of the card put in the main checkout and has no commit yet. Kondo needs the list when
// another card is under way, so that work in other files does not undo the delivery.
// `hidden` has the files that git ignores there, which Kondo cannot follow. `touched` has those that are no
// longer as delivered: the user may have adjusted them, or it may be other work.
function deliveredFiles(repo, card, task, runsFor) {
  const chain = task.follows?.chain || [];
  const runs = runsFor(repo).filter((r) => r.id !== task.id && r.delivered?.after && (chain.includes(r.id) || [r.task_key, r.id].includes(card)))
    .sort((x, y) => String(x.delivered.at).localeCompare(String(y.delivered.at)));
  const content = Object.assign(Object.create(null), ...[...runs, task].map((r) => r.delivered?.after || {}));
  const names = (args) => runGit(repo, args).split("\0");
  const changed = new Set([...names(["diff", "--name-only", "-z", "--no-renames", "HEAD"]), ...names(["ls-files", "--others", "--exclude-standard", "-z"])]);
  const head = treeContent(repo, "HEAD");
  // With the delivered content already in HEAD, what is changed in the file now is later work.
  const open = Object.keys(content).filter((file) => !file.startsWith(".kondo/") && (head.get(file) ?? null) !== content[file]).sort();
  return { files: open.filter((file) => changed.has(file)), hidden: open.filter((file) => !changed.has(file) && !head.has(file) && fs.lstatSync(path.join(repo, file), { throwIfNoEntry: false })),
    touched: differing(repo, Object.fromEntries(open.map((file) => [file, content[file]]))) };
}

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
          r.status !== "cleaned" && !(delivered && r.status === "delivered" && r.delivered?.after) && !(task.group && r.group === task.group) && (r.task_key === card || r.id === card))) {
        hint.message = "The card has other runs. Check the combined delivery and its evidence.";
        return;
      }
      if (delivered) {
        hint.message = "The delivery is in the main checkout. If the card has no task left, write its evidence and move it to review now, without asking. Add one --file for each file of the card changed outside Regente. Kondo before 3.4.0 has no --file: leave it out. Final approval stays with the user.";
        const { files, hidden, touched } = deliveredFiles(repo, card, task, runsFor);
        if (hidden.length) hint.message += ` Git ignores ${hidden.join(", ")} here, so the delivery on the card does not cover it: tell the user.`;
        if (touched.length) hint.message += ` Changed since it was delivered: ${touched.join(", ")}. Before you move the card, check that the change is of this card, and tell the user if it is not.`;
        if (!files.length) {
          if (!hidden.length) hint.message += " Nothing of it is uncommitted, so there is no checkout to deliver: if a commit holds it, use --ref commit:<sha>.";
          return;
        }
        hint.suggested_command = "kondo move " + card + " review --ref checkout " + files.map(fileOption).join("") + '--note "<what was delivered>"';
        return;
      }
      hint.message = "Run the delivery, then record it on the card in the same turn with what was verified. Final approval stays with the user.";
      return;
    }
  } catch {
    // The integration is optional, even across different plugin versions.
  }
}
