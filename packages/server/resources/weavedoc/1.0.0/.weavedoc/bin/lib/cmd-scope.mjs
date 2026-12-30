// weavedoc scope — what a verify round still owes. COMPUTED, never judged.
//
// Two ledgers, both mechanical. The rules here were fought for one at a time and each one is load
// bearing: an unknown verdict covers nothing AND does not open a weaker fallback; an origin-less
// legacy m-row is truths-lane history, not material evidence; a structurally malformed row is SHOWN
// and never absorbed. `owed` is monotone in garbage — a row nobody can read never buys a unit its
// way out of a round.
import { existsSync, readFileSync } from 'node:fs'
import { verifyFileState } from './current-effect.mjs'
import { basename } from 'node:path'
import { splitLines } from './core.mjs'
import { join, materialIds, truthFiles } from './mine.mjs'
import { fmv } from './read.mjs'
import { isLedgerVerdict, ledgerDeadState, ledgerRowsOf, ledgerIndex, matDigest } from './verify.mjs'
import { readVerifiedUnits, verifiedUnitsContract } from './verified-units.mjs'
import { classifyIntake, intakeIndex, intakeLedgerPath } from './intake-ledger.mjs'
import { CURRENCY_FILE, isV4, parseCurrencyReview, truthUnitDigest } from './truth-model.mjs'

const readOr = p => { try { return readFileSync(p, 'utf8') } catch { return '' } }
const pad = (p, n) => `${p}${String(n).padStart(3, '0')}`

// Sorted canonical ids -> one line, consecutive runs collapsed to a-b.
export function compressIds (ids) {
  let out = ''
  let p = ''; let n0 = null; let n1 = null
  const flush = () => { if (n0 === null) return; out += n0 === n1 ? `${pad(p, n0)} ` : `${pad(p, n0)}-${pad(p, n1)} ` }
  for (const id of ids) {
    const cp = id[0]; const cn = parseInt(id.slice(1), 10)
    if (n0 !== null && cp === p && cn === n1 + 1) { n1 = cn; continue }
    flush(); p = cp; n0 = cn; n1 = cn
  }
  flush()
  return out
}

// Reads the ledger by VERDICT, never by line shape: the production mine writes a table and the
// shipped template writes bullets, so a shape-bound parser would read the other as "nothing
// verified" — the full-mine round this command prevents, back through the door.
export function scanVerifiedUnits (m) {
  const f = join(m.truths, 'verify.md')
  if (!existsSync(f)) return { V: [], U: [] }
  const model = readVerifiedUnits(f, verifiedUnitsContract(m.sch))
  if (!model.readable) return { V: [], U: [] }
  return { V: model.coveredIds, U: model.uncoveredRows.map(row => row.raw) }
}

const uniqSort = a => [...new Set(a)].sort()
const minus = (a, b) => { const s = new Set(b); return a.filter(x => !s.has(x)) }
const inter = (a, b) => { const s = new Set(b); return a.filter(x => s.has(x)) }

