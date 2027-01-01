// Thin git access — the diff/fresh commands' one door to history. Still zero npm deps
// (node:child_process is a builtin); git itself is already a GroveSpec requirement.
import { execFileSync } from 'node:child_process'
import { commitNode, ownNodeFile } from './core.mjs'
import { packageState } from './packages.mjs'
import { existsSync } from 'node:fs'

// GROVESPEC_GIT overrides the binary: an unusual install can name its git, and the
// test suite points it at a void to prove every reader REFUSES when git cannot answer
// (a PATH-shim fake would not work — Windows' CreateProcess ignores scripts).
// LC_ALL=C pins git's messages so repoState below can read them on any locale.
// The paths out of one `git status --porcelain` line — a LIST, because a rename or copy
// line carries TWO (`R  old -> new`), and a reader that models one walks past the other.
// That is not theoretical: `git mv helper.py src/helper.py` left the whole line unmatched
// by either prefix, so the machine result gate read a dirty tree as clean and stamped the
// node done. Quoting is stripped per path: quotepath (pinned off below) governs only
// NON-ASCII bytes, while a space, a quote, a backslash or a control character is C-quoted
// regardless — and an unstripped quote never matches a configured prefix.
//
// Every porcelain reader goes through this. Saying so in a comment is what failed twice
// (the helper landed in one command, then two of three), so the suite now measures it:
// tests/fixtures … `quotepath` (a spaced hand-edit) and `renamegate` (a staged rename)
// put approve · fresh · diff over the same trees.
export function porcelainPaths (line) {
  const unq = p => p.startsWith('"') && p.endsWith('"') ? p.slice(1, -1) : p
  const rest = line.slice(3)
  // The separator only means "rename" between an unquoted path and the next; inside a
  // quoted path it is literal text, so split on the quoting-aware form first.
  const m = rest.match(/^(".*?"|[^"]*?) -> (".*"|.*)$/)
  return m ? [unq(m[1]), unq(m[2])] : [unq(rest)]
}

export function git (root, args) {
  // The caller's environment must not redefine how git reads OUR arguments or which
  // object graph it walks:
  //  · GIT_*_PATHSPECS turn our `:(top,literal)` prefixes into literal FILENAMES —
  //    every cycle-file pathspec then matched nothing and the diff body silently
  //    emptied while the header still claimed those files.
  //  · replace refs rewrite the graph: a `git replace A C` made a sealed full OID
  //    resolve and pass ancestry while whole SPEC commits vanished from log.
  //    --no-replace-objects makes every reader see one graph — the real one.
  //  · core.quotepath (git's DEFAULT true, and a user setting besides) C-escapes every
  //    non-ASCII byte in a path — `검토/x.yaml` prints as `"\352\262\200..."`. A reader
  //    comparing that against a configured path never matches, so the review-dir filter
  //    leaked record filenames into a cold diff and the clean-tree guard could walk past
  //    a dirty Korean-named file. `-z` fixes the same thing where the format allows it
  //    (touched · trackedPaths); porcelain's -z needs a different parser, so this pins the
  //    spelling for every reader. It closes only HALF the class — a space still quotes —
  //    so porcelainPaths() above is the other half, and both live here rather than at the
  //    call sites: a list of call sites is the thing that goes stale.
  const env = { ...process.env, LC_ALL: 'C' }
  for (const v of ['GIT_LITERAL_PATHSPECS', 'GIT_GLOB_PATHSPECS', 'GIT_NOGLOB_PATHSPECS', 'GIT_ICASE_PATHSPECS']) delete env[v]
  try {
    const out = execFileSync(process.env.GROVESPEC_GIT ?? 'git', ['--no-replace-objects', '-c', 'core.quotepath=false', '-C', root, ...args], {
      encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
      env
    })
    return { ok: true, out }
  } catch (e) {
    // code null = git never ran (missing binary, spawn failure) — distinct from git
    // running and answering non-zero; repoState needs the difference.
    lastFailure = e.code === 'ENOENT' ? 'git not found: ENOENT'
      : e.code === 'EPERM' || e.code === 'EACCES' ? `not allowed to run git: ${e.code}, a sandbox may be blocking it`
      : typeof e.code === 'string' ? `could not run git: ${e.code}`
      : `git exited ${e.status}${String(e.stderr ?? '').trim() ? `: ${String(e.stderr).trim().split('\n')[0]}` : ''}`
    return { ok: false, out: String(e.stdout ?? ''), err: String(e.stderr ?? ''), code: e.status ?? null }
  }
}

// Why the last failed git call failed, for the "git did not answer" messages. One phrase
// for every cause misled a session: a sandbox refused to spawn git (EPERM), the message
// said "missing or failing git", and init stopped over a git that was installed.
let lastFailure = ''
export const gitFailure = () => lastFailure || 'missing or failing git'

// Three answers, never two: 'repo' · 'none' (git ITSELF says this is not a repository)
// · 'broken' (git missing, crashing, or a corrupt repository). Collapsing broken into
// none turned a deleted git binary into "not a repo": id then issued from files alone
// (a possibly colliding number over unread history), validate skipped every
// history-bound check under a clean tick, and next's terminal forgot fresh entirely.
export function repoState (root) {
  const r = git(root, ['rev-parse', '--git-dir'])
  if (r.ok) return 'repo'
  if (r.code === 128 && /not a git repository/i.test(r.err)) {
    // git says the same words for "no repository here" and "a repository is here but
    // its HEAD/metadata is mangled" — opposite meanings. A `.git` marker present
    // while git denies the repo is damage, not absence: refs and objects may hold
    // SPEC history this runtime must not issue ids or verdicts over. (The marker
    // check covers the standard layout; a project nested under a corrupt OUTER repo
    // has no marker of its own and still reads as none — the stated residue.)
    return existsSync(`${root}/.git`) ? 'broken' : 'none'
  }
  return 'broken'
}
export const inRepo = root => repoState(root) === 'repo'

// A shallow clone's history READS successfully — and is cut. Every all-history answer
// (which ids ever existed, what a cycle's base is, which commits went unclassified)
// silently shrinks to the fetched window: a depth-1 clone re-issued a burned id with
// exit 0. 'full' | 'shallow' | 'broken'. The contract is a full clone — a shallow one
// is refused outright, even when the needed boundary happens to be local (a depth-2
// clone pays that precision away; proving "the needed history is here" per question
// is machinery the answer's value does not buy).
export function shallowState (root) {
  const r = git(root, ['rev-parse', '--is-shallow-repository'])
  if (!r.ok) return 'broken'
  return r.out.trim() === 'true' ? 'shallow' : 'full'
}

// A seal names BYTES, so its value must BE the canonical full commit id — 'HEAD', a
// branch name, 'HEAD~1' or a short sha all resolve today and MOVE tomorrow: a
// `reviewed_commit: HEAD` boundary made rev-list HEAD..HEAD an empty window and hid
// the entire live cycle. Resolve and require byte-equality with the recorded value.
// 'yes' | 'no' (resolves, but to a different spelling — a moving name) | 'broken'.
export function canonicalOidState (root, rc) {
  const r = git(root, ['rev-parse', '--verify', '--quiet', `${rc}^{commit}`])
  if (!r.ok) return 'broken'
  return r.out.trim() === rc ? 'yes' : 'no'
}

// Is `commit` an ancestor of HEAD? A reviewed_commit that merely EXISTS can sit on a
// sibling branch or a pre-rewrite line — rev-list rc..HEAD then "succeeds" and hands
// back a wrong cycle window. 'yes' | 'no' | 'broken'.
export function ancestorState (root, commit) {
  const r = git(root, ['merge-base', '--is-ancestor', commit, 'HEAD'])
  if (r.ok) return 'yes'
  if (r.code === 1) return 'no'
  return 'broken'
}

// The empty tree's id, ASKED of the repository — the SHA-1 constant is wrong in a
// SHA-256 repo, where a root cycle's base failed with "bad revision". stdin is
// /dev/null here, so `hash-object -t tree --stdin` hashes nothing: the empty tree,
// in whatever object format this repository uses. null when git cannot answer.
export function emptyTree (root) {
  const r = git(root, ['hash-object', '-t', 'tree', '--stdin'])
  return r.ok ? r.out.trim() : null
}

// The paths that are tracked AND present in the working tree, as repo-root-relative
// names. Two halves, both git's own answers:
//  · the index (`ls-files`) — not existsSync, which said yes to a DIRECTORY that
//    replaced a deleted file and, on Windows, to `Foo.js` and `foo.js` alike;
//  · minus `--deleted` — the index alone kept an UNSTAGED deletion "alive": files
//    then handed a nonexistent path to revise as its reading boundary, and the same
//    tree answered differently before and after a mere `git add -u`.
// `--full-name -- :/` because ls-files run from a SUBDIRECTORY otherwise lists only
// that subtree, named relative to it — a nested project then failed to find its own
// files under their repo-rooted names and reported every one as deleted.
export function trackedPaths (root) {
  const all = git(root, ['ls-files', '--full-name', '-z', '--', ':/'])
  if (!all.ok) return null
  const del = git(root, ['ls-files', '--full-name', '-z', '--deleted', '--', ':/'])
  if (!del.ok) return null
  const live = new Set(all.out.split('\0').filter(Boolean))
  for (const d of del.out.split('\0').filter(Boolean)) live.delete(d)
  return live
}

// The project's path below the repository toplevel ('' at the toplevel itself).
// git speaks repo-root-relative; the project thinks project-relative — every consumer
// that compares the two must convert through THIS, or a nested project reads wrong.
// null when git cannot answer.
export function showPrefix (root) {
  const r = git(root, ['rev-parse', '--show-prefix'])
  return r.ok ? r.out.trim() : null
}

// check-ignore answers three ways: exit 0 = ignored, exit 1 = not ignored, anything
// else = it could not answer. Folding the third into "not ignored" re-opened the very
// gate this check closes — an unanswerable ignore-state let pin seal a foreign HEAD
// and approve flip reviewed → done over it. 'yes' | 'no' | 'broken'.
export function ignoredState (root) {
  const r = git(root, ['check-ignore', '-q', '.'])
  if (r.ok) return 'yes'
  if (r.code === 1) return 'no'
  return 'broken'
}

// Untracked files git IGNORES under the given project-relative paths — files that can
// never reach a commit. Project-relative (ls-files names paths from the -C directory);
// null when git cannot answer.
export function ignoredUnder (root, paths) {
  const r = git(root, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--', ...paths])
  return r.ok ? r.out.split('\0').filter(Boolean) : null
}

// A result verdict is allowed to leave only its own gate artifacts mutable between
// pin and approval.  `grovespec diff` can review executable inputs outside the
// configured src/tests pair (package.json, a lockfile, build config, migrations at
// the project root, ...).  Limiting the pending seal to src/tests let one of those
// reviewed files change after the cold pass while approve still stamped `done`.
//
// The package's gate state is excluded from Git cleanliness: its file and its members' specs
// and Change Logs (approve writes the record status and the close there), the review
// directory (test logs and the pending verdict) and the backlog. Everything else inside THIS
// project is held still for the short pending window. A containing monorepo's siblings enter
// only when the members' commit history touched them, matching the wider subject that
// `grovespec diff` may have shown reviewers.
function resultSubjectPath (P, target) {
  const prefix = showPrefix(P.root)
  if (prefix === null) return null
  const pkg = packageState(P).byId(target)
  if (pkg === null) return null
  // A package may intentionally touch a shared monorepo sibling. `grovespec diff` includes
  // that path, so the hand-off seal must include it too. The members' all-cycle footprint is
  // a safe superset of this cycle and, unlike a stored path roster, cannot be truncated or
  // miss a new post-pin SPEC commit. The hotfixes an alignment tied to a member join it —
  // diff reads them too (alignedHotfixes).
  if (shallowState(P.root) !== 'full') return null
  // No other project's commits (idLog): a sibling project's same-numbered `SPEC-N:` / `start WP-N:`
  // put its files in this seal, and its own next commit blocked this decision (F5 class).
  const history = idLog(P)
  if (history === null) return null
  const footprint = new Set()
  const hotIds = new Set()
  for (const t of pkg.nodes) {
    const hot = alignedHotfixes(P, t, history)
    if (hot === null) return null
    for (const c of hot) hotIds.add(c.h)
  }
  const own = s => pkg.nodes.includes(commitNode(s)) || ['start', 'review', 'fix', 'approve'].some(k => s.startsWith(`${k} ${target}: `))
  for (const c of history) {
    if (!own(c.s) && !hotIds.has(c.h)) continue
    const paths = touched(P.root, c.h)
    if (paths === null) return null
    for (const path of paths) footprint.add(path)
  }
  const rel = p => p.startsWith(`${P.root}/`) ? p.slice(P.root.length + 1) : null
  const review = rel(P.reviewDir)
  const issues = rel(P.issuesDir)
  const pkgFile = rel(pkg.file)
  if (review === null || issues === null || pkgFile === null) return null
  const reviewPath = `${prefix}${review}`
  const issuesPath = `${prefix}${issues}`
  const runLockPath = `${prefix}.grovespec/run.lock`
  const gateState = new Set([`${prefix}${pkgFile}`, ...pkg.nodes.flatMap(t => [P.specPath(t), P.changelogPath(t)].map(f => rel(f)).filter(f => f !== null).map(f => `${prefix}${f}`))])
  return file => {
    if (gateState.has(file)) return false
    if (file === reviewPath || file.startsWith(`${reviewPath}/`)) return false
    // The backlog is a ledger, not reviewed input: a gate that records a problem outside
    // its target writes an issue (disposition.found), and that write must not break the
    // seal it sits beside.
    if (file === issuesPath || file.startsWith(`${issuesPath}/`)) return false
    // The dispatcher creates this owner file before invoking every mutating command
    // and removes it afterward; it is runtime coordination, never reviewer input.
    if (file === runLockPath || file.startsWith(`${runLockPath}/`)) return false
    if (footprint.has(file)) return true
    if (!file.startsWith(prefix)) return false
    return file.slice(prefix.length) !== ''
  }
}

// null means git could not establish the answer; [] means the whole pending result
// subject is clean.  Keep the original porcelain line for a useful refusal message.
export function dirtyResultSubject (P, target) {
  const inSubject = resultSubjectPath(P, target)
  if (inSubject === null) return null
  const r = git(P.root, ['status', '--porcelain', '--untracked-files=all'])
  if (!r.ok) return null
  return r.out.split('\n').filter(Boolean).filter(line => porcelainPaths(line).some(inSubject))
}

// Pending result decisions use a wider domain than the legacy src/tests code seal:
// every project path except this gate's own spec + review evidence.  The commit OID
// already binds the bytes at pin time; this check proves no descendant commit changed
// any of those bytes before approval.  --no-renames exposes both sides of a move.
export function resultSealBreach (P, target, commit) {
  const oid = canonicalOidState(P.root, commit)
  if (oid === 'broken') return `${commit.slice(0, 7)} cannot be resolved (unknown commit, or git failed) -- an unread check is not a passed one`
  if (oid === 'no') return `'${commit}' is not a canonical full commit id -- a seal names immutable bytes, never a moving name (re-run the gate so pin seals a real commit)`
  const anc = ancestorState(P.root, commit)
  if (anc === 'broken') return `${commit.slice(0, 7)} cannot be checked (git merge-base failed) -- an unread check is not a passed one`
  if (anc === 'no') return `${commit.slice(0, 7)} is not an ancestor of HEAD -- a seal from another line of history binds nothing here`
  const inSubject = resultSubjectPath(P, target)
  if (inSubject === null) return `whether the reviewed project moved since ${commit.slice(0, 7)} is unread (git rev-parse --show-prefix failed) -- an unread check is not a passed one`
  const r = git(P.root, ['diff', '--name-only', '--no-renames', '-z', `${commit}..HEAD`])
  if (!r.ok) return `whether the reviewed project moved since ${commit.slice(0, 7)} is unread (git diff failed) -- an unread check is not a passed one`
  const moved = r.out.split('\0').filter(Boolean).filter(inSubject)
  if (!moved.length) return null
  const shown = moved.slice(0, 5).join(', ')
  return `reviewed project input moved since ${commit.slice(0, 7)}: ${shown}${moved.length > 5 ? ` (+${moved.length - 5} more)` : ''}`
}

// (Why the ignore-state matters at all: git walks UP from the project, so a project
// dropped inside an ignored subtree of a bigger repo still answers 'repo' — while no
// commit of this code can ever exist there. Then `reviewed_commit` records that foreign
// HEAD, `approve` compares against it and passes for free, and `diff`/`fresh` read a
// history that never touched these files: a result gate sealed to bytes it never
// covered. Nesting itself is fine — a TRACKED subdirectory of a monorepo commits
// normally; only an ignored subtree is ungateable. See ignoredState above.)

// All commits as {h, s} (full hash, subject), newest first. Empty history → [].
// null when the call itself failed (corrupt objects, dying git) — "no commits" is a
// normal early state that callers answer calmly, so a failure must not wear it.
export function log (root) {
  const r = git(root, ['log', '--format=%H\t%s'])
  if (!r.ok) {
    // An unborn branch (init, nothing committed) IS empty history, not a failure.
    if (/does not have any commits yet|bad default revision/i.test(r.err)) return []
    return null
  }
  return r.out.split('\n').filter(Boolean).map(l => {
    const i = l.indexOf('\t')
    return { h: l.slice(0, i), s: l.slice(i + 1) }
  })
}

// Every commit HEAD reaches, oldest first, with the files it touched — ONE git call
// (v0.24.0). fresh asked git once per commit (and once per file for its owner), which
// was tolerable over src/tests; the watched scope now covers resources too, and on a
// real project with art commits that cost minutes, each git start nearly a second.
// null when git log fails. A rename lists both of its paths (--no-renames, the rule
// touched() below states): a move OUT of a watched area or a nested project's subtree
// changed it, and git's rename view shows only where the file went (Codex re-review
// 2026-11-09, R1 · R3).
export function historyFiles (P) {
  const r = git(P.root, ['log', '--reverse', '--format=%x01%H%x02%s', '--name-only', '-z', '--diff-merges=first-parent', '--no-renames', 'HEAD'])
  if (!r.ok) return null
  const out = []
  for (const chunk of r.out.split('\x01')) {
    const cut = chunk.indexOf('\x02')
    if (cut === -1) continue
    const rest = chunk.slice(cut + 1)
    const end = rest.indexOf('\0')
    out.push({
      h: chunk.slice(0, cut),
      s: end === -1 ? rest : rest.slice(0, end),
      files: end === -1 ? [] : rest.slice(end + 1).replace(/^\n/, '').split('\0').filter(Boolean)
    })
  }
  return out
}

// Which GroveSpec project owns a repository path: the DEEPEST project root holding it — a
// project nested inside another project's tree owns its own subtree. Roots are the
// `.grovespec/config.yaml` files in HEAD's tree (one git call), as repository-relative
// prefixes ('' = the toplevel). HEAD's tree, not the index: a damaged index (status and
// ls-files answer 128 while history reads fine) must not make history unreadable here.
// { owner, mine, others } or null when git cannot answer: owner(path) = the owning root or
// null (a path outside every project — a monorepo's shared library, the outer repository's
// own files), mine = this project's root, `others` = the rest. Callers ask only once history
// has a commit, so HEAD always resolves.
const CONFIG = '.grovespec/config.yaml'
function projectOwners (P) {
  const pfx = showPrefix(P.root)
  if (pfx === null) return null
  const r = git(P.root, ['ls-tree', '-r', '-z', '--name-only', '--full-tree', 'HEAD'])
  if (!r.ok) return null
  const roots = new Set([pfx])
  for (const f of r.out.split('\0')) if (f === CONFIG || f.endsWith(`/${CONFIG}`)) roots.add(f.slice(0, -CONFIG.length))
  const byDepth = [...roots].sort((a, b) => b.length - a.length)
  return { mine: pfx, others: byDepth.filter(x => x !== pfx), owner: f => byDepth.find(x => f.startsWith(x)) ?? null }
}

// The GroveSpec projects INSIDE this project's tree (parent/child nesting): directories below
// the project root holding `.grovespec/config.yaml` in HEAD or in the working tree (tracked or
// untracked-not-ignored — an ignored subtree never reaches a commit, so it cannot be
// misattributed). Project-relative, with their trailing slash, sorted; [] outside a repository
// or when git cannot answer — validate prints it as a notice, never a verdict. Sibling projects
// in one repository are supported (projectOwners); a child inside a parent is not — the
// parent's diff, result seal and fresh can read the child's commits as its own (external
// re-review 3, 2026-12-16, F7–F9, known-issues).
export function nestedProjects (P) {
  if (repoState(P.root) !== 'repo') return []
  const found = new Set()
  for (const args of [['ls-tree', '-r', '-z', '--name-only', 'HEAD'], ['ls-files', '-z', '-co', '--exclude-standard']]) {
    const r = git(P.root, args)
    if (!r.ok) continue
    for (const f of r.out.split('\0')) if (f.endsWith(`/${CONFIG}`)) found.add(f.slice(0, -CONFIG.length))
  }
  return [...found].sort()
}

// The two answers to "which commits are this project's". Ids are issued per project, so a
// repository holding two GroveSpec projects has two SPEC-1s and two WP-1s, and a subject alone
// names both: drop restored a node from the sibling's `start WP-1:` commit, diff and files read
// the sibling's `SPEC-1:` commits, the result seal guarded the sibling's files, validate counted
// the sibling's commits as tdd evidence and the sibling's `plan #N:` passed for this project's
// plan (external re-review 2026-12-15, F5). Every reader that picks commits by their subject
// reads one of these two, never log() — a list of call sites is the thing that goes stale.
// Each is newest first, {h, s} as log() gives them; null when git fails. Ownership is by each
// commit's own change (historyFiles: a merge's against its first parent — not a pathspec walk,
// which dropped `--no-ff` merges; Codex review 2026-11-09, F1).
//
// projectLog — the project's OWN history: commits whose change touches a path it owns. What
// the milestone counts (retro), what owes an alignment (hotfix), which plan ruled last
// (planSaw): the outer repository's unrelated `SPEC-77:` or `plan #3:` is not this project's
// (external review 2026-09-25, F4). Alone in its repository at the toplevel, that is every
// commit. An empty commit touches nothing and is never a nested project's — the stated limit.
export function projectLog (P) {
  const history = log(P.root)
  if (history === null || history.length === 0) return history
  const own = projectOwners(P)
  if (own === null) return null
  if (own.mine === '' && own.others.length === 0) return history
  const hist = historyFiles(P)
  if (hist === null) return null
  const ours = new Set(hist.filter(c => c.files.some(f => own.owner(f) === own.mine)).map(c => c.h))
  return history.filter(c => ours.has(c.h))
}

// idLog — the commits an id of THIS project may name in a subject (`SPEC-N:` · `start WP-N:` ·
// the gate shapes): everything but ANOTHER project's commits — those touching a path another
// project owns and none this one owns. A member's commit that touches only a shared path
// outside every project stays: a monorepo package may fix a shared library alone, and the
// cycle diff and the result seal must still read and guard it (narrowing to the own subtree
// dropped it from both).
export function idLog (P) {
  const history = log(P.root)
  if (history === null || history.length === 0) return history
  const own = projectOwners(P)
  if (own === null) return null
  if (own.others.length === 0) return history
  const hist = historyFiles(P)
  if (hist === null) return null
  const foreign = new Set(hist.filter(c => {
    const owners = c.files.map(own.owner)
    return !owners.includes(own.mine) && owners.some(o => o !== null)
  }).map(c => c.h))
  return history.filter(c => !foreign.has(c.h))
}

// The commit that started THIS project's package `id`: subject `start WP-N: ` AND a change to
// this project's own package file — the start gate writes it open, and that file is the one
// thing no sibling project's same-numbered start can touch (a toplevel project whose tree
// holds a nested one included). Ids are never reissued, so the newest such commit is the
// start. { ok: true, start: {h, s} | null, files } — null = not started in committed history;
// { ok: false } when git cannot answer, never folded into "not started". `files` = the start
// commit's repository-relative paths this project owns (the members' spec files as they were
// then — drop reads the pre-start state through them).
// The package file is known by its NAME (`WP-N.md`) under a path this project owns, never by
// the current paths.packages: a project that moved its packages directory after the start
// (`git mv` + the config line) has its start commit under the old path, and matching the
// current one lost it — diff refused the cycle and drop restored a built node as planned
// (external re-review 3, 2026-12-16, F6; a regression of the F5 fix). Ownership is the same
// deepest-root rule as idLog, so a sibling's same-numbered start still never matches.
export function packageStart (P, id, history = idLog(P)) {
  if (history === null) return { ok: false }
  const name = `${id}.md`
  let own
  for (const c of history) {
    if (!c.s.startsWith(`start ${id}: `)) continue
    const tf = touched(P.root, c.h)
    if (tf === null) return { ok: false }
    own ??= projectOwners(P)
    if (own === null) return { ok: false }
    if (tf.some(f => (f === name || f.endsWith(`/${name}`)) && own.owner(f) === own.mine)) return { ok: true, start: c, files: tf.filter(f => own.owner(f) === own.mine) }
  }
  return { ok: true, start: null }
}

// Every trace an id can leave in history, across ALL reachable refs — not just the
// current branch's ancestry, and not just commit subjects. Two things carry an id:
// the subject of a convention commit (`SPEC-N: …`, and the step shapes `grow/verify/
// review/revise/approve/ratify SPEC-N: …` — every prefix FORMATS names) and the PATH of
// a spec file in any commit that touched it. Reading only the current ancestry's
// subjects missed both a sibling branch's node and a node added under a plain subject
// and later deleted — either one, reissued, would inherit a dead node's commits.
// (`log` above stays ancestry-bound on purpose: a cycle diff is about THIS history.)
//
// These helpers return NULL when the git call fails — never []. A failure folded into
// "empty" reads as "touched nothing / no history", and a git too old for an option
// here would quietly narrow every reader while each printed success (the wrapper
// captures stderr, so nothing is loud on its own). The caller refuses on null.
export function allSubjects (root) {
  const r = git(root, ['log', '--all', '--format=%s'])
  return r.ok ? r.out.split('\n').filter(Boolean) : null
}
export function allTouchedPaths (root) {
  const r = git(root, ['log', '--all', '--name-only', '--format=', '-z', '--diff-merges=first-parent'])
  return r.ok ? r.out.split('\0').filter(Boolean) : null
}

// Files a commit touched (repo-relative, forward slashes as git prints them).
// `-z` on every path-emitting call: without it git C-quotes any non-ASCII path
// (`"\353\254\270\354\204\234/…"`), and a newline parser then carries the quotes and
// octal into the path — a Korean tasks directory made every such path unmatchable.
// `--diff-merges=first-parent` on both: a merge shows NO diff by default, so a file
// born or buried in a merge resolution left no path trace — an id burned only there
// could be reissued, and a merge-shaped cycle commit read as touching nothing.
// First-parent is the mainline's view: what this commit brought to the line.
// (Both options only change merge output — non-merge commits print the same bytes.)
// `--no-renames`: a rename touched BOTH paths. git's rename view names only where the file
// went, so the path it left — deleted there — fell out of the cycle diff and the result
// seal, and a file reappearing at the old place passed the seal (Codex re-review
// 2026-11-09, R3). Every reader here already handles a path that no longer exists.
// null on failure, as above — [] must mean "genuinely touched nothing".
export function touched (root, hash) {
  const r = git(root, ['show', '--format=', '--name-only', '-z', '--diff-merges=first-parent', '--no-renames', hash])
  return r.ok ? r.out.split('\0').filter(Boolean) : null
}

// Merge commits reachable from HEAD. fresh SKIPS these when classifying history:
// a merge carries its branch's changes, and the branch's own commits already answered
// for them — counting the merge again reported SPEC-attributed work as out-of-band
// (a plain-titled merge of a SPEC branch flipped fresh red). The cost, stated: a
// conflict resolution's own hand-content is invisible to fresh — the same limit the
// no-merge-diff era had, now on purpose instead of by accident. null on failure.
export function mergeHashes (root) {
  const r = git(root, ['rev-list', '--merges', 'HEAD'])
  return r.ok ? new Set(r.out.split('\n').filter(Boolean)) : null
}

export { NODE_COMMIT } from './core.mjs'

// The OTHER commit shapes the skills themselves write (FORMATS.md "Commits"): the
// step-first gate shapes, the decision turns, plan and init. fresh must exempt these
// too — a gate commit legitimately carries what its own cycle wrote (a test touch-up
// inside a review round), and counting it as out-of-band re-reported the same two
// `review SPEC-N:` commits three planning passes running (proof-run measurement).
// Deliberately exact, not `/SPEC-/ anywhere`: a hand commit merely *mentioning* a task
// ("fix thing, see SPEC-3") must stay out-of-band.
export const SKILL_COMMIT = /^(?:(?:grow|verify|review|revise) (?:SPEC|TASK)-[0-9]+: |(?:start|grow|verify|review|fix|approve) WP-[0-9]+: |verify tree: |approve (?:(?:SPEC|TASK)-[0-9]+|tree): |ratify (?:SPEC|TASK|WP)-[0-9]+( (?:SPEC|TASK|WP)-[0-9]+)*: |plan #[0-9]+: |retro #[0-9]+: |recheck #[0-9]+: |amend (?:SPEC|TASK)-[0-9]+: |align [0-9a-f]{7,40}( [0-9a-f]{7,40})*: |init: )/

// The runtime's own moves: every `grovespec migrate …` run says to commit it "as one change,
// apart from any step" under the subject it prints, `migrate: …`. What that commit carries is
// the runtime rewriting GroveSpec's files — fresh must not read it as a hand edit. It did:
// `migrate specs` moves the whole paths.tasks directory, and a file in it that is no node
// (a `.gitkeep`) left a path no owned path names, so the move itself came back as an
// out-of-band change for the next plan to dispose of (two of six repos moved 2026-12-27).
// Not a step: retro does not count it.
export const MIGRATE_COMMIT = /^migrate: /

// The hotfix lane (v0.29.0): a fix that cannot wait is built first and committed as
// `hotfix: …`; the spec catches up after, in one `align <sha7>…: …` commit naming it.
// Until then the hotfix stays what it is — out-of-band (fresh lists it) — and `next`
// routes its alignment ahead of node work. The shas an align names, by prefix.
export const HOTFIX_COMMIT = /^hotfix: /
const ALIGN_SHAS = /^align ([0-9a-f]{7,40}(?: [0-9a-f]{7,40})*): /
export const alignNames = subject => ALIGN_SHAS.exec(subject)?.[1].split(' ') ?? []
export function alignedBy (commits) {
  const named = commits.flatMap(c => alignNames(c.s))
  return h => named.some(p => h.startsWith(p))
}

// The hotfixes an alignment tied to a node: `hotfix:` commits named by an `align` commit that
// wrote the node's spec or Change Log. ONE rule for what the node's gate reads (cmd-diff, the
// cycle window) and what its result seal protects (resultSubjectPath, all history — a
// superset, so a pin moving reviewed_commit never drops a file it just reviewed): the diff
// once read a shared file the seal did not guard (Codex re-review 2026-11-09, R2). `within`
// bounds both the align and the hotfix. null when git fails.
export function alignedHotfixes (P, target, history, within = () => true) {
  const prefix = showPrefix(P.root)
  if (prefix === null) return null
  const own = new Set([P.specPath(target), P.changelogPath(target)].map(p => `${prefix}${p.slice(P.root.length + 1)}`))
  const named = []
  for (const c of history) {
    const names = within(c) ? alignNames(c.s) : []
    if (!names.length) continue
    const tf = touched(P.root, c.h)
    if (tf === null) return null
    // …or the node's file under its name before `migrate specs` (TASK-N.md under paths.tasks).
    if (tf.some(f => own.has(f) || ownNodeFile(target, f))) named.push(...names)
  }
  return named.length ? history.filter(c => within(c) && HOTFIX_COMMIT.test(c.s) && named.some(p => c.h.startsWith(p))) : []
}
