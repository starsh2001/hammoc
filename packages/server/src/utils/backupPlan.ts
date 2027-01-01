/**
 * Story 49.2: the backup plan — what goes into a round, and what is kept out.
 *
 * ## Why this is a util and not a service
 *
 * Building a plan reads the filesystem and nothing else: no settings write, no process, no
 * socket. Every root it works from arrives as an argument, so a test hands it a tmp fixture
 * home and gets a real answer without `HAMMOC_HOME_OVERRIDE`, without touching the real home,
 * and without repairing the older services whose `~/.claude` and `~/.codex` paths do not honour
 * the override (49.1 recorded that asymmetry; this file routes around it rather than widening
 * the change surface).
 *
 * ## The fail-closed structure (hard constraint 4)
 *
 * The plan hands restic **only the paths it classified as "back this up"**. It does NOT hand
 * over a config root and then subtract with exclude patterns. The difference is the whole
 * safety argument:
 *
 *   - subtract-from-whole: a pattern typo, or a secret file nobody added a pattern for, leaks.
 *     Getting it right forever requires the exclusion list to be exhaustive forever.
 *   - list-what-you-know (this file): an unknown entry is simply never named, so it cannot be
 *     uploaded. Being wrong costs a missing file, which the owner can fix; the other direction
 *     costs a leaked credential, which nobody can unfix.
 *
 * That is why unclassified top-level entries are *reported*, not guessed at. Config is
 * re-creatable; a leaked secret is not.
 *
 * ## What is classified, and at what granularity
 *
 * Classification is per **top-level entry of a config root** — never recursive. Several
 * entries are containers that grow a file per session / per attachment / per release
 * (`snippets/`, `uploads/`, `observability/`, …); classifying recursively would fire the
 * unclassified report on every normal day and train the owner to ignore it.
 *
 * Session-transcript roots (`~/.claude/projects`, `~/.codex/sessions`, `~/.claude/file-history`,
 * `<project>/.hammoc/prompt-history/`) are whole-directory targets with no per-entry pass at all.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  BackupClassificationDecisions,
  BackupPlanEntry,
  BackupPlanReport,
  BackupPlanScope,
} from '@hammoc/shared';

/**
 * Files that must never be uploaded, as **code constants** — not settings, not toggles
 * (AC2a). The epic's eight, `backup-credentials.json`, which 49.1 minted precisely so this
 * list would grow by one name and nothing else, and `g2-credentials.json` (ISSUE-193 — the G2
 * accessory's Soniox key and relay host identity, split from `g2.json` for the same reason).
 *
 * Two of them (`.claude/.credentials.json`, `.codex/auth.json`) sit outside every backup root,
 * so root selection alone already keeps them out. They stay in the list anyway: the moment
 * someone widens a root this constant becomes the only thing standing there, and AC2's
 * verification asserts "these are absent" against this list rather than against a
 * hand-written test fixture that could drift away from it.
 *
 * Paths are relative to the home directory, with `/` separators normalized on comparison.
 */
export const CREDENTIAL_EXCLUSIONS = [
  '.claude/.credentials.json',
  '.codex/auth.json',
  '.hammoc/accounts.json',
  '.hammoc/config.json',
  '.hammoc/key.pem',
  '.hammoc/cert.pem',
  '.hammoc/vapid-keys.json',
  '.hammoc/push-subscriptions.json',
  '.hammoc/backup-credentials.json',
  '.hammoc/g2-credentials.json',
] as const;

/** The `~/.hammoc` top-level names from {@link CREDENTIAL_EXCLUSIONS}, for entry comparison. */
const GLOBAL_EXCLUDED_NAMES = CREDENTIAL_EXCLUSIONS.filter((p) => p.startsWith('.hammoc/')).map(
  (p) => p.slice('.hammoc/'.length),
);

