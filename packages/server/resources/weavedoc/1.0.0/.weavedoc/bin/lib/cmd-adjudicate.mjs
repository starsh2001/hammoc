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
import { createHash } from 'node:crypto'
import { CURRENCY_FILE, historyPath, isV4, openModel, parseChangeLog, parseCurrencyReview } from './truth-model.mjs'
import { matDigest as matDigestOf } from './verify.mjs'
import { applyChange } from './truth-apply.mjs'

const JUDGED = ['record', 'bind', 'scoped', 'compatible', 'same', 'wrong']   // one judge line per pair
// `replaced` (schema 4): the mine itself says one current value replaced another — a correction, an
// explicit change line, a user ruling. It names the direction (from → to) and the replacing
// statement or the user's words; a later date alone is never one. It writes no Adjudications line:
// the losing card is deleted through truth apply and its history records the judgment.
const ALL = ['ask', ...JUDGED, 'artifact', 'ruled', 'replaced']
// `applies` (schema 4): a replaced that APPLIES an existing user decision as it stands — {review: rNNN,
// line_sha, reading}: the currency review holding that decision, the judgment line it was, and the
// judge's reading of how that decision already says this. No new question is asked for it; a replaced
// that REVERSES a decision to keep both needs the user's new words in `said` instead (Codex P2 R6).
const KEYS = new Set(['verdict', 'cards', 'lines', 'issue', 'tighter', 'fix', 'said', 'from', 'to', 'applies'])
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

