// Ref sources — which ref clauses a spec cites (`refs`), the ref/index.md catalog, and the
// source-scope digest the tree gate seals (a structural change that moves a source assignment
// re-takes the tree gate). Plus the Change Log reader (its own file since v0.28.0). What is
// left of the node spec gate's source-evidence packet after the redesign removed that gate.
import { createHash } from 'node:crypto'
import { isAbsolute, relative } from 'node:path'
import { realpathSync, readdirSync, statSync } from 'node:fs'
import {
  fmValue, frontmatterBoundaryProblem, frontmatterLines, markdownStructureLines, splitLines, ID, isNodeId
} from './core.mjs'

const SOURCE_SCOPE_PROTOCOL = 'grovespec-source-scope/v1'

const sha256 = s => createHash('sha256').update(s, 'utf8').digest('hex')

export class SourceEvidenceError extends Error {}

const fail = message => { throw new SourceEvidenceError(message) }
const nfc = s => s.normalize('NFC')
const oneSpace = s => nfc(s).replace(/\s+/gu, ' ').trim()

function normalizeRefFile (raw, at = 'source file') {
  if (typeof raw !== 'string' || raw === '') fail(`${at} must be a non-empty relative path`)
  const file = nfc(raw.replace(/\\/g, '/'))
  if (/[\u0000-\u001f\u007f]/.test(file) || /^[A-Za-z]:/.test(file) || file.startsWith('/') || isAbsolute(file)) {
    fail(`${at} '${raw}' must be relative to paths.ref`)
  }
  const segments = file.split('/')
  if (segments.some(s => s === '' || s === '.' || s === '..')) {
    fail(`${at} '${raw}' contains an empty/current/traversal segment`)
  }
  if (file === 'index.md') fail(`${at} 'index.md' is the live catalog, not a frozen source record`)
  return file
}

function exactChildPath (P, file) {
  let rootReal, projectReal
  try {
    rootReal = realpathSync(P.refDir)
    projectReal = realpathSync(P.root)
  } catch { fail(`cannot resolve configured paths.ref while resolving '${file}'`) }
  const isWithin = (root, child, allowSame = false) => {
    const r = relative(root, child)
    return (allowSame && r === '') || (r !== '' && !isAbsolute(r) && r !== '..' && !r.startsWith('../') && !r.startsWith('..\\'))
  }
  if (!isWithin(projectReal, rootReal)) fail(`configured paths.ref resolves outside the project`)
  let dir = P.refDir
  for (const segment of file.split('/')) {
    let names
    try { names = readdirSync(dir) } catch { fail(`cannot read ref directory while resolving '${file}'`) }
    if (!names.includes(segment)) fail(`ref source '${file}' does not exist with that exact spelling`)
    dir = `${dir}/${segment}`
    let stepReal
    try { stepReal = realpathSync(dir) } catch { fail(`cannot resolve ref source '${file}'`) }
    if (!isWithin(rootReal, stepReal)) fail(`ref source '${file}' resolves outside paths.ref`)
  }
  let fileReal
  try {
    fileReal = realpathSync(dir)
  } catch { fail(`cannot resolve ref source '${file}'`) }
  if (!isWithin(rootReal, fileReal)) {
    fail(`ref source '${file}' resolves outside paths.ref or to paths.ref itself`)
  }
  try {
    if (!statSync(fileReal).isFile()) fail(`ref source '${file}' is not a file`)
  } catch (e) {
    if (e instanceof SourceEvidenceError) throw e
    fail(`cannot stat ref source '${file}'`)
  }
  return dir.replace(/\\/g, '/')
}

