/**
 * Representative Service (Story 60.1)
 *
 * Opens the representative agent's residence — an ordinary Hammoc project at
 * `~/.hammoc/representative` — creating it on first use through the existing
 * project-creation path. Nothing here runs until the owner opens the
 * representative, so an owner who never does keeps an untouched setup
 * (Epic 60 hard constraint 6).
 *
 * What is written when:
 *  - On creation only: project settings (cheap default models) and the context
 *    builder (NOTE.md auto-injection). Clearing them later is a legitimate owner
 *    choice that "absent" cannot tell apart from "never written". Initial settings a
 *    save refused are owed (the fill record says so) and written by the next open,
 *    into the fields still absent (RU-09.1.1 v2 verify6 A).
 *  - On every open: CLAUDE.md / AGENTS.md / NOTE.md, but only when missing — an
 *    edited file is never touched.
 *  - On every open and every rename (BS-45): the name file, always rewritten — it is
 *    Hammoc's, not the owner's — and kept in the context builder's file list while
 *    the builder is on.
 *  - Once, on the first open after BS-46, for a residence made before it: Claude
 *    first + engine fallback on — only while `engineFallback` was never written (an
 *    owner who turned it off has `false` stored, which is never overwritten).
 *  - BS-47: the permission (Auto) — written at creation, and on any open for each
 *    engine's permission key that was never written, judged key by key (a residence
 *    that already went through the BS-46 fill still gets it).
 *  - Story 61.2: Hammoc tools on "all" — written at creation, and on any open while the
 *    tool-bundle key was never written (judged on its own; a person's pick is never
 *    overwritten). Open MCP sessions re-match their tools after the fill. This is the one
 *    place that knows the residence's tool default — the MCP boundary only reads settings.
 *  - Story 61.11: the capability guide (what the assistant can do with the Hammoc tools that
 *    are on, and what stays the person's) — Hammoc's file like the name file: rewritten on
 *    every open (after the tool-bundle fill) and whenever the residence's tool-bundle value
 *    is saved or accepted (refreshCapabilities — the settings code calls it for every project
 *    and only this service tells whether that project is the residence). It is kept in the
 *    context builder's list right after the name file while the builder is on.
 */

import fs from 'fs/promises';
import path from 'path';
import {
  createDefaultContextBuilderManifest,
  resolveAssistantName,
  resolveHammocToolSelection,
  REPRESENTATIVE_PERMISSION_SETTINGS,
  type ProjectSettings,
  type RepresentativeOpenResponse,
  type UpdateProjectSettingsRequest,
} from '@hammoc/shared';
import { projectService } from './projectService.js';
import { createProjectAndAnnounce } from './projectAdminService.js';
import { sessionService } from './sessionService.js';
import { contextBuilderService } from './contextBuilderService.js';
import { codexCliService } from './codexCliService.js';
import { preferencesService } from './preferencesService.js';
import { hammocMcpService } from './hammocMcpService.js';
import {
  REPRESENTATIVE_NOTE_TEMPLATE,
  REPRESENTATIVE_ROLE_INSTRUCTIONS,
  representativeIdentity,
} from './representativeDefaults.js';
import {
  getRepresentativeResidencePath,
  getRepresentativeResidenceSlug,
  isRepresentativeResidenceSlug,
} from '../utils/representativeResidence.js';
import { renderCapabilityGuide } from '../utils/hammocCapabilityGuide.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('representativeService');

/**
 * Claude default — Haiku 5.5, named exactly (2026-10-23): the bundled engine still resolves
 * the `haiku` alias to Haiku 4.5, which has no Auto mode, so every change asked first.
 */
export const REPRESENTATIVE_CLAUDE_MODEL = 'claude-haiku-5-5';

/**
 * Codex default (Story 60.1 SM decision 2). Codex models come per account from
 * `model/list`, so this is written only when that list carries it — an id the
 * account cannot use would fail every residence Codex turn at start.
 */
export const REPRESENTATIVE_CODEX_MODEL = 'gpt-6-luna';

export const REPRESENTATIVE_NOTE_FILE = 'NOTE.md';

