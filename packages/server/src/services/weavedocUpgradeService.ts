/**
 * Story BS-54 — the WeaveDoc upgrade as the route and the MCP tool call it.
 *
 * Same frame as the GroveSpec upgrade (BS-52): the project's methodology lock
 * is held for the whole move, the project must follow WeaveDoc, and what is
 * live in it — running turns, queued chain items, running script runners — is
 * read from the state the relocation reads (BS-35), because an agent mid-step
 * on the old runtime must not find the new one under it. The move itself is
 * `runWeavedocUpgrade`.
 */

import type { Methodology, WeavedocUpgradeResult } from '@hammoc/shared';
import { projectService } from './projectService.js';
import { detectMethodology } from './methodologyRegistry.js';
import * as ws from '../handlers/websocket.js';
import { sharedScriptRunnerRegistry } from './scriptRunner/scriptRunnerRegistry.js';
import { runWeavedocUpgrade, type WeavedocUpgradeActivity } from './weavedocUpgrade.js';

export interface WeavedocUpgradeServiceDeps {
  /** Take the project's methodology lock; resolves to its release. */
  hold(projectSlug: string): Promise<() => void>;
  /** The project folder; throws `PROJECT_NOT_FOUND`. */
  resolvePath(projectSlug: string): Promise<string>;
  methodologyOf(projectPath: string): Promise<Methodology>;
  activity(projectSlug: string): WeavedocUpgradeActivity;
}

function defaultDeps(): WeavedocUpgradeServiceDeps {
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

export class WeavedocUpgradeService {
  constructor(private readonly deps: WeavedocUpgradeServiceDeps = defaultDeps()) {}

  /**
   * Move the project onto `version` (a bundled WeaveDoc; the newest when absent).
   * A refusal is an answer, not an error; errors are `PROJECT_NOT_FOUND`,
   * `NOT_WEAVEDOC` and `NO_METHODOLOGY_VERSION`.
   */
  async upgrade(projectSlug: string, version?: string): Promise<WeavedocUpgradeResult> {
    const release = await this.deps.hold(projectSlug);
    try {
      const root = await this.deps.resolvePath(projectSlug);
      if ((await this.deps.methodologyOf(root)) !== 'weavedoc') {
        const err = new Error('This project does not follow WeaveDoc.');
        (err as NodeJS.ErrnoException).code = 'NOT_WEAVEDOC';
        throw err;
      }
      return await runWeavedocUpgrade(root, version, this.deps.activity(projectSlug));
    } finally {
      release();
    }
  }
}

export const weavedocUpgradeService = new WeavedocUpgradeService();
