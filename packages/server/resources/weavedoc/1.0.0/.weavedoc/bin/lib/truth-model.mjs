// truth-model — schema 4: ONE reader for a current fact, its evidence, its history, and the four
// axes that decide whether the fact may be used (docs/design/current-truth-plan-2026-11-16.md §9).
//
// A schema-4 card is the current fact and nothing else: `claim` is its one canonical sentence and
// the body is empty. Where the fact came from lives beside it in truths/evidence/<id>.json (written
// by code, never typed by an agent); how it got here lives in truths/history/<id>.jsonl (append-only,
// exact bytes). Whether it may be used is computed here, from the current files only — never from a
// history line, a changelog line or a search rank:
//
//   V  verification   verified · carried · unverified · failed · unknown
//                      the ledger's last row for the id, compared with the CURRENT unit digest. A row
//                      for other bytes is history: the unit is `unverified (changed-after-verify)`
//                      with its prior verdict kept. Only a `failed` on THESE bytes is failed. A ledger
//                      that cannot be read is `unknown`, never `unverified`.
//   S  source          ok · check · broken · retracted
//                      every evidence entry against its material as it stands: quote present (the v3
//                      seal rule), revision unchanged, no unreviewed correction aimed at its anchor.
//   C  currentness     settled · contested · review · unknown
//                      the open conflict ledger and the currency-review ledger. A missing or damaged
//                      ledger is `unknown` for every card — absence of the file is not absence of state.
//   W  write           clean · inflight · unknown
//                      a truth-apply inflight marker or a migration journal.
//
// eligible = W clean ∧ C settled ∧ S ok ∧ V allowed by the authority (strict: verified|carried;
// standard and delegated: verified|carried|unverified). unknown and failed are never eligible.
//
// Every consumer (validate, scope, attest, the document gate, contextDigest, and in P3 search/list)
// reads through this module, so two commands cannot reach two verdicts about one card.
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { canonId, isFence, listField, splitLines, truthLabels, wsnorm } from './core.mjs'
import { fmParse } from './read.mjs'
import { join, materialIds, truthFiles, isOneName, contextDigest as contextDigestV3 } from './mine.mjs'
import { matDigestBytes, ledgerIndex, ledgerUnitState, truthDigest } from './verify.mjs'
import { CONFLICTS_FILE, parseConflicts } from './conflict-store.mjs'
import { scanMarkdown } from './markdown-scan.mjs'
import { resolveSection } from './current-effect.mjs'

export const CURRENCY_FILE = '.weavedoc-state/currency-review.json'
export const INFLIGHT_FILE = '.weavedoc-state/truth-apply.inflight.json'
export const MIGRATION_JOURNAL = '.weavedoc-state/migration-v4.json'
export const EVIDENCE_DIR = 'evidence'
export const HISTORY_DIR = 'history'
// Card keys that moved to the evidence file in schema 4. A card carrying one is a structural error:
// the fact would carry its grounding twice, and the two copies would drift.
export const V4_MOVED_KEYS = ['corroborated_by', 'location']
export const V_STATES = ['verified', 'carried', 'unverified', 'failed', 'unknown']

