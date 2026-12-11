/**
 * Story 40.6: Bundled skills sync + hammoc plugin catalog registration.
 *
 * Deploys the git-tracked bundled-skill sources into the hammoc plugin bundle
 * at server boot and registers the bundle in the Claude Code plugin catalog:
 *
 *   packages/bundled-skills/<name>/  →  ~/.claude/plugins/hammoc/skills/<name>/
 *   + plugins/hammoc/.claude-plugin/marketplace.json  (synthetic self-marketplace — the plugin
 *                                         folder is its own `directory` marketplace root)
 *   + plugins/known_marketplaces.json    (add-if-absent `hammoc` marketplace; 1.x entries migrated)
 *   + plugins/installed_plugins.json     (add-if-absent `hammoc@hammoc` entry, version:2)
 *   + settings.json enabledPlugins       (first registration only — see below)
 *   + .claude-plugin/plugin.json         (via hammocMcpService.ensurePluginManifest)
 *
 * Why a synthetic marketplace (probe-measured 2026-07-15, four isolated engine
 * boots): the engine's catalog loader ignores a bare `hammoc` key regardless of
 * the catalog file's `version`, and ignores a `hammoc@hammoc` key when the
 * marketplace files are missing OR when installed_plugins.json says version:1.
 * The ONLY catalog combination that loads is `name@marketplace` key + version:2
 * + known_marketplaces entry + marketplace.json listing the plugin — i.e. the
 * exact file set the CLI itself maintains for real marketplace installs.
 * Skills then surface as `hammoc:<skill>` (plugin NAME namespace, not the key).
 *
 * The copy step follows `manualSyncService.syncBundledDocs` verbatim: package
 * version compared against a version file, full resync on mismatch OR partial
 * deletion, version file written only when every copy succeeded. Everything is
 * best-effort — a failure never blocks server startup (fire-and-forget from
 * index.ts), and the idempotent boot re-run is the recovery mechanism.
 *
 * CLI-owned files discipline: `installed_plugins.json`, `known_marketplaces.json`
 * and `settings.json` belong to Claude Code, which may rewrite or wipe them at
 * any time. All are read-modify-write here (other entries preserved); a
 * malformed file is warned about and SKIPPED — never overwritten.
 */

import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseJsonc, type ParseError } from 'jsonc-parser';
import {
  HAMMOC_MARKETPLACE_NAME,
  HAMMOC_PLUGIN_KEY,
  HAMMOC_PLUGIN_NAME,
  HARNESS_ERRORS,
  type HarnessInstalledPluginEntry,
} from '@hammoc/shared';
import { getUserHarnessRoot } from '../utils/harnessPaths.js';
import { harnessService } from './harnessService.js';
import { hammocMcpService } from './hammocMcpService.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('bundledSkillsSync');

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Test-only override for the bundled-skills SOURCE directory (mirrors
 * `HAMMOC_BUNDLED_SNIPPETS_DIR`). The DESTINATION side is already injectable
 * via `HAMMOC_HARNESS_HOME_OVERRIDE` because every target path goes through
 * `getUserHarnessRoot()`.
 */
const BUNDLED_SKILLS_OVERRIDE_ENV = 'HAMMOC_BUNDLED_SKILLS_DIR';

// Both dev (src/services/) and prod (dist/services/) sit three directories
// deep inside packages/server/, so a 3-step ascent lands at packages/ in both
// layouts — same dev/prod-depth trick as manualSyncService. The source ships
// to npm unbuilt via the root package.json `files` array.
const DEFAULT_BUNDLED_SKILLS_DIR = path.resolve(__dirname, '..', '..', '..', 'bundled-skills');
const ROOT_PACKAGE_JSON = path.resolve(__dirname, '..', '..', '..', '..', 'package.json');

interface InstalledPluginsFile {
  version?: number;
  plugins?: Record<string, HarnessInstalledPluginEntry[] | HarnessInstalledPluginEntry>;
}

function getBundledSkillsSourceDir(): string {
  const override = process.env[BUNDLED_SKILLS_OVERRIDE_ENV];
  if (override && override.length > 0) return override;
  return DEFAULT_BUNDLED_SKILLS_DIR;
}

