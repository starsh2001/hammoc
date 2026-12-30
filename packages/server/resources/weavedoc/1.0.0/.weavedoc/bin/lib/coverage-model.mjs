// truths/coverage.md structural model shared by validate and census, and the mapped/unmapped
// judgment (mappingState, bottom) shared by census and status.
//
// Coverage keeps its historical level-2 grammar (`## mNNN`, `## legacy`): other level-2 headings
// close the current role, while shallower/deeper headings remain prose inside that role. Comments
// and code fences are decided by markdown-scan once, so neither consumer can manufacture a section
// by deleting a comment or count a fenced example as a real mapping.
import { existsSync, readFileSync } from 'node:fs'
import { canonId, listField } from './core.mjs'
import { scanMarkdown } from './markdown-scan.mjs'
import { fm, join, materialIds, truthFiles } from './mine.mjs'
import { evidenceFiles, evidencePath, isV4, parseEvidence } from './truth-model.mjs'

const readOrNull = file => { try { return readFileSync(file).toString('latin1') } catch { return null } }
const visibleLine = line => line.context.startsWith('fence-') ? '' : line.live

export function parseCoverage (document) {
  const materialSections = []
  const legacySections = []
  const otherSections = []
  const events = []
  let current = { role: 'other', materialId: null, lines: [] }

  for (const line of document.lines) {
    const heading = line.heading
    if (heading !== null && heading.level === 2) {
      const material = /^(m[0-9]+)(?:[ \t]|$)/.exec(heading.name)
      if (material !== null) {
        current = { role: 'material', materialId: material[1], heading, lines: [] }
        materialSections.push(current)
      } else if (heading.name === 'legacy') {
        current = { role: 'legacy', materialId: null, heading, lines: [] }
        legacySections.push(current)
      } else {
        current = { role: 'other', materialId: null, heading, lines: [] }
        otherSections.push(current)
      }
      continue
    }

    const text = visibleLine(line)
    const event = {
      source: { id: line.id, line: line.number, start: line.start, end: line.end },
      lineNode: line,
      text,
      role: current.role,
      materialId: current.materialId
    }
    current.lines.push(event)
    events.push(event)
  }

  return {
    document,
    events,
    materialSections,
    legacySections,
    otherSections,
    looseLegacyHeading: document.headings.some(heading => heading.level === 2 && heading.name.toLowerCase() === 'legacy')
  }
}

// A material section's extraction mode — one `- mode: full|selected` line inside the section.
// Absent = full (every section written before the key). Two mode lines, or an unknown word, are
// `bad` and validate names them; the reading then falls back to full, the stronger claim map made.
const MODE_LINE = /^[ 	]*-[ 	]*mode[ 	]*:[ 	]*(.*?)[ 	]*$/
export function coverageModeOf (section) {
  const found = []; const bad = []
  for (const event of section.lines) {
    const r = MODE_LINE.exec(event.text)
    if (!r) continue
    if (r[1] !== 'full' && r[1] !== 'selected') bad.push({ line: event.source.line, why: `mode '${r[1]}' is not full or selected` })
    else found.push({ line: event.source.line, mode: r[1] })
  }
  if (found.length > 1) bad.push({ line: found[1].line, why: `carries ${found.length} mode lines` })
  return { mode: found.length === 1 && bad.length === 0 ? found[0].mode : 'full', declared: found.length > 0, bad }
}

export function readCoverage (file) {
  const source = readOrNull(file)
  const document = scanMarkdown(source ?? '', { frontmatter: false })
  return { readable: source !== null, ...parseCoverage(document) }
}

// ---- what "mapped" means — ONE judge, read by census and status ----
// The test is this ledger, never card presence: a material is legitimately DONE with zero cards (its
// facts re-grounded to another material, its value rejected by a ruling, every element skipped with
// a reason), and counting cards by `source` sent map back to such materials for nothing (field
// report from a field project, 2026-09-23: census 74/74, five "unmapped" by source count, all five recorded).
// census and status each once carried their own spelling of this; two spellings are two answers
// on the same mine, so both now read this function.
const mstatus = (m, id) => { const f = join(m.materials, id, 'converted.md'); return existsSync(f) ? fm(f, 'status') : '' }
const basisOf = (m, id) => { const f = join(m.materials, id, 'converted.md'); return existsSync(f) && fm(f, 'answer_basis') === 'fragments' ? 'fragments' : 'truths' }

