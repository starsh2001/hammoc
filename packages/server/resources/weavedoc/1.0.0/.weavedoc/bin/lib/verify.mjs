// WeaveDoc foundations — the verification substrate: ledger rows and digests.
//
// Everything here is BYTE work. A digest is the spelling of "which bytes were verified", and every
// verification verdict downstream rides on the number, so these read files as buffers and never as
// decoded text: decoding and re-encoding would silently rewrite any byte that is not valid UTF-8.
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { canonId, isFence } from './core.mjs'

const sha256 = buf => createHash('sha256').update(buf).digest('hex')
const readBytes = p => { try { return readFileSync(p) } catch { return null } }

// ---- ledger -------------------------------------------------------------------------------
// ONE structural row filter for the verification sidecar. The same six-column format validate
// enforces decides what EVERY reader consumes — scope once read any >=3-column row while validate
// demanded six, so a truncated attest row counted digest-bound in one command and blocked the mine
// in the other. Verdict WORDS are deliberately NOT judged here; structure is. scope quarantines
// unknown verdicts visibly, and that is a different job from this one.
function realDate (s) {
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(s)) return false
  const y = +s.slice(0, 4); const m = +s.slice(5, 7); const dd = +s.slice(8, 10)
  if (m < 1 || m > 12 || dd < 1) return false
  let ml = +'312831303130313130313031'.substr((m - 1) * 2, 2)
  if (m === 2 && (y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0))) ml = 29
  return dd <= ml
}

// A field may not carry a control byte. TAB cannot reach here (it is the separator) but CR and LF
// can — a `standard` column holding one splits or corrupts the row for the next reader, which is
// how the same fact ended up spelled two ways on two surfaces before. Not a display concern: this
// is the structure test, so it fails the row.
// EXPORTED because the intake ledger is a TSV under the same rule, and a second spelling of "what
// a TSV field may hold" is how one ledger comes to accept a byte the other rejects.
const CTL = /[\x00-\x08\x0a-\x1f\x7f]/  // eslint-disable-line no-control-regex
export const fieldHasControlByte = s => CTL.test(s)

export function rowOk (f) {
  return f.length === 6 &&
    (f[1] === '-' || /^[0-9a-f]{64}$/.test(f[1])) &&
    (f[3] === '-' || /^[0-9]+$/.test(f[3])) &&
    f[4] !== '' && realDate(f[5]) &&
    !f.some(x => CTL.test(x))
}

// THE ledger reader — one for every consumer (§11 decision 2026-08-05). Before this there were
// three, and they disagreed about the same bytes: `scope` stripped a trailing CR and `validate`
// kept it (so a git-autocrlf checkout read as *nothing unverified* to one and LEDGER-MALFORMED to
// the other), and `scope` READ a final line with no newline while `validate` discarded it — which
// is exactly the shape an interrupted `attest` leaves behind.
//
// Rules, all decided rather than inherited:
//   - a trailing CRLF is a line ending like any other; autocrlf is the normal state of a Windows
//     working tree, so refusing it would block mines nobody broke
//   - a NON-EMPTY final line with no terminator is MALFORMED, never skipped: dropping it silently
//     is how a half-written verification row disappears instead of raising an alarm
//   - ABSENT and UNREADABLE are different states (v0.5.1, external review P0-2). Folding a read
//     failure into "no ledger" is the reader-side twin of the attest fallback that deleted history:
//     a chmod-000 sidecar whose last verdict was `failed` read as a mine with nothing owed, and
//     the v1 fallbacks opened over it. A file that EXISTS but cannot be read as bytes — permission
//     fault, or a directory wearing the ledger's name — is evidence in an unknown state, and
//     unknown evidence is not absence.
// -> {state: 'absent'|'unreadable'|'ok', code, lines: [{raw, terminated}]}
export function ledgerRead (file) {
  let b
  try {
    b = readFileSync(file)
  } catch (e) {
    return { state: e.code === 'ENOENT' ? 'absent' : 'unreadable', code: e.code ?? 'unknown', lines: [] }
  }
  const parts = b.toString('latin1').split('\n')
  const dangling = parts[parts.length - 1] !== ''
  if (!dangling) parts.pop()
  return {
    state: 'ok',
    code: '',
    lines: parts.map((x, i) => ({
      raw: x.endsWith('\r') ? x.slice(0, -1) : x,
      terminated: !(dangling && i === parts.length - 1)
    }))
  }
}

// Truly-empty lines and comments skip; a line holding ONLY whitespace does not (v0.5.1 cold
// review): validate never skipped those — a lone TAB parsed as an empty-id row and blocked — while
// this predicate absorbed them, so the split the shared parser ended came back one predicate down.
// A whitespace-bearing line now parses like any other and fails like any other.
const isSkippable = raw => raw === '' || raw.startsWith('#')

