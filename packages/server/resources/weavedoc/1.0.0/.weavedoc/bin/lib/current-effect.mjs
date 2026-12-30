// The CURRENT EFFECT a material's lines carry — one reader for every surface that hands a fragment
// out as evidence (RAG mine plan §5). A search score never decides any of this.
//
// Four sources, all already on disk, read here and nowhere else:
//   status: retracted       — the whole material grounds nothing (audit only).
//   corrects: [mNNN §x]     — another material displaces the named section of mNNN. A section that
//                             names exactly one heading subtree excludes that subtree; a reference with
//                             no section, or one that matches no heading or more than one, is NOT read
//                             as a whole-material retraction — the material is marked needs-check.
//   answer_basis            — absent/`truths`: the material answers only through its cards; its
//                             fragments are discovery/audit. `fragments`: they may answer directly.
//   [displaced] lines       — truths/verify.md ## Adjudications: a user ruling that put one quoted
//                             span of one fragment out of force. Bound to material · rev · path · occ
//                             · fragment hash · span, never to an attest, never to a verify round.
// A [released] line is the user lifting a displacement; a `rebinds:` field is a later [displaced]
// line taking over an earlier one whose address no longer resolves. Both are written only by
// `weavedoc displace`.
//
// Across a revision change a displacement keeps its force when its fragment's exact bytes occur
// exactly once under the same heading path — preservation of the exclusion, NOT re-binding of a
// citation. Anything else is `pending`: the fragments under that path stop answering until a new
// line rebinds or releases it.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { canonId, listField } from './core.mjs'
import { answerBasis, materialFragments, sliceSpan } from './fragments.mjs'
import { scanMarkdown, sectionNodes } from './markdown-scan.mjs'
import { fm, join, materialIds } from './mine.mjs'
import { fmv } from './read.mjs'
import { verifiedUnitsContract } from './verified-units.mjs'

const dec = s => Buffer.from(s, 'latin1').toString('utf8')
const sha = s => createHash('sha256').update(Buffer.from(s, 'utf8')).digest('hex')

export const DISPLACED_RE = /^- \[displaced\] (.+?) — (.+) \(displaced: (m[0-9]+) rev:([0-9a-f]{12}) path:([0-9a-f]{8}) occ:([1-9][0-9]*) frag:([0-9a-f]{16}) span:([0-9]+)-([0-9]+) quote:([0-9a-f]{16})(?: by:(t[0-9]+))?(?: conflict:(c[0-9]+))?(?: rebinds:([0-9a-f]{16}))?\) \(([0-9]{4}-[0-9]{2}-[0-9]{2}), run (map|[1-9][0-9]*)\) \(사용자: "([^"]+)"\)[ \t]*$/
export const RELEASED_RE = /^- \[released\] (.+?) — (.+) \(releases: ([0-9a-f]{16})\) \(([0-9]{4}-[0-9]{2}-[0-9]{2}), run (map|[1-9][0-9]*)\) \(사용자: "([^"]+)"\)[ \t]*$/
export const lineKey = d => sha(`${d.material} ${d.rev} ${d.path} ${d.occ} ${d.frag} ${d.span[0]}-${d.span[1]}`).slice(0, 16)

// truths/verify.md as the effect lanes see it: absent, not-run (created by a ruling before any
// verify), or a real run state. A not-run file grants no verification and is said as "none yet".
export function verifyFileState (m) {
  const f = join(m.truths, 'verify.md')
  if (!existsSync(f)) return { exists: false, notRun: true, status: '' }
  const status = fmv(f, 'status')
  return { exists: true, notRun: status === 'not-run', status }
}

