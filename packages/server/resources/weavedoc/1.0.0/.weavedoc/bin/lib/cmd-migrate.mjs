// weavedoc migrate v4 --check [--json] | --apply [--backup-to <dir>] | --rollback [--backup <dir>]
// The schema 3 → 4 move (current-truth plan §6, §9). STRUCTURE ONLY: every card's body becomes the
// primary quote of its evidence file, `location` moves with it, `corroborated_by` ids become legacy
// unquoted entries, the pre-v4 `[scoped]`/`[record]` judgments are listed for a re-judgment, and a
// verification whose v3 row bound the exact pre-migration bytes is carried (verified as `carried`,
// failed as failed — never better). Nothing is judged: no fact is chosen, no claim rewritten, no
// quote invented, no state promoted, no existing problem cleared. What the new contract asks that v3
// never recorded (source context, currentness) is listed as debt in the worklist, not marked done.
//
// The write discipline:
//   --check   writes nothing; reports every file's before → after, the carry, the debt, the blockers.
//   --apply   lock (the dispatcher) → a COMPLETE backup (every file the run writes: its before bytes,
//             or its absence, and its after bytes) with a manifest → the journal → evidence → cards →
//             ledger → state files → reindex → version LAST → manifest completed, journal removed.
//             A stop anywhere is resumed by --apply from the recorded bytes (never re-derived), and
//             while the journal exists no other command reads the mine.
//   --rollback restores the before bytes only while EVERY file the migration wrote still holds its
//             before or its after bytes and nothing was added since (no history, no new card or
//             evidence, no unfinished truth apply). Anything else is refused untouched: a rollback
//             never overwrites a later change.
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, unlinkSync, rmdirSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { basename, dirname, isAbsolute, resolve } from 'node:path'
import { canonId, isFence, listField } from './core.mjs'
import { fmLoad, fmParse, loadConfig } from './read.mjs'
import { fmVal } from './core.mjs'
import { join, materialIds, truthFiles, docIds, fwd } from './mine.mjs'
import { ledgerIndex, ledgerDeadState, matDigestBytes } from './verify.mjs'
import { adjudicationLines } from './current-effect.mjs'
import { reindexBytes } from './cmd-reindex.mjs'
import { worklistStatus } from './current-truth.mjs'
import { LEDGER_HEADER } from './cmd-attest.mjs'
import { stateWriteFault, today, writeAtomic } from './write.mjs'
import {
  CURRENCY_FILE, INFLIGHT_FILE, MIGRATION_JOURNAL, anchorOf, parseCurrencyReview, parseEvidence, quoteSeal, readStateFile,
  serializeCurrencyReview, serializeEvidence, unitManifestDigest
} from './truth-model.mjs'

const sha = b => createHash('sha256').update(b).digest('hex')
const readBuf = p => { try { return readFileSync(p) } catch { return null } }
const isDir = p => { try { return statSync(p).isDirectory() } catch { return false } }
export const BACKUP_ROOT = '.weavedoc-migration-backup'
export const WORKLIST_FILE = '.weavedoc-state/migration-v4-worklist.json'
const USAGE = 'usage: weavedoc migrate v4 --check [--json] | --apply [--backup-to <dir>] | --rollback [--backup <dir>] | --worklist [--json]'
const PHASES = ['backed-up', 'evidence', 'cards', 'ledger', 'state', 'reindex', 'version', 'done']
const T_ID = /^t[0-9]{3,}$/
const M_ID = /^m[0-9]{3,}$/
// Candidate patterns for the semantic clean-up (plan §6.1): claims that may carry attribution, history
// or a plan rather than the current fact. Heuristic and language-bound — a list to look at, never a
// verdict and never a completeness claim.
const ATTRIBUTION = /(라고 (했|한다|말)|에 따르면|발언|언급|당초|이전에는|기존에는|변경(되|했)|바뀌|폐기|초안|said|according to|previously|originally)/i

// ---- reading schema 3 explicitly --------------------------------------------------------------
function v3Card (buf) {
  const text = buf.toString('utf8')
  const lines = text.split('\n').map(l => l.replace(/\r$/, ''))
  if (lines.length === 0 || !isFence(lines[0])) return { ok: false, why: 'no frontmatter' }
  let close = -1
  for (let i = 1; i < lines.length; i++) if (isFence(lines[i])) { close = i; break }
  if (close < 0) return { ok: false, why: 'frontmatter never closes' }
  const fm = lines.slice(1, close)
  const key = l => (/^([a-z_]+)[ \t]*:/.exec(l) ?? [])[1] ?? null
  const kept = fm.filter(l => key(l) !== 'location' && key(l) !== 'corroborated_by')
  const val = k => { const l = fm.find(x => key(x) === k); return l === undefined ? null : fmVal(l) }
  const body = lines.slice(close + 1)
  while (body.length && body[0].trim() === '') body.shift()
  const quote = body.join('\n').replace(/\s+$/, '')
  return {
    ok: true,
    card: Buffer.from(['---', ...kept, '---', ''].join('\n'), 'utf8'),
    source: canonId(val('source') ?? '') ?? (val('source') ?? ''),
    location: val('location') ?? '',
    corroborated: val('corroborated_by') === null ? [] : listField(val('corroborated_by')),
    claim: val('claim') ?? '',
    quote
  }
}

