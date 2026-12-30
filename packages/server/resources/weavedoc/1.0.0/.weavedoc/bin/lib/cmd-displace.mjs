// weavedoc displace <rulings.jsonl> — a user ruling's CURRENT EFFECT on a material's own lines,
// written into truths/verify.md ## Adjudications as `[displaced]` / `[released]` lines.
// weavedoc effects [--json]          — read-only: what those lines, corrects and retractions do now.
//
// Why a line at all. A ruling usually creates no material: the user decides, the conflict entry is
// deleted, the losing card is edited or removed — and the losing SENTENCE stays in the material,
// where a fragment search finds it again with a high score. The line is the lasting record that this
// span of this fragment is out of force, bound to the material's revision and the fragment's exact
// bytes (current-effect.mjs), never to an attest or a verify round, so it holds before the first
// verify, outside any run, and with no replacement card at all.
//
// One input line per ruling, all or nothing:
//   {"material","location","quote","line"?, "issue","said", "by"?, "conflict"?, "rebinds"?}
//   {"from":"tNNN", ...}                       — material/location/quote read off the card itself
//   {"conflict":"cNNN","candidate":k, ...}      — read off the open entry's k-th candidate (1-based)
//   {"release":"<key>","issue","said"}         — the user lifts a displacement (or settles a pending one)
// The quote must sit inside exactly ONE fragment of the material as it is now (`line` picks when the
// same words occur in several). Applying the same file twice writes nothing the second time. A file
// that both releases a span and rules on that same span is refused whole, before anything is written:
// the two are separate decisions whose order only separate calls record, and a mixed file re-applied
// would write its transition again (review R2, final).
//
// Order with `conflict remove`: this command first, the card edits, then the removal — `conflict
// remove` refuses to delete an entry whose losing source span is neither held by a card nor
// displaced, so a stop between the two leaves the entry open and a re-run of this file adds nothing.
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { canonId, isFence, splitLines, U, wsnorm } from './core.mjs'
import { CONFLICTS_FILE, parseConflicts } from './conflict-store.mjs'
import { lineKey, loadEffects } from './current-effect.mjs'
import { displayAddress, materialFragments, quoteHash, spanOf } from './fragments.mjs'
import { scanMarkdown, sectionNodes } from './markdown-scan.mjs'
import { join, mdirFor, tfileFor } from './mine.mjs'
import { fmv, loadConfig } from './read.mjs'
import { verifiedUnitsContract } from './verified-units.mjs'
import { today, writeAtomic } from './write.mjs'

const KEYS = new Set(['material', 'location', 'quote', 'line', 'issue', 'said', 'by', 'conflict', 'candidate', 'from', 'rebinds', 'release'])
const USAGE = 'usage: weavedoc displace <rulings.jsonl>'
const oneLine = s => typeof s === 'string' && s.trim() !== '' && !/[\r\n]/.test(s)
const bodyOf = file => {
  const ls = splitLines(readFileSync(file, 'utf8'))
  if (!isFence(ls[0] ?? '')) return ls.join('\n').trim()
  let i = 1
  while (i < ls.length && !isFence(ls[i])) i++
  return ls.slice(i + 1).join('\n').trim()
}

// A verify.md that exists before any verify ran: the three required sections, and a state that
// says so — status not-run, round 0, verified_at empty. No date is invented and nothing is attested.
function notRunFile (m) {
  let none = '- (none)'
  try { if ((loadConfig(m.config).flat.get('language') ?? '').startsWith('ko')) none = '- (없음)' } catch {}
  return ['---', 'status: not-run', 'round: 0', 'verified_at:', '---', '', '## Verified units', '', '## Human queue', none, '', '## Adjudications', ''].join('\n')
}

