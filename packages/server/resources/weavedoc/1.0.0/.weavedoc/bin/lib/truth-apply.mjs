// weavedoc truth apply <change.json> | truth resume | truth abort — schema 4's ONE write path for
// current facts (current-truth plan §9.3).
//
// A change names its operations on cards (put · delete · rebind · evidence-add · evidence-remove ·
// set-primary) and its effects on the state ledgers (conflicts_remove · currency_remove). Applying it
// is five steps, in this order, and nothing else writes a schema-4 card or evidence file:
//   1. EVERY target and side file is judged before a byte is written: each operation's `expect`
//      (the unit digest it was decided against, or `absent`), the materials its quotes are copied
//      from, ids, the ledgers its effects touch, the history its key would join;
//   2. `.weavedoc-state/truth-apply.inflight.json` records the key, the payload digest, every target's
//      before bytes (whole) and after bytes, the history lines and the effects — so a stop anywhere
//      later loses nothing and the next run can finish or prove it may abort;
//   3. evidence files, then cards — each written atomically, a deletion by unlink;
//   4. history lines appended (one per truth the change touches, the exact prior bytes inside);
//   5. the effects (ledger entries removed, documents whose ground the change touched marked stale),
//      then the marker removed.
// A history line exists only for a committed change: prepared bytes live in the marker alone, so an
// abort leaves no trace and the history never needs a "prepared" state read around.
//
// Idempotence is judged on the WHOLE effect. Same key + same payload resumes or is a no-op; same key
// + another payload is refused; a new key whose change the mine already carries (the history holds
// this truth's expect → current under the same payload) writes nothing. Bytes that are neither the
// expected before nor the planned after are a third state and are never overwritten.
import { existsSync, lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { canonId, listField } from './core.mjs'
import { fmParse } from './read.mjs'
import { join, docIds } from './mine.mjs'
import { CONFLICTS_FILE, addConflict, parseConflicts, removeConflict, serializeConflicts } from './conflict-store.mjs'
import { ID_SEQUENCES_FILE, allocate, parseIdSequences, serializeIdSequences } from './id-sequences.mjs'
import { staleFrontmatter } from './cmd-propagate.mjs'
import { stateWriteFault, today, writeAtomic } from './write.mjs'
import { cmdTruthRead } from './current-truth.mjs'
import {
  CURRENCY_FILE, INFLIGHT_FILE, MIGRATION_JOURNAL, anchorOf, cardPath, cardStructure, docTruthIds, evidencePath, parseChangeLog,
  factIdentity, historyPath, isV4, openModel, parseCurrencyReview, parseEvidence, parseHistory,
  historyFiles as historyFilesOf, parseInflight, quoteSeal, readStateFile, serializeCurrencyReview, serializeEvidence, unitManifestDigest
} from './truth-model.mjs'

const sha = b => createHash('sha256').update(b).digest('hex')
const readBuf = p => { try { return readFileSync(p) } catch { return null } }
const isStr = v => typeof v === 'string'
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v)
const oneLine = s => isStr(s) && s.trim() !== '' && !/[\r\n]/.test(s)
const T_ID = /^t[0-9]{3,}$/
const M_ID = /^m[0-9]{3,}$/
const E_ID = /^e[1-9][0-9]*$/
const HEX64 = /^[0-9a-f]{64}$/
export const OPS = ['put', 'delete', 'rebind', 'evidence-add', 'evidence-remove', 'set-primary']
const TOP_KEYS = ['key', 'reason', 'ruling', 'decision', 'ops', 'effects']
const ENTRY_KEYS = ['role', 'material', 'location', 'lines', 'quote', 'line', 'speaker', 'basis', 'ruling']
const CARD_KEYS = ['claim', 'tags', 'provenance', 'as_of', 'derived_from', 'assumptions', 'full_text']
export const USAGE = 'usage: weavedoc truth apply <change.json> | weavedoc truth resume | weavedoc truth abort | weavedoc truth content|evidence|history <tNNN> [--json] | weavedoc truth corrections <mNNN> [--json]'

// Canonical JSON (sorted keys) — the payload digest must not depend on how the caller spelled it.
const canon = v => Array.isArray(v) ? `[${v.map(canon).join(',')}]` : isObj(v) ? `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}` : JSON.stringify(v)
// The decisions an internal caller records (adjudicate) are part of what the change IS: the same verdict
// file gives the same payload, another decision another payload. The bytes it derives (verify.md lines,
// allocator) are not — they follow from the decisions and the mine.
export const payloadOf = (change, internal = {}) => sha(Buffer.from(canon({ reason: change.reason, ruling: change.ruling ?? null, decision: change.decision ?? null, decisions: internal.decisions ?? null, ops: change.ops ?? [], effects: change.effects ?? {} }), 'utf8'))

// ---- the card file, one spelling --------------------------------------------------------------
const q = s => `"${s}"`
const listText = v => `[${v.join(', ')}]`
export function serializeCard (id, c) {
  const lines = ['---', `id: ${id}`, c.claimLine ?? `claim: ${q(c.claim)}`, `source: ${c.source}`, `tags: ${listText(c.tags)}`]
  if (c.provenance !== undefined) lines.push(`provenance: ${c.provenance}`)
  if (c.as_of !== undefined) lines.push(`as_of: ${q(c.as_of)}`)
  if (c.derived_from !== undefined) lines.push(`derived_from: ${listText(c.derived_from)}`)
  if (c.assumptions !== undefined) lines.push(`assumptions: ${listText(c.assumptions)}`)
  if (c.full_text === true) lines.push('full_text: true')
  lines.push('---', '')
  return Buffer.from(lines.join('\n'), 'utf8')
}
// The meaning fields of a card as they stand, read back for a change that keeps them (rebind, evidence ops).
export function cardFields (buf) {
  const fmm = fmParse(buf.toString('utf8'))
  const o = { claim: fmm.get('claim') ?? '', tags: listField(fmm.get('tags') ?? '') }
  for (const k of ['provenance', 'as_of', 'derived_from', 'assumptions']) if (fmm.has(k)) o[k] = k === 'derived_from' || k === 'assumptions' ? listField(fmm.get(k)) : fmm.get(k)
  if (fmm.get('full_text') === 'true') o.full_text = true
  return o
}

