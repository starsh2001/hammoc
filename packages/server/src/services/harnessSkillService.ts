/**
 * Story 28.2: Harness skill service.
 *
 * Combines three sources of `<root>/skills/<name>/` directories — the active
 * project, the user-scope home, and every installed plugin bundle — into a
 * single card list used by the "Harness Workbench → Skills" panel. File I/O,
 * traversal guards, STALE_WRITE detection, and binary detection are delegated
 * to `harnessService`. The plugin source enumerates from
 * `installed_plugins.json` and supports both in-tree (~/.claude/plugins/...)
 * and dev-installed (out-of-tree) install paths — the latter goes through a
 * direct `fs` read after a manual containment check so it never escapes its
 * own `installPath`.
 *
 * frontmatter parsing uses the `yaml` (eemeli) parser so the round-trip story
 * stays consistent with `structuredEditor.ts` (no `js-yaml` for harness code).
 */

import os from 'os';
import path from 'path';
import fs from 'fs/promises';
import { parseDocument } from 'yaml';
import { parse as parseJsonc, type ParseError } from 'jsonc-parser';
import {
  HARNESS_ERRORS,
  hammocQualifiedSkillName,
  type HarnessBundledDisabledSkill,
  type HarnessBundledSkillToggleRequest,
  type HarnessBundledSkillToggleResponse,
  type HarnessInstalledPluginEntry,
  type HarnessSkillBundleCounts,
  type HarnessSkillBundleEntry,
  type HarnessSkillCard,
  type HarnessSkillCopyRequest,
  type HarnessSkillCopyResponse,
  type HarnessSkillFrontmatter,
  type HarnessSkillListResponse,
  type HarnessSkillMalformedEntry,
  type HarnessSkillReadResponse,
  type HarnessSkillSource,
  type HarnessSkillSourceLocation,
  type HarnessSkillSourceScope,
  type HarnessSkillUpdateRequest,
  type HarnessSkillUpdateResponse,
} from '@hammoc/shared';
import { harnessService, assertReadVersion } from './harnessService.js';
import { loadedPluginInstallFor, loadedPluginInstalls } from '../utils/pluginLoadedInstall.js';
import { contentVersion, readTextGeneration } from '../utils/contentVersion.js';
import { withoutBom } from '../utils/textEncoding.js';
import { bundledSkillsSyncService } from './bundledSkillsSyncService.js';
import {
  assertProjectPathOnDisk,
  findLinkOutsideProject,
  getUserHarnessRoot,
  resolveProjectRoot,
} from '../utils/harnessPaths.js';
import {
  applyYamlPatchToFrontmatterBlock,
  frontmatterFieldText,
  withoutUnchangedFormKeys,
} from './utils/applyYamlFrontmatterPatch.js';
import { isBinaryFile, MAX_FILE_SIZE } from '../utils/pathUtils.js';

const BUNDLE_DIRS = ['references', 'examples', 'scripts', 'assets'] as const;

/** Maximum bundle tree depth before truncating. Prevents pathological trees. */
const BUNDLE_TREE_MAX_DEPTH = 4;

/** Priority used to pick a card's `activeScope` when multiple sources exist. */
const SCOPE_PRIORITY: Record<HarnessSkillSourceScope, number> = {
  project: 0,
  user: 1,
  plugin: 2,
};

interface InstalledPluginsFile {
  version?: number;
  plugins?: Record<string, HarnessInstalledPluginEntry[] | HarnessInstalledPluginEntry>;
}

function throwMapped(code: string, message: string, extras?: Record<string, unknown>): never {
  const err = new Error(message) as NodeJS.ErrnoException & Record<string, unknown>;
  err.code = code;
  if (extras) Object.assign(err, extras);
  throw err;
}

function isFileNotFound(err: unknown): boolean {
  return (err as NodeJS.ErrnoException)?.code === HARNESS_ERRORS.HARNESS_FILE_NOT_FOUND.code;
}

class HarnessSkillService {
  // ---- public surface ----------------------------------------------------

  /**
   * Enumerate skills across project / user / plugin sources and merge entries
   * sharing the same directory name into a single card.
   */
  async listCards(currentProjectSlug?: string): Promise<HarnessSkillListResponse> {
    const sources = new Map<string, HarnessSkillSource[]>();
    const malformed: HarnessSkillMalformedEntry[] = [];

    // Project source — only when a slug is provided.
    if (currentProjectSlug) {
      try {
        await this.enumerateProjectSkills(currentProjectSlug, sources, malformed);
      } catch (err) {
        // A missing or unresolved project is not fatal — the panel still
        // renders user/plugin cards. Re-throw any unexpected failure so the
        // controller can surface it as a 500.
        // A skills folder linked out of the project is not listed (#10).
        const code = (err as NodeJS.ErrnoException)?.code;
        if (
          code !== HARNESS_ERRORS.HARNESS_ROOT_MISSING.code
          && code !== HARNESS_ERRORS.HARNESS_PATH_DENIED.code
        ) {
          throw err;
        }
      }
    }

    // User source.
    await this.enumerateUserSkills(sources, malformed);

    // Plugin sources — every installed plugin bundle, regardless of enabled state.
    await this.enumeratePluginSkills(sources, malformed, currentProjectSlug);

    const cards: HarnessSkillCard[] = [];
    for (const [name, entries] of sources) {
      // Sort sources by priority so `sources[0]` is the active one.
      entries.sort((a, b) => SCOPE_PRIORITY[a.scope] - SCOPE_PRIORITY[b.scope]);
      const active = entries[0];
      cards.push({
        name,
        description: active.frontmatter.description,
        version: active.frontmatter.version,
        sources: entries,
        activeScope: active.scope,
      });
    }

    // Stable-sort by name so the UI never shifts cards around between loads.
    cards.sort((a, b) => a.name.localeCompare(b.name));

    // Story 40.6 (AC5): disabled bundled skills are excluded from deployment,
    // so they have no plugin source and no card — surface them from the
    // bundled SOURCE directory (same side-channel pattern as `malformed`)
    // together with the settings.json mtime the next toggle needs.
    const bundledDisabled = await this.listDisabledBundledSkills();
    const settings = await this.readUserSettingsGeneration();

    return { cards, malformed, bundledDisabled, settingsMtime: settings.mtime, settingsVersion: settings.version };
  }

