---
name: weavedoc-plan
description: Propose a document's structure and tone, give each section its range of current facts (by tag) and the facts it must carry, and ask about structural gaps. Use when the user says "plan", "plan the report", "작성 준비", "구조 잡아", "개요", "outline it", or after map. Produces documents/<doc-id>/plan.md.
---

# weavedoc-plan

Pull a document from the data mine — decide its structure, tone, and which truths feed each section. The mine already exists; this is a query against it. AI proposes; the user edits (passive surface).

> **Language: read it first.** Read `language:` from `.weavedoc/config.yaml` and write **every** reply in that language. These skill files are English; your output is not.

> **Codex activation handshake.** In Codex, before this skill's first file write, run `node "${WEAVEDOC_ROOT:+$WEAVEDOC_ROOT/}.weavedoc/bin/weavedoc.mjs" activate weavedoc-plan`. The command itself writes nothing; the project `.codex/hooks.json` PostToolUse hook binds the current session to this skill. If Codex reports the hook as untrusted, stop and ask the user to review it with `/hooks`; never route the write through a shell to evade the gate. Claude Code needs no handshake because its `Skill` event carries the skill name directly.

> **Where the mine is.** Every mine path a skill names — `.weavedoc/`, `.weavedoc-state/`, `inbox/`, `materials/`, `truths/`, `documents/`, `catalog.md`, `project.md`, `questions.md`, `gaps.md`, and everything under them (a relative `paths:` value in config resolves the same way) — is relative to the **mine root**: the working directory, unless the environment sets `WEAVEDOC_ROOT`, and then that folder. A host sets it when the session works in a git worktree that shares the original checkout's one mine; the worktree's own copies of those paths are a second mine the runtime never reads, so every read, search and write of a mine file goes under `$WEAVEDOC_ROOT/` — the host grants that folder (Claude Code as an additional directory, Codex as a writable root). Look once, before the first mine path: bash `echo "${WEAVEDOC_ROOT:-}"`, PowerShell `$env:WEAVEDOC_ROOT` — empty means the working directory. The runtime calls follow the variable on their own (their prefix); this rule is for your own file tools, and a subagent never sees it: hand it resolved paths.

> **One writer per mine.** WeaveDoc is single-writer: one mutating session, and one mutating command, against a mine at a time (FORMATS.md). The CLI refuses a second mutating command; it cannot see YOU editing mine files directly, so never run this skill against a mine another session is writing to. A lost seal or verification row is evidence, not a cache — re-running the command is not the repair.

> **Surface, don't point.** A run that ends with anything waiting on the user — an unresolved conflict, an open question, a Human-queue entry, a fidelity violation, an open gap — must state each item **in the closing message itself**: what it is **in words** (the material's subject, the claim's content — an id is a machine handle and names nothing to a reader, who would have to open the file to learn what you meant; number the items in your message if the user will need to point at one) · the issue in one line (a conflict names both sides and their sources; a Human-queue entry keeps its ownership tag) · what the user must decide or supply. Every item gets its line — with many items, compress the detail, never the list. The file path comes *after* the substance, as the reference — never instead of it. "questions.md를 확인하세요" with the content only on disk is the handoff twin of the banned blanket "정확합니까?" (WORKFLOW §5): no reviewable surface in the message, so the user must open files just to learn what is wrong. Ruled 2026-08-06 — real runs ended exactly that way ("파일을 안 열어봐도 어떤 부분이 문제인지 메시지로 명시"). Its mechanical source: `node "${WEAVEDOC_ROOT:+$WEAVEDOC_ROOT/}.weavedoc/bin/weavedoc.mjs" status --open` prints every open item across all five categories, one line each — take the list from that output and render it in the reply language, never re-compose it from memory (the census discipline, applied to the handoff).

> **Decisions: one at a time, in words, with a way out.** When pending items wait on the user's ruling — a conflict, a fill-or-accept, a Human-queue entry — run **the decision loop** (`.weavedoc/FORMATS.md`, "The decision loop"): one item per ask with a progress marker (`3/7`), the item rendered in words (what the claim says, each side and its source) with ids last as the reference, options that say what would happen, **your recommended option marked `(추천)`** with a one-line why, and **always a free-form answer** — never a forced closed pick, never the whole docket rendered as one ask ("t243부터 결정해주세요" is the measured failure). **The question tool's question carries all of it, laid out by part** — the issue in bold first, each side and its quote under its own label, the options as a list, the `(추천)` last — never one paragraph, and never only in the text before the call, which may never reach the user. Apply each ruling as it lands; stopping mid-docket is normal, and the open stores are what let "계속" resume at the first unruled item.