// ---- planning ------------------------------------------------------------------------------------
// Every judgment before any write. Returns { ok:false, errors } or { ok:true, plan } where plan holds
// the exact bytes to write. `state` is the mine as read now; nothing here touches the disk.
export function planChange (m, change, internal = {}) {
  const errors = []
  const bad = s => { errors.push(s); return null }
  if (!isObj(change)) return { ok: false, errors: ['the change is one JSON object'] }
  for (const k of Object.keys(change)) if (!TOP_KEYS.includes(k)) bad(`unknown key '${k}' — the keys are ${TOP_KEYS.join(', ')}`)
  if (!oneLine(change.key)) bad('key is one line naming the decision this change applies (conflict:c014, correction:m031@<rev>, verify:<run>:<n>, user:<target>:<id>, currency:r001, rebind:<t>:<m>@<rev>, migrate-cleanup:<batch>:<item>)')
  if (!oneLine(change.reason)) bad('reason is one line saying why')
  if (change.ruling !== undefined && change.ruling !== null && !(isObj(change.ruling) && Object.values(change.ruling).every(isStr))) bad('ruling is null or an object of strings')
  if (change.decision !== undefined && !isObj(change.decision)) bad('decision is an object — the decision this change applies, recorded whole in the change log')
  const ops = change.ops ?? []
  const effects = change.effects ?? {}
  if (!Array.isArray(ops)) bad('ops is an array')
  if (!isObj(effects) || Object.keys(effects).some(k => k !== 'conflicts_remove' && k !== 'currency_remove')) bad('effects holds only conflicts_remove and currency_remove')
  if (errors.length) return { ok: false, errors }
  if (ops.length === 0 && !(effects.conflicts_remove?.length || effects.currency_remove?.length) && !(internal.files?.length || internal.conflictsAdd?.length || internal.idSequencesAfter)) return { ok: false, errors: ['the change does nothing — no op and no effect'] }
  if (readStateFile(join(m.root, MIGRATION_JOURNAL)).state !== 'absent') return { ok: false, errors: [`${MIGRATION_JOURNAL} exists — a migration is unfinished; truth apply and migration never run at once`] }
  if (!isV4(m)) return { ok: false, errors: ['this mine is not schema 4 — truth apply writes the schema-4 card and evidence shape only'] }

  const model = openModel(m)
  const payload = payloadOf(change, internal)
  const date = today()
  const touched = new Set(); const satisfied = []
  const seqText = readBuf(join(m.root, ID_SEQUENCES_FILE))
  // the ids this same transaction grants (new:<label>, a verify judge's opened conflict) count as granted
  const seq = internal.idSequencesAfter ? parseIdSequences(internal.idSequencesAfter.toString('utf8')) : seqText === null ? null : parseIdSequences(seqText.toString('utf8'))
  const seen = new Set()
  const afterExists = new Map()   // truth → will it exist after the change
  for (const id of model.truthIds()) afterExists.set(id, true)
  const opPlans = []

  // The material, as it stands now, that a new evidence entry copies its quote from.
  const buildEntry = (inp, at, keepIds) => {
    if (!isObj(inp)) return bad(`${at}: an evidence entry is an object`)
    for (const k of Object.keys(inp)) if (!ENTRY_KEYS.includes(k)) return bad(`${at}: unknown entry key '${k}'`)
    const mid = isStr(inp.material) && /^m[0-9]+$/.test(inp.material) ? canonId(inp.material) : null
    if (!mid || !M_ID.test(mid)) return bad(`${at}: material must be an mNNN id`)
    const mat = model.material(mid)
    if (!mat.exists || !mat.readable || !mat.closed) return bad(`${at}: ${mid} cannot be read whole — a quote is copied from the material as it stands`)
    if (mat.status === 'retracted') return bad(`${at}: ${mid} is retracted — it grounds nothing`)
    const role = inp.role ?? 'corroborating'
    if (role !== 'primary' && role !== 'corroborating') return bad(`${at}: role is primary or corroborating`)
    if (!isStr(inp.location ?? '')) return bad(`${at}: location is a string`)
    let quote; let line = null
    if (inp.lines !== undefined) {
      const r = /^([1-9][0-9]*)-([1-9][0-9]*)$/.exec(String(inp.lines))
      if (!r || +r[1] > +r[2]) return bad(`${at}: lines is "a-b" (1-based, in converted.md)`)
      const all = mat.buf.toString('utf8').split('\n')
      const bodyFrom = (() => { let i = 1; if (all[0]?.replace(/\r$/, '') === '---') { while (i < all.length && all[i].replace(/\r$/, '') !== '---') i++; return i + 2 } return 1 })()
      if (+r[1] < bodyFrom || +r[2] > all.length) return bad(`${at}: lines ${inp.lines} are not inside ${mid}'s body (it runs from line ${bodyFrom})`)
      quote = all.slice(+r[1] - 1, +r[2]).map(l => l.replace(/\r$/, '')).join('\n').replace(/\s+$/, '')
      line = +r[1]
    } else if (isStr(inp.quote)) {
      quote = inp.quote
      if (inp.line !== undefined) { if (!Number.isInteger(inp.line) || inp.line < 1) return bad(`${at}: line is a 1-based line number`); line = inp.line }
    } else return bad(`${at}: give the quote as lines ("a-b", copied by code) or as the exact quote`)
    const seal = quoteSeal(mat.body, quote)
    if (!seal.ok) return bad(`${at}: the quote is not a sound grounding in ${mid} (${seal.why}) — nothing is written from a quote the seal would reject`)
    const e = { id: null, role, material: mid, location: inp.location ?? '', anchor: anchorOf(mat.view(), quote, line), quote, quote_sha: sha(Buffer.from(quote, 'utf8')), rev_bound: mat.rev, rev_basis: 'seal' }
    for (const k of ['speaker', 'basis', 'ruling']) if (inp[k] !== undefined) e[k] = inp[k]
    return e
  }
  const numberEntries = entries => {
    const used = new Set(entries.filter(e => e.id !== null).map(e => e.id))
    let n = 1
    for (const e of entries) if (e.id === null) { while (used.has(`e${n}`)) n++; e.id = `e${n}`; used.add(e.id) }
    return entries
  }

  ops.forEach((op, i) => {
    const at = `ops[${i}]`
    if (!isObj(op) || !OPS.includes(op.op)) return bad(`${at}: op is one of ${OPS.join(' · ')}`)
    const id = isStr(op.truth) && /^t[0-9]+$/.test(op.truth) ? canonId(op.truth) : null
    if (!id || !T_ID.test(id)) return bad(`${at}: truth must be a tNNN id`)
    if (seen.has(id)) return bad(`${at}: ${id} appears in two ops — one op per truth per change`)
    seen.add(id)
    if (!(op.expect === 'absent' || (isStr(op.expect) && HEX64.test(op.expect)))) return bad(`${at}: expect is the unit digest the change was decided against, or "absent"`)
    const c = model.card(id)
    const curUnit = c.exists ? c.unit : 'absent'
    const beforeCard = c.exists ? c.buf : null
    const beforeEv = c.exists ? c.evidenceBuf : null
    // Already carried? The history of this truth holds expect → current under this payload.
    if (curUnit !== op.expect) {
      const h = readBuf(historyPath(m, id))
      const hp = h === null ? null : parseHistory(h, id)
      if (hp && hp.ok && hp.entries.some(e => e.before_digest === op.expect && e.after_digest === (c.exists ? curUnit : 'deleted') && e.payload === payload)) { satisfied.push(id); afterExists.set(id, c.exists); return null }
      return bad(`${at}: ${id} is not in the state this change was decided against (expect ${op.expect.slice(0, 12)}, now ${String(curUnit).slice(0, 12)}) — read it again and decide again; nothing is overwritten`)
    }
    let afterCard = null; let afterEv = null; let replacedBy = null; let rec = { op: op.op }
    if (op.op === 'put') {
      if (!c.exists) {
        if (seq === null || !seq.ok) return bad(`${at}: ${ID_SEQUENCES_FILE} cannot be read — a new id must be one the allocator granted`)
        if (Number(id.slice(1)) >= seq.next.truth) return bad(`${at}: ${id} was never granted (next truth is ${seq.next.truth}) — run 'weavedoc alloc truth' first`)
        if (existsSync(historyPath(m, id))) return bad(`${at}: ${id} has a history — a deleted id is never reused`)
      }
      if (!isObj(op.card)) return bad(`${at}: put needs card {claim, tags, …}`)
      for (const k of Object.keys(op.card)) if (!CARD_KEYS.includes(k)) return bad(`${at}: unknown card key '${k}' — a schema-4 card holds ${CARD_KEYS.join(', ')} (its source is the primary evidence material)`)
      const cd = op.card
      // a put that keeps the claim as it stands (an evidence-only change) keeps its line as written: a v3 claim
      // holding a double quote was refused here though nothing about it changed (0.12.9)
      const keepsClaim = c.exists && cd.claim === c.claim
      if (!oneLine(cd.claim) || (cd.claim.includes('"') && !keepsClaim)) return bad(`${at}: claim is one sentence on one line (no double quote)`)
      if (!Array.isArray(cd.tags) || cd.tags.length === 0 || !cd.tags.every(t => oneLine(t) && !/[,[\]]/.test(t))) return bad(`${at}: tags is a non-empty list of words`)
      const provs = (m.sch.get('truth.fm.enum.provenance') || 'stated|adopted|derived').split('|')
      if (cd.provenance !== undefined && !provs.includes(cd.provenance)) return bad(`${at}: provenance is one of ${provs.join('|')}`)
      if (cd.provenance === 'derived' && !(Array.isArray(cd.derived_from) && cd.derived_from.length)) return bad(`${at}: a derived value names derived_from`)
      if (cd.full_text !== undefined && typeof cd.full_text !== 'boolean') return bad(`${at}: full_text is true or false`)
      // Every optional meaning field is one value on one line — a newline or a quote in it would write a
      // second key into the card (Codex P2 review R3). Lists are lists of such words.
      const word = v => oneLine(v) && !/["\[\],]/.test(v)
      if (cd.as_of !== undefined && !(oneLine(cd.as_of) && !cd.as_of.includes('"'))) return bad(`${at}: as_of is one line with no double quote`)
      if (cd.assumptions !== undefined && !(Array.isArray(cd.assumptions) && cd.assumptions.every(word))) return bad(`${at}: assumptions is a list of one-line premises (no quote, bracket or comma inside one)`)
      if (cd.derived_from !== undefined && !(Array.isArray(cd.derived_from) && cd.derived_from.length > 0 && cd.derived_from.every(x => isStr(x) && /^[tm][0-9]{3,}$/.test(x)))) return bad(`${at}: derived_from is a list of tNNN/mNNN ids`)
      if (!Array.isArray(op.evidence) || op.evidence.length === 0) return bad(`${at}: put needs its evidence — a fact with no grounding is not written`)
      const old = c.exists && c.evidence.ok ? c.evidence.doc.evidence : []
      const entries = []
      for (const [k, inp] of op.evidence.entries()) {
        if (isObj(inp) && 'keep' in inp) {
          const kept = old.find(e => e.id === inp.keep)
          if (!kept) return bad(`${at}.evidence[${k}]: keep ${inp.keep} — no such entry on ${id}`)
          const st = model.assess(id).S.evidence.find(x => x.id === kept.id)
          if (st && st.state === 'broken') return bad(`${at}.evidence[${k}]: ${kept.id} is broken (${st.reasons.join('; ')}) — a change does not carry a broken grounding forward`)
          entries.push({ ...kept, ...(inp.role ? { role: inp.role } : {}) })
          continue
        }
        const e = buildEntry(inp, `${at}.evidence[${k}]`)
        if (e === null) return null
        entries.push(e)
      }
      numberEntries(entries)
      const prim = entries.filter(e => e.role === 'primary')
      if (prim.length !== 1) return bad(`${at}: exactly one primary entry (got ${prim.length})`)
      const pm = model.material(prim[0].material)
      if (pm.origin === 'research' && (cd.provenance ?? 'stated') === 'stated') return bad(`${at}: the primary material is origin: research — nobody stated it; provenance adopted or derived`)
      const doc = { version: 1, truth: id, evidence: entries }
      const pe = parseEvidence(serializeEvidence(doc), id)
      if (!pe.ok) return bad(`${at}: the evidence would not parse: ${pe.diagnostics.map(d => d.detail).join(' · ')}`)
      afterEv = Buffer.from(serializeEvidence(doc), 'utf8')
      const claimLine = keepsClaim && cd.claim.includes('"') ? c.buf.toString('utf8').split('\n').find(l => /^claim[ \t]*:/.test(l))?.replace(/\r$/, '') : undefined
      afterCard = serializeCard(id, { ...cd, source: prim[0].material, ...(claimLine ? { claimLine } : {}) })
      const st = cardStructure(afterCard, id, m.sch)
      if (st.length) return bad(`${at}: the card it would write is not sound (${st.map(d => d.code).join(', ')}) — nothing written`)
      rec = { op: 'put' }
    } else {
      if (!c.exists) return bad(`${at}: ${id} does not exist — ${op.op} works on a current card`)
      if (op.op === 'delete') {
        rec = { op: 'delete', replaced_by: null }
        if (op.replaced_by !== undefined) {
          const r = isStr(op.replaced_by) ? canonId(op.replaced_by) : null
          if (!r || r === id) return bad(`${at}: replaced_by names another truth`)
          replacedBy = r; rec.replaced_by = r
        }
      } else {
        if (!c.evidence.ok) return bad(`${at}: ${id}'s evidence file does not parse — repair it with a put that restates the grounding`)
        if (c.structure.length) return bad(`${at}: ${id}'s card is not sound (${c.structure.map(d => d.code).join(', ')}) — repair it with a put; a change does not carry a damaged card forward`)
        rec = { op: op.op }
        let entries = c.evidence.doc.evidence.map(e => ({ ...e }))
        const fields = cardFields(c.buf)
        if (op.op === 'evidence-add') {
          const e = buildEntry({ ...op.entry, role: op.entry?.role ?? 'corroborating' }, `${at}.entry`)
          if (e === null) return null
          if (e.role === 'primary') return bad(`${at}: evidence-add adds a corroborating entry; use set-primary to move the primary`)
          entries.push(e); numberEntries(entries)
        } else if (op.op === 'evidence-remove') {
          if (!isStr(op.entry) || !E_ID.test(op.entry)) return bad(`${at}: entry is an eN id`)
          const e = entries.find(x => x.id === op.entry)
          if (!e) return bad(`${at}: ${id} has no ${op.entry}`)
          if (e.role === 'primary') return bad(`${at}: the primary cannot be removed — set another primary first, or delete the card`)
          entries = entries.filter(x => x.id !== op.entry)
        } else if (op.op === 'set-primary') {
          const e = entries.find(x => x.id === op.entry)
          if (!e) return bad(`${at}: ${id} has no ${op.entry}`)
          if ('legacy' in e) return bad(`${at}: ${op.entry} is a legacy unquoted id — it cannot carry the fact`)
          const st = model.assess(id).S.evidence.find(x => x.id === e.id)
          if (!st || st.state !== 'ok') return bad(`${at}: ${op.entry} is ${st?.state ?? 'unknown'} — the primary must be a sound grounding`)
          for (const x of entries) if (x.role === 'primary') x.role = 'corroborating'
          e.role = 'primary'
        } else if (op.op === 'rebind') {
          // A RECORDED JUDGMENT, not a mechanical refresh: somebody read the changed context (or the
          // correction) and says why the fact still stands on this quote. The quote must still seal.
          if (!oneLine(op.why)) return bad(`${at}: rebind needs "why" — what was read and why the fact still stands; the same quote being present is never enough`)
          const which = op.entries === 'all' ? entries.filter(e => !('legacy' in e)).map(e => e.id) : op.entries
          if (!Array.isArray(which) || which.length === 0 || !which.every(x => isStr(x) && E_ID.test(x))) return bad(`${at}: entries is "all" or a list of eN ids`)
          const reviewedFor = op.reviewed ?? []
          if (!Array.isArray(reviewedFor) || !reviewedFor.every(x => isStr(x) && /^m[0-9]+$/.test(x))) return bad(`${at}: reviewed is a list of correcting material ids`)
          for (const eid of which) {
            const e = entries.find(x => x.id === eid)
            if (!e || 'legacy' in e) return bad(`${at}: ${eid} is not a quoted entry of ${id}`)
            const mat = model.material(e.material)
            if (!mat.readable || mat.status === 'retracted') return bad(`${at}: ${e.material} cannot ground anything now — re-ground instead of rebinding`)
            const seal = quoteSeal(mat.body, e.quote)
            if (!seal.ok) return bad(`${at}: ${eid}'s quote is no longer sound in ${e.material} (${seal.why}) — re-ground the fact instead of rebinding`)
            e.rev_bound = mat.rev; e.rev_basis = 'rebind'
            e.anchor = anchorOf(mat.view(), e.quote, null)
            const corr = model.correctionsOf(e.material)
            const rv = (e.reviewed ?? []).filter(r => !reviewedFor.some(x => canonId(x) === r.correction))
            for (const cid of reviewedFor.map(x => canonId(x))) {
              const cor = corr.find(x => x.by === cid)
              if (!cor) return bad(`${at}: ${cid} does not correct ${e.material} — only an actual correction can be recorded as reviewed`)
              if (cor.byRev === null) return bad(`${at}: ${cid} cannot be read — its revision cannot be recorded`)
              rv.push({ correction: cid, rev: cor.byRev, fact: factIdentity(c, e) })   // the card's meaning is unchanged by a rebind
            }
            if (rv.length) e.reviewed = rv; else delete e.reviewed
          }
          rec = { op: 'rebind', entries: which, why: op.why, reviewed: reviewedFor.map(x => canonId(x)) }
        }
        const doc = { version: 1, truth: id, evidence: entries }
        const pe = parseEvidence(serializeEvidence(doc), id)
        if (!pe.ok) return bad(`${at}: the evidence would not parse: ${pe.diagnostics.map(d => d.detail).join(' · ')}`)
        afterEv = Buffer.from(serializeEvidence(doc), 'utf8')
        const prim = entries.find(e => e.role === 'primary')
        afterCard = prim.material === c.source ? c.buf : serializeCard(id, { ...fields, source: prim.material })
      }
    }
    afterExists.set(id, afterCard !== null)
    opPlans.push({ id, op, beforeCard, beforeEv, afterCard, afterEv, replacedBy, curUnit, rec })
  })
  if (errors.length) return { ok: false, errors }
  for (const p of opPlans) if (p.replacedBy !== null && !afterExists.get(p.replacedBy)) bad(`a deletion names ${p.replacedBy} as its replacement, which will not exist after the change`)

  // ---- every file the change writes, as whole before/after bytes (Codex P2 review R1) -----------
  // Cards and evidence (above), then the ledgers, the history and change-log records, the documents to
  // mark, and whatever an internal caller adds (adjudicate: verify.md lines, conflict entries opened,
  // the allocator). Nothing is computed at apply time: the marker holds these bytes, a first run and a
  // resume check EVERY one of them before writing any.
  const rel = p => p.startsWith(`${m.root}/`) ? p.slice(m.root.length + 1) : p
  const out = []                                     // { path, before, after }
  const add = (path, before, after) => { if (!(before === null && after === null) && !(before !== null && after !== null && before.equals(after))) out.push({ path, before, after }) }
  for (const p of opPlans) {
    add(rel(evidencePath(m, p.id)), p.beforeEv, p.afterEv)
    add(rel(cardPath(m, p.id)), p.beforeCard, p.afterCard)
  }

  // the conflict ledger: removals (each entry kept whole for the record) and internal additions
  const effectCards = new Set()
  const removedConflicts = []; const closedReviews = []
  const wantConf = (effects.conflicts_remove ?? []).length > 0 || (internal.conflictsAdd ?? []).length > 0
  const confB = readBuf(join(m.root, CONFLICTS_FILE)); const conf = confB === null ? null : parseConflicts(confB.toString('utf8'))
  if (wantConf && (conf === null || !conf.ok)) return { ok: false, errors: [`${CONFLICTS_FILE} cannot be read — a change to it is not made blind`] }
  if (wantConf) {
    let store = { version: 1, open: conf.open }
    for (const c of effects.conflicts_remove ?? []) {
      if (!(isStr(c) && /^c[0-9]{3,}$/.test(c))) { bad(`effects.conflicts_remove: ${JSON.stringify(c)} is not a cNNN id`); continue }
      const e = store.open.find(x => x.id === c)
      if (!e) continue                                // already removed — part of a change the mine carries
      for (const t of e.targets) effectCards.add(canonId(t) ?? t)
      removedConflicts.push({ id: c, entry: e })
      store = removeConflict(store, c).store
    }
    for (const e of internal.conflictsAdd ?? []) {
      const r = addConflict(store, e)
      if (!r.ok) { bad(`a conflict entry to open does not satisfy the ledger contract: ${r.diagnostics.map(d => d.detail).join(' · ')}`); continue }
      store = r.store
      for (const t of e.targets) effectCards.add(canonId(t) ?? t)
    }
    if (removedConflicts.length || (internal.conflictsAdd ?? []).length) add(CONFLICTS_FILE, confB, Buffer.from(serializeConflicts(store), 'utf8'))
  }
  // the currency-review ledger
  const wantCur = (effects.currency_remove ?? []).length > 0
  const curB = readBuf(join(m.root, CURRENCY_FILE)); const cur = curB === null ? null : parseCurrencyReview(curB.toString('utf8'))
  if (wantCur && (cur === null || !cur.ok)) return { ok: false, errors: [`${CURRENCY_FILE} cannot be read — a re-judgment is not recorded blind`] }
  if (wantCur) {
    let pending = cur.pending
    for (const r of effects.currency_remove) {
      if (!isObj(r) || !isStr(r.id) || !/^r[0-9]{3,}$/.test(r.id) || !isStr(r.line_sha) || !HEX64.test(r.line_sha)) { bad('effects.currency_remove: each item is {id: rNNN, line_sha: <64 hex>}'); continue }
      const e = pending.find(x => x.id === r.id)
      if (!e) continue
      if (e.line_sha !== r.line_sha) { bad(`${r.id} is not the judgment this change was decided against (line_sha differs)`); continue }
      for (const t of e.cards) effectCards.add(t)
      closedReviews.push({ id: r.id, line_sha: r.line_sha, entry: e })
      pending = pending.filter(x => x.id !== r.id)
    }
    if (closedReviews.length) add(CURRENCY_FILE, curB, Buffer.from(serializeCurrencyReview({ version: 1, pending }), 'utf8'))
  }
  if (internal.idSequencesAfter) add(ID_SEQUENCES_FILE, readBuf(join(m.root, ID_SEQUENCES_FILE)), internal.idSequencesAfter)
  for (const f of internal.files ?? []) add(f.path, readBuf(join(m.root, f.path)), f.after)
  if (errors.length) return { ok: false, errors }

  // the change log holds every key: the same key for another change is refused, wherever it was used —
  // BEFORE the no-op answer, so a key whose effects already landed cannot be reused for something else
  const logPath = join(m.truths, 'history', 'changes.jsonl')
  const lb = readBuf(logPath)
  let recorded = null
  if (lb !== null) {
    const lp = parseChangeLog(lb)
    if (!lp.ok) return { ok: false, errors: [`${rel(logPath)} does not parse — repair it before a change joins it`] }
    if (lp.entries.some(e => e.key === change.key && e.payload !== payload)) return { ok: false, errors: [`key '${change.key}' already names another change — one key names one decision`] }
    if (lp.entries.some(e => e.key === change.key)) recorded = rel(logPath)
  }
  for (const n of historyFilesOf(m)) {
    if (!/^t[0-9]{3,}\.jsonl$/.test(n)) continue
    const t = n.replace(/\.jsonl$/, '')
    const hp = parseHistory(readBuf(historyPath(m, t)) ?? Buffer.alloc(0), t)
    if (hp.ok && hp.entries.some(e => e.key === change.key && e.payload !== payload)) return { ok: false, errors: [`key '${change.key}' already names another change (in ${t}'s history) — one key names one decision`] }
    if (hp.ok && recorded === null && hp.entries.some(e => e.key === change.key)) recorded = `truths/history/${t}.jsonl`
  }
  // Nothing substantive left to write: every op is already carried and every effect already landed.
  if (out.length === 0) return { ok: true, plan: { key: change.key, payload, cards: [], files: [], satisfied, noop: true } }
  // A recorded key names ONE finished change. Work left under it now is not its retry (a retry of a
  // finished change finds nothing to write — the no-op above; an unfinished one resumes from its marker
  // before any plan is made). It is a NEW change that repeats an old one — a state returned to, A→B→A→B
  // — and it needs its own key: two changes under one identity would leave the history unable to tell
  // them apart (and their records unable to restore each).
  if (recorded !== null) return { ok: false, errors: [`key '${change.key}' is already recorded (${recorded}) as a finished change — this is a new change, even if it repeats that one; give it a new key`] }

  // ---- the records: one history line per truth touched, one change-log line for the change -------
  for (const p of opPlans) touched.add(p.id)
  for (const t of effectCards) if (model.card(t).exists) touched.add(t)
  const opRecords = []
  for (const t of [...touched].sort()) {
    const p = opPlans.find(x => x.id === t)
    const c = model.card(t)
    const before = p ? (p.beforeCard === null ? 'absent' : unitManifestDigest(p.beforeCard, p.beforeEv, t)) : c.unit
    const after = p ? (p.afterCard === null ? 'deleted' : unitManifestDigest(p.afterCard, p.afterEv, t)) : c.unit
    // The decision that caused this truth's change rides in its own history line as well as in the
    // change log, so "why was this card replaced?" is answered where its past is read (R5).
    const cause = (internal.decisions ?? []).find(d => Array.isArray(d.ops) && d.ops.includes(t)) ??
      (internal.decisions ?? []).find(d => d.review && Array.isArray(d.sides) && d.sides.includes(t)) ?? change.decision ?? null
    const causeRec = cause === null ? null : Object.fromEntries(Object.entries(cause).filter(([k]) => k !== 'ops'))
    const op = { ...(p ? p.rec : { op: 'ledger' }), ...(causeRec ? { decision: causeRec } : {}) }
    opRecords.push({ truth: t, before_digest: before, after_digest: after, ...op })
    const line = JSON.stringify({ key: change.key, payload, date, reason: change.reason, ruling: change.ruling ?? null, replaced_by: p?.replacedBy ?? null, before_digest: before, after_digest: after, before_card: p && p.beforeCard !== null ? p.beforeCard.toString('base64') : null, before_evidence: p && p.beforeEv !== null ? p.beforeEv.toString('base64') : null, op }) + '\n'
    const hb = readBuf(historyPath(m, t))
    if (hb !== null) {
      const hp = parseHistory(hb, t)
      if (!hp.ok) return { ok: false, errors: [`truths/history/${t}.jsonl does not parse — repair it before a change joins it`] }
    }
    add(rel(historyPath(m, t)), hb, Buffer.concat([hb ?? Buffer.alloc(0), Buffer.from(line, 'utf8')]))
  }
  // documents whose ground (cited ∪ required) the change touched — their plan bytes, marked
  const stalePlans = []
  for (const d of docIds(m)) {
    const pp = join(m.documents, d, 'plan.md')
    const b = readBuf(pp); if (b === null) continue
    const hit = docTruthIds(m, d).all.filter(t => touched.has(t))
    if (!hit.length) continue
    // a plan an internal caller already rewrites (retag's scope_tags) is marked on top of that rewrite —
    // one file, one planned after
    const prior = out.find(f => f.path === rel(pp))
    const base = prior ? prior.after : b
    const next = staleFrontmatter(base.toString('latin1'), `${date} truth apply ${change.key}: ${hit.join(' ')} changed`)
    if (next === null) return { ok: false, errors: [`documents/${d}/plan.md has no frontmatter to mark stale — repair it first`] }
    const after = Buffer.from(next, 'latin1')
    if (!after.equals(base)) { stalePlans.push(d); if (prior) prior.after = after; else add(rel(pp), b, after) }
  }
  const logLine = JSON.stringify({
    key: change.key, payload, date, reason: change.reason, ruling: change.ruling ?? null,
    decisions: internal.decisions ?? (change.decision ? [change.decision] : []),
    ops: opRecords,
    effects: { conflicts_remove: removedConflicts, currency_remove: closedReviews },
    files: out.map(f => ({ path: f.path, before_sha: f.before === null ? null : sha(f.before), after_sha: f.after === null ? null : sha(f.after) }))
  }) + '\n'
  add(rel(logPath), lb, Buffer.concat([lb ?? Buffer.alloc(0), Buffer.from(logLine, 'utf8')]))
  // order: evidence, cards, records, ledgers, the rest — and no path twice
  const rank = f => /\/evidence\//.test(f.path) ? 0 : /\/t[0-9]+\.md$/.test(f.path) ? 1 : /\/history\//.test(f.path) ? 2 : f.path.startsWith('.weavedoc-state/') ? 3 : 4
  out.sort((a, b) => rank(a) - rank(b))
  if (new Set(out.map(f => f.path)).size !== out.length) return { ok: false, errors: ['the change would write one file twice'] }
  return { ok: true, plan: { key: change.key, payload, cards: [...touched].sort(), files: out, satisfied, stale: stalePlans, effects: { conflicts_remove: removedConflicts.map(x => x.id), currency_remove: closedReviews.map(x => x.id) }, noop: false } }
}

// ---- the marker ---------------------------------------------------------------------------------
const b64 = b => b === null ? null : b.toString('base64')
const serializeMarker = p => JSON.stringify({ version: 1, key: p.key, payload: p.payload, cards: p.cards, files: p.files.map(f => ({ path: f.path, before: b64(f.before), before_sha: f.before === null ? null : sha(f.before), after: b64(f.after), after_sha: f.after === null ? null : sha(f.after) })) }, null, 2) + '\n'
function readMarker (m) {
  // ENOENT alone is absent; a marker that exists but cannot be read is a plan whose targets are unknown
  const s = readStateFile(join(m.root, INFLIGHT_FILE))
  if (s.state === 'absent') return { state: 'absent' }
  if (s.state === 'unreadable') return { state: 'damaged', why: `it cannot be read (${s.why})` }
  const r = parseInflight(s.buf.toString('utf8'), m)
  if (!r.ok) return { state: 'damaged', why: r.diagnostics.map(d => `${d.code}: ${d.detail}`).slice(0, 3).join(' · ') }
  return { state: 'present', plan: { key: r.key, payload: r.payload, cards: r.cards, files: r.files } }
}

// ---- applying: check EVERY file, then write -------------------------------------------------------
const shaOrNull = b => b === null ? null : sha(b)
// Where every planned file stands: 'before', 'after', or a third state. Only ENOENT is absent — a
// target that exists but cannot be read (a directory wearing its name, a read error) is a third state,
// never "not there yet" (Codex re-review F1).
function standing (m, plan) {
  const third = []
  const state = plan.files.map(f => {
    const r = readStateFile(join(m.root, f.path))
    if (r.state === 'unreadable') { third.push(`${f.path} (${r.why})`); return 'third' }
    const cs = r.state === 'absent' ? null : sha(r.buf)
    const want = f.before === null ? null : sha(f.before); const got = f.after === null ? null : sha(f.after)
    if (cs === got) return 'after'
    if (cs === want) return 'before'
    third.push(f.path); return 'third'
  })
  return { state, third }
}
const thirdError = third => `${third.join(', ')} hold${third.length === 1 ? 's' : ''} bytes that are neither the planned before nor after (or cannot be read) — a third state; nothing written (inspect, then resume or restore by hand)`
function transact (m, plan, hooks) {
  // 1. every file holds its before or its after — anything else is a third state and stops the run
  //    before a single byte is written
  const { state, third } = standing(m, plan)
  if (third.length) return { ok: false, error: thirdError(third) }
  // 2. write what is still at its before
  for (const [i, f] of plan.files.entries()) {
    if (state[i] === 'before') {
      const p = join(m.root, f.path)
      if (f.after === null) { try { unlinkSync(p) } catch (e) { if (e.code !== 'ENOENT') return { ok: false, error: `${f.path} could not be removed (${e.code}) — resume finishes it` } } } else {
        mkdirSync(p.slice(0, p.lastIndexOf('/')), { recursive: true })
        if (!writeAtomic(p, f.after)) return { ok: false, error: `${f.path} could not be written — resume finishes it` }
      }
    }
    hooks.at?.(`file:${i}`)
  }
  try { unlinkSync(join(m.root, INFLIGHT_FILE)) } catch (e) { if (e.code !== 'ENOENT') return { ok: false, error: `${INFLIGHT_FILE} could not be removed (${e.code}) — every file is written; resume removes it` } }
  return { ok: true }
}

// Apply a change object. `internal` is for code callers only (adjudicate); hooks.at(step) is for fault
// injection only (a test driver exits there).
// WD-IO-001 on the one write path (0.12.0 P4 gate — v3 retag's guard, kept for every writer): a planned
// file is root-relative, inside the mine, and reached through no symlink. A folder redirected outside
// the mine may be READ from wherever the user says; writing there is refused by name, before any marker.
// One path's fault, or null: root-relative, no '..', and no symlink (a Windows junction reads as one)
// on any segment that exists. `whole` includes the file itself (the marker, which is read and removed
// as well as created); a planned file is replaced by rename, so its own name is not followed.
function pathFault (m, rel, verb, whole) {
  if (/^([A-Za-z]:)?\//.test(rel) || rel.split('/').includes('..')) return `truth apply: refusing to ${verb} outside the project root: ${rel} — a folder configured outside the mine is read, never written; nothing written`
  let p = m.root
  const segs = rel.split('/')
  for (const seg of whole ? segs : segs.slice(0, -1)) {
    p = join(p, seg)
    try { if (lstatSync(p).isSymbolicLink()) return `truth apply: refusing to ${verb} through a symlink: ${p} — it leads outside what this mine owns; nothing written` } catch { break }
  }
  return null
}
function outsideRoot (m, plan) {
  for (const f of plan.files) { const e = pathFault(m, f.path, 'write', false); if (e) return e }
  return null
}
// The marker is created, read and removed by apply, resume and abort (Codex P4 review R3): the same
// boundary as every planned file, judged BEFORE the marker is touched in any way — a .weavedoc-state
// redirected outside the mine must not receive a marker, give one to read, or lose one.
const markerFault = (m, verb) => pathFault(m, INFLIGHT_FILE, verb, true) ?? (() => { const sf = stateWriteFault(m.root); return sf ? `truth apply: ${sf}; nothing written` : null })()
export function applyChange (m, change, internal = {}, hooks = {}) {
  if (hooks === undefined || (internal && typeof internal.at === 'function')) { hooks = internal; internal = {} }
  const mf = markerFault(m, 'write'); if (mf) return { ok: false, error: mf }
  const mk = readMarker(m)
  if (mk.state === 'damaged') return { ok: false, error: `${INFLIGHT_FILE} cannot be read as a plan (${mk.why}) — an unfinished apply whose targets are unknown; nothing written` }
  const payload = isObj(change) ? payloadOf(change, internal) : ''
  if (mk.state === 'present') {
    if (mk.plan.key !== change?.key || mk.plan.payload !== payload) return { ok: false, error: `truth apply '${mk.plan.key}' is unfinished — run 'weavedoc truth resume' (or abort it) before another change` }
    const out = outsideRoot(m, mk.plan); if (out) return { ok: false, error: out }
    const r = transact(m, mk.plan, hooks)
    return r.ok ? { ok: true, resumed: true, plan: mk.plan } : r
  }
  const pl = planChange(m, change, internal)
  if (!pl.ok) return { ok: false, errors: pl.errors }
  const plan = pl.plan
  if (plan.noop) return { ok: true, noop: true, plan }
  const out = outsideRoot(m, plan); if (out) return { ok: false, error: out }
  // the same check before the marker: a first run that would stop on a target it cannot read leaves
  // nothing behind, not even its marker
  const pre = standing(m, plan)
  if (pre.third.length || pre.state.some(s => s !== 'before')) return { ok: false, error: thirdError(pre.third.length ? pre.third : plan.files.filter((f, i) => pre.state[i] !== 'before').map(f => f.path)) }
  try { writeFileSync(join(m.root, INFLIGHT_FILE), serializeMarker(plan), { flag: 'wx' }) } catch (e) {
    return { ok: false, error: `${INFLIGHT_FILE} could not be created (${e.code}) — another apply holds it, or the state folder is not writable; nothing written` }
  }
  hooks.at?.('marker')
  const r = transact(m, plan, hooks)
  return r.ok ? { ok: true, plan } : r
}
export function resumeChange (m, hooks = {}) {
  const mf = markerFault(m, 'read'); if (mf) return { ok: false, error: mf }
  const mk = readMarker(m)
  if (mk.state === 'absent') return { ok: true, nothing: true }
  if (mk.state === 'damaged') return { ok: false, error: `${INFLIGHT_FILE} cannot be read as a plan (${mk.why}) — the targets are unknown; nothing written` }
  const out = outsideRoot(m, mk.plan); if (out) return { ok: false, error: out }
  const r = transact(m, mk.plan, hooks)
  return r.ok ? { ok: true, resumed: true, plan: mk.plan } : r
}
// Only while nothing of the change has landed: EVERY planned file still holds its before bytes (the
// ledgers, the records and the documents included). Anything further is finished by resume, never
// undone by deleting the marker — a marker deleted over half-applied bytes would hide what it names.
export function abortChange (m) {
  const mf = markerFault(m, 'remove'); if (mf) return { ok: false, error: mf }
  const mk = readMarker(m)
  if (mk.state === 'absent') return { ok: true, nothing: true }
  if (mk.state === 'damaged') return { ok: false, error: `${INFLIGHT_FILE} cannot be read as a plan (${mk.why}) — nothing can be judged; nothing written` }
  const { state, third } = standing(m, mk.plan)
  if (third.length) return { ok: false, error: thirdError(third) }
  for (const [i, f] of mk.plan.files.entries()) if (state[i] !== 'before') return { ok: false, error: `${f.path} is not at its planned before — the change is partly applied (or changed by hand); run 'weavedoc truth resume', or inspect` }
  try { unlinkSync(join(m.root, INFLIGHT_FILE)) } catch (e) { return { ok: false, error: `${INFLIGHT_FILE} could not be removed (${e.code})` } }
  return { ok: true, aborted: mk.plan.key }
}

export function cmdTruth (m, out, args, hooks = {}, raw = out) {
  const [mode, file, ...more] = args
  // the read-only faces (current-truth.mjs): an adopted artifact's current content, and the audit
  // reads of a fact's evidence and history
  if (mode === 'content' || mode === 'evidence' || mode === 'history' || mode === 'corrections') {
    if (!isV4(m)) { out(`truth ${mode}: schema 4 only — a v3 card holds its grounding in its own body`); return 2 }
    return cmdTruthRead(m, out, raw, args)
  }
  const report = (r, verb) => {
    if (!r.ok) {
      if (r.errors) { out(`truth ${verb}: ${r.errors.length} problem(s) — nothing written:`); for (const e of r.errors) out(`  ${e}`) } else out(`truth ${verb}: ${r.error}`)
      return r.errors ? 2 : 1
    }
    if (r.nothing) { out(`truth ${verb}: no unfinished apply`); return 0 }
    if (r.aborted) { out(`truth abort: '${r.aborted}' dropped before any of it landed`); return 0 }
    if (r.noop) { out(`truth ${verb}: '${r.plan.key}' — the mine already carries this change (${r.plan.satisfied.join(' ') || 'its effects'}); nothing written`); return 0 }
    const p = r.plan
    out(`truth ${verb}: '${p.key}'${r.resumed ? ' (resumed)' : ''} — ${p.files.length} file(s) written${p.effects?.conflicts_remove?.length ? `, conflicts removed ${p.effects.conflicts_remove.join(' ')}` : ''}${p.effects?.currency_remove?.length ? `, reviews closed ${p.effects.currency_remove.join(' ')}` : ''}${p.stale?.length ? `, stale ${p.stale.join(' ')}` : ''}`)
    return 0
  }
  if (mode === 'apply' && file && more.length === 0) {
    let change
    try { change = JSON.parse(readFileSync(file, 'utf8')) } catch (e) { out(`truth apply: cannot read '${file}' as JSON (${e.message}) — nothing written`); return 2 }
    const ph = resolvePlaceholders(m, change)
    if (!ph.ok) { out(`truth apply: ${ph.errors.length} problem(s) — nothing written:`); for (const e of ph.errors) out(`  ${e}`); return 2 }
    if (ph.already) { out(`truth apply: '${change.key}' was applied before (${ph.already}) — nothing written; a new change needs a new key`); return 0 }
    const rc = report(applyChange(m, ph.change, ph.internal ?? {}, hooks), 'apply')
    if (rc === 0 && ph.granted.length) out(`  granted: ${ph.granted.map(([l, id]) => `${l} → ${id}`).join(' · ')}`)
    return rc
  }
  if (mode === 'resume' && !file) return report(resumeChange(m, hooks), 'resume')
  if (mode === 'abort' && !file) return report(abortChange(m), 'abort')
  out(USAGE)
  return 2
}
// New ids and new conflicts inside the change file (0.12.7). A put may name its truth `new:<label>`
// and `effects.conflicts_add` may list ledger entries (targets may name `new:<label>` too); the
// allocator grants the ids here and its new state is written by the SAME transaction as the cards,
// evidence, history and ledger — so map no longer allocates one id per process, nor opens one conflict
// per call. A change whose key the change log already holds is not granted again: re-running the same
// file after it landed reports what it wrote and writes nothing (a retry never duplicates facts).
const LABEL = /^new:[A-Za-z0-9_.-]{1,40}$/
function resolvePlaceholders (m, change) {
  const errors = []
  if (!isObj(change)) return { ok: true, change, granted: [] }
  const ops = Array.isArray(change.ops) ? change.ops : []
  const adds = isObj(change.effects) ? change.effects.conflicts_add : undefined
  const labels = ops.filter(o => isObj(o) && isStr(o.truth) && o.truth.startsWith('new')).map(o => o.truth)
  if (labels.length === 0 && adds === undefined) return { ok: true, change, granted: [] }
  for (const l of labels) if (!LABEL.test(l)) errors.push(`'${l}' is not a new-fact label — write new:<label> (letters, digits, . _ -)`)
  if (new Set(labels).size !== labels.length) errors.push('a new:<label> names one new fact — the same label twice in one change')
  for (const o of ops) if (isObj(o) && isStr(o.truth) && LABEL.test(o.truth) && (o.op !== 'put' || (o.expect !== undefined && o.expect !== 'absent'))) errors.push(`${o.truth}: a new fact is a put with expect "absent" (or no expect)`)
  if (adds !== undefined && (!Array.isArray(adds) || !adds.every(isObj))) errors.push('effects.conflicts_add is a list of ledger entries {targets, candidates, note?, created?}')
  if (adds?.some?.(e => isObj(e) && e.id !== undefined)) errors.push('effects.conflicts_add: an entry carries no id — the allocator grants it')
  if (errors.length) return { ok: false, errors }
  // a key the change log already holds: this change (or one under its key) landed — never grant again
  const logB = (() => { try { return readFileSync(join(m.truths, 'history', 'changes.jsonl')) } catch { return null } })()
  if (logB && isStr(change.key)) {
    for (const line of logB.toString('utf8').split('\n')) {
      if (!line) continue
      let e; try { e = JSON.parse(line) } catch { continue }
      if (e?.key === change.key) return { ok: true, already: `facts ${(e.ops ?? []).map(o => o.truth).join(' ') || 'none'}`, change, granted: [] }
    }
  }
  const sb = (() => { try { return readFileSync(join(m.root, ID_SEQUENCES_FILE), 'utf8') } catch { return null } })()
  const seq = sb === null ? null : parseIdSequences(sb)
  if (seq === null || !seq.ok) return { ok: false, errors: [`${ID_SEQUENCES_FILE} cannot be read — new ids come only from the allocator`] }
  let next = seq.next
  const map = new Map(); const granted = []
  for (const l of labels) { const g = allocate(next, 'truth'); if (!g.ok) return { ok: false, errors: g.diagnostics.map(d => d.detail) }; map.set(l, g.id); granted.push([l, g.id]); next = g.next }
  const sub = t => isStr(t) && map.has(t) ? map.get(t) : t
  const conflictsAdd = []
  for (const e of adds ?? []) {
    const targets = Array.isArray(e.targets) ? e.targets.map(sub) : e.targets
    const unknown = (targets ?? []).filter(t => isStr(t) && t.startsWith('new'))
    if (unknown.length) return { ok: false, errors: [`effects.conflicts_add: ${unknown.join(' ')} names no new fact of this change`] }
    const g = allocate(next, 'conflict'); if (!g.ok) return { ok: false, errors: g.diagnostics.map(d => d.detail) }
    next = g.next
    conflictsAdd.push({ ...e, targets, id: g.id, created: e.created ?? today() })
    granted.push([`conflict ${conflictsAdd.length}`, g.id])
  }
  const effects = { ...change.effects }; delete effects.conflicts_add
  const resolved = { ...change, ops: ops.map(o => isObj(o) && map.has(o.truth) ? { ...o, truth: map.get(o.truth), expect: 'absent' } : o) }
  if (Object.keys(effects).length) resolved.effects = effects; else delete resolved.effects
  if (!resolved.ops.length) delete resolved.ops
  return { ok: true, change: resolved, internal: { conflictsAdd, idSequencesAfter: Buffer.from(serializeIdSequences(next), 'utf8') }, granted }
}

export const _internals = { planChange, readMarker, canon }