// THE evidence index. `LAST row per id wins` is the published contract (FORMATS.md), and this is
// the whole of it — including what happens when that last row is unreadable.
//
//   last row of an id is well-formed  -> it wins, whatever came before it
//   last row of an id is MALFORMED    -> the id is QUARANTINED: no evidence at all, not even the
//                                        earlier valid row, and not the v1 frontmatter fallback
//   a malformed row with a later valid one -> the valid row wins (the row is still reported)
//
// The quarantine rule is the point. Reading "last VALID row wins" instead means a verification that
// broke WHILE BEING WRITTEN resurrects the previous `verified`, and scope then describes a state
// the mine is not in. Unreadable evidence is not old evidence; it is no evidence — the same ruling
// already applied to unreadable VERDICTS (2026-08-04), extended to unreadable STRUCTURE.
// -> {state, code, win: Map<id,fields>, quarantined: Set<id>, malformed: Set<id>, headless: number}
//
// `headless` rows — a first column that is EMPTY (a leading tab, a truncated write) — cannot be
// attributed to any id, which is precisely what makes them dangerous: the row that vanished could
// have been anyone's, including the `failed` verdict that was someone's latest. So a headless
// count above zero, like an unreadable file, means NO fallback may open anywhere (the consumers
// enforce that; this function reports the number, and v0.5.0 shipped it as a counter nobody read —
// the external review's P0-1b walked straight through that hole).
//
// PARAMETERISED over the row filter and the recognised third-column words, because the INTAKE
// ledger (materials/intake-ledger.tsv) is the same kind of file under the same rules — append-only,
// last-row-wins, quarantine on an unreadable last row — and every rule above was won one review at
// a time. A hand-copy for the second ledger would be those rules drifting apart file by file, which
// is the class this runtime keeps a name for. What differs between the two ledgers is exactly two
// things, and they are the two arguments.
export function indexLedger (file, rowFilter, knownWords) {
  const r = ledgerRead(file)
  const win = new Map(); const quarantined = new Set(); const malformed = new Set()
  const oddWords = new Map()
  let headless = 0
  for (const { raw, terminated } of r.lines) {
    // A comment or blank is skippable only when INTACT (review #6): a '#' line with no terminator
    // is a torn write in the machine-owned file. It cannot be evidence — no row starts with '#' —
    // but validate blocks on it, and a reader that shrugged here while validate blocked was the
    // two-readers split again. So it counts as file-level damage, the id-less kind.
    if (isSkippable(raw)) { if (!terminated && raw !== '') headless++; continue }
    const f = raw.split('\t')
    // Keyed CANONICALLY (v0.5.1 cold review): validate accepts a row whose id is a legal lenient
    // spelling (`t1` canonicalizes to t001), and keying by raw bytes here meant that row could
    // never match its on-disk unit — validate green, scope silently demoting the evidence, which is
    // the two-readers split in its keying. One parser means one id space.
    const id = canonId(f[0]) ?? f[0]
    // EVERY row's verdict word is recorded, not just the winner's (v0.5.2, external review P1-2):
    // scope judged only the winning row, so a superseded typo'd verdict — which validate blocks —
    // was invisible there, and "named in one, blocked in the other" split on the history axis.
    // Recording is not quarantining: a later valid row still wins (the repaired-ledger rule), but
    // the odd word is CARRIED so every consumer can name it.
    if (f.length >= 3 && !knownWords.includes(f[2])) {
      // EVERY odd word per id, not just the first (review #7): validate names each bad row, so
      // scope showing one word for an id carrying two was the two-readers split on the count axis.
      if (!oddWords.has(id)) oddWords.set(id, new Set())
      oddWords.get(id).add(f[2])
    }
    // ATTRIBUTION PRECEDES STRUCTURE (v0.5.2 cold-review round). This test sat on the
    // failed-structure path only, so a row with SIX well-formed columns and an EMPTY first one
    // walked past it, passed rowOk (which never looks at f[0]) and WON under the key '' — a
    // "winner" belonging to nobody, counted, displayed with a dangling empty id, while the
    // headless-void contract ("an id-less row could be ANY unit's latest verdict") stood written
    // one screen up. An id column emptied by an editor is exactly as unattributable as a
    // truncated one; how many columns survived beside it changes nothing.
    if (f[0] === '') { headless++; continue }   // no id to attribute the damage to — file-level
    if (rowFilter(f) && terminated) {
      win.set(id, f)
      quarantined.delete(id)          // a later good row rehabilitates the id
      continue
    }
    malformed.add(id)
    win.delete(id)
    quarantined.add(id)
  }
  return { state: r.state, code: r.code, win, quarantined, malformed, headless, oddWords }
}

// The VERIFY lane's binding of the reader above: the six-column verification row, and the three
// words a verdict column may hold.
export const LEDGER_VERDICTS = ['verified', 'failed', 'legacy-unbound']
export const ledgerIndex = file => indexLedger(file, rowOk, LEDGER_VERDICTS)
export const isLedgerVerdict = w => LEDGER_VERDICTS.includes(w)

