// weavedoc propagate [--check] [--json] [--exempt <doc-id>:<mNNN>]… — mark documents stale for what
// changed in the MATERIALS since the last propagation (RAG mine plan §9, P4). map's propagation-only
// action runs it; gather hands over to map after any new, corrected, retracted or re-converted
// material, so the write stays map's (the hook table's documents/ owners) and gather's scope is
// unchanged. No extraction, no model session, no review re-run: a stale flag and a reason line.
//
// Why a material-level record. In a mine whose new materials answer from their fragments, a new
// material creates no card — so the tag trigger (FORMATS, Trigger B) never fires and every document
// would silently drift. The rules, in the order they are applied:
//   certain — a document whose cited cards rest on a material (source or corroborated_by) that was
//             re-converted, retracted, removed, named by a new `corrects:`, or given a new
//             [displaced] line: stale, the reason naming the material and what happened to it.
//   unknown — any other NEW or RE-CONVERTED material (what can add content): its bearing cannot be computed
//             (topics and scope_tags are different vocabularies), so every remaining document is
//             marked stale too, with that reason. Bias to stale (FORMATS, Common rules).
// A search over the new material's fragments ORDERS the unknown-impact documents for re-review; it
// never clears one.
//
// The record — .weavedoc-state/propagation.json, machine-owned, written only here:
//   {"version":1, "materials":{"mNNN":{"rev","status","corrects"}}, "displaced":[keys]}
// The documents are written first and the record last, so a stop in between leaves the record
// behind and the next run finds the same changes (marking an already-stale document again changes
// nothing). An absent record on a mine that already has documents is not "nothing changed": every
// document is marked stale once ("no propagation record yet") and the record is created.
import { existsSync, readFileSync } from 'node:fs'
import { canonId, isFence, listField } from './core.mjs'
import { effectsKnown, loadEffects } from './current-effect.mjs'
import { cutFragments } from './fragments.mjs'
import { docIds, fm, join, materialIds, truthFiles } from './mine.mjs'
import { lexicalRank } from './search.mjs'
import { matDigest } from './verify.mjs'
import { stateWriteFault, today, writeAtomic } from './write.mjs'
import { docTruthIds, evidencePath, isV4, parseEvidence } from './truth-model.mjs'

export const PROPAGATION_FILE = '.weavedoc-state/propagation.json'
const INACTIVE = new Set(['collected', 'retracted'])
// The reason separator in the byte domain the frontmatter is edited in (latin1 = bytes): a literal
// '·' there would be the single byte 0xB7 and break the file's UTF-8 (review R6).
const SEP = Buffer.from(' · ', 'utf8').toString('latin1')
const USAGE = 'usage: weavedoc propagate [--check] [--json] [--exempt <doc-id>:<mNNN>]…'

export function parsePropagation (text) {
  let j
  try { j = JSON.parse(text) } catch (e) { return { ok: false, diagnostics: [{ code: 'PROP-JSON', detail: e.message }] } }
  const bad = []
  if (j === null || typeof j !== 'object' || Array.isArray(j)) bad.push('not an object')
  else {
    if (j.version !== 1) bad.push('version must be 1')
    const ks = Object.keys(j).filter(k => !['version', 'materials', 'displaced'].includes(k))
    if (ks.length) bad.push(`unknown key(s) ${ks.join(', ')}`)
    if (j.materials === null || typeof j.materials !== 'object' || Array.isArray(j.materials)) bad.push('materials must be an object')
    else for (const [id, v] of Object.entries(j.materials)) {
      if (!/^m[0-9]{3,}$/.test(id)) bad.push(`material key '${id}' is not a canonical id`)
      if (v === null || typeof v !== 'object' || typeof v.rev !== 'string' || !/^[0-9a-f]{64}$/.test(v.rev) || typeof v.status !== 'string' || typeof v.corrects !== 'string') bad.push(`${id}: needs rev (64 hex), status and corrects strings`)
    }
    if (!Array.isArray(j.displaced) || !j.displaced.every(x => typeof x === 'string' && /^[0-9a-f]{16}$/.test(x))) bad.push('displaced must be a list of 16-hex keys')
  }
  return bad.length ? { ok: false, diagnostics: bad.map(d => ({ code: 'PROP-SHAPE', detail: d })) } : { ok: true, record: j }
}
const serialize = r => JSON.stringify({ version: 1, materials: Object.fromEntries(Object.keys(r.materials).sort().map(k => [k, r.materials[k]])), displaced: [...r.displaced].sort() }, null, 2) + '\n'

