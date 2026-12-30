// weavedoc search — cards and material fragments in one evidence packet (RAG mine plan §6, P2).
//
// READ-ONLY and STATELESS. There is no index: every call reads the materials, the cards and the
// state files as they are now, cuts the fragments (fragments.mjs) and ranks them. What a packet
// must carry is decided here, never by a score:
//   - cards are the canonical current; a fragment is a material's own line, labelled as such;
//   - every fragment carries its current effect (current-effect.mjs: retracted, corrects,
//     answer_basis, [displaced]) and, whatever their rank, the cards that quote it, the open
//     conflicts that name it and the adjudications on those cards;
//   - the same text in another material is another source and stays; the same text twice in one
//     material is two fragments (occ) and stays;
//   - lanes that did not run say so (semantic: not configured / incomplete cache / failed); a rank
//     is a position, never a confidence; zero results is "this search found nothing", never absence.
//
// Coherence without a lock (plan §8): the files read are fingerprinted — every card read, ranked
// or not, an unreadable one as unreadable (ISSUE-12) — and the fingerprint is taken again before
// returning. A change in between → the search runs once more; a second change → refusal, so a packet
// is never stitched from two states of the mine. A conflict ledger that cannot be read is a refusal
// too: open conflicts unknown is not zero conflicts.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { canonId, isFence, listField, splitLines, truthLabels, wsnorm } from './core.mjs'
import { CONFLICTS_FILE, parseConflicts } from './conflict-store.mjs'
import { adjudicationLines, effectsKnown, fragmentStatus, loadEffects } from './current-effect.mjs'
import { cosine, readCached, retrievalConfig, runEmbed, unitKey } from './embed.mjs'
import { CHUNKER, DISPLAY_RE, cutFragments, displayAddress, quoteHash } from './fragments.mjs'
import { join, materialIds, truthFiles } from './mine.mjs'
import { fmParse } from './read.mjs'
import { ledgerIndex, ledgerUnitState, matDigest, matDigestBytes } from './verify.mjs'

export const SEARCH_PROTOCOL = 1
const sha = b => createHash('sha256').update(b).digest('hex')
const readOr = p => { try { return readFileSync(p) } catch { return null } }
const RRF = 60
const LANE_DEPTH = 50

const bodyOfText = text => {
  const ls = splitLines(text)
  if (!isFence(ls[0] ?? '')) return ls.join('\n').trim()
  let i = 1
  while (i < ls.length && !isFence(ls[i])) i++
  return ls.slice(i + 1).join('\n').trim()
}

// ---- lexical: BM25 over the QUERY's own terms, counted as substrings (P0 decision 2) ----------
// Words of the query, plus Hangul 2-grams of a longer Hangul word (weighted half) so a particle-
// bound form still meets its stem, plus the whole query as one phrase term when it has several
// words or inner punctuation (LTE-M, 펌웨어 v2.3). The corpus is only NFKC-folded and lower-cased —
// no tokenizer, no stemmer, no stored index.
export function queryTerms (q) {
  const norm = q.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim()
  const terms = new Map()
  const words = norm.match(/[\p{L}\p{N}]+/gu) ?? []
  for (const w of words) {
    terms.set(w, Math.max(terms.get(w) ?? 0, 1))
    if (/\p{Script=Hangul}/u.test(w) && w.length > 2) for (let i = 0; i + 2 <= w.length; i++) { const b = w.slice(i, i + 2); if (!terms.has(b)) terms.set(b, 0.5) }
  }
  if (norm !== '' && (words.length > 1 || norm !== words[0])) terms.set(norm, 2)
  return [...terms.entries()].map(([t, w]) => ({ t, w }))
}

export function lexicalRank (texts, query, depth = LANE_DEPTH) {
  const T = queryTerms(query)
  if (T.length === 0) return []
  const N = texts.length; const df = new Array(T.length).fill(0); const tf = []
  let total = 0
  for (const z of texts) {
    total += z.length
    const row = T.map(({ t }, j) => { let c = 0; let i = z.indexOf(t); while (i >= 0) { c++; i = z.indexOf(t, i + t.length) } if (c) df[j]++; return c })
    tf.push(row)
  }
  const avg = total / Math.max(1, N)
  const sc = []
  for (let i = 0; i < N; i++) {
    let s = 0
    for (let j = 0; j < T.length; j++) {
      const c = tf[i][j]; if (!c) continue
      s += T[j].w * Math.log(1 + (N - df[j] + 0.5) / (df[j] + 0.5)) * (c * 2.2) / (c + 1.2 * (0.25 + 0.75 * texts[i].length / avg))
    }
    if (s > 0) sc.push([s, i])
  }
  sc.sort((a, b) => b[0] - a[0] || a[1] - b[1])
  return sc.slice(0, depth).map(x => x[1])
}
const fold = s => s.normalize('NFKC').toLowerCase()