/** BS-45: the name file, project-root-relative POSIX (the context builder's file form). */
export const REPRESENTATIVE_IDENTITY_FILE = '.hammoc/assistant-identity.md';

/** Story 61.11: the capability guide, project-root-relative POSIX (the context builder's file form). */
export const REPRESENTATIVE_CAPABILITY_FILE = '.hammoc/assistant-capabilities.md';

const DEFAULT_FILES: ReadonlyArray<readonly [string, string]> = [
  ['CLAUDE.md', REPRESENTATIVE_ROLE_INSTRUCTIONS],
  ['AGENTS.md', REPRESENTATIVE_ROLE_INSTRUCTIONS],
  [REPRESENTATIVE_NOTE_FILE, REPRESENTATIVE_NOTE_TEMPLATE],
];

interface Residence {
  projectSlug: string;
  projectPath: string;
  created: boolean;
}

class RepresentativeService {
  /** Two screens opening at the same moment share one creation. */
  private inFlight: Promise<Residence> | null = null;

  async open(): Promise<RepresentativeOpenResponse> {
    const residence = await this.ensureResidence();
    const latestSessionId = await this.latestSessionId(residence.projectSlug);
    return { ...residence, latestSessionId };
  }

  ensureResidence(): Promise<Residence> {
    if (!this.inFlight) {
      this.inFlight = this.ensureResidenceOnce().finally(() => {
        this.inFlight = null;
      });
    }
    return this.inFlight;
  }

  /**
   * Most recently active representative conversation, or null. Pins are ignored
   * on purpose (no pinnedSessionIds) — the row opens where the owner left off.
   * Empty sessions are skipped by the default list rule.
   */
  async latestSessionId(projectSlug: string): Promise<string | null> {
    const result = await sessionService.listSessionsBySlug(projectSlug, { limit: 1 });
    return result?.sessions[0]?.sessionId ?? null;
  }

  private async ensureResidenceOnce(): Promise<Residence> {
    const residencePath = getRepresentativeResidencePath();

    // Registered already? One directory listing + one index read — never a full scan.
    // The canonical slug is the directory name (Windows casing can differ from the
    // encoding), which is what the client's project list matches on.
    const existingSlug = await projectService.canonicalProjectSlug(getRepresentativeResidenceSlug());
    const existingPath = existingSlug ? await projectService.resolveProjectPath(existingSlug) : null;
    if (existingSlug && existingPath && (await isDirectory(existingPath))) {
      // RU-09.1.1 v2 #18: a creation cut off after the registration never wrote its settings
      // (the last creation step) — finish it, rather than treat it as an existing residence.
      // verify6 A: initial settings a save refused are owed until written — a person's save in
      // between makes the settings file, so the fill record carries that debt, not the file.
      let creationDone = (await fileExists(path.join(existingPath, '.hammoc', 'settings.json')))
        && !(await readFillRecord(existingPath)).initialSettingsOwed;
      if (!creationDone) {
        await this.registerNoteInjection(existingSlug);
        creationDone = await this.writeInitialSettings(existingPath, true);
      }
      await this.writeMissingDefaults(existingPath);
      await this.writeIdentity(existingPath);
      await this.keepManagedFilesInjected(existingSlug);
      // Initial settings not saved: the fills wait too — the next open finishes the creation,
      // initial settings and all (verify5 #7, verify6 A).
      if (creationDone) {
        await this.fillEngineDefaults(existingPath);
        await this.fillPermissionDefaults(existingPath);
        await this.fillToolDefaults(existingPath);
      }
      await this.writeCapabilities(existingPath);
      return { projectSlug: existingSlug, projectPath: existingPath, created: false };
    }

    const { project } = await createProjectAndAnnounce({ path: residencePath, methodology: 'none' });
    log.info(`Representative residence registered: ${project.originalPath}`);

    // The settings go last but one: a residence without a settings file (or still owed its
    // initial settings) is one whose creation did not finish, and the next open completes it
    // (RU-09.1.1 v2 #18, verify6 A).
    await this.writeMissingDefaults(project.originalPath);
    await this.writeIdentity(project.originalPath);
    await this.registerNoteInjection(project.projectSlug);
    await this.writeInitialSettings(project.originalPath, false);
    await this.writeCapabilities(project.originalPath);

    return { projectSlug: project.projectSlug, projectPath: project.originalPath, created: true };
  }

