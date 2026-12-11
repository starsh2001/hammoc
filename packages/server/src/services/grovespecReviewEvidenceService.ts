import { execFile } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type {
  GrovespecEvidenceFile,
  GrovespecEvidenceReason,
  GrovespecReviewCycle,
  GrovespecReviewEvidence,
} from '@hammoc/shared';
import { grovespecStatusService } from './grovespecStatusService.js';
import { newestBundledVersionDir } from '../utils/bundledMethodology.js';

/** Per-call ceiling for the asynchronous history reads. */
const GIT_TIMEOUT_MS = 15_000;

const NODE_ID_RE = /^TASK-[0-9]+$/;

type Tri = 'yes' | 'no' | 'broken';

interface GitRuntime {
  repoState: (root: string) => 'repo' | 'none' | 'broken';
  shallowState: (root: string) => 'full' | 'shallow' | 'broken';
  canonicalOidState: (root: string, rc: string) => Tri;
  ancestorState: (root: string, commit: string) => Tri;
  showPrefix: (root: string) => string | null;
  porcelainPaths: (line: string) => string[];
}

class GitReadError extends Error {}

/**
 * Asynchronous git with the runtime `git()` invariants (git.mjs): the same
 * binary override, LC_ALL=C, pathspec env scrubbed, no replace refs, quotepath
 * off — so history reads here see exactly the graph the runtime's verdicts saw.
 * The runtime's own helpers are synchronous (execFileSync) and block the event
 * loop, so only the short verdict calls go through them; everything whose cost
 * grows with the repository runs here.
 */
function gitAsync(root: string, args: string[]): Promise<string> {
  const env: NodeJS.ProcessEnv = { ...process.env, LC_ALL: 'C' };
  for (const v of ['GIT_LITERAL_PATHSPECS', 'GIT_GLOB_PATHSPECS', 'GIT_NOGLOB_PATHSPECS', 'GIT_ICASE_PATHSPECS']) delete env[v];
  return new Promise((resolve, reject) => {
    execFile(
      process.env.GROVESPEC_GIT ?? 'git',
      ['--no-replace-objects', '-c', 'core.quotepath=false', '-C', root, ...args],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: GIT_TIMEOUT_MS, windowsHide: true, env },
      (err, stdout) => (err ? reject(new GitReadError(err.message)) : resolve(stdout)),
    );
  });
}

/**
 * Review evidence for one node's code-review cycle (Story BS-43).
 *
 * Read-only and on-demand: called only when the user opens the evidence, never
 * from the 5 s status poll. Every expected failure becomes ONE `reason` in a
 * complete answer — the target checks run in the runtime's own order and stop
 * at the first refusal, while the test record and HEAD (read on its own) are
 * reported regardless; the record's same/different only speaks where both
 * commits are canonical ids. Nothing here says a review is valid or void: the
 * answer is the recorded facts and their relation to the current tree.
 */