const sha = b => createHash('sha256').update(b).digest('hex')
const HEX64 = /^[0-9a-f]{64}$/
const T_ID = /^t[0-9]{3,}$/
const M_ID = /^m[0-9]{3,}$/
const E_ID = /^e[1-9][0-9]*$/
const R_ID = /^r[0-9]{3,}$/
const DATE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v)
const isStr = v => typeof v === 'string'
const bytewise = (a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'))
const readBuf = p => { try { return readFileSync(p) } catch { return null } }
const isFileAt = p => { try { return statSync(p).isFile() } catch { return false } }
const dec = s => Buffer.from(s, 'latin1').toString('utf8')
const lat = s => Buffer.from(s, 'utf8').toString('latin1')
const diag = (code, detail) => ({ code, detail })

// A state file (the truth-apply marker, the migration journal) is ABSENT only on ENOENT. Anything
// else — a directory wearing its name, a read error — is present and unreadable: which writes are
// unfinished is then unknown, and every reader (the model, validate, the writer, the CLI) refuses
// rather than reading the mine as settled.
export function readStateFile (p) {
  try { return { state: 'present', buf: readFileSync(p) } } catch (e) {
    return e?.code === 'ENOENT' ? { state: 'absent' } : { state: 'unreadable', why: e?.code ?? 'unknown' }
  }
}

// ---- which reader -------------------------------------------------------------------------------
// The mine's DECLARED schema (project.md `version`), as a number; NaN when unreadable. The version
// gate has already refused anything it cannot read before a command gets here.
export function mineSchema (m) {
  const b = readBuf(m.project)
  if (b === null) return NaN
  const v = (fmParse(b.toString('utf8')).get('version') ?? '').trim()
  return /^[0-9]+$/.test(v) ? Number(v) : NaN
}
export const isV4 = m => mineSchema(m) >= 4

export const cardPath = (m, id) => join(m.truths, `${id}.md`)
export const evidencePath = (m, id) => join(m.truths, EVIDENCE_DIR, `${id}.json`)
export const historyPath = (m, id) => join(m.truths, HISTORY_DIR, `${id}.jsonl`)

// ---- the unit digest ------------------------------------------------------------------------------
// What a verification binds in schema 4: the card AND its evidence file, as one manifest (the same
// `path NUL sha256 LF`, sorted bytewise, re-hashed shape contextDigest and the intake tree digest
// use). A missing evidence file is spelled `-`, so the digest is defined and differs from any
// digest over a present file. History is NOT part of it: appending a past value changes no
// verification and stales no document.
export function unitManifestDigest (cardBytes, evidenceBytes, id) {
  const lines = [
    `truths/${id}.md\0${cardBytes === null ? '-' : sha(cardBytes)}\n`,
    `truths/${EVIDENCE_DIR}/${id}.json\0${evidenceBytes === null ? '-' : sha(evidenceBytes)}\n`
  ].sort((a, b) => Buffer.compare(Buffer.from(a, 'latin1'), Buffer.from(b, 'latin1')))
  return sha(Buffer.from(lines.join(''), 'latin1'))
}
export function unitDigestV4 (m, id) {
  const c = readBuf(cardPath(m, id))
  if (c === null) return null
  return unitManifestDigest(c, readBuf(evidencePath(m, id)), id)
}
// THE spelling of "what a truth verification binds", by mine schema. Every digest consumer (attest,
// scope, the model) calls this, so the v3 whole-file digest and the v4 unit digest cannot be mixed.
// `v4` may be passed by a caller that already decided the schema (scope digests every card).
export function truthUnitDigest (m, id, file = null, v4 = null) {
  if (v4 ?? isV4(m)) return unitDigestV4(m, id)
  const f = file ?? cardPath(m, id)
  return truthDigest(f)
}

// ---- evidence file --------------------------------------------------------------------------------
const EV_TOP = ['version', 'truth', 'evidence']
const EV_QUOTED = ['id', 'role', 'material', 'location', 'anchor', 'quote', 'quote_sha', 'rev_bound', 'rev_basis']
const EV_OPTIONAL = ['speaker', 'basis', 'ruling', 'reviewed']
const EV_LEGACY = ['id', 'role', 'material', 'location', 'legacy']
export const REV_BASES = ['seal', 'rebind', 'migration']
export const EV_ROLES = ['primary', 'corroborating']

function checkAnchor (a, at, out) {
  if (a === null) return
  if (!isObj(a) || !Array.isArray(a.path) || !a.path.every(isStr) || !Number.isInteger(a.occ) || a.occ < 1 ||
      Object.keys(a).some(k => k !== 'path' && k !== 'occ')) {
    out.push(diag('EV-ANCHOR', `${at}.anchor must be null or {"path": [<heading names>], "occ": <n ≥ 1>}`))
  }
}

// Strict, closed-vocabulary parse. Anything the reader does not understand makes the WHOLE file
// unreadable: an evidence entry half-understood is a grounding nobody can vouch for.
export function parseEvidence (text, expectId = null) {
  const out = []
  let root
  try { root = JSON.parse(text) } catch (e) { return { ok: false, doc: null, diagnostics: [diag('EV-JSON', `not JSON: ${e.message}`)] } }
  if (!isObj(root)) return { ok: false, doc: null, diagnostics: [diag('EV-SHAPE', 'the root must be an object')] }
  for (const k of Object.keys(root)) if (!EV_TOP.includes(k)) out.push(diag('EV-KEY', `unknown root key '${k}'`))
  if (root.version !== 1) out.push(diag('EV-SHAPE', `version must be 1 (got ${JSON.stringify(root.version)})`))
  if (!isStr(root.truth) || !T_ID.test(root.truth)) out.push(diag('EV-SHAPE', `truth must be a canonical tNNN id (got ${JSON.stringify(root.truth)})`))
  else if (expectId !== null && root.truth !== expectId) out.push(diag('EV-TRUTH', `names ${root.truth} but is the evidence file of ${expectId}`))
  if (!Array.isArray(root.evidence) || root.evidence.length === 0) {
    out.push(diag('EV-SHAPE', 'evidence must be a non-empty array — a fact with no grounding is not a fact'))
    return { ok: false, doc: null, diagnostics: out }
  }
  const ids = new Set(); const keys = new Set(); let primaries = 0
  root.evidence.forEach((e, i) => {
    const at = `evidence[${i}]`
    if (!isObj(e)) { out.push(diag('EV-SHAPE', `${at} must be an object`)); return }
    const legacy = 'legacy' in e
    const allowed = legacy ? EV_LEGACY : [...EV_QUOTED, ...EV_OPTIONAL]
    for (const k of Object.keys(e)) if (!allowed.includes(k)) out.push(diag('EV-KEY', `${at} unknown key '${k}'${legacy ? ' (a legacy entry carries only id, role, material, location, legacy)' : ''}`))
    for (const k of (legacy ? EV_LEGACY : EV_QUOTED)) if (!(k in e)) out.push(diag('EV-KEY', `${at} missing key '${k}'`))
    if (!isStr(e.id) || !E_ID.test(e.id)) out.push(diag('EV-SHAPE', `${at}.id must be e<n>`))
    else if (ids.has(e.id)) out.push(diag('EV-DUP', `${at}.id ${e.id} appears twice`))
    else ids.add(e.id)
    if (!EV_ROLES.includes(e.role)) out.push(diag('EV-SHAPE', `${at}.role must be primary or corroborating`))
    if (e.role === 'primary') primaries++
    if (!isStr(e.material) || !M_ID.test(e.material)) out.push(diag('EV-SHAPE', `${at}.material must be a canonical mNNN id`))
    if (!isStr(e.location)) out.push(diag('EV-SHAPE', `${at}.location must be a string (the human-readable place; may be empty)`))
    if (legacy) {
      // A v3 `corroborated_by` id carried no quote. It is kept as the record it is — and it is
      // never a primary, never counted as live support, never invented a quote for.
      if (e.legacy !== 'unquoted') out.push(diag('EV-SHAPE', `${at}.legacy must be "unquoted"`))
      if (e.role !== 'corroborating') out.push(diag('EV-LEGACY-PRIMARY', `${at} is a legacy unquoted entry and cannot be the primary — the primary is the quote the fact rests on`))
      return
    }
    if (!isStr(e.quote) || e.quote.trim() === '') out.push(diag('EV-SHAPE', `${at}.quote must be a non-empty string`))
    if (!isStr(e.quote_sha) || !HEX64.test(e.quote_sha)) out.push(diag('EV-SHAPE', `${at}.quote_sha must be 64 hex`))
    else if (isStr(e.quote) && sha(Buffer.from(e.quote, 'utf8')) !== e.quote_sha) out.push(diag('EV-QUOTE-HASH', `${at}.quote_sha is not the sha256 of its quote — the recorded grounding is not the quote it holds`))
    if (!isStr(e.rev_bound) || !HEX64.test(e.rev_bound)) out.push(diag('EV-SHAPE', `${at}.rev_bound must be 64 hex (the material revision the quote was bound at)`))
    if (!REV_BASES.includes(e.rev_basis)) out.push(diag('EV-SHAPE', `${at}.rev_basis must be one of ${REV_BASES.join('|')}`))
    checkAnchor(e.anchor, at, out)
    if ('speaker' in e && e.speaker !== null && !isStr(e.speaker)) out.push(diag('EV-SHAPE', `${at}.speaker must be null or a string`))
    if ('basis' in e && e.basis !== null && e.basis !== 'stated' && e.basis !== 'adopted') out.push(diag('EV-SHAPE', `${at}.basis must be null, stated or adopted`))
    if ('ruling' in e && e.ruling !== null && !(isObj(e.ruling) && Object.values(e.ruling).every(isStr))) out.push(diag('EV-SHAPE', `${at}.ruling must be null or an object of strings`))
    if ('reviewed' in e) {
      if (!Array.isArray(e.reviewed) || !e.reviewed.every(r => isObj(r) && isStr(r.correction) && M_ID.test(r.correction) && isStr(r.rev) && HEX64.test(r.rev) && isStr(r.fact) && HEX64.test(r.fact) && Object.keys(r).length === 3)) {
        out.push(diag('EV-SHAPE', `${at}.reviewed must be a list of {"correction": mNNN, "rev": <64 hex>, "fact": <64 hex>}`))
      }
    }
    // Same material, same exact quote, same anchor is ONE grounding written twice. The same words at
    // another place are another grounding and stay separate.
    const k = `${e.material}\0${e.quote_sha}\0${JSON.stringify(e.anchor ?? null)}`
    if (keys.has(k)) out.push(diag('EV-DUP', `${at} repeats an earlier entry (same material, quote and anchor)`))
    keys.add(k)
  })
  if (primaries !== 1) out.push(diag('EV-PRIMARY', `exactly one primary entry is required (found ${primaries})`))
  if (out.length > 0) return { ok: false, doc: null, diagnostics: out }
  return { ok: true, doc: root, diagnostics: [] }
}

// One byte spelling per evidence state (P2 writers use it; fixtures use it now).
const ORDER = [...EV_QUOTED, ...EV_OPTIONAL]
export function serializeEvidence (doc) {
  const entry = e => {
    if ('legacy' in e) return { id: e.id, role: e.role, material: e.material, location: e.location, legacy: e.legacy }
    const o = {}
    for (const k of ORDER) if (k in e) o[k] = e[k]
    return o
  }
  return JSON.stringify({ version: 1, truth: doc.truth, evidence: doc.evidence.map(entry) }, null, 2) + '\n'
}

// The semantic identity a `reviewed` correction binds to: the fact as it reads and the grounding it
// leans on — NOT the reviewed list itself (that would make the record hash itself) and not the
// revision fields (a rebind must not silently re-key a review). Change the claim, a meaning field or
// the chosen quote, and the review no longer covers it.
export function factIdentity (card, e) {
  const meaning = [card.claim, card.as_of, card.provenance, card.derived_from, card.assumptions, card.full_text ? 'full_text' : '']
  return sha(Buffer.from(JSON.stringify([meaning, e.material, e.quote_sha ?? null, e.anchor ?? null]), 'utf8'))
}

// ---- currency-review ledger -------------------------------------------------------------------
// The judgments whose MEANING changed in schema 4: a pre-v4 `[scoped]` or `[record]` line kept two
// cards current that the new contract may not. Migration lists them here; until a re-judgment closes
// one (truth apply, P2), its cards are C=review — not a fact, not a winner. Resolution IS deletion,
// like conflicts.json, and the file is REQUIRED on a v4 mine: deleting it must never read as
// "nothing pending" (the ISSUE-12 lesson — an unreadable ledger is not an empty one).
const CR_ENTRY = ['id', 'verdict', 'cards', 'sides', 'line_sha', 'said']
export const emptyCurrencyReview = () => ({ version: 1, pending: [] })
export function parseCurrencyReview (text) {
  const out = []
  let root
  try { root = JSON.parse(text) } catch (e) { return { ok: false, pending: null, diagnostics: [diag('CR-JSON', `not JSON: ${e.message}`)] } }
  if (!isObj(root)) return { ok: false, pending: null, diagnostics: [diag('CR-SHAPE', 'the root must be an object')] }
  for (const k of Object.keys(root)) if (k !== 'version' && k !== 'pending') out.push(diag('CR-KEY', `unknown root key '${k}' — this ledger holds pending re-judgments only`))
  if (root.version !== 1) out.push(diag('CR-SHAPE', `version must be 1 (got ${JSON.stringify(root.version)})`))
  if (!Array.isArray(root.pending)) { out.push(diag('CR-SHAPE', 'pending must be an array')); return { ok: false, pending: null, diagnostics: out } }
  const ids = new Set()
  root.pending.forEach((e, i) => {
    const at = `pending[${i}]`
    if (!isObj(e)) { out.push(diag('CR-SHAPE', `${at} must be an object`)); return }
    for (const k of Object.keys(e)) if (!CR_ENTRY.includes(k)) out.push(diag('CR-KEY', `${at} unknown key '${k}'`))
    if (!isStr(e.id) || !R_ID.test(e.id)) out.push(diag('CR-SHAPE', `${at}.id must be rNNN`))
    else if (ids.has(e.id)) out.push(diag('CR-DUP', `${at}.id ${e.id} appears twice`))
    else ids.add(e.id)
    if (e.verdict !== 'scoped' && e.verdict !== 'record') out.push(diag('CR-SHAPE', `${at}.verdict must be scoped or record (the pre-v4 verdicts whose meaning narrowed)`))
    if (!Array.isArray(e.cards) || !e.cards.every(c => isStr(c) && T_ID.test(c))) out.push(diag('CR-SHAPE', `${at}.cards must be a list of canonical tNNN ids`))
    if ('sides' in e && !(Array.isArray(e.sides) && e.sides.every(s => isObj(s) && isStr(s.material) && M_ID.test(s.material) && isStr(s.location) && Object.keys(s).length === 2))) out.push(diag('CR-SHAPE', `${at}.sides must be a list of {"material", "location"}`))
    if (Array.isArray(e.cards) && e.cards.length + (Array.isArray(e.sides) ? e.sides.length : 0) < 2) out.push(diag('CR-SHAPE', `${at} needs two or more sides (cards plus material sides)`))
    if (!isStr(e.line_sha) || !HEX64.test(e.line_sha)) out.push(diag('CR-SHAPE', `${at}.line_sha must be 64 hex (the judgment line as written)`))
    if (!('said' in e) || !(e.said === null || (isStr(e.said) && e.said.trim() !== ''))) out.push(diag('CR-SHAPE', `${at}.said must be null or the user's words`))
  })
  if (out.length > 0) return { ok: false, pending: null, diagnostics: out }
  return { ok: true, pending: root.pending, diagnostics: [] }
}
export function serializeCurrencyReview (store) {
  const pending = [...store.pending].sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)))
    .map(e => { const o = {}; for (const k of CR_ENTRY) if (k in e) o[k] = e[k]; return o })
  return JSON.stringify({ version: 1, pending }, null, 2) + '\n'
}