export function mappingState (m) {
  // ONE POPULATION on both sides of the ratio: numerator and denominator both skip retracted
  // materials and both require a real material on disk, or the ratio goes above 1 (validate green,
  // cause false) or reads N/N while a live material holds no record. A section counts only when it
  // HOLDS a record — a bare `## m002` heading is not a record.
  const covPath = join(m.truths, 'coverage.md')
  let nCov = 0; let nLegacy = 0; let nLegparsed = 0; let nLegbullets = 0
  let coverage = null
  const covered = new Set(); const exempt = new Set()
  if (existsSync(covPath)) {
    coverage = readCoverage(covPath)
    const withRecord = coverage.materialSections
      .filter(section => section.lines.some(event => event.text.trim() !== ''))
      .map(section => section.materialId)
    // Section ids are references, so `## m5` and `## m005` are ONE material: canon first, then dedup.
    const seen = new Set()
    for (const cid of withRecord) {
      const c = canonId(cid) || cid
      if (seen.has(c)) continue
      seen.add(c)
      if (!existsSync(join(m.materials, c, 'converted.md'))) continue
      if (mstatus(m, c) === 'retracted') continue
      nCov++
      covered.add(c)
    }
    // `## legacy` lists materials the user ruled exempt. ONLY the id leading each bullet counts (the
    // ruling text is free prose that may mention other ids). nLegparsed counts bullets that PARSED,
    // nLegacy the ones that still subtract — one number cannot carry both, since a
    // skipped-retracted bullet and an all-malformed section would both read 0.
    const legacyLines = coverage.legacySections.flatMap(section => section.lines.map(event => event.text))
    nLegbullets = legacyLines.filter(line => /^[ \t]*- /.test(line)).length
    const legIds = [...new Set(legacyLines
      .map(line => (/^[ \t]*-[ \t]*(m[0-9]+)\b/.exec(line) ?? [])[1])
      .filter(Boolean))].sort()
    for (const lid of legIds) {
      nLegparsed++
      const c = canonId(lid) || lid
      if (!existsSync(join(m.materials, c, 'converted.md'))) continue
      if (mstatus(m, c) === 'retracted') continue
      nLegacy++
      exempt.add(c)
    }
  }

  // The work list behind the ratio. Unknown when the ledger cannot be read to its end — unknown,
  // not empty, so neither consumer may print it as zero. Same population as the ratio's
  // denominator. Cards split the remainder: a material a card cites but the ledger does not name was
  // mapped before coverage existed, so it is a ruling (or a section written from its cards), never
  // extraction — re-mining it duplicates cards. `corroborated_by` cites too: map already read a
  // corroboration-only material, and re-running it only routes the same facts back to corroboration.
  const unknown = coverage !== null && (!coverage.readable || coverage.document.commentOpen || coverage.document.fenceOpen)
  let unmapped = []; let carded = []; let answerable = []
  if (!unknown) {
    const pending = materialIds(m)
      .filter(id => existsSync(join(m.materials, id, 'converted.md')) && mstatus(m, id) !== 'retracted')
      .filter(id => !covered.has(id) && !exempt.has(id))
    const cited = new Set()
    const v4 = isV4(m)
    if (pending.length > 0) {
      for (const f of truthFiles(m)) {
        const v = (fm(f, 'source') || '').trim()
        if (v !== '') cited.add(canonId(v) || v)
        if (!v4) for (const c of listField(fm(f, 'corroborated_by') || '')) cited.add(canonId(c) || c)
      }
      // Schema 4: every material an evidence file grounds on cites it — corroborating and legacy
      // entries included (the v3 `corroborated_by` moved there). An unreadable evidence file names
      // nothing, and validate names the file.
      if (v4) {
        // Only a CURRENT card's evidence cites: an evidence file whose card is gone (a partial write, a
        // hand edit) grounds no fact, so it must not hide a material's debt (Codex P3 re-review R5) —
        // and the files read are then exactly the cards' own, which the current-truth snapshot holds.
        const live = new Set(truthFiles(m).map(f => f.slice(f.lastIndexOf('/') + 1).replace(/\.md$/, '')))
        for (const n of evidenceFiles(m)) {
          if (!/^t[0-9]+\.json$/.test(n)) continue
          if (!live.has(n.replace(/\.json$/, ''))) continue
          let ev = null
          try { ev = parseEvidence(readFileSync(evidencePath(m, n.replace(/\.json$/, '')), 'utf8'), n.replace(/\.json$/, '')) } catch { ev = null }
          if (ev && ev.ok) for (const e of ev.doc.evidence) cited.add(e.material)
        }
      }
    }
    // RAG mode (answer_basis: fragments): a material that answers from its own fragments owes no
    // extraction — a card is made only for what a document or a correction needs (selected map).
    // So it leaves the work list and is listed apart; a truths-basis material stays map's work.
    // Schema 4 ends that answer right (plan §6.1): a material's own lines answer nothing, so an
    // uncarded fragments-basis material is map's work like any other — listed, never hidden.
    unmapped = pending.filter(id => !cited.has(id) && (v4 || basisOf(m, id) === 'truths'))
    answerable = v4 ? [] : pending.filter(id => !cited.has(id) && basisOf(m, id) === 'fragments')
    carded = pending.filter(id => cited.has(id))
  }
  // The two axes the ratio above does not show: what each live material may answer with, and what
  // kind of extraction each coverage record is (absent mode = full).
  const live = materialIds(m).filter(id => existsSync(join(m.materials, id, 'converted.md')) && mstatus(m, id) !== 'retracted')
  const nFragments = live.filter(id => basisOf(m, id) === 'fragments').length
  const selected = []; const full = []
  if (coverage !== null) {
    for (const section of coverage.materialSections) {
      const c = canonId(section.materialId) || section.materialId
      if (!covered.has(c) || selected.includes(c) || full.includes(c)) continue
      ;(coverageModeOf(section).mode === 'selected' ? selected : full).push(c)
    }
  }
  return { coverage, nCov, nLegacy, nLegparsed, nLegbullets, unknown, unmapped, carded, answerable, nLive: live.length, nFragments, selected, full }
}
