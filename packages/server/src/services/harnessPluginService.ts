/**
 * Story 28.1: Harness plugin service.
 *
 * Combines three user-scope files — `plugins/installed_plugins.json`,
 * `plugins/known_marketplaces.json`, and `settings.json` — into a card list
 * consumable by the "Harness Workbench → Plugins" panel. All file I/O is
 * delegated to `harnessService` so traversal guards, STALE_WRITE, and binary
 * detection are reused from Story 28.0.5.
 *
 * The service is intentionally read-heavy on `listCards` and narrow on
 * `toggleEnabled` — it touches only the `enabledPlugins` field of
 * `settings.json` via JSONC round-trip so comments and key order are
 * preserved.
 */

import path from 'path';
import fs from 'fs/promises';
import {
  HARNESS_ERRORS,
  type HarnessEnabledPluginsFormat,
  type HarnessInstalledPluginEntry,
  type HarnessPluginCard,
  type HarnessPluginComponentCounts,
  type HarnessPluginListResponse,
  type HarnessPluginManifest,
  type HarnessPluginToggleRequest,
  type HarnessPluginToggleResponse,
  type HarnessPluginType,
  type HarnessMarketplacePluginMeta,
  type HarnessPathRef,
  type HarnessEngineSkippedFile,
  type HarnessPluginSettingsLayer,
} from '@hammoc/shared';
import { harnessService } from './harnessService.js';
import { countPluginHookCards } from './harnessHookService.js';
import { projectService } from './projectService.js';
import { getUserHarnessRoot, resolveHarnessPath } from '../utils/harnessPaths.js';
import { applyJsoncPatch } from '../utils/structuredEditor.js';
import { isNotAFile, parseEngineJson, skippedSettingsFile, throwEngineSkipped } from '../utils/engineJson.js';
import { pluginManifestMcpParts, pluginMcpFileServers } from '../utils/pluginMcpServers.js';
import { directoryMarketLocation, readMarketManifest } from './marketplaceService.js';

function throwMapped(code: string, message: string, extras?: Record<string, unknown>): never {
  const err = new Error(message) as NodeJS.ErrnoException & Record<string, unknown>;
  err.code = code;
  if (extras) Object.assign(err, extras);
  throw err;
}

function isFileNotFound(err: unknown): boolean {
  return (err as NodeJS.ErrnoException)?.code === HARNESS_ERRORS.HARNESS_FILE_NOT_FOUND.code;
}

interface InstalledPluginsFile {
  version?: number;
  plugins?: Record<string, HarnessInstalledPluginEntry[] | HarnessInstalledPluginEntry>;
}

interface KnownMarketplacesFile {
  [marketName: string]: {
    source?: unknown;
    installLocation?: string;
    lastUpdated?: string;
  };
}

interface MarketplaceMetaFile {
  plugins?: HarnessMarketplacePluginMeta[];
}

interface SettingsEnabledRead {
  /** false = the settings file does not exist (mtime ''). */
  exists: boolean;
  enabled: Set<string>;
  /** Keys this file turns off explicitly (`"key": false` — object format only). */
  disabled: Set<string>;
  format: HarnessEnabledPluginsFormat;
  mtime: string;
  /** Content version of the text `raw` was parsed from (RU-15.1 v2 #3); '' when absent. */
  version: string;
  raw: unknown; // parsed settings.json root object (or `{}` when missing)
  /**
   * The original `enabledPlugins` value as stored in the file. Used to
   * preserve array element order when writing back without reordering.
   */
  originalField: unknown;
  /**
   * The engine skips this file — comments / trailing commas (RU-10.1.2 v2 #18): it
   * says nothing about any plugin, and Hammoc does not write it until it is rewritten.
   */
  engineSkipped?: HarnessEngineSkippedFile;
  /**
   * The path is not a file — a folder in its place (RU-10.1.2 v2 verify25 #33): the
   * engine passes over it, so it says nothing about any plugin; the list names this
   * absolute path, and a write to it is refused.
   */
  notAFile?: string;
}

/**
 * The settings files whose `enabledPlugins` the engine merges for a project, the
 * one that wins first: per key, local over project over user (measured with the
 * bundled CLI's `plugin list --json`, RU-10.1.2 #13). A file that does not name a
 * key has no say; no say anywhere is off.
 */
const LAYER_ORDER: HarnessPluginSettingsLayer[] = ['local', 'project', 'user'];