// A coordinate is a numbered heading (`4`, `5.4` -- the section under `## 4` / `### 5.4`)
// or a line range (`L636-758`, v0.23.0). Headings alone left any document numbered
// otherwise unciteable: a 105 KB regulation headed by article names (`## Article 8 (...)`)
// was linked by 0 of 41 nodes, and every cold packet carried only the agent's summary of
// it. A ref record is frozen, so its lines never drift; the index Topic column carries the
// meaning.
function parseLocation (raw, at = 'source location') {
  if (typeof raw !== 'string') fail(`${at} must be a numbered heading (4, 5.4) or a line range (L636-758)`)
  const t = nfc(raw.trim())
  if (/^L[0-9]/.test(t)) {
    const m = t.match(/^L([1-9]\d*)[-~\u2013]L?([1-9]\d*)$/)
    const start = m ? Number(m[1]) : NaN; const end = m ? Number(m[2]) : NaN
    if (!m || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start) {
      fail(`${at} '${raw}' must be a line range L<first>-<last> (for example L636-758), first <= last`)
    }
    return { kind: 'lines', number: `L${start}-${end}`, location: `L${start}-${end}`, start, end }
  }
  const v = t.replace(/^\u00a7/, '')
  if (!/^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*))*$/.test(v) ||
      v.split('.').some(part => !Number.isSafeInteger(Number(part)))) {
    fail(`${at} '${raw}' must be canonical numeric segments (for example 4 or 5.4) or a line range (L636-758)`)
  }
  const depth = v.split('.').length + 1
  if (depth > 6) fail(`${at} '${raw}' is deeper than Markdown's six heading levels`)
  return { kind: 'heading', number: v, location: `\u00a7${v}`, depth }
}

function parseScopeToken (raw) {
  if (typeof raw !== 'string') fail('source coordinates must be strings')
  const at = raw.lastIndexOf('@')
  if (at <= 0 || at === raw.length - 1) fail(`source coordinate '${raw}' must be file.md@4 (a dotted heading such as @5.4, or a line range such as @L636-758)`)
  return { file: normalizeRefFile(raw.slice(0, at)), ...parseLocation(raw.slice(at + 1)) }
}

const scopeToken = s => `${s.file}@${s.number}`
const coordOf = row => ({ file: row.file, ...parseLocation(row.location) })

// Within a file: headings first, in numeric order, then line ranges by first line.
function scopeSort (a, b) {
  const f = a.file === b.file ? 0 : (a.file < b.file ? -1 : 1)
  if (f !== 0) return f
  if (a.kind !== b.kind) return a.kind === 'heading' ? -1 : 1
  if (a.kind === 'lines') return a.start - b.start || a.end - b.end
  const aa = a.number.split('.').map(Number); const bb = b.number.split('.').map(Number)
  for (let i = 0; i < Math.max(aa.length, bb.length); i++) {
    if (aa[i] === undefined) return -1
    if (bb[i] === undefined) return 1
    if (aa[i] !== bb[i]) return aa[i] - bb[i]
  }
  return 0
}

export function normalizeScopeArgs (args, { allowEmpty = false } = {}) {
  if (!Array.isArray(args) || (!allowEmpty && args.length === 0)) fail('at least one current ref coordinate is required')
  const parsed = args.map(parseScopeToken).sort(scopeSort)
  const seen = new Set()
  for (let i = 0; i < parsed.length; i++) {
    const s = parsed[i]
    const key = `${s.file}@${s.location}`
    if (seen.has(key)) fail(`duplicate source coordinate '${key}'`)
    seen.add(key)
    for (let j = 0; j < i; j++) {
      const prior = parsed[j]
      if (prior.file !== s.file || prior.kind !== s.kind) continue // a heading beside a range: different kinds, not compared
      const overlap = s.kind === 'lines'
        ? s.start <= prior.end && prior.start <= s.end
        : s.location.startsWith(`${prior.location}.`) || prior.location.startsWith(`${s.location}.`)
      if (overlap) fail(`overlapping source coordinates '${prior.file}@${prior.location}' and '${s.file}@${s.location}'`)
    }
  }
  return parsed
}

