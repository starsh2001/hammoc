/**
 * WeaveDoc ledger + digest substrate (Epic 45, Story 45.1)
 *
 * Byte work, kept apart from the artifact parsing in `weavedocStatusService`
 * because the WeaveDoc contract itself keeps it apart: ONE parameterised reader
 * serves both append-only TSV ledgers (verify + intake), and the two digest
 * spellings decide every verification verdict downstream. Two copies of "how a
 * ledger row is read" is exactly the drift the upstream contract deleted, so the
 * split here mirrors its module boundary rather than inventing one.
 *
 * Everything reads FILES AS BUFFERS and decodes latin1 (one char per byte):
 * decoding as UTF-8 and re-encoding would silently rewrite any byte that is not
 * valid UTF-8, and the digest is the answer to "which bytes were verified".
 *
 * [Source: .weavedoc/bin/lib/verify.mjs · intake-ledger.mjs · core.mjs]
 */
import fs from 'fs/promises';
import { createHash } from 'crypto';
import { weavedocCanonId } from '@hammoc/shared';

/** The three words a verify-ledger verdict column may hold. */
export const LEDGER_VERDICTS = ['verified', 'failed', 'legacy-unbound'] as const;

/** The four words an intake-ledger declaration column may hold. */
export const INTAKE_DECLARATIONS = ['declared', 'anchored', 'no-source', 'legacy-unbound'] as const;

/**
 * A migration-minted legacy row counts as MATERIAL evidence only when it carries
 * this origin token in its `standard` column. An origin-less m-row is a
 * pre-0.3.2 cross-lane mint (an m-id mentioned in the truths-lane markdown is
 * extraction scope, not a conversion verdict) — named, ignored, never absorbed.
 */
export const MATERIAL_ORIGIN_TOKEN = 'v1-material-frontmatter';

/**
 * The words that BIND SOURCE BYTES: such a row must carry a real 64-hex digest
 * and a positive source count. `intake` always hashes what it writes, so a
 * hand-written `declared` row holding `-` claims a binding to bytes nobody
 * hashed — it is not a declaration with a missing field, it is not a declaration.
 */
const BINDS_SOURCE: ReadonlySet<string> = new Set(['declared', 'anchored']);

/**
 * The words that BIND THE COPY (`converted.md`). `no-source` binds no source —
 * that is its whole content — and still binds a copy, because a material with no
 * original is precisely the one no reviewer can re-derive from anything else.
 */
const BINDS_COPY: ReadonlySet<string> = new Set(['declared', 'anchored', 'no-source']);

const HEX64 = /^[0-9a-f]{64}$/;
const POSITIVE_INT = /^[1-9][0-9]*$/;
const INT_OR_DASH = /^[0-9]+$/;
/** TAB cannot reach a split field (it is the separator); CR and LF can, and they tear the row. */
// eslint-disable-next-line no-control-regex
const CONTROL_BYTE = /[\x00-\x08\x0a-\x1f\x7f]/;

/** The frontmatter fence, in the C-locale whitespace class both runtimes use. */
export const isFence = (line: string): boolean => /^---[ \t\v\f\r]*$/.test(line);

/** Shape AND value: 2026-99-99 fails, and so does an unpadded 2026-7-3. */
export function isRealDate(value: string): boolean {
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(value)) return false;
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  if (month < 1 || month > 12 || day < 1) return false;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const lengths = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day <= lengths[month - 1];
}

/**
 * The single spelling of "how a number is spelled as an id" — lives in
 * @hammoc/shared so the overview's catalog cross-check agrees with it.
 */
export const canonId = weavedocCanonId;

/** The verify sidecar's structural row filter: six columns, and what each may hold. */
export function verifyRowOk(f: string[]): boolean {
  return (
    f.length === 6 &&
    (f[1] === '-' || HEX64.test(f[1])) &&
    (f[3] === '-' || INT_OR_DASH.test(f[3])) &&
    f[4] !== '' &&
    isRealDate(f[5]) &&
    !f.some((x) => CONTROL_BYTE.test(x))
  );
}

/**
 * The intake twin: seven columns (`id · sha256 · declaration · sources · copy ·
 * note · date`), PLUS the two cross-column clauses that are the point of the
 * whole file. Dropping either clause lets a row whose bytes nobody hashed pass
 * as a declaration — provenance false green, and a count that disagrees with
 * census.
 *
 * Note the column positions differ from the verify lane past index 3: the date
 * sits at f[6] and f[5] is free-text `note`. Reusing the verify offsets here
 * drops every valid row, because a real migration row's note (`pre-intake-ledger`)
 * is not a date.
 */
export function intakeRowOk(f: string[]): boolean {
  return (
    f.length === 7 &&
    (f[1] === '-' || HEX64.test(f[1])) &&
    (f[3] === '-' || INT_OR_DASH.test(f[3])) &&
    (f[4] === '-' || HEX64.test(f[4])) &&
    f[5] !== '' &&
    isRealDate(f[6]) &&
    !f.some((x) => CONTROL_BYTE.test(x)) &&
    (!BINDS_SOURCE.has(f[2]) || (HEX64.test(f[1]) && POSITIVE_INT.test(f[3]))) &&
    (!BINDS_COPY.has(f[2]) || HEX64.test(f[4]))
  );
}

/** One physical ledger line plus whether it was newline-terminated. */
interface LedgerLine {
  raw: string;
  terminated: boolean;
}

