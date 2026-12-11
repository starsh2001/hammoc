/**
 * Methodology status provider interface + registry + dispatch (Epic 43, Story 43.2)
 *
 * The state-layer counterpart to `methodologyRegistry.ts` (which owns *detection*).
 * A methodology teaches Hammoc how to read its on-disk status by implementing
 * `MethodologyStatusProvider` and registering it here — one line, one place. The
 * unified `methodology-status` endpoint dispatches through `buildMethodologyStatus`,
 * so consumers never branch on methodology themselves.
 *
 * Detection is deliberately NOT a provider concern: "which methodology is this
 * project?" is answered once by `resolveMethodology` (Story 43.1). A provider
 * only declares WHICH methodology it serves (`methodology`) and how to PRODUCE
 * its status (`getStatus`); the dispatch composes the two.
 */
import type { Methodology, MethodologyStatusEnvelope } from '@hammoc/shared';

/**
 * Reads one methodology's on-disk status into its status payload.
 *
 * Parser contract (the "version API" — AC4): an implementation parses ONLY per
 * its own methodology's format contract (`FORMATS.md` / schema). Unfamiliar
 * versions or broken files must degrade to partial parse + surface, never a
 * whole-response collapse — do NOT throw for a malformed document; surface the
 * partial failure inside the status payload itself (BMad's `gateParseErrors` is
 * the reference: an unparseable gate becomes "no gate" and is reported, the scan
 * still returns). Throwing is reserved for "this isn't my project at all" /
 * unreadable-config conditions, which the endpoint maps to an HTTP error.
 */
export interface MethodologyStatusProvider<TStatus = unknown> {
  /** Which methodology this provider serves — its registry key. */
  readonly methodology: Methodology;
  /** Produce the status payload for a project at `projectRoot`. */
  getStatus(projectRoot: string): Promise<TStatus>;
}

/**
 * Mutable module-level singleton mapping methodology → provider. Providers
 * self-register on module load (see `bmadStatusService`), so importing a
 * provider module is what wires it in. Re-registering a methodology overwrites
 * (idempotent) — the last registration wins.
 */
const providerRegistry = new Map<Methodology, MethodologyStatusProvider>();

/** Register (or replace) the provider for its declared methodology. */
export function registerMethodologyStatusProvider(provider: MethodologyStatusProvider): void {
  providerRegistry.set(provider.methodology, provider);
}

/** Look up the provider for a methodology, or `undefined` if none is registered. */
export function getMethodologyStatusProvider(
  methodology: Methodology,
): MethodologyStatusProvider | undefined {
  return providerRegistry.get(methodology);
}

/**
 * Compose the discriminated envelope for a resolved methodology: delegate to the
 * registered provider when one exists, otherwise (`'none'` or an unregistered
 * methodology) return `{ methodology, status: null }`. This is the single seam
 * the unified endpoint calls after `resolveMethodology`.
 */
export async function buildMethodologyStatus(
  projectRoot: string,
  methodology: Methodology,
): Promise<MethodologyStatusEnvelope> {
  const provider = getMethodologyStatusProvider(methodology);
  if (!provider) {
    return { methodology, status: null };
  }
  return { methodology, status: await provider.getStatus(projectRoot) };
}
