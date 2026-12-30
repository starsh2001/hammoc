// fresh — out-of-band signals: changes to the project that did not go through the skills.
// The watched scope is the whole project except what GroveSpec owns and what the agent
// hosts keep (Project.ownPaths, v0.24.0) — the product is code and the resources beside
// it. Watching src/tests alone let an art or config change made outside the skills go
// unrecorded while the result seal already covered it.
// A REPORT, not a gate: a human may hot-fix deliberately; the answer is grovespec-revise
// (reconcile spec ↔ code), so validate stays green and this command surfaces the list.
// Exit 1 when signals exist (CI can watch it); the skills surface it, never block on it.
import { git, porcelainPaths, repoState, shallowState, log, projectLog, historyFiles, mergeHashes, NODE_COMMIT, SKILL_COMMIT, MIGRATE_COMMIT, HOTFIX_COMMIT, alignedBy, gitFailure } from './git.mjs'
import { commitNode } from './core.mjs'

const say = s => process.stdout.write(s + '\n')
const PLAN_COMMIT = /^plan #[0-9]+: /

// ── grading (v0.15.0) ─────────────────────────────────
// Not every out-of-band change carries the same interest rate. One that touches a
// done node's CONTRACT surface compounds — the next gated consumer builds on the
// stale contract — so it wants a revise before anyone reads it. One inside the
// contract is cheap debt: it can wait for a later cleanup batch. The distinction is a
// computation (owner's Contract idents ∩ the change's text), so fresh makes the
// call instead of leaving it to an agent's or a person's judgment at absorption
// time. The hook (bin/hook-route.mjs) mirrors these two helpers at edit time.

// historyFiles (every commit with its files, one git call) and projectLog (this project's
// commits, nested or not) live in git.mjs — every reader of commit subjects shares them.

// Owner = the most recent `SPEC-N:` cycle commit touching the file — now, or (for a
// graded commit) just before that commit landed. `wanted` names the commits whose
// before-owners are needed.
function ownerIndex (hist, wanted) {
  const now = new Map(); const at = new Map()
  for (const c of hist) {
    if (wanted.has(c.h)) at.set(c.h, new Map(c.files.map(f => [f, now.get(f) ?? null])))
    const m = commitNode(c.s)
    if (m) for (const f of c.files) now.set(f, m)
  }
  return { now, at }
}

// Backticked identifier-shaped names from the spec's Contract section — the
// observable surface a consumer relies on.
export function contractIdents (taskText) {
  const m = taskText.match(/^## Contract$([\s\S]*?)(?=^## )/m)
  if (!m) return []
  const ids = new Set()
  for (const t of m[1].matchAll(/`([^`\n]+)`/g)) {
    const s = t[1].trim()
    if (/^[A-Za-z_][A-Za-z0-9_.]*(\(\))?$/.test(s) && s.length >= 3) ids.add(s.replace(/\(\)$/, ''))
  }
  return [...ids]
}

// A patch's CHANGED lines only. --unified=0 already drops context lines, but the
// hunk header itself carries git's enclosing-scope label (`@@ … @@ x = summary_line`)
// — a neighbouring contract name there graded an unrelated one-liner as touching
// (measured on the first smoke). +++/--- file headers go for the same reason.
const changedOnly = patch => patch === null ? null : patch.split('\n').filter(l => /^[+-]/.test(l) && !/^(\+\+\+|---)/.test(l)).join('\n')

// One line per owning node: does this change's text reach that node's Contract
// surface? `null` change text (unreadable diff) grades conservatively as touching —
// the false-"inside" is the silent-drift direction, same asymmetry as revise's.
function gradeLines (P, ownerToo) {
  const lines = []
  for (const [owner, text] of ownerToo) {
    if (owner === null) { lines.push('    → unowned yet (no SPEC- history) — a plan/revise gives it an owner'); continue }
    let task = null
    try { task = P.read(P.specPath(owner)) } catch { task = null }
    if (task === null) { lines.push(`    → ${owner} (its spec file is gone) — treat as contract-touching`); continue }
    const name = P.nameOf(owner)
    const hit = text === null ? '?' : (contractIdents(task).find(id => text.includes(id)) ?? null)
    if (hit === null) lines.push(`    → ${owner} (${name}): inside the contract — can wait for a later cleanup batch`)
    else if (hit === '?') lines.push(`    → ${owner} (${name}): diff unreadable — graded contract-touching (the safe direction)`)
    else lines.push(`    → ${owner} (${name}): touches its Contract surface (\`${hit}\`) — revise before a consumer reads it`)
  }
  return lines
}