// ---- truth-apply inflight marker: ONE contract for the writer and every reader --------------------
// The marker IS the plan of an unfinished change: every file it will write, with its whole before and
// after bytes (base64) and their digests. Nothing outside it is written, so a resume only has to bring
// each listed file from its before to its after — and may do so only when EVERY listed file holds one
// of the two (a third state anywhere stops it before any write). The contract is checked whole: a
// marker that does not hold together names nothing anyone may act on, so it is refused by the writer
// and read as W=unknown for every card by the model (Codex P2 review R2).
// Paths are root-relative and drawn from a closed set of the files a change may touch.
export function managedPathTest (m) {
  const rel = p => (p.startsWith(`${m.root}/`) ? p.slice(m.root.length + 1) : p).replace(/\/$/, '')
  const T = rel(m.truths).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); const D = rel(m.documents).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const res = {
    card: new RegExp(`^${T}/(t[0-9]{3,})\\.md$`),
    evidence: new RegExp(`^${T}/evidence/(t[0-9]{3,})\\.json$`),
    history: new RegExp(`^${T}/history/(t[0-9]{3,})\\.jsonl$`),
    log: new RegExp(`^${T}/history/changes\\.jsonl$`),
    verify: new RegExp(`^${T}/verify\\.md$`),
    state: /^\.weavedoc-state\/(conflicts|currency-review|id-sequences)\.json$/,
    plan: new RegExp(`^${D}/([^/\\\\]+)/plan\\.md$`),
    project: /^project\.md$/
  }
  return path => {
    if (!isStr(path) || path.includes('\\') || path.split('/').some(s => s === '' || s === '.' || s === '..')) return null
    for (const [kind, re] of Object.entries(res)) { const mm = re.exec(path); if (mm) return { kind, id: mm[1] ?? null } }
    return null
  }
}
const IF_KEYS = ['version', 'key', 'payload', 'cards', 'files']
const IF_FILE_KEYS = ['path', 'before', 'before_sha', 'after', 'after_sha']
export function parseInflight (text, m) {
  let root
  try { root = JSON.parse(text) } catch (e) { return { ok: false, cards: null, diagnostics: [diag('IF-JSON', `not JSON: ${e.message}`)] } }
  const out = []
  const bad = (code, d) => out.push(diag(code, d))
  if (!isObj(root) || root.version !== 1) return { ok: false, cards: null, diagnostics: [diag('IF-SHAPE', 'the root must be an object with version 1')] }
  for (const k of Object.keys(root)) if (!IF_KEYS.includes(k)) bad('IF-KEY', `unknown root key '${k}'`)
  if (!isStr(root.key) || root.key.trim() === '' || /[\r\n]/.test(root.key)) bad('IF-SHAPE', 'key must be one non-empty line')
  if (!isStr(root.payload) || !HEX64.test(root.payload)) bad('IF-SHAPE', 'payload must be 64 hex')
  if (!Array.isArray(root.cards) || !root.cards.every(c => isStr(c) && T_ID.test(c)) || new Set(root.cards).size !== root.cards.length) bad('IF-SHAPE', 'cards must be a list of distinct canonical tNNN ids')
  if (!Array.isArray(root.files) || root.files.length === 0) bad('IF-SHAPE', 'files must be a non-empty list — a change writes something')
  if (out.length) return { ok: false, cards: null, diagnostics: out }
  const test = managedPathTest(m)
  const seen = new Set(); const ids = new Set(); const files = []; const appended = new Map()
  let logs = 0
  const unb = s => { if (s === null) return null; if (!isStr(s) || !B64.test(s)) return undefined; return Buffer.from(s, 'base64') }
  root.files.forEach((f, i) => {
    const at = `files[${i}]`
    if (!isObj(f)) { bad('IF-SHAPE', `${at} must be an object`); return }
    for (const k of Object.keys(f)) if (!IF_FILE_KEYS.includes(k)) bad('IF-KEY', `${at} unknown key '${k}'`)
    for (const k of IF_FILE_KEYS) if (!(k in f)) bad('IF-KEY', `${at} missing key '${k}'`)
    const kind = test(f.path)
    if (kind === null) { bad('IF-PATH', `${at}.path ${JSON.stringify(f.path)} is not a file a change may write`); return }
    if (seen.has(f.path)) { bad('IF-DUP', `${at}.path ${f.path} appears twice`); return }
    seen.add(f.path)
    const before = unb(f.before); const after = unb(f.after)
    if (before === undefined || after === undefined) { bad('IF-SHAPE', `${at} before/after must be null or base64`); return }
    if ((before === null) !== (f.before_sha === null) || (after === null) !== (f.after_sha === null)) { bad('IF-SHAPE', `${at} a digest is given for absent bytes, or missing for present ones`); return }
    if ((before !== null && sha(before) !== f.before_sha) || (after !== null && sha(after) !== f.after_sha)) { bad('IF-DIGEST', `${at} (${f.path}) bytes do not match their digest — a damaged plan`); return }
    if (before === null && after === null) { bad('IF-SHAPE', `${at} neither before nor after — nothing to write`); return }
    if (before !== null && after !== null && before.equals(after)) { bad('IF-SHAPE', `${at} before and after are the same bytes`); return }
    if (kind.kind === 'card' || kind.kind === 'evidence' || kind.kind === 'history') ids.add(kind.id)
    // an appended record must be exactly before + one line of THIS change
    if (kind.kind === 'history' || kind.kind === 'log') {
      if (kind.kind === 'log') logs++
      const pre = before ?? Buffer.alloc(0)
      if (after === null || after.length <= pre.length || !after.subarray(0, pre.length).equals(pre)) { bad('IF-APPEND', `${at} (${f.path}) is not its before plus an appended line`); return }
      const line = after.subarray(pre.length).toString('utf8')
      if (!line.endsWith('\n') || line.slice(0, -1).includes('\n')) { bad('IF-APPEND', `${at} (${f.path}) appends more or less than one line`); return }
      const parsed = kind.kind === 'history' ? parseHistory(Buffer.from(line, 'utf8'), kind.id) : parseChangeLog(Buffer.from(line, 'utf8'))
      if (!parsed.ok) { bad('IF-APPEND', `${at} (${f.path}) appends a line that is not a valid record: ${parsed.diagnostics.map(d => d.code).join(', ')}`); return }
      const e = parsed.entries[0]
      if (e.key !== root.key || e.payload !== root.payload) { bad('IF-APPEND', `${at} (${f.path}) appends a record of another change`); return }
      appended.set(f.path, e)
    }
    files.push({ path: f.path, kind: kind.kind, id: kind.id, before, after, before_sha: f.before_sha, after_sha: f.after_sha })
  })
  if (out.length) return { ok: false, cards: null, diagnostics: out }
  if (logs !== 1) bad('IF-SHAPE', 'exactly one change-log record must be in the plan')
  const cardSet = new Set(root.cards)
  if (ids.size !== cardSet.size || [...ids].some(x => !cardSet.has(x))) bad('IF-SHAPE', 'cards must be exactly the truths whose card, evidence or history the plan writes')
  if (out.length) return { ok: false, cards: null, diagnostics: out }
  // The plan must be exactly what its own change-log line records (Codex re-review F2): every other
  // file — path, before and after digest — nothing missing, nothing extra; the line never names itself
  // (it cannot know its own digest — a line that does is not a record this writer made). And the line
  // is not trusted for merely existing: every truth its ops record has its history line in the plan,
  // with the same before/after digests, and those truths are exactly `cards`.
  {
    const lf = files.find(f => f.kind === 'log')
    const rec = appended.get(lf.path)
    const listed = new Map()
    for (const x of rec.files) {
      if (!isObj(x) || !isStr(x.path) || Object.keys(x).some(k => !['path', 'before_sha', 'after_sha'].includes(k)) || listed.has(x.path)) { bad('IF-LOG', 'the change-log line\'s files are not distinct {path, before_sha, after_sha} items'); break }
      listed.set(x.path, x)
    }
    if (listed.has(lf.path)) bad('IF-LOG', 'the change-log line names itself among the files it wrote')
    for (const f of files) {
      if (f === lf) continue
      const x = listed.get(f.path)
      if (!x) bad('IF-LOG', `${f.path} is in the plan but not in its change-log line`)
      else if ((x.before_sha ?? null) !== f.before_sha || (x.after_sha ?? null) !== f.after_sha) bad('IF-LOG', `${f.path}: the plan's bytes are not the ones its change-log line records`)
    }
    for (const p of listed.keys()) if (p !== lf.path && !files.some(f => f.path === p)) bad('IF-LOG', `${p} is in the change-log line but not in the plan`)
    const opIds = new Set()
    for (const o of rec.ops) {
      if (!isObj(o) || !isStr(o.truth) || !T_ID.test(o.truth) || opIds.has(o.truth)) { bad('IF-LOG', 'the change-log line\'s ops are not one record per distinct truth'); continue }
      opIds.add(o.truth)
      const h = files.find(f => f.kind === 'history' && f.id === o.truth)
      const he = h ? appended.get(h.path) : null
      if (!he) bad('IF-LOG', `${o.truth}: the change-log line records an op but the plan writes no history line for it`)
      else if (he.before_digest !== o.before_digest || he.after_digest !== o.after_digest) bad('IF-LOG', `${o.truth}: its history line and the change-log line record different digests`)
    }
    if (opIds.size !== cardSet.size || [...opIds].some(x => !cardSet.has(x))) bad('IF-LOG', 'cards must be exactly the truths the change-log line records ops for')
  }
  if (out.length) return { ok: false, cards: null, diagnostics: out }
  return { ok: true, cards: root.cards, key: root.key, payload: root.payload, files, diagnostics: [] }
}

// ---- the change log: truths/history/changes.jsonl --------------------------------------------------
// One line per committed change — the decision itself, durable: key, payload, date, reason, ruling, the
// decisions it applied (verdict, issue, the user's words, the replacing lines with their material
// revision, the review or decision it applied or closed, the ops each caused), every op (with a
// rebind's why and reviewed), the ledger entries it removed (whole), and every file it wrote (path +
// before/after digest). A change that touches no card still has its line here, so its key is held.
const CL_KEYS = ['key', 'payload', 'date', 'reason', 'ruling', 'decisions', 'ops', 'effects', 'files']
export function parseChangeLog (buf) {
  const out = []; const entries = []
  const text = buf.toString('utf8')
  if (text !== '' && !text.endsWith('\n')) out.push(diag('CL-TORN', 'the last line has no terminator — a torn append'))
  const lines = text.split('\n'); if (lines[lines.length - 1] === '') lines.pop()
  const byKey = new Map()
  lines.forEach((raw, i) => {
    const at = `line ${i + 1}`
    let e
    try { e = JSON.parse(raw) } catch { out.push(diag('CL-JSON', `${at} is not JSON`)); return }
    if (!isObj(e)) { out.push(diag('CL-SHAPE', `${at} must be an object`)); return }
    for (const k of Object.keys(e)) if (!CL_KEYS.includes(k)) out.push(diag('CL-KEY', `${at} unknown key '${k}'`))
    for (const k of CL_KEYS) if (!(k in e)) out.push(diag('CL-KEY', `${at} missing key '${k}'`))
    if (!isStr(e.key) || e.key === '') out.push(diag('CL-SHAPE', `${at}.key must be a non-empty string`))
    if (!isStr(e.payload) || !HEX64.test(e.payload)) out.push(diag('CL-SHAPE', `${at}.payload must be 64 hex`))
    if (!isStr(e.date) || !DATE.test(e.date)) out.push(diag('CL-SHAPE', `${at}.date must be YYYY-MM-DD`))
    if (!isStr(e.reason) || e.reason.trim() === '') out.push(diag('CL-SHAPE', `${at}.reason must be non-empty`))
    if (!Array.isArray(e.decisions) || !Array.isArray(e.ops) || !isObj(e.effects) || !Array.isArray(e.files)) out.push(diag('CL-SHAPE', `${at} decisions/ops/files are lists and effects an object`))
    if (isStr(e.key)) {
      if (byKey.has(e.key) && byKey.get(e.key) !== e.payload) out.push(diag('CL-KEY-CONFLICT', `${at} reuses key '${e.key}' for another change`))
      byKey.set(e.key, e.payload)
    }
    entries.push(e)
  })
  if (out.length > 0) return { ok: false, entries: null, diagnostics: out }
  return { ok: true, entries, diagnostics: [] }
}

