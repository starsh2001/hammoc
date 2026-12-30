// weavedoc validate — format + truth coherence. The floor under the AI fidelity gate.
//
// PORTING NOTE, and it is the method rather than a remark. Every rule below was settled by RUNNING
// the bash original against a mine and reading what came back, not by reading its source. The
// difference is not academic: `in_list` looks like a membership test and is a delimiter-bounded
// SUBSTRING test; the truths reader takes the LAST spelling of a duplicated key while fm() takes
// the first; a zero-byte file is invisible to an awk and present to a directory listing. Each of
// those was found by measurement after being got wrong by reading.
//
// The scale was a whole-output comparison against the bash runtime over every mine the regression
// cases build — a substring suite cannot grade a rewrite whose contract is bytes. Both that scale
// and its reference are gone; the last run of it is in tests/baseline/parity-final-2026-08-05.md.
import { existsSync, statSync, realpathSync, readFileSync, readdirSync } from 'node:fs'
import { bomFenceBytes, canonId, correctsRefs, isDate, isFence, isPlaceholder, inList, listField, fmVal, pipes, splitLines, U, M } from './core.mjs'
import { DECLARATIONS, classifyIntake, intakeIndex, intakeLedgerPath } from './intake-ledger.mjs'
import { join, materialIds, mdirFor, docIds, tfileFor, docFinalPath, ledgerNameFaults, oddEntries, RUNTIME_SCHEMA, CANON_INT } from './mine.mjs'
import { CURRENCY_FILE, INFLIGHT_FILE, MIGRATION_JOURNAL, contextDigestFor as contextDigest, docAuthority, docTruthIds, eligibility, evidenceFiles, historyChain, historyFiles, isV4, openModel, parseChangeLog, parseCurrencyReview, parseHistory, parseInflight, planMusts, readStateFile, unitDigestV4 } from './truth-model.mjs'
import { coverageModeOf, readCoverage } from './coverage-model.mjs'
import { adjudicationLines, loadEffects, parseRelationLines } from './current-effect.mjs'
import { PROPAGATION_FILE, parsePropagation } from './cmd-propagate.mjs'
import { hqFiles, readHumanQueues } from './hq-ledger.mjs'
import { artifactDigest, ledgerIndex, ledgerRead } from './verify.mjs'
import { parseReview } from './review-model.mjs'
import { gapRegisterContract, parseGapText } from './gaps-register.mjs'
import { readVerifiedUnits, verifiedUnitsContract } from './verified-units.mjs'
import { fmvB as fmv, loadSchema, loadConfig } from './read.mjs'
import { validateTruths } from './validate-truths.mjs'
import { CONFLICTS_FILE, checkAgainstMine, maxConflictId, parseConflicts } from './conflict-store.mjs'
import { ID_SEQUENCES_FILE, checkAgainstObserved, parseIdSequences } from './id-sequences.mjs'

// BYTES, not text. Every value this command quotes back in a diagnostic comes through here, and a
// UTF-8 decode folds an invalid byte to U+FFFD — printing something the runtime being replaced never
// printed. One char per byte in, message emitted as bytes out (see prob below).
const readOr = p => { try { return readFileSync(p).toString('latin1') } catch { return '' } }
const isDirAt = p => { try { return statSync(p).isDirectory() } catch { return false } }
const isFileAt = p => { try { return statSync(p).isFile() } catch { return false } }
const existsAt = p => { try { statSync(p); return true } catch { return false } }
// `[ -e ]` — exists, whatever KIND. The consecration markers are detected by presence alone.
const exists = p => { try { statSync(p); return true } catch { return false } }

// `rp()` — the real path, EMPTY when it is not a directory. Spelled to match, because the bash form
// is `( cd "$1" && pwd -P )` and `cd` fails on a file: a `paths:` value pointing at a FILE resolves
// to the empty string on that side, and a resolver here that happily returned the file path would
// make the redirect comparison answer differently.
const rp = p => { try { return statSync(p).isDirectory() ? realpathSync(p) : '' } catch { return '' } }

// The declared schema roster, DERIVED FROM NOTHING AT RUNTIME — the same list the bash runtime
// carries, and for the same reason: validate used to grep its own source for it, which broke the
// moment the file was renamed or made read-only. Four keys once stood here while twenty-two were
// being read, so a schema missing any of the other eighteen switched those checks off under a clean
// tick. Its SIZE is asserted out loud below, because a truncated constant fails quietly.
const SCH_KEYS = `config.enum.authority config.enum.completeness config.enum.detection config.enum.scale
config.repeat.scales config.strength.range config.toplevel fm.placeholder humanqueue.enum.ownership
humanqueue.enum.state material.fm.enum.answer_basis material.fm.enum.origin material.fm.enum.stage material.fm.enum.status
material.fm.required material.fm.required_when.research plan.fm.enum.status plan.fm.required
plan.fm.enum.audience
project.fm.required questions.enum.status review.enum.kind review.enum.reviewed_kind review.sections schema.version truth.fm.enum.provenance
truth.fm.required verify.fm.enum.status verify.fm.required
verify.ledger.file verify.ledger.origin.carry verify.ledger.origin.material verify.ledger.origin.truths verify.ledger.verdicts verify.sections verify.units.verified
gaps.sections gaps.enum.kind coverage.mode.enum`

// Bash word splitting on unquoted `$var` with the default IFS: split on ANY run of space, tab or
// newline, and drop the empty fields. Several loops below depend on this being the splitting rule
// and not "split on commas" or "split on newlines" — `for a in $REPLY` after listfield re-splits an
// item that contains a space into two, and the port has to make the same two.
const words = s => s.split(/[ \t\n]+/).filter(x => x !== '')

// THE GLOB the bash side hands its readers: `t[0-9]*.md` is 't', one digit, ANYTHING, '.md' — so
// `t01x.md` is in the population. mine.mjs's truthFiles() is deliberately stricter (it answers "what
// is a truth file"), and reusing it here would silently shrink the set validate is meant to police.
// Sorted, because a glob is.
const TRUTH_GLOB = /^t[0-9].*\.md$/
// A claim that defers to its quote for the text it names (TRUTH-POINTER-NOT-FULLTEXT, 0.12.8)
const POINTER_CLAIM = /(다음|아래)과 같|as follows|the following\s*[:.]?\s*$/i
const FULLTEXT_WORD = /전문|full[ -]text|verbatim/i
const lsGlob = d => { try { return readdirSync(d).filter(n => TRUTH_GLOB.test(n)).sort(bytewise) } catch { return [] } }

// catalog_ids: `| m001 | …` rows. Whitespace is stripped from the second field before the id shape
// is judged, so `|  m001  |` is a row for m001.
function catalogIds (catalog) {
  const out = []
  for (const line of splitLines(readOr(catalog))) {
    if (!/^[ \t\v\f\r]*\|/.test(line)) continue
    const f = line.split('|')
    const v = (f[1] ?? '').replace(/[ \t\v\f\r]/g, '')
    if (/^m[0-9]+$/.test(v)) out.push(v)
  }
  return out
}

// The per-material "is the frontmatter closed" answer, for every converted.md at once.
// A file that yields NO LINE is absent from the map rather than present as `nofm`: the bash side is
// one awk over the whole glob, and awk contributes nothing for a file it reads no record from, so a
// zero-byte converted.md draws no MAT-FM-UNCLOSED. Reproduced, because "unclosed" and "not looked
// at" are different states and the accounting line downstream says which.
function matFmState (materialsDir, ids) {
  const st = new Map()
  for (const id of ids) {
    const f = join(materialsDir, id, 'converted.md')
    const lines = splitLines(readOr(f))
    if (lines.length === 0) continue
    const opened = isFence(lines[0])
    let closed = false
    if (opened) for (let i = 1; i < lines.length; i++) if (isFence(lines[i])) { closed = true; break }
    st.set(id, closed ? 'closed' : (opened ? 'unclosed' : 'nofm'))
  }
  return st
}

// LC_ALL=C ordering: bytes, not UTF-16 code units. Every id that reaches these sorts is ASCII, and
// spelling it bytewise keeps that from being an assumption the next tag has to honour.
const bytewise = (a, b) => Buffer.compare(Buffer.from(a, 'latin1'), Buffer.from(b, 'latin1'))

// Lines of a file in the BYTE domain, one char per byte. The ledger's `standard` column is free text
// that a Korean console fills with CP949, and decoding it as UTF-8 first would fold invalid bytes to
// U+FFFD before the tabs are even counted.
function splitLinesBytes (p) {
  let b
  try { b = readFileSync(p) } catch { return [] }
  const l = b.toString('latin1').split('\n')
  if (l.length && l[l.length - 1] === '') l.pop()
  return l.map(x => (x.endsWith('\r') ? x.slice(0, -1) : x))
}

// The LEDGER's own reader, and it is deliberately neither of the two above.
// bash reads that file with a bare `while IFS= read -r lline_ ... done < "$lfv_"`, which means two
// things this file must copy and the general readers do not:
//   1. a trailing CR is KEPT, so a CRLF ledger has a date column of `2026-07-30\r` and every row is
//      LEDGER-MALFORMED. Measured: identical on MSYS and Linux, so there is one bash answer and the
//      port was passing a file bash blocks. `core.autocrlf=true` is the Windows default and a plain
//      `git clone` of a mine produces exactly this.
//   2. there is no `|| [ -n "$line" ]`, so a final line with NO trailing newline is never read at
//      all — bash's `read` returns non-zero on it and the loop ends.
// REPLACED by verify.mjs's ledgerLines (§11 2026-08-05): one reader for one file. What this one
// did, faithfully reproducing bash's `while IFS= read -r`, was KEEP a trailing CR (so a git
// autocrlf checkout blocked as LEDGER-MALFORMED while `scope` called the same mine fully verified)
// and DISCARD a final line with no newline (so the row a crashed `attest` leaves behind vanished
// instead of raising anything). Both were faithful to a runtime that no longer exists.

// RETIRED (v0.5.1): readTabs lived here — a faithful model of bash's `IFS=$'\t' read`, which
// collapses runs of tabs and ignores leading and trailing ones. Its reason to exist died with the
// bash runtime, but the function outlived it, and that made this file the SECOND column parser of
// the ledger: a row with an extra empty column read as six clean fields here (rc 0) while scope's
// exact split quarantined it, and a row with a LEADING tab read as a valid row here while scope
// could not attribute it to any id — so a `failed` verdict vanished from both surfaces at once
// (external review P0-1, both shapes measured). The ledger section below now splits exactly the
// way verify.mjs does: every tab delimits, every deviation is named.

