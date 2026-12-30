#!/usr/bin/env node
// WeaveDoc runtime — the deterministic checker under the AI fidelity gate.
//
//   validate          format + truth coherence (exit non-zero on any problem)
//   pull <term>       protocol-correct mine lookup for consumers outside the pipeline (see READ.md); schema 4: current facts via the one model
//   impact <mID>      blast radius: which materials CORRECT it, which truths came out of it, which documents cite them
//   status [--open]   each document's status + the next step (--open: every item waiting on the user, one line each)
//   scope             what a verify round still owes — unverified materials + truths, computed
//   readset [--kb <n>] <dir> [<tNNN>...]   what verify's reading pass reads: "whole" up to 300 KB,
//                     else one file per read in <dir> (outside the mine) — every scope card meets
//                     every card outside its group once; named ids join the scope
//   adjudicate <verdicts.jsonl> [--findings <file>]   apply verify's judge verdicts: ## Adjudications
//   displace <rulings.jsonl>   a user ruling's current effect on a material's own span: [displaced]/[released]
//   effects [--json]   read-only: what displacements, corrections and retractions put out of force now
//   propagate [--check] [--json] [--exempt <doc>:<mNNN>]   mark documents stale for material changes since the last run (map's propagation-only action)
//   search [--json] [--k <n>] [--lex-only] [--authority <a>] <query…> [--or <query…>]… | --sources <query…> | --prepare   protocol 2 — current facts only (schema 4); --sources is the audit search of evidence quotes and material lines
//   catalog           regenerate catalog.md from every material's frontmatter (gather)
//   coverage put <mNNN> <file>   replace or add one material's section of truths/coverage.md (map)
//   embed status [--json] | embed stop   the semantic lane: off, one-shot, or the resident helper (pid, memory, idle exit); stop ends the helper
//   list [--json] [--tags <a,b>] [--authority <a>] [--page-size <n>] [--cursor <c>]   schema 4: the whole range judged, then paged — per-tag eligible/pending/review/unknown/uncurated, required tags, a snapshot-bound cursor
//                     lines, ledger entries for asks, the card work left to map — all or nothing
//   intake [--no-source] <material-id> <note>   declare how a material entered: digest-bound intake row
//   attest <verdict> <round> <standard> <id...>   record a verification: digest-bound sidecar row
//   seal-review <doc-id> [draft|final]   pin the clean review to the reviewed bytes + context
//   consecrate <doc-id>   stage candidate → verify seals → ONE full validation → atomic promote
//   conflict list|add <entry.json>|remove <cNNN>   the open-disagreement ledger (id granted by the allocator; resolution IS removal)
//   truth apply <change.json> | truth resume | truth abort   schema 4: the one write path for current facts — cards, evidence, history, ledger effects, inflight-protected
//   truth content|evidence|history <tNNN> [--json]   schema 4: an adopted full_text artifact's exact current bytes; the AUDIT reads of a fact's evidence and history
//   truth corrections <mNNN> [--json]   schema 4: one correcting material and every fact it reaches — the per-correction review, a skeleton truth apply refuses until each fact is decided
//   migrate v4 --check [--json] | --apply [--backup-to <dir>] | --rollback [--backup <dir>]   schema 3 → 4, structure only, backed up, resumable, reversible
//   migrate v4 --worklist [--json]   read-only: the post-migration cleanup, each kind open or closed against the mine now
//   alloc <conflict|material|truth>   grant the next id from the monotonic allocator (never max+1 scanning)
//   gaps              mine census + declared-marker scan (non-blocking floor for the weavedoc-gaps skill)
//   census            mine census only (truth files vs index, coverage records, unmapped materials)
//   reindex [--check] regenerate truths/index.md + truths/tree.md from truth frontmatter (--check: diff only)
//   retag <old> <new> rename/merge a tag across truths·required_tags·scope_tags (--dry: report only)
//   help              the command list (the same line a usage error prints)
//   version           the installed runtime version (.weavedoc/VERSION), fingerprint and schema
//   lang              the project's reply/artifact language (config.language)
//   locale            detect the OS language (for init); prints nothing if undetectable
//   interview [claude|codex]   init's fixed questionnaire in the active harness's question schema
//   activate <weavedoc-skill>  Codex hook handshake (records nothing by itself)
//
//   --root <dir>      (before the command; or WEAVEDOC_ROOT) the mine to work on, taken as given
//                     instead of walking up from the working directory — how a git-worktree session
//                     reaches the ONE mine of the original checkout
//
// THE SPECIFICATION IS tests/regress.sh — every case is a CLI black box (build a mine, run a
// command, assert stdout and the exit code), which is what let this runtime be graded against the
// bash implementation it replaced, case for case, without touching a case. That implementation was
// deleted in bundle 2026-08-05.3; the last comparison between the two is pinned in
// tests/baseline/parity-final-2026-08-05.md.
//
// No npm dependencies, ever — node:fs, node:path, node:crypto are enough. Node 18+.
import { existsSync, statSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))

// ---- a GIVEN root: `--root <dir>` before the command, else WEAVEDOC_ROOT ----------------------
// A host sets it when a session's working directory is not the mine it works on — a git worktree,
// whose sessions must share the original checkout's ONE mine (one allocator, one mine.lock) instead
// of opening a second mine in their own copy. The flag beats the variable; an EMPTY variable is
// unset, which is how the skills' `${WEAVEDOC_ROOT:+…}` prefix reads it too.
// A given root is TAKEN, never searched from: without a .weavedoc/ directory it is refused here,
// before any command runs — falling back to the walk below would quietly answer for another mine.
const ARGV = process.argv.slice(2)
let givenRoot = null
let givenBy = ''
if (ARGV[0] === '--root') {
  if (ARGV.length < 2 || ARGV[1] === '') {
    process.stderr.write('usage: weavedoc [--root <dir>] <command> …\n')
    process.exit(2)
  }
  givenRoot = ARGV[1]; givenBy = '--root'
  ARGV.splice(0, 2)
} else if ((process.env.WEAVEDOC_ROOT ?? '') !== '') {
  givenRoot = process.env.WEAVEDOC_ROOT; givenBy = 'WEAVEDOC_ROOT'
}
const GIVEN_ROOT = givenRoot === null ? null : resolve(givenRoot)
if (GIVEN_ROOT !== null) {
  let ok = false
  try { ok = statSync(join(GIVEN_ROOT, '.weavedoc')).isDirectory() } catch { /* absent — refused below */ }
  if (!ok) {
    const shown = GIVEN_ROOT.replace(/\\/g, '/')
    process.stderr.write(`weavedoc: ${givenBy} names '${givenRoot}'${shown === givenRoot ? '' : ` (${shown})`}, ` +
      'which holds no .weavedoc/ directory — a given root is used as it is and never replaced by another; ' +
      'name the folder that holds the mine\'s .weavedoc/\n')
    process.exit(2)
  }
}

