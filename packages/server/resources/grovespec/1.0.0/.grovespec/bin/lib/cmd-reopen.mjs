// reopen tree — a structure or `refs` change takes the tree gate again: the tree record
// restarts as a FRESH cycle in the named mode, so a past `passed` is history, never current
// evidence. What survives the reset: the record's config header (target · level ·
// find_streak · plan_streak · max_rounds) and `adjudications` — a settled call is a boundary
// ("don't re-raise"), not evidence. The mode is written before round 1, so a built tree never
// falls back to the one-time pristine-mapped fidelity route. A node has no reopen of its own
// since the redesign: a change to it is a package's work.
import { topValue, cfgValue, listItems, itemValue } from './core.mjs'
import { writeAtomic, treeSkill } from './project.mjs'

const say = s => process.stdout.write(s + '\n')

// The whole block under a top-level key, verbatim — from its key line down to the next
// top-level key (comments and list items included). null when the record has no such key.
function blockOf (text, key) {
  const lines = text.split('\n')
  const start = lines.findIndex(l => l.startsWith(key + ':'))
  if (start === -1) return null
  let end = start + 1
  while (end < lines.length && !/^[A-Za-z_]+:/.test(lines[end])) end++
  while (end > start + 1 && lines[end - 1].trim() === '') end--
  return lines.slice(start, end).join('\n')
}

// A fresh cycle runs under the CURRENT rules: the 0.13 counters replace whatever a
// legacy record carried (strength/repeat are not copied forward — nothing reads them,
// and a fresh cycle wearing dead knobs would look configured by them). An explicit
// counter in the old record carries over; a gap is filled from the PROJECT
// CONFIG for the tree gate (verify:), template default
// last — a runtime-invented 2 must never masquerade as the user's setting. Returns
// { text, counters } so the caller can NAME what it wrote.
function freshCycle (P, text, keep = {}) {
  const cfgInt = key => {
    const v = cfgValue(P.configText, 'verify', key)
    return /^[0-9]+$/.test(v) ? v : null
  }
  const head = ['target', 'target_type', 'level', 'find_streak', 'plan_streak', 'max_rounds']
    .map(k => [k, topValue(text, k)])
    .filter(([, v]) => v !== '')
    .map(([k, v]) => `${k}: ${v}`)
  const ensure = (k, dflt) => {
    if (!head.some(l => l.startsWith(`${k}:`))) head.push(`${k}: ${cfgInt(k) ?? dflt}`)
  }
  ensure('find_streak', 2)
  ensure('max_rounds', 30)
  const counters = ['find_streak', 'plan_streak']
    .map(k => head.find(l => l.startsWith(`${k}:`)))
    .filter(l => l !== undefined)
    .map(l => l.replace(':', ''))
    .join(' · ')
  const kept = Object.entries(keep)
    .filter(([, v]) => v !== '')
    .map(([k, v]) => `${k}: ${v}`)
  const adjudications = blockOf(text, 'adjudications') ?? 'adjudications: []'
  const classified = listItems(text, 'followups').filter(it => itemValue(it, 'category').replace(/^(['"])(.*)\1$/, '$2').trim() !== '')
  const followups = classified.length ? ['followups:', ...classified].join('\n') : 'followups: []'
  // Some cycles keep the condensed shape list under its own `do_not_raise:` key —
  // same substance (a boundary, not evidence), so it survives the same way.
  const doNotRaise = blockOf(text, 'do_not_raise')
  const out = head.concat([
    '', 'round: 0', 'no_new_streak: 0', 'status: in-progress', 'approved_by: pending',
    ...kept.length ? kept : [],
    '', 'rounds: []', '', 'open_issues: []', '', followups, '', adjudications,
    ...doNotRaise ? ['', doNotRaise] : [],
    ''
  ]).join('\n')
  return { text: out, counters }
}

export function cmdReopen (P, n, target) {
  if (n === 'tree') {
    if (target !== 'decomposition' && target !== 'fidelity') {
      say('usage: grovespec reopen tree decomposition|fidelity')
      return 2
    }
    const path = P.treeYamlPath()
    const text = P.read(path)
    if (text === null) {
      say(`tree: no prior tree gate record (${path} missing) — create the initial ${target} record in ${treeSkill(target)}`)
      return 2
    }
    const status = topValue(text, 'status')
    const approvedBy = topValue(text, 'approved_by')
    const mode = topValue(text, 'tree_evidence_mode')
    const unsealed = topValue(text, 'tree_digest') === '' && topValue(text, 'source_scope_digest') === '' &&
      topValue(text, 'tree_evidence_digest') === ''
    if (status === 'in-progress' && approvedBy === 'pending' && mode === target && unsealed) {
      say(`already reopened: tree ${target} cycle is in progress — no evidence was reset`)
      return 0
    }
    // Before approved_by existed, `status: passed` was the open-tree state. Project
    // routing still honors that compatibility rule, so the migration command must be
    // able to start its first explicit cycle too; otherwise validate can name a stale
    // legacy tree seal while no legal command can clear it.
    if (status !== 'passed' || (approvedBy !== 'human' && approvedBy !== '')) {
      say(`tree: reopen starts after a human-approved tree gate (or its pre-approved_by legacy equivalent) — current record is status '${status || 'unset'}', approved_by '${approvedBy || 'unset'}'; finish or repair that cycle first`)
      return 2
    }
    const fresh = freshCycle(P, text, { tree_evidence_mode: target })
    writeAtomic(path, fresh.text)
    P.forget()
    say(`reopened: tree → fresh ${target} cycle (adjudications kept; mode persisted before round 1; ${fresh.counters})`)
    return 0
  }
  say('usage: grovespec reopen tree decomposition|fidelity   (a node is changed through a package — grovespec package add)')
  return 2
}