function setVersion (buf, isProject) {
  if (buf === null) return null
  const text = buf.toString('utf8')
  const lines = text.split('\n')
  let i = 0; let end = lines.length
  if (isProject) {
    if (!isFence((lines[0] ?? '').replace(/\r$/, ''))) return null
    i = 1; end = lines.findIndex((l, k) => k > 0 && isFence(l.replace(/\r$/, ''))); if (end < 0) return null
  }
  for (; i < end; i++) if (/^version[ \t]*:[ \t]*3[ \t]*(#.*)?\r?$/.test(lines[i])) { lines[i] = lines[i].replace(/3/, '4'); return Buffer.from(lines.join('\n'), 'utf8') }
  return null
}

// ---- the plan: every after byte, computed before anything is written --------------------------
export function planMigration (m) {
  const blockers = []; const notes = []
  const rel = p => p.startsWith(`${m.root}/`) ? p.slice(m.root.length + 1) : p
  const pv = (fmLoad(m.project).get('version') ?? '').trim()
  const cv = (loadConfig(m.config).flat.get('version') ?? '').trim()
  if (pv !== '3' || cv !== '3') blockers.push(`project.md / config.yaml declare version ${pv || '?'} / ${cv || '?'} — migrate v4 reads a schema-3 mine (both must say 3)`)
  if (readStateFile(join(m.root, INFLIGHT_FILE)).state !== 'absent') blockers.push(`${INFLIGHT_FILE} exists — finish or abort that truth apply first`)
  for (const d of docIds(m)) for (const n of ['.consecrate.inflight', '.final.bak']) if (existsSync(join(m.documents, d, n))) blockers.push(`documents/${d}/${n} exists — resolve the interrupted consecration first`)
  const vmd = join(m.truths, 'verify.md')
  if (existsSync(vmd) && (fmLoad(vmd).get('status') ?? '') === 'in-progress') blockers.push('truths/verify.md is in-progress — finish or close the open verify run first (its groups are attested against v3 bytes)')
  const lf = join(m.truths, m.ledgerFile())
  const lidx = ledgerIndex(lf)
  if (ledgerDeadState(lidx)) blockers.push(`truths/${m.ledgerFile()} is ${ledgerDeadState(lidx)} — a verification that cannot be read cannot be carried; repair it first`)
  for (const d of ['evidence', 'history']) { const p = join(m.truths, d); if (existsSync(p) && (!isDir(p) || readdirSync(p).length > 0)) blockers.push(`truths/${d}/ already holds files — not a schema-3 mine, or a migration left something behind`) }
  const adj = adjudicationLines(m)
  if (!adj.readable) blockers.push('truths/verify.md exists but its ## Adjudications cannot be read whole — the judgments to list for re-judgment are unknown; repair it first')
  const curB = readBuf(join(m.root, CURRENCY_FILE))
  if (curB !== null) {
    const r = parseCurrencyReview(curB.toString('utf8'))
    if (!r.ok || r.pending.length > 0) blockers.push(`${CURRENCY_FILE} exists and is not the empty ledger — a schema-3 mine has nothing pending there`)
  }

  const date = today()
  const carryToken = m.sch.get('verify.ledger.origin.carry') || 'v4-carry'
  const files = []; const add = (path, before, after) => files.push({ path, before, after })
  const counts = { cards: 0, evidence: 0, no_evidence: 0, legacy_unquoted: 0, anchor_unplaced: 0, seal_broken: 0, carried_verified: 0, carried_failed: 0, verified_other_bytes: 0, failed_other_bytes: 0, legacy_unbound: 0, verify_unknown: 0, unverified: 0, currency_pending: 0, currency_skipped: 0, fragments_uncarded: 0 }
  const items = { currency_review: [], no_evidence: [], seal_broken: [], legacy_unquoted: [], dropped_refs: [], multi_line_quote: [], full_text_candidates: [], attribution_or_history_claims: [], verify_failed_other_bytes: [], verify_unknown: [], corrections_to_review: [], anchor_unplaced: [], fragments_uncarded: [] }
  const mats = new Map()
  const mat = mid => {
    if (!mats.has(mid)) {
      const b = M_ID.test(mid) ? readBuf(join(m.materials, mid, 'converted.md')) : null
      let r = null
      if (b !== null) {
        const latin1 = b.toString('latin1'); const ls = latin1.split('\n')
        let close = -1; if (isFence((ls[0] ?? '').replace(/\r$/, ''))) for (let i = 1; i < ls.length; i++) if (isFence(ls[i].replace(/\r$/, ''))) { close = i; break }
        const body = close < 0 ? latin1 : ls.slice(close + 1).join('\n')
        const fmm = fmParse(b.toString('utf8'))
        r = { buf: b, rev: matDigestBytes(b), body, closed: close >= 0 || !isFence((ls[0] ?? '').replace(/\r$/, '')), status: fmm.get('status') ?? '', corrects: listField(fmm.get('corrects') ?? ''), answer_basis: fmm.get('answer_basis') ?? '' }
      }
      mats.set(mid, r)
    }
    return mats.get(mid)
  }
  const corrected = new Set()
  for (const id of materialIds(m)) { const r = mat(id); if (r && r.status !== 'retracted') for (const e of r.corrects) { const t = /^(m[0-9]+)/.exec(e.trim()); if (t) corrected.add(canonId(t[1]) ?? t[1]) } }

  const carryRows = []
  const carded = new Set()
  for (const f of truthFiles(m)) {
    const id = f.slice(f.lastIndexOf('/') + 1).replace(/\.md$/, '')
    if (!T_ID.test(id)) { blockers.push(`truths/${id}.md is not a canonical id spelling — rename it first (validate: TRUTH-ID-NONCANON)`); continue }
    const before = readBuf(f)
    const c = v3Card(before)
    if (!c.ok) { blockers.push(`truths/${id}.md: ${c.why} — it cannot be moved without guessing`); continue }
    counts.cards++
    const source = M_ID.test(c.source) ? c.source : ''
    const sm = source ? mat(source) : null
    let evBuf = null
    if (!source || sm === null || !sm.closed || c.quote === '') {
      counts.no_evidence++
      items.no_evidence.push({ truth: id, why: !source ? `source '${c.source}' is not a material id` : sm === null ? `${source} cannot be read` : !sm.closed ? `${source}'s frontmatter never closes` : 'the card has no body (no quote to move)' })
    } else {
      carded.add(source)
      const anchor = anchorOf(sm.buf, c.quote)
      if (anchor === null) { counts.anchor_unplaced++; items.anchor_unplaced.push(id) }
      const entries = [{ id: 'e1', role: 'primary', material: source, location: c.location, anchor, quote: c.quote, quote_sha: sha(Buffer.from(c.quote, 'utf8')), rev_bound: sm.rev, rev_basis: 'migration' }]
      let n = 2
      for (const raw of c.corroborated) {
        const mid = canonId(raw) ?? raw
        if (!M_ID.test(mid)) { items.dropped_refs.push({ truth: id, value: raw }); continue }
        if (mid === source || entries.some(e => e.material === mid)) continue
        entries.push({ id: `e${n++}`, role: 'corroborating', material: mid, location: '', legacy: 'unquoted' })
        counts.legacy_unquoted++
        if (!items.legacy_unquoted.includes(id)) items.legacy_unquoted.push(id)
        carded.add(mid)
      }
      const doc = { version: 1, truth: id, evidence: entries }
      const text = serializeEvidence(doc)
      const pe = parseEvidence(text, id)
      if (!pe.ok) { blockers.push(`truths/${id}.md: its evidence would not parse (${pe.diagnostics.map(d => d.code).join(', ')})`); continue }
      evBuf = Buffer.from(text, 'utf8')
      counts.evidence++
      add(`truths/evidence/${id}.json`, null, evBuf)
      if (!quoteSeal(sm.body, c.quote).ok) { counts.seal_broken++; items.seal_broken.push(id) }
      if (c.quote.split('\n').filter(l => l.trim()).length > 1) items.multi_line_quote.push(id)
      if (Buffer.byteLength(c.quote, 'utf8') > 4096) items.full_text_candidates.push(id)
      if (corrected.has(source) || entries.some(e => corrected.has(e.material))) items.corrections_to_review.push(id)
    }
    if (ATTRIBUTION.test(c.claim)) items.attribution_or_history_claims.push(id)
    add(`truths/${id}.md`, before, c.card)
    // the verification carry: the v3 row must bind THESE bytes
    const row = lidx.win.get(id)
    const unit = unitManifestDigest(c.card, evBuf, id)
    if (!row) { if (lidx.quarantined.has(id)) { counts.verify_unknown++; items.verify_unknown.push(id) } else counts.unverified++ } else if (row[2] === 'legacy-unbound') counts.legacy_unbound++
    else if (row[2] !== 'verified' && row[2] !== 'failed') { counts.verify_unknown++; items.verify_unknown.push(id) } else if (row[1] === sha(before)) {
      carryRows.push(`${id}\t${unit}\t${row[2]}\t${row[3]}\t${carryToken}:${row[1].slice(0, 12)}\t${date}\n`)
      counts[row[2] === 'verified' ? 'carried_verified' : 'carried_failed']++
    } else if (row[2] === 'failed') { counts.failed_other_bytes++; items.verify_failed_other_bytes.push(id) } else counts.verified_other_bytes++
  }
  // the ledger: the v3 rows stay, the carry rows are appended
  const lb = readBuf(lf)
  if (carryRows.length) add(rel(lf), lb, Buffer.concat([lb ?? Buffer.from(LEDGER_HEADER, 'utf8'), Buffer.from(carryRows.join(''), 'utf8')]))

  // currency-review: the pre-v4 scoped/record judgments, one entry per pair (the last line wins)
  const byPair = new Map()
  for (const l of adj.lines) {
    const mm = /^- \[(scoped|record)\] (.+?) — (.*)$/.exec(l.text)
    if (!mm) continue
    const sides = mm[2].split(' ↔ ')
    const cards = []; const msides = []
    let bad = false
    for (const s of sides) {
      const t = /^t[0-9]+$/.test(s.trim()) ? canonId(s.trim()) : null
      const ms = /^(m[0-9]+) §(.*)$/.exec(s.trim())
      if (t) cards.push(t); else if (ms) msides.push({ material: canonId(ms[1]) ?? ms[1], location: ms[2].trim() }); else bad = true
    }
    if (bad || cards.some(t => !existsSync(join(m.truths, `${t}.md`)))) { counts.currency_skipped++; notes.push(`a ${mm[1]} line naming a card that no longer exists (or a side not a card or material line) is not listed: ${l.text.slice(0, 120)}`); continue }
    const said = /\(사용자: "([^"]*)"\)\s*$/.exec(l.text)
    byPair.set([...cards, ...msides.map(s => `${s.material} §${s.location}`)].sort().join(' ↔ '), { verdict: mm[1], cards: cards.sort(), sides: msides, line_sha: sha(Buffer.from(l.text, 'utf8')), said: said ? said[1] : null })
  }
  const pending = [...byPair.values()].map((e, i) => {
    const o = { id: `r${String(i + 1).padStart(3, '0')}`, verdict: e.verdict, cards: e.cards }
    if (e.sides.length) o.sides = e.sides
    o.line_sha = e.line_sha; o.said = e.said
    return o
  })
  counts.currency_pending = pending.length
  items.currency_review = pending.map(e => e.id)
  add(CURRENCY_FILE, curB, Buffer.from(serializeCurrencyReview({ version: 1, pending }), 'utf8'))

  for (const id of materialIds(m)) { const r = mat(id); if (r && r.answer_basis === 'fragments' && r.status !== 'retracted' && !carded.has(id)) { counts.fragments_uncarded++; items.fragments_uncarded.push(id) } }
  const worklist = { version: 1, created: date, from_schema: 3, to_schema: 4, counts, items, notes }
  add(WORKLIST_FILE, readBuf(join(m.root, WORKLIST_FILE)), Buffer.from(JSON.stringify(worklist, null, 2) + '\n', 'utf8'))
  // reindex: before recorded, after taken when the phase runs
  for (const p of ['index.md', 'tree.md']) add(rel(join(m.truths, p)), readBuf(join(m.truths, p)), 'reindex')
  // version LAST
  const cfgB = readBuf(m.config); const prjB = readBuf(m.project)
  const cfgA = setVersion(cfgB, false); const prjA = setVersion(prjB, true)
  if (pv === '3' && cv === '3' && (cfgA === null || prjA === null)) blockers.push('the version line could not be located for rewriting (project.md frontmatter / config.yaml top level)')
  add(rel(m.config), cfgB, cfgA)
  add('project.md', prjB, prjA)
  return { blockers, notes, files, counts, items, worklist }
}

// ---- backup, manifest generations, journal --------------------------------------------------------
// The manifest is never rewritten. Generation 1 is manifest.json; each later record of what the run
// knows — the index/tree bytes once computed, completion, the rollback — is a NEW file
// manifest.<n>.json, written atomically under a name no generation has used. The journal names the
// generation in force and its digest. A stop between a new generation and the journal leaves the
// journal naming the previous one, which still verifies: every window between two writes resumes,
// and no digest is ever skipped (P2 review R8).
const phaseOf = p => p.startsWith('truths/evidence/') ? 'evidence' : /^truths\/t[0-9]+\.md$/.test(p) ? 'cards' : p.endsWith('verify-ledger.tsv') || p.endsWith('.tsv') ? 'ledger' : (p === CURRENCY_FILE || p === WORKLIST_FILE) ? 'state' : (p.endsWith('index.md') || p.endsWith('tree.md')) ? 'reindex' : 'version'
const manifestText = man => JSON.stringify(man, null, 2) + '\n'
const GEN = /^manifest(?:\.([0-9]+))?\.json$/
const genNo = name => { const r = GEN.exec(name ?? ''); return r ? (r[1] === undefined ? 1 : Number(r[1])) : null }
const generations = dir => { try { return readdirSync(dir).map(n => [genNo(n), n]).filter(([g]) => g !== null).sort((a, b) => a[0] - b[0]) } catch { return [] } }
// With no journal (the run finished, or never got past its backup) the newest generation is the
// record in force: a later one is only ever written after the one before it is complete.
const newestGeneration = dir => { const g = generations(dir); return g.length ? g[g.length - 1][1] : 'manifest.json' }
function readJournal (m) {
  // ENOENT alone is absent: a journal that exists but cannot be read is an unknown state (R11)
  const s = readStateFile(join(m.root, MIGRATION_JOURNAL))
  if (s.state === 'absent') return { state: 'absent' }
  if (s.state === 'unreadable') return { state: 'damaged', why: `it cannot be read (${s.why})` }
  let j
  try { j = JSON.parse(s.buf.toString('utf8')) } catch { return { state: 'damaged', why: 'not JSON' } }
  if (!j || j.version !== 1 || !PHASES.concat(['rolling-back']).includes(j.phase) || typeof j.backup !== 'string' || !/^[0-9a-f]{64}$/.test(j.manifest_sha ?? '') || (j.manifest !== undefined && genNo(j.manifest) === null)) return { state: 'damaged', why: 'shape' }
  j.manifest = j.manifest ?? 'manifest.json'
  return { state: 'present', j }
}
function loadBackup (dir, name, wantSha = null) {
  const mb = readBuf(join(dir, name))
  if (mb === null) return { ok: false, why: `${dir}/${name} is missing` }
  if (wantSha !== null && sha(mb) !== wantSha) return { ok: false, why: `the manifest ${name} is not the one the journal recorded` }
  let man
  try { man = JSON.parse(mb.toString('utf8')) } catch { return { ok: false, why: 'the manifest is not JSON' } }
  if (!man || man.version !== 1 || !Array.isArray(man.files)) return { ok: false, why: 'the manifest has no file list' }
  for (const f of man.files) {
    for (const side of ['before', 'after']) {
      const s = f[`${side}_sha`]
      if (s === null || s === undefined) continue
      const b = readBuf(join(dir, side, f.path))
      if (b === null || sha(b) !== s) return { ok: false, why: `the backup copy ${side}/${f.path} is missing or damaged — a partial backup is never used` }
    }
  }
  return { ok: true, man, raw: mb, name }
}
const bytesOf = (dir, f, side) => f[`${side}_sha`] === null || f[`${side}_sha`] === undefined ? null : readBuf(join(dir, side, f.path))
function writeJournal (m, j) {
  return writeAtomic(join(m.root, MIGRATION_JOURNAL), Buffer.from(JSON.stringify(j, null, 2) + '\n', 'utf8'))
}
// Write `man` as the next generation, then (with a journal) point the journal at it. The hook between
// the two is the window the review measured; either side of it recovers.
function commitGeneration (m, dir, man, journal, at, label, patch = {}) {
  const gens = generations(dir)
  const n = (gens.length ? gens[gens.length - 1][0] : 1) + 1
  const name = `manifest.${n}.json`
  const mt = Buffer.from(manifestText({ ...man, generation: n }), 'utf8')
  if (!writeAtomic(join(dir, name), mt)) return `the manifest generation ${name} could not be written — the one before still holds; run again`
  at(`${label}:manifest`)
  if (journal === null) return null
  const j = { ...journal, ...patch, manifest: name, manifest_sha: sha(mt) }
  if (!writeJournal(m, j)) return `the journal could not be pointed at ${name} — the generation before still holds; run again`
  Object.assign(journal, j)
  return null
}

// Every file the migration manages holds its before or its after bytes (an index view not yet
// computed: its before), and nothing it did not write stands beside them. Run in full before ANY
// write of a resume or a rollback — the phases done, the phases to come and the derived views alike:
// one third state and nothing is written (P2 review R7).
function driftProblems (m, man) {
  const problems = []
  if (readStateFile(join(m.root, INFLIGHT_FILE)).state !== 'absent') problems.push(`${INFLIGHT_FILE} exists — a truth apply ran beside the migration`)
  const hist = join(m.truths, 'history')
  if (isDir(hist) && readdirSync(hist).length > 0) problems.push('truths/history/ holds files — the mine changed beside the migration (a rollback would drop those changes)')
  const listed = new Set(man.files.map(f => f.path))
  const evd = join(m.truths, 'evidence')
  if (isDir(evd)) for (const n of readdirSync(evd)) if (!listed.has(`truths/evidence/${n}`)) problems.push(`truths/evidence/${n} was not written by the migration`)
  for (const f of truthFiles(m)) { const r = f.startsWith(`${m.root}/`) ? f.slice(m.root.length + 1) : f; if (!listed.has(r)) problems.push(`${r} was not there before the migration`) }
  for (const f of man.files) {
    const cur = readStateFile(join(m.root, f.path))
    if (cur.state === 'unreadable') { problems.push(`${f.path} cannot be read (${cur.why})`); continue }
    const cs = cur.state === 'absent' ? null : sha(cur.buf)
    const ok = f.pending ? cs === (f.before_sha ?? null) : (cs === (f.before_sha ?? null) || cs === (f.after_sha ?? null))
    if (!ok) problems.push(`${f.path} changed outside the migration (neither its before nor its after bytes)`)
  }
  return problems
}

// Replay one file from the recorded bytes: current = after → nothing; current = before → write after.
// driftProblems has already refused any third state.
function replay (m, dir, f) {
  const p = join(m.root, f.path)
  const cur = readBuf(p)
  const cs = cur === null ? null : sha(cur)
  if (cs === (f.after_sha ?? null)) return null
  if (cs !== (f.before_sha ?? null)) return `${f.path} holds bytes that are neither its before nor its after — changed outside the migration; nothing overwritten`
  const after = bytesOf(dir, f, 'after')
  if (after === null) { try { unlinkSync(p) } catch (e) { if (e.code !== 'ENOENT') return `${f.path} could not be removed (${e.code})` } return null }
  try { mkdirSync(p.slice(0, p.lastIndexOf('/')), { recursive: true }) } catch (e) { return `${f.path}: its folder could not be made (${e.code})` }
  return writeAtomic(p, after) ? null : `${f.path} could not be written`
}

function runPhases (m, dir, man, journal, hooks) {
  const at = s => hooks.at?.(s)
  const problems = driftProblems(m, man)
  if (problems.length) return `cannot resume — nothing written: ${problems.join('; ')}`
  // Every phase is REPLAYED, the ones the journal already passed included: a file back at its before
  // (an evidence file deleted, a card restored to its v3 bytes, a version line put back after done)
  // is written to its after again, never skipped as "that phase is done" (Codex re-review F3). Only
  // the journal's own advance is skipped for a phase it already passed.
  {
    for (const phase of ['evidence', 'cards', 'ledger', 'state', 'reindex', 'version']) {
      const passed = PHASES.indexOf(journal.phase) >= PHASES.indexOf(phase)
      if (phase === 'reindex' && man.files.some(f => f.pending)) {
        // The views are computed from the moved cards WITHOUT writing, their bytes copied into the
        // backup and recorded in a new generation — only then written like every other file. A resume
        // compares against these fixed bytes; it never regenerates over an edit.
        const v = reindexBytes(m)
        if (v === null) return 'reindex failed — the truths folder is missing; nothing written'
        const want = new Map([[relOf(m, join(m.truths, 'index.md')), v.index], [relOf(m, join(m.truths, 'tree.md')), v.tree]])
        const files = []
        for (const f of man.files) {
          if (!f.pending) { files.push(f); continue }
          const b = want.get(f.path)
          if (b === undefined) return `${f.path}: no regenerated view for it`
          const p = join(dir, 'after', f.path)
          try { mkdirSync(p.slice(0, p.lastIndexOf('/')), { recursive: true }); writeFileSync(p, b) } catch (e) { return `the backup copy after/${f.path} could not be written (${e.code}) — nothing in the mine changed; run again` }
          at(`after:${f.path}`)
          files.push({ path: f.path, before_sha: f.before_sha, after_sha: sha(b) })
        }
        const next = { ...man, files }
        const e = commitGeneration(m, dir, next, journal, at, 'reindex')
        if (e) return e
        man = next
        at('reindex:journal')
      }
      for (const f of man.files.filter(x => phaseOf(x.path) === phase)) {
        const e = replay(m, dir, f)
        if (e) return e
        at(`wrote:${f.path}`)
        if (phase === 'evidence' || phase === 'cards') at(`${phase}:file`)
      }
      if (passed) continue
      journal.phase = phase
      if (!writeJournal(m, journal)) return `the journal could not be advanced to ${phase}`
      at(phase)
    }
    // Nothing is called done — no completion record, no journal removed — before EVERY managed file
    // holds its after bytes, the `done` resume included.
    const off = man.files.filter(f => { const r = readStateFile(join(m.root, f.path)); const cs = r.state === 'present' ? sha(r.buf) : r.state === 'absent' ? null : '!'; return f.pending || cs !== (f.after_sha ?? null) })
    if (off.length) return `the migration is not complete — ${off.map(f => f.path).join(', ')} not at the bytes it records; the journal is kept, run --apply again`
    if (journal.phase !== 'done') {
      const e = commitGeneration(m, dir, { ...man, completed: true }, journal, at, 'done', { phase: 'done' })
      if (e) return e
      at('done')
    }
  }
  try { unlinkSync(join(m.root, MIGRATION_JOURNAL)) } catch (e) { if (e.code !== 'ENOENT') return `the journal could not be removed (${e.code}) — run --apply once more` }
  return null
}
const relOf = (m, p) => p.startsWith(`${m.root}/`) ? p.slice(m.root.length + 1) : p

// Where a path really points: the nearest existing ancestor resolved through any link (and, on
// Windows, any short name), the rest appended. Compared case-folded on Windows, by whole segments.
function realTarget (p) {
  let head = resolve(p); const tail = []
  for (;;) {
    try { head = realpathSync.native(head); break } catch {
      const up = dirname(head)
      if (up === head) break
      tail.unshift(basename(head)); head = up
    }
  }
  return [fwd(head).replace(/\/+$/, ''), ...tail].join('/')
}
const fold = s => process.platform === 'win32' ? s.toLowerCase() : s
const within = (a, b) => { const A = fold(a); const B = fold(b); return A === B || A.startsWith(`${B}/`) }
// A backup never lands on what it backs up (P2 review R9): not the mine, not a folder holding it, and
// inside the mine only strictly under the dedicated backup folder — every other path there is either
// managed (materials, cards, evidence, history, state, documents) or a place a later command may read.
function backupTargetProblem (m, target) {
  const t = realTarget(target); const root = realTarget(m.root); const broot = `${root}/${BACKUP_ROOT}`
  if (within(root, t)) return 'it is the mine, or a folder holding it'
  if (within(t, root) && !(within(t, broot) && fold(t) !== fold(broot))) return `it lies inside the mine — there a backup goes only into a folder under ${BACKUP_ROOT}/`
  return null
}

export function applyMigration (m, { backupTo = null } = {}, hooks = {}, out = () => {}) {
  // the journal is state: judged before the backup, the journal or any byte (R4) — an explicit
  // --backup-to outside the mine is the one outside write, and it is the user's own choice
  const sf = stateWriteFault(m.root); if (sf) return { ok: false, error: `migrate v4: ${sf}; nothing done` }
  const jr = readJournal(m)
  if (jr.state === 'damaged') return { ok: false, error: `${MIGRATION_JOURNAL} cannot be read (${jr.why}) — the migration's state is unknown; inspect the backup under ${BACKUP_ROOT}/ by hand. Nothing done` }
  if (jr.state === 'present') {
    if (jr.j.phase === 'rolling-back') return { ok: false, error: 'a rollback is unfinished — run --rollback to finish it' }
    const bk = loadBackup(jr.j.backup, jr.j.manifest, jr.j.manifest_sha)
    if (!bk.ok) return { ok: false, error: `cannot resume: ${bk.why}. Nothing done` }
    const e = runPhases(m, jr.j.backup, bk.man, jr.j, hooks)
    return e ? { ok: false, error: e } : { ok: true, resumed: true, backup: jr.j.backup }
  }
  const plan = planMigration(m)
  if (plan.blockers.length) return { ok: false, blockers: plan.blockers }
  // the backup: a fresh, empty directory; inside the mine (only under BACKUP_ROOT) it is git-ignored
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '')
  const rootDir = join(m.root, BACKUP_ROOT)
  let dir
  if (backupTo !== null) {
    const why = backupTargetProblem(m, backupTo)
    if (why) return { ok: false, error: `--backup-to ${backupTo} is refused: ${why}. Nothing written` }
    dir = fwd(isAbsolute(backupTo) ? backupTo : resolve(backupTo))
    if (existsSync(dir) && (!isDir(dir) || readdirSync(dir).length > 0)) return { ok: false, error: `--backup-to ${backupTo} exists and is not an empty directory — a backup is never mixed into other files` }
  } else {
    // A run stopped while backing up leaves a partial directory (no journal names it, so nothing reads
    // it); the next run takes a fresh name beside it rather than reusing those bytes.
    dir = join(rootDir, `v4-${stamp}`)
    for (let n = 2; existsSync(dir); n++) dir = join(rootDir, `v4-${stamp}-${n}`)
    // The default folder is held to the same real-path boundary (Codex re-review F4): a
    // .weavedoc-migration-backup that is a link into the live mine is refused before the first write.
    const why = backupTargetProblem(m, dir)
    if (why) return { ok: false, error: `the default backup folder ${BACKUP_ROOT}/ really leads to ${realTarget(dir)} — refused: ${why}. Nothing written — remove the link, or name a folder with --backup-to` }
  }
  if (within(realTarget(dir), realTarget(rootDir))) {
    mkdirSync(rootDir, { recursive: true })
    if (!existsSync(join(rootDir, '.gitignore'))) writeFileSync(join(rootDir, '.gitignore'), '*\n')
  }
  mkdirSync(dir, { recursive: true })
  const man = { version: 1, from_schema: 3, to_schema: 4, created: today(), root: m.root, generation: 1, completed: false, rolled_back: false, files: [] }
  for (const f of plan.files) {
    const before = f.before; const pending = f.after === 'reindex'; const after = pending ? undefined : f.after
    for (const [side, b] of [['before', before], ['after', after]]) {
      if (b === null || b === undefined) continue
      const p = join(dir, side, f.path)
      mkdirSync(p.slice(0, p.lastIndexOf('/')), { recursive: true })
      writeFileSync(p, b)
    }
    const e = { path: f.path, before_sha: before === null ? null : sha(before), after_sha: pending || after === null ? null : sha(after) }
    if (pending) e.pending = true
    man.files.push(e)
  }
  const mt = Buffer.from(manifestText(man), 'utf8')
  writeFileSync(join(dir, 'manifest.json'), mt, { flag: 'wx' })
  const bk = loadBackup(dir, 'manifest.json', sha(mt))
  if (!bk.ok) return { ok: false, error: `the backup did not verify (${bk.why}) — nothing in the mine was changed` }
  hooks.at?.('backup')
  const journal = { version: 1, phase: 'backed-up', backup: dir, manifest: 'manifest.json', manifest_sha: sha(mt), started: today() }
  try { writeFileSync(join(m.root, MIGRATION_JOURNAL), JSON.stringify(journal, null, 2) + '\n', { flag: 'wx' }) } catch (e) {
    return { ok: false, error: `${MIGRATION_JOURNAL} could not be created (${e.code}) — nothing in the mine was changed` }
  }
  hooks.at?.('backed-up')
  const e = runPhases(m, dir, man, journal, hooks)
  return e ? { ok: false, error: e } : { ok: true, backup: dir, plan }
}

