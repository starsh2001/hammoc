/**
 * Story 31.2: SessionStart context-builder service (Epic 31).
 *
 * Domain: the declarative `<projectRoot>/.hammoc/context-builder.json` manifest and the
 * Hammoc-managed `<projectRoot>/.claude/settings.json` `hooks.SessionStart` entry.
 *
 * Story 62.2 (Epic 62) — what runs is the manifest a person ACCEPTED:
 *   - One shared runner, `~/.hammoc/bin/context-builder-runner.mjs`, replaces the script that
 *     used to be generated into each project (`.hammoc/hooks/context-builder.mjs`). The code
 *     was identical everywhere; only the project root and the manifest differed, and a file
 *     inside the project is one its conversations can edit — while the engine runs it outside
 *     any sandbox. The runner is written from Hammoc's own bundle (`ensureRunner`).
 *   - The runner reads the accepted manifest from the guarded baseline
 *     (`~/.hammoc/guarded/<slug>/context-builder.json`), never the project's file. Hammoc's
 *     own saves (this panel, the MCP tools, the residence service) record what they write as
 *     accepted; a hand edit of the file waits until a person accepts or discards it on the
 *     panel (`resolveExternalChange`). Until then the last accepted manifest keeps running.
 *   - The entry is `node "<runner>"` — the runner takes the project from the engine's
 *     `CLAUDE_PROJECT_DIR` (RU-10.2.2 v2 #18), so a clone or a worktree of a repository that
 *     commits `.claude/settings.json` runs for its own checkout. Claude runs it at every session start,
 *     resume, after compaction and in its prompt-less bootstraps (command list, output
 *     styles); Codex runs the same runner from the server before a new thread
 *     (`runSessionStartScript`, BS-38). All five points read the same accepted manifest, so
 *     none needs a check of its own — compaction runs inside the engine where Hammoc cannot
 *     step in, and it does not have to.
 *   - A project still holding the old entry form is rewritten to the runner form (and its old
 *     generated script removed) right before Hammoc starts Claude or Codex there
 *     (`prepareProject` — owner decision, Story 62.2 "오너 확인" 2).
 *
 * The manifest lives under `.hammoc/`, a SIBLING of `.claude/` (outside the harness
 * whitelist), so it has a dedicated canonical-path resolver
 * (`resolveContextBuilderManifestPath`) and is read/written with direct `fs`. The entry in
 * `.claude/settings.json` is patched as JSONC (comments/order preserved), guarded against an
 * external edit between read and write by the file's mtime.
 *
 * Ownership is identified purely by the command path (`isContextBuilderManagedCommand` —
 * the runner path, or the legacy script path) — no extra metadata key is written into
 * settings.json (AC1.e / AC3.a). A Hammoc-managed SessionStart group is updated in place;
 * foreign (user-authored) groups are never touched.
 */

import fs from 'fs/promises';
import path from 'path';
import { execFile } from 'child_process';
import { parse as parseJsonc } from 'jsonc-parser';
import {
  HARNESS_ERRORS,
  CONTEXT_BUILDER_RUNNER_MARKER,
  createDefaultContextBuilderManifest,
  isContextBuilderManagedCommand,
  type ContextBuilderManifest,
  type ContextBuilderReadResponse,
  type ContextBuilderGenerateResponse,
} from '@hammoc/shared';
import {
  contextBuilderScriptPathForRoot,
  getHammocHomeRoot,
  resolveContextBuilderManifestPath,
} from '../utils/harnessPaths.js';
import { createLogger } from '../utils/logger.js';
import { applyJsoncPatch } from '../utils/structuredEditor.js';
import { isEngineSkipped, skippedSettingsFile, throwEngineSkipped } from '../utils/engineJson.js';
import { detectSecretsInText } from '../utils/secretHeuristic.js';
import { normalizeContextBuilderManifest } from '../utils/contextBuilderManifest.js';
import { fileWatcherService } from './fileWatcherService.js';
import { withFileLock } from './harnessService.js';
import { contentVersion, isStaleWrite, readTextGeneration, type ExpectedVersion } from '../utils/contentVersion.js';
import { buildContextBuilderRunner, CONTEXT_BUILDER_RUNNER_FILE } from './contextBuilderScriptTemplate.js';
import {
  externalChangeStaleError,
  guardedBaselineService,
  judgeManifest,
  manifestFromText,
  overwrittenInFile,
  sameManifest,
  sameValue,
} from './guardedBaselineService.js';

const log = createLogger('contextBuilderService');

/**
 * BS-38: upper bound for one server-side script run. The managed hook entry has
 * no `timeout` of its own (Claude applies its default), so there is no repo value
 * to mirror; 30s clears the runner's whole-run budget (RU-10.2.2 v2 #22 —
 * `CONTEXT_BUILDER_RUNNER_BUDGET_MS`, which caps git and the custom commands
 * together, not each step) without holding a new Codex conversation hostage.
 */