  /**
   * BS-45: the name changed — rewrite the name file so the next conversation knows it.
   * Only an existing residence: renaming must not create one (Epic 60 hard constraint 6).
   */
  async refreshIdentity(): Promise<void> {
    const slug = await projectService.canonicalProjectSlug(getRepresentativeResidenceSlug());
    const residencePath = slug ? await projectService.resolveProjectPath(slug) : null;
    if (!residencePath || !(await isDirectory(residencePath))) return;
    await this.writeIdentity(residencePath);
  }

  /**
   * Story 61.11: a project's tool-bundle value was saved or accepted — when that project is the
   * residence, rewrite the capability guide so the next conversation knows. Any other project:
   * nothing. Like refreshIdentity, never creates the residence (Epic 60 hard constraint 6).
   */
  async refreshCapabilities(projectSlug: string): Promise<void> {
    if (!isRepresentativeResidenceSlug(projectSlug)) return;
    const slug = await projectService.canonicalProjectSlug(getRepresentativeResidenceSlug());
    const residencePath = slug ? await projectService.resolveProjectPath(slug) : null;
    if (!residencePath || !(await isDirectory(residencePath))) return;
    await this.writeCapabilities(residencePath);
  }

  /** The guide for the residence's effective tools — the MCP boundary's resolution (accepted project value → global → standard). */
  private async writeCapabilities(residencePath: string): Promise<void> {
    const [settings, prefs] = await Promise.all([
      projectService.readProjectSettings(residencePath),
      preferencesService.getEffectivePreferences(),
    ]);
    const selection = resolveHammocToolSelection(settings.hammocToolsOverride, prefs.hammocToolsDefault);
    const target = path.join(residencePath, ...REPRESENTATIVE_CAPABILITY_FILE.split('/'));
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, renderCapabilityGuide(selection), 'utf-8');
  }

  private async writeIdentity(residencePath: string): Promise<void> {
    const name = resolveAssistantName(await preferencesService.readPreferences());
    const target = path.join(residencePath, ...REPRESENTATIVE_IDENTITY_FILE.split('/'));
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, representativeIdentity(name), 'utf-8');
  }

  /**
   * A residence made before BS-45 injects the note only — add the name file (first); one made
   * before Story 61.11 lacks the capability guide — add it right after the name file. One
   * manifest write for both. A builder the owner switched off (or never had) is left alone.
   */
  private async keepManagedFilesInjected(projectSlug: string): Promise<void> {
    const current = await contextBuilderService.readManifest(projectSlug);
    if (!current.mtime || !current.manifest.enabled) return;
    const files = [...current.manifest.files];
    if (!files.includes(REPRESENTATIVE_IDENTITY_FILE)) files.unshift(REPRESENTATIVE_IDENTITY_FILE);
    if (!files.includes(REPRESENTATIVE_CAPABILITY_FILE)) {
      files.splice(files.indexOf(REPRESENTATIVE_IDENTITY_FILE) + 1, 0, REPRESENTATIVE_CAPABILITY_FILE);
    }
    if (files.length === current.manifest.files.length) return;
    await contextBuilderService.writeManifest(projectSlug, { ...current.manifest, files }, current.mtime);
  }

  private async writeMissingDefaults(residencePath: string): Promise<void> {
    for (const [name, content] of DEFAULT_FILES) {
      try {
        await fs.writeFile(path.join(residencePath, name), content, { encoding: 'utf-8', flag: 'wx' });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      }
    }
  }

  /**
   * RU-09.1.1 v2 #7: the settings a fill judges "never written" on — the accepted values, or
   * null while the guarded record cannot be read. Then they are unknown (a field narrowed to
   * off reads as absent), and a fill would reach the file only — to show up as a change made
   * outside Hammoc once the record is back. Each fill judges on its own read, so a failure of
   * that very read (lasting or brief) skips it; it waits for an open that can read the record.
   * The save checks again on its own read (fillProjectSettings) — a fill it refuses records nothing.
   */
  private async readSettingsToFill(residencePath: string): Promise<ProjectSettings | null> {
    const view = await projectService.readGuardedProjectSettings(residencePath);
    if (!view.guardedRecordUnreadable) return view.settings;
    log.warn('Representative residence: the guarded settings record cannot be read — the open-time defaults wait for the next open');
    return null;
  }

  /** BS-46: a residence made before the engine settings gets their defaults once (see header). */
  private async fillEngineDefaults(residencePath: string): Promise<void> {
    const current = await this.readSettingsToFill(residencePath);
    if (!current || current.engineFallback !== undefined) return;
    await projectService.fillProjectSettings(residencePath, {
      engineFallback: true,
      ...(current.providerOverride === undefined ? { providerOverride: 'claude' as const } : {}),
    });
  }

  /**
   * BS-47: every permission key that was never written gets Auto (see header). "Never written"
   * is the fill record, not an absent key — a person who cleared the key (null = key removed)
   * left it absent too, and that pick is theirs (RU-09.1.1 v2 #19).
   */
  private async fillPermissionDefaults(residencePath: string): Promise<void> {
    const filled = await readFills(residencePath);
    const current = await this.readSettingsToFill(residencePath);
    if (!current) return;
    const missing: UpdateProjectSettingsRequest = {};
    for (const [key, value] of Object.entries(REPRESENTATIVE_PERMISSION_SETTINGS.auto)) {
      if (!filled.has(key) && current[key as keyof typeof current] === undefined) Object.assign(missing, { [key]: value });
    }
    if (Object.keys(missing).length > 0 && !(await projectService.fillProjectSettings(residencePath, missing))) return;
    await recordFills(residencePath, Object.keys(REPRESENTATIVE_PERMISSION_SETTINGS.auto));
  }

  /** Story 61.2: a residence whose tool-bundle key was never written gets "all" (see header, #19). */
  private async fillToolDefaults(residencePath: string): Promise<void> {
    const filled = await readFills(residencePath);
    const current = await this.readSettingsToFill(residencePath);
    if (!current) return;
    if (filled.has(TOOLS_KEY) || current.hammocToolsOverride !== undefined) {
      await recordFills(residencePath, [TOOLS_KEY]);
      return;
    }
    if (!(await projectService.fillProjectSettings(residencePath, { hammocToolsOverride: { preset: 'all' } }))) return;
    await recordFills(residencePath, [TOOLS_KEY]);
    await hammocMcpService.refreshToolVisibility();
  }

  /**
   * `finishing`: an open completing a creation — the settings go into fields still absent from
   * the accepted values only, so a person's pick saved in between stays (verify6 A).
   */
  private async writeInitialSettings(residencePath: string, finishing: boolean): Promise<boolean> {
    // BS-46: Claude first, and a limited or failing engine hands the message to the other one.
    // BS-47: Auto — the representative's conversations follow these, not a per-chat pick.
    const settings: UpdateProjectSettingsRequest = {
      modelOverride: REPRESENTATIVE_CLAUDE_MODEL,
      providerOverride: 'claude',
      engineFallback: true,
      ...REPRESENTATIVE_PERMISSION_SETTINGS.auto,
      // Story 61.2: Hami starts with every Hammoc tool (Epic 61 decision 7).
      hammocToolsOverride: { preset: 'all' },
    };
    if (await this.codexAccountHasModel(REPRESENTATIVE_CODEX_MODEL)) {
      settings.codexModelOverride = REPRESENTATIVE_CODEX_MODEL;
    }
    let toSave = settings;
    if (finishing) {
      const current = await this.readSettingsToFill(residencePath);
      if (!current) return this.oweInitialSettings(residencePath);
      toSave = Object.fromEntries(Object.entries(settings).filter(([key]) => current[key as keyof ProjectSettings] === undefined));
    }
    // RU-09.1.1 v2 #7 (verify5): like the fills, nothing is saved — and no fill recorded — while
    // the save cannot read the guarded record (or, finishing, a field it fills got a value
    // meanwhile); the next open finishes the creation (#18, verify6 A).
    if (Object.keys(toSave).length > 0 && !(await projectService.fillProjectSettings(residencePath, toSave, finishing))) {
      return this.oweInitialSettings(residencePath);
    }
    await recordFills(residencePath, [...Object.keys(REPRESENTATIVE_PERMISSION_SETTINGS.auto), TOOLS_KEY], false);
    return true;
  }

  private async oweInitialSettings(residencePath: string): Promise<false> {
    log.warn('Representative residence: the initial settings could not be saved — they wait for the next open');
    await recordFills(residencePath, [], true);
    return false;
  }

  private async codexAccountHasModel(modelId: string): Promise<boolean> {
    try {
      const { models, error } = await codexCliService.listModels();
      if (error) return false;
      return models.some((m) => m.id === modelId);
    } catch (err) {
      log.warn('Codex model list unavailable; residence keeps the global Codex model:', err);
      return false;
    }
  }

  /** Turn on the residence's context builder with the name file, the capability guide and NOTE.md — unless a manifest already exists. */
  private async registerNoteInjection(projectSlug: string): Promise<void> {
    const current = await contextBuilderService.readManifest(projectSlug);
    if (current.mtime) return;
    await contextBuilderService.writeManifest(projectSlug, {
      ...createDefaultContextBuilderManifest(),
      enabled: true,
      files: [REPRESENTATIVE_IDENTITY_FILE, REPRESENTATIVE_CAPABILITY_FILE, REPRESENTATIVE_NOTE_FILE],
    });
  }
}

