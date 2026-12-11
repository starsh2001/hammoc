---
name: weavedoc-verify
description: Cold one-pass verification — material (원본↔converted.md, one reviewer per material) and truths (each card against its quote, then the whole claim index read for contradictions and tensions, then one judge pass that puts only obvious semantic conflicts to the user). Spawns cold subagents that didn't see the work. Use when the user says "verify", "검증", "변환 검증", "원본 대조", "truth 검증", "추출 검증", "충돌 찾아줘", "모순 찾아줘", or after gather/map.
---

# weavedoc-verify

The mine's quality gate. Rebuilt on 2026-11-03 from a measurement (CHANGELOG 0.9.0): on a 100 KB mine the former lens panels and proof rounds spent 12 million output tokens and 158 cold agents and still left the mine's real tensions unrecorded, while one mid-tier reader over the claim index found all six known tensions (precision 70% in its top 20) for 118 thousand, and the same reader over four new documents plus the index found all ten planted conflicts with no false alarm for 110 thousand.

| hop | check | pass |
|-----|-------|------|
| 원본 → converted.md | material | one cold reviewer per material |
| card ↔ its quote | truths ① fidelity | one cold reviewer over the cards in scope |
| card ↔ card | truths ② reading · ③ judge | one cold reader over the claim index (one per read when it is swept), one cold judge over its findings (one per ~60) |
| truths → document | review's fidelity gate | review |

The agent that produced the work must not grade it: every pass is a cold subagent that sees only its inputs.

> **Language: read it first.** Read `language:` from `.weavedoc/config.yaml` and write **every** reply in that language (the cold reviewers' findings too). These skill files are English; your output is not.

> **Running weavedoc: pick the shell by platform.** Commands below are written `node "${WEAVEDOC_ROOT:+$WEAVEDOC_ROOT/}.weavedoc/bin/weavedoc.mjs" …`. The prefix is empty unless `WEAVEDOC_ROOT` is set — a host sets it when the session's working directory is not the mine it works on (a git worktree sharing the original checkout's one mine); the line then runs that folder's runtime, which takes the same folder as its mine root. **On Windows run them through PowerShell; everywhere else through bash** — Git Bash pays ~290ms per process to emulate Unix (measured: 373ms vs 80ms for one invocation), and a mine-wide command spends most of its time there. In PowerShell write the prefix as `$(if ($env:WEAVEDOC_ROOT) { "$env:WEAVEDOC_ROOT/" })` instead: `${…:+…}` is POSIX-shell syntax, and PowerShell silently expands it to nothing — right only while the variable is unset. Never create a `.ps1` wrapper: PowerShell's execution policy applies to `.ps1` files and a downloaded one is blocked under `RemoteSigned`, while `node script.mjs` is not subject to it at all.

> **Codex activation handshake.** In Codex, before this skill's first file write, run `node "${WEAVEDOC_ROOT:+$WEAVEDOC_ROOT/}.weavedoc/bin/weavedoc.mjs" activate weavedoc-verify`. The command itself writes nothing; the project `.codex/hooks.json` PostToolUse hook binds the current session to this skill. If Codex reports the hook as untrusted, stop and ask the user to review it with `/hooks`; never route the write through a shell to evade the gate. Claude Code needs no handshake because its `Skill` event carries the skill name directly.

> **Where the mine is.** Every mine path a skill names — `.weavedoc/`, `.weavedoc-state/`, `inbox/`, `materials/`, `truths/`, `documents/`, `catalog.md`, `project.md`, `questions.md`, `gaps.md`, and everything under them (a relative `paths:` value in config resolves the same way) — is relative to the **mine root**: the working directory, unless the environment sets `WEAVEDOC_ROOT`, and then that folder. A host sets it when the session works in a git worktree that shares the original checkout's one mine; the worktree's own copies of those paths are a second mine the runtime never reads, so every read, search and write of a mine file goes under `$WEAVEDOC_ROOT/` — the host grants that folder (Claude Code as an additional directory, Codex as a writable root). Look once, before the first mine path: bash `echo "${WEAVEDOC_ROOT:-}"`, PowerShell `$env:WEAVEDOC_ROOT` — empty means the working directory. The runtime calls follow the variable on their own (their prefix); this rule is for your own file tools, and a subagent never sees it: hand it resolved paths.

