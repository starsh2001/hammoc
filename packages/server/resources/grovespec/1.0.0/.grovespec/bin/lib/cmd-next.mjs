// next — the ONE step to run now, decided mechanically so a driver never has to
// assemble it from `check` + `status` by hand (and never picks differently twice).
//
// Two rules make it safe to automate:
//   · it stops at DECISIONS, never at stages (v0.18.0): a sealed clean gate — passed, no
//     open issues, no escalation — holds nothing a person must decide, so it is named as
//     a step (`grovespec approve WP-N`, recorded approved_by: machine — the verification
//     result, never the person's approval) in EVERY mode. What is skipped, never picked,
//     is a ruling only a human can make: an escalation, and the tree gate (a
//     decomposition is a scope choice);
//   · it names one step and stops. Repetition belongs to the caller (a fresh session per
//     step keeps each step's context bounded — a package's fix never inherits the session
//     that built and reviewed it).
// Order (redesign phase 2): the tree gate → a hotfix's alignment → the packages (open ones
// before planned, `after` honoured, by number) → the terminal (retro · plan · nothing).
// --auto changes one thing here: the all-done terminal ends on a record-only legacy
// followup list instead of routing to plan (where, in ask mode, the user's pick is the decision).
//
// Wording note: this command never prints the driver's stop token. A machine loop watches
// the SKILL's final line for it, and a runtime that echoed it would stop the loop early.
import { RECORD_CATEGORIES } from './core.mjs'
import { treeGateMsg, treeSkill } from './project.mjs'
import { freshSignals, planSaw, hotfixState } from './cmd-fresh.mjs'
import { versionHint } from './cmd-release.mjs'
import { packageState, phaseOf, startBlock, startBlockText } from './packages.mjs'
import { retroOwed } from './cmd-retro.mjs'
import { claimState, holderText, doneText, releaseHint, abandonHint, memberText, MERGE_FIRST } from './cmd-claim.mjs'

const say = s => process.stdout.write(s + '\n')

// What a package is waiting for before it can be worked here, or null when it can go.
// Shared with status and check — one reading of "runnable".
export function packageQueue (P, st = packageState(P)) {
  const out = []
  const live = st.packages.filter(p => p.live)
  const planned = st.packages.filter(p => p.status === 'planned')
  for (const p of [...live, ...planned]) {
    let step
    let why = null
    if (p.live) {
      const ph = phaseOf(P, p)
      if (ph === 'escalated') why = `review escalated — needs your ruling (${P.reviewYamlPath(p.id)})`
      else if (ph === 'issues') why = `review passed but its record still lists open issues — no mode approves past them (grovespec validate; clear them first)`
      step = ph
    } else {
      step = 'start'
      const k = startBlock(P, st, p)
      if (k !== null) why = startBlockText(k)
    }
    out.push({ p, step, why, human: p.live && why !== null })
  }
  return out
}

