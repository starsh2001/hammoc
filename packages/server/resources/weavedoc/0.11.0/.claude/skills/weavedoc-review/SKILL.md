---
name: weavedoc-review
description: Fidelity gate (mandatory: contradiction/unsupported/missing-required) + cold multi-persona advisory review of the draft. Use when the user says "review", "review it", "검토", "다관점 검토", or after write/refine. Produces documents/<doc-id>/review.md.
---

# weavedoc-review

The data mine's output quality gate — did the document stay faithful to the mine? Two distinct passes:

- **A. Fidelity gate (mandatory).** weavedoc's warranty — *did the draft stay faithful to the declared materials?* Always runs; cannot be skipped or edited away. Blocking.
- **B. Advisory panel (optional).** A cold multi-persona pass for quality and persuasiveness. Improves the draft; never blocks. Nice-to-have.

The gate is the document's warranty — the output contract's grounding and no-side-taking rules, checked before it ships; the panel is polish. Keep them separate.

> **Language: read it first.** Read `language:` from `.weavedoc/config.yaml` and write **every** reply in that language (the cold reviewers' findings too). These skill files are English; your output is not.

> **Running weavedoc: pick the shell by platform.** Commands below are written `node "${WEAVEDOC_ROOT:+$WEAVEDOC_ROOT/}.weavedoc/bin/weavedoc.mjs" …`. The prefix is empty unless `WEAVEDOC_ROOT` is set — a host sets it when the session's working directory is not the mine it works on (a git worktree sharing the original checkout's one mine); the line then runs that folder's runtime, which takes the same folder as its mine root. **On Windows run them through PowerShell; everywhere else through bash** — Git Bash pays ~290ms per process to emulate Unix (measured: 373ms vs 80ms for one invocation), and a mine-wide command spends most of its time there. In PowerShell write the prefix as `$(if ($env:WEAVEDOC_ROOT) { "$env:WEAVEDOC_ROOT/" })` instead: `${…:+…}` is POSIX-shell syntax, and PowerShell silently expands it to nothing — right only while the variable is unset. Never create a `.ps1` wrapper: PowerShell's execution policy applies to `.ps1` files and a downloaded one is blocked under `RemoteSigned`, while `node script.mjs` is not subject to it at all.

> **Codex activation handshake.** In Codex, before this skill's first file write, run `node "${WEAVEDOC_ROOT:+$WEAVEDOC_ROOT/}.weavedoc/bin/weavedoc.mjs" activate weavedoc-review`. The command itself writes nothing; the project `.codex/hooks.json` PostToolUse hook binds the current session to this skill. If Codex reports the hook as untrusted, stop and ask the user to review it with `/hooks`; never route the write through a shell to evade the gate. Claude Code needs no handshake because its `Skill` event carries the skill name directly.

> **Where the mine is.** Every mine path a skill names — `.weavedoc/`, `.weavedoc-state/`, `inbox/`, `materials/`, `truths/`, `documents/`, `catalog.md`, `project.md`, `questions.md`, `gaps.md`, and everything under them (a relative `paths:` value in config resolves the same way) — is relative to the **mine root**: the working directory, unless the environment sets `WEAVEDOC_ROOT`, and then that folder. A host sets it when the session works in a git worktree that shares the original checkout's one mine; the worktree's own copies of those paths are a second mine the runtime never reads, so every read, search and write of a mine file goes under `$WEAVEDOC_ROOT/` — the host grants that folder (Claude Code as an additional directory, Codex as a writable root). Look once, before the first mine path: bash `echo "${WEAVEDOC_ROOT:-}"`, PowerShell `$env:WEAVEDOC_ROOT` — empty means the working directory. The runtime calls follow the variable on their own (their prefix); this rule is for your own file tools, and a subagent never sees it: hand it resolved paths.

> **One writer per mine.** WeaveDoc is single-writer: one mutating session, and one mutating command, against a mine at a time (FORMATS.md). The CLI refuses a second mutating command; it cannot see YOU editing mine files directly, so never run this skill against a mine another session is writing to. A lost seal or verification row is evidence, not a cache — re-running the command is not the repair.

