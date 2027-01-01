// GroveSpec project model — the filesystem-bound layer: find the root, resolve config
// paths, read tasks and the tree. All paths are kept forward-slashed from the moment
// they are built, so every printed path is identical across platforms.
import { existsSync, statSync, lstatSync, readFileSync, readdirSync, writeFileSync, renameSync, linkSync, chmodSync, rmSync } from 'node:fs'
import { dirname, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  fmValue, treeRows, blockedIds, schValue, cfgValue, topValue,
  listItems, itemValue, splitLines, duplicateFrontmatterKeys, duplicateTopKeys,
  duplicateNestedKeys, duplicateListItemKeys, frontmatterBoundaryProblem, MUST_FIX_CATEGORIES,
  ID, useIdPrefix
} from './core.mjs'

const fwd = p => p.replace(/\\/g, '/')

// Stage beside the target, then rename — never write in place. writeFileSync truncates
// before it writes, so dying mid-write leaves a half file wearing the real name; a
// rename either lands whole or not at all. The stage sits NEXT TO the target (rename is
// atomic only within one filesystem), never in a temp dir. On Windows a read-only
// target rejects the rename with EPERM — clear the attribute and retry once, loudly
// failing otherwise (a state write that quietly does nothing is worse than a crash).
export function writeAtomic (path, text) {
  const tmp = `${path}.tmp-${process.pid}`
  writeFileSync(tmp, text)
  try {
    renameSync(tmp, path)
  } catch (e) {
    if (e.code === 'EPERM' || e.code === 'EACCES') {
      try { chmodSync(path, 0o666) } catch { /* absent/unfixable — the retry answers */ }
      try { renameSync(tmp, path); return } catch { /* fall through to cleanup+throw */ }
    }
    try { rmSync(tmp, { force: true }) } catch { /* the throw below names the failure */ }
    throw e
  }
}

// The bundle's own .gitignore (`!bin/` · `!review/*.log` — README "Using it") is shipped
// twice: npm drops every .gitignore from a package, even one listed in `files`, so a
// bundle unpacked from npm arrives without it, and a project rule like `bin/` then keeps
// the runtime out of git (a fresh clone has none). templates/gitignore carries the same
// bytes, and init's runtime step (`hooks install|remove` — grovespec.mjs) puts them back.
export const BUNDLE_IGNORE = '.grovespec/.gitignore'
export const BUNDLE_IGNORE_TEMPLATE = '.grovespec/templates/gitignore'

// 'present' — any entry at that name, a dangling link included: an edited, emptied or
// linked file is the project's choice and is never replaced · 'restorable' — absent, and
// the template is a file · 'no-template' — an older bundle, or no install here ·
// { failed } — the name could not be read, which is never folded into "absent".
export function bundleIgnoreState (root) {
  try { lstatSync(`${root}/${BUNDLE_IGNORE}`); return 'present' } catch (e) {
    if (e.code !== 'ENOENT') return { failed: e.code ?? e.message }
  }
  try { return statSync(`${root}/${BUNDLE_IGNORE_TEMPLATE}`).isFile() ? 'restorable' : 'no-template' } catch { return 'no-template' }
}

// Put the template's bytes back — only into an absent name. Staged whole beside the
// target, then published by hard link, which fails on an existing name (EEXIST) instead
// of replacing it: the file appears complete or not at all — a half-written one would
// never be repaired, since an existing file is left alone. A filesystem without hard
// links gets an exclusive create (still never a replace). Returns 'restored', or the
// state that stopped it.
export function restoreBundleIgnore (root) {
  const st = bundleIgnoreState(root)
  if (st !== 'restorable') return st
  const target = `${root}/${BUNDLE_IGNORE}`
  const tmp = `${target}.tmp-${process.pid}`
  try {
    const bytes = readFileSync(`${root}/${BUNDLE_IGNORE_TEMPLATE}`)
    writeFileSync(tmp, bytes)
    try { linkSync(tmp, target) } catch (e) {
      if (e.code === 'EEXIST') return 'present'
      writeFileSync(target, bytes, { flag: 'wx' })
    }
    return 'restored'
  } catch (e) {
    return e.code === 'EEXIST' ? 'present' : { failed: e.code ?? e.message }
  } finally {
    try { rmSync(tmp, { force: true }) } catch { /* left as .tmp-<pid> scratch, which validate already skips */ }
  }
}

export function scriptDir () {
  return fwd(dirname(fileURLToPath(import.meta.url)))   // .../.grovespec/bin/lib
}