// ---- the read: one pass over the mine, everything fingerprinted --------------------------------
function readMine (m, { audit }) {
  const files = new Map() // rel path → sha of the bytes this search used
  const note = (rel, buf) => { files.set(rel, buf === null ? '-' : sha(buf)) }
  const mats = []
  const ids = materialIds(m)
  note('materials/', Buffer.from(ids.join('\n')))
  for (const id of ids) {
    const p = join(m.materials, id, 'converted.md')
    const buf = readOr(p)
    note(`materials/${id}/converted.md`, buf)
    if (buf === null) continue
    const rev = matDigestBytes(buf)
    const fmm = fmParse(buf.toString('utf8')); const g = k => fmm.get(k) ?? ''
    const meta = { title: g('title'), origin: g('origin'), dated: g('dated'), stage: g('stage'), status: g('status'), answer_basis: g('answer_basis') === 'fragments' ? 'fragments' : 'truths' }
    const cut = cutFragments(buf, id)
    cut.fragments.forEach((f, i) => { f.rev = rev; f.seq = i })
    mats.push({ id, rev, meta, fragments: cut.fragments, withheld: meta.status === 'retracted' && !audit })
  }
  const tfs = truthFiles(m)
  note('truths/', Buffer.from(tfs.join('\n')))
  const cards = []
  for (const f of tfs) {
    const buf = readOr(f)
    const id = f.slice(f.lastIndexOf('/') + 1).replace(/\.md$/, '')
    // Every card ranked is a card the packet rests on: one outside the result that changes (or turns
    // readable) mid-read could have ranked — so all of them are in the snapshot, not only the returned.
    note(`truths/${id}.md`, buf)
    if (buf === null) continue
    const text = buf.toString('utf8')
    const fmm = fmParse(text); const get = k => fmm.get(k) ?? ''
    cards.push({ id, file: f, digest: sha(buf), claim: get('claim'), source: canonId(get('source')) ?? get('source'), location: get('location'), tags: listField(get('tags')), provenance: get('provenance') || 'stated', as_of: get('as_of'), assumptions: get('assumptions'), corroborated_by: listField(get('corroborated_by')).map(x => canonId(x) ?? x), body: bodyOfText(text) })
  }
  // The verification ledger too: a packet states each unit's verification, so a verdict appended
  // mid-read must re-read the packet, not ride out as the old one (review R5).
  for (const rel of ['truths/index.md', 'truths/verify.md', 'truths/coverage.md', `truths/${m.ledgerFile()}`, CONFLICTS_FILE]) note(rel, readOr(relPath(m, rel)))
  return { files, mats, cards }
}

// A fingerprinted name → its path (the configured folders may be redirected).
const relPath = (m, rel) => rel.startsWith('truths/') ? join(m.truths, rel.slice(7)) : rel.startsWith('materials/') ? join(m.materials, rel.slice(10)) : join(m.root, rel)

// The same files, read again — only their bytes, nothing parsed. Result: the paths whose bytes moved.
function changedSince (m, files) {
  const moved = []
  const ids = materialIds(m)
  if (sha(Buffer.from(ids.join('\n'))) !== files.get('materials/')) moved.push('materials/')
  if (sha(Buffer.from(truthFiles(m).join('\n'))) !== files.get('truths/')) moved.push('truths/')
  for (const [rel, digest] of files) {
    if (rel === 'materials/' || rel === 'truths/') continue
    const buf = readOr(relPath(m, rel))
    if ((buf === null ? '-' : sha(buf)) !== digest) moved.push(rel)
  }
  return moved
}