type SettingsLayers = Record<HarnessPluginSettingsLayer, SettingsEnabledRead | null>;

/** What one settings file says about a key — on, off, or nothing. */
function sayOf(read: SettingsEnabledRead | null, key: string): boolean | undefined {
  if (!read) return undefined;
  if (read.enabled.has(key)) return true;
  if (read.disabled.has(key)) return false;
  return undefined;
}

/** The layer whose value decides a key, among `layers` from `from` downwards. */
function decidingLayer(
  layers: SettingsLayers,
  key: string,
  from: HarnessPluginSettingsLayer = 'local',
): HarnessPluginSettingsLayer | undefined {
  return LAYER_ORDER.slice(LAYER_ORDER.indexOf(from)).find((layer) => sayOf(layers[layer], key) !== undefined);
}

function isOnIn(layers: SettingsLayers, key: string, from?: HarnessPluginSettingsLayer): boolean {
  const layer = decidingLayer(layers, key, from);
  return layer ? sayOf(layers[layer], key) === true : false;
}

class HarnessPluginService {
  async listCards(currentProjectSlug?: string): Promise<HarnessPluginListResponse> {
    const currentProjectPath = await this.resolveCurrentProjectPath(currentProjectSlug);

    // Step 1: installed_plugins.json (file absent → empty catalog, not an error)
    let installed: InstalledPluginsFile = {};
    try {
      const res = await harnessService.read({
        scope: 'user',
        relativePath: 'plugins/installed_plugins.json',
      });
      installed = this.parseJson<InstalledPluginsFile>(res.content ?? '', {});
    } catch (err) {
      if (!isFileNotFound(err)) throw err;
      const fallbackEnabled = await this.readEnabledPluginsFromSettings('user');
      return {
        cards: [],
        enabledPluginsFormat: 'object',
        currentProjectPath,
        settingsMtime: fallbackEnabled.mtime,
        settingsVersion: fallbackEnabled.version,
        engineSkipped: fallbackEnabled.engineSkipped ? [fallbackEnabled.engineSkipped] : [],
      };
    }

    // Steps 2–3 only fill the cards' optional `category`: a market list or a
    // market's marketplace.json that is absent, unparseable or of the wrong
    // shape leaves that metadata out and the list goes on (RU-10.1.2 v2 #22) —
    // only installed_plugins.json, the catalog itself, fails the list.
    // Step 2: known_marketplaces.json
    let marketplaces: KnownMarketplacesFile = {};
    try {
      const res = await harnessService.read({
        scope: 'user',
        relativePath: 'plugins/known_marketplaces.json',
      });
      const parsed = this.parseJsonOrUndefined(res.content ?? '');
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        marketplaces = parsed as KnownMarketplacesFile;
      }
    } catch {
      // Absent or unreadable — no market metadata.
    }

    // Step 3: per-market marketplace.json files (build a name→meta map), read
    // where the market panel reads them (a local-directory market at its
    // `installLocation`).
    const marketMetaByKey = new Map<string, HarnessMarketplacePluginMeta>();
    for (const marketName of Object.keys(marketplaces)) {
      let raw: string;
      try {
        raw = await readMarketManifest(marketName, directoryMarketLocation(marketplaces[marketName]));
      } catch {
        // Absent or unreadable (a folder in its place, a denied name) — no metadata for this market.
        continue;
      }
      const parsed = this.parseJsonOrUndefined(raw) as MarketplaceMetaFile | undefined;
      const metas = parsed && typeof parsed === 'object' ? parsed.plugins : undefined;
      if (!Array.isArray(metas)) continue;
      for (const meta of metas) {
        if (meta && typeof meta === 'object' && typeof meta.name === 'string' && meta.name) {
          marketMetaByKey.set(`${meta.name}@${marketName}`, meta);
        }
      }
    }

    // Step 4: enabledPlugins from the user, project and local settings files.
    // A card shows the state the engine merges from them (local > project >
    // user, RU-10.1.2 #13) and its toggle writes the file whose value decides
    // it — or, when none names the plugin, the card's install file (CLI
    // semantics: `/plugin install --scope project` writes enabledPlugins to the
    // project's settings.json).
    const routing = await this.readRouting(currentProjectSlug, currentProjectPath);

