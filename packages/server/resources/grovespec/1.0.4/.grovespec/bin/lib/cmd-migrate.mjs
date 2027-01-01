// migrate — move a project's records to the shape a newer runtime reads. One named
// migration per change of shape, each run once and committed apart from any step.
//
//   migrate changelog   (v0.28.0) every spec's `## Change Log` entries move to a file of
//                       their own, <paths.tasks>/changelog/SPEC-N.md; the section keeps
//                       one link line. Every step and every cold reviewer reads the spec
//                       whole, and the history had grown to 35-60% of it.
//   migrate issues      (redesign phase 1) every unchecked `- [ ]` item in findings.md ·
//                       restructuring.md · requests.md becomes an issue file under
//                       <paths.issues>/; the old line reads `- [x] … → ISSUE-N`, so the old
//                       files stay as closed history. One backlog, in the board's format.
//   migrate packages    (redesign phase 2, v0.32.0) a project written by v0.31.x or earlier
//                       moves onto the package model: spec statuses become record statuses
//                       (done → built; sketch · draft · approved → planned), every legacy
//                       ledger package becomes its own package file, every `followups` item
//                       in the old gate records becomes an issue, and the spent wait and
//                       candidate ledgers go. Below, before its code. It is the last move
//                       out of format 1, so it also stamps config `version: 2` (GroveSpec
//                       1.0) — the stamp alone for a v0.32.0 project, already in that shape.
//   migrate specs       (GroveSpec 1.0, format 2) the tree is a spec tree, so its nodes are
//                       specs: every TASK-N becomes SPEC-N — the files (<paths.tasks>/TASK-N.md
//                       and its changelog/ → <paths.specs>/SPEC-N.md), every reference in the
//                       tree, the specs, the Change Logs, the brief, the conventions, the
//                       packages and the issues — a path to a node file with its directory
//                       (docs/tasks/TASK-3.md → docs/specs/SPEC-3.md) — and the config key
//                       (paths.tasks → paths.specs).
//                       The stamp already reads 2 (packages wrote it). The number stays, so git
//                       history's `TASK-N:` commits still name the same node. Below, after packages.
//
// The one reader the anchors use (source-evidence changeLogOf) decides everything: which
// lines are link lines, what the entries are, and the order the two places read in — a
// section with no link is the older history and goes first, whatever a step already wrote
// to the file follows; a section that links its file has moved, and an entry left beside
// the link goes at the file's end. The move takes out exactly the reader's link lines and
// keeps every other line: a section with entries moves verbatim into the file; one the
// reader sees nothing in (an old template comment) keeps its lines where they are and
// gains the link. Before anything is written each node's move is proved twice over —
// read back, its Change Log is exactly those blocks in that order (so a sealed
// `Change Log:n` names the same block, with the same text), and every non-blank line of
// the old section and of the old file is still there, in order. One node that fails stops
// the whole run before a byte is written. (Three external review rounds found the move
// dropping history: fenced history, decided by a second reader; quoted and indented
// examples, decided after flattening; a comment after the link, decided on the
// comment-blanked line. A proof over the reader's own output passed the second, and one
// trusting the reader's link decision passed the third — so the line-level half decides
// for itself which lines may go.)
import { mkdirSync, rmSync, renameSync, existsSync, readdirSync } from 'node:fs'
import { topValue, fmValue, listItems, itemValue, splitLines, duplicateTopKeys, ID, isNodeId } from './core.mjs'
import { writeAtomic, issueSection, LEGACY_UNCHECKED, LEGACY_SEVERITY, FORMAT } from './project.mjs'
import { allocateIssueIds, createIssueFile, issueText } from './cmd-issue.mjs'
import { git, porcelainPaths, repoState, showPrefix, gitFailure } from './git.mjs'
import { stepMark } from './cmd-claim.mjs'
import { LINK_LINE, SourceEvidenceError, changeLogOf } from './refs.mjs'
import { packagePath, flowList, PACKAGE_ID, packageState } from './packages.mjs'
import { Project } from './project.mjs'
import { treeDigest } from './cmd-pin.mjs'
import { sourceScopeDigest } from './refs.mjs'
import { treeEvidenceDigest } from './tree-evidence.mjs'

const say = s => process.stdout.write(s + '\n')
// Work of the old model is settled by the version that wrote it — this runtime refuses
// every other command on a project it has not moved yet.
const settleOld = 'with the GroveSpec version you upgraded from'

export function cmdMigrate (P, what) {
  if (what === 'issues') return migrateIssues(P)
  if (what === 'packages') return migratePackages(P)
  if (what === 'specs') return migrateSpecs(P)
  if (what !== 'changelog') { say('usage: grovespec migrate changelog|issues|packages|specs'); return 2 }
  const stop = refusal(P, {
    nothing: 'nothing was moved',
    covers: 'moving the Change Logs now',
    files: 'the spec files',
    dirtyAt: `under ${P.specsDir.slice(P.root.length + 1)}/`,
    scope: [`${P.specsDir.slice(P.root.length + 1)}/`]
  })
  if (stop !== null) return stop
  return migrateChangelog(P)
}

// The pre-refusals every migration shares — between steps, no seal awaiting its decision,
// the files it rewrites committed (so the move is a commit of its own). null = go on.
// `scope`: project-relative paths; one ending in '/' is a directory.
function refusal (P, { nothing, covers, files, dirtyAt, scope }) {
  // Between steps only: a step mid-way may be writing these very files. A session that
  // stopped mid-step leaves its mark behind, so the refusal names the way to end it.
  const mark = stepMark(P.root)
  if (mark !== null) {
    say(`a step is running in this checkout (${mark.step} ${mark.node}, since ${mark.since}) — migrate between steps; ${nothing}; if no session is running that step any more (one that stopped mid-step leaves the mark behind): grovespec claim end, then migrate again`)
    return 2
  }
  // A seal awaiting its decision binds files this move rewrites: another node's spec is
  // part of a result seal's project input, and a sketch's whole text is tree evidence.
  const pending = P.reviewFiles().filter(f => {
    const t = P.read(f) ?? ''
    return topValue(t, 'status') === 'passed' && topValue(t, 'approved_by') === 'pending'
  })
  if (pending.length) {
    say(`a sealed gate awaits its decision (${pending.map(f => f.slice(f.lastIndexOf('/') + 1)).join(', ')}) — ${covers} would change what that seal covers; decide it first ${settleOld} (approve), then migrate; ${nothing}`)
    return 2
  }
  // The move is one commit of its own; mixed into uncommitted edits of its files it is not.
  const rs = repoState(P.root)
  if (rs === 'broken') { say(`git did not answer (${gitFailure()}) — ${nothing}`); return 2 }
  if (rs === 'repo') {
    const prefix = showPrefix(P.root)
    const st = git(P.root, ['status', '--porcelain', '--untracked-files=all'])
    if (prefix === null || !st.ok) { say(`git status failed — whether ${files} are clean is unread; ${nothing}`); return 2 }
    const hit = p => scope.some(s => s.endsWith('/') ? p.startsWith(`${prefix}${s}`) : p === `${prefix}${s}`)
    const dirty = st.out.split('\n').filter(Boolean).filter(l => porcelainPaths(l).some(hit))
    if (dirty.length) {
      say(`uncommitted changes ${dirtyAt} — commit or set them aside first, so the move is a commit of its own; ${nothing}:`)
      for (const l of dirty.slice(0, 10)) say(`  ${l}`)
      return 2
    }
  }
  return null
}