// The signals themselves, computed without printing — cmd-next counts them as parked
// work at the all-done terminal. Not a repo → no signals (fresh has nothing to compare).
// `broken` carries a git failure: signals could not be computed — the caller must say
// so, never proceed on "no signals" (a failure folded into clean is the silent shrink).
export function freshSignals (P) {
  const rs = repoState(P.root)
  if (rs === 'none') return { dirty: [], offband: [], adoption: null, repo: false, nested: false, broken: null }
  if (rs === 'broken') return { dirty: [], offband: [], adoption: null, repo: true, nested: false, areas: [], broken: `git did not answer (${gitFailure()})` }
  const sh = shallowState(P.root)
  if (sh === 'broken') return { dirty: [], offband: [], adoption: null, repo: true, nested: false, areas: [], broken: 'git rev-parse --is-shallow-repository failed' }
  if (sh === 'shallow') return { dirty: [], offband: [], adoption: null, repo: true, nested: false, areas: [], broken: 'shallow clone — classification over cut history would under-report; unshallow it (git fetch --unshallow)' }

  if (P.pathProblems.length) return { dirty: [], offband: [], adoption: null, repo: true, nested: false, areas: [], broken: 'config paths are unresolvable (run grovespec validate)' }
  const own = P.ownPaths()
  // A node file under its name before `migrate specs` (TASK-N.md, and its changelog/TASK-N.md)
  // is the ledger too: that directory was paths.tasks, renamed since, so no owned path names it —
  // and every commit that touched it read as a hand edit of the product.
  const outsideOwn = g => g !== '' && !own.some(o => g === o || g.startsWith(`${o}/`)) && !/(?:^|\/)TASK-[0-9]+\.md$/.test(g)
  const areas = ['the project outside GroveSpec\'s own files']

  // git reports paths relative to the REPO root; a project nested deeper (a monorepo
  // subdir, a fixture inside a bigger repo) sees its own files behind that prefix.
  const pr = git(P.root, ['rev-parse', '--show-prefix'])
  if (!pr.ok) return { dirty: [], offband: [], adoption: null, repo: true, areas, nested: false, broken: 'git rev-parse --show-prefix failed' }
  const pfx = pr.out.trim()                              // '' exactly at the toplevel
  const nested = pfx !== ''
  const inAreas = f => f.startsWith(pfx) && outsideOwn(f.slice(pfx.length))

  // -uall: an untracked directory folds to one `?? dir/` line by default, and the
  // fold hid nested untracked files from the area filter (same hole dirtyUnder had).
  const st = git(P.root, ['status', '--porcelain', '--untracked-files=all'])
  if (!st.ok) return { dirty: [], offband: [], adoption: null, repo: true, areas, nested, broken: 'git status failed (corrupt index?)' }
  const dirty = st.out.split('\n').filter(Boolean).filter(l => porcelainPaths(l).some(inAreas))

  // Committed history is classified only at the toplevel. Nested, the outer repo's
  // ordinary life (none of its commits SPEC-prefixed) would all read as this project's
  // signals — and a project checked into a bigger repo would see its `next` change as
  // that repo's history grows. Nested projects keep the uncommitted signals above.
  if (nested) return { dirty, offband: [], adoption: null, repo: true, areas, nested, outsideOwn, inAreas, broken: null }

  // The adoption anchor — where history stops being baseline and starts owing SPEC-
  // attribution. Primary: the commit that first brings `.grovespec` in (survives squash
  // merges and hand adoption, where no SPEC- prefix exists; brownfield code predates it,
  // so the mapped baseline stays exempt). Fallback: the first SPEC- commit (a repo that
  // never committed `.grovespec` — e.g. it is ignored — still gets an anchor).
  // (Toplevel only, from here on — where every commit is the project's, log() IS projectLog.)
  const all = log(P.root)
  if (all === null) return { dirty, offband: [], adoption: null, repo: true, areas, nested, broken: 'git log failed' }
  const gs = all.length ? git(P.root, ['rev-list', '--reverse', 'HEAD', '--', '.grovespec']) : { ok: true, out: '' }
  if (!gs.ok) return { dirty, offband: [], adoption: null, repo: true, areas, nested, broken: 'git rev-list failed' }
  const taskCommits = all.filter(c => NODE_COMMIT.test(c.s))
  const gsFirst = gs.out.split('\n').filter(Boolean)[0] ?? null
  const adoption = gsFirst ?? (taskCommits.length ? taskCommits[taskCommits.length - 1].h : null)
  const offband = []
  if (adoption !== null) {
    const r = git(P.root, ['rev-list', `${adoption}..HEAD`])
    if (!r.ok) return { dirty, offband: [], adoption, repo: true, areas, nested, broken: 'git rev-list failed' }
    let after = new Set(r.out.split('\n').filter(Boolean))
    // A planning pass reconciles what came before it (v0.24.0): plan collects `fresh` and
    // disposes of every signal — absorbed through a reopen, or dropped — and its own
    // `plan #N:` commit is the record that it did. Counted from adoption, a reconciled
    // commit stayed a signal for good, and an all-done tree routed to plan again after
    // every plan. So the newest plan after adoption is where counting starts; uncommitted
    // changes are signals whatever the anchor.
    const plan = all.find(c => after.has(c.h) && PLAN_COMMIT.test(c.s)) ?? null
    if (plan !== null) {
      const pr2 = git(P.root, ['rev-list', `${plan.h}..HEAD`])
      if (!pr2.ok) return { dirty, offband: [], adoption, repo: true, areas, nested, broken: 'git rev-list failed' }
      after = new Set(pr2.out.split('\n').filter(Boolean))
    }
    const anchor = plan !== null ? `${plan.s.match(/^plan #[0-9]+/)[0]} ${plan.h.slice(0, 7)}` : `adoption ${adoption.slice(0, 7)}`
    // Merge commits are not classified: their content arrived via the branch's own
    // commits, which this very loop already answers for — counting the merge again
    // reported SPEC-attributed work as out-of-band. (A conflict resolution's own
    // hand-content is invisible here — a stated limit, same as the nested case.)
    const merges = mergeHashes(P.root)
    if (merges === null) return { dirty, offband: [], adoption, repo: true, areas, nested, broken: 'git rev-list --merges failed' }
    const hist = historyFiles(P)
    if (hist === null) return { dirty, offband: [], adoption, repo: true, areas, nested, broken: 'git log --name-only failed (git >= 2.31 required)' }
    const filesOf = new Map(hist.map(c => [c.h, c.files]))
    // Attribution is by the documented commit grammar, both shapes: the `SPEC-N:`
    // cycle anchor AND the skills' step/gate/decision shapes (SKILL_COMMIT) — a
    // `review SPEC-N:` commit is the skills' own writing, not a hand edit — and a
    // `migrate: …` commit the runtime's (MIGRATE_COMMIT). A `hotfix:` commit stays a
    // signal until an `align` commit names it (hotfixState below).
    const aligned = alignedBy(all)
    for (const c of all) {
      if (!after.has(c.h) || merges.has(c.h) || NODE_COMMIT.test(c.s) || SKILL_COMMIT.test(c.s) || MIGRATE_COMMIT.test(c.s) || (HOTFIX_COMMIT.test(c.s) && aligned(c.h))) continue
      if ((filesOf.get(c.h) ?? []).some(inAreas)) offband.push({ ...c, files: filesOf.get(c.h) })
    }
    return { dirty, offband, adoption, anchor, planned: plan !== null, repo: true, areas, nested, outsideOwn, inAreas, hist, broken: null }
  }
  return { dirty, offband, adoption, anchor: null, planned: false, repo: true, areas, nested, outsideOwn, inAreas, hist: [], broken: null }
}

