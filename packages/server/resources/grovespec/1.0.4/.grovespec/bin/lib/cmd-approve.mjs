// approve / ratify — deciding a sealed gate, and the human's post-hoc stamp.
//
// A gate's verdict is written by its cold cycle and SEALED by `pin` (commit · digests ·
// approved_by: pending). `approve` never writes evidence — it verifies that the seal
// still covers the CURRENT bytes, then flips the decision:
//
//   approve WP-N              the machine takes a package's result gate (any mode): it also
//                             demands machine-verifiable test evidence bound to the code
//                             HEAD holds — bytes, not the commit's name.
//   approve WP-N --human      the person takes it — judgment allowed, evidence not required
//                             beyond the seal itself.
//   approve tree --human      the person opens the decomposition gate.
//   approve tree              always refused — a wrong tree is the most expensive thing to
//                             build on top of.
//
// The last approve closes the package: its members' record status becomes `built`. Every
// check runs BEFORE any write; the writes go specs → package → record, so an interrupted
// approval leaves the record pending and re-running approve completes it.
import { duplicateNestedKeys, nestedValue, splitLines, topValue, listItemCount, completionProblems } from './core.mjs'
import { writeAtomic, treeSkill } from './project.mjs'
import { treeDigest, upsertTop } from './cmd-pin.mjs'
import { dirtyResultSubject, git, repoState, ignoredState, resultSealBreach, gitFailure } from './git.mjs'
import { SourceEvidenceError, sourceScopeDigest } from './refs.mjs'
import { TreeEvidenceError, TREE_EVIDENCE_MODES, treeEvidenceDigest } from './tree-evidence.mjs'
import { releaseOnDone, releaseTree, endStepMark } from './cmd-claim.mjs'
import { packageState, PACKAGE_ID, now } from './packages.mjs'
import { setFields, setRecord } from './cmd-package.mjs'

const say = s => process.stdout.write(s + '\n')
const hasTop = (text, key) => splitLines(text).some(line => new RegExp(`^${key}[ \\t]*:`).test(line))

// The last_test block, parsed: { command, exit, when, commit } — or null if none recorded.
export function lastTest (text) {
  if (!hasTop(text, 'last_test')) return null
  if (duplicateNestedKeys(text, 'last_test').length) return null
  const out = {}
  for (const key of ['command', 'exit', 'when', 'commit']) {
    const value = nestedValue(text, 'last_test', key)
    if (value !== '') out[key] = value.replace(/^"/, '').replace(/"$/, '')
  }
  return out
}

// The decision gate on a record: passed, still pending, nothing left open.
// Returns an error string, or null when the record is decidable.
function recordUndecidable (P, path, label) {
  const text = P.read(path)
  if (text === null) return `no ${label} record (${path} missing) — run the cold gate first`
  const st = topValue(text, 'status')
  if (st !== 'passed') return `its ${label} record is '${st === '' ? 'unset' : st}', not passed — a gate that did not come out clean is never approved past`
  if (listItemCount(text, 'open_issues') > 0) return `its ${label} record still lists open issues — clear them (grovespec-fix), never approve past them`
  // The close conditions, recomputed at the decision too (same helper as validate).
  const incomplete = completionProblems(text)
  if (incomplete.length) return `its ${label} record is passed without meeting its close conditions — ${incomplete[0]}${incomplete.length > 1 ? ` (+${incomplete.length - 1} more — grovespec validate names them all)` : ''}`
  const ab = topValue(text, 'approved_by')
  if (ab === '') return `its ${label} record is legacy (no approved_by) — it binds nothing; re-run the gate to seal a fresh cycle`
  if (ab !== 'pending') return `its ${label} gate is already decided (approved_by: ${ab}) — a new decision needs a new cycle`
  return null
}

