// weavedoc search [--json] [--k <n>] [--lex-only] [--audit] <query…>   — cards + fragments, one packet
// weavedoc search --open <cite> [--json]                                — one fragment and its section
// weavedoc search --prepare [<mNNN>…]                                   — fill the embedding cache
//
// On a SCHEMA-4 mine the packet is protocol 2 (current-truth.mjs): current facts only — claim, tags,
// meaning fields, adopted full_text content — k applied to eligible results, pending/blocked as
// references. `--authority strict|standard|delegated` overrides the mine's. `--sources` is the
// explicit AUDIT search of evidence quotes and material lines (cleanup leads, never answers);
// `--open` and `--audit` are protocol-1 (fragment) paths and refuse there.
//
// search and --open are read-only and take no lock. --prepare writes only under .weavedoc-cache/
// (content-addressed, each file renamed into place), never a mine file, so it takes none either.
// The packet's shape is search protocol 1 (FORMATS "Search packet"); a consumer that does not know
// the protocol keeps using `pull`, which shows cards only.
import { prepare, retrievalConfig } from './embed.mjs'
import { embedUnits, openFragment, searchMine } from './search.mjs'
import { PROTOCOL, currentEmbedUnits, mineAuthority, relationLines, searchCurrent, searchSources } from './current-truth.mjs'
import { isV4 } from './truth-model.mjs'

const USAGE = 'usage: weavedoc search [--json] [--k <n>] [--lex-only] [--audit] <query…> | search --open <cite> [--json] | search --prepare [<mNNN>…]'
const USAGE4 = 'usage (schema 4): weavedoc search [--json] [--k <n>] [--lex-only] [--authority strict|standard|delegated] <query…> [--or <query…>]… | search --sources [--json] [--k <n>] <query…> | search --prepare'

