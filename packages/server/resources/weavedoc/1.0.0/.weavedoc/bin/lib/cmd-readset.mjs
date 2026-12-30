// weavedoc readset [--kb <n>] <dir> [<tNNN>...] — what verify's reading pass (truths ②) reads. COMPUTED.
//
// Up to the bound (300 KB) the claim index is read WHOLE by one reader, and this command only says
// so. Above it, it writes the reads: the run's scope (`scope`'s owed truths, the cards of every pair
// awaiting a re-judgment — schema 4's C axis, verified or not — plus any ids named after <dir> —
// legacy-unbound cards re-covered by risk) in groups, the rest of the mine in chunks of similar
// cards, one file per read, each within the bound — so that EVERY scope card meets EVERY card outside
// its group in exactly one read, and the cards of one group meet in each of its reads. A whole-mine
// scope (a first verify) is the same rule with the groups in id order: each group meets the groups
// before it, so every pair still meets.
//
// Nothing is PICKED. Picking the cards a reader sees is where a pair goes missing, and similarity is
// blind to the pair that matters most — measured on a 2,617-card mine, a user's instruction card
// worded unlike the plan that broke it ranked 360th among the new card's neighbours, and the whole
// sweep is what found every planted conflict. Similarity only decides which cards SHARE a chunk, so a
// conflict that needs three cards (an age, a birth date, a date) tends to find its cards together.
//
// Read-only for the mine. The files go to <dir>, new or empty and outside the mine: a reading file
// under the mine root would be read as part of it, and a leftover read from an earlier run would be
// read as part of this one. Beside the reads goes groups.txt, one line of ids per scope group: verify
// finishes a large run one group at a time and attests each as it lands, so a run that stops keeps
// what it finished, and the next one resumes at the first group still owed. With a pair awaiting a
// re-judgment, currency.jsonl goes beside them (a whole read too): one finding per review, carrying the
// review whole and its cards' evidence — the judge's input for it, so the judgment closes the review
// and the next readset does not read it again.
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path'
import { cmdReindex } from './cmd-reindex.mjs'
import { canonId } from './core.mjs'
import { cmdScope } from './cmd-scope.mjs'
import { fwd, join } from './mine.mjs'
import { createHash } from 'node:crypto'
import { adjudicationLines, resolveSection } from './current-effect.mjs'
import { CURRENCY_FILE, openModel, parseCurrencyReview } from './truth-model.mjs'

const BOUND_KB = 300   // one reader's read — the size the whole-index measurement holds at
const NEAREST = 12     // neighbours per card in the similarity graph
const COMMON = 0.08    // a feature carried by more than 8% of cards ties everything to everything
const MARGIN = 512     // a read file's header lines
const USAGE = 'usage: weavedoc readset [--kb <n>] <dir> [<tNNN>...]'

const canon = id => canonId(id) ?? id
const kb = b => `${Math.ceil(b / 1024)} KB`

// One index line, as reindex writes it: "- tNNN: <claim> [<source>] — [<tags>] ··<labels>". The
// line is kept in the byte domain (latin1, one char per byte) and copied out exactly; only the
// features are read from a decoded copy.
function cardsOf (buf) {
  const out = []
  for (const raw of buf.toString('latin1').split('\n')) {
    const line = raw.replace(/\r$/, '')
    const m = /^- (t[0-9]+): /.exec(line)
    if (!m) continue
    const text = Buffer.from(line, 'latin1').toString('utf8').replace(/ ··[\s\S]*$/, '')
    const tags = (/ — \[([^\]]*)\]\s*$/.exec(text)?.[1] ?? '').split(',').map(t => t.trim()).filter(Boolean)
    const claim = text.replace(/^- t[0-9]+: /, '').replace(/ \[[^\]]*\] — \[[^\]]*\]\s*$/, '')
    // A tag, and the first four characters of each claim word — Korean particles mostly fall past the
    // fourth character, so the prefix keeps the stem.
    const f = new Set(tags.map(t => `g:${t}`))
    for (const w of claim.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? []) f.add(`w:${w.slice(0, 4)}`)
    out.push({ id: canon(m[1]), num: parseInt(m[1].slice(1), 10), line, bytes: Buffer.byteLength(line, 'latin1') + 1, feats: [...f] })
  }
  return out
}