/** `~/.claude/plugins/hammoc` — same root arithmetic as the 40.1 manifest. */
function getPluginRoot(): string {
  return path.join(getUserHarnessRoot(), 'plugins', HAMMOC_PLUGIN_NAME);
}

/**
 * BS-38: `<Hammoc home>/.hammoc/codex-skills` (HAMMOC_HOME_OVERRIDE-aware) — the
 * Hammoc-owned Codex copy. Never the user's `$CODEX_HOME/skills` nor a project's
 * `.agents/skills`: the Codex engine registers the skill folders under its
 * `skills/` per turn (`skills/extraRoots/set`), so they reach only the Codex
 * turns Hammoc itself opens — the same sessions that carry the Hammoc MCP tools.
 */
function getCodexSkillsRoot(): string {
  const override = process.env.HAMMOC_HOME_OVERRIDE;
  const home = override && override.length > 0 ? override : os.homedir();
  return path.join(home, '.hammoc', 'codex-skills');
}

/** Deployed Codex skill folders (`<codexRoot>/skills/<name>`, each with a SKILL.md). */
async function listCodexSkillDirs(): Promise<string[]> {
  const skillsDir = path.join(getCodexSkillsRoot(), 'skills');
  if (!existsSync(skillsDir)) return [];
  return (await listSourceSkillNames(skillsDir)).map((name) => path.join(skillsDir, name));
}

/**
 * `~/.claude/plugins/marketplaces/hammoc` — where Hammoc 1.x kept the synthetic marketplace.
 * Read only to migrate a 1.x registration and remove the leftover folder (RU-05.1 v2 #7).
 */
function getLegacyMarketplaceRoot(): string {
  return path.join(getUserHarnessRoot(), 'plugins', 'marketplaces', HAMMOC_MARKETPLACE_NAME);
}

/**
 * Marketplace `source.source` values the Claude Code CLI accepts in known_marketplaces.json
 * (schema strings of CLI 2.1.268 and 2.1.310, measured 2026-11-03). One entry outside this
 * set makes the CLI refuse the WHOLE file as "corrupted" — every marketplace's list / add /
 * update / remove and every `plugin install` fails, while the session loader still loads.
 */
const CLI_MARKETPLACE_SOURCES = new Set([
  'url', 'github', 'git', 'npm', 'file', 'directory', 'skills-dir', 'hostPattern', 'pathPattern', 'settings',
]);

function samePath(a: unknown, b: string): boolean {
  if (typeof a !== 'string' || a.length === 0) return false;
  const na = path.resolve(a);
  const nb = path.resolve(b);
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

/**
 * A `hammoc` known_marketplaces entry Hammoc must replace with its current shape: one the
 * CLI cannot accept at all (1.x wrote `source: "local"` — refused whatever its path, so it
 * can never be a working user setting), or a `directory` entry pointing at the 1.x marketplace
 * root (the hand fix that leaves hammoc "failed to load" and breaks once that folder goes).
 * Any other accepted entry is the user's own and is kept.
 */
function isReplaceableHammocEntry(entry: unknown, legacyRoot: string): boolean {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return true;
  const { source, installLocation } = entry as { source?: unknown; installLocation?: unknown };
  if (!source || typeof source !== 'object' || Array.isArray(source)) return true;
  const kind = (source as { source?: unknown }).source;
  if (typeof kind !== 'string' || !CLI_MARKETPLACE_SOURCES.has(kind)) return true;
  return kind === 'directory'
    && (samePath((source as { path?: unknown }).path, legacyRoot) || samePath(installLocation, legacyRoot));
}

async function readPackageVersion(): Promise<string> {
  try {
    const pkg = JSON.parse(await fs.readFile(ROOT_PACKAGE_JSON, 'utf8'));
    if (pkg.name === 'hammoc' && typeof pkg.version === 'string') {
      return pkg.version;
    }
  } catch {
    // fall through to 'unknown' — sync will run on every boot until resolvable
  }
  return 'unknown';
}

async function copyDir(src: string, dest: string): Promise<void> {
  await fs.mkdir(dest, { recursive: true });
  const entries = await fs.readdir(src, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      await copyDir(srcPath, destPath);
    } else {
      await fs.copyFile(srcPath, destPath);
    }
  }
}