// THE reading of one index, shared by scope, status and search (ISSUE-12: search judged the winner
// alone, so a typo'd final verdict read `verified` and a headless row voided nothing there while
// scope and status voided the whole ledger). '' = alive; otherwise why NO unit may count.
export const ledgerDeadState = idx => idx.state === 'unreadable' ? 'unreadable' : idx.headless > 0 ? 'headless-rows' : ''
// One unit's standing: the dead state, `malformed` (its last row is unreadable — quarantined), `none`,
// `odd-verdict` (its WINNING word is outside the enum), or the verdict word with its digest. Only the
// winner's word decides: oddWords is history, and an id a later good row repaired stays repaired.
export function ledgerUnitState (idx, id) {
  const dead = ledgerDeadState(idx)
  if (dead) return { state: dead }
  const row = idx.win.get(id)
  if (!row) return { state: idx.quarantined.has(id) ? 'malformed' : 'none' }
  if (!isLedgerVerdict(row[2])) return { state: 'odd-verdict', word: row[2] }
  return { state: row[2], digest: row[1], standard: row[4] }
}

// -> "id\tdigest\tverdict\tstandard" per unit, sorted. Quarantined ids are ABSENT by construction.
// The `-Of` form takes an ALREADY-BUILT index so a consumer holding one (scope) derives every view
// from a single read — four ledgerIndex calls on one file were four chances for a concurrent
// append to hand the same command two generations of the same bytes (review #6). File-taking
// wrappers stay for one-shot callers; both spellings share one body.
export const ledgerRowsOf = idx => [...idx.win.entries()]
  .map(([id, f]) => `${id}\t${f[1]}\t${f[2]}\t${f[4]}`)
  .sort()
export function ledgerRows (file) {
  // The CANONICAL key leads the emitted line, not the raw column — consumers match these ids
  // against on-disk units, and disk ids are canonical.
  return ledgerRowsOf(ledgerIndex(file))
}

// RETIRED (review #6): ledgerRowsBadstruct and ledgerQuarantined lived here — each wrapped its own
// ledgerIndex(file) call, and their only consumer was scope, which was thereby reading the same
// ledger four times per run. scope holds one index now and reads `.malformed` / `.quarantined`
// off it directly; a wrapper whose whole body is a re-read earns its keep nowhere.

// ---- digests ------------------------------------------------------------------------------
// THE spelling of "what was verified": the truth file's raw bytes, untouched.
export function truthDigest (file) {
  const b = readBytes(file)
  return b === null ? null : sha256(b)
}

// The material's bytes MINUS its frontmatter `status:` line. `status` is the lifecycle axis —
// refine rewrites it at consecration, and a verification that died on a lifecycle stamp would
// re-fuse the two axes WD-COR-001 split. Only that ONE frontmatter line is excluded; a body line
// spelling `status:` is content and stays hashed.
//
// Line handling matches core.mjs splitLines (a trailing CR is not part of the line) and the filtered
// text is re-joined with \n, which is what the bash pipeline hands to sha256sum on Windows. See
// REWRITE_PLAN §4: bash's own answer here is platform-dependent, and this is the side that is not.
export function matDigest (file) {
  const b = readBytes(file)
  return b === null ? null : matDigestBytes(b)
}
// The same rule over bytes already in hand, for a reader that must hash the one state it read.
export function matDigestBytes (b) {
  const lines = b.toString('latin1').split('\n')
  if (lines.length && lines[lines.length - 1] === '') lines.pop()
  const out = []
  let infm = false
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].endsWith('\r') ? lines[i].slice(0, -1) : lines[i]
    if (i === 0 && isFence(line)) { infm = true; out.push(line); continue }
    if (infm && isFence(line)) { infm = false; out.push(line); continue }
    if (infm && /^status[ \t]*:/.test(line)) continue
    out.push(line)
  }
  const text = out.length ? out.join('\n') + '\n' : ''
  return sha256(Buffer.from(text, 'latin1'))
}

// A file OR a directory. Directory: a `relpath\0sha256\n` manifest, relpaths sorted bytewise and
// the manifest re-hashed — so adding, removing, renaming or editing any file under final/ changes
// the one digest.
export function artifactDigest (path) {
  let st
  try { st = statSync(path) } catch { return null }
  if (st.isFile()) return truthDigest(path)
  if (!st.isDirectory()) return null
  const rel = []
  const walk = (d, pre) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name)
      const r = pre ? `${pre}/${e.name}` : e.name
      if (e.isDirectory()) walk(p, r)
      else if (e.isFile()) rel.push([r, p])
    }
  }
  walk(path, '')
  rel.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  const parts = rel.map(([r, p]) => Buffer.concat([
    Buffer.from(r, 'latin1'), Buffer.from([0]), Buffer.from(sha256(readBytes(p)), 'latin1'), Buffer.from('\n', 'latin1')
  ]))
  return sha256(Buffer.concat(parts))
}