function migrateChangelog (P) {
  const writes = []
  const moved = []
  const linkedOnly = []
  const refused = []
  for (const f of P.specFiles()) {
    const tid = P.tidOf(f)
    const text = P.read(f) ?? ''
    const logPath = P.changelogPath(tid)
    const logText = P.read(logPath)
    let before
    try { before = changeLogOf(text, f, logText, logPath) } catch (e) {
      if (!(e instanceof SourceEvidenceError)) throw e
      refused.push(`${tid}: its Change Log cannot be read (${e.message})`)
      continue
    }
    if (before.body === null) { refused.push(`${tid}: no '## Change Log' heading the move can find`); continue }
    if (before.links.length === 1 && before.links[0] === tid && before.entries.length === 0) continue   // already moved
    const out = splitOut(text, tid, logText, before)
    const want = before.linked ? before.filed.concat(before.entries) : before.entries.concat(before.filed)
    if (!proved(out, f, logText, logPath, tid, want, before.oldSection)) {
      refused.push(`${tid}: read back after the move, its Change Log would not be the same entries in the same order with every line kept`)
      continue
    }
    writes.push({ f, tid, ...out })
    const n = want.length - before.filed.length
    if (n) moved.push(`${tid} (${n})`)
    else linkedOnly.push(tid)
  }
  if (refused.length) {
    say('the move would not keep every entry where its anchors read it — nothing was moved; fix these by hand (move each entry into the file, keep the order), then re-run:')
    for (const r of refused) say(`  ${r}`)
    return 2
  }
  if (!writes.length) {
    say(`nothing to move — every spec's Change Log is already in its own file under ${P.changelogDir()}/, each section a link to it`)
    return 0
  }

  const seals = sealsBefore(P)
  mkdirSync(P.changelogDir(), { recursive: true })
  for (const w of writes) {
    if (w.log !== null) writeAtomic(P.changelogPath(w.tid), w.log)
    writeAtomic(w.f, w.task)
  }
  P.forget()
  const repinned = repinSeals(seals)
  if (moved.length) {
    say(`moved the Change Log of ${moved.length} node(s) into ${P.changelogDir()}/ — each spec keeps one link line in its place (the count is blocks, as the anchors number them):`)
    say(`  ${moved.join(' · ')}`)
  }
  if (linkedOnly.length) say(`linked ${linkedOnly.length} spec(s) whose section held no entries to their file (written by a later entry, or already there): ${linkedOnly.join(' · ')}`)
  sayRepinned(P, repinned, 'in its new form')
  say(`commit them as one change, apart from any step: migrate: Change Log moved to ${P.changelogDir().slice(P.root.length + 1)}/ (GroveSpec v0.28.0)`)
  return 0
}

// ===================== migrate issues =====================
// Every unchecked line the backlog count sees becomes one issue, and the line itself reads
// `- [x] … → ISSUE-N`. What each legacy file means:
//   findings      — section Bugs → bug; Duplications · Doc ↔ code → improvement; Source survey
//   restructuring — improvement; Source survey
//   requests      — improvement; Source request, its date kept
// A leading `[high]`-style tag gives the severity, else medium. Proved before a byte is
// written: each rewritten file differs from the old one only on the converted lines and
// holds no unchecked item; each issue reads back with the fields it was given.
// Item and tag come from project.mjs's one parser: the routing counts the same lines.
const UNCHECKED = LEGACY_UNCHECKED
const TAG = LEGACY_SEVERITY
const DATE = /^([0-9]{4}-[0-9]{2}-[0-9]{2})[ \t]*(?:[—:-][ \t]*)?/

function migrateIssues (P) {
  const rel = p => p.slice(P.root.length + 1)
  const legacy = [['findings', P.findingsPath], ['restructuring', P.restructuringPath], ['requests', P.requestsPath]]
  const stop = refusal(P, {
    nothing: 'nothing was written',
    covers: 'converting the backlog now',
    files: 'the backlog files',
    dirtyAt: 'to the backlog files or the issues',
    scope: [...legacy.map(([, p]) => rel(p)), `${rel(P.issuesDir)}/`]
  })
  if (stop !== null) return stop

  const files = []
  const refused = []
  for (const [kind, path] of legacy) {
    const text = P.read(path)
    if (text === null) continue
    const lines = text.split('\n')
    const items = []
    let section = ''
    lines.forEach((raw, i) => {
      const l = i === 0 ? raw.replace(/^﻿/, '') : raw
      const h = /^##[ \t]+(.*?)[ \t]*\r?$/.exec(l)
      if (h) { section = h[1]; return }
      const m = UNCHECKED.exec(l)
      if (m === null) return
      const said = m[3].trim()
      if (said === '') { refused.push(`${path}:${i + 1}: an empty item — write what it is, or delete it`); return }
      let rest = said
      const tag = TAG.exec(rest)
      if (tag) rest = rest.slice(tag[0].length)
      const date = kind === 'requests' ? DATE.exec(rest) : null
      if (date) rest = rest.slice(date[0].length)
      if (rest.trim() === '') rest = said
      const where = kind === 'findings' && section !== '' ? `${rel(path)} § ${section}` : rel(path)
      items.push({
        i,
        head: m[1],
        gap: m[2],
        said,
        cr: m[4],
        title: rest.length > 100 ? `${rest.slice(0, 100).replace(/\s+\S*$/, '')}…` : rest,
        description: said,
        severity: tag ? tag[1].toLowerCase() : 'medium',
        type: kind === 'findings' && /bug/i.test(section) ? 'bug' : 'improvement',
        source: kind === 'requests' ? `request — ${date ? `${date[1]} · ` : ''}${where}` : `survey — ${where}`,
        nodes: [...new Set(said.match(new RegExp(`\\b${ID}-[0-9]+\\b`, 'g')) ?? [])]
      })
    })
    if (items.length) files.push({ path, text, lines, items })
  }
  if (refused.length) {
    say('some backlog lines cannot become an issue — nothing was written; fix these by hand, then re-run:')
    for (const r of refused) say(`  ${r}`)
    return 2
  }
  const total = files.reduce((n, f) => n + f.items.length, 0)
  if (total === 0) {
    say(`nothing to convert — no unchecked item is left in ${legacy.map(([, p]) => rel(p)).join(' · ')}; the backlog is the issue files under ${P.issuesDir}/`)
    return 0
  }

  // Render for a set of ids, then prove it. Proved once on placeholders before any id is
  // issued (a refusal burns nothing), and again on the real ids before anything is written.
  const render = ids => {
    let k = 0
    return files.map(f => {
      const lines = [...f.lines]
      const issues = f.items.map(it => {
        const id = ids[k++]
        lines[it.i] = `${it.i === 0 && f.lines[0].startsWith('﻿') ? '﻿' : ''}${it.head}[x]${it.gap}${it.said} → ${id}${it.cr}`
        return { id, it, text: issueText(it) }
      })
      return { path: f.path, before: f, text: lines.join('\n'), issues }
    })
  }
  const proof = out => out.every(o => {
    const now = o.text.split('\n')
    if (now.length !== o.before.lines.length) return false
    const changed = new Set(o.issues.map(x => x.it.i))
    if (!now.every((l, i) => changed.has(i) ? l.endsWith(`${o.before.items.find(it => it.i === i).said} → ${o.issues.find(x => x.it.i === i).id}${o.before.items.find(it => it.i === i).cr}`) : l === o.before.lines[i])) return false
    if (now.some(l => /^(﻿)?[ \t]*- \[ \]/.test(l))) return false
    return o.issues.every(({ it, text }) =>
      issueSection(text, 'Status', true) === 'Open' && issueSection(text, 'Severity') === it.severity &&
      issueSection(text, 'Type') === it.type && issueSection(text, 'Source') === it.source &&
      issueSection(text, 'Description') === it.said && text.startsWith(`# ${it.title}\n`))
  })
  if (!proof(render(Array.from({ length: total }, (_, n) => `ISSUE-0${n}`)))) {
    say('the conversion would not keep every backlog line as it was, with only its box ticked and its issue named — nothing was written')
    return 2
  }
  const got = allocateIssueIds(P, total)
  if (got.refused) { say(`cannot issue ids — ${got.refused}; nothing was written`); return 2 }
  const out = render(got.ids)
  if (!proof(out)) { say('the conversion did not prove out on the issued ids — nothing was written'); return 2 }
  const taken = out.flatMap(o => o.issues).map(x => `${P.issuesDir}/${x.id}.md`).filter(p => P.read(p) !== null)
  if (taken.length) { say(`already present: ${taken.join(' · ')} — another writer took these ids; nothing was written (re-run)`); return 2 }

  const seals = sealsBefore(P)
  mkdirSync(P.issuesDir, { recursive: true })
  for (const o of out) {
    for (const x of o.issues) {
      if (createIssueFile(`${P.issuesDir}/${x.id}.md`, x.text) === 'exists') {
        say(`${P.issuesDir}/${x.id}.md appeared while converting — stopped before rewriting ${o.path}; the issue files written so far stay (the old lines are still unchecked: delete those issues, then re-run)`)
        return 2
      }
    }
  }
  for (const o of out) writeAtomic(o.path, o.text)
  P.forget()
  const repinned = repinSeals(seals)
  say(`converted ${total} backlog item(s) into issues under ${P.issuesDir}/:`)
  for (const o of out) say(`  ${o.path}: ${o.issues.map(x => x.id).join(' · ')}`)
  say('each old line now reads `- [x] … → ISSUE-N` — the old files stay as closed history')
  sayRepinned(P, repinned, 'in its new form')
  say(`commit them as one change, apart from any step: migrate: backlog moved to ${rel(P.issuesDir)}/`)
  return 0
}

