#!/usr/bin/env node
import readline from 'node:readline/promises';
import { MoveError, PROVIDERS, VERSION, applyMove, forgetMove, formatBytes, formatPlan, listMoves, planMove, planToJson, undoMove } from '../src/index.mjs';

const HELP = `agent-repo-move ${VERSION}
Move a repository that AI coding agents have worked in, keeping their session history.

Usage:
  agent-repo-move <from> <to> [options]     show what would change (dry run)
  agent-repo-move <from> <to> --apply       move and update every record
  agent-repo-move <path> <path> --already-moved
                                            same path twice: rename the records the path keeps
                                            under another folder name (old full-length name,
                                            or the name of a link's spelling) to the name
                                            Claude Code uses (nothing moves)
  agent-repo-move undo [<journal-id>]       revert the last (or given) move
  agent-repo-move list                      list journaled moves
  agent-repo-move forget [<journal-id>]     delete a finished move's backup (no undo afterwards)

Options:
  --apply              execute the plan (asks for confirmation unless --yes)
  --yes, -y            do not ask for confirmation
  --already-moved      the folder was already moved by hand; only fix the records
  --minimal            only rewrite structural fields (cwd, index paths, settings keys),
                       not paths mentioned inside conversations
  --deep               scan every Codex rollout instead of the indexed threads only
  --force              proceed even if a session in the project looks active
  --only <list>        limit to providers: ${PROVIDERS.join(',')}
  --home <dir>         user home to operate on (default: your home directory)
  --codex-home <dir>   Codex data folder (default: $CODEX_HOME, then <home>/.codex)
  --claude-home <dir>  Claude Code config folder (default: $CLAUDE_CONFIG_DIR, then
                       <home>/.claude; a named folder also holds .claude.json)
  --hammoc-home <dir>  Hammoc data folder (default: <home>/.hammoc)
  --json               print the plan / result as JSON
  -h, --help           show this help
  -v, --version        show the version

Updates: Claude Code (~/.claude/projects, ~/.claude.json, history), Codex
(thread index, rollouts, trusted projects), Hammoc (~/.hammoc state), agent
config inside the repo, and git worktree links. Every change is journaled
under ~/.agent-repo-move so it can be undone.`;

function parseArgs(argv) {
  const out = { _: [] };
  const value = (i, name) => {
    const v = argv[i];
    if (v === undefined || v === '' || v.startsWith('--')) throw new MoveError(`${name} needs a value.`, { code: 'MISSING_ARGS' });
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') out.apply = true;
    else if (a === '--yes' || a === '-y') out.yes = true;
    else if (a === '--already-moved') out.alreadyMoved = true;
    else if (a === '--minimal') out.minimal = true;
    else if (a === '--deep') out.deep = true;
    else if (a === '--force') out.force = true;
    else if (a === '--json') out.json = true;
    else if (a === '--home') out.home = value(++i, '--home');
    else if (a === '--codex-home') out.codexHome = value(++i, '--codex-home');
    else if (a === '--claude-home') out.claudeHome = value(++i, '--claude-home');
    else if (a === '--hammoc-home') out.hammocHome = value(++i, '--hammoc-home');
    else if (a === '--only') {
      out.only = value(++i, '--only').split(',').map((s) => s.trim()).filter(Boolean);
      if (!out.only.length) throw new MoveError('--only needs at least one provider.', { code: 'MISSING_ARGS' });
    } else if (a === '-h' || a === '--help') out.help = true;
    else if (a === '-v' || a === '--version') out.version = true;
    else if (a.startsWith('-')) throw new MoveError(`Unknown option ${a}`, { code: 'MISSING_ARGS' });
    else out._.push(a);
  }
  return out;
}

async function confirm(question) {
  if (!process.stdin.isTTY) return false;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^y(es)?$/i.test((await rl.question(question)).trim());
  } finally {
    rl.close();
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.version) return console.log(VERSION);
  if (args.help || !args._.length) return console.log(HELP);

  if (args._[0] === 'undo') {
    const r = await undoMove({ home: args.home, id: args._[1], log: (p) => !args.json && console.log(`  ${p.message}`) });
    if (args.json) console.log(JSON.stringify(r, null, 2));
    else {
      for (const n of r.notes) console.log(`note: ${n.message}`);
      console.log(r.failures.length ? `Undo finished with problems (fix them, then run undo again):\n  ${r.failures.map((f) => f.message).join('\n  ')}` : `Undone: back at ${r.to}`);
    }
    process.exitCode = r.failures.length ? 1 : 0;
    return;
  }

  if (args._[0] === 'list') {
    const moves = await listMoves({ home: args.home });
    if (args.json) return console.log(JSON.stringify(moves, null, 2));
    if (!moves.length) return console.log('No moves recorded.');
    for (const m of moves) {
      const state = m.interrupted ? 'interrupted' : m.status;
      const backup = m.backupForgotten ? 'backup deleted' : `backup ${formatBytes(m.backupBytes)}`;
      console.log(`${m.id}  ${state}${m.undoable ? ' (undoable)' : ''}  ${backup}\n  ${m.from} -> ${m.to}`);
    }
    return;
  }

  if (args._[0] === 'forget') {
    const r = await forgetMove({ home: args.home, id: args._[1] });
    if (args.json) console.log(JSON.stringify(r, null, 2));
    else console.log(`Deleted the backup of ${r.journalId} (${formatBytes(r.freedBytes)}); it can no longer be undone.`);
    return;
  }

  if (args._.length !== 2) throw new MoveError('Expected <from> and <to>. See --help.', { code: 'MISSING_ARGS' });
  const plan = await planMove({ from: args._[0], to: args._[1], home: args.home, codexHome: args.codexHome, claudeHome: args.claudeHome, hammocHome: args.hammocHome, alreadyMoved: args.alreadyMoved, minimal: args.minimal, deep: args.deep, force: args.force, only: args.only });

  if (!args.apply) {
    if (args.json) console.log(JSON.stringify(planToJson(plan), null, 2));
    else console.log(`${formatPlan(plan)}\n\nDry run — nothing was changed. Add --apply to execute.`);
    process.exitCode = plan.blocked ? 1 : 0;
    return;
  }

  if (!args.json) console.log(formatPlan(plan));
  if (!plan.ops.length) {
    if (args.json) console.log(JSON.stringify({ journalId: null, steps: 0, warnings: [], slug: plan.slug, backupBytes: 0 }, null, 2));
    return;
  }
  if (plan.blocked) throw new MoveError('Blocked — resolve the errors above first.', { code: 'PLAN_BLOCKED' });
  if (!args.yes && !(await confirm('\nProceed? [y/N] '))) {
    console.log(process.stdin.isTTY ? 'Cancelled.' : 'Not a terminal: pass --yes to apply without confirmation.');
    process.exitCode = 1;
    return;
  }
  const result = await applyMove(plan, { log: (op) => !args.json && console.log(`  ${op.kind.padEnd(13)} ${op.label}`) });
  if (args.json) console.log(JSON.stringify(result, null, 2));
  else {
    for (const w of result.warnings) console.log(`warning: ${w.message}`);
    console.log(`\nDone: ${plan.to}\nUndo with: agent-repo-move undo ${result.journalId}`);
  }
}

main().catch((e) => {
  if (e instanceof MoveError) {
    console.error(`error [${e.code}]: ${e.message}`);
    if (e.journalId) console.error(`journal: ${e.journalId}`);
  } else {
    console.error(e.stack || String(e));
  }
  process.exitCode = 1;
});