function refsField (taskText, at) {
  const boundary = frontmatterBoundaryProblem(taskText)
  if (boundary !== null) fail(`${at}: ${boundary}`)
  const lines = frontmatterLines(taskText)
  const hits = []
  for (let i = 0; i < lines.length; i++) {
    if (/^refs[ \t]*:/.test(lines[i])) hits.push({ line: lines[i], n: i + 2 })
  }
  if (!hits.length) return { present: false, scope: null }
  if (hits.length !== 1) fail(`${at}: frontmatter 'refs' appears ${hits.length} times`)
  const hit = hits[0]
  const m = hit.line.match(/^refs: (\[.*\])$/)
  if (!m) fail(`${at}:${hit.n}: refs must be the canonical flow list 'refs: []' or 'refs: [spec.md@4, spec.md@5.4, rules.md@L636-758]'`)
  const raw = m[1]
  if (raw === '[]') return { present: true, mode: 'explicit', scope: [] }
  const body = raw.slice(1, -1)
  if (body === '' || body.split(', ').some(token => token === '')) {
    fail(`${at}:${hit.n}: refs must be the canonical flow list 'refs: []' or 'refs: [spec.md@4, spec.md@5.4, rules.md@L636-758]'`)
  }
  const tokens = body.split(', ')
  if (tokens.some(token => !/^[^\s,@\[\]]+@(?:(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*))*|L[1-9]\d*-[1-9]\d*)$/u.test(token))) {
    fail(`${at}:${hit.n}: refs contains a non-canonical coordinate token — use file.md@4 or file.md@L636-758 (no quotes, \u00a7, or token whitespace)`)
  }
  let scope
  try { scope = normalizeScopeArgs(tokens) } catch (e) {
    if (e instanceof SourceEvidenceError) fail(`${at}:${hit.n}: invalid refs — ${e.message}`)
    throw e
  }
  const canonical = `[${scope.map(scopeToken).join(', ')}]`
  if (raw !== canonical || tokens.some((token, i) => token !== scopeToken(scope[i]))) {
    fail(`${at}:${hit.n}: refs is not canonical — write refs: ${canonical}`)
  }
  return { present: true, mode: 'explicit', scope }
}

// Validate only the optional field's syntax.  Legacy assignment derivation is a gate
// concern and is intentionally not forced onto every pre-protocol spec by `validate`.
export function validateTaskRefsSyntax (taskText, at) {
  refsField(taskText, at)
}

function markdownCells (line) {
  const t = line.trim()
  if (!t.startsWith('|') || !t.endsWith('|')) return null
  const cells = []
  let cell = ''
  let escaped = false
  for (const c of t.slice(1, -1)) {
    if (escaped) { cell += c; escaped = false; continue }
    if (c === '\\') { cell += c; escaped = true; continue }
    if (c === '|') { cells.push(cell.trim()); cell = ''; continue }
    cell += c
  }
  cells.push(cell.trim())
  return cells
}

function unquoteCell (value) {
  const v = nfc(value.trim())
  return v.length >= 2 && v.startsWith('`') && v.endsWith('`') ? v.slice(1, -1) : v
}

function indexCatalog (P) {
  // The catalog is metadata rather than a selectable source, but it obeys the same
  // realpath containment rule; a symlinked index outside ref cannot authorize reads.
  const indexPath = exactChildPath(P, 'index.md')
  const text = P.read(indexPath)
  if (text === null) fail(`ref catalog missing: ${indexPath}`)
  // A catalog table is authoritative only when it is visible Markdown.  Keep
  // physical line positions so the separator/rows must still be contiguous,
  // but exclude exact-looking tables hidden in comments or fenced examples.
  const lines = visibleMarkdownLines(text, indexPath)
  const headers = []
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].headingEligible || lines[i].fenced) continue
    const cells = markdownCells(lines[i].line)
    if (cells && cells.length === 3 && cells.map(unquoteCell).join('\0') === 'Topic\0File\0Location') {
      headers.push(i)
    }
  }
  if (headers.length === 0) fail(`${indexPath} has no exact Topic | File | Location table`)
  if (headers.length !== 1) {
    fail(`${indexPath} must contain exactly one visible Topic | File | Location table (found ${headers.length})`)
  }
  const header = headers[0]
  const separatorEntry = lines[header + 1]
  const separator = separatorEntry?.headingEligible && !separatorEntry.fenced
    ? markdownCells(separatorEntry.line)
    : null
  if (!separator || separator.length !== 3 || separator.some(c => !/^:?-{3,}:?$/.test(c.trim()))) {
    fail(`${indexPath} has a malformed Topic | File | Location table separator`)
  }
  const rows = []
  const skipped = []
  for (let i = header + 2; i < lines.length; i++) {
    const entry = lines[i]
    if (!entry.headingEligible || entry.fenced || entry.line.trim() === '') break
    const cells = markdownCells(entry.line)
    if (!cells) break
    if (cells.length !== 3) fail(`${indexPath}:${entry.n} must have exactly Topic | File | Location`)
    const [topicRaw, fileRaw, locationRaw] = cells.map(unquoteCell)
    if (!topicRaw || !fileRaw || !locationRaw) fail(`${indexPath}:${entry.n} has an empty catalog cell`)
    // An unsafe/malformed File cell is a catalog defect, not a legacy row: never
    // silently discard a path that might otherwise look like authority.  Only a
    // non-numeric legacy Location is ineligible to prove this numeric protocol's
    // currentness and may therefore be skipped.
    const file = normalizeRefFile(fileRaw, `${indexPath}:${entry.n} File`)
    let location
    try { location = parseLocation(locationRaw, `${indexPath}:${entry.n} Location`).location } catch (e) {
      // Clearly prose-like legacy locations ("Commands / Today") predate coordinates and
      // cannot authorize one, so they are skipped -- and named: `validate` reports every
      // skipped row (v0.23.0), since a catalog whose rows all read as prose authorizes
      // nothing while every check stays green.  Anything beginning like this protocol's
      // syntax is a broken authority row and must fail closed: `§five`, `§ 5`, `5.04`,
      // `5x` and `L636` never disappear as if they were unrelated.
      if (e instanceof SourceEvidenceError && !/^(?:\u00a7|[0-9]|L[0-9])/u.test(nfc(locationRaw.trim()))) {
        skipped.push({ n: entry.n, location: oneSpace(locationRaw) })
        continue
      }
      throw e
    }
    rows.push({ topic: oneSpace(topicRaw), file, location })
  }
  return { path: indexPath, rows, skipped }
}