export const CONTEXT_BUILDER_RUN_TIMEOUT_MS = 30_000;

function throwMapped(code: string, message: string, extras?: Record<string, unknown>): never {
  const err = new Error(message) as NodeJS.ErrnoException & Record<string, unknown>;
  err.code = code;
  if (extras) Object.assign(err, extras);
  throw err;
}

/** Forward-slash a path so command strings read the same cross-platform. */
function normalizeSlashes(p: string): string {
  return p.replace(/\\/g, '/');
}

/** Story 62.2: `~/.hammoc/bin/context-builder-runner.mjs` (honors the test home override). */
export function contextBuilderRunnerPath(): string {
  return path.join(getHammocHomeRoot(), 'bin', CONTEXT_BUILDER_RUNNER_FILE);
}

/**
 * RU-10.2.2 v2 #21: quote one argument of the hook command. Claude Code runs
 * hook commands in bash (Git Bash on Windows), where `$`, a backtick, `"` and
 * `\` stay live inside double quotes. A path free of them keeps the plain
 * double-quoted form (so existing entries stay byte-identical); any other path
 * is single-quoted, which bash reads literally.
 */
function quoteHookArg(value: string): string {
  if (!/["$`\\]/.test(value)) return `"${value}"`;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Story 62.2: the Hammoc-managed SessionStart command — the same for every project.
 * RU-10.2.2 v2 #18 (owner decision 2026-10-27): no project path is written into the entry.
 * The runner reads the project from `CLAUDE_PROJECT_DIR`, which Claude Code puts into the
 * environment of every hook it runs (the checkout the session runs in). The variable is read
 * by the runner, not expanded by the hook shell: Claude Code runs hooks in bash or, without
 * Git Bash on Windows, in PowerShell — where `$CLAUDE_PROJECT_DIR` is an undefined
 * variable (measured in the bundled CLI, which warns about exactly that).
 */
export function contextBuilderEntryCommand(): string {
  return `node ${quoteHookArg(normalizeSlashes(contextBuilderRunnerPath()))}`;
}

function claudeSettingsPath(projectRoot: string): string {
  return path.join(projectRoot, '.claude', 'settings.json');
}

/**
 * Read `.claude/settings.json`; missing file → empty content. `mtime` and `version` (the
 * content version of `content` — RU-15.1 v2 #3) come from one read of one file generation.
 */
async function readClaudeSettings(
  projectRoot: string,
): Promise<{ content: string; mtime: string; version: string; exists: boolean }> {
  const filePath = claudeSettingsPath(projectRoot);
  try {
    const { content, mtime } = await readTextGeneration(filePath);
    return { content, mtime, version: contentVersion(content), exists: true };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { content: '', mtime: '', version: '', exists: false };
    if (code === 'EACCES') throwMapped(HARNESS_ERRORS.HARNESS_FORBIDDEN.code, 'permission denied');
    throw err;
  }
}

type ClaudeSettingsRead = Awaited<ReturnType<typeof readClaudeSettings>>;

/**
 * Write `.claude/settings.json`, refusing when it changed since it was read (AC1.e — an
 * external edit landing between our read and write). `expected` undefined = create.
 * RU-15.1 v2 #3: `expected` names the read the patch was built on — its mtime AND the
 * content version of its text, so a write that kept the mtime (coarse-mtime volume) is
 * refused too. The check and the write run under the per-file write queue the harness
 * editors use for the same file, so a hook / plugin save cannot land between them.
 */
async function writeClaudeSettings(
  projectRoot: string,
  content: string,
  expected?: { mtime: string; version: string },
): Promise<string> {
  const filePath = claudeSettingsPath(projectRoot);
  return withFileLock(filePath, async () => {
    if (expected !== undefined) {
      const current = await readTextGeneration(filePath).catch(() => null);
      if (isStaleWrite(current ?? undefined, { expectedMtime: expected.mtime, expectedVersion: expected.version })) {
        throwMapped(HARNESS_ERRORS.HARNESS_STALE_WRITE.code, 'settings.json changed on disk', current
          ? { currentMtime: current.mtime, currentVersion: contentVersion(current.content) }
          : { currentMtime: '' });
      }
    }
    try {
      await fs.writeFile(filePath, content, 'utf-8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EACCES') throwMapped(HARNESS_ERRORS.HARNESS_FORBIDDEN.code, 'permission denied');
      throwMapped(HARNESS_ERRORS.HARNESS_WRITE_ERROR.code, 'failed to write settings.json');
    }
    fileWatcherService.noteLocalWrite(filePath);
    return (await fs.stat(filePath)).mtime.toISOString();
  });
}

interface SessionStartGroup {
  hooks?: Array<{ type?: string; command?: string }>;
}

function parseSessionStartGroups(settingsContent: string): SessionStartGroup[] {
  if (!settingsContent.trim()) return [];
  let parsed: unknown;
  try {
    parsed = parseJsonc(settingsContent);
  } catch {
    return [];
  }
  const hooks = (parsed as { hooks?: { SessionStart?: unknown } })?.hooks?.SessionStart;
  return Array.isArray(hooks) ? (hooks as SessionStartGroup[]) : [];
}

/** Index of the Hammoc-managed SessionStart group (either form), or -1 when none exists. */
function findManagedIndex(groups: SessionStartGroup[]): number {
  for (let i = 0; i < groups.length; i += 1) {
    const hookList = groups[i]?.hooks;
    if (
      Array.isArray(hookList) &&
      hookList.some((h) => typeof h?.command === 'string' && isContextBuilderManagedCommand(h.command))
    ) {
      return i;
    }
  }
  return -1;
}

/** Does the managed group still carry the pre-62.2 command (the project-local script)? */
function isLegacyGroup(group: SessionStartGroup | undefined): boolean {
  return !!group?.hooks?.some(
    (h) => typeof h?.command === 'string'
      && isContextBuilderManagedCommand(h.command)
      && !normalizeSlashes(h.command).includes(CONTEXT_BUILDER_RUNNER_MARKER),
  );
}

/**
 * RU-10.2.2 v2 #18: does the managed group still hold an entry that pins a project path
 * after this user's runner (the form written before the runner read `CLAUDE_PROJECT_DIR`,
 * double-quoted or — RU-10.2.2 v2 #21 — bash-quoted)? Such a path names the checkout the
 * entry was saved in, not the one a clone or a worktree runs in.
 */
function hasPinnedProjectEntry(group: SessionStartGroup | undefined): boolean {
  const current = contextBuilderEntryCommand();
  const prefixes = [`node "${normalizeSlashes(contextBuilderRunnerPath())}" `, `${current} `];
  return !!group?.hooks?.some(
    (h) => typeof h?.command === 'string' && prefixes.some((p) => h.command!.startsWith(p)),
  );
}

/** Indices (ascending) of the Hammoc-managed hooks inside one SessionStart group. */
function managedHookIndices(group: SessionStartGroup | undefined): number[] {
  const out: number[] = [];
  (group?.hooks ?? []).forEach((h, i) => {
    if (typeof h?.command === 'string' && isContextBuilderManagedCommand(h.command)) out.push(i);
  });
  return out;
}

async function fileExists(p: string): Promise<boolean> {
  try {
    return (await fs.stat(p)).isFile();
  } catch {
    return false;
  }
}

/**
 * The manifest file's text, mtime and content version (one generation — RU-15.1 v2 #3);
 * missing → `{ text: null, mtime: '' }` (no version).
 */
async function readManifestFile(absolutePath: string): Promise<{ text: string | null; mtime: string; version?: string }> {
  try {
    const stat = await fs.stat(absolutePath);
    if (!stat.isFile()) return { text: null, mtime: '' };
    const { content, mtime } = await readTextGeneration(absolutePath);
    return { text: content, mtime, version: contentVersion(content) };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { text: null, mtime: '' };
    if (code === 'EACCES') throwMapped(HARNESS_ERRORS.HARNESS_FORBIDDEN.code, 'permission denied');
    throw err;
  }
}

class ContextBuilderService {
  /** Per-project lock around the manifest file + its guarded record. */
  private manifestLocks = new Map<string, Promise<void>>();
  private preparing = new Map<string, Promise<void>>();

  private async withManifestLock<T>(projectRoot: string, fn: () => Promise<T>): Promise<T> {
    const key = path.resolve(projectRoot);
    const prev = this.manifestLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((res) => { release = res; });
    this.manifestLocks.set(key, gate);
    try {
      await prev;
      return await fn();
    } finally {
      release();
      if (this.manifestLocks.get(key) === gate) this.manifestLocks.delete(key);
    }
  }

  /**
   * Read the manifest + artifact state. `manifest` is the ACCEPTED one — the one that runs
   * (Story 62.2); a hand edit of the file rides as `externalChange` for the panel to ask
   * about. Missing manifest → a default (disabled, empty) manifest with `mtime: ''` so the
   * panel opens empty instead of erroring. A file that is not valid JSON is still reported
   * as PARSE_ERROR (the panel offers a reset); the accepted manifest keeps running meanwhile.
   */
  async readManifest(projectSlug: string): Promise<ContextBuilderReadResponse> {
    const { resolvedRoot: projectRoot, absolutePath } = await resolveContextBuilderManifestPath(projectSlug);

    const file = await readManifestFile(absolutePath);
    const disk = manifestFromText(file.text);
    if (disk === undefined) {
      // Corrupt JSON on disk — surface as PARSE_ERROR so the client can reset rather than
      // silently dropping the user's declaration.
      throwMapped(HARNESS_ERRORS.HARNESS_PARSE_ERROR.code, 'context-builder.json is not valid JSON');
    }

    let manifest = disk ?? createDefaultContextBuilderManifest();
    let externalChange: ContextBuilderReadResponse['externalChange'];
    let guardedRecordUnreadable = false;
    let guardedRecordHeldByMove = false;
    if (await guardedBaselineService.ensure(projectRoot)) {
      const judged = await this.judgeAndRecord(projectRoot, absolutePath);
      manifest = judged.accepted ?? createDefaultContextBuilderManifest();
      if (judged.pending) externalChange = { manifest: judged.pending.value, detectedAt: judged.pending.detectedAt };
      guardedRecordUnreadable = judged.unreadable;
      // RU-09.1.1 v2 #71: held by an unfinished move — undone or settled, not restored from a backup.
      guardedRecordHeldByMove = judged.unreadable && (await guardedBaselineService.heldByMove(projectRoot));
    }

    const scriptExists = await fileExists(contextBuilderRunnerPath());
    const settings = await readClaudeSettings(projectRoot);
    // The engine skips a settings.json with comments or trailing commas whole — an entry
    // there runs in no Claude session, so it is not "registered" (RU-10.1.2 v2 #18).
    const skipped = settings.exists && isEngineSkipped(settings.content);
    const entryRegistered = !skipped && findManagedIndex(parseSessionStartGroups(settings.content)) >= 0;
    const engineSkipped = skipped
      ? [await skippedSettingsFile({ scope: 'project', projectSlug, relativePath: 'settings.json' }, settings)]
      : undefined;

    return {
      manifest,
      mtime: file.mtime,
      ...(file.version !== undefined ? { version: file.version } : {}),
      scriptExists,
      entryRegistered,
      ...(engineSkipped ? { engineSkipped } : {}),
      ...(externalChange ? { externalChange } : {}),
      ...(guardedRecordUnreadable ? { guardedRecordUnreadable: true as const } : {}),
      ...(guardedRecordHeldByMove ? { guardedRecordHeldByMove: true as const } : {}),
    };
  }

  /**
   * Judge the file against the accepted manifest and keep a hand edit as the waiting change.
   * The re-read happens under the manifest lock, so a save in flight is never mistaken for
   * a hand edit. A record that cannot be read or is broken runs nothing, lists nothing as
   * waiting and is not written back (`unreadable` — RU-09.1.1 v2 #7).
   */
  private async judgeAndRecord(
    projectRoot: string,
    absolutePath: string,
  ): Promise<{ accepted: ContextBuilderManifest | null; pending: { value: ContextBuilderManifest | null; detectedAt: string } | null; unreadable: boolean }> {
    const unreadable = { accepted: null, pending: null, unreadable: true };
    const quick = await guardedBaselineService.read(projectRoot, 'context-builder');
    if (!quick) return unreadable;
    const quickJudged = judgeManifest(
      manifestFromText((await readManifestFile(absolutePath)).text),
      quick,
      new Date().toISOString(),
    );
    if (!quickJudged.changed) {
      return { accepted: quickJudged.effective, pending: quickJudged.record.pending, unreadable: false };
    }
    return this.withManifestLock(projectRoot, async () => {
      const stored = await guardedBaselineService.read(projectRoot, 'context-builder');
      if (!stored) return unreadable;
      const judged = judgeManifest(
        manifestFromText((await readManifestFile(absolutePath)).text),
        stored,
        new Date().toISOString(),
      );
      if (judged.changed) {
        try {
          await guardedBaselineService.write(projectRoot, 'context-builder', judged.record);
          log.warn(`[GUARD] context-builder manifest changed outside Hammoc — the accepted manifest keeps running: ${projectRoot}`);
        } catch (err) {
          log.warn(`[GUARD] could not record the waiting manifest change for ${projectRoot}: ${String(err)}`);
        }
      }
      return { accepted: judged.effective, pending: judged.record.pending, unreadable: false };
    });
  }

  /**
   * Persist the manifest then refresh its artifacts. When `manifest.enabled` is false this
   * is equivalent to `disable` (the managed entry is removed). Returns the new manifest
   * mtime + the runner location + any non-blocking secret warnings (AC5.c). The written
   * manifest becomes the accepted one (a Hammoc save — Story 62.2); a hand edit it overwrote
   * stays waiting. `expectedVersion` (RU-15.1 v2 #3) refuses the write when the file's
   * content changed since the caller read it, even at the same mtime.
   */
  async writeManifest(
    projectSlug: string,
    input: unknown,
    expectedMtime?: string,
    expectedVersion?: string,
  ): Promise<ContextBuilderGenerateResponse> {
    const manifest = normalizeContextBuilderManifest(input);

    // AC5.c — scan acknowledged command strings; NON-BLOCKING notice only.
    const secretWarningCommandIndices: number[] = [];
    manifest.customCommands.forEach((cc, idx) => {
      if (cc.acknowledged && detectSecretsInText(cc.command).matched) {
        secretWarningCommandIndices.push(idx);
      }
    });

    const { resolvedRoot: projectRoot, absolutePath } = await resolveContextBuilderManifestPath(projectSlug);
    const guarded = await guardedBaselineService.ensure(projectRoot);
    // RU-10.2.2 v2 #20: the manifest and the entry it implies change as one unit —
    // a concurrent disable can no longer remove the entry this save just registered.
    return this.withManifestLock(projectRoot, async () => {
      // An enabled manifest needs its entry in a settings.json the engine reads — refused
      // before anything is saved, so the manifest never says "on" with no entry (RU-10.1.2 v2 #18).
      // That read is the one the entry is then patched on — a write landing after it is a STALE_WRITE.
      const settings = manifest.enabled ? await readClaudeSettings(projectRoot) : undefined;
      if (settings?.exists && isEngineSkipped(settings.content)) throwEngineSkipped('.claude/settings.json');
      const { mtime, version } = await this.persistManifestLocked(projectRoot, absolutePath, manifest, guarded, {
        ...(expectedMtime !== undefined ? { expectedMtime } : {}),
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
      });

      if (!manifest.enabled) {
        const settingsMtime = await this.removeEntryAndScript(projectRoot);
        return { mtime, version, scriptPath: '', settingsMtime, secretWarningCommandIndices };
      }

      const { scriptPath, settingsMtime } = await this.generate(projectRoot, settings);
      return { mtime, version, scriptPath, settingsMtime, secretWarningCommandIndices };
    });
  }

  /**
   * AC1.f — disable: retain the declaration (`enabled: false`) but remove the
   * Hammoc-managed SessionStart entry (other entries preserved). Built on the ACCEPTED
   * manifest, so a hand edit of the file is never baked in (Story 62.2 decision 5 ⑴).
   */
  async disable(
    projectSlug: string,
    expectedMtime?: string,
    expectedVersion?: string,
  ): Promise<{ mtime: string; version: string }> {
    const current = await this.readManifest(projectSlug);
    const manifest: ContextBuilderManifest = { ...current.manifest, enabled: false };
    const { resolvedRoot: projectRoot, absolutePath } = await resolveContextBuilderManifestPath(projectSlug);
    const guarded = await guardedBaselineService.ensure(projectRoot);
    // Without a caller guard the file must still be the one read above — mtime and
    // content version (RU-15.1 v2 #3).
    const mtimeGuard = expectedMtime ?? (current.mtime || undefined);
    const versionGuard = expectedVersion ?? (current.mtime ? current.version : undefined);
    return this.withManifestLock(projectRoot, async () => {
      const written = await this.persistManifestLocked(projectRoot, absolutePath, manifest, guarded, {
        ...(mtimeGuard !== undefined ? { expectedMtime: mtimeGuard } : {}),
        ...(versionGuard !== undefined ? { expectedVersion: versionGuard } : {}),
      });
      await this.removeEntryAndScript(projectRoot);
      return written;
    });
  }

  /**
   * Story 62.2: a person's answer, on the context-builder panel, to a manifest changed
   * outside Hammoc. accept = the file's manifest becomes the accepted one (the runner uses it
   * from the next session start); discard = the file goes back to the accepted manifest (or
   * is removed when none was accepted). The managed entry follows the accepted manifest.
   * `expected` is the waiting manifest the panel showed (`null` = deleted); when another one
   * waits now, nothing is answered (EXTERNAL_CHANGE_STALE) and the panel shows the new one.
   */
  async resolveExternalChange(
    projectSlug: string,
    action: 'accept' | 'discard',
    expected: unknown,
  ): Promise<ContextBuilderReadResponse> {
    const { resolvedRoot: projectRoot, absolutePath } = await resolveContextBuilderManifestPath(projectSlug);
    // Record what the file holds right now, so a manifest rewritten since the panel showed it
    // is seen below and refused rather than answered unseen.
    if (await guardedBaselineService.ensure(projectRoot)) await this.judgeAndRecord(projectRoot, absolutePath);
    const shown = expected === null ? null : normalizeContextBuilderManifest(expected);

    await this.withManifestLock(projectRoot, async () => {
      const record = await guardedBaselineService.read(projectRoot, 'context-builder');
      if (!record) throw new Error('the guarded context-builder record could not be read');
      if (!record.pending || !sameValue(record.pending.value, shown)) throw externalChangeStaleError();
      const next = action === 'accept' ? record.pending.value : record.accepted;
      // An answer that leaves the builder on needs its entry in a settings.json the engine
      // reads — refused before the file or the record is written, as a save is; the change
      // keeps waiting (RU-10.1.2 v2 verify12). The entry is then patched on this same read.
      const settings = next?.enabled ? await readClaudeSettings(projectRoot) : undefined;
      if (settings?.exists && isEngineSkipped(settings.content)) throwEngineSkipped('.claude/settings.json');
      if (next) {
        await this.writeManifestFile(absolutePath, next);
      } else {
        try {
          await fs.unlink(absolutePath);
          fileWatcherService.noteLocalWrite(absolutePath);
        } catch { /* already gone */ }
      }
      await guardedBaselineService.write(projectRoot, 'context-builder', { version: 1, accepted: next, pending: null });
      log.info(`[GUARD] a person ${action === 'accept' ? 'accepted' : 'discarded'} the context-builder manifest change: ${projectRoot}`);
      // RU-10.2.2 v2 #20: the entry follows the accepted manifest inside the same lock.
      if (next?.enabled) await this.generate(projectRoot, settings);
      else await this.removeEntryAndScript(projectRoot);
    });

    return this.readManifest(projectSlug);
  }

  /**
   * Story 62.2: get a project ready before Hammoc starts Claude (SDK conversation, CLI
   * spawn, command-list and output-style bootstraps) or a new Codex thread there — the
   * runner in place, the baseline adopted, and a pre-62.2 managed entry — or one still
   * pinning a project path (RU-10.2.2 v2 #18) — rewritten to the current runner form, with
   * an old generated script removed. Best-effort: a failure is logged and
   * never blocks the conversation (the entry's injection is additive).
   */
  async prepareProject(projectRoot: string): Promise<void> {
    const key = path.resolve(projectRoot);
    let inFlight = this.preparing.get(key);
    if (!inFlight) {
      inFlight = this.prepareUnlocked(projectRoot).finally(() => this.preparing.delete(key));
      this.preparing.set(key, inFlight);
    }
    return inFlight;
  }

  private async prepareUnlocked(projectRoot: string): Promise<void> {
    try {
      await this.ensureRunner();
      await guardedBaselineService.ensure(projectRoot);
      // Under the manifest lock, so a save or disable in flight is never undone by a
      // rewrite built on the settings it was about to change (RU-10.2.2 v2 #20).
      await this.withManifestLock(projectRoot, async () => {
        const { content } = await readClaudeSettings(projectRoot);
        const groups = parseSessionStartGroups(content);
        const managed = groups[findManagedIndex(groups)];
        const legacy = isLegacyGroup(managed);
        if (!legacy && !hasPinnedProjectEntry(managed)) return;
        await this.registerEntry(projectRoot);
        await this.removeLegacyScript(projectRoot);
        log.info(legacy
          ? `moved the context-builder SessionStart entry of ${projectRoot} to the shared runner`
          : `dropped the pinned project path from the context-builder SessionStart entry of ${projectRoot}`);
      });
    } catch (err) {
      log.warn(`context-builder preparation failed for ${projectRoot}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Story 62.2: write the shared runner from Hammoc's bundle when it is missing or differs
   * (a Hammoc update reaches every project at once). Returns its path.
   */
  async ensureRunner(): Promise<string> {
    const target = contextBuilderRunnerPath();
    const text = buildContextBuilderRunner();
    try {
      if ((await fs.readFile(target, 'utf-8')) === text) return target;
    } catch { /* missing — write it */ }
    await fs.mkdir(path.dirname(target), { recursive: true });
    const tmp = `${target}.tmp.${process.pid}.${Date.now()}`;
    try {
      await fs.writeFile(tmp, text, 'utf-8');
      await fs.rename(tmp, target);
    } catch (err) {
      await fs.unlink(tmp).catch(() => { /* never written */ });
      throw err;
    }
    return target;
  }

  // -------------------------------------------------------------------------
  // internals
  // -------------------------------------------------------------------------

  /**
   * Write the manifest file and record it as accepted. The caller holds the manifest lock.
   * A hand edit the write overwrites is first kept as the waiting change (Story 62.2
   * decision 5 ⑴).
   */
  private async persistManifestLocked(
    projectRoot: string,
    absolutePath: string,
    manifest: ContextBuilderManifest,
    guarded: boolean,
    expected: ExpectedVersion = {},
  ): Promise<{ mtime: string; version: string }> {
    const stored = guarded ? await guardedBaselineService.read(projectRoot, 'context-builder') : null;
    const before = stored
      ? judgeManifest(manifestFromText((await readManifestFile(absolutePath)).text), stored, new Date().toISOString()).record
      : null;
    const written = await this.writeManifestFile(absolutePath, manifest, expected);
    if (before) {
      // A hand edit kept waiting was just written over (RU-09.1.1 v2 #89).
      const pending = before.pending && !sameManifest(before.pending.value, manifest) ? overwrittenInFile(before.pending) : null;
      await guardedBaselineService.write(projectRoot, 'context-builder', { version: 1, accepted: manifest, pending });
    }
    return written;
  }

  /**
   * STALE_WRITE-guarded write of the manifest JSON via direct fs. The caller holds the
   * manifest lock. `expected`: what the caller last read — the mtime and (RU-15.1 v2 #3) the
   * content version, which also catches a hand edit that kept the mtime. Returns the new
   * mtime and the version of the text written.
   */
  private async writeManifestFile(
    absolutePath: string,
    manifest: ContextBuilderManifest,
    expected: ExpectedVersion = {},
  ): Promise<{ mtime: string; version: string }> {
    const { expectedMtime, expectedVersion } = expected;
    if (expectedMtime !== undefined || expectedVersion !== undefined) {
      try {
        const existing = await readTextGeneration(absolutePath);
        if (isStaleWrite(existing, expected)) {
          throwMapped(HARNESS_ERRORS.HARNESS_STALE_WRITE.code, 'manifest changed on disk', {
            currentMtime: existing.mtime,
            currentVersion: contentVersion(existing.content),
          });
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') {
          // expectedMtime '' (the empty-state default) means "create" — only a
          // non-empty expectedMtime (or a content version) against a missing file is a real stale.
          if ((expectedMtime !== undefined && expectedMtime !== '') || expectedVersion !== undefined) {
            throwMapped(HARNESS_ERRORS.HARNESS_STALE_WRITE.code, 'manifest missing on disk', { currentMtime: '' });
          }
        } else if (code === HARNESS_ERRORS.HARNESS_STALE_WRITE.code) {
          throw error;
        } else if (code === 'EACCES') {
          throwMapped(HARNESS_ERRORS.HARNESS_FORBIDDEN.code, 'permission denied');
        }
      }
    }

    const text = `${JSON.stringify(manifest, null, 2)}\n`;
    await fs.mkdir(path.dirname(absolutePath), { recursive: true });
    try {
      await fs.writeFile(absolutePath, text, 'utf-8');
    } catch {
      throwMapped(HARNESS_ERRORS.HARNESS_WRITE_ERROR.code, 'failed to write manifest');
    }
    const stat = await fs.stat(absolutePath);
    fileWatcherService.noteLocalWrite(absolutePath);
    return { mtime: stat.mtime.toISOString(), version: contentVersion(text) };
  }

  /**
   * Put the shared runner in place and register/refresh the SessionStart entry pointing at
   * it; a pre-62.2 generated script left in the project is removed.
   */
  private async generate(projectRoot: string, settings?: ClaudeSettingsRead): Promise<{ scriptPath: string; settingsMtime: string }> {
    const scriptPath = await this.ensureRunner();
    const settingsMtime = await this.registerEntry(projectRoot, settings);
    await this.removeLegacyScript(projectRoot);
    return { scriptPath, settingsMtime };
  }

  /**
   * Register (or refresh) the Hammoc-managed SessionStart entry. Updates the
   * managed group in place when present; otherwise appends a new group, leaving
   * any foreign groups untouched (AC1.e). `settings`: the caller's read of
   * `.claude/settings.json` to patch, so a save reads it once.
   */
  private async registerEntry(projectRoot: string, settings?: ClaudeSettingsRead): Promise<string> {
    // Context builder is NOT BMad-gated — `.claude/` may not exist yet on a
    // fresh project. Create it so the settings.json write has a parent dir.
    await fs.mkdir(path.join(projectRoot, '.claude'), { recursive: true });

    const { content, mtime, version, exists } = settings ?? (await readClaudeSettings(projectRoot));
    const command = contextBuilderEntryCommand();
    const group = { hooks: [{ type: 'command', command }] };

    const groups = parseSessionStartGroups(content);
    const managedIdx = findManagedIndex(groups);

    const patchOps: Array<{ path: (string | number)[]; value: unknown }> = [];
    if (managedIdx >= 0) {
      // RU-10.2.2 v2 #17: refresh only the managed hook itself — a user hook or a
      // `matcher` sharing its group stays as it is. A duplicate managed hook is dropped
      // (from the end, so the earlier indices stay valid).
      const [first, ...extra] = managedHookIndices(groups[managedIdx]);
      patchOps.push({ path: ['hooks', 'SessionStart', managedIdx, 'hooks', first], value: { type: 'command', command } });
      for (const idx of extra.reverse()) {
        patchOps.push({ path: ['hooks', 'SessionStart', managedIdx, 'hooks', idx], value: undefined });
      }
    } else if (groups.length === 0) {
      patchOps.push({ path: ['hooks', 'SessionStart'], value: [group] });
    } else {
      patchOps.push({ path: ['hooks', 'SessionStart', groups.length], value: group });
    }

    // A settings.json with comments or trailing commas is skipped by the engine whole —
    // an entry written there would never run (RU-10.1.2 v2 #18).
    if (exists && isEngineSkipped(content)) throwEngineSkipped('.claude/settings.json');
    const source = content.trim().length === 0 ? '{}' : content;
    const patched = applyJsoncPatch(source, patchOps);
    // AC1.e — guard against an external settings.json edit landing between our read and
    // write: the mtime and the version of the text the patch was built on (RU-15.1 v2 #3).
    // Omit on create (file did not exist).
    return writeClaudeSettings(projectRoot, patched, exists ? { mtime, version } : undefined);
  }

  /** Delete the pre-62.2 generated script, if it is still there (idempotent). */
  private async removeLegacyScript(projectRoot: string): Promise<void> {
    const scriptPath = contextBuilderScriptPathForRoot(projectRoot);
    try {
      await fs.unlink(scriptPath);
      fileWatcherService.noteLocalWrite(scriptPath);
    } catch {
      // already gone — fine.
    }
  }

  /**
   * Remove the Hammoc-managed SessionStart entry (preserving foreign groups) and any
   * pre-62.2 generated script. Returns the new settings.json mtime (or the
   * unchanged/empty value when settings.json does not exist). The shared runner stays —
   * other projects use it.
   */
  private async removeEntryAndScript(projectRoot: string): Promise<string> {
    await this.removeLegacyScript(projectRoot);

    const { content, mtime, version, exists } = await readClaudeSettings(projectRoot);
    if (!exists) return '';
    const groups = parseSessionStartGroups(content);
    const managedIdx = findManagedIndex(groups);
    if (managedIdx < 0) return mtime; // nothing to remove.

    // RU-10.2.2 v2 #17: when the managed group also holds user hooks, remove only the
    // managed hook(s) and keep the group (and its `matcher`). Otherwise remove the managed
    // group; if it was the only group, drop the SessionStart key entirely so we don't
    // leave an empty array behind.
    const managedGroup = groups[managedIdx];
    const managedHooks = managedHookIndices(managedGroup);
    const sharedGroup = (managedGroup?.hooks?.length ?? 0) > managedHooks.length;
    const ops: Array<{ path: (string | number)[]; value: unknown }> = sharedGroup
      ? managedHooks.reverse().map((idx) => ({ path: ['hooks', 'SessionStart', managedIdx, 'hooks', idx], value: undefined }))
      : groups.length === 1
        ? [{ path: ['hooks', 'SessionStart'], value: undefined }]
        : [{ path: ['hooks', 'SessionStart', managedIdx], value: undefined }];

    return writeClaudeSettings(projectRoot, applyJsoncPatch(content, ops), { mtime, version });
  }

  /**
   * BS-38: run the context builder the way the SessionStart hook does and return its
   * `hookSpecificOutput.additionalContext` — the Codex new-thread injection source. Story
   * 62.2: the same shared runner with the same accepted manifest Claude's entry uses, so the
   * two engines inject the same thing and a hand edit inside the project runs on neither.
   * `null` when nothing accepted is enabled or the run produced nothing; a failed run,
   * timeout or malformed output is also `null` plus a warning — injection is additive and
   * never blocks the conversation.
   */
  async runSessionStartScript(
    projectRoot: string,
    timeoutMs: number = CONTEXT_BUILDER_RUN_TIMEOUT_MS,
  ): Promise<string | null> {
    await this.prepareProject(projectRoot);
    const record = await guardedBaselineService.read(projectRoot, 'context-builder').catch(() => null);
    if (!record?.accepted?.enabled) return null;
    const runnerPath = contextBuilderRunnerPath();
    if (!(await fileExists(runnerPath))) return null;
    let stdout: string;
    try {
      stdout = await new Promise<string>((resolve, reject) => {
        execFile(
          process.execPath,
          [runnerPath, path.resolve(projectRoot)],
          { cwd: projectRoot, timeout: timeoutMs, windowsHide: true, maxBuffer: 64 * 1024 * 1024 },
          (err, out) => (err ? reject(err) : resolve(out)),
        );
      });
    } catch (err) {
      log.warn(`context builder runner failed for ${projectRoot} — injection skipped: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
    if (!stdout.trim()) return null;
    try {
      const parsed = JSON.parse(stdout) as { hookSpecificOutput?: { additionalContext?: unknown } };
      const context = parsed?.hookSpecificOutput?.additionalContext;
      if (typeof context !== 'string') throw new Error('no hookSpecificOutput.additionalContext string');
      return context.trim() ? context : null;
    } catch (err) {
      log.warn(`context builder output unreadable for ${projectRoot} — injection skipped: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }
}

export const contextBuilderService = new ContextBuilderService();