// Walk up from CWD for a .grovespec/ dir; fallback: the install the script sits in.
export function findRoot () {
  let d = fwd(process.cwd())
  while (true) {
    if (existsSync(`${d}/.grovespec`) && statSync(`${d}/.grovespec`).isDirectory()) return d
    const up = fwd(dirname(d))
    if (up === d) break
    d = up
  }
  return fwd(dirname(dirname(dirname(scriptDir()))))    // lib -> bin -> .grovespec -> root
}

// The format this runtime reads. A project stamped anything else gets ONE answer —
// which migration path — and no verdict about anything else: a project written by a
// different format can satisfy every rule spelled here while meaning something else.
// The gate sits at the dispatcher, not inside validate: `next`, `approve`, `pin` judge
// and WRITE project state too, and a boundary only one command respects is not a
// boundary. Returns the refusal message, or null when this runtime may proceed.
// No config at all = pre-init; each command answers that in its own words.
// Format 1 is what GroveSpec 0.x wrote — stamped `version: 1`, or no version line at all
// (a pre-versioning install reads as format 1). Format 2 is GroveSpec 1.0's: nodes are
// SPEC-N under paths.specs. A pre-release 1.0 install carries the same stamp with its nodes
// still TASK-N under paths.tasks (tasksLayout) — so does a format-1 project between
// `migrate packages` and `migrate specs`. This runtime moves both, so `migrate`
// (migrating) reads them; every other command names the moves and stops.
export const FORMAT = '2'
const SPECS_MOVE = 'grovespec migrate specs'
// A format-2 stamp over TASK-N nodes: the config still names paths.tasks (every template
// before the rename wrote it, and `migrate specs` renames it) — or, with neither key, the
// default docs/tasks/ is on disk.
export function tasksLayout (root, text) {
  if (cfgValue(text, 'paths', 'tasks') !== '') return true
  if (cfgValue(text, 'paths', 'specs') !== '') return false
  return existsSync(`${root}/docs/tasks`)
}
export function versionRefusal (root, { migrating = false } = {}) {
  let text
  try { text = readFileSync(`${root}/.grovespec/config.yaml`, 'utf8') } catch { return null }
  if (duplicateTopKeys(text).includes('version')) {
    return `${root}/.grovespec/config.yaml  top-level field 'version' appears more than once — the format boundary is ambiguous; keep it once, then re-run`
  }
  const v = topValue(text, 'version')
  if (v === FORMAT) {
    if (migrating || !tasksLayout(root, text)) return null
    return `${root}/.grovespec/config.yaml  version '${FORMAT}' with its nodes still TASK-N under paths.tasks — this runtime reads a node as a spec, SPEC-N under paths.specs. Move it once, between steps, and commit the run on its own: ${SPECS_MOVE} — it renames the node files and every reference to them`
  }
  if (v === '' || v === '1') {
    if (migrating) return null
    return `${root}/.grovespec/config.yaml  ${v === '' ? 'no version: line (a pre-versioning install)' : "version '1'"} — format 1, written by GroveSpec 0.x; this runtime reads format ${FORMAT}. Move it once, between steps, committing each run on its own: grovespec migrate changelog · grovespec migrate issues · grovespec migrate packages · ${SPECS_MOVE} — each says when it has nothing to move; packages stamps version: ${FORMAT} and specs renames the nodes`
  }
  return `${root}/.grovespec/config.yaml  version '${v}' — this runtime reads format ${FORMAT} and answers nothing across that boundary: upgrade the runtime (or fix the stamp), then re-run`
}

// `lang` deliberately remains reachable across an unreadable version/path boundary,
// but it still must not pick the first of two conflicting language declarations.
export function languageRefusal (root) {
  let text
  try { text = readFileSync(`${root}/.grovespec/config.yaml`, 'utf8') } catch { return null }
  return duplicateTopKeys(text).includes('language')
    ? `${root}/.grovespec/config.yaml  top-level field 'language' appears more than once — config.language is ambiguous; keep it once, then re-run`
    : null
}

