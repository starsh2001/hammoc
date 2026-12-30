// WeaveDoc — the mine context every command opens before it can say anything.
//
// find_root walks UP from the working directory for a .weavedoc/, so a command run from deep inside
// a project still addresses that project and not the runtime's own repo. Everything else (where
// materials live, which schema applies) hangs off that one answer. A root the caller GIVES
// (`--root` / WEAVEDOC_ROOT, resolved and checked by the entrypoint) replaces the walk outright —
// that is how a git-worktree session reaches the original checkout's mine.
import { existsSync, statSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join as njoin, basename } from 'node:path'
import { createHash } from 'node:crypto'
import { loadSchema, loadConfig, cfgPath, fmLoad } from './read.mjs'
import { canonId, listField } from './core.mjs'
import { matDigest, truthDigest } from './verify.mjs'

// FORWARD SLASHES, ALWAYS. node:path joins with a backslash on Windows while the bash runtime joins
// with '/', and these paths reach stdout (impact prints document paths; two diagnostics print truth
// paths). A separator that depends on the platform is a verdict that depends on the platform — the
// exact class this rewrite exists to remove. Windows accepts '/' everywhere, so this costs nothing
// and lets one spelling serve all three OSes.
// ON WINDOWS ONLY (ISSUE-12). There a backslash IS a separator; on Linux and macOS it is an ordinary
// character of a name, and rewriting it turned the entry `x\..\..\elsewhere\m009` into a path out of
// the mine. node:path already joins with '/' there, so the POSIX spelling is the identity.
export const fwd = process.platform === 'win32' ? p => p.replace(/\\/g, '/') : p => p
export const join = (...p) => fwd(njoin(...p))

// ONE PATH COMPONENT. A folder entry, an id handed to a resolver and a schema ledger name are names,
// never paths: no separator of either kind (a POSIX backslash included — it is a separator on the
// next OS this mine is copied to), and not `.` or `..`. Judged on the raw name, BEFORE any join.
export const isOneName = n => typeof n === 'string' && n !== '' && n !== '.' && n !== '..' && !/[/\\\0]/.test(n)
// A schema ledger name is one FILE name: one component, and no ':' (a drive-relative `C:x`, or an
// NTFS stream). A bad one is refused by every command (versionGate, validate) — never replaced by the
// default ledger, which would read evidence the schema does not name.
const ledgerNameOk = v => isOneName(v) && !v.includes(':')
export function ledgerNameFaults (m) {
  return [['verify.ledger.file', m.sch.get('verify.ledger.file')], ['intake.ledger.file', m.sch.get('intake.ledger.file')]]
    .filter(([, v]) => v !== undefined && v !== '' && !ledgerNameOk(v))
}
// Behind the gates, and for a caller that skipped them: a bad name throws rather than resolving.
function ledgerName (sch, key, dflt) {
  const v = sch.get(key) || dflt
  if (!ledgerNameOk(v)) throw new Error(`schema ${key} '${v}' is not one file name`)
  return v
}

export function findRoot (scriptDir, cwd = process.cwd()) {
  let d = fwd(cwd)
  for (;;) {
    try { if (statSync(join(d, '.weavedoc')).isDirectory()) return fwd(d) } catch { /* keep walking */ }
    const up = fwd(dirname(d))
    if (up === d) break
    d = up
  }
  return join(scriptDir, '..', '..')
}

export function openMine (scriptDir, given = null) {
  const root = given === null ? findRoot(scriptDir) : fwd(given)
  const config = join(root, '.weavedoc', 'config.yaml')
  let schemaPath = join(root, '.weavedoc', 'schema')
  // The fallback keeps its `..` UNRESOLVED, because SCHEMA-UNREADABLE prints this path and the bash
  // spelling is a plain `$SCRIPT_DIR/../schema`. node:path's join() normalises the `..` away, so the
  // diagnostic read `.weavedoc/schema` where bash reads `.weavedoc/bin/../schema` — the same file,
  // two spellings, and the message is contract. Concatenated rather than joined for that reason.
  if (!existsSync(schemaPath)) schemaPath = `${fwd(scriptDir)}/../schema`
  const sch = loadSchema(schemaPath)
  const cfg = loadConfig(config)
  // Two spellings of one folder are one folder: string-comparing `paths` once read `./materials`
  // and an absolute path to the default folder as redirects, and validate falsely blocked the run.
  const p = k => cfgPath(config, k, k, root).replace(/\/$/, '')
  return {
    root,
    scriptDir,   // so a reader can open the mine again from its settings (current-truth.mjs stable())
    config,
    schemaPath,
    sch,
    cfg,
    inbox: p('inbox'),
    materials: p('materials'),
    truths: p('truths'),
    documents: p('documents'),
    project: `${root}/project.md`,
    catalog: `${root}/catalog.md`,
    // the RUNTIME's schema (R2): what this code reads and writes — never the mine's schema file value
    schemaVer: () => String(RUNTIME_SCHEMA),
    ledgerFile: () => ledgerName(sch, 'verify.ledger.file', 'verify-ledger.tsv'),
    intakeFile: () => ledgerName(sch, 'intake.ledger.file', 'intake-ledger.tsv')
  }
}