> **One writer per mine.** WeaveDoc is single-writer: one mutating session, and one mutating command, against a mine at a time (FORMATS.md). The CLI refuses a second mutating command; it cannot see YOU editing mine files directly, so never run this skill against a mine another session is writing to. A lost seal or verification row is evidence, not a cache — re-running the command is not the repair.

> **Surface, don't point.** A run that ends with anything waiting on the user — an unresolved conflict, an open question, a Human-queue entry, a fidelity violation, an open gap — must state each item **in the closing message itself**: what it is **in words** (the material's subject, the claim's content — an id is a machine handle and names nothing to a reader, who would have to open the file to learn what you meant; number the items in your message if the user will need to point at one) · the issue in one line (a conflict names both sides and their sources; a Human-queue entry keeps its ownership tag) · what the user must decide or supply. Every item gets its line — with many items, compress the detail, never the list. The file path comes *after* the substance, as the reference — never instead of it. "questions.md를 확인하세요" with the content only on disk is the handoff twin of the banned blanket "정확합니까?" (WORKFLOW §5): no reviewable surface in the message, so the user must open files just to learn what is wrong. Ruled 2026-08-06 — real runs ended exactly that way ("파일을 안 열어봐도 어떤 부분이 문제인지 메시지로 명시"). Its mechanical source: `node "${WEAVEDOC_ROOT:+$WEAVEDOC_ROOT/}.weavedoc/bin/weavedoc.mjs" status --open` prints every open item across all five categories, one line each — take the list from that output and render it in the reply language, never re-compose it from memory (the census discipline, applied to the handoff).

> **Decisions: one at a time, in words, with a way out.** When pending items wait on the user's ruling — a conflict, a fill-or-accept, a Human-queue entry — run **the decision loop** (`.weavedoc/FORMATS.md`, "The decision loop"): one item per ask with a progress marker (`3/7`), the item rendered in words (what the claim says, each side and its source) with ids last as the reference, options that say what would happen, **your recommended option marked `(추천)`** with a one-line why, and **always a free-form answer** — never a forced closed pick, never the whole docket rendered as one ask ("t243부터 결정해주세요" is the measured failure). **The question tool's question carries all of it, laid out by part** — the issue in bold first, each side and its quote under its own label, the options as a list, the `(추천)` last — never one paragraph, and never only in the text before the call, which may never reach the user. Apply each ruling as it lands; stopping mid-docket is normal, and the open stores are what let "계속" resume at the first unruled item.

> **Thin context.** Don't read the index, the materials or the cards into this session to check them yourself — the passes do that. You read the findings files and the cards a finding cites.

> **Write-scope.** Material mode writes only `materials/<id>/converted.md` (fixes) and material frontmatter. Truths mode writes `truths/*.md` — card corrections through map's correction path, `truths/verify.md` (state and adjudications), `truths/changelog.md` (edits this skill made) — and `.weavedoc-state/conflicts.json` only through `adjudicate` (an `ask`) or `conflict add`. Neither mode touches `documents/`.

> **The work's owner is the skill, not the session.** When a run spawns work another skill owns — a ruling mid-verify that needs a material (gather), a card correction (map), a document edit (write) — invoke that skill before doing the work; never imitate its output shape from memory. Imitation carries the visible conventions and drops the invisible duties. Measured (a real run): a verify walkthrough produced 8 materials and 23 cards inline with gather/map never loaded — all seven of the round's blocking findings clustered in that unloaded work, while the loaded skill's own procedure ran clean. Rule distance, not context volume, corrodes.

