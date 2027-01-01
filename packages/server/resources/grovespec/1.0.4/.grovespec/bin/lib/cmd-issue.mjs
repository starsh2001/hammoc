// issue — the backlog's one writer for a new item (redesign phase 1). One markdown file per
// issue, <paths.issues>/ISSUE-N.md, in a kanban board's issue format, plus two sections of
// GroveSpec's own (Source · Nodes). A status change stays a plain edit of the file — people,
// agents and board tools all make it — so there is no status command.
//
// Ids follow `grovespec id`: the highest number that left a trace (the issues dir, and every
// path under it any commit touched) + 1, never below what this repository already issued —
// the shared floor in the git common dir, so two worktrees never hand out the same number.
import { linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { isNodeId } from './core.mjs'
import { repoState, shallowState, showPrefix, allTouchedPaths, allSubjects, gitFailure } from './git.mjs'
import { sharedContext, readState, writeState, withSharedLock, STATE_REMEDY } from './shared.mjs'

const say = s => process.stdout.write(s + '\n')

export const ISSUE_TYPES = ['bug', 'improvement']
export const ISSUE_SEVERITIES = ['low', 'medium', 'high', 'critical']
export const ISSUE_SOURCES = ['retro', 'review', 'survey', 'request', 'hand-edit', 'release']
const USAGE = `usage: grovespec issue add --type ${ISSUE_TYPES.join('|')} --source ${ISSUE_SOURCES.join('|')}[ — <where>] --severity ${ISSUE_SEVERITIES.join('|')} [--nodes SPEC-a,SPEC-b] [--body <file>] <title…>  (the description: --body <file>, else stdin)`

// The file, section by section, in the board's order. An empty section keeps the board's
// own shape (a blank line where the value would be).
export function issueText ({ title, description, severity, type, source, nodes = [], status = 'Open' }) {
  const sec = (name, body) => `## ${name}\n\n${body}`
  return [`# ${title}`, sec('Status', status), sec('Description', description), sec('Severity', severity),
    sec('Type', type), sec('Linked Story', ''), sec('Linked Epic', ''), sec('Source', source),
    sec('Nodes', nodes.join(' · '))].join('\n\n') + '\n'
}

// `<kind>` or `<kind> — <where>`, kind from ISSUE_SOURCES. null when it is neither.
export function sourceValue (raw) {
  const m = /^[ \t]*([a-z-]+)(?:[ \t]+—[ \t]+(.*\S))?[ \t]*$/.exec(raw)
  if (m === null || !ISSUE_SOURCES.includes(m[1])) return null
  return m[2] === undefined ? m[1] : `${m[1]} — ${m[2]}`
}

// Allocate `count` consecutive ids. { ids } or { refused } — a refusal has written nothing.
export const allocateIssueIds = (P, count) => allocateIds(P, { name: 'ISSUE', files: P.issueFiles(), key: '#issues' }, count)

// One number line per kind (ISSUE · WP), never reused: the highest any file or the project's
// history ever held, and the repository's shared floor (another worktree's id not yet here).
// `extra` adds what else names an id (a package's gate commits, the legacy package ledger).
export function allocateIds (P, { name, files, key, extra = [] }, count) {
  let hi = 0
  const re = new RegExp(`(?:^|/)${name}-([0-9]+)\\.md$`)
  const seen = p => { const m = re.exec(p); if (m) hi = Math.max(hi, Number(m[1])) }
  for (const f of files) seen(f)
  for (const n of extra) hi = Math.max(hi, n)
  const rs = repoState(P.root)
  if (rs === 'broken') return { refused: `git did not answer (${gitFailure()}); an id issued over unread history could collide` }
  let floor = 0
  if (rs === 'repo') {
    const sh = shallowState(P.root)
    if (sh !== 'full') return { refused: sh === 'shallow' ? 'this is a shallow clone, so burned numbers behind the cut are invisible; unshallow it (git fetch --unshallow), then re-run' : 'git rev-parse --is-shallow-repository failed' }
    const prefix = showPrefix(P.root)
    const paths = allTouchedPaths(P.root)
    const subjects = allSubjects(P.root)
    if (prefix === null || paths === null || subjects === null) return { refused: 'reading history failed (git >= 2.31 is required for merge-aware paths); an id issued over unread history could collide' }
    // Any file of this kind the project's history ever held counts, wherever it sat: the
    // directory can move, and a fresh clone has no shared floor to remember the old numbers.
    for (const p of paths) if (p.startsWith(prefix)) seen(p)
    const sub = new RegExp(`^[a-z]+ ${name}-([0-9]+): `)
    for (const s of subjects) { const m = sub.exec(s); if (m) hi = Math.max(hi, Number(m[1])) }
    const ctx = sharedContext(P.root)
    if (ctx.state === 'broken') return { refused: 'git did not answer where the repository\'s shared state lives (git rev-parse --git-common-dir)' }
    if (ctx.state === 'repo') {
      // Each number line sits beside the node one, keyed apart (`<project>#issues`).
      const k = `${ctx.project}${key}`
      const r = withSharedLock(ctx, () => {
        const st = readState(ctx)
        if (st.broken) return { broken: st.broken }
        const f = st.data.ids[k] ?? 0
        st.data.ids[k] = Math.max(hi, f) + count
        writeState(ctx, st.data)
        return { floor: f }
      })
      if (r.refused) return { refused: r.refused }
      if (r.value.broken) return { refused: `${r.value.broken} — ${STATE_REMEDY}` }
      floor = r.value.floor
    }
  }
  const first = Math.max(hi, floor) + 1
  return { ids: Array.from({ length: count }, (_, i) => `${name}-${first + i}`) }
}

// Create, never replace: staged beside the target, published by hard link (EEXIST on an
// existing name), so the file appears whole or not at all. 'written' | 'exists'.
export function createIssueFile (path, text) {
  const tmp = `${path}.tmp-${process.pid}`
  try {
    writeFileSync(tmp, text)
    try { linkSync(tmp, path) } catch (e) {
      if (e.code === 'EEXIST') return 'exists'
      writeFileSync(path, text, { flag: 'wx' })
    }
    return 'written'
  } catch (e) {
    if (e.code === 'EEXIST') return 'exists'
    throw e
  } finally {
    try { rmSync(tmp, { force: true }) } catch { /* left as .tmp-<pid> scratch */ }
  }
}

// A line the board would read as a section of its own.
const HEADING = /^#{1,2}[ \t]/m

export function cmdIssue (P, args) {
  if (args[0] !== 'add') { say(USAGE); return 2 }
  const FLAGS = ['--type', '--severity', '--source', '--nodes', '--body']
  const opt = {}
  const words = []
  const bad = (a, why) => {
    say(`unknown or extra argument: '${a}' — refused, never ignored (${why})`)
    say(USAGE)
    return 2
  }
  for (let i = 1; i < args.length; i++) {
    const a = args[i]
    if (!a.startsWith('--')) { words.push(a); continue }
    if (!FLAGS.includes(a)) return bad(a, "a typo'd flag is a typo'd intention")
    if (opt[a] !== undefined) return bad(a, 'given twice')
    if (i + 1 >= args.length) return bad(a, 'it needs a value')
    opt[a] = args[++i]
  }
  const title = words.join(' ').trim()
  const type = opt['--type'] ?? ''
  // No default: the severity decides whether the issue can open a milestone (`next` routes
  // only critical · request to plan), so every writer states it — a default of medium
  // once parked a retro's data-loss finding where no plan would see it.
  const severity = opt['--severity'] ?? ''
  const source = sourceValue(opt['--source'] ?? '')
  const nodes = (opt['--nodes'] ?? '').split(/[\s,]+/).filter(Boolean)
  const refuse = m => { say(`${m} — nothing was written`); say(USAGE); return 2 }
  if (!ISSUE_TYPES.includes(type)) return refuse(`--type '${type}' — use ${ISSUE_TYPES.join('|')}`)
  if (severity === '') return refuse(`--severity is required — ${ISSUE_SEVERITIES.join('|')}, by the bar in FORMATS.md "Issues" (it decides whether the issue can open a milestone)`)
  if (!ISSUE_SEVERITIES.includes(severity)) return refuse(`--severity '${severity}' — use ${ISSUE_SEVERITIES.join('|')}`)
  if (source === null) return refuse(`--source '${opt['--source'] ?? ''}' — use ${ISSUE_SOURCES.join('|')}, optionally followed by ' — <where>'`)
  const badNode = nodes.find(t => !isNodeId(t))
  if (badNode !== undefined) return refuse(`--nodes '${badNode}' is not a node id (SPEC-N)`)
  if (title === '') return refuse('no title')

  let raw
  if (opt['--body'] !== undefined) {
    try { raw = readFileSync(opt['--body'], 'utf8') } catch (e) { return refuse(`--body '${opt['--body']}' cannot be read (${e.code ?? e.message})`) }
  } else if (process.stdin.isTTY) {
    return refuse('no description — pipe it on stdin or pass --body <file>')
  } else {
    try { raw = readFileSync(0, 'utf8') } catch { raw = '' }
  }
  const description = raw.replace(/^﻿/, '').replace(/\r\n?/g, '\n').trim()
  if (description === '') return refuse('the description is empty — pipe it on stdin or pass --body <file>')
  if (HEADING.test(description)) return refuse('the description has a heading line (# or ##) — the board reads it as a section of its own; use ### or bold')

  const got = allocateIssueIds(P, 1)
  if (got.refused) { say(`cannot issue an id — ${got.refused}; nothing was written`); return 2 }
  const id = got.ids[0]
  const path = `${P.issuesDir}/${id}.md`
  mkdirSync(P.issuesDir, { recursive: true })
  if (createIssueFile(path, issueText({ title, description, severity, type, source, nodes })) === 'exists') {
    say(`${path} already exists — another writer took ${id}; nothing was overwritten (re-run for the next id)`)
    return 2
  }
  say(`added ${id}: ${path}`)
  return 0
}
