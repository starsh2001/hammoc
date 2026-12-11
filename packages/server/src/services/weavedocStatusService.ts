import fs from 'fs/promises';
import path from 'path';
import yaml from 'js-yaml';
import {
  WEAVEDOC_ANSWER_BASES,
  WEAVEDOC_DOC_STATUSES,
  WEAVEDOC_GAP_KINDS,
  WEAVEDOC_HQ_OWNERSHIPS,
  WEAVEDOC_MATERIAL_ORIGINS,
  WEAVEDOC_MATERIAL_STATUSES,
  WEAVEDOC_PROVENANCES,
  WEAVEDOC_SCHEMA_VERSION,
  type Methodology,
  type WeavedocCatalogRow,
  type WeavedocChangelog,
  type WeavedocChangelogBlock,
  type WeavedocConfig,
  type WeavedocConflict,
  type WeavedocConflictCandidate,
  type WeavedocCorrection,
  type WeavedocDerived,
  type WeavedocDocument,
  type WeavedocEffects,
  type WeavedocGap,
  type WeavedocHumanQueueEntry,
  type WeavedocIntake,
  type WeavedocMachineState,
  type WeavedocMaterial,
  type WeavedocMaterialCoverage,
  type WeavedocMineVersion,
  type WeavedocParseError,
  type WeavedocProjectMeta,
  type WeavedocPropagation,
  type WeavedocQuestion,
  type WeavedocRuntimeRefusal,
  type WeavedocStatus,
  type WeavedocTruth,
  type WeavedocVerification,
  type WeavedocVerifyState,
} from '@hammoc/shared';
import {
  registerMethodologyStatusProvider,
  type MethodologyStatusProvider,
} from './methodologyStatusProvider.js';
import { readWeavedocEffects, readWeavedocPropagation } from './weavedocRuntimeReader.js';
import {
  canonId,
  indexLedger,
  intakeRowOk,
  INTAKE_DECLARATIONS,
  isFence,
  ledgerIsDead,
  LEDGER_VERDICTS,
  materialDigest,
  MATERIAL_ORIGIN_TOKEN,
  truthDigest,
  verifyRowOk,
} from './weavedocLedger.js';
import { realPathEscapes } from '../utils/pathContainment.js';

const CONFIG_FILE = '.weavedoc/config.yaml';
const RUNTIME_VERSION_FILE = '.weavedoc/VERSION';
const CONFLICTS_FILE = '.weavedoc-state/conflicts.json';
const ID_SEQUENCES_FILE = '.weavedoc-state/id-sequences.json';
/** Trigger C's machine-owned record (0.11.0) — optional; only its presence is read here. */
const PROPAGATION_FILE = '.weavedoc-state/propagation.json';

/** Effects nothing reads: the skeleton a refused mine gets, and the state before the runtime is asked. */
const NO_EFFECTS: WeavedocEffects = { state: 'none', displaced: [], corrections: [], malformedLines: [] };
const NO_PROPAGATION: WeavedocPropagation = {
  state: 'not-applicable',
  owed: false,
  recordAbsent: false,
  changes: [],
  documents: [],
};

/**
 * Mine-root artifacts. `paths` in config.yaml relocates FOUR directories and
 * nothing else — project.md, catalog.md, questions.md, gaps.md and
 * `.weavedoc-state/` are fixed at the root, while the generated indexes, the
 * verify state and the verify ledger live under `paths.truths` and the intake
 * ledger under `paths.materials`.
 */
const PROJECT_FILE = 'project.md';
const CATALOG_FILE = 'catalog.md';
const QUESTIONS_FILE = 'questions.md';
const GAPS_FILE = 'gaps.md';
const VERIFY_FILE = 'verify.md';
const VERIFY_LEDGER_FILE = 'verify-ledger.tsv';
const CHANGELOG_FILE = 'changelog.md';
const COVERAGE_FILE = 'coverage.md';
const INTAKE_LEDGER_FILE = 'intake-ledger.tsv';
/** The mine's own schema copy — the runtime reads the ledger names from it when present. */
const SCHEMA_FILE = '.weavedoc/schema';

/**
 * `m001 m002 m003 m007` → `m001-m003 m007`, the spelling the CLI's own reports
 * use. A mine migrated before 0.3.2 names a whole run of ids at once, and the
 * uncompressed list was most of a phone screen. Only runs of three or more
 * collapse — `m001 m002` is not shorter written as a range. Assumes the
 * canonical id spelling (prefix + zero-padded digits), which is what the ledger
 * index keys on.
 */
function compressIds(ids: readonly string[]): string {
  const follows = (prev: string, next: string): boolean =>
    prev[0] === next[0] &&
    prev.length === next.length &&
    Number(next.slice(1)) === Number(prev.slice(1)) + 1;

  const runs: string[][] = [];
  for (const id of ids) {
    const run = runs[runs.length - 1];
    if (run !== undefined && follows(run[run.length - 1], id)) run.push(id);
    else runs.push([id]);
  }
  return runs
    .map((run) => (run.length > 2 ? `${run[0]}-${run[run.length - 1]}` : run.join(' ')))
    .join(' ');
}

/** Contract-default artifact locations (.weavedoc/templates/config.yaml). */
const DEFAULT_PATHS: WeavedocConfig['paths'] = {
  inbox: 'inbox',
  materials: 'materials',
  truths: 'truths',
  documents: 'documents',
};

/**
 * Truth cards are `t<digits>.md` ONLY. index.md, tree.md, coverage.md, verify.md,
 * changelog.md and the ledger live in the same folder and are never truths —
 * counting them would put the derived totals out of step with `weavedoc census`.
 */
const TRUTH_FILE_RE = /^t[0-9]+\.md$/;

/** Schema-2 state fields: a card that carries one is a v2 card, not a v3 card. */
const V2_TRUTH_FIELDS = ['status', 'conflict_with', 'resolution', 'superseded'] as const;

/**
 * Display-only full-text heuristic (AC6): a claim that reads as a label for a
 * whole artifact, or a body long enough that it plainly is one. False positives
 * are acceptable — nothing derived branches on this.
 */
const FULL_TEXT_LABELS = [
  '전문',
  '템플릿',
  '체크리스트',
  '프롬프트',
  '가이드',
  '목록',
  'full text',
  'template',
  'checklist',
  'prompt',
  'guide',
  'list',
];
const FULL_TEXT_BODY_LENGTH = 500;

const VERIFICATION_KEYS: readonly WeavedocVerification[] = [
  'verified',
  'stale',
  'failed',
  'legacy-unbound',
  'unrecorded',
];

const errnoCode = (e: unknown): string | undefined => (e as NodeJS.ErrnoException)?.code;
const errMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));

const isMapping = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * A directory listing that failed for a reason other than "absent" (EACCES,
 * a file standing where the directory belongs). Its contents are unknown, not
 * zero — the same distinction every per-file read here already makes.
 */
function unlistedDir(
  source: WeavedocParseError['source'],
  dir: string,
  e: unknown,
  what: string,
): WeavedocParseError[] {
  if (errnoCode(e) === 'ENOENT') return [];
  return [{ source, file: dir, message: `${dir}/ could not be listed (${errMessage(e)}) — ${what} are unknown, not absent` }];
}

/** Join project-relative posix segments without doubling separators. */
const posixJoin = (dir: string, name: string): string =>
  dir === '' ? name : `${dir.replace(/\/+$/, '')}/${name}`;

/**
 * The entries of a collection folder this reader does not follow: links
 * (symbolic links, junctions) to what the collection holds — a folder for
 * materials and documents, a card file for truths. The listings keep real
 * files and folders only, so these are not read, and each is named so it does
 * not read as absent. The bundled runtime follows links, so it still counts
 * them (`readRuntimeState` takes such a location as not fully read).
 */
async function linkedEntries(
  folder: string,
  entries: import('fs').Dirent[],
  source: WeavedocParseError['source'],
  dir: string,
  holds: (name: string, target: import('fs').Stats) => boolean,
): Promise<{ names: string[]; errors: WeavedocParseError[] }> {
  const names: string[] = [];
  for (const entry of entries) {
    if (!entry.isSymbolicLink() || !isOneName(entry.name)) continue;
    const target = await fs.stat(path.join(folder, entry.name)).catch(() => null);
    if (target !== null && holds(entry.name, target)) names.push(entry.name);
  }
  names.sort();
  const errors = names.map((name) => ({
    source,
    file: posixJoin(dir, name),
    message: `${posixJoin(dir, name)} is a link — not read here (only real files and folders are listed), while the bundled runtime follows it`,
  }));
  return { names, errors };
}

/**
 * The entries a collection leaves out by name (mine.mjs `oddEntries`): not one
 * path component, so the runtime takes none of them as a material or document
 * and validate names each (`ENTRY-NAME`). Named here too, so a folder the user
 * sees on disk is not silently absent from the list.
 */
function oddEntries(entries: import('fs').Dirent[], source: WeavedocParseError['source'], dir: string): WeavedocParseError[] {
  return entries
    .filter((e) => !isOneName(e.name))
    .map((e) => e.name)
    .sort()
    .map((name) => ({
      source,
      file: posixJoin(dir, name),
      message: `'${name}' is not one name (it holds a separator) — the bundled runtime skips it and validate names it`,
      code: 'ENTRY-NAME',
    }));
}

/**
 * Frontmatter is a FLAT `key: value` block, NOT YAML — that is the contract's
 * own rule, spelled once (`fmKey`/`fmVal`): the key is everything before the
 * first colon and the value is the whole remainder. Reading it with a YAML
 * parser is a different grammar, and it rejects mine content the mine itself
 * accepts: a real card writing `location: §4.4 프로의식: 대외 vs 사적 태도` is
 * perfectly legal here and a YAML mapping error there, which would report three
 * healthy cards as broken and drop them from every rollup.
 *
 * A trailing comment is stripped only when whitespace precedes the `#`, and a
 * value that is entirely a comment keeps nothing — the quote check comes first
 * because a `#` inside a quoted value is content.
 */
const FRONTMATTER_LINE = /^[A-Za-z_][A-Za-z0-9_-]*[ \t]*:/;

function readFrontmatterFields(block: string): Map<string, string> {
  const fields = new Map<string, string>();
  for (const raw of block.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (!FRONTMATTER_LINE.test(line)) continue;
    const colon = line.search(/[ \t]*:/);
    const key = colon < 0 ? line : line.slice(0, colon);
    if (fields.has(key)) continue; // first spelling of a key wins
    let value = line.slice(key.length).replace(/^[ \t]*:[ \t]*/, '');
    if (!value.startsWith('"')) {
      value = value.replace(/[ \t]+#.*$/, '');
      if (value.startsWith('#')) value = '';
    }
    fields.set(key, value.replace(/[ \t]+$/, '').replace(/^"/, '').replace(/"$/, ''));
  }
  return fields;
}

/** A present, non-empty frontmatter value — an empty value reads as absent. */
const field = (fields: Map<string, string>, key: string): string | undefined => {
  const value = fields.get(key);
  return value === undefined || value === '' ? undefined : value;
};

const intField = (fields: Map<string, string>, key: string): number | undefined => {
  const value = field(fields, key);
  return value !== undefined && /^[0-9]+$/.test(value) ? Number(value) : undefined;
};

/**
 * `[a, b]` → ["a","b"]. Brackets and double quotes are stripped first, then the
 * split is on COMMA only, so an item containing spaces survives intact. An
 * absent key yields undefined while `[]` yields the empty list — the difference
 * carries meaning (`assumptions: []` declares no unstated assumptions).
 */
const listField = (fields: Map<string, string>, key: string): string[] | undefined => {
  const value = fields.get(key);
  if (value === undefined) return undefined;
  return value
    .replace(/[[\]"]/g, '')
    .split(',')
    .map((v) => v.trim())
    .filter((v) => v !== '');
};

/**
 * A config.yaml value as the bundled CLI's `loadConfig` flat map reads it: the
 * first line ANYWHERE whose key (left-trimmed, before the first colon) matches,
 * with a non-empty value; a trailing comment is stripped only when whitespace
 * precedes `#` and the value does not open with `"`; quotes are NOT removed.
 */
function cliConfigValue(raw: string, key: string): string | undefined {
  const src = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  for (const line of src.split('\n').map((l) => l.replace(/\r$/, ''))) {
    const t = line.replace(/^[ \t]+/, '');
    if (t === '' || t.startsWith('#')) continue;
    const i = t.indexOf(':');
    if (i < 0 || t.slice(0, i) !== key) continue;
    let v = t.slice(i + 1).replace(/^[ \t]+/, '');
    if (!v.startsWith('"')) v = v.replace(/[ \t]#[\s\S]*$/, '');
    v = v.replace(/[ \t]+$/, '');
    if (v !== '') return v;
  }
  return undefined;
}

/**
 * Where the bundled runtime puts a location — read.mjs `cfgPath` spelled once
 * more, on purpose: the FIRST line anywhere in config.yaml that is indented and
 * reads `<key>: ` (no section scoping), its value with a `#` comment and outer
 * blanks stripped (quotes kept), the key itself when empty; taken as written
 * when it starts with `/`, with its `\` turned to `/` when it starts with a
 * drive letter, else joined to the root the runtime holds (mine.mjs
 * `openMine`: the given root through `fwd`, which turns `\` into `/` on Windows
 * only — elsewhere `\` is an ordinary character of a name). The runtime reads
 * its mine from exactly these paths, so they are what `runtimeRefusal` must
 * check — not the YAML reading this parser uses for its own listing.
 */
function runtimeLocation(projectRoot: string, raw: string | undefined, key: string): string {
  const keyLine = new RegExp(`^[ \\t]+${key}:[ \\t]`);
  let value = '';
  const lines = (raw ?? '').split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  for (const line of lines.map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l))) {
    if (!keyLine.test(line)) continue;
    value = line.replace(keyLine, '').replace(/^[ \t]*/, '').replace(/[ \t]*#[\s\S]*$/, '').replace(/[ \t]*$/, '');
    break;
  }
  if (value === '') value = key;
  if (value.startsWith('/')) return value;
  if (/^[A-Za-z]:[\\/]/.test(value)) return value.replace(/\\/g, '/');
  return `${process.platform === 'win32' ? projectRoot.replace(/\\/g, '/') : projectRoot}/${value}`;
}

/**
 * mine.mjs `isOneName`: a folder entry the runtime takes as a material or a
 * document is one path component — no separator of either kind (a POSIX
 * backslash included), not `.` or `..`. Anything else it skips by name, before
 * opening anything, and validate names it (`ENTRY-NAME`).
 */
const isOneName = (name: string): boolean => name !== '' && name !== '.' && name !== '..' && !/[/\\\0]/.test(name);

/**
 * A value of `.weavedoc/schema` as read.mjs `loadSchema` reads it: the first
 * `<key>:` line, the value with its leading blanks stripped ('' when absent).
 */
function schemaValue(raw: string, key: string): string {
  for (const line of raw.split('\n').map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l))) {
    if (line === '' || line.startsWith('#')) continue;
    const i = line.indexOf(':');
    if (i < 0 || line.slice(0, i) !== key) continue;
    return line.slice(i + 1).replace(/^[ \t]+/, '');
  }
  return '';
}

/**
 * An integer schema version from line text (project.md frontmatter and
 * config.yaml are both read line-based, as the CLI reads them). Anything else —
 * a float, `v3`, a quoted `"3"`, an empty value — is NOT an integer and reads as
 * null.
 */
function toSchemaVersion(value: unknown): number | null {
  if (typeof value === 'number') return Number.isInteger(value) ? value : null;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '' || /[^0-9]/.test(trimmed)) return null;
  return Number(trimmed);
}

/**
 * Split a leading `--- … ---` frontmatter block off a document.
 *
 * The offset where the block ends IS the start of the verbatim body, so the body
 * is taken as an untouched slice of the original text — no line split, no
 * rejoin, no trim. A card whose fence never closes yields `unterminated` and no
 * frontmatter (its keys are inside an unterminated block, not metadata).
 */