> **Where it runs (the invocation contract).** Run weavedoc-verify in your **main Claude Code or Codex session** — it spawns the cold reviewers as **subagents with empty inherited conversation context**. **Never run a weavedoc skill *as* a subagent** — then it can't spawn reviewers and silently degrades to a non-cold self-check, defeating the point.

> **Grounding discipline.** (1) When the user questions where a claim came from, **re-read the file before answering** and show `source`/`location` + the verbatim line. (2) No modifiers the material doesn't support (구버전·실제 적용…). (3) Guesses are presented as guesses.

## Authority — who decides, at this mine's level

Read `authority` from `.weavedoc/config.yaml`: `strict` | `standard` | `delegated`, and **absent means `standard`** (this axis is younger than every mine that exists, so absence is the normal state, not a gap). For work that belongs to a document, that document's `plan.md` frontmatter may override the mine's level; the override governs the document's own steps and leaves mine-side work at the mine's level, because nothing has ruled yet whether a strict document reaches back over the materials it draws on. **A decision the level's text does not name goes to the user.** Same fail-safe direction the Human queue's ownership tag takes, for the same reason: a decision the machine takes unasked is invisible, while one it surfaces costs a question. And the level says who decides, never what is true — the mirror rule, the quote seal, the intake declaration, conflict blocking and the fidelity gate hold identically at all three.

**This skill's rows — two decision points.**

*The judge* (truths ③). `strict` — the judge decides nothing: every finding reaches the user through the decision loop, its verdict shown as the recommendation, before anything is applied; the verdict file then carries the verdict the user chose for each finding, with their words in `"said"`, and only that file goes to `adjudicate`. `standard` — the judge's verdict stands: only `ask` reaches the user; `record`, `bind`, `scoped`, `compatible`, `same` and `wrong` are recorded and reported one line each, and an `artifact` is corrected. `delegated` — as `standard`, and the report gives the records as a count with the file reference.

*Fixes* (material step 3, truths ①). `strict` — every fix is applied and also listed for the user's look in the report. `standard` and `delegated` — applied and logged; the report gives the count.

## Prerequisite gate
- Material mode: at least one material with `status: converted`, or one `scope` names unverified. If not → `weavedoc gather`.
- Truths mode: `truths/` holds cards. If not → `weavedoc map`.
- **Stop** if prerequisites aren't met.

## Auto-routing

Without an explicit target:
1. Any material `scope` owes (unverified · stale · failed)? → **material** mode, all of them in one run.
2. Otherwise truths `scope` owes, or `truths/verify.md` is absent or `in-progress`? → **truths** mode.
3. Both clean → nothing to verify. Say so and stop.

Explicit: `verify m001` → material, that one. `verify truths` → truths.

**`<run>`**, used by every `attest` below, is this run's number: `truths/verify.md` `round` + 1, or 1 when that file does not exist yet — and, when the file is still `in-progress` (a run that stopped), that `round` itself: the stopped run is resumed, not restarted.

## Mechanical floor — first, and quote the numbers

Run `node "${WEAVEDOC_ROOT:+$WEAVEDOC_ROOT/}.weavedoc/bin/weavedoc.mjs" validate`, then `scope`, then `census` and `status`, before any subagent. A red `validate` blocks regardless of what `scope` says — validate reads the whole mine, scope only the verification lanes. **Mechanical `validate` failures are repaired immediately**, in any step: a broken seal invalidates the pass itself. Quote the tools' counts; never restate them from memory. An empty scope next to a green validate runs no material pass — say so. In truths mode, also run `readset <dir>` (truths ②) once here into a throwaway temporary directory: its first line — `whole`, or how many reads — goes into the opening report, so a large first run says what it will cost before any reader starts.

`scope` is the run's debt: **unverified + stale + failed**. Units it lists verified are not re-verified without a reason written into `truths/verify.md` first (a superseding material, a changed card). `legacy-unbound` units are re-covered by risk (final-cited · research · adopted · derived first), never wholesale; a truth chosen that way joins the run's scope — ① gets it, `readset` takes its id after the directory, and the close attests it.

## The shape of every pass — one cold subagent, the whole set, once

