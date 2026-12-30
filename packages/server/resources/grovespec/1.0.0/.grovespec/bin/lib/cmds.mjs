// GroveSpec commands. Every message and exit code here is the contract tests/regress.sh
// pins — the bash runtime this ports was graded against the same goldens.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import { createHash } from 'node:crypto'
import { cfgValue, findWaves, itemStuck, sectionsOf, badTreeLines, treeStrictProblems, pipes, langValue, topValue, listItemCount, listItems, itemValue, splitLines, flowListKeys, strictYamlProblems, MUST_FIX_CATEGORIES, RECORD_CATEGORIES, LEGACY_GRADE_FIELDS, completionProblems, frontmatterBoundaryProblem, readabilityFindings, changeLogReadability, nodeSize, isNodeId, commitNode } from './core.mjs'
import { Project, treeGateMsg, treeSkill, scriptDir, bundleIgnoreState, BUNDLE_IGNORE, BUNDLE_IGNORE_TEMPLATE } from './project.mjs'
import { treeDigest } from './cmd-pin.mjs'
import { lastTest } from './cmd-approve.mjs'
import { git, repoState, ignoredState, ignoredUnder, shallowState, showPrefix, ancestorState, canonicalOidState, dirtyResultSubject, resultSealBreach, idLog, touched, trackedPaths, nestedProjects, allSubjects, allTouchedPaths, gitFailure, MIGRATE_COMMIT } from './git.mjs'
import { SourceEvidenceError, changeLogBlocks, skippedIndexRows, sourceScopeDigest, validateTaskRefsSyntax } from './refs.mjs'
import { TreeEvidenceError, TREE_EVIDENCE_MODES, treeEvidenceDigest } from './tree-evidence.mjs'
import { hooksState, HOOK_MARK } from './cmd-hooks.mjs'
import { retroOwed } from './cmd-retro.mjs'
import { hotfixState, driftNodes, freshSignals } from './cmd-fresh.mjs'
import { packageState, LIVE } from './packages.mjs'
import { packageModels, packageEntries } from './cmd-package.mjs'
import { packageQueue, parkedWork, nextAnswer } from './cmd-next.mjs'
import { stepMark } from './cmd-claim.mjs'
import { sharedContext, readState, writeState, withSharedLock, STATE_REMEDY } from './shared.mjs'

const say = s => process.stdout.write(s + '\n')
const pad = (s, n) => s.length >= n ? s : s + ' '.repeat(n - s.length)
const hasTop = (text, key) => splitLines(text).some(line => new RegExp(`^${key}[ \\t]*:`).test(line))

// ===================== validate =====================
// Every schema key this validator reads, as a roster — checked BEFORE any artifact is
// read, so the answer does not depend on what the project happens to contain. Checking
// a key at its use site only fires when something reaches that site: an empty project
// (no tasks, no review files) skipped every check AND every guard, and a wiped schema
// read as "all checks passed". tests/doccheck.sh pins this list against the schema-key
// call sites in both directions — a new key that skips the preflight fails the suite.
export const SCHEMA_KEYS = [
  'spec.fm.required', 'spec.fm.enum.role', 'spec.fm.enum.status', 'spec.fm.enum.origin',
  'spec.sections', 'review.fm.required', 'review.enum.status', 'review.enum.target_type',
  'review.enum.level', 'review.enum.approved_by', 'review.enum.item_phase',
  'round.fm.required', 'round.fm.optional',
  'finding.fm.required',
  'finding.enum.kind', 'finding.enum.category',
  'brief.fm.required', 'brief.sections', 'conventions.sections',
  'read.item.max', 'read.paragraph.max', 'read.lede.max', 'read.jargon',
  'node.contract.max', 'node.ac.max', 'code.file.max'
]

// The config keys with a closed set of values (written by init — grovespec-init
// references/setup.md; read by the skills — FORMATS.md "config.yaml").
const CONFIG_ENUMS = {
  'disposition.ask': ['decisions', 'details', 'auto'],
  'disposition.found': ['record', 'related', 'proactive'],
  'disposition.rigor': ['light', 'balanced', 'thorough'],
  profile: ['web-service', 'game', 'native-app', 'library', 'sdk', 'cli']
}

// A number the schema does not carry is a limit nobody agreed to — refuse to invent
// one, and let the preflight's own "key missing" problem be the single report. The
// key is spelled at the CALL site, never passed in: doccheck pins the roster above
// against the literal key strings in the schema-reading calls, and a key reached
// through a variable is a key that roster can no longer see.
const readLimit = raw => {
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? n : null
}