const currentIndexRows = P => indexCatalog(P).rows

// The catalog rows whose Location reads as prose, for `validate`'s notice: no spec can
// cite them.  Null when the project keeps no catalog; a broken catalog throws.
export function skippedIndexRows (P) {
  if (P.read(P.refIndexPath()) === null) return null
  const { path, skipped } = indexCatalog(P)
  return { path, skipped }
}

function canonicalCurrentIndexRoster (P) {
  const rows = currentIndexRows(P)
  const seen = new Set()
  for (const row of rows) {
    const key = `${row.file}@${row.location}`
    if (seen.has(key)) fail(`ref catalog has duplicate current coordinate '${key}' -- the source roster is ambiguous`)
    seen.add(key)
  }
  return rows.sort((a, b) => {
    const byScope = scopeSort(coordOf(a), coordOf(b))
    return byScope || (a.topic === b.topic ? 0 : (a.topic < b.topic ? -1 : 1))
  })
}

function assertCurrentScope (P, scope, currentRows = canonicalCurrentIndexRoster(P)) {
  const current = new Map()
  for (const row of currentRows) {
    const key = `${row.file}@${row.location}`
    current.set(key, row)
  }
  for (const s of scope) {
    const key = `${s.file}@${s.location}`
    // An index topic may deliberately point at a containing section (`§5`) while a
    // spec covers one exact child heading (`§5.4`).  Dot-boundary ancestry is current;
    // textual prefixing is not (`§5` never admits `§50`).  When several catalog rows
    // are ancestors, the most-specific one is authoritative.
    // A line range is current inside a catalog range that contains it; the narrowest
    // containing row is the authoritative one.  Headings and ranges never vouch for
    // each other -- which lines a heading spans is the document's to say, not the map's.
    const c = coordOf(s)
    const matches = [...current.values()].filter(r => {
      if (r.file !== s.file) return false
      if (c.kind === 'heading') return r.location === s.location || s.location.startsWith(`${r.location}.`)
      const rc = coordOf(r)
      return rc.kind === 'lines' && rc.start <= c.start && c.end <= rc.end
    })
    if (!matches.length) fail(`source coordinate '${key}' is not at or below a current row in ${P.refIndexPath()}`)
    const specificity = r => c.kind === 'heading' ? r.location.length : -(coordOf(r).end - coordOf(r).start)
    const max = Math.max(...matches.map(specificity))
    const best = matches.filter(r => specificity(r) === max)
    if (best.length !== 1) fail(`source coordinate '${key}' has an ambiguous most-specific current row in ${P.refIndexPath()}`)
  }
}