// The schema gate every ordinary command takes before any command-specific judgment (schema 4 only since 0.12.0;
// slice 1). This runtime carries no v1 or v2 reader: judging older bytes with v3 rules is a false
// green in miniature (a v2 card satisfies every v3 required key while its whole state machinery
// stays invisible), so a non-v4 mine gets ONE answer — which migration path — and no verdict about
// anything else. `validate` carries its own richer copy of this gate (stable prob codes, JSON);
// `version`/`lang`/`locale`/`interview` are exempt by design: the identity commands read no mine
// at all (`interview` prints init's questionnaire, which is asked BEFORE a mine exists to declare
// a version). `upgrade` used to be exempt too — the migrator had to look at the mine it migrates —
// and retired with the migrator in 0.6.15 (pinned: v0.6.14, commit ccdd8f8).
// Returns 0 to proceed, or the exit code to return after the printed refusal.
// ONE READING OF THE VERSION FIELD (Codex P4 review R1/R2): a canonical integer — digits, no sign, no
// leading zero — compared as a number, against the RUNTIME's own schema. `03` used to pass the
// digit test and then miss the string rungs '3' and '2', so a v3 mine spelled 03 was searched with
// protocol 1; and the ceiling came from the mine's .weavedoc/schema, so a mine whose schema file said
// 5 was read as a future format this runtime has never seen (and one saying 3 refused a v4 mine). The
// schema file customises fields; it never says which formats this code reads.
export const RUNTIME_SCHEMA = 4
export const CANON_INT = /^(0|[1-9][0-9]*)$/
export function versionGate (m, errln) {
  const pv = (fmLoad(m.project).get('version') ?? '').trim()
  const cv = (m.cfg.flat.get('version') ?? '').trim()
  const refuse = lines => { for (const l of lines) errln(l); return 2 }
  const bad = ledgerNameFaults(m)
  if (bad.length) return refuse(bad.map(([k, v]) => `weavedoc: .weavedoc/schema ${k} '${v}' is not one file name — a ledger lives in its folder under one name (no '/', '\\', ':', '.' or '..'); restore the shipped value. Nothing was read`))
  if (!CANON_INT.test(pv) || !CANON_INT.test(cv)) {
    return refuse([`weavedoc: mine schema version unreadable (project.md '${pv}' · config.yaml '${cv}') — the version field is the negotiation handle, a canonical integer (digits, no sign, no leading zero); run 'node .weavedoc/bin/weavedoc.mjs validate' for the full diagnostic`])
  }
  if (pv !== cv) {
    return refuse([`weavedoc: project.md (v${pv}) and config.yaml (v${cv}) disagree about the mine's schema version — two records of one fact must agree; set both to the version the mine's artifacts actually are`])
  }
  const n = Number(pv)
  if (n > RUNTIME_SCHEMA) {
    return refuse([`weavedoc: this mine declares schema v${pv}, newer than this runtime reads (≤${RUNTIME_SCHEMA}) — upgrade the runtime bundle, never guess at a future format`])
  }
  // BELOW-FLOOR IS NUMERIC, not an enumeration. The ladder used to test pv === '1' and '2' only,
  // so a `version: 0` mine fell through BOTH rungs into full v3 judgment — the false green in
  // miniature this gate exists to prevent, measured by a cold review (v3 rules judged a v0 mine
  // and printed verdicts about it). The executable spec (artifact-contracts.mjs) always said
  // below-floor-and-not-2 routes to the v1 bridge first; production now matches it.
  // SCHEMA 3 (0.12.0, current-truth plan §6): this runtime answers and writes schema 4 only — a v3 card
  // carries its quote in its body and its value may be any of several, so no v3 reading is a current
  // fact. A v3 mine is refused toward THIS runtime's own migrator (never toward a pinned bridge: the
  // bridges below stop at v3); `migrate`, `validate` and `version` take no gate and still run on it.
  if (n === 3) {
    return refuse([
      'weavedoc: this mine is schema v3 and this runtime reads schema 4 (current truths) only — nothing was read.',
      "  move it with this runtime: 'node .weavedoc/bin/weavedoc.mjs migrate v4 --check' (writes nothing; says what moves, what carries, what blocks),",
      "  then 'migrate v4 --apply [--backup-to <dir>]' (backed up first; an interrupted run resumes with --apply, '--rollback' restores the v3 bytes),",
      "  then the semantic cleanup: 'migrate v4 --worklist' and weavedoc-map (FORMATS.md \"Moving a mine\")."
    ])
  }
  if (n === 2) {
    return refuse([
      'weavedoc: this mine is schema v2 and this runtime reads schema 4 only.',
      '  migrate with the pinned bridge runtime v0.6.14 (commit ccdd8f8) — the last bundle carrying the v2→v3 migrator — to reach v3, then this runtime\'s \'migrate v4\'; nothing here has judged the v2 contents.'
    ])
  }
  if (n < 2) {
    return refuse([
      `weavedoc: this mine declares schema v${pv} and this runtime carries no reader below v4.`,
      "  migrate with the pinned bridge runtime v0.5.21 (commit a1c3687): run its 'weavedoc upgrade' to reach v2,",
      '  then the pinned v0.6.14 bridge (commit ccdd8f8) — the last bundle carrying the v2→v3 migrator — to reach v3,',
      "  then this runtime's 'migrate v4'."
    ])
  }
  if (n !== RUNTIME_SCHEMA) return refuse([`weavedoc: this mine declares schema v${pv}, which this runtime (schema ${RUNTIME_SCHEMA}) does not read`])
  return 0
}

