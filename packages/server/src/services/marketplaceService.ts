/**
 * Story 31.4: Plugin marketplace catalog service (read-only).
 *
 * Surfaces the *full* `plugins[]` catalog from each registered marketplace —
 * the entries Story 28.1 `harnessPluginService.listCards` deliberately discards
 * (it keeps only installed cards). Builds a unified catalog by reading:
 *   - `plugins/known_marketplaces.json`           → registered market names
 *   - `plugins/marketplaces/<name>/.claude-plugin/marketplace.json` → plugins[]
 *   - `plugins/installed_plugins.json`            → installed flag join (AC1.d)
 *
 * Design constraints (Story 31.4):
 *   - 28.1 `harnessPluginService` is NOT modified — this is a separate
 *     read-only service so the stable toggle/list path cannot regress.
 *   - Per-market parse failures are isolated into `errors[]` instead of
 *     aborting the whole catalog (AC5) — unlike 28.1 which re-throws.
 *   - Plugin type is decided by the `source` path prefix (AC1.c), not by
 *     component counts, because unbuilt catalog entries have no installPath.
 *   - Component counts are reimplemented here (not extracted from 28.1) so the
 *     stable service is untouched and because the input is a *market repo
 *     source dir*, not an installPath. De-dup is an optional later cleanup.
 *   - Catalog file reads under `~/.claude` go through `harnessService.read`
 *     (traversal guard). A local-directory market is read from the
 *     `installLocation` Claude Code recorded for it. The market repo
 *     source-dir enumeration uses direct `fs` and refuses any path outside
 *     that market's directory.
 */

import path from 'path';
import fs from 'fs/promises';
import {
  HARNESS_ERRORS,
  type HarnessMarketplaceCatalogEntry,
  type HarnessMarketplaceCatalogError,
  type HarnessMarketplaceCatalogResponse,
  type HarnessMarketplaceFormatWarning,
  type HarnessPluginType,
  type HarnessPluginComponentCounts,
} from '@hammoc/shared';
import { harnessService } from './harnessService.js';
import { projectService } from './projectService.js';
import { getUserHarnessRoot } from '../utils/harnessPaths.js';

/** installed_plugins.json `version` values this service understands (AC6). */
const KNOWN_INSTALLED_VERSIONS = new Set<number>([1, 2]);

// --- raw on-disk shapes -----------------------------------------------------

interface KnownMarketplacesFile {
  [marketName: string]: unknown;
}

interface MarketplacePluginMetaRaw {
  name?: string;
  description?: string;
  version?: string;
  author?: { name?: string; email?: string } | string;
  category?: string;
  /**
   * A relative path string (`./plugins/x`) or, in Claude Code's object form,
   * a remote source (`{ source: 'github', repo: 'owner/repo' }`, `{ source: 'url', … }`).
   */
  source?: unknown;
}

interface MarketplaceMetaFile {
  plugins?: unknown;
}

interface InstalledEntryRaw {
  scope?: string;
  projectPath?: string;
}

interface InstalledPluginsFile {
  version?: number;
  plugins?: Record<string, InstalledEntryRaw[] | InstalledEntryRaw>;
}

// --- helpers ---------------------------------------------------------------

function isFileNotFound(err: unknown): boolean {
  return (err as NodeJS.ErrnoException)?.code === HARNESS_ERRORS.HARNESS_FILE_NOT_FOUND.code;
}

/**
 * AC1.c: type from `source` path prefix. `./external_plugins/...` → external
 * MCP wrapper; everything else (`./plugins/...`) → standard. An object-form
 * source (a plugin fetched from its own repo/URL) has no path prefix and is a
 * standard plugin (RU-10.2.2 v2 #9 — it used to throw and fail the catalog).
 */