export function cmdDisplace (m, out, args) {
  if (args.length !== 1 || args[0] === '' || args[0].startsWith('-')) { out(USAGE); return 2 }
  let text
  try { text = readFileSync(args[0], 'utf8') } catch (e) { out(`displace: cannot read '${args[0]}' (${e.code ?? e.message}) — nothing written`); return 2 }
  const raws = splitLines(text).map((raw, k) => ({ raw, k })).filter(x => x.raw.trim() !== '')
  if (raws.length === 0) { out(`displace: '${args[0]}' holds no ruling — nothing written`); return 2 }

  const eff = loadEffects(m)
  if (!eff.readable) { out("displace: truths/verify.md cannot be read as its section contract — run 'weavedoc validate'; nothing written"); return 2 }
  if (eff.malformed.length > 0) { out(`displace: ## Adjudications already holds ${eff.malformed.length} malformed [displaced]/[released] line(s) (line ${eff.malformed.map(x => x.line).join(', ')}) — repair them first; nothing written`); return 2 }
  const known = new Map(eff.displaced.map(d => [d.key, d]))
  // Each key's standing as the batch is applied, line by line, so a pure batch never repeats itself
  // (two identical rulings, or two identical releases, write one line).
  const latest = new Map([...known].map(([k, d]) => [k, d.state === 'released' ? 'released' : 'standing']))
  let conf = null
  const confEntry = id => {
    if (conf === null) {
      try { const c = parseConflicts(readFileSync(join(m.root, CONFLICTS_FILE), 'utf8')); conf = c.ok ? c.open : [] } catch { conf = [] }
    }
    return conf.find(e => e.id === id) ?? null
  }

  const bad = []; const fresh = []; let kept = 0
  // Every key a line releases or rules on — recorded BEFORE the repeat check, so a line that would be
  // skipped as already recorded still counts toward the mixed-file refusal below.
  const releaseAt = new Map(); const ruleAt = new Map()
  const mark = (map, key, at) => { if (!map.has(key)) map.set(key, at) }
  const vstate = existsSync(join(m.truths, 'verify.md')) ? fmv(join(m.truths, 'verify.md'), 'status') : ''
  const vround = existsSync(join(m.truths, 'verify.md')) ? fmv(join(m.truths, 'verify.md'), 'round') : ''
  const run = vstate === 'in-progress' && /^[1-9][0-9]*$/.test(vround) ? vround : 'map'
  const date = today()

  for (const { raw, k } of raws) {
    const at = `line ${k + 1}`
    let v
    try { v = JSON.parse(raw) } catch (e) { bad.push(`${at}: not JSON (${e.message})`); continue }
    if (v === null || typeof v !== 'object' || Array.isArray(v)) { bad.push(`${at}: one ruling object per line`); continue }
    const unknown = Object.keys(v).filter(x => !KEYS.has(x))
    if (unknown.length > 0) { bad.push(`${at}: unknown key(s) ${unknown.join(', ')}`); continue }
    if (!oneLine(v.issue)) { bad.push(`${at}: issue is one sentence on one line`); continue }
    if (!oneLine(v.said) || v.said.includes('"')) { bad.push(`${at}: "said" carries the user's words, on one line, without a double quote — a displacement is a user ruling`); continue }

    if (v.release !== undefined) {
      const d = typeof v.release === 'string' ? known.get(v.release) : undefined
      if (!d) { bad.push(`${at}: release names no [displaced] line (keys come from 'weavedoc effects')`); continue }
      mark(releaseAt, d.key, at)
      // `known` holds the LAST line per key: already released means this release is a repeat.
      if (latest.get(d.key) === 'released') { kept++; continue }
      latest.set(d.key, 'released')
      fresh.push({ release: d.key, line: `- [released] ${d.sides.split(' ↔ ')[0]} — ${v.issue.trim()} (releases: ${d.key}) (${date}, run ${run}) (사용자: "${v.said.trim()}")` })
      continue
    }

    // Where the words come from: the card, the open entry's candidate, or the ruling itself.
    let material = null; let location = null; let quote = null
    if (v.from !== undefined) {
      const id = typeof v.from === 'string' ? canonId(v.from) : null
      const tf = id ? tfileFor(m, id) : null
      if (!tf) { bad.push(`${at}: from names no existing card — displace a card's quote before the card is edited or deleted`); continue }
      material = canonId(fmv(tf, 'source')); location = fmv(tf, 'location') || '(card)'; quote = bodyOf(tf)
    } else if (v.candidate !== undefined) {
      const e = typeof v.conflict === 'string' ? confEntry(v.conflict) : null
      // The entry is gone and lines name it: the ruling ran to its end (remove refuses while any
      // fragments-basis loser is unrecorded), so a re-run of the same file is a resume, not an error.
      if (e === null && eff.displaced.some(d => d.conflict === v.conflict)) {
        for (const d of eff.displaced) if (d.conflict === v.conflict) mark(ruleAt, d.key, at)
        kept++; continue
      }
      const c = e && Number.isInteger(v.candidate) ? e.candidates[v.candidate - 1] : null
      if (!c) { bad.push(`${at}: candidate ${JSON.stringify(v.candidate)} of ${JSON.stringify(v.conflict)} is not an open entry's candidate`); continue }
      if (!c.quote) { bad.push(`${at}: that candidate carries no quote — give material/location/quote`); continue }
      material = canonId(c.source); location = c.location || '(candidate)'; quote = c.quote
    } else {
      material = typeof v.material === 'string' ? canonId(v.material) : null
      location = v.location; quote = v.quote
    }
    if (!material || !mdirFor(m, material)) { bad.push(`${at}: material must be an existing mNNN`); continue }
    if (!oneLine(location) || / ↔ | — /.test(location)) { bad.push(`${at}: location is one line, without " ↔ " or " — "`); continue }
    if (typeof quote !== 'string' || wsnorm(quote) === '') { bad.push(`${at}: the verbatim quote is required`); continue }
    if (v.by !== undefined && (typeof v.by !== 'string' || !tfileFor(m, canonId(v.by) ?? ''))) { bad.push(`${at}: by names the card that now carries the current value — an existing tNNN`); continue }
    if (v.conflict !== undefined && (typeof v.conflict !== 'string' || !/^c[0-9]+$/.test(v.conflict))) { bad.push(`${at}: conflict is a cNNN`); continue }
    if (v.rebinds !== undefined && !known.has(v.rebinds)) { bad.push(`${at}: rebinds names no [displaced] line`); continue }

    const mat = materialFragments(m, material)
    if (mat === null) { bad.push(`${at}: ${material}/converted.md cannot be read`); continue }
    let hits = mat.fragments.filter(f => spanOf(f.quote, quote) !== null)
    if (v.line !== undefined) hits = hits.filter(f => Number.isInteger(v.line) && f.lines[0] <= v.line && v.line <= f.lines[1])
    if (hits.length !== 1) {
      bad.push(hits.length === 0
        ? `${at}: the quote is not inside any one fragment of ${material} as it is now (a quote that spans two paragraphs or rows is displaced one fragment at a time)`
        : `${at}: the quote occurs in ${hits.length} fragments of ${material} (${hits.map(displayAddress).join(', ')}) — add "line" to pick one`)
      continue
    }
    const f = hits[0]
    const span = spanOf(f.quote, quote)
    const d = { material, rev: mat.rev.slice(0, 12), path: f.pathKey, occ: f.occ, frag: f.fhash, span }
    const key = lineKey(d)
    mark(ruleAt, key, at)
    // A repeat of a ruling still in force adds nothing; a ruling after a release is a new one (review R2).
    if (latest.has(key) && latest.get(key) !== 'released') { kept++; continue }
    latest.set(key, 'standing')
    const by = v.by !== undefined ? canonId(v.by) : null
    const fields = [`${material} rev:${d.rev} path:${d.path} occ:${d.occ} frag:${d.frag} span:${span[0]}-${span[1]} quote:${quoteHash(quote)}`]
    if (by) fields.push(`by:${by}`)
    if (v.conflict) fields.push(`conflict:${v.conflict}`)
    if (v.rebinds) fields.push(`rebinds:${v.rebinds}`)
    fresh.push({ key, address: displayAddress(f), line: `- [displaced] ${material} §${location.trim()}${by ? ` ↔ ${by}` : ''} — ${v.issue.trim()} (displaced: ${fields.join(' ')}) (${date}, run ${run}) (사용자: "${v.said.trim()}")` })
  }
  for (const [key, at] of releaseAt) {
    if (ruleAt.has(key)) bad.push(`${at} releases ${key} and ${ruleAt.get(key)} rules on the same span — a release and a ruling on one span go in two separate 'weavedoc displace' calls, in the order the user decided them`)
  }
  if (bad.length > 0) {
    out(`displace: ${bad.length} problem(s) in '${args[0]}' — nothing written:`)
    for (const b of bad) out(`  ${b}`)
    return 2
  }
  if (fresh.length === 0) { out(`displace: ${kept} ruling(s), all already recorded — nothing written`); return 0 }

  const vf = join(m.truths, 'verify.md')
  const created = !existsSync(vf)
  const contract = verifiedUnitsContract(m.sch)
  if (!contract.valid) { out(`displace: the schema's verify.sections contract is broken (${contract.error}) — nothing written`); return 2 }
  const adjName = contract.boundaries[2]
  const source = created ? Buffer.from(notRunFile(m), 'utf8').toString('latin1') : readFileSync(vf).toString('latin1')
  const find = src => sectionNodes(scanMarkdown(src, { frontmatter: true }), adjName, { boundaries: contract.boundaries }).filter(s => s.heading.level <= 2)
  const secs = find(source)
  if (secs.length !== 1) { out(`displace: truths/verify.md needs exactly one "## ${adjName}" section (found ${secs.length}) — nothing written`); return 2 }
  const sec = secs[0]
  const lines = fresh.map(f => U(f.line))
  const all = scanMarkdown(source, { frontmatter: true }).lines
  const headLine = all.find(l => l.number === sec.heading.line)
  const eol = headLine.eol === '\r\n' || (headLine.eol === '' && source.includes('\r\n')) ? '\r\n' : '\n'
  const last = [...sec.lines].reverse().find(l => l.live.trim() !== '') ?? headLine
  const at = last.end + (last.eol === '' ? 0 : last.eol.length)
  const candidate = source.slice(0, at) + (last.eol === '' ? eol : '') + lines.map(l => l + eol).join('') + source.slice(at)
  const re = find(candidate)
  if (!(re.length === 1 && lines.every(l => re[0].lines.some(x => x.live === l && x.raw === l)))) {
    out(`displace: the new lines would not land inside "## ${adjName}" — nothing written`); return 2
  }
  if (created) mkdirSync(m.truths, { recursive: true })
  if (!writeAtomic(vf, Buffer.from(candidate, 'latin1'))) { out('displace: truths/verify.md could not be written — nothing changed; run it again'); return 1 }
  out(`displace: ${fresh.length} line(s) written to truths/verify.md ## ${adjName} (run ${run})${kept ? `, ${kept} already there` : ''}${created ? ' — the file was created as not-run (no verify has run; nothing is attested)' : ''}`)
  for (const f of fresh) out(f.release ? `  released ${f.release}` : `  ${f.key}  ${f.address}`)
  return 0
}

