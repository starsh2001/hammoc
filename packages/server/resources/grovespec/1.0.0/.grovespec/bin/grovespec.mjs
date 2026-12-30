#!/usr/bin/env node
// grovespec — deterministic checks for a GroveSpec project.
//   validate   format + graph coherence + the record status against the packages (exit non-zero on any problem)
//   status     each node's record status (+ drift) + each package and where it stands + what waits on you
//              (--json: grovespec-status/v2 — the same model machine-readable)
//   check      [SPEC-N|WP-N] the packages that can be worked now / can this one / where a node stands
//   next [--auto]  the ONE step to run now. Human rulings are skipped; a clean sealed package
//              gate is named as a machine-takeable step in every mode
//   approve <WP-N|tree> [--human]  decide a sealed pass: verifies the seal covers the CURRENT
//              bytes (commit · bound green tests for a machine result), then closes the package
//              (its nodes built). Writes no evidence. `approve tree` is human-only
//   reopen tree decomposition|fidelity  a structure or refs change: the tree gate starts a fresh cycle
//   ratify WP-N…  the human coming back: stamps machine-taken gates as theirs
//   diff WP-N  the package's cycle diff, mechanically (its nodes' SPEC-N: commits after start WP-N: + working tree)
//   files SPEC-N  which code belongs to the node, across every cycle (derived, never stored)
//   test [WP-N|milestone]  run config review.test; with WP-N, record exit+log as the package's
//              evidence (the build hands over: open → review); `milestone` runs milestone.test
//              (else review.test) as the close run and records it for retro, bound to HEAD
//   fresh      out-of-band signals: product changes that skipped the skills (report)
//   followups  the open issues (+ legacy gate-record followups and backlog counts) — the
//              aggregate surface grovespec-plan structures into the next milestone
//   issue add --type bug|improvement --source <kind>[ — where] --severity … [--nodes …] <title…>
//              a backlog issue: allocates ISSUE-N (scan + the shared floor, like id) and writes
//              <paths.issues>/ISSUE-N.md in the board format; the description from --body or stdin
//   pin WP-N|tree  bind the gate to the bytes: the reviewed commit, or the tree's digests
//   id         the next node id, derived (highest ever seen + 1 — ids are never reused:
//              a merged-away node's number would hand its commits to the new node), and
//              never below what this repository already issued (its worktrees share that)
//   claim [list|<WP-N|tree> [step]|end|release <WP-N|tree>]  which worktree of this
//              repository works which package, or the tree: every package step and every
//              tree-wide step claims first; next skips what another worktree holds, or
//              closed on a branch not merged here
//   impact SPEC-N  who a contract change on the node reaches (the consumer set) — plan pulls them into the package
//   tree       the id-only tree.md rendered with names + record status
//   lang       the project's reply/artifact language (config.language)
//   locale     detect the OS language (for init); prints nothing if undetectable
//   interview [claude|codex]  the fixed setup questions (init Q2–Q6) as a paste-ready
//              payload for that host's question tool (Claude: pre-escaped to pure
//              ASCII; Codex: plain UTF-8) — re-typing them is how they got corrupted
//   hooks install|remove|status  the advisory edit-routing hook's registration in
//              .claude/settings.json + .codex/hooks.json — the merge is runtime code,
//              surgical + idempotent. install|remove is init's runtime step, so it also
//              restores a missing .grovespec/.gitignore from templates/gitignore
//   uninstall [--purge]  remove the tool (runtime + skills + hook registration); the
//              ledger (gate records · config) and docs/ stay — --purge takes the ledger, never docs/
//   package [add <model> SPEC-…|start WP-N [--human]|drop WP-N]  the work packages — the only
//              unit of work: plan adds them, the start gate opens one (its nodes in-progress),
//              the last approve closes it (built), drop puts it down
//   retro      the milestone's closing look: is a retrospective owed (SPEC- work since the
//              last retro record), plus the milestone measured — grovespec-retro's floor
//   migrate changelog|issues|packages|specs  changelog: move each spec's Change Log entries to
//              their own file under <paths.specs>/changelog/ (v0.28.0); issues: turn every unchecked
//              findings · restructuring · requests item into an issue file; packages: move a v0.31.x
//              project onto work packages (v0.32.0 — record statuses, package files, followups →
//              issues; stamps format 2); specs: the nodes become specs, TASK-N → SPEC-N, files and
//              every reference (1.0) — each run once, between steps, then commit
//   post WP-N  post a closed package once: scan what the push would send for secrets, then push to
//              the remote · branch config publish names (never forced, never elsewhere); with
//              publish.auto off, or a branch whose push deploys, print the command instead
//   release list|last <kind>|add <kind> <name…> [--body <file>]  the versions (in-house · test ·
//              service): add records one at HEAD (refused while a package is open, a must-fix
//              issue is open, or — for service — a placeholder remains); last prints its anchor
//   placeholders  the placeholders left in the product, by the naming rule (`.placeholder.` in a
//              file name, a placeholder/ directory, a PLACEHOLDER: marker) — never a kept list
//   version    the installed runtime's version (.grovespec/VERSION)
//
// Runtime: Node 18+, node builtins only — no package.json, no npm install.
// Ships inside .grovespec/ — copy the folder. On Windows call it through PowerShell
// (`node .grovespec/bin/grovespec.mjs …`), not Git Bash — Git Bash pays ~290ms per
// process to emulate Unix. Never wrap it in a .ps1 (execution policy applies to .ps1).
//
// THE SPECIFICATION IS tests/regress.sh (in the distribution repo) — every case is a
// CLI black box; this runtime was graded against the bash implementation it replaced
// on those goldens, case for case.
// Format SoT: .grovespec/schema   Paths: .grovespec/config.yaml
import { Project, findRoot, languageRefusal, versionRefusal, restoreBundleIgnore, BUNDLE_IGNORE, BUNDLE_IGNORE_TEMPLATE } from './lib/project.mjs'
import { acquire, release, lockPath } from './lib/lock.mjs'
import { cmdValidate, cmdStatus, cmdCheck, cmdFollowups, cmdLang, cmdLocale, cmdInterview, cmdId, cmdImpact, cmdTree, cmdVersion } from './lib/cmds.mjs'
import { cmdDiff } from './lib/cmd-diff.mjs'
import { cmdFiles } from './lib/cmd-files.mjs'
import { cmdNext } from './lib/cmd-next.mjs'
import { cmdTest } from './lib/cmd-test.mjs'
import { cmdFresh } from './lib/cmd-fresh.mjs'
import { cmdPin } from './lib/cmd-pin.mjs'
import { cmdApprove, cmdRatify } from './lib/cmd-approve.mjs'
import { cmdReopen } from './lib/cmd-reopen.mjs'
import { cmdHooks } from './lib/cmd-hooks.mjs'
import { cmdUninstall } from './lib/cmd-uninstall.mjs'
import { cmdRetro } from './lib/cmd-retro.mjs'
import { cmdClaim } from './lib/cmd-claim.mjs'
import { cmdMigrate } from './lib/cmd-migrate.mjs'
import { cmdPackage } from './lib/cmd-package.mjs'
import { cmdIssue } from './lib/cmd-issue.mjs'
import { cmdPost, cmdRelease, cmdPlaceholders } from './lib/cmd-release.mjs'

