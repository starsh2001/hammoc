/**
 * Session runner-owner surface resolution (Story 53.2, Task 2.2).
 *
 * One home for the display-name resolution ladder (SM Decision 2):
 *   owner entry displayName → registry ROOT descriptor lookup → omitted
 * (the client falls back to instanceId). A child runner acquires sessions
 * under the ROOT's identity but cannot write the root's display name into the
 * ledger entry (53.1 limit) — the surface-assembly side closes that gap via
 * the product registry, keeping the runner untouched.
 *
 * Consumed by BOTH the WS broadcast (session:ownership-change) and the REST
 * session-list snapshot (runnerOwner decoration), so the two surfaces can
 * never disagree on the ladder. Lives outside handlers/websocket.ts so the
 * controller does not pull the socket layer in for a pure lookup.
 */
import {
  sharedSessionOwnershipLedger,
  type SessionOwner,
  type SessionOwnershipLedger,
} from './scriptRunner/sessionOwnership.js';
import { sharedScriptRunnerRegistry } from './scriptRunner/scriptRunnerRegistry.js';

/** The client-facing owner shape (mirrors SessionListItem.runnerOwner). */
export interface RunnerOwnerSurface {
  instanceId: string;
  displayName?: string;
}

/** Registry surface the ladder needs — structural, so tests inject a stub. */
export interface RunnerOwnerRegistryView {
  get(projectSlug: string, instanceId: string): { descriptor: { displayName: string } } | undefined;
}

/** Resolve the client-facing owner surface for a ledger entry (identification
 * fields only — hooks never leave the server). */
export function resolveOwnerSurface(
  owner: Pick<SessionOwner, 'instanceId' | 'projectSlug' | 'displayName'>,
  registry: RunnerOwnerRegistryView = sharedScriptRunnerRegistry,
): RunnerOwnerSurface {
  if (owner.displayName !== undefined) {
    return { instanceId: owner.instanceId, displayName: owner.displayName };
  }
  const displayName = registry.get(owner.projectSlug, owner.instanceId)?.descriptor.displayName;
  return displayName !== undefined
    ? { instanceId: owner.instanceId, displayName }
    : { instanceId: owner.instanceId };
}

/** Snapshot lookup for the REST session-list decoration ladder (Task 2.3):
 * undefined when the session is not runner-owned (row stays undecorated). */
export function getSessionRunnerOwner(
  sessionId: string,
  deps: { ledger?: SessionOwnershipLedger; registry?: RunnerOwnerRegistryView } = {},
): RunnerOwnerSurface | undefined {
  const owner = (deps.ledger ?? sharedSessionOwnershipLedger).ownerOf(sessionId);
  if (!owner) return undefined;
  return resolveOwnerSurface(owner, deps.registry ?? sharedScriptRunnerRegistry);
}

/** Human-readable owner label for denial messages (53.1 SM Decision 2 —
 * shared by ALL contract-⑥ denial assemblers: chat/steer/drain/respond, MCP
 * chain push, schedule firing). Same ladder as the client surface, ending at
 * instanceId; 'unknown' when the session is not owned (a judge/release race —
 * the denial text must never crash the denial). */
export function sessionOwnerLabel(
  sessionId: string,
  deps: { ledger?: SessionOwnershipLedger; registry?: RunnerOwnerRegistryView } = {},
): string {
  const owner = (deps.ledger ?? sharedSessionOwnershipLedger).ownerOf(sessionId);
  if (!owner) return 'unknown';
  const surface = resolveOwnerSurface(owner, deps.registry ?? sharedScriptRunnerRegistry);
  return surface.displayName ?? surface.instanceId;
}
