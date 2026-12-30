// release · post · placeholders (0.33.0 — a 2026-12-22 user decision: the workflow is
// init → [main ⇄ release]; a work package is posted once; a version is in-house, test or service).
//
// The deterministic floor under grovespec-release and under posting a package. The checks a
// version needs — the tests, the security review, the final check — belong to the skill; this
// file answers the facts a step must not guess: which placeholders remain (by the naming rule,
// never a list someone keeps — a list nobody updates goes stale silently), where the last version
// of a kind was made, whether a version may be recorded now, and whether the work may be pushed.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { git, repoState, projectLog, NODE_COMMIT } from './git.mjs'
import { cfgValue } from './core.mjs'
import { packageState } from './packages.mjs'

const say = s => process.stdout.write(s + '\n')
export const RELEASE_KINDS = ['inhouse', 'test', 'service']
const KIND_WORDS = { inhouse: 'in-house', test: 'test', service: 'service' }
const unq = s => (s ?? '').trim().replace(/^(['"])(.*)\1$/, '$2')

// ── placeholders ────────────────────────────────────────────────────────────
// A placeholder is a tracked file whose name holds `.placeholder.` or that sits under a
// `placeholder/` (or `placeholders/`) directory, and a `PLACEHOLDER:` marker in a tracked
// text file. GroveSpec's own files and the spec documents are not the product, so a rule
// quoted there is not a placeholder. null = git could not be read.
// A tracked path that is the product's — not GroveSpec's own files, not the spec documents.
export function productFile (P) {
  const rel = p => p.slice(P.root.length + 1).replace(/\/$/, '')
  const owned = [P.reviewDir, P.specsDir, P.treePath, P.briefPath, P.convPath, P.refDir, P.issuesDir,
    P.packagesDir, P.findingsPath, P.restructuringPath, P.requestsPath].map(rel)
  const method = ['.grovespec', '.claude', '.agents', '.codex', 'CLAUDE.md', 'AGENTS.md']
  const inside = (f, d) => f === d || f.startsWith(`${d}/`)
  // …nor a node file under its name before `migrate specs` (TASK-N.md under the paths.tasks it renamed).
  return f => !owned.some(d => inside(f, d)) && !method.some(d => inside(f, d)) && !/(?:^|\/)TASK-[0-9]+\.md$/.test(f)
}

export function placeholders (P) {
  const ls = git(P.root, ['ls-files', '-z'])
  if (!ls.ok) return null
  const product = productFile(P)
  const files = ls.out.split('\0').filter(f => f !== '' && product(f) &&
    (/(^|\/)placeholders?\//i.test(f) || /\.placeholder\./i.test(f.slice(f.lastIndexOf('/') + 1))))
  const grep = git(P.root, ['grep', '-I', '-n', '-F', '-e', 'PLACEHOLDER:'])
  if (!grep.ok && grep.code !== 1) return null
  const markers = grep.out.split('\n').filter(l => l !== '' && product(l.slice(0, l.indexOf(':'))))
  return { files, markers }
}

export function cmdPlaceholders (P) {
  if (repoState(P.root) !== 'repo') { say('not a git repository — placeholders are counted among the tracked files'); return 2 }
  const ph = placeholders(P)
  if (ph === null) { say('git could not be read — nothing was counted'); return 2 }
  const n = ph.files.length + ph.markers.length
  if (n === 0) { say('placeholders: none'); return 0 }
  say(`placeholders: ${n} — ${ph.files.length} file(s) · ${ph.markers.length} marker(s)`)
  for (const f of ph.files) say(`  ${f}`)
  for (const m of ph.markers) say(`  ${m}`)
  return 0
}

// ── release ─────────────────────────────────────────────────────────────────
// One record per version: <paths.review>/release-<kind>-<N>.md, its frontmatter the facts
// (kind · name · anchor commit · the previous anchor of that kind · date), its body what the
// release step checked and the limits it ships with.
export function releases (P) {
  let names
  try { names = readdirSync(P.reviewDir) } catch { return [] }
  const out = []
  for (const f of names) {
    const m = f.match(/^release-(inhouse|test|service)-([0-9]+)\.md$/)
    if (m === null) continue
    let text = ''
    try { text = readFileSync(`${P.reviewDir}/${f}`, 'utf8') } catch { continue }
    const fm = k => unq((text.match(new RegExp(`^${k}:[ \\t]*(.*)$`, 'm')) ?? [])[1])
    out.push({ kind: m[1], n: Number(m[2]), file: f, name: fm('name'), anchor: fm('anchor'), date: fm('date') })
  }
  return out.sort((a, b) => a.kind === b.kind ? a.n - b.n : a.kind < b.kind ? -1 : 1)
}
const lastOf = (P, kind) => releases(P).filter(r => r.kind === kind).at(-1) ?? null

// What `next` adds when everything is closed: a version is the person's to start, so this is
// a suggestion, shown only while work was built since the newest version of any kind.
export function versionHint (P) {
  if (repoState(P.root) !== 'repo') return ''
  const all = projectLog(P)
  if (all === null) return ''
  const anchors = new Set(releases(P).map(r => r.anchor).filter(a => a !== ''))
  let built = 0
  for (const c of all) {
    if (anchors.has(c.h)) break
    if (NODE_COMMIT.test(c.s)) built++
  }
  return built === 0 ? '' : ' — a version when you are ready: grovespec-release (in-house · test · service)'
}

const RELEASE_USAGE = 'usage: grovespec release list | last <inhouse|test|service> | add <inhouse|test|service> <name…> [--body <file>]'

export function cmdRelease (P, args) {
  const sub = args[0] ?? ''
  if (sub === 'list') {
    const all = releases(P)
    if (all.length === 0) { say('no version yet'); return 0 }
    for (const r of all) say(`${r.kind} #${r.n}  ${r.name}  ${r.anchor.slice(0, 12)}  ${r.date}`)
    return 0
  }
  if (sub === 'last') {
    const kind = args[1] ?? ''
    if (!RELEASE_KINDS.includes(kind)) { say(RELEASE_USAGE); return 2 }
    const r = lastOf(P, kind)
    say(r === null ? 'none' : r.anchor)
    return 0
  }
  if (sub !== 'add') { say(RELEASE_USAGE); return 2 }
  const kind = args[1] ?? ''
  const words = []
  let body = null
  for (let i = 2; i < args.length; i++) {
    if (args[i] === '--body') {
      if (body !== null || i + 1 >= args.length) { say(RELEASE_USAGE); return 2 }
      try { body = readFileSync(args[++i], 'utf8').replace(/\r\n?/g, '\n').trim() } catch (e) { say(`--body '${args[i]}' cannot be read (${e.code ?? e.message}) — nothing was written`); return 2 }
      continue
    }
    if (args[i].startsWith('--')) { say(`unknown argument '${args[i]}' — refused, never ignored`); say(RELEASE_USAGE); return 2 }
    words.push(args[i])
  }
  const name = words.join(' ').trim()
  if (!RELEASE_KINDS.includes(kind) || name === '') { say(RELEASE_USAGE); return 2 }
  if (repoState(P.root) !== 'repo') { say('not a git repository — a version is a commit; nothing was written'); return 2 }
  const refusals = []
  const dirty = git(P.root, ['status', '--porcelain', '--untracked-files=no'])
  if (!dirty.ok) { say('git could not be read — nothing was written'); return 2 }
  if (dirty.out.trim() !== '') refusals.push('tracked files have uncommitted changes — a version is a committed state; commit the release step\'s fixes first')
  const live = packageState(P).packages.filter(p => p.live)
  if (live.length > 0) refusals.push(`${live.map(p => p.id).join(' · ')} still open — a version is made between packages`)
  const mustFix = P.openIssues().filter(i => /^(critical|high)$/i.test(i.severity.trim()))
  if (mustFix.length > 0) refusals.push(`${mustFix.length} open must-fix issue(s): ${mustFix.map(i => i.id).join(' · ')} — no version ships a known defect (fix it, or rule it a known limit with the person)`)
  if (kind === 'service') {
    const ph = placeholders(P)
    if (ph === null) refusals.push('placeholders could not be counted (git)')
    else if (ph.files.length + ph.markers.length > 0) refusals.push(`${ph.files.length + ph.markers.length} placeholder(s) remain — a service version ships final resources (grovespec placeholders lists them)`)
  }
  if (refusals.length > 0) {
    say(`not recorded — the ${KIND_WORDS[kind]} version "${name}":`)
    for (const r of refusals) say(`  · ${r}`)
    return 2
  }
  const head = git(P.root, ['rev-parse', 'HEAD'])
  if (!head.ok) { say('git could not be read — nothing was written'); return 2 }
  const prev = lastOf(P, kind)
  const n = Math.max(0, ...releases(P).filter(r => r.kind === kind).map(r => r.n)) + 1
  const path = `${P.reviewDir}/release-${kind}-${n}.md`
  const text = ['---', `kind: ${kind}`, `name: "${name.replace(/"/g, "'")}"`, `anchor: ${head.out.trim()}`,
    `previous: ${prev === null ? "''" : prev.anchor}`, `date: ${new Date().toISOString()}`, '---', '',
    body ?? 'Recorded by grovespec release add.', ''].join('\n')
  mkdirSync(P.reviewDir, { recursive: true })
  writeFileSync(path, text)
  say(`recorded the ${KIND_WORDS[kind]} version "${name}" at ${head.out.trim().slice(0, 12)} → ${path.slice(P.root.length + 1)} (commit it as the release's record)`)
  return 0
}

// ── post ────────────────────────────────────────────────────────────────────
// A closed package is posted once: what the push would send is scanned for secrets first, then
// pushed to the ONE remote and branch config `publish` names — never forced, never elsewhere.
// `publish.auto` off, or a branch whose push deploys, prints the command instead: a push that
// deploys is a version, and versions are the release step's.
const SECRET_NAMES = [
  [/(^|\/)\.env(\.[^/]*)?$/i, 'an .env file'], [/\.(pem|key|p12|pfx)$/i, 'a key file'],
  [/(^|\/)id_(rsa|dsa|ecdsa|ed25519)$/i, 'a private SSH key'], [/(^|\/)credentials\.json$/i, 'a credentials file']
]
const SAFE_NAME = /\.(example|sample|template|dist)$/i
// A token prefix is spelled with a one-letter class (gh[p]_), so this file never carries the
// literal prefix a secret scanner flags in the projects that vendor it.
const SECRET_LINES = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, 'a private key'], [/\bgh[p]_[A-Za-z0-9]{36}\b/, 'a GitHub token'],
  [/\bgithub_[p]at_[A-Za-z0-9_]{60,}\b/, 'a GitHub token'], [/\bA[K]IA[0-9A-Z]{16}\b/, 'an AWS access key'],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}\b/, 'a Slack token'], [/\bsk-[A-Za-z0-9_-]{20,}\b/, 'an API secret key'],
  [/\bAIza[0-9A-Za-z_-]{35}\b/, 'a Google API key']
]

// Every commit the push would send, not the tip alone: a secret removed by a later commit is
// still in the history that goes out (base = the remote branch; none yet = all of HEAD's history).
export function secretFindings (P, base) {
  const range = base === null ? ['HEAD'] : [`${base}..HEAD`]
  const out = new Set()
  const skip = f => f.startsWith('.grovespec/')
  const names = git(P.root, ['log', '--name-only', '--diff-filter=AMR', '--format=', ...range])
  if (!names.ok) return null
  for (const f of names.out.split('\n').filter(Boolean)) {
    if (skip(f) || SAFE_NAME.test(f)) continue
    const hit = SECRET_NAMES.find(([re]) => re.test(f))
    if (hit !== undefined) out.add(`${f}: ${hit[1]}`)
  }
  const d = git(P.root, ['log', '-p', '-U0', '--no-color', '--format=commit %h', ...range])
  if (!d.ok) return null
  let commit = ''
  let file = ''
  let line = 0
  for (const l of d.out.split('\n')) {
    if (l.startsWith('commit ')) { commit = l.slice(7).trim(); continue }
    if (l.startsWith('+++ ')) { file = l.slice(4).replace(/^b\//, ''); continue }
    const h = l.match(/^@@ -[0-9,]+ \+([0-9]+)/)
    if (h !== null) { line = Number(h[1]); continue }
    if (l.startsWith('+') && !skip(file)) {
      const hit = SECRET_LINES.find(([re]) => re.test(l))
      if (hit !== undefined) out.add(`${file}:${line} (commit ${commit}): ${hit[1]}`)
      line++
    }
  }
  return [...out]
}

export function cmdPost (P, id) {
  if (!/^WP-[0-9]+$/.test(id ?? '')) { say('usage: grovespec post WP-N'); return 2 }
  if (repoState(P.root) !== 'repo') { say('not a git repository — nothing to post'); return 2 }
  const pk = packageState(P).packages.find(p => p.id === id)
  if (pk === undefined) { say(`${id}: no such package`); return 2 }
  if (pk.status !== 'closed') { say(`${id} is ${pk.status} — a package is posted once it is closed (approve ${id} first)`); return 2 }
  const remote = unq(cfgValue(P.configText, 'publish', 'remote'))
  const branch = unq(cfgValue(P.configText, 'publish', 'branch'))
  const auto = unq(cfgValue(P.configText, 'publish', 'auto')) === 'true'
  const deploys = unq(cfgValue(P.configText, 'publish', 'deploys')) === 'true'
  if (remote === '' || branch === '') { say(`publish is not set up — config publish.remote and publish.branch (grovespec-init asks once); ${id} stays local`); return 1 }
  if (!git(P.root, ['remote', 'get-url', remote]).ok) { say(`publish.remote '${remote}' is not a remote of this repository — nothing was pushed`); return 2 }
  const ref = git(P.root, ['rev-parse', '--verify', '--quiet', `refs/remotes/${remote}/${branch}`])
  const base = ref.ok ? ref.out.trim() : null
  const found = secretFindings(P, base)
  if (found === null) { say('git could not be read — nothing was pushed'); return 2 }
  if (found.length > 0) {
    say(`not posted — what ${id} would push holds ${found.length} likely secret(s):`)
    for (const f of found) say(`  · ${f}`)
    say('a later commit that deletes them does not help — the push sends every commit; rewrite the commits that added them (and rotate the secret), then post again')
    return 2
  }
  const cmd = `git push ${remote} HEAD:${branch}`
  if (!auto || deploys) {
    say(`ready to post ${id}: ${cmd}${deploys ? ' — a push to that branch deploys, which is a version: run grovespec-release instead' : ' (publish.auto is off — run it yourself)'}`)
    return 0
  }
  const push = git(P.root, ['push', remote, `HEAD:${branch}`])
  if (!push.ok) {
    const lines = (push.err || push.out).trim().split('\n')
    const why = lines.find(l => /^( ! |error:|fatal:)/.test(l)) ?? lines.at(-1) ?? 'no message'
    say(`push failed — ${why.trim()}; nothing was forced (resolve it, then post again)`)
    return 1
  }
  say(`posted ${id}: ${remote}/${branch}`)
  return 0
}