> **Thin context.** A section's facts are a `list` question: `node "${WEAVEDOC_ROOT:+$WEAVEDOC_ROOT/}.weavedoc/bin/weavedoc.mjs" list --json --tags <the section's tags>` judges every fact in that range at the document's authority before paging — eligible facts with their claims, the rest as references — and its `summary` says how much of the range is usable. `truths/tree.md`'s headings are the tag vocabulary. Do NOT load card, evidence or material files to judge what is current: `index.md`/`tree.md` are human views, never eligibility, and an evidence quote is not a fact. The truth is on disk; re-read when you need it.

> **Write-scope.** This skill writes only to `documents/<doc-id>/` and `questions.md`. It does **not** touch `materials/`, `truths/`, or `project.md`.

> **The work's owner is the skill, not the session.** When a run spawns work another skill owns — a ruling mid-verify that needs a material (gather), a card correction (map), a document edit (write) — invoke that skill before doing the work; never imitate its output shape from memory. Imitation carries the visible conventions and drops the invisible duties. Measured (a real run): a verify walkthrough produced 8 materials and 23 cards inline with gather/map never loaded — all seven of the round's blocking findings clustered in that unloaded work, while the loaded skill's own procedure ran clean. Rule distance, not context volume, corrodes.

## Authority — who decides, at this mine's level

Read `authority` from `.weavedoc/config.yaml`: `strict` | `standard` | `delegated`, and **absent means `standard`** (this axis is younger than every mine that exists, so absence is the normal state, not a gap). For work that belongs to a document, that document's `plan.md` frontmatter may override the mine's level; the override governs the document's own steps and leaves mine-side work at the mine's level, because nothing has ruled yet whether a strict document reaches back over the materials it draws on. **A decision the level's text does not name goes to the user.** Same fail-safe direction the Human queue's ownership tag takes, for the same reason: a decision the machine takes unasked is invisible, while one it surfaces costs a question. And the level says who decides, never what is true — the mirror rule, the quote seal, the intake declaration, conflict blocking and the fidelity gate hold identically at all three.

**This skill's row — plan is where a document's own level is set, so setting it IS the row.** Ask it in the plan interview, in the project language: **"이 문서는 토씨 하나가 얼마나 무겁습니까?"** — three levels, one line each (`strict` 계약·규격처럼 문면 자체가 값인 문서 · `standard` 값은 사용자, 표현은 기계 · `delegated` 흐름이 값인 문서), with the **mine's own level marked as the recommendation**, because inheriting is the ordinary answer and the question exists for the document that differs. Record the answer in `plan.md` frontmatter as `authority`; **omit the field when the answer is "same as the mine"** — an omitted field inherits, and writing the inherited value would make a later change to the mine's level silently skip this document. Everything else plan decides falls under the rule above: a structure or tone choice no level's text names is the user's, which is what plan's structure-approval gate already does at every level.

## Prerequisite gate
- The mine is **schema 4** (`version: 4`; `version` lists `current-truth`). On a schema-3 mine, offer `weavedoc migrate v4 --check` and stop.
- `truths/` must have truth files. If not → `weavedoc map`.
- If `scope` owes truths (unverified · stale · failed), or `truths/verify.md` is absent or `in-progress`, warn the user that part of the truth set hasn't been verified — naming what, in words — and recommend running `weavedoc verify` first. (Older files may still say `stale` or `failed`; read them the same way.)
- **Stop** if no truths exist.

## Steps

1. **Identify the document.** Determine `doc_type` and intent from the user's request + `project.md`.

2. **Elicitation loop — keep asking until the plan is fully concrete.** After the user picks `doc_type`, the structural decisions that follow depend on *which* type was chosen. Ask follow-up questions in rounds; do NOT propose the plan until every decision below is resolved. Keep going until you would be confident writing the plan with no guesswork.

   **What to resolve (ask until all answered):**

   | Decision | Why it matters |
   |----------|---------------|
   | **Output shape** — single file / multi-file set (wiki, spec) / series of docs | Determines the plan format itself. |
   | **Scope** — which truths/tags belong in this document, which don't | Truths often span creative content + production tools + meta. The document rarely needs all of them. Show the tag list, propose in/out, confirm. |
   | **Format convention** — is there an existing format to follow? (e.g. namuwiki style, RFC, legal template) | If yes, research it (web search) before proposing structure. If the user names a reference, learn it first. |
   | **Root unit** — what is the top-level organizing entity? | A wiki about a project ≠ a wiki about a single character. |
   | **Audience** — who reads this? Internal or external? | Tone, depth, jargon level all depend on this. **If external**, also settle the citation labels: material `title`s are internal names ("Support Runbook (excerpt)", literally "user answer"), and the visible half of a citation would otherwise ship them. Record it in `plan.md` frontmatter: `audience: external` plus `publication_labels: {m001: "…"}` so `write`/`refine` use it — see FORMATS, citation markers. The `<!-- t:<id> -->` marker never changes; only what the reader sees does. |
   | **Authority** — this document's own level: "이 문서는 토씨 하나가 얼마나 무겁습니까?" | Who signs what, for this document (§Authority above has the question's three options and the recording rule). The mine's level is the recommendation; **omit the frontmatter field when the answer is "same as the mine"** — a written value stops following a later change to the mine's level. Without this row the field exists only for a user who already knows it does — the ask was promised in three places and asked in none (cold review, 0.6.16). |

   **Multi-file specific (when output shape = multi-file):**

   | Decision | Example |
   |----------|---------|
   | Page granularity | One page per character? Per topic? Per phase? |
   | Navigation | Index page? Category grouping? |
   | Link convention | `[유나](yuna.md)` relative links? |
   | Naming | kebab-case? topic-based? |

   **How to ask:**
   - **Design the question before you ask it.** One beat every time: is this multi-select ("which apply") or single-select ("which ONE is most important")? Are the options genuinely divergent (not bland coverage)? Is the escape real (free-form always open)? Getting this wrong silently corrupts everything downstream.
   - **Multi by default for wants.** "What should the document cover" / "who reads this" / "what format" are usually *several at once* — default to multi-select + free-form. Use single-select only for "which ONE matters most." Forcing single on a want quietly drops real requirements.
   - Batch related questions (2–4 per round). Don't dump everything at once; don't trickle one at a time. (This governs *elicitation of wants* only — docket items like conflict rulings and gap dispositions go one at a time through the decision loop, and FORMATS names both scopes.)
   - After each answer, check: "do I still have ambiguity that would make me guess when writing the plan?" If yes, ask the next round.
   - When proposing scope (tag in/out), show a concrete tag list from `truths/index.md` so the user can confirm visually.
   - If the user's doc_type is domain-specific (wiki, legal doc, API spec…), proactively research format conventions *before* proposing — don't wait for the user to tell you to search.

   **When the user is stuck** (doesn't know what they want): don't just wait — draw it out:
   - **Extremes** — strip or stretch to provoke: "단일 페이지에 다 넣는다면?" / "100페이지 분량이라면?" — then let them react.
   - **Analogy** — "나무위키 PLAVE 문서 같은 형식?" / "RFC처럼 정형화된 형식?" — give one, ask for the next.
   - **Walk the product** — "이 문서를 받은 사람이 첫 번째로 찾아볼 정보가 뭔가요?" — walk the reader's journey.
   - **Provoke and offer, but don't assert.** Generating options for them to react to is the job; inventing the answer and calling it theirs is not.

3. **Propose structure.** Now that all decisions are resolved: create `documents/<doc-id>/` and `plan.md` (from `.weavedoc/templates/plan.md`). Offer a section skeleton fit to `doc_type` + project + available materials + all elicitation answers. For multi-file plans, the skeleton is a page list with per-page structure rules and link conventions. Ask the user to approve it with the skeleton in the question itself — one line per section (title · purpose · truth tags · required or optional), or a table when the cells stay short (FORMATS, "Layout").

4. **Section notes — the range, and the facts it must carry.** For each section (or page, if multi-file), set the note: `<!-- purpose: … | tags: … | required|optional | must: t012 t031 -->`. The `tags` field carries **truth tags** (the vocabulary of `truths/*.md` `tags:`, not material role·topics) — step 9 harvests `scope_tags` from exactly these fields, and map's staleness trigger compares that against new facts' tags, so any other vocabulary here silently disables staleness. Read each section's range with `list --json --tags <its tags>` (follow `page.next_cursor` to `end_of_list`; a `cursor-stale` refusal means the mine changed — list again) and keep, per section:
   - **the range's state** — `summary`: eligible of total, pending, review, unknown, uncurated, unverified (strict). Pending, review and unknown facts are **gaps of this plan, not its content**: a contested fact is never planned in as a value, and a section whose range is mostly uncurated says so.
   - **`must:` — the specific facts this section has to carry**: the exception, the condition, the one figure the document fails without — named by id so the choice is reproducible. Name only what is specific; the dynamic range itself is the section's tags, never copied id by id into the note. Each `must:` id goes into `required_truths` too (step 9); a must fact that carries none of the section's tags is warned (`PLAN-MUST-OUT-OF-SCOPE`) — check the tags or the section.

5. **Semantic check.** Before presenting to the user, self-review the proposed structure: does every item sit in the right category? (e.g. a CEO doesn't go in "members"; a production tool reference doesn't go in a creative wiki.) Fix before showing.

6. **Tone.** Inherit the project tone unless the user wants a per-document override — and **write the resolved value into `plan.md`, never leave the field blank to mean "inherited".** `tone` is a required plan field (`plan.fm.required`): an empty one fails `validate`, and a cold reader of the plan cannot resolve an inheritance that was never written down. If the project has no standing tone, the tone elicited for this document goes here.

7. **Series.** If this continues prior documents, set `continues` and make sure those prior-doc materials exist (register them via gather if needed).

   **Facts that exist only as material lines.** A section's facts may sit in a material with no card yet (`search --sources --json <terms>` finds the line as a cleanup lead; no current fact holds it). A document cites current facts only — so list those facts per section, and before write, **card exactly them with a selected map** (map, step 1 — `- mode: selected`), never a full extraction of the material. The document's seal, context digest, fidelity gate and stale propagation then work on facts as before.
8. **Structural-gap ask (checkpoint).** A *required* section with **no eligible** fact for its tags (list's `summary.eligible` is 0) → queue it in `questions.md` and ask the user through the decision loop — one gap per ask (if the user answers on the spot, the answer still routes through the pipeline — `gather` makes the `user-answer` material, `map` extracts the fact; plan itself never creates either). A section whose facts are pending or under review is a gap of its own kind: name the unresolved point; the ruling is map's (or verify's). `list`'s warnings carry the rest: `REQUIRED-TAG-NO-ELIGIBLE` (a `project.md` `required_tags` entry with no eligible fact — a structural gap) and `UNKNOWN-SCOPE-PENDING` (an open conflict no tag places — say it may touch this document). See the ask policy — ask only for necessary, missing facts.

9. **Set `scope_tags` and `required_truths`.** Collect all tags that appear in the section notes (step 4) into `plan.md` frontmatter `scope_tags` — the tag set this document covers, used by `weavedoc-map` to detect when new facts fall within this document's scope and mark it `stale`. Collect every `must:` id into `required_truths: [t012, t031]` — the list the gate, the context digest and propagation read: `validate` refuses a must id missing there (`PLAN-MUST-NOT-REQUIRED`), a malformed or doubled one, a required fact that does not exist (`PLAN-REQUIRED-MISSING`) or is not usable at the document's authority (`PLAN-REQUIRED-INELIGIBLE` — a separate blocking, never "requirement met"), and warns a required fact no section names. Run `validate` after writing the plan.

10. Set `status: planned`.

## Report
Open and close this run with the **step report** — the fixed shape in `.weavedoc/FORMATS.md` ("The step report"): the `## [weavedoc-plan <doc-id>] starting` heading and 2–4 sentences, then the `## … done — …` heading carrying `### Result` · `### Open` · `### Your turn` · `### Next`, in that order, none omitted, each slot laid out per "Layout" there — one bullet per item, after a one-line lead when there are three or more. `Next` is the section below. What this skill puts in the two middle slots:
- **Open** — structural gaps (a required section with no eligible fact, a required tag with none), each section's unresolved facts (pending · review · unknown · uncurated, with counts), and any unknown-scope conflict.
- **Your turn** — approving the structure and tone, and deciding what to do about each gap: gather more, or write the document without that section.

## Next
Now inside the **document-writing phase**. **write** is available to draft the document from this plan — offer it when the user is ready, don't command it.

> **This skill must not be run as a subagent** — it requires user interaction for the elicitation loop.
