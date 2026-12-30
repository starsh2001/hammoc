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
import { grovespecRuntimeDir } from '../utils/bundledMethodology.js';

/** Per-call ceiling for the asynchronous history reads. */
const GIT_TIMEOUT_MS = 15_000;

const NODE_ID_RE = /^TASK-[0-9]+$/;
/** Format 2 reviews a work package, never a node (node records are history there). */
const PACKAGE_ID_RE = /^WP-[0-9]+$/;
/**
 * A node's commit, format 2 (core.mjs NODE_COMMIT): `SPEC-N: ` — or `TASK-N: `, written before
 * `grovespec migrate specs` renamed the node; the number stays, so both name the same node.
 */
const NODE_COMMIT_RE = /^(?:SPEC|TASK)-([0-9]+): /;
/**
 * A node's own file in a path git prints (core.mjs ownNodeFile): its `SPEC-N.md` (spec or
 * Change Log), or the `TASK-N.md` it was before `grovespec migrate specs` moved it.
 */
const ownNodeFile = (id: string, f: string): boolean => {
  const n = id.slice(id.indexOf('-') + 1);
  return [`SPEC-${n}.md`, `TASK-${n}.md`].some((name) => f === name || f.endsWith(`/${name}`));
};

type Tri = 'yes' | 'no' | 'broken';

interface GitRuntime {
  repoState: (root: string) => 'repo' | 'none' | 'broken';
  shallowState: (root: string) => 'full' | 'shallow' | 'broken';
  canonicalOidState: (root: string, rc: string) => Tri;
  ancestorState: (root: string, commit: string) => Tri;
  showPrefix: (root: string) => string | null;
  porcelainPaths: (line: string) => string[];
  /** The hotfix lane (GroveSpec 0.29.0): the shas an `align <sha7>…: ` subject names, by prefix. */
  alignNames: (subject: string) => string[];
  HOTFIX_COMMIT: RegExp;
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
    // Validated before any path is built from it.
    if (!NODE_ID_RE.test(nodeId) && !PACKAGE_ID_RE.test(nodeId)) return { ...base, reason: 'invalid-node' };

    const record = await grovespecStatusService.readCodeReviewRecord(projectRoot, nodeId);
    if (record.gated) return { ...base, reason: 'not-grovespec' };
    // Each format reviews its own kind of target.
    if (!(record.format === '2' ? PACKAGE_ID_RE : NODE_ID_RE).test(nodeId)) return { ...base, reason: 'invalid-node' };
    if (record.format === '2') return this.packageEvidence(projectRoot, nodeId, record, base);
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
    const rt = await this.loadRuntime('1');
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
      const tasksPrefix = `${prefix}${record.nodeDir.replace(/\/+$/, '')}/`;
      const taskRepoPath = `${tasksPrefix}${nodeId}.md`;
      // GroveSpec 0.28.0 moved the node's Change Log into a file of its own beside the Task.
      const changelogRepoPath = `${tasksPrefix}changelog/${nodeId}.md`;
      const toFile = (repoPath: string): GrovespecEvidenceFile => ({
        repoPath,
        path: repoPath.startsWith(prefix) ? repoPath.slice(prefix.length) : null,
      });

      const [shown, history, since, diffNames, porcelain, packageNodes] = await Promise.all([
        gitAsync(root, ['show', '-s', '--format=%s%x00%aI', rc]),
        // --grep narrows the walk to candidate subjects (the patterns OR); the exact
        // rules (cmd-diff's `TASK-N: ` prefix, the runtime's align/hotfix grammar)
        // are applied below. --no-renames: a rename touched both paths (runtime touched).
        gitAsync(root, [
          'log', rc, `--grep=^${nodeId}: `, '--grep=^align ', '--grep=^hotfix: ',
          '--format=%x01%H%x09%s', '--name-only', '-z', '--diff-merges=first-parent', '--no-renames',
        ]),
        gitAsync(root, ['rev-list', '--count', `${rc}..HEAD`]),
        // --no-renames exposes both sides of a move (runtime sealBreach).
        gitAsync(root, ['diff', '--name-only', '--no-renames', '-z', rc, 'HEAD']),
        gitAsync(root, ['status', '--porcelain', '--untracked-files=all']),
        // An unreadable package ledger leaves only the node's own files out below.
        grovespecStatusService.openPackageNodes(projectRoot, nodeId).catch(() => [] as string[]),
      ]);