// ---- otherwise: walk up from CWD for a .weavedoc/ dir; fallback to the script's repo ----
// Mirrors find_root(): the FIRST ancestor holding .weavedoc wins, so a command run from deep
// inside a project still addresses that project and not the runtime's own repo.
function findRoot () {
  let d = process.cwd()
  for (;;) {
    try {
      if (statSync(join(d, '.weavedoc')).isDirectory()) return d
    } catch { /* not a directory here — keep walking */ }
    const up = dirname(d)
    if (up === d) break            // filesystem root: dirname stops changing ('/' or 'D:\')
    d = up
  }
  return join(SCRIPT_DIR, '..', '..')
}

const ROOT = GIVEN_ROOT ?? findRoot()
const CONFIG = join(ROOT, '.weavedoc', 'config.yaml')
// Schema beside the mine, else beside the script — the same two-step the bash runtime uses, so a
// runtime invoked against a foreign directory still reads a schema rather than silently reading none.
let SCHEMA = join(ROOT, '.weavedoc', 'schema')
if (!existsSync(SCHEMA)) SCHEMA = join(SCRIPT_DIR, '..', 'schema')

function readOr (p, fallback = '') {
  try { return readFileSync(p, 'utf8') } catch { return fallback }
}

// ---- output helpers ----
const out = s => process.stdout.write(s)
// A Buffer is written as BYTES. Most output is ordinary text, but some lines are echoed straight out
// of the mine — `reindex --check` prints a diff of files that can hold CP949 — and a JS string is
// encoded as UTF-8 on the way to stdout, which would re-encode those bytes into something the bash
// runtime never printed. The caller says which it means by what it passes.
const outln = s => process.stdout.write(Buffer.isBuffer(s) ? Buffer.concat([s, NL]) : s + '\n')
const errln = s => process.stderr.write(s + '\n')
const NL = Buffer.from('\n')
// json_esc: backslash, quote, newline, tab escaped; carriage return DROPPED (not escaped).
const jsonEsc = s => s
  .replace(/\\/g, '\\\\').replace(/"/g, '\\"')
  .replace(/\n/g, '\\n').replace(/\t/g, '\\t').replace(/\r/g, '')

// ---- commands ----
// What THIS runtime supports beyond the commands themselves, printed by `version` so an embedding
// host can probe for a feature instead of comparing version numbers. A token is added when the
// feature ships and never renamed: a host that keys on it would silently lose the feature. A token
// LEAVES when its feature does — then losing it is the point (0.12.0: `displaced` left with displace).
//   root-override — `--root <dir>` / WEAVEDOC_ROOT name the mine (see the header)
//   selected-map  — coverage `- mode: selected` (FORMATS)
//   propagate     — `propagate` and .weavedoc-state/propagation.json (FORMATS "Truth → document propagation")
//   search        — the `search` packet; its `protocol` field says which (2 since 0.12.0: current facts
//                   only — FORMATS "Current-truth readers")
//   current-truth — schema 4 readers: search protocol 2, `list`, `truth content|evidence|history`
//                   (FORMATS "Current-truth readers"); a consumer of a schema-4 mine needs it
const CAPABILITIES = ['root-override', 'search', 'selected-map', 'propagate', 'current-truth']

// `schema` is the RUNTIME's schema (lib/mine.mjs RUNTIME_SCHEMA, Codex P4 review R2) — what this code
// reads and writes; the schema file's `schema.version` is a customisable field, never this answer.
function cmdVersion (json, schema) {
  // VERSION is the SemVer release version. It is the ONE label: the git tag, the CHANGELOG section
  // heading, and the value an embedding installer shows a user all read this file. It moves every
  // bundle (patch bump), so there is no second stamp to keep in sync. The fingerprint below is
  // content identity — two installs can share a version while their bytes differ, and this is what
  // tells them apart.
  let vf = join(ROOT, '.weavedoc', 'VERSION')
  if (!existsSync(vf)) vf = join(SCRIPT_DIR, '..', 'VERSION')
  if (!existsSync(vf)) { outln('(no VERSION file)'); return 1 }
  const body = readFileSync(vf, 'utf8')
  let fp = ''
  try {
    const h = createHash('sha1')
    // RECURSIVE over bin/ WHOLE, relative-path-keyed (v0.5.1 made lib/ recursive; 0.6.19 widened
    // the walk to the directory the label names). The walk covered entrypoint + lib/ only, so
    // bin/hooks/ — the enforcement gate, shipped in the manifest since 0.6.9 — was outside the
    // fingerprint: two installs differing only in enforcement code printed the same value under a
    // label that says "compare this". Caught by a cold review after a 0.6.18 comment claimed the
    // label was exact. The manifest globs the whole directory; the fingerprint now sees the same.
    const walk = (dir, pre) => {
      for (const n of readdirSync(dir).sort()) {
        const p = join(dir, n)
        const r = pre === '' ? n : `${pre}/${n}`
        if (statSync(p).isDirectory()) { walk(p, r); continue }
        h.update(r)
        h.update(readFileSync(p))
      }
    }
    walk(SCRIPT_DIR, '')
    h.update(readFileSync(SCHEMA))
    fp = h.digest('hex')
  } catch { /* a runtime that cannot read itself still reports its label */ }
  if (json) {
    const ver = jsonEsc(body.replace(/\n+$/, ''))
    outln(`{"output_schema_version":1,"command":"version","version":"${ver}",` +
          `"fingerprint":"${jsonEsc(fp.slice(0, 12))}","schema_version":${schema},` +
          `"capabilities":[${CAPABILITIES.map(c => `"${c}"`).join(',')}]}`)
    return 0
  }
  out(body)
  if (fp) outln(`fingerprint: ${fp.slice(0, 12)}  (bin+schema — compare this, not just the version)`)
  outln(`schema: ${schema} (reads and writes schema 4 only; a v3 mine is moved by 'migrate v4' — --check, --apply, --rollback; a v2 mine reaches v3 via the pinned v0.6.14 bridge first, a v1 mine via the v0.5.21 bridge before that)`)
  outln(`capabilities: ${CAPABILITIES.join(' ')}`)
  return 0
}

function cmdLang () {
  // First `language:` line anywhere in config, trailing comment and surrounding space removed.
  for (const raw of readOr(CONFIG).split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
    const m = /^[ \t]*language:(.*)$/.exec(line)
    if (!m) continue
    const v = m[1].replace(/^[ \t]*/, '').replace(/[ \t]*#.*$/, '').replace(/[ \t]*$/, '')
    if (v !== '') { outln(v); return 0 }
  }
  outln('(no config.language yet — run weavedoc init)')
  return 0
}

async function cmdLocale () {
  // TWO documented outcomes and no third: a short code with exit 0, or nothing with exit 1 (init
  // then asks). Never a usage error, never a crash — that is what the smoke case pins.
  let l = process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || ''
  l = l.split('.')[0].split('@')[0]
  if (l === 'C' || l === 'POSIX') l = ''
  if (l === '') {
    // Windows keeps the display language in the registry rather than the environment. This is an
    // OS query, not text processing, so shelling out here is the same thing the bash runtime does.
    try {
      const { execFileSync } = await import('node:child_process')
      for (const reg of ['C:\\Windows\\System32\\reg.exe']) {
        if (!existsSync(reg)) continue
        const o = execFileSync(reg, ['query', 'HKCU\\Control Panel\\International', '/v', 'LocaleName'],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
        const m = /LocaleName\s+\S+\s+(\S+)/.exec(o.replace(/\r/g, ''))
        if (m) { l = m[1]; break }
      }
    } catch { /* no registry, no locale — the documented empty outcome */ }
  }
  if (l === '') return 1
  outln(l.split(/[-_]/)[0].toLowerCase())
  return 0
}

// ---- the setup interview -----------------------------------------------------------------------
// THE CANONICAL COPY of init's fixed questions. It used to live as prose in weavedoc-init/SKILL.md,
// where the agent had to TRANSCRIBE it into an AskUserQuestion call — and transcription is where
// Korean breaks. The sibling project GroveSpec measured it twice on the identical shape: hand-
// encoding Hangul into `\uXXXX` mis-recalled a codepoint (`나뉩니다` came out `나뉜니다`), the rule
// "copy it exactly" failed to prevent either one, and the broken syllable went to the user's screen.
//
// So the fix is not a stricter rule. The step that can go wrong is REMOVED: the runtime prints the
// payload ready to pass, and the agent copies it. Same family as `locale` — something the agent
// used to improvise, moved into a deterministic command. The Claude form has every non-ASCII
// character already escaped; the Codex form is plain UTF-8, for a reason of its own (cmdInterview).
//
// Q1 (language) is NOT here. It is assembled per run from the detected locale and names the language
// as a word, so it has no fixed spelling to hand out; both measured corruptions were in the fixed
// questions. If Q1 is ever seen to corrupt, it joins them — not before.
//
// TWO CALLS, not one. AskUserQuestion takes at most 4 questions, the interview asks 5, and the split
// follows the grouping the skill already documents (Q2 authority & fidelity · Q3 review intensity)
// rather than an arbitrary 4+1. SKILL.md said "you may batch Q2-Q3 in one call", which was never possible.
//
// NOTHING IS ASKED THAT NO STEP READS. Since 0.9.0 verify is one pass and reads none of `verify:`,
// so Q3 lost its verify-strength question in 0.10.1 and its Scale became `review.scale` alone; an
// answer that sets a value nothing reads is a decision the user makes for nothing. The Conflicts
// options describe 0.9.0's meaning (standard reads the claim index; deep also reads the materials).
//
// `authority` opens the first call because it is the framing question — WHO decides, as
// against the `how hard do we check` axis every other question here sets. It stayed a third call for
// exactly as long as it took to notice that a third AskUserQuestion round-trip buys nothing: the cap
// is four questions and this group holds three.
//
// A LABEL IS A CONFIG VALUE, with no exception. Writing the answer into config.yaml is therefore a
// copy, not a translation — one more place a spelling could drift, removed. The recommendation mark
// opens the DESCRIPTION (`(추천) …`) instead of trailing the label: as `off (추천)` the rule needed
// a "strip the suffix first" clause, and a rule with a strip step is a rule someone skips. Caught in
// review — the doc said "the label is the value" while five of ten labels were not.
const INTERVIEW = [
  ['1 of 2 - authority, fidelity & conflicts (Q2)', [
    {
      question: '기계와 사용자가 각각 어디까지 결정합니까?',
      header: 'Authority',
      multiSelect: false,
      options: [
        { label: 'standard', description: '(추천) 값과 판정은 사용자, 표현과 정리는 기계입니다. 사용자가 고른 값은 적용하는 그 자리에서 보여 드리고, 나중에 다시 묻지 않습니다.' },
        { label: 'strict', description: '토씨 하나가 값인 문서 — 계약서·규격·법무. 문면까지 사용자가 승인하고, 기계는 스스로 아무것도 닫지 않습니다.' },
        { label: 'delegated', description: '흐름이 값인 문서 — 브레인스토밍·일지. 기계가 정리까지 하고 사용자는 요약으로 봅니다.' }
      ]
    },
    {
      question: '누락이 그 자체로 위반인 프로젝트입니까?',
      header: 'Completeness',
      multiSelect: false,
      options: [
        { label: 'off', description: '(추천) 다루지 않은 주제가 결함은 아닌 문서 — 보고서·요약·설명서. 나중에 required로 바꿀 수 있습니다.' },
        { label: 'required', description: '빠진 항목 자체가 위반인 문서 — 계약서·SOW. project.md의 required_tags를 채워야 실제로 검사됩니다.' }
      ]
    },
    {
      question: '자료끼리 어긋나는 곳을 얼마나 깊이 찾을까요?',
      header: 'Conflicts',
      multiSelect: false,
      options: [
        { label: 'deep', description: '(추천) 자료에서 뽑은 사실들을 서로 대조하고, 자료 본문도 통째로 다시 읽어 사실로 뽑히지 않은 문장에 숨은 어긋남까지 찾습니다. 자료 본문이 모두 합쳐 300KB를 넘으면 본문 읽기는 건너뛰고 보고에 적습니다. 충돌 탐지 자체는 끌 수 없고, 이 설정은 얼마나 깊이 볼지만 정합니다.' },
        { label: 'standard', description: '자료에서 뽑은 사실들을 대조하되, 자료 본문 전체를 다시 읽지는 않아 비용을 아낍니다. 자료 본문이 모두 합쳐 300KB를 넘는 프로젝트에서는 deep과 같습니다.' }
      ]
    }
  ]],
  ['2 of 2 - review intensity (Q3)', [
    {
      question: '완성된 문서를 어느 강도로 리뷰할까요?',
      header: 'Review',
      multiSelect: false,
      options: [
        { label: '1', description: '(추천) critical이 남으면 리뷰를 다시 돌립니다. 낮은 등급의 지적도 고치지만, 그 때문에 다시 돌지는 않습니다. 이 리뷰는 조언이라 출력을 막지 않습니다 — 출력을 막는 것은 충실성 게이트뿐입니다.' },
        { label: '2', description: 'should-fix가 남아도 다시 돌립니다.' },
        { label: '3', description: 'nice-to-have가 남아도 다시 돌립니다. 가장 엄격하고 가장 오래 걸립니다.' }
      ]
    },
    {
      question: '문서 리뷰를 어느 규모로 돌릴까요?',
      header: 'Scale',
      multiSelect: false,
      options: [
        { label: 'standard', description: '(추천) 다관점 리뷰어들과, 지나친 지적을 걸러 내는 검토자가 함께 돕니다. 기본값입니다.' },
        { label: 'light', description: '리뷰를 가볍게 돌리고, 지나친 지적을 걸러 내는 검토자는 필요할 때만 붙습니다. 초안 단계일 때.' },
        { label: 'full', description: '가장 깊게 보고, 깨끗한 라운드가 두 번 이어져야 끝납니다. 계약서처럼 틀리면 안 되는 문서일 때.' },
        { label: 'skip', description: '다관점 리뷰를 돌리지 않습니다. 충실성 게이트는 이 설정과 무관하게 그대로 작동합니다.' }
      ]
    }
  ]]
]

// JSON escaping that also lifts every non-ASCII character to `\uXXXX`. Per UTF-16 CODE UNIT, which
// is what JSON's \u escape addresses: an astral character correctly leaves as its surrogate pair.
// Not jsonEsc() above — that one DROPS carriage returns, which is right for echoing mine bytes and
// wrong for a payload whose whole promise is that what comes out is what goes in.
const uniEsc = s => {
  let o = ''
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    const c = s.charCodeAt(i)
    if (ch === '\\') o += '\\\\'
    else if (ch === '"') o += '\\"'
    else if (c >= 0x20 && c <= 0x7e) o += ch
    else o += `\\u${c.toString(16).padStart(4, '0')}`
  }
  return o
}

// The Codex form targets request_user_input_async, the question tool Codex offers in its default
// mode: request_user_input is refused outside Plan mode, and init writes files, so it never runs
// in Plan mode (GroveSpec measured, codex-cli 0.159.3). Its schema is { title, options: [string] }
// with no per-option description, so each option's description joins the title as a list — the
// `(추천)` mark travels with it — and the labels stay the config values, byte-identical to the
// Claude form: one write rule for both harnesses, no suffix to strip. The title is laid out the way
// FORMATS "Layout" lays out every ask: the question in bold first, then the options under their own
// bold label, each option's name in bold — a host that renders Markdown shows three parts, and one
// that does not still reads the source.
//
// And it is plain UTF-8, not escaped: Codex shows a command's output inside a JSON string, so
// `\uXXXX` arrives doubled and the agent cannot tell which form to pass. GroveSpec measured it on
// this exact shape: 3 of 4 runs sent trial questions first, the fourth put a tab before the first
// title, and a sentence telling the agent to pass the escapes as-is changed neither; plain UTF-8
// closed it. A lone native command's UTF-8 passes a PowerShell pipe byte for byte (measured here).
function cmdInterview (surface = 'claude') {
  const claudeQuestion = x => `{"question":"${uniEsc(x.question)}","header":"${uniEsc(x.header)}","multiSelect":${x.multiSelect},` +
    `"options":[${x.options.map(o => `{"label":"${uniEsc(o.label)}","description":"${uniEsc(o.description)}"}`).join(',')}]}`
  const codexQuestion = x => JSON.stringify({
    title: `**${x.question}**\n\n**선택지**\n\n${x.options.map(o => `- **${o.label}:** ${o.description}`).join('\n')}`,
    options: x.options.map(o => o.label)
  })
  const question = surface === 'codex' ? codexQuestion : claudeQuestion
  // THE COMMENTS are ASCII in both forms, and the whole Claude output is: one property is testable
  // ("no byte above 0x7e leaves the Claude form"); "the payload is ASCII but the prose around it is
  // not" is a rule with an exception, and an exception is what a copier has to judge.
  if (surface === 'codex') {
    outln("# weavedoc interview (Codex) - pass each array as request_user_input_async's `questions` argument, VERBATIM.")
    outln('# It is plain UTF-8: copy it. Do not retype it, and do not escape the Korean yourself.')
    outln("# The answer arrives as the user's next message: ask one array, end the turn, then ask the next.")
  } else {
    outln("# weavedoc interview (Claude) - paste each array as AskUserQuestion's `questions` argument, VERBATIM.")
    outln('# It is already escaped: copy it. Do not retype it, and do not re-encode the Korean yourself.')
  }
  outln('# If config.language is not Korean, TRANSLATE the decoded text - translating is not transcribing.')
  for (const [label, qs] of INTERVIEW) {
    outln('')
    outln(`# call ${label}`)
    // ONE line per array, so a copy is one action. A payload split across lines is a payload the
    // copier has to reassemble, and reassembly is the class of step this command exists to delete.
    outln(`[${qs.map(question).join(',')}]`)
  }
  return 0
}

// weavedoc-ask owns no mine path, and its handshake is still recorded: the lease SWITCHES to it, so
// a mine write attempted during an answer meets the gate, whose refusal names the owning skill.
const WEAVEDOC_SKILLS = new Set([
  'weavedoc-init', 'weavedoc-gather', 'weavedoc-map', 'weavedoc-verify', 'weavedoc-gaps',
  'weavedoc-ask', 'weavedoc-plan', 'weavedoc-write', 'weavedoc-review', 'weavedoc-refine'
])

function cmdActivate (skill) {
  if (!WEAVEDOC_SKILLS.has(skill)) return 2
  // This process has no trustworthy session id, so it deliberately writes no lease. Codex's
  // PostToolUse hook sees the Bash command together with the session id and lease.mjs records it.
  // Keeping the command side-effect-free also makes it harmless on Claude Code and without hooks.
  outln(`weavedoc activation handshake: ${skill}`)
  return 0
}

// ---- dispatch ----
// Every command validates its FULL argument list (WD-CLI-001): an extra argument or an unknown flag
// is a typo'd intention, and a tool that ignores it does something other than what was asked.
const USAGE = 'weavedoc [--root <dir>] — validate | pull <term> | impact <material-id> | status [--open] | scope | ' +
  'readset [--kb <n>] <dir> [<tNNN>...] | adjudicate <verdicts.jsonl> [--findings <file>] | displace <rulings.jsonl> | effects [--json] | search [--json] <query…> [--or <query…>]… | embed status|stop | catalog | coverage put <mNNN> <file> | help | list [--tags <a,b>] | propagate [--check] | ' +
  'intake [--no-source] <material-id> <note> | ' +
  'attest <verdict> <round> <standard> <id...> | seal-review <doc-id> [draft|final] | ' +
  'consecrate <doc-id> | conflict list|add|remove | ' +
  'truth apply <change.json>|resume|abort | truth content|evidence|history <tNNN> | truth corrections <mNNN> | migrate v4 --check|--apply|--rollback|--worklist | ' +
  'alloc <ns> | gaps | census | reindex [--check] | retag <old> <new> [--dry] | version | lang | ' +
  'locale | interview [claude|codex] | activate <weavedoc-skill>'

const usage2 = u => { errln(`usage: ${u}`); process.exit(2) }

// Ported in a later stage. Refusing with a distinct code keeps a partial port honest: no case can
// mistake "not written yet" for "ran and agreed".
// EMPTY: every command is ported. The refusal stays in place because it is what kept the port
// honest — a case reaching an unported command had to fail and say which one it wanted.
const NOT_PORTED = new Set([])

const argv = ARGV   // `--root <dir>`, when given, was taken off the front above
const cmd = argv[0] ?? ''
const rest = argv.slice(1)

// THE SINGLE-WRITER ADMISSION GATE (§11 2026-08-06, review #9). WeaveDoc supports ONE mutating
// command per mine at a time. That was always the shape of its use — skills call it in sequence
// inside one session — but it was never declared and nothing enforced it, so two writers on one
// mine quietly lost committed work: a fresh seal overwritten by a migration's older buffer, a
// successful retag erased by a neighbour's rollback, a verification row landing already stale.
// Every command reads a snapshot and writes it back whole, so this is a data race the per-file
// locks inside individual commands cannot close.
//
// The gate is taken HERE — before the command exists and before any COMMAND-SPECIFIC judgment.
// One openMine call does run first (review #10 named the earlier "before openMine reads anything"
// wording as false): the lock lives under the mine root, so the root must be resolved before
// anything can be locked. That call's snapshot is used for its `root` and nothing else — every
// gated command below opens its own mine AFTER the gate and reads fresh (loadConfig/loadSchema
// read per call), so no decision rests on pre-lock bytes. Internal reindex/validate calls go
// straight to their functions and never re-enter this dispatcher, so there is nothing reentrant
// to solve. Read-only commands, and the read-only MODES of writing commands, are never gated:
// a report has no reason to queue behind a migration, and `--check` promises to write nothing.
//
// It is the machine's half of the contract only. An agent editing mine files directly, or a
// second checkout of a shared drive, is outside any lock this CLI can take — FORMATS carries that.
const MUTATES = {
  truth: a => a[0] === 'apply' || a[0] === 'resume' || a[0] === 'abort',
  migrate: a => a.includes('--apply') || a.includes('--rollback'),
  attest: () => true,
  adjudicate: () => true,
  displace: () => true,
  propagate: a => !a.includes('--check'),
  intake: () => true,
  alloc: () => true,
  conflict: a => a[0] === 'add' || a[0] === 'remove',
  consecrate: () => true,
  'seal-review': () => true,
  retag: a => !a.includes('--dry'),
  reindex: a => !a.includes('--check')
}
// SCHEMA-4 COMMANDS WITH NO SCHEMA-4 ROLE. search, list, pull, impact, effects and retag read and write
// a v4 mine through the current-truth model (P3-A); a command listed here would read the v3 card shape
// or answer from material fragments, so it refuses on a v4 mine by name. A v3 mine runs it unchanged.
const V4_PENDING = {
  // A displacement kept a rejected span from answering out of a fragments-basis material. On schema 4
  // a material's own lines answer nothing, so there is no current effect to record; a ruling's loser
  // goes to the card's history through truth apply instead.
  displace: 'no phase — not used on schema 4 (a ruling is applied by truth apply; material lines answer nothing)'
}
const V4_PENDING_SUB = {}
// A MIGRATION IN FLIGHT (`.weavedoc-state/migration-v4.json`) holds the whole mine: until migrate
// finishes or rolls it back, the files are between two schemas and no ordinary command may read them
// as either. validate still runs (it names the state, MIGRATION-INFLIGHT), and so do the commands
// that read no mine.
{
  const FREE = new Set(['migrate', 'validate', 'version', 'lang', 'locale', 'interview', 'activate', ''])
  if (!FREE.has(cmd)) {
    const { openMine } = await import('./lib/mine.mjs')
    const { MIGRATION_JOURNAL, readStateFile } = await import('./lib/truth-model.mjs')
    let root = null
    try { root = openMine(SCRIPT_DIR, GIVEN_ROOT).root } catch { root = null }
    // ENOENT alone is absent — a journal that exists but cannot be read holds the mine the same way
    if (root !== null && readStateFile(`${root}/${MIGRATION_JOURNAL}`).state !== 'absent') {
      errln(`weavedoc ${cmd}: ${MIGRATION_JOURNAL} exists — a schema migration is unfinished. Finish it with 'weavedoc migrate v4 --apply' or undo it with 'weavedoc migrate v4 --rollback'; nothing read or written`)
      process.exit(2)
    }
  }
}
{
  const why = Object.prototype.hasOwnProperty.call(V4_PENDING, cmd) ? V4_PENDING[cmd]
    : Object.prototype.hasOwnProperty.call(V4_PENDING_SUB, cmd) ? V4_PENDING_SUB[cmd](rest) : null
  if (why) {
    const { openMine } = await import('./lib/mine.mjs')
    const { isV4 } = await import('./lib/truth-model.mjs')
    if (isV4(openMine(SCRIPT_DIR, GIVEN_ROOT))) {
      errln(why.startsWith('no phase') ? `weavedoc ${cmd}: not available on a schema-4 mine — ${why.replace(/^no phase — /, '')}. Nothing read or written` : `weavedoc ${cmd}: not available on a schema-4 mine in this development build — it still reads the v3 card shape; arrives in ${why}. Nothing read or written`)
      process.exit(2)
    }
  }
}

let mineLockPath = null
let releaseMine = () => {}
if (Object.prototype.hasOwnProperty.call(MUTATES, cmd) && MUTATES[cmd](rest)) {
  const { openMine } = await import('./lib/mine.mjs')
  const { acquireMineLock, releaseMineLock } = await import('./lib/lock.mjs')
  const root = openMine(SCRIPT_DIR, GIVEN_ROOT).root
  // R4: the state boundary before the first side effect (the lock); the writers judge it again for
  // callers that reach them without this dispatcher
  const { stateWriteFault } = await import('./lib/write.mjs')
  const sf = stateWriteFault(root)
  if (sf) { errln(`weavedoc ${cmd}: ${sf}. Nothing written`); process.exit(1) }
  mineLockPath = `${root}/.weavedoc/mine.lock`
  // The refusal names the path to delete when the lock is a leftover. Under a given root the
  // working directory is somewhere else (a worktree), where the relative spelling names a lock
  // that is not this one — so the path is spelled whole there.
  const why = acquireMineLock(mineLockPath, GIVEN_ROOT === null ? '.weavedoc/mine.lock' : mineLockPath)
  if (why) { errln(`weavedoc ${cmd}: ${why}. Nothing written`); process.exit(1) }
  releaseMine = () => releaseMineLock(mineLockPath)
  // Released on EVERY exit, including the ones that call process.exit() deep inside a command.
  process.on('exit', releaseMine)
}

let rc
switch (cmd) {
  case 'lang':
    if (rest.length !== 0) usage2('weavedoc lang')
    rc = cmdLang(); break
  case 'interview':
    // No mine is opened and no version gate is taken: like `version`/`lang`/`locale` this command
    // answers about the RUNTIME, and init runs it before a mine exists to have a version.
    if (rest.length > 1 || (rest.length === 1 && !['claude', 'codex'].includes(rest[0]))) usage2('weavedoc interview [claude|codex]')
    rc = cmdInterview(rest[0] ?? 'claude'); break
  case 'activate':
    // The PostToolUse hook owns the write because only it receives the Codex session id. This
    // command is the explicit, inspectable handshake that the hook recognizes in Bash input.
    if (rest.length !== 1 || !WEAVEDOC_SKILLS.has(rest[0])) usage2('weavedoc activate <weavedoc-skill>')
    rc = cmdActivate(rest[0]); break
  case 'locale':
    if (rest.length !== 0) usage2('weavedoc locale')
    // Top-level await (ESM): keeps node:child_process off the startup path — it is loaded only on
    // the Windows-registry fallback, which most runs never reach.
    rc = await cmdLocale(); break
  // ('upgrade' — the v2→v3 migrator — was retired in 0.6.15. The last bundle carrying it is
  // pinned, exactly as the v1→v2 bridge is: v0.6.14, commit ccdd8f8. A v2 mine is refused toward
  // that checkout by the version gate in mine.mjs; this runtime migrates nothing.)
  case 'consecrate': {
    if (rest.length !== 1) usage2('weavedoc consecrate <doc-id>')
    const { openMine, versionGate } = await import('./lib/mine.mjs')
    const { cmdConsecrate, realOps } = await import('./lib/cmd-consecrate.mjs')
    const { cmdValidate } = await import('./lib/cmd-validate.mjs')
    const mine = openMine(SCRIPT_DIR, GIVEN_ROOT)
    const g = versionGate(mine, errln); if (g) { rc = g; break }
    // validate runs IN PROCESS and prints straight through, as the bash version does. The doc id
    // rides as an ARGUMENT so this document's in-flight artifacts are exempt — never a variable,
    // which the environment could inject.
    rc = cmdConsecrate(mine, outln, errln, rest[0],
      { ...realOps, validate: doc => cmdValidate(mine, outln, false, doc) })
    break
  }
  case 'retag': {
    if (rest.length < 2 || rest.length > 3) usage2('weavedoc retag <old> <new> [--dry]')
    const { openMine, versionGate } = await import('./lib/mine.mjs')
    const { cmdRetag } = await import('./lib/cmd-retag.mjs')
    const { cmdReindex } = await import('./lib/cmd-reindex.mjs')
    const { cmdValidate } = await import('./lib/cmd-validate.mjs')
    const mine = openMine(SCRIPT_DIR, GIVEN_ROOT)
    const g = versionGate(mine, errln); if (g) { rc = g; break }
    // reindex and validate run IN PROCESS, exactly as the bash version calls its own functions —
    // that is what lets the rename answer to a full validation and roll back as one transaction.
    // Their output is swallowed (reindex) or captured (validate), never printed straight through.
    rc = cmdRetag(mine, outln, errln, rest,
      () => cmdReindex(mine, () => {}, () => {}, []),
      collect => cmdValidate(mine, collect, false))
    break
  }
  case 'validate': {
    let vjson = false
    let va = rest
    if (va[0] === '--json') { vjson = true; va = va.slice(1) }
    if (va.length !== 0) usage2('weavedoc validate [--json]')
    const { openMine } = await import('./lib/mine.mjs')
    const { cmdValidate } = await import('./lib/cmd-validate.mjs')
    rc = cmdValidate(openMine(SCRIPT_DIR, GIVEN_ROOT), outln, vjson); break
  }
  case 'scope': {
    let sjson = false
    let sa = rest
    if (sa[0] === '--json') { sjson = true; sa = sa.slice(1) }
    if (sa.length !== 0) usage2('weavedoc scope [--json]')
    const { openMine, versionGate } = await import('./lib/mine.mjs')
    const { cmdScope } = await import('./lib/cmd-scope.mjs')
    const mine = openMine(SCRIPT_DIR, GIVEN_ROOT)
    const g = versionGate(mine, errln); if (g) { rc = g; break }
    rc = cmdScope(mine, outln, sjson); break
  }
  case 'readset': {
    // Read-only for the mine, so it takes no lock: the files it writes go outside the mine, and the
    // command judges its own argv (usage to stderr, exit 2).
    const { openMine, versionGate } = await import('./lib/mine.mjs')
    const { cmdReadset } = await import('./lib/cmd-readset.mjs')
    const mine = openMine(SCRIPT_DIR, GIVEN_ROOT)
    const g = versionGate(mine, errln); if (g) { rc = g; break }
    rc = cmdReadset(mine, outln, errln, rest); break
  }
  case 'attest': {
    // No arity check HERE on purpose: the bash dispatch forwards attest's whole argv and lets the
    // command judge it, so the usage line goes to stdout with exit 2 rather than to stderr.
    const { openMine, versionGate } = await import('./lib/mine.mjs')
    const { cmdAttest } = await import('./lib/cmd-attest.mjs')
    const mine = openMine(SCRIPT_DIR, GIVEN_ROOT)
    const g = versionGate(mine, errln); if (g) { rc = g; break }
    rc = cmdAttest(mine, outln, rest); break
  }
  case 'adjudicate': {
    // attest's shape: the command judges its own argv, and its refusals go to stdout with its receipts.
    const { openMine, versionGate } = await import('./lib/mine.mjs')
    const { cmdAdjudicate } = await import('./lib/cmd-adjudicate.mjs')
    const mine = openMine(SCRIPT_DIR, GIVEN_ROOT)
    const g = versionGate(mine, errln); if (g) { rc = g; break }
    rc = cmdAdjudicate(mine, outln, rest); break
  }
  case 'displace': {
    const { openMine, versionGate } = await import('./lib/mine.mjs')
    const { cmdDisplace } = await import('./lib/cmd-displace.mjs')
    const mine = openMine(SCRIPT_DIR, GIVEN_ROOT)
    const g = versionGate(mine, errln); if (g) { rc = g; break }
    rc = cmdDisplace(mine, outln, rest); break
  }
  case 'propagate': {
    const { openMine, versionGate } = await import('./lib/mine.mjs')
    const { cmdPropagate } = await import('./lib/cmd-propagate.mjs')
    const mine = openMine(SCRIPT_DIR, GIVEN_ROOT)
    const g = versionGate(mine, errln); if (g) { rc = g; break }
    rc = cmdPropagate(mine, outln, rest); break
  }
  case 'search': {
    // Read-only for the mine (its --prepare writes only the self-ignoring .weavedoc-cache/), so no lock.
    const { openMine, versionGate } = await import('./lib/mine.mjs')
    const { cmdSearch } = await import('./lib/cmd-search.mjs')
    const mine = openMine(SCRIPT_DIR, GIVEN_ROOT)
    const g = versionGate(mine, errln); if (g) { rc = g; break }
    rc = cmdSearch(mine, outln, rest); break
  }
  case 'catalog':
  case 'coverage': {
    // generated or placed by the runtime (0.12.7): catalog.md, and one coverage section at a time
    const { openMine, versionGate } = await import('./lib/mine.mjs')
    const { cmdCatalog, cmdCoverage } = await import('./lib/cmd-views.mjs')
    const mine = openMine(SCRIPT_DIR, GIVEN_ROOT)
    const g = versionGate(mine, errln); if (g) { rc = g; break }
    rc = cmd === 'catalog' ? cmdCatalog(mine, outln, rest) : cmdCoverage(mine, outln, rest); break
  }
  case 'embed': {
    // Read-only for the mine; `stop` ends the resident embedding helper (outside the mine's files).
    const { openMine, versionGate } = await import('./lib/mine.mjs')
    const { cmdEmbed } = await import('./lib/cmd-embed.mjs')
    const mine = openMine(SCRIPT_DIR, GIVEN_ROOT)
    const g = versionGate(mine, errln); if (g) { rc = g; break }
    rc = cmdEmbed(mine, outln, rest); break
  }
  case 'effects': {
    const { openMine, versionGate } = await import('./lib/mine.mjs')
    const { cmdEffects } = await import('./lib/cmd-displace.mjs')
    const mine = openMine(SCRIPT_DIR, GIVEN_ROOT)
    const g = versionGate(mine, errln); if (g) { rc = g; break }
    const { isV4 } = await import('./lib/truth-model.mjs')
    if (isV4(mine)) { const { effectsCurrent } = await import('./lib/current-truth.mjs'); rc = effectsCurrent(mine, outln, rest); break }
    rc = cmdEffects(mine, outln, rest); break
  }
  case 'list': {
    // Read-only: no lock. Schema 4 only — a v3 mine's list is its index.
    const { openMine, versionGate } = await import('./lib/mine.mjs')
    const { isV4 } = await import('./lib/truth-model.mjs')
    const mine = openMine(SCRIPT_DIR, GIVEN_ROOT)
    const g = versionGate(mine, errln); if (g) { rc = g; break }
    if (!isV4(mine)) { errln('weavedoc list: schema 4 only — on a v3 mine the card list is truths/index.md'); rc = 2; break }
    const { cmdList } = await import('./lib/current-truth.mjs')
    rc = cmdList(mine, outln, rest); break
  }
  case 'intake': {
    // attest's shape: the whole argv goes to the command, which judges it and prints its usage line
    // to STDOUT with exit 2 — a write command's refusals belong on the same stream as its receipts.
    const { openMine, versionGate } = await import('./lib/mine.mjs')
    const { cmdIntake } = await import('./lib/cmd-intake.mjs')
    const mine = openMine(SCRIPT_DIR, GIVEN_ROOT)
    const g = versionGate(mine, errln); if (g) { rc = g; break }
    rc = cmdIntake(mine, outln, rest); break
  }
  case 'reindex': {
    // Like attest, the bash dispatch forwards reindex's whole argv — but reindex's own usage line
    // goes to STDERR, not stdout. Two write commands, two spellings; both are contract.
    const { openMine, versionGate } = await import('./lib/mine.mjs')
    const { cmdReindex } = await import('./lib/cmd-reindex.mjs')
    const mine = openMine(SCRIPT_DIR, GIVEN_ROOT)
    const g = versionGate(mine, errln); if (g) { rc = g; break }
    rc = cmdReindex(mine, outln, errln, rest); break
  }
  case 'seal-review': {
    // The dispatch owns the arity here (bash does too), so a third argument is a stderr usage and
    // exit 2, while the command's own refusals go to stdout.
    if (rest.length < 1 || rest.length > 2) usage2('weavedoc seal-review <doc-id> [draft|final]')
    const { openMine, versionGate } = await import('./lib/mine.mjs')
    const { cmdSealReview } = await import('./lib/cmd-seal-review.mjs')
    const mine = openMine(SCRIPT_DIR, GIVEN_ROOT)
    const g = versionGate(mine, errln); if (g) { rc = g; break }
    rc = cmdSealReview(mine, outln, rest[0], rest[1]); break
  }
  case 'pull': {
    if (rest.length !== 1) usage2('weavedoc pull <term>')
    const { openMine, versionGate } = await import('./lib/mine.mjs')
    const { cmdPull } = await import('./lib/cmd-pull.mjs')
    const mine = openMine(SCRIPT_DIR, GIVEN_ROOT)
    const g = versionGate(mine, errln); if (g) { rc = g; break }
    const { isV4 } = await import('./lib/truth-model.mjs')
    if (isV4(mine)) { const { pullCurrent } = await import('./lib/current-truth.mjs'); rc = pullCurrent(mine, outln, rest[0]); break }
    rc = cmdPull(mine, outln, rest[0]); break
  }
  case 'status': {
    // The --json shape validate/scope use, for the same reason: the flag is either first or a typo.
    let sopen = false
    let sa = rest
    if (sa[0] === '--open') { sopen = true; sa = sa.slice(1) }
    if (sa.length !== 0) usage2('weavedoc status [--open]')
    const { openMine, versionGate } = await import('./lib/mine.mjs')
    const { cmdStatus, cmdStatusOpen } = await import('./lib/cmd-status.mjs')
    const mine = openMine(SCRIPT_DIR, GIVEN_ROOT)
    const g = versionGate(mine, errln); if (g) { rc = g; break }
    rc = sopen ? cmdStatusOpen(mine, outln) : cmdStatus(mine, outln); break
  }
  case 'gaps': {
    if (rest.length !== 0) usage2('weavedoc gaps')
    const { openMine, versionGate } = await import('./lib/mine.mjs')
    const { cmdGaps } = await import('./lib/cmd-gaps.mjs')
    const mine = openMine(SCRIPT_DIR, GIVEN_ROOT)
    const g = versionGate(mine, errln); if (g) { rc = g; break }
    rc = cmdGaps(mine, outln, errln); break
  }
  case 'census': {
    if (rest.length !== 0) usage2('weavedoc census')
    const { openMine, versionGate } = await import('./lib/mine.mjs')
    const { cmdCensus } = await import('./lib/cmd-census.mjs')
    const mine = openMine(SCRIPT_DIR, GIVEN_ROOT)
    const g = versionGate(mine, errln); if (g) { rc = g; break }
    rc = cmdCensus(mine, outln); break
  }
  case 'impact': {
    if (rest.length !== 1) usage2('weavedoc impact <material-id>')
    const { openMine, versionGate } = await import('./lib/mine.mjs')
    const { cmdImpact } = await import('./lib/cmd-impact.mjs')
    const mine = openMine(SCRIPT_DIR, GIVEN_ROOT)
    const g = versionGate(mine, errln); if (g) { rc = g; break }
    const { isV4 } = await import('./lib/truth-model.mjs')
    if (isV4(mine)) { const { impactCurrent } = await import('./lib/current-truth.mjs'); rc = impactCurrent(mine, outln, rest[0]); break }
    rc = cmdImpact(mine, outln, rest[0]); break
  }
  case 'conflict': {
    if (rest.length < 1 || rest.length > 2) usage2('weavedoc conflict list | add <entry.json> | remove <cNNN>')
    const { openMine, versionGate } = await import('./lib/mine.mjs')
    const { cmdConflict } = await import('./lib/cmd-state.mjs')
    const mine = openMine(SCRIPT_DIR, GIVEN_ROOT)
    const g = versionGate(mine, errln); if (g) { rc = g; break }
    rc = cmdConflict(mine, outln, rest); break
  }
  case 'truth': {
    // Schema 4's one write path for current facts. The command judges its own argv (attest's shape).
    const { openMine, versionGate } = await import('./lib/mine.mjs')
    const { cmdTruth } = await import('./lib/truth-apply.mjs')
    const mine = openMine(SCRIPT_DIR, GIVEN_ROOT)
    const g = versionGate(mine, errln); if (g) { rc = g; break }
    rc = cmdTruth(mine, outln, rest, {}, out); break
  }
  case 'migrate': {
    // Reads the SOURCE schema explicitly, so it takes no ordinary version gate: it is the one command
    // that runs on a v3 mine to make it v4, and the one that finishes or rolls back a migration.
    const { openMine } = await import('./lib/mine.mjs')
    const { cmdMigrate } = await import('./lib/cmd-migrate.mjs')
    rc = cmdMigrate(openMine(SCRIPT_DIR, GIVEN_ROOT), outln, rest); break
  }
  case 'alloc': {
    if (rest.length !== 1) usage2('weavedoc alloc <conflict|material|truth>')
    const { openMine, versionGate } = await import('./lib/mine.mjs')
    const { cmdAlloc } = await import('./lib/cmd-state.mjs')
    const mine = openMine(SCRIPT_DIR, GIVEN_ROOT)
    const g = versionGate(mine, errln); if (g) { rc = g; break }
    rc = cmdAlloc(mine, outln, rest); break
  }
  case 'version': {
    let json = false
    let a = rest
    if (a[0] === '--json') { json = true; a = a.slice(1) }
    if (a.length !== 0) usage2('weavedoc version [--json]')
    rc = cmdVersion(json, (await import('./lib/mine.mjs')).RUNTIME_SCHEMA); break
  }
  case 'help':
    // the command list, as a request rather than a mistake (0.12.7: a skill run asked for help and got exit 2)
    outln(USAGE); rc = 0; break
  default:
    if (NOT_PORTED.has(cmd)) {
      errln(`weavedoc: '${cmd}' is not ported to the Node runtime yet — run it with the bash bundle`)
      process.exit(3)
    }
    outln(USAGE)
    process.exit(2)
}
// Exit only after stdout has taken every byte (0.12.4): stdout to a pipe is asynchronous on macOS,
// and process.exit() with writes still queued cut a large --json packet short there (Linux and
// Windows write pipes synchronously, so the suite stayed green on both). The empty write's callback
// runs after every earlier write has been handed to the OS.
process.stdout.write('', () => process.exit(rc))
