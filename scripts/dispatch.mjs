#!/usr/bin/env node
import fs from "node:fs";
import { observe } from "./activity.mjs";
import { askOrPanel } from "./ask.mjs";
import { cleanup } from "./cleanup.mjs";
import { deliver } from "./deliver.mjs";
import { doctor, init } from "./doctor.mjs";
import { finish } from "./finish.mjs";
import { repoTop } from "./git.mjs";
import { cancel } from "./group.mjs";
import { settle, summarize } from "./jobs.mjs";
import { suggestKondo } from "./kondo.mjs";
import { commandsFor, complete, errorResult, fail } from "./output.mjs";
import { amend, plan } from "./plan.mjs";
import { stopActive } from "./process.mjs";
import { review } from "./review.mjs";
import { launch, supervise } from "./run.mjs";
import { dispatcherStamp, readRun, runsFor, stateRoot, validId } from "./state.mjs";
import { status, waitRun } from "./status.mjs";
import { verify } from "./verify.mjs";

function emit(code, payload) {
  const { error, message, ...body } = complete({ code, body: payload }).body;
  process.stdout.write(`${JSON.stringify({ ok: code === 0, error, message, ...body }, null, 2)}\n`);
  process.exit(code);
}

function parseArgs(argv) {
  const [cmd, ...rest] = argv;
  const opts = {};
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (!token.startsWith("--")) {
      fail("invalid_arguments", `Argumento inesperado: ${token}`);
    }
    const key = token.slice(2);
    const next = rest[i + 1];
    if (next === undefined || next.startsWith("--")) {
      opts[key] = true;
      continue;
    }
    if (opts[key] === undefined) {
      opts[key] = next;
    } else if (Array.isArray(opts[key])) {
      opts[key].push(next);
    } else {
      opts[key] = [opts[key], next];
    }
    i += 1;
  }
  return { cmd, opts };
}

const HELP = {
  doctor: "doctor [--repo <repo>] [--canary [executor]]  Por executor: instalado, versão, login, teste da sandbox, limite confirmado e modelos disponíveis com a família.",
  init: "init [--repo <repo>] [--show | --harnesses a,b --never x,y:glob --implement e:m --review e:m --ask e:m,e:m [--repo-local]]  Sem flags devolve o que o doctor achou e as perguntas para o usuário; com flags grava a config.",
  plan: 'plan --repo <repo> --task -  JSON via stdin. Exemplo {"id":"fix","brief":"Corrija o formulário","allowed_paths":["src/"],"acceptance":[["npm","test"]],"executor":"codex"}. executor é obrigatório sem padrão implement na config. Opcionais model e effort (sem eles vale o padrão da CLI), risk normal|high, task_key (liga execuções da mesma tarefa; o id é a execução), max_attempts (padrão 4 por task_key), timeout_sec, context_files, setup, allow_dirty_base (só para mudança local dentro de allowed_paths), tests ({"visible":["tests/a.test.js"],"hidden":[{"source":"/fora/b.test.js","target":"tests/b.test.js"}]}: testes do coordenador; visible é só leitura e hidden o executor nunca vê) e candidates (["codex:<m>","cursor:<m>"], 2 ou 3, no lugar de executor e model: best-of-n, com uma execução por candidato). Guarda: mudança no checkout principal dentro de allowed_paths, ou no .git/HEAD da worktree, bloqueia verify, review, o aceite e o deliver; qualquer outra mudança no principal sai em main_changes e o aceite pede --ack <ack_hash>.',
  run: "run --repo <repo> (--approved <plan_id> | --run <id>) [--wait]  Só após o ok no chat. Devolve o id na hora; um supervisor destacado prepara a worktree, executa e verifica, com o prazo timeout_sec do contrato. --run repete a execução aprovada na mesma worktree, com o feedback da tentativa anterior (critérios que falharam e achados abertos) e a sessão retomada quando a CLI permite. --wait espera o fim (run + wait). Um plano com candidates sobe uma execução por candidato e devolve o group.",
  wait: "wait --repo <repo> (--run <id> | --group <id>) [--timeout-sec N]  Espera a execução terminar e devolve o resultado dela, com o mesmo código de saída. Se o prazo do wait acabar antes, sai com código 9 (wait_timeout) e a execução continua. Com --group, espera todos os candidatos e devolve o ranking; sai com no_eligible_candidate se nenhum passou.",
  cancel: "cancel --repo <repo> (--run <id> | --group <id>)  Encerra o executor e o supervisor, marca a execução como cancelled e preserva o diff. Com --group, encerra todos os candidatos do best-of-n que ainda rodam.",
  status: "status --job <id> | --repo <repo> [--run <id> [--diff] | --group <id>]  Com --run, traz a atividade (fase, última linha, tempos) e o next_action. Supervisor morto vira interrupted. Com --group, traz os candidatos do best-of-n e, com todos terminados, o ranking.",
  verify: "verify --repo <repo> --run <id> [--with-tests-from <run>]  Coleta e verifica o diff atual. Com testes do coordenador, os critérios rodam numa cópia descartável. --with-tests-from junta, como testes ocultos, os arquivos que outra execução verificada escreveu.",
  amend: "amend --run <id> --allow-path <path>... [--approved <hash>]",
  review: "review --repo <repo> --run <id> [--executor <e> [--model <m>]] [--effort e] [--follow-up] [--record <parecer.json> [--model <m>] [--diff-hash <h>]] [--focus \"...\"] [--attach a.png,b.png] [--only-attachments] [--timeout-sec 1800] [--job <id>] [--retry-on-timeout]  Sem --executor usa o padrão review da config. Vale o mesmo executor do autor com outro modelo; a independência (cross_family, same_family_other_model, same_model_clean_context) fica registrada. Dentro do Claude Code, o Claude volta como handoff.prompt_file; --record registra o JSON do subagente.",
  ask: "ask [--repo <repo>] [--base <ref>] [--panel e:m,e:m[,e:m] | --executor <e> [--model <m>]] [--effort e] --question <arquivo|-> [--out <arquivo; pasta no painel>] [--check] [--timeout-sec 1800] [--job <id>] [--retry-on-timeout] [--attach ...] [--only-attachments]  Sem --executor nem --panel usa o padrão ask da config. --check valida sem rodar. Dentro do Claude Code, Claude volta como handoff.prompt_file. Mudança no checkout principal durante a consulta sai em main_changes.",
  finish: "finish --run <id> [--accepted yes|no] [--notes <texto>] [--ack <ack_hash>] [--cleanup]  Registra o aceite ou a recusa; a nota da recusa vai ao executor no próximo run --run. Aceitar um candidato de best-of-n recusa os demais. O aceite pede --ack quando o checkout principal mudou fora do escopo (main_changes). Depois do deliver, --cleanup remove a worktree e a branch no mesmo passo.",
  deliver: "deliver --repo <repo> --run <id> [--yes]  Só para execução aceita. Confere o patch aceito sobre o HEAD atual numa worktree descartável (aplica limpo, roda o setup.command do plano e passa nos critérios) e o aplica no checkout principal, sem commit nem stage; o commit é do coordenador. Sem --yes só mostra os arquivos; com --yes é integração e pede o ok do usuário.",
  cleanup: "cleanup --repo <repo> (--list | --merged --yes | --run <id> --yes [--discard] [--delete-branch])  Execução entregue, recusada ou sem diff sai sem --discard; aceita e não entregue, ou com diff, exige --discard.",
};