class GrovespecReviewEvidenceService {
  async getEvidence(projectRoot: string, nodeId: string): Promise<GrovespecReviewEvidence> {
    const base: GrovespecReviewEvidence = { nodeId, reason: null, previousCycleSeal: false, head: null, test: null };
    if (!NODE_ID_RE.test(nodeId)) return { ...base, reason: 'invalid-node' };

    const record = await grovespecStatusService.readCodeReviewRecord(projectRoot, nodeId);
    if (record.gated) return { ...base, reason: 'not-grovespec' };
    const cycle = record.cycle;
    if (cycle === null) return { ...base, reason: 'no-record' };

    const root = projectRoot.replace(/\\/g, '/').replace(/\/+$/, '');
    const rc = cycle.reviewedCommit;
    const previousCycleSeal = rc !== undefined && (cycle.status === 'in-progress' || cycle.status === 'escalated');
    const head = await gitAsync(root, ['rev-parse', '--verify', '--quiet', 'HEAD'])
      .then((out) => out.trim() || null)
      .catch(() => null);

    // Loaded even without a target: the test record's run commit is judged by
    // the same canonical-id rule as the target.
    const rt = await this.loadRuntime();
    const refusal: GrovespecEvidenceReason | null =
      rc === undefined ? 'no-reviewed-commit' : rt === null ? 'runtime-unavailable' : this.targetRefusal(rt, root, rc);

    const answer: GrovespecReviewEvidence = {
      ...base,
      ...(cycle.status !== undefined && { cycleStatus: cycle.status }),
      ...(rc !== undefined && { reviewedCommit: rc }),
      previousCycleSeal,
      head,
      test: this.testRecord(cycle, rc, refusal === null, previousCycleSeal, head, rt, root),
    };
    if (rc === undefined || rt === null || refusal !== null) return { ...answer, reason: refusal };

    try {
      const prefix = rt.showPrefix(root);
      if (prefix === null) return { ...answer, reason: 'git-unavailable' };
      const reviewPrefix = `${prefix}${record.reviewDir.replace(/\/+$/, '')}/`;
      const taskRepoPath = `${prefix}${record.tasksDir.replace(/\/+$/, '')}/${nodeId}.md`;
      // GroveSpec 0.28.0 moved the node's Change Log into a file of its own beside the Task.
      const changelogRepoPath = `${prefix}${record.tasksDir.replace(/\/+$/, '')}/changelog/${nodeId}.md`;
      const toFile = (repoPath: string): GrovespecEvidenceFile => ({
        repoPath,
        path: repoPath.startsWith(prefix) ? repoPath.slice(prefix.length) : null,
      });

      const [shown, history, since, diffNames, porcelain] = await Promise.all([
        gitAsync(root, ['show', '-s', '--format=%s%x00%aI', rc]),
        // --grep narrows the walk to candidate subjects; the exact `TASK-N: `
        // prefix (cmd-diff's rule) is still applied below.
        gitAsync(root, ['log', rc, `--grep=^${nodeId}: `, '--format=%x01%H%x09%s', '--name-only', '-z', '--diff-merges=first-parent']),
        gitAsync(root, ['rev-list', '--count', `${rc}..HEAD`]),
        // --no-renames exposes both sides of a move (runtime sealBreach).
        gitAsync(root, ['diff', '--name-only', '--no-renames', '-z', rc, 'HEAD']),
        gitAsync(root, ['status', '--porcelain', '--untracked-files=all']),
      ]);

      const [subject, authoredAt] = shown.replace(/\n+$/, '').split('\0');
      const commits: Array<{ commit: string; subject: string }> = [];
      const scopePaths = new Set<string>();
      for (const chunk of history.split('\x01').filter(Boolean)) {
        const headerEnd = chunk.indexOf('\0');
        const header = headerEnd === -1 ? chunk : chunk.slice(0, headerEnd);
        const tab = header.indexOf('\t');
        const commit = header.slice(0, tab);
        const commitSubject = header.slice(tab + 1).replace(/\n+$/, '');
        if (!commitSubject.startsWith(`${nodeId}: `)) continue;
        commits.push({ commit, subject: commitSubject });
        if (headerEnd === -1) continue;
        for (const f of chunk.slice(headerEnd + 1).replace(/^\n/, '').split('\0')) {
          // Gate records are never the cycle's subject (cmd-diff).
          if (f !== '' && !f.startsWith(reviewPrefix)) scopePaths.add(f);
        }
      }

      const dirtyPaths = porcelain
        .split('\n')
        .filter(Boolean)
        .map((line) => rt.porcelainPaths(line))
        .filter((paths) => !paths.every((p) => p.startsWith(reviewPrefix)));
      const moved = new Set([...diffNames.split('\0').filter(Boolean), ...dirtyPaths.flat()]);
      // The node's own task file and Change Log file are gate state the review/approve
      // steps rewrite after every pin (runtime resultSubjectPath excludes both the same
      // way), so they would read as "changed" on every finished node.
      const changed = [...scopePaths].filter((p) => p !== taskRepoPath && p !== changelogRepoPath && moved.has(p)).sort();

      return {
        ...answer,
        target: { commit: rc, subject: subject ?? '', authoredAt: authoredAt ?? '' },
        scope: { commits, files: [...scopePaths].sort().map(toFile) },
        current: { commitsSince: Number(since.trim()) || 0, dirty: dirtyPaths.length > 0, changedFiles: changed.map(toFile) },
      };
    } catch {
      return { ...answer, reason: 'git-unavailable' };
    }
  }