// truths/coverage.md — map-written (element → truth ids, skips with reasons: T2's audit surface).
// FLOOR, not a warranty: every section resolves to a material, every mentioned id exists, and every
// truth from a *sectioned* material appears in it. Materials with no section are legal (legacy).
// A card deleted through truth apply: its history's last change ended in "deleted". A card file removed by
// hand leaves a history that ends on a live unit — that is a dangling id, not a recorded deletion.
function deletedThroughApply (m, id) {
  const p = join(m.truths, 'history', `${id}.jsonl`)
  if (!existsSync(p)) return false
  const h = parseHistory(readFileSync(p), id)
  const last = h.entries?.[h.entries.length - 1]
  return h.ok !== false && last?.after_digest === 'deleted'
}
function validateCoverage (m, { prob, warn }, covPath, matIds, truthPaths) {
  const q = s => `'${s}'`
  // References stay lenient (FORMATS pins the FOLDER spelling only), so every id used as a KEY is
  // normalised: `source: m5`, `## m005` and `t1` must land on the same entry as their canonical
  // forms. BOTH substitutions, and a bare `m`/`t` normalises to nothing.
  const norm = s => {
    const r = s.replace(/^m0*/, 'm').replace(/^t0*/, 't')
    return (r === 'm' || r === 't') ? '' : r
  }
  const mat = new Set()
  for (const a of matIds) { if (a === '') continue; mat.add(a); if (norm(a) !== '') mat.add(norm(a)) }
  // (id, source) pairs. Built by SPLITTING ON SPACE and then on ':' exactly as the original does, so
  // a source value holding either character truncates the same way here as there.
  const tsrc = new Map(); const tid2file = new Map(); const deletedRefs = new Set()
  for (const p of truthPaths) {
    const b = p.slice(p.lastIndexOf('/') + 1).replace(/\.md$/, '')
    const s = fmv(p, 'source')
    if (s === '') continue
    for (const pair of `${b}:${s}`.split(' ')) {
      if (pair === '') continue
      const c = pair.split(':')
      tsrc.set(c[0], c[1] ?? '')
      if (norm(c[0]) !== '') tid2file.set(norm(c[0]), c[0])
    }
  }

  const hassec = new Map(); const legseen = new Set(); const mention = new Set()
  const coverage = readCoverage(covPath)
  if (!coverage.readable) prob('COVERAGE-MALFORMED', 'truths/coverage.md exists but cannot be read')
  if (coverage.document.commentOpen) prob('COVERAGE-MALFORMED', U("truths/coverage.md ends inside an unterminated '<!--' — mappings behind it are invisible"))
  if (coverage.document.fenceOpen) prob('COVERAGE-MALFORMED', U('truths/coverage.md ends inside an unterminated code fence — mappings behind it are invisible'))
  for (const section of coverage.materialSections) {
    const sectionId = section.materialId
    if (!mat.has(sectionId)) prob('COVERAGE-SECTION', M`truths/coverage.md  ${q(`## ${sectionId}`)} → no material folder`)
    hassec.set(norm(sectionId), sectionId)
    const md = coverageModeOf(section)
    for (const b of md.bad) prob('COVERAGE-MODE', M`truths/coverage.md:${b.line}  ${q(`## ${sectionId}`)} ${b.why} → one '- mode: full' or '- mode: selected' line (absent = full)`)
  }
  for (const event of coverage.events) {
    const line = event.text
    const sec = event.role === 'material' ? event.materialId : ''
    const inleg = event.role === 'legacy'
    if (inleg) {
      // `## legacy` holds user rulings in free prose, not mappings. Ids named in a ruling are talked
      // ABOUT (often withdrawn ones), so the existence check there would fail validate for a deletion.
      const lm = /^[ \t\v\f\r]*-[ \t\v\f\r]*(m[0-9]+)/.exec(line)
      if (lm) {
        const lid = lm[1]
        legseen.add(lid)
        // An exemption is a USER ruling: one line of machine-written prose was enough to shrink the
        // coverage denominator AND trip the T2 legacy escape at once. Shape AND value — this was the
        // only place in the tool that looked at a date at all and looked at the shape only, so
        // 2026-99-99 counted as a ruling while 2026-7-3 read as having none.
        let rdok = false
        const rm = /ruled:[ \t\v\f\r]*([0-9][0-9][0-9][0-9])-([0-9][0-9])-([0-9][0-9])/.exec(line)
        if (rm) {
          const mo = +rm[2]; const da = +rm[3]
          if (mo >= 1 && mo <= 12 && da >= 1 && da <= 31) rdok = true
        }
        if (!rdok || !/"[^"]+"/.test(line)) {
          prob('COVERAGE-LEGACY', M`truths/coverage.md  ${q('## legacy')} exempts ${q(lid)} without a recorded ruling → add ruled: YYYY-MM-DD plus the quoted user utterance on the same line; the machine does not exempt itself`)
        }
      }
      continue
    }
    let rest = line
    let mm
    while ((mm = /t[0-9]+/.exec(rest)) !== null) {
      const id = mm[0]
      rest = rest.slice(mm.index + mm[0].length)
      // a card deleted through truth apply keeps its history: coverage still naming it is an old record of
      // what that line became, not a dangling id (0.12.9 — every merge and delete failed validate until the
      // coverage section was hand-edited). Shown once, as debt; an id with no card and no history stays a problem.
      if (!tsrc.has(id) && !tid2file.has(norm(id))) { if (deletedThroughApply(m, id)) deletedRefs.add(id); else prob('COVERAGE-DANGLING', M`truths/coverage.md  mentions ${q(id)} — no such truth file`) }
      else if (sec !== '') mention.add(`${norm(sec)},${norm(id) !== '' ? norm(id) : id}`)
    }
  }
  if (deletedRefs.size) { const ids = [...deletedRefs].sort(bytewise); warn('COVERAGE-DELETED-REF', M`truths/coverage.md  names ${ids.length} deleted card(s) (${ids.slice(0, 20).join(' ')}${ids.length > 20 ? ' …' : ''}) — each has its history; point the line at the card that replaced it, or mark it skipped, at the next map of that material`) }
  // Checked here, not inline: `## legacy` may sit ABOVE the `## m<id>` sections, so hassec is only
  // complete once the whole file has been read.
  for (const l of [...legseen].sort(bytewise)) {
    if (!mat.has(l)) prob('COVERAGE-LEGACY', M`truths/coverage.md  ${q('## legacy')} exempts ${q(l)} — no such material`)
    else if (hassec.has(norm(l))) prob('COVERAGE-LEGACY', M`truths/coverage.md  ${q('## legacy')} exempts ${q(l)} but it has its own ${q(`## ${hassec.get(norm(l))}`)} section — it is covered, not exempt (that drops the denominator while the numerator stays, which can push the ratio above 1)`)
  }
  for (const t of [...tsrc.keys()].sort(bytewise)) {
    const s = norm(tsrc.get(t))
    if (hassec.has(s) && !mention.has(`${s},${norm(t)}`)) {
      prob('COVERAGE-SECTION', M`truths/coverage.md  ${q(`## ${hassec.get(s)}`)} missing ${q(t)} — extracted from ${tsrc.get(t)} but absent from its coverage section (update at map)`)
    }
  }
}

// json_esc: backslash, quote, newline and tab escaped; carriage return DROPPED, not escaped.
const jsonEsc = s => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\t/g, '\\t').replace(/\r/g, '')

// Human queue state and ownership tags, over a file that carries a "## Human queue" section.
// Enforced ONLY where a [state] tag is already present: an untagged legacy entry is the audit
// lane's job, not a hard failure — a spec change must not break a mine verified under the old shape.
// And only `open` needs ownership: it drives the confirmation split, while a `ruled` entry is closed
// and nothing reads its ownership, so requiring one there would be enforcement with no consumer.
// `states` is the declared state vocabulary (humanqueue.enum.state) in this command's byte domain.
function checkHqTags (m, prob, file, model, states) {
  const rel = U(file.startsWith(`${m.root}/`) ? file.slice(m.root.length + 1) : file)
  // THE SHARED WALK, not a second copy of it (external review, v0.5.18). This function used to find
  // its own sections and decide for itself what a line was, and when v0.5.17 taught `status` that a
  // strictly deeper bullet is the previous entry's DETAIL, this walker did not hear: an indented
  // `- [open]` under a real entry was detail to one command and a contract violation to the other,
  // so the mine failed with HQ-UNTAGGED over a line nobody counts, and adding the tag it demanded
  // then reported a waiting decision that does not exist. What an entry IS is not a matter of
  // opinion; what to DO about it is, and that is all that is left here.
  for (const e of model.entries) {
    // The ENTRY line, never the folded display: a tag written on a continuation does not satisfy
    // the ownership requirement (FORMATS), and reading the fold once made status and this check
    // disagree about one entry (cold review, v0.5.10).
    const line = e.raw
    // AN UNDECLARED STATE WORD CLOSES NOTHING, AND IS NAMED (ISSUE-11, 0.7.14). `ruled` is the one
    // closing word: an entry leaves the queue only by a user ruling (FORMATS). Real mines wrote
    // `- [resolved] …` and `- [done] …` anyway; `status` kept each as an untagged wait — correctly,
    // an unhandled state is not a closed one — while this check passed the same line, so the entry
    // waited forever with nothing saying why. Reading such words as aliases of `ruled` was rejected:
    // it would let a machine-written "resolved" close an entry only a user ruling may close. So the
    // word is a contract violation, at HQ-UNTAGGED's severity — the same slot class one bracket to
    // the left (a word outside its declared enum) — and the repair names the closing word. Only a
    // WORD is judged (`unknown`: a closed bracket holding something the schema does not declare); a
    // missing, placeholder, blank or unclosed slot carries none and stays on the legacy side above.
    // `status` selects the same slot state for its "validate rejects these" count — one judgment.
    if (e.slots.state.type === 'unknown') {
      prob('HQ-STATE', M`${rel}  Human queue entry has an undeclared state word '[${e.slots.state.value}]' (humanqueue.enum.state: ${states}) → '[ruled]' is the only closing word: use it where the user ruled, with their words on the line; an entry nobody ruled is still waiting — retag it '[open] [user-only|recommended|machine]': ${line}`)
      continue
    }
    if (e.slots.state.type !== 'known' || e.slots.state.value !== 'open') continue
    if (e.slots.ownership.type === 'known') continue
    // The em-dash is spelled as its BYTES. This module works in the byte domain, and a JS regex
    // holding the CHARACTER U+2014 never matches a byte-domain string.
    const what = e.content.replace(/^[ \t\v\f\r]*/, '').replace(/[ \t\v\f\r]*\xe2\x80\x94[\s\S]*$/, '')
    // AN EMPTY BODY IS NOT AN EXEMPTION (v0.5.10, external review P1). `what === '' → continue`
    // stood here uncommented, and it let `- [open]` with its content on a CONTINUATION line — a
    // legal entry since v0.5.7 documented continuations — bypass the ownership contract entirely,
    // while plain `status` counted the same entry as "missing an ownership tag (validate rejects
    // these)": one entry, one command claiming validate rejects it, validate passing it. The
    // ownership requirement is about the [open] STATE, not about where the body happens to sit;
    // when the body line is empty the diagnostic shows the entry line itself.
    prob('HQ-UNTAGGED', M`${rel}  Human queue '[open]' entry has no valid ownership tag → add [user-only|recommended|machine]: ${what === '' ? line : what}`)
  }
}

export function cmdValidate (m, out, json = false, consecOk = '') {
  let problems = 0
  const diags = []
  const warns = []

  // EVERY path in a diagnostic is PROJECT-RELATIVE, and this is the one place it is spelled — the
  // same rule, in the same position, as the bash runtime's `relmsg`. Doing it on the finished
  // message rather than at the ~30 construction sites is what keeps a diagnostic added later
  // relative without its author having to know; see the bash comment for the trap that shaped this
  // (a path that is BOTH the message and the key of a frontmatter census) and for the known limit.
  // The root is lifted into the byte domain too, or the prefix would not match a byte-domain path.
  const rootB = `${U(m.root)}/`
  const rel = s => s.split(rootB).join('')
  // Emitted as a BUFFER: the message is byte-domain, so encoding it as UTF-8 on the way to stdout
  // would re-encode every byte the mine actually holds. The code and the brackets are ASCII.
  const prob = (code, msg) => {
    problems++
    const t = rel(msg)
    if (json) diags.push([code, t]); else out(Buffer.from(`  [${code}] ${t}`, 'latin1'))
  }
  const warn = (code, msg) => {
    const t = rel(msg)
    if (json) warns.push([code, t]); else out(Buffer.from(`  warning: [${code}] ${t}`, 'latin1'))
  }

  // req_value: present AND not an untouched placeholder. One rule, read from the schema.
  const reqValue = (file, key) => {
    const v = fmv(file, key)
    if (v === '') { prob('FM-MISSING', M`${U(file)}  frontmatter '${key}' missing`); return false }
    if (isPlaceholder(v)) {
      prob('FM-PLACEHOLDER', M`${U(file)}  frontmatter '${key}' still holds the template placeholder ${v} — that is an instruction, not a value, and every consumer reads it as one (write took a placeholder tone as the document's tone). Replace it with the real value; if the value genuinely belongs in braces, put any character outside them`)
      return false
    }
    return true
  }

  // The schema and the config are re-read in the BYTE domain for this command alone. Their values
  // are quoted back in diagnostics (`origin '' invalid → use file|user-answer|…`, `config
  // fidelity.completeness 'x' invalid`), so they have to be in the same domain as everything else
  // the message holds. openMine's decoded copies stay as they are for every other command.
  const schB = loadSchema(m.schemaPath, 'latin1')
  const cfgB = loadConfig(m.config, 'latin1')
  const sch = k => schB.get(k) ?? ''
  const hqContract = {
    states: new Set(pipes(sch('humanqueue.enum.state')).filter(Boolean)),
    ownerships: new Set(pipes(sch('humanqueue.enum.ownership')).filter(Boolean))
  }
  const hqCache = new Map()
  const hqModel = file => {
    if (!hqCache.has(file)) hqCache.set(file, readHumanQueues(file, hqContract))
    return hqCache.get(file)
  }

  // --- the version gate, FIRST and decisive (schema v3, slice 1) --------------------------------
  // This runtime is schema-4-only (0.12.0). A non-v4 mine is refused with ONLY the version problem and nothing
  // else, because judging v2 bytes with v3 rules is the false-green in miniature: v2 cards satisfy
  // every v3 required key, the v2 state machinery is invisible to v3 checks, and a v2 mine would
  // validate CLEAN minus this gate. Fail-closed means "no verdict", not "the other checks passed".
  {
    const pv = fmv(m.project, 'version')
    const cv = cfgB.flat.get('version') ?? ''
    // Spelled as one literal code per site (never a code-through-variable wrapper) so the uncoded
    // ratchet and the diagnostic-table scan keep seeing every code this gate can emit.
    // Under --json the machine contract holds here too (WD-CLI-002): stdout carries ONLY the JSON
    // object — the gate's refusal is a result with its one diagnostic and nothing examined (a v3 mine
    // asked for `validate --json` used to get the human line, unparseable, 0.12.0 P4 gate).
    const refuse = () => {
      if (json) {
        const ver = readOr(`${m.root}/.weavedoc/VERSION`).replace(/\n+$/, '')
        const arr = rs => `[${rs.map(([c, msg]) => `{"code":"${jsonEsc(c)}","message":"${jsonEsc(msg)}"}`).join(',')}]`
        out(Buffer.from(`{"output_schema_version":1,"command":"validate","version":"${jsonEsc(ver)}","schema_version":${m.schemaVer()},"result":"fail","problems":${problems},"examined":null,"diagnostics":${arr(diags)},"warnings":${arr(warns)}}`, 'latin1'))
        return 1
      }
      out(`✗ validate: ${problems} problem(s)`); return 1
    }
    if (!CANON_INT.test(pv)) { prob('VER-NOT-INT', M`project.md version '${pv}' is not a canonical integer (digits, no sign, no leading zero) — the schema version field is the negotiation handle, and without it no verdict about the rest is safe`); return refuse() }
    if (!CANON_INT.test(cv)) { prob('VER-NOT-INT', M`config version '${cv}' is not a canonical integer (digits, no sign, no leading zero)`); return refuse() }
    if (pv !== cv) { prob('VER-DISAGREE', M`project.md version (${pv}) and config.yaml version (${cv}) disagree — two records of one fact must agree; set both to what the mine's artifacts actually are`); return refuse() }
    // the runtime's ceiling (R2), never the mine's schema file; the rungs below are numeric (R1)
    const sv = RUNTIME_SCHEMA; const n = Number(pv)
    if (n > sv) { prob('VER-FUTURE', M`project.md declares schema version ${pv}, newer than this runtime supports (≤${sv}) — upgrade the runtime bundle, never guess at a future format`); return refuse() }
    // Below-floor is NUMERIC (a cold review measured a `version: 0` mine falling through the old
    // '1'/'2' enumeration into full v3 judgment): v2 takes the v2 bridge, everything below v2
    // takes the v1 bridge first — the same routing the executable spec always declared.
    if (n === 2) { prob('VER-V2-UPGRADE', M`this mine is schema v2 and this runtime reads schema 4 only — migrate with the pinned bridge runtime v0.6.14 (commit ccdd8f8), the last bundle carrying the v2→v3 migrator, then with this runtime's 'migrate v4'; nothing here has judged the v2 contents`); return refuse() }
    if (n < 2) { prob('VER-V1-BRIDGE', M`this mine declares schema v${pv} and this runtime carries no reader below v4 — migrate with the pinned bridge runtime v0.5.21 (commit a1c3687): run its 'weavedoc upgrade' to reach v2, then the pinned v0.6.14 bridge (commit ccdd8f8) to reach v3, then this runtime's 'migrate v4'`); return refuse() }
    // Schema 3 (0.12.0): judged by no rule of this runtime — a v3 verdict here would be the false green
    // the gate exists against. A migration in flight still says v3 (the version moves last), and is
    // named as that state, not as a mine to start migrating.
    if (n === 3) {
      const jr = readStateFile(join(m.root, MIGRATION_JOURNAL))
      if (jr.state === 'present') prob('MIGRATION-INFLIGHT', M`${MIGRATION_JOURNAL} exists — a schema migration started and has not finished; only 'weavedoc migrate' may resume or roll it back, and nothing else reads the mine as settled meanwhile`)
      else if (jr.state === 'unreadable') prob('MIGRATION-INFLIGHT', M`${MIGRATION_JOURNAL} exists but cannot be read (${jr.why}) — whether a schema migration is unfinished is unknown, so nothing reads the mine as settled; inspect it by hand`)
      else prob('VER-V3-MIGRATE', M`this mine is schema v3 and this runtime reads schema 4 (current truths) only — move it with 'weavedoc migrate v4 --check' (writes nothing), then '--apply' (backed up; '--rollback' restores the v3 bytes), then the semantic cleanup ('migrate v4 --worklist', weavedoc-map); nothing here has judged the v3 contents`)
      return refuse()
    }
  }

  let stateConf = null
  let stateSeq = null
  let stateCurrency = null
  // Past the gate the mine is schema 4 (0.12.0: the gate above refused v3 and below); the v3 branches
  // below this point stay for the record and are reached by no public command.
  const v4 = isV4(m)
  // --- the v3 state files: presence and hygiene ---------------------------------------------
  // Two machine-owned files are part of a v3 mine the way truths/ is: absent or malformed is a
  // structural problem, never "empty state" — a conflicts store that cannot be read must not read
  // as "no conflicts" (that silence would unblock shipping over the exact thing the file blocks).
  {
    const readState = (relPath, parse, missingWhat) => {
      const p = join(m.root, relPath)
      let text = null
      try { text = readFileSync(p, 'utf8') } catch { text = null }
      if (text === null) { prob('STATE-MISSING', M`${relPath} is missing or unreadable — a v3 mine carries it from init (or the pinned migration bridge); ${missingWhat}`); return null }
      const r = parse(text)
      if (!r.ok) {
        // ONE literal code for the surface (the ratchet and the diagnostic table see codes, not
        // variables); the model's own finer codes ride in the message where the repair needs them.
        prob('STATE-MALFORMED', M`${relPath} does not parse as its contract: ${U(r.diagnostics.map(d => `${d.code} — ${d.detail}`).join(' · '))}`)
        return null
      }
      return r
    }
    stateConf = readState(CONFLICTS_FILE, parseConflicts, 'without it open disagreements have nowhere to block shipping from')
    stateSeq = readState(ID_SEQUENCES_FILE, parseIdSequences, 'without it a deleted id can be granted again and an old citation names a different fact')
    // Schema 4: the currency-review ledger is REQUIRED, empty or not (plan §9.2). A deleted ledger
    // must never read as "nothing pending" — the same rule conflicts.json keeps.
    if (v4) stateCurrency = readState(CURRENCY_FILE, parseCurrencyReview, 'without it the pre-v4 scoped/record judgments awaiting a re-judgment have nowhere to stand, and their cards would read as settled')
    // A migration journal means the mine is between two schemas (P2 writes it, version last), so it
    // is checked on EITHER schema: a v3-declared mine mid-migration is not a clean v3 mine.
    {
      // ENOENT alone is absent: a directory wearing the name, or a read error, is a journal nobody can
      // read — the same block, never a pass (readStateFile).
      const jr = readStateFile(join(m.root, MIGRATION_JOURNAL))
      if (jr.state === 'present') prob('MIGRATION-INFLIGHT', M`${MIGRATION_JOURNAL} exists — a schema migration started and has not finished; only 'weavedoc migrate' may resume or roll it back, and nothing else reads the mine as settled meanwhile`)
      else if (jr.state === 'unreadable') prob('MIGRATION-INFLIGHT', M`${MIGRATION_JOURNAL} exists but cannot be read (${jr.why}) — whether a schema migration is unfinished is unknown, so nothing reads the mine as settled; inspect it by hand`)
    }
    if (v4) {
      const ir = readStateFile(join(m.root, INFLIGHT_FILE))
      if (ir.state === 'unreadable') prob('TRUTH-APPLY-INFLIGHT', U(`${INFLIGHT_FILE} exists but cannot be read (${ir.why}) — which cards are mid-write is unknown, so no card is read as settled`))
      else if (ir.state === 'present') {
        const r = parseInflight(ir.buf.toString('utf8'), m)
        if (r.ok) prob('TRUTH-APPLY-INFLIGHT', U(`${INFLIGHT_FILE} records an unfinished truth apply (key '${r.key}', cards ${r.cards.join(' ') || '(none)'}) — resume it with the same command, or let its recovery check the files; until then those cards are not read as current`))
        else prob('TRUTH-APPLY-INFLIGHT', U(`${INFLIGHT_FILE} exists but cannot be read (${r.diagnostics.map(d => d.code).join(', ')}) — which cards are mid-write is unknown, so no card is read as settled`))
      }
    }
    // The propagation record is OPTIONAL (absent = no propagation has run; `propagate` then marks
    // every document once) — but a present one that does not parse would make the next propagation
    // read garbage as "what was known", so it is the same STATE-MALFORMED.
    {
      let text = null
      try { text = readFileSync(join(m.root, PROPAGATION_FILE), 'utf8') } catch { text = null }
      if (text !== null) {
        const r = parsePropagation(text)
        if (!r.ok) prob('STATE-MALFORMED', M`${PROPAGATION_FILE} does not parse as its contract: ${U(r.diagnostics.map(d => `${d.code} — ${d.detail}`).join(' · '))}`)
      }
    }
    const conf = stateConf
    if (conf !== null && conf.open.length > 0) {
      const ids = conf.open.map(e => e.id).join(' ')
      prob('CONFLICT-OPEN', M`${CONFLICTS_FILE} holds ${conf.open.length} open conflict(s) (${ids}) — an undecided disagreement blocks shipping; resolve each (the human decides, the AI applies, resolution deletes the entry)`)
    }
  }

  // A configured path that is not there, or mine content sitting outside it, is the same leak as an
  // unreadable schema: the loops run zero times and the tick looks earned. FORMATS explicitly allows
  // moving these, so a typo while moving folders silently switches both membranes off.
  // ALL FOUR configured paths (external review, v0.5.21). `inbox` was missing from this list, so a
  // mine whose inbox/ had vanished — the shape a clone of an empty-inbox mine takes, since git
  // stores no empty directories — passed with '✓ all checks passed' while gather's landing zone
  // was not there. Measured on a real clone. The list comes from the same four keys the config
  // declares; leaving one out is the enumeration mistake in miniature.
  for (const k of ['inbox', 'materials', 'truths', 'documents']) {
    const v = m[k]
    if (!isDirAt(v)) prob('CFG-PATH-MISSING', M`config paths.${k} → '${v}' does not exist. Every check that walks it runs zero times, which is indistinguishable from passing`)
    if (rp(v) !== rp(`${m.root}/${k}`) && isDirAt(`${m.root}/${k}`)) {
      prob('CFG-PATH-REDIRECT', M`config paths.${k} points at '${v}' but '${U(m.root)}/${k}' also exists on disk — whatever is in it is NOT being checked`)
    }
  }

  // The checks below READ the schema instead of paraphrasing it, which is right — but it means an
  // unreadable schema turns them OFF rather than making them fail, and silence looks exactly like a
  // pass. So the SoT is checked first: no schema, no verdict.
  const schkeys = words(SCH_KEYS)
  if (schkeys.length < 10) {
    prob('SCHEMA-ROSTER', M`SCH_KEYS holds only ${schkeys.length} entries — the declared schema roster is truncated, so a schema missing any other key will NOT be reported`)
  }
  for (const k of schkeys) {
    if (sch(k) !== '') continue
    prob('SCHEMA-UNREADABLE', M`${U(m.schemaPath)}  cannot read '${k}' — the format SoT is missing or unreadable, so the checks that read it would silently pass. Restore .weavedoc/schema before trusting any verdict`)
    // Returns HERE, and prints the plain verdict even under --json: with no readable schema there is
    // nothing to report an examined count about. Contract, reproduced as measured.
    out(`✗ validate: ${problems} problem(s)`)
    return 1
  }
  // A ledger name that is a path would be opened outside its folder (ISSUE-12) — the same "no
  // schema, no verdict" return, before anything below opens either ledger.
  const lnBad = ledgerNameFaults(m)
  for (const [k, v] of lnBad) prob('SCHEMA-UNREADABLE', M`${U(m.schemaPath)}  ${k} '${v}' is not one file name (no '/', '\\', ':', '.' or '..') — a ledger outside its folder is evidence the mine does not hold. Restore the shipped value before trusting any verdict`)
  if (lnBad.length) { out(`✗ validate: ${problems} problem(s)`); return 1 }
  // An entry the populations refuse by name is shown, never silently left out (ISSUE-12).
  for (const [k, dir] of [['materials', m.materials], ['documents', m.documents]]) {
    for (const n of oddEntries(dir)) prob('ENTRY-NAME', M`${U(dir)}/${U(n)}  is not one name (it holds a path separator) — it is not read as a ${k === 'materials' ? 'material' : 'document'}, and nothing it points at is opened; rename or remove it`)
  }

  // --- project.md ---
  // (project.md `authority` — the v2 role-rank list — was retired in 0.6.14 along with its
  // PROJ-AUTHORITY check: no mine carries the line, and the word now names the WHO-decides axis
  // in config/plan. A leftover line in some hand-made frontmatter is an unread extra, which is
  // what every other undeclared optional key already is.)
  let roles = ''
  if (isFileAt(m.project)) {
    for (const k of pipes(sch('project.fm.required'))) reqValue(m.project, k)
    roles = listField(fmv(m.project, 'roles')).join('\n')
  } else {
    prob('PROJ-MISSING', M`${U(m.project)}  missing (run 'weavedoc init')`)
  }
  const isRole = v => `\n${roles}`.includes(`\n${v}\n`) || `\n${roles}`.endsWith(`\n${v}`)

  // --- each material ---
  let nMat = 0
  const nofm = new Set()
  const mids = materialIds(m)
  const matfm = matFmState(m.materials, mids)
  for (const id of mids) {
    const f = join(m.materials, id, 'converted.md')
    if (!isFileAt(f)) { prob('MAT-NO-CONVERTED', M`${U(m.materials)}/${U(id)}/  no converted.md`); continue }
    // Counted HERE, in the loop that checks them. It used to come from the truths awk as a
    // by-product, and that awk is skipped entirely when the mine has no t*.md yet — so every project
    // reported "materials 0" for the whole window between gather and map while the materials were in
    // fact being fully checked.
    nMat++
    for (const k of pipes(sch('material.fm.required'))) {
      if (!reqValue(f, k)) continue
      const v = fmv(f, k)
      if (k === 'added' && !isDate(v)) prob('DATE-INVALID', M`${U(f)}  added '${v}' is not a date (YYYY-MM-DD, zero-padded, real month and day) — a field the format calls a date and nobody reads as one is a field that can say anything`)
    }
    // `dated` is optional, but when present it is the ONE field a supersedes resolution orders
    // materials by — an unparseable value there decides a conflict the wrong way round, silently.
    const dated = fmv(f, 'dated')
    if (dated !== '' && !isDate(dated)) prob('DATE-INVALID', M`${U(f)}  dated '${dated}' is not a date (YYYY-MM-DD, zero-padded, real month and day) — this is the field a 'supersedes' resolution orders materials by, so a value nobody can read as a date decides conflicts by accident`)
    // Only the UNCLOSED case. With no frontmatter at all the required-key checks above already say
    // so ten times over, whereas an unclosed one satisfies every one of them (the reader runs to
    // EOF) — and then every truth sourced from it is reported as a quote missing from its source
    // while the actual cause is named nowhere.
    if (matfm.get(id) === 'unclosed') {
      prob('MAT-FM-UNCLOSED', M`${U(f)}  frontmatter is never closed (a second '---' is missing) — the parser stays inside it to EOF, so this material has no body at all and every truth sourced from it is reported as a quote missing from its source`)
    }
    // One number, one spelling. `m5` and `m005` normalise to the same id, so a mine holding both
    // makes every reference to it ambiguous.
    const idc = canonId(id)
    if (idc !== null && id !== idc) {
      prob('MAT-ID-NONCANON', M`${U(m.materials)}/${U(id)}/  folder name is not the canonical id spelling — rename it to '${idc}' (ids are zero-padded to at least three digits). Two spellings of one number resolve to the same id, so any reference to it becomes ambiguous`)
    }
    if (fmv(f, 'id') !== id) prob('MAT-ID-MISMATCH', M`${U(f)}  id '${fmv(f, 'id')}' != folder '${U(id)}'`)
    const morig = fmv(f, 'origin')
    if (!inList(morig, sch('material.fm.enum.origin'))) prob('MAT-ENUM', M`${U(f)}  origin '${morig}' invalid → use ${sch('material.fm.enum.origin')}`)
    const mstat = fmv(f, 'status')
    if (!inList(mstat, sch('material.fm.enum.status'))) prob('MAT-ENUM', M`${U(f)}  status '${mstat}' invalid → use ${sch('material.fm.enum.status')}`)
    if (!isRole(fmv(f, 'role'))) prob('MAT-ROLE', M`${U(f)}  role '${fmv(f, 'role')}' not in project.md roles`)
    const stage = fmv(f, 'stage')
    if (stage !== '' && !inList(stage, sch('material.fm.enum.stage'))) prob('MAT-ENUM', M`${U(f)}  stage '${stage}' invalid → use ${sch('material.fm.enum.stage')}`)
    const basis = fmv(f, 'answer_basis')
    if (basis !== '' && !inList(basis, sch('material.fm.enum.answer_basis'))) prob('MAT-ENUM', M`${U(f)}  answer_basis '${basis}' invalid → use ${sch('material.fm.enum.answer_basis')} (absent = truths: the material answers only through its cards)`)
    // origin: research — the machine gathered this, so the record must let a cold reviewer re-reach
    // the source. Without url+retrieved_at a fetched value is indistinguishable from something the
    // user said, and a real run filed searched astronomical data as 'user-answer'.
    if (morig === 'research') {
      for (const k of pipes(sch('material.fm.required_when.research'))) {
        const v = fmv(f, k)
        if (v === '') { prob('MAT-RESEARCH-FIELDS', M`${U(f)}  origin 'research' requires frontmatter '${k}' (a fetched value must stay re-checkable)`); continue }
        if (k === 'retrieved_at' && !isDate(v)) prob('DATE-INVALID', M`${U(f)}  retrieved_at '${v}' is not a date (YYYY-MM-DD, zero-padded, real month and day) — a field the format calls a date and nobody reads as one is a field that can say anything`)
      }
    }
    // corrects: this material displaces named parts of earlier materials. The field is parsed by
    // core's correctsRefs — the same reader `impact` walks backward, so the two surfaces cannot
    // disagree about which ids one `corrects:` line names.
    for (const { ref, id: mid } of correctsRefs(fmv(f, 'corrects'))) {
      if (mdirFor(m, mid) === null) prob('MAT-CORRECTS-DANGLING', M`${U(f)}  corrects '${ref}' → no such material`)
      if (mid === id) prob('MAT-CORRECTS-SELF', M`${U(f)}  corrects itself`)
    }
  }

  // --- the intake ledger: was this material DECLARED, or did it simply appear? -------------------
  // Every MAT-* check above asks whether the folder has the right SHAPE. None of them — none of the
  // checks anywhere in this file — asks where its bytes came from, and that gap has a specific
  // consequence: the agent that writes a material also writes the cards that cite it, so an
  // INVENTED material is structurally perfect. Its quotes match, its coverage closes, its seals
  // pass. Adding checks downstream of a forgeable root only makes the mine state the forgery with
  // more confidence, which is why this one is at the root instead.
  //
  // A WARNING, and the constraint is not a matter of taste. Every mine in existence predates this
  // ledger, so every material in every one of them is undeclared on the day it lands — a blocking
  // version would redden every project at once and be switched off or ignored within a day, which
  // is the same outcome as not shipping it, minus the trust. (The same judgment CLAUDE-BLOCK-STALE
  // was shipped under one bundle ago: a warning, never a problem, and it must not block a ship.)
  // The retired migrator backfilled pre-ledger mines' legacy rows; on any mine born since, a warning
  // here means a material that arrived after the ledger existed and was never declared.
  {
    const idx = intakeIndex(intakeLedgerPath(m))
    const cls = classifyIntake(m, idx)
    const rel = `${U(m.materials).replace(`${U(m.root)}/`, '')}/${m.intakeFile()}`
    // The ledger's own damage, named ONCE and before the per-material lines. Without it a
    // permissions fault reads as "every material in this mine was fabricated" — a false accusation
    // at scale, and the fastest way to teach a reader to ignore the check underneath it.
    if (idx.state === 'unreadable') {
      warn('MAT-INTAKE-LEDGER', M`${rel} exists but cannot be read (${idx.code}) — the intake record is in an unknown state, which is not the same as absent, so every material below reads as undeclared until the file is fixed (permissions, or a directory wearing its name)`)
    } else if (idx.headless > 0) {
      warn('MAT-INTAKE-LEDGER', M`${rel}  ${idx.headless} row(s) carry no id (a leading tab, a truncated write) — an unattributable row could be ANY material's declaration, so none of them counts until the file is repaired`)
    } else if (cls.malformed.length > 0 || cls.unknown.length > 0) {
      const bits = [
        cls.malformed.length > 0 ? `unparseable row(s) for ${cls.malformed.join(' ')}` : '',
        cls.unknown.length > 0 ? `unknown declaration word(s): ${cls.unknown.join(' ')} (the enum is ${DECLARATIONS.join('|')})` : ''
      ].filter(Boolean).join(' · ')
      warn('MAT-INTAKE-LEDGER', M`${rel}  ${bits} — an id whose LAST row cannot be read has no declaration at all (not even an earlier valid one: unreadable evidence is not old evidence), so it is reported as undeclared below`)
    }
    if (cls.ghost.length > 0) {
      warn('MAT-INTAKE-LEDGER', M`${rel}  names ${cls.ghost.length} id(s) with no live material: ${cls.ghost.join(' ')} — they declare nothing (shown rather than absorbed, so a renamed or deleted material does not look like a covered one)`)
    }
    for (const id of cls.undeclared) {
      warn('MAT-UNDECLARED', M`${U(m.materials)}/${U(id)}/  has no row in ${rel} — nothing on this mine records how it arrived, so a source the user handed over and a folder an agent wrote read identically here. Declare it: 'node .weavedoc/bin/weavedoc.mjs intake ${id} "<how it arrived>"' (or '--no-source' with the ruling, when there is no original to bind to). A pre-ledger backlog is bound in place with 'weavedoc intake --anchor-existing "<what you are vouching for>"' — one deliberate act, by a person`)
    }
  }

  // --- catalog <-> materials (orphans both ways) ---
  // Absence is REPORTED, not treated as "nothing to check": a missing catalog.md would switch the
  // orphan cross-check off in both directions under a clean tick. Only once materials exist.
  if (!isFileAt(m.catalog) && mids.length > 0) {
    prob('CAT-MISSING', M`${U(m.catalog)}  missing — materials exist but the catalog does not, so the orphan cross-check (material with no row, row with no folder) runs zero times in both directions. Run gather, which writes it`)
  }
  if (isFileAt(m.catalog)) {
    const catids = catalogIds(m.catalog)
    for (const id of mids) {
      if (!catids.includes(id)) prob('CAT-NO-ROW', M`${U(m.catalog)}  material '${U(id)}' has no catalog row`)
    }
    // `done <<< "$catids_"` — a here-string over an EMPTY value still yields one empty line, so the
    // loop runs once with an empty id and asks whether `$MATERIALS/` is a directory. On a mine whose
    // materials folder is missing that answers no and the row check fires for a row that does not
    // exist. Reproduced rather than tidied: it is reachable, and tidying it would be a silent
    // behaviour change in the direction of reporting less.
    for (const id of (catids.length === 0 ? [''] : catids)) {
      if (!isDirAt(join(m.materials, id))) prob('CAT-GHOST-ROW', M`${U(m.catalog)}  row '${U(id)}' has no material folder`)
    }
  }

  // --- truths (single pass) ---
  // A directory wearing a truth filename is not a truth: gawk skips it with a stderr warning, so
  // every per-file check would quietly not run on it while the name sits in the population.
  const globbed = lsGlob(m.truths)
  for (const n of globbed) {
    if (isDirAt(join(m.truths, n))) prob('TRUTH-DIR', M`${U(m.truths)}/${n}  is a directory wearing a truth filename — not a truth and not counted; rename or remove it`)
  }
  // The material lists and the required-tag roster are computed OUTSIDE the truth-file guard below:
  // they describe the mine, and the checks needing them must still run when the truths are gone —
  // that state (files 0, index still naming them) is exactly what those checks exist to catch.
  const retracted = new Set(); const research = new Set()
  for (const id of mids) {
    const cf = join(m.materials, id, 'converted.md')
    if (!isFileAt(cf)) continue
    if (fmv(cf, 'status') === 'retracted') retracted.add(id)
    if (fmv(cf, 'origin') === 'research') research.add(id)
  }
  const reqtags = listField(fmv(m.project, 'required_tags'))
  // The same list read as BYTES, for the coverage comparison in the truths pass — see the note
  // there. Parsed independently rather than re-encoded, so a value the UTF-8 view has already
  // folded cannot be un-folded here.
  const reqtagsB = (() => {
    const lines = splitLinesBytes(m.project)
    if (lines.length === 0 || !isFence(lines[0])) return reqtags
    for (let i = 1; i < lines.length; i++) {
      if (isFence(lines[i])) break
      if (/^required_tags[ \t\v\f\r]*:/.test(lines[i])) return listField(fmVal(lines[i]))
    }
    return reqtags
  })()
  // v3 reads no changelog: the mine log is a human record, never a judgment input (plan §1.4 kept).
  // The v2 `removed:` cross-check left with the retracted status it existed to answer for.
  const truthPaths = globbed.filter(n => isFileAt(join(m.truths, n))).map(n => join(m.truths, n))
  let counts = { ntruthfile: 0, nsealed: 0, nsealfail: 0 }
  if (isDirAt(m.truths) && globbed.length > 0) {
    counts = validateTruths(m, {
      prob, sch, retracted, research, reqtags, reqtagsB, v4,
      // Lifted into the byte domain here, once: they are path fragments (decoded) that get
      // interpolated into byte-domain messages inside the pass.
      mroot: U(m.materials.startsWith(`${m.root}/`) ? m.materials.slice(m.root.length + 1) : m.materials),
      truthsRel: U(m.truths.startsWith(`${m.root}/`) ? m.truths.slice(m.root.length + 1) : m.truths)
    }, truthPaths, mids)

    // A truth file whose line 1 is not '---' is invisible to every check above (the parser never
    // opens), and can never gain an index entry — which made validate loop "run reindex" forever. An
    // UNCLOSED frontmatter is the same leak: the per-truth checks fire on the CLOSING '---', so
    // without one every check runs zero times. Both are named here rather than blamed on the index.
    for (const tf of truthPaths) {
      const tb = tf.slice(tf.lastIndexOf('/') + 1).replace(/\.md$/, '')
      const lines = splitLines(readOr(tf))
      if (lines.length === 0) continue      // no record on the bash side, so no state at all
      const tc = canonId(tb)
      if (tc !== null && tb !== tc) {
        prob('TRUTH-ID-NONCANON', M`${U(m.truths)}/${tb}.md  filename is not the canonical id spelling — rename it to '${tc}.md' and set 'id: ${tc}' (ids are zero-padded to at least three digits). Two spellings of one number resolve to the same id, so the reference tables (derived_from, corroborated_by, conflicts.json targets) would collapse both files into one entry`)
      }
      const opened = isFence(lines[0])
      let closed = false
      if (opened) for (let i = 1; i < lines.length; i++) if (isFence(lines[i])) { closed = true; break }
      if (closed) continue
      if (opened) {
        nofm.add(tb)
        prob('TRUTH-FM-UNCLOSED', M`${U(m.truths)}/${tb}.md  frontmatter is never closed (a second '---' is missing) — the parser stays inside it to EOF, so every check on this file runs zero times and its body is never sealed`)
      } else {
        nofm.add(tb)
        // The invisible cause, named. Without this clause the message points at the one thing that
        // already looks right: a BOM'd file shows `---` on line 1 in every editor and every diff,
        // and the reader retypes a line that was never the problem.
        // The BYTE-domain predicate, because `lines` came from THIS file's own latin1 readOr (line
        // 31) — the mark is here as EF BB BF, never as a decoded U+FEFF.
        // U()-LIFTED, because M passes interpolated VALUES through untouched: an em dash left as a
        // decoded string is encoded to the single byte 0x14 on the way out — an invisible control
        // character in the middle of the diagnostic. (Measured here, on the first run of this line.)
        const why = bomFenceBytes(lines[0])
          ? U(" — line 1 IS `---`, but a UTF-8 byte-order mark (EF BB BF) sits in front of it, so no reader finds the fence. Save the file as UTF-8 WITHOUT a BOM")
          : ''
        prob('TRUTH-NO-FM', M`${U(m.truths)}/${tb}.md  no frontmatter (line 1 must be '---')${why} — this file is not read as a truth at all, so every check on it silently passes and no index entry can ever be generated for it`)
      }
    }
    // (The v2 RES-REASON-UNQUOTED warning left with the resolution field itself — a v3 card that
    // carries `resolution:` at all is TRUTH-V2-FIELD, judged in the truths pass.)
  }

  // --- schema 4: every card's grounding, its history, and the files only v4 owns --------------------
  // The truth model judges; this block only names what it found, with the model's own codes. The
  // seal counts in the accounting line come from HERE on a v4 mine: a card is sealed when every
  // quoted evidence entry is verbatim in its material, unchecked when its evidence cannot be read.
  let model = null
  const truthsRelV = m.truths.startsWith(`${m.root}/`) ? m.truths.slice(m.root.length + 1) : m.truths
  if (v4) {
    model = openModel(m)
    // A corrects section that resolves to no heading or to several reaches the WHOLE target: every
    // fact grounded there stops answering. Said where the reference is written (0.12.2: a real mine
    // wrote 45 such references in prose — "§4 표 1117행" — and blocked two thirds of its facts).
    for (const target of materialIds(m)) {
      for (const cor of model.correctionsOf(target)) {
        if (cor.section !== '' && cor.scope !== 'section') warn('MAT-CORRECTS-SECTION-UNRESOLVED', M`materials/${cor.by}  corrects ${target} ${U(cor.section)} — no single heading of ${target} matches it, so the correction reaches the whole material; name one heading as it starts (§4.4, §First Light 데뷔일), or [${target}] when the whole is meant`)
      }
    }
    let nsealed = 0; let nsealfail = 0; let legacyN = 0; const legacyIds = []
    const grouped = new Map()
    for (const tf of truthPaths) {
      const id = tf.slice(tf.lastIndexOf('/') + 1).replace(/\.md$/, '')
      if (!/^t[0-9]{3,}$/.test(id)) continue   // a non-canonical name is TRUTH-ID-NONCANON already
      const r = model.evidenceDiagnostics(id)
      if (r.checked) { if (r.sealed) nsealed++; else nsealfail++ }
      for (const d of r.out) {
        if (d.code === 'EVIDENCE-LEGACY-UNQUOTED') { legacyN++; if (!legacyIds.includes(id)) legacyIds.push(id); continue }
        // A STATE the mine is legitimately in (not damage) is shown once per material, not once per card:
        // a correction aimed at a whole material can put hundreds of facts in check, and a line per fact
        // buries every other warning. The axis already keeps each of those facts out of use.
        if (d.code === 'EVIDENCE-REV-CHANGED' || d.code === 'EVIDENCE-CORRECTION-UNREVIEWED') { const k = `${d.code}|${d.material}`; const g = grouped.get(k) ?? { code: d.code, material: d.material, ids: [], reasons: new Set() }; if (!g.ids.includes(id)) g.ids.push(id); g.reasons.add(d.reason); grouped.set(k, g); continue }
        const msg = U(`${truthsRelV}/evidence/${id}.json  ${d.detail}`)
        // One literal code per call site (the uncoded ratchet and the diagnostic table read codes,
        // not variables) — the model's code picks the site.
        switch (d.code) {
          case 'EVIDENCE-MISSING': prob('EVIDENCE-MISSING', msg); break
          case 'EVIDENCE-MALFORMED': prob('EVIDENCE-MALFORMED', msg); break
          case 'EVIDENCE-SOURCE-MISMATCH': prob('EVIDENCE-SOURCE-MISMATCH', msg); break
          case 'EVIDENCE-MATERIAL-DANGLING': prob('EVIDENCE-MATERIAL-DANGLING', msg); break
          case 'EVIDENCE-MATERIAL-UNREADABLE': prob('EVIDENCE-MATERIAL-UNREADABLE', msg); break
          case 'EVIDENCE-QUOTE-MISSING': prob('EVIDENCE-QUOTE-MISSING', msg); break
          case 'EVIDENCE-SPLIT-BLOCK': prob('EVIDENCE-SPLIT-BLOCK', msg); break
          case 'EVIDENCE-QUOTE-FRAGMENT': prob('EVIDENCE-QUOTE-FRAGMENT', msg); break
          case 'EVIDENCE-ANCHOR': prob('EVIDENCE-ANCHOR', msg); break
          case 'EVIDENCE-SUPPORT-RETRACTED': warn('EVIDENCE-SUPPORT-RETRACTED', msg); break
          default: prob('EVIDENCE-MALFORMED', U(`${truthsRelV}/evidence/${id}.json  unclassified finding ${d.code}: ${d.detail}`))
        }
      }
    }
    for (const g of [...grouped.values()].sort((x, y) => x.material < y.material ? -1 : x.material > y.material ? 1 : x.code < y.code ? -1 : 1)) {
      const msg = U(`${g.ids.length} fact(s) grounded on ${g.material} (${g.ids.slice(0, 12).join(' ')}${g.ids.length > 12 ? ' …' : ''}): ${[...g.reasons].slice(0, 3).join(' · ')}${g.reasons.size > 3 ? ' · …' : ''} — each is check, not usable, until it is re-grounded or rebound with a recorded reason`)
      if (g.code === 'EVIDENCE-REV-CHANGED') warn('EVIDENCE-REV-CHANGED', msg); else warn('EVIDENCE-CORRECTION-UNREVIEWED', msg)
    }
    // A pointer fact: the claim names a text and defers to its quote ("…의 가사 전문은 다음과 같다") but the card is
    // no full_text artifact, so `truth content` refuses it and the text answers nothing. v3 cards held the text in
    // their body; migrate moved it to the quote and flagged only quotes over 4 KB (0.12.8).
    const pointerIds = []
    for (const tf of truthPaths) {
      const id = tf.slice(tf.lastIndexOf('/') + 1).replace(/\.md$/, '')
      if (!/^t[0-9]{3,}$/.test(id)) continue
      const h = model.head(id)
      if (!h?.exists || h.full_text) continue
      const claim = h.claim || ''
      if (POINTER_CLAIM.test(claim)) { pointerIds.push(id); continue }
      // "X 가사 전문 — 한 줄 요약" names a whole text without "다음과 같다": a claim that says it is a full text
      // and is far shorter than its multi-line quote holds no text of its own (0.12.9: ~60 such cards on a real mine)
      if (!FULLTEXT_WORD.test(claim)) continue
      const c = model.card(id)
      const q = c.evidence?.ok ? (c.evidence.doc.evidence.find(e => e.role === 'primary')?.quote ?? '') : ''
      if (q.split('\n').filter(l => /\S/.test(l)).length >= 5 && claim.length * 3 < q.length) pointerIds.push(id)
    }
    if (pointerIds.length) warn('TRUTH-POINTER-NOT-FULLTEXT', U(`${pointerIds.length} fact(s) whose claim names a text and defers to its quote but are not full_text artifacts (${pointerIds.slice(0, 20).join(' ')}${pointerIds.length > 20 ? ' …' : ''}) — the text sits only in the evidence, so 'truth content' refuses it; adopting each as full_text (or rewriting its claim to the fact it states) is map's work`))
    if (legacyN > 0) warn('EVIDENCE-LEGACY-UNQUOTED', U(`${legacyN} evidence entr${legacyN === 1 ? 'y is' : 'ies are'} a v3 corroboration id with no quote (${legacyIds.slice(0, 20).join(' ')}${legacyIds.length > 20 ? ' …' : ''}) — kept as the record it is, never counted as live support; quoting it is map's work`))
    counts = { ...counts, nsealed, nsealfail }

    // Files in truths/evidence/ and truths/history/ that belong to no card, or are not one name.
    const cardSet = new Set(truthPaths.map(tf => tf.slice(tf.lastIndexOf('/') + 1).replace(/\.md$/, '')))
    for (const n of evidenceFiles(m)) {
      const mm = /^(t[0-9]{3,})\.json$/.exec(n)
      if (mm === null || !isFileAt(join(m.truths, 'evidence', n))) prob('EVIDENCE-NAME', U(`${truthsRelV}/evidence/${n}  is not an evidence file name (tNNN.json, a regular file) — nothing reads it, so whatever it holds grounds nothing`))
      else if (!cardSet.has(mm[1])) prob('EVIDENCE-ORPHAN', U(`${truthsRelV}/evidence/${n}  grounds no card — ${mm[1]}.md does not exist. A card and its evidence are written and deleted together (truth apply); a leftover is an interrupted or hand-made write`))
    }
    for (const n of historyFiles(m)) {
      const mm = /^(t[0-9]{3,})\.jsonl$/.exec(n)
      const hp = join(m.truths, 'history', n)
      // the change log: one line per committed change, the decisions whole (truth apply)
      if (n === 'changes.jsonl' && isFileAt(hp)) {
        const cl = parseChangeLog(readFileSync(hp))
        if (!cl.ok) prob('HISTORY-MALFORMED', U(`${truthsRelV}/history/changes.jsonl  ${cl.diagnostics.map(d => `${d.code} — ${d.detail}`).join(' · ')} — the change log holds every decision applied and every key used; a damaged one cannot say what was decided`))
        continue
      }
      if (mm === null || !isFileAt(hp)) { prob('HISTORY-NAME', U(`${truthsRelV}/history/${n}  is not a history file name (tNNN.jsonl, a regular file)`)); continue }
      const r = parseHistory(readFileSync(hp), mm[1])
      if (!r.ok) { prob('HISTORY-MALFORMED', U(`${truthsRelV}/history/${n}  ${r.diagnostics.map(d => `${d.code} — ${d.detail}`).join(' · ')} — the record of past values is machine-owned; a damaged one cannot say what was replaced`)); continue }
      const ch = historyChain(r.entries, cardSet.has(mm[1]) ? unitDigestV4(m, mm[1]) : null)
      if (!ch.ok) warn('HISTORY-CHAIN', U(`${truthsRelV}/history/${n}  ${ch.why} — the history does not end at the current card; a change was made outside truth apply, or a history line is missing (audit warning: history never decides what is current)`))
    }
    // Every card a currency review names must exist: a review of a card nobody holds closes nothing.
    if (stateCurrency !== null) {
      for (const e of stateCurrency.pending) {
        for (const c of e.cards) if (!cardSet.has(c)) prob('CURRENCY-DANGLING', U(`${CURRENCY_FILE}  ${e.id} names ${c}, which does not exist — re-judge the entry (truth apply) rather than leaving a review of nothing`))
      }
    }
  }

  // --- v3 state cross-checks: the allocator tripwire, and dangling store references -----------
  // Judged HERE, after the walks, because both need the mine's id population: `next ≤ observed
  // max` means the next grant collides with an id that already exists (an allocator left behind
  // by an out-of-band write), and a store entry pointing at a card or material the mine no longer
  // holds is a reference the resolve flow would trip over.
  if (stateSeq !== null) {
    const obs = {
      truth: Math.max(0, ...globbed.map(n => parseInt((/^t0*([0-9]+)\.md$/.exec(n) ?? [])[1] ?? 'x', 10)).filter(Number.isFinite)),
      material: Math.max(0, ...mids.map(i => parseInt((/^m0*([0-9]+)$/.exec(i) ?? [])[1] ?? 'x', 10)).filter(Number.isFinite)),
      conflict: stateConf === null ? 0 : maxConflictId({ open: stateConf.open })
    }
    for (const d of checkAgainstObserved(stateSeq.next, obs)) {
      prob('IDSEQ-BEHIND', M`${ID_SEQUENCES_FILE}  ${U(d.detail)}; bump the counter above every observed id before any new grant`)
    }
  }
  if (stateConf !== null) {
    const tset = new Set(globbed.map(n => n.replace(/\.md$/, '')))
    const mset = new Set(mids)
    for (const d of checkAgainstMine(stateConf.open, tset, mset)) {
      if (d.code === 'CONF-TARGET-DANGLING') prob('CONF-TARGET-DANGLING', M`${CONFLICTS_FILE}  ${d.detail}`)
      else prob('CONF-SOURCE-DANGLING', M`${CONFLICTS_FILE}  ${d.detail}`)
    }
  }

  // --- the verification sidecar is fail-closed: every row fully parsed, verdict from the closed
  // enum. A typo'd 'verifed' once fell through the classifier into a digest compare and counted as
  // digest-bound verified — the exact substring-trap class the markdown ledger already guards
  // against, missed one door over.
  const lfName = m.ledgerFile()
  const lfv = join(m.truths, lfName)
  // NOT `isFileAt` (v0.5.1): that guard skipped this whole section for anything that exists without
  // being a readable file — a directory wearing the ledger's name, a chmod-000 sidecar — and a mine
  // whose evidence is in an UNKNOWN state validated clean (external review P0-2, measured: last
  // verdict `failed`, chmod 000, rc 0). Absence stays legal (a never-verified mine has no sidecar);
  // existence in any unreadable shape blocks.
  if (existsAt(lfv)) {
    const lr = ledgerRead(lfv)
    if (lr.state !== 'ok') {
      prob('LEDGER-UNREADABLE', M`truths/${lfName} exists but cannot be read (${lr.code}) — the verification evidence is in an unknown state, which is not the same as absent: the last rows could be failures. Fix the file (permissions, or a directory wearing its name), and until then nothing counts as verified`)
    }
    // Every tab DELIMITS — the exact split verify.mjs uses, so scope and validate read one grammar.
    // The bash-shaped reader this replaces collapsed tab runs and ignored leading tabs, which made
    // this file the ledger's SECOND column parser: an extra empty column read as six clean fields
    // here while scope quarantined the row, and a leading tab made a `failed` row parse as valid
    // here while scope could not attribute it to any id (external review P0-1, both measured).
    for (const { raw: lline, terminated } of lr.lines) {
      // The terminator test comes BEFORE the comment skip (review #6): an unterminated final
      // '# …' line rode the skip and validate said nothing — but a torn line is a torn write
      // whatever its first byte, and '#' is exactly what a truncated header write starts with.
      // A final line with content and no newline is the shape a crashed writer leaves. It is
      // named rather than skipped — the skip was the old reader's, and it made an interrupted
      // verification write look like a ledger that had simply not got there yet.
      if (!terminated && lline !== '') {
        if (lline.startsWith('#')) {
          prob('LEDGER-MALFORMED', M`truths/${lfName}  the final comment line has no line terminator: '${lline}' — a torn line in the machine-owned ledger is the signature of a write that died mid-line; complete the line or delete it`)
        } else {
          prob('LEDGER-MALFORMED', M`truths/${lfName}  the last row has no line terminator: '${lline}' — a row written without its newline is the signature of a verification that died mid-write; re-run the attest that produced it, or delete the partial row`)
        }
        continue
      }
      if (lline === '' || lline.startsWith('#')) continue
      const f = lline.split('\t')
      const [lid = '', ldg = '', lvd = '', lrd = '', lst = '', ldt = ''] = f
      if (lid === '') {
        prob('LEDGER-MALFORMED', M`truths/${lfName}  row has an EMPTY id column (a leading tab, or a truncated write): '${lline}' — a row that cannot be attributed to a unit could be anyone's, including a failed verdict; while it stands, no fallback evidence counts anywhere`)
        continue
      }
      if (f.length < 3) {
        prob('LEDGER-MALFORMED', M`truths/${lfName}  row has fewer than three tab-separated columns: '${lline}' — id·sha256·verdict is the minimum; an unparseable row covers nothing and blocks`)
        continue
      }
      if (canonId(lid) === null) prob('LEDGER-MALFORMED', M`truths/${lfName}  row id '${lid}' is not a material/truth id`)
      if (lvd !== 'verified' && lvd !== 'failed' && lvd !== 'legacy-unbound') {
        prob('LEDGER-VERDICT', M`truths/${lfName}  row for '${lid}' carries unknown verdict '${lvd}' — the enum is verified|failed|legacy-unbound and an unknown word must never count as any of them`)
      }
      // The row FORMAT is fail-closed too: attest writes exactly six columns, so any deviation is a
      // hand edit — and a garbage digest or date wears the shape of evidence while binding nothing.
      if (f.length < 6) {
        prob('LEDGER-MALFORMED', M`truths/${lfName}  row for '${lid}' has fewer than six tab-separated columns — id·sha256·verdict·round·standard·date; attest writes all six`)
        continue
      }
      if (f.length > 6) prob('LEDGER-MALFORMED', M`truths/${lfName}  row for '${lid}' has more than six tab-separated columns (an EMPTY extra column counts — every tab delimits)`)
      // A control byte INSIDE a field (a CR that is not the line ending, a stray NUL) corrupts the
      // row for the next reader, which is how one fact ends up spelled two ways.
      if (/[\x00-\x08\x0a-\x1f\x7f]/.test(lline)) { // eslint-disable-line no-control-regex
        prob('LEDGER-MALFORMED', M`truths/${lfName}  row for '${lid}' holds a control byte inside a column — a CR or newline in free text corrupts the row for the next reader, which is how one fact ends up spelled two ways; re-run the attest that wrote it with a plain-text standard`)
      }
      if (ldg !== '-' && !/^[0-9a-f]{64}$/.test(ldg)) prob('LEDGER-MALFORMED', M`truths/${lfName}  row for '${lid}' digest column '${ldg}' is neither a 64-hex sha256 nor '-'`)
      // `-` or all digits. `0` passes the shape even though the message says "positive" — the shape
      // is what is enforced, and saying otherwise here would be a second rule.
      if (lrd !== '-' && (lrd === '' || /[^0-9]/.test(lrd))) prob('LEDGER-MALFORMED', M`truths/${lfName}  row for '${lid}' round column '${lrd}' must be a positive integer or '-'`)
      if (lst === '') prob('LEDGER-MALFORMED', M`truths/${lfName}  row for '${lid}' standard column is empty — attest records the standard met; migration records the origin token`)
      if (!isDate(ldt)) prob('LEDGER-MALFORMED', M`truths/${lfName}  row for '${lid}' date column '${ldt}' is not a date (YYYY-MM-DD, zero-padded, real month and day)`)
    }
  }

  // --- the material lifecycle MIRROR vs the ledger's winning evidence -----------------------------
  // Measured on a real mine: two materials carried a winning verdict of `verified` in the sidecar
  // while their frontmatter `status:` sat at `converted` for nearly three weeks — validate green the
  // whole time, so every reader of the one field catalog/pull/census consult saw "not verified" over
  // materials a recorded round had passed. Nothing compared the two words.
  //
  // THE AXES STAY SPLIT. `status` is the lifecycle axis and the ledger is the evidence axis — that
  // is WD-COR-001, and `matDigest` excludes the `status:` line precisely so a lifecycle stamp can
  // never move a verification digest. This check does not re-fuse them. It asks one narrower thing:
  // did the MIRROR keep up, in the two shapes where both words cannot be right at once. Everything
  // else is legal ON PURPOSE and stays silent — `used` and `retracted` overwrite `verified` because
  // they are later lifecycle, `legacy-unbound` binds no bytes and judges nothing, and a frontmatter
  // `verified` with NO row at all is preserved v1 history (the legacy-unbound class scope names).
  //
  // NO DIGEST COMPARE. Whether the bytes still match is scope's judgment, and a digest test here
  // would be the second judge of that call — the exact check the previous bundle measured and
  // declined to seat. Two recorded words disagreeing is a fact this file owns; staleness is not.
  //
  // STANDS DOWN WHOLE on file damage. LEDGER-UNREADABLE and LEDGER-MALFORMED above name that once,
  // and per-material accusations stacked on an unreadable file are the false-accusation-at-scale
  // shape MAT-INTAKE-LEDGER already refuses to make. An id whose LAST row is malformed is dropped
  // from `win` by the shared index (quarantined), so it is silent here for the same reason.
  {
    // A second read of the sidecar in one command — accepted deliberately. The one-read rule in
    // verify.mjs is about a command deriving MANY views from one parse; this is one view, and
    // hand-rolling "last row wins" here would be a second spelling of the index's quarantine and
    // headless rules, which is the class this runtime keeps deleting.
    const lidx = ledgerIndex(lfv)
    if (lidx.state === 'ok' && lidx.headless === 0) {
      for (const id of mids) {
        // The index keys canonically; a folder need not be canonical (MAT-ID-NONCANON names that
        // separately), so the lookup canonicalises or the check silently misses `m5/`.
        const row = lidx.win.get(canonId(id) ?? id)
        if (row === undefined) continue
        const cf = join(m.materials, id, 'converted.md')
        const cst = fmv(cf, 'status')
        if (row[2] === 'verified' && (cst === 'collected' || cst === 'converted')) {
          prob('MAT-STATUS-LEDGER', M`${U(cf)}  status '${cst}' while truths/${lfName}'s winning row for '${U(id)}' records 'verified' — the lifecycle mirror fell behind the evidence: a round ran and was recorded, and the one field catalog and pull consult still reports this material unverified. Advance the mirror (status: verified) — the verification digest excludes the status line, so the stamp cannot un-verify anything`)
        } else if (row[2] === 'failed' && cst === 'verified') {
          prob('MAT-STATUS-LEDGER', M`${U(cf)}  status 'verified' while truths/${lfName}'s winning row for '${U(id)}' records 'failed' — the frontmatter claims what the evidence refutes, and a reader consulting status alone would trust a conversion the last recorded round rejected. Set it back to 'converted' and either repair the conversion and re-attest, or retract the material`)
        }
      }
    }
  }

  // --- ledgers ABOUT the truths, checked whether or not any truth file exists ---
  // OUTSIDE the truth-file guard: deleting the last truth file must not switch these off while
  // index.md and coverage.md still name the deleted truth. "No truths" is the strongest thing they
  // have to say.
  if (isDirAt(m.truths)) {
    // With zero truth files a declared required_tag is unmet by definition. The truths pass has its
    // own version of this check, and it cannot run when that pass does not.
    if (globbed.length === 0) {
      for (const rq of reqtags) {
        if (rq !== '') prob('REQTAG-EMPTY', M`required_tag '${rq}' has no live truths — the mine holds no truth files at all; extract it from a material, queue the question (the ask loop turns the answer into a user-answer material), or remove the tag from project.md required_tags — removing it switches the completeness warranty off for that topic`)
      }
    }
    const idxPath = join(m.truths, 'index.md')
    if (!isFileAt(idxPath)) prob('IDX-MISSING', U("truths/index.md missing (run 'weavedoc reindex')"))
    if (!isFileAt(join(m.truths, 'tree.md'))) prob('IDX-MISSING', U("truths/tree.md missing (run 'weavedoc reindex')"))
    if (isFileAt(idxPath)) {
      const fseen = new Set(truthPaths.map(p => p.slice(p.lastIndexOf('/') + 1).replace(/\.md$/, '')))
      const idxseen = new Set()
      for (const iline of splitLines(readOr(idxPath))) {
        if (!iline.startsWith('- t')) continue
        // `${sid%%[!t0-9]*}` — the leading run of characters drawn from {t, 0-9}, which is why
        // `- t001: …` yields t001 and `- t0x1` yields t0. The class is exactly that, not \w.
        const sid = /^[t0-9]*/.exec(iline.slice(2))[0]
        if (/^t[0-9]/.test(sid)) idxseen.add(sid)
      }
      for (const sid of [...fseen].sort(bytewise)) {
        if (idxseen.has(sid)) continue
        // Not an index problem when the file has no frontmatter — reindex cannot fix that, and
        // telling the user to run it again is the loop itself.
        if (nofm.has(sid)) continue
        prob('IDX-SYNC', M`truths/index.md  no entry for ${sid} (run 'weavedoc reindex')`)
      }
      for (const sid of [...idxseen].sort(bytewise)) {
        if (!fseen.has(sid)) prob('IDX-SYNC', M`truths/index.md  entry '${sid}' has no truth file (run 'weavedoc reindex')`)
      }
    }

    // --- coverage manifest (soft: only materials WITH a '## m<id>' section are cross-checked) ---
    const covPath = join(m.truths, 'coverage.md')
    // Presence and readability are different states. A directory (or any unreadable object)
    // wearing the register's name is unknown evidence, not an absent optional register.
    if (existsAt(covPath)) validateCoverage(m, { prob, warn }, covPath, mids, truthPaths)
  }

  // --- each document ---
  const sections = pipes(sch('review.sections'))
  const kinds = pipes(sch('review.enum.kind'))
  let nDoc = 0; let nGated = 0; let nConsec = 0; let nRseal = 0; let nRlegacy = 0
  for (const d of docIds(m)) {
    const p = join(m.documents, d, 'plan.md')
    if (isFileAt(p)) {
      for (const k of pipes(sch('plan.fm.required'))) reqValue(p, k)
      const pst = fmv(p, 'status')
      if (!inList(pst, sch('plan.fm.enum.status'))) prob('PLAN-ENUM', M`${U(p)}  status '${pst}' invalid`)
      const did = fmv(p, 'doc_id')
      if (did !== d) prob('PLAN-DOCID', M`${U(p)}  doc_id '${did}' != folder '${U(d)}'`)
      for (const c of words(listField(fmv(p, 'continues')).join('\n'))) {
        if (!isDirAt(join(m.documents, c))) prob('PLAN-CONTINUES-DANGLING', M`${U(p)}  continues '${c}' → no such document`)
      }
      // cited_truths is the lookup key for Trigger A propagation: when a truth changes, this list is
      // what says which documents must go stale. A dangling id there is silent in the worst way —
      // the document is simply never matched, so it stays green forever while its ground moved.
      for (const c of words(listField(fmv(p, 'cited_truths')).join('\n'))) {
        if (/^t[0-9]/.test(c)) {
          if (tfileFor(m, c) === null) prob('PLAN-CITED-DANGLING', M`${U(p)}  cited_truths '${c}' → no such truth. Trigger A matches documents by this list, so a dangling id exempts this document from staleness detection`)
        } else {
          prob('PLAN-CITED-NOT-ID', M`${U(p)}  cited_truths '${c}' is not a truth id (expected tNNN)`)
        }
      }
      // A document may override the mine's authority level. Same enum, same absence rule (absent =
      // inherit the mine's), and named here for the same reason the config key is: a level nothing
      // defines is one each skill reads its own way.
      const pauth = fmv(p, 'authority')
      if (pauth !== '' && !inList(pauth, sch('config.enum.authority'))) {
        prob('PLAN-AUTHORITY', M`${U(p)}  authority '${pauth}' invalid → one of ${sch('config.enum.authority')} (absent = inherit the mine's)`)
      }
      // audience: external requires publication labels — an external document ships with its labels
      // or not at all.
      const aud = fmv(p, 'audience')
      if (aud !== '') {
        if (!inList(aud, sch('plan.fm.enum.audience'))) prob('PLAN-AUDIENCE', M`${U(p)}  audience '${aud}' invalid → ${sch('plan.fm.enum.audience')}`)
        if (aud === 'external') {
          const lab = fmv(p, 'publication_labels')
          if (!(lab !== '' && !isPlaceholder(lab))) prob('PLAN-LABELS', M`${U(p)}  audience 'external' but publication_labels is missing or an untouched placeholder — an external document ships with its labels or not at all`)
        }
      }
    } else {
      prob('PLAN-MISSING', M`${U(m.documents)}/${U(d)}/  no plan.md`)
    }

    // Three ways to BLIND the gate's reader, checked here because this decides whether a doc ships:
    //   1. a second copy of the heading — only the FIRST section is read;
    //   2. an unterminated `<!--` — the stripper blanks it to EOF, deleting every violation below;
    //   3. a prose `-->` closing a forgotten `<!--` — the file still ends outside a comment, so the
    //      balance check stays silent while the section between them vanished.
    const rev = join(m.documents, d, 'review.md')
    const reviewExists = existsAt(rev)
    // review.md carries both the fidelity zone and a Human queue. Both adapters consume the same
    // command-local source snapshot; a concurrent edit cannot make two answers inside one validate.
    const reviewSnapshot = reviewExists ? hqModel(rev) : null
    const review = reviewSnapshot === null
      ? null
      : { readable: reviewSnapshot.readable, ...parseReview(reviewSnapshot.document, { sections, kinds }) }
    if (reviewExists) {
      // Counted at ANY heading level: the spec never fixed the level for this section, so a copy one
      // level down is a second copy just the same, and only the first is ever read.
      if (!review.readable) {
        prob('REVIEW-UNREADABLE', M`${U(d)} review.md exists but cannot be read — the fidelity gate is in an unknown state`)
      }
      if (review.headingCount(review.gateName) > 1) {
        prob('REVIEW-DUP-HEADING', M`${U(d)} review.md has more than one 'Fidelity violations' heading (at any level) — only the first is read, so violations under the others would ship unseen. Merge them`)
      }
      if (review.document.commentOpen) {
        prob('REVIEW-UNTERMINATED-COMMENT', M`${U(d)} review.md ends inside an unterminated '<!--' — everything after it is blanked out before any check reads it, so open violations below would ship unseen. Close the comment`)
      }
      if (review.document.fenceOpen) {
        prob('REVIEW-UNTERMINATED-FENCE', M`${U(d)} review.md ends inside an unterminated code fence — headings below it are not structural, so the fidelity-zone boundary cannot be trusted. Close the fence`)
      }
      if (review.document.frontmatter.state === 'open') {
        prob('REVIEW-UNTERMINATED-FRONTMATTER', M`${U(d)} review.md ends inside unterminated frontmatter — the fidelity gate is parsed as metadata and invisible. Add the closing '---'`)
      }
      // Archiving a closed round in a comment stays legal, so the test is whether a section the file
      // ITSELF declares survives the strip — present raw but gone afterwards = a lost section.
      for (const r of review.lostSections) {
        prob('REVIEW-LOST-SECTION', M`${U(d)} review.md has a '${r}' heading that is gone once comments are stripped — a '-->' in ordinary prose closes an earlier '<!--', and everything between them (headings and open violations alike) is blanked before any check reads it. Close the comment where it was meant to end`)
      }
      if (review.foldedKinds.length > 0) {
        // THE ZONE RULE (ruled 2026-08-01, replacing the shape census). A violation kind in brackets
        // may live in exactly one place — inside the 'Fidelity violations' section; anywhere else,
        // whatever the line looks like, it is named and blocked. The census died because recognising
        // "entry-shaped lines" chases markdown's unbounded surface forms; this inverts the burden.
        for (const mark of review.outsideKinds) {
          const line = mark.text
          prob('REVIEW-KIND-OUTSIDE', M`${U(d)} review.md: a violation kind in brackets sits outside the 'Fidelity violations' section: '${line}' — the gate acts only inside that section, so however this line renders, the gate cannot act on it. An open violation belongs under the 'Fidelity violations' heading; a record or mention ABOUT a violation writes its kind without brackets (e.g. 'fixed: contradiction — …'); archived history belongs in an HTML comment with its closing '-->' on its own line`)
        }
        // Gate-shaped lines are typed by the review model before policy is applied. This includes a
        // bracket-bearing boundary heading encountered while the gate was live; changing sections
        // cannot launder an unknown kind. Generic untouched `<kind>`/`{kind}` templates stay noise
        // while structurally inside; a same-tier template heading is a dual-role boundary and the
        // model keeps it in gateBlocking even though this slot-specific diagnostic remains quiet.
        for (const candidate of review.gateShapeCandidates) {
          const vline = candidate.text
          const rawSlot = candidate.rawSlot
          if (candidate.template) continue
          const exact = candidate.exactKind
          if (exact && vline.startsWith('#')) {
            prob('REVIEW-KIND-SHAPE', M`${U(d)} review.md: '${vline}' starts with '#', so the gate reads it as a heading and drops it — a numbered entry is invisible to the check even though markdown renders it as body text. Start the entry with '- ' instead`)
          } else if (exact && vline.startsWith('-->')) {
            // A `-->`-opened line lands here with an EXACT kind — the problem is the arrow, not the
            // kind: the gate reads it as a comment closer, so the entry after it is invisible.
            prob('REVIEW-KIND-SHAPE', M`${U(d)} review.md: '${vline}' starts with '-->', so the gate reads it as a comment closer and drops the whole line — the entry after the arrow is invisible however correct its kind is. Remove the stray arrow, or if it closes a real comment above, put it on its own line and start the entry on the next`)
          } else if (!exact) {
            prob('REVIEW-KIND-UNKNOWN', M`${U(d)} review.md: '[${rawSlot}]' is not an exact violation kind — the gate acts only on an exact one of ${sch('review.enum.kind')} (lowercase, no extra spaces, ONE kind per entry). It is a malformed live gate record, not an untouched template; fix the kind`)
          }
        }
        // JURISDICTION (ruled 2026-07-31): bounded to swallowed content that BEARS A KIND — a comment
        // swallowing only prose stays silent (a lost memo breaks no warranty), and the same
        // kind-in-brackets test feeds both this tripwire and the zone rule so they cannot drift.
        // KNOWN LIMIT: a prose line that happens to END with `-->` still swallows silently.
        for (const incident of review.commentIncidents) {
          prob('REVIEW-COMMENT-SWALLOWS', M`${U(d)} review.md: a comment swallows ${incident.count} violation-shaped entr(ies) and its closing '-->' is followed by '${incident.suffix}' on the same line — if that arrow is prose that accidentally closed a forgotten '<!--', close the comment where it was meant to end; if the archive is deliberate, put the closing '-->' on its own line`)
        }
      }
    }

    // gate-clean invariant: a consecrated output implies review.md's 'Fidelity violations' is empty.
    nDoc++
    let consecrated = ''
    if (isFileAt(join(m.documents, d, 'final.md'))) consecrated = 'final.md'
    if (isDirAt(join(m.documents, d, 'final'))) consecrated = 'final/'
    if (isFileAt(join(m.documents, d, 'final.md')) && isDirAt(join(m.documents, d, 'final'))) {
      // Two finals, one digest check: whichever the resolver skipped could carry unreviewed bytes.
      // Ambiguity is not a shape the gate reads around — it blocks.
      prob('GATE-DUAL-FINAL', M`${U(d)} has both final.md and final/ — only one can be the consecrated output and only one was digest-checked; remove the one that is not the reviewed artifact`)
    }
    // In-flight consecration artifacts are mine-level red flags: the marker means the final slot may
    // hold an unvalidated candidate, the backup means the only original sits aside. Traps cannot run
    // on a hard kill — the on-disk artifact is the detector. The one legal exemption is consecrate's
    // own in-process validate for exactly this doc, passed as an ARGUMENT (a variable channel was
    // environment-injectable — v0.3.3).
    if (consecOk !== d) {
      if (exists(join(m.documents, d, '.consecrate.inflight'))) prob('CONSEC-INTERRUPTED', M`${U(d)} has .consecrate.inflight — a consecration is running or died here (a hard kill leaves no other trace); if nothing is running, byte-compare final against the reviewed draft BEFORE deciding: identical → it is the staged candidate (safe to remove); different → it is your original (keep it; the crash came before the swap); absent with .final.bak present → restore the backup. Then delete the marker and re-run consecrate`)
      if (exists(join(m.documents, d, '.final.bak'))) prob('CONSEC-INTERRUPTED', M`${U(d)} has .final.bak — an interrupted consecration left the only original here; restore it over final (or remove it if the current final is known good), then re-run consecrate`)
    }
    if (consecrated !== '') {
      nConsec++
      if (!reviewExists) {
        prob('GATE-NO-REVIEW', M`${U(d)} has ${consecrated} but no review.md — the fidelity gate has no record of ever running on it. Run review before consecrating`)
      } else if (!review.readable) {
        // REVIEW-UNREADABLE above is the complete diagnosis. Do not also call the empty fallback
        // model a missing heading: unreadable and readable-but-absent are different states.
      } else if (review.headingCount(review.gateName) === 0) {
        // A heading the reader cannot find returns nothing both when the section is EMPTY (good) and
        // when the title does not match — the gate read the second as the first. A suffix, trailing
        // colon, numbering prefix, NBSP or indent each did it. Absence of a readable heading is now
        // the same failure as absence of the file: silence, not a pass.
        prob('GATE-NO-HEADING', M`${U(d)} has ${consecrated} but no 'Fidelity violations' heading the gate can read in review.md — the section title must match exactly (any heading level, no suffix, no numbering, no trailing space). A title the reader cannot find is silence, not a pass`)
      } else {
        nGated++
        // The FIRST counted entry is named, or a line the writer did not think of as an entry blocks
        // the document with no thread back to the line that did it.
        for (const entry of review.gateBlocking) {
          const line = entry.text
          prob('GATE-OPEN', M`${U(d)} has ${consecrated} but review.md 'Fidelity violations' is non-empty → consecrated through an open gate. First entry the gate sees: '${line}'. Repair each violation by its kind (refine), re-run review until the section is empty — or remove ${consecrated} until the gate is clean; a violation is never edited away in review.md itself`)
          break
        }
      }
    }
    // Hoisted OUT of the consecrated guard (v0.3.3): structural seal invariants hold for ANY review —
    // a draft-stage partial tuple or a marker next to a seal is the same tamper shape one
    // consecration earlier. Byte/context ENFORCEMENT and the seal counts stay next to a consecrated
    // output, where the gate's verdict actually ships.
    if (isFileAt(rev)) {
      const rk = fmv(rev, 'reviewed_kind')
      const rdg = fmv(rev, 'reviewed_digest').replace(/^sha256:/, '')
      const rcx = fmv(rev, 'review_context_digest').replace(/^sha256:/, '')
      const mkr = fmv(rev, 'review_legacy')
      if (rdg !== '') {
        if (consecrated !== '') {
          nRseal++
          if (artifactDigest(docFinalPath(m, d)) !== rdg) {
            prob('GATE-FINAL-DIGEST', M`${U(d)} ${consecrated} is not the bytes the clean review reviewed (reviewed_digest mismatch) — something changed after the seal; re-review, then re-consecrate. Nobody reviewed the bytes that are about to ship`)
          }
        }
        if (rcx === '') {
          prob('GATE-UNSEALED', M`${U(d)} review carries reviewed_digest but no review_context_digest — a partial seal reads as tampering, not history (a genuine v1 record migrates as review_legacy instead); re-run seal-review after a clean round`)
        } else if (consecrated !== '' && contextDigest(m, d) !== rcx) {
          prob('GATE-CONTEXT-CHANGED', M`${U(d)} review context changed after the seal (a cited truth, its source material, config or schema moved) — the clean review no longer describes this mine; re-review`)
        }
        if (rk === '') {
          prob('GATE-UNSEALED', M`${U(d)} review carries reviewed_digest but no reviewed_kind — the seal is a tuple (kind + digest + context, all or none) and a missing member reads as tampering; re-run seal-review after a clean round`)
        } else if (!inList(rk, sch('review.enum.reviewed_kind'))) {
          prob('GATE-UNSEALED', M`${U(d)} review reviewed_kind '${rk}' is not draft|final — a seal validate cannot interpret certifies nothing; re-run seal-review after a clean round`)
        }
        if (mkr !== '') prob('GATE-SEAL-MARKER', M`${U(d)} review carries BOTH a seal and the migration marker review_legacy — the marker means 'v1 history, digest-less by definition' and a sealed review is neither; seal-review removes the marker when a real round seals, so coexistence is a hand-added marker parked to demote this review to legacy once the seal is stripped. Remove review_legacy (the seal is the binding record)`)
      } else if (rk !== '' || rcx !== '') {
        // Seal fields WITHOUT the digest: the other half of the partial-tuple hole. Stray members
        // block — and the marker does not rescue them, or a partial seal plus a marker would
        // demote to legacy. (The v1 dual-reader tolerance left with the version gate: a v1 mine
        // never reaches this pass now.)
        prob('GATE-UNSEALED', M`${U(d)} review carries seal field(s) without reviewed_digest — a partial seal reads as tampering, not history; re-run seal-review after a clean round (the seal is a tuple: kind + digest + context, all or none)`)
      } else if (consecrated === '') {
        // No seal fields, no final: an unsealed draft-stage review is the normal mid-flow state.
      } else if (mkr !== '') {
        // The one legitimate digest-less state left: a review carrying the migration's audit marker
        // (v1 history that rode v1→v2→v3). Tamper strips seals but leaves no marker.
        nRlegacy++
      } else {
        // THE review-seal bypass (v0.3.1): an unsealed review next to a final is not legacy —
        // review_legacy is the only legacy there is, and this review carries no marker.
        prob('GATE-UNSEALED', M`${U(d)} ${consecrated} stands next to an UNSEALED review — run seal-review after the clean round; deleting the seal fields must never reopen the gate (genuine v1 history reads as legacy-unbound via review_legacy instead)`)
      }
    }
  }

  // --- schema 4: the document gate reads the facts' CURRENT eligibility -----------------------------
  // plan §9.5 and discussion §10: required_truths must each exist and be usable at the document's
  // authority; a consecrated final may rest only on usable facts and must cite every required one.
  // Eligibility is judged here, from the current files, every time — never frozen into a digest.
  if (v4) {
    if (model === null) model = openModel(m)
    for (const d of docIds(m)) {
      const ids = docTruthIds(m, d)
      const auth = docAuthority(m, d)
      const final = docFinalPath(m, d)
      for (const t of ids.required) {
        const a = /^t[0-9]{3,}$/.test(t) ? model.assess(t) : { exists: false }
        if (!a.exists) { prob('PLAN-REQUIRED-MISSING', U(`documents/${d}/plan.md  required_truths names ${t}, which does not exist — a required fact that was removed is a gap in this document, not a requirement met`)); continue }
        const el = eligibility(a, auth)
        if (!el.ok) prob('PLAN-REQUIRED-INELIGIBLE', U(`documents/${d}/plan.md  required truth ${t} is not usable at authority ${auth} (${el.blockers.join(', ')}) — resolve that state, or re-plan; a required fact is never skipped because it became unusable`))
        if (final !== null && !ids.cited.includes(t)) prob('PLAN-REQUIRED-UNCITED', U(`documents/${d}/plan.md  required truth ${t} is not among the final's cited_truths — the consecrated document leaves out a fact its plan made mandatory`))
      }
      // section `must:` ↔ required_truths (plan §9.5): every specific fact a section names must be in
      // required_truths — the list the gate, the digest and propagation read — and is checked like one
      {
        const req = ids.required
        const dupReq = req.filter((t, i) => req.indexOf(t) !== i)
        if (dupReq.length) prob('PLAN-REQUIRED-DUP', U(`documents/${d}/plan.md  required_truths names ${[...new Set(dupReq)].join(' ')} more than once`))
        const notes = planMusts(m, d)
        for (const s of notes) for (const k of s.dupFields) prob('PLAN-NOTE-FIELD-DUP', U(`documents/${d}/plan.md:${s.line}  §${s.section} the section note writes '${k}:' more than once — which one the section means is not known; keep one`))
        const musts = notes.filter(s => s.must)
        const named = new Set()
        for (const s of musts) {
          for (const x of s.bad) prob('PLAN-MUST-NOT-ID', U(`documents/${d}/plan.md:${s.line}  §${s.section} must: '${x}' is not a truth id (tNNN)`))
          for (const x of s.dup) prob('PLAN-MUST-DUP', U(`documents/${d}/plan.md:${s.line}  §${s.section} must: names ${x} twice`))
          for (const t of s.ids) {
            named.add(t)
            if (!req.includes(t)) { prob('PLAN-MUST-NOT-REQUIRED', U(`documents/${d}/plan.md:${s.line}  §${s.section} must: names ${t}, which required_truths does not — the gate, the digest and propagation read required_truths; add it there`)); continue }
            const a = /^t[0-9]{3,}$/.test(t) ? model.assess(t) : { exists: false }
            if (a.exists && s.tags.length && !a.card.tags.some(x => s.tags.includes(x))) warn('PLAN-MUST-OUT-OF-SCOPE', U(`documents/${d}/plan.md:${s.line}  §${s.section} must: ${t} carries none of the section's tags (${s.tags.join(', ')}) — a fact outside the section's range; check the tags or the section`))
          }
        }
        if (musts.length) for (const t of req) if (!named.has(t)) warn('PLAN-REQUIRED-NO-SECTION', U(`documents/${d}/plan.md  required truth ${t} is named by no section's must: — say which section carries it`))
      }
      if (final !== null) {
        for (const t of ids.cited) {
          const a = /^t[0-9]{3,}$/.test(t) ? model.assess(t) : { exists: false }
          if (!a.exists) continue   // a cited id with no card is the gate's `unsupported`; seals catch the move
          const el = eligibility(a, auth)
          if (!el.ok) prob('DOC-GROUND-INELIGIBLE', U(`documents/${d}  the final cites ${t}, which is not usable at authority ${auth} now (${el.blockers.join(', ')}) — a consecrated document may rest only on current, settled, soundly grounded facts`))
        }
      }
    }
  }

  // --- completeness warranty wiring (WD-COR-004) ---
  // `fidelity.completeness: required` turns the OPEN gap register into a gate input. The default
  // (off) keeps fill-or-accept non-blocking. required + a consecrated output + (no register at all |
  // open entries) = fail — a warranty nobody ran is not a warranty, the same rule as the gate's own
  // record. Accepted entries are decisions and never block.
  const gapsPath = `${m.root}/gaps.md`
  // The register's SECTION NAMES come from the schema (`gaps.sections`), which declared them all
  // along while this block spelled 'Open'/'Accepted' by hand — the declared-but-unread class, one
  // level up from the kind enum that had it (review #6, measured: a schema saying Pending|Waived
  // still PASSED a '# Open'/'# Accepted' file and BLOCKED a '# Pending'/'# Waived' one — the exact
  // inversion of what the declaration promises). Order is contract: open first, accepted second.
  const gapContract = gapRegisterContract(schB)
  const [secOpen = '', secAcc = ''] = gapContract.sectionNames
  if (nConsec > 0 && (cfgB.flat.get('completeness') ?? '') === 'required') {
    if (!existsAt(gapsPath)) {
      prob('COMP-NO-REGISTER', U("completeness is 'required' and a consecrated output exists, but there is no gaps.md — the completeness register never ran. Run the weavedoc-gaps skill (fill-or-accept) before consecrating, or set fidelity.completeness: off to drop the warranty"))
    } else if (!isFileAt(gapsPath)) {
      prob('COMP-MALFORMED', U("completeness is 'required' but gaps.md exists and is not a readable file — its register state is unknown, not empty. Fix the path (for example, a directory wearing the filename) before relying on the warranty"))
    } else if (!gapContract.valid) {
      // A roster value that cannot name the two sections cannot judge a register against them —
      // and two IDENTICAL members (cold review) cannot tell the open section from the accepted
      // one, so a one-section file would count as a complete register.
      prob('SCHEMA-UNREADABLE', M`schema cannot define the gaps register: ${gapContract.error} — sections='${sch('gaps.sections')}', kinds='${sch('gaps.enum.kind')}'; both role views are disabled rather than guessed`)
    } else {
      const kindEnum = sch('gaps.enum.kind')
      // One lexical scan owns comment/fence precedence, headings, sections, records and stray
      // bullets.  No erased intermediate string is reparsed, so it cannot manufacture a heading or
      // fence opener that was not present in the source.
      const register = parseGapText(readOr(gapsPath), gapContract)
      if (register.document.commentOpen) {
        prob('COMP-MALFORMED', U("completeness is 'required' but gaps.md ends inside an unterminated '<!--' — everything after it is invisible to the counter, so gaps behind it would read as zero; close the comment"))
      }
      if (register.document.fenceOpen) {
        prob('COMP-MALFORMED', U("completeness is 'required' but gaps.md ends inside an unterminated code fence — everything after it is invisible to the register checks, so entries behind it would count as nothing; close the fence"))
      }
      const gopen = register.headingCounts.open
      const gacc = register.headingCounts.accepted
      if (gopen === 0) {
        // A register with no readable open section is a register that never ran, wearing a filename.
        prob('COMP-MALFORMED', M`completeness is 'required' but gaps.md has no readable '# ${secOpen}' section — the register format is '# ${secOpen}' / '# ${secAcc}' (schema gaps.sections; weavedoc-gaps writes it); a file without them proves nothing and blocks like a missing one`)
      } else if (gacc === 0) {
        prob('COMP-MALFORMED', M`completeness is 'required' but gaps.md has no readable '# ${secAcc}' section — the register format is '# ${secOpen}' / '# ${secAcc}' (schema gaps.sections; weavedoc-gaps writes both); a one-section file blocks like a malformed register`)
      } else if (gopen > 1 || gacc > 1) {
        // A duplicated register section splits the ledger: a single-section counter reads only the
        // first copy, so an empty first section next to a populated second one read as "zero open gaps".
        prob('COMP-MALFORMED', M`completeness is 'required' but gaps.md repeats a register section heading — exactly one '# ${secOpen}' and one '# ${secAcc}'; entries under a duplicated section are invisible to a single-section reader, so the copy blocks like a missing register`)
      } else {
        if (register.stray.length > 0) {
          prob('COMP-MALFORMED', M`completeness is 'required' but gaps.md holds an entry outside '# ${secOpen}' and '# ${secAcc}': '${register.stray[0].raw}' — the register is those two sections (schema gaps.sections), and a gap filed anywhere else is counted by nobody while looking exactly like one that was`)
        }

        const first = (model, code) => model.diagnostics.find(d => d.code === code)
        for (const [sec, model] of [[secOpen, register.open], [secAcc, register.accepted]]) {
          const unclosed = first(model, 'unclosed-kind')
          if (unclosed !== undefined) prob('COMP-MALFORMED', M`completeness is 'required' but gaps.md '# ${sec}' holds an entry whose kind bracket never closes: '${unclosed.raw}' — an entry opens with '[<kind>]' and the ']' is part of it; an unclosed opener names no kind at all`)

          const unusable = model.diagnostics.find(d => ['missing-kind', 'blank-kind', 'placeholder-kind', 'unknown-kind'].includes(d.code))
          if (unusable !== undefined) {
            const entry = model.entries.find(e => e.source.id === unusable.source.id)
            const slot = entry.slots.kind
            if (slot.type === 'missing' || slot.type === 'blank') prob('COMP-MALFORMED', M`completeness is 'required' but gaps.md '# ${sec}' holds an entry with no '[<kind>]' slot at all — entries open with exactly one kind from ${kindEnum} (schema gaps.enum.kind); a gap without a kind cannot be routed, and an ACCEPTED one is a decision about nothing nameable`)
            else prob('COMP-MALFORMED', M`completeness is 'required' but gaps.md '# ${sec}' holds an entry whose kind '[${slot.value}]' is not in the vocabulary — the enum is ${kindEnum}, matched exactly and one at a time (schema gaps.enum.kind); a kind outside it is usually a typo, and a typo'd ACCEPTED entry is a decision nobody made`)
          }

          const double = first(model, 'double-kind')
          if (double !== undefined) {
            const entry = model.entries.find(e => e.source.id === double.source.id)
            prob('COMP-MALFORMED', M`completeness is 'required' but gaps.md '# ${sec}' holds an entry carrying TWO kind brackets [${entry.slots.kind.value}] [${double.value}] — one '[<kind>]' per entry; an entry with two routable kinds cannot be routed (a second bracket that is not a kind word is ordinary body text)`)
          }
        }

        if (register.accepted.badLine !== null) {
          prob('COMP-MALFORMED', M`completeness is 'required' but gaps.md '# ${secAcc}' holds a line the register grammar cannot read: '${register.accepted.badLine.raw}' — the same grammar as '# ${secOpen}': entries are '- ' bullets and an indented line is a continuation ONLY under one. An accepted gap is a DECISION, so prose the counter cannot attribute to an entry is a decision nobody can point at`)
        }
        const nopen = register.open.entries.filter(e => e.countsAsGap).length
        if (register.open.badLine !== null) {
          prob('COMP-MALFORMED', M`completeness is 'required' but gaps.md '# ${secOpen}' holds a line the register grammar cannot read: '${register.open.badLine.raw}' — entries are '- [<kind>] …' bullets; an indented line is a continuation ONLY under a bullet, and prose anywhere is a gap no counter sees, so it blocks like a malformed register`)
        } else if (nopen > 0) {
          prob('COMP-OPEN-GAPS', M`completeness is 'required' but gaps.md holds ${nopen} open gap(s) next to a consecrated output — fill each (question → user-answer material → map) or move it to Accepted with a reason; under 'required' an open gap is a violation, not a note`)
        }
      }
    }
  }

  // --- truths/verify.md frontmatter + sections ---
  // ABSENCE is not blocked, unlike catalog.md: `verify` is on-demand, so a never-verified mine has
  // no verify.md legitimately. `status` reports the absence instead.
  const vmd = join(m.truths, 'verify.md')
  // The same absent-vs-unreadable split as the sidecar, found by sweeping the class rather than
  // waiting for the next review (v0.5.1): verify.md's ABSENCE is legal, so a directory wearing its
  // name used to fold into "never verified" and validate stayed green over a file it could not
  // read. (A chmod-unreadable verify.md already blocks — the empty read fails FM-MISSING — so the
  // directory spelling was the one silent shape.)
  if (existsAt(vmd) && !isFileAt(vmd)) {
    prob('VERIFY-SECTION', U('truths/verify.md exists but is not a readable file (a directory wearing its name) — its records are in an unknown state, which is not the same as never-verified; fix the path first'))
  }
  if (isFileAt(vmd)) {
    // not-run is the one state with no run behind it (a ruling recorded before the first verify):
    // round 0 and an empty verified_at are REQUIRED there and accepted nowhere else, so no other
    // state's conditions move.
    const notRun = fmv(vmd, 'status') === 'not-run'
    if (notRun) {
      if (fmv(vmd, 'round') !== '0') prob('VERIFY-NOTRUN', M`truths/verify.md  status not-run with round '${fmv(vmd, 'round')}' — a file no verify has opened is round 0`)
      if (fmv(vmd, 'verified_at') !== '') prob('VERIFY-NOTRUN', M`truths/verify.md  status not-run with verified_at '${fmv(vmd, 'verified_at')}' — nothing was verified, so no date may stand there`)
      const vu = readVerifiedUnits(vmd, verifiedUnitsContract(m.sch))
      if (vu.readable && vu.coveredIds.length > 0) prob('VERIFY-NOTRUN', M`truths/verify.md  status not-run but ## Verified units covers ${vu.coveredIds.length} unit(s) — a verified unit means a verify ran`)
    }
    for (const k of pipes(sch('verify.fm.required'))) {
      const v = fmv(vmd, k)
      if (notRun && (k === 'verified_at' || k === 'round')) continue
      if (v === '') { prob('FM-MISSING', M`truths/verify.md  frontmatter '${k}' missing`); continue }
      if (k === 'verified_at' && !isDate(v)) prob('DATE-INVALID', M`truths/verify.md  verified_at '${v}' is not a date (YYYY-MM-DD, zero-padded, real month and day) — a field the format calls a date and nobody reads as one is a field that can say anything`)
    }
    const vst = fmv(vmd, 'status')
    if (vst !== '' && !inList(vst, sch('verify.fm.enum.status'))) prob('VERIFY-ENUM', M`truths/verify.md  status '${vst}' invalid → use ${sch('verify.fm.enum.status')}`)
    // Either heading level, read from the shared scanner — a section living only in a comment
    // satisfies a raw grep but is unreadable, and so does one living only
    // inside a code fence: measured (external review, v0.5.21) by replacing the real
    // `## Human queue` with a fenced copy, which left the mine with no queue at all and validate
    // green. The same document model the Human-queue walk uses, so "is this section
    // here" and "what is in it" cannot answer differently. Emission keeps the DECLARED order.
    const verifyContract = verifiedUnitsContract(m.sch)
    if (!verifyContract.valid) {
      prob('SCHEMA-VERIFY-SECTIONS', M`.weavedoc/schema  invalid verification-section contract: ${verifyContract.error}`)
    } else {
      const want = new Set(verifyContract.boundaries)
      for (const h of hqModel(vmd).document.headings) if (h.level === 1 || h.level === 2) want.delete(h.name)
      for (const k of verifyContract.boundaries) {
        if (want.has(k)) prob('VERIFY-SECTION', M`truths/verify.md  required section '${k}' missing (verify.sections)`)
      }
    }
    // [displaced]/[released] lines carry a ruling's CURRENT effect; one that does not parse would be
    // read by nobody, and the rejected span would answer again — so it blocks, like a bad ledger row.
    const eff = loadEffects(m)
    for (const x of eff.malformed) prob('ADJ-EFFECT-MALFORMED', M`truths/verify.md:${x.line}  a [displaced]/[released] line that does not parse — only 'weavedoc displace' writes these; restore its spelling from Git`)
    // the judged pairs (schema 4 relations), read by the same structural reader the current-truth
    // packets use: a line they cannot read refuses every answer, so validate names it (P3 re-review R4)
    if (isV4(m)) {
      const adj = adjudicationLines(m)
      for (const n of adj.relOutside ?? []) prob('ADJ-RELATION-MALFORMED', M`truths/verify.md:${n}  a [record]/[bind]/[scoped] line outside every '## Adjudications' section — a pair no reader applies; search, list and pull refuse until it is back under that heading (an example belongs in a closed comment or a fence)`)
      for (const x of parseRelationLines(adj.lines).malformed) prob('ADJ-RELATION-MALFORMED', M`truths/verify.md:${x.line}  a [record]/[bind]/[scoped] line that does not parse — ${U(x.why)}; only 'weavedoc adjudicate' writes these, so restore its spelling from Git; search, list and pull refuse until then`)
    }
    for (const n of eff.outside) prob('ADJ-EFFECT-MALFORMED', M`truths/verify.md:${n}  a [displaced]/[released] line outside every '## Adjudications' section — no reader applies it, so no fragment of this mine answers until it is back under that heading`)
    for (const d of eff.pending) warn('DISPLACED-PENDING', M`truths/verify.md:${d.line}  displacement ${d.key} on ${d.material} is pending (${d.reason}) — that section answers nothing until 'weavedoc displace' rebinds or releases it with the user's words`)
  }

  // --- Human queue state and ownership tags (truths/verify.md AND documents/*/review.md) ---
  // Both carry a Human queue; checking only verify.md let a semantic dismissal parked on the
  // document side vanish from validate, status and audit alike.
  for (const hqf of hqFiles(m)) {
    // AN UNTERMINATED FENCE BLANKS EVERYTHING AFTER IT (external review, v0.5.21). The queue is
    // read through the shared lexical scanner, which stops a fenced example from counting — and
    // an opener nobody closed makes every entry below it invisible to
    // the ownership check, to the counter and to the listing at once. gaps.md blocks on the same
    // shape; so does an unterminated '<!--' next to a review. Named, not absorbed.
    const model = hqModel(hqf)
    if (model.document.fenceOpen && hqf === vmd) {
      prob('HQ-UNTERMINATED-FENCE', M`${U(hqf.startsWith(`${m.root}/`) ? hqf.slice(m.root.length + 1) : hqf)} ends inside an unterminated code fence — everything after it is blanked before any check reads it, so Human queue entries below would ship unseen. Close the fence`)
    }
    // review.md already has the stronger REVIEW-UNTERMINATED-COMMENT gate above.  verify.md did
    // not; its Human queue could disappear behind a forgotten opener while validate stayed green.
    if (model.document.commentOpen && hqf === vmd) {
      prob('HQ-UNTERMINATED-COMMENT', M`${U(hqf.startsWith(`${m.root}/`) ? hqf.slice(m.root.length + 1) : hqf)} ends inside an unterminated '<!--' — everything after it is hidden from the Human queue reader. Close the comment`)
    }
    if (model.document.frontmatter.state === 'open' && hqf === vmd) {
      prob('HQ-UNTERMINATED-FRONTMATTER', M`${U(hqf.startsWith(`${m.root}/`) ? hqf.slice(m.root.length + 1) : hqf)} ends inside unterminated frontmatter — its Human queue is parsed as metadata and would be invisible. Add the closing '---'`)
    }
    checkHqTags(m, prob, hqf, model, sch('humanqueue.enum.state'))
  }

  // --- config enums ---
  const cfl = k => cfgB.flat.get(k) ?? ''
  const cse = k => cfgB.sect.get(k) ?? ''
  for (const [k, sk, label] of [['completeness', 'config.enum.completeness', 'fidelity.completeness'],
    ['detection', 'config.enum.detection', 'conflicts.detection']]) {
    const v = cfl(k)
    if (v !== '' && !inList(v, sch(sk))) prob('CFG-ENUM', M`config ${label} '${v}' invalid`)
  }

  // authority — WHO decides, not how hard we check. ONLY an unfamiliar value is named; ABSENCE IS
  // LEGAL and reads as `standard` — the axis is younger than the mine, and a written value differs
  // from an absent one in the way that matters here: whether anyone chose it. Blocking rather than
  // warning on a wrong value is the other half of the same reasoning: an unrecognised level is not
  // a mine that skipped a knob, it is a mine whose skills would each pick their own reading of a
  // word nothing defines.
  {
    const v = cfl('authority')
    if (v !== '' && !inList(v, sch('config.enum.authority'))) {
      prob('CFG-ENUM', M`config authority '${v}' invalid → one of ${sch('config.enum.authority')} (absent = standard)`)
    }
  }

  // --- full config contract (WD-CFG-001) ---
  // (Version negotiation moved to the TOP of this command — the v3 gate is decisive and judges
  // nothing else about a non-v3 mine, so it cannot live down here after every pass already ran.)
  for (const sect of ['verify', 'review']) {
    let v = cse(`${sect}.strength`)
    if (v !== '' && !inList(v, sch('config.strength.range'))) prob('CFG-RANGE', M`config ${sect}.strength '${v}' invalid → one of ${sch('config.strength.range')}`)
    v = cse(`${sect}.max_rounds`)
    // `0` is rejected here and only here: "exceeded → escalate" needs a ceiling that can be exceeded.
    if (v !== '' && (v === '0' || /[^0-9]/.test(v))) prob('CFG-RANGE', M`config ${sect}.max_rounds '${v}' must be a positive integer — 'exceeded → escalate' needs a ceiling that can be exceeded`)
    v = cse(`${sect}.scale`)
    if (v !== '' && !inList(v, sch('config.enum.scale'))) prob('CFG-ENUM', M`config ${sect}.scale '${v}' invalid → ${sch('config.enum.scale')}`)
    for (const ck of pipes(sch('config.repeat.scales'))) {
      v = cse(`${sect}.${ck}`)
      if (v !== '' && /[^0-9]/.test(v)) prob('CFG-RANGE', M`config ${sect}.repeat.${ck} '${v}' must be a non-negative integer (clean rounds in a row)`)
    }
  }
  // Unknown top-level keys: a NAMED warning, never a failure — extension vs typo is not
  // machine-decidable, but silence would let a typo'd knob read as configured. Over the RAW config,
  // not the parsed one: a key the parser rejects is exactly the sort that needs naming.
  for (const l of splitLines(readOr(m.config))) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*:/.test(l)) continue
    const ck = l.replace(/:[\s\S]*$/, '')
    if (!inList(ck, sch('config.toplevel'))) warn('CFG-UNKNOWN-KEY', M`unknown config key '${ck}' in .weavedoc/config.yaml — known top-level keys: ${sch('config.toplevel')}`)
  }

  // --- harness instruction pointer blocks: OWNED, not merely planted ----------------------------
  // init writes the shipped blocks into CLAUDE.md and AGENTS.md and, until this check, NOTHING ever
  // read it back. Measured on a real mine (a field project, 2026-08-13): `upgrade --apply` moved the
  // schema, the validator, READ.md and 271 cards to v3 while the block kept its v2 parenthetical
  // ("status filtering, as_of, provenance"). Harness instruction files are injected into EVERY
  // session BEFORE any file is opened: the stale line PRIMES. One session read READ.md first
  // as instructed, reported the v2 protocol as though quoting it, cited a `status:` field the mine
  // does not have, and offered the user options built on that model — which is how a wrong model
  // stops being wrong-and-harmless and becomes a decision the user appears to have authorised.
  //
  // So each block has an owner: the BUNDLE. The two templates are byte-identical by contract, this
  // is the tripwire, and the repair is re-running weavedoc-init (its reconfigure path re-ensures
  // both blocks). A WARNING and never a problem — a stale pointer is not a mine-integrity
  // failure and must not block a ship — and it fires ONLY when a marker is actually present: a
  // project that never planted a block has no block to be stale, and validate does not lecture it.
  // CRLF-NORMALISED on both sides. A consumer project is usually its own git repository, and on
  // Windows `core.autocrlf=true` hands the instruction file back with CRLF while the template is LF
  // (.weavedoc/.gitattributes pins it) — a byte tripwire that fires on the line ending would cry
  // wolf on every Windows clone until nobody read it any more.
  {
    const BEGIN = '<!-- weavedoc:begin -->'
    const END = '<!-- weavedoc:end -->'
    const lf = s => s.split('\r\n').join('\n').replace(/\n+$/, '')
    // Keep literal warn call sites for the diagnostic-table census: dynamic code construction
    // would make a live diagnostic look orphaned even though the runtime can emit it.
    const pointerWarn = (code, message) => {
      if (code === 'CLAUDE-BLOCK-NOTEMPLATE') warn('CLAUDE-BLOCK-NOTEMPLATE', message)
      else if (code === 'CLAUDE-BLOCK-STALE') warn('CLAUDE-BLOCK-STALE', message)
      else if (code === 'AGENTS-BLOCK-NOTEMPLATE') warn('AGENTS-BLOCK-NOTEMPLATE', message)
      else if (code === 'AGENTS-BLOCK-STALE') warn('AGENTS-BLOCK-STALE', message)
    }
    for (const { docRel, tplRel, code } of [
      { docRel: 'CLAUDE.md', tplRel: '.weavedoc/templates/claude-block.md', code: 'CLAUDE-BLOCK' },
      { docRel: 'AGENTS.md', tplRel: '.weavedoc/templates/agents-block.md', code: 'AGENTS-BLOCK' }
    ]) {
      const doc = readOr(join(m.root, docRel))
      const b = doc.indexOf(BEGIN)
      const e = doc.indexOf(END)
      if (b >= 0 || e >= 0) {
        const tpl = lf(readOr(join(m.root, tplRel)))
        if (tpl === '') {
          // The comparison's other half is missing, so the comparison did not happen. Said out
          // loud: zero checks and no output is indistinguishable from a pass.
          pointerWarn(`${code}-NOTEMPLATE`, M`${docRel} carries the weavedoc marker block but ${tplRel} is missing or empty — the block could NOT be compared against the bundle's, so nothing here says it is current. Restore the runtime bundle`)
        } else if (b < 0 || e < b) {
          // Three shapes, named apart: a begin with no end leaves the region UNBOUNDED, which reads
          // nothing like "the end marker is early" — and a repair starts from what is actually wrong.
          const why = b < 0 ? 'no begin marker' : (e < 0 ? 'no end marker' : 'end marker before begin')
          pointerWarn(`${code}-STALE`, M`${docRel}'s weavedoc marker pair is broken (${why}) — the marked region cannot be read, so it is not the block the bundle ships. Re-run weavedoc-init (reconfigure) to rewrite it from ${tplRel}`)
        } else if (doc.indexOf(BEGIN, b + 1) >= 0) {
          // A SECOND block is the same hole this check exists to close, one level down: init rewrites
          // the FIRST marked region, so a duplicate below it is a pointer no repair reaches.
          pointerWarn(`${code}-STALE`, M`${docRel} carries more than one weavedoc marker block — the block is idempotent and must appear exactly once. A rewrite reaches only the first, so a second copy is a pointer nothing updates: delete the extras, then re-run weavedoc-init (reconfigure)`)
        } else if (lf(doc.slice(b, e + END.length)) !== tpl) {
          pointerWarn(`${code}-STALE`, M`${docRel}'s weavedoc block differs from ${tplRel} — this pointer is injected into every session before any file is read, so an out-of-date one primes readers against the mine's current rules. Re-run weavedoc-init (reconfigure) to rewrite it; project-specific text belongs outside the markers`)
        }
      }
    }
  }

  // --- the planted hook entries (the skill gate's wiring) -----------------------------------------
  // The pointer block's twin, one layer down. Both are artifacts init PLANTS outside the mine and
  // the bundle only READS back — the runtime's writers do not reach outside the mine, so the repair
  // for either is re-running weavedoc-init, never an automatic rewrite from here. And both are
  // checked for the same reason: nobody has cause to open them. The block is injected into a session
  // before any file is read; the hook entries are executed by the harness without any session
  // reading them at all, so a stale pair enforces the previous release's write rules, or none.
  //
  // A WARNING, and SILENT when nothing is planted: a project that never wired the gate has no
  // entries to be stale, and validate does not lecture it. Same judgment as CLAUDE-BLOCK-STALE —
  // this is not a mine-integrity failure and must not block a ship.
  //
  // STRUCTURAL COMPARE, NOT BYTES. settings.json belongs to the project: its own editors reformat
  // it, reorder keys, and legitimately carry hooks that are none of ours. So the comparison is over
  // the marker-bearing entries only, as (event, matcher, command-from-the-marker-onward) tuples,
  // order-insensitive. The command PREFIX is environment, not content — an install that had to
  // spell an absolute path is the same wiring — and a tripwire that fired on that would cry wolf
  // until nobody read it. This is the CRLF-normalisation judgment above, transposed.
  {
    const MARK = '.weavedoc/bin/hooks/'
    const hookWarn = (code, message) => {
      if (code === 'HOOKS-NOTEMPLATE') warn('HOOKS-NOTEMPLATE', message)
      else if (code === 'HOOKS-STALE') warn('HOOKS-STALE', message)
      else if (code === 'HOOKS-RELATIVE') warn('HOOKS-RELATIVE', message)
      else if (code === 'CODEX-HOOKS-NOTEMPLATE') warn('CODEX-HOOKS-NOTEMPLATE', message)
      else if (code === 'CODEX-HOOKS-STALE') warn('CODEX-HOOKS-STALE', message)
      else if (code === 'CODEX-HOOKS-RELATIVE') warn('CODEX-HOOKS-RELATIVE', message)
    }
    // Entries planted before 0.7.7 spell the script by a BARE relative path (`node
    // .weavedoc/bin/hooks/gate.mjs`). Their tails are current — the prefix is environment — and they
    // work on this checkout and in any git worktree that carries its own .weavedoc/, because the
    // scripts read WEAVEDOC_ROOT themselves. A worktree that carries none (a repository that does not
    // track .weavedoc/) cannot reach the script at all, and a gate that cannot start fails open
    // without a word. Whether this repository tracks .weavedoc/ is not this checker's to see, so the
    // replant is NAMED rather than inferred: a notice, never a block. A prefix that is absolute, or the
    // WEAVEDOC_ROOT one the templates carry, reaches the scripts from anywhere and is not counted.
    const bareRelative = text => {
      const hooks = JSON.parse(text)?.hooks
      if (hooks === null || typeof hooks !== 'object') return 0
      let n = 0
      for (const arr of Object.values(hooks)) {
        if (!Array.isArray(arr)) continue
        for (const group of arr) {
          for (const h of (Array.isArray(group?.hooks) ? group.hooks : [])) {
            const cmd = typeof h?.command === 'string' ? h.command : ''
            const at = cmd.indexOf(MARK)
            if (at < 0) continue
            const pre = cmd.slice(0, at)
            if (pre.includes('WEAVEDOC_ROOT')) continue
            // The path token in front of the marker: what follows the last blank or quote.
            const tok = pre.slice(Math.max(...[' ', '\t', '"', "'"].map(c => pre.lastIndexOf(c))) + 1)
            if (tok === '' || tok === './' || tok === '.\\') n++
          }
        }
      }
      return n
    }
    // Marker-bearing tuples out of one settings-shaped object. A tail is taken from the marker on,
    // so an absolute and a project-relative prefix are the same wiring; trailing arguments remain.
    const tuples = text => {
      const hooks = JSON.parse(text)?.hooks
      if (hooks === null || typeof hooks !== 'object') return []
      const out = []
      for (const [event, arr] of Object.entries(hooks)) {
        if (!Array.isArray(arr)) continue
        for (const group of arr) {
          for (const h of (Array.isArray(group?.hooks) ? group.hooks : [])) {
            const cmd = typeof h?.command === 'string' ? h.command : ''
            const at = cmd.indexOf(MARK)
            if (at >= 0) {
              let tail = cmd.slice(at)
              for (const q of ['"', "'"]) {
                if ((cmd.slice(0, at).split(q).length - 1) % 2 === 1) tail = tail.replace(q, '')
              }
              out.push(JSON.stringify([event, group?.matcher ?? '', tail]))
            }
          }
        }
      }
      return out.sort()
    }
    for (const { settingsRel, tplRel, missingCode, staleCode, relCode } of [
      { settingsRel: '.claude/settings.json', tplRel: '.weavedoc/templates/hooks.json', missingCode: 'HOOKS-NOTEMPLATE', staleCode: 'HOOKS-STALE', relCode: 'HOOKS-RELATIVE' },
      { settingsRel: '.codex/hooks.json', tplRel: '.weavedoc/templates/codex-hooks.json', missingCode: 'CODEX-HOOKS-NOTEMPLATE', staleCode: 'CODEX-HOOKS-STALE', relCode: 'CODEX-HOOKS-RELATIVE' }
    ]) {
      const raw = readOr(join(m.root, settingsRel))
      if (raw.includes(MARK)) {
        let want = null
        try { want = tuples(readOr(join(m.root, tplRel))) } catch { want = null }
        if (want === null || want.length === 0) {
          // A check that could not run must never read as a pass — the same rule the pointer block's
          // NOTEMPLATE branch states one section up.
          hookWarn(missingCode, M`${settingsRel} carries weavedoc hook entries (marker '${MARK}') but ${tplRel} is missing, unreadable, or names none — the planted entries could NOT be compared against the bundle's, so nothing here says they are current. Restore the runtime bundle`)
        } else {
          let have = null
          try { have = tuples(raw) } catch { have = null }
          if (have === null) {
            hookWarn(staleCode, M`${settingsRel} holds the weavedoc hook marker but the file does not parse as JSON — whatever state the entries are in, it is not the planted one, and a harness reading this file may be loading no hooks at all. Re-run weavedoc-init (reconfigure) to replant them from ${tplRel}`)
          } else if (have.length !== want.length || have.some((t, i) => t !== want[i])) {
            // U() on the separator too: M passes interpolated values through untouched.
            const shown = have.length === 0 ? '(none readable)' : have.join(U(' · '))
            hookWarn(staleCode, M`${settingsRel}'s weavedoc hook entries differ from ${tplRel} — found: ${shown}. The gate and the lease are how a session learns which skill owns a path, so a stale or half-planted pair enforces the previous release's rules, or none at all. Re-run weavedoc-init (reconfigure); entries without the marker are the project's own and are never compared`)
          } else {
            const n = bareRelative(raw)
            if (n > 0) hookWarn(relCode, M`${settingsRel} plants ${String(n)} weavedoc hook entr${n === 1 ? 'y' : 'ies'} by a bare relative path ('node .weavedoc/bin/hooks/…', the spelling before 0.7.7) — that spelling runs on this checkout and in any git worktree that carries its own .weavedoc/, but a worktree WITHOUT one (a repository that does not track .weavedoc/) cannot reach the scripts, and its write gate then fails open without a word. Re-run weavedoc-init (reconfigure) to replant them with the WEAVEDOC_ROOT prefix`)
          }
        }
      }
    }
  }

  // --- accounting, printed on both outcomes and BEFORE the verdict, so the verdict is never read
  // --- without it.
  // The truth FILE count comes from disk, not from the truths pass: that pass never opens a file it
  // reads no record from, so a zero-byte truth would vanish from the denominator instead of showing
  // up as unchecked. Same expression census uses, so the two commands cannot disagree.
  const nTruth = globbed.length
  // "NOT checked" fires on never-checked only, not on anything short of the file count. (The v2
  // tombstone bucket left with the status axis — every v3 card is canonical and owes a seal.)
  let nUnchk = nTruth - counts.nsealed - counts.nsealfail
  if (nUnchk < 0) nUnchk = 0
  let sealpart = `${counts.nsealed} sealed`
  if (counts.nsealfail > 0) sealpart += ` · ${counts.nsealfail} seal FAILED`
  if (nUnchk > 0) sealpart += ` ← ${nUnchk} NOT checked`
  const gatenote = nGated < nConsec ? ` ← ${nConsec - nGated} NOT gate-checked` : ''
  if (json) {
    // The machine contract (WD-CLI-002): stdout carries ONLY the JSON object; codes are the stable
    // surface, messages are presentation; exit-code semantics unchanged (0 pass · 1 fail).
    const ver = readOr(`${m.root}/.weavedoc/VERSION`).replace(/\n+$/, '')
    const arr = rs => `[${rs.map(([c, msg]) => `{"code":"${jsonEsc(c)}","message":"${jsonEsc(msg)}"}`).join(',')}]`
    out(Buffer.from(`{"output_schema_version":1,"command":"validate","version":"${jsonEsc(ver)}","schema_version":${m.schemaVer()},"result":"${problems > 0 ? 'fail' : 'pass'}","problems":${problems},` +
        `"examined":{"materials":${nMat},"truths":${nTruth},"sealed":${counts.nsealed},"seal_failed":${counts.nsealfail},"not_checked":${nUnchk},"documents":${nDoc},"consecrated":${nConsec},"gate_checked":${nGated},"review_seals_bound":${nRseal},"review_seals_legacy":${nRlegacy}},` +
        `"diagnostics":${arr(diags)},"warnings":${arr(warns)}}`, 'latin1'))
    return problems > 0 ? 1 : 0
  }
  out(`  examined: materials ${nMat} · truths ${nTruth} (${sealpart}) · documents ${nDoc} (${nConsec} consecrated, ${nGated} gate-checked${gatenote})`)
  // Review seals are counted out loud whenever anything is consecrated: a legacy (digest-less)
  // review next to a final is real history that binds no bytes — visible, never silently equal to a
  // sealed one.
  if (nConsec > 0) out(`  review seals: ${nRseal} digest-bound · ${nRlegacy} legacy-unbound`)
  if (problems === 0) { out('✓ validate: all checks passed'); return 0 }
  out(`✗ validate: ${problems} problem(s)`)
  return 1
}
