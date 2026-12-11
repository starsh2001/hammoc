// weavedoc search [--json] [--k <n>] [--lex-only] [--audit] <query…>   — cards + fragments, one packet
// weavedoc search --open <cite> [--json]                                — one fragment and its section
// weavedoc search --prepare [<mNNN>…]                                   — fill the embedding cache
//
// search and --open are read-only and take no lock. --prepare writes only under .weavedoc-cache/
// (content-addressed, each file renamed into place), never a mine file, so it takes none either.
// The packet's shape is search protocol 1 (FORMATS "Search packet"); a consumer that does not know
// the protocol keeps using `pull`, which shows cards only.
import { prepare, retrievalConfig } from './embed.mjs'
import { embedUnits, openFragment, searchMine } from './search.mjs'

const USAGE = 'usage: weavedoc search [--json] [--k <n>] [--lex-only] [--audit] <query…> | search --open <cite> [--json] | search --prepare [<mNNN>…]'

export function cmdSearch (m, out, args) {
  const a = [...args]
  const flag = f => { const i = a.indexOf(f); if (i < 0) return false; a.splice(i, 1); return true }
  const json = flag('--json')
  if (flag('--prepare')) {
    if (json || a.some(x => !/^m[0-9]+$/.test(x))) { out(USAGE); return 2 }
    const cfg = retrievalConfig(m)
    if (cfg.error) { out(`search --prepare: ${cfg.error}`); return 2 }
    if (!cfg.embed) { out(`search --prepare: no embedding command is configured (${cfg.source === 'off' ? 'WEAVEDOC_RETRIEVAL=off' : '.weavedoc-retrieval.json or WEAVEDOC_RETRIEVAL_CONFIG'}) — search runs lexical-only and says so; nothing to prepare`); return 0 }
    const units = embedUnits(m, { materials: a.length ? a : null })
    const r = prepare(m, cfg.embed, units)
    const head = `search --prepare: ${cfg.embed.model}@${cfg.embed.revision} — ${units.length} unit(s), ${r.unique ?? '?'} distinct input(s): ${r.embedded} embedded, ${r.reused} reused${r.corrupt ? `, ${r.corrupt} corrupt cache file(s) replaced` : ''} (${r.ms} ms)`
    if (!r.ok) { out(`${head}\n  stopped: ${r.error} — ${r.remaining} input(s) not embedded; nothing from the failed batch was cached`); return 1 }
    out(head)
    return 0
  }
  if (flag('--open')) {
    if (a.length !== 1) { out(USAGE); return 2 }
    const r = openFragment(m, a[0])
    if (json) { out(JSON.stringify(r)); return r.ok ? 0 : 1 }
    if (!r.ok) { out(`search --open: ${r.error}`); return 1 }
    out(`${r.cite}  ${r.state}  §${r.path.join(' > ')}  ${r.effect.may_answer ? 'may answer' : `does not answer now (${r.effect.labels.join('; ')})`}`)
    for (const s of r.section) out(`${s.here ? '→' : ' '} ${s.cite} [${s.kind}]  ${s.effect.may_answer ? 'may answer' : `does not answer now (${s.effect.labels.join('; ')})`}\n${s.quote.split('\n').map(l => `     ${l}`).join('\n')}`)
    return 0
  }
  const lexOnly = flag('--lex-only'); const audit = flag('--audit')
  let k = 8
  const ki = a.indexOf('--k')
  if (ki >= 0) { k = Number(a[ki + 1]); a.splice(ki, 2); if (!Number.isInteger(k) || k < 1 || k > 100) { out(USAGE); return 2 } }
  if (a.some(x => x.startsWith('--'))) { out(USAGE); return 2 }
  const query = a.join(' ').trim()
  if (query === '') { out(USAGE); return 2 }
  const p = searchMine(m, query, { k, lexOnly, audit })
  if (json) { out(JSON.stringify(p)); return p.ok ? 0 : 1 }
  if (!p.ok) { out(`search: ${p.message}${p.changed ? ` (changed: ${p.changed.join(', ')})` : ''}`); return 1 }
  const sem = p.lanes.semantic
  out(`search '${query}' — lexical ran · semantic ${sem.state}${sem.reason ? ` (${sem.reason})` : ''} · corpus ${p.corpus.fingerprint}${p.retried ? ' · re-read once (the mine changed mid-search)' : ''}`)
  if (p.truths.length) out('cards — canonical current:')
  for (const t of p.truths) {
    const why = !t.lanes.linked ? '' : t.lanes.via === 'record' ? ` · the other side of a [record] with ${t.lanes.with}` : ' · linked to a fragment below'
    out(`  ${t.id}  ${t.claim} [${t.source}]${t.labels ? ` ${t.labels}` : ''}  · ${t.verification}${why}`)
    if (t.conflicts.length) out(`      OPEN CONFLICT ${t.conflicts.join(' ')} — show both sides`)
    for (const l of t.adjudications) out(`      ${l}`)
  }
  if (p.fragments.length) out('fragments — material lines, not cards:')
  for (const f of p.fragments) {
    const tag = f.effect.may_answer ? 'may answer' : `does not answer now: ${f.effect.labels.join('; ')}`
    out(`  ${f.cite}  §${f.context.path.join(' > ')}  [${f.kind}]  ${f.material.title} · ${f.material.origin}${f.material.dated ? ` · dated ${f.material.dated}` : ''}${f.material.stage ? ` · stage ${f.material.stage}` : ''} · conversion ${f.material.conversion}`)
    out(`      ${tag}`)
    if (f.labels.length) out(`      ${f.labels.map(l => `[${l}]`).join(' ')}`)
    for (const n of f.context.notes) out(`      (${n.kind}, context only — never a fact) ${n.text.split('\n')[0]}`)
    if (f.context.table_header) out(`      header: ${f.context.table_header.split('\n')[0]}`)
    out(f.quote.split('\n').map(l => `      | ${l}`).join('\n'))
    for (const d of f.effect.displaced) out(`      DISPLACED by the user ("${d.said}")${d.by ? ` → current value in ${d.by}` : ''}: ${d.text}`)
    if (f.machine_proposed) out('      carries a [기계 제안값] mark — machine-proposed, ratified by the user')
    if (f.cards.length) out(`      quoted by card(s): ${f.cards.join(' ')}`)
    if (f.conflicts.length) out(`      OPEN CONFLICT ${f.conflicts.join(' ')} — show both sides`)
    if (f.same_text_elsewhere.length) out(`      same text also at: ${f.same_text_elsewhere.map(x => x.cite).join(' ')}`)
  }
  if (!p.effects.known) out("  rulings: truths/verify.md cannot be read whole — the current effect is unknown, so no fragment answers ('weavedoc effects' says why)")
  if (p.pending_displacements.length) out(`  pending displacement(s): ${p.pending_displacements.map(d => `${d.key} (${d.material})`).join(' ')} — those sections answer nothing`)
  if (p.corpus.withheld_retracted_fragments) out(`  ${p.corpus.withheld_retracted_fragments} fragment(s) of retracted materials withheld (--audit shows them)`)
  out(p.none_found
    ? '— this search found no evidence. That is not proof the mine lacks it: try the exact term, another wording, or the material range'
    : `— ${p.truths.length} card(s) · ${p.fragments.length} fragment(s) · open one with 'weavedoc search --open <cite>'`)
  return 0
}