/**
 * Files worth backing up that nonetheless carry a secret in a **field**, so file-level
 * exclusion cannot express them (AC2b).
 *
 * One entry today. `preferences.json` holds the owner's language, prompts and notification
 * taste — all worth restoring — next to a plaintext Telegram bot token. The answer is a
 * redacted copy written elsewhere and uploaded *in place of* the original; on restore the
 * owner re-enters the token, which is the same asymmetry hard constraint 4 already accepts
 * (credentials are recovered by re-issuing, data is not recovered at all).
 *
 * `fields` are dot-paths into the parsed JSON.
 */
export const REDACTIONS = [
  {
    /** Top-level entry name within `~/.hammoc`. */
    name: 'preferences.json',
    scope: 'global' as const,
    fields: ['telegram.botToken'],
  },
] as const;

/**
 * BS-23 host-key pin: the folder (under `~/.hammoc`) holding the known_hosts files an `sftp`
 * connection reads. Derived on every connection from `backup.json` (which IS backed up), so
 * it is neither backed up nor reported as unclassified.
 */
export const NAS_KNOWN_HOSTS_DIR = 'nas-known-hosts';

/**
 * Managed executables (restic, rclone, codex — Story BS-41): every one is a pinned version
 * Hammoc downloads again whenever it is missing, and the Codex copy alone is ~400MB.
 */
export const MANAGED_BIN_DIR = 'bin';

/** ISSUE-197: the mark a running backup round leaves under `~/.hammoc` (see backupRunService). */
export const BACKUP_IN_PROGRESS_MARKER = 'backup-in-progress.json';

/**
 * `~/.hammoc` entries Hammoc regenerates on demand, or that describe only the machine they
 * were written on — skipped silently, like the exclusions (RU-13.4 v2 #21). Checked before any
 * owner decision, so an `include` cannot put them in a snapshot either:
 * - `codex-skills`: the Codex copy of the bundled skills, rebuilt from the bundle (BS-38).
 * - `server-runs.json` / `server-engines`: the orphan-engine cleanup's record of this machine's
 *   server runs and the engines each one spawned (Story 54.1, RU-15.1 v2 #12). Restored in
 *   place, the snapshot's copy overwrites the live run's entry, so the next boot after a crash
 *   no longer knows that run and leaves its engines running; another host's rows are never
 *   pruned at all.
 * - `claude-login`: the empty working folder of the in-app Claude login (RU-06.1 v2).
 * - `prompt-schedule.json` / `script-runner`: the reservation ledger (Story 50.1) and the
 *   runner instances' checkpoints (Story 52.1) — state that runs work on this machine's clock.
 *   Restored, the ledger would re-fire a one-time reservation that already fired after the
 *   snapshot (missed firings are made up within two hours) and a checkpoint could bring a
 *   finished instance back as running, so neither is restored (owner decision, RU-13.4 v2
 *   new-A — the manual's backup scope says so).
 * - `own-transcript-writes.json`: what the last shutdown wrote to the conversation records, for
 *   the next boot's relocation checks (RU-09.1.1 v2 #42) — two minutes of this machine's clock.
 * - `server.lock`: the data-folder lock of the server running right now (RU-13.1 v2 #45) —
 *   restored, it would plant another run's lock; a lock of a server on another host is only
 *   taken over once its heartbeat is stale, so the restored server would be refused meanwhile.
 * - `backup-in-progress.json`: the mark of a backup round this server is running (ISSUE-197) —
 *   the next boot starts a round again when a restart or crash cut it. Restored, it would start
 *   a backup nobody asked for.
 */
const GLOBAL_DERIVED_NAMES = [
  NAS_KNOWN_HOSTS_DIR,
  MANAGED_BIN_DIR,
  'codex-skills',
  'server-runs.json',
  'server-engines',
  'claude-login',
  'prompt-schedule.json',
  'script-runner',
  'own-transcript-writes.json',
  'server.lock',
  BACKUP_IN_PROGRESS_MARKER,
];