  /**
   * Story 40.6 (AC5): toggle one bundled skill. Dual mechanism (probe-measured
   * — see bundledSkillsSyncService.readDisabledBundledSkillNames): writes the
   * documented `skillOverrides["hammoc:<name>"]` key into the USER
   * settings.json (JSONC round-trip, STALE_WRITE-guarded, whole-field replace
   * in one op — the enabledPlugins toggle discipline), then resyncs the bundle
   * so the deployed set mirrors the setting (the part engines actually honor
   * today). Scope is strictly bundled skills: the target must exist in the
   * bundled source (no general-purpose skillOverrides editor).
   */
  async toggleBundledSkill(
    req: HarnessBundledSkillToggleRequest,
  ): Promise<HarnessBundledSkillToggleResponse> {
    const sourceNames = await bundledSkillsSyncService.listBundledSourceSkillNames();
    if (!sourceNames.includes(req.name)) {
      throwMapped(
        HARNESS_ERRORS.HARNESS_SKILL_NOT_FOUND.code,
        `not a bundled skill: ${req.name}`,
      );
    }

    const ref = { scope: 'user' as const, relativePath: 'settings.json' };
    // Full-text read: a binary-looking settings.json (UTF-16 etc.) is refused
    // instead of being treated as empty and rewritten from scratch (#8).
    let content: string | null = null;
    let mtime = '';
    let version = '';
    try {
      const res = await harnessService.readForEdit(ref);
      content = res.content;
      mtime = res.mtime;
      version = res.version;
    } catch (err) {
      if (!isFileNotFound(err)) throw err;
    }

    // The content version catches a same-mtime external write (RU-15.1 v2 #3).
    if (
      (req.expectedMtime !== undefined && req.expectedMtime !== mtime)
      || (req.expectedVersion !== undefined && req.expectedVersion !== version)
    ) {
      throwMapped(HARNESS_ERRORS.HARNESS_STALE_WRITE.code, 'settings.json changed on disk', {
        currentMtime: mtime,
        currentVersion: version,
      });
    }

    const qualified = hammocQualifiedSkillName(req.name);
    let write: { mtime: string; version: string };

    if (content === null || content.trim() === '') {
      // settings.json absent/empty. Enabling is a no-op (absent = on); for
      // disabling, create the file with just the override field.
      if (!req.disabled) return { success: true, mtime, version };
      const created = JSON.stringify({ skillOverrides: { [qualified]: 'off' } }, null, 2) + '\n';
      // Absent → create exclusively, so a settings.json another writer (the
      // CLI) created since our read surfaces as STALE_WRITE instead of being
      // overwritten (#9). Empty → the observed mtime still guards it.
      write = content === null
        ? await harnessService.write(ref, { content: created }, { exclusiveCreate: true })
        : await harnessService.write(ref, { content: created, expectedMtime: mtime, expectedVersion: version });
    } else {
      const errors: ParseError[] = [];
      const parsed = parseJsonc(content, errors) as unknown;
      if (errors.length > 0 || !parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throwMapped(HARNESS_ERRORS.HARNESS_PARSE_ERROR.code, 'settings.json is not valid JSON');
      }
      const field = (parsed as Record<string, unknown>)['skillOverrides'];
      const overrides: Record<string, unknown> =
        field && typeof field === 'object' && !Array.isArray(field)
          ? { ...(field as Record<string, unknown>) }
          : {};
      if (req.disabled) {
        overrides[qualified] = 'off';
      } else {
        delete overrides[qualified];
      }
      // Whole-field replace in ONE op via the JSONC round-trip editor —
      // comments and key order elsewhere in settings.json survive.
      write = await harnessService.patchStructured(ref, {
        format: 'jsonc',
        ops: [{
          path: ['skillOverrides'],
          value: Object.keys(overrides).length > 0 ? overrides : undefined,
        }],
        expectedMtime: mtime,
        expectedVersion: version,
      });
    }

    // Mirror the setting onto disk: deploy-exclusion is what hides the skill
    // from engines today (raw skillOverrides is upstream-inert for plugin
    // skills). Await it so the response reflects the final deployed state.
    await bundledSkillsSyncService.syncBundledSkills();

    return { success: true, mtime: write.mtime, version: write.version };
  }

