// Path-occurrence rewriting that works on raw text in any format: plain text,
// JSON (backslashes escaped once), JSON nested inside JSON strings (escaped
// twice), TOML and JS source. Separators are matched as "one or more
// backslashes, or a slash", so every escaping level is covered by one pattern,
// and the replacement reuses the separator token found in the match.

const SEP = String.raw`(?:\\+|/)`;
// Characters that cannot plausibly continue a folder name, so they end a path:
// quotes, closing brackets, list/rule punctuation, and Windows-invalid characters.
const DELIM = '["\'`)\\]}>,;:|*?<]';

export function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function splitAbsPath(abs) {
  if (/^[A-Za-z]:[\\/]/.test(abs)) {
    return { kind: 'win', drive: abs[0], segs: abs.slice(3).split(/[\\/]+/).filter(Boolean) };
  }
  if (abs.startsWith('/')) {
    return { kind: 'posix', drive: '', segs: abs.split('/').filter(Boolean) };
  }
  throw new Error(`Not an absolute path: ${abs}`);
}

function bodySource(parts) {
  const segs = parts.segs.map(escapeRegExp).join(SEP);
  if (parts.kind === 'win') {
    const d = parts.drive;
    return `[${d.toUpperCase()}${d.toLowerCase()}]:${SEP}${segs}`;
  }
  return `/${segs}`;
}

/**
 * Rewrites occurrences of the absolute path `from` (and anything under it) to
 * `to`, keeping the style each occurrence was written in: separator token
 * (`\`, `\\`, `\\\\`, `/`), drive-letter case, and all-lowercase spelling
 * (Codex stores trusted project keys lowercased).
 *
 * A match must end at a separator, the end of the text, a newline, a
 * delimiter, or a sentence-ending dot — so "repo2", "repo.sln", "repo-old",
 * "repo+copy" and "repo@2" are never touched. `lenient` also accepts
 * whitespace (needed for prose such as "cd D:\repo && build"); use it only
 * for the moved project's own files, and only when no "repo copy"-style
 * sibling exists.
 *
 * - `rewrite(text)` replaces every boundary-safe occurrence inside free text.
 * - `mapValue(value)` maps a value that IS a path (optionally `\\?\`-prefixed)
 *   equal to or under `from`; returns null when it is not.
 */