// Communities of similar cards: a symmetric nearest-neighbour graph over IDF-weighted features, then
// label propagation with a size cap (one giant community would be a whole read in disguise). Integer
// weights, fixed iteration order, ties broken by index — the same mine gives the same chunks.
function communities (cards, cap) {
  const N = cards.length
  const post = new Map()
  cards.forEach((c, i) => { for (const f of c.feats) { if (!post.has(f)) post.set(f, []); post.get(f).push(i) } })
  const limit = Math.max(2, Math.ceil(N * COMMON))
  const weight = new Map()
  for (const [f, list] of post) if (list.length > 1 && list.length <= limit) weight.set(f, Math.round(Math.log(N / list.length) * 1000))
  const adj = Array.from({ length: N }, () => new Map())
  for (let i = 0; i < N; i++) {
    const acc = new Map()
    for (const f of cards[i].feats) {
      const w = weight.get(f)
      if (w === undefined) continue
      for (const j of post.get(f)) if (j !== i) acc.set(j, (acc.get(j) ?? 0) + w)
    }
    const top = [...acc.entries()].sort((x, y) => y[1] - x[1] || x[0] - y[0]).slice(0, NEAREST)
    for (const [j, w] of top) {
      adj[i].set(j, Math.max(adj[i].get(j) ?? 0, w))
      adj[j].set(i, Math.max(adj[j].get(i) ?? 0, w))
    }
  }
  const label = cards.map((_, i) => i)
  const size = new Array(N).fill(1)
  for (let round = 0; round < 20; round++) {
    let moved = 0
    for (let i = 0; i < N; i++) {
      const w = new Map()
      for (const [j, x] of adj[i]) w.set(label[j], (w.get(label[j]) ?? 0) + x)
      for (const [l] of [...w.entries()].sort((p, q) => q[1] - p[1] || p[0] - q[0])) {
        if (l === label[i]) break
        if (size[l] + 1 > cap) continue
        size[label[i]]--; size[l]++; label[i] = l; moved++
        break
      }
    }
    if (moved === 0) break
  }
  return label
}

// Pack whole communities into chunks of at most `cap` bytes — the fewest the bytes allow, each next
// community into the lightest chunk it fits; a community larger than a chunk is cut in id order.
function pack (units, cap, cards) {
  const items = []
  for (const u of units) {
    let cur = []; let b = 0
    for (const i of u) {
      if (cur.length > 0 && b + cards[i].bytes > cap) { items.push({ idx: cur, b }); cur = []; b = 0 }
      cur.push(i); b += cards[i].bytes
    }
    if (cur.length > 0) items.push({ idx: cur, b })
  }
  items.sort((x, y) => y.b - x.b || x.idx[0] - y.idx[0])
  const total = items.reduce((s, x) => s + x.b, 0)
  const bins = Array.from({ length: Math.max(1, Math.ceil(total / cap)) }, () => ({ idx: [], b: 0 }))
  for (const it of items) {
    let best = null
    for (const bin of bins) if (bin.b + it.b <= cap && (best === null || bin.b < best.b)) best = bin
    if (best === null) { best = { idx: [], b: 0 }; bins.push(best) }
    best.idx.push(...it.idx); best.b += it.b
  }
  return bins.filter(bin => bin.idx.length > 0).map(bin => bin.idx.sort((x, y) => x - y))
}

// Every file is written before anything is announced, and a failed write takes back the files it had
// written: half a reading set must not look like one.
function writeAll (dir, files, spelled, errln) {
  const written = []
  try {
    mkdirSync(dir, { recursive: true })
    for (const [p, b] of files) { writeFileSync(p, b); written.push(p) }
  } catch (e) {
    for (const p of written) { try { unlinkSync(p) } catch { /* already gone */ } }
    errln(`readset: cannot write the reads to ${spelled} (${e.code ?? e.message}) — nothing is left there`)
    return 2
  }
  return 0
}

