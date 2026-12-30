// Work packages — the only unit of work (redesign phase 2, 2026-12-15). A package is one
// file, `<paths.packages>/WP-N.md`: the board's Epic, its works the Stories. A plan writes
// its goal, works, stage, model, nodes and `after`; the runtime alone writes `status`,
// `scope`, `opened` and `closed`, and the record status of the member specs it moves
// (planned → in-progress at start, → built at the last approve, back at a drop).
//
// The gate is the package's, not the node's: one result record per package
// (`<paths.review>/WP-N.review.yaml`), one cycle diff (the members' `SPEC-N:` commits after
// `start WP-N:`), one seal and one decision. A node keeps its spec, its Change Log and the
// record status the packages give it — nothing a node passes on its own.
//
// Core-only imports on purpose: git.mjs (the result seal) reads this, below the commands.
import { fmValue, splitLines, listItemCount, isNodeId } from './core.mjs'

export const PACKAGE_ID = /^WP-[0-9]+$/
export const STAGES = ['intent', 'prototype', 'main', 'release', 'quality']
export const STATUSES = ['planned', 'open', 'review', 'fix', 'closed', 'dropped']
export const LIVE = ['open', 'review', 'fix']
export const WORK_STATUSES = ['Todo', 'In Progress', 'Review', 'Done']
const TID = { test: isNodeId }
const ISO = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?Z$/

// The clock, pinnable for tests (GROVESPEC_NOW); null = malformed.
export function now () {
  const v = process.env.GROVESPEC_NOW ?? ''
  if (v === '') return new Date().toISOString()
  return ISO.test(v) ? v : null
}

const unq = s => s.trim().replace(/^'(.*)'$/, '$1')
// `[SPEC-5, SPEC-6]` → ['SPEC-5', 'SPEC-6'] — every token kept, so validate can name a bad one.
export const flowList = v => unq(v).replace(/^\[|\]$/g, '').split(',').map(t => t.trim()).filter(Boolean)
export const packagePath = (P, id) => `${P.packagesDir}/${id}.md`
export const numOf = id => Number(id.slice(3))

export function packageFiles (P) {
  let names
  try { names = P.listDir(P.packagesDir) } catch { return [] }
  return names.filter(n => /^WP-[0-9]+\.md$/.test(n)).sort((a, b) => numOf(a.slice(0, -3)) - numOf(b.slice(0, -3))).map(n => `${P.packagesDir}/${n}`)
}

