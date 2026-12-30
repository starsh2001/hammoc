// Two writes a skill used to do by hand (0.12.7), now mechanical:
//   catalog                      regenerate catalog.md from every material's frontmatter (gather)
//   coverage put <mNNN> <file>   replace (or add) ONE material's section of truths/coverage.md (map)
// Measured on a real run: gather spent five turns scripting its own catalog regeneration, and map,
// editing a 3,900-line coverage.md by script, duplicated a 3,800-line block and spent six turns undoing
// it. A generated view is the runtime's to write; a coverage section is the model's to decide and the
// runtime's to place.
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join, materialIds } from './mine.mjs'
import { fmParse } from './read.mjs'
import { scanMarkdown } from './markdown-scan.mjs'

const atomic = (p, text) => { const tmp = `${p}.${process.pid}.tmp`; writeFileSync(tmp, text, 'utf8'); renameSync(tmp, p) }
const cell = s => String(s ?? '').replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').trim()
const bytewise = (a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'))

export function cmdCatalog (m, out, args) {
  if (args.length) { out('usage: weavedoc catalog'); return 2 }
  const rows = []
  for (const id of [...materialIds(m)].sort(bytewise)) {
    let fm = new Map()
    try { fm = fmParse(readFileSync(join(m.materials, id, 'converted.md'), 'utf8')) } catch {}
    rows.push(`| ${id} | ${cell(fm.get('title'))} | ${cell(fm.get('role'))} | ${cell(fm.get('origin'))} | ${cell(fm.get('status'))} |`)
  }
  const text = '# catalog.md — materials index (generated)\n\n> Generated from every material\'s frontmatter by `weavedoc catalog`. Do not edit by hand.\n\n' +
    '| id | title | role | origin | status |\n|---|---|---|---|---|\n' + rows.join('\n') + (rows.length ? '\n' : '')
  atomic(m.catalog, text)
  out(`catalog: ${rows.length} material(s) → catalog.md`)
  return 0
}

// Level-2 headings outside fences and comments, with their 1-based line numbers.
const h2Of = text => scanMarkdown(text, { frontmatter: false }).lines.filter(l => l.heading !== null && l.heading.level === 2).map(l => ({ line: l.number, name: l.heading.name }))

export function cmdCoverage (m, out, args) {
  const [sub, id, file, ...more] = args
  if (sub !== 'put' || !/^m[0-9]{3,}$/.test(id ?? '') || !file || more.length) { out('usage: weavedoc coverage put <mNNN> <section.md>'); return 2 }
  if (!materialIds(m).includes(id)) { out(`coverage put: ${id} is not a material of this mine — nothing written`); return 2 }
  let section
  try { section = readFileSync(file, 'utf8').replace(/\r\n/g, '\n').replace(/\s+$/, '') + '\n' } catch (e) { out(`coverage put: cannot read '${file}' (${e.code}) — nothing written`); return 2 }
  const heads = h2Of(section)
  if (heads.length !== 1 || heads[0].line !== 1 || !new RegExp(`^${id}(?:[ \\t]|$)`).test(heads[0].name)) {
    out(`coverage put: the section must start with its one heading '## ${id} <title>' and hold no other '## ' heading — nothing written`); return 2
  }
  const p = join(m.truths, 'coverage.md')
  const cur = existsSync(p) ? readFileSync(p, 'utf8') : '# truths/coverage.md — extraction coverage\n\n'
  const crlf = cur.includes('\r\n')
  const lines = cur.replace(/\r\n/g, '\n').split('\n')
  const hs = h2Of(lines.join('\n'))
  const at = hs.filter(h => new RegExp(`^${id}(?:[ \\t]|$)`).test(h.name))
  if (at.length > 1) { out(`coverage put: coverage.md holds ${at.length} sections for ${id} — fix that first; nothing written`); return 2 }
  const body = section.replace(/\n$/, '').split('\n')
  let verb
  if (at.length === 1) {
    const start = at[0].line - 1
    const next = hs.find(h => h.line > at[0].line)
    let end = next ? next.line - 1 : lines.length
    while (end > start + 1 && lines[end - 1] === '') end--          // keep the blank line(s) before the next section
    lines.splice(start, end - start, ...body)
    verb = 'replaced'
  } else {
    // a new section goes in id order among the material sections, before `## legacy`
    const later = hs.find(h => { const r = /^(m[0-9]+)(?:[ \t]|$)/.exec(h.name); return (r && Number(r[1].slice(1)) > Number(id.slice(1))) || h.name === 'legacy' })
    const pos = later ? later.line - 1 : (lines[lines.length - 1] === '' ? lines.length - 1 : lines.length)
    lines.splice(pos, 0, ...body, '')
    if (pos > 0 && lines[pos - 1] !== '') lines.splice(pos, 0, '')
    verb = 'added'
  }
  const text = lines.join('\n')
  const check = h2Of(text).filter(h => new RegExp(`^${id}(?:[ \\t]|$)`).test(h.name)).length
  if (check !== 1) { out(`coverage put: the result would hold ${check} sections for ${id} — nothing written`); return 1 }
  atomic(p, crlf ? text.replace(/\n/g, '\r\n') : text)
  out(`coverage put: ${id} ${verb} (${body.length} line(s))`)
  return 0
}