> **Surface, don't point.** A run that ends with anything waiting on the user — an unresolved conflict, an open question, a Human-queue entry, a fidelity violation, an open gap — must state each item **in the closing message itself**: what it is **in words** (the material's subject, the claim's content — an id is a machine handle and names nothing to a reader, who would have to open the file to learn what you meant; number the items in your message if the user will need to point at one) · the issue in one line (a conflict names both sides and their sources; a Human-queue entry keeps its ownership tag) · what the user must decide or supply. Every item gets its line — with many items, compress the detail, never the list. The file path comes *after* the substance, as the reference — never instead of it. "questions.md를 확인하세요" with the content only on disk is the handoff twin of the banned blanket "정확합니까?" (WORKFLOW §5): no reviewable surface in the message, so the user must open files just to learn what is wrong. Ruled 2026-08-06 — real runs ended exactly that way ("파일을 안 열어봐도 어떤 부분이 문제인지 메시지로 명시"). Its mechanical source: `node "${WEAVEDOC_ROOT:+$WEAVEDOC_ROOT/}.weavedoc/bin/weavedoc.mjs" status --open` prints every open item across all five categories, one line each — take the list from that output and render it in the reply language, never re-compose it from memory (the census discipline, applied to the handoff).

> **Decisions: one at a time, in words, with a way out.** When pending items wait on the user's ruling — a conflict, a fill-or-accept, a Human-queue entry — run **the decision loop** (`.weavedoc/FORMATS.md`, "The decision loop"): one item per ask with a progress marker (`3/7`), the item rendered in words (what the claim says, each side and its source) with ids last as the reference, options that say what would happen, **your recommended option marked `(추천)`** with a one-line why, and **always a free-form answer** — never a forced closed pick, never the whole docket rendered as one ask ("t243부터 결정해주세요" is the measured failure). **The question tool's question carries all of it, laid out by part** — the issue in bold first, each side and its quote under its own label, the options as a list, the `(추천)` last — never one paragraph, and never only in the text before the call, which may never reach the user. Apply each ruling as it lands; stopping mid-docket is normal, and the open stores are what let "계속" resume at the first unruled item.

> **Thin context.** Don't read all truths for the whole document at once. For the fidelity gate, check each section against only its cited truths (grep by truth id from the draft's citations). For the advisory panel, reviewers receive only the draft + plan — not the full truth set.

> **Write-scope.** This skill writes only to `documents/<doc-id>/review.md` (except one stage stamp: `status: reviewing` on this document's `plan.md` — step 5, and leaving it there on escalation). A new conflict discovered here is recorded as a `.weavedoc-state/conflicts.json` entry through the CLI (`conflict add`) — never as an edit to a card. It does **not** otherwise modify `draft.md`, `truths/`, or `materials/`.

> **The work's owner is the skill, not the session.** When a run spawns work another skill owns — a ruling mid-verify that needs a material (gather), a card correction (map), a document edit (write) — invoke that skill before doing the work; never imitate its output shape from memory. Imitation carries the visible conventions and drops the invisible duties. Measured (a real run): a verify walkthrough produced 8 materials and 23 cards inline with gather/map never loaded — all seven of the round's blocking findings clustered in that unloaded work, while the loaded skill's own procedure ran clean. Rule distance, not context volume, corrodes.

> **Where it runs (the invocation contract).** Run weavedoc-review in your **main Claude Code or Codex session** — it spawns the cold reviewers as **subagents with empty inherited conversation context**. **Never run a weavedoc skill *as* a subagent** — then it can't spawn reviewers and silently degrades to a non-cold self-check, defeating the point.

## Shared review engine
> Spawn mechanics, the common preamble, THE BAR, SCOPE, findings format (with ✅/❌ examples), and triage all live in `references/reviewers.md` — **load it before running a round.**

## Authority — who decides, at this mine's level

Read `authority` from `.weavedoc/config.yaml`: `strict` | `standard` | `delegated`, and **absent means `standard`** (this axis is younger than every mine that exists, so absence is the normal state, not a gap). For work that belongs to a document, that document's `plan.md` frontmatter may override the mine's level; the override governs the document's own steps and leaves mine-side work at the mine's level, because nothing has ruled yet whether a strict document reaches back over the materials it draws on. **A decision the level's text does not name goes to the user.** Same fail-safe direction the Human queue's ownership tag takes, for the same reason: a decision the machine takes unasked is invisible, while one it surfaces costs a question. And the level says who decides, never what is true — the mirror rule, the quote seal, the intake declaration, conflict blocking and the fidelity gate hold identically at all three.

**This skill's row — the defender** (`reviewers.md`). `strict` — it closes nothing; `standard` — it closes what a reproducible measurement closes (the recorded-elsewhere close); `delegated` — full triage authority including rejection. Two things do not move with the level, in opposite directions. The **advisory panel stays advisory** at all three: no level lets it block consecration. The **fidelity gate stays blocking** at all three: it is correctness, and the level axis does not reach it.

## Prerequisite gate
- **Single-file:** `documents/<doc-id>/draft.md` must exist. **Multi-file:** `documents/<doc-id>/draft/` must exist with at least one page file. Check `plan.md` to determine which mode.
- `status` must be `drafting` or later. If not → `weavedoc write`.
- **Stop** if no draft exists.

## A. Fidelity gate — mandatory, not editable

Runs before anything else and is **never skipped** (even at `config.review.scale: skip`, which skips only the advisory panel). Write each violation to `review.md` under `# Fidelity violations` as `- [<kind>] <where> — <what>`. These are facts, not opinions: **never triage them down, never adjudicate them away.** Empty = the gate passes.

**A0. Conflict detection — the #1 job, most effort.** The top priority of the whole review. Do **not** merely trust the open-conflict store — **actively re-hunt**: for every load-bearing claim in the draft, grep truths by the same tags and re-check for disagreement, cross-checking every structured fact (number/date/amount/obligation) exhaustively (depth per `config.conflicts.detection`). **A0 always runs — it is part of the mandatory fidelity gate, never skipped regardless of scale.** At `standard` or `full` scale, spawn a **cold conflict-hunter** subagent (see `reviewers.md` fidelity gate lenses). At `light` scale, run A0 **inline** (self-check, not cold) — less independent but still executed. At `skip` scale, A0 still runs inline. Give this the heaviest effort — a miss is a defect, not an accepted cost. Violations (kind **contradiction**):
   - the draft cites a truth that is a **target of an open conflicts.json entry** (unruled), or
   - the draft **silently picks** among an open entry's candidates — including writing both sides as if the user had ruled a split (the attribution of a real 분리·병합 lives in the split cards' own claims; an open entry has no such cards), or
   - a truth-vs-truth contradiction the map missed → record a new conflicts.json entry (`conflict add` — never a card stamp) and flag it.

