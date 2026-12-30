// weavedoc status — where each document stands, and what is waiting on the user.
// weavedoc status --open — the waiting items THEMSELVES, one line each: the mechanical source for
// the skills' "Surface, don't point" rule (a run's closing message must carry every item waiting
// on the user — the listing is pasted/rendered, never re-composed from memory).
import { existsSync, statSync, readdirSync } from 'node:fs'
import { loadEffects, verifyFileState } from './current-effect.mjs'
import { propagationOwed } from './cmd-propagate.mjs'
import { readFileSync } from 'node:fs'
import { canonId, pipes } from './core.mjs'
import { fmvB, loadSchema } from './read.mjs'
import { fm, join, docIds, materialIds, truthFiles, basename } from './mine.mjs'
import { parseReview } from './review-model.mjs'
import { gapRegisterContract, parseGapText } from './gaps-register.mjs'
import { hqFiles, readHumanQueues } from './hq-ledger.mjs'
import { CONFLICTS_FILE, parseConflicts } from './conflict-store.mjs'
import { readQuestions } from './questions-ledger.mjs'
import { mappingState } from './coverage-model.mjs'
// The verify axis is READ here, never re-judged — see the `available` block's comment: these are
// the same shared models `scope` reads, and this command makes a strictly weaker claim on them.
import { ledgerDeadState, ledgerIndex, ledgerRowsOf } from './verify.mjs'
import { isV4 } from './truth-model.mjs'
import { listCurrent, mineAuthority } from './current-truth.mjs'
import { embedState } from './cmd-embed.mjs'
import { readVerifiedUnits, verifiedUnitsContract } from './verified-units.mjs'

const isDir = p => { try { return statSync(p).isDirectory() } catch { return false } }

// BYTES, everywhere in the --open path. The register reader's `strip()` is a class of BYTES, so a
// UTF-8-decoded gaps.md judges stubs differently from the one validate reads (v0.5.6) — and a line
// quoted back to the user must be the bytes the mine holds, which is why validate is byte-domain
// too. `readOr` returns null on failure so a listing can tell "no entries" from "could not read":
// reporting an unreadable ledger as empty is the silence this command exists to end.
const readOrNull = p => { try { return readFileSync(p).toString('latin1') } catch { return null } }
const readOr = p => readOrNull(p) ?? ''

// The empty-ledger idiom and the Human-queue walk both come from hq-ledger.mjs: the idiom is
// shared with the questions reader below, and the walk is what validate consumes too.


// ONE CLASSIFIER, and since v0.5.18 one that validate consumes too (hq-ledger.mjs). What is single
// is the JUDGMENT: which lines are entries is decided once, so the `status` counters, the `--open`
// listing and the gate's ownership check cannot answer differently about the same line. This
// function is now only the BUCKETING — policy, which is status's own: `open` entries are what is
// waiting, `untagged` entries are what someone must retag first, and a `ruled` entry is closed.
export function hqEntries (m) {
  const rel = p => (p.startsWith(`${m.root}/`) ? p.slice(m.root.length + 1) : p)
  const open = []
  const untagged = []
  const models = new Map()
  // THE SCHEMA IN THE LEDGER'S OWN DOMAIN, and in validate's exact spelling. These names are
  // compared against latin1 ledger bytes, so reading them from the utf8 map is the domain split
  // v0.5.6 measured: a non-ASCII renamed state matches nothing here while validate — byte-domain —
  // enforces ownership on the same entry, which is one entry with two answers again. No default
  // either: validate has none, and a fallback vocabulary this side alone believed in is a third.
  const schB = loadSchema(m.schemaPath, 'latin1')
  const contract = {
    states: new Set(pipes(schB.get('humanqueue.enum.state') ?? '').filter(Boolean)),
    ownerships: new Set(pipes(schB.get('humanqueue.enum.ownership') ?? '').filter(Boolean))
  }
  for (const f of hqFiles(m)) {
    const label = rel(f)
    const model = readHumanQueues(f, contract)
    models.set(f, model)
    for (const e of model.entries) {
      // `raw` is the ENTRY LINE, never mutated; `line` is the display, which folding extends. The
      // bucket classifiers downstream read raw: ownership lives on the entry line (FORMATS — two
      // fixed tags, then prose), and classifying the FOLDED line once put an entry in "machine can
      // just do" while validate rejected it — the two surfaces disagreeing about one entry, the
      // exact class this whole lane exists to end (cold review, v0.5.10 — critical).
      //
      // THE RESIDUE IS SHOWN, NOT DROPPED. `kind` carries whatever state word the schema declared,
      // and only two of them have a policy here: `open` waits, `ruled` is closed. Testing for
      // `untagged` alone meant a THIRD declared state — the shape `humanqueue.enum.state` makes
      // representable — matched no bucket and left the listing entirely. Reading the enum in the
      // ledger's own domain widened that silence rather than closing it, which is the wrong
      // direction for a command whose rule is that what a reader cannot see is named. An unhandled
      // state is not a closed one: it surfaces as untagged, which is what it is to every consumer.
      // That includes a finished-sounding word the schema does not declare (`[resolved]`, `[done]`):
      // `ruled` is the only closing word, and validate names such an entry (HQ-STATE, ISSUE-11).
      if (e.kind === 'open') open.push({ file: label, line: e.line, raw: e.raw, slots: e.slots, source: e.source })
      else if (e.kind !== 'ruled') untagged.push({ file: label, line: e.line, raw: e.raw, slots: e.slots, source: e.source })
    }
  }
  return { open, untagged, models }
}