// The pending re-judgments, whole, for the judge (Codex P3 review R8): each review as the ledger holds it
// (id, old verdict, line_sha, the user's words), the old `## Adjudications` line it was (found by its
// line_sha; null when no line has those bytes any more), each card's evidence — role, material,
// location and the quote — and each material side with its file and the SPAN its location names (the
// one section, resolved on that material's headings by the matcher corrections use; null with the
// reason when it resolves to none or to several): what an `applies` or a quoted line is built from.
// Nothing else of the mine: the judge reads this, never a source whole (Codex P3 re-review R8).
const SPAN_MAX = 16 * 1024
function spanOf (model, s) {
  const mat = model.material(s.material)
  if (!mat.exists || !mat.readable) return { span: null, span_state: 'the material cannot be read' }
  const { at, heads } = mat.heads()
  const roots = resolveSection(s.location, heads)
  if (!roots) return { span: null, span_state: 'the location names no section' }
  if (roots.length !== 1) return { span: null, span_state: roots.length ? 'the location matches several sections' : 'no section of that name' }
  const root = roots[0]
  const lines = []
  mat.latin1.split('\n').forEach((l, i) => { const p = at[i + 1]; if (p && p.length >= root.length && root.every((n, j) => p[j] === n)) lines.push(Buffer.from(l.replace(/\r$/, ''), 'latin1').toString('utf8')) })
  let span = lines.join('\n').trim()
  const cut = Buffer.byteLength(span, 'utf8') > SPAN_MAX
  if (cut) span = Buffer.from(span, 'utf8').subarray(0, SPAN_MAX).toString('utf8').replace(/\uFFFD$/, '')
  return { span, span_state: cut ? `cut at ${SPAN_MAX} bytes` : 'section' }
}
function readReviews (m, ids) {
  let cr
  try { cr = parseCurrencyReview(readFileSync(join(m.root, CURRENCY_FILE), 'utf8')) } catch { return null }
  if (!cr.ok) return null
  const want = new Set(ids)
  const got = cr.pending.filter(e => want.has(e.id))
  if (got.length !== want.size) return null
  const al = adjudicationLines(m)
  const byLine = new Map(al.lines.map(l => [createHash('sha256').update(Buffer.from(l.text, 'utf8')).digest('hex'), l.text]))
  const model = openModel(m)
  const rel = p => (p.startsWith(`${m.root}/`) ? p.slice(m.root.length + 1) : p)
  return got.map(e => {
    const evidence = {}
    for (const c of e.cards) {
      const card = model.card(c)
      evidence[c] = card.exists && card.evidence.ok
        ? card.evidence.doc.evidence.map(x => 'legacy' in x ? { id: x.id, role: x.role, material: x.material, location: x.location ?? '', legacy: true } : { id: x.id, role: x.role, material: x.material, location: x.location ?? '', quote: x.quote })
        : null
    }
    return { ...e, was: byLine.get(e.line_sha) ?? null, evidence, sides: (e.sides ?? []).map(s => ({ ...s, file: rel(join(m.materials, s.material, 'converted.md')), ...spanOf(model, s) })), claims: Object.fromEntries(e.cards.map(c => [c, model.card(c).exists ? model.card(c).claim : null])) }
  })
}
function currencyLines (reviews, groupOf) {
  return Buffer.from(reviews.map(e => JSON.stringify({
    issue: `awaiting a re-judgment (${e.id}): the pre-v4 [${e.verdict}] ${[...e.cards, ...(e.sides ?? []).map(s => `${s.material} §${s.location}`)].join(' ↔ ')}${e.was ? ` — ${e.was.replace(/^- \[[a-z]+\] .*? — /, '')}` : ''}`,
    kind: 'currency',
    cards: e.cards,
    group: groupOf(e),
    review: { id: e.id, verdict: e.verdict, line_sha: e.line_sha, said: e.said, was: e.was },
    claims: e.claims,
    evidence: e.evidence,
    ...(e.sides.length ? { sides: e.sides } : {})
  })).join('\n') + '\n', 'utf8')
}