export function cmdAdjudicate (m, out, args, hooks = {}) {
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

  const v4 = isV4(m)
  const model = v4 ? openModel(m) : null
  const replacedInto = (id, to) => {
    let t = ''
    try { t = readFileSync(historyPath(m, id), 'utf8') } catch { return false }
    return t.split('\n').some(l => { try { const e = JSON.parse(l); return e.after_digest === 'deleted' && e.replaced_by === to } catch { return false } })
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
      if (!tfileFor(m, id)) {
        // The same file applied again after its replaced verdict landed: the losing card is gone and
        // its history says it was replaced by exactly this verdict's `to` — already applied, not missing.
        if (v4 && v.verdict === 'replaced' && id === canonId(v.from ?? '') && replacedInto(id, canonId(v.to ?? ''))) { ids.push(id); continue }
        bad.push(`${at}: ${id} — no such card`); continue
      }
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
    // A `replaced` verdict's lines are the REPLACING statement, not sides: its sides are its two cards.
    const sides = v.verdict === 'replaced' ? [...ids] : [...ids, ...uncarded.map(u => u.side)]
    if (v.verdict === 'replaced') {
      const from = typeof v.from === 'string' ? canonId(v.from) : null
      const to = typeof v.to === 'string' ? canonId(v.to) : null
      if (!v4) bad.push(`${at}: replaced is a schema-4 verdict — this mine is schema 3`)
      else if (ids.length !== 2 || !from || !to || from === to || !ids.includes(from) || !ids.includes(to)) bad.push(`${at}: a replaced names its two cards and the direction in "from" (the value replaced) and "to" (the current one)`)
      else if (uncarded.length === 0 && v.said === undefined && v.applies === undefined) bad.push(`${at}: a replaced cites the statement that replaces ("lines": the material line saying so, verbatim) or the user's ruling ("said") — a later date alone never decides which value is current`)
      else { v.from = from; v.to = to }
    } else if (v.from !== undefined || v.to !== undefined) bad.push(`${at}: "from"/"to" belong to a replaced verdict only`)
    if (v.applies !== undefined) {
      const a2 = v.applies
      if (v.verdict !== 'replaced') bad.push(`${at}: "applies" belongs to a replaced verdict (it applies an existing decision)`)
      else if (a2 === null || typeof a2 !== 'object' || Array.isArray(a2) || Object.keys(a2).some(k => !['review', 'line_sha', 'reading'].includes(k)) || typeof a2.review !== 'string' || !/^r[0-9]{3,}$/.test(a2.review) || typeof a2.line_sha !== 'string' || !/^[0-9a-f]{64}$/.test(a2.line_sha) || !oneLine(a2.reading)) bad.push(`${at}: "applies" is {review: rNNN, line_sha: <64 hex>, reading: <the judge's reading of how that decision already says this, one line>}`)
    }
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
  const replaced = []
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
        work.push(`  corroborate through weavedoc-map (same): ${id} ← ${add.length ? add.join(' ') : '(nothing — both sides are its own material)'}${v4 ? ' — on schema 4 an evidence-add through truth apply' : ''}`)
      }
    }
    if (v.verdict === 'ask') { fresh.push({ kind: 'asked', key, it }); continue }
    if (v.verdict === 'replaced') { replaced.push(it); continue }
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

  // Schema 4: what these judgments do to the CURRENT set, decided here — before anything is written —
  // and applied after the lines land, as one truth apply. A pair awaiting a re-judgment in the
  // currency-review ledger (a pre-v4 scoped/record) is closed by any judgment of it; a `replaced`
  // deletes the losing card (its history keeps the bytes and names the replacement). A pair the
  // USER decided keeps that decision: confirming it needs no question, reversing it (a replaced over
  // a user-ruled scoped/record — both were to stand) needs the user's words in "said".
  let currencyPlan = null
  if (v4) {
    const cb = (() => { try { return readFileSync(join(m.root, CURRENCY_FILE), 'utf8') } catch { return null } })()
    const cr = cb === null ? null : parseCurrencyReview(cb)
    if (cr === null || !cr.ok) { out(`adjudicate: ${CURRENCY_FILE} is missing or does not parse — the judgments' effect on the current set cannot be decided; run 'weavedoc validate'; nothing written`); return 2 }
    const pairKey = e => keyOf([...e.cards, ...(e.sides ?? []).map(sd => `${sd.material} §${sd.location}`)])
    const close = []; const ops = []; const reversal = []
    // The key this file's change carries (the same file in the same run → the same key). A retry of an
    // `applies` verdict after it landed finds its review closed; it is recognised ONLY by the durable
    // record: the change log holding this key with this very decision (direction, review, line_sha,
    // reading) and the losing card gone. Anything else naming a closed review is refused as before
    // (Codex re-review F6).
    const changeKey = `verify:${round}:${createHash('sha256').update(text).digest('hex').slice(0, 12)}`
    let logged = null
    const recordedApply = (v, ap) => {
      if (logged === null) {
        let b = null
        try { b = readFileSync(join(m.truths, 'history', 'changes.jsonl')) } catch { b = null }
        const lp = b === null ? null : parseChangeLog(b)
        logged = lp && lp.ok ? lp.entries.filter(e => e.key === changeKey) : []
      }
      if (model.card(v.from).exists) return null
      for (const e of logged) {
        const d = (e.decisions ?? []).find(x => x && x.verdict === 'replaced' && x.from === v.from && x.to === v.to && x.applies &&
          x.applies.review === ap.review && x.applies.line_sha === ap.line_sha && x.applies.reading === ap.reading.trim())
        if (d) return d.applies
      }
      return null
    }
    for (const it of items) {
      const entry = cr.pending.find(e => pairKey(e) === it.key)
      if (it.v.verdict === 'replaced') {
        const ap = it.v.applies
        if (ap !== undefined) {
          // an explicit reference: it must name THIS pair's review, as it stands, holding a user decision
          if (!entry || entry.id !== ap.review) {
            const done = entry ? null : recordedApply(it.v, ap)
            if (done) { it.applied = done; continue }   // this file, already applied: nothing left to do
            reversal.push(`${it.key}: "applies" names ${ap.review}, which is not the review of this pair`); continue
          }
          if (entry.line_sha !== ap.line_sha) { reversal.push(`${it.key}: "applies" names ${ap.review} as another judgment line (line_sha differs) — read the review again`); continue }
          if (entry.said === null) { reversal.push(`${it.key}: ${ap.review} carries no user decision to apply — cite the replacing statement in "lines" instead`); continue }
          it.applied = { review: entry.id, line_sha: entry.line_sha, said: entry.said, reading: ap.reading.trim() }
        } else if (entry && entry.said !== null && it.v.said === undefined) { reversal.push(`${it.key}: the user ruled this pair ("${entry.said}") to keep both; removing one side reverses that — record the user's new words in "said", or, if their decision already says this, reference it in "applies" with your reading`); continue }
        if (!model.card(it.v.from).exists) { if (entry && !close.some(c => c.id === entry.id)) close.push({ id: entry.id, line_sha: entry.line_sha }); continue }   // already replaced (a re-run)
        if (ops.some(o => o.truth === it.v.from)) { reversal.push(`${it.v.from} is replaced twice in one file`); continue }
        ops.push({ op: 'delete', truth: it.v.from, expect: model.card(it.v.from).unit, replaced_by: it.v.to })
        it.deletes = it.v.from
        if (entry && !close.some(c => c.id === entry.id)) { close.push({ id: entry.id, line_sha: entry.line_sha }); it.closes = entry }
      } else if (entry && (JUDGED.includes(it.v.verdict) || it.v.verdict === 'ask' || it.v.verdict === 'ruled') && !close.some(c => c.id === entry.id)) {
        close.push({ id: entry.id, line_sha: entry.line_sha }); it.closes = entry
      }
    }
    if (reversal.length) {
      out(`adjudicate: ${reversal.length} judgment(s) cannot be applied as given — nothing written:`)
      for (const r of reversal) out(`  ${r}`)
      return 2
    }
    {
      currencyPlan = {
        key: changeKey,
        reason: `verify run ${round}: ${ops.length ? `${ops.length} replaced` : ''}${ops.length && close.length ? ', ' : ''}${close.length ? `${close.length} pre-v4 judgment(s) re-judged` : ''}`,
        ruling: { kind: 'verify', ref: `run ${round}` },
        ops,
        effects: close.length ? { currency_remove: close } : {}
      }
    }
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
        if (v4) {
          const c = model.card(id)
          const prim = c.evidence.ok ? c.evidence.doc.evidence.find(e => e.role === 'primary') : null
          const cand = { claim: c.claim, source: c.source }
          if (prim && prim.location !== '') cand.location = prim.location
          if (prim && prim.quote) cand.quote = prim.quote
          return cand
        }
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
      f.entry = g.id; f.opened = true; f.added = { id: g.id, targets: ids, candidates, created: date, note: v.issue.trim() }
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

  const opened = asks.filter(f => f.opened).map(f => f.entry)
  // Schema 4: the lines, the entries opened, the allocator and the effect on the current set are ONE
  // planned change (truth apply): every file is checked before any is written, a stop leaves a marker
  // that resumes the whole of it, and the decisions themselves go into the change log (Codex P2 R4/R5).
  let applied = null
  if (v4) {
    const matRev = mid => matDigestOf(join(mdirFor(m, mid), 'converted.md'))   // the revision the replacing line was read in
    const lineOf = it => fresh.find(f => f.key === it.key && f.line)?.line ?? null
    const nothing = lines.length === 0 && opened.length === 0 && currencyPlan.ops.length === 0 && (currencyPlan.effects.currency_remove ?? []).length === 0
    if (!nothing) {
      const decisions = items.map(it => ({
        verdict: it.v.verdict, sides: it.sides, from: it.v.from ?? null, to: it.v.to ?? null, issue: it.v.issue.trim(),
        said: it.v.said?.trim() ?? null,
        lines: it.uncarded.map(u => ({ material: u.material, location: u.location, quote: u.quote, rev: matRev(u.material) })),
        applies: it.applied ?? null,
        review: it.closes ? { id: it.closes.id, line_sha: it.closes.line_sha, verdict: it.closes.verdict, said: it.closes.said } : null,
        ops: it.deletes ? [it.deletes] : [],
        line: lineOf(it),
        conflict: asks.find(f => f.it === it)?.entry ?? null
      }))
      const change = { ...currencyPlan, reason: `verify run ${round}: ${items.length} judgment(s)` }
      if (!change.ops.length) delete change.ops
      if (!(change.effects.currency_remove ?? []).length) delete change.effects
      const rel = p => p.startsWith(`${m.root}/`) ? p.slice(m.root.length + 1) : p
      applied = applyChange(m, change, {
        decisions,
        conflictsAdd: asks.filter(f => f.opened).map(f => f.added),
        idSequencesAfter: opened.length ? Buffer.from(serializeIdSequences(seq), 'utf8') : undefined,
        files: lines.length ? [{ path: rel(vf), after: Buffer.from(candidate, 'latin1') }] : []
      }, hooks)
      if (!applied.ok) {
        out(`adjudicate: nothing written — ${applied.error ?? applied.errors.join(' · ')}`)
        return applied.errors ? 2 : 1
      }
    }
  }
  // Schema 3: allocator, ledger, then verify.md — the cmd-state order: a crash burns a number at
  // worst, and a re-run skips what already landed (its [asked] line, or the entry itself).
  if (!v4 && opened.length > 0) {
    if (!writeAtomic(join(m.root, ID_SEQUENCES_FILE), serializeIdSequences(seq)) || !writeAtomic(join(m.root, CONFLICTS_FILE), serializeConflicts(conf))) {
      out('adjudicate: the conflict ledger could not be written — nothing else was; run it again'); return 1
    }
  }
  if (!v4 && lines.length > 0 && !writeAtomic(vf, Buffer.from(candidate, 'latin1'))) {
    out(`adjudicate: truths/verify.md could not be written${opened.length ? ` — ${opened.join(' ')} were opened; running the same file again skips them` : ''}`); return 1
  }


  const count = w => items.filter(x => x.v.verdict === w).length
  out(`adjudicate: ${items.length} verdict(s)${findingsFile !== null ? ` for ${items.length} finding(s)` : ''} — ${ALL.filter(w => w !== 'ruled' || count(w) > 0).map(w => `${w} ${count(w)}`).join(' · ')}`)
  out(`  truths/verify.md ## ${adjName}: ${lines.length} line(s) written for run ${round}${kept ? `, ${kept} already there` : ''}`)
  if (count('ask') > 0) out(`  conflicts: ${opened.length ? `${opened.join(' ')} opened` : 'none opened'}${open0 ? `, ${open0} already open` : ''}${kept && asks.length < count('ask') ? ', the rest asked or ruled earlier in this run' : ''} — each blocks shipping until the user rules`)
  if (applied !== null) {
    const p = applied.plan
    out(`  one planned change (truth apply '${p.key}'${applied.noop ? ', already applied' : ''}): ${currencyPlan.ops.length ? currencyPlan.ops.map(o => `${o.truth} replaced by ${o.replaced_by}`).join(', ') : 'no card changed'}${p.effects?.currency_remove?.length ? ` · re-judged ${p.effects.currency_remove.join(' ')}` : ''} — the decisions are in truths/history/changes.jsonl`)
  }
  for (const w of work) out(w)
  return 0
}