export function cmdSearch (m, out, args) {
  if (isV4(m)) return cmdSearch4(m, out, args)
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

// ---- schema 4: protocol 2 ------------------------------------------------------------------------------
function cmdSearch4 (m, out, args) {
  const a = [...args]
  const flag = f => { const i = a.indexOf(f); if (i < 0) return false; a.splice(i, 1); return true }
  const val = f => { const i = a.indexOf(f); if (i < 0) return null; const v = a[i + 1]; a.splice(i, 2); return v ?? '' }
  const json = flag('--json')
  if (flag('--open') || flag('--audit')) { out(`search: --open and --audit read material fragments (protocol 1); a schema-4 mine answers from current truths only. For what grounds a fact: 'weavedoc truth evidence <tNNN>'; for where a value sits in the sources: 'weavedoc search --sources <query>'. Nothing read`); return 2 }
  if (flag('--prepare')) {
    if (json || a.length) { out(USAGE4); return 2 }
    const cfg = retrievalConfig(m)
    if (cfg.error) { out(`search --prepare: ${cfg.error}`); return 2 }
    if (!cfg.embed) { out(`search --prepare: no embedding command is configured (${cfg.source === 'off' ? 'WEAVEDOC_RETRIEVAL=off' : '.weavedoc-retrieval.json or WEAVEDOC_RETRIEVAL_CONFIG'}) — search runs lexical-only and says so; nothing to prepare`); return 0 }
    const units = currentEmbedUnits(m)
    const r = prepare(m, cfg.embed, units)
    const head = `search --prepare: ${cfg.embed.model}@${cfg.embed.revision} — ${units.length} current truth(s), ${r.unique ?? '?'} distinct input(s): ${r.embedded} embedded, ${r.reused} reused${r.corrupt ? `, ${r.corrupt} corrupt cache file(s) replaced` : ''} (${r.ms} ms)`
    if (!r.ok) { out(`${head}\n  stopped: ${r.error} — ${r.remaining} input(s) not embedded; nothing from the failed batch was cached`); return 1 }
    out(head)
    return 0
  }
  const sources = flag('--sources')
  const lexOnly = flag('--lex-only')
  const auth = val('--authority')
  if (auth !== null && mineAuthority(m, auth) === null) { out(USAGE4); return 2 }
  let k = 8
  const kv = val('--k')
  if (kv !== null) { k = Number(kv); if (!Number.isInteger(k) || k < 1 || k > 100) { out(USAGE4); return 2 } }
  // `--or` separates queries: one read of the mine and one embedding call answer them all (0.12.4)
  const queries = []; let cur = []
  for (const x of a) { if (x === '--or') { queries.push(cur.join(' ').trim()); cur = [] } else cur.push(x) }
  queries.push(cur.join(' ').trim())
  if (a.some(x => x.startsWith('--') && x !== '--or') || queries.some(q => q === '')) { out(USAGE4); return 2 }
  const query = queries[0]
  if (sources) {
    if (queries.length > 1) { out(USAGE4); return 2 }
    if (auth !== null || lexOnly) { out(USAGE4); return 2 }
    const p = searchSources(m, query, { k })
    if (json) { out(JSON.stringify(p)); return p.ok ? 0 : 1 }
    if (!p.ok) { out(`search --sources: ${p.message}`); return 1 }
    out(`search --sources '${query}' — AUDIT: evidence quotes and material lines (cleanup leads, never answers) · snapshot ${p.fingerprint}`)
    if (p.materials.length) { out('  materials (by title, original path, topics):'); for (const h of p.materials) out(`    ${h.material}${h.retracted ? ' (retracted)' : ''}: ${h.text}`) }
    for (const h of p.hits) out(h.kind === 'evidence-quote' ? `  ${h.truth} ${h.entry} (${h.role}, ${h.material}): ${h.text}` : `  ${h.material}:L${h.line}${h.retracted ? ' (retracted)' : ''}: ${h.text}`)
    out(p.hits.length ? '— a value found only here is not a current fact: map re-atomizes it or rules on it' : '— nothing found in the sources; that is not proof they lack it')
    return 0
  }
  const r = searchCurrent(m, queries.length > 1 ? queries : query, { k, lexOnly, authority: auth })
  if (json) { out(JSON.stringify(r)); return r.ok ? 0 : 1 }
  if (!r.ok) { out(`search: ${r.message}${r.changed ? ` (changed: ${r.changed.join(', ')})` : ''}`); return 1 }
  for (const p of r.queries ?? [r]) printPacket(out, p)
  return 0
}
function printPacket (out, p) {
  const query = p.query
  const sem = p.lanes.semantic
  out(`search '${query}' — protocol ${PROTOCOL} · current truths at ${p.authority} · lexical ran · semantic ${sem.state}${sem.window ? ` (top ${sem.window})` : ''}${sem.reason ? ` (${sem.reason})` : ''} · snapshot ${p.corpus.fingerprint}${p.retried ? ' · re-read once (the mine changed mid-search)' : ''}`)
  for (const f of p.facts) {
    out(`  ${f.id}  ${f.claim}${f.labels ? ` ${f.labels}` : ''} — ${f.cite?.material ?? '?'}${f.cite?.location ? ` ${f.cite.location}` : ''} · ${f.verification.state}${f.verification.limit ? ` (${f.verification.state === 'carried' ? 'carried from v3 — that reading only' : 'recorded, not verified'})` : ''}${f.full_text ? ` · full text: weavedoc truth content ${f.id}` : ''}`)
    for (const l of relationLines(f, p.related)) out(l)
  }
  if (p.pending.length) out(`  pending — not answers (${p.counts.pending_matched}${p.pending_truncated ? ', truncated' : ''}): ${p.pending.map(r => `${r.id} [${r.category}${r.conflicts ? ` ${r.conflicts.join(' ')}` : ''}${r.review ? ` ${r.review.join(' ')}` : ''}]`).join(' · ')}`)
  if (p.blocked.length) out(`  blocked — not answers (${p.counts.blocked_matched}${p.blocked_truncated ? ', truncated' : ''}): ${p.blocked.map(r => `${r.id} [${r.category}: ${r.blockers.join(' ')}]`).join(' · ')}`)
  if (p.unknown_scope.length) out(`  open conflict(s) naming no card: ${p.unknown_scope.map(c => c.id).join(' ')} — unresolved, scope unknown${p.conflicts_next ? ` (cut — the rest: ${p.conflicts_next})` : ''}`)
  out(p.none_found
    ? '— nothing matched. That is not proof the mine lacks it: try the exact term, another wording, list --tags, or search --sources for cleanup leads'
    : p.counts.judged < p.counts.matched
      ? `— ${p.facts.length} fact(s) · ${p.counts.judged} of ${p.counts.matched} matches judged (the rest rank lower): ${p.counts.eligible_matched} eligible · ${p.counts.pending_matched} pending · ${p.counts.blocked_matched} blocked`
      : `— ${p.facts.length} fact(s) of ${p.counts.eligible_matched} eligible match(es) · ${p.counts.pending_matched} pending · ${p.counts.blocked_matched} blocked`)
}