async function main() {
  process.once("SIGTERM", () => stopActive("SIGTERM"));
  process.once("SIGINT", () => stopActive("SIGINT"));
  try {
    const argv = process.argv.slice(2);
    if (!argv[0] || argv[0] === "help" || argv[0] === "--help" || argv.includes("--help") || argv.includes("-h")) {
      const cmd = argv[0] && !argv[0].startsWith("-") && argv[0] !== "help" ? argv[0] : argv[1];
      emit(0, HELP[cmd] ? { usage: HELP[cmd] } : { commands: HELP });
    }
    const { cmd, opts } = parseArgs(argv);
    if (typeof opts.repo === "string" && fs.existsSync(opts.repo)) commandsFor(fs.realpathSync(opts.repo));
    if (cmd === "supervise") {
      await supervise(opts);
      process.exit(0);
    }
    if (HELP[cmd] && validId(opts.run)) settle(opts.repo || process.cwd(), opts.run);
    let result;
    if (cmd === "doctor") result = doctor(opts);
    else if (cmd === "init") result = init(opts);
    else if (cmd === "amend") result = amend(opts);
    else if (cmd === "finish") {
      result = finish(opts);
      if (opts.accepted === "yes" && result.code === 0) {
        await suggestKondo(readRun(repoTop(opts.repo || process.cwd()), opts.run), result, runsFor, true);
      }
    }
    else if (cmd === "plan") {
      result = plan(opts);
      await suggestKondo(result.body.plan, result, runsFor);
    }
    else if (cmd === "run") result = await launch(opts);
    else if (cmd === "wait") result = await waitRun(opts);
    else if (cmd === "cancel") result = cancel(opts);
    else if (cmd === "verify") result = verify(opts);
    else if (cmd === "review") result = await observe(stateRoot(), cmd, opts, dispatcherStamp, review);
    // --check só valida: não abre job (o id de --job fica livre para a consulta de verdade).
    else if (cmd === "ask") result = opts.check === true ? await askOrPanel(opts) : await observe(stateRoot(), cmd, opts, dispatcherStamp, askOrPanel);
    else if (cmd === "deliver") result = deliver(opts);
    else if (cmd === "cleanup") result = cleanup(opts);
    else if (cmd === "status") result = status(opts);
    else {
      fail("unknown_command", `Comando desconhecido: ${cmd}. Rode help para ver a lista.`, { command: cmd });
    }
    if (["run", "wait", "cancel", "verify"].includes(cmd)) result = summarize(result);
    emit(result.code, result.body);
  } catch (error) {
    const { code, body } = errorResult(error);
    emit(code, body);
  }
}

main();