export function cmdScope (m, out, json) {
  const lf = join(m.truths, m.ledgerFile())
  // TWO STATES VOID THE WHOLE SIDECAR, not just one id (v0.5.1, external review P0-1b/P0-2):
  //   unreadable — the file exists but its bytes cannot be read: the evidence is in an UNKNOWN
  //     state, and the last rows could be failures. Folding that into "no ledger" opened the v1
  //     fallbacks over a `failed` verdict (measured: chmod-000 sidecar, owed dropped to zero).
  //   headless   — a row whose id column is empty (a leading tab, a truncated write). It cannot be
  //     attributed, which means the row that vanished could have been ANY id's physical last — so
  //     per-id last-row-wins is undecidable for everyone, and no row and no fallback may count.
  // Both are named below, validate blocks both, and the whole ledger contributes nothing until the
  // file is repaired. (v0.5.0 counted headless rows and read the counter nowhere — the review's
  // P0-1b walked a `failed` verdict straight through that hole.)
  // ONE read. Every view below derives from this single index — ledgerRows/ledgerRowsBadstruct/
  // ledgerQuarantined each re-read the file, and four reads of one ledger inside one command were
  // four chances for a concurrent append to hand this narration two generations of the same bytes
  // (review #6). Same bytes, one parse, every view.
  const lidx = ledgerIndex(lf)
  const v4 = isV4(m)
  const carryToken = m.sch.get('verify.ledger.origin.carry') || 'v4-carry'
  const ledgerDead = ledgerDeadState(lidx) !== ''
  let ledger = ledgerDead ? [] : ledgerRowsOf(lidx).map(r => r.split('\t'))
  const ledgerSbad = [...lidx.malformed].sort()

  // Unknown verdicts are quarantined BEFORE classification — they cover nothing and are named.
  // Letting them fall through to the digest compare is how a typo once counted as verified.
  const ok = isLedgerVerdict
  const ledgerBad = ledger.filter(f => f.length >= 3 && !ok(f[2])).map(f => `${f[0]} (${f[2]})`)
  ledger = ledger.filter(f => ok(f[2]))
  // Quarantine is NOT absence: a row the machine cannot read must never REDUCE what a round owes,
  // so it does not open the weaker v1 fallbacks either (ruled 2026-08-04).
  // Two ways an id's evidence can be unreadable, ONE consequence. An unknown VERDICT word was
  // already quarantined (2026-08-04); an unreadable STRUCTURE in the id's LAST row joins it here
  // (§11 2026-08-05). Both mean: no row wins, and the weaker v1 fallback does not open either —
  // otherwise a verification that broke while being written would resurrect the previous
  // `verified`, and this command would describe a state the mine is not in.
  const LBAD = new Set([...ledgerBad.map(s => s.split(' ')[0]), ...lidx.quarantined])
  const LROW = new Map(ledger.map(f => [f[0], { dg: f[1], vd: f[2], std: f[3] ?? '' }]))

  // ---- materials: population = converted.md holders minus tombstones. Evidence precedence:
  // sidecar row > v1 `status: verified` (legacy-unbound: real history, binds no bytes) > nothing.
  const originToken = m.sch.get('verify.ledger.origin.material') || 'v1-material-frontmatter'
  const matSet = new Set(materialIds(m))
  const mghost = [...LROW.keys()].filter(k => !/^t[0-9]/.test(k) && !matSet.has(k))
  let nMconv = 0; let nMbound = 0; let nMlegacy = 0; let nMstale = 0; let nMfail = 0; let nMunver = 0; let nMused = 0
  const munver = []; const mstale = []; const mfail = []; const mlegacy = []; const mOriginless = []
  for (const id of materialIds(m)) {
    const f = join(m.materials, id, 'converted.md')
    if (!existsSync(f)) continue
    const mstat = fmv(f, 'status')
    if (mstat === 'retracted') continue
    nMconv++
    let row = LROW.get(id) ?? null
    if (row && row.vd === 'legacy-unbound' && row.std !== originToken) {
      // A pre-0.3.2 migration minted material rows from the TRUTHS-lane markdown ledger — an m-id
      // mention there is extraction scope, not a conversion verdict. Such a row is not material
      // evidence, and the ignored row is SHOWN, never absorbed.
      mOriginless.push(id)
      row = null
    }
    if (row) {
      if (row.vd === 'failed') { nMfail++; mfail.push(id) } else if (row.vd === 'legacy-unbound') { nMlegacy++; mlegacy.push(id) } else if (matDigest(f) === row.dg) nMbound++
      else { nMstale++; mstale.push(id) }
    } else if (!ledgerDead && !LBAD.has(id) && mstat === 'verified') {
      nMlegacy++; mlegacy.push(id)
    } else {
      // `used` lands here too — lifecycle, not a verdict. And so does a material whose only row was
      // QUARANTINED: unreadable evidence is no evidence, and no evidence is owed.
      nMunver++; munver.push(id)
      if (mstat === 'used') nMused++
    }
  }

  // ---- truths: every existing card is in the population (schema v3 — the tombstone class left
  // with the status axis; a card stops being owed verification by being DELETED, not stamped).
  //
  // A file that yields NO LINE is still not in this population (fixed 2026-08-04, caught by
  // the corpus scale on `acct_zero_byte_truth` and `block_truth_shaped_directory`, since retired
  // with the bash runtime it compared against): a zero-byte file, or a DIRECTORY wearing a truth
  // filename, is COUNTED by census/validate (it exists, reported "NOT checked") and UNCLASSIFIED
  // here (it says nothing this round could verify) — the honest pair, kept.
  const tl = truthFiles(m).map(f => {
    const raw = basename(f, '.md')
    let lines
    try { lines = splitLines(readFileSync(f, 'utf8')) } catch { lines = [] }
    if (lines.length === 0) return null
    return { canon: pad('t', parseInt(raw.slice(1), 10)), raw, file: f }
  }).filter(Boolean)
  const ondisk = uniqSort(tl.map(x => x.canon))

  // ---- sidecar-covered live truths
  const strows = ledger.filter(f => /^t[0-9]/.test(f[0]))
  const scov = uniqSort(strows.map(f => f[0]))
  const tclass = []
  if (strows.length) {
    const incov = new Set(inter(ondisk, scov))
    const cur = new Map()
    // The digest by mine schema — the v4 unit (card + evidence) or the v3 whole file — through the
    // ONE function attest and the truth model use, so a row is compared with what was attested.
    for (const x of tl) if (incov.has(x.canon)) cur.set(x.canon, truthUnitDigest(m, x.canon, x.file, v4))
    for (const f of strows) {
      if (!cur.has(f[0])) continue
      if (f[2] === 'legacy-unbound') { tclass.push(['L', f[0]]); continue }
      // Schema 4 (plan §9.1): a `failed` is a verdict about the bytes it saw. On other bytes it is the
      // PRIOR verdict of a unit that changed since — owed again, counted stale, never `failed now`.
      // v3 keeps its rule: a failed row stays failed whatever the bytes.
      if (f[2] === 'failed') tclass.push(v4 && cur.get(f[0]) !== f[1] ? ['S', f[0], 'failed'] : ['F', f[0]])
      else if (cur.get(f[0]) === f[1]) tclass.push([v4 && (f[3] ?? '').startsWith(`${carryToken}:`) ? 'C' : 'B', f[0]])
      else tclass.push(['S', f[0]])
    }
  }
  // Carried rows ARE digest-bound verifications (the claim↔quote verdict the v3 row bound, moved by
  // migration onto the identical content) — counted inside verified_bound and named apart.
  const nTcarried = tclass.filter(x => x[0] === 'C').length
  for (const x of tclass) if (x[0] === 'C') x[0] = 'B'
  const tfailPrior = uniqSort(tclass.filter(x => x[0] === 'S' && x[2] === 'failed').map(x => x[1]))
  const nTbound = tclass.filter(x => x[0] === 'B').length
  const nTstale = tclass.filter(x => x[0] === 'S').length
  const nTfail = tclass.filter(x => x[0] === 'F').length
  const tstale = uniqSort(tclass.filter(x => x[0] === 'S').map(x => x[1]))
  const tfail = uniqSort(tclass.filter(x => x[0] === 'F').map(x => x[1]))

  // ---- v1 markdown ledger: verified ids not covered by the sidecar are legacy-unbound.
  const scan = scanVerifiedUnits(m)
  let vids = uniqSort(scan.V.filter(x => /^t[0-9]/.test(x)))
  // A DEAD sidecar closes this fallback too: the markdown record is the weaker evidence, and the
  // sidecar that would supersede it (a later `failed`, a re-verify) is exactly what cannot be read.
  if (ledgerDead) vids = []
  // The TRUTH twin of the LBAD rule: a quarantined row must not be rescued into legacy-unbound by a
  // markdown `## Verified units` mention.
  const tbad = uniqSort([...LBAD].filter(x => /^t[0-9]/.test(x)))
  if (tbad.length) vids = minus(vids, tbad)
  const diskany = ondisk
  let tlegacy = minus(inter(vids, ondisk), scov)
  // sidecar rows written by migration carry the legacy verdict themselves — union both sources
  tlegacy = uniqSort([...tlegacy, ...tclass.filter(x => x[0] === 'L').map(x => x[1])])
  const tunver = minus(minus(ondisk, scov), vids)
  const tghost = minus(uniqSort([...vids, ...scov]), diskany)

  // ---- schema 4: the C axis, APART from V (Codex P3 review R8). A pair in the currency-review ledger (a
  // pre-v4 scoped/record whose meaning the new contract narrowed) awaits a re-judgment whatever its cards'
  // verification says: a verified or carried card is not owed a verification, and is still owed this.
  // Listed on its own — the V counts above stay true — and `readset` takes these cards into the reading.
  // An unreadable ledger is unknown, never zero.
  let currency = null
  if (v4) {
    let cb = null
    try { cb = readFileSync(join(m.root, CURRENCY_FILE), 'utf8') } catch { cb = null }
    const cr = cb === null ? null : parseCurrencyReview(cb)
    if (cr === null) currency = { state: 'missing', pending: null, reviews: [], cards: [] }
    else if (!cr.ok) currency = { state: 'malformed', pending: null, reviews: [], cards: [] }
    else {
      const live = new Set(ondisk)
      currency = { state: 'ok', pending: cr.pending.length, reviews: cr.pending.map(e => e.id), cards: uniqSort(cr.pending.flatMap(e => e.cards).filter(c => live.has(c))) }
    }
  }

  // ---- the INTAKE lane. The verify lane above answers "were these bytes checked against their
  // source"; this one answers the question underneath it — "is there any record that this material
  // was handed over at all". THIS is where the digests are compared (compareDigests): scope is the
  // command that reports what a round owes, so it pays the cost of re-reading every original, while
  // validate and census, which never claim a unit is bound, do not.
  const intakeRel = `${m.materials.replace(`${m.root}/`, '')}/${m.intakeFile()}`
  const iidx = intakeIndex(intakeLedgerPath(m))
  const intake = classifyIntake(m, iidx, { compareDigests: true })

  if (json) {
    const jarr = a => `[${a.map(x => `"${x}"`).join(',')}]`
    out(`{"output_schema_version":1,"command":"scope","version":"${readOr(join(m.root, '.weavedoc', 'VERSION')).replace(/\n+$/, '')}","schema_version":${m.schemaVer()},` +
      `"ledger_state":"${ledgerDeadState(lidx) || lidx.state}",` +
      `"materials":{"converted":${nMconv},"verified_bound":${nMbound},"legacy_unbound":${nMlegacy},"stale":${nMstale},"failed":${nMfail},"unverified":${nMunver},"used_but_unverified":${nMused},"originless_rows_ignored":${jarr(mOriginless)},"owed":${jarr([...munver, ...mstale, ...mfail])}},` +
      `"truths":{"live":${ondisk.length},"verified_bound":${nTbound},${v4 ? `"carried":${nTcarried},"failed_prior_ids":${jarr(tfailPrior)},` : ''}"legacy_unbound":${tlegacy.length},"stale":${nTstale},"failed":${nTfail},"unverified":${tunver.length},"owed":${jarr([...tunver, ...tstale, ...tfail])}${currency ? `,"currency":{"state":"${currency.state}","pending":${currency.pending === null ? 'null' : currency.pending},"reviews":${jarr(currency.reviews)},"cards":${jarr(currency.cards)}}` : ''}},` +
      // The intake lane on the machine surface too. A human line the JSON does not carry is the
      // two-surfaces split this runtime has paid for twice; additive keys, so schema 1 still holds.
      `"intake":{"ledger_state":"${intake.dead ? (iidx.state === 'unreadable' ? 'unreadable' : 'headless-rows') : iidx.state}",` +
      `"declared_bound":${intake.declared.length},"no_source":${intake.noSource.length},"legacy_unbound":${intake.legacy.length},` +
      `"anchored":${intake.anchored.length},"stale":${intake.stale.length},"undeclared":${intake.undeclared.length},"undeclared_ids":${jarr(intake.undeclared)},` +
      `"stale_ids":${jarr(intake.stale)},"stale_source_ids":${jarr(intake.staleSource)},"stale_copy_ids":${jarr(intake.staleCopy)},` +
      `"anchored_ids":${jarr(intake.anchored)},"unreadable_source":${jarr(intake.unreadableSource)},"ghost_ledger_ids":${jarr(intake.ghost)}},` +
      `"ghost_ledger_ids":${jarr(tghost)}}`)
    return 0
  }

  out('scope — what a verify round still owes (computed from disk + the ledgers, not judged)')
  if (nMconv === 0 && ondisk.length === 0) {
    // A dead ledger is stated even on an empty mine (v0.5.2, external review): this early return
    // used to swallow the unreadable/headless line, so a mine with no units but a broken sidecar
    // read as "nothing to verify" with no hint the sidecar needed repair.
    if (lidx.state === 'unreadable') {
      out(`  ledger: truths/${m.ledgerFile()} exists but CANNOT BE READ (${lidx.code}) — repair it before trusting this summary [LEDGER-UNREADABLE]`)
    } else if (lidx.headless > 0) {
      out(`  ledger: ${lidx.headless} row(s) carry no id — repair the sidecar before trusting this summary [LEDGER-MALFORMED]`)
    }
    out('  nothing to verify yet — no converted material, no truths')
    return 0
  }
  if (nMconv > 0) {
    out(`  materials  ${nMconv} converted · ${nMbound} verified (digest-bound) · ${nMlegacy} legacy-unbound · ${nMstale} stale · ${nMfail} failed · ${nMunver} unverified   (source: truths/${m.ledgerFile()} + material frontmatter)`)
    if (munver.length) out(`    → ${compressIds(uniqSort(munver))}`)
    if (nMused > 0) out(`    (${nMused} of them status:used — \`used\` records citation, not verification; a verify round still owes them)`)
    if (mstale.length) out(`    → stale: ${compressIds(uniqSort(mstale))}`)
    if (mfail.length) out(`    → failed: ${compressIds(uniqSort(mfail))}`)
    if (mlegacy.length) out(`    → legacy-unbound: ${compressIds(uniqSort(mlegacy))}`)
    // SHOWN, never absorbed: an ignored row that vanished silently would look identical to a ledger
    // that never held it, and nobody would know a mine migrated by <=0.3.1 needs re-verify.
    if (mOriginless.length) out(`    (${mOriginless.length} pre-0.3.2 m-id ledger row(s) ignored — origin-less legacy rows are truths-lane history, not material evidence; each material reads from its own status instead: ${compressIds(uniqSort(mOriginless))})`)
    // The t-lane always had its ghost line; the m-lane and the unclassifiable (an id that fails
    // canonicalisation and keeps its raw spelling) were absorbed in silence — against this
    // command's own SHOWN-never-absorbed discipline (v0.5.1 cold review).
    if (mghost.length) out(`    ledger names ${mghost.length} id(s) with no material on disk — they cover nothing: ${compressIds(uniqSort(mghost))}`)
    out(`  intake     ${intake.declared.length} declared · ${intake.anchored.length} anchored · ${intake.noSource.length} no-source · ${intake.legacy.length} legacy-unbound · ${intake.stale.length} stale · ${intake.undeclared.length} undeclared   (source: ${intakeRel})`)
    // UNDECLARED FIRST, because it is the only bucket that means "nothing records how this arrived".
    if (intake.undeclared.length) out(`    → undeclared: ${compressIds(uniqSort(intake.undeclared))}`)
    // A binding whose bytes moved, SPLIT BY SIDE. One count in the line above, two sentences here,
    // because the two sides fail for different reasons and want different answers — and a run that
    // reads "stale" without knowing which side moved will check the wrong file.
    if (intake.staleSource.length) out(`    → stale (source): ${compressIds(uniqSort(intake.staleSource))} — the ORIGINAL's bytes are not the ones declared. New information enters as a correction material, never as an edit to a source; re-run intake if the change is intended`)
    // THE m003 LINE. The machine cannot tell a conversion fix from a decision written into the copy,
    // so it does not try — it says which file moved and what the two possibilities are, and the
    // reader answers. Naming the wrong-and-right pair here is the point: a real run edited a
    // material to record an owner's decision, and every reviewer downstream then met a mismatch
    // with no explanation, which is where the pressure to invent one came from.
    if (intake.staleCopy.length) out(`    → stale (copy): ${compressIds(uniqSort(intake.staleCopy))} — converted.md changed since it was bound. A conversion FIX belongs here; a DECISION about the mine does not — retract the truths or enter a correction material, and never edit the copy to say what the original did not`)
    if (intake.noSource.length) out(`    → no-source (ruled — no original to bind; the copy is still bound): ${compressIds(uniqSort(intake.noSource))}`)
    if (intake.anchored.length) out(`    → anchored (bytes bound in place, provenance NOT recorded — never read as verified): ${compressIds(uniqSort(intake.anchored))}`)
    // The consequence, not just the word. `legacy-unbound` reads as a verification backlog — old,
    // low priority — when what it means is that these files can change and nothing will report it.
    // THE CAVEAT RIDES WITH THE COMMAND. `anchored ≠ verified` was said only in the `anchored` line
    // above, which prints AFTER someone has already run it — the one reader who needed the warning
    // is the one who had not. An anchor is the one write here that adopts bytes nobody witnessed,
    // so the sentence that offers it carries what it does not claim, in the same breath.
    if (intake.legacy.length) out(`    → legacy-unbound: ${compressIds(uniqSort(intake.legacy))} — binds NO bytes: an edit to the original or to the copy leaves no trace. Bind them in place with 'intake --anchor-existing "<what you are vouching for>"', or re-declare by risk with 'intake <id>'; never wholesale. An anchor ADOPTS whatever is on disk the moment it runs and claims nobody read it (anchored ≠ verified) — check the tree is the one you mean FIRST`)
    // SHOWN, never absorbed — the discipline the verify lane applies to its own ignored rows.
    if (intake.unreadableSource.length) out(`    → declared but the source set cannot be re-read: ${intake.unreadableSource.join(' ')} — an original that is gone, aliased, or mid-write; the declaration stands and nothing can be compared against it`)
    if (intake.ghost.length) out(`    intake ledger names ${intake.ghost.length} id(s) with no live material — they declare nothing: ${intake.ghost.join(' ')}`)
    if (intake.state === 'unreadable') {
      out(`    ledger: ${intakeRel} exists but CANNOT BE READ (${intake.code}) — unknown evidence is not absence, so no material counts as declared [MAT-INTAKE-LEDGER]`)
    } else if (intake.headless > 0) {
      out(`    ledger: ${intake.headless} row(s) carry no id — an unattributable row could be any material's declaration, so none counts [MAT-INTAKE-LEDGER]`)
    }
    if (intake.malformed.length) out(`    ledger: structurally malformed row(s) — they declare nothing [MAT-INTAKE-LEDGER]: ${intake.malformed.join(' ')}`)
    if (intake.unknown.length) out(`    ledger: row(s) with unknown declaration words — they declare nothing [MAT-INTAKE-LEDGER]: ${intake.unknown.join(' ')}`)
  }
  if (ondisk.length > 0) {
    out(`  truths     ${ondisk.length} live · ${nTbound} verified (digest-bound) · ${tlegacy.length} legacy-unbound · ${nTstale} stale · ${nTfail} failed · ${tunver.length} unverified   (source: truths/${m.ledgerFile()} + ## Verified units)`)
    if (tunver.length > 0) out(`    → ${compressIds(tunver)}`)
    if (tstale.length) out(`    → stale: ${compressIds(tstale)}`)
    // Schema 4: name the stale units whose PRIOR verdict was failed, and the carried verifications —
    // both lines appear on v4 mines only, so a v3 summary reads exactly as before.
    if (v4 && tfailPrior.length) out(`    → stale after a failed verdict (the failed bytes changed — owed again, not failed now): ${compressIds(tfailPrior)}`)
    if (v4 && nTcarried > 0) out(`    (${nTcarried} of the verified are carried — the v3 claim↔quote verdict moved by migration onto identical content; source context and currentness are judged separately)`)
    if (tfail.length) out(`    → failed: ${compressIds(tfail)}`)
    if (tlegacy.length > 0) out(`    → legacy-unbound: ${compressIds(tlegacy)}`)
    if (currency && currency.state !== 'ok') out(`    re-judgment (C, apart from verification): ${CURRENCY_FILE} is ${currency.state} — which pairs await a re-judgment is unknown, not none; run 'weavedoc validate'`)
    else if (currency && currency.pending > 0) out(`    re-judgment (C, apart from verification): ${currency.pending} pre-v4 pair(s) await a re-judgment — ${currency.reviews.join(' ')} over ${compressIds(currency.cards)}; the next truths verify reads and judges them whatever their verification`)
    if ((!existsSync(join(m.truths, 'verify.md')) || verifyFileState(m).notRun) && !existsSync(lf)) {
      out('    (no verification ledger — nothing has been cold-verified, so every truth is owed)')
    } else if (tghost.length) {
      // A ledger naming ids that no longer exist covers nothing; said out loud because the covered
      // count would otherwise look larger than the mine and nobody could tell why.
      out(`    ledger names ${tghost.length} id(s) with no truth file — they cover nothing: ${compressIds(tghost)}`)
    }
  }
  // SHOWN, never absorbed — the same discipline `status` applies to untagged queue entries.
  if (scan.U.length) {
    out(`  ledger: ${scan.U.length} entry(s) name units but end in no "${m.sch.get('verify.units.verified') || 'verified'}" verdict — they cover nothing; add the verdict or leave the units owed:`)
    for (const l of scan.U) out(Buffer.from(l.replace(/^[ \t]*/, '    '), 'latin1'))
  }
  // NO trailing space (fixed 2026-08-04, caught by the corpus scale, since retired with the bash runtime it compared against). The bash line rendered
  // `printf '%s' "$ledger_bad" | tr '\n' ' '` — a command substitution has already eaten the final
  // newline, so `tr` finds none to turn into a space and the line ends at the last ')'. The lists
  // that DO end in a space (the id runs below) come through compress_ids, which prints a separator
  // after every id and then a bare newline; two different renderings, and both are contract.
  if (lidx.state === 'unreadable') {
    out(`  ledger: truths/${m.ledgerFile()} exists but CANNOT BE READ (${lidx.code}) — the evidence is in an unknown state, so nothing counts as verified and no v1 fallback opens [LEDGER-UNREADABLE]`)
  } else if (lidx.headless > 0) {
    out(`  ledger: ${lidx.headless} line(s) carry no id (a leading tab, a truncated write, or a torn comment line) — unattributable damage could hide ANY unit's latest verdict, so the sidecar contributes nothing and no v1 fallback opens [LEDGER-MALFORMED]`)
  }
  if (ledgerBad.length) out(`  ledger: row(s) with unknown verdicts — they cover nothing [LEDGER-VERDICT]: ${ledgerBad.join(' ')}`)
  // SUPERSEDED odd verdicts too (v0.5.2, external review P1-2): a typo'd verdict with a later valid
  // row used to be invisible here — the winner was judged, the history was not — while validate
  // blocked the file on it. The winner still stands (the repaired-ledger rule); the word is named.
  if (!ledgerDead) {
    // Silent on a DEAD ledger (review #8): with the sidecar void, `ledger` is empty, so ledgerBad
    // is empty, so the winner-filter passed and an id's own LATEST odd verdict was announced as
    // "superseded … history" — describing a row that is neither. The lines above already say the
    // whole file counts for nothing; nothing here may contradict them.
    const winnersBad = new Set(ledgerBad.map(s => s.split(' ')[0]))
    // Only ids with a VALID winning row are "superseded history" (v0.5.2 cold review): an odd word
    // on a QUARANTINED id (typo'd last row, no later row) is that id's latest, not history — the
    // malformed line already covers it — and a HEADLESS odd row keys to '' and belongs to no id.
    const hist = [...lidx.oddWords].filter(([id]) => lidx.win.has(id) && !winnersBad.has(id)).map(([id, ws]) => `${id} (${[...ws].join('·')})`)
    if (hist.length) out(`  ledger: superseded row(s) carry unknown verdicts — history, not evidence, and validate blocks on them [LEDGER-VERDICT]: ${hist.join(' ')}`)
  }
  if (ledgerSbad.length) {
    // The shared strict filter dropped these before classification — shown here so a truncated or
    // hand-mangled row reads as "covers nothing" in scope AND blocks in validate, never one without
    // the other (v0.3.3: two parsers on one ledger was the drift class itself).
    out(`  ledger: structurally malformed row(s) — they cover nothing [LEDGER-MALFORMED]: ${ledgerSbad.join(' ')} `)
  }
  const owed = nMunver + nMstale + nMfail + tunver.length + nTstale + nTfail
  const nLegacy = nMlegacy + tlegacy.length
  if (owed === 0 && nLegacy > 0) {
    out(`  → nothing unverified — ${nLegacy} legacy-unbound unit(s) await digest binding. History is preserved, never counted digest-bound.`)
  } else if (owed === 0) {
    out('  → nothing unverified. A round here would re-check what the ledger already covers.')
  } else {
    out('  → a round examines the sets above. Units already covered are not re-verified without a reason recorded in verify.md.')
  }
  // THE WAY OUT, UNGATED. "re-verify by risk" was a clause inside the `owed === 0` branch — the one
  // state a working mine is almost never in — so the mines carrying a legacy backlog were exactly
  // the mines never told what closes it. Measured on a real mine 2026-08-26: 223 legacy-unbound
  // rows minted by one migration, reported by every run for three months, under the branch that
  // says only "a round examines the sets above". Reporting the count and withholding the command is
  // the same DECISION `upgrade` was corrected for — "leave these unbound", taken on the owner's
  // behalf and never put in front of them — and a count with no path down stops being read, which
  // is this runtime's own argument for `--no-source`. Naming the command loosens nothing it
  // protects: no digest is minted here, and the way out is still a round a person runs cold.
  if (nLegacy > 0) {
    // NAMED BY LANE. Both ledgers spell the word `legacy-unbound` and they close by different acts —
    // the intake row by a person anchoring bytes, this one by a verification round — so an
    // unqualified sentence arriving after both sections would offer each lane the other's answer.
    out('    a legacy-unbound unit in the VERIFY lane closes by RE-VERIFYING it, never by a stamp: run the round cold, then record it — weavedoc attest verified <round> <standard> <id...>')
    out('    by risk, never wholesale: final-cited · high-risk · research/adopted/derived first.')
  }
  return 0
}
