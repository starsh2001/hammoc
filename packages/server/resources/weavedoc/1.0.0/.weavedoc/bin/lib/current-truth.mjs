// The current-truth readers of a schema-4 mine (current-truth plan §3.4, §5.1, §9.5) — search
// protocol 2, the scope list, the current content of an adopted full_text artifact, and the explicit
// audit reads of evidence, history and source lines. Every one of them judges a card through the ONE
// model (truth-model.mjs: openModel → assess → eligibility); none carries its own eligibility rule.
//
//   search  ranks CURRENT facts only: a card's claim, tags and meaning fields, and the content of an
//           explicitly adopted full_text artifact. Never a material fragment, an ordinary evidence
//           quote or a history line. k applies to ELIGIBLE results; a higher-ranked card that may not
//           answer is a narrow pending/blocked reference, never a fact, and never hides a lower one.
//   list    the whole filter range judged first (V/S/C/W of every card in it), then paged: per-tag
//           eligible/total/pending/review/unknown/uncurated, required tags with no eligible fact,
//           conflicts whose scope is unknown. A cursor is bound to the snapshot and the filter.
//   content the exact bytes of an adopted full_text artifact, after the same eligibility check.
//   evidence, history, sources   AUDIT reads — what grounded a fact, what it was before, where a
//           value appears in the sources. Labelled as such; never an answer path.
//
// One state per answer: everything a result rests on — the config and the schema (the authority, the
// folders, the ledger's name), every card and evidence file read (ranked or not), the materials and
// their frontmatter, the material and card lists, the ledgers, the marker and the journal — is in the
// model's snapshot, and drift() re-reads exactly that right before the
// answer is returned. A change in between → one more full read; a second → refusal. Nothing found is
// never "the mine lacks it".
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { canonId, listField } from './core.mjs'
import { cosine, readCached, retrievalConfig, runEmbed, unitKey } from './embed.mjs'
import { join, docIds, fwd, materialIds, mtitle, openMine, walkFiles } from './mine.mjs'
import { clearFileCaches, fmParse } from './read.mjs'
import { mappingState } from './coverage-model.mjs'
import { scanMarkdown } from './markdown-scan.mjs'
import { lexicalRank } from './search.mjs'
import { adjudicationLines, parseRelationLines } from './current-effect.mjs'
import {
  AUTHORITIES, INFLIGHT_FILE, compactFact, docTruthIds, eligibility, historyPath, openModel,
  parseChangeLog, parseHistory, parseInflight, readStateFile
} from './truth-model.mjs'

export const PROTOCOL = 2
const sha = b => createHash('sha256').update(b).digest('hex')
const fold = s => s.normalize('NFKC').toLowerCase()
const short = (s, n = 120) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n)}…` : t }
const RRF = 60

// The authority a read answers at: the one asked for, else the mine's own (config `authority`), else
// standard. strict: verified or carried only; standard/delegated: unverified too, labelled.
export function mineAuthority (m, given = null) {
  if (given !== null) return AUTHORITIES.includes(given) ? given : null
  const own = (m.cfg.flat.get('authority') ?? '').trim()
  return AUTHORITIES.includes(own) ? own : 'standard'
}

// What a card is searched by — the current fact and nothing else: claim, tags, the meaning fields,
// and for an explicitly adopted full_text artifact its current content.
export function cardSearchText (a) {
  if (!a.exists) return ''
  const c = a.card
  const parts = [c.claim, c.tags.join(' '), c.as_of, listField(c.assumptions ?? '').join(' '), c.provenance !== 'stated' ? c.provenance : '']
  if (c.full_text && a.primary && typeof a.primary.quote === 'string') parts.push(a.primary.quote)
  return parts.filter(Boolean).join('\n')
}

// One category per card, mutually exclusive, in this order — what a list summary counts and what a
// non-eligible reference says:
//   eligible   may be used as a fact at this authority
//   pending    an open conflict names it (contested) — never a single winner
//   review     a pre-v4 scoped/record awaits a re-judgment (currency review)
//   unknown    an axis cannot be read (ledger, marker, a ledger file) — unknown is not "fine"
//   inflight   a truth apply on it is unfinished
//   blocked    failed on these bytes, broken or retracted grounding, an unreadable card
//   uncurated  grounding needs a look (revision moved, a correction unreviewed) — cleanup debt
//   unverified (strict only) recorded but not verified
export const CATEGORIES = ['eligible', 'pending', 'review', 'unknown', 'inflight', 'blocked', 'uncurated', 'unverified']
export function categoryOf (a, el) {
  if (el.ok) return 'eligible'
  if (!a.exists) return 'blocked'
  if (a.C.state === 'contested') return 'pending'
  if (a.C.state === 'review') return 'review'
  if (a.V.state === 'unknown' || a.W.state === 'unknown' || a.C.state === 'unknown') return 'unknown'
  if (a.W.state === 'inflight') return 'inflight'
  if (a.V.state === 'failed' || a.S.state === 'broken' || a.S.state === 'retracted') return 'blocked'
  if (a.S.state === 'check') return 'uncurated'
  return 'unverified'
}
const ref = (row) => {
  const a = row.a
  const r = { id: row.id, category: row.cat, not_a_fact: true }
  if (a.exists) {
    r.axes = { V: a.V.state, S: a.S.state, C: a.C.state, W: a.W.state }
    r.blockers = row.el.blockers
    if (a.C.conflicts?.length) r.conflicts = a.C.conflicts
    if (a.C.review?.length) r.review = a.C.review
  } else r.blockers = ['missing or unreadable card']
  return r
}

// The whole mine judged once at one authority. A state that makes every answer unknown is a refusal,
// not a packet of nothing: the conflict ledger, the currency-review ledger, an unreadable marker.
function judgeAll (m, authority, { only = null, lazy = false } = {}) {
  const model = openModel(m)
  if (model.conflicts.state !== 'ok') return { model, refusal: { error: 'conflicts-unreadable', message: `.weavedoc-state/conflicts.json cannot be read (${model.conflicts.why}) — open conflicts are unknown, not zero; run 'weavedoc validate'` } }
  if (model.currency.state !== 'ok') return { model, refusal: { error: 'currency-unreadable', message: `.weavedoc-state/currency-review.json is ${model.currency.state} — pending re-judgments are unknown, not zero; run 'weavedoc validate'` } }
  if (model.writes.state === 'damaged') return { model, refusal: { error: 'inflight-unreadable', message: `${INFLIGHT_FILE} cannot be read — which cards are mid-write is unknown; 'weavedoc truth resume' or 'weavedoc validate' says why` } }
  const ids = model.truthIds()
  const rel = relationsOf(m, model)
  // A verify.md that exists but cannot be read leaves every judged pair unknown — which facts are bound
  // to a tighter one, which are a record with another side. A fact read without its pair has lost the
  // condition it holds under, so no answer is given; a verify.md that does not exist is no pair at all.
  if (!rel.known) return { model, refusal: { error: 'relations-unreadable', message: `${relOf(m, join(m.truths, 'verify.md'))} exists but ${rel.why} — which facts are bound or recorded with another is unknown, not none; no fact is answered without its pair. 'weavedoc validate' names the damage` } }
  const judged = new Map()
  const row = id => {
    if (!judged.has(id)) { const a = model.assess(id); const el = eligibility(a, authority); judged.set(id, { id, a, el, cat: categoryOf(a, el) }) }
    return judged.get(id)
  }
  // lazy: the cards are read, but a fact is judged only when a reader asks for it (row). A search judges
  // the facts its query matched, not the whole mine (0.12.3: judging all 3,167 facts of a real mine made
  // every lookup 1.3–4 s against 0.2 s for the schema-3 reader).
  if (lazy) { const known = new Set(ids); return { model, rel, ids, has: id => known.has(id), row } }
  const rows = []
  for (const id of ids) {
    const c = model.card(id)   // every card is read (and in the snapshot), in scope or not
    if (only && !only(c)) continue
    rows.push(row(id))
  }
  return { model, rows, rel }
}
// A card's search text without judging it — the same text cardSearchText gives its assessment.
const textOfCard = c => cardSearchText(!c.exists ? { exists: false } : { exists: true, card: c, primary: c.full_text && c.evidence?.ok ? c.evidence.doc.evidence.find(e => e.role === 'primary') : null })

// The judged pairs a fact stands in (truths/verify.md `## Adjudications`): a `record` (whose statement it
// is, is the subject — both stand, the other side goes with it), a `bind` (both constraints hold; the
// tighter governs), a `scoped` (both hold, each in its scope). Carried on the fact itself, so a reader
// keeps output-contract rule 5 without reading verify.md; the file is in the snapshot. A file that
// exists but cannot be read leaves the relations unknown — and judgeAll refuses (never "no pairs").
function relationsOf (m, model) {
  const p = join(m.truths, 'verify.md')
  const rs = readStateFile(p)
  model.files.set(relOf(m, p), tokenOf(rs))
  const map = new Map()
  if (rs.state === 'absent') return { known: true, map }
  const r = adjudicationLines(m)
  if (!r.readable) return { known: false, map, why: 'its ## Adjudications cannot be read' }
  // a relation line outside the section, or one that does not parse, is a pair no reader can see —
  // the shared structural reader decides (current-effect.mjs parseRelationLines), validate names it
  if (r.relOutside.length) return { known: false, map, why: `a [record]/[bind]/[scoped] line sits outside ## Adjudications (line ${r.relOutside.join(', ')})` }
  const pr = parseRelationLines(r.lines)
  if (pr.malformed.length) return { known: false, map, why: `a [record]/[bind]/[scoped] line does not parse (${pr.malformed.map(x => `line ${x.line}: ${x.why}`).join('; ')})` }
  for (const x of pr.relations) {
    const issue = short(x.issue)   // the issue the shared reader split from the tail, its quotes kept
    for (const id of x.ids) { const l = map.get(id) ?? []; l.push({ verdict: x.verdict, with: x.ids.filter(o => o !== id), tighter: x.tighter, issue }); map.set(id, l) }
  }
  return { known: true, map }
}
const withRelations = (fact, rel) => ({ ...fact, relations: rel.map.get(fact.id) ?? [] })
// The other side of each record or bind pair the facts stand in, whatever its rank or scope (output
// contract rule 5): a fact when it may be used at this authority, else a reference saying why not.
function relatedOf (facts, byId, rel, authority) {
  const related = []
  for (const f of facts) for (const r of f.relations) if (r.verdict !== 'scoped') for (const o of r.with) {
    if (facts.some(x => x.id === o) || related.some(x => x.id === o)) continue
    const row = byId.get(o)
    const via = { verdict: r.verdict, with: f.id }
    if (!row) { related.push({ id: o, category: 'blocked', not_a_fact: true, blockers: ['missing or unreadable card'], via }); continue }
    related.push(row.cat === 'eligible' ? { ...withRelations(compactFact(row.a, authority), rel), via } : { ...ref(row), via })
  }
  return related
}
// The one human face of a fact's judged pairs, for every reader that prints facts (search, pull):
// each pair under the fact, and the other side — its claim when it may be used, else why it may not
// (never stated as a fact). A side that is itself among the printed facts is pointed at, not repeated.
const PAIR_SENSE = { bind: 'both constraints hold; the tighter governs', record: 'both stand — one is what was said; keep the other side with it', scoped: 'both hold, each in its own scope' }
export function relationLines (f, related, indent = '      ') {
  const lines = []
  for (const r of f.relations ?? []) for (const o of r.with) {
    lines.push(`${indent}${r.verdict} with ${o}${r.verdict === 'bind' && r.tighter ? ` (tighter: ${r.tighter})` : ''} — ${r.issue} · ${PAIR_SENSE[r.verdict]}`)
    if (r.verdict === 'scoped') continue
    const x = related.find(y => y.id === o)
    if (!x) lines.push(`${indent}  ${o}: (among the facts above)`)
    else if (x.not_a_fact) lines.push(`${indent}  ${o} [${x.category}${x.blockers?.length ? `: ${x.blockers.join(' ')}` : ''}] — may not be used; not a fact`)
    else lines.push(`${indent}  ${o}: ${x.claim}${x.labels ? ` ${x.labels}` : ''} · ${x.verification.state}`)
  }
  return lines
}
// The snapshot's digest: what the answer rests on, as one short value.
const fingerprintOf = files => sha(Buffer.from([...files.entries()].sort((x, y) => x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0).map(([k, v]) => `${k}\u0000${v}`).join('\n'))).slice(0, 16)