export function cmdReadset (m, out, errln, argv) {
  let a = argv
  let bound = BOUND_KB
  if (a[0] === '--kb') {
    if (!/^[1-9][0-9]*$/.test(a[1] ?? '')) { errln(USAGE); return 2 }
    bound = parseInt(a[1], 10); a = a.slice(2)
  }
  if (a.length < 1 || a[0] === '' || a[0].startsWith('-') || a.slice(1).some(x => !/^t[0-9]+$/.test(x))) { errln(USAGE); return 2 }
  const B = bound * 1024

  const idxPath = join(m.truths, 'index.md')
  if (!existsSync(idxPath)) { errln("readset: truths/index.md is missing — run 'weavedoc reindex'"); return 1 }
  // A reader handed a stale index reads claims the cards no longer make — refuse, as pull does. The
  // check's own reason is passed on: a truth file reindex cannot read is not fixed by running it.
  const chk = []
  if (cmdReindex(m, l => chk.push(String(l)), () => {}, ['--check']) !== 0) {
    const why = chk.filter(l => l.startsWith('reindex: '))
    if (why.length > 0) {
      for (const l of why) errln(`readset: ${l.slice('reindex: '.length)}`)
      errln('readset: fix those truth files first — the index cannot represent them, so no reader could be handed them')
    } else {
      errln("readset: truths/index.md is out of sync with the truth files — run 'weavedoc reindex' first; a reader would be handed claims the cards no longer make")
    }
    return 1
  }

  // The scope is `scope`'s, read through its machine surface — never decided here — plus the ids the
  // caller names: legacy-unbound cards a run re-covers by risk, which `scope` does not owe.
  const sj = []
  cmdScope(m, s => sj.push(String(s)), true)
  let owed; let currency
  try { const tj = JSON.parse(sj.join('')).truths; owed = tj.owed; currency = tj.currency ?? null } catch { errln('readset: scope --json did not parse — run `weavedoc scope` to see why'); return 1 }
  // Schema 4: the pairs awaiting a re-judgment (scope's C axis) are read too, verified or not — and an
  // unreadable ledger leaves them unknown, so nothing is read as if there were none.
  if (currency && currency.state !== 'ok') { errln(`readset: ${CURRENCY_FILE} is ${currency.state} — which pairs await a re-judgment is unknown, not none; run 'weavedoc validate'`); return 1 }
  const curCards = currency ? currency.cards.map(canon) : []

  const buf = readFileSync(idxPath)
  const cards = cardsOf(buf)
  const known = new Set(cards.map(c => c.id))
  // An owed card with no index line would drop out of every read in silence — a card whose id is not
  // its file name (validate: TRUTH-ID-MISMATCH) is the way it happens.
  const lost = [...new Set(owed.map(canon))].filter(id => !known.has(id))
  if (lost.length > 0) {
    errln(`readset: scope owes ${lost.join(' ')} but truths/index.md has no line for ${lost.length === 1 ? 'it' : 'them'} — a card whose id is not its file name (validate: TRUTH-ID-MISMATCH); fix the card first`)
    return 1
  }
  const named = a.slice(1).map(canon)
  const unknown = named.filter(id => !known.has(id))
  if (unknown.length > 0) { errln(`readset: ${unknown.join(' ')} — not in truths/index.md`); return 2 }
  const lostCur = curCards.filter(id => !known.has(id))
  if (lostCur.length > 0) { errln(`readset: a pair awaiting a re-judgment names ${lostCur.join(' ')}, which truths/index.md has no line for — fix the card first`); return 1 }
  const inScope = new Set([...owed.map(canon), ...named, ...curCards])
  const scope = cards.map((c, i) => i).filter(i => inScope.has(cards[i].id)).sort((x, y) => cards[x].num - cards[y].num)
  // The pending reviews are their own count, not the cards': a review naming material sides only has no
  // card to read, and is still judged this run (Codex P3 re-review R8).
  const reviews = currency && currency.reviews.length ? readReviews(m, currency.reviews) : []
  if (reviews === null) { errln(`readset: ${CURRENCY_FILE} changed or cannot be read — run readset again`); return 1 }
  if (scope.length === 0 && reviews.length === 0) { out('readset: nothing in scope — scope owes no truth and no pair awaits a re-judgment, so there is nothing to read'); return 0 }
  const whole = buf.length <= B
  if (whole && reviews.length === 0) {
    out(`readset: whole — truths/index.md is ${kb(buf.length)} (within ${bound} KB): one reader reads it whole · scope ${scope.length} card(s)`)
    return 0
  }

  const dir = fwd(resolve(a[0]))
  // Both sides through the NATIVE realpath, the missing tail re-attached to the nearest existing
  // ancestor: a path spelled two ways is one place. The JS realpath keeps a Windows 8.3 short name
  // while the working directory — and so the mine root — comes back long, and that pair let a
  // directory inside the mine through (measured, the suite's own temp paths). A spelling realpath
  // leaves alone (a UNC admin share, \\localhost\C$\…) is caught by identity: an existing ancestor
  // that IS the mine root by device and file id.
  const real = p => {
    let head = p; const tail = []
    while (!existsSync(head)) { const up = dirname(head); if (up === head) break; tail.unshift(basename(head)); head = up }
    return fwd(join(realpathSync.native(head), ...tail))
  }
  const fileId = p => { try { const s = statSync(p, { bigint: true }); return s.ino === 0n ? null : `${s.dev}:${s.ino}` } catch { return null } }
  const rootId = fileId(m.root)
  let under = false
  for (let p = dir; rootId !== null; p = dirname(p)) {
    if (existsSync(p) && fileId(p) === rootId) { under = true; break }
    if (dirname(p) === p) break
  }
  const rel = relative(real(m.root), real(dir))
  if (under || rel === '' || (rel !== '..' && !/^\.\.[\\/]/.test(rel) && !isAbsolute(rel))) {
    errln(`readset: ${a[0]} is inside the mine — put the reads in a new directory outside it (a temp directory); a reading file under the mine root would be read as part of the mine`)
    return 2
  }
  if (existsSync(dir)) {
    if (!statSync(dir).isDirectory() || readdirSync(dir).length > 0) {
      errln(`readset: ${a[0]} is not an empty directory — use a new one, so no read from an earlier run is taken for this one`)
      return 2
    }
  }

  if (scope.length === 0) {
    // no card to read: no reading at all — the judge takes the reviews alone, with their spans
    const w = writeAll(dir, [[join(dir, 'currency.jsonl'), currencyLines(reviews, () => 1)]], a[0], errln)
    if (w !== 0) return w
    out(`readset: judge only — no card to read · ${reviews.length} pair(s) awaiting a re-judgment name material sides only`)
    out(`  ${dir}/currency.jsonl — the judge's whole input (each review with its sides' spans), one verdict per review; no reader runs`)
    return 0
  }
  if (whole) {
    const w = writeAll(dir, [[join(dir, 'currency.jsonl'), currencyLines(reviews, () => 1)]], a[0], errln)
    if (w !== 0) return w
    out(`readset: whole — truths/index.md is ${kb(buf.length)} (within ${bound} KB): one reader reads it whole · scope ${scope.length} card(s), ${curCards.length} of them in ${reviews.length} pair(s) awaiting a re-judgment`)
    out(`  ${dir}/currency.jsonl — one finding per pair awaiting a re-judgment (the review whole and each card's evidence): the judge's input beside the reader's findings, one verdict per review`)
    return 0
  }

  // Scope groups in id order, a third of a read each, so the rest of the read is the mine.
  const groups = []
  let cur = []; let cb = 0
  for (const i of scope) {
    if (cur.length > 0 && cb + cards[i].bytes > Math.floor(B / 3)) { groups.push(cur); cur = []; cb = 0 }
    cur.push(i); cb += cards[i].bytes
  }
  if (cur.length > 0) groups.push(cur)
  const gbytes = g => g.reduce((s, i) => s + cards[i].bytes, 0)
  // One line larger than the room a read leaves would push its read past the bound — name the largest:
  // a line past a third of the bound sits in a scope group of its own and squeezes every read beside it.
  const room = B - Math.max(...groups.map(gbytes)) - MARGIN
  const big = cards.reduce((x, c) => (c.bytes > x.bytes ? c : x))
  if (big.bytes > Math.min(Math.floor(B / 3), room)) {
    errln(`readset: ${big.id}'s index line is ${kb(big.bytes)}, more than a read can hold beside its scope group under the ${bound} KB bound — shorten that claim`)
    return 1
  }

  const room0 = B - gbytes(groups[0]) - MARGIN
  const total = cards.reduce((s, c) => s + c.bytes, 0)
  const label = communities(cards, Math.ceil(cards.length / Math.max(1, Math.ceil(total / Math.max(1, room0)))))

  const groupOf = new Map()
  groups.forEach((g, k) => { for (const i of g) groupOf.set(i, k) })
  const reads = []
  groups.forEach((g, k) => {
    // Everything outside the scope, and the scope groups before this one.
    const others = cards.map((c, i) => i).filter(i => !groupOf.has(i) || groupOf.get(i) < k)
    if (others.length === 0) { reads.push({ k, g, mine: [], part: 1, parts: 1 }); return }
    const byLabel = new Map()
    for (const i of others) { if (!byLabel.has(label[i])) byLabel.set(label[i], []); byLabel.get(label[i]).push(i) }
    const chunks = pack([...byLabel.values()], B - gbytes(g) - MARGIN, cards)
    chunks.forEach((mine, c) => reads.push({ k, g, mine, part: c + 1, parts: chunks.length }))
  })

  // Every file is written before anything is announced, and a failed write takes back the files it
  // had written: half a reading set must not look like one.
  const texts = reads.map((r, n) => {
    const head = `# weavedoc readset - read ${n + 1} of ${reads.length} (scope group ${r.k + 1} of ${groups.length}, part ${r.part} of ${r.parts})`
    const body = [head, '', '## Scope', ...r.g.map(i => cards[i].line)]
    if (r.mine.length > 0) body.push('', '## Mine', ...r.mine.map(i => cards[i].line))
    return Buffer.from(body.join('\n') + '\n', 'latin1')
  })
  // groups.txt — one line per scope group, its card ids space-separated: what a run hands its fidelity
  // reviewer and its attest for the group it is finishing, so no id list is copied by hand.
  const idsOf = g => g.map(i => cards[i].id).sort((x, y) => parseInt(x.slice(1), 10) - parseInt(y.slice(1), 10))
  const groupsTxt = Buffer.from(groups.map(g => idsOf(g).join(' ')).join('\n') + '\n', 'latin1')
  // a pair's finding goes with the first group holding one of its cards — that group's judge rules it
  const groupOfId = new Map()
  groups.forEach((g, k) => { for (const i of g) groupOfId.set(cards[i].id, k + 1) })
  const files = texts.map((t, n) => [join(dir, `read-${n + 1}.md`), t])
  files.push([join(dir, 'groups.txt'), groupsTxt])
  // a review whose cards are in no group (material sides only) goes with group 1 — a real turn, once
  if (reviews.length) files.push([join(dir, 'currency.jsonl'), currencyLines(reviews, e => { const g = e.cards.map(c => groupOfId.get(c)).filter(Number.isInteger); return g.length ? Math.min(...g) : 1 })])
  const w = writeAll(dir, files, a[0], errln)
  if (w !== 0) return w
  out(`readset: ${reads.length} read(s) in ${dir} — truths/index.md is ${kb(buf.length)} (over ${bound} KB) · scope ${scope.length} card(s) in ${groups.length} group(s)${reviews.length ? `, ${curCards.length} of them in ${reviews.length} pair(s) awaiting a re-judgment (currency.jsonl: one finding per review, with its group)` : ''}`)
  groups.forEach((g, k) => {
    const mine = reads.map((r, n) => r.k === k ? `read-${n + 1}.md` : null).filter(Boolean)
    out(`  group ${k + 1}: ${g.length} card(s) (line ${k + 1} of groups.txt) — ${mine.join(' ')}`)
  })
  reads.forEach((r, n) => out(`  read-${n + 1}.md  group ${r.k + 1} · scope ${r.g.length} · mine ${r.mine.length} · ${kb(texts[n].length)}`))
  out('  every scope card meets every card outside its group in exactly one read; the cards of one group meet in each of its reads')
  return 0
}