export function createPathRewriter({ from, to, caseInsensitive, lenient = false }) {
  const f = splitAbsPath(from);
  const t = splitAbsPath(to);
  if (!f.segs.length || !t.segs.length) throw new Error('Refusing to rewrite a filesystem root');

  const body = bodySource(f);
  const ci = caseInsensitive ? 'i' : '';
  // A Windows path cannot be glued to a preceding letter; a POSIX path must not
  // be the tail of a longer path (e.g. /mnt/home/x must not match /home/x).
  const lead = f.kind === 'win' ? String.raw`(?<![\p{L}\p{N}_])` : String.raw`(?<![\p{L}\p{N}_.\-/\\])`;
  const space = lenient ? String.raw`|\s` : String.raw`|\r?\n`;
  const trail = String.raw`(?=$|${SEP}|${DELIM}${space}|\.(?:$|\s|${DELIM}))`;
  const anyRe = new RegExp(`${lead}(${body})${trail}`, `gu${ci}`);
  const anchoredRe = new RegExp(String.raw`^(\\\\\?\\)?(` + body + String.raw`)(?=$|\\|/)`, `u${ci}`);
  const prefilter = new RegExp(escapeRegExp(f.segs[f.segs.length - 1]), `u${ci}`);
  const canonical = f.segs.join('/');
  const canonicalHasUpper = canonical !== canonical.toLowerCase();

  function render(matched) {
    const sepTok = (matched.match(/\\+|\//) || [t.kind === 'win' ? '\\' : '/'])[0];
    const rest = f.kind === 'win' ? matched.slice(2) : matched;
    const joined = rest.split(/\\+|\//).filter(Boolean).join('/');
    const lowerStyle = Boolean(caseInsensitive) && canonicalHasUpper && joined === joined.toLowerCase();
    const segs = lowerStyle ? t.segs.map((s) => s.toLowerCase()) : t.segs;
    if (t.kind === 'win') {
      const first = matched[0];
      const driveLower = f.kind === 'win' && first === first.toLowerCase() && first !== first.toUpperCase();
      const drive = driveLower ? t.drive.toLowerCase() : t.drive.toUpperCase();
      return `${drive}:${sepTok}${segs.join(sepTok)}`;
    }
    return `/${segs.join('/')}`;
  }

  function rewrite(text) {
    if (!prefilter.test(text)) return { text, count: 0 };
    let count = 0;
    const out = text.replace(anyRe, (_m, p) => {
      count++;
      return render(p);
    });
    return { text: count ? out : text, count };
  }

  function mapValue(value) {
    if (typeof value !== 'string') return null;
    const m = anchoredRe.exec(value);
    if (!m) return null;
    return (m[1] || '') + render(m[2]) + value.slice(m[0].length);
  }

  return { from, to, rewrite, mapValue, prefilter };
}

/**
 * One rewriter over several spellings of the same folder (a path and the path a link on
 * the way leads to): each is taken to its own `to`, the first one that matches wins.
 */
export function createEitherRewriter(...rewriters) {
  return {
    from: rewriters[0].from,
    to: rewriters[0].to,
    prefilter: { test: (text) => rewriters.some((rw) => rw.prefilter.test(text)) },
    rewrite(text) {
      let current = text;
      let count = 0;
      for (const rw of rewriters) {
        const r = rw.rewrite(current);
        current = r.text;
        count += r.count;
      }
      return { text: current, count };
    },
    mapValue(value) {
      for (const rw of rewriters) {
        const next = rw.mapValue(value);
        if (next != null) return next;
      }
      return null;
    },
  };
}

/** Replaces a whole token such as a project slug ("D--repo-x"). */
export function createTokenRewriter({ from, to, caseInsensitive }) {
  const flags = caseInsensitive ? 'i' : '';
  const re = new RegExp(`(?<![A-Za-z0-9-])${escapeRegExp(from)}(?![A-Za-z0-9-])`, `g${flags}`);
  const pre = new RegExp(escapeRegExp(from), flags);
  return {
    from,
    to,
    rewrite(text) {
      if (!pre.test(text)) return { text, count: 0 };
      let count = 0;
      const out = text.replace(re, () => {
        count++;
        return to;
      });
      return { text: count ? out : text, count };
    },
  };
}

/**
 * Minimal mode: only rewrite the JSON string values of the given keys, and only
 * when the whole value is a path under `from` (via `mapValue`).
 */
export function createKeyedRewriter(keys, pathRw) {
  const re = new RegExp(String.raw`"(${keys.map(escapeRegExp).join('|')})"(\s*:\s*)"((?:[^"\\]|\\.)*)"`, 'g');
  return {
    rewrite(text) {
      if (!pathRw.prefilter.test(text)) return { text, count: 0 };
      let count = 0;
      const out = text.replace(re, (m, key, colon, lit) => {
        let value;
        try {
          value = JSON.parse(`"${lit}"`);
        } catch {
          return m;
        }
        const next = pathRw.mapValue(value);
        if (next == null || next === value) return m;
        count++;
        return `"${key}"${colon}${JSON.stringify(next)}`;
      });
      return { text: count ? out : text, count };
    },
  };
}

/**
 * Renames project folder names (slugs) where a record really holds one: a JSON field in `fields`
 * whose whole value is the old name, and a reference to the folder itself — `.claude/projects/<name>`
 * in a path, absolute or `~/…`, with any separators. Never a bare word: a name can be an ordinary
 * word (Hammoc up to 1.9.0 named `/app`'s folder `app`), and a prompt or a runner script saying
 * "the app" does not name a folder. `pairs` are old -> new; of one old name the first pair wins.
 */
export function createSlugRewriter({ fields, pairs, caseInsensitive }) {
  const flags = caseInsensitive ? 'i' : '';
  const key = (s) => (caseInsensitive ? s.toLowerCase() : s);
  const next = new Map();
  for (const p of pairs) if (!next.has(key(p.from))) next.set(key(p.from), p.to);
  const mapValue = (v) => (typeof v === 'string' ? (next.get(key(v)) ?? null) : null);
  const field = createKeyedRewriter(fields, { prefilter: new RegExp(fields.map(escapeRegExp).join('|'), flags), mapValue });
  const ref = new RegExp(String.raw`(?<![\p{L}\p{N}_.\-])(\.claude${SEP}projects${SEP})([A-Za-z0-9-]+)(?![A-Za-z0-9-])`, `gu${flags}`);
  const refPrefilter = new RegExp(String.raw`\.claude`, flags);
  return {
    rewrite(text) {
      const f = field.rewrite(text);
      if (!refPrefilter.test(f.text)) return f;
      let count = f.count;
      const out = f.text.replace(ref, (m, head, name) => {
        const to = mapValue(name);
        if (to == null || to === name) return m;
        count++;
        return `${head}${to}`;
      });
      return { text: count ? out : text, count };
    },
  };
}

/** Applies several rewriters in sequence and sums their counts. */
export function compose(...rewriters) {
  const list = rewriters.filter(Boolean);
  return (text) => {
    let current = text;
    let count = 0;
    for (const rw of list) {
      const r = rw.rewrite(current);
      current = r.text;
      count += r.count;
    }
    return { text: current, count };
  };
}