  /** Disabled (undeployed) bundled skills, read from the bundled source dir. */
  private async listDisabledBundledSkills(): Promise<HarnessBundledDisabledSkill[]> {
    let disabledNames: Set<string>;
    try {
      disabledNames = await bundledSkillsSyncService.readDisabledBundledSkillNames();
    } catch {
      return [];
    }
    if (disabledNames.size === 0) return [];
    const sourceNames = await bundledSkillsSyncService.listBundledSourceSkillNames();
    const sourceDir = bundledSkillsSyncService.getSourceDir();
    const result: HarnessBundledDisabledSkill[] = [];
    for (const name of sourceNames) {
      if (!disabledNames.has(name)) continue;
      const entry: HarnessBundledDisabledSkill = { name };
      try {
        const text = await fs.readFile(path.join(sourceDir, name, 'SKILL.md'), 'utf-8');
        const split = splitFrontmatter(text);
        const fm = split ? parseFrontmatterFromBlock(split.frontmatter) : undefined;
        if (fm?.description) entry.description = fm.description;
      } catch {
        // description stays undefined — the name alone still renders a card
      }
      result.push(entry);
    }
    result.sort((a, b) => a.name.localeCompare(b.name));
    return result;
  }

  /**
   * ISO mtime and content version of ~/.claude/settings.json ('' when absent)
   * — the toggle ETag. The version is absent when the file is not readable text.
   */
  private async readUserSettingsGeneration(): Promise<{ mtime: string; version?: string }> {
    try {
      const res = await harnessService.read({ scope: 'user', relativePath: 'settings.json' });
      return { mtime: res.mtime, ...(res.version !== undefined ? { version: res.version } : {}) };
    } catch (err) {
      if (isFileNotFound(err)) return { mtime: '', version: '' };
      throw err;
    }
  }

  /**
   * Read a single skill's SKILL.md plus the bundle file tree. Returns the
   * frontmatter, the body separately, the raw text (for the Raw editor) and a
   * flat list of bundle entries with binary / truncation flags pre-resolved.
   */
  async readSkill(source: HarnessSkillSourceLocation): Promise<HarnessSkillReadResponse> {
    const skillRoot = source.absoluteRoot;
    const skillMd = path.join(skillRoot, 'SKILL.md');
    // Project files reached through a link out of the project are not read (#10).
    const projectRoot = source.scope === 'project' && source.projectSlug
      ? await resolveProjectRoot(source.projectSlug)
      : undefined;
    if (projectRoot) await assertProjectPathOnDisk(skillMd, projectRoot);

    let raw: string;
    let mtime: string;
    try {
      const stat = await fs.stat(skillMd);
      if (!stat.isFile()) {
        throwMapped(HARNESS_ERRORS.HARNESS_SKILL_NOT_FOUND.code, 'SKILL.md is not a regular file');
      }
      // mtime and text of one generation, so `skillMdVersion` names what `raw` is.
      ({ mtime, content: raw } = await readTextGeneration(skillMd));
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        throwMapped(HARNESS_ERRORS.HARNESS_SKILL_NOT_FOUND.code, `skill not found: ${source.absoluteRoot}`);
      }
      if (code === 'EACCES') {
        throwMapped(HARNESS_ERRORS.HARNESS_FORBIDDEN.code, 'permission denied');
      }
      throw err;
    }

    const split = splitFrontmatter(raw);
    if (!split) {
      throwMapped(HARNESS_ERRORS.HARNESS_PARSE_ERROR.code, 'SKILL.md has no YAML frontmatter');
    }

    const frontmatter = parseFrontmatterFromBlock(split.frontmatter);
    if (!frontmatter) {
      throwMapped(HARNESS_ERRORS.HARNESS_PARSE_ERROR.code, 'SKILL.md frontmatter failed validation');
    }

    const bundleCounts = await this.countBundle(skillRoot, projectRoot);
    const { entries: bundleEntries, truncatedAtDepth } = await this.collectBundleEntries(skillRoot, projectRoot);