function splitDocument(content: string): {
  frontmatter?: string;
  body: string;
  unterminated: boolean;
} {
  const src = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
  const firstBreak = src.indexOf('\n');
  const firstLine = (firstBreak === -1 ? src : src.slice(0, firstBreak)).replace(/\r$/, '');
  if (!isFence(firstLine)) return { body: src, unterminated: false };
  if (firstBreak === -1) return { body: '', unterminated: true };

  const start = firstBreak + 1;
  let cursor = start;
  for (;;) {
    const brk = src.indexOf('\n', cursor);
    const end = brk === -1 ? src.length : brk;
    const line = src.slice(cursor, end).replace(/\r$/, '');
    if (isFence(line)) {
      return {
        frontmatter: src.slice(start, cursor),
        body: brk === -1 ? '' : src.slice(brk + 1),
        unterminated: false,
      };
    }
    if (brk === -1) return { frontmatter: src.slice(start), body: '', unterminated: true };
    cursor = brk + 1;
  }
}

/** One physical line plus whether its START sits outside every hiding construct. */
interface ScannedLine {
  text: string;
  visible: boolean;
  /**
   * The line as the bundled scanner's `live` reads it (markdown-scan.mjs
   * maskComments): every comment span blanked column for column, never deleted
   * — deleting it joins the text on either side into a token the source never
   * held (`- mo<!-- x -->de: selected` is no `mode:` line, `##<!-- x --> m1` no
   * heading), and the text after a `-->` that closes an earlier line's comment
   * is live. Empty in frontmatter and in a fence's body and closing line; a
   * fence's opening line keeps its text, as the scanner keeps it.
   */
  live: string;
  /** Part of a code fence — its opening line, body or closing line. */
  fenced: boolean;
  /** An ATX heading read off `live` whose separator is a real blank in the source (markdown-scan headingOf). */
  heading: { level: number; name: string } | null;
}

/**
 * A markdown document reduced to lines that a reader can actually see.
 *
 * What a reader cannot see is NAMED rather than silently dropped: entries behind
 * an unterminated `<!--`, an unterminated code fence, or unterminated
 * frontmatter are invisible to every consumer, and reporting them as "none" is
 * the same silence one level down.
 */
interface ScannedDocument {
  lines: ScannedLine[];
  commentOpen: boolean;
  fenceOpen: boolean;
  frontmatterOpen: boolean;
}

/** An open code fence: its character and run length. */
interface CodeFence {
  ch: '`' | '~';
  length: number;
}

/**
 * The bundled scanner's fence grammar (markdown-scan.mjs fenceOpener /
 * fenceCloser): at most three spaces of indent, a run of three or more; a
 * backtick opener's info string holds no backtick. Only the SAME character in a
 * run at least as long, with nothing after it, closes — so a ```` block quoting
 * a ``` example stays one block instead of ending at the example.
 */
function codeFenceOpener(line: string): CodeFence | null {
  const bt = /^ {0,3}(`{3,})([^`]*)$/.exec(line);
  if (bt) return { ch: '`', length: bt[1].length };
  const tl = /^ {0,3}(~{3,})(.*)$/.exec(line);
  if (tl) return { ch: '~', length: tl[1].length };
  return null;
}