const relOf = (m, p) => p.startsWith(`${m.root}/`) ? p.slice(m.root.length + 1) : p
const tokenOf = rs => rs.state === 'present' ? sha(rs.buf) : rs.state === 'absent' ? '-' : `!${rs.why}`
const bufToken = p => { try { return sha(readFileSync(p)) } catch { return '-' } }

// Read, then re-read what was read: drift() over the model's own snapshot. Returns the result of the
// one read that held still, or a refusal after two that did not. Every attempt opens the mine again
// from its settings: the config's and the schema's bytes are noted FIRST, then parsed — so the authority,
// the folders and the ledger's name an answer used are the ones its snapshot holds, and a retry never
// answers from the settings of the read that moved. `once` gets that fresh mine.
function stable (m, once, hooks, command) {
  let last = []
  for (let attempt = 0; attempt < 2; attempt++) {
    clearFileCaches()
    // the schema is SELECTED (openMine): the mine's own .weavedoc/schema when it exists, else the one
    // beside the runtime — both candidates are inputs, so one appearing or vanishing is a change of the
    // settings the answer used (Codex P3 re-review R1), not something the next read happens to see
    const cands = [m.config, join(m.root, '.weavedoc', 'schema'), ...(m.scriptDir ? [`${fwd(m.scriptDir)}/../schema`] : [m.schemaPath])]
    const pre = [...new Set(cands)].map(p => [relOf(m, p), bufToken(p)])
    const mm = m.scriptDir ? openMine(m.scriptDir, m.root) : m
    const r = once(mm)
    for (const [k, v] of pre) r.model?.files.set(k, v)
    if (r.refusal) return { protocol: PROTOCOL, command, ok: false, ...r.refusal }
    if (hooks.afterRead) hooks.afterRead(attempt)
    const moved = r.model.drift()
    if (moved.length === 0) return r.finish(fingerprintOf(r.model.files), attempt)
    last = moved
  }
  return { protocol: PROTOCOL, command, ok: false, error: 'mine-changed', changed: last.slice(0, 20), message: 'the mine changed while this read it, twice — an answer stitched from two states is not returned; read again when the writer is done' }
}

// A conflict reduced to what a reader needs to know it is there — never its quotes.
const conflictRef = e => ({ id: e.id, targets: e.targets, candidates: e.candidates.length, tags: [...new Set(e.candidates.flatMap(c => Array.isArray(c.tags) ? c.tags : []))], note: e.note ? short(e.note) : null })