const GLOBAL_REDACTED_NAMES = REDACTIONS.filter((r) => r.scope === 'global').map((r) => r.name);

/**
 * Top-level entries of `~/.hammoc` that are backed up.
 *
 * Established by an exhaustive audit of every code path that writes under the three backup
 * roots (Story 49.2 Task 2.1; the audit table is in docs/spike-49.2-restic-backup-run.md).
 * An audit is how this list started out complete — it is not how it stays complete, which is
 * what the unclassified report is for.
 */
export const GLOBAL_BACKUP_ENTRIES = [
  'backup.json',
  'queue-templates.json',
  'snippets',
  'chain-failures',
  'methodology-archive',
  'observability',
  'docs',
  // Story 60.1: the representative agent's residence — role instructions, the note, and the
  // residence's own `.hammoc` (its project-scope root is skipped, see listProjectRoots).
  'representative',
  // The error card each session's latest turn ended on (lastTurnErrorStore) — chain-failures'
  // sibling: per-session state the transcript does not hold.
  'last-turn-errors',
  // SR-D v2 #5: where the engine fallback sent each conversation's failed messages
  // (sessionHandoffStore) — shown in that conversation's history.
  'session-handoffs',
  // RU-08 v2 #43: the turns a person stopped (stoppedTurnStore) — their stop card and the
  // text the record does not hold, shown in that conversation's history.
  'stopped-turns',
  // Story 62.2: the guarded baseline — per project, the last values a person accepted for the
  // files that can widen permission. Restored with the same snapshot as the projects' own
  // `.hammoc`, so restored values match their baseline; a project-only restore shows any
  // difference as a change waiting for a person (never as accepted).
  'guarded',
  // ISSUE-193: the G2 accessory's on/off, relay address, glasses settings and voice usage — its
  // secrets live apart in the excluded `g2-credentials.json`.
  'g2.json',
  // ISSUE-195: archived projects — once a project is archived its folder and conversation
  // records live only here (the records left `~/.claude/projects`, which is backed up).
  'project-archives',
] as const;

/** Top-level entries of `<project>/.hammoc` that are backed up. No exclusions at this scope. */
export const PROJECT_BACKUP_ENTRIES = [
  'settings.json',
  'session-names.json',
  'pinned-sessions.json',
  'unread-sessions.json',
  // Story 63.2: how each unread conversation's last turn ended (the Hami news sidecar).
  'unread-details.json',
  // Which dashboard action each button-started conversation was started for.
  'session-origins.json',
  'session-permissions.json',
  'prompt-history',
  'queue-templates.json',
  'snippets',
  'context-builder.json',
  'hooks',
  'uploads',
  // RU-13.4 v2 #21: Hammoc writes it when it creates the folder, and a project sharing part of
  // the folder edits it once (projectHammocDir) — the edit is the owner's, so it comes back.
  '.gitignore',
] as const;

/**
 * sqlite-family extensions excluded under `~/.codex/sessions` (AC5).
 *
 * Why exclude: copying a live sqlite database mid-write produces a corrupt file, and a corrupt
 * file in a backup is worse than a missing one because it looks restorable. (Session JSONL has
 * the opposite property and is copied as-is — see the note where {@link buildBackupPlan} adds
 * the session-transcript roots.)
 *
 * Why a fixed pattern rather than a per-round existence scan: the outcome ("if one exists it
 * is left out") is identical and the scan costs nothing to skip.
 *
 * What this actually excludes today: **nothing**. Measured 2026-09-13, `~/.codex/sessions`
 * holds only rollout `.jsonl` files; Codex's sqlite databases all sit at `~/.codex` top level,
 * outside the backup root. This is a preventive line, not a live filter.
 *
 * The patterns are always anchored to the codex-sessions root — see
 * {@link buildSqliteExcludePatterns} for why a bare `*.db` is forbidden.
 */
