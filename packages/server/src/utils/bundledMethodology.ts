import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

// server/resources — src/utils and dist/utils sit at the same depth, and
// resources/ ships in the npm package alongside dist.
const RESOURCES_ROOT = fileURLToPath(new URL('../../resources/', import.meta.url));

/**
 * Order two bundle version directory names latest-first (Story 48.1).
 *
 * Bundle versions are not guaranteed semver: the directory NAME is the version
 * string, and WeaveDoc shipped date-based names (`2026-08-08.37`) before its
 * 0.6.6 semver unification. The previous comparator split on `.` and mapped
 * through `Number`, so `'2026-08-08'` became `NaN` and the `NaN || 0` fallback
 * silently collapsed the entire date segment to zero — ordering then fell
 * through to the trailing counter and ranked `2026-08-08.37` above the newer
 * `2026-09-01.12`. A plain string compare is wrong the other way, since
 * `'...08.5' > '...08.37'` lexically.
 *
 * So compare run by run: digit runs numerically, non-digit runs lexically.
 * Deliberately not `localeCompare(b, undefined, { numeric: true })` — that is
 * locale-dependent, and this ordering has to be identical on every host.
 */
export function compareBundleVersionsDesc(a: string, b: string): number {
  const splitRuns = (v: string): string[] => v.match(/\d+|\D+/g) ?? [];
  const runsA = splitRuns(a);
  const runsB = splitRuns(b);
  for (let i = 0; i < Math.max(runsA.length, runsB.length); i++) {
    const runA = runsA[i];
    const runB = runsB[i];
    // A prefix sorts after the longer version that extends it (`4.44` after
    // `4.44.3`) — same as the comparator this replaces.
    if (runA === undefined) return 1;
    if (runB === undefined) return -1;
    const isNumA = /^\d/.test(runA);
    const isNumB = /^\d/.test(runB);
    if (isNumA !== isNumB) {
      // Digits outrank text at the same position, deterministically.
      return isNumA ? -1 : 1;
    }
    if (isNumA) {
      const diff = Number(runB) - Number(runA);
      if (diff !== 0) return diff;
    } else if (runA !== runB) {
      return runA < runB ? 1 : -1;
    }
  }
  return 0;
}

/**
 * The newest bundled version directory of a methodology, found when it is
 * needed — the way the project list's install picker finds versions. A version
 * path pinned in code kept a running server pointing at the directory a bundle
 * swap had just removed, until the next rebuild: the GroveSpec dashboard read
 * that as an unreadable ledger and switched the loop buttons off. null when no
 * version directory is there.
 */
export async function newestBundledVersionDir(bundleDir: string): Promise<string | null> {
  const dir = path.join(RESOURCES_ROOT, bundleDir);
  let entries: string[];
  try {
    entries = await fs.readdir(dir);
  } catch {
    return null;
  }
  const versions: string[] = [];
  for (const entry of entries) {
    try {
      if ((await fs.stat(path.join(dir, entry))).isDirectory()) versions.push(entry);
    } catch {
      // Skip entries that can't be stat'd.
    }
  }
  versions.sort(compareBundleVersionsDesc);
  return versions.length > 0 ? path.join(dir, versions[0]) : null;
}