export class Project {
  constructor () {
    this.root = findRoot()
    this.configPath = `${this.root}/.grovespec/config.yaml`
    this.configText = this.#read(this.configPath) ?? ''
    // A project in format 1, or in format 2 with TASK-N nodes, is read only by `migrate` (the
    // dispatcher refuses the rest): its nodes are TASK-N under paths.tasks. Format 2 — and a
    // project with no config yet — names them SPEC-N under paths.specs. core's readers follow
    // the prefix set here.
    this.legacyIds = this.configText !== '' &&
      (topValue(this.configText, 'version') !== FORMAT || tasksLayout(this.root, this.configText))
    useIdPrefix(this.legacyIds ? 'TASK' : 'SPEC')
    this.specsKey = this.legacyIds ? 'tasks' : 'specs'
    let schemaPath = `${this.root}/.grovespec/schema`
    if (!existsSync(schemaPath)) schemaPath = `${dirname(scriptDir())}/../schema`.replace(/\\/g, '/')
    this.schemaText = this.#read(fwd(schemaPath)) ?? ''
    // Every spelling git will never print is a comparison that will never match:
    // `./src/`, `src//`, `a/../src/`, `.` all named real paths while the dirty-tree
    // and fresh filters compared their raw spelling against git's canonical output —
    // a dirty src read as clean and the machine gate passed over it. So: canonicalize
    // to ONE form, and REFUSE what has no in-project form at all. Refusals land in
    // `pathProblems`; the dispatcher turns them into a refusal for every command but
    // validate (a config the filters cannot faithfully apply must not quietly filter
    // nothing — and validate is the command that explains why).
    //
    // Separators are unified BEFORE normalize, not after: on POSIX a backslash is an
    // ordinary character, so `a\..\src\` survived normalize untouched and then became
    // the coordinate `a/../src` — a path the filesystem reads as `src` and git never
    // names. One logical separator first, then one canonical form.
    this.pathProblems = []
    const cfg = (key, dflt) => {
      const raw = cfgValue(this.configText, 'paths', key)
      let v = raw === '' ? dflt : raw
      // Absolute in either dialect, plus drive-relative (`C:src` — no separator after
      // the colon, so a slash test misses it while Windows resolves it per-drive).
      const abs = /^([A-Za-z]:|[\\/])/.test(v)
      v = normalize(v.replace(/\\/g, '/')).replace(/\\/g, '/').replace(/\/+$/, '')
      if (abs || v === '.' || v === '' || v === '..' || v.startsWith('../')) {
        this.pathProblems.push(`paths.${key}: '${raw}' — must be a relative path inside the project (not absolute or drive-relative, not '..' escaping it, not the project root itself)`)
        v = dflt.replace(/\/+$/, '')                     // predictable shape; the refusal is what gates
      } else {
        // …and it must be spelled the way the filesystem spells it. On Windows (and a
        // case-insensitive macOS volume) `SRC/` opens the real `src/` while git keeps
        // printing `src/` — the comparison then misses forever and a dirty tree reads
        // as clean. Directory listings are case-EXACT everywhere, so ask them —
        // but only when the configured spelling actually OPENS something: on a
        // case-SENSITIVE volume a look-alike neighbour (`Findings.md` beside a
        // not-yet-created `findings.md`) is a different file, not an alias, and
        // flagging it blocked a perfectly normal "created later" path. existsSync
        // answers with the volume's own semantics, so the same code is right on both.
        let dir = this.root
        for (const seg of v.split('/')) {
          let names
          try { names = readdirSync(dir) } catch { break }   // not created yet — nothing to judge
          if (!names.includes(seg)) {
            if (existsSync(`${dir}/${seg}`)) {
              const alias = names.find(n => n.toLowerCase() === seg.toLowerCase())
              this.pathProblems.push(`paths.${key}: '${raw}' — the path opens, but on disk it is spelled '${alias ?? '(a different form)'}', not '${seg}'; git prints the real spelling, so a differing one never matches`)
            }
            break
          }
          dir = `${dir}/${seg}`
        }
      }
      return `${this.root}/${v}`
    }
    this.specsDir = cfg(this.specsKey, `docs/${this.specsKey}/`)
    this.treePath = cfg('tree', 'docs/tree.md')
    this.briefPath = cfg('brief', 'docs/brief.md')
    this.convPath = cfg('conventions', 'docs/conventions.md')
    this.srcDir = cfg('src', 'src/')
    this.testsDir = cfg('tests', 'tests/')
    this.reviewDir = cfg('review', '.grovespec/review/')
    // The backlog: one markdown file per issue, in a kanban board's issue format (redesign
    // phase 1). The three file backlogs before it are legacy — still counted, read by
    // `migrate issues`, never written by a step.
    this.issuesDir = cfg('issues', 'docs/issues/')
    this.findingsPath = cfg('findings', 'docs/findings.md')
    this.restructuringPath = cfg('restructuring', 'docs/restructuring.md')
    this.requestsPath = cfg('requests', 'docs/requests.md')
    // Read for its RULES, not its contents: nothing here opens ref/, but plan and grow
    // write the frozen intent records there. A path this runtime never validated could
    // send them outside the project entirely (`ref: ../outside-ref/`) — every
    // configured path answers to the same rules, or the unchecked one is the way out.
    this.refDir = cfg('ref', 'docs/ref/')
    // The work packages — one WP-N.md each (redesign phase 2): plan writes them, the runtime
    // moves their status. An owned path like the rest.
    this.packagesDir = cfg('packages', 'docs/packages/')
    // The review dir is the one path whose CONTENTS get filtered out of what reviewers
    // read (`diff` holds gate records out of the cycle body). So it must not contain, or
    // sit inside, any other configured path: `review: src` made a cycle's real code
    // changes vanish under "1 gate record(s) held out … nothing of this node to diff",
    // and no check said a word. The filter is only honest while the two regions are
    // disjoint — a containment is refused here rather than filtered wrongly there.
    // ONE layout rule for every configured path, because every consumer that skips a
    // GroveSpec-owned region (diff and the result seal skip review · issues; fresh and the
    // hook skip all of them) is only honest while the regions are disjoint. The rule was
    // first written for review alone, then an external review opened the same class three
    // more times (v0.31.0: `issues: src/`, `issues: .grovespec/bin/`, `issues:` under
    // `.grovespec/run.lock/` — deleted with the lock — and `ref: src/` hiding code from fresh).
    //   · an owned path overlaps neither the product (src · tests) nor another owned path —
    //     the product paths may overlap each other (tests inside src is a real layout);
    //   · `.grovespec/` is the runtime's: no owned path but review lives there, and review
    //     only in a subdirectory of its own, never in or around a runtime name. A runtime
    //     file added under .grovespec/ joins RUNTIME_NAMES, or this rule has a hole.
    const asRel = p => p.slice(this.root.length + 1)
    const inside = (a, b) => a === b || a.startsWith(`${b}/`)
    const product = [['src', this.srcDir], ['tests', this.testsDir]]
    const owned = [['review', this.reviewDir], [this.specsKey, this.specsDir], ['tree', this.treePath], ['brief', this.briefPath],
      ['conventions', this.convPath], ['ref', this.refDir], ['issues', this.issuesDir], ['packages', this.packagesDir],
      ['findings', this.findingsPath], ['restructuring', this.restructuringPath], ['requests', this.requestsPath]]
    const RUNTIME_NAMES = ['config.yaml', 'bin', 'schema', 'templates', 'VERSION', 'run.lock', 'packages.yaml',
      'waits.yaml', 'candidates.yaml', '.gitignore', '.gitattributes', 'LICENSE', 'NOTICE', 'TRADEMARK.md']
    const hides = (key, other) => other === 'src' || other === 'tests' ? 'real code' : `the ${other} artifact`
    const overlapMsg = (a, ra, b, rb) => a === 'review'
      ? `paths.review: '${ra}' overlaps paths.${b}: '${rb}' — everything under the review dir is held out of the cycle diff, so an overlap would hide ${hides(a, b)} from the cold reviewers under a "gate record" count; give the review dir a region of its own`
      : `paths.${a}: '${ra}' overlaps paths.${b}: '${rb}' — GroveSpec holds its own regions out of what fresh, the hook, the cycle diff and the result seal check, so an overlap would hide ${hides(a, b)} from them; give paths.${a} a region of its own`
    for (let i = 0; i < owned.length; i++) {
      const [a, pa] = owned[i]; const ra = asRel(pa)
      for (const [b, pb] of [...product, ...owned.slice(i + 1)]) {
        const rb = asRel(pb)
        if (inside(ra, rb) || inside(rb, ra)) this.pathProblems.push(overlapMsg(a, ra, b, rb))
      }
      if (a === 'review') {
        for (const name of RUNTIME_NAMES) {
          const c = `.grovespec/${name}`
          if (inside(c, ra) || inside(ra, c)) {
            this.pathProblems.push(`paths.review: '${ra}' overlaps GroveSpec control path '${c}' — gate records cannot contain, or sit inside, runtime/config/schema paths because review filtering would hide control changes`)
            break
          }
        }
      } else if (inside(ra, '.grovespec')) {
        this.pathProblems.push(`paths.${a}: '${ra}' is inside .grovespec/ — that directory belongs to the runtime (its lock is deleted after every command, its files are held out of review); only paths.review may live there`)
      }
      // Nor in the hosts' territory: fresh and the hook skip it whole, and uninstall deletes
      // the skill bundles under it (`issues: .agents/skills/grovespec-backlog` lost its issues).
      const host = HOST_PATHS.find(h => inside(ra, h))
      if (host) this.pathProblems.push(`paths.${a}: '${ra}' is inside '${host}' — that belongs to git or an agent host (fresh and the hook skip it, uninstall removes GroveSpec's skills there); give paths.${a} a place in the project's own tree`)
    }
    this.#cache = new Map()
  }

