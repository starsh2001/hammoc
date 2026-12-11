// weavedoc adjudicate <verdicts.jsonl> [--findings <findings.jsonl>] — verify's judge verdicts,
// applied by the machine.
//
// The judge (truths ③) decides; this command only writes what it decided, in the one spelling each
// store keeps: a line per verdict in truths/verify.md `## Adjudications` carrying the open run's
// number, a ledger entry per `ask` built from the cards' own frontmatter and quotes (in map's three
// shapes), and a list of the card work that is map's (an `artifact` to correct, a `same` to
// corroborate). The session used to hand-write all of it — a shape copied from memory per line, and
// the tokens of hundreds of lines on a large run. Applying a judgment needs no judgment, so it is
// code (the split LLM Wiki makes: one generation, then files written by code).
//
// One input line per verdict: {"verdict", "cards": [tNNN…], "lines": [{material, location, quote,
// claim?}], "issue", "tighter" (bind), "fix" (artifact), "said" (ruled; any verdict under strict)}.
// All or nothing: one bad line and nothing is written. A pair is judged once per run — a second
// application of the same file adds nothing, and an ask the run already put to the user (its
// `[asked]` line) or already ruled is never opened again, even after its entry was removed by the
// ruling (cold review 0.10.0, B1: re-applying after the decision loop re-opened ruled conflicts).
import { existsSync, readFileSync } from 'node:fs'
import { canonId, isFence, splitLines, U, wsnorm } from './core.mjs'
import { CONFLICTS_FILE, addConflict, parseConflicts, serializeConflicts } from './conflict-store.mjs'
import { ID_SEQUENCES_FILE, allocate, parseIdSequences, serializeIdSequences } from './id-sequences.mjs'
import { scanMarkdown, sectionNodes } from './markdown-scan.mjs'
import { join, mdirFor, tfileFor } from './mine.mjs'
import { fmv } from './read.mjs'
import { verifiedUnitsContract } from './verified-units.mjs'
import { today, writeAtomic } from './write.mjs'

const JUDGED = ['record', 'bind', 'scoped', 'compatible', 'same', 'wrong']   // one judge line per pair
const ALL = ['ask', ...JUDGED, 'artifact', 'ruled']
const KEYS = new Set(['verdict', 'cards', 'lines', 'issue', 'tighter', 'fix', 'said'])
const LINE_KEYS = new Set(['material', 'location', 'quote', 'claim'])
const USAGE = 'usage: weavedoc adjudicate <verdicts.jsonl> [--findings <findings.jsonl>]'

const oneLine = s => typeof s === 'string' && s.trim() !== '' && !/[\r\n]/.test(s)
const bodyOf = file => {
  const ls = splitLines(readFileSync(file, 'utf8'))
  if (!isFence(ls[0] ?? '')) return ls.join('\n').trim()
  let i = 1
  while (i < ls.length && !isFence(ls[i])) i++
  return ls.slice(i + 1).join('\n').trim()
}
const jsonLines = text => splitLines(text).map((raw, k) => ({ raw, k })).filter(x => x.raw.trim() !== '')
// One written line, parsed back: verdict, sides, run. Decoded from the byte domain first.
const LINE_RE = /^- \[([a-z]+)\] (.+?) — .*?\((\d{4}-\d{2}-\d{2})(?:, run (\d+))?\)(?: \(사용자: ".*"\))?\s*$/
const keyOf = sides => [...sides].sort().join(' ↔ ')