function currentState (m, v4 = false) {
  const materials = {}
  for (const id of materialIds(m)) {
    const f = join(m.materials, id, 'converted.md')
    if (!existsSync(f)) continue
    const rev = matDigest(f)
    if (rev === null) continue
    materials[canonId(id) ?? id] = { rev, status: fm(f, 'status') || '', corrects: fm(f, 'corrects') || '' }
  }
  // Schema 4: a material's own lines answer nothing, so displacements carry no current effect to
  // propagate — the record keeps an empty list and the rulings file is not consulted.
  if (v4) return { materials, displaced: [], effects: { displaced: [], readable: true, malformed: [] }, standing: [] }
  const eff = loadEffects(m)
  // Only displacements still standing (in force, or pending — pending also keeps its section out):
  // a released or rebound line removes nothing, so recording it as standing would hide its release.
  const standing = eff.displaced.filter(d => d.state === 'in-force' || d.state === 'pending')
  return { materials, displaced: [...new Set(standing.map(d => d.key))], effects: eff, standing }
}


// What changed between the record and now, by material, with what happened to it.
export function diffSince (prev, cur) {
  const events = new Map() // mid → [what]
  const add = (id, what) => { const l = events.get(id) ?? []; if (!l.includes(what)) l.push(what); events.set(id, l) }
  const added = []
  for (const [id, c] of Object.entries(cur.materials)) {
    const p = prev.materials[id]
    if (!p) { added.push(id); if (c.status === 'retracted') add(id, 'retracted'); continue }
    // Inactive → active with the same bytes is still new evidence: collected (unratified) and retracted
    // materials answer nothing, so becoming converted/verified/used adds content (review R3).
    if (INACTIVE.has(p.status) && !INACTIVE.has(c.status)) add(id, `activated: ${p.status || '(none)'} → ${c.status}`)
    if (c.status === 'retracted' && p.status !== 'retracted') add(id, 'retracted')
    else if (c.rev !== p.rev) add(id, 're-converted')
    if (c.corrects !== p.corrects) for (const e of listField(c.corrects)) { const t = /^(m[0-9]+)/.exec(e.trim()); if (t) add(canonId(t[1]) ?? t[1], `corrected by ${id}`) }
  }
  for (const id of added) for (const e of listField(cur.materials[id].corrects)) { const t = /^(m[0-9]+)/.exec(e.trim()); if (t) add(canonId(t[1]) ?? t[1], `corrected by ${id}`) }
  for (const id of Object.keys(prev.materials)) if (!cur.materials[id]) add(id, 'removed')
  // Standing displacements compared both ways: a new one takes a span away (certain for citing
  // documents only); one that stopped standing — released — puts a span back, an activation (R2).
  const seen = new Set(prev.displaced); const now = new Set(cur.displaced)
  for (const d of cur.standing) if (!seen.has(d.key)) add(d.material, `displaced ${d.key}`)
  for (const d of cur.effects.displaced) if (seen.has(d.key) && !now.has(d.key)) add(d.material, `released ${d.key}`)
  return { added, events }
}