export function rollbackMigration (m, { backup = null } = {}, hooks = {}) {
  const at = s => hooks.at?.(s)
  const sf = stateWriteFault(m.root); if (sf) return { ok: false, error: `migrate v4 --rollback: ${sf}; nothing done` }
  const jr = readJournal(m)
  if (jr.state === 'damaged') return { ok: false, error: `${MIGRATION_JOURNAL} cannot be read (${jr.why}) — nothing can be judged; inspect it and the backup by hand` }
  const live = jr.state === 'present'
  let dir = live ? jr.j.backup : backup
  if (dir === null) {
    const rootDir = join(m.root, BACKUP_ROOT)
    const cands = isDir(rootDir) ? readdirSync(rootDir).filter(n => /^v4-/.test(n)).sort() : []
    if (cands.length === 0) return { ok: false, error: `no migration backup under ${BACKUP_ROOT}/ — name it with --backup <dir>` }
    dir = join(rootDir, cands[cands.length - 1])
  }
  const bk = loadBackup(dir, live ? jr.j.manifest : newestGeneration(dir), live ? jr.j.manifest_sha : null)
  if (!bk.ok) return { ok: false, error: `cannot roll back: ${bk.why}. Nothing changed` }
  const man = bk.man
  if (man.rolled_back) return { ok: true, nothing: true }
  // Nothing may have happened since: every file it manages at before or after, nothing new beside them.
  const problems = driftProblems(m, man)
  if (problems.length) return { ok: false, problems }
  const journal = live ? jr.j : { version: 1, phase: 'rolling-back', backup: dir, manifest: bk.name, manifest_sha: sha(bk.raw), started: today() }
  journal.phase = 'rolling-back'
  if (!writeJournal(m, journal)) return { ok: false, error: 'the journal could not be written — nothing changed' }
  at('rolling-back')
  // version first, so the mine stops declaring 4 before its v4 files go
  const order = [...man.files].sort((a, b) => (phaseOf(a.path) === 'version' ? 0 : 1) - (phaseOf(b.path) === 'version' ? 0 : 1))
  for (const f of order) {
    const p = join(m.root, f.path)
    const cur = readBuf(p); const cs = cur === null ? null : sha(cur)
    if (cs === (f.before_sha ?? null)) continue
    const before = bytesOf(dir, f, 'before')
    if (before === null) { try { unlinkSync(p) } catch (e) { if (e.code !== 'ENOENT') return { ok: false, error: `${f.path} could not be removed (${e.code}) — run --rollback again` } } } else if (!writeAtomic(p, before)) return { ok: false, error: `${f.path} could not be restored — run --rollback again` }
    at(`restore:${f.path}`)
  }
  const evd = join(m.truths, 'evidence')
  if (isDir(evd) && readdirSync(evd).length === 0) { try { rmdirSync(evd) } catch { /* left empty; harmless */ } }
  const e = commitGeneration(m, dir, { ...man, rolled_back: true }, null, at, 'rolled-back')
  if (e) return { ok: false, error: `${e} (every file is restored; run --rollback again to record it)` }
  try { unlinkSync(join(m.root, MIGRATION_JOURNAL)) } catch (e) { if (e.code !== 'ENOENT') return { ok: false, error: `the journal could not be removed (${e.code}) — run --rollback again` } }
  return { ok: true, backup: dir }
}