      const [subject, authoredAt] = shown.replace(/\n+$/, '').split('\0');
      const entries = history.split('\x01').filter(Boolean).map((chunk) => {
        const headerEnd = chunk.indexOf('\0');
        const header = headerEnd === -1 ? chunk : chunk.slice(0, headerEnd);
        const tab = header.indexOf('\t');
        const files = headerEnd === -1 ? [] : chunk.slice(headerEnd + 1).replace(/^\n/, '').split('\0').filter((f) => f !== '');
        return { commit: header.slice(0, tab), subject: header.slice(tab + 1).replace(/\n+$/, ''), files };
      });
      // The hotfixes an alignment tied to the node join its scope (GroveSpec 0.29.0,
      // runtime alignedHotfixes): `hotfix:` commits named by an `align` commit that
      // wrote the node's task or Change Log file — cmd-diff reads them, the seal guards them.
      const named = entries
        .filter((e) => e.files.some((f) => f === taskRepoPath || f === changelogRepoPath))
        .flatMap((e) => rt.alignNames(e.subject));
      const commits: Array<{ commit: string; subject: string }> = [];
      const scopePaths = new Set<string>();
      for (const e of entries) {
        const own = e.subject.startsWith(`${nodeId}: `);
        const hotfix = rt.HOTFIX_COMMIT.test(e.subject) && named.some((p) => e.commit.startsWith(p));
        if (!own && !hotfix) continue;
        commits.push({ commit: e.commit, subject: e.subject });
        // Gate records are never the cycle's subject (cmd-diff).
        for (const f of e.files) if (!f.startsWith(reviewPrefix)) scopePaths.add(f);
      }

      const dirtyPaths = porcelain
        .split('\n')
        .filter(Boolean)
        .map((line) => rt.porcelainPaths(line))
        .filter((paths) => !paths.every((p) => p.startsWith(reviewPrefix)));
      const moved = new Set([...diffNames.split('\0').filter(Boolean), ...dirtyPaths.flat()]);
      // The node's own task file and Change Log file are gate state the review/approve
      // steps rewrite after every pin (runtime resultSubjectPath excludes both the same
      // way), so they would read as "changed" on every finished node. An open work
      // package's members are sealed together and approved one after another, so each
      // member's task and Change Log file is gate state too (GroveSpec 0.30.0).
      const gateState = new Set([taskRepoPath, changelogRepoPath]);
      for (const id of packageNodes) {
        gateState.add(`${tasksPrefix}${id}.md`);
        gateState.add(`${tasksPrefix}changelog/${id}.md`);
      }
      const changed = [...scopePaths].filter((p) => !gateState.has(p) && moved.has(p)).sort();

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