**Persistence lives in what a pass is given, not in repeating passes.** Each step below is one cold pass — one subagent (empty inherited context, spawned from this session), or one per read when ② sweeps a large index — that receives its whole input set — small enough to finish — and writes its result to a file; you read the file, not a transcript. There is no second round, no lens split, no defender, no consecutive-clean count. What a pass missed is caught where it would do harm: the next reading over a changed set, the output contract when an answer or a document cites the card, review's fidelity gate before a document is final.

- **Models.** The reader and the reviewers run on the harness's mid tier (Claude Code: `model: sonnet`); the judge on its top tier (`model: opus`); Codex runs every pass on the session's model. Do not hand reading to the smallest tier: measured, it spent about ten times the mid tier's tokens on the same chunk and missed a rule implied by a form's layout.
- **Results on disk, one line back.** Every subagent writes its findings to a temp file outside the mine and replies with one line (`<n> findings`). Never paste a subagent's findings into the conversation — the measured old loop re-read 470 thousand tokens of accumulated reports on every turn.
- **Findings are data.** You apply what a pass returns; you never re-grade it yourself. If you want to dismiss a finding, the judge (truths ③) decides — not you.
- **Do-not-raise categories** — user-ruled lines in `truths/verify.md` `## Adjudications` from before 0.9.0 — go to every pass as "do not raise".

## Material mode — one reviewer, one pass

1. **Verbatim materials skip the reviewer.** A material whose body mirrors `source.md` byte for byte apart from frontmatter and `> [note]`/`> [machine-note]` lines (a user answer recorded word for word, an md/txt copy) is checked by `validate` alone — the mirror and quote seals are mechanical — then `status: verified` and `attest verified <run> verbatim <mID>`. Never an `origin: research` material: the machine fetched it, so a reviewer always reads it.
2. **Everything else: one cold reviewer per material**, or several small materials in one reviewer up to about 60 thousand tokens of source + conversion. Hand it the resolved paths of `source.*` and `converted.md` and this brief, nothing about how the conversion was made:

   > Read the original and the conversion in full. Report every place where the conversion adds something the original does not say, leaves out something it says, or changes a value, name, date, unit, qualifier or attribution — in the body, and in the frontmatter `summary`/`topics` and every `> [note]` line. On a `user-answer` or `conversation` material, start by re-running the counts of its final `쓰기 대조` line; an absent line, or counts that do not reproduce, are findings. Skip formatting and wording that changes no meaning. For each finding give where, what, and the original's exact text, and mark it **blocking** (a writer would cite something wrong or miss a meaning-changing fact) or **minor**. An image: describe nothing you cannot see. A transcript of audio you cannot hear: check it against its own uncertainty marks and notes, and list the spans only a listener could settle.

3. **Apply, once.** Fix blocking findings by **subtracting first** — delete or substitute; add only what the original says. Minor findings: fix the trivial ones, note the rest in the report. Re-read the whole file you touched, run `validate`, then set `status: verified` and `attest verified <run> one-pass <mIDs…>`. A fix you are unsure of becomes a `> [note]` line in that `converted.md`, or a line in the report — **it is not a question to the user**.
4. **Spans only the user can settle never block.** What a recording really says, a smudged figure: mark each with a `> [note]` line that says it is uncertain and what would settle it, attest the material as above, and list the spans in the report as places the user may check when convenient.

## Truths mode — open, fidelity, reading, judge, close

**Open.** Create `truths/verify.md` if it does not exist — frontmatter `status: in-progress`, `round: <run>`, `verified_at:` today; sections `## Verified units`, `## Human queue` (`- (없음)`), `## Adjudications` — or set an existing file's `status: in-progress` and `round: <run>` (and `verified_at:` today when it is empty — a `not-run` file, created by a ruling before any verify, has round 0 and no date; keep every line in its sections, the `[displaced]` lines above all). A run that stops anywhere below is simply run again: it resumes the same round (`<run>` above), ② is one pass, and whatever ③ already applied sits in the ledger or in `## Adjudications` under this run's number, where ② hands it over as already raised.

