// Fragments of a material's converted.md — the units a search returns and a citation names
// (RAG mine plan §4.2, contract fixed in P1). COMPUTED from the file every time, never stored.
//
// A fragment is cut by the PROGRAM along the body's own structure: the heading path it sits under,
// a paragraph (a run of non-blank lines), one table row with its header rows as context, one code
// fence, one note block. A paragraph longer than FRAG_CAP bytes is cut at line boundaries. Nothing
// is merged, summarised or rewritten: the quote is the lines themselves, so a fragment is evidence
// in the same sense a card body is.
//
// Address — what a citation binds, independent of any ranking or row number:
//   material · rev (matDigest of converted.md: status line and CR excluded, the intake copy digest)
//   · path (the heading names, keyed by pathKey) · occ (the n-th fragment with this exact text under
//   this path) · fhash (sha256 of the exact quote) · lines (physical line range, display only).
// Two hashes, two questions. fhash is the exact bytes (is this the same fragment?); quoteHash is the
// seal's whitespace-folded domain (does this fragment say the quoted words?). A normalised hash alone
// is never identity: the same sentence under another heading, or a second time under the same one,
// is a different fragment — that is what path and occ are for.
//
// A citation whose rev no longer matches is NOT re-bound to a new position automatically:
// resolveAddress reports it `moved` (same text, exactly one match in the same path) or `gone`/
// `ambiguous`. Keeping an exclusion alive across such a move is current-effect.mjs's rule, not this
// file's.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { wsnorm } from './core.mjs'
import { scanMarkdown } from './markdown-scan.mjs'
import { join } from './mine.mjs'
import { fmLoad } from './read.mjs'
import { matDigest } from './verify.mjs'

export const CHUNKER = 'frag-1'
export const FRAG_CAP = 1600
export const ANSWER_BASES = ['fragments', 'truths']

const sha = s => createHash('sha256').update(Buffer.from(s, 'utf8')).digest('hex')
const dec = s => Buffer.from(s, 'latin1').toString('utf8')
export const fragHash = quote => sha(quote).slice(0, 16)
export const quoteHash = quote => sha(wsnorm(quote)).slice(0, 16)
export const pathKey = path => sha(path.join('\u0000')).slice(0, 8)

const NOTE = /^[ \t]{0,3}>[ \t]*\[(note|machine-note)\]/
const CONT = /^[ \t]{0,3}>/
const TROW = /^[ \t]*\|/
const TSEP = /^[ \t]*\|?[ \t]*:?-{3,}:?[ \t]*(\|[ \t]*:?-{3,}:?[ \t]*)*\|?[ \t]*$/

// Cut a converted.md (Buffer or utf8 string) into fragments. `material` is copied onto each.
// Returns { fragments, lineClass } — lineClass[n] says what physical line n became, so coverage is
// checkable: every body line is a fragment line, a table's context line, a heading, a blank, a
// comment-only line or frontmatter. Nothing else exists.
export function cutFragments (input, material = '') {
  const src = Buffer.isBuffer(input) ? input.toString('latin1') : Buffer.from(input, 'utf8').toString('latin1')
  const doc = scanMarkdown(src, { frontmatter: true })
  const lineClass = new Map()
  const out = []
  const path = []
  let block = null

  const emit = (lines, kind, ctx) => {
    const quote = lines.map(l => dec(l.raw)).join('\n')
    out.push({
      material,
      path: [...path],
      pathKey: pathKey(path),
      lines: [lines[0].number, lines[lines.length - 1].number],
      kind,
      ctx,
      quote,
      fhash: fragHash(quote),
      occ: 0,
      evidence: kind !== 'note' && kind !== 'machine-note',
      machineProposed: quote.includes('[기계 제안값]')
    })
    for (const l of lines) lineClass.set(l.number, 'fragment')
  }
  const capped = (lines, kind) => {
    let cur = []; let bytes = 0
    for (const l of lines) {
      const b = Buffer.byteLength(dec(l.raw), 'utf8') + 1
      if (cur.length > 0 && bytes + b > FRAG_CAP) { emit(cur, kind, null); cur = []; bytes = 0 }
      cur.push(l); bytes += b
    }
    if (cur.length > 0) emit(cur, kind, null)
  }
  const flush = () => {
    if (block === null) return
    const { lines, kind } = block
    block = null
    if (kind === 'text' && lines.length >= 2 && lines.every(l => TROW.test(l.raw)) && TSEP.test(lines[1].raw)) {
      if (lines.length === 2) { emit(lines, 'table', null); return }
      const ctx = lines.slice(0, 2).map(l => dec(l.raw)).join('\n')
      for (const l of lines.slice(0, 2)) lineClass.set(l.number, 'context')
      for (const row of lines.slice(2)) emit([row], 'table-row', ctx)
      return
    }
    capped(lines, kind)
  }

  for (const line of doc.lines) {
    if (line.context === 'frontmatter') { flush(); lineClass.set(line.number, 'frontmatter'); continue }
    if (line.context === 'fence-open' || line.context === 'fence-body' || line.context === 'fence-close') {
      if (line.context === 'fence-open' || block === null || block.kind !== 'code') { flush(); block = { kind: 'code', lines: [] } }
      block.lines.push(line)
      if (line.context === 'fence-close') flush()
      continue
    }
    if (line.heading !== null) {
      flush()
      const lv = line.heading.level
      path.length = lv - 1
      for (let i = 0; i < lv - 1; i++) if (path[i] === undefined) path[i] = ''
      path[lv - 1] = dec(line.heading.name)
      lineClass.set(line.number, 'heading')
      continue
    }
    if (line.raw.trim() === '') { flush(); lineClass.set(line.number, 'blank'); continue }
    if (line.live.trim() === '') { flush(); lineClass.set(line.number, 'comment'); continue }
    const note = NOTE.exec(line.raw)
    const kind = note !== null ? note[1] : (block !== null && block.kind !== 'text' && block.kind !== 'code' && CONT.test(line.raw) ? block.kind : 'text')
    if (block !== null && block.kind !== kind) flush()
    if (block === null) block = { kind, lines: [] }
    block.lines.push(line)
  }
  flush()

  const occ = new Map()
  for (const f of out) { const k = `${f.pathKey}:${f.fhash}`; occ.set(k, (occ.get(k) ?? 0) + 1); f.occ = occ.get(k) }
  return { fragments: out, lineClass, lineCount: doc.lines.length }
}