  /**
   * Format 2 (GroveSpec 1.0): the evidence of one work package's result cycle.
   * The cycle is the runtime's own (cmd-diff): the members' `SPEC-N: ` commits
   * (`TASK-N: ` before the rename) after the package's `start WP-N:` commit —
   * here bounded by the reviewed commit instead of HEAD — plus the hotfixes an
   * `align` commit in that window tied to a member. The review, issue and package
   * directories are held out of the scope as `grovespec diff` holds them; the
   * members' spec and Change Log files are gate state the review and approve steps
   * rewrite, so they never read as "changed since" — under their names before the
   * rename too, which an align may have written and the rename moved.
   */
  private async packageEvidence(
    projectRoot: string,
    packageId: string,
    record: Awaited<ReturnType<typeof grovespecStatusService.readCodeReviewRecord>>,
    base: GrovespecReviewEvidence,
  ): Promise<GrovespecReviewEvidence> {
    const members = record.members ?? [];
    const cycle = record.cycle;
    if (cycle === null) return { ...base, members, reason: 'no-record' };

    const root = projectRoot.replace(/\\/g, '/').replace(/\/+$/, '');
    const rc = cycle.reviewedCommit;
    const previousCycleSeal = rc !== undefined && (cycle.status === 'in-progress' || cycle.status === 'escalated');
    const head = await gitAsync(root, ['rev-parse', '--verify', '--quiet', 'HEAD'])
      .then((out) => out.trim() || null)
      .catch(() => null);
    const rt = await this.loadRuntime('2');
    const refusal: GrovespecEvidenceReason | null =
      rc === undefined ? 'no-reviewed-commit' : rt === null ? 'runtime-unavailable' : this.targetRefusal(rt, root, rc);
    const answer: GrovespecReviewEvidence = {
      ...base,
      members,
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
      const under = (dir: string) => `${prefix}${dir.replace(/\/+$/, '')}/`;
      const held = [under(record.reviewDir), under(record.packagesDir ?? 'docs/packages/'), under(record.issuesDir ?? 'docs/issues/')];
      const isHeld = (f: string) => held.some((h) => f.startsWith(h));
      const gateState = (f: string) => members.some((id) => ownNodeFile(id, f));
      const memberNumbers = new Set(members.map((id) => id.slice(id.indexOf('-') + 1)));
      const toFile = (repoPath: string): GrovespecEvidenceFile => ({
        repoPath,
        path: repoPath.startsWith(prefix) ? repoPath.slice(prefix.length) : null,
      });
      const entriesOf = (out: string) => out.split('\x01').filter(Boolean).map((chunk) => {
        const headerEnd = chunk.indexOf('\0');
        const header = headerEnd === -1 ? chunk : chunk.slice(0, headerEnd);
        const tab = header.indexOf('\t');
        const files = headerEnd === -1 ? [] : chunk.slice(headerEnd + 1).replace(/^\n/, '').split('\0').filter((f) => f !== '');
        return { commit: header.slice(0, tab), subject: header.slice(tab + 1).replace(/\n+$/, ''), files };
      });

      // The newest `start WP-N:` commit that wrote this project's package file (runtime packageStart).
      const pkgName = `${packageId}.md`;
      const starts = entriesOf(await gitAsync(root, [
        'log', rc, `--grep=^start ${packageId}: `, '--format=%x01%H%x09%s', '--name-only', '-z', '--diff-merges=first-parent', '--no-renames',
      ]));
      const start = starts.find((e) => e.subject.startsWith(`start ${packageId}: `) &&
        e.files.some((f) => f.startsWith(prefix) && (f === pkgName || f.endsWith(`/${pkgName}`))));
      if (start === undefined) return { ...answer, reason: 'no-start' };

      const [shown, windowLog, since, diffNames, porcelain] = await Promise.all([
        gitAsync(root, ['show', '-s', '--format=%s%x00%aI', rc]),
        gitAsync(root, [
          'log', `${start.commit}..${rc}`, '--grep=^SPEC-', '--grep=^TASK-', '--grep=^align ', '--grep=^hotfix: ',
          '--format=%x01%H%x09%s', '--name-only', '-z', '--diff-merges=first-parent', '--no-renames',
        ]),
        gitAsync(root, ['rev-list', '--count', `${rc}..HEAD`]),
        gitAsync(root, ['diff', '--name-only', '--no-renames', '-z', rc, 'HEAD']),
        gitAsync(root, ['status', '--porcelain', '--untracked-files=all']),
      ]);
      const [subject, authoredAt] = shown.replace(/\n+$/, '').split('\0');
      const entries = entriesOf(windowLog);
      const named = entries
        .filter((e) => e.files.some(gateState))
        .flatMap((e) => rt.alignNames(e.subject));
      const commits: Array<{ commit: string; subject: string }> = [];
      const scopePaths = new Set<string>();
      for (const e of entries) {
        const number = NODE_COMMIT_RE.exec(e.subject)?.[1];
        const own = number !== undefined && memberNumbers.has(number);
        const hotfix = rt.HOTFIX_COMMIT.test(e.subject) && named.some((p) => e.commit.startsWith(p));
        if (!own && !hotfix) continue;
        commits.push({ commit: e.commit, subject: e.subject });
        for (const f of e.files) if (!isHeld(f)) scopePaths.add(f);
      }
      const dirtyPaths = porcelain
        .split('\n')
        .filter(Boolean)
        .map((line) => rt.porcelainPaths(line))
        .filter((paths) => !paths.every(isHeld));
      const moved = new Set([...diffNames.split('\0').filter(Boolean), ...dirtyPaths.flat()]);
      const changed = [...scopePaths].filter((p) => !gateState(p) && moved.has(p)).sort();
      return {
        ...answer,
        start: { commit: start.commit, subject: start.subject },
        target: { commit: rc, subject: subject ?? '', authoredAt: authoredAt ?? '' },
        scope: { commits, files: [...scopePaths].sort().map(toFile) },
        current: { commitsSince: Number(since.trim()) || 0, dirty: dirtyPaths.length > 0, changedFiles: changed.map(toFile) },
      };
    } catch {
      return { ...answer, reason: 'git-unavailable' };
    }
  }

  /**
   * The bundled runtime the status service runs for the project's format, found
   * per call the same way; null when it cannot load.
   */
  private async loadRuntime(format: string): Promise<GitRuntime | null> {
    try {
      const bundled = await grovespecRuntimeDir(format);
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