function approveTree (P, human) {
  if (!human) {
    say('the tree gate is never machine-taken — look at the decomposition yourself, then: grovespec approve tree --human')
    return 2
  }
  const tp = P.treeYamlPath()
  const text = P.read(tp)
  if (text === null) { say(`no tree verify record (${tp} missing) — run the tree gate first (${treeSkill(P.treeGateKind())})`); return 2 }
  const err = recordUndecidable(P, tp, 'tree')
  if (err !== null) { say(`tree: ${err}`); return 2 }
  const sealed = topValue(text, 'tree_digest')
  if (sealed === '') { say('tree: record is unsealed (no tree_digest) — run grovespec pin tree at the cycle\'s pass'); return 2 }
  if (sealed !== treeDigest(P.treeText())) {
    say(`tree: the structure changed after its cold verify — digest mismatch; re-run the tree gate (${treeSkill(P.treeGateKind())}) — the reviewers did not see this shape`)
    return 2
  }
  if (hasTop(text, 'source_scope_digest')) {
    const scopeSeal = topValue(text, 'source_scope_digest')
    if (!/^[0-9a-f]{64}$/.test(scopeSeal)) {
      say(`tree: source_scope_digest '${scopeSeal}' is not a canonical sha256`)
      return 2
    }
    try {
      if (scopeSeal !== sourceScopeDigest(P)) {
        say(`tree: spec ref assignments changed after the cold tree verify — source_scope_digest mismatch; re-run the tree gate (${treeSkill(P.treeGateKind())})`)
        return 2
      }
    } catch (e) {
      if (!(e instanceof SourceEvidenceError)) throw e
      say(`tree: source scope no longer validates — ${e.message}`)
      return 2
    }
  }
  const hasEvidenceMode = hasTop(text, 'tree_evidence_mode')
  const hasEvidenceSeal = hasTop(text, 'tree_evidence_digest')
  if (!hasEvidenceMode && !hasEvidenceSeal) {
    say(`tree: this pending legacy verdict has no tree evidence for the reviewed brief/specs/code — re-run the tree gate (${treeSkill(P.treeGateKind())}) before approving it`)
    return 2
  }
  if (hasEvidenceMode || hasEvidenceSeal) {
    const mode = topValue(text, 'tree_evidence_mode')
    const evidenceSeal = topValue(text, 'tree_evidence_digest')
    if (!hasEvidenceMode || !hasEvidenceSeal || mode === '' || evidenceSeal === '') {
      say('tree: tree evidence seal is partial — tree_evidence_mode and tree_evidence_digest must appear together with non-empty values')
      return 2
    }
    if (!TREE_EVIDENCE_MODES.includes(mode)) {
      say(`tree: tree_evidence_mode '${mode}' is invalid — use ${TREE_EVIDENCE_MODES.join('|')}`)
      return 2
    }
    if (!/^[0-9a-f]{64}$/.test(evidenceSeal)) {
      say(`tree: tree_evidence_digest '${evidenceSeal}' is not a canonical sha256`)
      return 2
    }
    try {
      if (evidenceSeal !== treeEvidenceDigest(P, mode)) {
        say(`tree: a reviewed tree input changed after the cold verify — tree_evidence_digest mismatch; re-run the tree gate (${treeSkill(P.treeGateKind())})`)
        return 2
      }
    } catch (e) {
      if (!(e instanceof TreeEvidenceError)) throw e
      say(`tree: reviewed evidence no longer validates — ${e.message}`)
      return 2
    }
  }
  writeAtomic(tp, upsertTop(text, { approved_by: 'human' }))
  P.forget()
  say('tree approved by you — the tree gate is open; package work begins')
  // The tree-wide step ends with its gate (v0.19.0): this worktree's tree claim goes.
  for (const line of releaseTree(P)) say(line)
  endStepMark(P.root, 'tree')
  return 0
}

