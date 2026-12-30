/**
 * Story BS-52 — the GroveSpec upgrade as the route and the MCP tool call it.
 *
 * The project's methodology lock is held for the whole move, so an install, a
 * transition or a relocation waits behind it (and it behind them); the project
 * is resolved and must follow GroveSpec; what is live in it — running turns,
 * queued chain items, running script runners — is read from the same state the
 * relocation reads (BS-35), because an agent mid-step on the old runtime must
 * not find the new one under it. The move itself is `runGrovespecUpgrade`.
 */

import type { GrovespecUpgradeResult, Methodology } from '@hammoc/shared';
import { projectService } from './projectService.js';
import { detectMethodology } from './methodologyRegistry.js';
import * as ws from '../handlers/websocket.js';
import { sharedScriptRunnerRegistry } from './scriptRunner/scriptRunnerRegistry.js';
import { runGrovespecUpgrade, type GrovespecUpgradeActivity } from './grovespecUpgrade.js';

export interface GrovespecUpgradeServiceDeps {
  /** Take the project's methodology lock; resolves to its release. */
  hold(projectSlug: string): Promise<() => void>;
  /** The project folder; throws `PROJECT_NOT_FOUND`. */
  resolvePath(projectSlug: string): Promise<string>;
  methodologyOf(projectPath: string): Promise<Methodology>;
  activity(projectSlug: string): GrovespecUpgradeActivity;
}

function defaultDeps(): GrovespecUpgradeServiceDeps {
  // Cyclic-import discipline: dereference bindings only when invoked.
  return {
    hold: (slug) => projectService.holdMethodologyMutationLock(slug),
    resolvePath: (slug) => projectService.resolveOriginalPath(slug),
    methodologyOf: (p) => detectMethodology(p),
    activity: (slug) => {
      const live = ws.getProjectRelocationActivity(slug);
      return {
        turns: live.activeTurns,
        chainItems: live.chainItems,
        runners: sharedScriptRunnerRegistry.list(slug).filter((d) => d.state === 'running' || d.state === 'awaiting-children').length,
      };
    },
  };
}

export class GrovespecUpgradeService {
  constructor(private readonly deps: GrovespecUpgradeServiceDeps = defaultDeps()) {}

  /**
   * Move the project onto `version` (a bundled GroveSpec newer than the installed
   * one; the newest when absent). A refusal is an answer, not an error; errors are
   * `PROJECT_NOT_FOUND`, `NOT_GROVESPEC` and `NO_METHODOLOGY_VERSION`.
   */
  async upgrade(projectSlug: string, version?: string): Promise<GrovespecUpgradeResult> {
    const release = await this.deps.hold(projectSlug);
    try {
      const root = await this.deps.resolvePath(projectSlug);
      if ((await this.deps.methodologyOf(root)) !== 'grovespec') {
        const err = new Error('This project does not follow GroveSpec.');
        (err as NodeJS.ErrnoException).code = 'NOT_GROVESPEC';
        throw err;
      }
      return await runGrovespecUpgrade(root, version, this.deps.activity(projectSlug));
    } finally {
      release();
    }
  }
}

export const grovespecUpgradeService = new GrovespecUpgradeService();