const lsOr = d => { try { return readdirSync(d) } catch { return [] } }

// C-collation order, which is BYTE order — and not JS `.sort()`, which is UTF-16 code-unit order.
// The two agree across the whole BMP and disagree above it: an emoji sorts by its surrogate pair
// under `.sort()` and by its UTF-8 bytes under the shell. The bash side pins `LC_ALL=C` on the globs
// that produce these lists (see material_ids), so this is the order it is pinned to.
const bytewise = (a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'))
// `[ -f ]` and `[ -d ]`, spelled once. "Exists" is not either of them, and the difference decides
// which refusal a caller prints — and whether a readFileSync throws instead of returning.
const isDirAt = p => { try { return statSync(p).isDirectory() } catch { return false } }
const isFileAt = p => { try { return statSync(p).isFile() } catch { return false } }

// One folder name per line, in the order the filesystem gives — the bash side globs, which sorts,
// so these are sorted to match.
export function materialIds (m) {
  // The intake ledger is a machine-owned FILE that lives in materials/, so the directory filter
  // normally settles it. The one collision is a DIRECTORY wearing its name — and there the honest
  // answer is that this is a broken ledger, not a material with no converted.md. Excluded by name
  // so the mine gets ONE true sentence (MAT-INTAKE-LEDGER: the ledger cannot be read) instead of
  // that sentence plus a fabricated material the user never created.
  // The NAME is judged before the stat (ISSUE-12): a stat on a name that is really a path asks about
  // some other folder. validate names what this leaves out (oddEntries).
  const ledger = m.intakeFile()
  return lsOr(m.materials).filter(n => n !== ledger && isOneName(n) && isDirAt(join(m.materials, n))).sort(bytewise)
}

export function docIds (m) {
  return lsOr(m.documents).filter(n => isOneName(n) && isDirAt(join(m.documents, n))).sort(bytewise)
}

// The entries of a folder the populations above refuse by name — for validate to say so.
export const oddEntries = dir => lsOr(dir).filter(n => !isOneName(n)).sort(bytewise)

// Truth files are t<digits>.md ONLY: index.md, tree.md, verify.md and changelog.md live in the same
// folder and are never truths.
export function truthFiles (m) {
  return lsOr(m.truths).filter(n => /^t[0-9]+\.md$/.test(n)).sort(bytewise).map(n => join(m.truths, n))
}

// One resolver for every reference field, so `t5` cannot resolve in one place and dangle in another.
// An id that is not one name (`../x`, `a/b`) resolves to nothing here and in every resolver below.
// The leniency is safe only because filenames are canonical: with one spelling per number on disk,
// `t5` names exactly one file.
// `-f`, not "exists": a DIRECTORY named t002.md is not a truth file, and treating it as one moved
// the refusal from "no truth file for t002" to "cannot digest t002" — same rejection, wrong reason.
export function tfileFor (m, id) {
  if (!isOneName(id)) return null
  const direct = join(m.truths, `${id}.md`)
  if (isFileAt(direct)) return direct
  if (!id.startsWith('t')) return null
  const n = canonId(id)
  if (!n) return null
  const p = join(m.truths, `${n}.md`)
  return isFileAt(p) ? p : null
}

export function mdirFor (m, id) {
  if (!isOneName(id)) return null
  const direct = join(m.materials, id)
  try { if (statSync(direct).isDirectory()) return direct } catch { /* fall through */ }
  if (!id.startsWith('m')) return null
  const n = canonId(id)
  if (!n) return null
  const p = join(m.materials, n)
  try { return statSync(p).isDirectory() ? p : null } catch { return null }
}

// A unit's digest BY KIND, so "what was verified" has one spelling per kind and callers never pick.
// null when the id names no file — attest turns that into a refusal rather than a row.
export function unitDigest (m, cid) {
  if (!isOneName(cid)) return null
  if (cid.startsWith('m')) {
    const f = join(m.materials, cid, 'converted.md')
    return isFileAt(f) ? matDigest(f) : null
  }
  if (cid.startsWith('t')) {
    const f = tfileFor(m, cid)
    return f === null ? null : truthDigest(f)
  }
  return null
}

export function fm (file, key) {
  return fmLoad(file).get(key) ?? ''
}

export function mtitle (m, id) {
  if (!isOneName(id)) return ''
  const f = join(m.materials, id, 'converted.md')
  return existsSync(f) ? fm(f, 'title') : ''
}

// A directory WINS over the single file, for both artifacts and in both resolvers — draft/ and
// final/ resolve the same way or a multi-file document seals against one shape and consecrates
// against the other. null when neither exists.
export function docDraftPath (m, id) {
  if (!isOneName(id)) return null
  if (isDirAt(join(m.documents, id, 'draft'))) return join(m.documents, id, 'draft')
  if (isFileAt(join(m.documents, id, 'draft.md'))) return join(m.documents, id, 'draft.md')
  return null
}

export function docFinalPath (m, id) {
  if (!isOneName(id)) return null
  if (isDirAt(join(m.documents, id, 'final'))) return join(m.documents, id, 'final')
  if (isFileAt(join(m.documents, id, 'final.md'))) return join(m.documents, id, 'final.md')
  return null
}

// sha256 over the GROUND a review's verdict rests on: every cited truth (whole file) plus the
// source material behind it (mat_digest, so the `used` stamp that lands at consecration cannot
// stale the review that consecrated it), plus config and schema.
//
// Manifest rule, kept exactly: repo-relative `path\0sha256\n` per entry, sorted bytewise, re-hashed.
// The ids come through listField and NOT a bare split, because `cited_truths: ["t001"]` is legal
// spelling and dropping the quoted ids silently excluded those truths from the manifest — a cited
// truth could then move without staling the review.
export function contextDigest (m, id) {
  const lines = []
  const seen = new Set()
  // The bash loop is `for t in $cited` — an UNQUOTED expansion, so the list is re-split on
  // whitespace after listField has already split it on commas. Reproduced, not tidied: an entry
  // holding a space becomes two ids there, and the port must resolve the same set.
  const cited = listField(fm(join(m.documents, id, 'plan.md'), 'cited_truths'))
    .join('\n').split(/[ \t\n]+/).filter(x => x !== '')
  for (const t of cited) {
    const tf = tfileFor(m, t)
    if (tf === null) continue
    lines.push(`truths/${basename(tf)}\0${truthDigest(tf)}\n`)
    const src = canonId(fm(tf, 'source'))
    if (src === null) continue
    const cm = join(m.materials, src, 'converted.md')
    if (!isFileAt(cm) || seen.has(src)) continue
    seen.add(src)
    lines.push(`materials/${src}/converted.md\0${matDigest(cm)}\n`)
  }
  const sha = p => createHash('sha256').update(readFileSync(p)).digest('hex')
  if (isFileAt(m.config)) lines.push(`.weavedoc/config.yaml\0${sha(m.config)}\n`)
  if (isFileAt(m.schemaPath)) lines.push(`.weavedoc/schema\0${sha(m.schemaPath)}\n`)
  // LC_ALL=C sort: bytewise, over lines that contain a NUL. Compared as bytes for that reason.
  lines.sort((a, b) => Buffer.compare(Buffer.from(a, 'latin1'), Buffer.from(b, 'latin1')))
  return createHash('sha256').update(Buffer.from(lines.join(''), 'latin1')).digest('hex')
}

// Every file under a directory, recursively, in readdir order — the traversal `grep -r` performs.
export function walkFiles (dir) {
  const out = []
  const rec = d => {
    let ents
    try { ents = readdirSync(d, { withFileTypes: true }) } catch { return }
    for (const e of ents) {
      const p = join(d, e.name)
      if (e.isDirectory()) rec(p)
      else if (e.isFile()) out.push(p)
    }
  }
  rec(dir)
  return out
}

export { basename }
