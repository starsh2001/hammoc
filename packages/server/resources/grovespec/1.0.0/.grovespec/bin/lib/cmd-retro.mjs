// retro — the milestone's closing look (v0.16.0).
//
// Package-scoped gates structurally cannot see a defect COMPOSED across packages: the
// launcher's startup-timeout dead-end (M1) had every ingredient recorded in three
// different specs and was found only by an out-of-band whole-tree review after all
// gates were green. The retro institutionalizes that look: when every package is closed,
// ONE cross-package pass runs before the next plan — measured numbers first, then cold
// lenses that deliberately read across contract seams.
//
// This command is the deterministic floor of that step: it answers whether a retro
// is OWED and prints the milestone's measured numbers; the prose, the cold wave and the
// record belong to grovespec-retro (the skill). Owed = any `SPEC-N:` cycle commit
// after the newest retro record's anchor (or since GroveSpec arrived, when no record
// exists) — the retro's own commit is not SPEC-shaped, so a closed retro never owes itself.
//
// TERMINATION SAFETY: a retro's cold lenses never open work and never block a close — a
// capable reviewer asked again always returns something, so a closing review that
// could veto completion is a completion that never comes. Their must-fix findings are
// recorded as issues (grovespec issue add --type bug --source retro --severity high|critical)
// — the milestone stays closed; the NEXT milestone gains a reason
// to open. The one exception is the close run (v0.29.0, user decision 2026-11-08): the
// milestone's whole suite and its direct run, once, before the lenses — a run fails the
// same way every time it is asked, so a failure there becomes a one-work package that fixes
// it, which no reviewer's "something" can be made to do.
import { readdirSync } from 'node:fs'
import { commitNode } from './core.mjs'
import { git, repoState, shallowState, projectLog, NODE_COMMIT, SKILL_COMMIT, gitFailure } from './git.mjs'
import { freshSignals } from './cmd-fresh.mjs'
import { closeRun, milestoneCommand } from './cmd-test.mjs'
import { packageState } from './packages.mjs'
import { packageModels, acOf } from './cmd-package.mjs'
import { productFile } from './cmd-release.mjs'

const say = s => process.stdout.write(s + '\n')

// The newest retro record: paths.review/retro-N.md, highest N. Its frontmatter
// `anchor:` is the commit the milestone closed on. Missing/never = no anchor.
// Retro records are md on purpose — prose for a person, not gate state — so
// validate's yaml record sweep never adopts them; the directory is read directly.
export function latestRetro (P) {
  let best = null
  let names = []
  try { names = readdirSync(P.reviewDir) } catch { names = [] }
  for (const n of names) {
    const m = n.match(/^retro-([0-9]+)\.md$/)
    if (!m) continue
    const num = Number(m[1])
    if (best === null || num > best.n) best = { n: num, path: `${P.reviewDir}/${n}` }
  }
  if (best === null) return { n: 0, anchor: null, path: null }
  const text = P.read(best.path) ?? ''
  const a = text.match(/^anchor:\s*([0-9a-f]{7,40})\s*$/m)
  return { n: best.n, anchor: a ? a[1] : null, path: best.path }
}