export interface LedgerIndex {
  /** 'absent' and 'unreadable' are DIFFERENT states — unknown evidence is not absence. */
  state: 'absent' | 'unreadable' | 'ok';
  /** errno of the read failure ('' when the file was read). */
  code: string;
  /** id → winning row fields (last well-formed, terminated row per id). */
  win: Map<string, string[]>;
  /** ids whose LAST row is malformed: no evidence at all, not even an earlier valid row. */
  quarantined: Set<string>;
  /** ids that carried at least one malformed row (reported even when later rehabilitated). */
  malformed: Set<string>;
  /** Rows with an empty id column, or a torn comment — unattributable, so they void the file. */
  headless: number;
  /** id → the third-column words outside the known vocabulary (every one, not just the first). */
  oddWords: Map<string, Set<string>>;
}

/**
 * Read a ledger into physical lines.
 *
 * A trailing CRLF is a line ending like any other (autocrlf is the normal state
 * of a Windows working tree). A NON-EMPTY final line with no terminator is
 * MALFORMED, never skipped — that is the shape an interrupted append leaves.
 */
async function ledgerRead(
  file: string,
): Promise<{ state: LedgerIndex['state']; code: string; lines: LedgerLine[] }> {
  let buffer: Buffer;
  try {
    buffer = await fs.readFile(file);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    return { state: code === 'ENOENT' ? 'absent' : 'unreadable', code: code ?? 'unknown', lines: [] };
  }
  const parts = buffer.toString('latin1').split('\n');
  const dangling = parts[parts.length - 1] !== '';
  if (!dangling) parts.pop();
  return {
    state: 'ok',
    code: '',
    lines: parts.map((x, i) => ({
      raw: x.endsWith('\r') ? x.slice(0, -1) : x,
      terminated: !(dangling && i === parts.length - 1),
    })),
  };
}

const isSkippable = (raw: string): boolean => raw === '' || raw.startsWith('#');

/**
 * THE evidence index, parameterised over the row filter and the recognised
 * third-column words — the intake ledger is the same kind of file under the same
 * rules, and a hand-copy for the second one is how the rules drift apart.
 *
 * `LAST row per id wins`, and the quarantine rule is the point: when an id's last
 * row is malformed the id has NO evidence — not even the earlier valid row —
 * because "last VALID row wins" would let a verification that broke while being
 * written resurrect the previous verdict. A later valid row rehabilitates.
 *
 * Attribution precedes structure: a row with an empty id column is as
 * unattributable as a truncated one, however many columns survived beside it.
 */
export async function indexLedger(
  file: string,
  rowFilter: (f: string[]) => boolean,
  knownWords: readonly string[],
): Promise<LedgerIndex> {
  const read = await ledgerRead(file);
  const win = new Map<string, string[]>();
  const quarantined = new Set<string>();
  const malformed = new Set<string>();
  const oddWords = new Map<string, Set<string>>();
  let headless = 0;

  for (const { raw, terminated } of read.lines) {
    // A comment or blank is skippable only when INTACT: an unterminated '#' line
    // is a torn write in a machine-owned file — file-level damage, the id-less kind.
    if (isSkippable(raw)) {
      if (!terminated && raw !== '') headless++;
      continue;
    }
    const f = raw.split('\t');
    const id = canonId(f[0]) ?? f[0];
    if (f.length >= 3 && !knownWords.includes(f[2])) {
      if (!oddWords.has(id)) oddWords.set(id, new Set());
      oddWords.get(id)!.add(f[2]);
    }
    if (f[0] === '') {
      headless++;
      continue;
    }
    if (rowFilter(f) && terminated) {
      win.set(id, f);
      quarantined.delete(id);
      continue;
    }
    malformed.add(id);
    win.delete(id);
    quarantined.add(id);
  }

  return { state: read.state, code: read.code, win, quarantined, malformed, headless, oddWords };
}

/**
 * Two states VOID the whole ledger: an UNREADABLE file (evidence in an unknown
 * state, not absence) and a HEADLESS row (it could have been any unit's latest).
 * Under either, no row counts anywhere in the file.
 */
export const ledgerIsDead = (idx: LedgerIndex): boolean =>
  idx.state === 'unreadable' || idx.headless > 0;

const sha256 = (buf: Buffer): string => createHash('sha256').update(buf).digest('hex');

/**
 * THE spelling of "what was verified" for a truth card: its raw bytes,
 * untouched. Takes the bytes the reader already loaded, so a card is read once
 * per status call — the digest and the parse can never see different bytes.
 */
export function truthDigest(bytes: Buffer): string {
  return sha256(bytes);
}

/**
 * A material's digest: `converted.md` MINUS its frontmatter `status:` line.
 *
 * `status` is the lifecycle axis (`refine` stamps `used` at consecration), so a
 * digest that moved on a lifecycle stamp would cry stale on an ordinary day and
 * be unread by the time a real edit landed. ONLY that one frontmatter line is
 * excluded — a body line spelling `status:` is content and stays hashed.
 *
 * Hashing the raw file bytes instead makes every material read `stale`; the
 * normalisation below is not optional.
 */
export function materialDigest(buffer: Buffer): string {
  const lines = buffer.toString('latin1').split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();

  const out: string[] = [];
  let inFrontmatter = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].endsWith('\r') ? lines[i].slice(0, -1) : lines[i];
    if (i === 0 && isFence(line)) {
      inFrontmatter = true;
      out.push(line);
      continue;
    }
    if (inFrontmatter && isFence(line)) {
      inFrontmatter = false;
      out.push(line);
      continue;
    }
    if (inFrontmatter && /^status[ \t]*:/.test(line)) continue;
    out.push(line);
  }
  // An empty result stays the empty string — appending a newline unconditionally
  // would give an empty converted.md a digest the contract does not produce.
  const text = out.length ? `${out.join('\n')}\n` : '';
  return sha256(Buffer.from(text, 'latin1'));
}