export function cmdStatus (m, out) {
  for (const d of docIds(m)) {
    const st = fm(join(m.documents, d, 'plan.md'), 'status') || '(no plan)'
    let next
    switch (st) {
      case 'planned': next = 'write'; break
      case 'drafting': next = 'write (finish) → review'; break
      case 'reviewing': next = 'refine'; break
      case 'stale': next = 'review (truths changed — re-verify)'; break
      case 'done': next = '—'; break
      default: next = 'plan'
    }
    // Both output forms, exactly as the gate reads them: reporting a multi-file document as still
    // "→ write" while final/ sits there sends you back to a step you already finished.
    const hasFinal = existsSync(join(m.documents, d, 'final.md')) || isDir(join(m.documents, d, 'final'))
    if (hasFinal && st !== 'stale') next = '— (final)'
    out(`${d.padEnd(18)} ${st.padEnd(11)} → ${next}`)
  }

  // The same population validate's `examined:` line counts — converted.md files from disk, not
  // folders (the two once disagreed 2 vs 1). When the folder count differs, the gap is SHOWN.
  const folders = materialIds(m)
  const nm = folders.filter(id => existsSync(join(m.materials, id, 'converted.md'))).length
  if (folders.length !== nm) out(`materials: ${nm} (${folders.length - nm} folder(s) without converted.md — validate names them)`)
  else out(`materials: ${nm}`)

  // verify.md's ABSENCE is legal — `verify` is an on-demand lane. But absence is not nothing:
  // without the file, cold-verification state and the Human-queue rule go unchecked, so it is said
  // here rather than left to silence.
  // A not-run file (a ruling recorded before any verify) is the same "none yet": it attests nothing.
  const vfs = verifyFileState(m)
  if (vfs.notRun && truthFiles(m).length > 0) {
    out(vfs.exists
      ? "verification: none yet (truths/verify.md is not-run — it holds rulings recorded before any verify, and attests nothing) — run 'weavedoc verify' when you want one"
      : "verification: none yet (no truths/verify.md) — truths exist but no cold verification has been recorded; run 'weavedoc verify' when you want one")
  }
  // A displacement whose fragment can no longer be found keeps its section out of answers; said
  // here because nothing else surfaces it between validate runs.
  const eff = loadEffects(m)
  // A gather that stopped before map's propagation leaves documents unmarked; the record says so.
  const po = docIds(m).length > 0 ? propagationOwed(m) : { owed: false }
  if (eff.pending.length > 0) out(`displaced: ${eff.pending.length} pending — those sections answer nothing until 'weavedoc displace' rebinds or releases them ('weavedoc effects' lists them)`)

  // Decisions parked on the user. Counted here because a completeness line reporting only
  // "열린 갭 0 · 열린 질문 0" reads as "nothing is waiting on you" while the queue holds eleven.
  // The counts come from the SAME classifier `--open` lists from, so the two modes cannot disagree.
  const files = hqFiles(m)
  if (files.length > 0) {
    const { open, untagged } = hqEntries(m)
    const hqOpen = open.length
    const hqUntag = untagged.length
    if (hqOpen > 0) {
      // The three buckets must SUM to the total. A `- [open]` with no ownership tag lands in the
      // total but in no bucket, so the remainder is shown rather than hidden until validate rejects it.
      // Classified on e.raw — the entry line, never the folded display (cold review, v0.5.10) —
      // through TAG_SEP, the one class checkHqTags strips, at BOTH positions (before the bullet and
      // between the tags). Every earlier spelling of this comment named a narrower class and
      // claimed `\r` could not reach here; a mid-line `\r` can, and did (v0.5.11).
      const owned = own => open.filter(e => e.slots.ownership.type === 'known' && e.slots.ownership.value === own).length
      const u = owned('user-only')
      const r = owned('recommended')
      const mm = owned('machine')
      let rest = hqOpen - u - r - mm
      if (rest < 0) rest = 0
      let line = `human queue: open ${hqOpen} — you decide ${u} · recommendation ready ${r} · machine can just do ${mm}`
      if (rest > 0) line += ` · ${rest} missing an ownership tag (validate rejects these)`
      out(line)
    } else if (hqUntag === 0) {
      out('human queue: 0')
    }
    // Reported UNCONDITIONALLY, not only when the tagged count is zero, or one tagged entry hides
    // every untagged one.
    // THE CLOSING WORD IS NAMED, and so is validate's half (ISSUE-11, 0.7.14). The repair used to
    // read "retag them '- [open|ruled] …'", which offered both words as equals — and `- [resolved]`
    // is what a writer who was never told which word closes an entry produces. `ruled` is the only
    // closing word and it records a user ruling, so the repair says that, and says the other half:
    // an entry nobody ruled is `[open]`. The entries carrying an UNDECLARED state word are counted
    // apart, through the same slot state validate's HQ-STATE selects, in the same wording — the
    // `missing an ownership tag (validate rejects these)` shape above. They stay in this bucket: an
    // unhandled state is not a closed one, so a finished-looking word does not end the wait.
    if (hqUntag > 0) {
      const undeclared = untagged.filter(e => e.slots.state.type === 'unknown').length
      let line = `human queue: ${hqUntag} entry(s) with no '[open]'/'[ruled]' state tag, not counted above`
      if (undeclared > 0) line += ` · ${undeclared} with an undeclared state word (validate rejects these)`
      line += " — retag them: '[ruled]' (the only closing word) where the user ruled, with their words; otherwise '[open] [user-only|recommended|machine]'"
      out(line)
    }
  }

  // The warranty's edge is disclosed, not implied: with completeness off, omissions are simply not
  // checked, and a status that never says so lets "no gaps reported" read as "no gaps exist".
  if ((m.cfg.flat.get('completeness') || '') !== 'required') {
    out("completeness: off — omissions are not checked (fidelity.completeness in .weavedoc/config.yaml; 'required' wires gaps.md into the gate)")
  }

  // ---- where you are, and what you could start now ----------------------------------------------
  // The lines above say what the mine HOLDS. They never said what is left undone, so answering "how
  // far along am I, and what can I start?" meant running `status`, `status --open` and `scope` and
  // assembling the three by hand. That assembly is what this block is.
  //
  // IT LISTS, IT DOES NOT PICK. The sibling project's `next` names the one step that is due, which
  // it can do because its nodes carry a status in a dependency tree. WeaveDoc has no such order: the
  // mine can always grow, no phase boundary is obligatory, and choosing among what is available is
  // the user's. So every entry is something with work ACTUALLY waiting — availability with a reason,
  // never a queue position — and the phrasing stays "you could", never "you should".
  //
  // Only entries with a REASON appear. In this tool nearly every skill is always legal, so a block
  // that listed them all would be the check that reddens every project: true, and unread.
  const avail = []
  if (po.owed) avail.push(['map', `propagation owed — ${po.recordAbsent ? 'no propagation record yet' : `${po.changes.length} material change(s) since the last propagation (${po.changes.slice(0, 6).join(' ')})`}; ${po.docs} document(s) would be marked stale ('weavedoc propagate --check')`])

  // gather — the inbox is a queue, so a file sitting in it is work not started.
  let ninbox = 0
  try { ninbox = readdirSync(m.inbox).filter(n => !n.startsWith('.')).length } catch { ninbox = 0 }
  if (ninbox > 0) avail.push(['gather', `${ninbox} file(s) waiting in ${m.inbox.startsWith(`${m.root}/`) ? m.inbox.slice(m.root.length + 1) : m.inbox}/`])

  // map — the work behind the coverage ratio, judged by the ONE function census reads
  // (mappingState). This row once read card references alone ("no truth extracted yet"), so a
  // material DONE with zero cards — re-grounded, rejected by a ruling, skipped whole with reasons —
  // was offered as map work that could never shrink the number (field report from a field project, 2026-09-23).
  // Only `unmapped` is map work. A material with cards but no record is a ruling or a section
  // written from its cards: it gets its own line, never the map row. An unreadable ledger is
  // unknown, not zero, so the row says that instead of going quiet.
  const mapping = mappingState(m)
  if (mapping.unknown) {
    avail.push(['map', "which materials are unmapped is unknown — truths/coverage.md cannot be read to its end; 'weavedoc validate' names the damage"])
  } else if (mapping.unmapped.length > 0) {
    avail.push(['map', `${mapping.unmapped.length} material(s) with no coverage record and no card: ${mapping.unmapped.slice(0, 6).join(' ')}${mapping.unmapped.length > 6 ? ' …' : ''}`])
  }
  if (isV4(m)) {
    // Schema 4: material lines answer nothing; what answers is the current-truth set, judged by the one
    // model at the mine's authority. Structure (cards exist), adoption (eligible now), verification and
    // cleanup debt are four different numbers and are never folded into one.
    const authority = mineAuthority(m)
    const lv = listCurrent(m, { authority, pageSize: 1 })
    if (!lv.ok) out(`current truths: unknown — ${lv.message}`)
    else {
      const s = lv.summary
      out(`current truths (${authority}): ${s.eligible} of ${s.total} eligible now · pending ${s.pending} · review ${s.review} · unknown ${s.unknown} · inflight ${s.inflight} · blocked ${s.blocked} · uncurated ${s.uncurated}${s.unverified ? ` · unverified (strict) ${s.unverified}` : ''} — 'weavedoc list' is the full account`)
      for (const w of lv.warnings) out(`  ${w.code}: ${w.message}`)
    }
    // The semantic lane, when one is configured: one-shot or the resident helper (pid, memory, idle
    // exit) — a background process the user agreed to is always visible here (0.12.4).
    { const es = embedState(m); if (!es.lane.startsWith('off')) out(es.line) }
    if (mapping.nFragments > 0) out(`answer basis: ${mapping.nFragments} material(s) declare answer_basis: fragments — on schema 4 a material's own lines answer nothing; ${mapping.answerable.length ? `${mapping.answerable.length} of them hold no card, which is cleanup debt (map)` : 'their facts answer only as cards'}`)
  } else if (mapping.nFragments > 0) {
    out(`answer basis: ${mapping.nFragments} of ${mapping.nLive} material(s) answer from their own fragments ('weavedoc search')${mapping.answerable.length ? ` — ${mapping.answerable.length} hold no cards, which is not owed work` : ''}${mapping.selected.length ? ` · ${mapping.selected.length} selected coverage record(s)` : ''}`)
  }
  if (mapping.carded.length > 0) {
    out(`coverage: ${mapping.carded.length} material(s) hold cards but no coverage record — extract the ones never extracted (a card from a correction review cites without extracting); for one mapped before coverage existed, a section or a '## legacy' ruling; 'weavedoc census' lists them`)
  }

  // verify — DELIBERATELY THE WEAKER CLAIM, and it says so. `scope` owns the verification verdict:
  // it compares digests and separates stale from failed from bound, ~130 lines of evidence
  // precedence. Recomputing that here would be a second judge of the one thing this runtime is
  // strictest about. So this counts only units with NO RECORD AT ALL — a question answered by set
  // membership, using the SAME shared readers scope uses (the ledger index, and the `## Verified
  // units` markdown fallback through its typed model). A unit with no row and no legacy mention has
  // certainly never been verified, whatever the digests would say; the line names the rest as
  // scope's. A strictly weaker claim that states its limit cannot disagree with the stronger one.
  // UNKNOWN EVIDENCE IS NOT ABSENCE — the ledger's own rule (LEDGER-UNREADABLE), owed here too.
  // A dead ledger (unreadable bytes, or a headless row that makes last-row-wins undecidable) and an
  // existing-but-unreadable verify.md both leave `recorded` empty for reasons that are NOT "never
  // verified" — the first spelling then counted every unit as having "no record AT ALL", which is
  // this block making exactly the claim the runtime forbids (caught in the pre-push cold review).
  // An ABSENT verify.md stays legal and contributes nothing: the verify lane is on-demand, and a
  // file that does not exist genuinely holds no records (readVerifiedUnits cannot tell the two
  // apart — readable:false for both — so absence is asked with existsSync, the one fact it owns).
  const lidx = ledgerIndex(join(m.truths, m.ledgerFile()))
  const ledgerDead = ledgerDeadState(lidx) !== ''
  const vuPath = join(m.truths, 'verify.md')
  const vu = readVerifiedUnits(vuPath, verifiedUnitsContract(m.sch))
  const vuDead = existsSync(vuPath) && !vu.readable
  if (ledgerDead || vuDead) {
    avail.push(['verify', `the verification evidence cannot be read (${ledgerDead ? `truths/${m.ledgerFile()}` : 'truths/verify.md'}) — nothing counts as verified until it is repaired; 'weavedoc validate' names the damage`])
  } else {
    const recorded = new Set()
    for (const r of ledgerRowsOf(lidx)) { const id = r.split('\t')[0]; if (id) recorded.add(canonId(id) ?? id) }
    if (vu.readable) for (const id of vu.coveredIds) recorded.add(canonId(id) ?? id)
    const noRecord = xs => xs.filter(id => !recorded.has(canonId(id) ?? id))
    const mNo = noRecord(materialIds(m).filter(id => existsSync(join(m.materials, id, 'converted.md')) &&
      fm(join(m.materials, id, 'converted.md'), 'status') !== 'retracted' &&
      fm(join(m.materials, id, 'converted.md'), 'status') !== 'verified'))
    const tNo = noRecord(truthFiles(m).map(f => basename(f, '.md')))
    if (mNo.length + tNo.length > 0) {
      avail.push(['verify', `${mNo.length} material(s) · ${tNo.length} truth(s) with no verification record at all — 'weavedoc scope' is the full account (it also compares digests for stale/failed)`])
    }
  }

  // gaps — the register is non-blocking, so it is offered whenever completeness is armed and no
  // register exists: `required` without a gaps.md is a warranty with nothing behind it.
  if ((m.cfg.flat.get('completeness') || '') === 'required' && !existsSync(join(m.root, 'gaps.md'))) {
    avail.push(['gaps', "completeness is 'required' but there is no gaps.md — the warranty has not run once"])
  }

  // plan — a document is startable once there is anything to draw on. Offered when the mine holds
  // truths and no document is still in flight; a mine with documents mid-pipeline says so below.
  const docs = docIds(m)
  const inflight = docs.filter(d => {
    const st = fm(join(m.documents, d, 'plan.md'), 'status') || ''
    return st !== 'done' && !(existsSync(join(m.documents, d, 'final.md')) || isDir(join(m.documents, d, 'final')))
  })
  if (truthFiles(m).length > 0 && inflight.length === 0) {
    avail.push(['plan', docs.length === 0 ? 'the mine has truths and no document yet' : 'every document is finished — a new one can start'])
  }
  // the document axis — the same switch the lines at the top print, named as an action.
  for (const d of inflight) {
    const st = fm(join(m.documents, d, 'plan.md'), 'status') || '(no plan)'
    const step = { planned: 'write', drafting: 'write', reviewing: 'refine', stale: 'review' }[st] ?? 'plan'
    avail.push([step, `${d} is ${st}`])
  }

  out('')
  const phase = []
  if (materialIds(m).length > 0 || truthFiles(m).length > 0 || ninbox > 0) phase.push('mine-building')
  if (inflight.length > 0) phase.push(`document-writing (${inflight.join(' ')})`)
  out(`phase: ${phase.length ? phase.join(' · ') : 'empty mine — nothing collected yet'}`)
  if (avail.length === 0) {
    out('available: nothing is pending — the mine can still grow (gather · map), and a document can start (plan) whenever you want one')
  } else {
    out('available — where work is actually waiting (yours to choose among, in any order):')
    for (const [name, why] of avail) out(`  ${name.padEnd(8)} ${why}`)
  }
  return 0
}

