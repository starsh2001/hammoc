// pin — the SEAL step of a gate: run at the moment a cold cycle passes, it binds the
// verdict to the exact bytes it was passed on, and marks the verdict `approved_by:
// pending` — a verdict exists, nobody has decided on it. `approve` later COMPARES these
// bindings and only flips states; it writes no evidence of its own.
//
//   pin WP-N     at a package's result pass:   reviewed_commit (HEAD) → WP-N.review.yaml
//   pin tree     at tree pass:                 tree_digest (canonical structure)
//                                               + source_scope_digest
//                                               + tree_evidence_mode
//                                               + tree_evidence_digest   → tree.verify.yaml
//
// Seals are write-once per cold cycle. A re-pin is an idempotent proof that the existing
// seal still covers current state; it never refreshes evidence or attaches a new seal to
// an already-decided gate. Changed state requires a fresh cycle.
import { createHash } from 'node:crypto'
import { splitLines, treeRows, topValue, listItemCount } from './core.mjs'
import { writeAtomic, treeSkill } from './project.mjs'
import { dirtyResultSubject, git, repoState, ignoredState, resultSealBreach, gitFailure } from './git.mjs'
import { SourceEvidenceError, sourceScopeDigest } from './refs.mjs'
import { TreeEvidenceError, TREE_EVIDENCE_MODES, treeEvidenceDigest, treeEvidenceMode } from './tree-evidence.mjs'
import { packageState, PACKAGE_ID } from './packages.mjs'

const say = s => process.stdout.write(s + '\n')
const hasTop = (text, key) => splitLines(text).some(line => new RegExp(`^${key}[ \\t]*:`).test(line))

// The tree digest covers the parsed STRUCTURE (id + parent per node), not the file's
// bytes — indentation style and comments don't invalidate an approval; a moved, added
// or removed node does. Names/roles live in spec files and may change without this.
export function treeDigest (treeText) {
  const canon = treeRows(treeText).map(r => `${r.tid}\t${r.parent}`).join('\n')
  return createHash('sha256').update(canon, 'utf8').digest('hex')
}

export function upsertTop (text, kv) {          // replace or append top-level `key: value` lines
  let lines = splitLines(text)
  for (const [key, value] of Object.entries(kv)) {
    const re = new RegExp(`^${key}[ \\t]*:`)
    const i = lines.findIndex(l => re.test(l))
    if (i === -1) lines = lines.concat([`${key}: ${value}`])
    else lines[i] = `${key}: ${value}`
  }
  return lines.join('\n') + '\n'
}