// Through verify.mjs's one judge, so this cannot read a ledger scope and status call dead as alive.
function verificationOf (idx, id, digest) {
  const u = idx === null ? { state: 'unreadable' } : ledgerUnitState(idx, id)
  switch (u.state) {
    case 'unreadable': return 'unknown (ledger unreadable)'
    case 'headless-rows': return 'unknown (ledger holds a row with no id)'
    case 'malformed': return 'unknown (ledger row malformed)'
    case 'odd-verdict': return `unknown (ledger verdict '${u.word}' is not a verdict)`
    case 'none': return 'unverified'
    case 'verified': return u.digest === digest ? 'verified (digest-bound)' : 'stale (changed since verified)'
    default: return u.state // failed · legacy-unbound
  }
}

// What the material itself says about every line it holds — the fragment twin of truthLabels.
function materialLabels (meta, conversion) {
  const l = []
  if (meta.stage === 'plan') l.push('PLAN-STAGE SOURCE — never evidence of use')
  if (meta.origin === 'research') l.push('MACHINE-FETCHED (origin: research) — not stated by anyone')
  if (meta.origin === 'conversation' || meta.origin === 'user-answer') l.push(`${meta.origin.toUpperCase()} — keep each speaker's words with the speaker`)
  if (!conversion.startsWith('verified')) l.push(`CONVERSION ${conversion.toUpperCase()}`)
  return l
}
const fragInput = f => [f.path.filter(Boolean).join(' > '), f.ctx, f.quote].filter(Boolean).join('\n')
const cardInput = c => `${c.claim}\n${c.body}`