    return {
      source,
      frontmatter,
      body: split.body,
      // Without the file's UTF-8 BOM — the save puts it back; the version
      // stays the file's (RU-10.1.1 v2 #22).
      raw: withoutBom(raw),
      bundleCounts,
      skillMdMtime: mtime,
      skillMdVersion: contentVersion(raw),
      bundleEntries,
      truncatedAtDepth,
    };
  }

  /**
   * Apply a frontmatter / body / raw update against an existing SKILL.md.
   * Plugin scope is read-only — any update against a plugin source is denied
   * with HARNESS_FORBIDDEN.
   */
  async updateSkill(
    source: HarnessSkillSourceLocation,
    body: HarnessSkillUpdateRequest,
  ): Promise<HarnessSkillUpdateResponse> {
    if (source.scope === 'plugin') {
      throwMapped(HARNESS_ERRORS.HARNESS_FORBIDDEN.code, 'plugin-scope skills are read-only');
    }

    const ref = this.refForEditableSource(source);

    // Raw replace bypasses every per-block helper. The frontmatter is parsed
    // once locally so we surface a 422 before touching disk if it is broken.
    if (body.raw !== undefined) {
      const split = splitFrontmatter(body.raw);
      if (!split || !parseFrontmatterFromBlock(split.frontmatter, { strict: true })) {
        throwMapped(HARNESS_ERRORS.HARNESS_PARSE_ERROR.code, 'raw payload has no valid frontmatter');
      }
      const written = await harnessService.write(ref, {
        content: body.raw,
        expectedMtime: body.expectedMtime,
        expectedVersion: body.expectedVersion,
      });
      return { success: true, mtime: written.mtime, version: written.version };
    }

    // For frontmatter / body updates we read the current file once, mutate the
    // requested block, and write the merged result. Reading inside the same
    // call also lets us reuse the freshly-observed mtime when the caller
    // supplies both `frontmatter` and `body` — otherwise the second write
    // would falsely flag STALE_WRITE on the mtime that was authoritative
    // before the first write.
    const current = await harnessService.readForEdit(ref);
    assertReadVersion(current, body.expectedVersion);
    const text = current.content;
    const baseSplit = splitFrontmatter(text);
    if (!baseSplit) {
      throwMapped(HARNESS_ERRORS.HARNESS_PARSE_ERROR.code, 'existing SKILL.md has no frontmatter');
    }

    let nextFrontmatter = baseSplit.frontmatter;
    if (body.frontmatter) {
      nextFrontmatter = this.applyFrontmatterPatch(baseSplit.frontmatter, body.frontmatter);
      // The patched block must still read as a skill — the same strict check the
      // raw branch runs — or the save lands a skill the listing drops (RU-10.1.1
      // verify18 new-A: a blank name/description was written with a 200).
      if (!parseFrontmatterFromBlock(nextFrontmatter, { strict: true })) {
        const blank = (['name', 'description'] as const).filter(
          (key) => Object.prototype.hasOwnProperty.call(body.frontmatter, key) && !body.frontmatter?.[key]?.trim(),
        );
        throwMapped(
          HARNESS_ERRORS.HARNESS_PARSE_ERROR.code,
          blank.length > 0
            ? `frontmatter ${blank.join(' and ')} must not be empty`
            : 'frontmatter patch leaves no valid name/description',
        );
      }
    }

    const nextBody = body.body !== undefined ? body.body : baseSplit.body;
    const merged = composeSkillMd(baseSplit, nextFrontmatter, nextBody);

    const expectedMtime = body.expectedMtime ?? current.mtime;
    // Guarded by the version of the text the merge was built on (RU-15.1 v2 #3).
    const written = await harnessService.write(ref, { content: merged, expectedMtime, expectedVersion: current.version });
    return { success: true, mtime: written.mtime, version: written.version };
  }

  /**
   * Remove one project / user skill folder (RU-11.1.1 v2 verify29 신규-A) — the way out
   * for a folder the list reports as malformed. Only a folder the list counts as a skill
   * (it holds a SKILL.md file) is removed. A folder that is a link (symlink / junction)
   * loses only the link; what it points to is left alone.
   */
  async deleteSkill(source: HarnessSkillSourceLocation): Promise<{ success: true }> {
    if (source.scope === 'plugin') {
      throwMapped(HARNESS_ERRORS.HARNESS_FORBIDDEN.code, 'plugin-scope skills are read-only');
    }
    const skillRoot = source.absoluteRoot;
    let skillMdIsFile = false;
    try {
      skillMdIsFile = (await fs.stat(path.join(skillRoot, 'SKILL.md'))).isFile();
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw err;
    }
    if (!skillMdIsFile) {
      throwMapped(HARNESS_ERRORS.HARNESS_SKILL_NOT_FOUND.code, `skill not found: ${skillRoot}`);
    }
    if ((await fs.lstat(skillRoot)).isSymbolicLink()) {
      await fs.unlink(skillRoot);
    } else {
      await fs.rm(skillRoot, { recursive: true });
    }
    return { success: true };
  }

  /**
   * Recursively copy a skill folder. The destination is always a project or
   * user scope — copies *into* a plugin bundle are blocked by Zod at the
   * controller layer, but we re-assert here as a defensive belt.
   */
  async copySkill(req: HarnessSkillCopyRequest): Promise<HarnessSkillCopyResponse> {
    const srcRoot = await this.resolveSkillRoot({
      scope: req.sourceScope,
      projectSlug: req.sourceProjectSlug,
      pluginKey: req.sourcePluginKey,
      name: req.sourceName,
    });
    try {
      const stat = await fs.stat(srcRoot);
      if (!stat.isDirectory()) {
        throwMapped(HARNESS_ERRORS.HARNESS_SKILL_NOT_FOUND.code, 'skill source is not a directory');
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        throwMapped(HARNESS_ERRORS.HARNESS_SKILL_NOT_FOUND.code, 'skill source not found');
      }
      throw err;
    }
    // The copy dereferences links, so a project source must not hold one
    // that leads outside the project (#10).
    if (req.sourceScope === 'project' && req.sourceProjectSlug) {
      const sourceProjectRoot = await resolveProjectRoot(req.sourceProjectSlug);
      if (await findLinkOutsideProject(srcRoot, sourceProjectRoot)) {
        throwMapped(
          HARNESS_ERRORS.HARNESS_PATH_DENIED.code,
          'skill source holds a link that leads outside the project',
        );
      }
    }

    const dstRoot = await this.resolveSkillRoot({
      scope: req.targetScope,
      projectSlug: req.targetProjectSlug,
      name: req.targetName,
    });

    let skipped = false;
    const finalName = req.targetName;
    const dstExists = await pathExists(dstRoot);
    // Where the copy writes — the target folder, or what a user-scope link
    // in its place points at (N1 (a)).
    let writeRoot = dstRoot;

    // Identity is decided on disk, not by comparing scope + name (#1, #12): a
    // home-directory project's `.claude/skills/foo` IS `~/.claude/skills/foo`,
    // and a case-insensitive filesystem folds `demo` / `DEMO` together, while
    // the same name in two different projects is two different folders.
    // Copying a folder onto itself can only destroy it, so refuse it.
    if (dstExists && (await fs.realpath(srcRoot)) === (await fs.realpath(dstRoot))) {
      throwMapped(
        HARNESS_ERRORS.HARNESS_SKILL_NAME_CONFLICT.code,
        'source and target are the same skill folder — use a different targetName',
      );
    }

    if (dstExists) {
      switch (req.onConflict) {
        case 'skip':
          skipped = true;
          return { success: true, copied: 0, skipped, finalName };
        case 'overwrite':
          // Overwritten in place once the source is fully staged (below).
          // A target folder that is itself a link (symlink / junction) — link
          // policy (#10, owner decision 2026-10-27): the owner's own user-scope
          // link is followed and what it points at is updated; a project-scope
          // one is refused, never written through.
          if (!(await fs.lstat(dstRoot)).isDirectory()) {
            if (req.targetScope !== 'user') {
              throwMapped(
                HARNESS_ERRORS.HARNESS_WRITE_ERROR.code,
                'copy failed: target skill folder is a link, not a directory',
              );
            }
            writeRoot = await fs.realpath(dstRoot);
          }
          break;
        case 'rename': {
          // The caller is expected to have prompted for a new name and to
          // submit it as `targetName`. If that name collides too, we surface
          // 409 so the UI re-prompts rather than silently overwriting.
          throwMapped(
            HARNESS_ERRORS.HARNESS_SKILL_NAME_CONFLICT.code,
            `target name already in use: ${req.targetName}`,
          );
        }
      }
    }

    await fs.mkdir(path.dirname(dstRoot), { recursive: true });

    // Copy the source into a staging folder outside the harness tree first,
    // and touch the target only once that full copy exists (#1): a failed
    // read of the source (EACCES, a broken link, disk full) leaves the
    // existing target untouched instead of deleted. The target is then
    // updated in place — copy over it, prune what the source no longer has —
    // rather than swapped by rename, because Windows refuses to rename a
    // folder the harness watcher holds open (EPERM).
    const stagingParent = await fs.mkdtemp(path.join(os.tmpdir(), 'hammoc-skill-copy-'));
    const stagingRoot = path.join(stagingParent, 'skill');
    try {
      try {
        await fs.cp(srcRoot, stagingRoot, { recursive: true, dereference: true });
      } catch (err) {
        throwCopyError(err);
      }
      try {
        // Clear what the copy cannot merge into first (N1): `fs.cp` refuses a
        // folder onto a file or link and a file onto a folder, which would
        // stop the overwrite halfway with old and new files mixed.
        if (dstExists) await pruneEntriesNotMatching(stagingRoot, writeRoot);
        await fs.cp(stagingRoot, writeRoot, { recursive: true, force: true });
      } catch (err) {
        // A target this copy created is removed again; an existing one keeps
        // whatever was already written over it (never the wholesale delete).
        if (!dstExists) await fs.rm(dstRoot, { recursive: true, force: true }).catch(() => undefined);
        throwCopyError(err);
      }
    } finally {
      await fs.rm(stagingParent, { recursive: true, force: true }).catch(() => undefined);
    }

    const copied = await countFilesRecursive(dstRoot);
    return { success: true, copied, skipped: false, finalName };
  }

  // ---- enumeration -------------------------------------------------------

  private async enumerateProjectSkills(
    projectSlug: string,
    sources: Map<string, HarnessSkillSource[]>,
    malformed: HarnessSkillMalformedEntry[],
  ): Promise<void> {
    const list = await harnessService.list({
      scope: 'project',
      projectSlug,
      relativePath: 'skills',
    });
    const projectRoot = path.dirname(list.resolvedRoot);
    for (const entry of list.entries) {
      if (entry.type !== 'directory') continue;
      const absoluteRoot = path.join(list.resolvedRoot, 'skills', entry.name);
      // A skill folder or SKILL.md linked out of the project is not read (#10).
      if (await leavesProject(path.join(absoluteRoot, 'SKILL.md'), projectRoot)) continue;
      await this.collectSourceFromRoot(
        { scope: 'project', absoluteRoot, projectSlug },
        entry.name,
        sources,
        malformed,
      );
    }
  }

  private async enumerateUserSkills(
    sources: Map<string, HarnessSkillSource[]>,
    malformed: HarnessSkillMalformedEntry[],
  ): Promise<void> {
    const list = await harnessService.list({ scope: 'user', relativePath: 'skills' });
    for (const entry of list.entries) {
      if (entry.type !== 'directory') continue;
      const absoluteRoot = path.join(list.resolvedRoot, 'skills', entry.name);
      await this.collectSourceFromRoot(
        { scope: 'user', absoluteRoot },
        entry.name,
        sources,
        malformed,
      );
    }
  }

  private async enumeratePluginSkills(
    sources: Map<string, HarnessSkillSource[]>,
    malformed: HarnessSkillMalformedEntry[],
    currentProjectSlug?: string,
  ): Promise<void> {
    let installed: InstalledPluginsFile = {};
    try {
      const res = await harnessService.read({
        scope: 'user',
        relativePath: 'plugins/installed_plugins.json',
      });
      const trimmed = (res.content ?? '').trim();
      if (trimmed) {
        try {
          installed = JSON.parse(trimmed) as InstalledPluginsFile;
        } catch {
          // Malformed catalog — skip plugin enumeration but do not abort the
          // whole listCards call (project / user lists already populated).
          return;
        }
      }
    } catch (err) {
      if (isFileNotFound(err)) return;
      throw err;
    }

    // One install per plugin key — the one this project loads (RU-10.1.2 v2 #28).
    for (const [pluginKey, entry] of await loadedPluginInstalls(installed.plugins, currentProjectSlug)) {
      const skillsDir = path.join(entry.installPath, 'skills');
      let dirEntries: { name: string; isDirectory: boolean }[] = [];
      try {
        const raw = await fs.readdir(skillsDir, { withFileTypes: true });
        dirEntries = raw.map((d) => ({ name: d.name, isDirectory: d.isDirectory() }));
      } catch {
        // No skills/ subdirectory in this bundle.
        continue;
      }
      for (const dirent of dirEntries) {
        if (!dirent.isDirectory) continue;
        const absoluteRoot = path.join(skillsDir, dirent.name);
        // Defensive containment guard for dev-installed (out-of-tree)
        // plugins — the absolute path must remain under installPath.
        const abs = path.resolve(absoluteRoot);
        const root = path.resolve(entry.installPath);
        if (abs !== root && !abs.startsWith(root + path.sep)) continue;
        await this.collectSourceFromRoot(
          { scope: 'plugin', absoluteRoot, pluginKey },
          dirent.name,
          sources,
          malformed,
        );
      }
    }
  }

  private async collectSourceFromRoot(
    location: HarnessSkillSourceLocation,
    skillName: string,
    sources: Map<string, HarnessSkillSource[]>,
    malformed: HarnessSkillMalformedEntry[],
  ): Promise<void> {
    const skillMd = path.join(location.absoluteRoot, 'SKILL.md');
    let stat;
    try {
      stat = await fs.stat(skillMd);
      if (!stat.isFile()) return;
    } catch {
      return; // No SKILL.md → not a real skill folder; ignore silently.
    }

    let text: string;
    try {
      text = await fs.readFile(skillMd, 'utf-8');
    } catch {
      malformed.push(this.malformedEntry(location, 'failed to read SKILL.md'));
      return;
    }

    const split = splitFrontmatter(text);
    if (!split) {
      malformed.push(this.malformedEntry(location, 'missing YAML frontmatter'));
      return;
    }
    const frontmatter = parseFrontmatterFromBlock(split.frontmatter);
    if (!frontmatter) {
      malformed.push(
        this.malformedEntry(location, 'frontmatter missing required name/description'),
      );
      return;
    }

    // List path intentionally skips bundle file counting — counting four
    // bundle directories per skill via recursive readdir is the dominant
    // server cost for the panel. The detail view (`readSkill()`) still
    // reports bundle counts for the editor modal.
    const source: HarnessSkillSource = {
      ...location,
      frontmatter,
      skillMdMtime: stat.mtime.toISOString(),
    };
    const list = sources.get(skillName);
    if (list) {
      list.push(source);
    } else {
      sources.set(skillName, [source]);
    }
  }

  private malformedEntry(
    location: HarnessSkillSourceLocation,
    reason: string,
  ): HarnessSkillMalformedEntry {
    return {
      scope: location.scope,
      absoluteRoot: location.absoluteRoot,
      pluginKey: location.pluginKey,
      projectSlug: location.projectSlug,
      reason,
    };
  }

  // ---- bundle helpers ----------------------------------------------------

  /** `projectRoot` (project scope): a bundle folder linked out of the project is skipped (#10). */
  private async countBundle(skillRoot: string, projectRoot?: string): Promise<HarnessSkillBundleCounts> {
    const counts: HarnessSkillBundleCounts = {
      references: 0,
      examples: 0,
      scripts: 0,
      assets: 0,
    };
    for (const dir of BUNDLE_DIRS) {
      const dirAbs = path.join(skillRoot, dir);
      if (await leavesProject(dirAbs, projectRoot)) continue;
      counts[dir] = await countFilesRecursive(dirAbs);
    }
    return counts;
  }

  private async collectBundleEntries(
    skillRoot: string,
    projectRoot?: string,
  ): Promise<{ entries: HarnessSkillBundleEntry[]; truncatedAtDepth: boolean }> {
    const entries: HarnessSkillBundleEntry[] = [];
    let truncatedAtDepth = false;

    const walk = async (relativeBase: string, absDir: string, depth: number): Promise<void> => {
      if (depth > BUNDLE_TREE_MAX_DEPTH) {
        truncatedAtDepth = true;
        return;
      }
      let dirents: import('fs').Dirent[];
      try {
        dirents = await fs.readdir(absDir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of dirents) {
        const childAbs = path.join(absDir, ent.name);
        const childRel = relativeBase ? `${relativeBase}/${ent.name}` : ent.name;
        if (ent.isDirectory()) {
          await walk(childRel, childAbs, depth + 1);
          continue;
        }
        if (!ent.isFile()) continue;
        try {
          const stat = await fs.stat(childAbs);
          let isBinary = false;
          if (stat.size > 0) {
            try {
              isBinary = await isBinaryFile(childAbs);
            } catch {
              isBinary = false;
            }
          }
          entries.push({
            relativePath: childRel,
            isBinary,
            isTruncated: stat.size > MAX_FILE_SIZE,
            size: stat.size,
            mtime: stat.mtime.toISOString(),
          });
        } catch {
          // Skip unstat-able entries (broken symlinks, permission edge cases).
        }
      }
    };

    for (const dir of BUNDLE_DIRS) {
      const dirAbs = path.join(skillRoot, dir);
      if (await leavesProject(dirAbs, projectRoot)) continue;
      await walk(dir, dirAbs, 1);
    }
    entries.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
    return { entries, truncatedAtDepth };
  }

  // ---- update helpers ----------------------------------------------------

  /**
   * Build the harnessService path reference for an editable (project or user)
   * source. Plugin scope is rejected by the caller before this runs.
   */
  private refForEditableSource(source: HarnessSkillSourceLocation): {
    scope: 'user' | 'project';
    projectSlug?: string;
    relativePath: string;
  } {
    // Reuse the directory name on disk — sourceLocation absoluteRoot ends with
    // the skill directory, so we derive the relative path back from the root.
    const skillDirName = path.basename(source.absoluteRoot);
    if (source.scope === 'project') {
      if (!source.projectSlug) {
        throwMapped(
          HARNESS_ERRORS.HARNESS_ROOT_MISSING.code,
          'project skill source missing projectSlug',
        );
      }
      return {
        scope: 'project',
        projectSlug: source.projectSlug,
        relativePath: `skills/${skillDirName}/SKILL.md`,
      };
    }
    return {
      scope: 'user',
      relativePath: `skills/${skillDirName}/SKILL.md`,
    };
  }

  /**
   * Apply a frontmatter form patch by routing through the YAML round-trip
   * editor on the frontmatter block alone. Comments / quoting / key order are
   * preserved exactly the same way `harnessService.patchStructured` would for
   * a pure-YAML file — but since SKILL.md is a hybrid file, we run the patch
   * on the extracted block and recompose the full text afterwards.
   */
  private applyFrontmatterPatch(
    block: string,
    patch: Partial<HarnessSkillFrontmatter>,
  ): string {
    const sent: Record<string, unknown> = {};
    for (const key of ['name', 'description', 'version'] as const) {
      if (Object.prototype.hasOwnProperty.call(patch, key)) sent[key] = patch[key];
    }
    // version is optional — undefined / empty string deletes the key.
    if (sent.version === '') sent.version = undefined;
    // A field sent back as the read showed it keeps its text (verify22 new-A).
    const ops = Object.entries(withoutUnchangedFormKeys(sent, parseFrontmatterFromBlock(block)))
      .map(([key, value]) => ({ path: [key], value }));
    if (ops.length === 0) return block;
    return applyYamlPatchToFrontmatterBlock(block, ops);
  }

  // ---- root resolution ---------------------------------------------------

  private async resolveSkillRoot(input: {
    scope: HarnessSkillSourceScope;
    projectSlug?: string;
    pluginKey?: string;
    name: string;
  }): Promise<string> {
    // A skill name is exactly one directory segment: `.` / `..` would make
    // the skill root the skills dir itself or the whole `.claude` tree (#7).
    if (
      !input.name
      || input.name === '.'
      || input.name === '..'
      || input.name.includes('/')
      || input.name.includes('\\')
      || input.name.includes('\0')
    ) {
      throwMapped(
        HARNESS_ERRORS.HARNESS_PATH_DENIED.code,
        'skill name must be a single path segment',
      );
    }
    if (input.scope === 'project') {
      if (!input.projectSlug) {
        throwMapped(HARNESS_ERRORS.HARNESS_ROOT_MISSING.code, 'project scope requires projectSlug');
      }
      // An unresolved project is a missing harness root (404), not a 500 (RU-10.1.2 v2 #19).
      const projectRoot = await resolveProjectRoot(input.projectSlug);
      const skillRoot = path.join(projectRoot, '.claude', 'skills', input.name);
      // A project skill folder linked out of the project is not read or written (#10).
      await assertProjectPathOnDisk(skillRoot, projectRoot);
      return skillRoot;
    }
    if (input.scope === 'user') {
      return path.join(getUserHarnessRoot(), 'skills', input.name);
    }
    // plugin
    if (!input.pluginKey) {
      throwMapped(HARNESS_ERRORS.HARNESS_ROOT_MISSING.code, 'plugin scope requires pluginKey');
    }
    const installPath = await this.resolvePluginInstallPath(input.pluginKey, input.projectSlug);
    if (!installPath) {
      throwMapped(HARNESS_ERRORS.HARNESS_PLUGIN_NOT_FOUND.code, `plugin not installed: ${input.pluginKey}`);
    }
    return path.join(installPath, 'skills', input.name);
  }

  /**
   * The install path of plugin `pluginKey` that project `projectSlug` loads — the install the
   * skill list read its skills from, so a skill copied is the one shown (verify19 신규-B).
   */
  private async resolvePluginInstallPath(pluginKey: string, projectSlug: string | undefined): Promise<string | undefined> {
    try {
      const res = await harnessService.read({
        scope: 'user',
        relativePath: 'plugins/installed_plugins.json',
      });
      const trimmed = (res.content ?? '').trim();
      if (!trimmed) return undefined;
      const parsed = JSON.parse(trimmed) as InstalledPluginsFile;
      return (await loadedPluginInstallFor(parsed.plugins?.[pluginKey], projectSlug))?.installPath;
    } catch (err) {
      if (isFileNotFound(err)) return undefined;
      throw err;
    }
  }
}