export function cmdApprove (P, n, human) {
  if (n === '') { say('usage: grovespec approve WP-N [--human] | approve tree --human'); return 2 }
  if (n === 'tree') return approveTree(P, human)
  if (!PACKAGE_ID.test(n)) { say(`'${n}' is not a package — a result gate is a package's (approve WP-N), or the tree's`); return 2 }
  const p = packageState(P).byId(n)
  if (p === null) { say(`no such package: ${n}`); return 2 }
  const repairing = p.status === 'closed'               // interrupted earlier: the package closed, the record did not
  if (!p.live && !repairing) { say(`${n} is ${p.status} — no gate is due (approve decides an open package's sealed pass)`); return 2 }

  // ---- every check, before any write ----
  const record = P.reviewYamlPath(n)
  const unsealed = P.read(record) !== null && topValue(P.read(record), 'status') === 'passed' && topValue(P.read(record), 'reviewed_commit') === ''
  if (unsealed) { say(`${n}: its result record is passed but unsealed (no reviewed_commit) — run grovespec pin ${n} at the cycle's pass`); return 2 }
  const err = recordUndecidable(P, record, 'result')
  if (err !== null) { say(`${n}: ${err}`); return 2 }
  const text = P.read(record)
  const rs = repoState(P.root)
  if (rs === 'broken') { say(`${n}: git did not answer (${gitFailure()}) — a result approval binds to history that cannot be read right now`); return 2 }
  if (rs === 'none') { say(`${n}: not a git repository — a result approval is bound to the reviewed commit`); return 2 }
  const ig = ignoredState(P.root)
  if (ig === 'broken') { say(`${n}: git check-ignore did not answer — whether this project is gateable cannot be established, so nothing was approved`); return 2 }
  if (ig === 'yes') { say(`${n}: this project sits inside a git repository that ignores it — the reviewed commit names a history no change to this code can move, so matching it proves nothing. Give the project its own repository (git init) and re-run the gate`); return 2 }
  const head = git(P.root, ['rev-parse', 'HEAD'])
  if (!head.ok) { say(`${n}: cannot resolve HEAD`); return 2 }
  const rc = topValue(text, 'reviewed_commit')
  if (rc === '') { say(`${n}: its result record is unsealed (no reviewed_commit) — run grovespec pin ${n} at the cycle's pass`); return 2 }
  if (rc !== head.out.trim()) {
    const breach = resultSealBreach(P, n, rc)
    if (breach !== null) { say(`${n}: the review verdict no longer covers HEAD — ${breach}; re-run grovespec-review`); return 2 }
  }
  // Human judgment can decide a clean reviewed result, but it cannot make a commit seal
  // cover uncommitted bytes. Pin and both approval modes share this exact check.
  const dirty = dirtyResultSubject(P, n)
  if (dirty === null) { say(`${n}: cannot verify the tree is clean (git status failed) — an unverified tree is not a clean one`); return 2 }
  if (dirty.length) {
    say(`${n}: uncommitted project changes outside this package's gate state — the reviewed input is not the current input:`)
    for (const d of dirty) say(`  ${d}`)
    return 2
  }
  if (!human) {
    // The machine may only take a gate on machine-verifiable evidence: a recorded test
    // run, green, bound to exactly the code being approved.
    const lt = lastTest(text)
    if (lt === null) { say(`${n}: no recorded test run — run grovespec test ${n}; a machine approves only on machine evidence (a person may confirm on judgment: --human)`); return 2 }
    if (lt.exit !== '0') { say(`${n}: the recorded test run did not pass (exit ${lt.exit ?? 'unknown'}) — fix and re-run grovespec test ${n}`); return 2 }
    if (!lt.commit) { say(`${n}: the recorded test run is not bound to a commit (legacy record) — re-run grovespec test ${n}`); return 2 }
    if (lt.commit !== head.out.trim()) {
      const breach = resultSealBreach(P, n, lt.commit)
      if (breach !== null) { say(`${n}: the recorded test run no longer covers HEAD — ${breach}; re-run grovespec test ${n}`); return 2 }
    }
  }
  const ts = now()
  if (ts === null) { say(`GROVESPEC_NOW is not an ISO-8601 UTC timestamp: '${process.env.GROVESPEC_NOW}' — refused`); return 2 }
  const closed = repairing ? null : setFields(P.read(p.file), { status: 'closed', closed: ts })
  if (!repairing && closed === null) { say(`${p.file}  the frontmatter cannot take the close (status · closed must be there) — nothing was approved`); return 2 }
  const gone = p.nodes.filter(t => P.read(P.specPath(t)) === null)
  if (gone.length) { say(`${n}: ${gone.join(' · ')} has no spec file — edit the package's nodes (or restore the node) before it closes`); return 2 }

  // ---- writes: the members, the package, then the record (a re-run completes them) ----
  for (const t of p.nodes) if (!setRecord(P, t, 'built')) { say(`${t}: cannot set its record status — frontmatter malformed (run grovespec validate); nothing more was written`); return 2 }
  if (!repairing) writeAtomic(p.file, closed)
  writeAtomic(record, upsertTop(text, { approved_by: human ? 'human' : 'machine' }))
  P.forget()
  say(`approved by ${human ? 'you' : 'machine'}: ${n} ${repairing ? '(finishing an interrupted approval) ' : ''}closed — ${p.nodes.join(' · ')} built${human ? '' : ' — NOT human-approved; ratify it when you have looked'}`)
  say(`commit it as: approve ${n}: ${p.title || '<the goal>'}`)
  // Closed HERE: this worktree's claim becomes a done mark for the worktrees that have not
  // got this commit yet, or simply ends. Said, never allowed to undo the decision.
  for (const line of releaseOnDone(P, n)) say(line)
  endStepMark(P.root, n)
  return 0
}

export function cmdRatify (P, ids) {
  if (!ids.length) { say('usage: grovespec ratify WP-N [WP-M ...]'); return 2 }
  for (const n of ids) {
    if (!PACKAGE_ID.test(n) || packageState(P).byId(n) === null) { say(`no such package: ${n} — nothing was ratified`); return 2 }
    if (!P.unratified(n)) { say(`${n}: nothing to ratify (no machine-taken gate on record) — nothing was ratified`); return 2 }
  }
  for (const n of ids) {
    const p = P.reviewYamlPath(n)
    writeAtomic(p, upsertTop(P.read(p), { approved_by: 'human' }))
    say(`ratified: ${n}`)
  }
  P.forget()
  return 0
}
