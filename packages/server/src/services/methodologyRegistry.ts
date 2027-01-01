/**
 * Methodology detection registry (Epic 43, Story 43.1)
 *
 * Single registration point mapping a development methodology to the on-disk
 * marker directory that identifies it. This is the ONE place a consumer epic
 * touches to teach Hammoc about a new methodology: append a row here (plus one
 * value on the shared `Methodology` enum) and detection, scanning, settings,
 * and the wire all carry it — no scattered hardcoding.
 *
 * Detection is inherently a server filesystem concern, so the marker map lives
 * here (server/services) while the `Methodology` enum and its labels live in
 * `@hammoc/shared` (shared with the client).
 */

import path from 'path';
import fs from 'fs/promises';
import type { Methodology, ProjectSettings } from '@hammoc/shared';
import { createLogger } from '../utils/logger.js';
import { markNotReusable } from '../utils/readScope.js';

const log = createLogger('methodologyRegistry');

/**
 * Ordered registry of methodology markers. Registration order IS precedence:
 * if a project carries more than one marker (abnormal — e.g. mid-transition),
 * the first entry wins. `'none'` is intentionally absent — it is the fallback
 * returned by `detectMethodology` when no marker is present.
 *
 * `bundleDir` (Story 43.4) names the server-side resources folder holding the
 * installable version bundles for the methodology (`resources/<bundleDir>/<version>/`).
 * It is a SEPARATE field from `marker` because the two are not always the same
 * string: BMad is detected by the `.bmad-core` marker but its bundle lives under
 * `bmad-method`. Grovespec/weavedoc happen to match, but the asymmetry forces an
 * explicit field rather than deriving one from the other.
 *
 * `ownedPaths` (Story 43.5) lists the ADDITIONAL project-relative paths a
 * methodology owns beyond its marker — the slash-command / skill subtrees the
 * bundle installs (bmad → `.claude/commands/BMad` + its Codex skill-wrapper
 * glob; a skill-based methodology → `.claude/skills/<m>-*`). The marker is NOT
 * repeated here (single source of truth): `getMethodologyOwnedPaths` composes
 * the full list as `[marker, ...ownedPaths]`. This is what a transition
 * archives out of / restores into the project. Literal paths match by
 * exact/prefix; `<m>-*` glob entries (live since Story 48.1's bundles) match
 * by glob.
 *
 * A consumer epic still teaches Hammoc a methodology with ONE row here
 * (marker + methodology + bundleDir + ownedPaths), covering detection, scanning,
 * settings, the wire, install, AND transition/archive ownership.
 */
export const METHODOLOGY_DETECTION_REGISTRY = [
  // BMad's native Claude surface is the slash-command tree; the `.agents/skills`
  // glob covers the Codex bridge — one generated SKILL.md wrapper per command
  // (upstream V4 is frozen, so the wrappers were generated once and live as
  // bundle data). Codex has no slash-command grammar and never reads
  // `.claude/commands`, so without the wrappers a BMad project exposes nothing
  // invocable to a Codex session.
  { marker: '.bmad-core', methodology: 'bmad', bundleDir: 'bmad-method', ownedPaths: ['.claude/commands/BMad', '.agents/skills/bmad-*'] },
  // grovespec/weavedoc dual-harness bundles (grovespec 0.26.0 · weavedoc 0.7.12)
  // install the SAME skills twice: `.claude/skills` for Claude and
  // `.agents/skills` — Codex's project discovery root — byte-identical.
  // Both trees are methodology-owned, so a transition archives them together.
  { marker: '.grovespec', methodology: 'grovespec', bundleDir: 'grovespec', ownedPaths: ['.claude/skills/grovespec-*', '.agents/skills/grovespec-*'] },
  { marker: '.weavedoc', methodology: 'weavedoc', bundleDir: 'weavedoc', ownedPaths: ['.claude/skills/weavedoc-*', '.agents/skills/weavedoc-*'] },
] as const satisfies ReadonlyArray<{ marker: string; methodology: Methodology; bundleDir: string; ownedPaths: readonly string[] }>;

/**
 * Resolve the server-side resources bundle directory for a methodology (Story 43.4).
 *
 * Returns the registry `bundleDir` for a registered methodology, or `undefined`
 * for `'none'` and any value not in the registry. This is the install-side
 * counterpart to `detectMethodology` (which uses `marker`).
 */
export function getMethodologyBundleDir(m: Methodology): string | undefined {
  return METHODOLOGY_DETECTION_REGISTRY.find((r) => r.methodology === m)?.bundleDir;
}