// Parked work at the all-closed terminal (open issues · nodes no package holds yet · the
// legacy backlogs and followups · fresh hand-edits), and whether it routes to plan — the driver
// must never end silently on top of known work. The ONE rule: next answers by it, and status's
// planDue reports it (status once counted the backlog alone and missed the planned nodes in
// no package — Codex review 2026-12-15, K3). `sig` is fresh's, passed in when the caller has it.
export function parkedWork (P, st, auto = false, sig = freshSignals(P)) {
  const b = P.backlogCounts()
  const fresh = sig.broken === null ? sig.dirty.length + sig.offband.length : 0
  // The record list is not auto's queue (2026-09-21): record-category legacy followups are
  // worked only on the user's pick, so in --auto they END the run.
  const unq = s => s.replace(/^(['"])(.*)\1$/, '$2').trim()
  const recordOnly = P.allFollowups().filter(f => RECORD_CATEGORIES.includes(unq(f.category))).length
  const fuWork = auto ? b.followups - recordOnly : b.followups
  const unpackedIds = P.treeIds().filter(t => P.statusOf(t) === 'planned' && st.of(t) === null)
  const unpackaged = unpackedIds.length
  const parked = fuWork + b.issues + b.findings + b.restructuring + b.requests + unpackaged
  const parts = []
  if (unpackaged) parts.push(`planned nodes in no package ${unpackaged}`)
  if (fuWork) parts.push(`followups ${fuWork}`)
  if (b.issues) parts.push(`issues ${b.issues}`)
  if (b.findings) parts.push(`findings ${b.findings}`)
  if (b.restructuring) parts.push(`restructuring ${b.restructuring}`)
  if (b.requests) parts.push(`requests ${b.requests}`)
  if (fresh) parts.push(`fresh ${fresh}`)
  // Only what can OPEN a milestone routes to plan: planned nodes in no package, a request
  // the person put off, a critical issue, a fresh hand-edit.
  // Everything else a review or retro filed waits for the person's pick. Routing it made
  // every closing review seed the next milestone: in two measured runs a driver taking the
  // recommended option never reached NOTHING_TO_WORK.
  const opening = unpackaged + b.requests + b.urgent + P.openIssues().filter(i => P.issueOpens(i)).length
  // Parked work the newest plan already ruled on, untouched since, does not route back to
  // plan (v0.25.0): keeping it parked was that plan's decision — what counts as untouched is
  // planSaw's (an issue, a planned node a milestone or a drop moved since, a legacy record).
  const saw = parked > 0 && fresh === 0 && sig.broken === null ? planSaw(P, unpackedIds) : null
  return { sig, parts, recordOnly, saw, quiet: parked > 0 && opening === 0, due: fresh > 0 || (opening > 0 && saw === null) }
}

export const SKILL = { start: 'grovespec-package', build: 'grovespec-package', review: 'grovespec-review', fix: 'grovespec-fix' }
export const stepLine = (p, step) => step === 'approve'
  ? `next: ${p.id} review → grovespec approve ${p.id} (sealed clean gate, nothing to decide — the machine takes it)`
  : `next: ${p.id} ${step} → ${SKILL[step]}${SKILL[step] === 'grovespec-package' ? ` (model: ${p.model})` : ''}`

export function cmdNext (P, auto) {
  const a = nextAnswer(P, auto)
  for (const l of a.lines) say(l)
  return a.runnable ? 0 : 1
}

// The answer as data — what `next` prints is its `lines`, and `status --json` carries the
// whole of it, so a program reads the one routing instead of re-deriving it (FORMATS.md
// "`status --json`"). kind: tree · align · package · retro · plan (runnable) — waiting ·
// blocked · nothing · unreadable (not). A package answer names its step and, unless the
// step is the machine's approve, the skill that runs it.
export function nextAnswer (P, auto) {
  const lines = []
  const say = s => lines.push(s)
  const answer = (runnable, kind, more = {}) => ({ runnable, kind, target: null, step: null, skill: null, ...more, lines })
  // Worktree claims (v0.19.0), read lazily and once: what another worktree of this
  // repository holds — a package, one it closed on a branch not merged here, or the tree —
  // is never picked here. Unreadable is a stop, never an empty list.
  let cs = null
  const claims = () => (cs ??= claimState(P))
  const unreadable = (state = true) => {
    if (state) say(claims().broken)
    say('nothing decidable — whether another worktree holds a package or the tree cannot be read; fix that, then re-run')
    return answer(false, 'unreadable')
  }
  // A tree-wide step (tree gate · retro · plan) waits while another worktree holds the tree.
  const treeHeld = what => {
    if (claims().broken !== null) return unreadable()
    const t = claims().tree()
    if (t === null) return null
    say(`nothing runnable — ${what} is due, but another worktree holds the tree-wide step: ${holderText(t)} — ${releaseHint('tree')}`)
    return answer(false, 'blocked', { target: 'tree' })
  }

  if (P.treeGatePending()) {
    // The tree gate stays the human's even in auto mode: a wrong tree is the most expensive
    // thing to build on top of.
    const kind = P.treeGateKind()
    if (P.treeAwaitingHuman()) {
      say('nothing runnable — waiting on you (the tree gate is yours in every mode):')
      say(kind === 'fidelity'
        ? '  tree     survey passed its cold fidelity verify — look at the mapped tree, then: grovespec approve tree --human'
        : '  tree     decomposition passed its cold verify — first cycle: look at the tree; re-verify: look at the delta since your last approval (the verify record and step report name it), then: grovespec approve tree --human')
      return answer(false, 'waiting', { target: 'tree' })
    }
    const stop = treeHeld(`the ${kind === 'fidelity' ? 'survey fidelity' : 'decomposition'} gate (${treeSkill(kind)} on the tree)`)
    if (stop !== null) return stop
    say(`next: tree → ${treeSkill(kind)} (the ${kind === 'fidelity' ? 'survey fidelity' : 'decomposition'} gate)`)
    say(`  ${treeGateMsg(P)}`)
    return answer(true, 'tree', { target: 'tree', skill: treeSkill(kind) })
  }

  // A hotfix outranks package work (v0.29.0): it changed the product ahead of the spec, so
  // every package built on until it is aligned reads a spec that no longer says what the
  // code does. An unreadable history is a stop.
  const hf = hotfixState(P)
  if (hf.broken !== null) {
    say(`nothing decidable — whether a hotfix still owes its alignment cannot be read (${hf.broken}); fix git, then re-run`)
    return answer(false, 'unreadable')
  }
  if (hf.owed.length) {
    const stop = treeHeld('a hotfix alignment (grovespec-revise §C)')
    if (stop !== null) return stop
    say(`next: align — ${hf.owed.length} hotfix commit(s) changed the product ahead of its spec: ${hf.owed.map(c => `${c.h.slice(0, 7)} "${c.s.slice('hotfix: '.length)}"`).join(' · ')}; bring the owners' specs to what the code now does, then commit as align <sha7>: … (grovespec-revise §C — grovespec fresh names and grades the owners)`)
    return answer(true, 'align', { target: 'tree', skill: 'grovespec-revise' })
  }

  const st = packageState(P)
  if (st.problems.length) {
    for (const m of st.problems) say(m)
    say('nothing decidable — fix the package problem above, then re-run')
    return answer(false, 'unreadable')
  }
  const queue = packageQueue(P, st)
  if (queue.length && claims().broken !== null) return unreadable()
  const waiting = []
  const blocked = []
  const held = []
  const landed = []
  let pick = null
  for (const q of queue) {
    const h = claims().held(q.p.id)
    if (h !== null && h.kind === 'claim') { held.push(`${q.p.id} (${holderText(h.c)}) — ${releaseHint(q.p.id)}`); continue }
    if (h !== null) { landed.push(`${q.p.id} (${doneText(h.c)}) — ${abandonHint(q.p.id)}`); continue }
    // A member another worktree holds through another package: the claim and the start gate
    // refuse it, so next never picks it (Codex review 2026-12-15, F1).
    const m = claims().members(q.p)
    if (m !== null && m.broken) { say(m.broken); return unreadable(false) }
    if (m !== null) { (m.kind === 'claim' ? held : landed).push(`${q.p.id} (${memberText(m)}) — ${m.kind === 'claim' ? releaseHint(m.c.node) : abandonHint(m.c.node)}`); continue }
    if (q.why !== null) { (q.human ? waiting : blocked).push(`${q.p.id} ${q.why}`); continue }
    pick ??= q
  }
  const sayAlso = () => {
    if (held.length) { say('also held by another worktree (skipped — not runnable here):'); for (const h of held) say(`  ${h}`) }
    if (landed.length) { say(`also closed on a branch not merged here (skipped — ${MERGE_FIRST}):`); for (const h of landed) say(`  ${h}`) }
    if (waiting.length) { say('also waiting on you (not runnable):'); for (const w of waiting) say(`  ${w}`) }
  }
  if (pick !== null) {
    say(stepLine(pick.p, pick.step))
    if (pick.p.title !== '') say(`  ${pick.p.title}`)
    sayAlso()
    const skill = SKILL[pick.step] ?? null
    return answer(true, 'package', { target: pick.p.id, step: pick.step, skill, ...(skill === 'grovespec-package' ? { model: pick.p.model } : {}) })
  }
  if (queue.length) {
    if (waiting.length && !blocked.length && !held.length && !landed.length) {
      say('nothing runnable — waiting on you (a ruling no mode takes):')
      for (const w of waiting) say(`  ${w}`)
      return answer(false, 'waiting')
    }
    const kinds = []
    if (blocked.length) kinds.push('blocked')
    if (waiting.length) kinds.push('waiting on you')
    if (held.length) kinds.push('held by another worktree')
    if (landed.length) kinds.push('closed on a branch not merged here')
    say(`nothing runnable — every remaining package is ${kinds.length > 1 ? `${kinds.slice(0, -1).join(', ')} or ${kinds.at(-1)}` : kinds[0]}:`)
    for (const b of [...blocked, ...waiting, ...held, ...landed]) say(`  ${b}`)
    return answer(false, 'blocked')
  }

  const ids = P.treeIds()
  if (ids.length === 0) {
    // An installed project with no tree = the pre-plan state: the first planning pass
    // lays the tree (greenfield plan #0). Without even a config there is no project yet.
    if (P.configText !== '') {
      const stop = treeHeld('the first planning pass (grovespec-plan)')
      if (stop !== null) return stop
      say('next: plan — the tree is empty; the first planning pass lays it (grovespec-plan)')
      return answer(true, 'plan', { target: 'tree', skill: 'grovespec-plan' })
    }
    say('nothing runnable — the tree is empty (run grovespec-init)')
    return answer(false, 'nothing')
  }
  // Every package closed. Before anything routes to plan, the milestone owes its CLOSING
  // LOOK (v0.16.0): package-scoped gates miss defects composed across packages. A retro is
  // owed when SPEC- work landed since the last retro record; it never reopens anything.
  const ro = retroOwed(P)
  if (ro.broken !== null) {
    say(`nothing decidable — every package is closed but the retro owed-state cannot be computed (${ro.broken}); repair that, then re-run`)
    return answer(false, 'unreadable')
  }
  if (ro.owed) {
    const stop = treeHeld("the milestone's retrospective (grovespec-retro)")
    if (stop !== null) return stop
    say(`next: retro — every package is closed, and ${ro.work.length} SPEC commit(s) landed since ${ro.anchor === null ? 'the milestone began' : `retro-${ro.n}`}; the milestone owes its closing look before the next plan (grovespec-retro)`)
    return answer(true, 'retro', { target: 'tree', skill: 'grovespec-retro' })
  }
  const { sig, parts, recordOnly, saw, quiet, due } = parkedWork(P, st, auto)
  if (due) {
    const stop = treeHeld('a planning pass (grovespec-plan)')
    if (stop !== null) return stop
    say(`next: plan — every package is closed, parked work awaits: ${parts.join(' · ')}${auto && recordOnly ? ` (+ ${recordOnly} record-only item(s), on your pick)` : ''} (grovespec-plan)`)
    return answer(true, 'plan', { target: 'tree', skill: 'grovespec-plan' })
  }
  // EVERY quiet terminal must say what it did NOT look at.
  if (sig.broken !== null) {
    say(`nothing decidable — every package is closed but history cannot be classified (${sig.broken}); fix git, then re-run`)
    return answer(false, 'unreadable')
  }
  const blind = !sig.repo ? ''
    : sig.nested ? ' — committed hand-edits not classified (nested in a larger repository; grovespec fresh states the boundary)'
    : sig.adoption === null ? ' — committed hand-edits not classified (no adoption anchor in history; grovespec fresh states the boundary)'
    : ''
  // A version is the person's to start (0.33.0): offered only while work was built since the last one.
  const ver = versionHint(P)
  if (saw !== null) {
    say(`nothing runnable — every package is closed; the parked work (${parts.join(' · ')}) is what ${saw} ruled on, untouched since — grovespec-plan when you want to pick from it again${ver}${blind}`)
    return answer(false, 'nothing')
  }
  if (quiet) {
    say(`nothing runnable — every package is closed; parked: ${parts.join(' · ')} — none opens a milestone (no request you put off, nothing critical); grovespec-plan when you want to pick from it${ver}${blind}`)
    return answer(false, 'nothing')
  }
  if (auto && recordOnly > 0) {
    say(`nothing runnable — every package is closed; the record list holds ${recordOnly} improvement/harmless item(s), worked only on your pick (grovespec-plan when you want them)${ver}${blind}`)
    return answer(false, 'nothing')
  }
  say(`nothing runnable — every package is closed${ver}${blind}`)
  return answer(false, 'nothing')
}