// Drift — a node whose code moved outside the skills: the owner of a file fresh lists, now
// (uncommitted) or as the out-of-band commit found it. Computed every time, never stored
// (redesign phase 2, P2). { nodes: Set, broken } — broken = the signals could not be read.
// Paths stay repository-relative end to end — git's status and log both print them so — and
// the filter is fresh's own area test, which strips a nested project's prefix before asking
// whether a path is GroveSpec's. A nested project has only uncommitted signals; their owners
// come from the same history (status --json said drift: false there while fresh listed the
// change — Codex review 2026-12-15, K2).
export function driftNodes (P, sig = freshSignals(P)) {
  if (sig.broken !== null || !sig.repo) return { nodes: new Set(), broken: sig.broken }
  const hist = sig.nested ? (sig.dirty.length ? historyFiles(P) : []) : (sig.hist ?? [])
  if (hist === null) return { nodes: new Set(), broken: 'git log --name-only failed (git >= 2.31 required)' }
  const idx = ownerIndex(hist, new Set(sig.offband.map(c => c.h)))
  const nodes = new Set()
  for (const l of sig.dirty) if (!l.startsWith('??')) for (const p of porcelainPaths(l).filter(sig.inAreas)) { const o = idx.now.get(p); if (o) nodes.add(o) }
  for (const c of sig.offband) for (const p of c.files.filter(sig.inAreas)) { const o = idx.at.get(c.h)?.get(p); if (o) nodes.add(o) }
  return { nodes, broken: null }
}