/**
 * RU-09.1.1 v2 #19: which open-time defaults were already written (or found set) once — the
 * settings store cannot tell "cleared by a person" from "never written", this record can.
 * Hammoc's own file in the residence (like the name file); missing or broken = none yet.
 */
export const REPRESENTATIVE_FILLS_FILE = '.hammoc/representative-fills.json';
const TOOLS_KEY = 'hammocToolsOverride';

/** `initialSettingsOwed` (verify6 A): a save refused the initial settings — the next open writes them. */
async function readFillRecord(residencePath: string): Promise<{ filled: Set<string>; initialSettingsOwed: boolean }> {
  try {
    const parsed = JSON.parse(await fs.readFile(path.join(residencePath, ...REPRESENTATIVE_FILLS_FILE.split('/')), 'utf-8')) as { filled?: unknown; initialSettingsOwed?: unknown };
    return {
      filled: new Set(Array.isArray(parsed.filled) ? parsed.filled.filter((k): k is string => typeof k === 'string') : []),
      initialSettingsOwed: parsed.initialSettingsOwed === true,
    };
  } catch {
    return { filled: new Set(), initialSettingsOwed: false };
  }
}

async function readFills(residencePath: string): Promise<Set<string>> {
  return (await readFillRecord(residencePath)).filled;
}

/** `owed` given: the initial-settings debt is set (true) or settled (false) in the same write. */
async function recordFills(residencePath: string, keys: string[], owed?: boolean): Promise<void> {
  const { filled, initialSettingsOwed } = await readFillRecord(residencePath);
  const nextOwed = owed ?? initialSettingsOwed;
  if (keys.every((k) => filled.has(k)) && nextOwed === initialSettingsOwed) return;
  for (const k of keys) filled.add(k);
  const target = path.join(residencePath, ...REPRESENTATIVE_FILLS_FILE.split('/'));
  await fs.mkdir(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  const record = { version: 1, filled: [...filled].sort(), ...(nextOwed ? { initialSettingsOwed: true } : {}) };
  await fs.writeFile(tmp, JSON.stringify(record, null, 2), 'utf-8');
  await fs.rename(tmp, target);
}

async function fileExists(p: string): Promise<boolean> {
  try {
    return (await fs.stat(p)).isFile();
  } catch {
    return false;
  }
}

async function isDirectory(p: string): Promise<boolean> {
  try {
    return (await fs.stat(p)).isDirectory();
  } catch {
    return false;
  }
}

export const representativeService = new RepresentativeService();