// ---- one search over one read -----------------------------------------------------------------
function runOnce (m, query, opts) {
  const k = opts.k ?? 8
  const read = readMine(m, opts)
  const { mats, cards } = read
  let conflicts
  try {
    const c = parseConflicts(readFileSync(join(m.root, CONFLICTS_FILE), 'utf8'))
    if (!c.ok) return { refusal: conflictRefusal(query, c.diagnostics.map(d => d.code).join(', ')) }
    conflicts = c.open
  } catch (e) { return { refusal: conflictRefusal(query, e.code ?? e.message) } }
  const all = mats.flatMap(x => x.fragments)
  const live = mats.filter(x => !x.withheld).flatMap(x => x.fragments)
  const matById = new Map(mats.map(x => [x.id, x]))
  const effMat = mid => { const x = matById.get(mid); return x ? { material: mid, rev: x.rev, fragments: x.fragments } : null }
  const eff = loadEffects(m, { materials: effMat })

  // lanes
  const lanes = { lexical: { state: 'ran' }, semantic: { state: 'not-configured' } }
  const fragLex = lexicalRank(live.map(f => fold(`${f.path.join(' ')} ${f.ctx ?? ''} ${f.quote}`)), query)
  const cardLex = lexicalRank(cards.map(c => fold(`${c.claim} ${c.tags.join(' ')} ${c.body}`)), query)
  let fragSem = []; let cardSem = []
  const cfg = retrievalConfig(m, opts.env ?? process.env)
  if (cfg.error) lanes.semantic = { state: 'failed', reason: `retrieval config: ${cfg.error}` }
  else if (cfg.source === 'off') lanes.semantic = { state: 'off' }
  else if (cfg.embed && opts.lexOnly) lanes.semantic = { state: 'skipped (--lex-only)' }
  else if (cfg.embed) {
    const e = cfg.embed
    const qv = runEmbed(e, [{ id: 'q', text: query }], 'query')
    if (!qv.ok) lanes.semantic = { state: 'failed', reason: qv.error }
    else {
      const q = qv.vectors.get('q'); let missing = 0; let corrupt = 0
      const scan = (units, inputOf) => {
        const sc = []
        units.forEach((u, i) => { const c = readCached(m, e, unitKey(e, inputOf(u))); const cs = c.state === 'ok' ? cosine(q, c.vector) : null; if (cs !== null) sc.push([cs, i]); else if (c.state === 'missing') missing++; else corrupt++ })
        sc.sort((a, b) => b[0] - a[0] || a[1] - b[1])
        return sc.slice(0, LANE_DEPTH).map(x => x[1])
      }
      fragSem = scan(live, fragInput); cardSem = scan(cards, cardInput)
      lanes.semantic = { state: missing + corrupt === 0 ? 'ran' : 'incomplete', model: e.model, revision: e.revision, missing, corrupt }
      if (missing + corrupt > 0) lanes.semantic.reason = `${missing + corrupt} unit(s) have no usable cached vector — run 'weavedoc search --prepare'; the lane ranked only the rest`
    }
  }
  const fuse = (lex, sem) => {
    const s = new Map(); const by = new Map()
    lex.forEach((i, r) => { s.set(i, (s.get(i) ?? 0) + 1 / (RRF + r + 1)); by.set(i, { lexical: r + 1 }) })
    sem.forEach((i, r) => { s.set(i, (s.get(i) ?? 0) + 1 / (RRF + r + 1)); by.set(i, { ...(by.get(i) ?? {}), semantic: r + 1 }) })
    return [...s.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0]).map(([i]) => ({ i, lanes: by.get(i) }))
  }
  const fragTop = fuse(fragLex, fragSem).slice(0, k)
  const cardTop = fuse(cardLex, cardSem).slice(0, k)

  // attachments, independent of rank
  let idx = null
  try { idx = ledgerIndex(join(m.truths, m.ledgerFile())) } catch { idx = null }
  const adj = adjudicationLines(m).lines.map(l => { const r = /^- \[([a-z]+)\] (.+?) — (.*)$/.exec(l.text); return r ? { verdict: r[1], sides: r[2].split(' ↔ '), text: l.text } : null }).filter(Boolean)
  const cardsBySource = new Map()
  for (const c of cards) { c.wbody = wsnorm(c.body); const l = cardsBySource.get(c.source) ?? []; l.push(c); cardsBySource.set(c.source, l) }
  const byQuote = new Map()
  for (const f of all) { const h = quoteHash(f.quote); const l = byQuote.get(h) ?? []; l.push(f); byQuote.set(h, l) }
  const cardsOfFragment = f => { const w = wsnorm(f.quote); return (cardsBySource.get(f.material) ?? []).filter(c => c.wbody !== '' && (w.includes(c.wbody) || c.wbody.includes(w))).map(c => c.id) }
  const conflictsOf = (f, ids) => conflicts.filter(e => e.targets.some(t => ids.includes(canonId(t) ?? t)) || e.candidates.some(c => (canonId(c.source) ?? c.source) === f.material && c.quote && (wsnorm(f.quote).includes(wsnorm(c.quote)) || wsnorm(c.quote).includes(wsnorm(f.quote))))).map(e => e.id)

  const linked = new Set()
  const fragOut = fragTop.map(({ i, lanes: ln }) => {
    const f = live[i]; const mat = matById.get(f.material)
    const st = fragmentStatus(m, eff, f)
    const cardIds = cardsOfFragment(f); cardIds.forEach(id => linked.add(id))
    const sib = mat.fragments
    const neighbour = g => g ? { address: displayAddress(g), text: g.quote.length > 300 ? `${g.quote.slice(0, 300)}…` : g.quote } : null
    const others = (byQuote.get(quoteHash(f.quote)) ?? []).filter(g => g !== f)
    const ver = verificationOf(idx, f.material, f.rev)
    return {
      address: { material: f.material, rev: f.rev, path: f.path, path_key: f.pathKey, occ: f.occ, fhash: f.fhash, lines: f.lines },
      cite: displayAddress(f),
      kind: f.kind,
      material: { id: f.material, ...mat.meta, conversion: ver },
      // Notes under the same heading are CONTEXT, never evidence: a user's answer that leans on a
      // machine turn (an accepted proposal, a demonstrative's antecedent) needs that turn beside it.
      context: { path: f.path.filter(Boolean), table_header: f.ctx, prev: neighbour(sib[f.seq - 1]), next: neighbour(sib[f.seq + 1]), notes: sib.filter(g => g !== f && !g.evidence && g.pathKey === f.pathKey).map(g => ({ kind: g.kind, address: displayAddress(g), text: g.quote })) },
      labels: materialLabels(mat.meta, ver),
      quote: f.quote,
      machine_proposed: f.machineProposed,
      effect: { may_answer: st.eligible, labels: st.labels, displaced: st.displaced.map(d => ({ key: d.key, text: d.text, by: d.by, said: d.said })), corrected_by: st.correctedBy, needs_check: st.needsCheck },
      cards: cardIds,
      conflicts: conflictsOf(f, cardIds),
      same_text_elsewhere: others.map(g => ({ cite: displayAddress(g), same_material: g.material === f.material })),
      lanes: ln
    }
  })
  const cardOut = []
  const cardById = new Map(cards.map(c => [c.id, c]))
  const emitCard = (c, ln) => {
    const src = matById.get(c.source)
    const t = { id: c.id, claim: c.claim, source: c.source, location: c.location, tags: c.tags, provenance: c.provenance, as_of: c.as_of || null, labels: truthLabels(c.as_of, c.provenance, c.assumptions, src?.meta.stage ?? '', src?.meta.status ?? '').trim(), verification: verificationOf(idx, c.id, c.digest), body: c.body.length > 600 ? `${c.body.slice(0, 600)}…` : c.body, conflicts: conflicts.filter(e => e.targets.some(x => (canonId(x) ?? x) === c.id)).map(e => e.id), adjudications: adj.filter(a => a.sides.includes(c.id)).map(a => a.text), lanes: ln }
    cardOut.push(t)
  }
  for (const { i, lanes: ln } of cardTop) emitCard(cards[i], ln)
  for (const id of [...linked].sort()) if (!cardOut.some(c => c.id === id) && cardById.has(id)) emitCard(cardById.get(id), { linked: true, via: 'fragment' })
  // A [record] card's other side rides too, whatever its rank (output rule 5) — and the other side's
  // own [record]s, so a chain arrives whole. cardOut is the queue; a card is emitted once, so a cycle ends.
  for (let q = 0; q < cardOut.length; q++) {
    const at = cardOut[q].id
    for (const a of adj) {
      if (a.verdict !== 'record' || !a.sides.includes(at)) continue
      for (const id of a.sides) if (id !== at && cardById.has(id) && !cardOut.some(c => c.id === id)) emitCard(cardById.get(id), { linked: true, via: 'record', with: at })
    }
  }
  const confIds = new Set([...fragOut.flatMap(f => f.conflicts), ...cardOut.flatMap(c => c.conflicts)])
  const confOut = conflicts.filter(e => confIds.has(e.id)).map(e => ({ id: e.id, targets: e.targets, candidates: e.candidates.map(c => ({ claim: c.claim, source: c.source, location: c.location ?? null, quote: c.quote ?? null })), note: e.note ?? null }))

  const withheld = mats.filter(x => x.withheld).reduce((s, x) => s + x.fragments.length, 0)
  return {
    read,
    packet: {
      protocol: SEARCH_PROTOCOL,
      command: 'search',
      ok: true,
      query,
      lanes,
      corpus: { materials: mats.length, fragments: all.length, cards: cards.length, withheld_retracted_fragments: withheld, chunker: CHUNKER },
      index: { kind: 'none (scan of current files)', embedding: cfg.embed ? { model: cfg.embed.model, revision: cfg.embed.revision, dim: cfg.embed.dim } : null },
      truths: cardOut,
      fragments: fragOut,
      effects: { known: effectsKnown(eff), readable: eff.readable, malformed: eff.malformed.map(x => x.line), outside_section: eff.outside },
      conflicts: confOut,
      pending_displacements: eff.pending.map(d => ({ key: d.key, material: d.material, reason: d.reason })),
      none_found: cardOut.length === 0 && fragOut.length === 0,
      note: 'cards are canonical current; a fragment is a material line, labelled with what it may do now. A rank is a position, never a confidence. Nothing found here is not proof the mine lacks it.'
    }
  }
}