// Owed-state for cmd-next's terminal: { owed, n, anchor, broken }.
export function retroOwed (P) {
  const rs = repoState(P.root)
  if (rs !== 'repo') return { owed: false, n: 0, anchor: null, broken: rs === 'broken' ? 'git did not answer' : null }
  const last = latestRetro(P)
  if (last.path !== null && last.anchor === null) return { owed: false, n: last.n, anchor: null, broken: `${last.path} has no readable anchor: line — the owed-state is unknowable until it is repaired` }
  // A project nested in a larger repository sees the OUTER repo's history too — an
  // unrelated outer `SPEC-77:` commit read as this project's work and made a debt
  // no retro could ever clear (external review 2026-09-25, F4). The milestone is this
  // project's commits only (git.mjs projectLog — nested, those whose own change touches the
  // subtree, a merge's against its first parent). Stated limit, same as fresh's: an empty
  // commit inside a nested project touches nothing there and goes uncounted.
  let commits = projectLog(P)
  if (commits === null) return { owed: false, n: last.n, anchor: last.anchor, broken: 'git log failed' }
  let adopted = null
  if (last.anchor !== null) {
    const r = git(P.root, ['rev-list', `${last.anchor}..HEAD`])
    if (!r.ok) return { owed: false, n: last.n, anchor: last.anchor, broken: `git rev-list failed — is the anchor ${last.anchor.slice(0, 7)} still reachable?` }
    const after = new Set(r.out.split('\n').filter(Boolean))
    commits = commits.filter(c => after.has(c.h))
  } else {
    // No retro yet: the first milestone begins where GroveSpec arrived — the oldest
    // commit touching .grovespec/ — not at the repository's first commit. An adopted
    // project with years of history counted all of it "in the milestone".
    const first = git(P.root, ['rev-list', '--topo-order', '--reverse', 'HEAD', '--', '.grovespec'])
    if (!first.ok) return { owed: false, n: last.n, anchor: null, broken: 'git rev-list failed' }
    adopted = first.out.split('\n').find(Boolean) ?? null
    if (adopted !== null) {
      const r = git(P.root, ['rev-list', 'HEAD', '--not', `${adopted}^@`])
      if (!r.ok) return { owed: false, n: last.n, anchor: null, broken: 'git rev-list failed' }
      const after = new Set(r.out.split('\n').filter(Boolean))
      commits = commits.filter(c => after.has(c.h))
    }
  }
  const work = commits.filter(c => NODE_COMMIT.test(c.s))
  return { owed: work.length > 0, n: last.n, anchor: last.anchor, adopted, work, inMilestone: commits, broken: null }
}

// The product files past `code.file.max` lines at HEAD that gained lines since `base`. null = not measurable.
export function grownPastLimit (P, base) {
  const max = Number(P.sch('code.file.max'))
  if (!Number.isInteger(max) || max <= 0 || base === null) return null
  const d = git(P.root, ['diff', '--numstat', base, 'HEAD'])
  if (!d.ok) return null
  const product = productFile(P)
  const files = []
  for (const l of d.out.split('\n')) {
    const m = l.match(/^([0-9]+)\t([0-9]+)\t(.+)$/)
    if (m === null) continue
    const [, add, del, path] = m
    if (Number(add) <= Number(del) || !product(path)) continue
    const now = git(P.root, ['show', `HEAD:${path}`])
    if (!now.ok) continue
    const after = now.out === '' ? 0 : now.out.split('\n').length - (now.out.endsWith('\n') ? 1 : 0)
    if (after > max) files.push({ path, before: after - (Number(add) - Number(del)), after })
  }
  return { max, files: files.sort((a, b) => b.after - a.after) }
}