export const SQLITE_EXCLUDE_EXTENSIONS = [
  'sqlite',
  'sqlite-wal',
  'sqlite-shm',
  'sqlite-journal',
  'db',
  'db-wal',
  'db-shm',
  'db-journal',
] as const;

/**
 * Build the sqlite exclude patterns, anchored to one root.
 *
 * **The anchor is not cosmetic.** restic matches a pattern without a leading path against
 * every target path at any depth, so a bare `*.db` also matches an owner's `.db` attachment
 * under `<project>/.hammoc/uploads/` and drops it from the backup — a data-loss feature inside
 * a data-loss-prevention feature. Reproduced as a negative control on 0.19.1: with `*.db` the
 * uploads fixture vanished from the snapshot; with the anchored form it was preserved while
 * the codex-sessions fixture was excluded (spike §0.2).
 */
export function buildSqliteExcludePatterns(codexSessionsRoot: string): string[] {
  const anchor = codexSessionsRoot.replace(/[\\/]+$/, '');
  return SQLITE_EXCLUDE_EXTENSIONS.map((ext) => path.join(anchor, '**', `*.${ext}`));
}

/**
 * Story 66.2 (SM decision 4): the history caches every Claude project folder keeps — the Codex
 * rollout cache's `<id>.json` and the Claude transcript copies — stay out of the backup. Both
 * are rebuilt from the transcripts they derive from, an in-place restore removes them anyway
 * (a restored cache would never be read), and the Codex cache is rewritten whole every turn
 * (a fresh blob in the repository each round). Anchored to the Claude records root for the
 * reason {@link buildSqliteExcludePatterns} gives: a bare `history-cache` would drop a folder
 * of that name anywhere else in the backup. restic excludes a matched folder with everything
 * under it.
 */
export function buildHistoryCacheExcludePatterns(claudeProjectsRoot: string): string[] {
  const anchor = claudeProjectsRoot.replace(/[\\/]+$/, '');
  return [path.join(anchor, '*', 'history-cache')];
}

/** Windows compares filenames case-insensitively; `Config.json` must not slip past `config.json`. */
function nameKey(name: string): string {
  return process.platform === 'win32' ? name.toLowerCase() : name;
}

