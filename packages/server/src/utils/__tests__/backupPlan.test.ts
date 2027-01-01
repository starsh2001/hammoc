/**
 * Story 49.2: the backup plan — the security-critical half of this story.
 *
 * Everything here runs against a tmp fixture home. The real home is never read and restic is
 * never spawned: the plan is a pure-ish function over directory listings, which is exactly why
 * it was built to take its roots as arguments.
 *
 * Four assertions carry AC2 and must not be softened:
 *   1. none of the ten credential files reaches the target list,
 *   2. the redacted copy stands in for `preferences.json` and the original is never listed,
 *   3. an unclassified top-level entry is left out AND reported,
 *   4. an owner `include` cannot overturn the code constants.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {
  buildBackupPlan,
  assertClassifiableName,
  serializePlanReport,
  resolveStagingDir,
  buildSqliteExcludePatterns,
  buildHistoryCacheExcludePatterns,
  CREDENTIAL_EXCLUSIONS,
  GLOBAL_BACKUP_ENTRIES,
  PROJECT_BACKUP_ENTRIES,
  SQLITE_EXCLUDE_EXTENSIONS,
  type BackupPlanRoots,
} from '../backupPlan.js';

const isWindows = process.platform === 'win32';

describe('backupPlan', () => {
  let home: string;
  let projectA: string;
  let roots: BackupPlanRoots;

  const NO_DECISIONS = { global: {}, project: {} };

  /** Create a file, making its parents. Content is irrelevant — the plan judges names. */
  const write = async (filePath: string, body = '{}') => {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, body, 'utf-8');
  };

  const plan = (overrides: Partial<Parameters<typeof buildBackupPlan>[0]> = {}) =>
    buildBackupPlan({
      roots,
      decisions: NO_DECISIONS,
      includeFileHistory: false,
      ...overrides,
    });

  /** Case-insensitive on Windows, mirroring how the plan itself compares. */
  const listed = (targets: string[], needle: string) =>
    targets.some((target) =>
      isWindows ? target.toLowerCase().includes(needle.toLowerCase()) : target.includes(needle),
    );

  beforeEach(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'backup-plan-home-'));
    projectA = path.join(home, 'projects', 'alpha');
    roots = {
      homeDir: home,
      claudeProjectsDir: path.join(home, '.claude', 'projects'),
      codexSessionsDir: path.join(home, '.codex', 'sessions'),
      claudeFileHistoryDir: path.join(home, '.claude', 'file-history'),
      globalConfigDir: path.join(home, '.hammoc'),
      projectConfigDirs: [path.join(projectA, '.hammoc')],
      stagingDir: resolveStagingDir(home),
    };

    // A realistic minimum: both transcript roots plus one entry of each classification.
    await write(path.join(roots.claudeProjectsDir, 'p1', 't.jsonl'), 'x');
    await write(path.join(roots.codexSessionsDir, '2026', 'r.jsonl'), 'x');
    await write(path.join(roots.globalConfigDir, 'backup.json'));
    await write(path.join(projectA, '.hammoc', 'settings.json'));
  });

  afterEach(async () => {
    await fs.rm(home, { recursive: true, force: true });
  });

  describe('AC2(a) — the ten credential files never reach restic', () => {
    it('leaves out every name in CREDENTIAL_EXCLUSIONS', async () => {
      for (const relative of CREDENTIAL_EXCLUSIONS) {
        await write(path.join(home, ...relative.split('/')), '{"secret":"yes"}');
      }

      const { targetPaths } = await plan();

      // Asserted against the CONSTANT, not a hand-written list — a fixture that drifted away
      // from the constant would pass while the real exclusion had a hole.
      expect(CREDENTIAL_EXCLUSIONS).toHaveLength(10);
      for (const relative of CREDENTIAL_EXCLUSIONS) {
        const absolute = path.join(home, ...relative.split('/'));
        expect(listed(targetPaths, absolute)).toBe(false);
      }
      // Lower bound: an empty plan would satisfy the loop above trivially.
      expect(targetPaths.length).toBeGreaterThan(0);
    });

    it('does not let a case-shifted name slip past on Windows', async () => {
      await write(path.join(roots.globalConfigDir, 'Config.json'), '{"secret":"yes"}');
      await write(path.join(roots.globalConfigDir, 'ACCOUNTS.JSON'), '{"secret":"yes"}');

      const { targetPaths, report } = await plan();

      if (isWindows) {
        // The filesystem treats these as the credential files, so the plan must too.
        expect(listed(targetPaths, 'Config.json')).toBe(false);
        expect(listed(targetPaths, 'ACCOUNTS.JSON')).toBe(false);
        expect(report.unclassified.map((e) => e.name)).not.toContain('Config.json');
      } else {
        // On POSIX these are genuinely different files, and fail-closed reports them.
        expect(listed(targetPaths, 'Config.json')).toBe(false);
        expect(report.unclassified.map((e) => e.name)).toContain('Config.json');
      }
    });
  });

  describe('AC2(b) — field-level redaction', () => {
    it('replaces the original preferences.json with a staged copy', async () => {
      await write(
        path.join(roots.globalConfigDir, 'preferences.json'),
        JSON.stringify({ language: 'ko', telegram: { botToken: 'SECRET-TOKEN', chatId: '1' } }),
      );

      const { targetPaths, redactionJobs } = await plan();

      // The original is never handed to restic — that is what makes a redaction bug
      // un-leakable rather than merely unlikely.
      expect(listed(targetPaths, path.join(roots.globalConfigDir, 'preferences.json'))).toBe(false);
      expect(redactionJobs).toHaveLength(1);
      expect(redactionJobs[0]!.sourcePath).toBe(path.join(roots.globalConfigDir, 'preferences.json'));
      expect(redactionJobs[0]!.stagingPath).toBe(path.join(roots.stagingDir, 'preferences.json'));
      expect(redactionJobs[0]!.fields).toEqual(['telegram.botToken']);
      // The staging dir is outside BOTH config roots, so it never classifies itself. Compared
      // with a trailing separator on purpose: `.hammoc-backup-staging` string-starts-with
      // `.hammoc`, so a naive prefix test would call a sibling a child.
      expect(roots.stagingDir.startsWith(roots.globalConfigDir + path.sep)).toBe(false);
      expect(roots.stagingDir).not.toBe(roots.globalConfigDir);
      // And it is genuinely not inside the config root — the entry listing never sees it.
      expect(await fs.readdir(roots.globalConfigDir)).not.toContain('.hammoc-backup-staging');
    });

    it('produces no redaction job when the original is absent', async () => {
      const { redactionJobs } = await plan();
      expect(redactionJobs).toEqual([]);
    });
  });

  describe('AC2(c) — unclassified entries are left out and reported', () => {
    it('reports an unknown global entry instead of backing it up', async () => {
      await write(path.join(roots.globalConfigDir, 'mystery.json'), '{"who":"knows"}');

      const { targetPaths, report } = await plan();

      expect(listed(targetPaths, 'mystery.json')).toBe(false);
      expect(report.unclassified).toContainEqual({
        scope: 'global',
        rootPath: roots.globalConfigDir,
        name: 'mystery.json',
      });
    });

    it('skips the SFTP pin folder silently — regenerated per connection, neither backed up nor reported', async () => {
      await write(path.join(roots.globalConfigDir, 'nas-known-hosts', 'a1b2c3'), '[nas]:22 ssh-ed25519 AAAA\n');

      const { targetPaths, report } = await plan();

      expect(listed(targetPaths, 'nas-known-hosts')).toBe(false);
      expect(report.unclassified.map((e) => e.name)).not.toContain('nas-known-hosts');
      expect(report.ignored.map((e) => e.name)).not.toContain('nas-known-hosts');
    });

    it('skips the managed executables folder silently — restic, rclone and codex are re-downloaded on demand (Story BS-41)', async () => {
      await write(path.join(roots.globalConfigDir, 'bin', 'restic.exe'), 'binary');
      await write(path.join(roots.globalConfigDir, 'bin', 'codex', '0.159.3', 'vendor', 'x', 'bin', 'codex.exe'), 'binary');

      const { targetPaths, report } = await plan();

      expect(listed(targetPaths, 'bin')).toBe(false);
      expect(report.unclassified.map((e) => e.name)).not.toContain('bin');
      expect(report.ignored.map((e) => e.name)).not.toContain('bin');
    });

    // RU-13.4 v2 #21: a fresh install must not report Hammoc's own files as unknown.
    it("reports none of Hammoc's own files on a fresh install", async () => {
      await write(path.join(roots.globalConfigDir, 'codex-skills', 'skills', 'a', 'SKILL.md'), '# a');
      await write(path.join(roots.globalConfigDir, 'server-runs.json'), '[]');
      await write(path.join(roots.globalConfigDir, 'server-engines', 'host-1-2.json'), '[]');
      await fs.mkdir(path.join(roots.globalConfigDir, 'claude-login'), { recursive: true });
      await write(path.join(projectA, '.hammoc', '.gitignore'), '*\n');

      const { targetPaths, report } = await plan();

      expect(report.unclassified).toEqual([]);
      for (const name of ['codex-skills', 'server-runs.json', 'server-engines', 'claude-login']) {
        expect(listed(targetPaths, name)).toBe(false);
      }
      expect(targetPaths).toContain(path.join(projectA, '.hammoc', '.gitignore'));
    });

    // RU-13.1 v2 #45: the running server's data-folder lock is this run's alone.
    it('keeps the data-folder lock out, unreported, even when included (RU-13.1 v2 #45)', async () => {
      await write(path.join(roots.globalConfigDir, 'server.lock'), '{"token":"t"}');

      const { targetPaths, report } = await plan({
        decisions: { global: { 'server.lock': 'include' }, project: {} },
      });

      expect(listed(targetPaths, 'server.lock')).toBe(false);
      expect(report.unclassified.map((e) => e.name)).not.toContain('server.lock');
    });

    // ISSUE-197: restored, the mark of a running round would start a backup nobody asked for.
    it('keeps the backup in-progress mark out, unreported, even when included (ISSUE-197)', async () => {
      await write(path.join(roots.globalConfigDir, 'backup-in-progress.json'), '{"trigger":"manual"}');

      const { targetPaths, report } = await plan({
        decisions: { global: { 'backup-in-progress.json': 'include' }, project: {} },
      });

      expect(listed(targetPaths, 'backup-in-progress.json')).toBe(false);
      expect(report.unclassified.map((e) => e.name)).not.toContain('backup-in-progress.json');
    });

    it('keeps the machine-local run records out even when the owner chose to include them', async () => {
      await write(path.join(roots.globalConfigDir, 'server-runs.json'), '[]');
      await write(path.join(roots.globalConfigDir, 'server-engines', 'host-1-2.json'), '[]');

      const { targetPaths } = await plan({
        decisions: { global: { 'server-runs.json': 'include', 'server-engines': 'include' }, project: {} },
      });

      expect(listed(targetPaths, 'server-runs.json')).toBe(false);
      expect(listed(targetPaths, 'server-engines')).toBe(false);
    });

    // RU-13.4 v2 new-A (owner: never back up): restored, the reservation ledger re-fires what
    // already fired and a runner checkpoint revives a finished instance.
    it('keeps the reservation ledger and runner checkpoints out, unreported, even when included (RU-13.4 v2 new-A)', async () => {
      await write(path.join(roots.globalConfigDir, 'prompt-schedule.json'), '{"entries":[]}');
      await write(path.join(roots.globalConfigDir, 'script-runner', 'instances', 'a.json'), '{}');

      const fresh = await plan();
      expect(fresh.report.unclassified).toEqual([]);
      expect(fresh.report.ignored).toEqual([]);

      const included = await plan({
        decisions: { global: { 'prompt-schedule.json': 'include', 'script-runner': 'include' }, project: {} },
      });
      for (const { targetPaths } of [fresh, included]) {
        expect(listed(targetPaths, 'prompt-schedule.json')).toBe(false);
        expect(listed(targetPaths, 'script-runner')).toBe(false);
      }
    });

    it('backs up the representative residence whole, without reporting it (Story 60.1)', async () => {
      const residence = path.join(roots.globalConfigDir, 'representative');
      await write(path.join(residence, 'NOTE.md'), '# note');
      await write(path.join(residence, '.hammoc', 'settings.json'));

      const { targetPaths, report } = await plan();

      expect(targetPaths).toContain(residence);
      expect(report.unclassified).toEqual([]);
    });

    it('backs up the guarded baseline whole, without reporting it (Story 62.2)', async () => {
      const guarded = path.join(roots.globalConfigDir, 'guarded');
      await write(path.join(guarded, 'D--repo-app', 'settings.json'), '{}');

      const { targetPaths, report } = await plan();

      expect(targetPaths).toContain(guarded);
      expect(report.unclassified).toEqual([]);
    });

    it('reports an unknown project entry the same way', async () => {
      await write(path.join(projectA, '.hammoc', 'unknown-thing', 'x.txt'), 'x');

      const { targetPaths, report } = await plan();

      expect(listed(targetPaths, 'unknown-thing')).toBe(false);
      expect(report.unclassified).toContainEqual({
        scope: 'project',
        rootPath: path.join(projectA, '.hammoc'),
        name: 'unknown-thing',
      });
    });

    it('classifies containers whole, so a growing directory never fires the report', async () => {
      // snippets/ gains a file per snippet, uploads/ per attachment. Recursive classification
      // would fire on every ordinary day and train the owner to ignore the report.
      await write(path.join(roots.globalConfigDir, 'snippets', 'a.md'), 'a');
      await write(path.join(roots.globalConfigDir, 'snippets', 'b.md'), 'b');
      await write(path.join(projectA, '.hammoc', 'uploads', 'pic.png'), 'x');

      const { targetPaths, report } = await plan();

      expect(report.unclassified).toEqual([]);
      expect(listed(targetPaths, path.join(roots.globalConfigDir, 'snippets'))).toBe(true);
      expect(listed(targetPaths, path.join(projectA, '.hammoc', 'uploads'))).toBe(true);
      // The container is listed once, not once per file.
      expect(targetPaths.filter((t) => t.endsWith(`${path.sep}snippets`))).toHaveLength(1);
    });
  });

  describe('owner decisions', () => {
    it('include adds the entry, ignore removes it from the report', async () => {
      await write(path.join(roots.globalConfigDir, 'mystery.json'), '{}');

      const included = await plan({ decisions: { global: { 'mystery.json': 'include' }, project: {} } });
      expect(listed(included.targetPaths, 'mystery.json')).toBe(true);
      expect(included.report.unclassified).toEqual([]);

      const ignored = await plan({ decisions: { global: { 'mystery.json': 'ignore' }, project: {} } });
      expect(listed(ignored.targetPaths, 'mystery.json')).toBe(false);
      expect(ignored.report.unclassified).toEqual([]);
      // Reported once under `ignored` rather than forever under `unclassified` — without this
      // the report desensitizes and stops being read.
      expect(ignored.report.ignored.map((e) => e.name)).toEqual(['mystery.json']);
    });

    it('an include on a credential file cannot overturn the constant', async () => {
      await write(path.join(roots.globalConfigDir, 'config.json'), '{"secret":"yes"}');

      // Refused at the write path…
      expect(assertClassifiableName('global', 'config.json')).toEqual({
        ok: false,
        reason: 'protected-entry',
      });
      // …and inert even if one were somehow persisted. Hard constraint 4 must not reduce to a
      // settings toggle, so the plan checks the constants before any owner decision.
      const forced = await plan({ decisions: { global: { 'config.json': 'include' }, project: {} } });
      expect(listed(forced.targetPaths, 'config.json')).toBe(false);
    });

    it('refuses names that are not a single top-level entry', async () => {
      for (const bad of ['', '.', '..', 'a/b', 'a\\b', '../escape']) {
        expect(assertClassifiableName('global', bad)).toEqual({ ok: false, reason: 'invalid-name' });
      }
      expect(assertClassifiableName('global', 'mystery.json')).toEqual({ ok: true });
      // Project scope owns no constants, so an ordinary name is always classifiable there.
      expect(assertClassifiableName('project', 'config.json')).toEqual({ ok: true });
    });

    it('a project decision applies to every project', async () => {
      const projectB = path.join(home, 'projects', 'beta');
      roots.projectConfigDirs = [path.join(projectA, '.hammoc'), path.join(projectB, '.hammoc')];
      await write(path.join(projectA, '.hammoc', 'new-feature.json'), '{}');
      await write(path.join(projectB, '.hammoc', 'new-feature.json'), '{}');

      const { targetPaths } = await plan({
        decisions: { global: {}, project: { 'new-feature.json': 'include' } },
      });

      expect(listed(targetPaths, path.join(projectA, '.hammoc', 'new-feature.json'))).toBe(true);
      expect(listed(targetPaths, path.join(projectB, '.hammoc', 'new-feature.json'))).toBe(true);
    });
  });

  describe('roots', () => {
    it('a project registered at the home directory is judged once, under global rules', async () => {
      // `<project>/.hammoc` is then literally `~/.hammoc`. Judging it again under project rules
      // would report config.json and friends as unclassified every single round.
      roots.projectConfigDirs = [roots.globalConfigDir];
      await write(path.join(roots.globalConfigDir, 'config.json'), '{"secret":"yes"}');

      const { report, targetPaths } = await plan();

      expect(report.unclassified).toEqual([]);
      expect(listed(targetPaths, 'config.json')).toBe(false);
      expect(targetPaths.filter((t) => t.endsWith(`${path.sep}backup.json`))).toHaveLength(1);
    });

    // RU-13.4 v2 #31: that folder also holds the home project's own state — the one pass must
    // back it up, not report Hammoc's own files as unclassified and leave them out.
    const HOME_PROJECT_STATE = [
      '.gitignore',
      'settings.json',
      'session-names.json',
      path.join('prompt-history', 'h.json'),
      path.join('uploads', 'a.png'),
    ];

    it('backs up the home project state in the folded pass, credentials still out', async () => {
      roots.projectConfigDirs = [roots.globalConfigDir];
      for (const relative of HOME_PROJECT_STATE) {
        await write(path.join(roots.globalConfigDir, relative));
      }
      await write(path.join(roots.globalConfigDir, 'config.json'), '{"secret":"yes"}');
      await write(path.join(roots.globalConfigDir, 'server-runs.json'));

      const { report, targetPaths } = await plan();

      for (const name of ['.gitignore', 'settings.json', 'session-names.json', 'prompt-history', 'uploads']) {
        expect(targetPaths).toContain(path.join(roots.globalConfigDir, name));
      }
      expect(report.unclassified).toEqual([]);
      expect(listed(targetPaths, 'config.json')).toBe(false);
      expect(listed(targetPaths, 'server-runs.json')).toBe(false);
      expect(targetPaths.filter((t) => t.endsWith(`${path.sep}backup.json`))).toHaveLength(1);
    });

    it('widens the global pass only when the home directory is a project', async () => {
      // projectConfigDirs stays [alpha] — no home project, so a project-only name at the
      // global root is still unknown there.
      await write(path.join(roots.globalConfigDir, 'settings.json'));

      const { report, targetPaths } = await plan();

      expect(targetPaths).not.toContain(path.join(roots.globalConfigDir, 'settings.json'));
      expect(report.unclassified).toContainEqual({
        scope: 'global',
        rootPath: roots.globalConfigDir,
        name: 'settings.json',
      });
    });

    it('ignores case when folding the duplicate root on Windows', async () => {
      roots.projectConfigDirs = [roots.globalConfigDir.toUpperCase()];
      await write(path.join(roots.globalConfigDir, 'config.json'), '{"secret":"yes"}');
      await write(path.join(roots.globalConfigDir, 'session-names.json'));

      const { report, targetPaths } = await plan();

      if (isWindows) {
        expect(report.unclassified).toEqual([]);
        expect(targetPaths).toContain(path.join(roots.globalConfigDir, 'session-names.json'));
      }
    });

    it('skips absent roots quietly instead of listing a path restic cannot read', async () => {
      // A listed path that does not exist makes restic exit 3 — the whole round would report
      // "partial failure" forever on a machine without Codex (measured, spike §0.2).
      await fs.rm(roots.codexSessionsDir, { recursive: true, force: true });
      roots.projectConfigDirs = [path.join(home, 'projects', 'never-existed', '.hammoc')];

      const { targetPaths } = await plan();

      expect(listed(targetPaths, roots.codexSessionsDir)).toBe(false);
      expect(listed(targetPaths, 'never-existed')).toBe(false);
      for (const target of targetPaths) {
        await expect(fs.stat(target)).resolves.toBeTruthy();
      }
    });

    it('honours the file-history opt-in, which is off by default', async () => {
      await write(path.join(roots.claudeFileHistoryDir, 'rev', 'a.txt'), 'x');

      expect(listed((await plan()).targetPaths, 'file-history')).toBe(false);
      expect(listed((await plan({ includeFileHistory: true })).targetPaths, 'file-history')).toBe(true);
    });
  });

  describe('AC5 — sqlite exclusion is anchored to one root', () => {
    it('emits no bare pattern', async () => {
      const { excludePatterns } = await plan();

      // Story 66.2: plus the one history-cache pattern, anchored to the Claude records root.
      expect(excludePatterns).toHaveLength(SQLITE_EXCLUDE_EXTENSIONS.length + 1);
      for (const pattern of excludePatterns) {
        // A bare `*.db` also matches an owner's .db attachment under <project>/.hammoc/uploads
        // and silently drops it — a data-loss feature inside a data-loss-prevention feature.
        expect(pattern.startsWith('*')).toBe(false);
        expect(pattern.startsWith(roots.codexSessionsDir) || pattern.startsWith(roots.claudeProjectsDir)).toBe(true);
      }
    });

    it('covers the whole sqlite family', () => {
      const patterns = buildSqliteExcludePatterns('C:/codex/sessions');
      for (const ext of ['sqlite', 'sqlite-wal', 'sqlite-shm', 'sqlite-journal', 'db', 'db-wal', 'db-shm', 'db-journal']) {
        expect(patterns.some((p) => p.endsWith(`.${ext}`))).toBe(true);
      }
    });
  });

  describe('Story 66.2 — the history caches stay out, anchored to the Claude records root', () => {
    /**
     * restic's exclude rule as documented: a pattern is compared component by component (`*`
     * stays inside one component, `**` spans any number), and a folder that matches takes
     * everything under it along.
     */
    const excludedBy = (patterns: string[], file: string): boolean => {
      const parts = (p: string) => p.split(/[\\/]+/).filter(Boolean).map((s) => (isWindows ? s.toLowerCase() : s));
      const glob = (pattern: string, name: string) =>
        new RegExp(`^${pattern.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^\\\\/]*')}$`).test(name);
      const match = (pattern: string[], target: string[]): boolean => {
        if (pattern.length === 0) return true; // matched a folder `target` lies under
        if (pattern[0] === '**') return Array.from({ length: target.length + 1 }, (_, i) => i).some((i) => match(pattern.slice(1), target.slice(i)));
        return target.length > 0 && glob(pattern[0], target[0]) && match(pattern.slice(1), target.slice(1));
      };
      return patterns.some((p) => match(parts(p), parts(file)));
    };

    it('leaves out both caches of every project folder and nothing else of it', async () => {
      const slugDir = path.join(roots.claudeProjectsDir, 'p1');
      const { targetPaths, excludePatterns } = await plan();

      expect(listed(targetPaths, roots.claudeProjectsDir)).toBe(true);
      for (const cache of ['s1.json', 's2.claude-records', 's2.claude-meta', 's2.claude-meta.tmp']) {
        expect(excludedBy(excludePatterns, path.join(slugDir, 'history-cache', cache))).toBe(true);
      }
      expect(excludedBy(excludePatterns, path.join(roots.claudeProjectsDir, 'other-slug', 'history-cache', 's.json'))).toBe(true);
      // The same slug's transcripts, images and session index are backed up as before.
      for (const kept of ['s2.jsonl', path.join('images', 's2', 'a.png'), 'sessions-index.json']) {
        expect(excludedBy(excludePatterns, path.join(slugDir, kept))).toBe(false);
      }
    });

    it('never reaches a folder of the same name under another root', async () => {
      const { excludePatterns } = await plan();

      for (const elsewhere of [
        path.join(projectA, '.hammoc', 'history-cache', 'x.json'),
        path.join(roots.codexSessionsDir, '2026', 'history-cache', 'x.json'),
        path.join(home, 'history-cache', 'x.json'),
        // Deeper inside a project folder: not the cache folder either.
        path.join(roots.claudeProjectsDir, 'p1', 'sub', 'history-cache', 'x.json'),
      ]) {
        expect(excludedBy(excludePatterns, elsewhere)).toBe(false);
      }
      expect(buildHistoryCacheExcludePatterns(`${roots.claudeProjectsDir}${path.sep}`)).toEqual([
        path.join(roots.claudeProjectsDir, '*', 'history-cache'),
      ]);
    });

    it('keeps the sqlite patterns as they were', async () => {
      const { excludePatterns } = await plan();

      expect(excludePatterns.slice(0, SQLITE_EXCLUDE_EXTENSIONS.length)).toEqual(buildSqliteExcludePatterns(roots.codexSessionsDir));
      expect(excludedBy(excludePatterns, path.join(roots.codexSessionsDir, '2026', 'state.sqlite'))).toBe(true);
      expect(excludedBy(excludePatterns, path.join(projectA, '.hammoc', 'uploads', 'owner.db'))).toBe(false);
    });
  });

  describe('plan report serialization (49.4 reads this out of the snapshot)', () => {
    it('is byte-identical for the same plan', async () => {
      await write(path.join(roots.globalConfigDir, 'zeta.json'), '{}');
      await write(path.join(roots.globalConfigDir, 'alpha.json'), '{}');

      const first = serializePlanReport((await plan()).report);
      const second = serializePlanReport((await plan()).report);

      // Story 49.5 diffs consecutive snapshots. A report that re-serializes differently would
      // register as drift on every single round and drown the real signal.
      expect(first).toBe(second);
      // Sorted, so directory-listing order cannot change the bytes either.
      const parsed = JSON.parse(first) as { unclassified: Array<{ name: string }> };
      expect(parsed.unclassified.map((e) => e.name)).toEqual(['alpha.json', 'zeta.json']);
    });

    it('carries names and paths but never a value', async () => {
      await write(path.join(roots.globalConfigDir, 'mystery.json'), '{"token":"SECRET-VALUE"}');

      const body = serializePlanReport((await plan()).report);

      expect(body).toContain('mystery.json');
      expect(body).not.toContain('SECRET-VALUE');
    });

    it('records blocked dot-paths without their values', () => {
      const body = serializePlanReport({
        unclassified: [],
        ignored: [],
        redactionBlocked: { paths: ['telegram.botToken'] },
        redactionSkipped: { files: ['C:/home/.hammoc/preferences.json'] },
      });
      expect(JSON.parse(body)).toEqual({
        unclassified: [],
        ignored: [],
        redactionBlocked: { paths: ['telegram.botToken'] },
        redactionSkipped: { files: ['C:/home/.hammoc/preferences.json'] },
      });
    });
  });

  describe('the constants are the audit result', () => {
    it('global and project entry lists match the Task 2.1 audit', () => {
      // These lists came from an exhaustive sweep of every code path writing under the backup
      // roots (spike 49.2, "분류표 재확인"). Pinned here so a casual addition has to be deliberate.
      expect([...GLOBAL_BACKUP_ENTRIES]).toEqual([
        'backup.json',
        'queue-templates.json',
        'snippets',
        'chain-failures',
        'methodology-archive',
        'observability',
        'docs',
        'representative', // Story 60.1: the representative agent's residence
        'last-turn-errors', // the error card each session's latest turn ended on
        'session-handoffs', // SR-D v2 #5: where the engine fallback sent a conversation's failed messages
        'stopped-turns', // RU-08 v2 #43: the turns a person stopped — their card and unrecorded text
        'guarded', // Story 62.2: the accepted values of each project's protected files
        'g2.json', // ISSUE-193: the G2 accessory's settings (its secrets file is excluded)
        'project-archives', // ISSUE-195: archived projects — the only copy of their folder and records
      ]);
      expect([...PROJECT_BACKUP_ENTRIES]).toEqual([
        'settings.json',
        'session-names.json',
        'pinned-sessions.json',
        'unread-sessions.json',
        'unread-details.json', // Story 63.2: the Hami news sidecar
        'session-origins.json', // the dashboard action each button-started conversation was started for
        'session-permissions.json',
        'prompt-history',
        'queue-templates.json',
        'snippets',
        'context-builder.json',
        'hooks',
        'uploads',
        '.gitignore', // RU-13.4 v2 #21: Hammoc writes it, the owner may edit it
      ]);
    });
  });
});