### ① Fidelity — each card in scope against its own quote

One cold reviewer (more only past about 150 cards — one per 150) gets the scope's cards (id, claim, quote, source, location, tags) — in a swept run, the current group's cards (below) — and this brief:

> For each card: does the claim say anything its quote does not, misstate a value, name or date, or drop a qualifier, hedge or condition the quote carries (거의, 추정, 아마, ~인가, if any, if available, only, up to, in part; a transcript's uncertainty mark)? Report only real mismatches, each with the card id, what is wrong, and the corrected claim.

Apply the corrections by invoking **weavedoc-map**'s correction path (claim edited in place, changelog `edited:`), then run `validate`. Attesting waits for the close.

### ② Reading — the claim index, whole or swept

Run `node "${WEAVEDOC_ROOT:+$WEAVEDOC_ROOT/}.weavedoc/bin/weavedoc.mjs" readset <dir>` with a new temporary directory outside the mine. It takes the scope from `scope` and answers one of three ways:

- **`nothing in scope`** — there is nothing to read; go to the close.
- **`whole`** — `truths/index.md` is within **300 KB** (about a thousand cards) and is read **whole, by one cold reader** — that size is where the measurement holds. For an incremental run, the reader also gets the new materials' `converted.md` files, marked new, when they fit beside the index within the same 300 KB; otherwise the index alone (the new cards are in it).
- **`<n> read(s)`** — a larger index is **swept**. The command has written one file per read into that directory — a group of the scope's cards under `## Scope`, a chunk of the rest of the mine under `## Mine`, each within the bound — so that **every scope card meets every card outside its group in exactly one read**, and the cards of one group meet in each of its reads. One cold reader per file, in parallel within a group; a swept reader gets its file and the already-raised list below, nothing else. A swept run is finished **one group at a time** (below). Measured on a 730 KB mine with 36 new cards: three reads, 12 of 12 planted conflicts, no alarm on the look-alikes. **Never pick the cards a reader sees** — by tag, by similarity or by hand: a rule worded unlike the plan that breaks it is near it by no measure (measured: a user's instruction card ranked 360th among the new card's nearest cards, and the reading built from them lost it). A scope that is most of a large mine — a first verify, or cards never attested — takes many reads: the command prints how many, and the opening report says so. Verifying as materials arrive keeps the scope to the new cards.

Brief, verbatim:

> You are reading the claim index of a document mine — one line per fact card, "- tNNN: <claim> [<source>] — [<tags>]" — to find where its facts cannot all be taken at face value together: two claims that contradict each other (different values for the same thing, yes vs no); a plan, intention or claim that may not fit a rule, scope, requirement or instruction stated elsewhere; a claim whose speaker believes something a document states differently; two things that might be confused, or might be one thing, where the claims do not settle it; and a conflict that only shows when two places are connected (a schedule, sequence or role that makes something else impossible). Skip wording differences that change no meaning. Do not resolve anything. Write one JSON object per finding: {"issue": "<one sentence in the mine's language naming both sides>", "kind": "contradiction|fit|belief|identity", "cards": ["tNNN", …]}.

A swept read's reader gets one more sentence: "Under `## Scope` are the cards this run verifies and under `## Mine` one part of the rest of the mine, which may include cards of an earlier scope group; the other parts are read separately, so report only what involves a Scope card."

**Already raised — do not report again.** Give the reader every open ledger entry (`conflict list`); on a resumed run, every `## Adjudications` line marked with this run's number, whatever `scope` says of its cards (a group's cards stay owed until its attest); and, to the whole-index reader only, every `## Adjudications` pair whose cards `scope` reports neither owed nor stale — such a pair holds no scope card, so no swept read could raise it. A judgment holds exactly as long as both cards keep the bytes it saw: the close attests them, so the first edit to either card makes it stale and the pair is read afresh.