  #cache
  #read (p) {
    try { return readFileSync(p, 'utf8') } catch { return null }
  }
  listDir (d) { return readdirSync(d) }
  read (p) {                                             // cached — one run is a snapshot
    if (!this.#cache.has(p)) this.#cache.set(p, this.#read(p))
    return this.#cache.get(p)
  }

  sch (key) { return schValue(this.schemaText, key) }

  // ---- tasks ----
  specFiles () {                                         // mirrors `ls SPEC-*.md` (byte order)
    let names
    try { names = readdirSync(this.specsDir) } catch { return [] }
    return names.filter(n => n.startsWith(`${ID}-`) && n.endsWith('.md')).sort()
      .map(n => `${this.specsDir}/${n}`)
  }
  tidOf (file) { return file.slice(file.lastIndexOf('/') + 1).replace(/\.md$/, '') }
  specPath (tid) { return `${this.specsDir}/${tid}.md` }
  // A node's Change Log lives in a file of its own beside the spec (v0.28.0): every step
  // and every cold reviewer reads the spec whole, and the history had grown to 35-60% of
  // it. The spec's `## Change Log` section keeps one link line to this file.
  changelogDir () { return `${this.specsDir}/changelog` }
  changelogPath (tid) { return `${this.specsDir}/changelog/${tid}.md` }
  changelogRel (tid) { return this.changelogPath(tid).slice(this.root.length + 1) }   // as a message names it
  changelogFiles () {
    let names
    try { names = readdirSync(this.changelogDir()) } catch { return [] }
    return names.filter(n => n.startsWith(`${ID}-`) && n.endsWith('.md')).sort()
      .map(n => `${this.changelogDir()}/${n}`)
  }
  fm (file, key) {
    const t = this.read(file)
    return t === null ? '' : fmValue(t, key)
  }
  fmOf (tid, key) {                                      // '' when the file is missing
    const p = this.specPath(tid)
    return this.read(p) === null ? '' : fmValue(this.read(p), key)
  }
  statusOf (tid) { return this.fmOf(tid, 'status') }
  nameOf (tid) { return this.fmOf(tid, 'name') }
  roleOf (tid) { return this.fmOf(tid, 'role') }
  blockedIdsOf (file) { return blockedIds(this.fm(file, 'blocked_by')) }

  // ---- tree ----
  treeText () { return this.read(this.treePath) ?? '' }
  rows () { return treeRows(this.treeText()) }
  treeIds () { return this.rows().map(r => r.tid) }
  parentOf (tid) { const r = this.rows().find(r => r.tid === tid); return r ? r.parent : '' }
  childrenOf (tid) { return this.rows().filter(r => r.parent === tid).map(r => r.tid) }

  // ---- review-state files (the gates' evidence) ----
  reviewFiles () {                                       // every *.yaml in the review dir
    let names
    try { names = readdirSync(this.reviewDir) } catch { return [] }
    return names.filter(n => n.endsWith('.yaml')).sort().map(n => `${this.reviewDir}/${n}`)
  }
  duplicateKeyProblems () {
    const out = []
    for (const key of duplicateTopKeys(this.configText)) {
      out.push(`${this.configPath}  top-level field '${key}' appears more than once — config routing would be ambiguous`)
    }
    for (const parent of ['paths', 'review', 'milestone', 'packages', 'publish']) {
      for (const key of duplicateNestedKeys(this.configText, parent)) {
        out.push(`${this.configPath}  ${parent} field '${key}' appears more than once — config routing would be ambiguous`)
      }
    }
    for (const key of duplicateTopKeys(this.schemaText)) {
      out.push(`schema  field '${key}' appears more than once — validation rules would be ambiguous`)
    }
    for (const file of this.specFiles()) {
      for (const key of duplicateFrontmatterKeys(this.read(file) ?? '')) {
        out.push(`${file}  frontmatter field '${key}' appears more than once — routing would be ambiguous`)
      }
    }
    for (const file of this.reviewFiles()) {
      const text = this.read(file) ?? ''
      for (const key of duplicateTopKeys(text)) {
        out.push(`${file}  top-level field '${key}' appears more than once — gate state would be ambiguous`)
      }
      for (const key of duplicateNestedKeys(text, 'last_test')) {
        out.push(`${file}  last_test field '${key}' appears more than once — test evidence would be ambiguous`)
      }
      for (const { list, index, key } of duplicateListItemKeys(text,
        ['strategies', 'checks', 'found', 'rounds', 'open_issues', 'followups', 'adjudications'])) {
        out.push(`${file}  ${list}[${index}] field '${key}' appears more than once — gate evidence would be ambiguous`)
      }
    }
    return out
  }
  frontmatterProblems () {
    const out = []
    for (const file of this.specFiles()) {
      const problem = frontmatterBoundaryProblem(this.read(file) ?? '')
      if (problem !== null) out.push(`${file}  ${problem} — spec state and routing cannot be read safely`)
    }
    return out
  }
  reviewYamlPath (id) { return `${this.reviewDir}/${id}.review.yaml` }
  refIndexPath () { return `${this.refDir}/index.md` }
  reviewStatus (path) {                                  // '' when the file is missing
    const t = this.read(path)
    return t === null ? '' : topValue(t, 'status')
  }
  originOf (tid) { return this.fmOf(tid, 'origin') }
  approvedBy (path) {                                    // '' = field absent (legacy record)
    const t = this.read(path)
    return t === null ? '' : topValue(t, 'approved_by')
  }

  resultSealReady (id) {
    const text = this.read(this.reviewYamlPath(id))
    return text !== null && topValue(text, 'reviewed_commit') !== ''
  }
  treeSealReady () {
    const text = this.read(this.treeYamlPath())
    return text !== null && topValue(text, 'tree_digest') !== '' &&
      topValue(text, 'source_scope_digest') !== '' &&
      topValue(text, 'tree_evidence_mode') !== '' && topValue(text, 'tree_evidence_digest') !== ''
  }

  // A package's result gate the machine took and nobody has ratified yet — named by `status`
  // and `validate` every run: an auto-approved package is not a human-approved one.
  unratified (id) { return this.approvedBy(this.reviewYamlPath(id)) === 'machine' }
  // Every followup across every gate record — the parked later-work, in one sweep. Legacy:
  // node records (before the package gate) carried them; a package record has none — the
  // backlog is the issue files.
  // This is what `followups` lists and what routes `next` to plan once the tree is done:
  // parked work must never be invisible at the driver's terminal line.
  allFollowups () {
    const out = []
    for (const f of this.reviewFiles()) {
      let tid, lane
      const m = f.match(/\/(?:TASK|SPEC)-([0-9]+)\.(verify|review)\.yaml$/)
      if (m) { tid = `${ID}-${m[1]}`; lane = m[2] === 'verify' ? 'spec' : 'result' } else if (f.endsWith('/tree.verify.yaml')) { tid = 'tree'; lane = 'tree' } else continue
      for (const it of listItems(this.read(f) ?? '', 'followups')) {
        out.push({
          tid,
          lane,
          kind: itemValue(it, 'kind'),
          family: itemValue(it, 'family'),
          // The fixed-handling class a planning pass groups by; legacy records carry
          // severity instead, shown as-is until the node next reopens.
          category: itemValue(it, 'category'),
          severity: itemValue(it, 'severity'),
          what: itemValue(it, 'what'),
          text: it
        })
      }
    }
    return out
  }
  // Unchecked `- [ ]` items in a legacy backlog file (findings.md · restructuring.md · requests.md).
  backlogItemCount (p) {
    const t = this.read(p)
    if (t === null) return 0
    return splitLines(t).filter(l => /^[ \t]*- \[ \]/.test(l)).length
  }
  // The same items at severity critical — read by the one parser `migrate issues` uses.
  backlogUrgentCount (p) {
    const t = this.read(p)
    if (t === null) return 0
    return splitLines(t).filter(l => legacyItemSeverity(l) === 'critical').length
  }
  // An open issue that can open a milestone: critical, or a request the person put off — plan's
  // own rule (a milestone opens for main requirements, put-off items and critical defects).
  // `high` waits for the person's pick: routing it let every retro's must-fix open the next
  // milestone, and the loop ran on.
  issueOpens (i) {
    return i.status.toLowerCase() === 'open' &&
      (/^critical$/i.test(i.severity.trim()) || /^request\b/i.test(i.source.trim()))
  }
  // ---- issues (the backlog — one file each, a kanban board's issue format) ----
  issueFiles () {                                        // ISSUE-N.md, by number
    let names
    try { names = readdirSync(this.issuesDir) } catch { return [] }
    return names.filter(n => /^ISSUE-[0-9]+\.md$/.test(n))
      .sort((a, b) => Number(a.slice(6, -3)) - Number(b.slice(6, -3)))
      .map(n => `${this.issuesDir}/${n}`)
  }
  issueOf (file) {
    const text = this.read(file) ?? ''
    return {
      id: file.slice(file.lastIndexOf('/') + 1, -3),
      title: (splitLines(text).find(l => /^#[ \t]/.test(l)) ?? '').replace(/^#[ \t]+/, '').trim(),
      status: issueSection(text, 'Status', true),
      severity: issueSection(text, 'Severity'),
      type: issueSection(text, 'Type'),
      source: issueSection(text, 'Source'),
      nodes: issueSection(text, 'Nodes').match(new RegExp(`\\b${ID}-[0-9]+\\b`, 'g')) ?? []
    }
  }
  // The open ones — Status `Open` — are the parked backlog a plan picks from.
  openIssues () {
    return this.issueFiles().map(f => this.issueOf(f)).filter(i => i.status.toLowerCase() === 'open')
  }
  // Everything parked for a later planning pass: followups + open issues + the legacy
  // backlog files. `routed` is the must-fix share of the followups — real defects parked
  // for a contract change — counted apart so they never sink into the record list
  // (measured: 8 among 990, one an easy abuse, unseen for two weeks).
  backlogCounts () {
    const all = this.allFollowups()
    const followups = all.length
    const routed = all.filter(f => MUST_FIX_CATEGORIES.includes(f.category.replace(/^(['"])(.*)\1$/, '$2').trim())).length
    const findings = this.backlogItemCount(this.findingsPath)
    const restructuring = this.backlogItemCount(this.restructuringPath)
    const requests = this.backlogItemCount(this.requestsPath)
    const issues = this.openIssues().length
    // What among the legacy backlog can open a milestone — what the migrations turn into a
    // critical issue: a findings/restructuring line tagged [critical], a security-hole followup.
    // Counted apart so a project that has not migrated yet routes like one that has.
    const unq = s => s.replace(/^(['"])(.*)\1$/, '$2').trim()
    const urgent = this.backlogUrgentCount(this.findingsPath) + this.backlogUrgentCount(this.restructuringPath) +
      all.filter(f => unq(f.category) === 'security-hole').length
    return { followups, routed, urgent, findings, restructuring, requests, issues, total: followups + findings + restructuring + requests + issues }
  }

  // What GroveSpec itself owns or a host keeps for itself, relative to the root: the
  // runtime and its records, the ledger documents, the agent hosts' directories and
  // instruction files, and the repository's own git settings. Everything else in the project is the product — code and the
  // resources beside it — and `fresh` and the routing hook watch all of it (v0.24.0;
  // they watched src/tests only, so an art or config change made outside the skills
  // went unrecorded while the result seal already covered it).
  ownPaths () {
    const rel = p => p.slice(this.root.length + 1)
    return ['.grovespec', rel(this.specsDir), rel(this.treePath), rel(this.briefPath), rel(this.convPath),
      rel(this.refDir), rel(this.issuesDir), rel(this.packagesDir), rel(this.findingsPath), rel(this.restructuringPath), rel(this.requestsPath),
      rel(this.reviewDir), ...HOST_PATHS]
  }

  forget () { this.#cache.clear() }        // after a write, re-read from disk
  // ---- the tree gates (two questions, one record file) ----
  // Planned nodes and no tree record at all: the first decomposition (greenfield plan #0).
  // Later structure changes arm the gate through a fresh tree record (reopen tree).
  hasSketch () { return this.read(this.treeYamlPath()) === null && this.specFiles().some(f => this.fm(f, 'status') === 'planned') }
  hasMapped () { return this.specFiles().some(f => this.fm(f, 'origin') === 'mapped') }
  // Any SPEC-level gate record at all. Once node work has entered the gates, a mapped
  // survey was accepted de facto — pre-fidelity-era projects mid-build must not
  // suddenly re-arm a gate they never had.
  nodeGateEvidence () {
    return this.reviewFiles().some(f => !f.endsWith('/tree.verify.yaml'))
  }
  treeYamlPath () { return `${this.reviewDir}/tree.verify.yaml` }
  // Which question the tree gate is asking right now:
  //   'decomposition' — planned nodes and no tree record yet: is this the right decomposition? (D1–D5)
  //   'fidelity'      — a pristine mapped (brownfield) tree: is it an accurate survey
  //                     of the code? (the map is an agent's claim too — never self-vouched)
  //   A fresh, undecided tree record also arms decomposition on an already-built tree:
  //   plan/revise may change only shape/refs, so no sketch status exists to carry that
  //   fact across the normal one-step/session boundary.
  //   ''              — no tree gate armed.
  treeGateKind () {
    if (this.hasSketch()) return 'decomposition'
    const treeRecord = this.read(this.treeYamlPath())
    if (treeRecord !== null) {
      const status = topValue(treeRecord, 'status')
      const approvedBy = topValue(treeRecord, 'approved_by')
      const undecided = (status === 'in-progress' || status === 'escalated') &&
        approvedBy !== 'human' && approvedBy !== 'machine'
      const awaitingDecision = status === 'passed' && approvedBy === 'pending'
      if (undecided || awaitingDecision) {
        const explicit = topValue(treeRecord, 'tree_evidence_mode')
        if (explicit === 'fidelity' || explicit === 'decomposition') return explicit
        // Legacy initial brownfield records predate the explicit cycle marker. Only
        // that pristine state falls back to fidelity; every explicitly reopened tree
        // writes its mode before the first cold round.
        if (this.hasMapped() && !this.nodeGateEvidence()) return 'fidelity'
        return 'decomposition'
      }
    }
    if (this.hasMapped() && !this.nodeGateEvidence()) return 'fidelity'
    return ''
  }
  // The gate opens only on a verdict a HUMAN approved. `passed` alone is the cold
  // cycle's verdict — with `approved_by: pending` nobody has looked yet, and a driver
  // that treats that as open builds forty nodes on an unapproved decomposition.
  // A legacy record (no approved_by field) keeps its pre-field meaning: open.
  treeGatePending () {
    if (this.treeGateKind() === '') return false
    const st = this.reviewStatus(this.treeYamlPath())
    if (st !== 'passed') return true
    const ab = this.approvedBy(this.treeYamlPath())
    return !(ab === 'human' || ab === '')
  }
  // Sub-state for callers that word their message by it: the cycle passed but the
  // human's approval is what is missing (vs. the cold verify not having run/passed).
  treeAwaitingHuman () {
    return this.treeGateKind() !== '' &&
      this.reviewStatus(this.treeYamlPath()) === 'passed' &&
      this.approvedBy(this.treeYamlPath()) === 'pending' &&
      this.treeSealReady()
  }

}

// One section's first non-blank line. Status is read at its first heading (it sits above
// the Description); the rest at their last, so a Description quoting a `## Severity` line
// does not shadow the real one below it.
export function issueSection (text, name, first = false) {
  const lines = splitLines(text)
  const re = new RegExp(`^##[ \\t]+${name}[ \\t]*$`, 'i')
  const at = first ? lines.findIndex(l => re.test(l)) : lines.findLastIndex(l => re.test(l))
  if (at === -1) return ''
  for (let i = at + 1; i < lines.length && !/^##?[ \t]/.test(lines[i]); i++) {
    if (lines[i].trim() !== '') return lines[i].trim()
  }
  return ''
}

export const HOST_PATHS = ['.git', '.gitignore', '.gitattributes', '.claude', '.codex', '.agents', '.vscode', '.idea', 'CLAUDE.md', 'AGENTS.md']

export const GATE_MSG = 'decomposition gate pending — the tree (new, or changed by a plan) has not passed its cold verify. Run the tree gate first (grovespec-plan: fix → human approval); package work starts after that.'
// A legacy backlog line (findings.md · restructuring.md · requests.md): `- [ ]`, then the item,
// which may open with a severity tag. The ONE reading — the backlog count, the routing and
// `migrate issues` share it, so an item means the same before and after it is migrated.
export const LEGACY_UNCHECKED = /^([ \t]*- )\[ \]([ \t]?)(.*?)(\r?)$/
export const LEGACY_SEVERITY = /^\[(low|medium|high|critical)\][ \t]*/i
// The item's severity (its tag, else medium), or null when the line is no unchecked item.
export function legacyItemSeverity (line) {
  const m = LEGACY_UNCHECKED.exec(line)
  if (m === null) return null
  const tag = LEGACY_SEVERITY.exec(m[3].trim())
  return tag ? tag[1].toLowerCase() : 'medium'
}

export const SURVEY_MSG ='survey fidelity gate pending — this tree was mapped from existing code but never cold-verified against it. Run its fidelity gate first (grovespec-init: accuracy check → human approval); package work starts after that.'
// The skill that runs each tree gate: the decomposition belongs to plan, the brownfield
// survey's fidelity check to init (redesign phase 2 — no separate verify step).
export const treeSkill = kind => kind === 'fidelity' ? 'grovespec-init' : 'grovespec-plan'
// The pending-gate message, worded by which question is armed — and by what is still
// missing: once the cold verify passed, telling status/check readers to "run
// the tree gate first" sent them back to a gate already done (next words
// that state itself).
export const treeGateMsg = P => {
  const kind = P.treeGateKind()
  if (P.treeAwaitingHuman()) return `${kind === 'fidelity' ? 'survey fidelity' : 'decomposition'} gate — the cold verify passed; only your approval is missing (look at the tree, or on a re-verify the delta since your last approval, then grovespec approve tree --human). Package work starts after that.`
  return kind === 'fidelity' ? SURVEY_MSG : GATE_MSG
}