function headingOf (line) {
  const m = nfc(line).match(/^(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/)
  if (!m) return null
  let title = (m[2] ?? '').replace(/[ \t]+#+[ \t]*$/, '').trim()
  title = oneSpace(title)
  return title === '' ? null : { depth: m[1].length, title }
}

function numberedHeadingMatches (heading, scope) {
  if (heading.depth !== scope.depth) return false
  let title = heading.title
  if (title.startsWith('\u00a7')) title = title.slice(1).trimStart()
  if (!title.startsWith(scope.number)) return false
  const rest = title.slice(scope.number.length)
  return rest === '' || /^[ \t]/.test(rest) || /^[.:\uff1a](?:[ \t]|$)/.test(rest) || /^[\u2013\u2014-](?:[ \t]|$)/.test(rest)
}

// Heading discovery and clause extraction share this one scanner. HTML comments are
// non-authoritative; fenced bodies remain literal source clauses/digest material, while
// heading-looking lines inside them can never select or terminate a section.
export function visibleMarkdownLines (text, at) {
  const normalized = splitLines(text).map(nfc).join('\n')
  const scanned = markdownStructureLines(normalized)
  if (scanned.problem !== null) fail(`${at}: ${scanned.problem}`)
  return scanned.lines
}

function sectionEntries (text, scope, file) {
  const lines = visibleMarkdownLines(text, file)
  const starts = []
  for (let i = 0; i < lines.length; i++) {
    const h = lines[i].headingEligible ? headingOf(lines[i].line) : null
    if (h && numberedHeadingMatches(h, scope)) starts.push(i)
  }
  if (starts.length === 0) fail(`${file}@${scope.location}: no exact ${'#'.repeat(scope.depth)} numbered heading`)
  if (starts.length > 1) fail(`${file}@${scope.location}: numbered heading is duplicated`)
  const start = starts[0]
  let end = lines.length
  for (let i = start + 1; i < lines.length; i++) {
    const h = lines[i].headingEligible ? headingOf(lines[i].line) : null
    if (h && h.depth <= scope.depth) { end = i; break }
  }
  const span = { from: lines[start].n, to: end < lines.length ? lines[end].n - 1 : lines[lines.length - 1].n }
  return { selected: headingOf(lines[start].line), entries: lines.slice(start + 1, end), span }
}

// A line range selects no heading: its first lines read under the heading that encloses
// the range (or under the range itself, before any heading), and a heading inside it
// nests on that path the way a section's subheadings do.
function rangeEntries (text, scope, file) {
  const total = splitLines(text).length
  if (scope.end > total) fail(`${file}@${scope.location}: the file has ${total} line(s)`)
  const lines = visibleMarkdownLines(text, file)
  const stack = []
  for (const entry of lines) {
    if (entry.n >= scope.start) break
    const h = entry.headingEligible ? headingOf(entry.line) : null
    if (!h) continue
    while (stack.length && stack[stack.length - 1].depth >= h.depth) stack.pop()
    stack.push({ depth: h.depth, title: h.title })
  }
  const entries = lines.filter(entry => entry.n >= scope.start && entry.n <= scope.end)
  return { stack, entries, span: { from: scope.start, to: scope.end } }
}

function logicalBlocks (sourceLines, initialHeading = '') {
  const blocks = []
  let paragraph = []
  let paragraphHeading = initialHeading
  let paragraphFenced = false
  let heading = initialHeading
  const flush = () => {
    const text = oneSpace(paragraph.join(' '))
    if (text !== '') blocks.push({ heading: paragraphHeading, text, fenced: paragraphFenced })
    paragraph = []
    paragraphFenced = false
  }
  for (const entry of sourceLines) {
    let raw = typeof entry === 'string' ? entry : entry.line
    const h = typeof entry === 'string' || entry.headingEligible ? headingOf(raw) : null
    if (h) {
      flush()
      heading = h.title
      continue
    }
    const trimmed = raw.trim()
    if (trimmed === '') { flush(); continue }
    if (typeof entry !== 'string' && entry.fenced) {
      if (paragraph.length && !paragraphFenced) flush()
      if (!paragraph.length) { paragraphHeading = heading; paragraphFenced = true }
      paragraph.push(raw)
      continue
    }
    raw = raw.replace(/^[ \t]*>[ \t]?/, '')
    const list = raw.match(/^[ \t]*(?:[-+*]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?(.*)$/)
    if (list) { flush(); paragraphHeading = heading; paragraphFenced = false; paragraph = [list[1]]; continue }
    if (/^\|.*\|[ \t]*$/.test(raw)) {
      flush()
      const cells = markdownCells(raw)
      if (cells && cells.every(c => /^:?-{3,}:?$/.test(c))) continue // table syntax is not a source clause
      blocks.push({ heading, text: cells ? cells.map(oneSpace).join(' | ') : oneSpace(raw), fenced: false })
      continue
    }
    if (!paragraph.length) { paragraphHeading = heading; paragraphFenced = false }
    paragraph.push(raw)
  }
  flush()
  return blocks
}

function sentenceClauses (block) {
  const out = []
  let start = 0
  for (let i = 0; i < block.length; i++) {
    if (!/[.!?\u3002\uff01\uff1f]/u.test(block[i])) continue
    let end = i + 1
    while (end < block.length && /[.!?\u3002\uff01\uff1f]/u.test(block[end])) end++
    if (end === block.length || /\s/u.test(block[end])) {
      const clause = oneSpace(block.slice(start, end))
      if (clause) out.push(clause)
      while (end < block.length && /\s/u.test(block[end])) end++
      start = end
      i = end - 1
    }
  }
  const tail = oneSpace(block.slice(start))
  if (tail) out.push(tail)
  return out
}

function materialForSection (P, scope) {
  const path = exactChildPath(P, scope.file)
  const text = P.read(path)
  if (text === null) fail(`cannot read ref source '${scope.file}'`)
  let stack, headings, entries, opening
  if (scope.kind === 'lines') {
    const range = rangeEntries(text, scope, scope.file)
    stack = range.stack; entries = range.entries
    headings = []
    opening = stack.length ? stack[stack.length - 1].title : scope.location
  } else {
    const section = sectionEntries(text, scope, scope.file)
    entries = section.entries
    stack = [{ depth: section.selected.depth, title: section.selected.title }]
    headings = [{ depth: section.selected.depth, title: section.selected.title, path: section.selected.title }]
    opening = section.selected.title
  }
  const annotated = []
  for (const entry of entries) {
    const h = entry.headingEligible ? headingOf(entry.line) : null
    if (h) {
      while (stack.length && stack[stack.length - 1].depth >= h.depth) stack.pop()
      stack.push({ depth: h.depth, title: h.title })
      const path = stack.map(x => x.title).join(' > ')
      headings.push({ depth: h.depth, title: h.title, path })
      annotated.push({ ...entry, heading: path })
    } else {
      annotated.push({ ...entry, heading: stack.map(x => x.title).join(' > ') })
    }
  }
  const candidates = logicalBlocks(annotated, opening).flatMap(block =>
    sentenceClauses(block.text).map(text => ({
      heading: block.heading,
      text,
      fenced: block.fenced,
      excluded: !block.fenced && /^\(gap\)(?:\s|$)/iu.test(text)
    })))
  if (!candidates.length) fail(`${scope.file}@${scope.location}: selected source has no logical clause candidates`)
  const fences = entries.filter(entry => entry.fenceBoundary)
    .map(entry => ({ kind: entry.fenceBoundary, text: entry.fenceText }))
  return { headings, fences, candidates }
}

function legacyCitations (taskText, at) {
  const unique = new Set()
  for (const { line, n, fenced } of visibleMarkdownLines(taskText, at)) {
    if (fenced) continue
    const mentions = []
    const mentionRe = /ref\/([^\s<>()\[\]{}"'`]+)/gu
    for (const m of line.matchAll(mentionRe)) {
      const before = m.index === 0 ? '' : line[m.index - 1]
      if (before !== '' && /[\p{L}\p{N}._/-]/u.test(before)) continue
      mentions.push({ start: m.index, end: m.index + m[0].length, file: m[1] })
    }
    for (let i = 0; i < mentions.length; i++) {
      const mention = mentions[i]
      const segment = line.slice(mention.end, mentions[i + 1]?.start ?? line.length)
      let cursor = segment.match(/^[ \t]*/u)[0].length
      // Legacy recovery recognizes only an adjacent citation tail. Once prose or
      // sentence punctuation intervenes, a later section sign belongs to that prose,
      // not to the preceding ref file. A middle dot is the explicit legacy
      // multi-coordinate separator (`ref/spec.md §5.4·§4`).
      if (segment[cursor] !== '\u00a7') continue
      const coordinates = []
      while (segment[cursor] === '\u00a7') {
        const tail = segment.slice(cursor)
        const coordinate = tail.match(/^\u00a7((?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*))*)(?=$|[ \t\r\n\u00b7,;:!?()[\]{}<>]|\.(?=$|[ \t\r\n)\]}>,;:!?]))/u)
        if (!coordinate) fail(`${at}:${n}: malformed numeric legacy ref citation after 'ref/${mention.file}'`)
        coordinates.push(coordinate[1])
        cursor += coordinate[0].length
        while (/[ \t]/u.test(segment[cursor] ?? '')) cursor++
        if (segment[cursor] !== '\u00b7') break
        cursor++
        while (/[ \t]/u.test(segment[cursor] ?? '')) cursor++
        if (segment[cursor] !== '\u00a7') fail(`${at}:${n}: malformed legacy ref citation cluster after 'ref/${mention.file}'`)
      }
      for (const coordinate of coordinates) {
        let parsed
        try { parsed = parseScopeToken(`${mention.file}@${coordinate}`) } catch (e) {
          if (e instanceof SourceEvidenceError) fail(`${at}:${n}: malformed legacy ref citation 'ref/${mention.file} \u00a7${coordinate}' — ${e.message}`)
          throw e
        }
        unique.add(scopeToken(parsed))
      }
    }
  }
  return normalizeScopeArgs([...unique], { allowEmpty: true })
}

// One authoritative answer to "which frozen ref sections belong to this spec?".
// Every producer/consumer (pin, approve, validate, and the tree seal) calls it;
// accepting caller-provided scope without this comparison is the omission this protocol
// exists to remove.
export function taskRefAssignment (P, target) {
  if (!isNodeId(target)) fail(`invalid target '${target}' -- expected ${ID}-N`)
  const taskText = P.read(P.specPath(target))
  if (taskText === null) fail(`no such node: ${target}`)
  const explicit = refsField(taskText, P.specPath(target))
  let assignment
  if (explicit.present) {
    assignment = { mode: 'explicit', scope: explicit.scope }
  } else {
    const scope = legacyCitations(taskText, P.specPath(target))
    if (scope.length) assignment = { mode: 'legacy-citations', scope }
    else if (fmValue(taskText, 'origin') === 'mapped') assignment = { mode: 'legacy-mapped-no-ref', scope: [] }
    else fail(`${target}: no ref assignment — add canonical frontmatter 'refs: []' for intentional no-ref, or list every assigned coordinate`)
  }
  return assignment
}

export function sourceScopeDigest (P) {
  // D1 reviews both sides of the source-to-node map. Bind the full live numeric
  // catalog (not only rows currently selected), each node's assignment mode/scope,
  // and canonical material at every catalog/assigned coordinate. Moving a catalog
  // row or changing a heading/body therefore cannot inherit the old tree verdict.
  const selected = new Map()
  const treeIds = P.treeIds()
  let pureMappedNoRef = treeIds.length > 0
  const nodes = treeIds.map(target => {
    const assigned = taskRefAssignment(P, target)
    // Lifecycle evidence is not a source assignment. A mapped no-ref survey stays
    // code-grounded through both spec and result cycles; only an actual ref assignment
    // or a non-mapped node changes the tree's criterion. Otherwise merely creating a
    // verify record would stale the approved tree seal and stop the normal revise path.
    if (assigned.scope.length || P.originOf(target) !== 'mapped') pureMappedNoRef = false
    for (const scope of assigned.scope) selected.set(scopeToken(scope), scope)
    return {
      target,
      mode: assigned.mode,
      scope: assigned.scope.map(({ file, location }) => ({ file, location }))
    }
  })
  const hasAssignedSources = selected.size > 0
  // A surveyed brownfield tree made entirely of mapped, no-ref nodes still records
  // what IS, not what a brought-in catalog says should be.  But the catalog's observed
  // roster/material is a tripwire: if new intent arrives while every spec remains
  // unassigned, the old fidelity approval must go stale instead of silently retaining
  // an empty map.  `active:false` keeps it out of D1's semantic criterion; present/rows
  // bind only the observation made at the fidelity gate.
  const indexExists = P.read(P.refIndexPath()) !== null
  if (hasAssignedSources && !indexExists) fail(`ref catalog missing: ${P.refIndexPath()}`)
  const catalog = {
    active: !pureMappedNoRef,
    present: indexExists,
    rows: indexExists ? canonicalCurrentIndexRoster(P) : []
  }
  for (const row of catalog.rows) {
    const coordinate = { file: row.file, ...parseLocation(row.location) }
    selected.set(scopeToken(coordinate), coordinate)
  }
  if (hasAssignedSources) {
    for (const node of nodes) {
      if (node.scope.length) assertCurrentScope(P, node.scope, catalog.rows)
    }
  }
  const sources = [...selected.values()].sort(scopeSort).map(scope => {
    const material = materialForSection(P, scope)
    return {
      file: scope.file,
      location: scope.location,
      headings: material.headings,
      fences: material.fences,
      candidates: material.candidates
    }
  })
  return sha256(`${SOURCE_SCOPE_PROTOCOL}\n${JSON.stringify({ catalog, nodes, sources })}`)
}

function sectionRange (lines, name) {
  const start = lines.findIndex(entry => entry.headingEligible &&
    new RegExp(`^##[ \\t]+${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[ \\t]*$`).test(entry.line))
  if (start === -1) return null
  let end = lines.length
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i].headingEligible && /^##[ \t]+/.test(lines[i].line)) { end = i; break }
  }
  return { start: start + 1, end }
}