function closesCodeFence(line: string, fence: CodeFence): boolean {
  const m = (fence.ch === '`' ? /^ {0,3}(`{3,})[ \t]*$/ : /^ {0,3}(~{3,})[ \t]*$/).exec(line);
  return m !== null && m[1].length >= fence.length;
}

/**
 * markdown-scan.mjs maskComments: walk the line, blanking each comment span and
 * carrying a comment still open at its end over to the next line. A line can
 * close one comment and open another.
 */
function maskComments(line: string, comment: { open: boolean }): { live: string; hidden: Array<[number, number]> } {
  const hidden: Array<[number, number]> = [];
  let live = '';
  let pos = 0;
  while (pos < line.length) {
    if (comment.open) {
      const close = line.indexOf('-->', pos);
      const end = close < 0 ? line.length : close + 3;
      hidden.push([pos, end]);
      live += ' '.repeat(end - pos);
      if (close < 0) break;
      comment.open = false;
      pos = end;
      continue;
    }
    const open = line.indexOf('<!--', pos);
    if (open < 0) {
      live += line.slice(pos);
      break;
    }
    live += `${line.slice(pos, open)}    `;
    hidden.push([open, open + 4]);
    comment.open = true;
    pos = open + 4;
  }
  return { live, hidden };
}

/** markdown-scan.mjs headingOf: a blank standing where a comment was is no separator. */
function headingOf(text: string, live: string, hidden: Array<[number, number]>): ScannedLine['heading'] {
  const m = /^(#{1,6})[ \t]+(.*?)[ \t]*$/.exec(live);
  if (m === null) return null;
  const separator = m[1].length;
  if (!/[ \t]/.test(text[separator] ?? '') || hidden.some(([start, end]) => separator >= start && separator < end)) return null;
  return { level: m[1].length, name: m[2] };
}

function scanMarkdown(content: string): ScannedDocument {
  const src = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
  const rawLines = src.split('\n').map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l));
  if (rawLines.length && rawLines[rawLines.length - 1] === '') rawLines.pop();

  const lines: ScannedLine[] = [];
  let inFrontmatter = rawLines.length > 0 && isFence(rawLines[0]);
  let fence: CodeFence | null = null;
  const comment = { open: false };

  for (let i = 0; i < rawLines.length; i++) {
    const text = rawLines[i];
    const visible = !inFrontmatter && fence === null && !comment.open;

    if (inFrontmatter) {
      lines.push({ text, visible, live: '', fenced: false, heading: null });
      if (i > 0 && isFence(text)) inFrontmatter = false;
      continue;
    }
    if (fence !== null) {
      lines.push({ text, visible, live: '', fenced: true, heading: null });
      if (closesCodeFence(text, fence)) fence = null;
      continue;
    }
    // A fence opens only on a line that starts outside a comment; a marker a
    // comment hid is never structure.
    if (!comment.open) {
      fence = codeFenceOpener(text);
      if (fence !== null) {
        lines.push({ text, visible, live: text, fenced: true, heading: null });
        continue;
      }
    }
    const { live, hidden } = maskComments(text, comment);
    lines.push({ text, visible, live, fenced: false, heading: headingOf(text, live, hidden) });
  }

  return { lines, commentOpen: comment.open, fenceOpen: fence !== null, frontmatterOpen: inFrontmatter };
}

/**
 * Upstream ledger-model `hasRealContent`: anything left once `{…}` / `<…>`
 * placeholder slots, brackets, dashes and separators are stripped.
 */
const hasRealContent = (s: string): boolean =>
  s
    .replace(/\{[^{}]*\}/g, '')
    .replace(/<[^<>]*>/g, '')
    .replace(/[[\](){}<>—·:,.-]+/g, '')
    .replace(/[ \t]+/g, '') !== '';

/** The empty-ledger idiom the Human queue and questions.md share, alone on its line. */
const isEmptyLedgerIdiom = (content: string): boolean =>
  content.trim() === '(없음)' || content.trim() === '(none)';

/**
 * WeaveDoc methodology status provider (Epic 45, Story 45.1).
 *
 * Third implementation of `MethodologyStatusProvider` (BMad and GroveSpec are
 * the references): reads a WeaveDoc *mine* — stateless truth cards, materials,
 * documents, the machine-owned `.weavedoc-state/`, and the three out-of-card
 * ledgers — and serves the whole overview in one `WeavedocStatus` through the
 * unified methodology-status endpoint.
 *
 * Two rules shape everything here:
 *
 * 1. **The version gate runs first.** This parser is fixed to schema v3. A v1/v2
 *    mine satisfies most v3 required keys while its whole state machinery lives
 *    somewhere else, so judging older bytes with v3 rules is a false green in
 *    miniature. A non-v3 mine gets ONE answer — which migration path — and no
 *    content parsing at all. It is still a 200: the dashboard renders a
 *    "migration required" banner, it does not error.
 * 2. **The provider never throws.** Detection already happened via
 *    `resolveMethodology`, and an observability-only dashboard has no 4xx/5xx
 *    story. Every malformed input degrades into `parseErrors` inside a complete
 *    payload — except `.weavedoc-state`, which fail-closes: "zero open conflicts"
 *    is an active claim a mine may ship on, so an unreadable store reads as
 *    UNKNOWN and never as zero. The ledgers deliberately fold the OTHER way
 *    (unrecorded / undeclared): those values are already the conservative end,
 *    and inventing an "unknown" bucket there would put the counts out of step
 *    with `weavedoc census`.
 *
 * The mine is strictly read-only here, and the mine's own CLI is never executed.
 * Two questions only fragment-cutting can answer (0.11.0 — which rulings still
 * bind their span, whether a propagation run is owed) go to Hammoc's BUNDLED
 * runtime (`weavedocRuntimeReader`), and only when the mine holds something they
 * are about.
 */
class WeavedocStatusService implements MethodologyStatusProvider<WeavedocStatus> {
  /** First-class methodology this provider serves (Epic 43) — its registry key. */
  readonly methodology: Methodology = 'weavedoc';

  async getStatus(projectRoot: string): Promise<WeavedocStatus> {
    const errors: WeavedocParseError[] = [];

    const {
      config,
      version: configVersion,
      absent: configAbsent,
      errors: configErrors,
      escapes: configEscapes,
      raw: configRaw,
    } = await this.loadConfig(projectRoot);
    const project = await this.readProject(projectRoot);

    // Installing the runtime plants `.weavedoc/`, but the mine itself is made by
    // `weavedoc init`. With both records absent there is nothing to gate yet — a
    // fresh project, not a broken mine — so it gets the init offer, not a
    // version error.
    if (configAbsent && project.absent) {
      return this.skeleton({ state: 'uninitialized', projectVersion: null, configVersion: null }, config, []);
    }
    errors.push(...configErrors, ...project.errors);

    const mineVersion = this.gateVersion(project.version, configVersion);
    if (mineVersion.state !== 'supported') {
      errors.push({
        source: 'project',
        file: PROJECT_FILE,
        message: this.versionMessage(mineVersion),
        ...(mineVersion.code !== undefined && { code: mineVersion.code }),
      });
      return this.skeleton(mineVersion, config, errors);
    }

    // A configured (or default) directory whose REAL path leaves the project — a
    // symbolic link or junction under the root pointing elsewhere — is not read
    // at all: its card bodies and file text would otherwise ride the payload.
    // loadConfig's text check cannot see links. Every reader of that directory
    // answers "absent" instead, and the refusal is reported once.
    const escaped = await this.escapedLocations(projectRoot, config);
    for (const key of escaped) {
      errors.push({
        source: 'config',
        file: CONFIG_FILE,
        message: `paths.${key} ('${config.paths[key]}') resolves outside the project (symbolic link) — not read`,
      });
    }
    const unless = async <T>(key: keyof WeavedocConfig['paths'], absent: T, read: () => Promise<T>): Promise<T> =>
      escaped.has(key) ? absent : read();
    const none = { errors: [] as WeavedocParseError[] };

    const truths = await unless('truths', { ...none, cards: [], fileCount: 0, digests: new Map() }, () =>
      this.readTruths(projectRoot, config.paths.truths),
    );
    errors.push(...truths.errors);
    const materials = await unless('materials', { ...none, materials: [], digests: new Map(), linked: [] as string[] }, () =>
      this.readMaterials(projectRoot, config.paths.materials),
    );
    errors.push(...materials.errors);

    errors.push(
      ...(await unless('truths', [], () =>
        this.applyVerification(projectRoot, config, truths.cards, materials.materials, truths.digests, materials.digests),
      )),
    );
    errors.push(...(await unless('materials', [], () => this.applyIntake(projectRoot, config, materials.materials))));

    const catalog = await this.readCatalog(projectRoot);
    errors.push(...catalog.errors);
    const documents = await unless('documents', { ...none, documents: [], linked: [] as string[] }, () =>
      this.readDocuments(projectRoot, config.paths.documents),
    );
    errors.push(...documents.errors);
    const machineState = await this.readMachineState(projectRoot);
    errors.push(...machineState.errors);
    const onePassVerify = await this.runsOnePassVerify(projectRoot);
    const changelog = await unless(
      'truths',
      {
        ...none,
        changelog: {
          exists: false,
          lastConfirmed: null,
          unconfirmedBlocks: [],
          confirmation: onePassVerify ? 'retired' : 'tracked',
        } as WeavedocChangelog,
      },
      () => this.readChangelog(projectRoot, config.paths.truths, onePassVerify),
    );
    errors.push(...changelog.errors);
    const coverage = await unless(
      'truths',
      { ...none, covered: new Set<string>(), records: new Map<string, WeavedocMaterialCoverage>() },
      () => this.readCoverage(projectRoot, config.paths.truths),
    );
    errors.push(...coverage.errors);
    for (const material of materials.materials) {
      const record = coverage.records.get(canonId(material.id) ?? material.id);
      if (record !== undefined) material.coverage = record;
    }
    const inbox = await unless('inbox', { ...none, entries: [] as string[] }, () =>
      this.readInbox(projectRoot, config.paths.inbox),
    );
    errors.push(...inbox.errors);
    // Not read is not empty: whether an unread verify.md holds a ruling's line is
    // exactly what is unknown.
    const verify = await unless(
      'truths',
      { ...none, state: { exists: false, humanQueue: [] } as WeavedocVerifyState, effectLines: 'unknown' as const },
      () => this.readVerify(projectRoot, config.paths.truths, onePassVerify),
    );
    errors.push(...verify.errors);
    // upstream hqFiles: the Human queue ledger spans truths/verify.md AND every
    // documents/<d>/review.md — `weavedoc status` sums all of them, so counting
    // verify.md alone claims "nothing is waiting on you" over parked document
    // escalations. Order mirrors upstream: verify.md first, then the sorted
    // document folders.
    const docQueues = await unless('documents', { ...none, entries: [] as WeavedocHumanQueueEntry[] }, () =>
      this.readDocumentHumanQueues(projectRoot, config.paths.documents),
    );
    errors.push(...docQueues.errors);
    verify.state.humanQueue.push(...docQueues.entries);
    const questions = await this.readQuestions(projectRoot);
    errors.push(...questions.errors);
    const gaps = await this.readGaps(projectRoot);
    errors.push(...gaps.errors);

    // What only the bundled runtime can compute (0.11.0). Asked only when the
    // mine holds something it would answer about, so a card-only mine spawns
    // nothing; never when a location escapes the project (the runtime would read
    // there) or the materials could not be listed. A location holding links this
    // reader did not follow is not fully read: the runtime follows them.
    const unread = new Set(escaped);
    if (materials.linked.length > 0) unread.add('materials');
    if (documents.linked.length > 0) unread.add('documents');
    const runtime = await this.readRuntimeState(projectRoot, {
      refusal: await this.runtimeRefusal(projectRoot, config, configRaw, configEscapes),
      effectLines: verify.effectLines,
      verifyExists: verify.state.exists,
      verifyPath: posixJoin(config.paths.truths, VERIFY_FILE),
      materials: materials.materials,
      documents: documents.documents,
      unread,
    });
    errors.push(...runtime.errors);

    const derived = this.computeDerived({
      truths: truths.cards,
      truthFileCount: truths.fileCount,
      materials: materials.materials,
      documents: documents.documents,
      machineState: machineState.state,
      changelog: changelog.changelog,
      coveredMaterialIds: coverage.covered,
      humanQueue: verify.state.humanQueue,
      questions: questions.questions,
      gaps: gaps.gaps,
      effects: runtime.effects,
      propagation: runtime.propagation,
      materialsUnread: unread.has('materials'),
    });

    return {
      mineVersion,
      config,
      project: project.meta,
      truths: truths.cards,
      materials: materials.materials,
      inbox: inbox.entries,
      effects: runtime.effects,
      propagation: runtime.propagation,
      catalog: catalog.catalog,
      documents: documents.documents,
      machineState: machineState.state,
      changelog: changelog.changelog,
      verify: verify.state,
      questions: questions.questions,
      gaps: gaps.gaps,
      derived,
      ...(errors.length > 0 && { parseErrors: errors }),
    };
  }

  // ---- config + version gate ----------------------------------------------------------------

  /**
   * Read `.weavedoc/config.yaml` → `version` + `language` + resolved `paths`.
   *
   * Absence is NOT an error (contract defaults apply silently — parseErrors are
   * for *broken* files); a present-but-unparseable file, a non-mapping document,
   * or a per-key value escaping the project root each surface a `source:'config'`
   * parseError while the affected keys fall back to defaults. Trailing slashes
   * are stripped so two spellings of one folder are one folder.
   *
   * The `fidelity`/`conflicts`/`verify`/`review`/`gaps` blocks are gate knobs the
   * dashboard has no authority over, and are deliberately not read.
   */
  private async loadConfig(projectRoot: string): Promise<{
    config: WeavedocConfig;
    version: unknown;
    absent: boolean;
    errors: WeavedocParseError[];
    /** Keys whose configured value leaves the project — the default applies here, but the runtime would honour the value. */
    escapes: Array<keyof WeavedocConfig['paths']>;
    /** The file's text as read (undefined when absent or unreadable) — the runtime reads its locations off it line by line. */
    raw: string | undefined;
  }> {
    const errors: WeavedocParseError[] = [];
    const escapes: Array<keyof WeavedocConfig['paths']> = [];
    let raw: string | undefined;
    let absent = false;
    try {
      raw = await this.readInside(projectRoot, path.join(projectRoot, CONFIG_FILE), 'utf-8');
    } catch (e) {
      if (errnoCode(e) === 'ENOENT') {
        absent = true;
      } else {
        errors.push({
          source: 'config',
          file: CONFIG_FILE,
          message: `unreadable config.yaml (${errMessage(e)}) — contract default paths apply`,
        });
      }
    }

    let data: Record<string, unknown> | undefined;
    if (raw !== undefined) {
      try {
        const parsed = yaml.load(raw);
        if (isMapping(parsed)) {
          data = parsed;
        } else {
          errors.push({
            source: 'config',
            file: CONFIG_FILE,
            message: 'config.yaml is not a YAML mapping — contract default paths apply',
          });
        }
      } catch (e) {
        errors.push({
          source: 'config',
          file: CONFIG_FILE,
          message: `config.yaml YAML parse failed (${errMessage(e)}) — contract default paths apply`,
        });
      }
    }

    const rawPaths = isMapping(data?.paths) ? data.paths : {};
    const paths = { ...DEFAULT_PATHS };
    for (const key of Object.keys(DEFAULT_PATHS) as Array<keyof WeavedocConfig['paths']>) {
      const value = rawPaths[key];
      if (typeof value !== 'string' || value.trim() === '') continue;
      const relative = this.relativizeInsideRoot(projectRoot, value);
      if (relative === undefined) {
        escapes.push(key);
        errors.push({
          source: 'config',
          file: CONFIG_FILE,
          message: `paths.${key} ('${value}') escapes the project root — contract default '${DEFAULT_PATHS[key]}' applies`,
        });
      } else {
        paths[key] = relative;
      }
    }

    const language = typeof data?.language === 'string' ? data.language : undefined;
    return {
      config: { ...(language !== undefined && { language }), paths },
      // The version is read the CLI's way — line text, not a YAML value — so
      // the gate sees what versionGate sees: `"3"` and `3.0` are unreadable
      // there and `03` disagrees with project.md's `3`, while YAML would hand
      // all three over as the number 3 and pass a mine the runtime refuses.
      version: raw === undefined ? undefined : cliConfigValue(raw, 'version'),
      absent,
      errors,
      escapes,
      raw,
    };
  }

  /**
   * Configured (or default) directories whose REAL path leaves the project — a
   * symbolic link or junction under the root pointing elsewhere. loadConfig's
   * text check cannot see links. The inbox is checked with the other three: its
   * listing would otherwise name files outside the project.
   */
  private async escapedLocations(
    projectRoot: string,
    config: WeavedocConfig,
  ): Promise<Set<keyof WeavedocConfig['paths']>> {
    const escaped = new Set<keyof WeavedocConfig['paths']>();
    for (const key of ['truths', 'materials', 'documents', 'inbox'] as const) {
      if (await realPathEscapes(path.join(projectRoot, config.paths[key]), projectRoot)) escaped.add(key);
    }
    return escaped;
  }

  /**
   * Whether the bundled runtime may be asked about this mine on demand (search,
   * a material's fragments): the version gate is open and `runtimeRefusal`
   * finds nothing.
   */
  async runtimeAccess(projectRoot: string): Promise<{ ok: true } | { ok: false; reason: WeavedocRuntimeRefusal }> {
    const { config, version, absent, escapes, raw } = await this.loadConfig(projectRoot);
    const project = await this.readProject(projectRoot);
    if (absent && project.absent) return { ok: false, reason: 'not-supported' };
    // A mine record behind a link leaving the project is not read, so the gate
    // below would call the mine unsupported; the link is the reason.
    for (const record of [CONFIG_FILE, PROJECT_FILE]) {
      if (await this.linksOutside(path.join(projectRoot, record), projectRoot)) return { ok: false, reason: 'outside-project' };
    }
    if (this.gateVersion(project.version, version).state !== 'supported') return { ok: false, reason: 'not-supported' };
    const refusal = await this.runtimeRefusal(projectRoot, config, raw, escapes);
    return refusal === null ? { ok: true } : { ok: false, reason: refusal };
  }

  /**
   * Why the bundled runtime must not be asked about this mine — null when it may.
   *
   * The runtime reads the mine its own way, and every difference is a way to
   * read what this reader refuses:
   *  - It resolves each location with its own line rule (read.mjs `cfgPath`:
   *    the first indented `<key>: ` line anywhere in config.yaml, comment
   *    stripped, quotes kept), not as YAML — so a `materials:` under another
   *    section can send it elsewhere while this reader saw `paths.materials`.
   *    Its four locations are computed that way here: one leaving the project
   *    is `outside-project`, one that is merely another folder inside it is
   *    `config-diverges` (its answers would be about files this dashboard does
   *    not show).
   *  - It follows links: a material folder that is a junction is a material to
   *    it, and a `converted.md` or a card that is a symbolic link is read
   *    through. Any link among the files it reads whose target leaves the
   *    project is `outside-project`.
   */
  private async runtimeRefusal(
    projectRoot: string,
    config: WeavedocConfig,
    raw: string | undefined,
    escapes: Array<keyof WeavedocConfig['paths']>,
  ): Promise<WeavedocRuntimeRefusal | null> {
    if (escapes.length > 0 || (await this.escapedLocations(projectRoot, config)).size > 0) return 'outside-project';
    const keys = ['inbox', 'materials', 'truths', 'documents'] as const;
    // The runtime runs in the project root (`weavedocRuntimeReader`), so a
    // location it holds as a relative path is relative to the root here too.
    const same = (a: string, b: string) => {
      const [x, y] = [path.resolve(projectRoot, a), path.resolve(projectRoot, b)];
      return process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y;
    };
    let diverges = false;
    for (const key of keys) {
      const theirs = runtimeLocation(projectRoot, raw, key);
      if (this.relativizeInsideRoot(projectRoot, theirs) === undefined) return 'outside-project';
      if (!same(theirs, path.join(projectRoot, config.paths[key]))) diverges = true;
    }
    if (diverges) return 'config-diverges';
    if (await this.mineLinksOutside(projectRoot, config)) return 'outside-project';
    return null;
  }

  /**
   * A path that reaches outside the project through a link — the file itself
   * or any folder on the way (a `.weavedoc-state` that is a junction reads its
   * `conflicts.json` from wherever the junction points), so the whole path is
   * resolved, not just its last name.
   */
  private async linksOutside(absolute: string, projectRoot: string): Promise<boolean> {
    return realPathEscapes(absolute, projectRoot);
  }

  /**
   * Whether any file the runtime reads leaves the project: the fixed mine
   * files, the two ledgers under the names the mine's schema gives them, every
   * entry of the truths folder, every material folder and its `converted.md`,
   * every document folder and its `plan.md`.
   */
  private async mineLinksOutside(projectRoot: string, config: WeavedocConfig): Promise<boolean> {
    const fixed = [
      PROJECT_FILE,
      CONFIG_FILE,
      SCHEMA_FILE,
      CONFLICTS_FILE,
      ID_SEQUENCES_FILE,
      PROPAGATION_FILE,
      ...['index.md', VERIFY_FILE, COVERAGE_FILE, CHANGELOG_FILE].map((f) => posixJoin(config.paths.truths, f)),
    ];
    for (const rel of fixed) if (await this.linksOutside(path.join(projectRoot, rel), projectRoot)) return true;
    // mine.mjs ledgerFile / intakeFile: the schema names them. A name that is
    // not one file name the runtime refuses before it opens anything (its
    // version gate); the file under a good name is read like any other.
    let schema = '';
    try {
      schema = await this.readInside(projectRoot, path.join(projectRoot, SCHEMA_FILE), 'utf-8');
    } catch {
      // absent or unreadable: the runtime falls back to its own schema's names
    }
    const ledgers: Array<[string, string]> = [
      [config.paths.truths, schemaValue(schema, 'verify.ledger.file') || VERIFY_LEDGER_FILE],
      [config.paths.materials, schemaValue(schema, 'intake.ledger.file') || INTAKE_LEDGER_FILE],
    ];
    for (const [dir, name] of ledgers) {
      if (await this.linksOutside(path.join(projectRoot, dir, name), projectRoot)) return true;
    }
    const collections: Array<[string, string | null]> = [
      [config.paths.truths, null],
      [config.paths.materials, 'converted.md'],
      [config.paths.documents, 'plan.md'],
    ];
    for (const [dir, inner] of collections) {
      let entries: import('fs').Dirent[];
      try {
        entries = await fs.readdir(path.join(projectRoot, dir), { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        // An entry that is not one name the runtime never opens.
        if (!isOneName(entry.name)) continue;
        const absolute = path.join(projectRoot, dir, entry.name);
        if (entry.isSymbolicLink() && (await this.linksOutside(absolute, projectRoot))) return true;
        if (inner !== null && (entry.isDirectory() || entry.isSymbolicLink())) {
          if (await this.linksOutside(path.join(absolute, inner), projectRoot)) return true;
        }
      }
    }
    return false;
  }

  /**
   * Read a mine file unless it is a link leaving the project — then it reads as
   * unreadable (`EOUTSIDE`), the same unknown-not-absent every reader already
   * reports for a file it could not read. Collections skip linked entries and
   * name them (`linkedEntries`); this covers the
   * fixed files and the files inside a material or document folder, whose text
   * would otherwise ride the payload.
   */
  private async readInside(projectRoot: string, absolute: string): Promise<Buffer>;
  private async readInside(projectRoot: string, absolute: string, encoding: 'utf-8'): Promise<string>;
  private async readInside(projectRoot: string, absolute: string, encoding?: 'utf-8'): Promise<string | Buffer> {
    if (await this.linksOutside(absolute, projectRoot)) {
      throw Object.assign(new Error('a link pointing outside the project — not read'), { code: 'EOUTSIDE' });
    }
    return encoding === undefined ? fs.readFile(absolute) : fs.readFile(absolute, encoding);
  }

  /**
   * Resolve a configured path against the project root and return it as a
   * project-relative posix path with no trailing slash, or undefined when it
   * escapes the root (`../` traversal, or an absolute path resolving elsewhere).
   */
  private relativizeInsideRoot(projectRoot: string, value: string): string | undefined {
    const resolved = path.resolve(projectRoot, value);
    const relative = path.relative(projectRoot, resolved);
    if (relative.startsWith('..') || path.isAbsolute(relative)) return undefined;
    return relative.split(path.sep).join('/').replace(/\/+$/, '');
  }

  /**
   * The v3 gate, in the CLI's decision order — two records of one fact, judged
   * before anything else is judged at all.
   *
   * unreadable/non-integer → VER-NOT-INT · disagreement → VER-DISAGREE · newer
   * than this parser → VER-FUTURE · v2 → VER-V2-UPGRADE · anything below 2 →
   * VER-V1-BRIDGE · v3 → supported. The order matters: a mine whose two
   * records disagree gets told THAT, not a migration path derived from one of
   * them. BELOW-FLOOR IS NUMERIC, not an enumeration (upstream versionGate,
   * hardened in 0.6.20): an enumerated `pv === 1` test let a `version: 0` mine
   * fall through both rungs into full v3 judgment — a false green.
   */
  private gateVersion(projectVersion: unknown, configVersion: unknown): WeavedocMineVersion {
    const pv = toSchemaVersion(projectVersion);
    const cv = toSchemaVersion(configVersion);
    const base = { projectVersion: pv, configVersion: cv };

    if (pv === null || cv === null) return { ...base, state: 'unknown', code: 'VER-NOT-INT' };
    // Two spellings compared as text, as upstream does: `03` and `3` disagree.
    if (pv !== cv || String(projectVersion).trim() !== String(configVersion).trim()) {
      return { ...base, state: 'unsupported', code: 'VER-DISAGREE' };
    }
    if (pv > WEAVEDOC_SCHEMA_VERSION) return { ...base, state: 'unsupported', code: 'VER-FUTURE' };
    if (pv === 2) return { ...base, state: 'migration-required', code: 'VER-V2-UPGRADE' };
    if (pv < 2) return { ...base, state: 'migration-required', code: 'VER-V1-BRIDGE' };
    return { ...base, state: 'supported' };
  }

  private versionMessage(v: WeavedocMineVersion): string {
    const pair = `project.md '${v.projectVersion ?? '?'}' · config.yaml '${v.configVersion ?? '?'}'`;
    switch (v.code) {
      case 'VER-NOT-INT':
        return `mine schema version unreadable (${pair}) — the version field is the negotiation handle; contents were not parsed`;
      case 'VER-DISAGREE':
        return `project.md and config.yaml disagree about the mine's schema version (${pair}) — contents were not parsed`;
      case 'VER-FUTURE':
        return `this mine declares schema v${v.projectVersion}, newer than this parser reads (<=${WEAVEDOC_SCHEMA_VERSION}) — contents were not parsed`;
      // The in-place migrator retired in WeaveDoc 0.6.15 — the current runtime's
      // `upgrade` subcommand no longer exists, so the only honest guidance is
      // the pinned bridge runtimes upstream names in its own refusals.
      case 'VER-V1-BRIDGE':
        return `this mine declares schema v${v.projectVersion} — below this parser's floor; migrate with the pinned bridge runtime v0.5.21 to reach v2, then the pinned v0.6.14 bridge (the last bundle carrying the v2->v3 migrator); contents were not parsed`;
      case 'VER-V2-UPGRADE':
        return 'this mine is schema v2 — migrate with the pinned bridge runtime v0.6.14 (the last bundle carrying the v2->v3 migrator) first; contents were not parsed';
      default:
        return 'mine schema version could not be established — contents were not parsed';
    }
  }

  /**
   * The response a non-v3 (or not yet initialized) mine gets: the version
   * verdict, the resolved config, and empty everything else. Deliberately NOT an empty-looking v3 mine — a
   * migration banner is the only honest thing to draw over bytes this parser
   * refused to judge.
   */
  private skeleton(
    mineVersion: WeavedocMineVersion,
    config: WeavedocConfig,
    errors: WeavedocParseError[],
  ): WeavedocStatus {
    return {
      mineVersion,
      config,
      project: { exists: false, roles: [], requiredTags: [] },
      truths: [],
      materials: [],
      inbox: [],
      effects: NO_EFFECTS,
      propagation: NO_PROPAGATION,
      catalog: { exists: false, rows: [] },
      documents: [],
      machineState: { conflictsState: 'unknown', conflicts: [], idSequencesPresent: false },
      changelog: { exists: false, lastConfirmed: null, unconfirmedBlocks: [] },
      verify: { exists: false, humanQueue: [] },
      questions: [],
      gaps: [],
      derived: this.emptyDerived(),
      ...(errors.length > 0 && { parseErrors: errors }),
    };
  }

  private emptyDerived(): WeavedocDerived {
    const zeroed = <K extends string>(keys: readonly K[]): Record<K, number> =>
      Object.fromEntries(keys.map((k) => [k, 0])) as Record<K, number>;
    return {
      counts: { truths: 0, tags: 0, materials: 0, documents: 0, fullText: 0, verifiedBound: 0, fragmentsBasis: 0 },
      coverage: { full: 0, selected: 0 },
      openItems: {
        conflicts: null,
        questions: 0,
        questionsUnrecognized: 0,
        gaps: 0,
        gapsLowConf: 0,
        gapsMalformed: 0,
        humanQueueOpen: { userOnly: 0, recommended: 0, machine: 0, untagged: 0 },
        unconfirmedDeltaBlocks: 0,
        staleDocuments: 0,
        pendingDisplacements: 0,
        correctionsToCheck: 0,
        propagationOwed: false,
      },
      verification: {
        truths: zeroed(VERIFICATION_KEYS),
        materials: zeroed(VERIFICATION_KEYS),
      },
      provenance: zeroed(WEAVEDOC_PROVENANCES),
      intake: zeroed([...INTAKE_DECLARATIONS, 'undeclared'] as readonly WeavedocIntake[]),
      tagFrequency: [],
      truthsBySource: [],
      unminedMaterialIds: [],
      answerableMaterialIds: [],
      conflictInvolvedTruthIds: [],
    };
  }

  // ---- project.md ----------------------------------------------------------------------------

  /**
   * `project.md` frontmatter → the schema version (the gate's half) plus `roles`
   * and `required_tags`. `language` is deliberately NOT read here: config.yaml
   * already carries it, and one fact in two response fields makes "which is
   * canonical" the client's problem.
   */
  private async readProject(
    projectRoot: string,
  ): Promise<{ meta: WeavedocProjectMeta; version: unknown; absent: boolean; errors: WeavedocParseError[] }> {
    const errors: WeavedocParseError[] = [];
    const empty: WeavedocProjectMeta = { exists: false, roles: [], requiredTags: [] };

    let content: string;
    try {
      content = await this.readInside(projectRoot, path.join(projectRoot, PROJECT_FILE), 'utf-8');
    } catch (e) {
      errors.push({
        source: 'project',
        file: PROJECT_FILE,
        message:
          errnoCode(e) === 'ENOENT'
            ? 'project.md is absent — a v3 mine always has one'
            : `project.md is unreadable (${errMessage(e)})`,
        code: 'PROJ-MISSING',
      });
      return { meta: empty, version: undefined, absent: errnoCode(e) === 'ENOENT', errors };
    }

    const fm = this.loadFrontmatter(content);
    if (fm.error !== undefined) {
      errors.push({ source: 'project', file: PROJECT_FILE, message: fm.error });
      return { meta: { exists: true, roles: [], requiredTags: [] }, version: undefined, absent: false, errors };
    }

    return {
      meta: {
        exists: true,
        roles: listField(fm.fields, 'roles') ?? [],
        requiredTags: listField(fm.fields, 'required_tags') ?? [],
      },
      version: fm.fields.get('version'),
      absent: false,
      errors,
    };
  }

  /**
   * A document's frontmatter fields and its verbatim body. `error` is set only
   * when the block is absent or never closed — inside a well-formed block every
   * `key: value` line is readable by construction, because the contract's rule
   * has no shape a line can fail.
   */
  private loadFrontmatter(content: string): {
    fields: Map<string, string>;
    body: string;
    error?: string;
  } {
    const split = splitDocument(content);
    if (split.unterminated) {
      return {
        fields: new Map(),
        body: '',
        error: 'frontmatter block is never closed — the file has no readable metadata',
      };
    }
    if (split.frontmatter === undefined) {
      return { fields: new Map(), body: split.body, error: 'missing frontmatter block' };
    }
    return { fields: readFrontmatterFields(split.frontmatter), body: split.body };
  }

  // ---- truth cards ---------------------------------------------------------------------------

  /**
   * Enumerate `t<digits>.md` under paths.truths and read each card.
   *
   * `fileCount` is the CENSUS population and counts every matching file, parsed
   * or not — a card the reader cannot parse still exists on disk, and reporting
   * a smaller number than census would break the one property that lets a reader
   * trust either. The returned cards are only the parsable ones.
   *
   * The body is taken verbatim from the closing fence onward: newlines
   * preserved, never trimmed, never rewritten. That text IS the quoted source.
   *
   * A card's id is its FILENAME, deliberately — that is the key the ledgers,
   * the conflict store and `derived_from` all match against. The frontmatter
   * `id` is not read here and a disagreement between the two is `weavedoc
   * validate`'s to report, not the dashboard's.
   */
  private async readTruths(
    projectRoot: string,
    truthsDir: string,
  ): Promise<{
    cards: WeavedocTruth[];
    fileCount: number;
    /** filePath → digest of the exact bytes parsed (applyVerification reads these). */
    digests: Map<string, string>;
    errors: WeavedocParseError[];
  }> {
    const errors: WeavedocParseError[] = [];
    const cards: WeavedocTruth[] = [];
    const digests = new Map<string, string>();

    let names: string[];
    try {
      const entries = await fs.readdir(path.join(projectRoot, truthsDir), { withFileTypes: true });
      names = entries
        .filter((e) => e.isFile() && TRUTH_FILE_RE.test(e.name))
        .map((e) => e.name)
        .sort();
      const linked = await linkedEntries(path.join(projectRoot, truthsDir), entries, 'truth', truthsDir, (name, target) =>
        target.isFile() && TRUTH_FILE_RE.test(name),
      );
      errors.push(...linked.errors);
    } catch (e) {
      errors.push(...unlistedDir('truth', truthsDir, e, 'its truth cards'));
      return { cards, fileCount: 0, digests, errors };
    }

    for (const name of names) {
      const filePath = posixJoin(truthsDir, name);
      const fail = (message: string, code?: string) =>
        errors.push({ source: 'truth', file: filePath, message, ...(code !== undefined && { code }) });

      let content: string;
      try {
        const bytes = await fs.readFile(path.join(projectRoot, truthsDir, name));
        digests.set(filePath, truthDigest(bytes));
        content = bytes.toString('utf-8');
      } catch (e) {
        fail(`unreadable truth card (${errMessage(e)}) — counted, not parsed`);
        continue;
      }

      const fm = this.loadFrontmatter(content);
      if (fm.error !== undefined) {
        fail(`${fm.error} — counted, not parsed`);
        continue;
      }
      const fields = fm.fields;

      for (const stateField of V2_TRUTH_FIELDS) {
        if (fields.has(stateField)) {
          fail(
            `card carries the schema-2 state field '${stateField}' — v3 cards are stateless (a card that exists IS canonical); the value is not carried`,
            'TRUTH-V2-FIELD',
          );
        }
      }

      const provenance = field(fields, 'provenance') ?? 'stated';
      if (!(WEAVEDOC_PROVENANCES as readonly string[]).includes(provenance)) {
        fail(
          `provenance '${provenance}' is outside stated|adopted|derived — kept verbatim, excluded from the provenance rollup`,
          'PROV-ENUM',
        );
      }

      const source = field(fields, 'source');
      if (source === undefined) {
        fail('no usable `source` — the card names no material it was extracted from');
      }

      const derivedFrom = listField(fields, 'derived_from');
      const assumptions = listField(fields, 'assumptions');
      const corroboratedBy = listField(fields, 'corroborated_by');
      const claim = fields.get('claim') ?? '';
      const body = fm.body;
      cards.push({
        id: name.slice(0, -'.md'.length),
        claim,
        ...(source !== undefined && { source }),
        ...(field(fields, 'location') !== undefined && { location: field(fields, 'location')! }),
        tags: listField(fields, 'tags') ?? [],
        provenance,
        ...(derivedFrom !== undefined && { derivedFrom }),
        ...(assumptions !== undefined && { assumptions }),
        ...(field(fields, 'as_of') !== undefined && { asOf: field(fields, 'as_of')! }),
        ...(corroboratedBy !== undefined && { corroboratedBy }),
        body,
        filePath,
        fullText: this.isFullText(claim, body),
        verification: 'unrecorded',
      });
    }

    return { cards, fileCount: names.length, digests, errors };
  }

  private isFullText(claim: string, body: string): boolean {
    if (body.length > FULL_TEXT_BODY_LENGTH) return true;
    const lowered = claim.toLowerCase();
    return FULL_TEXT_LABELS.some((label) => lowered.includes(label.toLowerCase()));
  }

  // ---- materials -----------------------------------------------------------------------------

  /**
   * Enumerate material folders under paths.materials and read each
   * `converted.md` frontmatter. The intake ledger is a machine-owned FILE living
   * in the same directory; a DIRECTORY wearing its name is a broken ledger, not
   * a material, and is excluded by name so the mine gets one true sentence
   * instead of that sentence plus a material nobody created.
   *
   * A folder with no `converted.md` is not a material at all (`MAT-NO-CONVERTED`)
   * — it enters no list and no rollup. A material whose frontmatter cannot be
   * parsed STAYS a material: census counts folders, and dropping it here would
   * put the two out of step. The body is never carried (no display plan, and a
   * single material runs to tens of KB) — it is read once for the digest and
   * discarded.
   */
  private async readMaterials(
    projectRoot: string,
    materialsDir: string,
  ): Promise<{
    materials: WeavedocMaterial[];
    digests: Map<string, string>;
    /** Material folders that are links — not read here (`linkedEntries`). */
    linked: string[];
    errors: WeavedocParseError[];
  }> {
    const errors: WeavedocParseError[] = [];
    const materials: WeavedocMaterial[] = [];
    const digests = new Map<string, string>();

    let names: string[];
    let linked: string[];
    try {
      const entries = await fs.readdir(path.join(projectRoot, materialsDir), { withFileTypes: true });
      names = entries
        .filter((e) => e.isDirectory() && e.name !== INTAKE_LEDGER_FILE && isOneName(e.name))
        .map((e) => e.name)
        .sort();
      const links = await linkedEntries(path.join(projectRoot, materialsDir), entries, 'material', materialsDir, (name, target) =>
        target.isDirectory() && name !== INTAKE_LEDGER_FILE,
      );
      linked = links.names;
      errors.push(...links.errors, ...oddEntries(entries, 'material', materialsDir));
    } catch (e) {
      errors.push(...unlistedDir('material', materialsDir, e, 'its materials'));
      return { materials, digests, linked: [], errors };
    }

    for (const name of names) {
      const filePath = posixJoin(posixJoin(materialsDir, name), 'converted.md');
      const fail = (message: string, code?: string) =>
        errors.push({
          source: 'material',
          file: filePath,
          message,
          ...(code !== undefined && { code }),
        });

      let content: string;
      try {
        const bytes = await this.readInside(projectRoot, path.join(projectRoot, materialsDir, name, 'converted.md'));
        digests.set(filePath, materialDigest(bytes));
        content = bytes.toString('utf-8');
      } catch (e) {
        fail(
          errnoCode(e) === 'ENOENT'
            ? 'material folder without converted.md — not counted as a material'
            : `unreadable converted.md (${errMessage(e)}) — not counted as a material`,
          'MAT-NO-CONVERTED',
        );
        continue;
      }

      const fm = this.loadFrontmatter(content);
      const fields = fm.fields;
      if (fm.error !== undefined) fail(`${fm.error} — kept as a material with no metadata`);

      const enumCheck = (key: string, allowed: readonly string[]) => {
        const value = field(fields, key);
        if (value !== undefined && !allowed.includes(value)) {
          fail(`${key} '${value}' is outside ${allowed.join('|')} — kept verbatim`, 'MAT-ENUM');
        }
      };
      enumCheck('origin', WEAVEDOC_MATERIAL_ORIGINS);
      enumCheck('status', WEAVEDOC_MATERIAL_STATUSES);
      enumCheck('stage', ['plan', 'applied']);
      enumCheck('answer_basis', WEAVEDOC_ANSWER_BASES);

      const optional = (key: string, target: string) => {
        const value = field(fields, key);
        return value === undefined ? {} : { [target]: value };
      };
      const corrects = listField(fields, 'corrects');
      materials.push({
        id: name,
        ...optional('title', 'title'),
        ...optional('origin', 'origin'),
        ...optional('role', 'role'),
        topics: listField(fields, 'topics') ?? [],
        ...optional('format', 'format'),
        ...optional('source_path', 'sourcePath'),
        ...optional('added', 'added'),
        ...optional('dated', 'dated'),
        ...optional('status', 'status'),
        ...optional('stage', 'stage'),
        ...(corrects !== undefined && { corrects }),
        ...optional('summary', 'summary'),
        filePath,
        intake: 'undeclared',
        verification: 'unrecorded',
        // Absent and unknown both read `truths` — the runtime's closed direction
        // (fragments.mjs answerBasis): a material nobody declared answerable from
        // its own lines answers through its cards.
        answerBasis: field(fields, 'answer_basis') === 'fragments' ? 'fragments' : 'truths',
        originals: await this.listOriginals(path.join(projectRoot, materialsDir, name)),
      });
    }

    return { materials, digests, linked, errors };
  }

  /**
   * The originals intake moved into a material folder — `source.<ext>`, the one
   * post-move name FORMATS fixes. Names only: an original is opened by path,
   * never carried. A folder that cannot be listed has no names to show; the
   * material itself was already read.
   */
  private async listOriginals(folder: string): Promise<string[]> {
    try {
      const entries = await fs.readdir(folder, { withFileTypes: true });
      return entries
        .filter((e) => e.isFile() && /^source\.[^/\\]+$/.test(e.name))
        .map((e) => e.name)
        .sort();
    } catch {
      return [];
    }
  }

  /**
   * Originals waiting in `paths.inbox` — gather has not converted them, so they
   * are no material yet. Top-level names with dot-names skipped, exactly the
   * queue `weavedoc status` counts for its gather row. An absent inbox is an
   * empty queue; one that cannot be listed is unknown and says so.
   */
  private async readInbox(
    projectRoot: string,
    inboxDir: string,
  ): Promise<{ entries: string[]; errors: WeavedocParseError[] }> {
    try {
      const names = await fs.readdir(path.join(projectRoot, inboxDir));
      return { entries: names.filter((n) => !n.startsWith('.')).sort(), errors: [] };
    } catch (e) {
      return { entries: [], errors: unlistedDir('inbox', inboxDir, e, 'the originals waiting in it') };
    }
  }

  /**
   * THE live-material population, spelled once: a folder holding a `converted.md`
   * (already the only thing in `materials`) minus the retracted — a withdrawn
   * material grounds nothing, so nothing is owed for it. Verification rollups,
   * the intake buckets and `counts.materials` all read THIS, or two surfaces of
   * one mine would report different denominators.
   */
  private livePopulation(materials: WeavedocMaterial[]): WeavedocMaterial[] {
    return materials.filter((m) => m.status !== 'retracted');
  }

  // ---- verification (verify-ledger + digest comparison) ---------------------------------------

  /**
   * Classify every truth card and live material against the verify sidecar.
   *
   * Ledger row first, digest second: `failed` and `legacy-unbound` are verdicts
   * in their own right, and only a `verified` row is compared — match =
   * verified (digest-bound), mismatch = stale. No row = unrecorded.
   *
   * Two states void the WHOLE sidecar (unreadable file, or a row whose id column
   * is empty): unknown evidence is not absence, and an unattributable row could
   * have been any unit's latest verdict — so no row and no fallback counts. An
   * id whose LAST row is malformed, or whose winning row carries a verdict word
   * outside the vocabulary, is quarantined: no evidence at all, not even an
   * earlier valid row, and the v1 fallback stays shut for it too.
   */
  private async applyVerification(
    projectRoot: string,
    config: WeavedocConfig,
    truths: WeavedocTruth[],
    materials: WeavedocMaterial[],
    truthDigests: ReadonlyMap<string, string>,
    materialDigests: ReadonlyMap<string, string>,
  ): Promise<WeavedocParseError[]> {
    const errors: WeavedocParseError[] = [];
    const ledgerPath = posixJoin(config.paths.truths, VERIFY_LEDGER_FILE);
    const idx = await indexLedger(
      path.join(projectRoot, ledgerPath),
      verifyRowOk,
      LEDGER_VERDICTS,
    );
    const fail = (message: string, code?: string) =>
      errors.push({ source: 'ledger', file: ledgerPath, message, ...(code !== undefined && { code }) });

    if (idx.state === 'unreadable') {
      fail(
        `verify-ledger exists but its bytes cannot be read (${idx.code}) — unknown evidence is not absence, so no unit counts as verified`,
        'LEDGER-UNREADABLE',
      );
    }
    if (idx.headless > 0) {
      fail(
        `verify-ledger holds ${idx.headless} row(s) with no id — an unattributable row could be any unit's latest verdict, so none counts`,
        'LEDGER-MALFORMED',
      );
    }
    if (idx.malformed.size > 0) {
      fail(
        `verify-ledger holds row(s) the reader cannot parse (${[...idx.malformed].sort().join(' ')})`,
        'LEDGER-MALFORMED',
      );
    }

    const dead = ledgerIsDead(idx);
    // Unknown verdict words are quarantined BEFORE classification: they cover
    // nothing AND do not open a weaker fallback. Letting one fall through to the
    // digest compare is how a typo once counted as verified.
    const bad = new Set(idx.quarantined);
    for (const [id, row] of idx.win) {
      if (!(LEDGER_VERDICTS as readonly string[]).includes(row[2])) {
        bad.add(id);
        fail(`verify-ledger row for ${id} carries the unknown verdict '${row[2]}' — it covers nothing`);
      }
    }

    for (const truth of truths) {
      if (dead) continue;
      const id = canonId(truth.id) ?? truth.id;
      if (bad.has(id)) continue;
      const row = idx.win.get(id);
      if (row === undefined) continue;
      if (row[2] === 'failed' || row[2] === 'legacy-unbound') {
        truth.verification = row[2];
        continue;
      }
      // Digests were taken from the same bytes readTruths parsed — no second read.
      const digest = truthDigests.get(truth.filePath);
      truth.verification = digest !== undefined && digest === row[1] ? 'verified' : 'stale';
    }

    const originless: string[] = [];
    for (const material of this.livePopulation(materials)) {
      const id = canonId(material.id) ?? material.id;
      let row = dead ? undefined : idx.win.get(id);
      if (row !== undefined && row[2] === 'legacy-unbound' && row[4] !== MATERIAL_ORIGIN_TOKEN) {
        // A pre-0.3.2 migration minted material rows off the TRUTHS-lane markdown:
        // an m-id mentioned there is extraction scope, not a conversion verdict.
        // Such a row is not material evidence — shown, ignored, never absorbed.
        originless.push(id);
        row = undefined;
      }
      if (row !== undefined && !bad.has(id)) {
        if (row[2] === 'failed' || row[2] === 'legacy-unbound') {
          material.verification = row[2];
          continue;
        }
        const digest = materialDigests.get(material.filePath);
        material.verification = digest !== undefined && digest === row[1] ? 'verified' : 'stale';
        continue;
      }
      // The v1 fallback — a material's own `status: verified` — is real history
      // that binds no bytes. It opens ONLY over a live, unquarantined ledger:
      // over a ledger nobody could read, a verdict recorded as `failed` would be
      // quietly promoted to legacy evidence.
      if (!dead && !bad.has(id) && material.status === 'verified') {
        material.verification = 'legacy-unbound';
      }
    }
    if (originless.length > 0) {
      // One sentence for the whole class: a migrated mine carries a run of these
      // and naming each on its own line buries every other diagnostic beside it.
      //
      // A NOTICE, not a failure. Every row here parsed cleanly and the ledger was
      // read end to end; the rule that rejects them as material evidence is the
      // contract working as designed. Filed at error weight it told the owner of
      // a perfectly sound migrated mine that an artifact had failed to parse.
      errors.push({
        source: 'ledger',
        file: ledgerPath,
        severity: 'notice',
        message: `verify-ledger legacy row(s) for ${compressIds(originless)} carry no material origin token ('${MATERIAL_ORIGIN_TOKEN}') — truths-lane history, not material evidence; ignored, and each material falls back to its own frontmatter. Nothing is damaged, but these materials stay unverified until re-attested: a mine migrated by WeaveDoc 0.3.1 or earlier needs a re-verify pass to bind them to their bytes.`,
      });
    }

    return errors;
  }

  // ---- intake (intake-ledger) ------------------------------------------------------------------

  /**
   * Classify every live material against the intake ledger.
   *
   * The judgment folds conservatively rather than fail-closed: a missing ledger
   * (the normal state of every mine that predates it), a ledger nobody can read,
   * a void ledger, a malformed row and an unknown declaration word ALL read as
   * `undeclared`. There is no "unknown" bucket — the five words partition the
   * live materials, and a sixth value would put the totals out of step with
   * census. The reason is surfaced through `MAT-INTAKE-LEDGER` instead.
   *
   * Row presence only: the ledger's digests are not compared here (re-reading
   * every original is `weavedoc scope`'s job, and census does not claim it either).
   */
  private async applyIntake(
    projectRoot: string,
    config: WeavedocConfig,
    materials: WeavedocMaterial[],
  ): Promise<WeavedocParseError[]> {
    const errors: WeavedocParseError[] = [];
    const ledgerPath = posixJoin(config.paths.materials, INTAKE_LEDGER_FILE);
    const idx = await indexLedger(
      path.join(projectRoot, ledgerPath),
      intakeRowOk,
      INTAKE_DECLARATIONS,
    );
    const warn = (message: string) =>
      errors.push({ source: 'ledger', file: ledgerPath, message, code: 'MAT-INTAKE-LEDGER' });

    // Absence is not damage: a pre-ledger mine legitimately has no rows at all,
    // and `weavedoc intake --anchor-existing` is what backfills them (the old
    // `upgrade --apply` path retired with the migrator in 0.6.15).
    if (idx.state === 'unreadable') {
      warn(
        `intake ledger exists but cannot be read (${idx.code}) — declarations are unknown, not absent; every material reads as undeclared`,
      );
    }
    if (idx.headless > 0) {
      warn(
        `intake ledger holds ${idx.headless} row(s) with no id — an unattributable row could be any material's declaration, so none counts`,
      );
    }

    const dead = ledgerIsDead(idx);
    const bad = new Set(idx.quarantined);
    for (const [id, row] of idx.win) {
      if (!(INTAKE_DECLARATIONS as readonly string[]).includes(row[2])) bad.add(id);
    }
    if (!dead && (idx.malformed.size > 0 || bad.size > 0)) {
      warn(
        `intake ledger holds row(s) the reader cannot use (${[...new Set([...idx.malformed, ...bad])].sort().join(' ')}) — those materials read as undeclared`,
      );
    }

    const live = this.livePopulation(materials);
    const inPopulation = new Set(live.map((m) => canonId(m.id) ?? m.id));
    for (const material of live) {
      const id = canonId(material.id) ?? material.id;
      const row = dead || bad.has(id) ? undefined : idx.win.get(id);
      material.intake = row === undefined ? 'undeclared' : (row[2] as WeavedocIntake);
    }

    // Rows naming ids the mine does not hold cover nothing — reported, never
    // absorbed into a bucket, or the buckets would stop summing to the population.
    //
    // Reported only when the user could DO something about it. A retracted
    // material's row is silent: the ledger is append-only so the declaration is
    // supposed to outlive the withdrawal, and `attest` refuses retracted ids
    // outright ("outside the verification population") — there is no action
    // available and none owed, and a diagnostic nobody can act on is noise that
    // teaches people to skim the ones that matter. A row for an id with NO
    // material at all is different: that is a deleted or renamed folder, real
    // drift, and it keeps full error weight.
    if (!dead) {
      const retracted = new Set(
        materials.filter((m) => m.status === 'retracted').map((m) => canonId(m.id) ?? m.id),
      );
      const missing = [...idx.win.keys()]
        .filter((id) => !inPopulation.has(id) && !retracted.has(id))
        .sort();
      if (missing.length > 0) {
        warn(
          `intake ledger names id(s) with no material at all (${missing.join(' ')}) — a deleted or renamed material's declaration covers nothing`,
        );
      }
    }

    return errors;
  }

  // ---- catalog.md ------------------------------------------------------------------------------

  /**
   * The generated material index at the mine root. It is a REGENERATED view, not
   * a source of truth (material frontmatter is), so it rides along for
   * cross-checking only and its absence is a normal state.
   */
  private async readCatalog(
    projectRoot: string,
  ): Promise<{ catalog: WeavedocStatus['catalog']; errors: WeavedocParseError[] }> {
    const errors: WeavedocParseError[] = [];
    let content: string;
    try {
      content = await this.readInside(projectRoot, path.join(projectRoot, CATALOG_FILE), 'utf-8');
    } catch (e) {
      if (errnoCode(e) !== 'ENOENT') {
        errors.push({
          source: 'catalog',
          file: CATALOG_FILE,
          message: `catalog.md is unreadable (${errMessage(e)})`,
        });
      }
      return { catalog: { exists: false, rows: [] }, errors };
    }

    const rows: WeavedocCatalogRow[] = [];
    for (const { text, visible } of scanMarkdown(content).lines) {
      if (!visible) continue;
      const trimmed = text.trim();
      if (!trimmed.startsWith('|')) continue;
      const cells = trimmed
        .replace(/^\|/, '')
        .replace(/\|$/, '')
        .split('|')
        .map((c) => c.trim());
      if (cells.length === 0 || cells[0] === '') continue;
      if (cells.every((c) => c === '' || /^:?-+:?$/.test(c))) continue;
      if (cells[0].toLowerCase() === 'id') continue;
      rows.push({
        id: cells[0],
        ...(cells[1] && { title: cells[1] }),
        ...(cells[2] && { role: cells[2] }),
        ...(cells[3] && { origin: cells[3] }),
        ...(cells[4] && { status: cells[4] }),
      });
    }
    return { catalog: { exists: true, rows }, errors };
  }

  // ---- documents -------------------------------------------------------------------------------

  /**
   * One `plan.md` per document folder, plus the output mode read off DISK rather
   * than off the plan: `final.md` = single, `final/` = multi, neither = none. A
   * folder holding both is `multi` with `GATE-DUAL-FINAL` — only one of the two
   * was ever digest-checked.
   *
   * `review.md` is read ONLY for its `## Human queue` section (see
   * readDocumentHumanQueues — upstream's hqFiles spans it): the fidelity-gate
   * detail stays out of scope for the dashboard, which has no authority to
   * block anything.
   */
  private async readDocuments(
    projectRoot: string,
    documentsDir: string,
  ): Promise<{
    documents: WeavedocDocument[];
    /** Document folders that are links — not read here (`linkedEntries`). */
    linked: string[];
    errors: WeavedocParseError[];
  }> {
    const errors: WeavedocParseError[] = [];
    const documents: WeavedocDocument[] = [];

    let names: string[];
    let linked: string[];
    try {
      const entries = await fs.readdir(path.join(projectRoot, documentsDir), { withFileTypes: true });
      names = entries
        .filter((e) => e.isDirectory() && isOneName(e.name))
        .map((e) => e.name)
        .sort();
      const links = await linkedEntries(path.join(projectRoot, documentsDir), entries, 'document', documentsDir, (_name, target) =>
        target.isDirectory(),
      );
      linked = links.names;
      errors.push(...links.errors, ...oddEntries(entries, 'document', documentsDir));
    } catch (e) {
      errors.push(...unlistedDir('document', documentsDir, e, 'its documents'));
      return { documents, linked: [], errors };
    }

    for (const name of names) {
      const docDir = posixJoin(documentsDir, name);
      const planPath = posixJoin(docDir, 'plan.md');
      const fail = (message: string, code?: string) =>
        errors.push({
          source: 'document',
          file: planPath,
          message,
          ...(code !== undefined && { code }),
        });

      let content: string;
      try {
        content = await this.readInside(projectRoot, path.join(projectRoot, docDir, 'plan.md'), 'utf-8');
      } catch (e) {
        fail(
          errnoCode(e) === 'ENOENT'
            ? 'document folder without plan.md — skipped'
            : `unreadable plan.md (${errMessage(e)}) — skipped`,
          'PLAN-MISSING',
        );
        continue;
      }

      const fm = this.loadFrontmatter(content);
      const fields = fm.fields;
      if (fm.error !== undefined) fail(`${fm.error} — kept with no plan metadata`);

      const status = field(fields, 'status');
      if (status !== undefined && !(WEAVEDOC_DOC_STATUSES as readonly string[]).includes(status)) {
        fail(
          `plan status '${status}' is outside ${WEAVEDOC_DOC_STATUSES.join('|')} — kept verbatim`,
          'PLAN-ENUM',
        );
      }

      const hasFinalFile = await this.isFile(path.join(projectRoot, docDir, 'final.md'));
      const hasFinalDir = await this.isDirectory(path.join(projectRoot, docDir, 'final'));
      if (hasFinalFile && hasFinalDir) {
        fail('both final.md and final/ exist — only one of them was ever digest-checked', 'GATE-DUAL-FINAL');
      }

      documents.push({
        docId: name,
        ...(field(fields, 'doc_type') !== undefined && { docType: field(fields, 'doc_type')! }),
        ...(status !== undefined && { status }),
        citedTruths: listField(fields, 'cited_truths') ?? [],
        scopeTags: listField(fields, 'scope_tags') ?? [],
        outputMode: hasFinalDir ? 'multi' : hasFinalFile ? 'single' : 'none',
        planPath,
        // 0.11.0 propagation's mark: why the document is up for re-review.
        ...(field(fields, 'stale_reason') !== undefined && { staleReason: field(fields, 'stale_reason')! }),
      });
    }

    return { documents, linked, errors };
  }

  private async isFile(absolute: string): Promise<boolean> {
    try {
      return (await fs.stat(absolute)).isFile();
    } catch {
      return false;
    }
  }

  private async isDirectory(absolute: string): Promise<boolean> {
    try {
      return (await fs.stat(absolute)).isDirectory();
    } catch {
      return false;
    }
  }

  // ---- .weavedoc-state -------------------------------------------------------------------------

  /**
   * The machine-owned mine state — the ONE artifact family that fail-closes.
   *
   * "Zero open conflicts" is an active claim ("this mine may ship"), so a store
   * that is missing, unreadable, non-JSON or off-contract reads as UNKNOWN and
   * never as an empty list. The key vocabulary is closed at every level for the
   * same reason the store itself is: an unrecognised key is a claim the user can
   * no longer act on, not an ignored extra.
   *
   * `id-sequences.json` is checked for existence and parseability only — its
   * allocated numbers have no display plan, but a v3 mine missing it is still a
   * mine missing machine state.
   */
  private async readMachineState(
    projectRoot: string,
  ): Promise<{ state: WeavedocMachineState; errors: WeavedocParseError[] }> {
    const errors: WeavedocParseError[] = [];
    const state: WeavedocMachineState = {
      conflictsState: 'unknown',
      conflicts: [],
      idSequencesPresent: false,
    };

    let raw: string | undefined;
    try {
      raw = await this.readInside(projectRoot, path.join(projectRoot, CONFLICTS_FILE), 'utf-8');
    } catch (e) {
      errors.push({
        source: 'state',
        file: CONFLICTS_FILE,
        message:
          errnoCode(e) === 'ENOENT'
            ? 'conflicts.json is absent — open conflicts are UNKNOWN, not zero'
            : `conflicts.json is unreadable (${errMessage(e)}) — open conflicts are UNKNOWN, not zero`,
        code: 'STATE-MISSING',
      });
    }

    if (raw !== undefined) {
      const parsed = this.parseConflicts(raw);
      if (parsed.diagnostics.length > 0) {
        errors.push({
          source: 'state',
          file: CONFLICTS_FILE,
          message: `conflicts.json is malformed (${parsed.diagnostics.join('; ')}) — open conflicts are UNKNOWN, not zero`,
          code: 'STATE-MALFORMED',
        });
      } else {
        state.conflictsState = 'ok';
        state.conflicts = parsed.open;
      }
    }

    try {
      JSON.parse(await this.readInside(projectRoot, path.join(projectRoot, ID_SEQUENCES_FILE), 'utf-8'));
      state.idSequencesPresent = true;
    } catch (e) {
      errors.push({
        source: 'state',
        file: ID_SEQUENCES_FILE,
        message:
          errnoCode(e) === 'ENOENT'
            ? 'id-sequences.json is absent — a v3 mine carries the typed id allocator'
            : `id-sequences.json could not be read as JSON (${errMessage(e)})`,
        code: 'STATE-MISSING',
      });
    }

    return { state, errors };
  }

  /**
   * `{ version: 1, open: [...] }` with a CLOSED key vocabulary at every level.
   * Any diagnostic refuses the whole store — a partially-read conflict list is
   * the "unreadable state reads as empty state" failure in slow motion.
   */
  private parseConflicts(text: string): { open: WeavedocConflict[]; diagnostics: string[] } {
    const diagnostics: string[] = [];
    const refuse = (message: string) => ({ open: [], diagnostics: [message] });

    let root: unknown;
    try {
      root = JSON.parse(text);
    } catch (e) {
      return refuse(`CONF-JSON: not JSON (${errMessage(e)})`);
    }
    if (!isMapping(root)) return refuse('CONF-SHAPE: the root must be an object');
    if (root.version !== 1) return refuse(`CONF-SHAPE: version must be 1 (got ${JSON.stringify(root.version)})`);
    if (!Array.isArray(root.open)) {
      return refuse('CONF-SHAPE: open must be an array — a store that cannot list its entries must not read as "no conflicts"');
    }
    for (const key of Object.keys(root)) {
      if (key !== 'version' && key !== 'open') {
        diagnostics.push(`CONF-KEY-UNKNOWN: unknown root key '${key}'`);
      }
    }

    const entryKeys = new Set(['id', 'targets', 'candidates', 'created', 'note']);
    const candidateKeys = new Set(['claim', 'source', 'location', 'quote', 'tags', 'note']);
    const open: WeavedocConflict[] = [];
    const seen = new Set<string>();

    root.open.forEach((entry: unknown, index: number) => {
      const where = `open[${index}]`;
      if (!isMapping(entry)) {
        diagnostics.push(`CONF-SHAPE: ${where} must be an object`);
        return;
      }
      const label = typeof entry.id === 'string' ? entry.id : where;
      if (typeof entry.id !== 'string' || !/^c[0-9]{3,}$/.test(entry.id)) {
        diagnostics.push(`CONF-ID: ${where} id must be cNNN (got ${JSON.stringify(entry.id)})`);
      } else if (seen.has(entry.id)) {
        diagnostics.push(`CONF-DUP: duplicate conflict id ${entry.id}`);
      } else {
        seen.add(entry.id);
      }
      for (const key of Object.keys(entry)) {
        if (!entryKeys.has(key)) diagnostics.push(`CONF-KEY-UNKNOWN: ${label} unknown entry key '${key}'`);
      }

      const targets: string[] = [];
      if (!Array.isArray(entry.targets)) {
        diagnostics.push(`CONF-TARGET: ${label} targets must be an array of truth ids (empty = undecided, which is legal)`);
      } else {
        for (const target of entry.targets) {
          if (typeof target !== 'string' || !/^t[0-9]{3,}$/.test(target)) {
            diagnostics.push(`CONF-TARGET: ${label} a target must be a truth id tNNN (got ${JSON.stringify(target)})`);
          } else if (targets.includes(target)) {
            diagnostics.push(`CONF-TARGET: ${label} duplicate target ${target}`);
          } else {
            targets.push(target);
          }
        }
      }

      const candidates: WeavedocConflictCandidate[] = [];
      if (!Array.isArray(entry.candidates) || entry.candidates.length === 0) {
        diagnostics.push(`CONF-CANDIDATE: ${label} candidates must be a nonempty array — zero candidates is not a conflict`);
      } else {
        entry.candidates.forEach((candidate: unknown, i: number) => {
          const at = `${label}.candidates[${i}]`;
          if (!isMapping(candidate)) {
            diagnostics.push(`CONF-CANDIDATE: ${at} must be an object`);
            return;
          }
          for (const key of Object.keys(candidate)) {
            if (!candidateKeys.has(key)) diagnostics.push(`CONF-KEY-UNKNOWN: ${at} unknown candidate key '${key}'`);
          }
          if (typeof candidate.claim !== 'string' || candidate.claim === '') {
            diagnostics.push(`CONF-CANDIDATE: ${at} claim must be a nonempty string`);
          }
          if (typeof candidate.source !== 'string' || !/^m[0-9]{3,}$/.test(candidate.source)) {
            diagnostics.push(`CONF-CANDIDATE: ${at} source must be a material id mNNN (got ${JSON.stringify(candidate.source)})`);
          }
          for (const key of ['location', 'quote', 'note'] as const) {
            if (candidate[key] !== undefined && typeof candidate[key] !== 'string') {
              diagnostics.push(`CONF-CANDIDATE: ${at} ${key} must be a string when present`);
            }
          }
          const tags = candidate.tags;
          if (tags !== undefined && (!Array.isArray(tags) || tags.some((t) => typeof t !== 'string' || t === ''))) {
            diagnostics.push(`CONF-CANDIDATE: ${at} tags must be an array of nonempty strings`);
          }
          candidates.push({
            claim: typeof candidate.claim === 'string' ? candidate.claim : '',
            source: typeof candidate.source === 'string' ? candidate.source : '',
            ...(typeof candidate.location === 'string' && { location: candidate.location }),
            ...(typeof candidate.quote === 'string' && { quote: candidate.quote }),
            ...(Array.isArray(tags) && { tags: tags.filter((t): t is string => typeof t === 'string') }),
            ...(typeof candidate.note === 'string' && { note: candidate.note }),
          });
        });
      }

      if (typeof entry.created !== 'string' || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(entry.created)) {
        diagnostics.push(`CONF-CREATED: ${label} created must be YYYY-MM-DD (got ${JSON.stringify(entry.created)})`);
      }
      if (entry.note !== undefined && typeof entry.note !== 'string') {
        diagnostics.push(`CONF-NOTE: ${label} note must be a string when present`);
      }

      open.push({
        id: typeof entry.id === 'string' ? entry.id : '',
        targets,
        candidates,
        ...(typeof entry.created === 'string' && { created: entry.created }),
        ...(typeof entry.note === 'string' && { note: entry.note }),
      });
    });

    return diagnostics.length > 0 ? { open: [], diagnostics } : { open, diagnostics };
  }

  // ---- runtime version ---------------------------------------------------------------------------

  /**
   * Whether the project's own WeaveDoc runtime (`.weavedoc/VERSION`) is 0.9.0 or
   * later. 0.9.0 made verify one pass per step: it retired the changelog's human
   * review step (verify no longer renders the delta, and nothing writes a
   * `confirmed:` marker any more) and the repeat loop (`consecutive_passes`
   * stays in older files as history only). Counting a delta against such a mine
   * grows a "waiting on you" row with every map run that no step can clear.
   *
   * Missing, unreadable or not a semver line (the date stamps up to 0.6.5) reads
   * as the older contract — the one every such mine still follows, and the side
   * that hides nothing.
   */
  private async runsOnePassVerify(projectRoot: string): Promise<boolean> {
    let text: string;
    try {
      text = await this.readInside(projectRoot, path.join(projectRoot, RUNTIME_VERSION_FILE), 'utf-8');
    } catch {
      return false;
    }
    const semver = text.trim().match(/^(\d+)\.(\d+)\.\d+$/);
    return semver !== null && (Number(semver[1]) > 0 || Number(semver[2]) >= 9);
  }

  // ---- bundled runtime (0.11.0) -------------------------------------------------------------------

  /**
   * Displacement effects and propagation — what only the runtime computes,
   * because telling a displacement in force from a pending one, and a material
   * change from none, means cutting fragments and hashing revisions its way.
   * Asked only when the mine holds something to answer about:
   *  - effects: a displaced/released line, or a `corrects:` in a mine where a
   *    material answers from fragments (where none does, cards carry every
   *    correction and the runtime has nothing to resolve for an answer);
   *  - propagation: documents exist and either a record exists or a material
   *    answers from fragments — the runtime's own precondition
   *    (`propagationOwed`): a card-only mine with no record owes nothing, its
   *    card triggers cover it.
   * A question the runtime could not answer is UNKNOWN, never "nothing pending" —
   * and so is a verify.md this reader could not read (`effectLines: 'unknown'`):
   * whether it holds a displacement is exactly what is not known. A location
   * not fully read (it leaves the project, or holds links this reader does not
   * follow) is the same: its materials or documents may hold what would make
   * the runtime worth asking, so they count as holding it.
   */
  private async readRuntimeState(
    projectRoot: string,
    input: {
      /** Why the runtime must not be asked (`runtimeRefusal`); null = it may. */
      refusal: WeavedocRuntimeRefusal | null;
      effectLines: boolean | 'unknown';
      /** truths/verify.md exists (read or not). */
      verifyExists: boolean;
      /** Project-relative truths/verify.md — where effect diagnostics point. */
      verifyPath: string;
      materials: WeavedocMaterial[];
      documents: WeavedocDocument[];
      /** Locations not fully read: they leave the project, or hold links this reader does not follow. */
      unread: ReadonlySet<keyof WeavedocConfig['paths']>;
    },
  ): Promise<{ effects: WeavedocEffects; propagation: WeavedocPropagation; errors: WeavedocParseError[] }> {
    const errors: WeavedocParseError[] = [];
    const materialsUnread = input.unread.has('materials');
    const fragmentsMine = materialsUnread || input.materials.some((m) => m.answerBasis === 'fragments');
    // A verify.md that exists is read whole or not at all (current-effect.mjs
    // `adjudicationLines`: no Adjudications section, damaged markdown or a
    // ruling line outside the section leaves the effect unknown) — and that
    // decides whether any fragment answers, so a fragments mine holding one asks.
    const wantsEffects =
      input.effectLines !== false ||
      materialsUnread ||
      (fragmentsMine &&
        (input.verifyExists || input.materials.some((m) => m.status !== 'retracted' && (m.corrects?.length ?? 0) > 0)));
    const wantsPropagation =
      (input.documents.length > 0 || input.unread.has('documents')) &&
      (fragmentsMine || (await this.isFile(path.join(projectRoot, PROPAGATION_FILE))));
    let effects = NO_EFFECTS;
    let propagation = NO_PROPAGATION;
    if (!wantsEffects && !wantsPropagation) return { effects, propagation, errors };

    if (input.refusal !== null) {
      errors.push({
        source: 'runtime',
        file: CONFIG_FILE,
        message:
          input.refusal === 'config-diverges'
            ? 'the bundled runtime reads config.yaml paths line by line and would use other folders than the ones shown here (a location key outside `paths:`), so it is not asked — rulings in force and owed propagation are unknown'
            : 'a location or a link the bundled runtime would read leaves the project, so it is not asked — rulings in force and owed propagation are unknown',
      });
      return {
        effects: wantsEffects ? { ...NO_EFFECTS, state: 'unknown' } : effects,
        propagation: wantsPropagation ? { ...NO_PROPAGATION, state: 'unknown' } : propagation,
        errors,
      };
    }

    const [eff, prop] = await Promise.all([
      wantsEffects ? readWeavedocEffects(projectRoot) : Promise.resolve(null),
      wantsPropagation ? readWeavedocPropagation(projectRoot) : Promise.resolve(null),
    ]);
    if (eff !== null) {
      if (eff.ok) {
        effects = eff.effects;
        if (effects.malformedLines.length > 0) {
          // current-effect.mjs `effectsKnown`: a line no reader can parse may be
          // a displacement no one can apply, so no fragment answers — unknown.
          effects = { ...effects, state: 'unknown' };
          errors.push({
            source: 'verify',
            file: input.verifyPath,
            message: `## Adjudications holds [displaced]/[released] line(s) nobody can read (line ${effects.malformedLines.join(', ')}) — the current effect of every ruling is unknown, so no fragment answers; validate blocks`,
            code: 'ADJ-EFFECT-MALFORMED',
          });
        }
      } else {
        effects = { ...NO_EFFECTS, state: 'unknown' };
        errors.push({
          source: 'runtime',
          file: input.verifyPath,
          message: `the bundled runtime could not read which rulings are in force (${eff.message}) — pending displacements are unknown, not zero`,
        });
      }
    }
    if (prop !== null) {
      if (prop.ok) {
        propagation = prop.propagation;
      } else {
        propagation = { ...NO_PROPAGATION, state: 'unknown' };
        errors.push({
          source: 'runtime',
          file: PROPAGATION_FILE,
          message: `the bundled runtime could not check propagation (${prop.message}) — whether documents owe a re-review is unknown`,
        });
      }
    }
    return { effects, propagation, errors };
  }

  // ---- changelog.md ------------------------------------------------------------------------------

  /**
   * The unconfirmed delta: every `## ` block after the one holding the last
   * DATED `- confirmed:` marker. `confirmed: (대기)` is a placeholder, not a
   * confirmation, and what is still awaiting review is every block after the
   * last dated one. A one-pass runtime has no review step, so nothing awaits it.
   *
   * The marker is matched as a BULLET, never as a substring: a real changelog's
   * preamble explains the marker in a table row and in prose, and a `includes`
   * test finds those first and moves the whole boundary.
   */
  private async readChangelog(
    projectRoot: string,
    truthsDir: string,
    onePassVerify: boolean,
  ): Promise<{ changelog: WeavedocChangelog; errors: WeavedocParseError[] }> {
    const errors: WeavedocParseError[] = [];
    const confirmation = onePassVerify ? 'retired' : 'tracked';
    const filePath = posixJoin(truthsDir, CHANGELOG_FILE);
    let content: string;
    try {
      content = await this.readInside(projectRoot, path.join(projectRoot, truthsDir, CHANGELOG_FILE), 'utf-8');
    } catch (e) {
      if (errnoCode(e) !== 'ENOENT') {
        errors.push({
          source: 'changelog',
          file: filePath,
          message: `changelog.md is unreadable (${errMessage(e)})`,
        });
      }
      return { changelog: { exists: false, lastConfirmed: null, unconfirmedBlocks: [], confirmation }, errors };
    }

    const blocks: WeavedocChangelogBlock[] = [];
    let lastConfirmed: string | null = null;
    /** Index of the block holding the last dated marker; -1 = none seen yet. */
    let confirmedAt = -1;

    for (const { text, visible } of scanMarkdown(content).lines) {
      if (!visible) continue;
      const heading = text.match(/^##[ \t]+(.*)$/);
      if (heading) {
        const title = heading[1].trim();
        const date = title.match(/^([0-9]{4}-[0-9]{2}-[0-9]{2})/);
        blocks.push({
          date: date ? date[1] : '',
          heading: title,
          added: 0,
          edited: 0,
          removed: 0,
          superseded: 0,
          entries: [],
        });
        continue;
      }
      // `superseded` is in the schema's line kinds — read from migrated logs
      // only (new writes never produce it), but a delta block holding one must
      // not silently shrink by that line.
      const bullet = text.match(
        /^[ \t]*-[ \t]+(added|superseded|edited|removed|confirmed)[ \t]*:[ \t]*(.*)$/,
      );
      if (!bullet) continue;
      if (bullet[1] === 'confirmed') {
        const date = bullet[2].match(/^([0-9]{4}-[0-9]{2}-[0-9]{2})\b/);
        if (date) {
          lastConfirmed = date[1];
          confirmedAt = blocks.length - 1;
        }
        continue;
      }
      const block = blocks[blocks.length - 1];
      if (block !== undefined) {
        const kind = bullet[1] as 'added' | 'superseded' | 'edited' | 'removed';
        if (kind === 'superseded') block.superseded = (block.superseded ?? 0) + 1;
        else block[kind]++;
        // The SAME match increments the counter and ships the line, so the
        // entry list and the counts cannot drift apart.
        block.entries.push({ kind, text: bullet[2].trimEnd() });
      }
    }

    return {
      changelog: {
        exists: true,
        lastConfirmed,
        unconfirmedBlocks: onePassVerify ? [] : blocks.slice(confirmedAt + 1),
        confirmation,
      },
      errors,
    };
  }

  // ---- coverage.md ------------------------------------------------------------------------------

  /**
   * Materials `truths/coverage.md` marks as done, in census's grammar
   * (coverage-model.mjs): a level-2 `## m<id>` section that HOLDS a record — a
   * bare heading is not one — or the leading id of a `## legacy` bullet. Any
   * other level-2 heading closes the current section. Ids come back canonical.
   *
   * This is the extraction ledger, not a card count: a material can be fully
   * mapped with zero cards (re-grounded elsewhere, value rejected by a ruling,
   * every element skipped with a reason), and only coverage records that.
   */
  private async readCoverage(
    projectRoot: string,
    truthsDir: string,
  ): Promise<{
    covered: Set<string>;
    /** Canonical id → the material's record (mode + map's own lines). */
    records: Map<string, WeavedocMaterialCoverage>;
    errors: WeavedocParseError[];
  }> {
    const covered = new Set<string>();
    const records = new Map<string, WeavedocMaterialCoverage>();
    const filePath = posixJoin(truthsDir, COVERAGE_FILE);
    let content: string;
    try {
      content = await this.readInside(projectRoot, path.join(projectRoot, truthsDir, COVERAGE_FILE), 'utf-8');
    } catch (e) {
      const errors: WeavedocParseError[] =
        errnoCode(e) === 'ENOENT'
          ? []
          : [
              {
                source: 'coverage',
                file: filePath,
                message: `coverage.md is unreadable (${errMessage(e)})`,
              },
            ];
      return { covered, records, errors };
    }

    const sections: Array<{ id: string; lines: string[] }> = [];
    const legacy: Array<{ id: string; line: string }> = [];
    let section: { kind: 'material'; lines: string[] } | { kind: 'legacy' } | null = null;
    for (const line of scanMarkdown(content).lines) {
      if (line.heading !== null && line.heading.level === 2) {
        const material = line.heading.name.match(/^(m[0-9]+)(?:[ \t]|$)/);
        if (material) {
          section = { kind: 'material', lines: [] };
          sections.push({ id: canonId(material[1]) ?? material[1], lines: section.lines });
        } else if (line.heading.name === 'legacy') section = { kind: 'legacy' };
        else section = null;
        continue;
      }
      // census reads a fence line as blank and a comment as the blanks that
      // keep its columns (coverage-model visibleLine) — the live text, never
      // the two sides of a comment joined.
      const live = line.fenced ? '' : line.live;
      if (section === null || live.trim() === '') continue;
      if (section.kind === 'material') {
        section.lines.push(live.replace(/[ \t]+$/, ''));
        continue;
      }
      const exempt = live.match(/^[ \t]*-[ \t]*(m[0-9]+)\b/);
      if (exempt) legacy.push({ id: canonId(exempt[1]) ?? exempt[1], line: live.trim() });
    }

    // A section is a record only when it holds a line (a bare heading is not
    // one). Its extraction mode is one `- mode: full|selected` line (0.11.0,
    // coverage-model coverageModeOf): absent = full, every section older than
    // the key; an unknown word or a second mode line is COVERAGE-MODE and reads
    // full, the stronger claim map made. Two sections of one material (`## m5`,
    // `## m005`) are one material: the FIRST section decides the mode even when
    // it holds no line (census walks every section in order and takes the first
    // one of a covered id), and the lines of all of them are kept.
    const errors: WeavedocParseError[] = [];
    const firstMode = new Map<string, 'full' | 'selected'>();
    for (const { id, lines } of sections) {
      const modes = lines
        .map((line) => /^[ \t]*-[ \t]*mode[ \t]*:[ \t]*(.*?)[ \t]*$/.exec(line))
        .filter((m): m is RegExpExecArray => m !== null)
        .map((m) => m[1]);
      const bad = modes.length > 1 || (modes.length === 1 && modes[0] !== 'full' && modes[0] !== 'selected');
      if (bad) {
        errors.push({
          source: 'coverage',
          file: filePath,
          message: `## ${id} carries ${modes.length > 1 ? `${modes.length} mode lines` : `the mode '${modes[0]}'`} — a coverage section takes one '- mode: full|selected' line; it reads full`,
          code: 'COVERAGE-MODE',
        });
      }
      if (!firstMode.has(id)) firstMode.set(id, !bad && modes[0] === 'selected' ? 'selected' : 'full');
      if (lines.length === 0) continue;
      covered.add(id);
      const recordLines = lines.filter((line) => !/^[ \t]*-[ \t]*mode[ \t]*:/.test(line));
      const existing = records.get(id);
      if (existing === undefined) records.set(id, { mode: firstMode.get(id)!, lines: recordLines });
      else existing.lines.push(...recordLines);
    }
    for (const { id, line } of legacy) {
      covered.add(id);
      // A section record says more than an exemption; a material holding both keeps its section.
      const existing = records.get(id);
      if (existing === undefined) records.set(id, { mode: 'legacy', lines: [line] });
      else if (existing.mode === 'legacy') existing.lines.push(line);
    }
    return { covered, records, errors };
  }

  // ---- verify.md (state + Human queue) -----------------------------------------------------------

  /**
   * `truths/verify.md` frontmatter plus its `## Human queue` — the ownership axis
   * is what keeps a summary from reading "0 open gaps · 0 open questions" while
   * eleven decisions sit waiting.
   *
   * `## Verified units` and `## Adjudications` are NOT read: the machine source
   * of truth for verification is the ledger, and the markdown is a human mirror.
   * Reading both would be two readers giving two answers over the same bytes.
   * The one exception is noticing that a `[displaced]`/`[released]` line exists
   * (0.11.0) — what it does now is the bundled runtime's to say.
   *
   * A one-pass runtime's verify neither writes nor reads `consecutive_passes`, so
   * the value an older run left behind is history and is not passed on as a count.
   */
  private async readVerify(
    projectRoot: string,
    truthsDir: string,
    onePassVerify: boolean,
  ): Promise<{
    state: WeavedocVerifyState;
    /**
     * Whether `## Adjudications` holds a `[displaced]`/`[released]` line (0.11.0)
     * — only then is there a displacement for the runtime to resolve. Those
     * lines are a ruling's current effect, not a judged pair, and nothing here
     * counts them as one. `'unknown'` when the file exists but could not be
     * read: whether it holds one is then exactly what is not known.
     */
    effectLines: boolean | 'unknown';
    errors: WeavedocParseError[];
  }> {
    const errors: WeavedocParseError[] = [];
    const filePath = posixJoin(truthsDir, VERIFY_FILE);
    let content: string;
    try {
      content = await this.readInside(projectRoot, path.join(projectRoot, truthsDir, VERIFY_FILE), 'utf-8');
    } catch (e) {
      if (errnoCode(e) !== 'ENOENT') {
        errors.push({
          source: 'verify',
          file: filePath,
          message: `verify.md is unreadable (${errMessage(e)})`,
        });
        return { state: { exists: false, humanQueue: [] }, effectLines: 'unknown', errors };
      }
      return { state: { exists: false, humanQueue: [] }, effectLines: false, errors };
    }

    const fm = this.loadFrontmatter(content);
    const fields = fm.fields;
    const scanned = scanMarkdown(content);
    if (scanned.commentOpen) {
      errors.push({
        source: 'verify',
        file: filePath,
        message: "verify.md ends inside an unterminated '<!--' — Human queue entries behind it are invisible",
        code: 'HQ-UNTERMINATED-COMMENT',
      });
    }
    if (scanned.fenceOpen) {
      errors.push({
        source: 'verify',
        file: filePath,
        message: 'verify.md ends inside an unterminated code fence — Human queue entries behind it are invisible',
        code: 'HQ-UNTERMINATED-FENCE',
      });
    }
    if (scanned.frontmatterOpen) {
      errors.push({
        source: 'verify',
        file: filePath,
        message: 'verify.md ends inside unterminated frontmatter — its Human queue is metadata rather than live structure',
        code: 'HQ-UNTERMINATED-FRONTMATTER',
      });
    }

    return {
      state: {
        exists: true,
        ...(field(fields, 'status') !== undefined && { status: field(fields, 'status')! }),
        ...(intField(fields, 'round') !== undefined && { round: intField(fields, 'round')! }),
        ...(!onePassVerify && intField(fields, 'consecutive_passes') !== undefined && {
          consecutivePasses: intField(fields, 'consecutive_passes')!,
        }),
        ...(field(fields, 'verified_at') !== undefined && { verifiedAt: field(fields, 'verified_at')! }),
        humanQueue: this.parseHumanQueue(scanned),
      },
      effectLines: scanned.lines.some(({ text, visible }) => visible && /^- \[(displaced|released)\]/.test(text)),
      errors,
    };
  }

  /**
   * The document half of the Human queue ledger: `documents/<d>/review.md`,
   * every folder, sorted — upstream hqFiles verbatim. Only the `## Human queue`
   * section is read (same grammar as verify.md, same parser); the fidelity-gate
   * detail stays out of the dashboard's scope. A review.md that ends inside an
   * unterminated construct gets the same HQ-* diagnostics as verify.md, because
   * the failure hides the same thing: queue entries behind it.
   */
  private async readDocumentHumanQueues(
    projectRoot: string,
    documentsDir: string,
  ): Promise<{ entries: WeavedocHumanQueueEntry[]; errors: WeavedocParseError[] }> {
    const entries: WeavedocHumanQueueEntry[] = [];
    const errors: WeavedocParseError[] = [];

    let names: string[];
    try {
      const dirents = await fs.readdir(path.join(projectRoot, documentsDir), { withFileTypes: true });
      names = dirents
        .filter((e) => e.isDirectory() && isOneName(e.name))
        .map((e) => e.name)
        .sort();
    } catch (e) {
      errors.push(...unlistedDir('document', documentsDir, e, "its documents' review.md Human queue entries"));
      return { entries, errors };
    }

    for (const name of names) {
      const filePath = posixJoin(posixJoin(documentsDir, name), 'review.md');
      let content: string;
      try {
        content = await this.readInside(projectRoot, path.join(projectRoot, documentsDir, name, 'review.md'), 'utf-8');
      } catch (e) {
        if (errnoCode(e) !== 'ENOENT') {
          errors.push({
            source: 'document',
            file: filePath,
            message: `review.md is unreadable (${errMessage(e)}) — its Human queue entries are unknown, not absent`,
          });
        }
        continue;
      }

      const scanned = scanMarkdown(content);
      if (scanned.commentOpen) {
        errors.push({
          source: 'document',
          file: filePath,
          message: "review.md ends inside an unterminated '<!--' — Human queue entries behind it are invisible",
          code: 'HQ-UNTERMINATED-COMMENT',
        });
      }
      if (scanned.fenceOpen) {
        errors.push({
          source: 'document',
          file: filePath,
          message: 'review.md ends inside an unterminated code fence — Human queue entries behind it are invisible',
          code: 'HQ-UNTERMINATED-FENCE',
        });
      }
      if (scanned.frontmatterOpen) {
        errors.push({
          source: 'document',
          file: filePath,
          message: 'review.md ends inside unterminated frontmatter — its Human queue is metadata rather than live structure',
          code: 'HQ-UNTERMINATED-FRONTMATTER',
        });
      }

      for (const entry of this.parseHumanQueue(scanned)) {
        entries.push({ ...entry, file: filePath });
      }
    }

    return { entries, errors };
  }

  /**
   * Entries are `- ` bullets under `## Human queue`, read with the bundled
   * runtime's literal-lead rule (hq-ledger `rootMode: 'literal-peer'`, FORMATS
   * "Under means strictly deeper, and depth is the literal lead"): a line is
   * DETAIL of the entry above only when its leading whitespace extends that
   * entry's lead; two bullets sharing a lead are peers, each its own entry, at
   * any indentation. An indented non-bullet line under a different lead still
   * attaches (the runtime keeps it as ambiguous detail); a column-0 prose line
   * or a heading ends the entry. A `### ` round subheading does NOT end the
   * section — a real queue is split by round.
   *
   * An entry is untouched template — the shipped `- [{state}] [{ownership}]
   * {where} — …` line — when its state slot is a placeholder, its ownership slot
   * is absent, a placeholder or a known word, and neither its line nor its
   * detail carries real content; it is not an entry at all (upstream drops it
   * the same way). A real continuation under it makes it a real, untagged entry.
   *
   * The ownership tag is required on `[open]` entries only: a `ruled` entry is
   * closed and its second bracket is usually the ruling, not a vocabulary word.
   * An open entry with no valid ownership, and every entry whose state is not
   * exactly `open` or `ruled`, surfaces as `untagged` rather than vanishing.
   */
  private parseHumanQueue(scanned: ScannedDocument): WeavedocHumanQueueEntry[] {
    interface Item {
      text: string;
      lead: string;
      content: string;
      details: string[];
    }
    const items: Item[] = [];
    let inSection = false;
    let current: Item | undefined;

    for (const { text, visible } of scanned.lines) {
      if (!visible) continue; // inert regions suspend the entry, they do not end it
      const heading = text.match(/^(#{1,6})[ \t]+(.*)$/);
      if (heading) {
        if (heading[1].length <= 2) inSection = /^human queue[ \t]*$/i.test(heading[2].trim());
        current = undefined;
        continue;
      }
      if (!inSection || text.trim() === '') continue; // a blank keeps the entry open

      const lead = (/^[ \t\v\f\r]*/.exec(text) as RegExpExecArray)[0];
      const bullet = text.slice(lead.length).match(/^-[ \t]+(.*)$/);
      // A control-character lead is not indentation: such a bullet is always an entry.
      const controlOnly = /^[\v\f\r]*$/.test(lead);
      const structuralLead = controlOnly ? '' : lead;
      const deeper = current !== undefined && lead.length > current.lead.length && lead.startsWith(current.lead);
      if (bullet && (controlOnly || !deeper)) {
        current = { text, lead: structuralLead, content: bullet[1], details: [] };
        items.push(current);
        continue;
      }
      if (current !== undefined && /^[ \t]/.test(lead)) {
        current.details.push(text);
        continue;
      }
      current = undefined;
    }

    const entries: WeavedocHumanQueueEntry[] = [];
    for (const item of items) {
      if (isEmptyLedgerIdiom(item.content)) continue;
      const parsed = this.parseTaggedEntry(item.content, WEAVEDOC_HQ_OWNERSHIPS);
      const firstRealDetail = item.details.findIndex((d) => hasRealContent(d));
      const lineReal = hasRealContent(parsed.rest);
      if (this.isTemplateEntry(item.content) && !lineReal && firstRealDetail < 0) continue;
      // A continuation folds into the display text only when the entry line
      // carried nothing but its tags, the shape that would otherwise list as
      // blank; template detail ahead of a template entry's first real line is
      // shipped instruction noise, not part of the record.
      let text = item.text;
      if (parsed.rest.trim() === '') {
        const shown = this.isTemplateEntry(item.content) ? item.details.slice(firstRealDetail) : item.details;
        for (const detail of shown) text = `${text}\n${detail}`;
      }
      // The state slot is judged exactly as the bundled `weavedoc status` judges
      // it (hq-ledger `kind`, cmd-status `hqEntries`): only the literal words
      // `open` and `ruled` are declared, and anything else — `[resolved]`,
      // `[ open ]`, a blank or missing slot — is not closed, so it waits as
      // untagged whatever its second bracket says. An `[open]` entry without a
      // valid ownership word waits as untagged too: it fits no ownership bucket.
      const undeclaredState = this.isUndeclaredStateWord(parsed.stateSlot);
      entries.push({
        state: parsed.state,
        ...(parsed.ownership !== undefined && { ownership: parsed.ownership }),
        text,
        untagged: parsed.state !== 'ruled' && (parsed.state !== 'open' || parsed.ownership === undefined),
        ...(undeclaredState && { undeclaredState: true as const }),
      });
    }
    return entries;
  }

  /**
   * The template shape (upstream hq-ledger): a placeholder state slot followed
   * by an ownership slot that is absent, a placeholder, or a known word.
   */
  private isTemplateEntry(content: string): boolean {
    const slot = (s: string): { value: string; end: number } | null => {
      if (!s.startsWith('[')) return null;
      const close = s.indexOf(']');
      return close < 0 ? null : { value: s.slice(1, close), end: close + 1 };
    };
    const isPlaceholder = (v: string) => /^[<{]/.test(v) && !hasRealContent(v);
    const state = slot(content);
    if (state === null || !isPlaceholder(state.value)) return false;
    const afterState = content.slice(state.end).replace(/^[ \t]+/, '');
    const ownership = slot(afterState);
    if (ownership === null) return !afterState.startsWith('[');
    return isPlaceholder(ownership.value) || (WEAVEDOC_HQ_OWNERSHIPS as readonly string[]).includes(ownership.value);
  }

  /**
   * `[<state>] [<ownership>] <prose>` — the second bracket only counts as a known word.
   * Slot values are compared verbatim, as the bundled runtime compares them
   * (ledger-model `classifySlot`): `[ open ]` is not the word `open`.
   */
  private parseTaggedEntry(
    content: string,
    ownerships: readonly string[],
  ): {
    state: string;
    /** The state bracket's raw value; null when the line opens with no closed bracket. */
    stateSlot: string | null;
    ownership?: (typeof WEAVEDOC_HQ_OWNERSHIPS)[number];
    rest: string;
  } {
    const first = content.match(/^\[([^\]]*)\][ \t]*/);
    if (!first) return { state: '', stateSlot: null, rest: content };
    const state = first[1];
    const afterState = content.slice(first[0].length);
    const second = afterState.match(/^\[([^\]]*)\][ \t]*/);
    if (!second) return { state, stateSlot: state, rest: afterState };
    const word = second[1];
    if (!ownerships.includes(word)) return { state, stateSlot: state, rest: afterState };
    return {
      state,
      stateSlot: state,
      ownership: word as (typeof WEAVEDOC_HQ_OWNERSHIPS)[number],
      rest: afterState.slice(second[0].length),
    };
  }

  /**
   * A closed state bracket holding a word outside the declared `open`/`ruled` —
   * the slot the bundled `validate` rejects as HQ-STATE and `status` labels
   * "undeclared state word" (ledger-model `classifySlot` type `unknown`). A
   * blank bracket or a template placeholder is malformed in another way, and a
   * missing or unclosed bracket carries no word at all.
   */
  private isUndeclaredStateWord(slot: string | null): boolean {
    if (slot === null || /^[ \t\v\f\r]*$/.test(slot)) return false;
    if (/^[<{]/.test(slot) && !hasRealContent(slot)) return false;
    return slot !== 'open' && slot !== 'ruled';
  }

  // ---- questions.md -------------------------------------------------------------------------------

  /**
   * `- [<status>] …` at column 0. `open` and `proposed` are both WAITING
   * (proposed = candidates on the table, nothing confirmed); `answered` is closed.
   *
   * Nothing here is a parse error: questions.md is the one ledger no validator
   * reads, so an unrecognised state, a missing tag, or an indented orphan is
   * surfaced as unrecognised rather than dropped — and a file that is pure prose
   * with zero syntactic entries is a perfectly normal archive.
   */
  private async readQuestions(
    projectRoot: string,
  ): Promise<{ questions: WeavedocQuestion[]; errors: WeavedocParseError[] }> {
    const errors: WeavedocParseError[] = [];
    let content: string;
    try {
      content = await this.readInside(projectRoot, path.join(projectRoot, QUESTIONS_FILE), 'utf-8');
    } catch (e) {
      if (errnoCode(e) !== 'ENOENT') {
        errors.push({
          source: 'questions',
          file: QUESTIONS_FILE,
          message: `questions.md is unreadable (${errMessage(e)}) — its entries are missing from this listing`,
        });
      }
      return { questions: [], errors };
    }

    const scanned = scanMarkdown(content);
    if (scanned.commentOpen) {
      errors.push({
        source: 'questions',
        file: QUESTIONS_FILE,
        message: "questions.md ends inside an unterminated '<!--' — entries behind it are invisible",
      });
    }
    // The other two hiding constructs hide just as much — verify.md and every
    // review.md already name them; questions.md must not go silent instead.
    if (scanned.fenceOpen) {
      errors.push({
        source: 'questions',
        file: QUESTIONS_FILE,
        message: 'questions.md ends inside an unterminated code fence — entries behind it are invisible',
      });
    }
    if (scanned.frontmatterOpen) {
      errors.push({
        source: 'questions',
        file: QUESTIONS_FILE,
        message: "questions.md opens a '---' block that never closes — every entry below it is invisible",
      });
    }

    const statuses = ['open', 'proposed', 'answered'];
    const waiting = ['open', 'proposed'];
    const questions: WeavedocQuestion[] = [];
    let current: { question: WeavedocQuestion; foldable: boolean } | undefined;

    for (const { text, visible } of scanned.lines) {
      if (!visible) continue;
      const bullet = text.match(/^-[ \t]+(.*)$/);
      if (bullet) {
        current = undefined;
        const content_ = bullet[1];
        if (isEmptyLedgerIdiom(content_)) continue;
        const tag = content_.match(/^\[([^\]]*)\][ \t]*/);
        const status = tag ? tag[1].trim() : '';
        const question: WeavedocQuestion = {
          status,
          text,
          waiting: waiting.includes(status),
          unrecognized: !statuses.includes(status),
        };
        questions.push(question);
        current = { question, foldable: tag !== null && content_.slice(tag[0].length).trim() === '' };
        continue;
      }
      const indented = text.match(/^[ \t]+-[ \t]+(.*)$/);
      if (indented && current === undefined) {
        // An indented bullet with no column-0 parent is a malformed orphan —
        // surfaced, never accepted as a waiting question nor discarded as prose.
        questions.push({ status: '', text, waiting: false, unrecognized: true });
        continue;
      }
      if (current !== undefined && current.foldable && /^[ \t]+\S/.test(text)) {
        current.question.text = `${current.question.text}\n${text}`;
      }
    }

    return { questions, errors };
  }

  // ---- gaps.md -------------------------------------------------------------------------------------

  /**
   * The mine completeness register: `# Open` and `# Accepted`, each holding
   * `- [<kind>] …` bullets.
   *
   * This register has NO empty-ledger idiom in either section (ruled 2026-08-07):
   * every bullet is a kind-tagged record, so `- (없음)` here is a malformed entry
   * rather than "no gaps" — a real mine wrote exactly that and its run reported
   * one waiting gap whose entire text was the word "none". A bullet that is
   * placeholders THROUGHOUT is untouched template and not an entry at all.
   *
   * `conf: low` entries stay in the list and are split out of the headline count
   * (they are weak signals), so `gaps + gapsLowConf` is every valid open gap.
   * `COMP-MALFORMED` is attached for display only — the CLI uses it as a block
   * under `fidelity.completeness: required`, but the dashboard neither reads that
   * knob nor has the authority to block anything.
   */
  private async readGaps(
    projectRoot: string,
  ): Promise<{ gaps: WeavedocGap[]; errors: WeavedocParseError[] }> {
    const errors: WeavedocParseError[] = [];
    let content: string;
    try {
      content = await this.readInside(projectRoot, path.join(projectRoot, GAPS_FILE), 'utf-8');
    } catch (e) {
      if (errnoCode(e) !== 'ENOENT') {
        errors.push({
          source: 'gaps',
          file: GAPS_FILE,
          message: `gaps.md is unreadable (${errMessage(e)}) — its entries are missing from this listing`,
          code: 'COMP-MALFORMED',
        });
      }
      return { gaps: [], errors };
    }

    const scanned = scanMarkdown(content);
    if (scanned.commentOpen) {
      errors.push({
        source: 'gaps',
        file: GAPS_FILE,
        message: "gaps.md ends inside an unterminated '<!--' — entries behind it are invisible",
        code: 'COMP-MALFORMED',
      });
    }

    const gaps: WeavedocGap[] = [];
    const sectionCounts = { open: 0, accepted: 0 };
    let section: WeavedocGap['section'] | undefined;

    for (const { text, visible } of scanned.lines) {
      if (!visible) continue;
      const heading = text.match(/^#[ \t]+(.*)$/);
      if (heading) {
        const title = heading[1].trim().toLowerCase();
        section = title === 'open' ? 'open' : title === 'accepted' ? 'accepted' : undefined;
        if (section !== undefined) sectionCounts[section]++;
        continue;
      }
      if (section === undefined) continue;
      const bullet = text.match(/^-[ \t]+(.*)$/);
      if (!bullet) continue;
      const entry = bullet[1];
      if (this.isPlaceholderThroughout(entry)) continue;

      const tag = entry.match(/^\[([^\]]*)\][ \t]*/);
      // A kind slot that kept its placeholder brackets around a real kind still
      // routes (`- [<reference>] <written-out prose>` is an open gap).
      const kindWord = tag ? tag[1].replace(/[<>{}]/g, '').trim() : '';
      const kind = (WEAVEDOC_GAP_KINDS as readonly string[]).includes(kindWord)
        ? (kindWord as (typeof WEAVEDOC_GAP_KINDS)[number])
        : undefined;
      // Upstream countsAsGap: known | unknown | placeholder — NO slot at all is
      // the malformed case; a slot holding the WRONG WORD is not ("an unknown
      // kind is a typo in a gap somebody filed"), so it stays an open gap and
      // the headline count matches `weavedoc gaps`. The typo itself is what
      // `validate` flags, mirrored here as a parseError.
      const malformed = tag === null || kindWord === '';
      if (!malformed && kind === undefined) {
        errors.push({
          source: 'gaps',
          file: GAPS_FILE,
          message: `gaps.md kind '${kindWord}' is outside the register vocabulary — a typo in a filed gap, still counted as a gap`,
        });
      }
      const conf = entry.match(/conf[ \t]*:[ \t]*(high|med|low)[ \t]*$/i);
      gaps.push({
        section,
        ...(kind !== undefined && { kind }),
        ...(conf && { conf: conf[1].toLowerCase() as 'high' | 'med' | 'low' }),
        text,
        malformed,
      });
    }

    for (const [name, count] of Object.entries(sectionCounts)) {
      if (count !== 1) {
        errors.push({
          source: 'gaps',
          file: GAPS_FILE,
          message: `gaps.md must hold exactly one '# ${name}' register section; found ${count} — entries may be missing from this listing`,
          code: 'COMP-MALFORMED',
        });
      }
    }

    return { gaps, errors };
  }

  /** A bullet made of nothing but `{…}` / `<…>` slots and separators is untouched template. */
  private isPlaceholderThroughout(entry: string): boolean {
    const stripped = entry
      .replace(/\[?\{[^}]*\}\]?/g, '')
      .replace(/\[?<[^>]*>\]?/g, '')
      .replace(/[[\]\s—–\-·:,.]/g, '');
    return stripped === '' && /[{<]/.test(entry);
  }

  // ---- derived ---------------------------------------------------------------------------------

  /**
   * The server-side rollups (AC5). Every number here is COUNTED from what was
   * parsed, never remembered: the mine's own rule is that skills report census
   * numbers rather than eye-counts, and a dashboard that disagreed with census
   * would be a second reader giving a second answer.
   */
  private computeDerived(input: {
    truths: WeavedocTruth[];
    truthFileCount: number;
    materials: WeavedocMaterial[];
    documents: WeavedocDocument[];
    machineState: WeavedocMachineState;
    changelog: WeavedocChangelog;
    coveredMaterialIds: Set<string>;
    humanQueue: WeavedocHumanQueueEntry[];
    questions: WeavedocQuestion[];
    gaps: WeavedocGap[];
    effects: WeavedocEffects;
    propagation: WeavedocPropagation;
    /** The materials location was not fully read (it leaves the project, or holds links). */
    materialsUnread: boolean;
  }): WeavedocDerived {
    const derived = this.emptyDerived();
    const live = this.livePopulation(input.materials);

    const tagCounts = new Map<string, number>();
    const sourceCounts = new Map<string, number>();
    // Every material a truth leans on, by EITHER axis. `truthsBySource` counts
    // extraction (`source`) alone; this set also folds in `corroborated_by`, so
    // a corroboration-only material does not later read as unmined work.
    const cited = new Set<string>();
    for (const truth of input.truths) {
      derived.verification.truths[truth.verification]++;
      if (Object.prototype.hasOwnProperty.call(derived.provenance, truth.provenance)) {
        derived.provenance[truth.provenance]++;
      }
      for (const tag of new Set(truth.tags)) tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
      if (truth.source !== undefined) {
        sourceCounts.set(truth.source, (sourceCounts.get(truth.source) ?? 0) + 1);
        cited.add(canonId(truth.source) ?? truth.source);
      }
      for (const material of truth.corroboratedBy ?? []) cited.add(canonId(material) ?? material);
    }
    for (const material of live) {
      derived.verification.materials[material.verification]++;
      derived.intake[material.intake]++;
    }

    derived.counts = {
      truths: input.truthFileCount,
      tags: tagCounts.size,
      materials: live.length,
      documents: input.documents.length,
      fullText: input.truths.filter((t) => t.fullText).length,
      verifiedBound: derived.verification.truths.verified,
      fragmentsBasis: live.filter((m) => m.answerBasis === 'fragments').length,
    };
    // census's `coverage  N full · N selected`: records of live materials only.
    const coverage = { full: 0, selected: 0 };
    for (const material of live) {
      if (material.coverage?.mode === 'full') coverage.full++;
      else if (material.coverage?.mode === 'selected') coverage.selected++;
    }
    derived.coverage = coverage;

    const openGaps = input.gaps.filter((g) => g.section === 'open');
    const validOpenGaps = openGaps.filter((g) => !g.malformed);
    const humanQueueOpen = { userOnly: 0, recommended: 0, machine: 0, untagged: 0 };
    for (const entry of input.humanQueue) {
      if (entry.untagged) {
        humanQueueOpen.untagged++;
        continue;
      }
      if (entry.state !== 'open') continue;
      if (entry.ownership === 'user-only') humanQueueOpen.userOnly++;
      else if (entry.ownership === 'recommended') humanQueueOpen.recommended++;
      else if (entry.ownership === 'machine') humanQueueOpen.machine++;
    }

    derived.openItems = {
      conflicts:
        input.machineState.conflictsState === 'unknown' ? null : input.machineState.conflicts.length,
      questions: input.questions.filter((q) => q.waiting).length,
      questionsUnrecognized: input.questions.filter((q) => q.unrecognized).length,
      gaps: validOpenGaps.filter((g) => g.conf !== 'low').length,
      gapsLowConf: validOpenGaps.filter((g) => g.conf === 'low').length,
      gapsMalformed: openGaps.filter((g) => g.malformed).length,
      humanQueueOpen,
      unconfirmedDeltaBlocks: input.changelog.unconfirmedBlocks.length,
      staleDocuments: input.documents.filter((d) => d.status === 'stale').length,
      // Unknown stays null: "no pending ruling" is a claim the runtime did not make.
      pendingDisplacements:
        input.effects.state === 'unknown'
          ? null
          : input.effects.displaced.filter((d) => d.state === 'pending').length,
      // Only where it changes an answer: a truths-basis target answers through
      // its cards whatever its correction resolves to. A target this reader did
      // not list while the materials were not fully read (a linked folder the
      // runtime followed) has a basis no one here knows — unknown, not zero.
      correctionsToCheck: (() => {
        if (input.effects.state === 'unknown') return null;
        const unclear = input.effects.corrections.filter((c) => c.scope === 'needs-check');
        const listed = (c: WeavedocCorrection) => input.materials.some((m) => (canonId(m.id) ?? m.id) === c.target);
        if (input.materialsUnread && unclear.some((c) => !listed(c))) return null;
        return unclear.filter((c) =>
          live.some((m) => (canonId(m.id) ?? m.id) === c.target && m.answerBasis === 'fragments'),
        ).length;
      })(),
      propagationOwed: input.propagation.state === 'unknown' ? null : input.propagation.owed,
    };

    derived.tagFrequency = [...tagCounts.entries()]
      .map(([tag, count]) => ({ tag, count }))
      .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
    derived.truthsBySource = [...sourceCounts.entries()]
      .map(([materialId, count]) => ({ materialId, count }))
      .sort((a, b) => b.count - a.count || a.materialId.localeCompare(b.materialId));

    // Live materials map still owes — the map offer's waiting-work gate. Done
    // means a coverage record or legacy exemption (census's ledger: a material
    // can close with zero cards, and counting cards alone offered map work that
    // map then had nothing to extract from), or a citing truth on either axis
    // (materials mapped before coverage existed carry no section, and map will
    // not re-mine them). `live` is already retracted-free, so a withdrawn material never
    // reads as owed extraction. `collected` is excluded too (upstream 0.6.20):
    // a delegated-gather material stays `collected` until its batch is ratified,
    // and map reads `converted` only — an unratified material is not yet owed
    // extraction, so counting it would tell the user to mine what map won't read.
    //
    // A fragments-basis material is never owed (0.11.0, census `unmapped`): it
    // answers from its own lines, and map cards only what a document or a
    // correction needs. With no record and no card it is listed apart, as census
    // lists it ("answerable from fragments, no cards") — normal, not work.
    const uncarded = (material: WeavedocMaterial): boolean => {
      const id = canonId(material.id) ?? material.id;
      return !cited.has(id) && !input.coveredMaterialIds.has(id);
    };
    derived.unminedMaterialIds = live
      .filter((material) => material.status !== 'collected' && material.answerBasis !== 'fragments')
      .filter(uncarded)
      .map((material) => canonId(material.id) ?? material.id)
      .sort();
    derived.answerableMaterialIds = live
      .filter((material) => material.answerBasis === 'fragments')
      .filter(uncarded)
      .map((material) => canonId(material.id) ?? material.id)
      .sort();

    // The conflict lens takes BOTH axes: the cards an entry names, and the cards
    // grounded on a candidate's material. `targets: []` (nobody has ruled yet) is
    // a normal state, so the target axis alone would leave the lens empty on the
    // very mines that need it.
    const involved = new Set<string>();
    for (const conflict of input.machineState.conflicts) {
      for (const target of conflict.targets) involved.add(target);
      const sources = new Set(conflict.candidates.map((c) => c.source));
      for (const truth of input.truths) {
        if (truth.source !== undefined && sources.has(truth.source)) involved.add(truth.id);
      }
    }
    derived.conflictInvolvedTruthIds = [...involved].sort();

    return derived;
  }
}

export const weavedocStatusService = new WeavedocStatusService();

// Self-register on module load so importing this module wires the 'weavedoc'
// provider into the methodology-status registry (Epic 43 seam, Story 45.1).
registerMethodologyStatusProvider(weavedocStatusService);