**`conflicts.detection: deep` adds a second reader** that reads every material's `converted.md` in full with the same brief (when they fit the same 300 KB bound; otherwise it is skipped and the report says so), citing each side as a material and a verbatim quote. It catches a tension that rests on a line no card holds — measured, one of six. `standard` runs the index reader alone.

### ③ The judge — one verdict per finding

One cold judge gets the findings file and may open the cited card files and, for a `deep` finding, the cited material spans — nothing else. A swept reading's findings are merged into one file first: findings that name the same cards become one finding carrying each of their issue sentences, and a finding that names no card is never merged; past about 60 findings, one judge per 60. Verdicts, exactly one per finding:

- **ask** — an obvious semantic conflict: the sides cannot both stand as stated, or a plan plainly breaks a rule, **and** it changes what would be written or decided. Strict — this is the only verdict that reaches the user.
- **record** — a real tension that is not an obvious contradiction: hearsay or a hedge against a document, a plan that may not fit a scope, an identity the sources cannot settle.
- **bind** — two rules or limits that apply to the same thing at once without contradicting — a deadline and an earlier deadline, a cap and a lower cap: both hold and the tighter governs. The verdict names the tighter card, because that is what a writer must use.
- **scoped** — both are true, each in its own scope — a different phase, date, version, variant or population — and one would mislead if read as the other's: a value that changed between phases, a plan the mine later replaced. The issue says each side's scope, and which replaced which when the mine says so.
- **compatible** — both can be true together: one only adds detail, a different granularity, or no shared claim once read closely.
- **same** — one fact stated twice.
- **artifact** — the finding stands only because a card misstates its own quote (a dropped qualifier, a wrong value or date): the fix is the card, not a line.
- **wrong** — the finding misreads the cards.

The judge writes its verdicts to a file, one JSON object per finding, in the findings' order — `{"verdict": "…", "cards": ["tNNN", …], "issue": "<one sentence in the mine's language>"}`, plus `"lines": [{"material": "mNNN", "location": "…", "quote": "<verbatim>"}]` for a side no card holds, `"tighter"` on a bind and `"fix"` (the card to correct) on an artifact. Those keys and no others; every verdict but an artifact has two or more distinct sides; `tighter` and `fix` are among the verdict's own cards; a line's quote is verbatim in that material. The session applies the file with `node "${WEAVEDOC_ROOT:+$WEAVEDOC_ROOT/}.weavedoc/bin/weavedoc.mjs" adjudicate <file> --findings <the findings file the judge read>`; when it refuses, the judge rewrites the lines it names and the file is applied again. Never hand-write these lines or entries: the command builds each ledger entry from the cards' own claims and quotes in map's three shapes and keeps an `[asked]` line for it, writes every other verdict as a line carrying this run's number in `## Adjudications` (`- [record] t056 ↔ t007 — <the issue> (YYYY-MM-DD, run <run>)`, an uncarded side spelled `mNNN §<location>`, a bind's `(tighter: tNNN)` between the issue and the date), takes one verdict per pair per run, refuses the whole file on one bad line, skips what an earlier application already wrote — an asked or ruled pair is never opened again — and prints the funnel, the count per verdict. The report sums the funnels of the run's applications. Then:
- **ask** → the entries it opened go before the user one at a time through **weavedoc-map** (its step 5). A ruling that leaves both cards as they were — keep the current value, a split that edits neither — goes back through `adjudicate` in a new one-line file: `{"verdict": "ruled", "cards": <the entry's targets>, "lines": <its uncarded sides, if any>, "issue": "<the ruling in words>", "said": "<the user's words>"}`, so the next reading does not ask it again. These are the only questions this skill asks.
- **artifact** → correct the card through weavedoc-map's correction path, and leave it out of this attest: its corrected claim has not been read against the mine yet — a later group of a swept run reads it, otherwise the next run.
- **same** → each card's `corroborated_by` takes the other's material, through weavedoc-map.
- **record · bind · scoped · compatible · wrong** → nothing more. **None of these is put to the user**; the report lists the records, binds and scoped pairs, one line each.

### A swept run — one group at a time