export function cmdRetro (P) {
  const rs = repoState(P.root)
  if (rs === 'none') { say('not a git repository — retro measures the milestone from its commits'); return 2 }
  if (rs === 'broken') { say(`git did not answer (${gitFailure()}) — nothing was measured`); return 2 }
  if (shallowState(P.root) === 'shallow') { say('shallow clone — the milestone\'s history is cut; unshallow it (git fetch --unshallow), then re-run'); return 2 }
  const o = retroOwed(P)
  if (o.broken !== null) { say(`retro: cannot decide — ${o.broken}`); return 2 }

  if (!o.owed) {
    say(`retro: clean — no SPEC- work since ${o.anchor === null ? 'ever (empty milestone)' : `retro-${o.n} (anchor ${o.anchor.slice(0, 7)})`}; nothing to close`)
    return 0
  }

  // ── the milestone, measured ──
  const perNode = new Map()
  for (const c of o.work) {
    const id = commitNode(c.s)
    perNode.set(id, (perNode.get(id) ?? 0) + 1)
  }
  const steps = o.inMilestone.filter(c => SKILL_COMMIT.test(c.s)).length

  const escalated = []
  for (const f of P.reviewFiles()) {
    const t = P.read(f) ?? ''
    if (/^status:\s*escalated\s*$/m.test(t)) escalated.push(f.slice(P.root.length + 1))
  }
  const unratified = packageState(P).packages.filter(p => P.unratified(p.id)).map(p => p.id)
  const sig = freshSignals(P)
  const freshLine = sig.broken !== null ? `unreadable (${sig.broken})` : `${sig.dirty.length} uncommitted · ${sig.offband.length} out-of-band commit(s)`

  say(`retro: owed — SPEC- work landed since ${o.anchor !== null ? `retro-${o.n} (anchor ${o.anchor.slice(0, 7)})` : o.adopted !== null ? `GroveSpec arrived (${o.adopted.slice(0, 7)} — no retro yet)` : 'the beginning (no retro yet)'}`)
  say(`the milestone, measured:`)
  say(`  nodes changed: ${perNode.size} — ${[...perNode.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}(${v})`).join(' · ')}`)
  // The packages this milestone built: what each held against its model's budget — the
  // retro's own material for proposing the next budgets (grovespec-retro §1).
  const pst = packageState(P)
  if (pst.problems.length) say(`  packages: unreadable — ${pst.problems[0]}`)
  else {
    const models = packageModels(P)
    for (const p of pst.packages.filter(x => x.nodes.some(t => perNode.has(t)))) {
      const commits = p.nodes.reduce((n, t) => n + (perNode.get(t) ?? 0), 0)
      const rounds = P.reviewStatus(P.reviewYamlPath(p.id)) === '' ? '' : ` · review rounds ${P.read(P.reviewYamlPath(p.id)).match(/^round:\s*([0-9]+)/m)?.[1] ?? '?'}`
      say(`  ${p.id} ${p.status} (${p.stage} · ${p.model}): ${p.nodes.join(' · ')} — ${acOf(P, p.nodes)} AC items of ${models.get(p.model) ?? '?'} · ${commits} SPEC commit(s)${rounds}`)
    }
  }
  say(`  commits: ${o.work.length} SPEC cycle · ${steps} gate/step — ${o.work.length + steps} of ${o.inMilestone.length} total in the milestone`)
  say(`  escalated cycles: ${escalated.length}${escalated.length ? ' — ' + escalated.join(' · ') : ''}`)
  say(`  machine-approved awaiting ratify: ${unratified.length}${unratified.length ? ` (${unratified.join(', ')})` : ''}`)
  say(`  fresh debt: ${freshLine}`)
  // A product file past code.file.max that grew in this milestone — work piling onto one place
  // (0.33.0, a 2026-12-23 user decision: the next plan proposes a cleanup milestone; the person decides).
  const grown = grownPastLimit(P, o.anchor ?? o.adopted ?? null)
  if (grown !== null && grown.files.length) say(`  files past ${grown.max} lines that grew: ${grown.files.map(f => `${f.path} ${f.before}→${f.after}`).join(' · ')}`)
  // The close run (header above) counts only on the code the milestone closes on — HEAD.
  const cr = closeRun(P)
  const head = git(P.root, ['rev-parse', 'HEAD'])
  const onHead = cr !== null && head.ok && cr.commit === head.out.trim()
  const unset = milestoneCommand(P).cmd === ''
  const record = `${P.reviewDir.slice(P.root.length + 1)}/retro-${o.n + 1}.md`
  if (unset) say('  close run: no suite configured (milestone.test · review.test both empty) — the direct run is all of it')
  else if (!onHead) say(`  close run: not yet on this HEAD — grovespec test milestone${cr !== null ? ` (the last one ran on ${cr.commit === '' ? 'no commit' : cr.commit.slice(0, 7)})` : ''}`)
  else say(`  close run: ${cr.exit === 0 ? 'passed' : `FAILED (exit ${cr.exit})`} on HEAD ${cr.commit.slice(0, 7)}`)
  if (unset || (onHead && cr.exit === 0)) say(`next record: ${record} — grovespec-retro writes it (anchor = the HEAD its commit lands on top of)`)
  else if (onHead) say(`next record: none while the close run fails — put its fix in a package (grovespec package add) and commit as retro #${o.n + 1}: close run failed — … (grovespec-retro §2)`)
  else say('next record: none yet — the close run passes on HEAD first (grovespec-retro §2)')
  say('→ the close run comes first, and its failure becomes a package that fixes it; the cold lenses never open work — their must-fix findings become issues (grovespec issue add --source retro --severity high|critical) for the next plan.')
  return 1
}