const [cmd = '', arg = ''] = process.argv.slice(2)
const rest = process.argv.slice(3)

// The one spelling of the command surface (tests/doccheck.sh pins it against the
// dispatch table, the header comment and README — edit them together).
const USAGE = 'grovespec — validate | status [--json] | check [SPEC-N|WP-N] | next [--auto] | approve <WP-N|tree> [--human] | reopen tree decomposition|fidelity | ratify WP-N… | diff WP-N | files SPEC-N | test [WP-N|milestone] | fresh | followups [SPEC-N] | issue add --type bug|improvement --source <kind> --severity … [--nodes …] <title…> | pin <WP-N|tree> | id | claim [list|<WP-N|tree> [step]|end|release <WP-N|tree>] | lang | locale | interview [claude|codex] | hooks install|remove|status | uninstall [--purge] | retro | migrate changelog|issues|packages|specs | package [add <model> SPEC-…|start WP-N [--human]|drop WP-N] | impact SPEC-N | tree | post WP-N | release list|last <kind>|add <kind> <name…> | placeholders | version\n'

// The argv gate: an unknown flag or a surplus argument is a typo'd INTENTION and exits 2 —
// `approve SPEC-1 --humman` used to be silently accepted and recorded a MACHINE decision
// where a human one was meant. Missing arguments still fall through to each command's own
// usage line (those messages are pinned contracts). Table: cmd → [max positionals, flags].
const AV = {
  validate: [0], status: [0, ['--json']], check: [1], next: [0, ['--auto', 'auto']],
  approve: [1, ['--human']], reopen: [2], ratify: [Infinity], diff: [1], files: [1],
  test: [1], fresh: [0], followups: [1], pin: [1], id: [0], claim: [2], lang: [0], locale: [0],
  interview: [1], hooks: [1], uninstall: [0, ['--purge']], retro: [0], migrate: [1], package: [Infinity, ['--human']], impact: [1], tree: [0], post: [1], placeholders: [0], version: [0]
}
// No command takes two flags, and none takes the same one twice — `next --auto --auto`
// and `next --auto auto` (aliases of one flag) are both a surplus token, not emphasis.
let badArg = null
if (AV[cmd] !== undefined) {
  const [maxPos, flags = []] = AV[cmd]
  const given = rest.filter(a => flags.includes(a))
  const pos = rest.filter(a => !flags.includes(a))
  badArg = (given.length > 1 ? given[1] : null) ??
    pos.find(a => a.startsWith('--')) ?? (pos.length > maxPos ? pos[maxPos] : null)
}