// Every physical line of the file must be accounted for; the lines that are not, by number.
export function uncoveredLines (cut) {
  const miss = []
  for (let n = 1; n <= cut.lineCount; n++) if (!cut.lineClass.has(n)) miss.push(n)
  return miss
}

// One material as it is on disk now. null when converted.md cannot be read.
export function materialFragments (m, mid) {
  const file = join(m.materials, mid, 'converted.md')
  if (!existsSync(file)) return null
  let bytes
  try { bytes = readFileSync(file) } catch { return null }
  const rev = matDigest(file)
  if (rev === null) return null
  const cut = cutFragments(bytes, mid)
  for (const f of cut.fragments) f.rev = rev
  return { material: mid, rev, file, fragments: cut.fragments, cut }
}

// The answer basis a material declares. Absent → `truths`: every material older than this field
// answers only through its cards, because nothing records which of its lines were already ruled
// out. An unreadable or unknown value also reads `truths` — the closed direction; validate names it.
export function answerBasis (m, mid) {
  const f = join(m.materials, mid, 'converted.md')
  if (!existsSync(f)) return 'truths'
  return fmLoad(f).get('answer_basis') === 'fragments' ? 'fragments' : 'truths'
}

// Citation form: mNNN@<rev8>:L<a>[-<b>]#<fhash8> — the line range is for the reader, rev + fhash are what resolve.
export const displayAddress = f => `${f.material}@${f.rev.slice(0, 8)}:L${f.lines[0]}${f.lines[1] !== f.lines[0] ? `-${f.lines[1]}` : ''}#${f.fhash.slice(0, 8)}`
export const DISPLAY_RE = /^(m[0-9]+)@([0-9a-f]{8,64}):L([0-9]+)(?:-([0-9]+))?#([0-9a-f]{8,16})$/
export const addressOf = f => ({ material: f.material, rev: f.rev, pathKey: f.pathKey, occ: f.occ, fhash: f.fhash, lines: f.lines })

// exact    — same rev, the fragment is where the address says.
// moved    — another rev; exactly one fragment under the same path carries the same bytes.
// gone     — no fragment under that path carries those bytes any more.
// ambiguous— more than one does; nothing is chosen.
export function resolveAddress (addr, mat) {
  const revMatch = mat.rev === addr.rev || mat.rev.startsWith(addr.rev)
  if (revMatch) {
    const f = mat.fragments.find(x => x.pathKey === addr.pathKey && x.occ === addr.occ && x.fhash === addr.fhash)
    if (f) return { state: 'exact', fragment: f }
  }
  const same = mat.fragments.filter(x => x.pathKey === addr.pathKey && x.fhash === addr.fhash)
  if (same.length === 1) return { state: revMatch ? 'exact' : 'moved', fragment: same[0] }
  return { state: same.length === 0 ? 'gone' : 'ambiguous', fragment: null, count: same.length }
}

// Where a quote sits inside a fragment, as UTF-8 byte offsets of the fragment's quote, matched in
// the seal's whitespace-folded domain (a re-wrapped quote is the same quote). null when absent.
export function spanOf (fragQuote, quote) {
  const want = wsnorm(quote)
  if (want === '') return null
  let norm = ''; const map = []
  let ws = false
  for (let i = 0; i < fragQuote.length; i++) {
    const c = fragQuote[i]
    if (/[ \t\n\v\f\r]/.test(c)) { ws = true; continue }
    if (ws && norm !== '') { norm += ' '; map.push(i) }
    ws = false
    norm += c; map.push(i)
  }
  const at = norm.indexOf(want)
  if (at < 0) return null
  const s = map[at]; const e = map[at + want.length - 1] + 1
  return [Buffer.byteLength(fragQuote.slice(0, s), 'utf8'), Buffer.byteLength(fragQuote.slice(0, e), 'utf8')]
}
export const sliceSpan = (fragQuote, [a, b]) => Buffer.from(fragQuote, 'utf8').subarray(a, b).toString('utf8')