export function cmdPin (P, n) {
  if (n === '') { say('usage: grovespec pin WP-N | pin tree'); return 2 }
  if (n === 'tree') {
    const tp = P.treeYamlPath()
    const tt = P.read(tp)
    if (tt === null) { say(`no tree verify record to pin (${tp} missing) — run the tree gate first (${treeSkill(P.treeGateKind())})`); return 2 }
    const digest = treeDigest(P.treeText())
    let scopeDigest
    try { scopeDigest = sourceScopeDigest(P) } catch (e) {
      if (!(e instanceof SourceEvidenceError)) throw e
      say(`tree: source scope refused — ${e.message}; nothing was written`)
      return 2
    }
    const hasTreeSeal = hasTop(tt, 'tree_digest')
    const hasScopeSeal = hasTop(tt, 'source_scope_digest')
    const hasEvidenceMode = hasTop(tt, 'tree_evidence_mode')
    const hasEvidenceSeal = hasTop(tt, 'tree_evidence_digest')
    const oldTreeSeal = topValue(tt, 'tree_digest')
    const oldScopeSeal = topValue(tt, 'source_scope_digest')
    const decided = topValue(tt, 'approved_by')
    // tree_evidence_mode is also the cycle's early routing marker.  The tree skill
    // writes it before round 1 so an interrupted/reopened built tree cannot fall back
    // to the one-time pristine-mapped fidelity route.  Its digest joins only at pin.
    const modeSeedOnly = hasEvidenceMode && !hasEvidenceSeal && !hasTreeSeal && !hasScopeSeal
    if (modeSeedOnly && !TREE_EVIDENCE_MODES.includes(topValue(tt, 'tree_evidence_mode'))) {
      say(`tree: tree_evidence_mode '${topValue(tt, 'tree_evidence_mode')}' is invalid — use ${TREE_EVIDENCE_MODES.join('|')}; nothing was written`)
      return 2
    }
    if ((hasTreeSeal || hasScopeSeal || hasEvidenceMode || hasEvidenceSeal) && !modeSeedOnly) {
      if (hasEvidenceMode !== hasEvidenceSeal ||
          (hasEvidenceMode && (topValue(tt, 'tree_evidence_mode') === '' || topValue(tt, 'tree_evidence_digest') === ''))) {
        say('tree: tree evidence seal is partial — tree_evidence_mode and tree_evidence_digest must appear together with non-empty values; nothing was overwritten; restart the tree verify cycle')
        return 2
      }
      if (hasTreeSeal && hasScopeSeal && oldTreeSeal === digest && oldScopeSeal === scopeDigest) {
        if (hasEvidenceMode) {
          const mode = topValue(tt, 'tree_evidence_mode')
          const evidenceSeal = topValue(tt, 'tree_evidence_digest')
          if (!TREE_EVIDENCE_MODES.includes(mode)) {
            say(`tree: tree_evidence_mode '${mode}' is invalid — use ${TREE_EVIDENCE_MODES.join('|')}; nothing was overwritten`)
            return 2
          }
          if (!/^[0-9a-f]{64}$/.test(evidenceSeal)) {
            say(`tree: tree_evidence_digest '${evidenceSeal}' is not a canonical sha256; nothing was overwritten`)
            return 2
          }
          // Once the human decided the gate this is historical evidence.  Before that
          // moment, an idempotent re-pin must still prove the reviewed input is current.
          if (decided !== 'human' && decided !== 'machine') {
            let currentEvidence
            try { currentEvidence = treeEvidenceDigest(P, mode) } catch (e) {
              if (!(e instanceof TreeEvidenceError)) throw e
              say(`tree: reviewed evidence no longer validates — ${e.message}; nothing was overwritten`)
              return 2
            }
            if (currentEvidence !== evidenceSeal) {
              say('tree: reviewed evidence changed after the cold tree verify — tree_evidence_digest mismatch; nothing was overwritten; restart the tree verify cycle')
              return 2
            }
          }
          say(`already pinned: tree_digest ${digest.slice(0, 12)}… + source_scope_digest ${scopeDigest.slice(0, 12)}… + tree_evidence_digest ${evidenceSeal.slice(0, 12)}… — unchanged; no evidence was rewritten`)
          return 0
        }
        if (decided === 'human' || decided === 'machine') {
          say(`already pinned: decided legacy tree/source-scope seal ${digest.slice(0, 12)}… + ${scopeDigest.slice(0, 12)}… — tree evidence remains absent; no evidence was backfilled or rewritten`)
          return 0
        }
        say('tree: a pending legacy seal has no tree evidence for the reviewed brief/specs/code — it cannot be backfilled under the old verdict; restart the tree verify cycle')
        return 2
      }
      if (hasTreeSeal && !hasScopeSeal && !hasEvidenceMode && !hasEvidenceSeal && oldTreeSeal === digest) {
        if (decided === 'human' || decided === 'machine') {
          say('pinned: decided legacy tree_digest is unchanged — source_scope_digest and tree evidence remain absent; no evidence was backfilled or rewritten')
          return 0
        }
        say('tree: a pending legacy tree_digest binds neither source scope nor the reviewed tree inputs — restart the tree verify cycle; no evidence was backfilled')
        return 2
      }
      say('tree: refused to overwrite an existing tree/source-scope/evidence seal that differs or is partial — start a fresh tree verify cycle before pinning the new reviewed input')
      return 2
    }
    if (decided === 'human' || decided === 'machine') {
      say(`tree: the unsealed record is already decided (approved_by: ${decided}) — pin will not attach new evidence to an old approval; start a fresh tree verify cycle`)
      return 2
    }
    const mode = modeSeedOnly ? topValue(tt, 'tree_evidence_mode') : treeEvidenceMode(P)
    let evidenceDigest
    try { evidenceDigest = treeEvidenceDigest(P, mode) } catch (e) {
      if (!(e instanceof TreeEvidenceError)) throw e
      say(`tree: reviewed evidence refused — ${e.message}; nothing was written`)
      return 2
    }
    const kv = {
      tree_digest: digest,
      source_scope_digest: scopeDigest,
      tree_evidence_mode: mode,
      tree_evidence_digest: evidenceDigest
    }
    if (topValue(tt, 'approved_by') === '') kv.approved_by = 'pending'
    writeAtomic(tp, upsertTop(tt, kv))
    P.forget()
    say(`pinned: tree_digest ${digest.slice(0, 12)}… + source_scope_digest ${scopeDigest.slice(0, 12)}… + tree_evidence_digest ${evidenceDigest.slice(0, 12)}… (${mode}) → ${tp} (all reviewed tree inputs sealed; awaiting your approval)`)
    return 0
  }

  if (!PACKAGE_ID.test(n)) { say(`'${n}' is not a package — a result gate is a package's (grovespec pin WP-N), or the tree's`); return 2 }
  const p = packageState(P).byId(n)
  if (p === null) { say(`no such package: ${n}`); return 2 }
  const rp = P.reviewYamlPath(n)
  const rt = P.read(rp)
  if (rt === null) { say(`${n}: no review record to pin (${rp} missing) — run grovespec-review first`); return 2 }
  if (listItemCount(rt, 'open_issues') > 0) { say(`${n}: its record still lists open issues — a seal covers a clean pass (grovespec-fix first)`); return 2 }
  const rs = repoState(P.root)
  if (rs === 'broken') { say(`git did not answer (${gitFailure()}) — a review pin records a commit that cannot be read right now`); return 2 }
  if (rs === 'none') { say('not a git repository — a review pin records the reviewed commit'); return 2 }
  const ig = ignoredState(P.root)
  if (ig === 'broken') { say('git check-ignore did not answer — whether this project is gateable cannot be established, so nothing was sealed'); return 2 }
  if (ig === 'yes') { say('this project sits inside a git repository that ignores it — the commit a review pin would record is one no change to this code can move, so the seal would cover bytes it never saw. Give the project its own repository (git init) and commit its code first'); return 2 }
  const head = git(P.root, ['rev-parse', 'HEAD'])
  if (!head.ok) { say('cannot resolve HEAD — nothing committed yet?'); return 2 }
  const commit = head.out.trim()
  const dirty = dirtyResultSubject(P, n)
  if (dirty === null) { say(`${n}: cannot verify the reviewed project input is clean (git status failed) — nothing was sealed`); return 2 }
  if (dirty.length) {
    say(`${n}: uncommitted project changes outside this package's gate state — a review seal covers committed bytes, not these working bytes; nothing was sealed:`)
    for (const line of dirty) say(`  ${line}`)
    return 2
  }
  const sealed = topValue(rt, 'reviewed_commit')
  const decided = topValue(rt, 'approved_by')
  if (hasTop(rt, 'reviewed_commit')) {
    if (sealed === '') { say(`${n}: result seal is partial — reviewed_commit is empty; nothing was overwritten; restart the review cycle`); return 2 }
    const breach = sealed === commit ? null : resultSealBreach(P, n, sealed)
    if (breach !== null) { say(`${n}: existing review seal no longer covers HEAD — ${breach}; nothing was overwritten; re-run grovespec-review`); return 2 }
    say(`already pinned: ${n} reviewed_commit ${sealed.slice(0, 7)} — the reviewed project input is still covered; no evidence was rewritten`)
    return 0
  }
  if (decided === 'human' || decided === 'machine') {
    say(`${n}: the unsealed review record is already decided (approved_by: ${decided}) — pin will not attach new evidence to an old decision; restart the review cycle`)
    return 2
  }
  writeAtomic(rp, upsertTop(rt, { reviewed_commit: commit, approved_by: 'pending' }))
  P.forget()
  say(`pinned: ${n} reviewed_commit ${commit.slice(0, 7)} → ${rp}`)
  return 0
}