    // Step 5: build cards
    const cards: HarnessPluginCard[] = [];
    const plugins = installed.plugins ?? {};
    for (const [key, value] of Object.entries(plugins)) {
      const entries = Array.isArray(value) ? value : [value];
      const [pluginName, marketplace] = this.splitKey(key);
      for (const entry of entries) {
        if (!entry || typeof entry !== 'object') continue;
        const { settingsScope, enabledRead } = routing.route(key, entry);
        const card = await this.buildCard({
          key,
          pluginName,
          marketplace,
          entry,
          marketMeta: marketMetaByKey.get(key),
          enabled: isOnIn(routing.layers, key),
          settingsScope,
          settingsMtime: enabledRead.mtime,
          settingsVersion: enabledRead.version,
        });
        cards.push(card);
      }
    }

    return {
      cards,
      enabledPluginsFormat: routing.user.format,
      currentProjectPath,
      settingsMtime: routing.user.mtime,
      settingsVersion: routing.user.version,
      engineSkipped: LAYER_ORDER.flatMap((layer) => {
        const skipped = routing.layers[layer]?.engineSkipped;
        return skipped ? [skipped] : [];
      }),
      notAFile: LAYER_ORDER.flatMap((layer) => {
        const file = routing.layers[layer]?.notAFile;
        return file ? [file] : [];
      }),
    };
  }

  /**
   * Whether one installed plugin entry is on — the same rule its plugin card
   * shows, for the MCP and hook panels that list the plugin's servers and hooks
   * (RU-10.1.2 #10). A settings file that cannot be read leaves every plugin
   * reported as on, as those panels did before; the plugin panel itself
   * surfaces the parse error.
   */
  async enabledResolver(
    currentProjectSlug?: string,
  ): Promise<(key: string, entry?: HarnessInstalledPluginEntry) => boolean> {
    try {
      const currentProjectPath = await this.resolveCurrentProjectPath(currentProjectSlug);
      const routing = await this.readRouting(currentProjectSlug, currentProjectPath);
      return (key) => isOnIn(routing.layers, key);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      // A project that no longer resolves has no project layers — the user's settings
      // decide, so the panels listing plugin entries still render (RU-10.1.2 v2 #19).
      if (code === HARNESS_ERRORS.HARNESS_ROOT_MISSING.code && currentProjectSlug) return this.enabledResolver();
      if (code !== HARNESS_ERRORS.HARNESS_PARSE_ERROR.code) throw err;
      return () => true;
    }
  }

  /** The settings layers of `enabledPlugins` — project and local only with a project. */
  private async readLayers(currentProjectSlug: string | undefined): Promise<SettingsLayers> {
    const user = await this.readEnabledPluginsFromSettings('user');
    if (!currentProjectSlug) return { user, project: null, local: null };
    return {
      user,
      project: await this.readEnabledPluginsFromSettings('project', currentProjectSlug),
      local: await this.readEnabledPluginsFromSettings('local', currentProjectSlug),
    };
  }

  /** Step 4 of `listCards`: the settings file each install entry's toggle writes. */
  private async readRouting(currentProjectSlug: string | undefined, currentProjectPath: string | undefined) {
    const layers = await this.readLayers(currentProjectSlug);
    return {
      user: layers.user!,
      layers,
      route: (key: string, entry: HarnessInstalledPluginEntry): { settingsScope: HarnessPluginSettingsLayer; enabledRead: SettingsEnabledRead } => {
        const install = this.resolveSettingsRouting(entry, currentProjectPath);
        const settingsScope = decidingLayer(layers, key) ?? (install !== 'user' && layers[install] ? install : 'user');
        return { settingsScope, enabledRead: layers[settingsScope]! };
      },
    };
  }

  /**
   * The settings files a toggle would write, in write order — what a caller that
   * judges the toggle's target reads (RU-05.4 v2 verify6 #11). Refuses as the
   * toggle would (unknown key, another project's install, a stale `settingsScope`).
   */
  async toggleWrites(
    req: Pick<HarnessPluginToggleRequest, 'key' | 'enabled' | 'settingsScope'>,
    currentProjectSlug?: string,
  ): Promise<HarnessPluginSettingsLayer[]> {
    return (await this.planToggle(req, currentProjectSlug)).writes;
  }

  async toggleEnabled(
    req: HarnessPluginToggleRequest,
    currentProjectSlug?: string,
  ): Promise<HarnessPluginToggleResponse> {
    const { layers, writes } = await this.planToggle(req, currentProjectSlug);
    const targetScope = writes[0];
    const enabledRead = layers[targetScope]!;

    // Step 5 — Optimistic concurrency on the chosen file: its mtime and, when the
    // caller names it, its content version (RU-15.1 v2 #3 — a write that kept the
    // mtime on a coarse-mtime volume is refused too).
    if (
      (req.expectedMtime !== undefined && req.expectedMtime !== enabledRead.mtime)
      || (req.expectedVersion !== undefined && req.expectedVersion !== enabledRead.version)
    ) {
      throwMapped(
        HARNESS_ERRORS.HARNESS_STALE_WRITE.code,
        'settings.json changed on disk',
        {
          currentMtime: enabledRead.mtime,
          ...(enabledRead.exists ? { currentVersion: enabledRead.version } : {}),
        },
      );
    }

    // Step 6–7 — write the deciding file, then the files below it the plan turns off too.
    const first = await this.writeLayer(targetScope, enabledRead, req.key, req.enabled, layers, currentProjectSlug);
    for (const next of writes.slice(1)) {
      await this.writeLayer(next, layers[next]!, req.key, false, layers, currentProjectSlug);
    }
    return { success: true, mtime: first.mtime, version: first.version, appliedFormat: enabledRead.format };
  }

  /** Steps 1–4 of a toggle: the layers read and the files it writes, the deciding one first. */
  private async planToggle(
    req: Pick<HarnessPluginToggleRequest, 'key' | 'enabled' | 'settingsScope'>,
    currentProjectSlug: string | undefined,
  ): Promise<{ layers: SettingsLayers; writes: HarnessPluginSettingsLayer[] }> {
    // Step 1 — Load installed_plugins.json first. Existence check (step 2)
    // must precede scope gating / settings routing so an unknown key surfaces
    // as 404 rather than masquerading as 403 or hitting an unrelated read.
    let installed: InstalledPluginsFile = {};
    try {
      const res = await harnessService.read({
        scope: 'user',
        relativePath: 'plugins/installed_plugins.json',
      });
      installed = this.parseJson<InstalledPluginsFile>(res.content ?? '', {});
    } catch (err) {
      if (!isFileNotFound(err)) throw err;
    }

    const raw = installed.plugins?.[req.key];
    const entries = raw ? (Array.isArray(raw) ? raw : [raw]) : [];
    if (entries.length === 0) {
      throwMapped(
        HARNESS_ERRORS.HARNESS_PLUGIN_NOT_FOUND.code,
        `plugin key not installed: ${req.key}`,
      );
    }

    // Step 3 — Determine which settings.json this toggle should write to.
    // CLI semantics: a plugin installed with `--scope project` keeps its
    // enabledPlugins entry inside the project's settings.json, not the global
    // one (`--scope local`: its settings.local.json). So if any matching
    // `scope:project` or `scope:local` entry has `projectPath` equal
    // to the current session's project, we route to that project's settings.
    // Otherwise (only user-scope entries, or project entries that don't
    // match the current project), we fall through to the global settings or
    // surface HARNESS_PLUGIN_SCOPE_DENIED.
    const currentProjectPath = await this.resolveCurrentProjectPath(currentProjectSlug);
    const layers = await this.readLayers(currentProjectSlug);
    // The file whose value decides the plugin's state is the one the toggle
    // writes (RU-10.1.2 #13) — writing another would change nothing the engine
    // sees. A card naming another layer was listed before that changed.
    const decider = decidingLayer(layers, req.key);
    let targetScope: HarnessPluginSettingsLayer;
    if (decider) {
      if (req.settingsScope !== undefined && req.settingsScope !== decider) {
        throwMapped(HARNESS_ERRORS.HARNESS_STALE_WRITE.code, 'another settings file decides this plugin now', {
          currentMtime: layers[decider]!.mtime,
          ...(layers[decider]!.exists ? { currentVersion: layers[decider]!.version } : {}),
        });
      }
      targetScope = decider;
    } else {
      // No file names the plugin: its install's file (#12 — the toggled card's install).
      const picked = this.pickToggleTargetScope(entries, currentProjectPath, req.settingsScope);
      if (picked === 'denied' && req.settingsScope === 'local') {
        // A local card with no local install of this project was listed while the
        // local settings named the plugin (RU-11.1.2 v2 #41 keeps the install case).
        throwMapped(HARNESS_ERRORS.HARNESS_STALE_WRITE.code, 'the local settings no longer name this plugin', {
          currentMtime: layers.local?.mtime ?? '',
        });
      }
      if (picked === 'denied') {
        throwMapped(
          HARNESS_ERRORS.HARNESS_PLUGIN_SCOPE_DENIED.code,
          'project scope toggle requires the matching project context',
        );
      }
      targetScope = picked;
    }

    // Step 4 — Turning off where a lower file would still turn the plugin on writes
    // an explicit `false`; a list-format file cannot say false, so the next deciding
    // file below it is turned off too.
    const writes: HarnessPluginSettingsLayer[] = [targetScope];
    let format = layers[targetScope]!.format;
    let from = LAYER_ORDER[LAYER_ORDER.indexOf(targetScope) + 1];
    while (!req.enabled && format === 'array' && from && isOnIn(layers, req.key, from)) {
      const next = decidingLayer(layers, req.key, from)!;
      writes.push(next);
      format = layers[next]!.format;
      from = LAYER_ORDER[LAYER_ORDER.indexOf(next) + 1];
    }
    return { layers, writes };
  }

  /**
   * Set one plugin's state in one settings file, JSONC round-trip so comments and
   * order stay. `layers` is what the caller read; a lower file that would turn the
   * plugin back on makes turning off write `false` instead of removing the key.
   */
  private async writeLayer(
    layer: HarnessPluginSettingsLayer,
    read: SettingsEnabledRead,
    key: string,
    enabled: boolean,
    layers: SettingsLayers,
    projectSlug: string | undefined,
  ): Promise<{ mtime: string; version: string }> {
    const below = LAYER_ORDER[LAYER_ORDER.indexOf(layer) + 1];
    const lowerTurnsOn = below !== undefined && isOnIn(layers, key, below);
    const ref = this.settingsRefOf(layer, projectSlug);
    // A path that is not a file cannot take the change (RU-10.1.2 v2 verify25 #33).
    if (read.notAFile) throwMapped(HARNESS_ERRORS.HARNESS_NOT_A_FILE.code, `${ref.relativePath ?? 'settings.json'} is not a file`);
    // A file the engine skips would not take the change either (RU-10.1.2 v2 #18).
    if (read.engineSkipped) throwEngineSkipped(ref.relativePath ?? 'settings.json', read.engineSkipped);
    const updated = this.computeUpdatedEnabled(read.originalField, read.format, key, enabled, !enabled && lowerTurnsOn);
    const ops = [{ path: ['enabledPlugins'], value: updated }];
    if (!read.exists) {
      // No settings file yet (RU-10.1.2 #14): turning off with nothing below to
      // override has nothing to remove; otherwise the file (and its `.claude/`
      // folder) is created — exclusively, so a file another writer made since
      // the read is a STALE_WRITE, not overwritten.
      if (!enabled && !lowerTurnsOn) return { mtime: '', version: '' };
      const { absolutePath } = await resolveHarnessPath(ref);
      await fs.mkdir(path.dirname(absolutePath), { recursive: true });
      const created = await harnessService.write(ref, { content: applyJsoncPatch('{}\n', ops) }, { exclusiveCreate: true });
      return { mtime: created.mtime, version: created.version };
    }
    const write = await harnessService.patchStructured(ref, {
      format: 'jsonc',
      ops,
      expectedMtime: read.mtime,
      // The update was computed from this text — refuse when the file no longer holds it.
      expectedVersion: read.version,
    });
    return { mtime: write.mtime, version: write.version };
  }

  private settingsRefOf(layer: HarnessPluginSettingsLayer, projectSlug: string | undefined): HarnessPathRef {
    if (layer === 'user') return { scope: 'user', relativePath: 'settings.json' };
    if (!projectSlug) {
      throwMapped(HARNESS_ERRORS.HARNESS_ROOT_MISSING.code, `projectSlug required for the ${layer} settings`);
    }
    return { scope: 'project', projectSlug, relativePath: layer === 'local' ? 'settings.local.json' : 'settings.json' };
  }

  /**
   * Decide which settings.json a toggle should write to (or that the toggle
   * should be denied entirely). Mirrors the CLI's install-time scope choice.
   *
   * - A `scope:local` entry whose `projectPath` matches the current project
   *   → write to the project's settings.local.json (RU-11.1.2 v2 #41).
   * - Any `scope:project` entry whose `projectPath` matches the current
   *   project → write to the project's settings.json.
   * - Only `scope:user` entries → write to the global settings.json.
   * - Project or local entries with no matching projectPath, and no
   *   user-scope entry → deny (HARNESS_PLUGIN_SCOPE_DENIED). This keeps us
   *   from silently writing project-scoped state into the wrong file.
   *
   * `cardScope` is the toggled card's own `settingsScope` (RU-10.1.2 #12): a
   * plugin installed for the user AND this project has one card per install,
   * and the switch on the user card writes the user file. Without it the
   * engine's install order wins (local, then project, then user). A scope no
   * entry routes to is denied.
   */
  private pickToggleTargetScope(
    entries: HarnessInstalledPluginEntry[],
    currentProjectPath: string | undefined,
    cardScope?: HarnessPluginSettingsLayer,
  ): HarnessPluginSettingsLayer | 'denied' {
    const ownsInstall = (scope: 'project' | 'local') => currentProjectPath !== undefined && entries.some((e) =>
      e.scope === scope && typeof e.projectPath === 'string' && this.samePath(e.projectPath, currentProjectPath),
    );
    const hasUserEntry = entries.some((e) => e.scope === 'user');
    if (cardScope === 'local') return ownsInstall('local') ? 'local' : 'denied';
    if (cardScope === 'project') return ownsInstall('project') ? 'project' : 'denied';
    if (cardScope === 'user') return hasUserEntry ? 'user' : 'denied';
    if (ownsInstall('local')) return 'local';
    if (ownsInstall('project')) return 'project';
    if (hasUserEntry) return 'user';
    // Only other projects' entries remain → safe deny.
    return 'denied';
  }

  // ---- internals ---------------------------------------------------------

  /**
   * Decide which settings file a card's toggle targets when no file names the
   * plugin. Mirrors `pickToggleTargetScope` but for the single-entry list-card
   * path, where we know exactly which entry is being routed. A `scope:project`
   * or `scope:local` entry with a matching `projectPath` → its own layer
   * (RU-11.1.2 v2 #41). Anything else → user (the toggle may still be gated on the toggle path
   * if the entry's projectPath disagrees with the current project — see
   * pickToggleTargetScope's deny branch).
   */
  private resolveSettingsRouting(
    entry: HarnessInstalledPluginEntry,
    currentProjectPath: string | undefined,
  ): HarnessPluginSettingsLayer {
    if (
      (entry.scope === 'project' || entry.scope === 'local')
      && currentProjectPath
      && typeof entry.projectPath === 'string'
      && this.samePath(entry.projectPath, currentProjectPath)
    ) {
      return entry.scope;
    }
    return 'user';
  }

  private async readEnabledPluginsFromSettings(
    scope: HarnessPluginSettingsLayer = 'user',
    projectSlug?: string,
  ): Promise<SettingsEnabledRead> {
    try {
      const ref = this.settingsRefOf(scope === 'user' || !projectSlug ? 'user' : scope, projectSlug);
      // The edit read (full text, binary refused as HARNESS_PARSE_ERROR) and the
      // settings parse every harness reader shares — the engine's: a BOM and a
      // blank file read as before, and a file with comments or trailing commas is
      // one the engine skips, so its `enabledPlugins` turn nothing on or off
      // (RU-10.1.2 #11, v2 #18).
      const res = await harnessService.readForEdit(ref);
      const doc = parseEngineJson(res.content);
      if (!doc.ok && doc.engineSkipped) {
        return {
          exists: true,
          enabled: new Set(),
          disabled: new Set(),
          format: 'object',
          mtime: res.mtime,
          version: res.version,
          raw: {},
          originalField: undefined,
          engineSkipped: await skippedSettingsFile(ref, res),
        };
      }
      if (!doc.ok || (doc.value !== undefined && (!doc.value || typeof doc.value !== 'object' || Array.isArray(doc.value)))) {
        throwMapped(HARNESS_ERRORS.HARNESS_PARSE_ERROR.code, 'settings.json is not valid JSON');
      }
      const parsed = (doc.value ?? {}) as Record<string, unknown>;
      const base = { exists: true, mtime: res.mtime, version: res.version, raw: parsed, disabled: new Set<string>() };
      const field = parsed['enabledPlugins'];
      if (field === undefined || field === null) {
        return { ...base, enabled: new Set(), format: 'object', originalField: undefined };
      }
      if (Array.isArray(field)) {
        const enabled = new Set<string>(field.filter((v): v is string => typeof v === 'string'));
        return { ...base, enabled, format: 'array', originalField: field };
      }
      if (typeof field === 'object') {
        const enabled = new Set<string>();
        for (const [k, v] of Object.entries(field as Record<string, unknown>)) {
          if (v === true) enabled.add(k);
          else if (v === false) base.disabled.add(k);
        }
        return { ...base, enabled, format: 'object', originalField: field };
      }
      // Unknown shape — treat as missing but keep `object` as the write default.
      return { ...base, enabled: new Set(), format: 'object', originalField: undefined };
    } catch (err) {
      if (isNotAFile(err)) {
        const ref = this.settingsRefOf(scope === 'user' || !projectSlug ? 'user' : scope, projectSlug);
        return {
          exists: true,
          enabled: new Set(),
          disabled: new Set(),
          format: 'object',
          mtime: '',
          version: '',
          raw: {},
          originalField: undefined,
          notAFile: (await resolveHarnessPath(ref)).absolutePath,
        };
      }
      if (isFileNotFound(err)) {
        return {
          exists: false,
          enabled: new Set(),
          disabled: new Set(),
          format: 'object',
          mtime: '',
          version: '',
          raw: {},
          originalField: undefined,
        };
      }
      throw err;
    }
  }

  /** `explicitOff`: turn off with `false` (object format) — a lower file would turn the key on. */
  private computeUpdatedEnabled(
    original: unknown,
    format: HarnessEnabledPluginsFormat,
    key: string,
    enabled: boolean,
    explicitOff = false,
  ): unknown {
    if (format === 'array') {
      const arr = Array.isArray(original)
        ? (original.filter((v): v is string => typeof v === 'string'))
        : [];
      if (enabled) {
        return arr.includes(key) ? [...arr] : [...arr, key];
      }
      return arr.filter((k) => k !== key);
    }
    // object format
    const obj = (original && typeof original === 'object' && !Array.isArray(original))
      ? { ...(original as Record<string, unknown>) }
      : {};
    if (enabled) {
      obj[key] = true;
    } else if (explicitOff) {
      obj[key] = false;
    } else {
      delete obj[key];
    }
    return obj;
  }

  private async resolveCurrentProjectPath(slug?: string): Promise<string | undefined> {
    if (!slug) return undefined;
    try {
      return await projectService.resolveOriginalPath(slug);
    } catch {
      return undefined;
    }
  }

  private splitKey(key: string): [name: string, marketplace: string] {
    const at = key.lastIndexOf('@');
    if (at <= 0) return [key, ''];
    return [key.slice(0, at), key.slice(at + 1)];
  }

  private samePath(a: string, b: string): boolean {
    const na = path.resolve(a);
    const nb = path.resolve(b);
    // Windows path comparisons are case-insensitive in practice.
    return process.platform === 'win32'
      ? na.toLowerCase() === nb.toLowerCase()
      : na === nb;
  }

  private parseJson<T>(content: string, fallback: T): T {
    const trimmed = content.trim();
    if (!trimmed) return fallback;
    try {
      return JSON.parse(trimmed) as T;
    } catch {
      throwMapped(HARNESS_ERRORS.HARNESS_PARSE_ERROR.code, 'malformed JSON catalog');
    }
  }

  /** The parsed JSON of optional metadata — undefined when empty or not JSON. */
  private parseJsonOrUndefined(content: string): unknown {
    try {
      return JSON.parse(content.trim());
    } catch {
      return undefined;
    }
  }

  private async buildCard(params: {
    key: string;
    pluginName: string;
    marketplace: string;
    entry: HarnessInstalledPluginEntry;
    marketMeta?: HarnessMarketplacePluginMeta;
    enabled: boolean;
    settingsScope: HarnessPluginSettingsLayer;
    settingsMtime: string;
    settingsVersion: string;
  }): Promise<HarnessPluginCard> {
    const { key, pluginName, marketplace, entry, marketMeta, enabled, settingsScope, settingsMtime, settingsVersion } = params;
    const counts = await this.countComponents(entry.installPath);
    const manifest = await this.readManifest(entry.installPath);
    const pluginType: HarnessPluginType = this.decideType(counts);
    const versionShort = (entry.gitCommitSha ?? entry.version ?? '').slice(0, 7);

    return {
      key,
      name: pluginName,
      marketplace,
      version: versionShort,
      scope: entry.scope,
      category: marketMeta?.category,
      projectPath: entry.projectPath,
      enabled,
      pluginType,
      componentCounts: counts,
      manifest,
      settingsScope,
      settingsMtime,
      settingsVersion,
    };
  }

  private decideType(counts: HarnessPluginComponentCounts): HarnessPluginType {
    const onlyMcp = counts.skills === 0
      && counts.commands === 0
      && counts.agents === 0
      && counts.hooks === 0
      && counts.mcpServers > 0;
    return onlyMcp ? 'external-mcp' : 'standard';
  }

  /**
   * Enumerate plugin bundle components. Uses direct `fs` access rather than
   * `harnessService.list` because the install path may live under
   * `~/.claude/plugins/cache/...` but the exact nesting is vendor-controlled
   * and we don't want each subdir to round-trip through the traversal guard
   * individually. We still refuse to enumerate any path that isn't contained
   * in `~/.claude` (per AC — fallback all-zero).
   */
  private async countComponents(installPath: string): Promise<HarnessPluginComponentCounts> {
    const zero: HarnessPluginComponentCounts = {
      skills: 0, commands: 0, agents: 0, hooks: 0, mcpServers: 0,
    };
    if (!installPath || typeof installPath !== 'string') return zero;
    const userRoot = path.resolve(getUserHarnessRoot());
    const abs = path.resolve(installPath);
    if (abs !== userRoot && !abs.startsWith(userRoot + path.sep)) {
      return zero;
    }

    const [skills, commands, agents, hooks, mcpServers] = await Promise.all([
      this.countSkillsDir(path.join(abs, 'skills')),
      this.countMarkdownFiles(path.join(abs, 'commands')),
      this.countMarkdownFiles(path.join(abs, 'agents')),
      countPluginHookCards(path.join(abs, 'hooks', 'hooks.json')),
      this.countMcpServers(abs),
    ]);
    return { skills, commands, agents, hooks, mcpServers };
  }

  private async countSkillsDir(dir: string): Promise<number> {
    try {
      const entries = await fs.readdir(dir, { withFileTypes: true });
      let n = 0;
      for (const ent of entries) {
        if (!ent.isDirectory()) continue;
        try {
          await fs.access(path.join(dir, ent.name, 'SKILL.md'));
          n += 1;
        } catch {
          // no SKILL.md → skip
        }
      }
      return n;
    } catch {
      return 0;
    }
  }

  private async countMarkdownFiles(dir: string): Promise<number> {
    try {
      const entries = await fs.readdir(dir, { withFileTypes: true });
      let n = 0;
      for (const ent of entries) {
        if (ent.isFile() && ent.name.toLowerCase().endsWith('.md')) n += 1;
      }
      return n;
    } catch {
      return 0;
    }
  }

  /**
   * The MCP servers a plugin gives the engine — its `.mcp.json` (wrapped or flat)
   * and its manifest's `mcpServers` (servers, servers files, or an array of those),
   * read the way the MCP panel lists them, so the count matches its cards
   * (RU-10.1.2 v2 #20 · #20 new-A). A name in several places counts once.
   */
  private async countMcpServers(installRoot: string): Promise<number> {
    const readJson = async (file: string): Promise<unknown> => {
      try {
        return JSON.parse(await fs.readFile(file, 'utf-8'));
      } catch {
        return undefined;
      }
    };
    const names = new Set<string>();
    const addFile = async (file: string): Promise<void> => {
      for (const name of Object.keys(pluginMcpFileServers(await readJson(file)) ?? {})) names.add(name);
    };
    const pluginMcp = path.join(installRoot, '.mcp.json');
    await addFile(pluginMcp);
    const manifest = await readJson(path.join(installRoot, '.claude-plugin', 'plugin.json'));
    const field = manifest && typeof manifest === 'object' ? (manifest as Record<string, unknown>).mcpServers : undefined;
    for (const part of pluginManifestMcpParts(field, installRoot) ?? []) {
      if (part.kind === 'inline') {
        for (const name of Object.keys(part.servers)) names.add(name);
      } else if (part.absoluteFile !== pluginMcp) {
        await addFile(part.absoluteFile);
      }
    }
    return names.size;
  }

  private async readManifest(installPath: string): Promise<HarnessPluginManifest | undefined> {
    try {
      const file = path.join(installPath, '.claude-plugin', 'plugin.json');
      const content = await fs.readFile(file, 'utf-8');
      const parsed = JSON.parse(content) as Partial<HarnessPluginManifest> & { name?: string };
      if (!parsed?.name) return undefined;
      return {
        name: parsed.name,
        description: parsed.description,
        author: parsed.author,
        version: parsed.version,
      };
    } catch {
      return undefined;
    }
  }
}

export const harnessPluginService = new HarnessPluginService();