/**
 * A "skill" is a first-level subdirectory of the source that contains a
 * SKILL.md — same minimum criterion as `countSkillsDir` / the SkillPanel
 * enumeration. Frontmatter validity is NOT checked here (that is the
 * enumeration/engine layer's job). Sorted for deterministic manifest output.
 */
async function listSourceSkillNames(sourceDir: string): Promise<string[]> {
  const names: string[] = [];
  const entries = await fs.readdir(sourceDir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (existsSync(path.join(sourceDir, entry.name, 'SKILL.md'))) {
      names.push(entry.name);
    }
  }
  names.sort();
  return names;
}

/**
 * Read the user-scope skillOverrides and return the set of BUNDLED skill names
 * the user turned off (`skillOverrides["hammoc:<name>"] === 'off'`).
 *
 * Dual role of that setting (AC5 adaptation, probe-measured): it is the
 * documented engine mechanism — but the current bundled engine IGNORES
 * skillOverrides for plugin-provided skills (works for user-scope skills;
 * measured against init.skills, slash_commands AND model-visibility ground
 * truth across four key forms — see sdk-upstream-issues). So Hammoc records
 * the setting as the source of truth AND enforces it at the layer it owns:
 * skills marked off are EXCLUDED FROM DEPLOYMENT. Not on disk → hidden from
 * every engine today; when upstream honors the key, the semantics converge.
 * Only the USER settings.json governs deployment (the deploy target is a
 * user-scope artifact); project/local overrides stay engine-side only.
 */
async function readDisabledBundledSkillNames(): Promise<Set<string>> {
  const disabled = new Set<string>();
  let content: string;
  try {
    const res = await harnessService.read({ scope: 'user', relativePath: 'settings.json' });
    if (res.content === null) return disabled;
    content = res.content;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === HARNESS_ERRORS.HARNESS_FILE_NOT_FOUND.code) {
      return disabled;
    }
    throw err;
  }
  const errors: ParseError[] = [];
  const parsed = parseJsonc(content, errors) as unknown;
  if (errors.length > 0 || !parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    // Unparseable settings — deploy everything (mirrors the engine, which
    // also cannot apply overrides it cannot read).
    return disabled;
  }
  const overrides = (parsed as Record<string, unknown>)['skillOverrides'];
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) return disabled;
  const prefix = `${HAMMOC_PLUGIN_NAME}:`;
  for (const [key, value] of Object.entries(overrides as Record<string, unknown>)) {
    if (value === 'off' && key.startsWith(prefix)) {
      disabled.add(key.slice(prefix.length));
    }
  }
  return disabled;
}

/**
 * Sync `packages/bundled-skills/` → `<pluginRoot>/skills/` (AC2) and the
 * Hammoc-owned Codex copy (BS-38, `getCodexSkillsRoot`), excluding skills the
 * user disabled (AC5 — see readDisabledBundledSkillNames) from both. Returns
 * the list of skill names DEPLOYED to the Claude plugin.
 *
 * Skips only when the desired-state signature (package version + disabled
 * set) matches the last successful sync AND every enabled skill still has its
 * SKILL.md at the destination — a partially deleted deploy forces a full
 * resync (recovery), mirroring syncBundledDocs' allPresent check.
 */
async function doSyncBundledSkills(): Promise<string[]> {
  const sourceDir = getBundledSkillsSourceDir();
  if (!existsSync(sourceDir)) {
    // npm install without the files entry, or a broken layout — the feature is
    // inert but must never break boot. No version file is written, so the sync
    // retries every boot until the source appears.
    log.warn(`bundled skills source not found at ${sourceDir}; skipping skill sync`);
    return [];
  }

  const names = await listSourceSkillNames(sourceDir);
  const disabled = await readDisabledBundledSkillNames().catch(() => new Set<string>());
  // Test-only gate (2nd verify): parks THIS run after its desired-state read —
  // the only deterministic way to prove the chain serializes (a queued run must
  // not start, and must re-read a set changed meanwhile). No-op in production.
  if (syncTestGate) await syncTestGate();
  const enabled = names.filter((n) => !disabled.has(n));
  const currentVersion = await readPackageVersion();
  // Desired-state signature: package version + the disabled set. Either
  // changing (release upgrade OR a toggle) forces a resync.
  const signature = `${currentVersion}|off:${[...disabled].sort().join(',')}`;

  // BS-38: the same sources, toggles and signature feed both engines' targets.
  const deployed = await deployTarget(sourceDir, enabled, signature, getPluginRoot());
  await deployTarget(sourceDir, enabled, signature, getCodexSkillsRoot());
  return deployed;
}