export function cmdAdjudicate (m, out, args) {
  let a = [...args]; let findingsFile = null
  const fi = a.indexOf('--findings')
  if (fi >= 0) { findingsFile = a[fi + 1] ?? ''; a.splice(fi, 2) }
  if (a.length !== 1 || a[0] === '' || a[0].startsWith('-') || findingsFile === '') { out(USAGE); return 2 }

  // An open run only: the lines carry its number, and a resumed run finds its own lines by it.
  const vf = join(m.truths, 'verify.md')
  if (!existsSync(vf)) { out('adjudicate: truths/verify.md does not exist — verify opens it before the judge runs; nothing written'); return 2 }
  const status = fmv(vf, 'status'); const round = fmv(vf, 'round')
  if (status !== 'in-progress' || !/^[1-9][0-9]*$/.test(round)) {
    out(`adjudicate: truths/verify.md is not an open run (status ${status || '(none)'}, round ${round || '(none)'}) — verdicts are written inside the run that judged them; nothing written`)
    return 2
  }

  let text
  try { text = readFileSync(a[0], 'utf8') } catch (e) { out(`adjudicate: cannot read '${a[0]}' (${e.code ?? e.message}) — nothing written`); return 2 }
  const raws = jsonLines(text)
  if (raws.length === 0) { out(`adjudicate: '${a[0]}' holds no verdict — a judge that wrote nothing is a failed judge, not a clean one; nothing written`); return 2 }
  if (findingsFile !== null) {
    let ft
    try { ft = readFileSync(findingsFile, 'utf8') } catch (e) { out(`adjudicate: cannot read '${findingsFile}' (${e.code ?? e.message}) — nothing written`); return 2 }
    const nf = jsonLines(ft).length
    if (nf !== raws.length) { out(`adjudicate: ${raws.length} verdict(s) for ${nf} finding(s) — one verdict per finding, so the judge's file is short or long; nothing written`); return 2 }
  }

  const matBody = new Map()
  const bodyOfMaterial = mid => {
    if (!matBody.has(mid)) { const f = join(mdirFor(m, mid), 'converted.md'); matBody.set(mid, existsSync(f) ? wsnorm(bodyOf(f)) : null) }
    return matBody.get(mid)
  }
  const bad = []
  const items = []
  for (const { raw, k } of raws) {
    const at = `line ${k + 1}`
    let v
    try { v = JSON.parse(raw) } catch (e) { bad.push(`${at}: not JSON (${e.message})`); continue }
    if (v === null || typeof v !== 'object' || Array.isArray(v)) { bad.push(`${at}: one verdict object per line`); continue }
    const unknownKeys = Object.keys(v).filter(x => !KEYS.has(x))
    if (unknownKeys.length > 0) { bad.push(`${at}: unknown key(s) ${unknownKeys.join(', ')} — the keys are ${[...KEYS].join(', ')}`); continue }
    if (!ALL.includes(v.verdict)) { bad.push(`${at}: verdict must be one of ${ALL.join(' · ')} (got ${JSON.stringify(v.verdict)})`); continue }
    if (v.cards !== undefined && !Array.isArray(v.cards)) { bad.push(`${at}: cards must be an array of truth ids`); continue }
    if (v.lines !== undefined && !Array.isArray(v.lines)) { bad.push(`${at}: lines must be an array of {material, location, quote}`); continue }
    const ids = []
    for (const c of v.cards ?? []) {
      const id = typeof c === 'string' && /^t[0-9]+$/.test(c) ? canonId(c) : null
      if (!id) { bad.push(`${at}: ${JSON.stringify(c)} is not a truth id`); continue }
      if (!tfileFor(m, id)) { bad.push(`${at}: ${id} — no such card`); continue }
      if (ids.includes(id)) { bad.push(`${at}: ${id} is named twice — a side is one card`); continue }
      ids.push(id)
    }
    const uncarded = []
    for (const l of v.lines ?? []) {
      if (l === null || typeof l !== 'object' || Array.isArray(l)) { bad.push(`${at}: a line is an object {material, location, quote}`); continue }
      const lk = Object.keys(l).filter(x => !LINE_KEYS.has(x))
      if (lk.length > 0) { bad.push(`${at}: unknown line key(s) ${lk.join(', ')}`); continue }
      const mid = typeof l.material === 'string' && /^m[0-9]+$/.test(l.material) ? canonId(l.material) : null
      if (!mid || !mdirFor(m, mid)) { bad.push(`${at}: a line's material must be an existing mNNN (got ${JSON.stringify(l.material)})`); continue }
      if (!oneLine(l.location) || / ↔ | — /.test(l.location)) { bad.push(`${at}: a line's location is one line, without " ↔ " or " — " (they separate the sides and the issue)`); continue }
      if (typeof l.quote !== 'string' || l.quote.trim() === '') { bad.push(`${at}: a line needs its verbatim quote`); continue }
      // The seal cards get, for the side no card holds: the quote must be in the material, verbatim.
      const mb = bodyOfMaterial(mid)
      if (mb === null || !mb.includes(wsnorm(l.quote))) { bad.push(`${at}: the quote for ${mid} §${l.location.trim()} is not verbatim in ${mid}/converted.md`); continue }
      if (l.claim !== undefined && !oneLine(l.claim)) { bad.push(`${at}: a line's claim is one sentence on one line`); continue }
      const s = `${mid} §${l.location.trim()}`
      if (uncarded.some(u => u.side === s)) { bad.push(`${at}: ${s} is named twice`); continue }
      uncarded.push({ material: mid, location: l.location.trim(), quote: l.quote, claim: l.claim?.trim() ?? null, side: s })
    }
    if (!oneLine(v.issue)) bad.push(`${at}: issue must be one sentence on one line`)
    const sides = [...ids, ...uncarded.map(u => u.side)]
    if (v.verdict === 'artifact') {
      const fix = typeof v.fix === 'string' ? canonId(v.fix) : null
      if (!fix || !ids.includes(fix)) bad.push(`${at}: an artifact names the card to correct in "fix", one of its cards`)
      else v.fix = fix
    } else if (sides.length < 2) bad.push(`${at}: a ${v.verdict} needs two sides (cards, or uncarded lines)`)
    if (v.verdict === 'bind') {
      const t = typeof v.tighter === 'string' ? canonId(v.tighter) : null
      if (!t || !ids.includes(t)) bad.push(`${at}: a bind names the card whose limit governs in "tighter", one of its cards`)
      else v.tighter = t
    }
    if (v.verdict === 'ruled' && v.said === undefined) bad.push(`${at}: a ruled line carries the user's words in "said"`)
    if (v.said !== undefined && (!oneLine(v.said) || v.said.includes('"'))) bad.push(`${at}: "said" is the user's words on one line, without a double quote (use ' inside)`)
    items.push({ v, ids, uncarded, sides, key: keyOf(sides) })
  }
  if (bad.length > 0) {
    out(`adjudicate: ${bad.length} problem(s) in '${a[0]}' — nothing written:`)
    for (const b of bad) out(`  ${b}`)
    return 2
  }

  // The section, found the way every reader finds it (the shared scanner, the schema's three roles).
  const contract = verifiedUnitsContract(m.sch)
  if (!contract.valid) { out(`adjudicate: the schema's verify.sections contract is broken (${contract.error}) — nothing written`); return 2 }
  const adjName = contract.boundaries[2]
  const source = readFileSync(vf).toString('latin1')
  const findSection = src => sectionNodes(scanMarkdown(src, { frontmatter: true }), adjName, { boundaries: contract.boundaries })
    .filter(s => s.heading.level === 1 || s.heading.level === 2)
  const secs = findSection(source)
  if (secs.length !== 1) { out(`adjudicate: truths/verify.md needs exactly one "## ${adjName}" section (found ${secs.length}) — nothing written`); return 2 }
  const sec = secs[0]

  // This run's lines: one judge verdict per pair, and the pairs already asked or ruled.
  const runJudged = new Map(); const runAsked = new Set(); const runRuled = new Set()
  for (const ln of sec.lines) {
    const live = Buffer.from(ln.live, 'latin1').toString('utf8')
    const mm = LINE_RE.exec(live)
    if (!mm || mm[4] !== round) continue
    const sidesTxt = live.slice(live.indexOf('] ') + 2, live.indexOf(' — '))
    const key = keyOf(sidesTxt.split(' ↔ '))
    if (JUDGED.includes(mm[1])) runJudged.set(key, mm[1])
    else if (mm[1] === 'asked') runAsked.add(key)
    else if (mm[1] === 'ruled') runRuled.add(key)
  }

  const date = today()
  const fresh = []; let kept = 0
  const clash = []
  const work = []
  const seenJudged = new Map()
  for (const it of items) {
    const { v, ids, uncarded, sides, key } = it
    if (JUDGED.includes(v.verdict)) {
      const prior = runJudged.get(key) ?? seenJudged.get(key)
      if (prior !== undefined) {
        if (prior === v.verdict) { kept++; continue }
        clash.push(`${key}: judged ${prior} in run ${round} already, now ${v.verdict}`); continue
      }
      seenJudged.set(key, v.verdict)
    } else if (v.verdict === 'ruled') {
      if (runRuled.has(key) || fresh.some(f => f.kind === 'ruled' && f.key === key)) { kept++; continue }
    } else if (v.verdict === 'ask') {
      if (runAsked.has(key) || runRuled.has(key) || fresh.some(f => f.kind === 'asked' && f.key === key)) { kept++; it.skip = true; continue }
    }
    if (v.verdict === 'artifact') {
      work.push(`  correct through weavedoc-map (artifact): ${v.fix} — ${v.issue.trim()} — leave it out of this attest; it is read again (by a later group of a swept run, else by the next run)`)
      continue
    }
    if (v.verdict === 'same') {
      const mats = new Map(ids.map(id => [id, fmv(tfileFor(m, id), 'source')]))
      const all = [...new Set([...mats.values(), ...uncarded.map(u => u.material)])]
      for (const id of ids) {
        const add = all.filter(x => x !== mats.get(id))
        work.push(`  corroborate through weavedoc-map (same): ${id} ← ${add.length ? add.join(' ') : '(nothing — both sides are its own material)'}`)
      }
    }
    if (v.verdict === 'ask') { fresh.push({ kind: 'asked', key, it }); continue }
    let line = `- [${v.verdict}] ${sides.join(' ↔ ')} — ${v.issue.trim()}`
    if (v.verdict === 'bind') line += ` (tighter: ${v.tighter})`
    line += ` (${date}, run ${round})`
    if (v.said !== undefined) line += ` (사용자: "${v.said.trim()}")`
    fresh.push({ kind: v.verdict === 'ruled' ? 'ruled' : 'judged', key, line })
  }
  if (clash.length > 0) {
    out(`adjudicate: ${clash.length} pair(s) already carry another verdict in this run — one verdict per pair per run; nothing written:`)
    for (const c of clash) out(`  ${c}`)
    return 2
  }

  // Asks become ledger entries in map's three shapes, built from the cards so nothing is retyped:
  // two cards → both are the candidates; a card against an uncarded line → the card is the target and
  // both the card and the line are candidates; two uncarded lines → targets [] and both lines.
  const asks = fresh.filter(f => f.kind === 'asked')
  let conf = null; let seq = null; let open0 = 0
  if (asks.length > 0) {
    let ct, st
    try { ct = readFileSync(join(m.root, CONFLICTS_FILE), 'utf8'); st = readFileSync(join(m.root, ID_SEQUENCES_FILE), 'utf8') } catch {
      out(`adjudicate: ${CONFLICTS_FILE} or ${ID_SEQUENCES_FILE} cannot be read — run 'weavedoc validate'; nothing written`); return 2
    }
    const c = parseConflicts(ct); const s = parseIdSequences(st)
    if (!c.ok || !s.ok) { out("adjudicate: a state file does not parse as its contract — run 'weavedoc validate'; nothing written"); return 2 }
    conf = { version: 1, open: c.open }; seq = s.next
    for (const f of asks) {
      const { v, ids, uncarded } = f.it
      const cardCand = id => {
        const tf = tfileFor(m, id)
        const cand = { claim: fmv(tf, 'claim'), source: fmv(tf, 'source') }
        const loc = fmv(tf, 'location'); if (loc !== '') cand.location = loc
        const q = bodyOf(tf); if (q !== '') cand.quote = q
        return cand
      }
      const lineCand = u => ({ claim: u.claim ?? wsnorm(u.quote), source: u.material, location: u.location, quote: u.quote })
      // Every side, the standing card included: a ruling's loser is then displaceable from the entry
      // itself (weavedoc displace {conflict, candidate}) — after the ruling the card may be gone.
      const candidates = [...ids.map(cardCand), ...uncarded.map(lineCand)]
      const sig = e => JSON.stringify([[...e.targets].sort(), e.candidates.map(x => [x.source, x.location ?? '', wsnorm(x.quote ?? '')]).sort()])
      const want = sig({ targets: ids, candidates })
      const existing = conf.open.find(e => sig(e) === want)
      if (existing) { open0++; f.entry = existing.id; continue }
      const g = allocate(seq, 'conflict')
      if (!g.ok) { out(`adjudicate: ${g.diagnostics.map(d => d.detail).join(' · ')} — nothing written`); return 2 }
      const added = addConflict(conf, { id: g.id, targets: ids, candidates, created: date, note: v.issue.trim() })
      if (!added.ok) {
        out(`adjudicate: the ask on ${f.key} does not make a valid ledger entry — nothing written:`)
        for (const d of added.diagnostics) out(`  ${d.code} — ${d.detail}`)
        return 2
      }
      conf = added.store; seq = g.next
      f.entry = g.id; f.opened = true
    }
    for (const f of asks) f.line = `- [asked] ${f.it.sides.join(' ↔ ')} — ${f.it.v.issue.trim()} (entry: ${f.entry}) (${date}, run ${round})`
  }

  // verify.md in the byte domain, each new line ending as the heading line ends; then the candidate
  // is scanned again and every new line must be a live line of that one section before anything is
  // written — a heading inside a comment, or a sibling at another level, must not swallow the lines.
  const lines = fresh.filter(f => f.line).map(f => U(f.line))
  let candidate = source
  if (lines.length > 0) {
    const head = sec.heading.line
    const all = scanMarkdown(source, { frontmatter: true }).lines
    const headLine = all.find(l => l.number === head)
    const eol = headLine.eol === '\r\n' || (headLine.eol === '' && source.includes('\r\n')) ? '\r\n' : '\n'
    const last = [...sec.lines].reverse().find(l => l.live.trim() !== '') ?? headLine
    const at = last.end + (last.eol === '' ? 0 : last.eol.length)
    const block = (last.eol === '' ? eol : '') + lines.map(l => l + eol).join('')
    candidate = source.slice(0, at) + block + source.slice(at)
    const re = findSection(candidate)
    const landed = re.length === 1 && lines.every(l => re[0].lines.some(x => x.live === l && x.raw === l))
    if (!landed) { out(`adjudicate: the new lines would not land inside "## ${adjName}" (a heading inside a comment, or a sibling section in the way) — nothing written`); return 2 }
  }

  // Allocator, ledger, then verify.md — the cmd-state order: a crash burns a number at worst, and a
  // re-run skips what already landed (its [asked] line, or the entry itself).
  const opened = asks.filter(f => f.opened).map(f => f.entry)
  if (opened.length > 0) {
    if (!writeAtomic(join(m.root, ID_SEQUENCES_FILE), serializeIdSequences(seq)) || !writeAtomic(join(m.root, CONFLICTS_FILE), serializeConflicts(conf))) {
      out('adjudicate: the conflict ledger could not be written — nothing else was; run it again'); return 1
    }
  }
  if (lines.length > 0 && !writeAtomic(vf, Buffer.from(candidate, 'latin1'))) {
    out(`adjudicate: truths/verify.md could not be written${opened.length ? ` — ${opened.join(' ')} were opened; running the same file again skips them` : ''}`); return 1
  }

  const count = w => items.filter(x => x.v.verdict === w).length
  out(`adjudicate: ${items.length} verdict(s)${findingsFile !== null ? ` for ${items.length} finding(s)` : ''} — ${ALL.filter(w => w !== 'ruled' || count(w) > 0).map(w => `${w} ${count(w)}`).join(' · ')}`)
  out(`  truths/verify.md ## ${adjName}: ${lines.length} line(s) written for run ${round}${kept ? `, ${kept} already there` : ''}`)
  if (count('ask') > 0) out(`  conflicts: ${opened.length ? `${opened.join(' ')} opened` : 'none opened'}${open0 ? `, ${open0} already open` : ''}${kept && asks.length < count('ask') ? ', the rest asked or ruled earlier in this run' : ''} — each blocks shipping until the user rules`)
  for (const w of work) out(w)
  return 0
}