// hooks.afterRead(attempt) runs between the read and the re-check — the race the re-check exists for.
const conflictRefusal = (query, why) => ({ protocol: SEARCH_PROTOCOL, command: 'search', ok: false, query, error: 'conflicts-unreadable', message: `${CONFLICTS_FILE} cannot be read (${why}) — open conflicts are unknown, not zero, so no packet is returned; run 'weavedoc validate'` })

export function searchMine (m, query, opts = {}, hooks = {}) {
  let last = []
  for (let attempt = 0; attempt < 2; attempt++) {
    const { read, packet, refusal } = runOnce(m, query, opts)
    if (refusal) return refusal
    if (hooks.afterRead) hooks.afterRead(attempt)
    const moved = changedSince(m, read.files)
    if (moved.length === 0) {
      packet.corpus.fingerprint = sha(Buffer.from([...read.files.entries()].sort().map(([k, v]) => `${k}\u0000${v}`).join('\n'))).slice(0, 16)
      packet.retried = attempt
      return packet
    }
    last = moved
  }
  return { protocol: SEARCH_PROTOCOL, command: 'search', ok: false, query, error: 'mine-changed', changed: last.slice(0, 20), message: 'the mine changed while this search read it, twice — a packet stitched from two states is not returned; search again when the writer is done' }
}