// The ## Adjudications lines, live (comments and fences decided by the shared scanner).
// ONLY a verify.md that does not exist is "no rulings" (ISSUE-12). One that exists and cannot be
// read, a broken section contract, or a live [displaced]/[released] line OUTSIDE every Adjudications
// section (a misnamed heading, a line pasted into another section) is readable:false — a ruling
// nobody can place is not a ruling that is absent. `outside` names those lines. An existing file is
// readable only with AT LEAST ONE Adjudications section (several — one per round — are legal) and a
// scan with no damage: an unterminated frontmatter, comment or fence hides every line after it
// (validate's VERIFY-SECTION / HQ-UNTERMINATED-*), so the rulings were not read whole (review R1).
const EFFECT_LINE = /^- \[(displaced|released)\]/
export function adjudicationLines (m) {
  const f = join(m.truths, 'verify.md')
  let src
  try { src = readFileSync(f).toString('latin1') } catch (e) { return { readable: e.code === 'ENOENT', lines: [], outside: [] } }
  const contract = verifiedUnitsContract(m.sch)
  if (!contract.valid) return { readable: false, lines: [], outside: [] }
  const doc = scanMarkdown(src, { frontmatter: true })
  const secs = sectionNodes(doc, contract.boundaries[2], { boundaries: contract.boundaries }).filter(s => s.heading.level <= 2)
  const lines = []
  const inside = new Set()
  for (const s of secs) for (const l of s.lines) { inside.add(l.number); if (!l.context.startsWith('fence-')) lines.push({ number: l.number, text: dec(l.live).replace(/\r$/, '') }) }
  const liveOut = doc.lines.filter(l => !inside.has(l.number) && (l.context === 'live' || l.context === 'comment-mixed'))
  const outside = liveOut.filter(l => EFFECT_LINE.test(l.live)).map(l => l.number)
  const relOutside = liveOut.filter(l => RELATION_LINE.test(l.live)).map(l => l.number)
  return { readable: outside.length === 0 && secs.length > 0 && doc.diagnostics.length === 0, lines, sections: secs.length, outside, relOutside }
}

// A judged pair — a CONDITION of the current facts it names (schema 4 relations): read wherever a live
// line starts like one, so a line moved out of its section or bent out of shape is damage, never "none".
const RELATION_LINE = /^- \[(record|bind|scoped)\]/
// The judged pairs of `## Adjudications` (record · bind · scoped), parsed by their STRUCTURE only — the
// one reader the current-truth packets and validate share (Codex P3 re-review R4). A line is
// `- [<verdict>] <side> ↔ <side>[ ↔ …] — <issue>…`, a side a card id or `mNNN §<location>`, a bind
// carrying `(tighter: tNNN)` that is one of its sides. A side naming a card that is gone is history (a
// later replaced deleted it), not damage. Meaning is never judged here.
export function parseRelationLines (lines) {
  const relations = []; const malformed = []
  for (const { number, text } of lines) {
    if (!RELATION_LINE.test(text)) continue
    const bad = why => malformed.push({ line: number, why, text })
    const x = /^- \[(record|bind|scoped)\] (.+?) — (.+)$/.exec(text)
    if (!x) { bad("no ' — ' between the sides and the issue"); continue }
    const sides = x[2].split(' ↔ ').map(s => s.trim())
    if (sides.length < 2) { bad('fewer than two sides'); continue }
    const odd = sides.filter(s => !/^t[0-9]+$/.test(s) && !/^m[0-9]+ §.+$/.test(s))
    if (odd.length) { bad(`a side is neither a card id nor 'mNNN §<location>': ${odd.join(', ')}`); continue }
    const ids = sides.filter(s => /^t[0-9]+$/.test(s)).map(s => canonId(s) ?? s)
    // The control fields are the writer's TAIL, read from the line's end — never a "(tighter: …)" the
    // issue or the user's words quote (Codex P3 re-check, R4 writer compatibility). The grammar is the
    // VERDICT's, as cmd-adjudicate writes it: a bind is `<issue> (tighter: tNNN) (<date>, run <n>)[ (사용자:
    // "<said>")]`; a record or scoped has no tighter field — `<issue> (<date>, run <n>)[ (사용자: "…")]` —
    // so a "(tighter: …)" ending its issue is the issue's own text (byte-identical to a misplaced field,
    // which therefore cannot be told apart: Codex P3 re-check, R4 grammar per verdict). The shortest issue
    // whose remainder is exactly the tail wins. A line with no such tail (an older spelling) is all issue;
    // a bind still needs its tighter.
    const tail = x[1] === 'bind'
      ? /^(.*?) \(tighter: ([^)]*)\) \(([0-9]{4}-[0-9]{2}-[0-9]{2}), run ([0-9]+)\)(?: \(사용자: "(.*)"\))?$/.exec(x[3])
      : /^(.*?)() \(([0-9]{4}-[0-9]{2}-[0-9]{2}), run ([0-9]+)\)(?: \(사용자: "(.*)"\))?$/.exec(x[3])
    const issue = tail ? tail[1] : x[3]
    let tighter = null
    if (x[1] === 'bind') {
      if (!tail) { bad('a bind names no tighter side'); continue }
      tighter = canonId(tail[2].trim()) ?? tail[2].trim()
      if (!ids.includes(tighter)) { bad(`the tighter side ${tail[2].trim()} is not one of the pair's cards`); continue }
    }
    relations.push({ line: number, verdict: x[1], sides, ids, tighter, issue, said: tail?.[5] ?? null, rest: x[3] })
  }
  return { relations, malformed }
}