/**
 * Deploy the enabled skills into `<root>/skills/` unless `<root>/.skills-version`
 * already records `signature` with every skill present. Returns the deployed names.
 */
async function deployTarget(
  sourceDir: string,
  enabled: string[],
  signature: string,
  root: string,
): Promise<string[]> {
  const skillsDest = path.join(root, 'skills');
  const versionFile = path.join(root, '.skills-version');

  try {
    const installed = await fs.readFile(versionFile, 'utf8');
    if (installed.trim() === signature) {
      const allPresent = enabled.every((n) => existsSync(path.join(skillsDest, n, 'SKILL.md')));
      if (allPresent) {
        log.debug(`bundled skills already at ${signature}`);
        return enabled;
      }
    }
  } catch {
    // version file missing or unreadable — proceed with sync
  }

  // ABSOLUTE rm scope rule: the ONLY deletion target is <root>/skills/.
  // Everything else at the plugin root — .claude-plugin/ (the 40.1 manifest),
  // .skills-version, and any future artifact — must never be touched by this
  // reset. That is also why the version file lives at the plugin root and not
  // inside skills/.
  try {
    await fs.rm(skillsDest, { recursive: true, force: true });
    await fs.mkdir(skillsDest, { recursive: true });
  } catch (err) {
    log.warn(`failed to reset ${skillsDest}: ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }

  const deployed: string[] = [];
  let anyFailed = false;
  for (const name of enabled) {
    try {
      await copyDir(path.join(sourceDir, name), path.join(skillsDest, name));
      deployed.push(name);
    } catch (err) {
      log.warn(
        `failed to copy bundled skill "${name}": ${err instanceof Error ? err.message : String(err)}`,
      );
      anyFailed = true;
    }
  }

  if (!anyFailed) {
    try {
      await fs.writeFile(versionFile, signature, 'utf8');
    } catch (err) {
      log.warn(`failed to write version file: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (deployed.length > 0) {
    log.info(`synced ${deployed.length} bundled skill(s) to ${skillsDest}`);
  }
  return deployed;
}

/** Tail of the in-process sync chain (RU-05 #6). */
let syncChain: Promise<unknown> = Promise.resolve();

/** Test-only: gate invoked once per run after the desired-state read. */
let syncTestGate: (() => Promise<void>) | null = null;
function setSyncTestGate(gate: (() => Promise<void>) | null): void {
  syncTestGate = gate;
}

/**
 * SERIALIZED sync entrance (RU-05 #6): boot (fire-and-forget) and skill
 * toggles both call this, and the body's delete→copy→sign phases interleave
 * across awaits — two overlapping runs left a toggled-OFF skill deployed
 * while the later signature recorded the off-state as done, pinning the
 * stale deploy until the next toggle or upgrade. One run at a time; each
 * queued run re-reads the disabled set at ITS start, so a burst of calls
 * converges on the latest desired state.
 */
function syncBundledSkills(): Promise<string[]> {
  const run = syncChain.then(
    () => doSyncBundledSkills(),
    () => doSyncBundledSkills(),
  );
  syncChain = run.catch(() => undefined);
  return run;
}

type CatalogResult = 'added' | 'updated' | 'unchanged' | 'skipped';

/**
 * Atomic replace for the CLI-OWNED catalogs (RU-05 #11): an in-place
 * fs.writeFile truncates first, so a crash — or the engine reading in the
 * window — exposes an empty/torn user plugin catalog that Hammoc must never
 * damage ("the CLI owns this file", and a malformed catalog is deliberately
 * never repaired here). Temp + rename is the RU-06 credential-write
 * discipline applied to the same class of file.
 */
async function writeFileAtomic(filePath: string, content: string): Promise<void> {
  const tmp = `${filePath}.${process.pid}.tmp`;
  try {
    await fs.writeFile(tmp, content, 'utf8');
    await fs.rename(tmp, filePath);
  } catch (err) {
    // Verify round: a failed replace (EPERM/EBUSY while the CLI holds the
    // target open, disk full) must not litter the CLI-OWNED directory with
    // temp files — the RU-06 discipline's cleanup leg, previously missing.
    await fs.rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}

/** How many times a CLI-owned catalog edit starts over because the file changed under it. */
const CATALOG_EDIT_ATTEMPTS = 3;

/** One pass of a catalog edit: the new text to write (with the pass's result), or just the result. */
type CatalogEdit<R> = { write: string; result: R } | { result: R };

/**
 * Read-modify-write of a CLI-OWNED catalog (RU-05.1 v2 #4, the RU-05.verify.1 #11 remainder).
 * The CLI shares no lock with Hammoc, and a plain read → edit → replace overwrote whatever the
 * CLI wrote in between (a `claude plugin install` finishing in another terminal lost its
 * entry). So the file is read again right before the replace; when it changed since the read,
 * the edit starts over from the latest text. What is left is the moment between that re-read
 * and the rename. `edit` gets the text (null = absent) and is pure apart from logging.
 * `unreadable` is the result when the file cannot be read or written, or will not hold still.
 */
async function editCliCatalog<R>(
  filePath: string,
  label: string,
  unreadable: R,
  edit: (raw: string | null) => CatalogEdit<R>,
): Promise<{ result: R; written: boolean }> {
  const read = async (): Promise<string | null | undefined> => {
    try {
      return await fs.readFile(filePath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      log.warn(`failed to read ${label}: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  };
  for (let attempt = 0; attempt < CATALOG_EDIT_ATTEMPTS; attempt++) {
    const before = await read();
    if (before === undefined) return { result: unreadable, written: false };
    const pass = edit(before);
    if (!('write' in pass)) return { result: pass.result, written: false };
    try {
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      const latest = await read();
      if (latest === undefined) return { result: unreadable, written: false };
      if (latest !== before) continue;
      await writeFileAtomic(filePath, pass.write);
      return { result: pass.result, written: true };
    } catch (err) {
      log.warn(`failed to write ${label}: ${err instanceof Error ? err.message : String(err)}`);
      return { result: unreadable, written: false };
    }
  }
  log.warn(`${label} kept changing while Hammoc updated it; skipped (retried on the next boot)`);
  return { result: unreadable, written: false };
}

/**
 * Ensure the synthetic `hammoc` marketplace exists — the engine's loader only
 * resolves catalog entries through a known marketplace (see header measurement).
 *
 *   - marketplace.json (Hammoc-owned, like plugin.json): idempotent full write.
 *   - known_marketplaces.json (CLI-owned): add-if-absent, malformed → skip; a 1.x
 *     `hammoc` entry is migrated (isReplaceableHammocEntry).
 *
 * Shape the CLI accepts (RU-05.1 v2 #7, measured with CLI 2.1.268 and 2.1.310): the
 * marketplace is a `directory` source, and a plugin entry needs a `source` that is a path
 * starting with "./" INSIDE the marketplace root. The plugin lives at plugins/hammoc, so the
 * plugin folder itself is the marketplace root (marketplace.json beside plugin.json, source
 * "./"); "../../hammoc" from the 1.x root is refused. The session loader accepted the 1.x
 * shape, which is why the 40.6 probe never caught it.
 */
async function ensureMarketplaceArtifacts(): Promise<void> {
  const marketRoot = getPluginRoot();
  const legacyRoot = getLegacyMarketplaceRoot();
  const version = await readPackageVersion();

  // Marketplace catalog listing the single hammoc plugin. Minimal measured-
  // working shape — do not add fields speculatively (cf. the strict plugin
  // manifest, where one unknown field silently killed the whole bundle).
  const marketplaceJson = path.join(marketRoot, '.claude-plugin', 'marketplace.json');
  const desired = JSON.stringify({
    name: HAMMOC_MARKETPLACE_NAME,
    owner: { name: 'Hammoc' },
    plugins: [{
      name: HAMMOC_PLUGIN_NAME,
      source: './',
      description: 'Hammoc bundled skills + in-process MCP server bundle.',
      version,
    }],
  }, null, 2) + '\n';
  try {
    const current = await fs.readFile(marketplaceJson, 'utf8').catch(() => '');
    if (current !== desired) {
      await fs.mkdir(path.dirname(marketplaceJson), { recursive: true });
      await fs.writeFile(marketplaceJson, desired, 'utf8');
      log.info(`wrote hammoc marketplace catalog: ${marketplaceJson}`);
    }
  } catch (err) {
    log.warn(`failed to write marketplace.json: ${err instanceof Error ? err.message : String(err)}`);
    return; // no point registering the marketplace pointer without the catalog
  }

  // known_marketplaces.json — CLI-owned registry: add-if-absent, plus the 1.x migration.
  // Result: whether the `hammoc` entry ends up pointing at Hammoc's marketplace.
  const knownPath = path.join(getUserHarnessRoot(), 'plugins', 'known_marketplaces.json');
  const { result: ours, written } = await editCliCatalog<boolean>(knownPath, 'known_marketplaces.json', false, (raw) => {
    let known: Record<string, unknown> = {};
    if (raw !== null) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        log.warn('known_marketplaces.json is malformed JSON; skipping (never overwritten)');
        return { result: false };
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        log.warn('known_marketplaces.json has an unexpected root shape; skipping');
        return { result: false };
      }
      known = parsed as Record<string, unknown>;
      if (Object.prototype.hasOwnProperty.call(known, HAMMOC_MARKETPLACE_NAME)) {
        const entry = known[HAMMOC_MARKETPLACE_NAME];
        if (!isReplaceableHammocEntry(entry, legacyRoot)) {
          const src = (entry as { source: { source: string; path?: unknown } }).source;
          return { result: src.source === 'directory' && samePath(src.path, marketRoot) };
        }
      }
    }
    known[HAMMOC_MARKETPLACE_NAME] = {
      source: { source: 'directory', path: marketRoot },
      installLocation: marketRoot,
      lastUpdated: new Date().toISOString(),
    };
    return { write: JSON.stringify(known, null, 2) + '\n', result: true };
  });
  if (written) log.info('registered hammoc marketplace in known_marketplaces.json');

  // The 1.x marketplace folder is Hammoc's own leftover once the entry points elsewhere —
  // never while a `hammoc` entry (e.g. a user's cloned marketplace of that name) uses it.
  if (ours) {
    await fs.rm(legacyRoot, { recursive: true, force: true }).catch((err) => {
      log.warn(`failed to remove ${legacyRoot}: ${err instanceof Error ? err.message : String(err)}`);
    });
  }
}

/**
 * Add-if-absent registration of the `hammoc@hammoc` key in
 * `<userHarnessRoot>/plugins/installed_plugins.json` (AC3) — the catalog that
 * the SkillPanel 3-source merge and the engine's plugin loader both read, i.e.
 * the single entry point that makes bundled skills visible at all.
 *
 * Read-modify-write: every other plugin's entry is preserved. A malformed
 * catalog is warned about and skipped — NEVER overwritten (the CLI owns this
 * file); the idempotent boot re-registration recovers once it is valid again.
 */
async function registerInCatalog(): Promise<CatalogResult> {
  const catalogPath = path.join(getUserHarnessRoot(), 'plugins', 'installed_plugins.json');
  const pluginRoot = getPluginRoot();
  const version = await readPackageVersion();
  const now = new Date().toISOString();

  const { result, written } = await editCliCatalog<CatalogResult>(catalogPath, 'installed_plugins.json', 'skipped', (raw) =>
    withHammocCatalogEntry(raw, pluginRoot, version, now),
  );
  if (written) log.info(`registered hammoc plugin in installed_plugins.json (${result})`);
  return result;
}

/** One pass of registerInCatalog's edit over the catalog text (null = absent). */
function withHammocCatalogEntry(
  raw: string | null,
  pluginRoot: string,
  version: string,
  now: string,
): CatalogEdit<CatalogResult> {
  let file: InstalledPluginsFile;
  if (raw === null) {
    // File absent → create with the CLI's current shape.
    file = { version: 2, plugins: {} };
  } else {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      log.warn(`installed_plugins.json is malformed JSON; skipping registration (never overwritten)`);
      return { result: 'skipped' };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      log.warn(`installed_plugins.json has an unexpected root shape; skipping registration`);
      return { result: 'skipped' };
    }
    file = parsed as InstalledPluginsFile;
  }

  if (!file.plugins || typeof file.plugins !== 'object' || Array.isArray(file.plugins)) {
    file.plugins = {};
  }

  let versionBumped = false;
  // Probe-measured: the loader ignores every entry while the catalog file says
  // version:1 (or omits it). The CLI itself migrated real files 1→2 with the
  // same entry shape, so raising the number is the same forward migration —
  // never downgrade a future (>2) version.
  if (typeof file.version !== 'number' || file.version < 2) {
    file.version = 2;
    versionBumped = true;
  }

  let result: CatalogResult;
  const existing = file.plugins[HAMMOC_PLUGIN_KEY];
  if (existing === undefined) {
    const entry: HarnessInstalledPluginEntry = {
      scope: 'user',
      installPath: pluginRoot,
      version,
      installedAt: now,
      lastUpdated: now,
      gitCommitSha: '',
    };
    file.plugins[HAMMOC_PLUGIN_KEY] = [entry];
    result = 'added';
  } else {
    // Already registered — refresh version/lastUpdated only (installedAt and
    // any CLI-added fields stay untouched).
    const entries = Array.isArray(existing) ? existing : [existing];
    let changed = false;
    for (const entry of entries) {
      if (entry && typeof entry === 'object' && entry.version !== version) {
        entry.version = version;
        entry.lastUpdated = now;
        changed = true;
      }
    }
    if (!changed && !versionBumped) return { result: 'unchanged' };
    result = changed ? 'updated' : 'unchanged';
  }
  return { write: JSON.stringify(file, null, 2) + '\n', result };
}

/**
 * Ensure `enabledPlugins.hammoc = true` in the user settings.json — called
 * ONLY when the catalog entry was newly added (first registration / recovery
 * after the CLI wiped the entry).
 *
 * Why not add-if-absent on every boot: the PluginPanel toggle-off REMOVES the
 * key (object format `delete obj[key]`, array format filter — see
 * harnessPluginService.computeUpdatedEnabled), so a key that is absent while
 * the catalog entry exists is the user's recorded opt-out. Re-adding it every
 * boot would flip that decision back on. Coupling the enable write to the
 * catalog-add keeps first-boot activation AND respects the opt-out. An
 * explicit `hammoc: false` (CLI-written form) is likewise never flipped.
 *
 * Write path is `harnessService.patchStructured` (JSONC round-trip) so
 * comments and key order in settings.json survive, exactly like the
 * PluginPanel toggle.
 */
async function ensureEnabledPluginsEntry(): Promise<void> {
  const ref = { scope: 'user' as const, relativePath: 'settings.json' };

  let content: string | null = null;
  let mtime: string | undefined;
  let version: string | undefined;
  try {
    const res = await harnessService.read(ref);
    content = res.content;
    mtime = res.mtime;
    version = res.version;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== HARNESS_ERRORS.HARNESS_FILE_NOT_FOUND.code) {
      throw err;
    }
  }

  if (content === null || content.trim() === '') {
    // settings.json absent (or empty) → create it with the single field.
    await fs.mkdir(getUserHarnessRoot(), { recursive: true });
    await harnessService.write(ref, {
      content: JSON.stringify({ enabledPlugins: { [HAMMOC_PLUGIN_KEY]: true } }, null, 2) + '\n',
    });
    log.info(`created settings.json with enabledPlugins["${HAMMOC_PLUGIN_KEY}"] = true`);
    return;
  }

  const errors: ParseError[] = [];
  const parsed = parseJsonc(content, errors) as unknown;
  if (errors.length > 0 || !parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    // Malformed settings.json — CLI-owned; warn + skip, never overwrite.
    log.warn('settings.json failed to parse; skipping enabledPlugins registration');
    return;
  }

  const field = (parsed as Record<string, unknown>)['enabledPlugins'];
  // Presence check, NOT truthiness: `hammoc@hammoc: false` must be left alone.
  if (Array.isArray(field)) {
    if (field.includes(HAMMOC_PLUGIN_KEY)) return;
  } else if (field && typeof field === 'object') {
    if (Object.prototype.hasOwnProperty.call(field, HAMMOC_PLUGIN_KEY)) return;
  }

  // Mirror computeUpdatedEnabled's add path for whichever format is on disk.
  const updated = Array.isArray(field)
    ? [...field.filter((v): v is string => typeof v === 'string'), HAMMOC_PLUGIN_KEY]
    : {
        ...(field && typeof field === 'object' ? (field as Record<string, unknown>) : {}),
        [HAMMOC_PLUGIN_KEY]: true,
      };

  await harnessService.patchStructured(ref, {
    format: 'jsonc',
    ops: [{ path: ['enabledPlugins'], value: updated }],
    expectedMtime: mtime,
    // The text the presence check above read — a same-mtime write since is refused (RU-15.1 v2 #3).
    expectedVersion: version,
  });
  log.info(`added enabledPlugins["${HAMMOC_PLUGIN_KEY}"] = true to settings.json`);
}

/**
 * Catalog registration (AC3). Ensures the synthetic marketplace, then
 * adds/refreshes the installed_plugins.json entry and — on FIRST registration
 * only — turns the plugin on in enabledPlugins.
 */
async function registerHammocPlugin(): Promise<void> {
  await ensureMarketplaceArtifacts();
  const catalogResult = await registerInCatalog();
  if (catalogResult !== 'added') return;
  try {
    await ensureEnabledPluginsEntry();
  } catch (err) {
    // STALE_WRITE (user toggled at the same instant) or any other failure —
    // best-effort; the entry stays absent and the user can enable via the
    // PluginPanel, or the next fresh registration retries.
    log.warn(
      `failed to update enabledPlugins: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Boot entry point (index.ts, fire-and-forget). Single writer of the plugin
 * bundle's boot-time state: ① skill sync ② catalog/enabledPlugins ③ manifest.
 * Every step is best-effort — a failure never blocks startup.
 *
 * The manifest deliberately does NOT receive the deployed skill list: the
 * engine's strict manifest validation silently rejects any unknown field
 * (probe-measured — see ensurePluginManifest's STRICT-MANIFEST GUARD). The
 * catalog entry plus the skills/ directory are the list's sources of truth.
 */
async function syncOnBoot(): Promise<void> {
  try {
    await syncBundledSkills();
  } catch (err) {
    log.warn(`bundled skill sync failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    await registerHammocPlugin();
  } catch (err) {
    log.warn(`plugin registration failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  // ensurePluginManifest is internally best-effort (warn, never throw).
  await hammocMcpService.ensurePluginManifest();
}

/**
 * Names of all skills present in the bundled SOURCE directory (enabled or
 * not). Task 5's toggle validates its target against this list, and listCards
 * uses it to surface disabled (undeployed) bundled skills.
 */
async function listBundledSourceSkillNames(): Promise<string[]> {
  const sourceDir = getBundledSkillsSourceDir();
  if (!existsSync(sourceDir)) return [];
  return listSourceSkillNames(sourceDir);
}

export const bundledSkillsSyncService = {
  syncOnBoot,
  syncBundledSkills,
  registerHammocPlugin,
  listBundledSourceSkillNames,
  readDisabledBundledSkillNames,
  listCodexSkillDirs,
  getSourceDir: getBundledSkillsSourceDir,
  /** Internal, exposed for tests only: the CLI-catalog atomic-replace helper
   * (its rename-failure cleanup is unreachable through the public surface —
   * both catalog writers skip on read failure first). */
  writeFileAtomic,
  /** Internal, exposed for tests only: see syncTestGate. */
  setSyncTestGate,
};