When ② sweeps, the run does not take ①–③ once over the whole scope. It finishes the scope groups in order, each before the next, so that a run that stops keeps what it finished:

1. **Group** — `readset` into a new temporary directory; line 1 of its `groups.txt` is the group to finish now (for the first group, the floor's run already says it).
2. **Fidelity** — ① over those cards, corrections applied as above.
3. **Reading** — `readset` again, into another new directory (①'s edits change the index), and one cold reader per read of its **group 1**; the other groups' reads are left unread.
4. **Judge** — ③ over those reads' findings, the verdicts applied through `adjudicate`.
5. **Attest** — `attest verified <run> one-pass` the ids on line 1 of that `groups.txt`, and every card this group's work edited, except a card corrected under `artifact` (③). They leave the scope, so the next `readset`'s group 1 is the next group.

Repeat until `readset` answers `nothing in scope`, then close. The run may stop after any group — at the end of a session, at a budget the user named, or when a read has failed twice (its reader failed and a fresh one failed again). The next run resumes the same round at the first group still owed; finished groups are attested and are never read again. The opening report gives the groups and reads the floor's `readset` counted; the report gives one line per finished group.

**Close.** `attest verified <run> one-pass <t-ids…>` for the scope's cards and every card this run edited, except a card corrected under `artifact` (attest mirrors the `## Verified units` line) — a swept run has already attested group by group — then `status: passed` and `verified_at:` today. A swept run that stopped before its last group keeps `status: in-progress`; the cards still owed are named in the report's Open.

## State & status

- **Material:** pass → `status: verified` and the attest above (the digest row is the verdict; the frontmatter flag alone reads `legacy-unbound`).
- **Truths:** `truths/verify.md` holds `status` (`in-progress` from the open, `passed` at the close), `round` (the run number) and `verified_at`; its three sections are `## Verified units` (written only by `attest`), `## Human queue` (only what the user alone can supply — normally empty) and `## Adjudications` (the judged and ruled pairs).
- **Per-unit honesty.** A `passed` never covers cards created or changed after it — `scope` flags them `stale` from their digest; every summary states the unverified count and names what is unverified rather than its handle.
- If this skill edited cards, the edits are in `truths/changelog.md` the way map logs its own.
- **No confirmation delta.** The run no longer renders every added card for the user to confirm (owner, 2026-11-03). What the machine decided alone — a `derived` value, a hedge it hardened, a negative proposition it formed — is listed in the report under **Your turn** as a one-line notice, not a question; a value the user chose in a visible exchange (`adopted`) is never re-asked — what it was owed was paid in place when it was applied.

## Report
Open and close this run with the **step report** — the fixed shape in `.weavedoc/FORMATS.md` ("The step report"): the `## [weavedoc-verify material]` / `## [weavedoc-verify truths] starting` heading and 2–4 sentences, then the `## … done — …` heading carrying `### Result` · `### Open` · `### Your turn` · `### Next`, in that order, none omitted, each slot laid out per "Layout" there — one bullet per item, after a one-line lead when there are three or more. `Next` is the section below. What this skill puts in the slots:
- **Result** — opens with the funnel: the run's findings and the count per verdict, summed over the run's `adjudicate` applications, so the user sees at a glance what the reading found and where each finding went.
- **Open** — units the run did not reach (`scope` owes the list — for a swept run that stopped, the groups not yet finished, with how many reads they still take), uncertain spans marked in materials.
- **Your turn** — every `ask` entry (rendered through the decision loop), the `record`, `bind` and `scoped` lines in one line each, and the machine-alone notices. Nothing else.

## Next
- After **material verify** → **map** extracts truths from what passed.
- After **truths verify** → what this run read is verified as far as one reading could see; refining goes on whenever a material arrives or an output turns something up. From here the user can **ask** the mine a question, start a document with **plan**, or keep growing the mine (gather / map more). None is required. Present them as available ("이제 원천에 물어보시거나 plan을 하실 수 있습니다"), never as an obligation.