// ---- pure helpers --------------------------------------------------------

/** Result of `splitFrontmatter`. */
interface SplitResult {
  /** YAML block between the opening and closing `---`, exclusive (without the line break before the closing `---`). */
  frontmatter: string;
  /** Body after the closing `---\n`. */
  body: string;
  /**
   * The source text around `frontmatter` — BOM + opening fence line, and the
   * line break + closing fence line — which a save writes back as it was
   * (RU-10.1.1 verify10 new-17e).
   */
  fences: { open: string; close: string };
}

/**
 * Split a SKILL.md text into its frontmatter block and body. Returns null
 * when the file does not start with a `---` fence followed by another fence
 * later — i.e. there is no recognizable frontmatter to operate on.
 */
function splitFrontmatter(text: string): SplitResult | null {
  // Tolerate a leading BOM / CRLF mix without surprising the regex.
  // eslint-disable-next-line no-irregular-whitespace
  const normalized = text.replace(/^﻿/, '');
  const opener = /^---\r?\n/;
  const m = opener.exec(normalized);
  if (!m) return null;
  const afterOpen = normalized.slice(m[0].length);
  const closer = /\r?\n---\r?\n/.exec(afterOpen);
  if (!closer) return null;
  const frontmatter = afterOpen.slice(0, closer.index);
  const body = afterOpen.slice(closer.index + closer[0].length);
  const open = text.slice(0, text.length - afterOpen.length);
  return { frontmatter, body, fences: { open, close: closer[0] } };
}