/** Same idea for whole paths — a project registered as `d:\x` and `D:\x` is one directory. */
function pathKey(p: string): string {
  const normalized = path.resolve(p);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/** Roots the plan reads from. All absolute; all supplied by the caller so tests can redirect. */
export interface BackupPlanRoots {
  /** Home directory. `~/.hammoc` and the staging dir are derived from it. */
  homeDir: string;
  /** `~/.claude/projects` — Claude session transcripts. */
  claudeProjectsDir: string;
  /** `<codex home>/sessions` (CODEX_HOME, else `~/.codex`) — Codex rollouts. */
  codexSessionsDir: string;
  /** `~/.claude/file-history` — optional, off by default. */
  claudeFileHistoryDir: string;
  /** `~/.hammoc` — the global config root, classified entry by entry. */
  globalConfigDir: string;
  /** Every registered project's `<originalPath>/.hammoc`. Missing ones are skipped silently. */
  projectConfigDirs: string[];
  /** Where the redacted copy and the plan report are written (outside every config root). */
  stagingDir: string;
}

export interface BackupPlanInput {
  roots: BackupPlanRoots;
  decisions: BackupClassificationDecisions;
  includeFileHistory: boolean;
}

export interface BackupPlan {
  /** Absolute paths handed to restic, one per line of the file list. Existence already checked. */
  targetPaths: string[];
  /** Root-anchored exclude patterns. */
  excludePatterns: string[];
  /**
   * `preferences.json` originals that need a redacted copy before the run. The original path
   * is **never** in {@link BackupPlan.targetPaths}; the copy's destination is.
   */
  redactionJobs: BackupRedactionJob[];
  report: BackupPlanReport;
}

export interface BackupRedactionJob {
  /** Absolute path of the original file. Read-only — never uploaded, never modified. */
  sourcePath: string;
  /** Absolute path in the staging dir where the redacted copy goes, and what restic uploads. */
  stagingPath: string;
  /** Dot-paths to delete from the parsed JSON. */
  fields: readonly string[];
  scope: BackupPlanScope;
  name: string;
}

/** Fixed name of the plan report inside the staging dir (spike §0.3 — 49.4 reads this). */
export const PLAN_REPORT_FILENAME = 'backup-plan-report.json';

/** Fixed name of the restic file list. Staged next to the others but never backed up itself. */
export const FILE_LIST_FILENAME = 'backup-file-list.txt';

/** Directory name of the backup staging area, a sibling of `.hammoc` (spike §0.3). */
export const STAGING_DIR_NAME = '.hammoc-backup-staging';

/**
 * `<home>/.hammoc-backup-staging` — a **sibling** of `~/.hammoc`, not a child of it.
 *
 * Being outside every config root is the point: an artifact inside `~/.hammoc` would itself be
 * a top-level entry needing classification, i.e. the backup's own scratch files would show up
 * in the unclassified report.
 *
 * One sharp edge for anyone writing containment checks later (Story 49.4 restores from here):
 * this path string *starts with* the config root's path string, since `.hammoc-backup-staging`
 * begins with `.hammoc`. A naive `p.startsWith(configRoot)` therefore answers "inside" for a
 * directory that is emphatically outside. Compare resolved paths for equality, or append a
 * separator before comparing prefixes — which is what {@link pathKey} does here.
 */
export function resolveStagingDir(homeDir: string): string {
  return path.join(homeDir, STAGING_DIR_NAME);
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.stat(p);
    return true;
  } catch {
    return false;
  }
}

async function listTopLevel(dir: string): Promise<string[]> {
  try {
    return await fs.readdir(dir);
  } catch {
    return []; // absent config root is normal (a project that never opened a Hammoc feature)
  }
}

/**
 * Add a session-transcript root wholesale, if it exists.
 *
 * Existence matters more than it looks: restic treats a listed path that does not exist as a
 * read failure and ends the whole round with exit code 3, so a machine without Codex would
 * report "partial failure" forever (measured, spike §0.2).
 */
async function pushIfPresent(targets: string[], dir: string): Promise<void> {
  if (await exists(dir)) targets.push(dir);
}

/** One config root's classification pass. Mutates `targets` and `report`. */
async function classifyConfigRoot(options: {
  rootPath: string;
  scope: BackupPlanScope;
  backupEntries: readonly string[];
  excludedNames: readonly string[];
  redactedNames: readonly string[];
  decisions: Record<string, 'include' | 'ignore'>;
  targets: string[];
  report: BackupPlanReport;
  redactionJobs: BackupRedactionJob[];
  stagingDir: string;
}): Promise<void> {
  const {
    rootPath,
    scope,
    backupEntries,
    excludedNames,
    redactedNames,
    decisions,
    targets,
    report,
    redactionJobs,
    stagingDir,
  } = options;

  const backupSet = new Set(backupEntries.map(nameKey));
  const excludedSet = new Set(excludedNames.map(nameKey));
  const redactedSet = new Set(redactedNames.map(nameKey));
  const decisionByKey = new Map(Object.entries(decisions).map(([k, v]) => [nameKey(k), v]));

  for (const name of await listTopLevel(rootPath)) {
    const key = nameKey(name);
    const entry: BackupPlanEntry = { scope, rootPath, name };

    // Order matters: the two code constants are checked before any owner decision, so an
    // `include` can never reach a credential file even if one got persisted (defence in
    // depth — the write path refuses it too, see assertClassifiableName).
    if (excludedSet.has(key)) continue;

    if (redactedSet.has(key)) {
      const rule = REDACTIONS.find((r) => r.scope === scope && nameKey(r.name) === key);
      if (rule) {
        redactionJobs.push({
          sourcePath: path.join(rootPath, name),
          stagingPath: path.join(stagingDir, rule.name),
          fields: rule.fields,
          scope,
          name: rule.name,
        });
      }
      continue; // the ORIGINAL never becomes a target — only the copy, added by the runner
    }

    const decision = decisionByKey.get(key);
    if (decision === 'ignore') {
      report.ignored.push(entry);
      continue;
    }
    if (backupSet.has(key) || decision === 'include') {
      targets.push(path.join(rootPath, name));
      continue;
    }
    report.unclassified.push(entry);
  }
}