export function parseEffectLines (lines) {
  const displaced = []; const released = []; const malformed = []
  for (const { number, text } of lines) {
    if (/^- \[displaced\]/.test(text)) {
      const r = DISPLACED_RE.exec(text)
      if (!r) { malformed.push({ line: number, text }); continue }
      const d = { line: number, sides: r[1], issue: r[2], material: canonId(r[3]) ?? r[3], rev: r[4], path: r[5], occ: +r[6], frag: r[7], span: [+r[8], +r[9]], quote: r[10], by: r[11] ?? null, conflict: r[12] ?? null, rebinds: r[13] ?? null, date: r[14], run: r[15], said: r[16] }
      if (d.span[0] >= d.span[1]) { malformed.push({ line: number, text }); continue }
      d.key = lineKey(d)
      displaced.push(d)
    } else if (/^- \[released\]/.test(text)) {
      const r = RELEASED_RE.exec(text)
      if (!r) { malformed.push({ line: number, text }); continue }
      released.push({ line: number, sides: r[1], issue: r[2], key: r[3], date: r[4], run: r[5], said: r[6] })
    }
  }
  return { displaced, released, malformed }
}

// A section reference (a corrects entry's `§x`, a readset location) resolved on one material's heading
// paths: the heading subtrees it names, outermost only — one root is a section, none or several is not.
// Heading names are compared without inline emphasis (`**…**`, `__…__`, backticks), so
// `## **4.4 은지**` is section 4.4. Two tiers, the first that matches anything decides:
//   1. text — a heading whose name equals or starts with the reference (`§11. 1집 의상` picks that
//      heading even where another section is also numbered 11). Skipped for a bare number, where
//      "starts with" would also take `4인 컨셉` for `§4`.
//   2. number — `§4`, `4`, `4.` and `§4 <words>` are section 4; the words describe the part of it that
//      changed (0.12.2: real mines write references that way, and the number always picked the section
//      holding the cited part). A heading is section 4 when its name starts with `4` (after an optional
//      § or 제) and the next character is not another digit or a letter — `4.1`, `4.`, `4)`, `제4조` are
//      in it; `4인`, `1막`, `4.40` are not.
// One resolver for the truth model's corrections and readset's spans, so a section cannot mean two things.
const plainHeading = name => name.replace(/\*\*|__|`/g, '').trim()
export function resolveSection (sec, headPaths) {
  const s = sec.replace(/^§[ \t]*/, '').trim()
  if (s === '') return null
  const num = /^[0-9]+(?:\.[0-9]+)*/.exec(s)
  const rest = num ? s.slice(num[0].length) : null
  const tiers = []
  if (!num || (rest !== '' && rest !== '.')) tiers.push(name => { const n = plainHeading(name).replace(/^§[ \t]*/, ''); return n === s || n.startsWith(s) })
  if (num && (rest === '' || rest === '.' || /^\.?[ \t]/.test(rest))) {
    const re = new RegExp(`^(?:§[ \\t]*)?(?:제[ \\t]*)?${num[0].replace(/\./g, '\\.')}(?![0-9]|[A-Za-z]|(?![조항장절편관])[가-힣])`)
    tiers.push(name => re.test(plainHeading(name)))
  }
  for (const match of tiers) {
    const hits = new Set()
    for (const path of headPaths) { const i = path.findIndex(n => n && match(n)); if (i >= 0) hits.add(path.slice(0, i + 1).join('\u0000')) }
    const roots = [...hits].filter(k => ![...hits].some(o => o !== k && k.startsWith(o + '\u0000')))
    if (roots.length) return roots.map(r => r.split('\u0000'))
  }
  return []
}

export function loadEffects (m, { materials = null } = {}) {
  const adj = adjudicationLines(m)
  const parsed = parseEffectLines(adj.lines)
  const mats = new Map()
  const matOf = mid => { if (!mats.has(mid)) mats.set(mid, materials ? materials(mid) : materialFragments(m, mid)); return mats.get(mid) }

  // A release lifts the displacement lines BEFORE it with its key; a later [displaced] line on the same
  // span is a new ruling and stands (review R2). Line order is the order the rulings were applied.
  const releasedAfter = (d) => parsed.released.some(r => r.key === d.key && r.line > d.line)
  const rebound = new Set(parsed.displaced.filter(d => d.rebinds).map(d => d.rebinds))
  for (const d of parsed.displaced) {
    const mat = matOf(d.material)
    if (mat === null) { d.state = 'pending'; d.reason = 'material unreadable'; d.fragment = null; continue }
    const revMatch = mat.rev.startsWith(d.rev)
    let f = revMatch ? mat.fragments.find(x => x.pathKey === d.path && x.occ === d.occ && x.fhash === d.frag) : null
    let preserved = false
    if (!f) {
      const same = mat.fragments.filter(x => x.pathKey === d.path && x.fhash === d.frag)
      if (same.length === 1) { f = same[0]; preserved = !revMatch }
      else { d.state = 'pending'; d.reason = same.length === 0 ? 'the fragment changed or moved out of its section' : `${same.length} identical fragments in that section`; d.fragment = null }
    }
    if (f) {
      d.fragment = f; d.preserved = preserved; d.state = 'in-force'
      d.text = sliceSpan(f.quote, d.span)
    }
  }
  for (const d of parsed.displaced) {
    if (releasedAfter(d)) d.state = 'released'
    else if (d.state === 'pending' && rebound.has(d.key)) d.state = 'rebound'
  }

  // corrects, read from every live material's frontmatter.
  const corrections = new Map() // target mid → [{ by, section, scope: 'section'|'needs-check', headings? }]
  const retracted = new Set()
  for (const id of materialIds(m)) {
    const f = join(m.materials, id, 'converted.md')
    if (!existsSync(f)) continue
    if (fm(f, 'status') === 'retracted') { retracted.add(id); continue }
    for (const entry of listField(fm(f, 'corrects') || '')) {
      const r = /^(m[0-9]+)[ \t]*(.*)$/.exec(entry.trim())
      if (!r) continue
      const target = canonId(r[1]) ?? r[1]
      const sec = r[2].trim()
      const list = corrections.get(target) ?? []
      const mat = matOf(target)
      let scope = 'needs-check'; let heads = []
      if (sec !== '' && mat) {
        const roots = resolveSection(sec, mat.fragments.map(fr => fr.path))
        if (roots?.length === 1) { scope = 'section'; heads = roots[0] }
      }
      list.push({ by: id, section: sec, scope, heads })
      corrections.set(target, list)
    }
  }

  const pending = parsed.displaced.filter(d => d.state === 'pending')
  return { readable: adj.readable, outside: adj.outside, displaced: parsed.displaced, released: parsed.released, malformed: parsed.malformed, pending, corrections, retracted, materials: matOf }
}

// Whether the rulings were read whole: readable, and no effect line that failed to parse. Anything
// else means a displacement may exist that no reader can apply — the current effect is UNKNOWN, so
// no fragment answers and no propagation state is recorded from it (ISSUE-12).
export const effectsKnown = eff => eff.readable && eff.malformed.length === 0

// What one fragment may do as evidence now. `eligible` = it may ground a current-fact answer.
export function fragmentStatus (m, eff, f) {
  const labels = []
  const out = { eligible: true, basis: answerBasis(m, f.material), labels, displaced: [], correctedBy: [], needsCheck: false }
  if (!eff.readable) { out.eligible = false; labels.push('rulings unreadable — current effect unknown') } else if (eff.malformed.length > 0) { out.eligible = false; labels.push('a ruling line is malformed — current effect unknown') }
  if (eff.retracted.has(f.material)) { out.eligible = false; labels.push('retracted') }
  if (out.basis !== 'fragments') { out.eligible = false; labels.push('truth-only material') }
  if (!f.evidence) { out.eligible = false; labels.push(f.kind) }
  for (const c of eff.corrections.get(f.material) ?? []) {
    if (c.scope === 'section') {
      if (c.heads.every((h, i) => f.path[i] === h)) { out.eligible = false; out.correctedBy.push(c.by); labels.push(`corrected by ${c.by}`) }
    } else { out.needsCheck = true; out.eligible = false; labels.push(`correction scope unclear (${c.by}${c.section ? ` ${c.section}` : ''})`) }
  }
  for (const d of eff.displaced) {
    if (d.material !== f.material) continue
    if (d.state === 'in-force' && sameFragment(d.fragment, f)) {
      out.displaced.push({ key: d.key, text: d.text, by: d.by, said: d.said })
      if (d.text.replace(/\s+/g, ' ').trim() === f.quote.replace(/\s+/g, ' ').trim()) { out.eligible = false }
      labels.push(`displaced ${d.key}`)
    } else if (d.state === 'pending') {
      const mat = eff.materials(d.material)
      const pathLives = mat !== null && mat.fragments.some(x => x.pathKey === d.path)
      if (!pathLives || f.pathKey === d.path) { out.eligible = false; labels.push(`displacement pending ${d.key}`) }
    }
  }
  return out
}


// Fragments are values, not objects: two cuts of the same bytes are the same fragment.
export const sameFragment = (a, b) => a != null && b != null && a.material === b.material && a.pathKey === b.pathKey && a.occ === b.occ && a.fhash === b.fhash