export function cmdValidate (P) {
  let problems = 0
  const prob = m => { say(`  ${m}`); problems++ }
  const untrackedGates = []          // a notice, printed at the end — never a problem
  const readNotices = []             // readability of built nodes — same
  const yamlNotices = []             // gate-record spots strict YAML can't read (or grovespec can't see) — same
  const ignoredOwn = []              // GroveSpec files git ignores — same
  const streakNotices = []           // a running cycle with a lower find_streak than config — same
  const sizeNotices = []             // a node grown past the split limit (node.*.max) — same
  const unmovedLogs = []             // specs whose Change Log has not moved to its own file — ONE notice line
  // Committed, and the last commit that touched it is a `migrate:` one. Asked only for a
  // planned node's file that already has a readability finding, so it costs nothing elsewhere.
  const untouchedSinceMigrate = file => {
    const spec = `:(literal)${file.startsWith(`${P.root}/`) ? file.slice(P.root.length + 1) : file}`
    const dirty = git(P.root, ['status', '--porcelain', '--untracked-files=all', '--', spec])
    if (!dirty.ok || dirty.out.trim() !== '') return false
    const last = git(P.root, ['log', '-1', '--format=%s', '--', spec])
    return last.ok && MIGRATE_COMMIT.test(last.out.trim())
  }

  // A schema key that resolves to nothing turns its checks OFF, not green — the
  // `for` loop it feeds runs zero times and the run stays clean. A renamed or lost
  // key must fail the run, never quietly shrink it. (One report per key, not per file.)
  const schWarned = new Set()
  const schList = key => {
    const l = pipes(P.sch(key))
    if (!l.length && !schWarned.has(key)) {
      schWarned.add(key)
      prob(`schema  '${key}' missing or empty — its checks cannot run (broken .grovespec/schema is not a clean pass)`)
    }
    return l
  }
  // The preflight: every key, before any artifact decides which ones get touched.
  for (const k of SCHEMA_KEYS) schList(k)

  // A stamp this runtime cannot read — a pre-versioning install included, which reads as
  // format 1 — is refused at the dispatcher (project.mjs versionRefusal), every command.
  for (const m of P.pathProblems) prob(`${P.configPath}  ${m}`)
  for (const m of P.duplicateKeyProblems()) prob(m)
  for (const m of P.frontmatterProblems()) prob(m)
  // The init answers (dispositions · structure profile): a value no skill reads would
  // silently act as the default. Absent or empty is fine — older projects predate them.
  {
    const unq = s => s.replace(/^(["'])(.*)\1$/, '$2')
    for (const [key, allowed] of Object.entries(CONFIG_ENUMS)) {
      const [parent, leaf] = key.includes('.') ? key.split('.') : [null, key]
      const v = unq(parent ? cfgValue(P.configText, parent, leaf) : topValue(P.configText, leaf))
      if (v !== '' && !allowed.includes(v)) prob(`${P.configPath}  ${key} '${v}' invalid → use ${allowed.join('|')}`)
    }
  }

  // --- per spec file ---
  for (const f of P.specFiles()) {
    const tid = P.tidOf(f)
    const taskText = P.read(f) ?? ''
    // One boundary diagnostic is enough. Without a closing fence every body field
    // could masquerade as frontmatter, so none of the field/section verdicts below
    // are meaningful until the boundary is repaired.
    if (frontmatterBoundaryProblem(taskText) !== null) continue
    try { validateTaskRefsSyntax(taskText, f) } catch (e) {
      if (!(e instanceof SourceEvidenceError)) throw e
      prob(e.message)
    }
    for (const k of schList('spec.fm.required')) {
      if (P.fm(f, k) === '') prob(`${f}  frontmatter '${k}' missing`)
    }
    if (P.fm(f, 'id') !== tid) prob(`${f}  id '${P.fm(f, 'id')}' != filename '${tid}' → set id to ${tid}`)
    let v = P.fm(f, 'role')
    if (v !== '' && !schList('spec.fm.enum.role').includes(v)) prob(`${f}  role '${v}' invalid → use ${P.sch('spec.fm.enum.role')}`)
    v = P.fm(f, 'status')
    if (v !== '' && !schList('spec.fm.enum.status').includes(v)) {
      // A v0.31.x node status: the project predates packages — one migration moves it, by hand never.
      const old = ['sketch', 'draft', 'approved', 'implemented', 'reviewed', 'fixed', 'done'].includes(v)
      prob(`${f}  status '${v}' invalid → use ${P.sch('spec.fm.enum.status')}${old ? ' (an old status — run grovespec migrate packages, between steps)' : ''}`)
    }
    v = P.fm(f, 'tdd')
    if (v === 'true') { /* ok */ } else if (v === 'false') {
      if (P.fm(f, 'tdd_skip_reason') === '') prob(`${f}  tdd:false requires tdd_skip_reason`)
    } else prob(`${f}  tdd '${v}' must be true|false`)
    v = P.fm(f, 'origin')
    if (v !== '' && !schList('spec.fm.enum.origin').includes(v)) prob(`${f}  origin '${v}' invalid → use ${P.sch('spec.fm.enum.origin')}`)
    // A `## Subtasks` checklist an older spec carries is read by nothing — the steps of the work
    // are the package's works — so it is let stand wherever it is (GroveSpec 1.0 dropped it).
    const want = schList('spec.sections').join('\n')
    const got = sectionsOf(P.read(f) ?? '').filter(s => s !== 'Subtasks').join('\n')
    if (want !== got) prob(`${f}  sections mismatch → need (in order): ${P.sch('spec.sections')}`)

    // How it reads to a PERSON in a renderer (FORMATS.md "How it reads when rendered").
    // A `built` node's bytes are historical — nothing rewrites them until a package changes
    // the node — so those report as a notice; anything still being written must
    // come out readable, and blocks. That line is what lets a project in flight take
    // this runtime without every already-shipped node failing on upgrade day.
    // A planned node's file that nothing has touched since a `migrate:` commit is history
    // too: the old runtime judged an approved node's text settled and migrate turned
    // approved into planned, so the first `next` after the upgrade stopped on prose the old
    // runtime had let stand. It reports as a notice until a step writes it.
    const st = P.fm(f, 'status')
    const readBlocks = file => st === 'in-progress' || (st === 'planned' && !untouchedSinceMigrate(file))
    const itemMax = readLimit(P.sch('read.item.max'))
    const paraMax = readLimit(P.sch('read.paragraph.max'))
    const ledeMax = readLimit(P.sch('read.lede.max'))
    if (itemMax && paraMax && ledeMax) {
      // Compare the title against the FRONTMATTER id, not the filename: an id that
      // disagrees with its filename is already one problem, and reporting it a second
      // time as a title fault sends the reader to fix the wrong line.
      const found = readabilityFindings(taskText, {
        id: P.fm(f, 'id') || tid, name: P.fm(f, 'name'), itemMax, paraMax, ledeMax, jargon: schList('read.jargon')
      })
      if (found.length) {
        const line = `${f}  hard to read rendered: ${found.join(' · ')}`
        if (readBlocks(f)) prob(line)
        else readNotices.push(line)
      }
    }
    // The Change Log is a file of its own (v0.28.0); the spec's section keeps its link.
    // Read the one way the anchors read it (source-evidence changeLogOf). A section with
    // no link has not moved yet — its entries are read first, the file's after, so it is
    // a notice even once a step has started the file; a section that links its file has
    // moved, and an entry left beside the link is read by nobody.
    const logFile = P.changelogPath(tid)
    const logText = P.read(logFile)
    let cl = null
    try { cl = changeLogBlocks(P, tid, taskText) } catch (e) {
      if (!(e instanceof SourceEvidenceError)) throw e
      prob(`${f}  its Change Log cannot be read: ${e.message}`)
    }
    const wrongLink = cl?.links.find(id => id !== tid) ?? null
    if (wrongLink !== null) prob(`${f}  the Change Log link names ${wrongLink}, not ${tid} — write '- [changelog/${tid}.md](changelog/${tid}.md)'`)
    if (cl?.linked && cl.entries.length) prob(`${f}  ${cl.entries.length} Change Log block(s) beside the link — the section links its file, so nothing reads them: move them to the end of ${logFile} (grovespec migrate changelog does it between steps)`)
    else if (cl && !cl.linked && (cl.entries.length || logText !== null)) unmovedLogs.push(tid)
    if (logText !== null) {
      if (itemMax && paraMax) {
        const found = changeLogReadability(logText, { itemMax, paraMax, jargon: schList('read.jargon') })
        if (found.length) {
          const line = `${logFile}  hard to read rendered: ${found.join(' · ')}`
          if (readBlocks(logFile)) prob(line)
          else readNotices.push(line)
        }
      }
    }
    // How big the node has grown (v0.28.0) — told, never blocking: a node past the
    // limit is split the next time a step changes it, and that is the person's call.
    const contractMax = readLimit(P.sch('node.contract.max'))
    const acMax = readLimit(P.sch('node.ac.max'))
    if (contractMax && acMax) {
      const size = nodeSize(taskText)
      if (size.contract > contractMax || size.ac > acMax) {
        sizeNotices.push(`${tid} (${P.fm(f, 'role') || '?'}, ${P.fm(f, 'status') || '?'}): Contract ${size.contract}/${contractMax} · AC ${size.ac}/${acMax}`)
      }
    }
    v = P.fm(f, 'blocked_by')
    if (v !== '') {
      // The lenient parser quietly drops a malformed dependency — a dropped dependency
      // is a dependency nobody waits for, so the malformation itself must be an error.
      if (!/^\[.*\]$/.test(v)) prob(`${f}  blocked_by '${v}' — write [] or [SPEC-N, SPEC-M]`)
      else {
        for (const tok of v.slice(1, -1).split(',').map(s => s.trim()).filter(s => s !== '')) {
          if (!isNodeId(tok)) prob(`${f}  blocked_by token '${tok}' is not a SPEC-N id`)
        }
      }
    }
    for (const b of P.blockedIdsOf(f)) {
      if (b === tid) prob(`${f}  blocked_by includes itself (${b})`)
      if (P.read(P.specPath(b)) === null) prob(`${f}  blocked_by '${b}' has no spec file`)
    }
  }
  // A Change Log file whose node is gone is the history of nothing — told, never blocking.
  const orphanLogs = P.changelogFiles().filter(f => P.read(P.specPath(P.tidOf(f))) === null)

  // --- tree.md line format + strict structure ---
  for (const bad of badTreeLines(P.treeText())) prob(`${P.treePath}:${bad}  not a '- SPEC-N' line`)
  for (const m of treeStrictProblems(P.treeText())) prob(`${P.treePath}:${m}`)

  // --- tree <-> files (orphans both ways) ---
  const ids = P.treeIds()
  for (const t of ids) {
    if (P.read(P.specPath(t)) === null) prob(`${P.treePath}  '${t}' has no spec file (${P.specPath(t)})`)
  }
  for (const f of P.specFiles()) {
    if (!ids.includes(P.tidOf(f))) prob(`${f}  not in tree.md (orphan spec)`)
  }

  // --- the record status against the packages (runtime-written, so a mismatch is a hand edit) ---
  // in-progress = a member of an open package, and every member of one is in-progress.
  const pst = packageState(P)
  for (const m of pst.problems) prob(m)
  for (const t of ids) {
    const st = P.statusOf(t)
    const holder = pst.openOf(t)
    if (st === 'in-progress' && holder === null) prob(`${t} is in-progress but no open package holds it — the runtime writes this status (grovespec package start); set it back to planned or built`)
    if (holder !== null && st !== 'in-progress') prob(`${t} is ${st || 'unset'} but ${holder.id} (${holder.status}) holds it — a member of an open package is in-progress`)
  }

  // --- blocked_by never names the node's own descendant ---
  // A child already waits for its parent (`unblocked`: the parent is done first), so a
  // parent whose blocked_by names a descendant waits on a node that waits on it — the
  // moment both are open, neither can start. A brownfield survey's mapped root listed 32
  // descendants (a facade "uses" every module it calls), and two later plans could not
  // reopen it at all: they built a bypass node and left the root's Contract knowingly
  // wrong — the drift this method exists to stop. The tree edge already orders the pair, and
  // revise finds consumers by grep as well as by blocked_by, so the entry carries nothing.
  const ancestorsOf = t => {
    const out = new Set()
    for (let p = P.parentOf(t); p !== '' && !out.has(p); p = P.parentOf(p)) out.add(p)
    return out
  }
  const downEdge = new Set()
  for (const t of ids) {
    const down = P.blockedIdsOf(P.specPath(t)).filter(b => ancestorsOf(b).has(t))
    if (!down.length) continue
    for (const b of down) downEdge.add(`${t}>${b}`)
    const what = down.length === 1 ? `its own descendant ${down[0]}` : `${down.length} of its own descendants (${down.join(', ')})`
    prob(`${t} blocked_by lists ${what} — a child already waits for its parent, so the two wait on each other the moment both are open; drop ${down.length === 1 ? 'it' : 'them'} from ${t}'s blocked_by (the tree edge already orders them)`)
  }

  // --- wait cycle (Kahn): a node waits on its blocked_by AND its parent; leftovers = cycle ---
  // blocked_by alone missed a cycle that closes through the tree (a parent waiting on a
  // node that waits on one of its children); a descendant edge is named above, not twice.
  const resolved = new Set()
  for (;;) {
    let progress = false
    for (const t of ids) {
      if (resolved.has(t)) continue
      const waits = P.blockedIdsOf(P.specPath(t)).filter(b => !downEdge.has(`${t}>${b}`))
      const p = P.parentOf(t)
      if (p !== '') waits.push(p)
      if (waits.every(b => resolved.has(b))) { resolved.add(t); progress = true }
    }
    if (!progress) break
  }
  // A leftover node either sits ON a cycle or only waits below one — with the parent edge
  // in, a cycle near the root would otherwise name its whole subtree as cyclic.
  const left = ids.filter(t => !resolved.has(t))
  const waitsLeft = t => {
    const w = P.blockedIdsOf(P.specPath(t)).filter(b => !downEdge.has(`${t}>${b}`))
    const p = P.parentOf(t)
    if (p !== '') w.push(p)
    return w.filter(b => left.includes(b))
  }
  const onCycle = t => {
    const seen = new Set()
    const stack = waitsLeft(t)
    while (stack.length) {
      const u = stack.pop()
      if (u === t) return true
      if (!seen.has(u)) { seen.add(u); stack.push(...waitsLeft(u)) }
    }
    return false
  }
  const below = []
  for (const t of left) {
    if (onCycle(t)) prob(`${t} is in a blocked_by cycle (unresolvable)`)
    else below.push(t)
  }
  if (below.length) prob(`${below.join(', ')} can never start — ${below.length === 1 ? 'it waits' : 'they wait'} on a node above that can never finish (a cycle, or a missing node); repair that one`)

  // --- review-state files (the gates' evidence — format + identity) ---
  // A record IS evidence only for the node its filename names — a copied yaml whose
  // target points elsewhere would otherwise pass as another node's gate.
  const rel = p => p.startsWith(`${P.root}/`) ? p.slice(P.root.length + 1) : p
  for (const rf of P.reviewFiles()) {
    const text = P.read(rf) ?? ''
    const base = rf.slice(rf.lastIndexOf('/') + 1)
    // Node gate records (SPEC-N.verify|review.yaml) are history since the package gate —
    // kept, never read as current evidence (redesign phase 2).
    if (/^(?:SPEC|TASK)-[0-9]+\.(verify|review)\.yaml$/.test(base) || /^(?:SPEC|TASK)-[0-9]+\./.test(base)) continue
    const m = base.match(/^(WP-[0-9]+)\.review\.yaml$/)
    let expTarget = null; let expType = null
    if (base === 'tree.verify.yaml') { expTarget = rel(P.treePath); expType = 'tree' }
    else if (m) {
      expTarget = m[1]
      expType = 'result'
      const pkg = pst.byId(m[1])
      if (pkg === null) prob(`${rf}  no package file for ${m[1]} — an orphan record is evidence for nothing`)
      else {
        const got = topValue(text, 'nodes').replace(/^\[|\]$/g, '').split(',').map(x => x.trim()).filter(Boolean)
        if (got.join(' ') !== pkg.nodes.join(' ')) prob(`${rf}  nodes [${got.join(', ')}] ≠ ${m[1]}'s nodes [${pkg.nodes.join(', ')}] — the record reviews what the package builds`)
        if (topValue(text, 'approved_by') !== '' && topValue(text, 'approved_by') !== 'pending' && pkg.status !== 'closed') prob(`${rf}  approved (${topValue(text, 'approved_by')}) while ${m[1]} is ${pkg.status} — finish it: grovespec approve ${m[1]} closes the package`)
      }
      if (listItemCount(text, 'followups') > 0) prob(`${rf}  followups in a package record — what a review records outside the must-fix list is an issue (grovespec issue add)`)
    } else prob(`${rf}  unrecognized name — use WP-N.review.yaml · tree.verify.yaml`)
    for (const k of schList('review.fm.required')) {
      if (topValue(text, k) === '') prob(`${rf}  field '${k}' missing`)
    }
    let v = topValue(text, 'status')
    if (v !== '' && !schList('review.enum.status').includes(v)) prob(`${rf}  status '${v}' invalid → use ${P.sch('review.enum.status')}`)
    v = topValue(text, 'target_type')
    if (v !== '' && !schList('review.enum.target_type').includes(v)) prob(`${rf}  target_type '${v}' invalid → use ${P.sch('review.enum.target_type')}`)
    else if (v !== '' && expType !== null && v !== expType) prob(`${rf}  target_type '${v}' ≠ '${expType}' (what this filename is)`)
    const targetType = v
    v = topValue(text, 'target')
    if (v !== '' && expTarget !== null && v !== expTarget) prob(`${rf}  target '${v}' ≠ '${expTarget}' (what this filename names)`)
    v = topValue(text, 'level')
    if (v !== '' && !schList('review.enum.level').includes(v)) prob(`${rf}  level '${v}' invalid → use ${P.sch('review.enum.level')}`)
    for (const [k, lo] of [['find_streak', 1], ['plan_streak', 1], ['no_new_streak', 0], ['plan_clear_streak', 0], ['max_rounds', 1], ['round', 0], ['strength', 1], ['repeat', 0], ['consecutive_passes', 0]]) {
      v = topValue(text, k)
      if (v === '') continue
      if (!/^[0-9]+$/.test(v) || Number(v) < lo || (k === 'strength' && Number(v) > 3)) {
        prob(`${rf}  ${k} '${v}' out of range (${k === 'strength' ? '1–3' : `≥ ${lo}`})`)
      }
    }
    // A cycle may carry its own find_streak (overridable per node), but a LOWER one ends
    // find sooner than the project chose — and one was put to a person as "(recommended)".
    // Named while the cycle runs, never blocking: the person may have chosen it.
    if (topValue(text, 'status') === 'in-progress') {
      const block = targetType === 'result' ? 'review' : 'verify'
      const cfgN = cfgValue(P.configText, block, 'find_streak')
      const recN = topValue(text, 'find_streak')
      if (/^[0-9]+$/.test(cfgN) && /^[0-9]+$/.test(recN) && Number(recN) < Number(cfgN)) {
        streakNotices.push(`${rf}  find_streak ${recN} is below this project's ${block}.find_streak ${cfgN} — a lowered streak ends find sooner; keep it only if the person chose it`)
      }
    }
    v = topValue(text, 'item_phase')
    if (v !== '' && !schList('review.enum.item_phase').includes(v)) prob(`${rf}  item_phase '${v}' invalid → use ${P.sch('review.enum.item_phase')}`)
    // Migration marker: `find_streak` is what says a record runs under the 0.13 cycle
    // (streak-terminated find + per-item fix). An IN-PROGRESS record without it would be
    // driven by rules nothing reads anymore — name it once, here, instead of letting the
    // cycle run under whichever rulebook the session happens to remember. Decided records
    // (passed/escalated) are history and stay readable as written.
    if (topValue(text, 'status') === 'in-progress' && !hasTop(text, 'find_streak')) {
      prob(`${rf}  in-progress record has no find_streak — a pre-0.13 cycle: add find_streak/plan_streak (template review-state.yaml), reclassify its open findings by category, and re-enter find at no_new_streak 0 — the streak is earned under the new rules, never transplanted from the old cycle's closure; the reclassified list rides along as the found list (README Status, migration)`)
    }
    if (topValue(text, 'status') === 'passed' && listItemCount(text, 'open_issues') > 0) {
      prob(`${rf}  status: passed but open_issues is not empty`)
    }
    // `escalated` has two definitions, both a human's to rule: find spent its max_rounds
    // waves without closing, or the current item failed its confirmation twice in a row
    // (v0.23.0). A record wearing it otherwise contradicts itself, and the cost is a false
    // stop: `next` refuses to take the gate and the auto loop ends, while the real next
    // step (fix the open issues) was available all along. Measured — a review wrote
    // `escalated` at round 3 of 15 because judge had confirmed defects, which is the
    // ordinary `in-progress` + `open_issues` → `grovespec-fix` path.
    if (topValue(text, 'status') === 'escalated') {
      const w = findWaves(text); const mx = Number(topValue(text, 'max_rounds'))
      // `w < mx`, not `<=`: spending the budget exactly is the legitimate escalation.
      if (Number.isFinite(w) && Number.isFinite(mx) && mx > 0 && w < mx && !itemStuck(text)) {
        const oldCount = Number(topValue(text, 'round')) >= mx
          ? ` (it escalated under the old count, which spent the budget on fix passes too — set status back to ${targetType === 'result' ? 'in-progress and carry on with the review' : 'in-progress and carry on'})`
          : ''
        prob(`${rf}  status: escalated after ${w} find wave(s) of max_rounds ${mx}, and no item failed its confirmation twice in a row — escalation means find spent its budget or one fix does not converge${oldCount}. Confirmed defects are 'in-progress' + open_issues${targetType === 'result' ? ' (→ grovespec-fix)' : ''}; raise max_rounds only by naming what the next find wave would learn`)
      }
    }
    v = topValue(text, 'approved_by')
    if (v !== '' && !schList('review.enum.approved_by').includes(v)) prob(`${rf}  approved_by '${v}' invalid → use ${P.sch('review.enum.approved_by')}`)

    const scopeSeal = topValue(text, 'source_scope_digest')
    if (hasTop(text, 'source_scope_digest')) {
      if (expType !== 'tree') {
        prob(`${rf}  source_scope_digest belongs only to tree.verify.yaml`)
      } else if (!/^[0-9a-f]{64}$/.test(scopeSeal)) {
        prob(`${rf}  source_scope_digest '${scopeSeal}' is not a canonical sha256`)
      } else {
        try {
          if (scopeSeal !== sourceScopeDigest(P)) {
            prob(`${rf}  spec ref assignments changed after the tree pin — source_scope_digest mismatch; re-run the tree gate`)
          }
        } catch (e) {
          if (!(e instanceof SourceEvidenceError)) throw e
          prob(`${rf}  source scope no longer validates: ${e.message}`)
        }
      }
    }

    const structureSeal = topValue(text, 'tree_digest')
    if (hasTop(text, 'tree_digest')) {
      if (expType !== 'tree') {
        prob(`${rf}  tree_digest belongs only to tree.verify.yaml`)
      } else if (!/^[0-9a-f]{64}$/.test(structureSeal)) {
        prob(`${rf}  tree_digest '${structureSeal}' is not a canonical sha256`)
      } else if (structureSeal !== treeDigest(P.treeText())) {
        prob(`${rf}  tree structure changed after its pin — tree_digest mismatch; run grovespec reopen tree decomposition and re-run the tree gate`)
      }
    }

    // The tree verdict is taken over a mode-specific input projection, not merely
    // tree.md.  Keep checking it while the sealed verdict awaits its human decision;
    // after approval it is historical evidence, because fidelity's code/backlogs and
    // decomposition's brief legitimately evolve during later node cycles.
    const evidenceMode = topValue(text, 'tree_evidence_mode')
    const evidenceSeal = topValue(text, 'tree_evidence_digest')
    const hasEvidenceMode = hasTop(text, 'tree_evidence_mode')
    const hasEvidenceSeal = hasTop(text, 'tree_evidence_digest')
    if (expType === 'tree' && topValue(text, 'approved_by') === 'pending' &&
        (hasTop(text, 'tree_digest') || hasTop(text, 'source_scope_digest')) &&
        !hasEvidenceMode && !hasEvidenceSeal) {
      prob(`${rf}  pending legacy tree seal has no tree evidence for the reviewed brief/specs/code — restart the tree gate`)
    }
    if (hasEvidenceMode || hasEvidenceSeal) {
      const unsealedCycleMarker = expType === 'tree' && hasEvidenceMode && !hasEvidenceSeal &&
        !hasTop(text, 'tree_digest') && !hasTop(text, 'source_scope_digest')
      if (unsealedCycleMarker) {
        if (!TREE_EVIDENCE_MODES.includes(evidenceMode)) {
          prob(`${rf}  tree_evidence_mode '${evidenceMode}' invalid → use ${TREE_EVIDENCE_MODES.join('|')}`)
        }
      } else if (!hasEvidenceMode || !hasEvidenceSeal || evidenceMode === '' || evidenceSeal === '') {
        prob(`${rf}  tree evidence seal is partial — tree_evidence_mode and tree_evidence_digest must appear together with non-empty values`)
      } else if (expType !== 'tree') {
        prob(`${rf}  tree evidence fields belong only to tree.verify.yaml`)
      } else if (!TREE_EVIDENCE_MODES.includes(evidenceMode)) {
        prob(`${rf}  tree_evidence_mode '${evidenceMode}' invalid → use ${TREE_EVIDENCE_MODES.join('|')}`)
      } else if (!/^[0-9a-f]{64}$/.test(evidenceSeal)) {
        prob(`${rf}  tree_evidence_digest '${evidenceSeal}' is not a canonical sha256`)
      } else if (topValue(text, 'approved_by') === 'pending') {
        try {
          if (evidenceSeal !== treeEvidenceDigest(P, evidenceMode)) {
            prob(`${rf}  a reviewed tree input changed after pin — tree_evidence_digest mismatch; re-run the tree gate`)
          }
        } catch (e) {
          if (!(e instanceof TreeEvidenceError)) throw e
          prob(`${rf}  reviewed tree evidence no longer validates: ${e.message}`)
        }
      }
    }

    // --- the category lanes, enforced ---
    // Every confirmed finding states its category, and the lane follows it mechanically:
    // a must-fix category blocks (open_issues), a record category never does (an issue).
    // This replaced the severity ladder + gate arithmetic (2026-09-21 user decision):
    // "how serious does this look?" was re-answered every round and drifted — a test gap
    // rode a mechanism ruling into mandatory fixes for rounds; "which of these seven is
    // it?" is a definition, and there is no per-finding grade left to argue past.
    const cats = schList('finding.enum.category')
    const kinds = schList('finding.enum.kind')
    // An empty quoted string is an empty field — `requirement: ""` must not satisfy "cite it".
    const field = (it, k) => itemValue(it, k).replace(/^(['"])(.*)\1$/, '$2').trim()
    const seenFamilies = new Map()
    // Decided records (passed · escalated) were written under their own cycle's rules —
    // the same grandfather that keeps historical tree records readable. An in-progress
    // record must speak the current rules: its open items get worked next session.
    const undecided = topValue(text, 'status') === 'in-progress'
    const validateFindingList = key => {
      const items = listItems(text, key)
      items.forEach((it, i) => {
        const tag = `${key}[${i + 1}]${field(it, 'id') === '' ? '' : ` (${field(it, 'id')})`}`
        const at = `${rf}  ${tag}`
        const kind = field(it, 'kind')
        const family = field(it, 'family')
        const cat = field(it, 'category')
        if (kind !== '' && !kinds.includes(kind)) prob(`${at}  kind '${kind}' invalid → use ${P.sch('finding.enum.kind')}`)
        if (family !== '') {
          const seen = seenFamilies.get(family)
          if (seen) prob(`${at}  family '${family}' duplicates ${seen} — the same hole re-shown through a new path is one finding; merge it`)
          else seenFamilies.set(family, tag)
        }
        if (kind === 'concern') {
          prob(`${at}  kind 'concern' cannot block a gate → what a review records outside the must-fix list is an issue (grovespec issue add)`)
        } else if (kind === 'contract-gap' && targetType === 'result') {
          prob(`${at}  result reviews may block only on kind 'defect' → a spec/contract issue is an issue (grovespec issue add), or this package's own spec change`)
        }
        // Era split. A legacy-shaped finding (pre-0.13 grade fields, no category) stays
        // readable on a decided record; on an in-progress one it must be reclassified —
        // never bulk-translated (an old should-fix is not automatically must-fix).
        const legacy = LEGACY_GRADE_FIELDS.some(k => field(it, k) !== '')
        if (cat === '' && legacy) {
          if (undecided) prob(`${at}  pre-0.13 grade fields on an in-progress record — reclassify it by category (reviewers.md §Categories): a current must-fix stays here with category + condition + impact; the rest becomes an issue (grovespec issue add) or an adjudication`)
          return
        }
        for (const k of schList('finding.fm.required')) {
          if (field(it, k) === '') prob(`${at}  field '${k}' missing or empty — a finding that states no category, condition, or impact cannot be classified`)
        }
        if (cat !== '' && !cats.includes(cat)) prob(`${at}  category '${cat}' invalid → use ${P.sch('finding.enum.category')}`)
        if (cat !== '' && legacy) prob(`${at}  carries both category and pre-0.13 grade fields — one classification per finding; drop the legacy fields`)
        if (RECORD_CATEGORIES.includes(cat)) {
          prob(`${at}  category '${cat}' is record-only — it never blocks a gate; what a review records outside the must-fix list is an issue (grovespec issue add)`)
        }
        if (kind === 'concern' && cat !== '' && !RECORD_CATEGORIES.includes(cat)) {
          prob(`${at}  kind 'concern' takes a record category (improvement · harmless-bug) — concerns are notes, never blockers`)
        }
        if (cat === 'requirement-unmet' && field(it, 'requirement') === '') {
          prob(`${at}  category requirement-unmet needs 'requirement' — name the user requirement / ref clause / Contract·AC line it fails; a duty no requirement states is an improvement, not a defect`)
        }
      })
    }
    validateFindingList('open_issues')

    // --- the 0.13 close conditions, as invariants (shared with approve — core.mjs) ---
    for (const m of completionProblems(text)) prob(`${rf}  ${m}`)
    // A fix loop's position must be real: an in-progress current_item that names no
    // open_issues entry is a resume pointer into nothing — the next session would
    // "continue" an item that does not exist.
    if (topValue(text, 'status') === 'in-progress' && hasTop(text, 'find_streak')) {
      const cur = topValue(text, 'current_item').replace(/^(['"])(.*)\1$/, '$2').trim()
      if (cur !== '' && !listItems(text, 'open_issues').some(it => field(it, 'id') === cur)) {
        prob(`${rf}  current_item '${cur}' names no open_issues entry — the fix loop's resume pointer must be a real item`)
      }
    }

    // Two silent gaps, one sweep (core.mjs strictYamlProblems): bytes grovespec reads
    // fine that strict YAML refuses (a malformed quoted value breaks only the OUTSIDE
    // consumer), and bytes grovespec silently LOSES whatever YAML thinks (a list item
    // fallen to column 0 ends the list for every reader here — the items below vanish
    // from every per-item check, so a settled adjudication can re-fire; a block
    // scalar's body is depth the readers skip). A notice, never a problem: decided
    // cycles' records are already written under these shapes, so blocking would fail
    // history no one is going to rewrite — the line reprints every run until the spot
    // is repaired (the same shape the untracked-gate notice uses).
    for (const q of strictYamlProblems(text)) yamlNotices.push(`${rf}:${q.line}  ${q.msg}`)

    // Flow style turns every per-item rule OFF rather than failing it — measured: a
    // `followups: [ { severity: critical, kind: concern } ]` passed the grade checks and
    // did not appear in `grovespec followups` at all. Found parked in one round, found
    // again in the next; a hole that reopens is a class, not a case, so it is named here
    // for every list in the record rather than per reader.
    for (const k of flowListKeys(text, ['strategies', 'checks', 'found', 'rounds', 'open_issues', 'followups', 'adjudications'])) {
      prob(`${rf}  '${k}' is a flow-style list ([...]) — these records are read line by line, so every per-item check skips it silently; write one '- ' item per line (an empty list stays '[]')`)
    }

    // --- rounds: the countable result, not the narrative ---
    // Left unbounded, `note` became where the story actually lived — block scalars of
    // 20-40 lines per round, 394 lines of them in one node (timelog-3 SPEC-2.review.yaml),
    // carried by every later cold round that reads this file. The reasoning has a home
    // (<id>.round<N>.brief.md · .plan.md · .confirm.md — the result gate's own files as
    // <id>.review.round<N>.*, so a review round never overwrites the brief a spec seal
    // pinned); the note points at it in one line.
    // A round entry is FLAT: every line is one of the schema's fields, on one line, at the
    // entry's own indent. Checking only `note: >-` left the rule open to the same prose in
    // three other spellings — a plain multi-line scalar (`note:` then indented paragraphs),
    // a key the old `[a-z_]+` scan never saw (`Note:` · `note2:` · `"remarks":`), and a
    // nested mapping. Reading DEPTH instead of one field's marker closes all of them, and
    // it also stops the mirror error: a block-style `found:` was reported as three unknown
    // fields ('critical' · 'should_fix' · 'nice') — names the schema does list, under a
    // message that sent the reader to a list they were already following.
    const roundKeys = new Set([...schList('round.fm.required'), ...schList('round.fm.optional')])
    const home = base.replace(/\.verify\.yaml$/, '').replace(/\.yaml$/, '')
    listItems(text, 'rounds').forEach((it, i) => {
      const at = `${rf}  rounds[${i + 1}]`
      for (const k of schList('round.fm.required')) {
        if (itemValue(it, k) === '') prob(`${at}  field '${k}' missing`)
      }
      // One rule, one message. A separate block-scalar check said the same prescription
      // twice, and its early-return then MASKED any other depth violation in the entry —
      // an entry with both a block scalar and an indented `found` reported one of them
      // per pass, so migrating a long record took a validate→fix lap per round.
      // Comments are skipped the way every other list here skips them (listItemCount) —
      // a `# wave 2 — boundary walk` line above a field is ordinary YAML, and the shipped
      // template comments its own rounds entry.
      const lines = splitLines(it).filter(l => l.trim() !== '' && !/^[ \t]*#/.test(l))
      // The item's field column, measured — NOT `indexOf('- ') + 2`. A dash followed by a
      // TAB made that -1 and the whole check returned, reopening every spelling this rule
      // exists to refuse; a dash followed by TWO spaces shifted it one left and refused a
      // perfectly flat entry. Find the dash, then the first non-space after it.
      const dash = lines[0].search(/\S/)
      if (dash === -1 || lines[0][dash] !== '-') return     // not an item shape; listItems guarantees it, so this is belt
      const after = lines[0].slice(dash + 1).search(/\S/)
      // `- ` with the fields starting on the NEXT line is ordinary YAML, and listItems
      // reads it as an item — so the column comes from that next line. Returning here
      // instead switched the entry's whole check off, which is the same failure this
      // rule was written to close, one spelling further along: a 40-line block scalar
      // under a lone dash validated clean while the parent commit refused it.
      const indent = after === -1
        ? (lines.length > 1 ? lines[1].search(/\S/) : -1)
        : dash + 1 + after
      if (indent === -1) return                            // a dash and nothing else at all
      const KEY = /^(["']?)([A-Za-z0-9_-]+)\1[ \t]*:/
      let saidDeep = false                                 // one entry, one telling of it
      const dashOnly = after === -1                       // `- ` alone: that line carries no field
      lines.forEach((l, j) => {
        if (j === 0 && dashOnly) return
        const at2 = `${at}${j === 0 ? '' : ` line ${j + 1}`}`
        const col = j === 0 ? indent : l.search(/\S/)
        const body = l.slice(col)
        if (col !== indent) {
          if (saidDeep) return                             // one entry, one telling of it
          saidDeep = true
          prob(`${at2}  is indented past the entry's fields — an entry is a block item ('- n: 1', one field per line); a field's VALUE may be a one-line flow map ('found: { must_fix: 0, recorded: 0 }'), but nothing here spans lines: put a pass's reasoning in ${home}.round<n>.brief.md (plan/confirm: .plan.md · .confirm.md) and leave a one-line 'note' pointing at it`)
          return
        }
        const m = body.match(KEY)
        if (!m) { prob(`${at2}  is not a field line — a round entry is flat one-line fields (${P.sch('round.fm.required')} + optional ${P.sch('round.fm.optional')})`); return }
        // An EMPTY allow-list would reject every field — the schema preflight already named
        // that breakage, and a guard must not turn its own missing input into 500 findings.
        if (roundKeys.size && !roundKeys.has(m[2])) {
          prob(`${at2}  unknown field '${m[2]}' — a round entry is ${P.sch('round.fm.required')} (+ optional ${P.sch('round.fm.optional')})`)
        }
      })
    })
  }

  // --- a machine-taken package result carries its bound green run ---
  for (const pk of pst.packages.filter(x => x.status === 'closed')) {
    const rp = P.reviewYamlPath(pk.id)
    if (P.approvedBy(rp) !== 'machine') continue
    const lt = lastTest(P.read(rp) ?? '')
    if (lt === null || lt.exit !== '0' || !lt.commit) prob(`${pk.id} was machine-approved without bound green test evidence (last_test exit 0 + commit) — a machine may only take a gate on machine evidence`)
  }
  {
    const tab = P.approvedBy(P.treeYamlPath())
    if (tab === 'machine') prob(`${P.treeYamlPath()}  approved_by: machine — the tree gate is never machine-taken`)
  }

  // --- pins: the gated bytes must still be the bytes ---
  // (a record without a digest is legacy-unbound — shown nothing, binds nothing;
  //  pins written before the digest era are not violations, just not warranties.)
  // Three git answers: a genuine non-repo skips these checks legitimately; a git that
  // DID NOT ANSWER must not wear that skip — every history-bound check below would go
  // unread under a clean tick (a missing git binary read as "not a repo", measured).
  const rState = repoState(P.root)
  if (rState === 'broken') prob(`git did not answer (${gitFailure()}) — every history-bound check (pins · reviewed commits · tdd evidence · ignored-subtree) is unread; an unread check is not a passed one`)
  const repo = rState === 'repo'
  // A project inside an IGNORED subtree of a bigger repo answers `inRepo` yes while no
  // commit of its code can exist there — every result gate would bind to a foreign HEAD
  // that this code cannot move. Named here rather than at the gate so it surfaces before
  // a tree's worth of nodes is built on it. (Nesting in a TRACKED subdirectory is fine.)
  if (repo) {
    const ig = ignoredState(P.root)
    if (ig === 'broken') prob('git check-ignore did not answer — whether this project is gateable is unread; an unread check is not a passed one')
    else if (ig === 'yes') prob('this project sits inside a git repository that ignores it — no SPEC- commit of this code can exist there, so result gates would bind to an unrelated history. Give the project its own repository (git init)')
  }
  // --- a PASSED gate's evidence, still outside git ---
  // A record git never tracked is evidence only until someone cleans the tree: the gate
  // passed, and WHAT it passed on is then unrecoverable. Measured — two records carried
  // their nodes through a gate and stayed untracked for the rest of the run (timelog-3:
  // SPEC-7.review.yaml · SPEC-8.verify.yaml, both still untracked at run's end).
  //
  // A NOTICE, not a problem — and that is the whole design of it. A record is born
  // untracked and every gate passes before anything stages it, so a check that FAILS here
  // fails at the exact moment each gate first succeeds: measured on all three gates, and
  // `grovespec next` stops on a non-zero validate, so the driver halted right after a
  // clean pass. (The skills now tell every step to commit what it wrote, gate records
  // included — but the birth moment is still untracked, so the reasoning stands.) The
  // real defect it was built
  // for — a record still outside git rounds later — is caught just as well by a line that
  // reprints on every run (the same shape the unratified-gate notice uses, which is what
  // surfaced 9 unratified nodes in review). So: never blocking, and no status-rank guard
  // either — that guard emptied the very window this exists for, the `passed` spec record
  // of a node still `draft` while a human takes days to look.
  if (repo) {
    const tracked = trackedPaths(P.root)
    const gpfx = showPrefix(P.root)
    if (tracked === null || gpfx === null) {
      prob('git ls-files / rev-parse did not answer — whether the gate records are tracked is unread; an unread check is not a passed one')
    } else {
      const claim = (p, whose) => {
        if (P.read(p) === null) return                      // absent is the other checks' business
        if (P.reviewStatus(p) !== 'passed') return           // no verdict yet — nothing to preserve
        if (!tracked.has(`${gpfx}${p.slice(P.root.length + 1)}`)) untrackedGates.push(`${rel(p)} (${whose})`)
      }
      for (const pk of pst.packages) claim(P.reviewYamlPath(pk.id), `${pk.id} result`)
      claim(P.treeYamlPath(), 'tree')
    }
  }
  // --- GroveSpec's own files that git ignores ---
  // A project's .gitignore was written for its stack, not for GroveSpec: .NET's `bin/`
  // swallowed .grovespec/bin (one project from install on, another for three months)
  // and a blanket `*.log` swallowed every review test log — validate passed throughout,
  // because it reads the files on disk. A clone or another worktree then opens with no
  // runtime, and a gate's test evidence never reaches history. The bundle's
  // .grovespec/.gitignore now re-includes those two; this names whatever else a project
  // rule catches. Run-time scratch (run.lock, a crashed write's .tmp-<pid>) is meant to
  // stay out. A NOTICE, like the untracked-record one above: the fix is the project's
  // .gitignore, and halting `next` would not write it. Asked only when the project itself
  // is visibly not ignored — the whole-project case and an unanswering git are named above.
  if (repo && ignoredState(P.root) === 'no') {
    const relp = p => p.startsWith(`${P.root}/`) ? p.slice(P.root.length + 1).replace(/\/+$/, '') : null
    const own = ['.grovespec', ...[P.specsDir, P.treePath, P.briefPath, P.convPath, P.refDir, P.issuesDir, P.packagesDir, P.findingsPath, P.restructuringPath, P.requestsPath, P.reviewDir]
      .map(relp).filter(p => p !== null && p !== '')]
    for (const tree of ['.claude', '.agents']) if (existsSync(`${P.root}/${tree}/skills`)) own.push(`${tree}/skills/grovespec-*`)
    const ig = ignoredUnder(P.root, [...new Set(own)])
    if (ig === null) prob('git ls-files --ignored did not answer — whether git ignores GroveSpec files is unread; an unread check is not a passed one')
    else ignoredOwn.push(...ig.filter(f => f !== '.grovespec/run.lock' && !/\.tmp-[0-9]+$/.test(f)))
  }

  // Catalog rows whose Location reads as prose are skipped by every reader, so no spec can
  // cite them — and nothing said so: one project's whole regulation was indexed that way
  // ("Part 2 Article 8 (L636~L758)") while validate stayed green (v0.23.0).
  let skippedRows = null
  try { skippedRows = skippedIndexRows(P) } catch (e) {
    if (!(e instanceof SourceEvidenceError)) throw e
    skippedRows = { broken: e.message }
  }

  // A pending result is a short hand-off window between the cold review and the decision.
  // Hold the whole project still there (except the package's gate state): the reviewed diff
  // may include package/build inputs outside src/tests. After approval the commit is history.
  for (const pk of pst.packages) {
    const rp = P.reviewYamlPath(pk.id)
    const rc = topValue(P.read(rp) ?? '', 'reviewed_commit')
    if (rc === '' || !repo) continue
    const oid = canonicalOidState(P.root, rc)
    if (oid === 'broken') { prob(`${pk.id} reviewed_commit ${rc.slice(0, 7)} cannot be resolved (unknown commit, or git failed) — an unread check is not a passed one`); continue }
    if (oid === 'no') { prob(`${pk.id} reviewed_commit '${rc}' is not a canonical full commit id — a seal names immutable bytes, never a moving name (re-run the gate so pin seals a real commit)`); continue }
    const anc = ancestorState(P.root, rc)
    if (anc === 'broken') { prob(`${pk.id} reviewed_commit ${rc.slice(0, 7)} cannot be checked (git merge-base failed) — an unread check is not a passed one`); continue }
    if (anc === 'no') { prob(`${pk.id} reviewed_commit ${rc.slice(0, 7)} is not an ancestor of HEAD — a seal from another line of history binds nothing here (re-run the gate)`); continue }
    if (P.reviewStatus(rp) === 'passed' && P.approvedBy(rp) === 'pending' && pk.live) {
      const breach = resultSealBreach(P, pk.id, rc)
      if (breach !== null) prob(`${pk.id} pending result seal no longer covers the reviewed project input — ${breach}`)
      const dirty = dirtyResultSubject(P, pk.id)
      if (dirty === null) prob(`${pk.id} pending result working-tree state is unreadable — an unread check is not a passed one`)
      else if (dirty.length) prob(`${pk.id} pending result has uncommitted project changes outside its gate state — re-run the result gate`)
    }
  }

  // --- tdd vs the cycle's commits: claimed TDD must show test files ---
  // touched() speaks repo-root-relative; a nested project's tests live behind the
  // prefix, so the bare compare read every nested cycle as "touched no tests".
  if (repo) {
    const sState = shallowState(P.root)
    if (sState !== 'full') {
      prob(sState === 'shallow'
        ? 'history is cut (shallow clone) — tdd evidence and pins are unread; unshallow it (git fetch --unshallow); an unread check is not a passed one'
        : 'git rev-parse --is-shallow-repository failed — history-bound checks are unread; an unread check is not a passed one')
    }
    const pfx = showPrefix(P.root)
    const relProj = (P.pathProblems.length === 0 && P.testsDir.startsWith(`${P.root}/`)) ? P.testsDir.slice(P.root.length + 1) : null
    const relTests = (relProj !== null && pfx !== null) ? `${pfx}${relProj}` : null
    if (relProj !== null && pfx === null) {
      prob('git rev-parse --show-prefix failed — tdd evidence is unread; an unread check is not a passed one')
    }
    // THIS project's `SPEC-N:` commits (git.mjs idLog): a sibling project's same-numbered node
    // was counted as this node's tdd evidence (external re-review 2026-12-15, F5 class).
    const history = (relTests !== null && sState === 'full') ? idLog(P) : null
    if (relTests !== null && sState === 'full' && history === null) {
      prob('git log failed — tdd evidence is unread for every built node; an unread check is not a passed one')
    } else if (history !== null) {
      const byTask = new Map()
      for (const c of history) {
        const m = commitNode(c.s)
        if (m) { if (!byTask.has(m)) byTask.set(m, []); byTask.get(m).push(c.h) }
      }
      for (const t of ids) {
        if (P.statusOf(t) !== 'built' || P.fmOf(t, 'tdd') !== 'true') continue
        const hs = byTask.get(t)
        if (!hs) continue                                  // no commits at all (mapped / pre-runtime)
        const files = new Set()
        let unreadable = false
        for (const h of hs) {
          const tf = touched(P.root, h)
          if (tf === null) { unreadable = true; break }
          for (const f of tf) files.add(f)
        }
        if (unreadable) {
          prob(`${t} tdd evidence unreadable — git show failed on a cycle commit (git >= 2.31 required); an unread check is not a passed one`)
        } else if (![...files].some(f => f === relTests || f.startsWith(`${relTests}/`))) {
          prob(`${t} tdd: true but its cycle commits touch nothing under ${relTests}/ (claimed TDD, no tests)`)
        }
      }
    }
  }

  // --- brief / conventions ---
  const briefText = P.read(P.briefPath)
  if (briefText !== null) {
    for (const k of schList('brief.fm.required')) {
      if (P.fm(P.briefPath, k) === '') prob(`${P.briefPath}  frontmatter '${k}' missing`)
    }
    const want = schList('brief.sections').join('\n')
    if (want !== sectionsOf(briefText).join('\n')) prob(`${P.briefPath}  sections → need: ${P.sch('brief.sections')}`)
  } else if (ids.length) prob(`${P.briefPath}  missing`)
  // (no tree yet = the pre-plan state — a freshly initialized project has no brief
  // until the first planning pass writes one; that is not a defect.)
  const convText = P.read(P.convPath)
  if (convText !== null) {
    const want = schList('conventions.sections').join('\n')
    if (want !== sectionsOf(convText).join('\n')) prob(`${P.convPath}  sections → need: ${P.sch('conventions.sections')}`)
  }

  // --- the packages' models (config `packages:`) ---
  const packageNotices = []
  {
    const models = packageModels(P)
    for (const { key, value } of packageEntries(P.configText)) {
      if (value === null || !/^[0-9]+$/.test(value)) packageNotices.push(`config packages: '${key}' is not \`<model>: <whole number of AC items>\` — that model is ignored until it is`)
    }
    if (models.size) for (const pk of pst.packages.filter(x => LIVE.includes(x.status) || x.status === 'planned')) if (!models.has(pk.model)) packageNotices.push(`${pk.id} names the model '${pk.model}', which config packages: does not list — next still names it`)
  }

  // What this run actually looked at — so "I did not look" (a wrong path, an empty
  // tasks dir) can never read as "I looked and found nothing".
  say(`examined: specs ${P.specFiles().length} · tree nodes ${ids.length} · packages ${pst.packages.length} · review files ${P.reviewFiles().length}`)
  // A notice, not a problem: an auto-taken gate is a legitimate state, but it is never
  // allowed to look like a human-taken one — so every run says how many are outstanding.
  const unratified = pst.packages.filter(pk => P.unratified(pk.id)).map(pk => pk.id)
  if (unratified.length) {
    say(`notice: ${unratified.length} package(s) taken by the machine on the cold verdict, not yet ratified — ${unratified.join(', ')} (grovespec ratify <id>…)`)
  }
  if (untrackedGates.length) {
    say(`notice: ${untrackedGates.length} passed gate record(s) not tracked by git — the verdict stands, but what it passed on is one clean-up away from gone: ${untrackedGates.join(', ')} (git add them with the gate's commit)`)
  }
  if (ignoredOwn.length) {
    // grouped by directory — a whole ignored bin/ reads as one entry, not twenty-six
    const groups = new Map()
    for (const f of ignoredOwn) {
      const d = f.slice(0, f.lastIndexOf('/') + 1)
      groups.set(d, [...(groups.get(d) ?? []), f])
    }
    const shown = [...groups].map(([d, fs]) => fs.length > 1 ? `${d} (${fs.length} files)` : fs[0])
    // A bundle that arrived without its own .gitignore (npm drops it — lib/project.mjs)
    // has a fix of its own, named first: the project-root advice is for whatever the
    // bundle's two rules leave out, and it is the edit the nested file exists to avoid.
    const fix = bundleIgnoreState(P.root) === 'restorable'
      ? `${BUNDLE_IGNORE} is missing — npm drops every .gitignore from a package: restore it from ${BUNDLE_IGNORE_TEMPLATE} (copy it, or re-run grovespec-init), then add '!' exceptions to the project's .gitignore for whatever is still named, and commit them`
      : `add '!' exceptions for them to the project's .gitignore, then commit them`
    say(`notice: ${ignoredOwn.length} GroveSpec file(s) ignored by git — they never reach a commit, so a clone or another worktree runs without them: ${shown.join(', ')} (${fix})`)
  }
  if (streakNotices.length) {
    say(`notice: ${streakNotices.length} running cycle(s) with a lower find_streak than the project's config:`)
    for (const m of streakNotices) say(`  ${m}`)
  }
  if (skippedRows?.broken) say(`notice: the ref catalog cannot be read — ${skippedRows.broken}; pin tree and approve tree refuse until it is repaired`)
  else if (skippedRows?.skipped.length) {
    const sk = skippedRows.skipped
    const shown = sk.slice(0, 3).map(r => `:${r.n} '${r.location}'`).join(', ')
    say(`notice: ${sk.length} row(s) of ${skippedRows.path.slice(P.root.length + 1)} have a Location that is not a coordinate, so no spec can cite them — write a numbered heading (4, 5.4) or a line range (L636-758) there; the Topic column carries the label: ${shown}${sk.length > 3 ? ` (+${sk.length - 3} more)` : ''}`)
  }
  if (readNotices.length) {
    say(`notice: ${readNotices.length} file(s) not yet in the reading rules — a person opening these meets a wall of text. Not blocking (a built spec, or a planned one nothing has touched since a migrate: commit, is history until a step changes it); tidy each when a step next changes it:`)
    for (const m of readNotices) say(`  ${m}`)
  }
  if (unmovedLogs.length) {
    say(`notice: ${unmovedLogs.length} spec file(s) still hold their Change Log inside the spec — since v0.28.0 it is a file of its own, out of the spec every step and reviewer reads whole; 'grovespec migrate changelog' moves them once, between steps (then commit what it moved)`)
  }
  if (sizeNotices.length) {
    say(`notice: ${sizeNotices.length} node(s) grown past the split limit — not blocking; the next step that changes one splits it into children instead of adding to it, the person deciding at the tree gate:`)
    for (const m of sizeNotices) say(`  ${m}`)
  }
  if (orphanLogs.length) {
    say(`notice: ${orphanLogs.length} Change Log file(s) whose node has no spec file — the history of nothing; delete each, or restore its spec: ${orphanLogs.join(', ')}`)
  }
  if (yamlNotices.length) {
    say(`notice: ${yamlNotices.length} spot(s) in gate records that strict YAML cannot read, or that grovespec's own line readers cannot see — an outside YAML consumer (a dashboard, js-yaml) fails or drops the block, and a broken list shape hides its items from every per-item check here, so a settled finding can re-fire. Each line says its own repair:`)
    for (const m of yamlNotices) say(`  ${m}`)
  }
  if (packageNotices.length) {
    say(`notice: ${packageNotices.length} work-package line(s) to look at (never blocks):`)
    for (const m of packageNotices) say(`  ${m}`)
  }
  // Parent/child nesting is the one layout this runtime does not support (external re-review 3,
  // 2026-12-16, F7–F9 — known-issues): siblings in one repository are told apart, a child inside
  // this project's tree is not. Said on every run, so the layout is never silently in use.
  const nested = nestedProjects(P)
  if (nested.length) {
    say(`notice: ${nested.length} GroveSpec project(s) inside this project's tree — ${nested.join(', ')}. A project nested in another (parent/child) is not supported; side-by-side projects in one repository are. While it stays nested, diff, the result seals and fresh may attribute commits between parent and child to the wrong project — move it beside this one (never blocks)`)
  }
  // Routing-hook tripwire (v0.15.0) — the soft switch (config `hooks:`), the
  // registrations (.claude/settings.json · .codex/hooks.json) and the script must
  // tell one story. Drift here is environment, not project state, so it reprints as a notice.
  const hookNotes = []
  const hs = hooksState(P)
  for (const r of hs.registrations) {
    if (r.registered === null) hookNotes.push(`${r.file} exists but is not readable JSON — the hook registration state is unknowable (fix or remove the file, then grovespec hooks status)`)
    else if (hs.config === 'on' && !r.registered) hookNotes.push(`config says hooks: on but ${r.file} carries no registration — grovespec hooks install puts them back in step`)
  }
  const anyReg = hs.registrations.some(r => r.registered === true)
  if (anyReg && hs.config !== 'on') hookNotes.push(`the routing hook is registered but config says hooks: ${hs.config} — the hook stays silent; hooks install re-arms it, hooks remove clears the registration`)
  if (anyReg && !hs.script) hookNotes.push(`the routing hook is registered but ${HOOK_MARK} is missing — every edit prints a cannot-find-module warning until grovespec hooks remove clears it`)
  if (hookNotes.length) {
    say(`notice: ${hookNotes.length} routing-hook state drift — the switch, the registration and the script disagree (never blocks; each line names its repair):`)
    for (const m of hookNotes) say(`  ${m}`)
  }
  if (problems === 0) { say('✓ validate: all checks passed'); return 0 }
  say(`✗ validate: ${problems} problem(s)`)
  return 1
}

// ===================== status =====================
// One model, two renderings: the text below, and `status --json` (v0.23.0) — what a
// dashboard reads instead of importing this runtime's modules from a bundle pinned at a
// version path, which every release had to move. Both come from the one per-node
// classification here, so they cannot disagree.
// One model for `status`, its --json and `check`: the nodes' record status (+ drift, computed
// by fresh), the packages and where each stands, and what waits on the person.
function statusModel (P) {
  const gate = P.treeGatePending()
  const pk = packageState(P)
  const queue = pk.problems.length ? [] : packageQueue(P, pk)
  const sig = freshSignals(P)
  const drift = driftNodes(P, sig)
  const nodes = P.treeIds().map(t => ({
    id: t,
    name: P.nameOf(t),
    record: P.statusOf(t),
    drift: drift.nodes.has(t),
    package: pk.of(t)?.id ?? null
  }))
  const b = P.backlogCounts()
  const decisions = []
  if (gate) decisions.push({ kind: 'tree', id: 'tree', text: treeGateMsg(P) })
  for (const q of queue) {
    if (q.human) decisions.push({ kind: 'escalation', id: q.p.id, text: q.why })
    else if (!gate && q.step === 'start' && q.why === null) decisions.push({ kind: 'start', id: q.p.id, text: `start ${q.p.id} — ${q.p.title || q.p.nodes.join(' · ')} (scope: ${q.p.nodes.join(' · ')})` })
  }
  if (gate && P.reviewStatus(P.treeYamlPath()) === 'escalated') decisions.push({ kind: 'escalation', id: 'tree', text: `tree verify escalated — needs a human ruling (${P.treeYamlPath()})` })
  const unratified = pk.packages.filter(p => P.unratified(p.id)).map(p => p.id)
  for (const id of unratified) decisions.push({ kind: 'ratify', id, text: `${id} was approved by the machine on the cold verdict — grovespec ratify ${id} records your own look` })
  const live = pk.packages.filter(p => p.live)
  const closed = pk.packages.filter(p => p.status === 'closed').sort((a, c) => (a.closed < c.closed ? -1 : a.closed > c.closed ? 1 : 0))
  const stage = (live[0] ?? closed.at(-1))?.stage ?? null
  const allClosed = !gate && nodes.length > 0 && queue.length === 0
  // planDue is next's own rule at the all-closed terminal: a retro owed goes first, then the
  // parked work cmd-next counts (planned nodes in no package and fresh signals included).
  const retro = retroOwed(P)
  const park = allClosed ? parkedWork(P, pk, false, sig) : null
  return {
    gate, pk, queue, nodes, drift, decisions, unratified, stage, backlog: b, retro,
    // The step running in this checkout (the step mark — cmd-claim): interjected work waits
    // for it, and only between steps may it land (FORMATS.md "Interjected work").
    step: stepMark(P.root),
    parked: park === null ? '' : park.parts.join(' · '),
    planSaw: park === null ? null : park.saw,
    parkedQuiet: park !== null && park.quiet,
    planDue: park !== null && retro.broken === null && !retro.owed && park.due
  }
}

export function cmdStatus (P, json = false) {
  const m = statusModel(P)
  const hf = hotfixState(P)
  if (json) {
    const retro = m.retro
    say(JSON.stringify({
      protocol: 'grovespec-status/v2',
      stage: m.stage,
      treeGate: m.gate ? { kind: P.treeGateKind(), awaitingHuman: P.treeAwaitingHuman(), escalated: P.reviewStatus(P.treeYamlPath()) === 'escalated' } : null,
      step: m.step,
      nodes: m.nodes,
      packages: m.pk.packages.map(p => ({ id: p.id, title: p.title, stage: p.stage, status: p.status, model: p.model, nodes: p.nodes, after: p.after, works: p.works.map(w => ({ id: w.id, title: w.title, status: w.status })) })),
      decisions: m.decisions,
      problems: m.pk.problems,
      drift: m.drift.broken,
      retro: { owed: retro.owed, n: retro.n, anchor: retro.anchor, adopted: retro.adopted ?? null, broken: retro.broken },
      hotfixes: { owed: hf.owed.map(c => ({ commit: c.h, subject: c.s })), broken: hf.broken },
      backlog: m.backlog,
      planDue: m.planDue,
      // `grovespec next`'s own answer (ask mode) — a program shows this, never re-derives it.
      next: nextAnswer(P, false)
    }, null, 2))
    return 0
  }
  if (m.gate) say(`! ${treeGateMsg(P)}`)
  for (const msg of m.pk.problems) say(`! ${msg}`)
  if (m.drift.broken !== null) say(`! drift unreadable (${m.drift.broken})`)
  if (m.step !== null) say(`step running in this checkout: ${m.step.node} ${m.step.step} (since ${m.step.since}) — interjected work waits for it`)
  for (const n of m.nodes) {
    const where = n.package === null ? (n.record === 'planned' ? '  (in no package yet)' : '') : `  (${n.package})`
    say(`${pad(n.id, 8)} ${n.record}${n.drift ? ' · drift' : ''}${where}`)
  }
  for (const p of m.pk.packages.filter(x => x.status !== 'closed' && x.status !== 'dropped')) {
    const q = m.queue.find(x => x.p === p)
    const done = p.works.filter(w => w.status === 'Done').length
    const at = q === undefined ? '' : q.why !== null ? ` — ${q.why}` : ` → ${q.step}`
    say(`${p.id} ${p.status} (${p.stage} · ${p.model}): ${p.nodes.join(' · ')} — works ${done} of ${p.works.length} done${at}`)
  }
  const waiting = m.decisions.filter(d => d.kind === 'escalation')
  if (waiting.length) {
    say('waiting on human:')
    for (const w of waiting) say(`  ${pad(w.id, 8)} ${w.text}`)
  }
  if (m.backlog.routed) say(`routed must-fix: ${m.backlog.routed} — real defects parked in legacy gate records, each waiting on the next plan (grovespec followups lists them first)`)
  if (m.unratified.length) say(`taken by the machine on the cold verdict, not yet ratified by you (${m.unratified.length}): ${m.unratified.join(', ')} — grovespec ratify <id>… records your own look`)
  if (hf.broken !== null) say(`! hotfix ledger unreadable (${hf.broken})`)
  else if (hf.owed.length) say(`hotfix owes its alignment (${hf.owed.length}): ${hf.owed.map(c => `${c.h.slice(0, 7)} "${c.s.slice('hotfix: '.length)}"`).join(' · ')} — next routes it ahead of package work (grovespec-revise §C)`)
  if (m.gate) { say(`next: tree → ${treeSkill(P.treeGateKind())} (the ${P.treeGateKind() === 'fidelity' ? 'survey fidelity' : 'decomposition'} gate)`); return 0 }
  const nexts = m.queue.filter(q => q.why === null).map(q => `${q.p.id} ${q.step}`)
  if (nexts.length) say(`next: ${nexts.join(' · ')}`)
  else if (m.planDue) say(`next: plan — parked work awaits: ${m.parked} (grovespec-plan)`)
  else if (m.planSaw !== null) say(`parked: ${m.parked} — what ${m.planSaw} ruled on, untouched since (grovespec-plan when you want to pick from it again)`)
  else if (m.parkedQuiet) say(`parked: ${m.parked} — none opens a milestone (no request you put off, nothing critical); grovespec-plan when you want to pick from it`)
  return 0
}

// "followups 2 · issues 3 · findings 1" — zero components omitted.
function backlogLine (b) {
  const parts = []
  if (b.followups) parts.push(`followups ${b.followups}`)
  if (b.issues) parts.push(`issues ${b.issues}`)
  if (b.findings) parts.push(`findings ${b.findings}`)
  if (b.restructuring) parts.push(`restructuring ${b.restructuring}`)
  if (b.requests) parts.push(`requests ${b.requests}`)
  return parts.join(' · ')
}

// ===================== followups (the parked record list, in one sweep) =====================
// Non-blocking findings survive their gate and land in each record's `followups` — the
// RECORD list: improvement · harmless-bug, plus must-fix work routed to another gate
// (kind contract-gap). This lists them all — the aggregate surface that keeps parked work
// visible after the gates close. It is a record, never an automatic queue: an item becomes
// work only when the user picks it at grovespec-plan (a single item: grovespec-revise);
// this command only shows.
// Ordered by what a planning pass must rule on first: routed must-fix work item by item,
// then the record categories in bulk, with unclassified legacy items last.
const FOLLOWUP_GROUPS = [
  ['routed', 'must-fix routed to revise/verify (kind contract-gap) — rule on these item by item'],
  ['improvement', 'could be better — structure · performance · tests · readability; worked only on your pick'],
  ['harmless-bug', 'wrong but harmless — no real effect on results, data, or security; worked only on your pick'],
  ['legacy', 'pre-0.13 grades — reclassify by category when the node next reopens']
]

export function cmdFollowups (P, n = '') {
  // The SAME unquoting `validate` applies (both quote forms) — one spelling of a value
  // cannot mean two things to two readers of the same bytes (measured: a single-quoted
  // field landed a fully valid item in the wrong group here).
  const unq = s => s.replace(/^(['"])(.*)\1$/, '$2').trim()
  const all = P.allFollowups()
  // One node's notes (v0.24.0): its own record list, and every other gate's item that names
  // it — read when that node is grown or implemented, which is when such a note can still
  // change what gets built. Before this, a note naming another node waited for a plan.
  if (n !== '') {
    if (!/^SPEC-[0-9]+$/.test(n)) { say('usage: grovespec followups [SPEC-N]'); return 2 }
    const names = new RegExp(`\\b${n}\\b`)
    const mine = all.filter(f => f.tid === n || names.test(f.text))
    if (!mine.length) { say(`no followups name ${n}`); return 0 }
    say(`followups for ${n} (${mine.length}) — its own record list, and notes other gates left naming it:`)
    for (const f of mine) say(`  ${pad(f.tid, 8)} ${pad(f.lane, 7)} [${unq(f.category) || unq(f.severity) || '(unclassified)'}] ${unq(f.family)}${unq(f.what) ? ` — ${unq(f.what)}` : ''}`)
    return 0
  }
  const groupOf = f => {
    const cat = unq(f.category)
    if (MUST_FIX_CATEGORIES.includes(cat)) return 'routed'
    if (RECORD_CATEGORIES.includes(cat)) return cat
    return 'legacy'
  }
  const label = f => unq(f.category) !== '' ? unq(f.category) : unq(f.severity) !== '' ? unq(f.severity) : '(unclassified)'
  const line = f => `  ${pad(f.tid, 8)} ${pad(f.lane, 7)} ${pad(`[${label(f)}]`, 19)} ${pad(unq(f.kind), 13)} ${unq(f.family)}`
  for (const [g, why] of FOLLOWUP_GROUPS) {
    const group = all.filter(f => groupOf(f) === g)
    if (!group.length) continue
    say(`${g === 'routed' ? 'routed must-fix' : g} — ${why} (${group.length})`)
    for (const f of group) say(line(f))
  }
  // Open issues — the board's backlog. A request the person put off goes first: it reached
  // the plan by their answer, not by a reviewer parking it.
  const open = P.openIssues()
  const asked = i => /^request\b/i.test(i.source)
  const issues = [...open.filter(asked), ...open.filter(i => !asked(i))]
  if (issues.length) {
    say(`issues — open on the board (${P.issuesDir}/), worked only on your pick; requests first (${issues.length})`)
    for (const i of issues) say(`  ${pad(i.id, 10)} ${pad(`[${[i.type, i.severity].filter(Boolean).join(' · ') || '(unclassified)'}]`, 22)} ${pad(i.source.split(/\s+/)[0] || '-', 9)} ${i.title}`)
  }
  const b = P.backlogCounts()
  if (b.findings) say(`findings backlog: ${b.findings} unchecked (${P.findingsPath})`)
  if (b.restructuring) say(`restructuring backlog: ${b.restructuring} unchecked (${P.restructuringPath})`)
  if (b.requests) say(`requests backlog: ${b.requests} unchecked — set aside for the next milestone (${P.requestsPath})`)
  if (b.total === 0) { say('no parked work — every followups list is empty, no open issue, no backlog items'); return 0 }
  say(`total: ${backlogLine(b)} — grovespec-plan structures these into the next milestone; nothing here is worked without your pick`)
  return 0
}

// ===================== check (what can be worked, and where a node stands) =====================
//   check            the packages that can be worked now
//   check WP-N       can this package be worked now — and if not, what it waits for
//   check SPEC-N     the node's record status and the package that holds it
export function cmdCheck (P, n) {
  if (/^SPEC-[0-9]+$/.test(n)) {
    if (P.read(P.specPath(n)) === null) { say(`✗ ${n}: no spec file`); return 2 }
    const p = packageState(P).of(n)
    say(`${n} ${P.statusOf(n)}${p === null ? (P.statusOf(n) === 'planned' ? ' — in no package yet (grovespec-plan puts it in one)' : '') : ` — in ${p.id} (${p.status})`}`)
    return 0
  }
  if (n !== '' && !/^WP-[0-9]+$/.test(n)) { say('usage: grovespec check [SPEC-N|WP-N]'); return 2 }
  if (P.treeGatePending()) {
    say(n === '' ? `✗ ${treeGateMsg(P)}` : `✗ ${n}: ${treeGateMsg(P)}`)
    return 1
  }
  const st = packageState(P)
  if (st.problems.length) {
    for (const m of st.problems) say(m)
    say('✗ readiness cannot be answered — fix the package problem above, then re-run')
    return 2
  }
  const queue = packageQueue(P, st)
  if (n === '') {
    say('ready to work now:')
    const ready = queue.filter(q => q.why === null)
    for (const q of ready) say(`  ${pad(q.p.id, 8)} ${pad(q.p.status, 8)} → ${q.step}`)
    if (!ready.length) say(queue.length ? '  (none — every remaining package waits; grovespec next says on what)' : '  (none — no package is planned or open)')
    return 0
  }
  const p = st.byId(n)
  if (p === null) { say(`✗ ${n}: no such package`); return 2 }
  const q = queue.find(x => x.p === p)
  if (q === undefined) { say(`✗ ${n} is ${p.status} — nothing left to work`); return 1 }
  if (q.why !== null) { say(`✗ ${n} is NOT ready — ${q.why}`); return 1 }
  say(`✓ ${n} is ready (${p.status}) → next: ${q.step}`)
  return 0
}

// ===================== lang / locale =====================
export function cmdLang (P) {
  const v = langValue(P.configText)
  if (v !== '') say(v)
  else say('(no config.language yet — run grovespec-init)')
  return 0
}

// ===================== interview =====================
// The fixed setup questionnaire (Q2 ask · Q3 found · Q4 rigor · Q5 hook · Q6 structure
// profile, greenfield only) as a paste-ready question-tool payload. The runtime owns these
// strings because an agent re-typing them into tool-call
// JSON corrupted single characters twice (proof runs #1·#3: 가벼운→가버운, 나뉩니다→나뉜니다)
// by hand-encoding \uXXXX codepoints — so the Claude form is pre-escaped pure ASCII: pasting
// it verbatim has no encoding step left to get wrong (the Codex form below is plain UTF-8,
// for a reason of its own). Q1 (language) is composed from the
// detected locale instead — see grovespec-init references/setup.md. Every question ends with
// the same delegate option, so one Write: rule maps it ("let GroveSpec choose").
const DELEGATE = '맡기기 — GroveSpec이 고르기'
const INTERVIEW = [
  {
    question: '**얼마나 자주 물을까요?**\n\n만들다 보면 정할 일이 계속 생겨요. 화면에 무엇을 보여 줄지, 애매한 요구를 어떻게 읽을지 같은 것들이요.\n\n- **늘 물어요:** 데이터 삭제 · 보안 · 되돌릴 수 없는 일은 무엇을 고르든 꼭 여쭤봐요.\n- **묻지 않아요:** 기록 형식이나 검토 진행 같은 GroveSpec 내부 일은 알아서 정하고 기록으로 남겨요.\n\n그 사이의 제품 결정을 **얼마나 자주 여쭤볼까요?**',
    header: '묻는 빈도',
    multiSelect: false,
    options: [
      { label: '중요한 결정만 (추천)', description: '사용자가 보는 동작 · 범위 · 요구 해석처럼 결과를 바꾸는 결정만 물음. 같은 성격의 결정은 한 번에 묶어서 물음.' },
      { label: '세부도 하나하나', description: '이름 · 기본값 · 순서 같은 작은 제품 선택까지 물음. 원하는 대로 다듬기 좋지만 질문이 많아짐.' },
      { label: '거의 알아서', description: '추천안을 골라 진행하고, 무엇을 왜 골랐는지 기록함. 추천할 만한 답이 없는 질문과 위험한 결정에서만 멈춤.' },
      { label: DELEGATE, description: '잘 모르겠으면 이것. 추천값(중요한 결정만)으로 정함.' }
    ]
  },
  {
    question: '**하다가 발견한 문제는 어떻게 할까요?**\n\n작업하다 보면 지금 하는 일과 상관없는 문제가 눈에 띄어요. 다른 기능의 버그, 고치면 좋을 구조, 빠진 테스트 같은 것들이요.\n\n- **그대로예요:** 지금 작업 대상에서 나온, 반드시 고칠 문제는 무엇을 고르든 고쳐요.\n\n작업 대상 밖에서 발견한 문제를 **기록해 두고 나중에 고를까요, 이번에 같이 고칠까요?** 많이 고칠수록 한 번의 작업이 커지고 비용도 늘어요.',
    header: '발견한 문제',
    multiSelect: false,
    options: [
      { label: '기록만 하고 나중에 고르기 (추천)', description: '발견한 문제를 기록해 두고, 이번 작업은 요청한 범위만 함. 다음 계획 때 목록에서 골라 처리. 작업이 작고 예측하기 쉬움.' },
      { label: '관련된 것은 같이 고치기', description: '이번 작업이 건드리는 코드에 있는 문제는 함께 고침. 나머지는 기록만. 작업이 조금 커짐.' },
      { label: '적극적으로 고치기', description: '눈에 띈 문제를 이번 작업에서 되도록 함께 고침. 코드가 빨리 정돈되지만 작업이 커지고 시간과 비용이 늘어남.' },
      { label: DELEGATE, description: '잘 모르겠으면 이것. 추천값(기록만 하고 나중에 고르기)으로 정함.' }
    ]
  },
  {
    question: '**비용과 꼼꼼함 중에서는 어느 쪽에 무게를 둘까요?**\n\nGroveSpec은 만든 코드를 여러 AI가 처음 보는 눈으로 검토해 문제를 찾아요. 검토를 여러 번 돌릴수록 놓치는 문제가 줄지만, 그만큼 시간과 비용이 늘어요.\n\n- **그대로예요:** 보안에 닿거나 여러 곳이 기대는 큰 변경은 무엇을 고르든 두 번 이상 확인해요.\n\n평소 검토를 **얼마나 꼼꼼하게 할까요?**',
    header: '꼼꼼함',
    multiSelect: false,
    options: [
      { label: '균형 (추천)', description: '지금 쓰는 AI 모델에 맞춰 검토 횟수를 정함. 최신 모델이면 한 번, 그 이전 모델이면 두 번. 대부분의 프로젝트에 맞는 기본값.' },
      { label: '가볍게', description: '검토가 한 번 조용하면 끝냄. 가장 빠르고 쌈. 작은 도구나 실험용 프로젝트에 맞음.' },
      { label: '꼼꼼하게', description: '새 문제가 두 번 연속 안 나와야 검토를 끝냄. 놓치는 문제가 가장 적지만 가장 느리고 비쌈. 돈이나 개인 정보를 다루는 프로젝트에 맞음.' },
      { label: DELEGATE, description: '잘 모르겠으면 이것. 추천값(균형)으로 정함.' }
    ]
  },
  {
    question: '**편집 라우팅 훅 — 설치할까요?**\n\nGroveSpec을 거치지 않은 코드 수정도 나중에 감지돼요(`fresh`). 훅을 설치하면 편집하는 그 순간 "이 파일은 어느 노드 소유이고, 이 수정이 그 계약에 닿는지"를 계산해 에이전트에게 알려줘요.\n\n- **막지 않아요:** 알려 주기만 하는 조언형이에요.\n- **등록 위치:** 이 프로젝트의 `.claude/settings.json`(Claude Code)과 `.codex/hooks.json`(Codex)뿐이에요.\n- **끄기·제거:** 끄는 건 언제든 config 한 줄(`hooks: off`), 제거도 명령 하나(`grovespec hooks remove`)예요.',
    header: '편집 라우팅 훅',
    multiSelect: false,
    options: [
      { label: '설치 (추천)', description: '수정하는 순간에 라우팅 판단 재료가 주입됨 — 에이전트가 계약 변경을 놓칠 확률이 줄어듦. 다음 세션에서 호스트가 새 프로젝트 훅의 승인을 한 번 물어봄(정상 절차).' },
      { label: '설치 안 함', description: '훅 없이 사후 감지(fresh)만으로 운영. 나중에 마음이 바뀌면 grovespec hooks install 한 줄.' },
      { label: DELEGATE, description: '잘 모르겠으면 이것. 추천값(설치)으로 정함.' }
    ]
  },
  {
    question: '**누가 쓰는 프로그램인가요?**\n\n종류에 따라 GroveSpec이 권하는 폴더 구조, 처음에 여쭤볼 질문, 권장 작업 순서가 정해져요. 엔진이나 프레임워크가 만드는 폴더 안쪽은 그 도구의 규칙을 그대로 따르고, GroveSpec은 그 바깥(문서 · 리소스 · 테스트 · 스크립트 · 배포 설정)의 자리만 권해요.\n\n- **바꿀 수 있어요:** 다르게 두고 싶은 부분을 말씀하시면 그 차이만 기록해요.\n- **새 프로젝트에서만 물어요:** 이미 코드가 있으면 지금 구조를 그대로 따라요.\n\n**어느 쪽인가요?**',
    header: '구조',
    multiSelect: false,
    options: [
      { label: '사람이 직접 쓰는 것', description: '웹 서비스, 게임, 데스크톱 · 네이티브 앱처럼 사용자가 화면으로 쓰는 프로그램. 다음 질문에서 셋 중 하나를 고름.' },
      { label: '개발자가 가져다 쓰는 것', description: '라이브러리, SDK, 명령줄 도구처럼 다른 개발자나 프로그램이 쓰는 것. 다음 질문에서 셋 중 하나를 고름.' },
      { label: DELEGATE, description: '잘 모르겠으면 이것. 무엇을 만들지 정리하는 다음 단계(계획)에서 그 내용을 보고 고르고, 고른 이유를 한 줄로 알려 드림.' }
    ]
  },
  {
    question: '**어떤 프로그램인가요?**',
    header: '종류',
    multiSelect: false,
    options: [
      { label: '웹 서비스', description: '브라우저나 앱이 접속하는 서버 · 웹 앱. 기능 모듈, API 진입점, 화면, 배포 설정의 자리가 정해져 있음. 실제 서버에서 요청 하나가 끝까지 도는 뼈대부터 권함.' },
      { label: '게임', description: '어떤 엔진이든. 엔진 폴더 옆에 원본 리소스 · 임시 리소스 · 문서 · 규칙 테스트의 자리가 정해져 있음. 그림 · 소리를 코드와 함께 계획하는 순서(프로토타입 → 리소스 계획 → 버티컬 슬라이스 …)를 권함.' },
      { label: '데스크톱 · 네이티브 앱', description: '설치해서 쓰는 프로그램(창이 있는 앱 · 실행 파일). 화면과 로직을 나누는 구조와, 설치 파일 · 서명을 일찍 준비하는 순서를 권함.' },
      { label: DELEGATE, description: '잘 모르겠으면 이것. 무엇을 만들지 정리하는 다음 단계(계획)에서 그 내용을 보고 고르고, 고른 이유를 한 줄로 알려 드림.' }
    ]
  },
  {
    question: '**어떤 것인가요?**',
    header: '종류',
    multiSelect: false,
    options: [
      { label: '라이브러리', description: '다른 프로그램이 가져다 쓰는 코드 묶음. 공개 API와 내부 구현의 경계, 예제, 배포 패키지의 자리가 정해져 있음.' },
      { label: 'SDK', description: '여러 언어 · 플랫폼으로 내보내는 개발 도구 묶음. 언어별 패키지, 샘플, API 문서의 자리와, 공개 API를 먼저 설계하는 순서를 권함.' },
      { label: '명령줄 도구', description: '터미널에서 실행하는 프로그램. 명령별 모듈, 실행 진입점, 리소스, 패키징 설정의 자리가 정해져 있음.' },
      { label: DELEGATE, description: '잘 모르겠으면 이것. 무엇을 만들지 정리하는 다음 단계(계획)에서 그 내용을 보고 고르고, 고른 이유를 한 줄로 알려 드림.' }
    ]
  }
]
// Codex form: request_user_input_async, the question tool Codex offers in its default
// mode — request_user_input is refused outside Plan mode, and init writes files, so it
// never runs in Plan mode (measured, codex-cli 0.159.3). Its schema is
// { title, options: [string] } with no per-option description, so each option's
// explanation joins the title as a list. The labels stay byte-identical to the Claude
// form, so one set of Write: rules maps an answer from either host.
// The Codex form is plain UTF-8, not escaped: Codex shows a command's output inside a
// JSON string, so \uXXXX arrives doubled and the agent cannot tell which form to pass \u2014
// it sent trial questions to find out in 3 of 4 measured runs and corrupted the payload
// in the fourth. A lone native command's UTF-8 passes through PowerShell unchanged (measured).
export function cmdInterview (surface) {
  if (!['', 'claude', 'codex'].includes(surface)) { say('usage: grovespec interview [claude|codex]'); return 2 }
  if (surface === 'codex') {
    say(JSON.stringify(INTERVIEW.map(q => ({
      title: `${q.question}\n\n**선택지**\n\n${q.options.map(o => `- **${o.label}:** ${o.description}`).join('\n')}`,
      options: q.options.map(o => o.label)
    })), null, 2))
    return 0
  }
  const json = JSON.stringify(INTERVIEW, null, 2)
  say(json.replace(/[\u007f-\uffff]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')))
  return 0
}

export function cmdLocale () {
  let l = process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || ''
  l = l.replace(/\..*$/, '').replace(/@.*$/, '')
  if (l === 'C' || l === 'POSIX') l = ''
  if (l === '') {
    // The OS user locale, asked without spawning anything (the bash runtime read the
    // Windows registry here; Intl reads the same setting and works everywhere).
    try { l = new Intl.DateTimeFormat().resolvedOptions().locale || '' } catch { l = '' }
  }
  if (l === '') return 1
  say(l.replace(/[-_].*$/, '').toLowerCase())
  return 0
}

// ===================== version =====================
// The date label says which bundle this claims to be; the fingerprint says which bytes
// it actually is — two installs can share a label while their behavior differs (a
// testbed once ran two weeks ahead of its distribution repo). Compare THIS.
function fingerprint (P) {
  const entries = []
  const schemaFile = `${P.root}/.grovespec/schema`
  const core = []
  if (existsSync(schemaFile) && statSync(schemaFile).isFile()) core.push(schemaFile)
  walkFiles(`${P.root}/.grovespec/bin`, core)
  walkFiles(`${P.root}/.grovespec/templates`, core)
  for (const p of core) entries.push([p.slice(P.root.length + 1), p])

  // Claude Code and Codex discover the same skills under different host-owned
  // directories. Hash either tree under one logical path so a Claude-only install,
  // a Codex-only install and a dual-host install have the same fingerprint. When a
  // dual install drifts, refusing the fingerprint is safer than blessing whichever
  // directory happened to be checked first.
  const bundles = []
  for (const host of ['.claude', '.agents']) {
    const base = `${P.root}/${host}/skills`
    let skills = []
    try { skills = readdirSync(base).filter(n => n.startsWith('grovespec-')) } catch { /* none */ }
    const files = []
    for (const s of skills.sort()) walkFiles(`${base}/${s}`, files)
    if (files.length) bundles.push({ host, base, files: files.sort() })
  }
  if (bundles.length === 2) {
    const [a, b] = bundles
    const left = new Map(a.files.map(p => [p.slice(a.base.length + 1), p]))
    const right = new Map(b.files.map(p => [p.slice(b.base.length + 1), p]))
    const names = [...new Set([...left.keys(), ...right.keys()])].sort()
    for (const name of names) {
      const ap = left.get(name); const bp = right.get(name)
      let same = ap !== undefined && bp !== undefined
      try { same = same && readFileSync(ap).equals(readFileSync(bp)) } catch { same = false }
      if (!same) throw new Error(`${a.host}/skills and ${b.host}/skills differ at ${name}`)
    }
  }
  if (bundles.length) {
    const chosen = bundles[0]
    for (const p of chosen.files) {
      const name = p.slice(chosen.base.length + 1)
      entries.push([`.claude/skills/${name}`, p]) // canonical logical path preserves existing fingerprints
    }
  }

  entries.sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)
  // Nothing to hash is not a fingerprint — an empty walk would print sha256("") and two
  // directories holding no runtime at all would "match", which is the one comparison this
  // number exists for (project instructions: compare installs by fingerprint, not label).
  if (!entries.length) return null
  const h = createHash('sha256')
  for (const [name, p] of entries) {
    h.update(name + '\0')
    try { h.update(readFileSync(p)) } catch { /* unreadable — path alone */ }
    h.update('\0')
  }
  return h.digest('hex').slice(0, 16)
}
// What this runtime can do that an older one cannot, by name — a host checks for a word
// here instead of comparing version labels. parallel-worktrees (v0.19.0): the shared id
// floor and node claims across the worktrees of one repository (lib/shared.mjs).
export const CAPABILITIES = ['parallel-worktrees']

export function cmdVersion (P) {
  let found = false
  const rootV = `${P.root}/.grovespec/VERSION`
  const installV = `${dirname(scriptDir()).replace(/\\/g, '/')}/../VERSION`
  for (const p of [rootV, installV]) {
    try { process.stdout.write(readFileSync(p, 'utf8')); found = true; break } catch { /* next */ }
  }
  if (!found) say('(no VERSION file)')
  say(`capabilities: ${CAPABILITIES.join(' ')}`)
  let fp
  try { fp = fingerprint(P) } catch (e) {
    say(`fingerprint: conflict — ${e.message}`)
    return 1
  }
  say(fp === null
    ? 'fingerprint: none — no runtime files here (bin · schema · templates · skills/grovespec-*); this directory is not an install'
    : `fingerprint: ${fp} (bin + schema + templates + skills/grovespec-*)`)
  return found ? 0 : 1
}

// ===================== id =====================
// The next node id, derived — never improvised by the skill that needs one. It is the
// highest number that leaves a trace anywhere this runtime can look: the current
// tree · spec files · gate records, plus — across ALL reachable refs, not just this
// branch — every convention subject (`SPEC-N: …`, `grow SPEC-N: …`) and every task-file
// PATH any commit ever touched. A number that ever existed stays burned after its node
// is merged away: reissued, it would hand the new node the dead node's commits (`diff`
// collects by that prefix) and its stale records.
// Derivation over a counter file on purpose: history is append-only, so the maximum
// cannot move backwards, and there is no second record to drift from reality. What it
// therefore cannot see is history that no longer exists — a commit on a deleted branch,
// or one dropped by a rewrite. That residue is stated, not papered over: the command
// prints where it looked.
// Nor can it see a number issued but not yet committed — taken by another worktree of
// this repository, whose tree and files this checkout never reads, or by an earlier call
// here whose node was never written. So a git repository also keeps a FLOOR in its
// shared state (lib/shared.mjs, v0.19.0): every issuance records itself there inside the
// shared lock, and the answer is max(scan, floor) + 1. The scan stays the truth for what
// exists; the floor can only raise the answer, never lower it.
export function cmdId (P) {
  let hi = 0
  const seen = tid => {
    const m = /^SPEC-([0-9]+)$/.exec(tid)
    if (m) hi = Math.max(hi, Number(m[1]))
  }
  for (const t of P.treeIds()) seen(t)
  for (const f of P.specFiles()) seen(P.tidOf(f))
  for (const f of P.reviewFiles()) {
    const m = f.match(/\/(?:SPEC|TASK)-([0-9]+)\.(?:verify|review)\.yaml$/)
    if (m) seen(`SPEC-${m[1]}`)
  }
  const rs = repoState(P.root)
  if (rs === 'broken') {
    say(`cannot derive an id — git did not answer (${gitFailure()}); an id issued over unread history could collide`)
    return 2
  }
  const repo = rs === 'repo'
  let floor = 0
  if (repo) {
    // Cut history reads SUCCESSFULLY and is wrong — a depth-1 clone re-issued a
    // burned number with exit 0. ids need the full clone (the refusal names it).
    const sh = shallowState(P.root)
    if (sh === 'broken') { say('cannot derive an id — git rev-parse --is-shallow-repository failed'); return 2 }
    if (sh === 'shallow') { say('cannot derive an id — this is a shallow clone, so burned numbers behind the cut are invisible; unshallow it (git fetch --unshallow), then re-run'); return 2 }
    const subjects = allSubjects(P.root)
    const paths = allTouchedPaths(P.root)
    if (subjects === null || paths === null) {
      say('cannot derive an id — reading history failed (git >= 2.31 is required for merge-aware paths); an id issued over unread history could collide')
      return 2
    }
    for (const s of subjects) {
      const m = /^(?:grow |verify |review |revise |approve |ratify )?(?:SPEC|TASK)-([0-9]+): /.exec(s)
      if (m) seen(`SPEC-${m[1]}`)
    }
    for (const p of paths) {
      const m = /(?:^|\/)(?:SPEC|TASK)-([0-9]+)\.md$/.exec(p)
      if (m) seen(`SPEC-${m[1]}`)
    }
    const ctx = sharedContext(P.root)
    if (ctx.state === 'broken') { say('cannot derive an id — git did not answer where the repository\'s shared state lives (git rev-parse --git-common-dir)'); return 2 }
    if (ctx.state === 'repo') {
      const r = withSharedLock(ctx, () => {
        const st = readState(ctx)
        if (st.broken) return { broken: st.broken }
        const f = st.data.ids[ctx.project] ?? 0
        st.data.ids[ctx.project] = Math.max(hi, f) + 1
        writeState(ctx, st.data)
        return { floor: f }
      })
      if (r.refused) { say(`cannot issue an id — ${r.refused}`); return 2 }
      if (r.value.broken) { say(`cannot issue an id — ${r.value.broken} — ${STATE_REMEDY}`); return 2 }
      floor = r.value.floor
    }
  }
  say(`next id: SPEC-${Math.max(hi, floor) + 1}`)
  say(hi === 0 ? 'highest seen: none' : `highest seen: SPEC-${hi}`)
  // Printed only when the floor, not the scan, decided the number — the ordinary single
  // checkout (id → write the node → id) never meets it, so its output is unchanged.
  if (floor > hi) say(`already issued: ${floor === hi + 1 ? `SPEC-${floor}` : `SPEC-${hi + 1}…SPEC-${floor}`} — by another worktree of this repository or an earlier id here, and not in this checkout yet; a number is never issued twice`)
  say(repo
    ? 'looked at: tree · spec files · gate records · every reachable commit (subjects + spec-file paths, TASK-N included). History no ref reaches — a deleted branch, a dropped commit — cannot be read by anything.'
    : 'looked at: tree · spec files · gate records. Not a git repository, so no history was scanned.')
  return 0
}

// ===================== impact =====================
function walkFiles (dir, out) {                      // sorted, depth-first — grep -r's shape
  let names
  try { names = readdirSync(dir).sort() } catch { return }
  for (const n of names) {
    const p = `${dir}/${n}`
    let st
    try { st = statSync(p) } catch { continue }
    if (st.isDirectory()) walkFiles(p, out)
    else out.push(p)
  }
}
export function cmdImpact (P, n) {
  if (n === '') { say('usage: grovespec impact SPEC-N'); return 2 }
  if (P.read(P.specPath(n)) === null) { say(`no such node: ${n}`); return 2 }
  say(`impact of a contract change on ${n} (${P.nameOf(n)}):`)
  say('  -- exact (depend on it) --')
  for (const c of P.childrenOf(n)) say(`  child     ${c}  ${P.nameOf(c)}`)
  for (const f of P.specFiles()) {
    const tid = P.tidOf(f)
    for (const b of P.blockedIdsOf(f)) {
      if (b === n) say(`  consumer  ${tid}  ${P.nameOf(tid)}`)
    }
  }
  say("  -- hint: name-grep only (authoritative = the node's exported symbols, grepped from its code — see grovespec-revise) --")
  const name = P.nameOf(n)
  const files = []
  walkFiles(P.srcDir, files)
  walkFiles(P.specsDir, files)
  for (const p of files) {
    if (p.endsWith(`/${n}.md`)) continue
    let t
    try { t = readFileSync(p, 'utf8') } catch { continue }
    if (t.includes(name)) say(`  ${p}`)
  }
  return 0
}

// ===================== tree =====================
export function cmdTree (P) {
  for (const { tid, depth } of P.rows()) {
    say(`${'  '.repeat(depth)}- ${tid}  ${P.nameOf(tid)} [${P.roleOf(tid)}, ${P.statusOf(tid)}]`)
  }
  return 0
}
