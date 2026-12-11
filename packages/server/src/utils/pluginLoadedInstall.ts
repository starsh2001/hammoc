/**
 * The install of an installed plugin that a project loads (RU-10.1.2 v2 #28).
 *
 * `installed_plugins.json` may hold several installs under one plugin key — a
 * user-scope install and project- or local-scope installs for one or more
 * projects. The engine loads one of them per project, in its scope order: the
 * local-scope install for that project, else its project-scope install, else
 * the user-scope install; a plugin with none of these (only other projects'
 * installs) is not loaded there (RU-10.1.2 v2 verify19 신규-A). The plugin
 * panel keeps a card per install (its toggle targets — #12), but every list of
 * a plugin's components (hooks, MCP servers, skills, commands, agents, output
 * styles) reads them from this one install, so a plugin installed for the user
 * and this project shows them once — and opening or copying one of those
 * components finds it again in the same install (verify19 신규-B).
 */

import path from 'path';
import type { HarnessInstalledPluginEntry } from '@hammoc/shared';
import { projectService } from '../services/projectService.js';

type InstalledValue = HarnessInstalledPluginEntry[] | HarnessInstalledPluginEntry | undefined | null;

/** The scopes the engine loads a project's own install from, first wins. */
const PROJECT_INSTALL_SCOPES: readonly HarnessInstalledPluginEntry['scope'][] = ['local', 'project'];

function samePath(a: string, b: string): boolean {
  const na = path.resolve(a);
  const nb = path.resolve(b);
  // Windows path comparisons are case-insensitive in practice.
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

/**
 * The install of one plugin key that the project at `projectPath` loads — undefined when it
 * loads none. Without a project path, the user-scope install.
 */
export function loadedPluginInstall(value: InstalledValue, projectPath?: string): HarnessInstalledPluginEntry | undefined {
  const entries = (Array.isArray(value) ? value : [value]).filter(
    (e): e is HarnessInstalledPluginEntry => !!e && typeof e.installPath === 'string' && e.installPath.length > 0,
  );
  if (projectPath !== undefined) {
    for (const scope of PROJECT_INSTALL_SCOPES) {
      const own = entries.find(
        (e) => e.scope === scope && typeof e.projectPath === 'string' && samePath(e.projectPath, projectPath),
      );
      if (own) return own;
    }
  }
  return entries.find((e) => e.scope === 'user');
}

/** The original path of project `projectSlug` — undefined when there is none or it does not resolve. */
async function projectPathOf(projectSlug?: string): Promise<string | undefined> {
  if (!projectSlug) return undefined;
  try {
    return await projectService.resolveOriginalPath(projectSlug);
  } catch {
    return undefined;
  }
}

/**
 * The install of one plugin key that the project `projectSlug` loads (`loadedPluginInstall`) —
 * what opening or copying one plugin component uses to find it again, so it reads the install
 * the list showed it from. The project is a required argument: a caller that leaves it out finds
 * the user install, not the listed one (verify20 · verify21), so each caller states it — undefined
 * only where no project is known.
 */
export async function loadedPluginInstallFor(
  value: InstalledValue,
  projectSlug: string | undefined,
): Promise<HarnessInstalledPluginEntry | undefined> {
  return loadedPluginInstall(value, await projectPathOf(projectSlug));
}

/**
 * Each plugin key with the install the project `projectSlug` loads (`loadedPluginInstall`). A
 * project that does not resolve has no project-scope install — its user-scope installs remain.
 */
export async function loadedPluginInstalls(
  plugins: Record<string, InstalledValue> | undefined,
  projectSlug?: string,
): Promise<Array<[key: string, entry: HarnessInstalledPluginEntry]>> {
  const projectPath = await projectPathOf(projectSlug);
  const out: Array<[string, HarnessInstalledPluginEntry]> = [];
  for (const [key, value] of Object.entries(plugins ?? {})) {
    const entry = loadedPluginInstall(value, projectPath);
    if (entry) out.push([key, entry]);
  }
  return out;
}