/**
 * Resolve the project-relative paths a methodology owns (Story 43.5).
 *
 * Returns `[marker, ...ownedPaths]` — the marker directory plus the additional
 * slash-command / skill subtrees the bundle installs — used by the transition
 * picker to default a path to "archive" (methodology-owned) vs "keep" (shared).
 * Returns `[]` for `'none'` and any unregistered methodology.
 *
 * The marker is the first owned path (single source of truth — it is NOT stored a
 * second time inside the `ownedPaths` field). bmad's owned paths are all literal
 * concrete paths, matched by exact/prefix; the `<m>-*` glob entries used by
 * grovespec/weavedoc are matched by glob and went live with Story 48.1's bundles.
 */
export function getMethodologyOwnedPaths(m: Methodology): string[] {
  const entry = METHODOLOGY_DETECTION_REGISTRY.find((r) => r.methodology === m);
  if (!entry) return [];
  return [entry.marker, ...entry.ownedPaths];
}

/**
 * Classify a project-relative path against owned paths (Story 43.5). Literal
 * owned paths match by exact or ancestor-prefix (`rel === p` or `rel` under
 * `p/`); glob owned paths (`<m>-*`) match by a segment-scoped glob (`*` does not
 * cross `/`). The one rule the methodology transition and the harness bundle
 * both use to tell a methodology's files from the user's (RU-10.2.1 v2 verify7).
 */
export function isMethodologyOwnedPath(relPath: string, ownedPaths: readonly string[]): boolean {
  const rel = relPath.replace(/\\/g, '/');
  for (const owned of ownedPaths.map((p) => p.replace(/\\/g, '/'))) {
    if (owned.includes('*')) {
      const escaped = owned.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*');
      if (new RegExp(`^${escaped}$`).test(rel)) return true;
    } else if (rel === owned || rel.startsWith(owned + '/')) {
      return true;
    }
  }
  return false;
}

/**
 * The registered methodology that owns a project-relative path, or `undefined`
 * when the path belongs to no methodology (RU-10.2.1 v2 verify7). Asks every
 * registered methodology, whether or not its marker is on disk: these are the
 * places an install copies over and an uninstall sweeps, so they are never the
 * user's own harness assets — the harness bundle neither exports nor imports them.
 */
export function methodologyOwningPath(
  relPath: string,
): (typeof METHODOLOGY_DETECTION_REGISTRY)[number]['methodology'] | undefined {
  return METHODOLOGY_DETECTION_REGISTRY.find((r) =>
    isMethodologyOwnedPath(relPath, getMethodologyOwnedPaths(r.methodology)),
  )?.methodology;
}

/**
 * Detect a project's methodology from its on-disk markers.
 *
 * Walks the registry in order and returns the methodology of the first marker
 * that exists as a directory. Returns `'none'` if no marker directory is found.
 * Generalization of the former `.bmad-core`-only check.
 *
 * @param originalPath The project's real filesystem path
 */
export async function detectMethodology(originalPath: string): Promise<Methodology> {
  for (const { marker, methodology } of METHODOLOGY_DETECTION_REGISTRY) {
    // An unreadable marker is logged by the probe and detection moves on: a
    // detection failure must not take down a project list (RU-04.1 #35). The
    // project scan carries it to the client through `scanMethodologyMarkers`.
    if ((await probeMarker(originalPath, marker)) === 'present') return methodology;
  }
  return 'none';
}

/**
 * One marker's state. Only "no such entry" (ENOENT, or ENOTDIR — a path
 * component is a file) means the marker is absent; any other failure (EACCES,
 * EPERM, EIO, …) means it could not be checked, which is logged and reported
 * as `'unreadable'` instead of being folded into "absent" (RU-04.1 #35).
 */
async function probeMarker(
  originalPath: string,
  marker: string,
): Promise<'present' | 'absent' | 'unreadable'> {
  const markerPath = path.join(originalPath, marker);
  const { state, failure } = await markerState(markerPath);
  if (state === 'unreadable') {
    log.warn(`methodology marker "${markerPath}" could not be checked (${failure})`);
    // A project-list entry made on it is made again at the next read (Story 66.3).
    markNotReusable();
  }
  return state;
}

/** A marker's state by its stat alone — {@link probeMarker}'s judgment, said nowhere. */
async function markerState(markerPath: string): Promise<{ state: 'present' | 'absent' | 'unreadable'; failure?: string }> {
  try {
    return { state: (await fs.stat(markerPath)).isDirectory() ? 'present' : 'absent' };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { state: 'absent' };
    return { state: 'unreadable', failure: code ?? String(err) };
  }
}