/** Stable ordering so the serialized report is byte-identical for an identical plan. */
function sortEntries(entries: BackupPlanEntry[]): BackupPlanEntry[] {
  return [...entries].sort(
    (a, b) =>
      a.scope.localeCompare(b.scope) ||
      a.rootPath.localeCompare(b.rootPath) ||
      a.name.localeCompare(b.name),
  );
}

/**
 * Build the plan for one round.
 *
 * Reads directory listings and stats; writes nothing. The caller (backupRunService) turns the
 * plan into a file list, performs the redactions, and starts restic.
 */
export async function buildBackupPlan(input: BackupPlanInput): Promise<BackupPlan> {
  const { roots, decisions, includeFileHistory } = input;
  const targets: string[] = [];
  const redactionJobs: BackupRedactionJob[] = [];
  const report: BackupPlanReport = { unclassified: [], ignored: [] };

  // ── session-transcript roots: whole directories, no per-entry classification ──
  // Session JSONL is copied while it is being appended to, on purpose (AC5). An append-only
  // file copied mid-write ends with a truncated final line and nothing worse, and both readers
  // already tolerate exactly that: `historyParser.parseJSONLFile` skips lines that fail to
  // parse (its comment names "partial writes"), and `codexHistoryParser.transformRolloutLines`
  // does the same ("append-only store — partial tail writes possible"). So the cost of copying
  // live is one lost trailing message; the cost of NOT copying live is no session backup at all.
  await pushIfPresent(targets, roots.claudeProjectsDir);
  await pushIfPresent(targets, roots.codexSessionsDir);
  if (includeFileHistory) await pushIfPresent(targets, roots.claudeFileHistoryDir);

  // ── config roots: one classification pass per top-level entry ──
  // A project registered at the home directory makes `<project>/.hammoc` the SAME directory as
  // `~/.hammoc` — that folder then holds that project's state too (session names, pins, prompt
  // history, uploads, its `.gitignore`). It is judged once (folded below), and that one pass
  // must know both lists (RU-13.4 v2 #31): with the global list alone the project's state is
  // reported as unclassified and left out of every snapshot; judged twice, the global files
  // would be reported as unclassified project entries. Widening only the allow-list is safe —
  // the global credential, derived and redacted names are still checked first, so the union
  // cannot lift a credential or the `preferences.json` original into the targets.
  // Owner decisions stay the global ones only: every entry of this pass is reported under
  // `global`, so a decision made or withdrawn from that report is a global one — a project
  // decision consulted here could not be withdrawn from the row it shows on.
  const globalRootKey = pathKey(roots.globalConfigDir);
  const homeIsProject = roots.projectConfigDirs.some((dir) => pathKey(dir) === globalRootKey);
  await classifyConfigRoot({
    rootPath: roots.globalConfigDir,
    scope: 'global',
    backupEntries: homeIsProject
      ? [...GLOBAL_BACKUP_ENTRIES, ...PROJECT_BACKUP_ENTRIES]
      : GLOBAL_BACKUP_ENTRIES,
    excludedNames: [...GLOBAL_EXCLUDED_NAMES, ...GLOBAL_DERIVED_NAMES],
    redactedNames: GLOBAL_REDACTED_NAMES,
    decisions: decisions.global ?? {},
    targets,
    report,
    redactionJobs,
    stagingDir: roots.stagingDir,
  });

  // The home-project duplicate of `~/.hammoc` is dropped here: the global pass above already
  // judged that folder with both allow-lists, so a second pass would only re-report it.
  const seenRoots = new Set<string>([globalRootKey]);
  for (const projectConfigDir of roots.projectConfigDirs) {
    const key = pathKey(projectConfigDir);
    if (seenRoots.has(key)) continue;
    seenRoots.add(key);
    if (!(await exists(projectConfigDir))) continue; // project never used a Hammoc feature
    await classifyConfigRoot({
      rootPath: projectConfigDir,
      scope: 'project',
      backupEntries: PROJECT_BACKUP_ENTRIES,
      excludedNames: [],
      redactedNames: [],
      decisions: decisions.project ?? {},
      targets,
      report,
      redactionJobs,
      stagingDir: roots.stagingDir,
    });
  }

  return {
    targetPaths: targets,
    excludePatterns: [
      ...buildSqliteExcludePatterns(roots.codexSessionsDir),
      ...buildHistoryCacheExcludePatterns(roots.claudeProjectsDir),
    ],
    redactionJobs,
    report: {
      unclassified: sortEntries(report.unclassified),
      ignored: sortEntries(report.ignored),
    },
  };
}