export function cmdEffects (m, out, args) {
  const json = args.includes('--json')
  if (args.some(a => a !== '--json')) { out('usage: weavedoc effects [--json]'); return 2 }
  const eff = loadEffects(m)
  const rows = eff.displaced.map(d => ({ key: d.key, state: d.state, material: d.material, sides: d.sides, run: d.run, date: d.date, preserved: d.preserved ?? false, reason: d.reason ?? null, by: d.by, conflict: d.conflict, rebinds: d.rebinds }))
  const corr = [...eff.corrections.entries()].flatMap(([target, list]) => list.map(c => ({ target, by: c.by, section: c.section, scope: c.scope })))
  if (json) {
    out(JSON.stringify({ output_schema_version: 1, command: 'effects', readable: eff.readable, outside_section: eff.outside, malformed: eff.malformed.map(x => x.line), displaced: rows, released: eff.released.map(r => r.key), corrections: corr, retracted: [...eff.retracted].sort() }))
    return eff.readable && eff.malformed.length === 0 ? 0 : 1
  }
  if (!eff.readable) { out(`effects: truths/verify.md cannot be read as its section contract${eff.outside.length ? ` — [displaced]/[released] line(s) outside ## Adjudications: ${eff.outside.join(', ')}` : ''}; the current effect is unknown, so no fragment answers`); return 1 }
  out(`effects — what rulings, corrections and retractions put out of force now (computed; ${eff.displaced.length} displaced line(s))`)
  for (const r of rows) out(`  ${r.key}  ${r.state}${r.preserved ? ' (preserved across a revision change)' : ''}${r.reason ? ` — ${r.reason}` : ''}  ${r.sides}`)
  for (const c of corr) out(`  corrects  ${c.target}${c.section ? ` ${c.section}` : ''} ← ${c.by}  ${c.scope === 'section' ? 'section out of force' : 'scope unclear — the material needs checking, it is not read as retracted'}`)
  if (eff.retracted.size > 0) out(`  retracted ${[...eff.retracted].sort().join(' ')}`)
  if (eff.malformed.length > 0) out(`  malformed line(s) in ## Adjudications: ${eff.malformed.map(x => x.line).join(', ')} — validate blocks`)
  if (eff.pending.filter(d => d.state === 'pending').length > 0) out("  → pending lines: their section answers nothing until 'weavedoc displace' rebinds (rebinds:) or releases them (release:) with the user's words")
  return eff.malformed.length === 0 ? 0 : 1
}