export function cmdMigrate (m, out, args, hooks = {}) {
  const a = [...args]
  if (a[0] !== 'v4') { out(USAGE); return 2 }
  a.shift()
  const flag = k => { const i = a.indexOf(k); if (i < 0) return null; const v = a[i + 1]; a.splice(i, 2); return v ?? '' }
  const json = a.includes('--json'); if (json) a.splice(a.indexOf('--json'), 1)
  if (a[0] === '--worklist' && a.length === 1) {
    // read-only: where the post-migration cleanup stands, judged against the mine now
    const p = worklistStatus(m)
    if (json) { out(JSON.stringify(p)); return p.ok ? 0 : 1 }
    if (!p.ok) { out(`migrate v4 --worklist: ${p.message}`); return 1 }
    out(`migrate v4 --worklist (written ${p.created ?? '?'}) — judged against the mine now`)
    for (const k of p.kinds) if (k.total) out(`  ${k.kind}${k.heuristic ? ' (heuristic candidates — not a census)' : ''}: ${k.closed}/${k.total} closed${k.open ? ` · open: ${k.open_ids.join(' ')}${k.open_truncated ? ' …' : ''}` : ''}`)
    out('  a heuristic kind closes only by a recorded decision: "- v4-cleanup <kind> <id>: <decision> — <why>" in truths/changelog.md')
    return 0
  }
  if (a[0] === '--check' && a.length === 1) {
    if (readJournal(m).state !== 'absent') { out(`migrate v4 --check: ${MIGRATION_JOURNAL} exists — a migration is unfinished; run --apply to resume or --rollback to undo`); return 1 }
    const p = planMigration(m)
    const fileView = p.files.map(f => ({ path: f.path, before: f.before === null ? 'absent' : sha(f.before).slice(0, 12), after: f.after === 'reindex' ? 'regenerated' : f.after === null ? 'absent' : sha(f.after).slice(0, 12) }))
    if (json) { out(JSON.stringify({ output_schema_version: 1, command: 'migrate', check: true, ok: p.blockers.length === 0, blockers: p.blockers, counts: p.counts, items: p.items, notes: p.notes, files: fileView })); return p.blockers.length ? 1 : 0 }
    out(`migrate v4 --check: ${p.blockers.length ? `${p.blockers.length} blocker(s) — --apply would refuse` : 'ready — --apply would make these changes'} (nothing written)`)
    for (const b of p.blockers) out(`  blocker: ${b}`)
    const c = p.counts
    out(`  cards ${c.cards} → evidence files ${c.evidence} (no evidence possible: ${c.no_evidence}) · legacy unquoted corroborations ${c.legacy_unquoted} · anchors not placeable ${c.anchor_unplaced} · seals already broken ${c.seal_broken}`)
    out(`  verification: carried verified ${c.carried_verified} · carried failed ${c.carried_failed} · v3 stale (verified on other bytes) ${c.verified_other_bytes} · v3 failed on OTHER bytes ${c.failed_other_bytes} (read unverified, changed-after-verify, under v4) · legacy-unbound ${c.legacy_unbound} · unknown ${c.verify_unknown} · none ${c.unverified}`)
    out(`  currentness: ${c.currency_pending} pre-v4 scoped/record pair(s) listed for re-judgment${c.currency_skipped ? ` (${c.currency_skipped} line(s) not listed — see notes)` : ''} · fragments-basis materials with no card: ${c.fragments_uncarded}`)
    out(`  debt to look at (heuristic lists, not verdicts): corrections to review ${p.items.corrections_to_review.length} · attribution/history-shaped claims ${p.items.attribution_or_history_claims.length} · multi-line quotes ${p.items.multi_line_quote.length} · full_text candidates ${p.items.full_text_candidates.length}${p.items.dropped_refs.length ? ` · corroborated_by values that are not material ids ${p.items.dropped_refs.length} (kept in the backup, not moved)` : ''}`)
    out(`  files: ${p.files.length} (${p.files.filter(f => f.before === null).length} created) — the version lines are written last`)
    for (const n of p.notes) out(`  note: ${n}`)
    return p.blockers.length ? 1 : 0
  }
  if (a[0] === '--apply') {
    a.shift()
    const backupTo = flag('--backup-to')
    if (a.length) { out(USAGE); return 2 }
    const r = applyMigration(m, { backupTo }, hooks, out)
    if (!r.ok) {
      if (r.blockers) { out(`migrate v4 --apply: ${r.blockers.length} blocker(s) — nothing written:`); for (const b of r.blockers) out(`  ${b}`); return 2 }
      out(`migrate v4 --apply: ${r.error}`); return 1
    }
    const c = r.plan?.counts
    out(`migrate v4 --apply: ${r.resumed ? 'resumed and ' : ''}done — the mine is schema 4. Backup and manifest: ${r.backup}`)
    if (c) out(`  ${c.evidence} evidence file(s) · carried verified ${c.carried_verified} · carried failed ${c.carried_failed} · ${c.currency_pending} pair(s) awaiting re-judgment · worklist ${WORKLIST_FILE}`)
    out('  this moved the structure only: nothing was judged. Run validate, then the worklist through map (the semantic clean-up)')
    return 0
  }
  if (a[0] === '--rollback') {
    a.shift()
    const backup = flag('--backup')
    if (a.length) { out(USAGE); return 2 }
    const r = rollbackMigration(m, { backup }, hooks)
    if (!r.ok) {
      if (r.problems) { out(`migrate v4 --rollback: refused — ${r.problems.length} change(s) since the migration; nothing restored:`); for (const p of r.problems) out(`  ${p}`); return 2 }
      out(`migrate v4 --rollback: ${r.error}`); return 1
    }
    out(r.nothing ? 'migrate v4 --rollback: that backup was already rolled back' : `migrate v4 --rollback: restored the schema-3 bytes from ${r.backup}`)
    return 0
  }
  out(USAGE)
  return 2
}