// Open one fragment by its citation (mNNN@rev8:La-b#fh8) or the current text at a line (mNNN:Lnn),
// with the rest of its section.
export function openFragment (m, ref) {
  const d = DISPLAY_RE.exec(ref); const plain = /^(m[0-9]+):L([0-9]+)$/.exec(ref)
  if (!d && !plain) return { ok: false, error: `'${ref}' is not mNNN@<rev>:L<n>[-<n>]#<fhash> or mNNN:L<n>` }
  const mid = canonId((d ?? plain)[1])
  const p = join(m.materials, mid, 'converted.md')
  const buf = readOr(p)
  if (buf === null) return { ok: false, error: `${mid}/converted.md cannot be read` }
  const rev = matDigest(p)
  const frs = cutFragments(buf, mid).fragments
  frs.forEach(f => { f.rev = rev })
  let f = null; let state
  if (d) {
    const fh = d[5]; const line = +d[3]
    const exact = rev.startsWith(d[2]) ? frs.find(x => x.lines[0] === line && x.fhash.startsWith(fh)) : null
    if (exact) { f = exact; state = 'exact' } else {
      const same = frs.filter(x => x.fhash.startsWith(fh))
      if (same.length === 1) { f = same[0]; state = 'moved — same bytes, another position; the citation is not re-bound' } else return { ok: false, error: same.length === 0 ? `the cited fragment is gone from ${mid} (its text changed)` : `the cited text occurs ${same.length} times in ${mid} now — ambiguous`, state: same.length === 0 ? 'gone' : 'ambiguous' }
    }
  } else {
    const line = +plain[2]
    f = frs.find(x => x.lines[0] <= line && line <= x.lines[1]) ?? null
    if (!f) return { ok: false, error: `${mid} line ${line} is not inside a fragment (a heading, blank or frontmatter line)` }
    state = 'current text at that line (not a citation)'
  }
  const eff = loadEffects(m, { materials: x => x === mid ? { material: mid, rev, fragments: frs } : null })
  const section = frs.filter(x => x.pathKey === f.pathKey)
  // Every line handed out carries its own effect — a neighbour in the same section may be displaced,
  // corrected or a note even when the opened line answers (review R4).
  const effectOf = x => { const st = fragmentStatus(m, eff, x); return { may_answer: st.eligible, labels: st.labels, displaced: st.displaced, corrected_by: st.correctedBy, needs_check: st.needsCheck } }
  return { ok: true, protocol: SEARCH_PROTOCOL, command: 'open', state, cite: displayAddress(f), path: f.path.filter(Boolean), table_header: f.ctx, quote: f.quote, effects: { known: effectsKnown(eff), readable: eff.readable, malformed: eff.malformed.map(x => x.line), outside_section: eff.outside }, effect: effectOf(f), section: section.map(x => ({ cite: displayAddress(x), kind: x.kind, quote: x.quote, here: x === f, effect: effectOf(x) })) }
}

// Units the prepare step embeds: every fragment that can be evidence (notes never are), and every
// card. Retracted materials are skipped — they answer nothing.
export function embedUnits (m, { materials = null } = {}) {
  const units = []
  for (const id of materialIds(m)) {
    if (materials && !materials.includes(id)) continue
    const p = join(m.materials, id, 'converted.md')
    const buf = readOr(p)
    if (buf === null || fmParse(buf.toString('utf8')).get('status') === 'retracted') continue
    for (const f of cutFragments(buf, id).fragments) if (f.evidence) units.push({ input: fragInput(f) })
  }
  if (!materials) {
    for (const f of truthFiles(m)) {
      const buf = readOr(f); if (buf === null) continue
      const t = buf.toString('utf8')
      units.push({ input: cardInput({ claim: fmParse(t).get('claim') ?? '', body: bodyOfText(t) }) })
    }
  }
  return units
}