// The single-writer gate — only the commands that WRITE project state take the lock
// (test only when it records, i.e. with an id or `milestone`); reads never queue behind anything.
// A refusal is exit 2 with the path: no wait, no automatic reclaim (lib/lock.mjs).
// (id and claim write only the repository-shared state, under that state's own short
// lock — lib/shared.mjs — so they are not in this table: run.lock is one checkout's.)
const MUTATES = { approve: () => true, ratify: () => true, reopen: () => true, pin: () => true, test: () => arg !== '', hooks: () => arg !== 'status', uninstall: () => true, migrate: () => true, issue: () => arg === 'add', release: () => arg === 'add', post: () => true, package: () => ['add', 'start', 'drop'].includes(arg) }

// Commands that answer ABOUT the runtime or the environment, never about the project's
// content — the four that stay reachable across a format boundary (a skewed project
// still needs to be told which runtime it is looking at, and in which language).
const VERSION_EXEMPT = ['version', 'lang', 'locale', 'interview']
// `migrate` also reads the one format before this one — moving it is that command's job.
// `claim end` crosses with it: migrate refuses while a step mark stands and names it as the
// way to end a mark a stopped session left, and it touches only that mark of this checkout.
const crossing = cmd === 'migrate' || (cmd === 'claim' && arg === 'end')
const refusal = (cmd !== '' && !VERSION_EXEMPT.includes(cmd)) ? versionRefusal(findRoot(), { migrating: crossing }) : null
const langRefusal = cmd === 'lang' ? languageRefusal(findRoot()) : null

// Config paths that cannot be resolved inside the project are a dispatcher-level
// refusal too — a per-command check reached only `validate`, `fresh` and the machine
// RESULT gate, so `reopen`, `pin`, `test`, `ratify` and the spec gate kept writing at
// FALLBACK coordinates: the config named one place, the runtime wrote another, and
// both said exit 0. `validate` is exempt because it is the command that explains the
// problem (the informational four never touch project paths at all).
const PATHS_EXEMPT = [...VERSION_EXEMPT, 'validate']
let pathRefusal = null
let duplicateKeyRefusal = null
let frontmatterRefusal = null
if (refusal === null && cmd !== '' && !PATHS_EXEMPT.includes(cmd)) {
  const probe = new Project()
  if (probe.pathProblems.length) pathRefusal = probe.pathProblems
  else {
    const probs = probe.duplicateKeyProblems()
    if (probs.length) duplicateKeyRefusal = probs
    else {
      const boundaries = probe.frontmatterProblems()
      if (boundaries.length) frontmatterRefusal = boundaries
    }
  }
}