/**
 * Every marker's state, in registry order, as one string — what a reused project-list entry is
 * checked by (Story 66.3: a marker may be a link whose target goes while the project folder's
 * own stamp stays). Null when a marker cannot be checked (the entry is then made again, and
 * its making says so). A look, not a detection: nothing is logged.
 */
export async function methodologyMarkersStamp(originalPath: string): Promise<string | null> {
  const states = await Promise.all(
    METHODOLOGY_DETECTION_REGISTRY.map(({ marker }) => markerState(path.join(originalPath, marker))),
  );
  return states.some((s) => s.state === 'unreadable') ? null : states.map((s) => s.state).join(',');
}

/** Every marker's state in one pass — see {@link scanMethodologyMarkers}. */
export interface MethodologyMarkerScan {
  /** Methodologies whose marker exists as a directory, in registry (= precedence) order. */
  found: Methodology[];
  /** Methodologies whose marker could not be checked (not "absent" — unreadable). */
  unreadable: Methodology[];
}

/**
 * Probe every registered marker once, separating "absent" from "could not be
 * checked". Never throws — the project scan builds its list from it. The
 * `found` half is exactly `detectMethodologies`.
 */
export async function scanMethodologyMarkers(originalPath: string): Promise<MethodologyMarkerScan> {
  const scan: MethodologyMarkerScan = { found: [], unreadable: [] };
  for (const { marker, methodology } of METHODOLOGY_DETECTION_REGISTRY) {
    const state = await probeMarker(originalPath, marker);
    if (state === 'present') scan.found.push(methodology);
    else if (state === 'unreadable') scan.unreadable.push(methodology);
  }
  return scan;
}

/**
 * Enumerate EVERY methodology whose marker directory exists on disk (Story 48.3).
 *
 * Companion to `detectMethodology`, NOT a replacement — the two live side by
 * side on purpose (detection is asked ~10 times in this service, mostly as
 * "is there any marker at all?", and rebuilding the single-answer form on top
 * of this one would drop its first-hit short circuit onto every caller).
 *
 * - Return order IS registry registration order IS detection precedence, so
 *   `[0]` is the active methodology — the exact value `detectMethodology`
 *   returns for the same path.
 * - A length of 2 or more means an ABNORMAL coexistence: a transition that kept
 *   the outgoing marker, a forced install, or hand-made directories.
 * - An empty array means no marker at all. `'none'` is never an element, which
 *   matches the registry — it has no `'none'` row.
 * - Unlike `detectMethodology` this does NOT stop at the first hit, so it always
 *   performs exactly one stat per registry row.
 *
 * @param originalPath The project's real filesystem path
 */
export async function detectMethodologies(originalPath: string): Promise<Methodology[]> {
  // No throw path, like detectMethodology: both consumers (project scan, path
  // validation) treat the result as display information, and a detection
  // failure must not take down a whole project list. An unreadable marker is
  // logged by the probe; the project scan surfaces it via scanMethodologyMarkers.
  return (await scanMethodologyMarkers(originalPath)).found;
}

/**
 * Every registered marker directory name — the delete-protection list derives
 * from this so a consumer epic's registry row automatically protects its marker.
 */
export function getMethodologyMarkers(): string[] {
  return METHODOLOGY_DETECTION_REGISTRY.map((r) => r.marker);
}

/**
 * Resolve the effective methodology for a project applying override precedence:
 * a manual `methodologyOverride` (when set, including `'none'`) wins over disk
 * detection, which in turn falls back to `'none'`.
 *
 * Single source of truth for methodology resolution — both project scanning and
 * the settings API response call this so the two can never drift.
 *
 * The override is trusted only when it is `'none'` or a registered methodology.
 * The API write path already enforces that (and deletes the key on `null`), but
 * a hand-edited settings.json can carry `null` or an arbitrary string — those
 * must not leak into the wire contract as `ProjectInfo.methodology`, so they
 * fall back to disk detection instead.
 *
 * @param originalPath The project's real filesystem path
 * @param settings The project's stored settings (read once by the caller)
 */
export async function resolveMethodology(
  originalPath: string,
  settings: Pick<ProjectSettings, 'methodologyOverride'>,
): Promise<Methodology> {
  const override = settings.methodologyOverride;
  if (
    override !== undefined &&
    override !== null &&
    (override === 'none' || METHODOLOGY_DETECTION_REGISTRY.some((r) => r.methodology === override))
  ) {
    return override;
  }
  return detectMethodology(originalPath);
}