// The works: `### W<n> <title>` under `## Works`, each with `- Status:` · `- Nodes:` · `- Issues:`.
function worksOf (text) {
  const out = []
  let inWorks = false
  let cur = null
  for (const l of splitLines(text)) {
    if (/^##[ \t]/.test(l)) { inWorks = /^##[ \t]+Works[ \t]*$/.test(l); cur = null; continue }
    if (!inWorks) continue
    const h = l.match(/^###[ \t]+(W[0-9]+)[ \t]*(.*)$/)
    if (h) { cur = { id: h[1], title: h[2].trim(), status: '', nodes: [], issues: [] }; out.push(cur); continue }
    const f = cur && l.match(/^-[ \t]+(Status|Nodes|Issues):[ \t]*(.*)$/)
    if (!f) continue
    if (f[1] === 'Status') cur.status = f[2].trim()
    else cur[f[1].toLowerCase()] = f[2].split(/[,\s]+/).filter(Boolean)
  }
  return out
}

export function readPackage (P, file) {
  const text = P.read(file) ?? ''
  const fm = k => unq(fmValue(text, k))
  const p = {
    id: fm('id'),
    file,
    stage: fm('stage'),
    status: fm('status'),
    model: fm('model'),
    nodes: flowList(fmValue(text, 'nodes')),
    after: flowList(fmValue(text, 'after')),
    scope: fm('scope'),
    opened: fm('opened'),
    closed: fm('closed'),
    title: (splitLines(text).find(l => /^#[ \t]/.test(l)) ?? '').replace(/^#[ \t]+/, '').trim(),
    works: worksOf(text)
  }
  p.live = LIVE.includes(p.status)
  return p
}

// Never throws: what cannot be read comes back as problems, and every caller says so
// instead of scheduling as if the package were not there.
export function packageState (P) {
  const packages = packageFiles(P).map(f => readPackage(P, f))
  const problems = []
  const ids = new Set(P.treeIds())
  const known = new Set(packages.map(p => p.id))
  for (const p of packages) {
    const at = p.file
    const name = at.slice(at.lastIndexOf('/') + 1, -3)
    if (p.id !== name) problems.push(`${at}  id '${p.id}' != filename '${name}' → set id to ${name}`)
    if (!STAGES.includes(p.stage)) problems.push(`${at}  stage '${p.stage}' invalid → use ${STAGES.join('|')}`)
    if (!STATUSES.includes(p.status)) problems.push(`${at}  status '${p.status}' invalid → use ${STATUSES.join('|')} (the runtime writes it)`)
    if (p.model === '') problems.push(`${at}  'model' is empty — a package names the model that builds it`)
    if (p.nodes.length === 0) problems.push(`${at}  'nodes' is empty — a package builds or changes at least one node`)
    for (const t of p.nodes) if (!TID.test(t)) problems.push(`${at}  '${t}' in 'nodes' is not a SPEC id`)
    for (const a of p.after) {
      if (!PACKAGE_ID.test(a)) problems.push(`${at}  '${a}' in 'after' is not a WP id`)
      else if (a === p.id) problems.push(`${at}  'after' names the package itself`)
      else if (!known.has(a)) problems.push(`${at}  'after' names ${a}, which has no package file`)
    }
    if (!['', 'human', 'machine'].includes(p.scope)) problems.push(`${at}  scope '${p.scope}' invalid → human|machine (the runtime writes it)`)
    for (const k of ['opened', 'closed']) if (p[k] !== '' && !ISO.test(p[k])) problems.push(`${at}  '${k}' is neither empty nor an ISO-8601 UTC timestamp`)
    if (p.status !== 'planned' && p.opened === '' && p.status !== 'dropped') problems.push(`${at}  status ${p.status} without 'opened' — the runtime stamps it at start`)
    for (const w of p.works) {
      if (w.status !== '' && !WORK_STATUSES.includes(w.status)) problems.push(`${at}  work ${w.id} Status '${w.status}' invalid → use ${WORK_STATUSES.join(' | ')}`)
    }
    // A closed package is history and may name a node merged away later; a live or planned
    // one may not — its session would look for a node that is gone.
    if (p.status !== 'closed' && p.status !== 'dropped') {
      for (const t of p.nodes) if (TID.test(t) && !ids.has(t)) problems.push(`${at}  ${p.id} is ${p.status} and names ${t}, which is not in the tree (edit the package, or grovespec package drop ${p.id})`)
    }
  }
  const owner = new Map()
  for (const p of packages.filter(x => x.live)) {
    for (const t of p.nodes) {
      if (owner.has(t)) problems.push(`${t} is in two open packages (${owner.get(t)} · ${p.id}) — one session builds a node (grovespec package drop one)`)
      else owner.set(t, p.id)
    }
  }
  return {
    problems,
    packages,
    byId: id => packages.find(p => p.id === id) ?? null,
    openOf: tid => packages.find(p => p.live && p.nodes.includes(tid)) ?? null,
    // The package a node shows under: the one building it, else the first planned one.
    of: tid => packages.find(p => p.live && p.nodes.includes(tid)) ?? packages.find(p => p.status === 'planned' && p.nodes.includes(tid)) ?? null
  }
}

// What keeps a planned package from starting, or null: an `after` package not closed · a
// member in another open package · a member's `blocked_by` outside it that is not built
// (with the live or planned package that builds the blocker, or null when none does). The
// ONE reading the start gate, next, check and status share — next once picked, again and
// again, a package the start gate refused (Codex review 2026-12-15, F2). The tree gate is
// the callers' own check: it holds every package, not this one.
export function startBlock (P, st, p) {
  const before = p.after.map(a => st.byId(a)).filter(q => q !== null && q.status !== 'closed')
  if (before.length) return { kind: 'after', before }
  for (const t of p.nodes) {
    const q = st.openOf(t)
    if (q !== null) return { kind: 'busy', t, q }
    for (const b of P.blockedIdsOf(P.specPath(t))) {
      if (P.statusOf(b) === 'built' || p.nodes.includes(b)) continue
      const by = st.packages.find(x => x !== p && (x.live || x.status === 'planned') && x.nodes.includes(b)) ?? null
      return { kind: 'blocked', t, b, was: P.statusOf(b) || 'missing', by }
    }
  }
  return null
}
// The block as next, check and status say it.
export function startBlockText (k) {
  if (k.kind === 'after') return `after ${k.before.map(q => `${q.id} (${q.status})`).join(' · ')}`
  if (k.kind === 'busy') return `${k.t} is in ${k.q.id} (${k.q.status})`
  return `${k.t} is blocked by ${k.b} (${k.was}), ${k.by === null ? 'which no package builds — plan it (grovespec-plan)' : `which ${k.by.id} builds`}`
}

// Where an open package stands, read off its result record — never off the stored status,
// which a step's own edits can outrun. 'build' · 'review' · 'fix' · 'approve' (a sealed clean
// pass, the machine takes it) · 'escalated' (a human rules) · 'issues' (passed, yet the record
// still lists open issues — validate names it, nothing approves past it).
export function phaseOf (P, p) {
  const text = P.read(P.reviewYamlPath(p.id))
  if (text === null) return 'build'
  const st = P.reviewStatus(P.reviewYamlPath(p.id))
  const open = listItemCount(text, 'open_issues')
  if (st === 'escalated') return 'escalated'
  if (st === 'passed') {
    if (open > 0) return 'issues'
    const ab = P.approvedBy(P.reviewYamlPath(p.id))
    return ab === 'pending' && P.resultSealReady(p.id) ? 'approve' : ab === 'human' || ab === 'machine' ? 'approve' : 'review'
  }
  return open > 0 ? 'fix' : 'review'
}
