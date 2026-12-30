// package — the work package's runtime half (redesign phase 2; the model: packages.mjs).
//   package                         list them
//   package add <model> SPEC-…      a new WP-N.md, planned — grovespec-plan fills its goal and works
//   package start WP-N [--human]    the start gate: open it, its members in-progress
//   package drop WP-N               put it down: its members back where they were
// The last approve closes a package (cmd-approve). config `packages:` (`<model>: <AC items one
// session of it covers>`) is the plan's guide, not a gate: add and list report against it.
import { mkdirSync } from 'node:fs'
import { writeAtomic } from './project.mjs'
import { nodeSize, splitLines, setFmValue, fmValue, isNodeId } from './core.mjs'
import { git, repoState, packageStart } from './git.mjs'
import { packageState, packagePath, now, startBlock, PACKAGE_ID } from './packages.mjs'
import { allocateIds } from './cmd-issue.mjs'
import { releaseOnDone, endStepMark, startHold } from './cmd-claim.mjs'

const say = s => process.stdout.write(s + '\n')
const TID = { test: isNodeId }

// The lines of config `packages:`, read leniently enough for real model names — `opus[1m]`,
// a quoted `"gpt-5.1-codex"` (the shared config reader takes plain identifier keys only).
// A line that is not `<model>: <value>` comes back with value null, for validate to name.
export function packageEntries (configText) {
  const lines = splitLines(configText)
  const at = lines.findIndex(l => /^packages[ \t]*:[ \t]*(#.*)?$/.test(l))
  if (at === -1) return []
  const out = []
  for (const l of lines.slice(at + 1)) {
    if (/^[ \t]*(#.*)?$/.test(l)) continue
    if (!/^[ \t]/.test(l)) break
    const m = l.trim().match(/^(?:"([^"]+)"|'([^']+)'|([^\s"'#:][^#:]*?))[ \t]*:[ \t]*([^#]*?)[ \t]*(#.*)?$/)
    out.push(m ? { key: m[1] ?? m[2] ?? m[3], value: m[4].replace(/^(['"])(.*)\1$/, '$2').trim() } : { key: l.trim(), value: null })
  }
  return out
}
export function packageModels (P) {
  const m = new Map()
  for (const { key, value } of packageEntries(P.configText)) if (value !== null && /^[0-9]+$/.test(value)) m.set(key, Number(value))
  return m
}
export const acOf = (P, nodes) => nodes.reduce((sum, t) => sum + nodeSize(P.read(P.specPath(t)) ?? '').ac, 0)

// The runtime's own fields, in place; every other line keeps its bytes.
export function setFields (text, kv) {
  for (const [k, v] of Object.entries(kv)) {
    const next = setFmValue(text, k, v)
    if (next === null) return null
    text = next.replace(new RegExp(`^${k}: (\r?)$`, 'm'), `${k}:$1`)
  }
  return text
}
// A member spec's record status — null when its frontmatter cannot take the write.
export function setRecord (P, tid, value) {
  const text = P.read(P.specPath(tid))
  const next = text === null ? null : setFmValue(text, 'status', value)
  if (next === null) return false
  if (next !== text) writeAtomic(P.specPath(tid), next)
  return true
}

const USAGE = 'usage: grovespec package                         — list the work packages\n' +
  '       grovespec package add <model> SPEC-…      — a new planned package of these nodes (grovespec-plan)\n' +
  '       grovespec package start WP-N [--human]    — the start gate: open it, its nodes in-progress\n' +
  '       grovespec package drop WP-N               — put it down: its nodes go back to where they were\n'

export function cmdPackage (P, args, human) {
  const st = packageState(P)
  const [sub = '', ...rest] = args
  if (sub === '' && !human) return list(P, st)
  if (sub === 'add' && !human) return add(P, st, rest)
  if (sub === 'start' && rest.length === 1) return start(P, st, rest[0], human)
  if (sub === 'drop' && rest.length === 1 && !human) return drop(P, st, rest[0])
  say(USAGE.trimEnd())
  return 2
}

function list (P, st) {
  for (const m of st.problems) say(m)
  if (st.packages.length === 0) { say(`no work packages (${P.packagesDir.slice(P.root.length + 1)}/) — grovespec-plan makes them`); return st.problems.length ? 2 : 0 }
  const models = packageModels(P)
  for (const p of st.packages) {
    const done = p.works.filter(w => w.status === 'Done').length
    const budget = models.has(p.model) ? ` · ${acOf(P, p.nodes)} AC items of ${models.get(p.model)}` : ''
    const after = p.after.length ? ` · after ${p.after.join(' · ')}` : ''
    say(`${p.id}  ${p.status} · ${p.stage} · ${p.model} — ${p.nodes.map(t => `${t} (${P.statusOf(t) || 'gone'})`).join(' · ')} — works ${done} of ${p.works.length} done${after}${budget}`)
  }
  return st.problems.length ? 2 : 0
}

function add (P, st, args) {
  const [model = '', ...nodes] = args
  if (model === '' || nodes.length === 0) { say(USAGE.trimEnd()); return 2 }
  const ids = new Set(P.treeIds())
  const seen = new Set()
  for (const t of nodes) {
    if (!TID.test(t)) { say(`'${t}' is not a SPEC id`); return 2 }
    if (seen.has(t)) { say(`${t} is named twice`); return 2 }
    seen.add(t)
    if (!ids.has(t)) { say(`${t} is not in the tree`); return 2 }
    const other = st.openOf(t)
    if (other !== null) { say(`${t} is in ${other.id}, which is ${other.status} — one session builds a node; plan this one after it (after: [${other.id}])`); return 2 }
  }
  const got = allocateIds(P, { name: 'WP', files: st.packages.map(p => p.file), key: '#packages' }, 1)
  if (got.refused) { say(`cannot issue a package id — ${got.refused}`); return 2 }
  const id = got.ids[0]
  const text = ['---', `id: ${id}`, 'stage: main', 'status: planned', `model: ${model}`, `nodes: [${nodes.join(', ')}]`, 'after: []',
    'scope:', 'opened:', 'closed:', '---', '# <the goal in one line, as the person would say it>', '', '## Goal', '<what and why — from the request or the issues>', '',
    '## Works', '### W1 <work title>', '- Status: Todo', `- Nodes: ${nodes.join(', ')}`, '- Issues:', '<what to do, and when it counts as done>', ''].join('\n')
  mkdirSync(P.packagesDir, { recursive: true })
  writeAtomic(packagePath(P, id), text)
  say(`package: ${id} — ${model} builds ${nodes.join(' · ')} (planned) → ${packagePath(P, id).slice(P.root.length + 1)}; write its goal, works and after`)
  const budget = packageModels(P).get(model)
  if (budget !== undefined) {
    const ac = acOf(P, nodes)
    say(`  AC items now ${ac} of its budget ${budget}${ac > budget ? ' — over the budget: split the package or give it a bigger model' : ''}`)
  }
  return 0
}

function start (P, st, id, human) {
  for (const m of st.problems) say(m)
  if (st.problems.length) { say('the packages have the problem above — nothing was started'); return 2 }
  if (!PACKAGE_ID.test(id)) { say(USAGE.trimEnd()); return 2 }
  const p = st.byId(id)
  if (p === null) { say(`no such package: ${id}`); return 2 }
  if (p.status !== 'planned') { say(`${id} is ${p.status} — only a planned package starts`); return 2 }
  if (P.treeGatePending()) { say(`${id}: the tree gate is pending — a package starts after the tree is approved (grovespec next)`); return 2 }
  const k = startBlock(P, st, p)
  if (k !== null) {
    const q = k.kind === 'after' ? k.before[0] : null
    say(k.kind === 'after' ? `${id} starts after ${q.id}, which is ${q.status}${q.status === 'dropped' ? ' — edit its after: (grovespec-plan)' : ''}`
      : k.kind === 'busy' ? `${k.t} is in ${k.q.id}, which is ${k.q.status} — ${id} waits for it`
      : `${k.t} is blocked by ${k.b} (${k.was}), which is neither built nor in ${id} — ${k.by === null
        ? 'no package builds it: put it in this package, or plan its own (grovespec-plan)'
        : `${k.by.id} builds it, so that one goes first (grovespec next picks it)`}`)
    return 1
  }
  // Another worktree's hold on a member, read under the shared lock the claim takes (F1).
  const held = startHold(P, p)
  if (held !== null) { for (const l of held.lines) say(l); return held.code }
  const ts = now()
  if (ts === null) { say(`GROVESPEC_NOW is not an ISO-8601 UTC timestamp: '${process.env.GROVESPEC_NOW}' — refused`); return 2 }
  const text = setFields(P.read(p.file), { status: 'open', scope: human ? 'human' : 'machine', opened: ts })
  if (text === null) { say(`${p.file}  the frontmatter cannot take the start (status · scope · opened must be there) — nothing was started`); return 2 }
  for (const t of p.nodes) if (fmValue(P.read(P.specPath(t)) ?? '', 'status') === '') { say(`${t}: no status field to write — nothing was started`); return 2 }
  writeAtomic(p.file, text)
  for (const t of p.nodes) setRecord(P, t, 'in-progress')
  P.forget()
  say(`started: ${id} — open (scope taken by ${human ? 'you' : 'the machine'}); ${p.nodes.join(' · ')} in-progress`)
  say(`commit it on its own as: start ${id}: ${p.title || '<the goal>'}  — the cycle diff counts from that commit`)
  return 0
}

// Where a member stood right before this package opened: its spec's record in the start
// commit's parent (at HEAD, when the start is not committed yet) — built if it said built,
// otherwise planned. Only that state counts: a node the survey mapped, or a closed package
// once built, may since have been set back to planned (migrate packages turns a reopened
// draft into planned), and inferring built from either wrote built over a node nobody built
// (Codex review 2026-12-15, F3). Nothing to read (no repository) → planned, the side that
// leaves the node in front of a plan instead of silently done.
// The start commit is THIS project's (git.mjs packageStart): found by subject alone, a sibling
// project's later `start WP-N:` of the same number was read instead — its parent showed this
// project's member already in-progress, and a node built before the start came back planned
// (external re-review 2026-12-15, F5). `at` = that commit (with its files), or null to read HEAD.
// The spec file is read where the start commit wrote it, not at the current paths.tasks: a
// project that moved a path setting after the start lost the pre-start state the same way
// packageStart did (external re-review 3, 2026-12-16, F6). Its own Change Log file is not its
// record; a member the start did not touch (already in-progress), or an ambiguous one, falls
// back to the current path.
function startedAt (P, id) {
  if (repoState(P.root) !== 'repo') return undefined
  const found = packageStart(P, id)
  return found.ok && found.start ? { ...found.start, files: found.files } : null
}
function priorRecord (P, at, t) {
  if (at === undefined) return 'planned'
  const then = at ? at.files.filter(f => (f === `${t}.md` || f.endsWith(`/${t}.md`)) && !f.endsWith(`/changelog/${t}.md`)) : []
  const where = then.length === 1 ? `${at.h}^:${then[0]}` : `${at ? `${at.h}^` : 'HEAD'}:./${P.specPath(t).slice(P.root.length + 1)}`
  const r = git(P.root, ['show', where])
  const was = r.ok ? fmValue(r.out, 'status') : ''
  return was === 'built' || was === 'done' ? 'built' : 'planned'
}

function drop (P, st, id) {
  if (!PACKAGE_ID.test(id)) { say(USAGE.trimEnd()); return 2 }
  const p = st.byId(id)
  if (p === null) { say(`no such package: ${id}`); return 2 }
  if (p.status === 'closed' || p.status === 'dropped') { say(`${id} is ${p.status} — nothing to drop`); return 2 }
  const ts = now()
  if (ts === null) { say(`GROVESPEC_NOW is not an ISO-8601 UTC timestamp: '${process.env.GROVESPEC_NOW}' — refused`); return 2 }
  const text = setFields(P.read(p.file), { status: 'dropped', closed: ts })
  if (text === null) { say(`${p.file}  the frontmatter cannot take the drop (status · closed must be there) — nothing was dropped`); return 2 }
  const at = p.live ? startedAt(P, id) : undefined
  const back = p.live ? p.nodes.filter(t => P.read(P.specPath(t)) !== null).map(t => [t, priorRecord(P, at, t)]) : []
  writeAtomic(p.file, text)
  for (const [t, v] of back) setRecord(P, t, v)
  P.forget()
  say(`dropped: ${id}${back.length ? ` — ${back.map(([t, v]) => `${t} ${v}`).join(' · ')}` : ' — it never started; no node moved'}`)
  for (const line of releaseOnDone(P, id, true)) say(line)
  endStepMark(P.root, id)
  return 0
}