// ---- search protocol 2 -------------------------------------------------------------------------------
// One read of the mine answers one query or several (0.12.4): the cards are read and ranked once, the
// embedding command runs once for every query, and each query gets its own packet. A fact is judged
// only when a query reaches it (judgeAll lazy).
//
// The fused ranking is judged the same way (counts.judged), and the semantic lane, which scores every
// current card, is walked, not taken whole: cards enter
// in score order until at least SEM_FLOOR have entered AND k eligible facts are among them. No
// eligible fact is cut above the k-th eligible one (the guarantee the whole-list fusion gave); the
// cards below the window are not judged, and `counts` count what entered (`lanes.semantic.window`).
const SEM_FLOOR = 30
export function searchCurrent (m, query, opts = {}, hooks = {}) {
  const queries = Array.isArray(query) ? query : [query]
  const many = Array.isArray(query)
  const k = opts.k ?? 8
  const cap = Math.max(k, 10)
  return stable(m, m => {
    const authority = mineAuthority(m, opts.authority ?? null)
    const j = judgeAll(m, authority, { lazy: true })
    if (j.refusal) return j
    const { model, ids } = j
    const byId = { get: id => j.has(id) ? j.row(id) : undefined }
    const texts = ids.map(id => textOfCard(model.head(id)))
    const folded = texts.map(fold)
    const cfg = retrievalConfig(m, opts.env ?? process.env)
    let semState = { state: 'not-configured' }
    let qvs = null; let vecs = null
    if (cfg.error) semState = { state: 'failed', reason: `retrieval config: ${cfg.error}` }
    else if (cfg.source === 'off') semState = { state: 'off' }
    else if (cfg.embed && opts.lexOnly) semState = { state: 'skipped (--lex-only)' }
    else if (cfg.embed) {
      // The same inputs as the lexical lane — current facts only; `search --prepare` embeds exactly these.
      const e = cfg.embed
      const qv = runEmbed(e, queries.map((q, n) => ({ id: `q${n}`, text: q })), 'query', m)
      if (!qv.ok) semState = { state: 'failed', reason: qv.error, helper: qv.helper }
      else {
        qvs = queries.map((q, n) => qv.vectors.get(`q${n}`))
        let missing = 0; let corrupt = 0
        vecs = texts.map(t => { if (t === '') return null; const c = readCached(m, e, unitKey(e, t)); if (c.state === 'ok') return c.vector; if (c.state === 'missing') missing++; else corrupt++; return null })
        semState = { state: missing + corrupt === 0 ? 'ran' : 'incomplete', model: e.model, revision: e.revision, missing, corrupt, helper: qv.helper }
        if (missing + corrupt > 0) semState.reason = `${missing + corrupt} card(s) have no usable cached vector — run 'weavedoc search --prepare'; the lane ranked only the rest (no other text stands in)`
      }
    }
    const targetless = model.conflicts.open.filter(e => e.targets.length === 0)
    const tlText = targetless.map(e => fold([e.note ?? '', ...e.candidates.map(c => `${c.claim} ${(c.tags ?? []).join(' ')}`)].join('\n')))

    const packets = queries.map((q, n) => {
      const lanes = { lexical: { state: 'ran' }, semantic: { ...semState } }
      const lex = lexicalRank(folded, q, texts.length)
      let sem = []
      if (qvs) {
        const sc = []
        vecs.forEach((v, i) => { if (v) sc.push([cosine(qvs[n], v), i]) })
        sc.sort((x, y) => y[0] - x[0] || x[1] - y[1])
        let eligibleIn = 0
        for (const [, i] of sc) {
          if (sem.length >= SEM_FLOOR && eligibleIn >= k) break
          sem.push(i)
          if (j.row(ids[i]).cat === 'eligible') eligibleIn++
        }
        lanes.semantic.window = sem.length
      }
      const s = new Map(); const by = new Map()
      lex.forEach((i, r) => { s.set(i, (s.get(i) ?? 0) + 1 / (RRF + r + 1)); by.set(i, { lexical: r + 1 }) })
      sem.forEach((i, r) => { s.set(i, (s.get(i) ?? 0) + 1 / (RRF + r + 1)); by.set(i, { ...(by.get(i) ?? {}), semantic: r + 1 }) })
      const ranked = [...s.entries()].sort((x, y) => y[1] - x[1] || x[0] - y[0]).map(([i]) => ({ i, lanes: by.get(i) }))

      const facts = []; const pending = []; const blocked = []
      let eligibleMatched = 0; let pendingMatched = 0; let blockedMatched = 0
      const conflictIds = new Set(); const reviewIds = new Set()
      // Judged in rank order until at least SEM_FLOOR matches are judged AND k eligible facts are found
      // (0.12.5): a common word matches hundreds of cards, and judging each one is a read of its card,
      // evidence and materials. Nothing eligible ranks above the k-th fact unjudged; counts count the
      // judged prefix (counts.judged of counts.matched).
      let judged = 0
      for (const { i, lanes: ln } of ranked) {
        if (judged >= SEM_FLOOR && facts.length >= k) break
        judged++
        const row = j.row(ids[i])
        if (row.cat === 'eligible') { eligibleMatched++; if (facts.length < k) facts.push(withRelations({ rank: facts.length + 1, ...compactFact(row.a, authority), lanes: ln }, j.rel)); continue }
        const r = { ...ref(row), lanes: ln }
        for (const c of r.conflicts ?? []) conflictIds.add(c)
        for (const c of r.review ?? []) reviewIds.add(c)
        if (row.cat === 'pending' || row.cat === 'review') { pendingMatched++; if (pending.length < cap) pending.push(r) } else { blockedMatched++; if (blocked.length < cap) blocked.push(r) }
      }
      // A conflict with no target cards is found by its candidates' words and tags — and said as
      // unknown-scope: which current fact it would touch is not known.
      const tlHits = lexicalRank(tlText, q, tlText.length).map(i => targetless[i])
      const related = relatedOf(facts, byId, j.rel, authority)
      const conflicts = model.conflicts.open.filter(e => conflictIds.has(e.id)).map(conflictRef)
      const reviews = model.currency.pending.filter(e => reviewIds.has(e.id)).map(e => ({ id: e.id, verdict: e.verdict, cards: e.cards }))
      const counts = { cards: ids.length, matched: ranked.length, judged, eligible_matched: eligibleMatched, facts: facts.length, pending_matched: pendingMatched, blocked_matched: blockedMatched, unknown_scope_matched: tlHits.length }
      return {
        protocol: PROTOCOL, command: 'search', ok: true, query: q, authority, k, lanes,
        facts, related,
        pending, pending_truncated: pendingMatched > pending.length,
        blocked, blocked_truncated: blockedMatched > blocked.length,
        conflicts, reviews,
        unknown_scope: tlHits.slice(0, cap).map(conflictRef), unknown_scope_truncated: tlHits.length > cap,
        ...(tlHits.length > cap ? { conflicts_next: CONFLICTS_NEXT([]) } : {}),
        counts,
        corpus: { kind: 'current truths — claim, tags, meaning fields, adopted full_text content; no material fragment, evidence quote or history', cards: ids.length },
        none_found: ranked.length === 0 && tlHits.length === 0,
        note: facts.length
          ? 'facts are the current, eligible truths at this authority; pending/blocked are references, never answers. A rank is a position, never a confidence. Not found here is not proof the mine lacks it.'
          : 'no eligible current fact matched. That is not proof the mine lacks it — pending/blocked/unknown_scope say what is unresolved; a value only in a source is cleanup work (search --sources), not an answer.'
      }
    })
    model.saveHeads()
    return {
      model,
      finish: (fp, attempt) => {
        for (const p of packets) { p.corpus.fingerprint = fp; p.retried = attempt }
        return many ? { protocol: PROTOCOL, command: 'search', ok: true, queries: packets } : packets[0]
      }
    }
  }, hooks, 'search')
}

// The units `search --prepare` embeds on a schema-4 mine: the same current texts the lane ranks.
export function currentEmbedUnits (m) {
  const model = openModel(m)
  const units = model.truthIds().map(id => textOfCard(model.head(id))).filter(t => t !== '').map(input => ({ input }))
  model.saveHeads()
  return units
}