// The hotfix lane's ledger (v0.29.0): `hotfix: …` commits that no `align <sha>: …` commit
// names yet, oldest first. Counted in the window fresh counts in — after GroveSpec arrived
// and after the newest plan, which reconciled what came before it (a hotfix made under an
// older runtime included). One git call when history holds no hotfix subject; a broken git
// is said, never folded into "nothing owed" (cmd-next stops on it).
export function hotfixState (P) {
  const rs = repoState(P.root)
  if (rs !== 'repo') return { owed: [], broken: rs === 'broken' ? `git did not answer (${gitFailure()})` : null }
  const any = log(P.root)
  if (any === null) return { owed: [], broken: 'git log failed' }
  if (!any.some(c => HOTFIX_COMMIT.test(c.s))) return { owed: [], broken: null }
  const list = args => { const r = git(P.root, args); return r.ok ? new Set(r.out.split('\n').filter(Boolean)) : null }
  // This project's history (projectLog) — the hotfix, the align naming it and the plan
  // reconciling it alike: a neighbour project's plan or align must not close this one's debt
  // (cold review 2026-11-08).
  const all = projectLog(P)
  if (all === null) return { owed: [], broken: 'git log failed (git >= 2.31 required)' }
  const aligned = alignedBy(all)
  const hot = all.filter(c => HOTFIX_COMMIT.test(c.s) && !aligned(c.h))
  if (!hot.length) return { owed: [], broken: null }
  const gs = git(P.root, ['rev-list', '--reverse', 'HEAD', '--', '.grovespec'])
  if (!gs.ok) return { owed: [], broken: 'git rev-list failed' }
  const tasks = all.filter(c => NODE_COMMIT.test(c.s))
  const adoption = gs.out.split('\n').find(Boolean) ?? (tasks.length ? tasks[tasks.length - 1].h : null)
  if (adoption === null) return { owed: [], broken: null }
  let window = list(['rev-list', `${adoption}..HEAD`])
  const plan = window === null ? null : all.find(c => window.has(c.h) && PLAN_COMMIT.test(c.s)) ?? null
  if (plan !== null) window = list(['rev-list', `${plan.h}..HEAD`])
  if (window === null) return { owed: [], broken: 'git rev-list failed' }
  return { owed: hot.filter(c => window.has(c.h)).reverse(), broken: null }
}

