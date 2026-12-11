/**
 * The folders Hammoc itself runs from or keeps data in — what neither a project relocation
 * (BS-35 AC6) nor a full project delete (RU-09.1.1 v2 #6) may carry away.
 *
 * Moved out of projectRelocationService so the delete path uses the same list instead of a
 * second copy. Containment is judged on REAL paths (realPathOf), so another spelling of the
 * same folder — a Windows 8.3 short name, a symbolic link, a junction — is not a way past
 * (RU-09.1.1 v2 #14).
 */
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isWithin, realPathOf, sameEntry, samePath } from './pathContainment.js';
import { claudeConfigDir } from './claudeConfigDir.js';

/** packages/server (src/utils and dist/utils sit at the same depth). */
const SERVER_PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** The Hammoc install root when the server package sits inside one (repo or npm package). */
function hammocInstallRoot(): string | null {
  const candidate = path.resolve(SERVER_PACKAGE_ROOT, '..', '..');
  try {
    const pkg = JSON.parse(readFileSync(path.join(candidate, 'package.json'), 'utf8')) as { name?: string };
    return pkg.name === 'hammoc' ? candidate : null;
  } catch {
    return null;
  }
}

export interface HammocHomes {
  /** OS home — where ~/.claude, ~/.claude.json and agent-repo-move's journal live. */
  home: string;
  codexHome: string;
  /** Hammoc's data folder as actually used (HAMMOC_HOME_OVERRIDE honored). */
  hammocHome: string;
  /**
   * The engine's config folder only when CLAUDE_CONFIG_DIR names one. A named folder holds
   * `.claude.json` too; an unnamed one is `<home>/.claude` with `.claude.json` in the home — the
   * engine's rule, and agent-repo-move's for its `claudeHome` option (RU-09.1.2 v2 verify36 new-A).
   */
  claudeHome?: string;
}

export function productionHomes(): HammocHomes {
  const home = os.homedir();
  const override = process.env.HAMMOC_HOME_OVERRIDE;
  const hammocRoot = override && override.length > 0 ? override : home;
  const codexHome = process.env.CODEX_HOME && process.env.CODEX_HOME.length > 0 ? process.env.CODEX_HOME : path.join(home, '.codex');
  const claudeHome = process.env.CLAUDE_CONFIG_DIR;
  return {
    home,
    codexHome: path.resolve(codexHome),
    hammocHome: path.join(hammocRoot, '.hammoc'),
    ...(claudeHome ? { claudeHome: path.resolve(claudeHome) } : {}),
  };
}

/**
 * Folders whose whole inside is Hammoc's or its tools' own (the server, its install, the
 * data folders it reads and writes): a project may neither carry one away nor be moved into
 * or out of one (RU-09.1.1 v2 #15).
 */
export function hammocOwnedRoots(): string[] {
  const homes = productionHomes();
  return [
    SERVER_PACKAGE_ROOT,
    hammocInstallRoot(),
    homes.hammocHome,
    path.join(homes.home, '.claude'),
    // The engine's config folder when CLAUDE_CONFIG_DIR moves it off the home (RU-09.1.2 v2 #55).
    claudeConfigDir(),
    homes.codexHome,
    path.join(homes.home, '.agent-repo-move'),
  ].filter((p): p is string => typeof p === 'string' && p.length > 0);
}

/**
 * Every folder a project must not carry away: the owned roots plus the folder the server
 * was started in (only that folder itself matters — projects inside it are the user's).
 */
export function hammocSelfProtectedRoots(): string[] {
  return [...hammocOwnedRoots(), process.cwd()];
}

/** The first of `roots` that `folder` is or contains, by real path — or null. */
export async function protectedRootWithin(folder: string, roots: readonly string[]): Promise<string | null> {
  const realFolder = await realPathOf(folder);
  for (const root of roots) {
    if (root && isWithin(await realPathOf(root), realFolder)) return root;
  }
  return null;
}

/**
 * Whether `folder` is the user's home itself — the folder whose `.claude/commands`,
 * `.claude/skills` and `.agents/skills` both engines read as user scope in every project. A
 * methodology bundle copied there is installed for all projects, not one (RU-04.1 v2 verify13
 * new-A). The home is `os.homedir()`, the one the engines follow; `HAMMOC_HOME_OVERRIDE` moves
 * only Hammoc's data folder, so it is not one. Compared on REAL paths (case, a trailing
 * separator, a Windows 8.3 short name, a link or junction to the home) and, for a file system
 * that ignores case off Windows, by file id. A folder above or inside the home is not it.
 */
export async function isUserHomeFolder(folder: string): Promise<boolean> {
  const home = os.homedir();
  if (!home) return false;
  const [realFolder, realHome] = await Promise.all([realPathOf(folder), realPathOf(home)]);
  return samePath(realFolder, realHome) || (await sameEntry(realFolder, realHome));
}

/** The first of `roots` that `folder` is or lies inside, by real path — or null. */
export async function protectedRootAround(folder: string, roots: readonly string[]): Promise<string | null> {
  const realFolder = await realPathOf(folder);
  for (const root of roots) {
    if (root && isWithin(realFolder, await realPathOf(root))) return root;
  }
  return null;
}