// ---- list: the filter range, judged whole, then paged ----------------------------------------------
const b64u = s => Buffer.from(s, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const unb64u = s => { try { return Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8') } catch { return null } }
const requiredTags = m => { try { return listField(fmParse(readFileSync(m.project, 'utf8')).get('required_tags') ?? '') } catch { return null } }
// where the conflict references a page cut short are read to the end
const CONFLICTS_NEXT = tags => `weavedoc list --conflicts${tags.length ? ` --tags ${tags.join(',')}` : ''} --json [--page-size <n>] [--cursor <c>]`

export function listCurrent (m, opts = {}, hooks = {}) {
  const tags = [...new Set(opts.tags ?? [])].sort()
  const size = opts.pageSize ?? 50
  // `conflicts`: the pages are the conflict references of the range (in scope, then unknown-scope)
  const section = opts.section === 'conflicts' ? 'conflicts' : 'facts'
  // the authority ASKED for: the mine's own is resolved from the config, which the snapshot holds — a
  // config change moves the fingerprint, and the cursor is stale
  const filterKey = sha(Buffer.from(JSON.stringify({ tags, authority: opts.authority ?? 'mine', size, section }))).slice(0, 16)
  let offset = 0; let want = null
  if (opts.cursor) {
    const c = (() => { try { return JSON.parse(unb64u(opts.cursor) ?? '') } catch { return null } })()
    if (!c || c.p !== PROTOCOL || typeof c.fp !== 'string' || typeof c.f !== 'string' || !Number.isInteger(c.o) || c.o < 0) return { protocol: PROTOCOL, command: 'list', ok: false, error: 'cursor-malformed', message: 'the cursor is not one this command issued' }
    if (c.f !== filterKey) return { protocol: PROTOCOL, command: 'list', ok: false, error: 'cursor-filter', message: 'the cursor belongs to another filter (tags, authority, page size or --conflicts) — start the list again' }
    offset = c.o; want = c.fp
  }
  return stable(m, m => {
    const authority = mineAuthority(m, opts.authority ?? null)
    const inScope = c => tags.length === 0 || (c.exists && c.tags.some(t => tags.includes(t)))
    const j = judgeAll(m, authority, { only: inScope })
    if (j.refusal) return j
    const { model, rows } = j
    // project.md's required_tags are an input of this answer
    const pb = readStateFile(m.project)
    model.files.set('project.md', pb.state === 'present' ? sha(pb.buf) : pb.state === 'absent' ? '-' : `!${pb.why}`)
    rows.sort((x, y) => x.id < y.id ? -1 : x.id > y.id ? 1 : 0)
    const zero = () => Object.fromEntries(CATEGORIES.map(c => [c, 0]))
    const total = { total: rows.length, ...zero() }
    const byTag = new Map()
    for (const r of rows) {
      total[r.cat]++
      for (const t of r.a.exists ? r.a.card.tags : []) {
        if (tags.length && !tags.includes(t)) continue
        const b = byTag.get(t) ?? { tag: t, total: 0, ...zero() }
        b.total++; b[r.cat]++; byTag.set(t, b)
      }
    }
    for (const t of tags) if (!byTag.has(t)) byTag.set(t, { tag: t, total: 0, ...zero() })
    const req = requiredTags(m)
    const warnings = []
    if (req === null) warnings.push({ code: 'REQUIRED-TAGS-UNREADABLE', message: 'project.md cannot be read — which tags are required is unknown' })
    const required = (req ?? []).filter(t => tags.length === 0 || tags.includes(t)).map(t => ({ tag: t, eligible: byTag.get(t)?.eligible ?? 0, total: byTag.get(t)?.total ?? 0 }))
    for (const r of required) if (r.eligible === 0) warnings.push({ code: 'REQUIRED-TAG-NO-ELIGIBLE', tag: r.tag, message: `required tag '${r.tag}' has no eligible current fact (${r.total} card(s) carry it)` })
    // conflicts in scope: by their target cards, or — with no target — by their candidates' tags; a
    // conflict with neither is unknown-scope and is shown on every list (it may belong to any range)
    const scopeIds = new Set(rows.map(r => r.id))
    const conflictsIn = []; const unknownScope = []
    for (const e of model.conflicts.open) {
      const ctags = [...new Set(e.candidates.flatMap(c => Array.isArray(c.tags) ? c.tags : []))]
      if (e.targets.some(t => scopeIds.has(canonId(t) ?? t))) conflictsIn.push(conflictRef(e))
      else if (e.targets.length === 0 && ctags.length && (tags.length === 0 || ctags.some(t => tags.includes(t)))) conflictsIn.push({ ...conflictRef(e), targetless: true })
      else if (e.targets.length === 0 && ctags.length === 0) unknownScope.push(conflictRef(e))
    }
    if (unknownScope.length) warnings.push({ code: 'UNKNOWN-SCOPE-PENDING', count: unknownScope.length, message: `${unknownScope.length} open conflict(s) name no card and no tag — which range they touch is unknown; they may bear on this one` })
    // Material cleanup debt — apart from the cards' own review debt (uncurated): a live material no card
    // cites and no coverage record names (coverage-model's mappingState, the one judgment status and map
    // read). Its facts were never extracted, so which tags it would carry is unknown — it is shown on
    // every list, tag filter or not. Its inputs (coverage.md, every material's frontmatter, the
    // evidence files) are noted in the snapshot before the judgment reads them.
    const cov = join(m.truths, 'coverage.md')
    model.files.set(relOf(m, cov), bufToken(cov))
    model.correctionsOf('')
    const ms = mappingState(m)
    const materials = ms.unknown
      ? { unknown: true }
      : { unknown: false, live: ms.nLive, unmapped: ms.unmapped.length, unmapped_ids: ms.unmapped.slice(0, 50), unmapped_truncated: ms.unmapped.length > 50, carded_without_record: ms.carded.length }
    if (ms.unknown) warnings.push({ code: 'MATERIAL-DEBT-UNKNOWN', message: 'truths/coverage.md cannot be read to its end — which materials were never mapped is unknown, not none' })
    else if (ms.unmapped.length) warnings.push({ code: 'UNMAPPED-MATERIALS', count: ms.unmapped.length, message: `${ms.unmapped.length} live material(s) hold no card and no coverage record (${ms.unmapped.slice(0, 6).join(' ')}${ms.unmapped.length > 6 ? ' …' : ''}) — material cleanup debt for map; their facts were never extracted, so their tag range is unknown and they may bear on this one` })
    const summary = { authority, filter: { tags }, ...total, by_tag: [...byTag.values()].sort((x, y) => x.tag < y.tag ? -1 : 1), required, conflicts: conflictsIn.length, unknown_scope: unknownScope.length, materials }
    const DETAIL = 50
    const allConflicts = [...conflictsIn, ...unknownScope.map(c => ({ ...c, unknown_scope: true }))]
    const listed = section === 'conflicts' ? allConflicts : rows
    const page = listed.slice(offset, offset + size)
    const items = section === 'conflicts' ? page : page.map(r => r.cat === 'eligible' ? withRelations({ ...compactFact(r.a, authority), category: 'eligible' }, j.rel) : ref(r))
    const end = offset + size >= listed.length
    const cut = conflictsIn.length > DETAIL || unknownScope.length > DETAIL
    const packet = {
      protocol: PROTOCOL, command: 'list', ok: true, section, summary, warnings,
      conflicts: conflictsIn.slice(0, DETAIL), conflicts_truncated: conflictsIn.length > DETAIL,
      unknown_scope: unknownScope.slice(0, DETAIL), unknown_scope_truncated: unknownScope.length > DETAIL,
      ...(cut ? { conflicts_next: CONFLICTS_NEXT(tags) } : {}),
      items,
      page: { offset, size, returned: items.length, page_complete: true, end_of_list: end, next_cursor: null },
      note: `the summary counts the WHOLE filter range, judged before paging${section === 'conflicts' ? '; the items are its open conflict references (in scope, then unknown-scope), never facts' : ''}. page_complete: this page came back whole; end_of_list: no page follows. Neither says a client read every page, nor that the mine's cleanup is done.`
    }
    return {
      model,
      finish: (fp, attempt) => {
        if (want !== null && want !== fp) return { protocol: PROTOCOL, command: 'list', ok: false, error: 'cursor-stale', message: 'the mine changed since the first page of this list — pages from two states are never joined; start the list again' }
        packet.summary.fingerprint = fp; packet.retried = attempt
        if (!end) packet.page.next_cursor = b64u(JSON.stringify({ p: PROTOCOL, fp, f: filterKey, o: offset + size }))
        if (offset > 0 && offset >= listed.length) return { protocol: PROTOCOL, command: 'list', ok: false, error: 'cursor-malformed', message: 'the cursor points past the end of this list' }
        return packet
      }
    }
  }, hooks, 'list')
}

// ---- truth content: the exact bytes of an adopted full_text artifact ---------------------------------
export function contentOf (m, id, opts = {}) {
  const tid = canonId(id) ?? id
  return stable(m, m => {
    const authority = mineAuthority(m, opts.authority ?? null)
    const j = judgeAll(m, authority, { only: c => c.id === tid })
    if (j.refusal) return j
    const row = j.rows[0]
    const fail = (error, message) => ({ model: j.model, finish: () => ({ protocol: PROTOCOL, command: 'content', ok: false, id: tid, error, message }) })
    if (!row || !row.a.exists) return fail('no-such-truth', `${tid} is not a current truth`)
    if (!row.a.card.full_text) return fail('not-an-artifact', `${tid} is not an adopted full_text artifact — its current fact is its claim; its sources are an audit read ('weavedoc truth evidence ${tid}'), never its content`)
    if (!row.el.ok) return fail('not-eligible', `${tid} may not be used at ${authority}: ${row.el.blockers.join(', ')}`)
    const p = row.a.primary
    const bytes = Buffer.from(p.quote, 'utf8')
    if (sha(bytes) !== p.quote_sha) return fail('digest-mismatch', `${tid}'s content does not match its recorded digest`)
    return { model: j.model, finish: fp => ({ protocol: PROTOCOL, command: 'content', ok: true, id: tid, authority, content: p.quote, content_sha: p.quote_sha, bytes: bytes.length, material: p.material, fingerprint: fp }) }
  }, {}, 'content')
}

// ---- audit reads: evidence and history ------------------------------------------------------------------
export function evidenceOf (m, id) {
  const tid = canonId(id) ?? id
  const model = openModel(m)
  const c = model.card(tid)
  if (!c.exists) return { protocol: PROTOCOL, command: 'evidence', ok: false, id: tid, error: 'no-such-truth', message: `${tid} is not a current truth (its history may still hold it: 'weavedoc truth history ${tid}')` }
  const a = model.assess(tid)
  const entries = c.evidence.ok ? c.evidence.doc.evidence.map(e => {
    const st = a.S.evidence.find(x => x.id === e.id)
    return { ...e, state: st?.state ?? 'unknown', reasons: st?.reasons ?? [] }
  }) : []
  return { protocol: PROTOCOL, command: 'evidence', ok: true, audit: true, id: tid, unit: c.unit, claim: c.claim, S: { state: a.S.state, reasons: a.S.reasons }, evidence_readable: c.evidence.ok, entries, note: 'an AUDIT read — what grounds this fact, with each entry\'s state. A quote here is a source line, not a current fact; answer from the claim.' }
}

export function historyOf (m, id) {
  const tid = canonId(id) ?? id
  const hs = readStateFile(historyPath(m, tid))
  if (hs.state === 'unreadable') return { protocol: PROTOCOL, command: 'history', ok: false, id: tid, error: 'history-unreadable', message: `truths/history/${tid}.jsonl cannot be read (${hs.why})` }
  const hp = hs.state === 'absent' ? { ok: true, entries: [] } : parseHistory(hs.buf, tid)
  if (!hp.ok) return { protocol: PROTOCOL, command: 'history', ok: false, id: tid, error: 'history-malformed', message: `truths/history/${tid}.jsonl does not parse (${hp.diagnostics.map(d => d.code).join(', ')}) — its past cannot be read as a record` }
  // a change whose marker still stands is not finished: its lines are shown as in flight, never as done
  const mk = readStateFile(join(m.root, INFLIGHT_FILE))
  let inflight = null
  if (mk.state === 'unreadable') inflight = { unknown: true }
  else if (mk.state === 'present') { const r = parseInflight(mk.buf.toString('utf8'), m); inflight = r.ok ? { key: r.key } : { unknown: true } }
  const lb = readStateFile(join(m.truths, 'history', 'changes.jsonl'))
  const log = lb.state === 'present' ? parseChangeLog(lb.buf) : { ok: lb.state === 'absent', entries: [] }
  const decisionsOf = key => {
    if (!log.ok) return null
    const e = log.entries.find(x => x.key === key)
    return e ? (e.decisions ?? []).filter(d => (d.ops ?? []).includes(tid) || (d.sides ?? []).includes(tid) || d.from === tid || d.to === tid) : []
  }
  const dec = b => b === null ? null : Buffer.from(b, 'base64').toString('utf8')
  const entries = hp.entries.map((e, i) => {
    const state = inflight?.unknown ? 'unknown (the truth-apply marker cannot be read)' : inflight && inflight.key === e.key ? 'in flight — not a finished change' : 'committed'
    let before_evidence = null
    if (e.before_evidence) { try { before_evidence = JSON.parse(dec(e.before_evidence)) } catch { before_evidence = { unreadable: true } } }
    return { n: i + 1, key: e.key, state, date: e.date, reason: e.reason, ruling: e.ruling, op: e.op ?? null, replaced_by: e.replaced_by, before_digest: e.before_digest, after_digest: e.after_digest, before_card: dec(e.before_card), before_evidence, decisions: decisionsOf(e.key) }
  })
  return { protocol: PROTOCOL, command: 'history', ok: true, audit: true, id: tid, exists_now: readStateFile(join(m.truths, `${tid}.md`)).state === 'present', change_log_readable: log.ok, entries, note: 'an AUDIT read — what this fact was, why it changed and on whose ruling. A past value here is never the current fact.' }
}

// ---- search --sources: where a value appears in the sources (cleanup leads) --------------------------
// Ranks every evidence quote and every non-blank material body line. An explicit audit path: a hit is
// a lead for map's cleanup ("this value is only in a source — re-atomize or rule it"), never an answer.
export function searchSources (m, query, opts = {}, hooks = {}) {
  const k = opts.k ?? 8
  return stable(m, m => {
    const model = openModel(m)
    const units = []; const heads = []
    for (const id of model.truthIds()) {
      const c = model.card(id)
      if (!c.exists || !c.evidence.ok) continue
      for (const e of c.evidence.doc.evidence) if (typeof e.quote === 'string') units.push({ kind: 'evidence-quote', truth: id, entry: e.id, role: e.role, material: e.material, text: e.quote })
    }
    for (const mid of [...new Set(materialIds(m))]) {
      const mat = model.material(mid)
      if (!mat.exists || !mat.readable) continue
      const head = mat.latin1.slice(0, mat.latin1.length - mat.body.length)
      const startLine = head.split('\n').length
      // the material's own head — what it is and where it came from (title, original path, topics). An image's
      // body describes the picture and names no one; its subject is only here (0.12.9: a person's reference
      // picture was unfindable by the person's name, while a plain file search finds it by its path). Heads are
      // ranked among heads — a few against a hundred thousand body lines, they never surfaced — like a file list.
      const said = Buffer.from(head, 'latin1').toString('utf8').split('\n').filter(l => /^(title|source_path|topics):/.test(l)).join(' · ')
      if (said) heads.push({ kind: 'material-head', material: mid, line: 1, retracted: mat.status === 'retracted', text: said })
      Buffer.from(mat.body, 'latin1').toString('utf8').split('\n').forEach((l, i) => { if (/\S/.test(l)) units.push({ kind: 'material-line', material: mid, line: startLine + i, retracted: mat.status === 'retracted', text: l }) })
    }
    const lead = u => ({ ...u, text: short(u.text, 300), label: 'cleanup lead — not a current fact' })
    const hits = lexicalRank(units.map(u => fold(u.text)), query, k).map(i => lead(units[i]))
    const materials = lexicalRank(heads.map(u => fold(u.text)), query, Math.min(k, 5)).map(i => lead(heads[i]))
    const packet = { protocol: PROTOCOL, command: 'sources', ok: true, audit: true, query, materials, hits, counts: { units: units.length, heads: heads.length, hits: hits.length, materials: materials.length }, note: 'an AUDIT search of evidence quotes and material lines. A value found only here is not an answer: map re-atomizes or rules it. Not found here is not proof the sources lack it.' }
    return { model, finish: (fp, attempt) => { packet.fingerprint = fp; packet.retried = attempt; return packet } }
  }, hooks, 'sources')
}

// ---- pull, impact, effects on schema 4 --------------------------------------------------------------------
// pull <term>: the cards whose tags carry the term or whose current text holds it — the eligible ones as
// facts, the rest as references with why. The same model and eligibility as search and list.
export function pullCurrent (m, out, term) {
  if (!term) { out('usage: weavedoc pull <term>'); return 2 }
  const p = stable(m, m => {
    const authority = mineAuthority(m)
    const j = judgeAll(m, authority)
    if (j.refusal) return j
    const f = fold(term)
    const hit = j.rows.filter(r => r.a.exists && (r.a.card.tags.some(t => fold(t) === f) || fold(cardSearchText(r.a)).includes(f)))
    const facts = hit.filter(r => r.cat === 'eligible').map(r => withRelations(compactFact(r.a, authority), j.rel))
    const related = relatedOf(facts, new Map(j.rows.map(r => [r.id, r])), j.rel, authority)
    return { model: j.model, finish: fp => ({ ok: true, hit, facts, related, authority, fp }) }
  }, {}, 'pull')
  if (!p.ok) { out(`pull: ${p.error ? `${p.error} — ` : ''}${p.message}`); return 1 }
  out(`pull '${term}' — current truths at ${p.authority} (snapshot ${p.fp}):`)
  const no = p.hit.filter(r => r.cat !== 'eligible')
  for (const c of p.facts) {
    out(`  ${c.id}: ${c.claim}${c.labels ? ` ${c.labels}` : ''} — ${c.cite?.material ?? '?'}${c.cite?.location ? ` ${c.cite.location}` : ''} · ${c.verification.state}${c.verification.state === 'unverified' ? ' (recorded, not verified)' : c.verification.state === 'carried' ? ' (carried from v3)' : ''}${c.full_text ? ` · full text: weavedoc truth content ${c.id}` : ''}`)
    for (const l of relationLines(c, p.related)) out(l)
  }
  if (no.length) out(`  not usable as facts (${no.length}): ${no.map(r => `${r.id} [${r.cat}: ${r.el.blockers.join(' ')}]`).join(' · ')}`)
  if (!p.hit.length) out('  (none) — that is not proof the mine lacks it; try another word, search, or list --tags')
  return 0
}

// impact <mNNN>: the corrections aimed at it, the truths grounded on it (primary or corroborating, from
// the evidence files), and the documents whose ground (cited ∪ required) holds one of those truths.
export function impactCurrent (m, out, mid) {
  const id = canonId(mid) ?? mid
  const model = openModel(m)
  const mat = model.material(id)
  if (!mat.exists) { out(`no such material: ${mid}`); return 2 }
  out(`impact of material ${id} (${mtitle(m, id)}):`)
  out('  -- materials that correct it --')
  const cors = model.correctionsOf(id)
  for (const c of cors) out(`  ${c.by}: ${id}${c.section ? ` ${c.section}` : ''} (${c.scope === 'section' ? `section ${c.heads.join(' > ')}` : 'section not resolvable — the whole material'})`)
  // A RETRACTED corrector grounds nothing, so the model drops it from the effects — but dropping its row
  // here would leave the reader believing the passage was never contested at all (0.11's rule, kept on
  // schema 4): the row stays, the withdrawal named on it.
  const withdrawn = materialIds(m).filter(c => c !== id).map(c => model.material(c)).filter(c => c.exists && c.readable && c.status === 'retracted' && listField(fmParse(Buffer.from(c.latin1, 'latin1').toString('utf8')).get('corrects') ?? '').some(r => (canonId(/^(m[0-9]+)/.exec(r.trim())?.[1] ?? '') ?? '') === id))
  for (const c of withdrawn) out(`  ${c.id}: ${id} — RETRACTED: its correction no longer stands (the material grounds nothing since its retraction)`)
  if (!cors.length && !withdrawn.length) out('  (none)')
  out('  -- truths grounded on it (evidence files) --')
  const grounded = []
  for (const t of model.truthIds()) {
    const c = model.card(t)
    if (!c.exists || !c.evidence.ok) continue
    const es = c.evidence.doc.evidence.filter(e => e.material === id)
    if (!es.length) continue
    grounded.push(t)
    const a = model.assess(t)
    out(`  ${t}: ${c.claim} — ${es.map(e => `${e.role}${'legacy' in e ? ' (legacy, unquoted)' : ''}`).join(', ')} · S ${a.S.state}`)
  }
  if (!grounded.length) out('  (none)')
  out('  -- documents whose ground holds those truths (cited ∪ required) --')
  let n = 0
  for (const d of docIds(m)) {
    const g = docTruthIds(m, d).all.filter(t => grounded.includes(t))
    if (g.length) { out(`  documents/${d}/plan.md: ${g.join(' ')}`); n++ }
  }
  if (!n) out('  (none)')
  const rel = p => (p.startsWith(`${m.root}/`) ? p.slice(m.root.length + 1) : p)
  const idRx = new RegExp(`\\b${id}\\b`)
  const named = walkFiles(m.documents).filter(f => { try { return idRx.test(readFileSync(f, 'utf8')) } catch { return false } })
  if (named.length) { out('  -- documents naming the material id --'); for (const f of named) out(`  ${rel(f)}`) }
  return 0
}

// effects: what corrections and retractions put out of force NOW — the cards whose grounding a
// correction reaches (S check until reviewed) or a retraction removed. Displacement has no schema-4 role.
export function effectsCurrent (m, out, args) {
  const json = args.includes('--json')
  if (args.some(a => a !== '--json')) { out('usage: weavedoc effects [--json]'); return 2 }
  const model = openModel(m)
  const rows = []
  for (const t of model.truthIds()) {
    const a = model.assess(t)
    if (!a.exists) continue
    for (const st of a.S.evidence) {
      if (st.codes.includes('EVIDENCE-CORRECTION-UNREVIEWED') || st.state === 'retracted') rows.push({ truth: t, entry: st.id, role: st.role, material: st.material, state: st.state, reasons: st.reasons })
    }
  }
  const p = { protocol: PROTOCOL, command: 'effects', ok: true, displacements: 'not used on schema 4 — a ruling is applied by truth apply; material lines answer nothing', affected: rows }
  if (json) { out(JSON.stringify(p)); return 0 }
  out(`effects (schema 4): ${rows.length} evidence entr${rows.length === 1 ? 'y' : 'ies'} put out of force by a correction or a retraction`)
  for (const r of rows) out(`  ${r.truth} ${r.entry} (${r.role}, ${r.material}): ${r.state} — ${r.reasons.join('; ')}`)
  out('  displacements: not used on schema 4')
  return 0
}


// ---- the CLI faces -------------------------------------------------------------------------------------
const LIST_USAGE = 'usage: weavedoc list [--json] [--tags <a,b,…>] [--authority strict|standard|delegated] [--conflicts] [--page-size <n>] [--cursor <c>]'
export function cmdList (m, out, args) {
  const a = [...args]
  const flag = f => { const i = a.indexOf(f); if (i < 0) return false; a.splice(i, 1); return true }
  const val = f => { const i = a.indexOf(f); if (i < 0) return null; const v = a[i + 1]; a.splice(i, 2); return v ?? '' }
  const json = flag('--json')
  const conflictsOnly = flag('--conflicts')
  const tg = val('--tags'); const auth = val('--authority'); const ps = val('--page-size'); const cursor = val('--cursor')
  if (a.length || tg === '' || cursor === '' || (auth !== null && mineAuthority(m, auth) === null)) { out(LIST_USAGE); return 2 }
  const pageSize = ps === null ? 50 : Number(ps)
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 500) { out(LIST_USAGE); return 2 }
  const tags = tg === null ? [] : tg.split(',').map(s => s.trim()).filter(Boolean)
  const p = listCurrent(m, { tags, authority: auth, pageSize, cursor, section: conflictsOnly ? 'conflicts' : 'facts' })
  if (json) { out(JSON.stringify(p)); return p.ok ? 0 : 1 }
  if (!p.ok) { out(`list: ${p.message}`); return 1 }
  const s = p.summary
  out(`list${tags.length ? ` --tags ${tags.join(',')}` : ''} — current truths at ${s.authority} · snapshot ${s.fingerprint} · the WHOLE range judged before paging`)
  out(`  total ${s.total}: eligible ${s.eligible} · pending ${s.pending} · review ${s.review} · unknown ${s.unknown} · inflight ${s.inflight} · blocked ${s.blocked} · uncurated ${s.uncurated} · unverified ${s.unverified}`)
  for (const b of s.by_tag) out(`  #${b.tag}: ${b.eligible}/${b.total} eligible${b.pending + b.review ? ` · ${b.pending} pending · ${b.review} review` : ''}${b.unknown ? ` · ${b.unknown} unknown` : ''}${b.uncurated ? ` · ${b.uncurated} uncurated` : ''}`)
  for (const w of p.warnings) out(`  WARNING ${w.code}: ${w.message}`)
  if (p.section === 'conflicts') {
    for (const c of p.items) out(`  open conflict ${c.id}${c.unknown_scope ? ' (unknown scope — names no card and no tag)' : c.targetless ? ' (no target card — found by its candidates\' tags)' : ''}: ${c.targets.join(' ') || '-'} · ${c.candidates} candidate(s)${c.note ? ` — ${c.note}` : ''}`)
    out(`— conflicts ${p.page.offset + 1}–${p.page.offset + p.page.returned} of ${s.conflicts + s.unknown_scope}${p.page.end_of_list ? ' · end of list' : ` · next: --cursor ${p.page.next_cursor}`}`)
    return 0
  }
  if (s.materials && !s.materials.unknown && s.materials.unmapped) out(`  materials: ${s.materials.unmapped} of ${s.materials.live} live material(s) unmapped (no card, no coverage record) — map's work, not card review`)
  for (const c of p.conflicts) out(`  open conflict ${c.id}${c.targetless ? ' (no target card — found by its candidates\' tags)' : ''}: ${c.targets.join(' ') || '-'} · ${c.candidates} candidate(s)`)
  if (p.conflicts_next) out(`  (conflict references cut at ${p.conflicts.length} — the rest: ${p.conflicts_next})`)
  for (const it of p.items) out(it.category === 'eligible' ? `  ${it.id}  ${it.claim}${it.labels ? ` ${it.labels}` : ''} · ${it.verification.state}` : `  ${it.id}  [${it.category}: ${it.blockers.join(' ')}] — not a fact`)
  out(`— page ${p.page.offset + 1}–${p.page.offset + p.page.returned} of ${s.total}${p.page.end_of_list ? ' · end of list' : ` · next: --cursor ${p.page.next_cursor}`}`)
  return 0
}

// truth content|evidence|history <tNNN> — read-only faces of `weavedoc truth`. content writes the exact
// bytes of the artifact (nothing added); --json wraps them with their digest.
export function cmdTruthRead (m, out, raw, args) {
  const a = [...args]
  const mode = a.shift()
  const json = a.includes('--json'); if (json) a.splice(a.indexOf('--json'), 1)
  if (mode === 'corrections') {
    if (a.length !== 1 || !/^m[0-9]+$/.test(a[0])) { out('usage: weavedoc truth corrections <mNNN> [--json]'); return 2 }
    const p = correctionsReview(m, a[0])
    if (json) { out(JSON.stringify(p)); return p.ok ? 0 : 1 }
    if (!p.ok) { out(`truth corrections: ${p.message}`); return 1 }
    out(`truth corrections ${p.material} — AUDIT (read the correction and each fact together)${p.retracted ? ' · the material is RETRACTED: it corrects nothing' : ''}`)
    for (const c of p.corrects) out(`  corrects ${c.target}${c.section ? ` ${c.section}` : ''} — ${c.scope === 'section' ? `section ${c.heads.join(' > ')}` : 'section not resolvable: the whole material'}`)
    for (const f of p.facts) {
      out(`  ${f.id}: ${f.claim}`)
      for (const e of f.entries) out(`      ${e.id} ${e.role} ${e.material} ${e.location || ''} · ${e.verdict}\n${String(e.quote).split('\n').map(l => `        | ${l}`).join('\n')}`)
    }
    out(p.counts.unreviewed ? `— ${p.counts.unreviewed} fact(s) to review; --json carries a change skeleton whose empty \`why\` truth apply refuses until each fact is read and decided` : '— nothing left to review for this correction')
    return 0
  }
  let auth = null
  const ai = a.indexOf('--authority'); if (ai >= 0) { auth = a[ai + 1] ?? ''; a.splice(ai, 2); if (mode !== 'content' || mineAuthority(m, auth) === null) { out(`usage: weavedoc truth ${mode} <tNNN> [--json]${mode === 'content' ? ' [--authority strict|standard|delegated]' : ''}`); return 2 } }
  if (a.length !== 1 || !/^t[0-9]+$/.test(a[0])) { out(`usage: weavedoc truth ${mode} <tNNN> [--json]${mode === 'content' ? ' [--authority strict|standard|delegated]' : ''}`); return 2 }
  const p = mode === 'content' ? contentOf(m, a[0], { authority: auth }) : mode === 'evidence' ? evidenceOf(m, a[0]) : historyOf(m, a[0])
  if (json) { out(JSON.stringify(p)); return p.ok ? 0 : 1 }
  if (!p.ok) { out(`truth ${mode}: ${p.message}`); return 1 }
  if (mode === 'content') { raw(p.content); return 0 }
  if (mode === 'evidence') {
    out(`truth evidence ${p.id} — AUDIT (what grounds the fact; answer from its claim): ${p.claim} · S ${p.S.state}`)
    for (const e of p.entries) out(`  ${e.id} ${e.role} ${e.material}${e.location ? ` ${e.location}` : ''} · ${e.state}${'legacy' in e ? ' (legacy, unquoted)' : ''}${e.reasons.length ? ` — ${e.reasons.join('; ')}` : ''}${e.quote ? `\n${e.quote.split('\n').map(l => `      | ${l}`).join('\n')}` : ''}`)
    return 0
  }
  out(`truth history ${p.id} — AUDIT (what it was and why it changed; never the current fact)${p.exists_now ? '' : ' · the card does not exist now'}`)
  for (const e of p.entries) {
    out(`  ${e.n}. ${e.date} ${e.key} · ${e.state} · ${e.op?.op ?? '?'}${e.replaced_by ? ` → replaced by ${e.replaced_by}` : ''} — ${e.reason}`)
    if (e.before_card) out(e.before_card.trimEnd().split('\n').map(l => `      < ${l}`).join('\n'))
  }
  if (!p.entries.length) out('  (no recorded change)')
  return 0
}

// ---- truth corrections <mNNN>: one correcting material, every fact it reaches --------------------------
// The per-correction review (current-truth plan §9.4): what the material corrects (target, section,
// how the section resolved), and every fact whose evidence it reaches — unreviewed, reviewed against
// this revision, or outside the section — with each entry's quote (an AUDIT read: the reviewer reads the
// correction and the fact together). The change skeleton is a rebind per unreviewed fact with an EMPTY
// `why` and an empty `reason`: truth apply refuses it until a person (or the judge) has read each fact
// and written why it still stands — or turned the op into a put, a delete, or left it out for a
// conflict. Nothing is ever approved in bulk.
export function correctionsReview (m, mid) {
  const id = canonId(mid) ?? mid
  return stable(m, m => {
    const model = openModel(m)
    const mat = model.material(id)
    if (!mat.exists || !mat.readable) return { model, finish: () => ({ protocol: PROTOCOL, command: 'corrections', ok: false, material: id, error: 'no-such-material', message: `${id} is not a readable material` }) }
    const corrects = []
    for (const t of materialIds(m)) for (const c of model.correctionsOf(t)) if (c.by === id) corrects.push({ target: t, section: c.section || null, scope: c.scope, heads: c.heads })
    const facts = []; let outside = 0
    for (const t of model.truthIds()) {
      const all = model.correctionReach(t, id)
      // a fact whose every entry lies outside the corrected section is not reached — counted, not listed
      if (all.length && all.every(r => r.verdict === 'outside')) { outside++; continue }
      const reach = all.filter(r => r.verdict !== 'outside')
      if (!reach.length) continue
      const c = model.card(t)
      // one row per entry: a material correcting two sections an entry sits in reaches it twice, and the
      // skeleton listed `entries: ["e1","e1"]` (0.12.9) — an entry is unreviewed if any reach of it is
      const byEntry = new Map()
      for (const r of reach) { const k = r.entry.id; const had = byEntry.get(k); if (!had || (had.verdict !== 'unreviewed' && r.verdict === 'unreviewed')) byEntry.set(k, r) }
      facts.push({ id: t, claim: c.claim, unit: c.unit, entries: [...byEntry.values()].map(r => ({ id: r.entry.id, role: r.entry.role, material: r.entry.material, location: r.entry.location, anchor: r.entry.anchor, quote: r.entry.quote, verdict: r.verdict })) })
    }
    const open = facts.filter(f => f.entries.some(e => e.verdict === 'unreviewed'))
    // The key names THIS batch: the material at its revision AND the facts at the bytes reviewed. A second
    // batch of the same correction (the rest, after the first landed) is another change with another
    // key; the first batch's saved file, retried, is still its own finished change (a no-op).
    const ops = open.map(f => ({ op: 'rebind', truth: f.id, expect: f.unit, entries: f.entries.filter(e => e.verdict === 'unreviewed').map(e => e.id), reviewed: [id], why: '' }))
    const batch = sha(Buffer.from(JSON.stringify(ops.map(o => [o.truth, o.expect, o.entries])))).slice(0, 12)
    const skeleton = open.length ? {
      key: `correction:${id}@${mat.rev}:${batch}`,
      reason: '',
      ops
    } : null
    const packet = { protocol: PROTOCOL, command: 'corrections', ok: true, audit: true, material: id, rev: mat.rev, status: mat.status, retracted: mat.status === 'retracted', corrects, facts, counts: { facts: facts.length, unreviewed: open.length, outside }, skeleton, note: 'read the correction and each fact together. For a fact that still stands, write its `why` (what you read, why the fact holds) — truth apply refuses an empty one; for a fact the correction replaces, make the op a put grounded on the correction (or a delete with replaced_by); for a real disagreement, leave the fact out and record a conflict. Nothing is approved in bulk.' }
    return { model, finish: fp => { packet.fingerprint = fp; return packet } }
  }, {}, 'corrections')
}

// ---- migrate v4 --worklist: where the post-migration cleanup stands ------------------------------------
// The worklist migrate wrote, re-judged against the mine NOW. A kind the model can judge reads open or
// done from the files (a review still pending, a correction still unreviewed, a legacy entry still
// there, an uncarded fragments-basis material, a verification debt). A HEURISTIC kind (claims shaped
// like attribution or history, multi-line quotes, full_text candidates, unplaced anchors, dropped
// references) has no machine state: it reads decided only where truths/changelog.md records
// `- v4-cleanup <kind> <tNNN>: <decision> — <why>` on a live Markdown line (not a fenced example, not a
// comment) with a decision word that closes (kept, rewritten, replaced, re-atomized) and a why; the
// LATEST live line naming an item decides, whatever it says (`left open`, another word, no why: open).
// A changelog unreadable to its end (an unclosed comment or fence included) leaves every heuristic
// item unknown. A decided heuristic list is still not a census.
export const HEURISTIC_KINDS = ['attribution_or_history_claims', 'multi_line_quote', 'full_text_candidates', 'anchor_unplaced', 'dropped_refs']
export function worklistStatus (m) {
  const fail = (error, message) => ({ protocol: PROTOCOL, command: 'worklist', ok: false, error, message })
  const wb = readStateFile(join(m.root, '.weavedoc-state', 'migration-v4-worklist.json'))
  if (wb.state === 'absent') return fail('no-worklist', 'no .weavedoc-state/migration-v4-worklist.json — this mine was not moved by migrate v4 (or the worklist was removed)')
  if (wb.state === 'unreadable') return fail('worklist-unreadable', `the migration worklist cannot be read (${wb.why})`)
  let wl
  try { wl = JSON.parse(wb.buf.toString('utf8')) } catch { return fail('worklist-unreadable', 'the migration worklist does not parse') }
  if (!wl || !wl.items || typeof wl.items !== 'object') return fail('worklist-unreadable', 'the migration worklist has no items')
  const model = openModel(m)
  const cl = readStateFile(join(m.truths, 'changelog.md'))
  // "<kind> <id>" → what the LATEST live line naming that item says: a closing decision word, or
  // 'open' — `left open`, an unknown word, a line with no why all leave the item open, and a later such
  // line reopens an earlier closure (Codex P3 re-check, R12 residual). A changelog the shared scanner
  // cannot read to its end (an unclosed comment or fence) may hide a later line about any item, so every
  // heuristic item is unknown — never the earlier closure. A closed comment or fence is an example.
  const decided = new Map()
  let clDamaged = cl.state === 'unreadable'
  if (cl.state === 'present') {
    const doc = scanMarkdown(cl.buf.toString('latin1'))
    if (doc.commentOpen || doc.fenceOpen) clDamaged = true
    for (const line of doc.lines) {
      if (line.context !== 'live') continue
      const text = Buffer.from(line.live, 'latin1').toString('utf8').trim()
      const item = /^- v4-cleanup ([a-z_]+) ((?:t|m)[0-9]+):/.exec(text)
      if (!item) continue
      const r = /^- v4-cleanup [a-z_]+ (?:t|m)[0-9]+: (kept|rewritten|replaced|re-atomized) — \S/.exec(text)
      decided.set(`${item[1]} ${canonId(item[2]) ?? item[2]}`, r ? r[1] : 'open')
    }
  }
  const idOf = x => typeof x === 'string' ? x : (x?.truth ?? x?.id ?? null)
  const pendingIds = model.currency.state === 'ok' ? new Set(model.currency.pending.map(e => e.id)) : null
  const groundedOn = new Set()
  for (const t of model.truthIds()) { const c = model.card(t); if (c.exists && c.evidence.ok) for (const e of c.evidence.doc.evidence) groundedOn.add(e.material) }
  const judge = (kind, x) => {
    const id = idOf(x)
    // a heuristic item names a card; once that card is gone (deleted, replaced) there is nothing left to
    // clean — it closes without a decision line (0.12.9: deleted cards were counted open run after run)
    if (HEURISTIC_KINDS.includes(kind) && typeof id === 'string' && /^t[0-9]+$/.test(id) && !model.card(id).exists) return 'done'
    if (HEURISTIC_KINDS.includes(kind)) { if (clDamaged) return 'unknown'; const w = decided.get(`${kind} ${id}`); return w && w !== 'open' ? 'decided' : 'open' }
    if (kind === 'currency_review') return pendingIds === null ? 'unknown' : pendingIds.has(id) ? 'open' : 'done'
    if (kind === 'fragments_uncarded') { const mt = model.material(id); return mt.exists && mt.status !== 'retracted' && !groundedOn.has(id) ? 'open' : 'done' }
    const a = model.assess(id)
    if (!a.exists) return 'done'
    if (kind === 'corrections_to_review') return a.S.evidence.some(s => s.codes.includes('EVIDENCE-CORRECTION-UNREVIEWED')) ? 'open' : 'done'
    if (kind === 'legacy_unquoted') return a.S.legacy > 0 ? 'open' : 'done'
    if (kind === 'seal_broken' || kind === 'no_evidence') return a.S.state === 'broken' ? 'open' : 'done'
    if (kind === 'verify_failed_other_bytes') return a.V.state === 'unverified' && a.V.prior_verdict === 'failed' ? 'open' : 'done'
    if (kind === 'verify_unknown') return a.V.state === 'unknown' ? 'open' : 'done'
    return 'open'
  }
  const kinds = Object.entries(wl.items).map(([kind, list]) => {
    const rows = (Array.isArray(list) ? list : []).map(x => ({ id: idOf(x), state: judge(kind, x) }))
    const open = rows.filter(r => r.state !== 'done' && r.state !== 'decided')
    return { kind, heuristic: HEURISTIC_KINDS.includes(kind), total: rows.length, open: open.length, closed: rows.length - open.length, unknown: rows.filter(r => r.state === 'unknown').length, open_ids: open.slice(0, 50).map(r => r.id), open_truncated: open.length > 50 }
  })
  return { protocol: PROTOCOL, command: 'worklist', ok: true, created: wl.created ?? null, kinds, note: 'judged against the mine now. A heuristic kind closes only by a recorded decision (`- v4-cleanup <kind> <id>: <kept|rewritten|replaced|re-atomized> — <why>` on a live line of truths/changelog.md; the LATEST live line naming an item decides — `left open`, another word or no why leaves it open, and a changelog unreadable to its end leaves every heuristic item unknown), and a heuristic list is a set of candidates, never a census of what needs cleanup.', ...(clDamaged ? { changelog: 'unreadable to its end (missing bytes, or an unclosed comment or fence) — every heuristic item is unknown, counted open' } : {}) }
}