// ---- the card's own structure: ONE check for the writer, the model and validate's v4 reading ----
// A card is a frontmatter block and nothing else: every line a key line, a comment or blank; each key
// once; the required keys present and non-empty; `id` its file name; no body; no schema-3 key; a
// provenance from the enum. Returned as {code, detail} with validate's codes (Codex P2 review R3).
export function cardStructure (buf, id, sch) {
  const out = []
  const lines = buf.toString('utf8').split('\n').map(l => l.replace(/\r$/, ''))
  if (lines.length === 0 || !isFence(lines[0])) return [diag('TRUTH-NO-FM', 'line 1 is not ---')]
  let close = -1
  for (let i = 1; i < lines.length; i++) if (isFence(lines[i])) { close = i; break }
  if (close < 0) return [diag('TRUTH-FM-UNCLOSED', 'the frontmatter never closes')]
  const counts = new Map(); const vals = new Map()
  for (const l of lines.slice(1, close)) {
    if (l.trim() === '' || /^[ \t]*#/.test(l)) continue
    const mm = /^([A-Za-z_][A-Za-z0-9_-]*)[ \t]*:(.*)$/.exec(l)
    if (!mm) { out.push(diag('FM-SHAPE', `a frontmatter line is not a key line: ${JSON.stringify(l.slice(0, 60))}`)); continue }
    // R5-S2, kept on schema 4: a list whose [ never closes on its line reads as empty or as the rest of
    // the line depending on the reader — no writer may re-serialize it as if it knew which (retag did)
    if (/^[ \t]*\[/.test(mm[2]) && !mm[2].includes(']')) out.push(diag('FM-LIST-UNCLOSED', `'${mm[1]}' opens a list with [ that never closes on this line`))
    counts.set(mm[1], (counts.get(mm[1]) ?? 0) + 1)
    vals.set(mm[1], fmParse(`---\n${l}\n---\n`).get(mm[1]) ?? '')
  }
  for (const [k, n] of counts) if (n > 1) out.push(diag('FM-DUPLICATE-KEY', `'${k}' appears ${n} times`))
  const req = (sch?.get('truth.fm.required') || 'id|claim|source|tags').split('|').filter(Boolean)
  for (const k of req) {
    const v = (vals.get(k) ?? '').trim()
    if (!counts.has(k) || v === '' || (k === 'tags' && listField(v).length === 0)) out.push(diag('FM-MISSING', `'${k}' is missing or empty`))
  }
  if (counts.has('id') && vals.get('id') !== id) out.push(diag('TRUTH-ID-MISMATCH', `id '${vals.get('id')}' is not the file name '${id}'`))
  for (const k of V4_MOVED_KEYS) if (counts.has(k)) out.push(diag('TRUTH-V4-MOVED', `'${k}' is a schema-3 key`))
  const provs = (sch?.get('truth.fm.enum.provenance') || 'stated|adopted|derived').split('|')
  if (counts.has('provenance') && !provs.includes(vals.get('provenance'))) out.push(diag('PROV-ENUM', `provenance '${vals.get('provenance')}' is not ${provs.join('|')}`))
  if (lines.slice(close + 1).some(l => /[^ \t\v\f]/.test(l))) out.push(diag('TRUTH-BODY-PRESENT', 'the card carries a body'))
  return out
}

// ---- history (reader; the writer is truth apply) ------------------------------------------------
// `op` (optional for lines written before it existed): the op this line records — its kind, and for a
// rebind the why and the reviewed corrections, for a delete what replaced it.
const H_KEYS_REQUIRED = ['key', 'payload', 'date', 'reason', 'ruling', 'replaced_by', 'before_digest', 'after_digest', 'before_card', 'before_evidence']
const H_KEYS = [...H_KEYS_REQUIRED, 'op']
const B64 = /^[A-Za-z0-9+/]*={0,2}$/
export function parseHistory (buf, id) {
  const out = []; const entries = []
  const text = buf.toString('utf8')
  if (text !== '' && !text.endsWith('\n')) out.push(diag('H-TORN', 'the last line has no terminator — a torn append'))
  const lines = text.split('\n'); if (lines[lines.length - 1] === '') lines.pop()
  const byKey = new Map()
  lines.forEach((raw, i) => {
    const at = `line ${i + 1}`
    let e
    try { e = JSON.parse(raw) } catch (x) { out.push(diag('H-JSON', `${at} is not JSON`)); return }
    if (!isObj(e)) { out.push(diag('H-SHAPE', `${at} must be an object`)); return }
    for (const k of Object.keys(e)) if (!H_KEYS.includes(k)) out.push(diag('H-KEY', `${at} unknown key '${k}'`))
    for (const k of H_KEYS_REQUIRED) if (!(k in e)) out.push(diag('H-KEY', `${at} missing key '${k}'`))
    if ('op' in e && !(isObj(e.op) && isStr(e.op.op))) out.push(diag('H-SHAPE', `${at}.op must be an object naming the op`))
    if (!isStr(e.key) || e.key === '') out.push(diag('H-SHAPE', `${at}.key must be a non-empty string`))
    if (!isStr(e.payload) || !HEX64.test(e.payload)) out.push(diag('H-SHAPE', `${at}.payload must be 64 hex`))
    if (!isStr(e.date) || !DATE.test(e.date)) out.push(diag('H-SHAPE', `${at}.date must be YYYY-MM-DD`))
    if (!isStr(e.reason) || e.reason.trim() === '') out.push(diag('H-SHAPE', `${at}.reason must be non-empty`))
    if (e.replaced_by !== null && !(isStr(e.replaced_by) && T_ID.test(e.replaced_by))) out.push(diag('H-SHAPE', `${at}.replaced_by must be null or tNNN`))
    if (!(e.before_digest === 'absent' || (isStr(e.before_digest) && HEX64.test(e.before_digest)))) out.push(diag('H-SHAPE', `${at}.before_digest must be 64 hex or "absent"`))
    if (!(e.after_digest === 'deleted' || (isStr(e.after_digest) && HEX64.test(e.after_digest)))) out.push(diag('H-SHAPE', `${at}.after_digest must be 64 hex or "deleted"`))
    for (const k of ['before_card', 'before_evidence']) if (!(e[k] === null || (isStr(e[k]) && B64.test(e[k])))) out.push(diag('H-SHAPE', `${at}.${k} must be null or base64 (the exact prior bytes)`))
    if (isStr(e.key)) {
      if (byKey.has(e.key) && byKey.get(e.key) !== raw) out.push(diag('H-KEY-CONFLICT', `${at} reuses key '${e.key}' with a different change — one key names one change`))
      byKey.set(e.key, raw)
    }
    entries.push(e)
  })
  if (out.length > 0) return { ok: false, entries: null, diagnostics: out, id }
  return { ok: true, entries, diagnostics: [], id }
}
// The audit chain: each entry's after is the next entry's before, and the last after is the current
// unit (or `deleted` with no card). Pre-v4 changes left no history, so the FIRST before is free.
export function historyChain (entries, currentDigest) {
  for (let i = 1; i < entries.length; i++) {
    if (entries[i].before_digest !== entries[i - 1].after_digest) return { ok: false, at: i + 1, why: `line ${i + 1} starts from ${String(entries[i].before_digest).slice(0, 12)} but line ${i} ended at ${String(entries[i - 1].after_digest).slice(0, 12)}` }
  }
  if (entries.length === 0) return { ok: true }
  const last = entries[entries.length - 1].after_digest
  const cur = currentDigest ?? 'deleted'
  if (last !== cur) return { ok: false, at: entries.length, why: `the last change ended at ${String(last).slice(0, 12)} but the unit is now ${String(cur).slice(0, 12)}` }
  return { ok: true }
}

// ---- material reading -------------------------------------------------------------------------
// The head of a converted.md, enough for its frontmatter. Most of the mine is read this way on the
// default path: a correction aimed at a card can come from any material, so every material's
// `corrects` is read — but only its frontmatter, never its body.
function readHead (p) {
  let fd
  try { fd = openSync(p, 'r') } catch { return null }
  try {
    const chunk = Buffer.alloc(16384)
    const n = readSync(fd, chunk, 0, chunk.length, 0)
    const head = chunk.subarray(0, n)
    const lines = splitLines(head.toString('latin1'))
    if (lines.length > 0 && isFence(lines[0])) {
      for (let i = 1; i < lines.length - 1; i++) if (isFence(lines[i])) return head
    } else return head
  } finally { closeSync(fd) }
  return readBuf(p)   // frontmatter longer than the chunk: read the whole file
}
// The frontmatter bytes of a head (through the closing fence line), the part a correction lookup
// depends on. No opening fence: empty; never closed: the whole head.
function frontmatterOf (head) {
  const s = head.toString('latin1')
  const lines = s.split('\n')
  if (lines.length === 0 || !isFence(lines[0].replace(/\r$/, ''))) return Buffer.alloc(0)
  let off = lines[0].length + 1
  for (let i = 1; i < lines.length; i++) {
    off += lines[i].length + 1
    if (isFence(lines[i].replace(/\r$/, ''))) return head.subarray(0, Math.min(off, head.length))
  }
  return head
}
const FM_SUFFIX = '#frontmatter'
const STAT_SUFFIX = '#stat'
export const HEADS_FILE = '.weavedoc-cache/heads.json'
const statToken = p => { try { const s = statSync(p); return `${s.size}:${s.mtimeMs}:${s.ctimeMs}` } catch { return '-' } }
const MAT_LIST = 'materials/'
const CARD_LIST = 'truths/'
const listToken = ids => sha(Buffer.from([...ids].sort(bytewise).join('\n'), 'utf8'))
const stateToken = r => r.state === 'absent' ? '-' : r.state === 'unreadable' ? `!${r.why}` : sha(r.buf)

// The re-read check over a model's snapshot (rel path → token): every key it recorded, read again the
// way it was read — a whole file, a material's frontmatter alone, the material or card list — and the
// keys whose token moved, in order. Empty means the state the model answered from still stands. This
// is what a P3 answer checks before it is returned; it reads no body the model did not read.
export function snapshotDrift (m, files) {
  const moved = []
  // a key outside the mine root (a redirected folder, the schema beside the runtime) is kept absolute
  const abs = key => /^([A-Za-z]:)?\//.test(key) ? key : join(m.root, key)
  for (const [key, tok] of files) {
    let now
    if (key === MAT_LIST) now = listToken(materialIds(m))
    else if (key === CARD_LIST) now = listToken(truthFiles(m).map(f => f.slice(f.lastIndexOf('/') + 1).replace(/\.md$/, '')))
    else if (key.endsWith(STAT_SUFFIX)) now = statToken(abs(key.slice(0, -STAT_SUFFIX.length)))
    else if (key.endsWith(FM_SUFFIX)) { const h = readHead(abs(key.slice(0, -FM_SUFFIX.length))); now = h === null ? '-' : sha(frontmatterOf(h)) } else if (key === MIGRATION_JOURNAL || key === INFLIGHT_FILE) now = stateToken(readStateFile(abs(key)))
    else { const b = readBuf(abs(key)); now = b === null ? '-' : sha(b) }
    if (now !== tok) moved.push(key)
  }
  return moved
}

// Per-line heading path, by the rule fragments.mjs cuts with (headings outside fences and frontmatter).
function headingPathsOf (latin1) {
  const doc = scanMarkdown(latin1, { frontmatter: true })
  const at = []; const path = []; const heads = []
  for (const line of doc.lines) {
    const live = line.context !== 'frontmatter' && line.context !== 'fence-open' && line.context !== 'fence-body' && line.context !== 'fence-close'
    if (live && line.heading !== null) {
      const lv = line.heading.level
      path.length = lv - 1
      for (let i = 0; i < lv - 1; i++) if (path[i] === undefined) path[i] = ''
      path[lv - 1] = dec(line.heading.name)
      heads.push([...path])
    }
    at[line.number] = [...path]
  }
  return { at, heads }
}

const bodyStart = latin1 => {
  const lines = latin1.split('\n')
  if (lines.length === 0 || !isFence(lines[0].replace(/\r$/, ''))) return { offset: 0, line: 1, closed: true }
  let off = lines[0].length + 1
  for (let i = 1; i < lines.length; i++) {
    if (isFence(lines[i].replace(/\r$/, ''))) return { offset: off + lines[i].length + 1, line: i + 2, closed: true }
    off += lines[i].length + 1
  }
  return { offset: latin1.length, line: lines.length + 1, closed: false }
}
// One material's text, indexed once: where its body starts, each line's start offset, and the heading
// path at every line. The model keeps one view per material, so judging many cards that quote the
// same material scans it once.
export function textView (latin1) {
  const starts = [0]
  for (let i = latin1.indexOf('\n'); i >= 0; i = latin1.indexOf('\n', i + 1)) starts.push(i + 1)
  let at = null
  return {
    latin1,
    body: bodyStart(latin1).offset,
    lineAt: offset => { let lo = 0; let hi = starts.length - 1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= offset) lo = mid; else hi = mid - 1 } return lo + 1 },
    at: () => { if (at === null) at = headingPathsOf(latin1).at; return at }
  }
}
const viewOf = text => typeof text === 'object' && text !== null && !Buffer.isBuffer(text) && 'latin1' in text ? text : textView(Buffer.isBuffer(text) ? text.toString('latin1') : lat(text))