  /** The bundled runtime the status service runs, found per call the same way; null when it cannot load. */
  private async loadRuntime(): Promise<GitRuntime | null> {
    try {
      const bundled = await newestBundledVersionDir('grovespec');
      if (bundled === null) return null;
      return (await import(/* @vite-ignore */ pathToFileURL(path.join(bundled, '.grovespec', 'bin', 'lib', 'git.mjs')).href)) as GitRuntime;
    } catch {
      return null;
    }
  }

  /** The runtime's verdict order (cmd-diff): repository → shallow → canonical id → ancestry. */
  private targetRefusal(rt: GitRuntime, root: string, rc: string): GrovespecEvidenceReason | null {
    try {
      const repo = rt.repoState(root);
      if (repo === 'none') return 'not-repo';
      if (repo === 'broken') return 'git-unavailable';
      const shallow = rt.shallowState(root);
      if (shallow === 'shallow') return 'shallow';
      if (shallow === 'broken') return 'git-unavailable';
      // The repository answered above, so an unresolvable id is the commit's
      // problem, not git's.
      const oid = rt.canonicalOidState(root, rc);
      if (oid === 'no') return 'not-canonical';
      if (oid === 'broken') return 'not-found';
      const anc = rt.ancestorState(root, rc);
      if (anc === 'no') return 'not-ancestor';
      if (anc === 'broken') return 'git-unavailable';
      return null;
    } catch {
      return 'git-unavailable';
    }
  }

  /**
   * The recorded run, compared by plain id equality — never read from the log
   * text. Equality only means "same commit" between canonical full ids, so a
   * side that is not one yields no same/different: an unresolved target
   * (BS-43 AC 6·11), or a run commit the runtime itself would not count as
   * evidence (approve: equal to HEAD, else canonicalOidState must say 'yes').
   */
  private testRecord(
    cycle: GrovespecReviewCycle,
    rc: string | undefined,
    targetResolved: boolean,
    previousCycleSeal: boolean,
    head: string | null,
    rt: GitRuntime | null,
    root: string,
  ): NonNullable<GrovespecReviewEvidence['test']> {
    const lastTest = cycle.lastTest;
    const runCommit = lastTest?.commit;
    // Asked (once) only when neither canonical side already matched it.
    let canonical: boolean | undefined;
    const runCanonical = (commit: string): boolean => {
      if (canonical === undefined) {
        try {
          canonical = rt !== null && rt.canonicalOidState(root, commit) === 'yes';
        } catch {
          canonical = false;
        }
      }
      return canonical;
    };
    const versusTarget =
      lastTest === undefined ? null
        : runCommit === undefined ? 'no-run-commit'
          : previousCycleSeal ? 'unsealed'
            : rc === undefined ? 'no-target'
              : !targetResolved ? 'target-unresolved'
                : runCommit === rc ? 'same'
                  : runCommit === head || runCanonical(runCommit) ? 'different' : 'run-unresolved';
    const versusHead =
      runCommit === undefined || head === null ? null
        : runCommit === head ? 'same'
          : (targetResolved && runCommit === rc) || runCanonical(runCommit) ? 'different' : 'run-unresolved';
    return {
      ...(lastTest !== undefined && { lastTest }),
      ...(cycle.testLogPath !== undefined && { logPath: cycle.testLogPath }),
      versusTarget,
      versusHead,
    };
  }
}

export const grovespecReviewEvidenceService = new GrovespecReviewEvidenceService();