export function propagate (m, { check = false, exempt = [] } = {}, hooks = {}) {
  // the record is written LAST, after the plans: the state boundary is judged before either (R4)
  if (!check) { const sf = stateWriteFault(m.root); if (sf) return { ok: false, error: `propagate: ${sf}; nothing written` } }
  const rp = join(m.root, PROPAGATION_FILE)
  let prev = null
  if (existsSync(rp)) {
    const r = parsePropagation(readFileSync(rp, 'utf8'))
    if (!r.ok) return { ok: false, error: `${PROPAGATION_FILE} does not parse: ${r.diagnostics.map(d => d.detail).join(' · ')} — run 'weavedoc validate'; nothing written` }
    prev = r.record
  }
  const v4 = isV4(m)
  const cur = currentState(m, v4)
  // Rulings that cannot be read are not "nothing displaced": recording them as such would read as a
  // release of every standing displacement on the next run (ISSUE-12). Refused, check mode too.
  if (!v4 && !effectsKnown(cur.effects)) return { ok: false, error: `truths/verify.md's rulings cannot be read whole (${cur.effects.readable ? `malformed line(s) ${cur.effects.malformed.map(x => x.line).join(', ')}` : 'unreadable, no ## Adjudications section, an unterminated frontmatter, comment or fence, or an effect line outside ## Adjudications'}) — the current effect is unknown, so no propagation state is computed; run 'weavedoc effects' and 'weavedoc validate'; nothing written` }
  const docs = docIds(m).filter(d => existsSync(join(m.documents, d, 'plan.md')))
  const date = today()
  const marks = []
  const ex = new Set(exempt)
  let diff = { added: [], events: new Map() }
  if (prev === null) {
    for (const d of docs) marks.push({ doc: d, certain: false, reason: 'no propagation record yet — the bearing of earlier material changes is unknown' })
  } else {
    diff = diffSince(prev, cur)
    const changed = [...diff.added, ...[...diff.events.keys()].filter(id => !diff.added.includes(id))]
    if (changed.length > 0) {
      const cards = new Map()
      for (const f of truthFiles(m)) {
        const id = f.slice(f.lastIndexOf('/') + 1).replace(/\.md$/, '')
        if (v4) {
          // Schema 4: every material the evidence file grounds on, corroborating and legacy included.
          let ev = null
          try { ev = parseEvidence(readFileSync(evidencePath(m, id), 'utf8'), id) } catch { ev = null }
          cards.set(id, ev && ev.ok ? ev.doc.evidence.map(e => e.material) : [canonId(fm(f, 'source') || '') ?? ''])
        } else cards.set(id, [canonId(fm(f, 'source') || '') ?? '', ...listField(fm(f, 'corroborated_by') || '').map(x => canonId(x) ?? x)])
      }
      const newText = changed.filter(id => cur.materials[id] && cur.materials[id].status !== 'retracted').flatMap(id => { try { return cutFragments(readFileSync(join(m.materials, id, 'converted.md')), id).fragments.filter(f => f.evidence).map(f => f.quote.normalize('NFKC').toLowerCase()) } catch { return [] } })
      for (const d of docs) {
        const plan = join(m.documents, d, 'plan.md')
        const cited = v4 ? docTruthIds(m, d).all : listField(fm(plan, 'cited_truths') || '').join(' ').split(/[ \t\n]+/).filter(Boolean).map(x => canonId(x) ?? x)
        const rests = new Set(cited.flatMap(t => cards.get(t) ?? []))
        const certain = [...diff.events.entries()].filter(([id]) => rests.has(id)).map(([id, w]) => `${id} ${w.join(', ')}`)
        if (certain.length) { marks.push({ doc: d, certain: true, reason: `cited evidence changed: ${certain.join('; ')}` }); continue }
        // Schema 4: a document asserts nothing but its cards, and a material no card of its ground rests
        // on cannot change what it says. The impact-unknown mark (every document stale for a new or
        // re-converted material) was the price of fragments answering — gone with that answer right.
        if (v4) continue
        // Only what can ADD content has an unknown bearing: a new material, or a re-converted one. A
        // retraction, a displacement or a removal only takes evidence away, and a document asserts
        // nothing but its cited cards — so it touches exactly the documents citing it (certain, above).
        const unknown = changed.filter(id => (diff.added.includes(id) || (diff.events.get(id) ?? []).some(w => w === 're-converted' || w.startsWith('activated') || w.startsWith('released'))) && !ex.has(`${d}:${id}`))
        if (unknown.length === 0) continue
        const tags = listField(fm(plan, 'scope_tags') || '').join(' ')
        const hits = tags.trim() === '' ? 0 : lexicalRank(newText, tags, 1000).length
        marks.push({ doc: d, certain: false, priority: hits, reason: `new or changed material ${unknown.map(id => `${id}${diff.added.includes(id) ? ' (new)' : ` (${(diff.events.get(id) ?? []).join(', ')})`}`).join(', ')} — impact on this document unknown` })
      }
    }
  }
  const owed = prev === null ? (docs.length > 0 ? ['(no record)'] : []) : [...new Set([...diff.added, ...diff.events.keys()])]
  const order = [...marks].sort((a, b) => (b.certain - a.certain) || ((b.priority ?? 0) - (a.priority ?? 0)) || a.doc.localeCompare(b.doc))
  const result = { ok: true, command: 'propagate', check, record: prev === null ? 'absent' : 'present', changes: owed, marked: order.map(x => ({ doc: x.doc, certain: x.certain, priority: x.priority ?? null, reason: x.reason })), written: [] }
  if (check) return result
  for (const x of order) {
    const plan = join(m.documents, x.doc, 'plan.md')
    const text = readFileSync(plan).toString('latin1')
    const next = staleFrontmatter(text, `${date} ${x.reason}`)
    if (next === null) return { ...result, ok: false, error: `documents/${x.doc}/plan.md has no frontmatter to mark — nothing further written; fix it and run again (the record is unchanged, so the run resumes)` }
    if (next !== text && !writeAtomic(plan, Buffer.from(next, 'latin1'))) return { ...result, ok: false, error: `documents/${x.doc}/plan.md could not be written — run again; the record is unchanged, so the run resumes` }
    result.written.push(x.doc)
  }
  if (hooks.beforeRecord) hooks.beforeRecord()
  if (!writeAtomic(rp, serialize({ materials: cur.materials, displaced: cur.displaced }))) return { ...result, ok: false, error: `${PROPAGATION_FILE} could not be written — the documents are marked; run again to record the state` }
  return result
}

