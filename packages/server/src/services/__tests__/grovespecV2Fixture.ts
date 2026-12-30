/**
 * A GroveSpec format 2 (GroveSpec 1.0) project for the server tests, driven by
 * the bundled 1.0 runtime itself: the files the runtime writes (package files,
 * result records, step marks) are written by it, so the tests read what a real
 * project holds. The shape is the runtime's own package-flow fixture: a passed
 * tree gate over three nodes (SPEC-N under docs/specs/) — the root built, two
 * leaves planned.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'path';
import fs from 'fs/promises';
import { grovespecRuntimeDir } from '../../utils/bundledMethodology.js';

const run = promisify(execFile);

export interface V2Project {
  root: string;
  /** git in the project, as a fixed author. */
  git: (...args: string[]) => Promise<string>;
  /** `git add -A` + commit; returns the new HEAD. */
  commitAll: (subject: string) => Promise<string>;
  /** The bundled 1.0 runtime in the project; a refusal resolves with its output too. */
  gs: (...args: string[]) => Promise<{ stdout: string; code: number }>;
  write: (files: Record<string, string>) => Promise<void>;
}

const spec = (n: number, role: string, status: string) =>
  [
    '---', `id: SPEC-${n}`, `name: "node ${n}"`, `role: ${role}`, `status: ${status}`,
    'blocked_by: []', 'refs: []', 'tdd: true', '', '---', '',
    `# SPEC-${n} · node ${n}`, '', '> Fixture node.', '',
    '## Overview', 'x', '', '## Requirements', '- x', '', '## Contract', 'Takes x; gives y.', '',
    '## AC', '- x', '- y', '', '## Change Log', '- 2026-11-01 — planned.', '',
  ].join('\n');

/**
 * The project files, and — unless `git: false` — a repository with them as
 * its first commit (`plan #1: three nodes`).
 */
export async function v2Project(root: string, opts: { git?: boolean; ask?: string } = {}): Promise<V2Project> {
  const write = async (files: Record<string, string>) => {
    for (const [rel, content] of Object.entries(files)) {
      const abs = path.join(root, rel);
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, content, 'utf-8');
    }
  };
  const git = async (...args: string[]) =>
    (await run('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args])).stdout.trim();
  const commitAll = async (subject: string) => {
    await git('add', '-A');
    await git('commit', '-q', '--allow-empty', '-m', subject);
    return git('rev-parse', 'HEAD');
  };
  const bin = path.join((await grovespecRuntimeDir('2'))!, '.grovespec', 'bin', 'grovespec.mjs');
  const gs = async (...args: string[]) => {
    try {
      const { stdout } = await run(process.execPath, [bin, ...args], {
        cwd: root,
        env: { ...process.env, GROVESPEC_NOW: '2026-11-08T01:00:00Z' },
      });
      return { stdout, code: 0 };
    } catch (e) {
      const err = e as { stdout?: string; code?: number };
      return { stdout: err.stdout ?? '', code: typeof err.code === 'number' ? err.code : 1 };
    }
  };

  await write({
    '.grovespec/config.yaml': [
      'version: 2', 'language: en', 'review:', '  test: "node tests/t.js"',
      'packages:', '  opus: 40', '  sonnet: 2', 'disposition:', `  ask: ${opts.ask ?? 'auto'}`, '',
    ].join('\n'),
    'docs/tree.md': '- SPEC-1\n  - SPEC-2\n  - SPEC-3\n',
    '.grovespec/review/tree.verify.yaml':
      'target: docs/tree.md\ntarget_type: tree\nlevel: standard\nmax_rounds: 5\nround: 1\nstatus: passed\n',
    'docs/brief.md': '---\nname: pk\n---\n\n## Direction\nx\n\n## Scope\nx\n\n## Risks\nx\n',
    'docs/conventions.md': '## Glossary\n\n## Common Rules\n',
    'docs/specs/SPEC-1.md': spec(1, 'skeleton', 'built'),
    'docs/specs/SPEC-2.md': spec(2, 'feature', 'planned'),
    'docs/specs/SPEC-3.md': spec(3, 'feature', 'planned'),
    'tests/t.js': 'process.exit(0)\n',
  });
  if (opts.git !== false) {
    await git('init', '-q', '-b', 'main');
    await git('config', 'core.autocrlf', 'false');
    await commitAll('plan #1: three nodes');
  }
  return { root, git, commitAll, gs, write };
}

/** Give a package file a goal line (the plan's part of it); `after` when given. */
export async function planPackage(p: V2Project, id: string, goal: string, after?: string): Promise<void> {
  const file = path.join(p.root, 'docs', 'packages', `${id}.md`);
  let text = await fs.readFile(file, 'utf-8');
  text = text.replace(/^# <the goal.*$/m, `# ${goal}`);
  if (after !== undefined) text = text.replace(/^after: \[\]$/m, `after: [${after}]`);
  await fs.writeFile(file, text, 'utf-8');
}

/**
 * A package's result record the way the review skill leaves it after a round
 * (the runtime's own fixture shape), `last_test` bound to `testCommit`.
 */
export function resultRecord(id: string, nodes: string[], status: string, testCommit: string): string {
  return [
    `target: ${id}`, 'target_type: result', `nodes: [${nodes.join(', ')}]`, 'level: standard',
    'find_streak: 1', 'plan_streak: 1', 'max_rounds: 5', '', 'round: 1', 'no_new_streak: 1', `status: ${status}`,
    'last_test:', '  command: "node tests/t.js"', '  exit: 0', '  when: "2026-11-08T02:00:00Z"', `  commit: ${testCommit}`, '',
    'rounds:', '  - n: 1', '    outcome: pass', '    phase: find', '    found: { must_fix: 0, recorded: 0 }', '',
    'open_issues: []', '', 'adjudications: []', '',
  ].join('\n');
}
