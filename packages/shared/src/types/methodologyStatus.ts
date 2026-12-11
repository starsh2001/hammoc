/**
 * Methodology status envelope (Epic 43, Story 43.2)
 *
 * The single wire shape for the unified methodology-status endpoint. The server
 * resolves the project's active methodology and returns this discriminated
 * envelope: `methodology` names the active methodology, `status` carries that
 * methodology's own status payload.
 *
 * Per-methodology shape differences are absorbed by the `TStatus` type parameter
 * rather than by forcing a lowest-common-denominator field set onto the common
 * envelope (BMad's concrete form is `MethodologyStatusEnvelope<BmadStatusResponse>`).
 * When no provider applies — `'none'` or an unregistered methodology — `status`
 * is `null`.
 */
import type { Methodology } from './project.js';

export interface MethodologyStatusEnvelope<TStatus = unknown> {
  /** The active methodology the server resolved for this project. */
  methodology: Methodology;
  /** The methodology's status payload, or `null` for `'none'`/unregistered. */
  status: TStatus | null;
}
