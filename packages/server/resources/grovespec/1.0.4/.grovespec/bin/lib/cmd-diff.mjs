// cycle diff — the ONE derivation of "what review reads", mechanical.
// A package's cycle is its members' `SPEC-N:` commits after its `start WP-N:` commit — plus
// the hotfixes an `align` commit in that window tied to a member — and the uncommitted
// changes, limited to the cycle's files. Code is still committed per node (`SPEC-N: …`), so
// fresh, the hook and `files` attribute it exactly as before.
import { git, porcelainPaths, repoState, shallowState, emptyTree, idLog, packageStart, touched, showPrefix, gitFailure, alignedHotfixes } from './git.mjs'
import { packageState, PACKAGE_ID } from './packages.mjs'
import { commitNode } from './core.mjs'

const say = s => process.stdout.write(s + '\n')

export function cmdDiff (P, n) {
  if (n === '' || !PACKAGE_ID.test(n)) { say('usage: grovespec diff WP-N'); return 2 }
  const pkg = packageState(P).byId(n)
  if (pkg === null) { say(`no such package: ${n}`); return 2 }
  const rs = repoState(P.root)
  if (rs === 'broken') { say(`git did not answer (${gitFailure()}) — the cycle cannot be read; no diff was produced`); return 2 }
  if (rs === 'none') { say('not a git repository — diff reads the cycle from SPEC- commits'); return 2 }

  // Before ANY history answer, not just before the base: cut history also hides the
  // cycle's commits themselves, and "no SPEC- commits" over a shallow window read as
  // a calm empty cycle, exit 0.
  const sh = shallowState(P.root)
  if (sh === 'broken') { say('git rev-parse --is-shallow-repository failed — the cycle cannot be established; no diff was produced'); return 2 }
  if (sh === 'shallow') { say('this is a shallow clone — history is cut, so neither the cycle nor its base can be established; unshallow it (git fetch --unshallow), then re-run'); return 2 }

  // THIS project's commits (git.mjs idLog · packageStart): in a repository holding two
  // GroveSpec projects, a sibling's same-numbered `start WP-N:` moved the window and its
  // `SPEC-N:` commits joined this cycle (external re-review 2026-12-15, F5 class).
  const history = idLog(P)
  if (history === null) { say('git log failed — the cycle cannot be read; no diff was produced'); return 2 }
  const found = packageStart(P, n, history)
  if (!found.ok) { say('cannot read the files of the start commit — git failed; no diff was produced'); return 2 }
  const start = found.start
  if (start === null) { say(`${n} has no 'start ${n}:' commit — its cycle counts from that commit; commit the start first (grovespec package start prints it)`); return 2 }
  const r = git(P.root, ['rev-list', `${start.h}..HEAD`])
  if (!r.ok) { say(`git rev-list failed after ${start.h.slice(0, 7)} — the cycle boundary cannot be established; no diff was produced`); return 2 }
  const win = new Set(r.out.split('\n').filter(Boolean))
  const ids = new Set(history.filter(c => win.has(c.h) && pkg.nodes.includes(commitNode(c.s))).map(c => c.h))
  // The hotfixes an alignment in this window tied to a member (v0.29.0) — they landed before
  // the members' commits, so without them the base starts after the hotfix and its files
  // fall outside the set. One rule with the result seal (git.mjs alignedHotfixes).
  for (const t of pkg.nodes) {
    const hot = alignedHotfixes(P, t, history, c => win.has(c.h))
    if (hot === null) { say('cannot read the files of the align commits — git failed (git >= 2.31 is required for merge-aware diffs); no diff was produced'); return 2 }
    for (const c of hot) ids.add(c.h)
  }
  const commits = history.filter(c => ids.has(c.h))

  // The gate records are never the cycle's SUBJECT. A fix commit legitimately carries the
  // round record it just updated, and folding that into the diff hands the next COLD round
  // the previous rounds' verdicts, reasons and dropped findings. Issues and the package
  // files are held for the same reason: the backlog and the plan's bookkeeping are not code.
  const pfx = showPrefix(P.root)
  if (pfx === null) { say('git rev-parse --show-prefix failed — the review-record boundary cannot be established; no diff was produced'); return 2 }
  const held = [[P.reviewDir, 'file(s)', 'gate records are not this cycle\'s subject'],
    [P.issuesDir, 'issue file(s)', 'the backlog is not this cycle\'s subject'],
    [P.packagesDir, 'package file(s)', 'the plan\'s bookkeeping is not this cycle\'s subject']]
    .map(([d, what, why]) => ({ prefix: `${pfx}${d.slice(P.root.length + 1)}/`, rel: d.slice(P.root.length + 1), what, why, committed: new Set(), dirty: 0 }))
  const heldBy = f => held.find(h => f.startsWith(h.prefix)) ?? null
  const allIn = (l, h) => porcelainPaths(l).every(p => p.startsWith(h.prefix))
  const note = h => say(`  (${h.committed.size || h.dirty} ${h.what} under ${h.rel}/ held out — ${h.why})`)
  const label = `${n} (${pkg.nodes.join(' · ')})`

  const st0 = git(P.root, ['status', '--porcelain'])
  if (!st0.ok) { say('cannot read the working tree (git status failed) — uncommitted state unknown'); return 2 }
  const dirtyLines = st0.out.split('\n').filter(Boolean)

  if (commits.length === 0) {
    say(`cycle diff of ${label} — none of its nodes has a SPEC commit since ${start.h.slice(0, 7)} (start ${n}); nothing committed this cycle`)
    const shown = dirtyLines.filter(l => !held.some(h => allIn(l, h)))
    if (shown.length) {
      say('uncommitted changes (unattributed — see `grovespec fresh`):')
      for (const d of shown) say(`  ${d}`)
    } else if (dirtyLines.length === 0) say('working tree clean')
    for (const h of held) { h.dirty = dirtyLines.filter(l => allIn(l, h)).length; if (h.dirty) note(h) }
    return 0
  }

  const oldest = commits[commits.length - 1].h
  // Root-or-not is answered by the parent COUNT, never by whether a parent lookup
  // succeeded — a lookup failure is an error, not a root commit.
  const par = git(P.root, ['rev-list', '--parents', '-1', oldest])
  if (!par.ok) { say(`git rev-list failed at ${oldest.slice(0, 7)} — the cycle base cannot be established; no diff was produced`); return 2 }
  let base = `${oldest}^`
  if (par.out.trim().split(/\s+/).length === 1) {
    // A root commit diffs against the empty tree — ASKED of the repository (SHA-256 repos).
    base = emptyTree(P.root)
    if (base === null) { say('git hash-object failed — the empty-tree base for a root commit cannot be established; no diff was produced'); return 2 }
  }

  const files = []
  for (const c of commits) {
    const tf = touched(P.root, c.h)
    if (tf === null) { say(`cannot read the files of ${c.h.slice(0, 7)} — git show failed (git >= 2.31 is required for merge-aware diffs); no diff was produced`); return 2 }
    for (const f of tf) {
      const h = heldBy(f)
      if (h !== null) { h.committed.add(f); continue }
      if (!files.includes(f)) files.push(f)
    }
  }
  files.sort()

  say(`cycle diff of ${label} — ${commits.length} commit(s), base = parent of ${oldest.slice(0, 7)}`)
  for (const c of commits) say(`  ${c.h.slice(0, 7)} ${c.s}`)
  say('files:')
  for (const f of files) say(`  ${f}`)
  for (const h of held) if (h.committed.size) note(h)

  if (files.length === 0) {
    // `git diff base --` with no pathspec is the WHOLE tree — an empty cycle must show nothing.
    say(held.some(h => h.committed.size)
      ? '--- the cycle commits touched GroveSpec\'s own files only — nothing of this package to diff ---'
      : '--- no files touched by the cycle commits — nothing to diff ---')
  } else {
    say('--- diff (base → working tree, cycle files only) ---')
    // `top` makes the pathspec repo-root-relative from any cwd; `literal` stops [ ] * ? in
    // real filenames from globbing NEIGHBORS into a diff that claims to be cycle-files-only.
    const d = git(P.root, ['diff', base, '--', ...files.map(f => `:(top,literal)${f}`)])
    if (!d.ok) {
      process.stdout.write(d.err)
      say('git diff failed — the diff above is incomplete or absent; not a produced diff')
      return 2
    }
    process.stdout.write(d.out)
  }

  // Uncommitted edits OUTSIDE the cycle's files are not this package's work — surface them
  // instead of silently folding them in or silently dropping them.
  const outside = dirtyLines.filter(l => !porcelainPaths(l).some(p => files.includes(p)) && !held.some(h => allIn(l, h)))
  if (outside.length) {
    say('--- uncommitted outside the cycle files (not shown above — see `grovespec fresh`) ---')
    for (const l of outside) say(`  ${l}`)
  }
  for (const h of held) {
    const more = dirtyLines.filter(l => allIn(l, h) && !porcelainPaths(l).every(p => h.committed.has(p))).length
    if (!more) continue
    if (h.committed.size) say(`  (+ ${more} more, uncommitted — held out for the same reason)`)
    else { h.dirty = more; note(h) }
  }
  return 0
}