// status: stale, and a stale_reason line (replacing an earlier one; an already-stale document keeps
// its first reason and gains the new one). Byte domain (latin1) in and out, the line endings kept.
export function staleFrontmatter (src, reason) {
  const eol = src.includes('\r\n') ? '\r\n' : '\n'
  const lines = src.split(/\r?\n/)
  if (!isFence(lines[0] ?? '')) return null
  let end = 1
  while (end < lines.length && !isFence(lines[end])) end++
  if (end >= lines.length) return null
  const r = Buffer.from(reason.replace(/[\r\n"]/g, ' '), 'utf8').toString('latin1')
  let wasStale = false; let statusAt = -1; let reasonAt = -1
  for (let i = 1; i < end; i++) {
    if (/^status[ \t]*:/.test(lines[i])) { statusAt = i; wasStale = /^status[ \t]*:[ \t]*stale\b/.test(lines[i]) }
    if (/^stale_reason[ \t]*:/.test(lines[i])) reasonAt = i
  }
  if (statusAt < 0) return null
  lines[statusAt] = 'status: stale'
  if (reasonAt >= 0) {
    const old = lines[reasonAt].replace(/^stale_reason[ \t]*:[ \t]*/, '').replace(/^"|"$/g, '')
    lines[reasonAt] = wasStale && !old.includes(r) ? `stale_reason: "${old}${SEP}${r}"` : (wasStale ? lines[reasonAt] : `stale_reason: "${r}"`)
  } else lines.splice(statusAt + 1, 0, `stale_reason: "${r}"`)
  return lines.join(eol)
}

// What a propagation run would do now — for status, which surfaces an interrupted hand-over.
export function propagationOwed (m) {
  // A mine with no record and no fragments-basis material is a card-only mine: Triggers A and B (map,
  // card-level) still cover it, so the absent record is not a nag. It becomes owed the moment a
  // material that answers from its own lines arrives.
  if (!existsSync(join(m.root, PROPAGATION_FILE)) && !materialIds(m).some(id => fm(join(m.materials, id, 'converted.md'), 'answer_basis') === 'fragments')) return { owed: false }
  const r = propagate(m, { check: true })
  return r.ok ? { owed: r.changes.length > 0 && (r.marked.length > 0 || r.record === 'absent'), changes: r.changes, docs: r.marked.length, recordAbsent: r.record === 'absent' } : { owed: false, error: r.error }
}

export function cmdPropagate (m, out, args) {
  const a = [...args]; const exempt = []
  const json = a.includes('--json'); const check = a.includes('--check')
  for (let i = 0; i < a.length; i++) {
    if (a[i] === '--json' || a[i] === '--check') continue
    if (a[i] === '--exempt' && /^[^:\s]+:m[0-9]+$/.test(a[i + 1] ?? '')) { const [d, mid] = a[++i].split(':'); exempt.push(`${d}:${canonId(mid) ?? mid}`); continue }
    out(USAGE); return 2
  }
  const r = propagate(m, { check, exempt })
  if (json) { out(JSON.stringify({ output_schema_version: 1, ...r })); return r.ok ? 0 : 1 }
  if (!r.ok) { out(`propagate: ${r.error}`); return 1 }
  if (r.changes.length === 0 && r.marked.length === 0) { out(`propagate: nothing changed in the materials since the last propagation${r.record === 'absent' ? (check ? ' (no record yet — a run would create it)' : ' (record created)') : ''}`); return 0 }
  out(`propagate${check ? ' --check' : ''}: ${r.changes.length} material change(s) since the last propagation${r.record === 'absent' ? ' (no record yet)' : ''} — ${r.marked.length} document(s) ${check ? 'would be' : 'marked'} stale${r.marked.length ? ', re-review in this order:' : ''}`)
  for (const x of r.marked) out(`  ${x.doc}  ${x.certain ? 'certain' : `impact unknown${x.priority ? ` (${x.priority} fragment(s) of the new material meet its scope_tags)` : ''}`} — ${x.reason}`)
  if (!check) out('  no review was re-run; stale is a flag — re-review, refine and re-consecrate when you choose')
  return 0
}
export const _forTests = { staleFrontmatter }
