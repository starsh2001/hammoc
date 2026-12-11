// Linked worktrees store absolute paths in both directions (the main repo's
// .git/worktrees/<name>/gitdir and the worktree's .git file). `git worktree
// repair` rewrites them; worktrees that live inside the moved folder (Claude
// Code puts them under .claude/worktrees) move along and must be named by
// their new location.
import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { exists } from '../fsx.mjs';
import { CODES, note } from '../errors.mjs';
import { eqPath, isInside } from '../paths.mjs';

function git(args, cwd) {
  return spawnSync('git', args, { cwd, encoding: 'utf8' });
}

function listWorktrees(cwd) {
  const r = git(['worktree', 'list', '--porcelain'], cwd);
  if (r.status !== 0) return null;
  return r.stdout.split(/\r?\n/).filter((l) => l.startsWith('worktree ')).map((l) => l.slice('worktree '.length));
}

export async function planGit(ctx) {
  const ops = [];
  const notes = [];
  const src = ctx.opts.alreadyMoved ? ctx.to : ctx.from;
  const dotGit = path.join(src, '.git');
  if (!(await exists(dotGit))) return { ops, notes, summary: 'not a git repository' };

  if (git(['--version'], src).status !== 0) {
    notes.push(note(CODES.GIT_UNAVAILABLE, 'warn', 'git', 'git was not found on PATH; linked worktrees (if any) must be repaired by hand with `git worktree repair`.'));
    return { ops, notes, summary: 'git unavailable' };
  }

  // With --already-moved the folder stays where it is on undo, so the links
  // must keep pointing there: compensation re-runs the same repair.
  const at = (fwdCwd, fwdArgs, backCwd, backArgs) => ({
    cwd: fwdCwd,
    args: fwdArgs,
    rerunOnUndo: ctx.opts.alreadyMoved ? { cmd: 'git', args: fwdArgs, cwd: fwdCwd } : { cmd: 'git', args: backArgs, cwd: backCwd },
  });

  const st = await fsp.stat(dotGit);
  if (st.isDirectory()) {
    const all = listWorktrees(src);
    if (!all) return { ops, notes, summary: 'git worktree list failed' };
    const linked = all.slice(1);
    if (!linked.length) return { ops, notes, summary: 'no linked worktrees' };
    const nested = linked.filter((p) => isInside(p, ctx.from, ctx.ci) || (ctx.opts.alreadyMoved && isInside(p, ctx.to, ctx.ci)));
    const nestedNew = nested.map((p) => (ctx.pathRw.mapValue(p) ?? p).replace(/\//g, path.sep));
    const nestedOld = nested.map((p) => p.replace(/\//g, path.sep));
    if (nested.length) {
      ops.push({ phase: 'post', provider: 'git', kind: 'exec', cmd: 'git', ...at(ctx.to, ['worktree', 'repair', ...nestedNew], ctx.from, ['worktree', 'repair', ...nestedOld]), label: `git worktree repair (${nested.length} worktree(s) inside the repository)` });
    }
    if (linked.length > nested.length) {
      ops.push({ phase: 'post', provider: 'git', kind: 'exec', cmd: 'git', ...at(ctx.to, ['worktree', 'repair'], ctx.from, ['worktree', 'repair']), label: `git worktree repair (${linked.length - nested.length} worktree(s) elsewhere)` });
    }
    return { ops, notes, summary: `${linked.length} linked worktree(s)` };
  }

  // The repository itself is a linked worktree: repair it from the main worktree.
  const common = git(['rev-parse', '--git-common-dir'], src);
  if (common.status !== 0) {
    notes.push(note(CODES.GIT_MAIN_REPO_NOT_FOUND, 'warn', 'git', 'This looks like a linked worktree, but its main repository could not be located; run `git worktree repair <new path>` there by hand.'));
    return { ops, notes, summary: 'linked worktree (main repo not found)' };
  }
  const commonDir = path.resolve(src, common.stdout.trim());
  if (/[\\/]modules([\\/]|$)/.test(commonDir)) {
    notes.push(note(CODES.GIT_SUBMODULE, 'warn', 'git', 'This folder is a git submodule; its link to the parent repository is relative and is not repaired by this tool.'));
    return { ops, notes, summary: 'submodule' };
  }
  const mainDir = path.dirname(commonDir);
  if (eqPath(mainDir, src, ctx.ci)) return { ops, notes, summary: 'no linked worktrees' };
  ops.push({ phase: 'post', provider: 'git', kind: 'exec', cmd: 'git', ...at(mainDir, ['worktree', 'repair', ctx.to], mainDir, ['worktree', 'repair', ctx.from]), label: `git worktree repair (from main repository ${mainDir})` });
  return { ops, notes, summary: 'linked worktree' };
}