// Parked work the newest planning pass already ruled on (v0.25.0). A plan dispositions the
// whole parked list it is shown — adopt, drop, or keep parked — and its `plan #N:` commit is
// the record that it did. Before this, a list the person had just chosen to keep parked sent
// `next` straight back to plan: "keep it all for later" came back as the same questions four
// minutes on, and a request kept for later as the same question at every plan. Returns that
// plan's anchor when nothing it held has been TOUCHED since (by any commit after it, or an
// uncommitted edit), null when there is no plan yet, something was, or git cannot tell:
//  · an issue touched since that can open a milestone now (closed and reopened, lowered and
//    raised again: the net difference against the plan can be nothing — touched is the test);
//    a new low or medium note, a package's own records or a retro never re-ask;
//  · a planned node in no package (`unpackaged`, its ids), once any package file or its own
//    spec was touched since — a milestone ran, or a drop handed it back. A plan that keeps a
//    later stage's nodes for later holds them until then;
//  · a legacy backlog file or a legacy node record (where followups live).
export function planSaw (P, unpackaged = []) {
  if (repoState(P.root) !== 'repo') return null
  // THIS project's newest plan: a sibling project's `plan #N:` ruled on its own parked work,
  // and read here it passed this project's untouched backlog as already decided (F5 class).
  const all = projectLog(P)
  if (all === null) return null
  const plan = all.find(c => PLAN_COMMIT.test(c.s))
  if (plan === undefined) return null
  const rel = p => p.slice(P.root.length + 1)
  // The legacy backlog files and the legacy node records (where followups live): any move re-asks.
  const legacy = [P.findingsPath, P.restructuringPath, P.requestsPath].map(p => `:(literal)${rel(p)}`)
    .concat(`:(glob)${rel(P.reviewDir)}/SPEC-*.yaml`, `:(glob)${rel(P.reviewDir)}/TASK-*.yaml`)
  // History is read whole: `--full-history` (a path filter otherwise simplifies away a branch
  // that ends where it began — closed and reopened), a merge's own diff against its first
  // parent (a merge shows none by default), both sides of a rename — the touched() rule.
  const HIST = ['--full-history', '--diff-merges=first-parent', '--no-renames']
  const moved = git(P.root, ['log', '-1', '--format=%H', ...HIST, `${plan.h}..HEAD`, '--', ...legacy])
  if (!moved.ok || moved.out.trim() !== '') return null
  const dirty = git(P.root, ['status', '--porcelain', '--untracked-files=all', '--', ...legacy])
  if (!dirty.ok || dirty.out.trim() !== '') return null
  // Every path under the issues, packages and tasks dirs touched since the plan: in a commit
  // after it, changed in the working tree, or new and untracked (all relative to the project).
  const watched = [P.issuesDir, P.packagesDir, P.specsDir].map(p => `:(literal)${rel(p)}`)
  // -z keeps a non-ASCII path unquoted.
  const runs = [
    git(P.root, ['log', '--format=', '--name-only', '-z', '--relative', ...HIST, `${plan.h}..HEAD`, '--', ...watched]),
    git(P.root, ['diff', '--name-only', '-z', '--relative', '--no-renames', 'HEAD', '--', ...watched]),
    git(P.root, ['ls-files', '-z', '--others', '--exclude-standard', '--', ...watched])
  ]
  if (runs.some(r => !r.ok)) return null
  const touched = new Set(runs.flatMap(r => r.out.split(/[\0\n]/)).map(s => s.trim()).filter(Boolean).map(f => `${P.root}/${f}`))
  const under = (dir, f) => f.startsWith(dir.endsWith('/') ? dir : `${dir}/`)
  for (const f of touched) {
    if (!under(P.issuesDir, f) || !/\/ISSUE-[0-9]+\.md$/.test(f) || P.read(f) === null) continue
    if (P.issueOpens(P.issueOf(f))) return null
  }
  // A package is a WP-N.md (packages.mjs reads nothing else); another file there is a note.
  if (unpackaged.length && [...touched].some(f => (under(P.packagesDir, f) && /\/WP-[0-9]+\.md$/.test(f)) ||
      unpackaged.some(t => f === `${P.specsDir.replace(/\/$/, '')}/${t}.md`))) return null
  return `${plan.s.match(/^plan #[0-9]+/)[0]} ${plan.h.slice(0, 7)}`
}