/**
 * Is this a name the owner is allowed to classify? (Task 2.6)
 *
 * Two refusals, and they guard different things:
 *
 *  - `invalid-name` — the name must be one top-level entry, so no separators, no `.`/`..`, no
 *    empty string. Without this the decision map becomes a path-traversal surface into
 *    arbitrary directories.
 *  - `protected-entry` — an `include` naming an excluded or redacted file is refused outright.
 *    If owner decisions could overturn the code constants, hard constraint 4 would be a
 *    settings toggle with extra steps. (`ignore` on such a name is harmless — it is already
 *    out — but it is refused too, so the constants have exactly one meaning.)
 */
export function assertClassifiableName(
  scope: BackupPlanScope,
  name: string,
): { ok: true } | { ok: false; reason: 'protected-entry' | 'invalid-name' } {
  if (!name || name === '.' || name === '..' || /[\\/]/.test(name) || name.includes('\0')) {
    return { ok: false, reason: 'invalid-name' };
  }
  if (scope === 'global') {
    const key = nameKey(name);
    const protectedNames = [...GLOBAL_EXCLUDED_NAMES, ...GLOBAL_REDACTED_NAMES].map(nameKey);
    if (protectedNames.includes(key)) return { ok: false, reason: 'protected-entry' };
  }
  return { ok: true };
}

/**
 * Serialize the plan report for the snapshot — **deterministically**.
 *
 * Same plan must produce the same bytes, or every round records a spurious change to this file
 * and Story 49.5's snapshot-to-snapshot comparison reports drift that is really just a
 * timestamp. So: entries pre-sorted, string arrays sorted, object keys emitted in a fixed
 * order, and nothing per-round (no clock, no run id) anywhere in the body.
 */
export function serializePlanReport(report: BackupPlanReport): string {
  const body: Record<string, unknown> = {
    unclassified: sortEntries(report.unclassified).map((e) => ({
      scope: e.scope,
      rootPath: e.rootPath,
      name: e.name,
    })),
    ignored: sortEntries(report.ignored).map((e) => ({
      scope: e.scope,
      rootPath: e.rootPath,
      name: e.name,
    })),
  };
  if (report.redactionBlocked) {
    body.redactionBlocked = { paths: [...report.redactionBlocked.paths].sort() };
  }
  if (report.redactionSkipped) {
    body.redactionSkipped = { files: [...report.redactionSkipped.files].sort() };
  }
  return `${JSON.stringify(body, null, 2)}\n`;
}