**A1. Grounding (kind unsupported).** A claim traces to no truth, or its citation is invalid (the write step's rule, re-verified). **And the citation must support the claim as written, not merely its topic.** For a **sample** of cited claims that carry a quantifier, condition, or exception (모든/항상/유일/예외 없이, a date bound, a numeric threshold — the structured-fact set A0 already sweeps), compare four things: the truth's own condition · the plan's agreed scope (`scope_tags` + the section note) · the draft's wording · what a reader of that sentence takes away. A claim that narrows or widens the truth's condition so the reader takes away a different set is `unsupported` — the citation covers a different claim. Covering **less** than the truth is NOT a violation when the plan agreed that scope and the draft states it — a document may deliberately describe a subset; the defect is only the unstated or distorting narrowing. A handful of claims, not a census: this is a sampled deepening of A1, never a new lens or a new round.

**A2. Completeness (kind missing-required).** *Only if* `config.fidelity.completeness: required` — a required element/section is absent, or a `project.md` `required_tags` tag has zero truths. Drive off the plan's `required` notes and the normative materials.

**Deterministic floor.** `weavedoc validate` mechanically checks the invariants the gate rests on — every truth source resolves to a material, the state files parse (a missing or malformed store fail-closes, never "no conflicts"), any open conflicts.json entry blocks shipping (`CONFLICT-OPEN`), dangling entry references are named, every `required_tags` tag has at least one truth, no `final.md` ships with open fidelity violations, every truth body seals against its source. Run it; a non-zero exit is a blocking violation regardless of the AI pass. (Form is the machine's job; meaning is the gate's.)

## B. Advisory panel — optional, editable

1. **Panel.** Propose review personas fit to this document/project; the user may edit or drop any (this panel is advisory, so that's safe). Default lenses: **logic** (connections hold, no leaps) · **gap-finder** (thin/weak spots that aren't outright unsupported) · **reader-proxy** (clear and persuasive to the target reader) · **editor** (wording, concision, consistency) · **breaker** (try to break the argument; name the weakest claim).
2. **Cold spawn.** Run each persona as a subagent with **empty context**, in parallel, told: *"find flaws; assume there is a problem."* Scale count/effort by `config.review.scale` (`skip|light|standard|full`). `skip` skips the advisory panel entirely — **the fidelity gate still runs.**
3. **Triage.** Run an over-strictness reviewer (mandatory at `standard` and `full`; at `light` only under the producer rule — see reviewers.md) over the **advisory** findings only (KEEP / DOWNGRADE / DROP) to drop nitpicks. **Never touch fidelity violations.**
4. **Don't re-litigate.** Skip advisory findings already settled in `review.md` `adjudications`.
5. **Write findings** to `review.md` under `# Findings`: `- [severity] <where> — <what + why>`, severity `critical|should-fix|nice-to-have`. Set `status: reviewing`.

## Strength & convergence

Pass judgment by `config.review.strength` (default 1 for advisory):
- strength 1 = only `critical` advisory findings block
- strength 2 = + `should-fix` blocks
- strength 3 = + `nice-to-have` blocks

Fidelity violations **always block regardless of strength** — they are not advisory.

**Count the clean rounds — one is not convergence.** `config.review.repeat` (read at this run's scale) is how many clean advisory rounds **in a row** end the loop. `refine` step 7 already loops on this number, so this is where the count is produced:
- Round clean at the `strength` bar → `consecutive_passes` + 1.
- Round has a blocking advisory finding, **or the defender made a bar-crossing ticket-downgrade** (blocking at its claimed grade, non-blocking at the new one — reviewers.md ladder) → back to **0**, never decremented. The downgraded finding's test is the next fresh panel; the loop may not converge before it runs.
- Record it in `review.md` next to the round number, after **every** round, so a cold session resumes the loop rather than restarting it.
- After **every** round, run `node "${WEAVEDOC_ROOT:+$WEAVEDOC_ROOT/}.weavedoc/bin/weavedoc.mjs" seal-review <doc-id> draft` — it pins the exact bytes and context this round reviewed (`reviewed_digest` + `review_context_digest`, computed by the tool, never by hand). Refine's edits will then show as a digest mismatch until the next round re-seals; that mismatch is precisely the staleness signal `consecrate` and `validate` obey.
- Count short of `repeat` → run another **fresh cold** panel (§2, new subagents, same adjudications) even though this round was clean. Reusing the panel measures reviewer fatigue, not the document.

This lane is advisory, so the count never blocks `final.md` — the fidelity gate does that, and it is a separate mechanism. What the count decides is when `refine` may stop looping.

**The user may close the advisory lane — and only the user.** The count decides when the loop may stop on its own; the user can end it earlier. When the user — shown the open advisory findings themselves (Surface, don't point), at the `max_rounds` escalation or at any round's report — rules that the remaining ones are accepted or deferred for this document, record each in `review.md` `adjudications` as `- accepted: <finding> — user ruling <YYYY-MM-DD> "<the user's words>"`, and the lane is closed: those findings stop counting against convergence, and a later panel does not re-raise them (the adjudications block already carries suppressions across rounds). The ruling reaches **only** the advisory convergence count. The fidelity gate is untouched — a violation still blocks at every authority level, and if the draft's bytes moved since the last sealed round the gate must run once more (the `review.scale: skip` shape: gate always, panel skippable) and end with `seal-review`, because consecrate compares bytes, not intentions. And never infer the ruling: silence, "알겠어", or the user moving on is not a close — only the recorded, dated utterance is (the `questions.md` bar for `answered`, applied here).

**Stop safety**: if advisory rounds exceed `config.review.max_rounds` without converging, stop and take the open issues to the human. Do **not** auto-pass — what the user can do with the escalated list is rule the lane closed (above), and that ruling is theirs alone; the machine's only moves here are to stop and to show. Leave `plan.md` at `status: reviewing` — `plan.fm.enum.status` is the document's *stage* axis (`planned|drafting|reviewing|done|stale`), not a verdict axis, and `escalated` is not one of its values; writing it there makes `validate` fail. The escalation itself belongs in `review.md`'s `# Human queue` — and the closing message states the escalated items themselves (Surface, don't point); the file is the record, never the report.

## Report
Open and close this run with the **step report** — the fixed shape in `.weavedoc/FORMATS.md` ("The step report"): the `## [weavedoc-review <doc-id>] starting` heading and 2–4 sentences, then the `## … done — …` heading carrying `### Result` · `### Open` · `### Your turn` · `### Next`, in that order, none omitted, each slot laid out per "Layout" there — one bullet per item, after a one-line lead when there are three or more. `Next` is the section below. What this skill puts in the two middle slots:
- **Open** — every `# Fidelity violations` entry (these block consecration) and the advisory findings above the configured strength, kept apart because only the first kind is a gate.
- **Your turn** — adjudications on findings you dispute, and the escalation itself when the round count passes `max_rounds` (which never auto-passes).

## Next
Still in the **document-writing phase**. **refine** is available next — resolve every fidelity violation (all of them — non-negotiable for the gate) and the advisory findings per the gate, then loop. Offer it as the path forward; the user chooses when to run it.