/**
 * Parse the YAML frontmatter block and validate the required fields. Returns
 * undefined when the block is unparseable or missing `name`/`description`.
 * `strict` (the save path) also rejects YAML the parser only recovered from —
 * `parseDocument` records syntax errors in `doc.errors` instead of throwing
 * (#11); listing stays lenient so an existing skill still shows up.
 */
function parseFrontmatterFromBlock(
  block: string,
  opts: { strict?: boolean } = {},
): HarnessSkillFrontmatter | undefined {
  let parsed: unknown;
  let doc: ReturnType<typeof parseDocument>;
  try {
    doc = parseDocument(block);
    if (opts.strict && doc.errors.length > 0) return undefined;
    parsed = doc.toJS();
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const rec = parsed as Record<string, unknown>;
  const name = typeof rec.name === 'string' ? rec.name.trim() : '';
  const description = typeof rec.description === 'string' ? rec.description.trim() : '';
  if (!name || !description) return undefined;
  const result: HarnessSkillFrontmatter = { name, description };
  // A non-string version (`version: 1.0` reads as a number) shows as written (verify22 new-A).
  const version = frontmatterFieldText(doc, block, 'version');
  if (version !== undefined && version.trim() !== '') result.version = version;
  return result;
}

/**
 * Stitch a YAML frontmatter block back together with a body inside the fences
 * the file was split from. The closing fence's line break is the fence's, so a
 * line break the block ends on is a blank line and stays (RU-10.1.1 verify10
 * new-17e — a fixed `---\n` layout ate it, dropped the BOM and mixed LF fences
 * into CRLF files).
 */
function composeSkillMd(split: SplitResult, frontmatter: string, body: string): string {
  return `${split.fences.open}${frontmatter}${split.fences.close}${body}`;
}

function throwCopyError(err: unknown): never {
  const code = (err as NodeJS.ErrnoException).code;
  if (code === 'EXDEV' || code === 'EACCES') {
    // Surface as HARNESS_WRITE_ERROR with a typed cause so the client can
    // route to the dedicated cross-device toast (Risk Mitigation #2).
    throwMapped(
      HARNESS_ERRORS.HARNESS_WRITE_ERROR.code,
      'cross-device copy failed',
      { cause: 'cross-device' },
    );
  }
  throwMapped(HARNESS_ERRORS.HARNESS_WRITE_ERROR.code, `copy failed: ${(err as Error).message}`);
}

/** Entry-name key — folded on the case-insensitive platforms, where `fs.cp`
 *  writes `readme.md` into an existing `README.md`. */
function entryKey(name: string): string {
  return process.platform === 'win32' || process.platform === 'darwin' ? name.toLowerCase() : name;
}

/** Remove every entry under `target` that `reference` does not have, or has
 *  as the other kind — folder vs file / link (recursive). `reference` is a
 *  dereferenced copy, so it holds only files and folders. */
async function pruneEntriesNotMatching(reference: string, target: string): Promise<void> {
  const keep = new Map<string, import('fs').Dirent>();
  for (const ent of await fs.readdir(reference, { withFileTypes: true })) {
    keep.set(entryKey(ent.name), ent);
  }
  for (const ent of await fs.readdir(target, { withFileTypes: true })) {
    const targetPath = path.join(target, ent.name);
    const ref = keep.get(entryKey(ent.name));
    if (!ref || ref.isDirectory() !== ent.isDirectory()) {
      // A link entry is removed as the link itself, never what it points at.
      await fs.rm(targetPath, { recursive: true, force: true });
    } else if (ref.isDirectory()) {
      await pruneEntriesNotMatching(path.join(reference, ref.name), targetPath);
    }
  }
}

/** Recursively count regular files under `dir`. Missing/unreachable dirs → 0. */
async function countFilesRecursive(dir: string): Promise<number> {
  let count = 0;
  let dirents: import('fs').Dirent[];
  try {
    dirents = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const ent of dirents) {
    if (ent.isDirectory()) {
      count += await countFilesRecursive(path.join(dir, ent.name));
    } else if (ent.isFile()) {
      count += 1;
    }
  }
  return count;
}

/** True when a project path's real location is outside the project (#10); no project root = user / plugin scope, never checked. */
async function leavesProject(abs: string, projectRoot: string | undefined): Promise<boolean> {
  if (!projectRoot) return false;
  return assertProjectPathOnDisk(abs, projectRoot).then(() => false, () => true);
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.stat(p);
    return true;
  } catch {
    return false;
  }
}

export const harnessSkillService = new HarnessSkillService();
