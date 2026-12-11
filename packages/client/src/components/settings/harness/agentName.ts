/**
 * The sub-agent name checks the create and copy-rename dialogs share
 * (RU-10.1.1 verify26 new-A).
 */

import { ApiError } from '../../../services/api/client';

// eslint-disable-next-line no-control-regex
const FILE_NAME_UNSAFE_RE = /[\\/<>:"|?*\x00-\x1F]|[. ]$/;

/**
 * A name the engine takes that is also a safe file name (`<name>.md`) — the server's
 * `isAgentFileName`: 1–256 characters, not starting with `-`, no `:` (also after NFKC),
 * no character a file name cannot hold, not ending in a dot or space, no `..`. Letter
 * case, a leading digit and non-ASCII letters are fine. A name that differs from an
 * existing agent only by letter case is the server's 409 to refuse.
 */
export function isValidAgentName(name: string): boolean {
  return (
    name.length > 0
    && name.length <= 256
    && !name.startsWith('-')
    && !name.normalize('NFKC').includes(':')
    && !FILE_NAME_UNSAFE_RE.test(name)
    && !name.includes('..')
  );
}

/** The existing agent a 409 refused the name for, when the two differ only by letter case. */
export function caseConflictName(err: unknown): string | null {
  if (!(err instanceof ApiError) || err.code !== 'HARNESS_AGENT_NAME_CONFLICT') return null;
  const name = (err.details as { existingName?: unknown } | undefined)?.existingName;
  return typeof name === 'string' ? name : null;
}