function decideTypeFromSource(source: unknown): HarnessPluginType {
  if (typeof source !== 'string') return 'standard';
  const s = source.replace(/^\.\//, '');
  return s.startsWith('external_plugins/') ? 'external-mcp' : 'standard';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * The folder of a market registered from a local directory — where Claude Code
 * recorded it (`installLocation`, RU-10.2.2 v2 #12). undefined for a cloned market
 * (github/git/url), whose folder is `plugins/marketplaces/<name>/`. The plugin panel
 * reads market metadata through the same rule (RU-10.1.2 v2 #22).
 */
export function directoryMarketLocation(knownEntry: unknown): string | undefined {
  return isRecord(knownEntry)
    && isRecord(knownEntry.source) && knownEntry.source.source === 'directory'
    && typeof knownEntry.installLocation === 'string'
    && path.isAbsolute(knownEntry.installLocation)
    ? knownEntry.installLocation
    : undefined;
}

/**
 * Read a market's `.claude-plugin/marketplace.json`. A clone under
 * `~/.claude/plugins/marketplaces/<name>/` goes through `harnessService.read`
 * (traversal guard on the name); a market whose `installLocation` Claude Code
 * recorded (a local directory) is read from there.
 */
export async function readMarketManifest(marketName: string, installLocation: string | undefined): Promise<string> {
  if (!installLocation) {
    const res = await harnessService.read({
      scope: 'user',
      relativePath: `plugins/marketplaces/${marketName}/.claude-plugin/marketplace.json`,
    });
    return res.content ?? '';
  }
  try {
    return await fs.readFile(path.join(installLocation, '.claude-plugin', 'marketplace.json'), 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      const notFound = new Error('marketplace.json not found') as NodeJS.ErrnoException;
      notFound.code = HARNESS_ERRORS.HARNESS_FILE_NOT_FOUND.code;
      throw notFound;
    }
    throw err;
  }
}

/** Install scopes bound to one project directory (`projectPath`) rather than the user. */
const PROJECT_BOUND_SCOPES = new Set(['project', 'local']);

function samePath(a: string, b: string): boolean {
  const na = path.resolve(a);
  const nb = path.resolve(b);
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

function isLikelyMcpServerEntry(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  return (
    typeof rec.command === 'string'
    || typeof rec.url === 'string'
    || typeof rec.type === 'string'
    || typeof rec.transport === 'string'
  );
}

// Component counters — reimplemented from 28.1 `countComponents` + 4 helpers.
// Kept private to this module (not shared util) per Story 31.4 A.1 rationale.

async function countSkillsDir(dir: string): Promise<number> {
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

async function countMarkdownFiles(dir: string): Promise<number> {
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

async function countHooksJson(file: string): Promise<number> {
  try {
    const content = await fs.readFile(file, 'utf-8');
    const parsed = JSON.parse(content) as { hooks?: Record<string, unknown[]> };
    const hooks = parsed?.hooks;
    if (!hooks || typeof hooks !== 'object') return 0;
    return Object.values(hooks)
      .filter(Array.isArray)
      .reduce((sum, arr) => sum + (arr as unknown[]).length, 0);
  } catch {
    return 0;
  }
}

async function countMcpServers(file: string): Promise<number> {
  try {
    const content = await fs.readFile(file, 'utf-8');
    const parsed = JSON.parse(content) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return 0;
    const wrapper = (parsed as { mcpServers?: unknown }).mcpServers;
    if (wrapper && typeof wrapper === 'object' && !Array.isArray(wrapper)) {
      return Object.keys(wrapper as Record<string, unknown>).length;
    }
    let n = 0;
    for (const value of Object.values(parsed)) {
      if (isLikelyMcpServerEntry(value)) n += 1;
    }
    return n;
  } catch {
    return 0;
  }
}

class MarketplaceService {
  /**
   * Build the unified catalog. Never throws on per-market, installed-file or
   * registry-file problems — they degrade into `errors[]` / `formatWarning` /
   * `registryWarning` (AC5/AC6).
   */
  async listCatalog(currentProjectSlug?: string): Promise<HarnessMarketplaceCatalogResponse> {
    const currentProjectPath = await this.resolveCurrentProjectPath(currentProjectSlug);
    const userRoot = path.resolve(getUserHarnessRoot());

    // Step 1: known_marketplaces.json. Absent or blank → no markets, an empty
    // catalog with no signal. Unreadable (bad JSON, not an object) → still an
    // empty catalog, but flagged: the registry is what lists the markets, so the
    // panel must not read it as "no markets registered — add one" (RU-10.2.2 v2 #28).
    let known: KnownMarketplacesFile = {};
    let content: string;
    try {
      const res = await harnessService.read({
        scope: 'user',
        relativePath: 'plugins/known_marketplaces.json',
      });
      content = (res.content ?? '').trim();
    } catch (err) {
      if (!isFileNotFound(err)) throw err;
      return { marketplaces: [], entries: [], errors: [] };
    }
    if (content) {
      let parsedKnown: unknown;
      try {
        parsedKnown = JSON.parse(content);
      } catch {
        return { marketplaces: [], entries: [], errors: [], registryWarning: { reason: 'parseError' } };
      }
      if (!isRecord(parsedKnown)) {
        return { marketplaces: [], entries: [], errors: [], registryWarning: { reason: 'unexpectedShape' } };
      }
      known = parsedKnown as KnownMarketplacesFile;
    }
    const marketplaces = Object.keys(known).filter((k) => k && typeof k === 'string');

    // Step 2+3: per-market marketplace.json → catalog entries; isolate failures.
    const entries: HarnessMarketplaceCatalogEntry[] = [];
    const errors: HarnessMarketplaceCatalogError[] = [];

    for (const marketName of marketplaces) {
      // RU-10.2.2 v2 #12: a market registered from a local directory is read
      // where Claude Code recorded it (`installLocation`), not from a clone
      // under `plugins/marketplaces/` that does not exist for it.
      // Cloned markets (github/git/url) keep reading the clone dir.
      const installLocation = directoryMarketLocation(known[marketName]);
      const marketDir = installLocation
        ?? path.join(userRoot, 'plugins', 'marketplaces', marketName);

      let raw: string;
      try {
        raw = await readMarketManifest(marketName, installLocation);
      } catch (err) {
        errors.push({
          marketplace: marketName,
          code: isFileNotFound(err)
            ? HARNESS_ERRORS.HARNESS_FILE_NOT_FOUND.code
            : HARNESS_ERRORS.HARNESS_PARSE_ERROR.code,
        });
        continue;
      }

      // RU-10.2.2 v2 #10: a manifest that parses but has the wrong shape
      // (`null`, `plugins` not an array) is this market's error, not the
      // catalog's.
      let plugins: unknown[];
      try {
        const meta = JSON.parse(raw) as MarketplaceMetaFile | null;
        if (!isRecord(meta)) throw new Error('marketplace.json is not an object');
        if (meta.plugins !== undefined && !Array.isArray(meta.plugins)) {
          throw new Error('marketplace.json plugins is not an array');
        }
        plugins = (meta.plugins as unknown[] | undefined) ?? [];
      } catch {
        errors.push({ marketplace: marketName, code: HARNESS_ERRORS.HARNESS_PARSE_ERROR.code });
        continue;
      }

      for (const item of plugins) {
        if (!isRecord(item)) continue;
        const plugin = item as MarketplacePluginMetaRaw;
        if (typeof plugin.name !== 'string' || !plugin.name) continue;
        const entry: HarnessMarketplaceCatalogEntry = {
          key: `${plugin.name}@${marketName}`,
          name: plugin.name,
          marketplace: marketName,
          description: plugin.description,
          version: plugin.version,
          author: plugin.author,
          category: plugin.category,
          pluginType: decideTypeFromSource(plugin.source),
          ...(typeof plugin.source === 'string' ? { source: plugin.source } : {}),
          installed: false, // filled in step 4
        };
        const counts = await this.countComponentsForSource(marketDir, plugin.source);
        if (counts) entry.componentCounts = counts;
        entries.push(entry);
      }
    }

    // Step 4: installed_plugins.json join + format warning (AC1.d / AC6).
    const { installedKeys, formatWarning } = await this.readInstalledState(currentProjectPath);
    for (const entry of entries) {
      entry.installed = installedKeys.has(entry.key);
    }

    return {
      marketplaces,
      entries,
      errors,
      ...(formatWarning ? { formatWarning } : {}),
    };
  }

  /**
   * Read installed_plugins.json into a set of installed keys + an optional
   * format warning. Absent file → no installs, no warning (normal). Unknown
   * version / wrong shape / parse error → degrade with a warning (AC6).
   */
  private async readInstalledState(
    currentProjectPath: string | undefined,
  ): Promise<{ installedKeys: Set<string>; formatWarning?: HarnessMarketplaceFormatWarning }> {
    const installedKeys = new Set<string>();
    let content: string;
    try {
      const res = await harnessService.read({
        scope: 'user',
        relativePath: 'plugins/installed_plugins.json',
      });
      content = res.content ?? '';
    } catch (err) {
      if (isFileNotFound(err)) return { installedKeys };
      throw err;
    }

    let parsed: InstalledPluginsFile;
    try {
      parsed = JSON.parse(content) as InstalledPluginsFile;
    } catch {
      return { installedKeys, formatWarning: { reason: 'parseError' } };
    }
    // RU-10.2.2 v2 #10: valid JSON that is not an object (`null`, an array)
    // degrades like any other wrong shape instead of throwing.
    if (!isRecord(parsed)) {
      return { installedKeys, formatWarning: { reason: 'unexpectedShape' } };
    }

    let formatWarning: HarnessMarketplaceFormatWarning | undefined;
    if (typeof parsed.version === 'number' && !KNOWN_INSTALLED_VERSIONS.has(parsed.version)) {
      formatWarning = { detectedVersion: parsed.version, reason: 'unrecognizedVersion' };
    }

    const plugins = parsed.plugins;
    if (plugins && typeof plugins === 'object' && !Array.isArray(plugins)) {
      for (const [key, value] of Object.entries(plugins)) {
        const arr = Array.isArray(value) ? value : [value];
        const installed = arr.some((e) => {
          if (!e || typeof e !== 'object') return false;
          // RU-10.2.2 v2 #11: `local` installs belong to one repository just
          // like `project` ones — only the project they were made in sees them.
          if (typeof e.scope === 'string' && PROJECT_BOUND_SCOPES.has(e.scope)) {
            return (
              !!currentProjectPath
              && typeof e.projectPath === 'string'
              && samePath(e.projectPath, currentProjectPath)
            );
          }
          // user scope (or unspecified) → globally installed
          return true;
        });
        if (installed) installedKeys.add(key);
      }
    } else if (plugins !== undefined) {
      formatWarning = formatWarning ?? {
        detectedVersion: typeof parsed.version === 'number' ? parsed.version : undefined,
        reason: 'unexpectedShape',
      };
    }

    return { installedKeys, formatWarning };
  }

  /**
   * Best-effort component tally from the market repo source dir
   * (`<marketDir>/<source>/`). Returns undefined when the dir is missing or
   * resolves outside the market dir (type badge still renders without counts).
   */
  private async countComponentsForSource(
    marketDir: string,
    source: unknown,
  ): Promise<HarnessPluginComponentCounts | undefined> {
    if (!source || typeof source !== 'string') return undefined;
    const root = path.resolve(marketDir);
    const rel = source.replace(/^\.\//, '');
    const abs = path.resolve(root, rel);
    // Refuse anything outside the market dir (defends against `..` in source).
    if (abs !== root && !abs.startsWith(root + path.sep)) return undefined;
    try {
      const stat = await fs.stat(abs);
      if (!stat.isDirectory()) return undefined;
    } catch {
      return undefined;
    }
    const [skills, commands, agents, hooks, mcpServers] = await Promise.all([
      countSkillsDir(path.join(abs, 'skills')),
      countMarkdownFiles(path.join(abs, 'commands')),
      countMarkdownFiles(path.join(abs, 'agents')),
      countHooksJson(path.join(abs, 'hooks', 'hooks.json')),
      countMcpServers(path.join(abs, '.mcp.json')),
    ]);
    return { skills, commands, agents, hooks, mcpServers };
  }

  private async resolveCurrentProjectPath(slug?: string): Promise<string | undefined> {
    if (!slug) return undefined;
    try {
      return await projectService.resolveOriginalPath(slug);
    } catch {
      return undefined;
    }
  }

}

export const marketplaceService = new MarketplaceService();
