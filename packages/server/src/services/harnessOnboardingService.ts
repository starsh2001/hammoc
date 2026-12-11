/**
 * Story BS-29: harness onboarding status — the four axes the overview banner
 * judges a project by. The bundled `%harness-onboarding` snippet scans these
 * same four plus a fifth, snippet-only item (a response language stated in the
 * rules file); that one never raises the banner.
 *
 * Story BS-33: the rules-file and project-hooks axes are judged for one engine
 * — Claude reads `CLAUDE.md` and runs `.claude/` hooks, Codex reads `AGENTS.md`
 * and runs `.codex/` hooks. The caller names the engine (the overview's engine
 * pick); omitted, the project's effective default engine applies, the same
 * chain a launch without an engine resolves to.
 *
 * Read-only: nothing here creates or edits a file. Each axis is isolated in its
 * own try/catch — a probe that throws reports `'unknown'`, which does not count
 * as missing (a failing check must never raise the banner on a false positive).
 * The project root is resolved once up front; failing that is a request-level
 * error, not four `'unknown'` axes (otherwise an unresolvable project would read
 * as "0 hooks = missing" through `listCards`, which swallows a missing root).
 */

import { promises as fs } from 'fs';
import path from 'path';
import type { EngineProvider, HarnessOnboardingAxisState, HarnessOnboardingStatus } from '@hammoc/shared';
import { codexHookTrustService } from './codexHookTrustService.js';
import { gitService } from './gitService.js';
import { harnessHookService } from './harnessHookService.js';
import { projectService } from './projectService.js';
import { resolveProjectClaudeMdPath, resolveProjectGitignorePath } from '../utils/harnessPaths.js';

async function isFile(absolutePath: string): Promise<boolean> {
  try {
    return (await fs.stat(absolutePath)).isFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

async function readIfExists(absolutePath: string): Promise<string | null> {
  try {
    return await fs.readFile(absolutePath, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function judge(check: () => Promise<boolean>): Promise<HarnessOnboardingAxisState> {
  try {
    return (await check()) ? 'ok' : 'missing';
  } catch {
    return 'unknown';
  }
}

/** A `hooks` table header — `[hooks]`, `[hooks.X]`, `[[hooks.X]]`, `[[hooks.X.hooks]]`. */
const CODEX_TOML_HOOKS_HEADER = /^\s*\[\[?hooks[.\]]/m;

async function hasClaudeProjectHooks(projectSlug: string): Promise<boolean> {
  // Same enumeration as the workbench hook panel, plus `.claude/settings.local.json`
  // (the engine runs those hooks too — RU-10.1.2 #9); user (~/.claude) and
  // plugin hooks do not count.
  const { cardsByEvent, engineSkipped } = await harnessHookService.listCards(projectSlug);
  if (Object.values(cardsByEvent).some((cards) => cards.some((c) => c.scope === 'project'))) return true;
  // A project settings file the engine skips may hold hooks that do not run — not
  // "missing", so the axis reads unknown (the hook panel offers the rewrite, RU-10.1.2 v2 #18).
  if (engineSkipped?.some((f) => f.target === 'project-settings' || f.target === 'local-settings')) {
    throw new Error('a project settings file is skipped by the engine');
  }
  return harnessHookService.hasProjectLocalHooks(projectSlug);
}

/** Exported for the Codex hook approval service (Story BS-40) — one presence rule for both. */
export async function hasCodexProjectHooks(projectRoot: string): Promise<boolean> {
  const codexDir = path.join(projectRoot, '.codex');
  // A malformed hooks.json throws here → the axis reads 'unknown', not missing.
  const json = await readIfExists(path.join(codexDir, 'hooks.json'));
  if (json !== null) {
    const events = (JSON.parse(json) as { hooks?: Record<string, Array<{ hooks?: unknown[] }>> }).hooks ?? {};
    const defined = Object.values(events).some(
      (groups) => Array.isArray(groups) && groups.some((g) => Array.isArray(g?.hooks) && g.hooks.length > 0),
    );
    if (defined) return true;
  }
  const toml = await readIfExists(path.join(codexDir, 'config.toml'));
  return toml !== null && CODEX_TOML_HOOKS_HEADER.test(toml);
}

async function judgeCodexProjectHooks(projectSlug: string, projectRoot: string): Promise<HarnessOnboardingAxisState> {
  const presence = await judge(() => hasCodexProjectHooks(projectRoot));
  if (presence !== 'ok') return presence;
  try {
    const state = await codexHookTrustService.getState(projectSlug, { summary: true });
    if (state.availability !== 'ok') return 'ok';
    return state.needsAttention ? 'unapproved' : 'ok';
  } catch {
    return 'ok';
  }
}

class HarnessOnboardingService {
  async getStatus(projectSlug: string, requestedEngine?: EngineProvider): Promise<HarnessOnboardingStatus> {
    // Throws HARNESS_PATH_DENIED / HARNESS_ROOT_MISSING — the route maps them.
    const { resolvedRoot: projectRoot } = await resolveProjectClaudeMdPath(projectSlug);
    const engine = requestedEngine ?? (await projectService.getEffectiveProvider(projectRoot));

    const [gitRepo, gitignore, rulesFile, projectHooks] = await Promise.all([
      // Satisfied when: the project path sits inside a git repository.
      judge(() => gitService.isRepository(projectRoot)),
      // Satisfied when: a `.gitignore` exists at the project root.
      judge(async () => isFile((await resolveProjectGitignorePath(projectSlug)).absolutePath)),
      // Satisfied when: the engine's rules file exists at the project root —
      // `CLAUDE.md` (Claude) / `AGENTS.md` (Codex).
      judge(() => isFile(path.join(projectRoot, engine === 'codex' ? 'AGENTS.md' : 'CLAUDE.md'))),
      // Satisfied when: at least one hook is defined in the project's engine
      // config — Claude: `.claude/` (disabled ones included); Codex:
      // `.codex/hooks.json` or a `hooks` table in `.codex/config.toml`.
      // Codex also needs the hooks trusted and approved (Story BS-40): present
      // but awaiting approval reads 'unapproved'; an unreadable approval
      // state falls back to presence alone.
      engine === 'codex' ? judgeCodexProjectHooks(projectSlug, projectRoot) : judge(() => hasClaudeProjectHooks(projectSlug)),
    ]);

    return {
      engine,
      gitRepo,
      gitignore,
      rulesFile,
      projectHooks,
      anyMissing: [gitRepo, gitignore, rulesFile, projectHooks].includes('missing'),
    };
  }
}

export const harnessOnboardingService = new HarnessOnboardingService();