// ===================== migrate packages =====================
// The node model ends here: a node keeps its spec and a record status the packages give it,
// and a package is the only unit of work. What an older project holds of the node model, and
// where each goes:
//   spec status        done → built; sketch · draft · approved → planned (the status line
//                      only — every other byte of the spec stays)
//   packages.yaml      each closed or dropped entry → <paths.packages>/WP-N.md, same id, its
//                      model, nodes and times, stage main, one work per node; then the
//                      ledger goes
//   followups          each item of a node or tree gate record → an issue (the code path
//                      `issue add` writes), Source `review — <record>`; then the key leaves
//                      that record — the record stays as history, the backlog stops counting it
//   waits · candidates an entry only unbuilt work can settle (a wait on a spec not built, a
//                      candidate whose origin has not landed) → one issue per spec holding
//                      them, Source `review — <ledger>`; a ledger with nothing left goes
// What the old runtime can still settle, and the package model has no place for, is refused,
// never guessed: a node mid-cycle (implemented · reviewed · fixed), a wait on a built spec, an
// armed candidate, an open ledger package, unchecked legacy backlog items.
// Everything is proved over what would be written before a
// byte is, the way `migrate issues` does — a refusal writes nothing and burns no id.
const LEGACY_RECORD = { done: 'built', sketch: 'planned', draft: 'planned', approved: 'planned' }
const IN_FLIGHT = ['implemented', 'reviewed', 'fixed']
const RECORDS = ['planned', 'in-progress', 'built']
// A followup's category decides the issue it becomes: the five must-fix classes were real
// defects parked for a contract change, the two record classes worked only on a pick.
// Pre-0.13 items carry a severity instead; an unclassified one is an improvement to look at.
const BY_CATEGORY = {
  crash: ['bug', 'high'],
  'requirement-unmet': ['bug', 'high'],
  'normal-use-bug': ['bug', 'high'],
  'easy-abuse': ['bug', 'high'],
  'security-hole': ['bug', 'critical'],
  'harmless-bug': ['bug', 'low'],
  improvement: ['improvement', 'low']
}
const BY_SEVERITY = { critical: ['bug', 'high'], 'should-fix': ['bug', 'medium'], 'nice-to-have': ['improvement', 'low'] }
const ISO_TS = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?Z$/
// The legacy ledgers' own unquoting: single quotes doubled inside, double quotes escaped.
const bare = s => {
  const t = String(s ?? '').trim()
  if (t.length >= 2 && t.startsWith("'") && t.endsWith("'")) return t.slice(1, -1).replace(/''/g, "'")
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) return t.slice(1, -1).replace(/\\(["\\])/g, '$1')
  return t
}
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k)

function migratePackages (P) {
  const rel = p => p.slice(P.root.length + 1)
  const ledger = name => `${P.root}/.grovespec/${name}.yaml`
  const [pkgLedger, waitLedger, candLedger] = ['packages', 'waits', 'candidates'].map(ledger)
  const stop = refusal(P, {
    nothing: 'nothing was migrated',
    covers: 'migrating onto packages now',
    files: 'the spec files and the records',
    dirtyAt: 'to the spec files, the packages, the issues, the gate records, the legacy ledgers or the config',
    scope: [`${rel(P.specsDir)}/`, `${rel(P.packagesDir)}/`, `${rel(P.issuesDir)}/`, `${rel(P.reviewDir)}/`,
      rel(pkgLedger), rel(waitLedger), rel(candLedger), rel(P.configPath)]
  })
  if (stop !== null) return stop
  // Format 1 → 2 only: a project already past it (2) keeps its stamp.
  const fromV = topValue(P.configText, 'version')
  const stamp = P.configText === '' || (fromV !== '' && fromV !== '1') ? null : stampFormat(P.configText, '2')
  if (stamp !== null && !stampProof(P.configText, stamp, '2')) {
    say(`the format stamp would not read back as version: 2 — nothing was migrated; set it in ${rel(P.configPath)} by hand, then re-run`)
    return 2
  }

  const refused = []

  // ---- the spec statuses ----
  const was = new Map()                                    // SPEC-N → its status before
  const tasks = []
  for (const f of P.specFiles()) {
    const tid = P.tidOf(f)
    const text = P.read(f) ?? ''
    const v = fmValue(text, 'status')
    was.set(tid, v)
    if (RECORDS.includes(v)) continue
    if (IN_FLIGHT.includes(v)) {
      refused.push(`${tid} is ${v} — a node mid-cycle has no place in the package model; finish that cycle to done ${settleOld}, or reopen it to draft there (grovespec reopen ${tid} draft), then re-run`)
      continue
    }
    if (!own(LEGACY_RECORD, v)) {
      refused.push(`${tid} has status '${v}' — neither an old status (sketch · draft · approved · implemented · reviewed · fixed · done) nor a record status; set the one it had by hand, then re-run`)
      continue
    }
    tasks.push({ f, tid, text, from: v, to: LEGACY_RECORD[v] })
  }
  const doneBefore = t => was.get(t) === 'done' || was.get(t) === 'built'

  // ---- the wait and candidate ledgers ----
  // An entry the old runtime can settle now refuses: a wait on a built spec is answered there, a
  // candidate whose origin is done is judged there. One that only unbuilt work can settle — a wait
  // on a spec not built yet, a candidate whose origin has not landed — has no settling there short
  // of building that work under the old model, and the package model keeps neither ledger: it
  // becomes an issue the next plan reads, one per spec that holds the question, its entries quoted
  // whole. A ledger left with nothing to settle goes.
  const carried = []                                       // { ledger, entries, issue }
  const byFrom = es => es.reduce((m, e) => m.set(e.from, [...(m.get(e.from) ?? []), e]), new Map())
  let dropWaits = false
  const wt = P.read(waitLedger)
  if (wt !== null) {
    if (!/^waits[ \t]*:/m.test(wt)) refused.push(`${rel(waitLedger)} has no top-level 'waits:' list — it cannot be read; repair it ${settleOld}, or delete it if it holds nothing, then re-run`)
    else {
      const live = listItems(wt, 'waits').map((it, i) => ({ it, n: i + 1, from: bare(itemValue(it, 'from')), to: bare(itemValue(it, 'to')), need: bare(itemValue(it, 'need')), resolved: bare(itemValue(it, 'resolved')) }))
        .filter(e => e.resolved === '')
      const due = live.filter(e => doneBefore(e.to))
      for (const e of due) refused.push(`${rel(waitLedger)} entry ${e.n}: ${e.from || '?'} waits on ${e.to}${e.need ? ` (${e.need})` : ''} — ${e.to} is built, so it can be answered now; settle it ${settleOld}: grovespec wait resolve ${e.from || '<spec>'} ${e.to} "<answer>"; then re-run`)
      for (const [from, es] of byFrom(live.filter(e => !doneBefore(e.to)))) {
        const on = [...new Set(es.map(e => e.to || '?'))]
        carried.push({ ledger: waitLedger, entries: es.length, issue: carriedIssue({
          title: `${from || '?'} waits on ${on.join(' · ')}`,
          said: `Unresolved in the wait ledger (${rel(waitLedger)}) before work packages: ${from || 'a spec'} waits on what ${on.join(' · ')} will settle, none of it built yet, so nothing could answer it; moved here by grovespec migrate packages. Plan ${from || 'it'} after the work it waits on.`,
          source: `review — ${rel(waitLedger)}`,
          nodes: [...new Set([from, ...on].filter(isNodeId))],
          items: es.map(e => e.it)
        }) })
      }
      dropWaits = due.length === 0
    }
  }
  let dropCands = false
  const ct = P.read(candLedger)
  if (ct !== null) {
    const top = ct.match(/^candidates[ \t]*:(.*)$/m)
    if (top === null || !/^[ \t]*(\[\][ \t]*)?(#.*)?$/.test(top[1])) refused.push(`${rel(candLedger)} has no readable top-level 'candidates:' list — repair it ${settleOld}, or delete it if it holds nothing, then re-run`)
    else {
      const open = listItems(ct, 'candidates').map(it => ({ it, node: bare(itemValue(it, 'node')), from: bare(itemValue(it, 'from')), closed: bare(itemValue(it, 'closed')) }))
        .filter(e => e.closed === '')
      const armed = open.filter(e => doneBefore(e.from))
      for (const e of armed) refused.push(`${rel(candLedger)}: ${e.node || '?'} is an open candidate of ${e.from}'s contract change (armed — its origin is done, the recheck is due); judge it (grovespec-recheck) ${settleOld}, then re-run`)
      for (const [from, es] of byFrom(open.filter(e => !doneBefore(e.from)))) {
        const these = [...new Set(es.map(e => e.node || '?'))]
        carried.push({ ledger: candLedger, entries: es.length, issue: carriedIssue({
          title: `When ${from || 'its origin'} is built, recheck the ${these.length} spec(s) its contract change may touch`,
          said: `Waiting in the recheck ledger (${rel(candLedger)}) before work packages: ${from || 'the origin'}'s contract change had not landed, so these specs could not be judged against it yet; moved here by grovespec migrate packages. When ${from || 'it'} is built, check that each still holds: ${these.join(' · ')}.`,
          source: `review — ${rel(candLedger)}`,
          nodes: [...new Set([from, ...these].filter(isNodeId))],
          items: es.map(e => e.it)
        }) })
      }
      dropCands = armed.length === 0
    }
  }

  // ---- the legacy package ledger: closed and dropped entries become package files ----
  const legacy = []
  const pt = P.read(pkgLedger)
  if (pt !== null) {
    if (!/^packages[ \t]*:/m.test(pt)) refused.push(`${rel(pkgLedger)} has no top-level 'packages:' list — it cannot be read; repair it ${settleOld}, then re-run`)
    const seen = new Set()
    listItems(pt, 'packages').forEach((it, i) => {
      const p = {
        id: bare(itemValue(it, 'id')),
        model: bare(itemValue(it, 'model')),
        nodes: bare(itemValue(it, 'nodes')).replace(/^\[|\]$/g, '').split(/[\s,]+/).filter(Boolean),
        declared: bare(itemValue(it, 'declared')),
        dropped: bare(itemValue(it, 'dropped')),
        closed: bare(itemValue(it, 'closed'))
      }
      const at = `${rel(pkgLedger)} entry ${i + 1}`
      const bad = []
      if (!PACKAGE_ID.test(p.id)) bad.push(`'id' is not a WP-N id`)
      else if (seen.has(p.id)) bad.push(`${p.id} appears twice`)
      seen.add(p.id)
      if (p.model === '') bad.push(`'model' is empty`)
      if (p.nodes.length === 0 || p.nodes.some(t => !isNodeId(t))) bad.push(`'nodes' is not a list of ${ID} ids`)
      if (!ISO_TS.test(p.declared)) bad.push(`'declared' is not an ISO-8601 UTC timestamp`)
      for (const k of ['dropped', 'closed']) if (p[k] !== '' && !ISO_TS.test(p[k])) bad.push(`'${k}' is neither empty nor an ISO-8601 UTC timestamp`)
      if (bad.length) { refused.push(`${at} cannot be read — ${bad.join(' · ')}; repair it by hand, then re-run`); return }
      const left = p.nodes.filter(t => !doneBefore(t))
      if (p.dropped === '' && p.closed === '' && left.length) {
        refused.push(`${rel(pkgLedger)}: ${p.id} is open — ${left.map(t => `${t} (${was.get(t) || 'gone'})`).join(' · ')} not done; finish it ${settleOld}, or put it down there (grovespec package drop ${p.id}), then re-run`)
        return
      }
      if (P.read(packagePath(P, p.id)) !== null) { refused.push(`${rel(pkgLedger)}: ${p.id} — and ${rel(packagePath(P, p.id))} already exists; one id cannot name two packages — rename the file's package (a new id: grovespec package add), then re-run`); return }
      p.status = p.dropped !== '' ? 'dropped' : 'closed'
      legacy.push(p)
    })
  }

  // ---- the legacy backlog files go first, through their own migration ----
  for (const path of [P.findingsPath, P.restructuringPath, P.requestsPath]) {
    const n = P.backlogItemCount(path)
    if (n) refused.push(`${rel(path)} holds ${n} unchecked item(s) — run grovespec migrate issues first and commit it on its own, then re-run`)
  }

  // ---- the followups: every item a node or tree gate record parks (allFollowups' reader) ----
  const records = []
  for (const f of P.reviewFiles()) {
    const base = f.slice(f.lastIndexOf('/') + 1)
    const m = new RegExp(`^(${ID}-[0-9]+)\\.(verify|review)\\.yaml$`).exec(base)
    if (m === null && base !== 'tree.verify.yaml') continue
    const text = P.read(f) ?? ''
    const items = listItems(text, 'followups')
    if (!items.length) continue
    const cut = withoutFollowups(text)
    if (cut === null) { refused.push(`${rel(f)}: its followups block cannot be cut out cleanly (a line inside it at the first column) — move its items to issues by hand (grovespec issue add), delete the key, then re-run`); continue }
    const who = m ? m[1] : 'the tree'
    const lane = m ? (m[2] === 'verify' ? 'spec' : 'result') : 'tree'
    records.push({
      f,
      text,
      cut,
      items: items.map(it => followupIssue(it, { who, lane, source: `review — ${rel(f)}`, nodes: m ? [m[1]] : [...new Set(it.match(new RegExp(`\\b${ID}-[0-9]+\\b`, 'g')) ?? [])] }))
    })
  }

  if (refused.length) {
    say('cannot migrate onto packages yet — nothing was migrated; settle each of these first:')
    for (const r of refused) say(`  ${r}`)
    return 2
  }
  const followupCount = records.reduce((n, r) => n + r.items.length, 0)
  const total = followupCount + carried.length
  if (!tasks.length && pt === null && wt === null && ct === null && total === 0) {
    if (stamp === null) {
      say('nothing to migrate — every spec carries a record status (planned · in-progress · built), no legacy package, wait or candidate ledger is left, and no gate record holds followups')
      return 0
    }
    const seals = sealsBefore(P)
    writeAtomic(P.configPath, stamp)
    P.forget()
    const repinned = repinSeals(seals)
    say(`nothing to move — every spec carries a record status and no legacy ledger or followup is left; ${rel(P.configPath)} now reads version: 2 (format 2, GroveSpec 1.0)`)
    sayRepinned(P, repinned, 'in its new form')
    say('commit it as one change, apart from any step: migrate: format 2 (GroveSpec 1.0) — then grovespec migrate specs')
    return 0
  }

  // ---- render, then prove — on placeholders before any id is issued, then on the real ids ----
  const taskOut = tasks.map(t => ({ ...t, out: retagStatus(t.text, t.to) }))
  const taskProof = taskOut.every(t => {
    if (t.out === null) return false
    const a = t.text.split('\n')
    const b = t.out.split('\n')
    return a.length === b.length && a.filter((l, i) => l !== b[i]).length === 1 && fmValue(t.out, 'status') === t.to
  })
  if (!taskProof) {
    const bad = taskOut.filter(t => t.out === null).map(t => t.tid)
    say(`the status line of ${bad.length ? bad.join(' · ') : 'a spec'} cannot be rewritten alone (no frontmatter status line) — nothing was migrated; fix it by hand, then re-run`)
    return 2
  }
  const pkgOut = legacy.map(p => ({ p, path: packagePath(P, p.id), text: legacyPackageText(P, p, doneBefore) }))
  const pkgProof = pkgOut.every(({ p, text }) =>
    fmValue(text, 'id') === p.id && fmValue(text, 'status') === p.status && fmValue(text, 'model') === p.model &&
    flowList(fmValue(text, 'nodes')).join(' ') === p.nodes.join(' ') && fmValue(text, 'opened') === p.declared &&
    fmValue(text, 'closed') === (p.dropped || p.closed))
  // A record loses its followups and nothing else: every other top-level field reads the same.
  const topKeys = t => splitLines(t).map(l => /^([A-Za-z_][A-Za-z0-9_-]*)[ \t]*:/.exec(l)?.[1]).filter(k => k && k !== 'followups')
  const recProof = records.every(r => listItems(r.cut, 'followups').length === 0 && !/^followups[ \t]*:/m.test(r.cut) &&
    topKeys(r.text).join(' ') === topKeys(r.cut).join(' ') && topKeys(r.text).every(k => topValue(r.cut, k) === topValue(r.text, k)))
  const render = ids => [...records.flatMap(r => r.items), ...carried.map(c => c.issue)]
    .map((x, k) => ({ id: ids[k], x, text: issueText(x) }))
  const proof = issues => issues.every(({ x, text }) =>
    issueSection(text, 'Status', true) === 'Open' && issueSection(text, 'Type') === x.type &&
    issueSection(text, 'Severity') === x.severity && issueSection(text, 'Source') === x.source &&
    issueSection(text, 'Nodes') === x.nodes.join(' · ') && text.startsWith(`# ${x.title}\n`) &&
    x.verbatim.every(l => text.includes(`\n${l}\n`)))
  if (!pkgProof || !recProof || !proof(render(Array.from({ length: total }, (_, n) => `ISSUE-0${n}`)))) {
    say('the migration would not read back as written (a package file, a record without its followups, or an issue that keeps its item) — nothing was migrated')
    return 2
  }
  let issues = []
  if (total) {
    const got = allocateIssueIds(P, total)
    if (got.refused) { say(`cannot issue ids — ${got.refused}; nothing was migrated`); return 2 }
    issues = render(got.ids)
    if (!proof(issues)) { say('the migration did not prove out on the issued ids — nothing was migrated'); return 2 }
    const taken = issues.map(x => `${P.issuesDir}/${x.id}.md`).filter(p => P.read(p) !== null)
    if (taken.length) { say(`already present: ${taken.join(' · ')} — another writer took these ids; nothing was migrated (re-run)`); return 2 }
  }

  // ---- write: the issues, then the records they leave, the package files, the specs, the ledgers ----
  const seals = sealsBefore(P)
  if (issues.length) mkdirSync(P.issuesDir, { recursive: true })
  for (const x of issues) {
    if (createIssueFile(`${P.issuesDir}/${x.id}.md`, x.text) === 'exists') {
      say(`${P.issuesDir}/${x.id}.md appeared while migrating — stopped before any record, package or spec was rewritten; the issue files written so far stay (delete them, then re-run)`)
      return 2
    }
  }
  for (const r of records) writeAtomic(r.f, r.cut)
  if (pkgOut.length) mkdirSync(P.packagesDir, { recursive: true })
  for (const o of pkgOut) writeAtomic(o.path, o.text)
  for (const t of taskOut) writeAtomic(t.f, t.out)
  if (pt !== null) rmSync(pkgLedger, { force: true })
  if (dropWaits) rmSync(waitLedger, { force: true })
  if (dropCands) rmSync(candLedger, { force: true })
  if (stamp !== null) writeAtomic(P.configPath, stamp)
  P.forget()
  const repinned = repinSeals(seals)

  say('migrated onto packages (GroveSpec v0.32.0):')
  for (const [from, label] of [['done', 'done → built'], ['approved', 'approved → planned'], ['draft', 'draft → planned'], ['sketch', 'sketch → planned']]) {
    const these = taskOut.filter(t => t.from === from).map(t => t.tid)
    if (these.length) say(`  spec status ${label}: ${these.join(' · ')}`)
  }
  if (pt !== null) say(`  ${rel(pkgLedger)} → ${legacy.length ? legacy.map(p => `${rel(packagePath(P, p.id))} (${p.status})`).join(' · ') : 'no entries'}; the ledger is removed`)
  if (followupCount) {
    say(`  followups → ${followupCount} issue(s) under ${rel(P.issuesDir)}/; the key is removed from each record, which stays as history:`)
    let k = 0
    for (const r of records) say(`    ${rel(r.f)}: ${r.items.map(() => issues[k++].id).join(' · ')}`)
  }
  for (const [ledger, what] of [[waitLedger, 'unresolved wait(s) on specs not built yet'], [candLedger, 'candidate(s) whose origin has not landed']]) {
    const these = carried.map((c, i) => ({ ...c, id: issues[followupCount + i].id })).filter(c => c.ledger === ledger)
    if (these.length) say(`  ${rel(ledger)}: ${these.reduce((n, c) => n + c.entries, 0)} ${what} → ${these.length} issue(s), one per spec that holds them: ${these.map(c => c.id).join(' · ')}`)
  }
  const gone = [[dropWaits, waitLedger, 'wait resolved'], [dropCands, candLedger, 'candidate closed']].filter(([d]) => d)
  if (gone.length) say(`  removed: ${gone.map(([, p, done]) => `${rel(p)} (every ${done}${carried.some(c => c.ledger === p) ? ' or carried to an issue' : ''})`).join(' · ')}`)
  if (stamp !== null) say(`  ${rel(P.configPath)}: version: 2 (format 2, GroveSpec 1.0)`)
  sayRepinned(P, repinned, 'in its new form')
  if (P.read(P.treeYamlPath()) === null && P.specFiles().some(f => P.fm(f, 'status') === 'planned')) {
    say('note: planned nodes and no tree record — the decomposition gate is armed before any package starts (grovespec next names it)')
  }
  say(`commit them as one change, apart from any step: ${stamp !== null ? 'migrate: onto packages, format 2 (GroveSpec 1.0)' : 'migrate: onto packages (GroveSpec v0.32.0)'}${stamp !== null ? ' — then grovespec migrate specs' : ''}`)
  return 0
}

// ---- migrate specs (TASK-N → SPEC-N, within format 2) ----
// The tree has been a spec tree since v0.32.0, and its nodes still wore the old name: a file
// tasks/TASK-3.md under a heading that says "spec". The move renames, and changes nothing a
// node says: the number stays (git history's `TASK-N:` commits keep naming the same node —
// every reader of history takes both prefixes), only the prefix and the directory change.
// Every text this project owns that names a node is rewritten; the frozen intent records
// (paths.ref) are quotes and stay as written, and the gate records are history — except that a
// package record's node ids are rewritten (validate holds its `nodes` to the package file's),
// and the tree record, whose digests bind the node ids: each one that matched before the move is
// re-pinned to the same tree under its new names, and one that did not is left mismatched.
// Refused while a package is open: its cycle reads the members' files across the move.
const NODE_TOKEN = /\bTASK-([0-9]+)\b/g
function migrateSpecs (P) {
  const rel = p => p.slice(P.root.length + 1)
  const v = topValue(P.configText, 'version')
  if (P.configText === '') { say('no .grovespec/config.yaml — nothing to migrate (grovespec-init writes a format-2 project)'); return 2 }
  if (v === FORMAT && !P.legacyIds) { say(`nothing to move — ${rel(P.configPath)} reads version: ${FORMAT} and the nodes are already SPEC-N under paths.specs`); return 0 }
  if (v !== FORMAT) {
    say(`${rel(P.configPath)} reads ${v === '' ? 'no version: line' : `version '${v}'`} — format 1; move it to format 2 first (grovespec migrate changelog · issues · packages, each committed on its own), then run this; nothing was moved`)
    return 2
  }
  const backlogs = [P.findingsPath, P.restructuringPath, P.requestsPath]
  const stop = refusal(P, {
    nothing: 'nothing was moved',
    covers: 'renaming the nodes now',
    files: 'the node files and the records naming them',
    dirtyAt: 'to the node files, the tree, the brief, the conventions, the packages, the issues, the gate records or the config',
    scope: [`${rel(P.specsDir)}/`, rel(P.treePath), rel(P.briefPath), rel(P.convPath), `${rel(P.packagesDir)}/`,
      `${rel(P.issuesDir)}/`, `${rel(P.reviewDir)}/`, rel(P.configPath), ...backlogs.map(rel)]
  })
  if (stop !== null) return stop
  const open = packageState(P).packages.filter(p => p.live)
  if (open.length) {
    say(`${open.map(p => `${p.id} (${p.status})`).join(' · ')} is open — its cycle reads its members' files and commits across the rename; close it (review → approve) or drop it, then migrate; nothing was moved`)
    return 2
  }

  // The new directory: paths.tasks' last segment `tasks` becomes `specs` (the default
  // docs/tasks/ → docs/specs/); any other name keeps its directory, only the key moves.
  const oldRel = rel(P.specsDir)
  const newRel = oldRel === 'tasks' || oldRel.endsWith('/tasks') ? `${oldRel.slice(0, -5)}specs` : oldRel
  const newDir = `${P.root}/${newRel}`
  if (newRel !== oldRel && existsSync(newDir)) {
    say(`${newRel}/ already exists — the specs would move into a directory that holds something else; move it aside, then migrate; nothing was moved`)
    return 2
  }

  // A path to a node file names its directory too: `docs/tasks/TASK-14.md` in an issue's
  // where: or a Change Log has to land as `docs/specs/SPEC-14.md` — the token alone made it
  // `docs/tasks/SPEC-14.md`, a path no checkout holds (six repos moved 2026-12-27). So the old
  // directory, as a whole path (not a longer name that merely starts with it), is renamed in
  // the same files the tokens are. A one-segment directory (`paths.tasks: tasks/`) is a common
  // word as well — "the tasks are many" must stay — so there only its path form (`tasks/…`) moves.
  const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const OLD_DIR = newRel === oldRel ? null
    : new RegExp(`(?<![\\w.-])${esc(oldRel)}${oldRel.includes('/') ? '(?![\\w.-])' : '(?=/)'}`, 'g')

  // Every rewrite decided in memory first; a file the rewrite cannot read stops the run.
  const writes = []                                  // [path after the move, text]
  const rewrite = (file, after) => {
    const text = P.read(file)
    if (text === null) return
    let out = text.replace(NODE_TOKEN, 'SPEC-$1')
    if (OLD_DIR !== null) out = out.replace(OLD_DIR, newRel)
    if (out !== text || after !== file) writes.push([after, out, file])
  }
  const moved = f => `${newDir}${f.slice(P.specsDir.length)}`.replace(/\/TASK-([0-9]+)\.md$/, '/SPEC-$1.md')
  const specs = P.specFiles()
  const logs = P.changelogFiles()
  for (const f of [...specs, ...logs]) rewrite(f, moved(f))
  for (const f of [P.treePath, P.briefPath, P.convPath, ...backlogs]) rewrite(f, f)
  let pk = []; try { pk = readdirSync(P.packagesDir).filter(n => PACKAGE_ID.test(n.replace(/\.md$/, '')) && n.endsWith('.md')) } catch {}
  for (const n of pk) rewrite(`${P.packagesDir}/${n}`, `${P.packagesDir}/${n}`)
  for (const f of P.issueFiles()) rewrite(f, f)
  let rv = []; try { rv = readdirSync(P.reviewDir).filter(n => /^WP-[0-9]+\.review\.yaml$/.test(n)) } catch {}
  for (const n of rv) rewrite(`${P.reviewDir}/${n}`, `${P.reviewDir}/${n}`)
  const taken = writes.filter(([to, , from]) => to !== from && writes.every(([, , f]) => f !== to) && existsSync(to))
  if (taken.length) { say(`${taken.map(([to]) => rel(to)).join(' · ')} already exists — nothing was moved`); return 2 }

  // The config: paths.tasks → paths.specs (value, spacing and comment kept). The stamp already
  // reads version: 2 — migrate packages wrote it, or a pre-release 1.0 install did.
  const cfgOut = renameTasksKey(P.configText, oldRel === newRel ? null : newRel)
  if (cfgOut === null) {
    say(`the config could not be rewritten in place (paths.tasks → paths.specs) — nothing was moved; set it in ${rel(P.configPath)} by hand, then re-run`)
    return 2
  }

  const seals = sealsBefore(P)

  // Write. The directory moves whole (whatever else lives in it goes along), then each file
  // lands at its new name with its new text, and the old name goes.
  if (newRel !== oldRel && existsSync(P.specsDir)) {
    mkdirSync(newDir.slice(0, newDir.lastIndexOf('/')), { recursive: true })
    renameSync(P.specsDir, newDir)
  }
  const inNew = f => (f.startsWith(`${P.specsDir}/`) ? `${newDir}${f.slice(P.specsDir.length)}` : f)
  for (const [to, text, from] of writes) {
    writeAtomic(to, text)
    if (inNew(from) !== to) rmSync(inNew(from), { force: true })
  }
  if (cfgOut !== P.configText) writeAtomic(P.configPath, cfgOut)

  const repinned = repinSeals(seals)

  say(`moved ${specs.length} node(s) to SPEC-N under ${newRel}/${logs.length ? ` (and ${logs.length} Change Log file(s))` : ''} — every number kept, so the TASK-N: commits in history still name the same node:`)
  const named = writes.filter(([to, , from]) => to === from).map(([f]) => rel(f))
  if (named.length) say(`  references rewritten in: ${named.join(' · ')}`)
  if (cfgOut !== P.configText) say(`  ${rel(P.configPath)}: ${oldRel === newRel ? 'paths.tasks → paths.specs' : `paths.specs: ${newRel}/`}`)
  sayRepinned(P, repinned, 'under the new names')
  say('commit them as one change, apart from any step: migrate: nodes are specs (GroveSpec 1.0)')
  return 0
}

// ---- the tree record's seals across a step ----
// A step changes how the project is written, never what the tree gate reviewed: a status renamed
// (draft → planned moves a node into the whole-text evidence), a Change Log or a backlog moved, a
// node renamed. So each seal that held before the step is re-pinned to the tree as the step left
// it; one that did not hold stays as it was, for the gate to answer. Without this a pending tree
// cycle came out of the migration with a stale seal that pin, reopen and approve all refuse.
function sealsBefore (P) {                               // before the step writes; null = no record
  const rec = P.read(P.treeYamlPath())
  return rec === null ? null : treeSeals(P, rec)
}
function repinSeals (before) {                           // after it wrote; the keys re-pinned
  if (before === null) return []
  const Q = new Project()                                // the config may have moved (stamp · paths)
  const rec = Q.read(Q.treeYamlPath())                   // as the step left it (packages cuts followups)
  if (rec === null) return []
  const after = treeSeals(Q, rec)
  const keys = []
  let out = rec
  for (const [key, was] of Object.entries(before)) {
    const stored = topValue(rec, key)
    if (stored === '' || was === null || stored !== was || after[key] === null || after[key] === stored) continue
    out = out.replace(new RegExp(`^(${key}[ \\t]*:[ \\t]*)["']?${stored}["']?`, 'm'), `$1${after[key]}`)
    keys.push(key)
  }
  if (out !== rec) writeAtomic(Q.treeYamlPath(), out)
  return keys
}
function sayRepinned (P, keys, how) {
  if (keys.length) say(`  ${P.treeYamlPath().slice(P.root.length + 1)}: ${keys.join(' · ')} re-pinned to the same tree ${how}`)
}

// The tree record's digests over the current files — null for one that cannot be computed.
function treeSeals (P, rec) {
  const at = f => { try { return f() } catch { return null } }
  const mode = topValue(rec, 'tree_evidence_mode')
  return {
    tree_digest: at(() => treeDigest(P.treeText())),
    source_scope_digest: at(() => sourceScopeDigest(P)),
    tree_evidence_digest: mode === '' ? null : at(() => treeEvidenceDigest(P, mode))
  }
}

// `tasks:` under the top-level `paths:` block renamed `specs:`, its value moved to `to` (null:
// kept). No such key (the default) = nothing to rename. null when the block reads ambiguously.
function renameTasksKey (text, to) {
  const lines = text.split('\n')
  const top = lines.findIndex(l => /^paths[ \t]*:[ \t]*(?:#.*)?\r?$/.test(l))
  if (top < 0) return text
  let hits = 0
  for (let i = top + 1; i < lines.length; i++) {
    if (/^[^ \t#\r\n]/.test(lines[i])) break
    const m = /^([ \t]+)tasks([ \t]*:[ \t]*)(["']?)([^"'#\r]*?)(["']?)([ \t]*(?:#.*)?)(\r?)$/.exec(lines[i])
    if (!m) continue
    hits++
    const value = to === null ? m[4] : `${to}${m[4].endsWith('/') ? '/' : ''}`
    lines[i] = `${m[1]}specs${m[2]}${m[3]}${value}${m[5]}${m[6]}${m[7]}`
  }
  return hits > 1 ? null : lines.join('\n')
}

// ---- the format stamp ----
// The last move out of format 1 writes the stamp too (packages: 2): the top-level `version:` line's value
// rewritten in place (its key, spacing, a trailing comment and the line end kept), or — a
// pre-versioning install, no such line — one `version: N` line put before the first
// top-level key. Every other byte stays, a BOM included. null = the stamp already reads N.
function stampFormat (text, to) {
  if (topValue(text, 'version') === to) return null
  const bom = text.charCodeAt(0) === 0xFEFF ? '\uFEFF' : ''
  const lines = (bom ? text.slice(1) : text).split('\n')
  const at = lines.findIndex(l => /^version[ \t\v\f\r]*:/.test(l))
  if (at >= 0) {
    lines[at] = lines[at].replace(/^(version[ \t\v\f\r]*:)([ \t]*)[^ \t#\r]*/, (_, k, sp) => `${k}${sp || ' '}${to}`)
  } else {
    const eol = lines[0].endsWith('\r') ? '\r' : ''
    let key = lines.findIndex(l => /^[A-Za-z_][A-Za-z0-9_-]*[ \t\v\f\r]*:/.test(l))
    if (key < 0) key = lines[lines.length - 1] === '' ? lines.length - 1 : lines.length
    lines.splice(key, 0, `version: ${to}${eol}`)
  }
  return bom + lines.join('\n')
}
// Read back: the stamp reads N, once, and it is the one line that changed or was added.
function stampProof (before, after, to) {
  if (topValue(after, 'version') !== to || duplicateTopKeys(after).includes('version')) return false
  const a = splitLines(before)
  const b = splitLines(after)
  if (b.length === a.length) return a.filter((l, i) => l !== b[i]).length === 1
  const k = b.indexOf(`version: ${to}`)
  return b.length === a.length + 1 && k >= 0 && [...b.slice(0, k), ...b.slice(k + 1)].join('\n') === a.join('\n')
}

// The status line rewritten in place — its key, spacing, quotes and any trailing comment
// kept — and nothing else. null when the frontmatter has no status line to rewrite.
function retagStatus (text, value) {
  const lines = text.split('\n')
  const fence = l => /^---[ \t]*\r?$/.test(l)
  let i = lines[0] !== undefined && fence(lines[0].replace(/^\uFEFF/, '')) ? 1 : -1
  if (i === -1) return null
  for (; i < lines.length && !fence(lines[i]); i++) {
    const m = /^(status[ \t]*:[ \t]*)(["']?)([A-Za-z-]+)(["']?)(.*)(\r?)$/.exec(lines[i])
    if (m) { lines[i] = `${m[1]}${m[2]}${value}${m[4]}${m[5]}${m[6]}`; return lines.join('\n') }
  }
  return null
}

// The record without its `followups:` block — the key line and every indented or blank line
// under it, up to the next top-level line; one blank line closes the gap it leaves. null when
// the block cannot be told apart (nothing follows the key it could own).
function withoutFollowups (text) {
  const lines = text.split('\n')
  const at = lines.findIndex(l => /^followups[ \t]*:/.test(l))
  if (at === -1) return null
  let end = at + 1
  let last = at
  for (; end < lines.length; end++) {
    const l = lines[end].replace(/\r$/, '')
    if (l.trim() === '') continue
    if (!/^[ \t]/.test(l)) break
    last = end
  }
  if (last === at) return null
  const blank = i => i >= 0 && i < lines.length && lines[i].replace(/\r$/, '').trim() === ''
  let from = at
  let to = last + 1
  while (blank(to) && to < lines.length - 1) to++
  if (to === lines.length - 1 && lines[to] === '') { while (blank(from - 1)) from-- }   // the block ran to the end
  else if (!blank(from - 1)) to = last + 1                                             // no gap above: keep the one below
  return [...lines.slice(0, from), ...lines.slice(to)].join('\n')
}

// One followup item as the issue it becomes — issueText's fields, plus the item's own lines
// (dedented) the description quotes as an indented block, so nothing the reviewer wrote is lost.
function followupIssue (item, { who, lane, source, nodes }) {
  const f = k => bare(itemValue(item, k))
  const category = f('category')
  const severity = f('severity')
  const [type, sev] = BY_CATEGORY[category] ?? BY_SEVERITY[severity] ?? ['improvement', 'medium']
  const verbatim = quoted(item)
  const said = (f('what') || f('family') || `a ${lane} followup of ${who}`).replace(/\s+/g, ' ').trim()
  const cls = category ? `category ${category}` : severity ? `pre-0.13 severity ${severity}` : 'unclassified'
  return {
    title: clipTitle(said),
    description: `Parked in ${who === 'the tree' ? 'the tree' : `${who}'s ${lane}`} gate record before work packages (${cls}); moved here by grovespec migrate packages. The record item, as it was:\n\n${verbatim.join('\n')}`,
    severity: sev,
    type,
    source,
    nodes,
    verbatim: verbatim.filter(l => l !== '')
  }
}

// Wait or candidate ledger entries carried to one issue — unclassified, so the followups' default.
function carriedIssue ({ title, said, source, nodes, items }) {
  const verbatim = items.flatMap((it, i) => [...(i ? [''] : []), ...quoted(it)])
  return {
    title: clipTitle(title),
    description: `${said} The ledger entries, as they were:\n\n${verbatim.join('\n')}`,
    severity: 'medium',
    type: 'improvement',
    source,
    nodes,
    verbatim: verbatim.filter(l => l !== '')
  }
}

// A ledger item as an indented code block: every line kept, its own indent made relative.
function quoted (item) {
  const raw = item.split('\n').map(l => l.replace(/\r$/, ''))
  const indent = Math.min(...raw.filter(l => l.trim() !== '').map(l => l.search(/\S/)))
  const out = raw.map(l => l.trim() === '' ? '' : `    ${l.slice(indent)}`)
  while (out.length && out.at(-1) === '') out.pop()
  return out
}
const clipTitle = s => s.length > 100 ? `${s.slice(0, 100).replace(/\s+\S*$/, '')}…` : s

// A legacy ledger entry as the package file it becomes: history, so closed or dropped, its
// times kept (declared → opened; closed, or dropped → closed — what `package drop` stamps).
function legacyPackageText (P, p, doneBefore) {
  const ended = p.dropped || p.closed
  const name = t => (P.nameOf(t) || '').replace(/^"(.*)"$/, '$1') || '(no longer in the tree)'
  const works = p.nodes.flatMap((t, i) => [
    `### W${i + 1} ${t} · ${name(t)}`,
    `- Status: ${doneBefore(t) ? 'Done' : 'Todo'}`,
    `- Nodes: ${t}`,
    '- Issues:',
    doneBefore(t) ? 'Built through the per-node gates of the model before work packages; its records stay under the review directory.' : 'Not built when the package was put down.',
    ''
  ])
  return ['---', `id: ${p.id}`, 'stage: main', `status: ${p.status}`, `model: ${p.model}`, `nodes: [${p.nodes.join(', ')}]`, 'after: []',
    'scope:', `opened: ${p.declared}`, `closed: ${ended}`.trimEnd(), '---',
    `# ${p.id} — ${p.nodes.join(' · ')} (migrated)`, '',
    '## Goal',
    `Migrated from the legacy package ledger (.grovespec/packages.yaml) by grovespec migrate packages (GroveSpec v0.32.0) — declared ${p.declared}${p.closed ? `, closed ${p.closed}` : ''}${p.dropped ? `, dropped ${p.dropped}` : ''}. ${p.dropped ? 'It was put down before it finished; its nodes went on without it.' : 'One session built its nodes through the per-node gates; nothing here is left to do.'}`, '',
    '## Works', ...works].join('\n')
}

const nonBlank = lines => lines.map(l => l.replace(/\r$/, '')).filter(l => l.trim() !== '')
const keeps = (wanted, got) => {           // every line of `wanted`, in order, inside `got`
  let at = 0
  for (const line of got) if (at < wanted.length && line === wanted[at]) at++
  return at === wanted.length
}

// The move's own proof, over what would be written: the reader's blocks are exactly
// `want` with the section left as one correct link, and no line of the old section or the
// old file went missing. Which lines may go is decided here again, on the raw text alone —
// a line exactly the link shape, nothing else — never by asking the reader that chose
// them: a proof that trusted the reader's link decision passed a comment the reader had
// blanked and the move had dropped (external review r3, P0).
function proved (out, f, logText, logPath, tid, want, oldSection) {
  let after
  try { after = changeLogOf(out.task, f, out.log ?? logText, logPath) } catch (e) {
    if (!(e instanceof SourceEvidenceError)) throw e
    return false
  }
  if (after.body === null || after.entries.length !== 0 || after.links.length !== 1 || after.links[0] !== tid) return false
  if (JSON.stringify(after.resolved) !== JSON.stringify(want)) return false
  const mayGo = line => LINK_LINE.test(line.replace(/\r$/, ''))
  const sectionNow = out.task.split('\n').slice(after.body.start, after.body.end).filter(line => !mayGo(line))
  const fileNow = out.log ?? logText
  const fileLines = fileNow === null ? [] : nonBlank(fileBody(fileNow))
  return keeps(nonBlank(oldSection).filter(line => !mayGo(line)), nonBlank(sectionNow).concat(fileLines)) &&
    keeps(logText === null ? [] : nonBlank(fileBody(logText)), fileLines)
}

// The section's raw lines without the reader's link lines — every other line kept — and
// the file's body under its title, joined in the reader's order; the section keeps its
// heading and the link line. Line endings follow the spec file's own. A section the reader
// sees no entries in keeps its lines (an old template comment) in place, link appended,
// and the file is left as it is — log: null = do not write it.
function splitOut (text, tid, logText, before) {
  const crlf = text.includes('\r\n')
  const eol = crlf ? '\r\n' : '\n'
  const cr = crlf ? '\r' : ''
  const raw = text.split('\n')
  const { start, end } = before.body
  const link = `- [changelog/${tid}.md](changelog/${tid}.md)${cr}`
  const rest = []
  for (let i = start; i < end; i++) if (!before.linkAt.includes(i)) rest.push(raw[i].replace(/\r$/, ''))
  before.oldSection = raw.slice(start, end)
  // The reader's lines stop before a final newline, the raw split does not: the section
  // runs to the file's end when nothing but that newline follows it.
  const atEnd = raw.slice(end).every(l => l.replace(/\r$/, '') === '')
  const tail = atEnd ? [''] : [cr, ...raw.slice(end)]
  if (!before.entries.length) {
    const stay = trim(rest).map(l => l + cr)
    return { log: null, task: [...raw.slice(0, start), ...stay, link, ...tail].join('\n') }
  }
  const section = trim(rest)
  const filed = logText === null ? [] : trim(fileBody(logText))
  const parts = (before.linked ? [filed, section] : [section, filed]).filter(p => p.length)
  // Two lists simply continue; anything else gets a blank line between, so no block runs
  // into the next (a paragraph line after an item would read as that item's continuation).
  const item = l => /^[ \t]*(?:[-+*]|\d+[.)])[ \t]/.test(l ?? '')
  const joined = parts.flatMap((p, i) => i && !(item(parts[i - 1].at(-1)) && item(p[0])) ? ['', ...p] : p)
  return {
    log: `# ${tid} · Change Log${eol}${eol}${joined.join(eol)}${eol}`,
    task: [...raw.slice(0, start), link, ...tail].join('\n')
  }
}

// A Change Log file's body: everything under its `# SPEC-N · Change Log` title.
function fileBody (text) {
  const lines = text.replace(/^﻿/, '').split('\n').map(l => l.replace(/\r$/, ''))
  const first = lines.findIndex(l => l.trim() !== '')
  if (first !== -1 && /^#[ \t]/.test(lines[first])) lines.splice(0, first + 1)
  return lines
}

function trim (lines) {
  const out = [...lines]
  while (out.length && out[0].trim() === '') out.shift()
  while (out.length && out[out.length - 1].trim() === '') out.pop()
  return out
}