// The v3 seal rule over an evidence quote: every non-blank line verbatim in the body (bytes), and a
// quote of several lines adjacent there (whitespace-collapsed). What v3 accepted, v4 accepts — a
// structural migration must not invent seal failures, nor clear them.
// A material body is whitespace-normalized once per process, not once per quote that cites it (0.12.3:
// on a real mine that repetition was the largest single cost of judging facts).
const NORM_CAP = 256
const normCache = new Map()
const normOf = body => {
  let n = normCache.get(body)
  if (n === undefined) { n = wsnorm(body); if (normCache.size >= NORM_CAP) normCache.delete(normCache.keys().next().value); normCache.set(body, n) }
  return n
}
export function quoteSeal (bodyLatin1, quote) {
  const q = lat(quote)
  const lines = splitLines(q).filter(l => /[^ \t\v\f\r]/.test(l))
  if (lines.length === 0) return { ok: false, why: 'empty' }
  for (const l of lines) if (!bodyLatin1.includes(l)) return { ok: false, why: 'missing' }
  if (lines.length >= 2 && !normOf(bodyLatin1).includes(wsnorm(q))) return { ok: false, why: 'split' }
  const toks = lines.reduce((n, l) => n + l.trim().split(/[ \t\v\f\r]+/).filter(Boolean).length, 0)
  if (toks < 2) return { ok: false, why: 'fragment' }
  return { ok: true }
}

// The line ranges a quote occupies in a material body, [first, last] (1-based file lines): every exact
// occurrence, or — for a v3-sealed quote that is not one exact substring (re-wrapped lines) — every
// occurrence of the WHOLE whitespace-normalized quote in the whitespace-normalized body (the seal's own
// rule), mapped back to the bytes it covers. Never "its first line, then wherever its last line next
// appears": that can land inside the first line (Codex re-review F5).
const WS_CH = new Set([' ', '\t', '\n', '\v', '\f', '\r'])
function normalizedBody (v) {
  if (v._norm) return v._norm
  const src = v.latin1; let text = ''; const at = []; let ws = false
  for (let i = v.body; i < src.length; i++) {
    const c = src[i]
    if (WS_CH.has(c)) { ws = true; continue }
    if (ws && text !== '') { text += ' '; at.push(i - 1) }
    ws = false; text += c; at.push(i)
  }
  v._norm = { text, at }
  return v._norm
}
function quoteSpans (v, q) {
  const { latin1 } = v
  const hits = []
  for (let i = latin1.indexOf(q, v.body); i >= 0; i = latin1.indexOf(q, i + 1)) hits.push([v.lineAt(i), v.lineAt(i + Math.max(q.length - 1, 0))])
  if (hits.length > 0) return hits
  const nq = wsnorm(q)
  if (nq === '') return []
  const nb = normalizedBody(v)
  for (let k = nb.text.indexOf(nq); k >= 0; k = nb.text.indexOf(nq, k + 1)) hits.push([v.lineAt(nb.at[k]), v.lineAt(nb.at[k + nq.length - 1])])
  return hits
}
// The one heading path a span sits under, or null when a heading falls inside it — a quote that runs
// across sections has no single section to be placed in (§9.4).
function spanPath (at, [a, b]) {
  const key = JSON.stringify(at[a] ?? [])
  for (let n = a + 1; n <= b; n++) if (JSON.stringify(at[n] ?? []) !== key) return null
  return at[a] ?? []
}

// Where a quote sits, as code computes it: the heading path of EVERY line it spans, and which
// occurrence of the same quote under that path it is. null when the quote cannot be placed
// unambiguously — absent, present more than once without a line to choose by, or running across a
// heading. `line` (1-based, in the file) picks the occurrence that starts there.
export function anchorOf (text, quote, line = null) {
  const v = viewOf(text)
  const spans = quoteSpans(v, lat(quote))
  let pick
  if (line !== null) { pick = spans.findIndex(s => s[0] === line); if (pick < 0) return null } else if (spans.length === 1) pick = 0
  else return null
  const at = v.at()
  const path = spanPath(at, spans[pick])
  if (path === null) return null
  const key = JSON.stringify(path)
  const occ = spans.slice(0, pick + 1).filter(s => JSON.stringify(spanPath(at, s)) === key).length
  return { path, occ }
}
// Whether a recorded anchor is one the current bytes can produce.
export function anchorHolds (text, quote, anchor) {
  const v = viewOf(text)
  const at = v.at()
  const key = JSON.stringify(anchor.path)
  return quoteSpans(v, lat(quote)).filter(s => JSON.stringify(spanPath(at, s)) === key).length >= anchor.occ
}