export const LINK_LINE = /^- \[[^\]]*\]\(changelog\/((?:SPEC|TASK)-[0-9]+)\.md\)[ \t]*$/
function linkLines (lines, raw, range) {
  const out = []
  for (let i = range.start; i < range.end; i++) {
    const entry = lines[i]
    if (entry.fenced || entry.indentedCode || entry.line !== raw[i]) continue
    const m = raw[i].match(LINK_LINE)
    if (!m) continue
    const next = i + 1 < range.end ? lines[i + 1] : null
    const alone = next === null || next.fenced || next.line.trim() === '' ||
      (!next.indentedCode && /^(?:[-+*]|[0-9]+[.)])[ \t]|^#{1,6}[ \t]/.test(next.line))
    if (alone) out.push({ i, id: m[1] })
  }
  return out
}

// A node's Change Log, read ONE way (v0.28.0) — by the resolver below, by validate and by
// `migrate changelog`, so what a step is told, what validate passes and what a move keeps
// are the same blocks the anchors name. It is a file of its own beside the spec, and the
// spec's section keeps a link line to it. A section that links its file has moved: the
// file alone is the record, and an entry left beside the link is read by nobody. A
// section with no link has not moved yet: its entries come first and the file's follow —
// so an anchor sealed against the section keeps its number when a step starts the file
// before the move, and migrate joins the two in that order. `body` is the section's raw
// line span (0-based, end exclusive) and `linkAt` the link lines' indexes in it, for the
// move to take out exactly those and keep every other line.
export function changeLogOf (taskText, specPath, logText, logPath) {
  const lines = visibleMarkdownLines(taskText, specPath)
  const raw = splitLines(taskText).map(nfc)              // the same lines, nothing blanked
  const range = sectionRange(lines, 'Change Log')
  const links = range === null ? [] : linkLines(lines, raw, range)
  const linkAt = new Set(links.map(link => link.i))
  const entries = range === null ? [] : logicalBlocks(lines.slice(range.start, range.end)
    .map((entry, k) => linkAt.has(range.start + k) ? { ...entry, line: '' } : entry)).map(block => block.text)
  const filed = logText === null ? [] : logicalBlocks(visibleMarkdownLines(logText, logPath)).map(block => block.text)
  return {
    links: links.map(link => link.id),
    linkAt: [...linkAt],
    body: range,
    entries,
    filed,
    linked: links.length > 0,
    resolved: links.length ? filed : entries.concat(filed)
  }
}

export function changeLogBlocks (P, target, taskText = null) {
  const specPath = P.specPath(target)
  const logPath = P.changelogPath(target)
  return changeLogOf(taskText ?? P.read(specPath) ?? '', specPath, P.read(logPath), logPath)
}

