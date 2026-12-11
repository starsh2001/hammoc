/**
 * BMad `prd.epicFilePattern` — which file directly inside the PRD shard folder
 * (`prd.prdShardedLocation`) is the dedicated file of which epic.
 *
 * One rule for every reader of the setting (RU-11.2 v2 verify27 new-B): the
 * dashboard's epic discovery, the runner story catalog and the settings
 * preview call this; the standalone bmad-auto runtime ports it (it cannot
 * import Hammoc packages) and its tests hold it to the same results.
 *
 * Pattern → file-name regex:
 * - `{n}` is the epic number and is captured (group 1); the first `{n}` wins.
 * - `*` is any run of characters, `?` is exactly one character (glob meaning).
 * - Every other character is literal.
 * - An optional leading `digits-` prefix is allowed, so a sharded
 *   `6-epic-2-foo.md` matches `epic-{n}*.md` (as epic 2).
 *
 * A pattern without `{n}` cannot give an epic number, so it selects no epic
 * file (`null`) — those files are read by the header scan like any other
 * shard, the same as an empty pattern.
 */
export function epicFilePatternToRegExp(pattern: string): RegExp | null {
  if (!pattern.includes('{n}')) return null;
  let out = '';
  for (let i = 0; i < pattern.length; i++) {
    if (pattern.startsWith('{n}', i)) {
      out += '(\\d+)';
      i += 2;
      continue;
    }
    const c = pattern[i];
    if (c === '*') out += '.*';
    else if (c === '?') out += '.';
    else out += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^(?:\\d+-)?${out}$`);
}