export function cmdFresh (P) {
  const sig = freshSignals(P)
  if (sig.broken !== null) { say(`fresh: cannot classify history — ${sig.broken}; nothing was reported (a git failure is not a clean pass)`); return 2 }
  if (!sig.repo) { say('not a git repository — fresh compares history against the skills\' commits'); return 2 }
  const { dirty, offband, adoption, anchor, planned, nested, outsideOwn, hist } = sig

  if (dirty.length === 0 && offband.length === 0) {
    if (nested) say('fresh: clean — uncommitted only (nested in a larger repository; committed history is not classified here)')
    else say(`fresh: clean — every change to the project${planned ? ` since ${anchor} (the plan reconciled what came before)` : ''} went through the skills' commits (GroveSpec's own files and the agent hosts' aside)${adoption === null ? ' (no adoption anchor yet — no committed .grovespec, no SPEC- commit)' : ''}`)
    return 0
  }
  say('fresh: out-of-band signals — changes to the project that did not go through the skills')
  const inArea = outsideOwn
  const idx = nested ? null : ownerIndex(hist ?? [], new Set(offband.map(c => c.h)))
  if (dirty.length) {
    say('uncommitted:')
    for (const l of dirty) {
      say(`  ${l}`)
      if (nested) continue // paths carry the outer repo's prefix — owners aren't ours to name
      const owners = new Map()
      for (const p of porcelainPaths(l).filter(inArea)) {
        // An untracked file has no history to own it — nothing to grade.
        const o = l.startsWith('??') ? null : (idx?.now.get(p) ?? null)
        if (owners.has(o)) continue
        if (o === null) owners.set(o, '')
        // --unified=0: grade the CHANGED lines only — default context lines made a
        // neighbouring contract name read as touched (measured on the first smoke).
        else { const d = git(P.root, ['diff', '--unified=0', 'HEAD', '--', p]); owners.set(o, changedOnly(d.ok ? d.out : null)) }
      }
      for (const g of gradeLines(P, owners)) say(g)
    }
  }
  if (offband.length) {
    say(`commits outside the skills (since ${anchor}${planned ? ', which reconciled what came before' : ''}):`)
    for (const c of offband) {
      say(`  ${c.h.slice(0, 7)} ${c.s}`)
      const tf = c.files
      const show = git(P.root, ['show', c.h, '--format=', '--unified=0'])
      const patch = changedOnly(show.ok ? show.out : null)
      const owners = new Map()
      for (const p of tf.filter(inArea)) { const o = idx?.at.get(c.h)?.get(p) ?? null; if (!owners.has(o)) owners.set(o, patch) }
      for (const g of gradeLines(P, owners)) say(g)
    }
  }
  if (nested) say('(nested in a larger repository — committed history is not classified here; the list above is uncommitted changes only)')
  say('→ contract-surface items want a revise before a consumer reads them; inside-the-contract items can wait for a later cleanup batch. grovespec-revise absorbs either.')
  return 1
}