// ---- the model ----------------------------------------------------------------------------------
// One read of the mine's state for one command. Caches per material and per card; records every
// input it read (rel path → sha; a material's frontmatter read for corrections as `<path>#frontmatter`;
// the material and card lists as `materials/` and `truths/`; an unreadable state file as `!<code>`)
// so a P3 reader can fingerprint the one state it answered from and re-check it with drift().
export function openModel (m) {
  const files = new Map()
  const note = (rel, buf) => { files.set(rel, buf === null ? '-' : sha(buf)) }
  const rel = p => p.startsWith(`${m.root}/`) ? p.slice(m.root.length + 1) : p
  const carryToken = m.sch.get('verify.ledger.origin.carry') || 'v4-carry'

  // C: the two ledgers that can stand between a card and an answer.
  let conflicts
  {
    const b = readBuf(join(m.root, CONFLICTS_FILE)); note(CONFLICTS_FILE, b)
    if (b === null) conflicts = { state: 'unreadable', open: [], why: 'missing or unreadable' }
    else {
      const r = parseConflicts(b.toString('utf8'))
      conflicts = r.ok ? { state: 'ok', open: r.open } : { state: 'unreadable', open: [], why: r.diagnostics.map(d => d.code).join(', ') }
    }
  }
  let currency
  {
    const b = readBuf(join(m.root, CURRENCY_FILE)); note(CURRENCY_FILE, b)
    if (b === null) currency = { state: 'missing', pending: [], diagnostics: [] }
    else {
      const r = parseCurrencyReview(b.toString('utf8'))
      currency = r.ok ? { state: 'ok', pending: r.pending, diagnostics: [] } : { state: 'malformed', pending: [], diagnostics: r.diagnostics }
    }
  }
  // W
  let writes
  {
    const jr = readStateFile(join(m.root, MIGRATION_JOURNAL)); files.set(MIGRATION_JOURNAL, stateToken(jr))
    const ir = readStateFile(join(m.root, INFLIGHT_FILE)); files.set(INFLIGHT_FILE, stateToken(ir))
    if (jr.state !== 'absent') writes = { state: 'migrating', cards: null, diagnostics: jr.state === 'unreadable' ? [diag('W-UNREADABLE', `${MIGRATION_JOURNAL} exists but cannot be read (${jr.why})`)] : [] }
    else if (ir.state === 'absent') writes = { state: 'clean', cards: new Set(), diagnostics: [] }
    else if (ir.state === 'unreadable') writes = { state: 'damaged', cards: null, diagnostics: [diag('IF-UNREADABLE', `${INFLIGHT_FILE} exists but cannot be read (${ir.why})`)] }
    else {
      const r = parseInflight(ir.buf.toString('utf8'), m)
      writes = r.ok ? { state: 'inflight', cards: new Set(r.cards), key: r.key, diagnostics: [] } : { state: 'damaged', cards: null, diagnostics: r.diagnostics }
    }
  }
  // V
  const lf = join(m.truths, m.ledgerFile())
  const lidx = ledgerIndex(lf)
  note(rel(lf), readBuf(lf))

  // materials, lazily
  const matIds = new Set(materialIds(m))
  files.set(MAT_LIST, listToken(matIds))
  const mats = new Map()
  const material = mid => {
    if (mats.has(mid)) return mats.get(mid)
    let r
    if (!matIds.has(mid)) r = { id: mid, exists: false }
    else {
      const p = join(m.materials, mid, 'converted.md')
      const buf = readBuf(p); note(rel(p), buf)
      if (buf === null) r = { id: mid, exists: true, readable: false }
      else {
        const latin1 = buf.toString('latin1')
        const b = bodyStart(latin1)
        const fmm = fmParse(buf.toString('utf8'))
        r = {
          id: mid, exists: true, readable: true, closed: b.closed, buf, latin1,
          body: latin1.slice(b.offset),
          rev: matDigestBytes(buf),
          status: fmm.get('status') ?? '', stage: fmm.get('stage') ?? '', title: fmm.get('title') ?? '', origin: fmm.get('origin') ?? '',
          _heads: null
        }
        r.heads = () => { if (r._heads === null) r._heads = headingPathsOf(latin1); return r._heads }
        let view = null
        r.view = () => { if (view === null) view = textView(latin1); return view }
      }
    }
    mats.set(mid, r)
    return r
  }

  // corrections: every live material's `corrects`, read from its frontmatter alone. Section scope is
  // resolved on the TARGET's headings only — the target is read, nothing else is cut.
  let corrections = null
  const correctionsOf = target => {
    if (corrections === null) {
      corrections = new Map()
      for (const id of [...matIds].sort(bytewise)) {
        const p = join(m.materials, id, 'converted.md')
        const head = readHead(p)
        files.set(`${rel(p)}${FM_SUFFIX}`, head === null ? '-' : sha(frontmatterOf(head)))
        if (head === null) continue
        const fmm = fmParse(head.toString('utf8'))
        if ((fmm.get('status') ?? '') === 'retracted') continue
        const refs = listField(fmm.get('corrects') ?? '')
        if (refs.length === 0) continue
        const full = material(id)
        for (const entry of refs) {
          const r = /^(m[0-9]+)[ \t]*(.*)$/.exec(entry.trim())
          if (!r) continue
          const tgt = canonId(r[1]) ?? r[1]
          const sec = r[2].trim()
          const list = corrections.get(tgt) ?? []
          list.push({ by: id, byRev: full.readable ? full.rev : null, section: sec, scope: null, heads: null })
          corrections.set(tgt, list)
        }
      }
    }
    const list = corrections.get(target) ?? []
    for (const c of list) {
      if (c.scope !== null) continue
      c.scope = 'needs-check'; c.heads = []
      const mat = material(target)
      if (c.section !== '' && mat.readable) {
        const roots = resolveSection(c.section, mat.heads().heads)
        if (roots?.length === 1) { c.scope = 'section'; c.heads = roots[0] }
      }
    }
    return list
  }

  // cards
  const cards = new Map()
  const truthIds = new Set(truthFiles(m).map(f => f.slice(f.lastIndexOf('/') + 1).replace(/\.md$/, '')))
  files.set(CARD_LIST, listToken(truthIds))
  // A card's own frontmatter, without its evidence file — what a search ranks on. A full_text card's
  // text includes its primary quote, so it is read whole. card() reuses the bytes read here.
  //
  // The heads cache (0.12.5+): .weavedoc-cache/heads.json keeps each card's ranking fields with the
  // card file's stat (size · mtime · ctime). A card whose stat still matches is ranked from the cache
  // without being opened — on a real mine, opening 3,168 cards twice per search (read + re-read) was
  // the whole of a search's own time, while a stat costs a fortieth of an open. Any command that finds
  // an entry stale re-reads the card and rewrites the entry, so a hand edit or a checkout is picked up
  // on the next read. The snapshot records such a card by its stat (`<path>#stat`), and the re-read
  // check compares the stat again. The cache only RANKS: every fact a reader returns is judged from
  // the card and evidence bytes themselves (card()), so a wrong cache can cost a match, never a value.
  const heads = new Map()
  let headCache = null; let headDirty = false
  const headStore = () => {
    if (headCache === null) {
      try { const j = JSON.parse(readFileSync(join(m.root, HEADS_FILE), 'utf8')); headCache = j?.version === 1 && j.cards && typeof j.cards === 'object' && !Array.isArray(j.cards) ? j.cards : {} } catch { headCache = {} }
    }
    return headCache
  }
  const head = id => {
    if (cards.has(id)) return cards.get(id)
    if (heads.has(id)) return heads.get(id)
    const p = cardPath(m, id)
    if (!truthIds.has(id)) { note(rel(p), null); const h = { id, exists: false, buf: null }; heads.set(id, h); return h }
    const st = statToken(p)
    const hc = headStore()[id]
    if (hc && hc.stat === st && st !== '-' && hc.full_text === false && typeof hc.claim === 'string' && Array.isArray(hc.tags)) {
      files.set(`${rel(p)}${STAT_SUFFIX}`, st)
      const h = { id, exists: true, buf: undefined, claim: hc.claim, tags: hc.tags, provenance: hc.provenance || 'stated', as_of: hc.as_of ?? '', assumptions: hc.assumptions ?? '', full_text: false }
      heads.set(id, h)
      return h
    }
    const buf = readBuf(p)   // read AFTER the stat: a write between the two leaves the entry stale, never wrong
    note(rel(p), buf)
    let h
    if (buf === null) h = { id, exists: false, buf }
    else {
      const fmm = fmParse(buf.toString('utf8'))
      const g = k => fmm.get(k) ?? ''
      const full = g('full_text') === 'true'
      headStore()[id] = { stat: st, claim: g('claim'), tags: listField(g('tags')), provenance: g('provenance') || 'stated', as_of: g('as_of'), assumptions: g('assumptions'), full_text: full }
      headDirty = true
      if (full) return card(id, buf)
      h = { id, exists: true, buf, claim: g('claim'), tags: listField(g('tags')), provenance: g('provenance') || 'stated', as_of: g('as_of'), assumptions: g('assumptions'), full_text: false }
    }
    heads.set(id, h)
    return h
  }
  // Write the heads cache back when this read found entries to refresh (pruned to the cards that exist).
  const saveHeads = () => {
    if (headCache === null) return
    if (!headDirty && Object.keys(headCache).every(id => truthIds.has(id))) return
    const keep = {}
    for (const id of [...truthIds].sort(bytewise)) if (headCache[id]) keep[id] = headCache[id]
    try {
      const dir = join(m.root, '.weavedoc-cache'); mkdirSync(dir, { recursive: true })
      if (!existsSync(join(dir, '.gitignore'))) writeFileSync(join(dir, '.gitignore'), '*\n')
      const p = join(m.root, HEADS_FILE); const tmp = `${p}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
      writeFileSync(tmp, JSON.stringify({ version: 1, cards: keep })); renameSync(tmp, p)
      headDirty = false
    } catch {}   // a cache that cannot be written only costs the next read its speed
  }
  const card = (id, known = undefined) => {
    if (cards.has(id)) return cards.get(id)
    const p = cardPath(m, id)
    const hb = heads.get(id)?.buf
    const buf = known !== undefined ? known : hb !== undefined && hb !== null ? hb : truthIds.has(id) ? readBuf(p) : null
    note(rel(p), buf)
    const eb = buf === null ? null : readBuf(evidencePath(m, id))
    note(rel(evidencePath(m, id)), eb)
    let c
    if (buf === null) c = { id, exists: false }
    else {
      const text = buf.toString('utf8')
      const fmm = fmParse(text)
      const lines = splitLines(text)
      let i = 1; while (i < lines.length && !isFence(lines[i])) i++
      const body = lines.slice(i + 1).join('\n')
      const g = k => fmm.get(k) ?? ''
      c = {
        id, exists: true, buf, file: p,
        claim: g('claim'), source: canonId(g('source')) ?? g('source'), tags: listField(g('tags')),
        provenance: g('provenance') || 'stated', as_of: g('as_of'), derived_from: g('derived_from'), assumptions: g('assumptions'),
        full_text: g('full_text') === 'true',
        bodyPresent: /[^ \t\n\v\f\r]/.test(body),
        moved: V4_MOVED_KEYS.filter(k => fmm.has(k)),
        structure: cardStructure(buf, id, m.sch),
        evidenceBuf: eb,
        evidence: eb === null ? { ok: false, missing: true, doc: null, diagnostics: [diag('EV-MISSING', `truths/${EVIDENCE_DIR}/${id}.json does not exist — a schema-4 card is grounded by its evidence file`)] } : parseEvidence(eb.toString('utf8'), id),
        unit: unitManifestDigest(buf, eb, id)
      }
    }
    cards.set(id, c)
    return c
  }

  // S for one evidence entry
  // Each finding carries its diagnostic code, so validate names exactly what the model saw.
  const SEAL_CODE = { missing: 'EVIDENCE-QUOTE-MISSING', split: 'EVIDENCE-SPLIT-BLOCK', fragment: 'EVIDENCE-QUOTE-FRAGMENT', empty: 'EVIDENCE-QUOTE-MISSING' }
  const entryState = (c, e) => {
    const r = (state, code, reason, extra = {}) => ({ id: e.id, role: e.role, material: e.material, state, codes: [code], reasons: [reason], ...extra })
    if ('legacy' in e) return r('legacy', 'EVIDENCE-LEGACY-UNQUOTED', 'unquoted v3 corroboration (material id only)')
    const mat = material(e.material)
    if (!mat.exists) return r('broken', 'EVIDENCE-MATERIAL-DANGLING', `material ${e.material} does not exist`)
    if (!mat.readable || !mat.closed) return r('broken', 'EVIDENCE-MATERIAL-UNREADABLE', `materials/${e.material}/converted.md cannot be read whole`)
    if (mat.status === 'retracted') return r('retracted', 'EVIDENCE-SUPPORT-RETRACTED', `material ${e.material} is retracted`)
    const seal = quoteSeal(mat.body, e.quote)
    if (!seal.ok) return r('broken', SEAL_CODE[seal.why], { missing: 'the quote is not in the material', split: 'the quote\'s lines are in the material but not adjacent', fragment: 'the quote is a single token — a substring that short proves nothing', empty: 'the quote is empty' }[seal.why], { seal: seal.why })
    const out = { id: e.id, role: e.role, material: e.material, state: 'ok', codes: [], reasons: [] }
    if (mat.rev !== e.rev_bound) {
      out.state = 'check'; out.codes.push('EVIDENCE-REV-CHANGED'); out.reasons.push(`material ${e.material} revision changed since the quote was bound (${e.rev_basis}) — its context needs a look before the fact is used`)
    } else if (e.anchor !== null && !anchorHolds(mat.view(), e.quote, e.anchor)) {
      // Recomputed only on the bound revision — a moved revision is already `check`.
      return r('broken', 'EVIDENCE-ANCHOR', 'the recorded anchor is not where the quote sits in the bound revision')
    }
    for (const cor of correctionsOf(e.material)) {
      if (correctionVerdict(c, e, cor) !== 'unreviewed') continue
      {
        out.state = 'check'; out.codes.push('EVIDENCE-CORRECTION-UNREVIEWED')
        out.reasons.push(`${cor.by} corrects ${e.material}${cor.section ? ` ${cor.section}` : ''}${cor.scope === 'section' ? '' : ' (section not resolvable — the whole material)'} and nobody has reviewed this fact against it`)
      }
    }
    return out
  }
  // How one correction stands toward one evidence entry — the ONE rule entryState and the per-correction
  // review (truth corrections) both read: outside its resolved section, reviewed against this exact
  // correction revision and fact, or unreviewed.
  function correctionVerdict (c, e, cor) {
    if (cor.scope === 'section' && e.anchor !== null && !startsWith(e.anchor.path, cor.heads)) return 'outside'
    const fid = factIdentity(c, e)
    return (e.reviewed ?? []).some(x => x.correction === cor.by && x.rev === cor.byRev && x.fact === fid) ? 'reviewed' : 'unreviewed'
  }
  // Every quoted entry of one card that a given correcting material reaches, with its verdict.
  const correctionReach = (id, by) => {
    const c = card(id)
    if (!c.exists || !c.evidence.ok) return []
    const out = []
    for (const e of c.evidence.doc.evidence) {
      if ('legacy' in e) continue
      for (const cor of correctionsOf(e.material)) if (cor.by === by) out.push({ entry: e, correction: cor, verdict: correctionVerdict(c, e, cor) })
    }
    return out
  }
  const assessCache = new Map()
  const assess = id => {
    if (assessCache.has(id)) return assessCache.get(id)
    const c = card(id)
    if (!c.exists) { const a = { id, exists: false }; assessCache.set(id, a); return a }
    // S
    const S = { state: 'ok', reasons: [], evidence: [], live: 0, legacy: 0 }
    const worse = s => { const rank = { ok: 0, check: 1, retracted: 2, broken: 3 }; if (rank[s] > rank[S.state]) S.state = s }
    if (!c.evidence.ok) { worse('broken'); S.reasons.push(...c.evidence.diagnostics.map(d => `${d.code}: ${d.detail}`)) } else {
      const doc = c.evidence.doc
      const prim = doc.evidence.find(e => e.role === 'primary')
      if (prim.material !== c.source) { worse('broken'); S.reasons.push(`card source ${c.source} is not the primary evidence material ${prim.material}`) }
      for (const e of doc.evidence) {
        const st = entryState(c, e)
        S.evidence.push(st)
        if (st.state === 'legacy') { S.legacy++; continue }
        if (st.state === 'ok' || st.state === 'check') S.live++
        if (e.role === 'primary') { worse(st.state); if (st.state !== 'ok') S.reasons.push(`primary ${e.id}: ${st.reasons.join('; ')}`) } else if (st.state === 'broken' || st.state === 'check') {
          // A damaged or unreviewed SUPPORTING entry is not ignored: the fact the output would state
          // leans on every entry the evidence file lists. A normal retraction only lowers live support.
          worse(st.state); S.reasons.push(`corroborating ${e.id}: ${st.reasons.join('; ')}`)
        }
      }
    }
    // The card's own structure (one check, shared with the writer and validate): a missing, empty or
    // doubled required key, a body, a schema-3 key, a stray line — the fact cannot be read as written.
    if (c.structure.length) { worse('broken'); for (const d of c.structure) S.reasons.push(`card ${d.code}: ${d.detail}`) }
    // V
    const u = ledgerUnitState(lidx, id)
    let V
    if (u.state === 'unreadable' || u.state === 'headless-rows') V = { state: 'unknown', reason: `ledger ${u.state}` }
    else if (u.state === 'malformed') V = { state: 'unknown', reason: 'the last ledger row for this id is malformed' }
    else if (u.state === 'odd-verdict') V = { state: 'unknown', reason: `the last ledger row carries an unknown verdict '${u.word}'` }
    else if (u.state === 'none') V = { state: 'unverified', reason: 'none' }
    else if (u.state === 'legacy-unbound') V = { state: 'unverified', reason: 'legacy' }
    else if (u.digest !== c.unit) V = { state: 'unverified', reason: 'changed-after-verify', prior_verdict: u.state }
    else if (u.state === 'failed') V = { state: 'failed', reason: 'failed on these bytes', carried: u.standard.startsWith(`${carryToken}:`) }
    else V = { state: u.standard.startsWith(`${carryToken}:`) ? 'carried' : 'verified', reason: '' }
    // C
    let C
    if (conflicts.state !== 'ok') C = { state: 'unknown', reason: `conflict ledger ${conflicts.why}`, conflicts: [], review: [] }
    else if (currency.state !== 'ok') C = { state: 'unknown', reason: `currency-review ledger ${currency.state}`, conflicts: [], review: [] }
    else {
      const cs = conflicts.open.filter(e => e.targets.some(t => (canonId(t) ?? t) === id)).map(e => e.id)
      const rv = currency.pending.filter(e => e.cards.includes(id)).map(e => e.id)
      C = { state: cs.length ? 'contested' : rv.length ? 'review' : 'settled', conflicts: cs, review: rv }
    }
    // W
    let W
    if (writes.state === 'migrating') W = { state: 'inflight', reason: 'a migration is in progress' }
    else if (writes.state === 'damaged') W = { state: 'unknown', reason: 'the truth-apply marker cannot be read' }
    else W = writes.cards.has(id) ? { state: 'inflight', reason: `truth apply '${writes.key}' is unfinished` } : { state: 'clean' }
    const prim = c.evidence.ok ? c.evidence.doc.evidence.find(e => e.role === 'primary') : null
    const pm = prim ? material(prim.material) : null
    const labels = truthLabels(c.as_of, c.provenance, c.assumptions, pm?.stage ?? '', pm?.status ?? '').trim()
    const a = { id, exists: true, card: c, unit_digest: c.unit, V, S, C, W, labels, primary: prim, primaryMaterial: pm }
    assessCache.set(id, a)
    return a
  }

  // validate's view of one card's grounding: every finding with its code and severity. Damage is a
  // problem; a state the mine is legitimately in (a revision moved, a correction not yet reviewed, a
  // supporting material retracted, a legacy id) is a warning — it is shown, and the eligibility
  // axis already keeps the fact from being used, so blocking the whole mine on it would only teach
  // people to ignore the gate.
  const evidenceDiagnostics = id => {
    const a = assess(id)
    const out = []
    if (!a.exists) return { out, sealed: false, checked: false }
    const c = a.card
    if (!c.evidence.ok) {
      if (c.evidence.missing) out.push({ code: 'EVIDENCE-MISSING', sev: 'prob', detail: c.evidence.diagnostics[0].detail })
      else out.push({ code: 'EVIDENCE-MALFORMED', sev: 'prob', detail: c.evidence.diagnostics.map(d => `${d.code} — ${d.detail}`).join(' · ') })
      return { out, sealed: false, checked: false }
    }
    const prim = c.evidence.doc.evidence.find(e => e.role === 'primary')
    if (prim.material !== c.source) out.push({ code: 'EVIDENCE-SOURCE-MISMATCH', sev: 'prob', detail: `card source '${c.source}' is not the primary evidence material '${prim.material}' — the mirror must name the material the fact rests on` })
    let sealBroken = false
    // S2 (R3), kept on schema 4: a primary whose material cannot be read whole was never sealed against —
    // the seal did not run, so the fact is NOT CHECKED (still S=broken, never usable), not a seal that ran
    // and failed (0.12.0 P4 gate: the v3 count rule the regress pinned, restored on the evidence reader).
    const unread = a.S.evidence.some(st => st.role === 'primary' && st.codes.includes('EVIDENCE-MATERIAL-UNREADABLE'))
    for (const st of a.S.evidence) {
      const where = `${st.id} (${st.role}, ${st.material})`
      st.codes.forEach((code, i) => {
        const damage = st.state === 'broken'
        if (damage) sealBroken = true
        // A retracted PRIMARY is TRUTH-SOURCE-DANGLING already (the card's source mirrors it).
        if (code === 'EVIDENCE-SUPPORT-RETRACTED' && st.role === 'primary') return
        out.push({ code, sev: damage ? 'prob' : 'warn', material: st.material, reason: st.reasons[i], detail: `${where}: ${st.reasons[i]}` })
      })
    }
    return { out, sealed: !sealBroken, checked: !unread }
  }

  return {
    m, files, conflicts, currency, writes, ledger: lidx, material, correctionsOf, card, head, assess, evidenceDiagnostics,
    drift: () => snapshotDrift(m, files),
    saveHeads,
    correctionReach,
    truthIds: () => [...truthIds].sort(bytewise),
    eligible: (id, authority) => eligibility(assess(id), authority)
  }
}
const startsWith = (path, heads) => heads.every((h, i) => path[i] === h)

// ---- eligibility --------------------------------------------------------------------------------
export const AUTHORITIES = ['strict', 'standard', 'delegated']
export function eligibility (a, authority = 'standard') {
  if (!a.exists) return { ok: false, blockers: ['missing'] }
  const blockers = []
  if (a.W.state !== 'clean') blockers.push(`W:${a.W.state}`)
  if (a.C.state !== 'settled') blockers.push(`C:${a.C.state}`)
  if (a.S.state !== 'ok') blockers.push(`S:${a.S.state}`)
  const okV = authority === 'strict' ? ['verified', 'carried'] : ['verified', 'carried', 'unverified']
  if (!okV.includes(a.V.state)) blockers.push(`V:${a.V.state}`)
  return { ok: blockers.length === 0, blockers }
}

// The compact current fact a P3 packet carries — the one claim and every meaning field it needs
// (as_of, provenance, assumptions, derived_from, the labels), the short cite, the axes with their
// reasons, and what a verification state does NOT vouch for. No quote, no history, no ruling prose
// (plan §5.1). A full_text card says how big its current content is; `truth content` opens it.
export const CARRY_LIMIT = "carried from the v3 claim↔body verification of these exact bytes at migration — it vouches for that reading only, not for source context, other evidence or currentness"
export const UNVERIFIED_NOTE = 'recorded in the mine but not verified — say so wherever it is used'
export function compactFact (a, authority = 'standard') {
  if (!a.exists) return { id: a.id, exists: false }
  const c = a.card
  const el = eligibility(a, authority)
  const verification = { state: a.V.state, reason: a.V.reason || null, prior_verdict: a.V.prior_verdict ?? null }
  if (a.V.state === 'carried') verification.limit = CARRY_LIMIT
  if (a.V.state === 'unverified') verification.limit = UNVERIFIED_NOTE
  return {
    id: a.id, unit: a.unit_digest, claim: c.claim, tags: c.tags, provenance: c.provenance, as_of: c.as_of || null,
    assumptions: c.assumptions ? listField(c.assumptions) : null,
    derived_from: c.derived_from ? listField(c.derived_from) : null,
    labels: a.labels,
    full_text: c.full_text ? { bytes: a.primary ? Buffer.byteLength(a.primary.quote ?? '', 'utf8') : 0, open: `weavedoc truth content ${a.id}` } : null,
    cite: a.primary ? { material: a.primary.material, title: a.primaryMaterial?.title ?? '', location: a.primary.location } : null,
    evidence: { count: a.S.evidence.length, live: a.S.live, legacy: a.S.legacy },
    axes: { V: a.V.state, S: a.S.state, C: a.C.state, W: a.W.state },
    verification,
    reasons: { V: a.V.reason || null, prior_verdict: a.V.prior_verdict ?? null, S: a.S.reasons, C: [...a.C.conflicts ?? [], ...a.C.review ?? []] },
    eligible: el.ok, blockers: el.blockers
  }
}

// ---- documents ----------------------------------------------------------------------------------
// The truth ids a document's ground rests on: cited_truths ∪ required_truths, split exactly the way
// the v3 contextDigest split cited_truths (listField, then the bash word re-split).
export function docTruthIds (m, docId) {
  const p = join(m.documents, docId, 'plan.md')
  const fmm = fmParse((readBuf(p) ?? Buffer.alloc(0)).toString('utf8'))
  const split = s => listField(s ?? '').join('\n').split(/[ \t\n]+/).filter(x => x !== '')
  const cited = split(fmm.get('cited_truths')).map(x => canonId(x) ?? x)
  const required = split(fmm.get('required_truths')).map(x => canonId(x) ?? x)
  return { cited, required, all: [...new Set([...cited, ...required])].sort(bytewise), authority: fmm.get('authority') ?? '' }
}
// A plan's section notes, read for their `must:` field (plan §9.5): `<!-- purpose: … | tags: a, b |
// required | must: t003 t007 -->` under a section heading names the specific facts that section must
// carry. Returned per note: the heading, its line, the note's tags, the ids, and what is malformed (an
// entry that is not tNNN) or named twice in the one note. The plan's `required_truths` is what the gate,
// the digest and propagation read — validate holds the two together.
export function planMusts (m, docId) {
  const p = join(m.documents, docId, 'plan.md')
  const b = readBuf(p)
  if (b === null) return []
  // Read by the shared Markdown scanner, the way every other reader sees a file: headings from live
  // lines only, and a section note is a closed comment alone on its live line — never a line inside a
  // fenced example, never a note quoted inside a larger comment block (that block spans lines).
  const src = b.toString('utf8')
  const doc = scanMarkdown(src, { frontmatter: true })
  const notes = new Map(doc.comments.filter(c => c.closed && c.line === c.endLine).map(c => [c.line, c]))
  const out = []
  let heading = ''
  for (const line of doc.lines) {
    if (line.context === 'live' && line.heading !== null) { heading = line.heading.name.trim(); continue }
    const c = notes.get(line.number)
    if (!c || line.context !== 'comment-mixed' || line.live.trim() !== '') continue
    const body = src.slice(c.start + 4, c.end - 3)
    if (!/(^|\|)[ \t]*purpose[ \t]*:/.test(body)) continue
    const fields = body.split('|').map(s => s.trim())
    const keyOf = s => /^([a-z_]+)[ \t]*:/.exec(s)?.[1] ?? null
    // a control field written twice is a problem, not a silent first pick (which must: is the section's?)
    const seen = fields.map(keyOf).filter(Boolean)
    const dupFields = [...new Set(seen.filter((k, i) => seen.indexOf(k) !== i))]
    const field = k => { const f = fields.find(s => keyOf(s) === k); return f === undefined ? null : f.replace(/^[a-z_]+[ \t]*:/, '').trim() }
    const mustRaw = field('must')
    const tags = (field('tags') ?? '').split(',').map(s => s.trim()).filter(Boolean)
    if (mustRaw === null) { if (dupFields.length) out.push({ section: heading, line: line.number, tags, must: false, ids: [], bad: [], dup: [], dupFields }); continue }
    const entries = mustRaw.split(/[ \t,]+/).filter(Boolean)
    const ids = []; const bad = []; const dup = []
    for (const e of entries) { const c = canonId(e); if (!c || !T_ID.test(c)) { bad.push(e); continue } if (ids.includes(c)) dup.push(c); else ids.push(c) }
    out.push({ section: heading, line: line.number, tags, must: true, ids, bad, dup, dupFields })
  }
  return out
}
export function docAuthority (m, docId) {
  const own = docTruthIds(m, docId).authority
  if (AUTHORITIES.includes(own)) return own
  const mine = (m.cfg.flat.get('authority') ?? '').trim()
  return AUTHORITIES.includes(mine) ? mine : 'standard'
}

// contextDigest, schema 4: the ground a reviewed document rests on. For every id in cited ∪ required:
// the card and its evidence file, every evidence material's revision and lifecycle status, every
// correction aimed at those materials, and whether a conflict or a currency review names the id.
// Verification state is deliberately NOT here — attesting a cited card after the review must not
// stale the final; eligibility is re-judged by validate/consecrate each time instead (discussion §10).
export function contextDigestV4 (m, docId, model = openModel(m)) {
  const lines = []
  const add = (k, v) => lines.push(`${k}\0${v}\n`)
  const { all } = docTruthIds(m, docId)
  const mids = new Set()
  for (const id of all) {
    const c = /^t[0-9]+$/.test(id) ? model.card(id) : { exists: false }
    add(`truths/${id}.md`, c.exists ? sha(c.buf) : '-')
    add(`truths/${EVIDENCE_DIR}/${id}.json`, c.exists && c.evidenceBuf !== null ? sha(c.evidenceBuf) : '-')
    if (c.exists && c.evidence.ok) for (const e of c.evidence.doc.evidence) mids.add(e.material)
    if (model.conflicts.state !== 'ok') add(`state/conflicts/${id}`, 'unreadable')
    else add(`state/conflicts/${id}`, model.conflicts.open.filter(e => e.targets.some(t => (canonId(t) ?? t) === id)).map(e => e.id).sort().join(' '))
    if (model.currency.state !== 'ok') add(`state/currency/${id}`, model.currency.state)
    else add(`state/currency/${id}`, model.currency.pending.filter(e => e.cards.includes(id)).map(e => e.id).sort().join(' '))
  }
  for (const mid of [...mids].sort(bytewise)) {
    const mat = model.material(mid)
    add(`materials/${mid}/converted.md`, mat.readable ? mat.rev : '-')
    // the lifecycle CLASS, not the word: converted · verified · used are one live state (verify and
    // consecrate stamp them AFTER a review — hashing the word made the normal flow stale its own review,
    // the v3 invariant mat_digest kept by excluding the line; 0.12.0 P4 gate). A retraction, or a
    // material back to collected, does change what the facts rest on, and still moves the digest.
    add(`materials/${mid}#status`, mat.readable ? (mat.status === 'retracted' || mat.status === 'collected' ? mat.status : 'live') : '-')
    for (const c of model.correctionsOf(mid)) add(`corrects/${c.by}/${mid}`, `${c.section} ${c.byRev ?? '-'}`)
  }
  const fsha = p => { const b = readBuf(p); return b === null ? null : sha(b) }
  const cs = fsha(m.config); if (cs !== null) add('.weavedoc/config.yaml', cs)
  const ss = fsha(m.schemaPath); if (ss !== null) add('.weavedoc/schema', ss)
  lines.sort((a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')))
  return sha(Buffer.from(lines.join(''), 'utf8'))
}
// THE contextDigest by mine schema — seal-review, consecrate and validate call this.
export function contextDigestFor (m, docId) {
  return isV4(m) ? contextDigestV4(m, docId) : contextDigestV3(m, docId)
}

// ---- files in the truths folder the v4 reader owns --------------------------------------------------
export function evidenceFiles (m) {
  const d = join(m.truths, EVIDENCE_DIR)
  try { return readdirSync(d).sort(bytewise) } catch { return [] }
}
export function historyFiles (m) {
  const d = join(m.truths, HISTORY_DIR)
  try { return readdirSync(d).sort(bytewise) } catch { return [] }
}
export const evidenceDirState = m => { const d = join(m.truths, EVIDENCE_DIR); return existsSync(d) ? (statDir(d) ? 'dir' : 'not-dir') : 'absent' }
const statDir = p => { try { return statSync(p).isDirectory() } catch { return false } }
export { isFileAt, isOneName }