// ---- weavedoc status --open ------------------------------------------------------------------
// Lists, in the skill rule's category order, every item a run can end waiting on: conflicts ·
// open questions · Human-queue entries · fidelity violations · open gaps. Read-only, exit 0 —
// a report, not a gate (validate blocks; this shows).
//
// Each category rides an EXISTING judge, never a parser of its own — v0.5.5 got this wrong in the
// one place it mattered (the gaps register, where it copied the looser tally rule and reported a
// blocking gap as "nothing is waiting"). The rule is now structural: every category selects from
// the shared Markdown scanner and its typed adapter (`parseGapText`, `parseReview`, Human queue or
// questions); this command owns no second grammar.
//
// What a reader cannot see is NAMED — an unreadable file, an unterminated '<!--' or code fence each
// get their own warning line, and the nothing-waiting sentence is withheld while any of them
// stands (a claim the reader cannot honestly make). Reporting an unreadable ledger as empty, or as
// an unterminated comment, would be the same silence one level down.
export function cmdStatusOpen (m, out) {
  const rel = p => (p.startsWith(`${m.root}/`) ? p.slice(m.root.length + 1) : p)
  // TWO ENCODERS, and mixing them up is the whole reason they are named: `B` is a line that CAME
  // FROM the mine (latin1 in, latin1 out = the file's own bytes, unchanged), `T` is text this
  // command wrote (utf8). Passing a decorated string through `B` truncates every code point above
  // 255 — the first build of this printed `t002 (m002) ? [t001]  claim`, its own `⇄` and `—`
  // destroyed by the encoder meant for the file's bytes.
  const B = s => Buffer.from(s, 'latin1')
  const T = s => Buffer.from(s, 'utf8')
  // `prefix` is TEXT this command wrote (labels, paths — utf8), `line` is the file's own bytes.
  // Encoding a path through B truncated every code point above 255 and turned `산출물/` into bytes
  // that included a literal `<` — a printed path that was no longer a path (cold review, v0.5.6).
  const outB = (prefix, line) => out(Buffer.concat([T(prefix), B(line)]))
  // THE SCHEMA IS READ IN THE FILE'S DOMAIN for anything matched AGAINST file text. `m.sch` is
  // utf8; the ledgers here are bytes. A non-ASCII `gaps.sections` (this is a Korean-first product,
  // and v0.5.4 review #6 measured a renamed register on purpose) then matched no heading at all,
  // the gap model received no matching section, and the listing said "nothing is waiting" over a gap
  // validate blocks on — the EXACT defect this release repairs, re-entering through the domain
  // door (cold review, v0.5.6). Same reason validate keeps its own latin1 schema map.
  const schB = loadSchema(m.schemaPath, 'latin1')
  const warns = []
  // conflicts — open entries from the v3 store, not from cards (schema v3): an undecided disagreement
  // never wears a truth file. Read-only here — validate owns the blocking, this lane owns the
  // surface ("Surface, don't point": each entry names its targets, its candidate claims and their
  // sources, so the user learns what is undecided without opening the file). A store that cannot
  // be parsed is a WARNING here and a hard problem in validate — this listing must not absorb a
  // malformed store into "no conflicts".
  const conflicts = []
  {
    const cPath = join(m.root, CONFLICTS_FILE)
    // UTF-8, not the file-mirroring latin1 the ledger lanes use: this store is the machine's OWN
    // canonical JSON (written utf8 by its writer), so its strings are decoded text and leave via
    // T() below — reading it latin1 and templating it out was measured mojibake (the two-encoder
    // class this repo has now hit four times, patch-discipline #5).
    let ctext = null
    try { ctext = readFileSync(cPath, 'utf8') } catch { ctext = null }
    if (ctext === null) {
      warns.push(`warning: ${CONFLICTS_FILE} is missing or unreadable — open conflicts are UNKNOWN, not zero; run 'weavedoc validate'`)
    } else {
      const cr = parseConflicts(ctext)
      if (!cr.ok) warns.push(`warning: ${CONFLICTS_FILE} is malformed (${cr.diagnostics.map(d => d.code).join(', ')}) — open conflicts are UNKNOWN, not zero; run 'weavedoc validate'`)
      else for (const e of cr.open) conflicts.push(e)
    }
  }

  // open questions — `open` and `proposed` are waiting (proposed = candidates on the table, nothing
  // confirmed); a recognized closed state (`answered`) stays out. The vocabulary comes from the
  // SCHEMA (`questions.enum.status`), which was declared all along — hardcoding it here would be
  // the declared-but-unread class again (and v0.5.6 put the key in validate's roster, so a schema
  // that loses it is reported rather than silently swapped for this fallback).
  //
  // questions.md is the one ledger no validator reads, so a state outside the enum, a template
  // slot over a written-out body, or no bracket at all has NOTHING to fail — dropping any of them
  // would print "nothing is waiting" over a visibly open question (external review, v0.5.5). Only a
  // bullet that is placeholders THROUGHOUT is noise — judged by the REGISTER's `stubEntry`, not by
  // isNoise (whose known limit inverts here; see the note at the stub test below), and a stub is
  // HELD rather than dropped so a continuation carrying real content can realize it.
  const qPath = join(m.root, 'questions.md')
  const qEnum = schB.get('questions.enum.status') || 'open|proposed|answered'
  const qStates = qEnum.split('|').filter(Boolean)
  const qWaiting = ['open', 'proposed'].filter(s => qStates.includes(s))
  const questions = []
  const qUnknown = []
  if (existsSync(qPath)) {
    const qModel = readQuestions(qPath, { states: new Set(qStates), waiting: new Set(qWaiting) })
    if (!qModel.readable) {
      warns.push('warning: questions.md exists but cannot be read — its entries are missing from this listing')
    } else {
      if (qModel.document.commentOpen) warns.push("warning: questions.md ends inside an unterminated '<!--' — entries behind it are invisible to this listing")
      if (qModel.document.fenceOpen) warns.push('warning: questions.md ends inside an unterminated code fence — entries behind it are invisible to this listing')
      if (qModel.diagnostics.some(d => d.code === 'QUESTION_EMPTY_CONTRADICTION')) warns.push("warning: questions.md says '- (none)' but also contains a question — the explicit-empty marker contradicts the ledger")
      if (qModel.diagnostics.some(d => d.code === 'QUESTION_SENTINEL_CONTENT')) warns.push("warning: questions.md has real content continued under '- (none)' — it is listed as an unrecognized question, not discarded")
      if (qModel.diagnostics.some(d => d.code === 'ambiguous-detail')) warns.push('warning: questions.md has an indented continuation whose whitespace is not a strict extension of its item — the text is preserved and listed, but normalize the indentation to make the attachment unambiguous')
      for (const e of qModel.entries) {
        if (e.bucket === 'waiting') questions.push(e.line)
        else if (e.bucket === 'unrecognized') {
          const why = e.diagnostics.some(d => d.code === 'QUESTION_ORPHAN')
            ? 'misindented entry (must start at column 0)'
            : (e.slots.state.type === 'missing' ? 'no state tag' : 'unrecognized state')
          qUnknown.push({ line: e.line, why })
        }
      }
    }
  }

  // Human queue — the same single classifier the counters derive from. Its command-local document
  // snapshots are also reused by the review adapter below, so one physical review.md cannot yield
  // two generations of truth during one listing.
  const { open: hqO, untagged: hqU, models: hqModels } = hqEntries(m)
  // …and the same silence the gaps listing already names: a queue file that ends inside an
  // unterminated fence hides every entry below the opener from this listing (v0.5.21). validate
  // blocks on it; the listing says it at any setting, because the entries are missing either way.
  for (const f of hqFiles(m)) {
    const model = hqModels.get(f)
    if (!model.readable) {
      warns.push(`warning: ${rel(f)} exists but cannot be read — its entries are missing from this listing`)
      continue
    }
    if (model.document.fenceOpen) warns.push(Buffer.concat([T('warning: '), B(rel(f)), T(' ends inside an unterminated code fence — Human queue entries behind it are invisible to this listing')]))
    if (model.document.commentOpen) warns.push(Buffer.concat([T('warning: '), B(rel(f)), T(" ends inside an unterminated '<!--' — Human queue entries behind it are invisible to this listing")]))
    if (model.document.frontmatter.state === 'open') warns.push(Buffer.concat([T('warning: '), B(rel(f)), T(" ends inside unterminated frontmatter — its Human queue is inside metadata and invisible to this listing")]))
    if (model.diagnostics.some(d => d.code === 'HQ_EMPTY_CONTRADICTION')) warns.push(Buffer.concat([T('warning: '), B(rel(f)), T(" says '- (none)'/'- (없음)' but also contains a Human-queue record — the explicit-empty marker contradicts the ledger")]))
    if (model.diagnostics.some(d => d.code === 'HQ_SENTINEL_CONTENT')) warns.push(Buffer.concat([T('warning: '), B(rel(f)), T(" has real content continued under an explicit-empty marker — it is listed as untagged, not discarded")]))
    if (model.diagnostics.some(d => d.code === 'ambiguous-detail')) warns.push(Buffer.concat([T('warning: '), B(rel(f)), T(' has an indented Human-queue continuation whose whitespace is not a strict extension of its item — the text is preserved and listed, but normalize the indentation')]))
  }

  // fidelity violations — the gate's entries through the gate's sole readers. The sections/kinds
  // derivation is CONSECRATE'S spelling, character for character — this reader sits on the utf8
  // side of the pre-existing schema-domain split, and a third spelling would be a third answer.
  const sections = (schB.get('review.sections') ?? '').split('|')
  const kinds = (schB.get('review.enum.kind') ?? '').split('|').filter(Boolean)
  const viol = []
  for (const d of docIds(m)) {
    const rev = join(m.documents, d, 'review.md')
    if (!existsSync(rev)) continue
    const snapshot = hqModels.get(rev)
    if (snapshot === undefined) {
      warns.push(`warning: ${rel(rev)} has no command-local source snapshot — its fidelity gate is missing from this listing`)
      continue
    }
    const model = { readable: snapshot.readable, ...parseReview(snapshot.document, { sections, kinds }) }
    if (!model.readable) {
      warns.push(`warning: ${rel(rev)} exists but cannot be read — its fidelity gate is missing from this listing`)
      continue
    }
    if (model.document.commentOpen) warns.push(`warning: ${rel(rev)} ends inside an unterminated '<!--' — review sections and violations may be invisible`)
    if (model.document.fenceOpen) warns.push(`warning: ${rel(rev)} ends inside an unterminated code fence — review section boundaries may be invisible`)
    if (model.document.frontmatter.state === 'open') warns.push(`warning: ${rel(rev)} ends inside unterminated frontmatter — the fidelity gate is invisible`)
    if (model.headingCount(model.gateName) !== 1) warns.push(`warning: ${rel(rev)} has ${model.headingCount(model.gateName)} readable '${model.gateName}' headings — exactly one gate is required`)
    for (const section of model.lostSections) {
      warns.push(Buffer.concat([T(`warning: ${rel(rev)} has a declared review section hidden by an HTML comment: '`), B(section), T("' — the listing is incomplete")]))
    }
    for (const incident of model.commentIncidents) {
      // The suffix is ANY source text after the closing `-->`, not only prose: an adjacent
      // `<!-- … -->` triggers this too, and saying "prose" described a narrower rule than the one
      // consecrate and validate actually enforce — three surfaces, one contract.
      warns.push(Buffer.concat([T(`warning: ${rel(rev)} has an HTML comment that swallows ${incident.count} violation-shaped entry(s), then closes with more source text after the '-->' on the same line: `), B(incident.suffix)]))
    }
    for (const entry of model.blockingMarks) viol.push({ rev, line: entry.text })
  }

  // Open gaps come from `parseGapText`, the same typed adapter validate and `gaps` consume. Not a
  // copy of its rules: one model decides which records exist; consumers only select/count them.
  const gPath = join(m.root, 'gaps.md')
  let gaps = []
  let gapsBad = []
  if (existsSync(gPath)) {
    const raw = readOrNull(gPath)
    if (raw !== null) {
      // Both from the BYTE-domain schema map: the section name is matched against byte text, and
      // the kind vocabulary is compared to bytes the register holds.
      const gapContract = gapRegisterContract(schB)
      const secOpen = gapContract.openName
      const secAccepted = gapContract.acceptedName
      const model = parseGapText(raw, gapContract)
      if (model.document.commentOpen) warns.push("warning: gaps.md ends inside an unterminated '<!--' — entries behind it are invisible to this listing")
      if (model.document.fenceOpen) warns.push("warning: gaps.md ends inside an unterminated code fence — entries behind it are invisible to this listing")
      for (const diagnostic of model.structureDiagnostics) {
        if (diagnostic.code === 'invalid-contract') {
          warns.push(Buffer.concat([T('warning: schema gaps register contract is invalid — '), B(diagnostic.reason), T('; both role views are disabled')]))
        } else if (diagnostic.code === 'section-count') {
          warns.push(Buffer.concat([T("warning: gaps.md must have exactly one '# "), B(diagnostic.name), T(`' register section; found ${diagnostic.count} — entries may be missing from this listing`)]))
        } else if (diagnostic.code === 'stray-entry') {
          warns.push(Buffer.concat([T('warning: gaps.md has a register-looking entry outside its Open/Accepted sections, so no register count owns it: '), B(diagnostic.entry.raw)]))
        }
      }
      for (const [sectionName, register] of gapContract.valid ? [[secOpen, model.open], [secAccepted, model.accepted]] : []) {
        const malformed = register.entries.filter(entry => entry.syntax === 'malformed')
        if (malformed.length > 0) {
          warns.push(Buffer.concat([T("warning: gaps.md '# "), B(sectionName), T(`' has ${malformed.length} malformed register entry(s) — they are surfaced but are not valid routed decisions`)]))
        }
        if (register.badLine !== null) {
          warns.push(Buffer.concat([T("warning: gaps.md '# "), B(sectionName), T("' holds a line the register grammar cannot read, so nothing after it is listed — validate names it under 'completeness: required'")]))
        }
      }
      gaps = model.open.entries.map(e => e.line)
      // WHICH of them names a kind, from the same scan (v0.5.18). A bullet with no usable kind slot
      // is not an open gap — it is a register entry nobody can route — and listing it as a gap put
      // the word "none" in a run's closing message as a waiting item. A real mine wrote `- (없음)`
      // here, reaching for the empty-ledger idiom the Human queue and questions.md have; this
      // register does not have one (ruled 2026-08-07: every bullet is a routable record, and an
      // empty section is zero bullets), so the honest report is that the line is malformed.
      gapsBad = model.open.entries.map(e => !e.countsAsGap)
      // The scanner's own "I could not read this line" is a reader-blind spot like the others, and
      // it TRUNCATES the rest of the section — silence here would print a short list as if it were
      // the whole one (cold review, v0.5.6). validate blocks on this under `required`; the listing
      // says it at any setting, because the entries behind it are missing either way.
      // secOpen is latin1-domain — emitted as bytes, the same repair cmd-gaps' twin got (v0.5.10).
    } else warns.push('warning: gaps.md exists but cannot be read — its entries are missing from this listing')
  }

  // Facts that cannot answer now for a reason no person rules on — grounding owed a look (a material's
  // revision moved under its quote, a correction nobody reviewed) or a write in flight. Not waiting on
  // the user, but never "nothing is waiting" while they sit there: a run that fixed twelve materials'
  // conversions left twenty facts unusable and this listing said nothing (0.12.9).
  let blocked = null
  if (isV4(m)) {
    const lv = listCurrent(m, { authority: mineAuthority(m), pageSize: 1 })
    if (lv.ok) blocked = { uncurated: lv.summary.uncurated, blocked: lv.summary.blocked, inflight: lv.summary.inflight }
  }
  const stuck = blocked ? blocked.uncurated + blocked.blocked + blocked.inflight : 0
  for (const w of warns) out(w)
  if (stuck > 0) out(`not usable now (map's work, not yours): ${blocked.uncurated} fact(s) uncurated (a material's revision moved under the quote, or a correction is unreviewed) · ${blocked.blocked} blocked · ${blocked.inflight} in flight — 'weavedoc validate' names them; map rebinds them ('truth corrections <mNNN>', or a rebind per material)`)
  const total = conflicts.length + questions.length + qUnknown.length + hqO.length + hqU.length + viol.length + gaps.length
  if (total === 0) {
    if (warns.length === 0 && stuck === 0) out('nothing is waiting on you — no open conflicts, open questions, human-queue entries, fidelity violations, or open gaps.')
    else if (warns.length === 0) out('nothing is waiting on you — no open conflicts, open questions, human-queue entries, fidelity violations, or open gaps; the facts above are not usable until map rebinds them.')
    return 0
  }
  if (conflicts.length > 0) {
    out(`conflicts (${conflicts.length}):`)
    // One line per entry: targets (or the undecided marker — targets=[] is §2.2 ①, nobody decided
    // yet), then each candidate claim with its source. The store is UTF-8 JSON, so this lane is
    // plain text end to end — no byte/text split to manage.
    for (const c of conflicts) {
      const tgt = c.targets.length > 0 ? c.targets.join(' ') : '(no current card — undecided)'
      const cands = c.candidates.map(cd => `"${cd.claim}" [${cd.source}]`).join(' · ')
      out(T(`  ${c.id} targets ${tgt} ⇄ ${cands}${c.note !== undefined ? ` — ${c.note}` : ''}`))
    }
  }
  if (questions.length > 0 || qUnknown.length > 0) {
    out(qUnknown.length > 0 ? `questions (${questions.length} waiting, ${qUnknown.length} unrecognized):` : `questions (${questions.length}):`)
    for (const l of questions) outB('  ', l)
    for (const q of qUnknown) out(Buffer.concat([T(`  (${q.why} — the enum is ${qEnum}): `), B(q.line)]))
  }
  if (hqO.length > 0 || hqU.length > 0) {
    out(hqU.length > 0 ? `human queue (${hqO.length} open, ${hqU.length} untagged):` : `human queue (${hqO.length}):`)
    // The PATH is text (a folder name can be Korean, and paths.* can redirect the whole tree), the
    // ENTRY is bytes — encoded separately or the path is destroyed (cold review, v0.5.6).
    for (const e of hqO) outB(`  ${e.file}: `, e.line)
    // An undeclared state word is labelled in plain status's and validate's words (ISSUE-11): the
    // line already shows the word, so the label says only what it is and who rejects it.
    for (const e of hqU) {
      outB(e.slots.state.type === 'unknown'
        ? `  ${e.file} (untagged — undeclared state word, validate rejects it): `
        : `  ${e.file} (untagged): `, e.line)
    }
  }
  if (viol.length > 0) {
    out(`fidelity violations (${viol.length}):`)
    // The label is the file's REAL path, the same label the Human-queue lines carry — one file, one
    // spelling, even on a mine whose documents/ is redirected by config.
    for (const v of viol) outB(`  ${rel(v.rev)}: `, v.line)
  }
  if (gaps.length > 0) {
    // NO SLOT AT ALL is the malformed case; a slot holding the WRONG WORD is not. FORMATS is
    // explicit that a real gap which kept placeholder brackets over filled prose COUNTS as an open
    // gap (v0.5.4), and an unknown kind is a typo in a gap somebody filed — both are entries whose
    // kind validate names under `required`. What `- (없음)` is, is a bullet with no kind slot
    // whatsoever: nothing to route, nothing to count. The first spelling of this line subtracted
    // every unusable kind and two existing cases went red, correctly.
    const bad = i => gapsBad[i]
    const nbad = gaps.map((_, i) => i).filter(bad).length
    // OPEN AND MALFORMED ARE DIFFERENT NUMBERS, and validate now agrees (external review,
    // v0.5.21). v0.5.18 made this line print the total because validate counted the malformed
    // entry among the open gaps — one file, two numbers. The right repair was the other direction:
    // FORMATS calls a kind-less bullet "a malformed register entry, not a gap", so neither surface
    // counts it as one, and it goes on blocking through COMP-MALFORMED. Both are still LISTED,
    // because both are waiting on the user; only the arithmetic changed.
    out(nbad > 0 ? `gaps (${gaps.length - nbad} open, ${nbad} malformed):` : `gaps (${gaps.length}):`)
    for (let i = 0; i < gaps.length; i++) {
      outB(bad(i) ? '  (malformed register entry — no [kind] slot): ' : '  ', gaps[i])
    }
  }
  return 0
}