let ec
let held = null
if (badArg !== null) {
  process.stdout.write(`unknown or extra argument: '${badArg}' — refused, never ignored (a typo'd flag is a typo'd intention)\n`)
  process.stdout.write('usage: ' + USAGE)
  ec = 2
} else if (refusal !== null) {
  process.stdout.write(refusal + '\n')
  ec = 2
} else if (langRefusal !== null) {
  process.stdout.write(langRefusal + '\n')
  ec = 2
} else if (pathRefusal !== null) {
  for (const m of pathRefusal) process.stdout.write(`${findRoot()}/.grovespec/config.yaml  ${m}\n`)
  process.stdout.write('this command works in the configured paths, and one of them cannot be used as configured — nothing was read or written (grovespec validate explains; fix config.yaml, then re-run)\n')
  ec = 2
} else if (duplicateKeyRefusal !== null) {
  for (const m of duplicateKeyRefusal) process.stdout.write(`${m}\n`)
  process.stdout.write('duplicate YAML keys make project routing or gate state ambiguous — nothing was read as a verdict and nothing was written (grovespec validate explains; keep each field once, then re-run)\n')
  ec = 2
} else if (frontmatterRefusal !== null) {
  for (const m of frontmatterRefusal) process.stdout.write(`${m}\n`)
  process.stdout.write('malformed spec frontmatter makes the record status ambiguous — nothing was read as a verdict and nothing was written (grovespec validate explains; restore both --- fences, then re-run)\n')
  ec = 2
} else if (MUTATES[cmd] !== undefined && MUTATES[cmd]() && (held = acquire(findRoot())) === null) {
  process.stdout.write(`another grovespec run holds the write lock: ${lockPath(findRoot())}\n`)
  process.stdout.write('a second writer is refused, not queued — interleaved spec/record writes are how a gate record lies. If NO other grovespec is running, a crashed run left this; delete that directory yourself and re-run.\n')
  ec = 2
} else {
  try {
    switch (cmd) {
      case 'validate': ec = cmdValidate(new Project()); break
      case 'status': ec = cmdStatus(new Project(), rest.includes('--json')); break
      case 'check': ec = cmdCheck(new Project(), arg); break
      case 'next': ec = cmdNext(new Project(), arg === '--auto' || arg === 'auto'); break
      case 'approve': ec = cmdApprove(new Project(), arg, rest.includes('--human')); break
      case 'reopen': ec = cmdReopen(new Project(), arg, rest[1] ?? ''); break
      case 'ratify': ec = cmdRatify(new Project(), rest); break
      case 'diff': ec = cmdDiff(new Project(), arg); break
      case 'files': ec = cmdFiles(new Project(), arg); break
      case 'test': ec = cmdTest(new Project(), arg); break
      case 'fresh': ec = cmdFresh(new Project()); break
      case 'followups': ec = cmdFollowups(new Project(), arg); break
      case 'issue': ec = cmdIssue(new Project(), rest); break
      case 'pin': ec = cmdPin(new Project(), arg); break
      case 'lang': ec = cmdLang(new Project()); break
      case 'locale': ec = cmdLocale(); break
      case 'interview': ec = cmdInterview(arg); break
      case 'hooks': {
        const P = new Project()
        ec = cmdHooks(P, arg)
        // install|remove is init's runtime step — Q4 runs one for either answer — so it
        // also completes a bundle that arrived without its .gitignore (lib/project.mjs),
        // whatever the registration's own fate: a hook file it cannot parse is refused,
        // and the bundle still gets its file. Only here: a read never writes, and the
        // package-gate writers (test · pin · approve …) run where a result gate's
        // pending window holds the whole project still — a new file there makes
        // pin/approve refuse and committing it breaks the seal (lib/git.mjs
        // resultSubjectPath). uninstall's own hook removal calls cmdHooks directly, so
        // it never fills a bundle it is about to delete.
        if (arg === 'install' || arg === 'remove') {
          const r = restoreBundleIgnore(P.root)
          if (r === 'restored') process.stdout.write(`restored ${BUNDLE_IGNORE} from ${BUNDLE_IGNORE_TEMPLATE} — the bundle arrived without it (npm drops every .gitignore from a package); commit it with the rest of the install\n`)
          else if (typeof r === 'object') process.stdout.write(`could not restore ${BUNDLE_IGNORE} (${r.failed}) — copy ${BUNDLE_IGNORE_TEMPLATE} there yourself, then commit it\n`)
        }
        break
      }
      case 'uninstall': {
        const P = new Project()
        ec = cmdUninstall(P, rest, () => cmdHooks(P, 'remove'))
        break
      }
      case 'retro': ec = cmdRetro(new Project()); break
      case 'migrate': ec = cmdMigrate(new Project(), arg); break
      case 'package': ec = cmdPackage(new Project(), rest.filter(a => a !== '--human'), rest.includes('--human')); break
      case 'id': ec = cmdId(new Project()); break
      case 'claim': ec = cmdClaim(new Project(), rest); break
      case 'impact': ec = cmdImpact(new Project(), arg); break
      case 'tree': ec = cmdTree(new Project()); break
      case 'post': ec = cmdPost(new Project(), arg); break
      case 'release': ec = cmdRelease(new Project(), rest); break
      case 'placeholders': ec = cmdPlaceholders(new Project()); break
      case 'version': ec = cmdVersion(new Project()); break
      default:
        process.stdout.write(USAGE)
        ec = 2
    }
  } finally { release(held) }
}
process.exitCode = ec
