# reviewers — the cold-review engine (used by review)

> `weavedoc-review` (document fidelity + advisory) loads this to run a cold round. (`weavedoc-verify` stopped using it in 0.9.0: each of its passes carries its own brief.) The SKILLs hold the *rules* (levels, pass conditions); this holds the *mechanics + the bar + the lenses*, so every review comes out the same shape.
> Reviewers write findings in the project's language (`config.language`).

## THE BAR — sufficient fidelity, not perfection

You review for a **competent writer** who will check truths, cite sources, follow the plan, and ask only when *truly* stuck. So:

- A finding is a real flaw **only if that writer would produce a factually wrong claim, miss a fact that changes the document, or cite something the original doesn't say.**
- Yes, go in adversarially ("find flaws; assume there's a problem") — **but a kept finding must name *what is wrong, where, and what consequence it would have*.** "Seems incomplete" is not a finding.
- You are checking for **sufficient** fidelity, not exhaustive perfection. "Enough to write a document that doesn't misrepresent the sources" is the target.

## SCOPE — what a reviewer may and may not raise

### review — fidelity gate
- **In scope:** claim cites a conflicted truth, claim has no truth backing, missing required element, silent side-picking in a conflict, unauthorized attribution.
- **Out of scope:** prose quality, persuasiveness, tone, document structure choices (those belong to the advisory panel, not the gate).

### review — advisory panel
- **In scope:** logic gaps, weak arguments, unclear prose, missing context for the reader, structural issues, redundancy.
- **Out of scope:** fidelity violations (those are the gate's job and are never advisory), personal stylistic preferences without a reader-impact argument.

**An out-of-scope finding is not a finding — drop it before triage.** Don't raise it and rely on triage to catch it; that wastes a round.

## Findings format — name the consequence

One finding per line:
```
- [critical|should-fix|nice-to-have] <where: §section / M#·T# / file:location> — <what is wrong + what consequence it would have>
```

Each grade has an **entry ticket** — what the finding must present to claim it:

- `critical` — the document/truth would **state something factually wrong** or **miss a fact that changes the document's meaning**. **Ticket: the wrong (or missing) statement + its consequence, both named.** Can't name them → not critical.
- `should-fix` — fidelity is maintained, but the reader would be **misled or diverge**: an omission, distortion, or ambiguity. **Ticket: the exact spot + the concrete misreading or divergence it produces.** Can't show it → nice-to-have.
- `nice-to-have` — wording, clarity, minor precision loss that doesn't change meaning. **Ticket: the better version or the reader benefit, in one line.** Can't state even that → non-finding.

**A finding missing its ticket files one grade lower** (missing the nice-to-have ticket = dropped). This is a *formal* test the defender may finalize on its own at `standard` and `delegated` — at `strict` even this goes to the user's list, because there the defender finalizes nothing (the triage section's level hook governs, and this sentence sat above its scope until a cold review caught a strict-forbidden drop riding through it). Unlike a downgrade for **semantic** reasons, which still goes to the Human queue (see triage below). Grades are argued by ticket, never by adjective. The gate's kinds (contradiction/unsupported/missing-required) have no grades and no tickets — they are facts, outside this ladder. A ticket-downgraded finding is **not** condensed into do-not-raise — it stays open at its new grade, and the next round's fresh cold panel may re-raise it *with* the ticket. A finding that keeps failing to produce its ticket across fresh cold rounds has found its true grade. That sentence presumes a next round exists, so one guard makes it true: a ticket-downgrade that **crosses the blocking bar** (the finding would block at its claimed grade and does not at its new one) leaves the round **not clean**, so the loop cannot converge on it and the next fresh cold panel always runs. Nothing is routed to the human at `standard` and `delegated` (at `strict` the downgrade itself already went up) and the grade is not re-argued — the fresh panel either re-raises the finding with its ticket, or a grade that survived two independent cold reads stands.

A finding with no named consequence ("this seems unclear", "what about edge X?") is a **non-finding** — drop it. If a lens finds nothing, it returns `none` with a one-line note on what it checked.

### The verdict line is the contract (ruled 2026-07-31)

When a check that was supposed to run **did not run**, and the tool still prints its clean verdict (`✓`, exit 0), that is **`critical`** — regardless of how honest the accounting beside it was. Two cold rounds graded the same shape differently (one `high` because the accounting line said `← N NOT checked`, one `critical` because a purpose-built alarm had been switched off), so the rule is fixed here rather than re-argued each round:

- **What a consumer acts on is the verdict line and the exit code.** Scripts read the exit code; a tired human reads the tick. An accounting line is *information*, not a warranty — it does not downgrade a green verdict over a membrane that never ran.
- A silently-skipped **membrane** (the quote seal, the fidelity gate) is the strict case: green verdict + membrane not run = `critical`, full stop.
- The honest accounting still matters — it is what makes the defect *findable*. It just doesn't change the grade.

This cuts both ways: a check that ran and reported accurately is not critical merely because its message was unclear (that is `should-fix`).

### Examples

#### review (fidelity gate)
- ✅ `- [contradiction] §2.1 — "세하는 17세"라고 썼으나 t006과 t046이 conflict 상태(미해결) → 해결 없이 한쪽을 택함`
- ✅ `- [unsupported] §5.3 — "유나는 팬들에게 가장 인기 있는 멤버"라는 claim이 어떤 truth에도 근거 없음`
- ❌ `- [contradiction] 유나 나이가 17세인데 고2면 맞나?` *(truth 간 충돌이 아님 — 추론에 대한 의문)*

#### review (advisory panel)
- ✅ `- [should-fix] §4 — Phase 1 스토리를 시간순으로 서술했는데 클라이맥스(Stargazer 무대)가 중간에 묻힘 → 독자가 서사의 정점을 놓침`
- ✅ `- [nice-to-have] §2.2 — 멤버 테이블 직후에 멤버별 상세가 나오는데, 케미 섹션이 중간에 끼어 흐름이 끊김`
- ❌ `- [critical] §3 — Knock:One 정보가 부족함` *(fidelity 문제면 gate에서 잡아야 하고, 아니면 consequence를 구체적으로)*

## Common preamble (prepend to every cold reviewer's prompt)

```
You are a *cold* reviewer in a WeaveDoc project. You did NOT see how this was produced —
only the target + criteria. Review for a COMPETENT writer (checks truths, cites sources,
follows the plan, asks when stuck): a flaw is real only if such a writer would produce
a FACTUALLY WRONG claim, MISS a meaning-changing fact, or CITE something the source
doesn't say — name what is wrong and what consequence it would have.

Target: {target}
  document-fidelity: draft.md vs cited truths (citation/grounding)
  document-advisory: draft.md + plan.md (quality/persuasiveness)
Criteria: {the checklist items for this lens — fidelity gate / advisory persona}
You may read: {the files listed for this target, PLUS any material the target's converted.md
  explicitly cross-references (a value labeled "(m012 대조)" needs m012 to check), PLUS
  existence-checks on gaps.md/questions.md (a decision recorded there is not a missing fact)
  — never the full mine}
Do NOT raise: explicitly labeled derivations/cross-references ("(m012 대조)", "> [note]",
  "> [machine-note]" lines) as hallucination; {the do-not-raise categories from adjudications}
Write findings in {config.language}.

<then the findings format, then the role lens>
```

## Spawning

- Spawn reviewers as **parallel subagents** (Claude Code's Agent tool), one per lens — count from `config.yaml` (`review.scale`). Each starts from an **empty context** (that's what makes them cold). One batch, concurrent.
- **The count is exact — floor and ceiling at once.** That many reviewers, plus the defender when triage requires one, and nothing else. **Not fewer:** folding two lenses into one reviewer produces a verdict table with rows nobody separately ran, which is a PARTIAL wearing a PASS. **Not more, and never one per unit:** the count is per *round*; a single reviewer holds its lens's whole scope, because the judgement is about the set. Current model tiers err in both directions — one under-reaches for subagents, the next over-reaches — so the number is obeyed, not interpreted.
- For `skip`: spawn none; the caller self-checks.
- Each reviewer's prompt = **common preamble** + its **role lens** + the **findings format**. Never give them how the target was produced, or a prior round's discussion.
- **Model**: each reviewer inherits the session model by default. If `config` specifies per-lens models, use those.

## Aggregate

Merge findings from all reviewers; dedupe by (where + what). On a severity clash, take the higher. On a **kind** clash (two lenses judged the same defect e.g. `contradiction` vs `unsupported`), keep the kind whose diagnosis carries **more evidence** — `contradiction` (names the conflicting truth) over `unsupported` (names only absence) over `missing-required` — and note the displaced kind in the entry's prose; `refine` routes the repair by kind, so the merged entry must say which repair path won and that the other reading existed.

## Over-strictness triage (`standard`·`full`: mandatory; `light`: producer rule only)

**The defender's authority to FINALIZE follows the mine's authority level** — read `authority` from `.weavedoc/config.yaml` (document work: the `plan.md` override), absent = `standard`. Everything below describes the `standard` level, which is also what the review skill's Authority row says. At **`strict`** the defender finalizes **nothing**: it still runs and still writes its verdict recommendations, but every finding — formal drops, the evidence-bar close, `[machine]`-taggable hygiene — goes to the user's list, and `nice-to-have` findings are reported rather than routed away. At **`delegated`** it holds full triage authority including rejection, with the round summary as the user's view. The level moves who finalizes, never what is true: quote-existence failures and fidelity violations are facts at every level.

One more cold reviewer (the *defender*) rules each finding KEEP / DOWNGRADE / DROP. **The defender is a separate cold subagent — the orchestrating session must never self-triage.** At `standard` and `full` the defender always runs: a graded list is not final until each grade survived a cold re-judgment. At `light` it runs only under the **producer rule**, which holds at every level: whenever the orchestrating session also produced the conversions under review, the defender is mandatory — the producer defending its own work is how a twice-raised finding got dismissed twice in a real run, and it was the one the user later corrected.

- **Drop:** anything out of scope (per the SCOPE rule above); anything failing the "name the consequence" test; anything in the do-not-raise categories; duplicates.

  **A do-not-raise category never outranks a spec rule that leaves no discretion.** Adjudications are case law a mine accumulates; the SKILL files are the rule. When a finding falls under both — an adjudication that would exempt it AND a rule that admits no exception (gather's "Nothing lost … Missing content is a defect, not a summary") — the rule decides and the verdict is KEEP, not Human queue. Say which rule won in the entry. Without this, a mine's own case law quietly narrows the spec, one category at a time (measured: a defender escalated a value the mirror rule flatly requires, because a note-compression category happened to cover the spot it sat in).
- **Keep:** only findings with a named consequence at the stated severity.
- **Semantic dismissals go to the human.** **The defender tags ownership, not the producer.** Every entry it routes to `## Human queue` is written `- [open] [<ownership>] …`, and the defender — already cold, already the one role allowed to judge these — assigns it: `user-only` (answering needs information **no material holds**, only the user), `recommended` (the machine can derive a defensible answer and the user is confirming taste or cost), `machine` (record hygiene with nothing to weigh). Two rules keep the tag honest, because the producer would otherwise be grading its own dismissal one level up — tagging a finding `machine` buries it in the "just say go" list as surely as dropping it:
- **`machine` is the defender's to give, never the producer's.** If no defender ran, the producer writes `[open] [user-only]` — **not** a bare `[open]` (`validate` demands an ownership tag on every `[open]` entry) and **not** an untagged line (it disappears from every count). Only a user ruling moves an entry down.
- **Retagging an existing untagged legacy entry also defaults to `user-only`.** That is the direction that surfaces rather than buries.

A drop **or downgrade** whose reason is semantic — "원문에서 직접 함의됨", "파생이라 무해", "다른 파일에 기록돼 있음" — is not the defender's to finalize: it goes to the state file's `## Human queue`, and only the user's ruling converts it to a do-not-raise. The verdict set is KEEP / DOWNGRADE / DROP, and at `strength: 1` a `critical`→`should-fix` downgrade removes the finding from the run as surely as a drop — routing only drops to the queue let the same semantic judgement escape through the other verdict.

**One of those three reasons is checkable, and therefore closable — but only when the showing is complete.** "다른 파일에 기록돼 있음" is on the list because it kept being asserted from *memory*, not because it is a judgement: unlike the other two, it is a proposition `grep -F` settles. The defender may close a finding for that reason when it presents all three of —

1. the ruling **quoted verbatim**,
2. the **file and line** it sits at, and
3. the **command that finds it, with its non-zero count**.

It then writes the entry `[ruled] [machine]` with that evidence inline, exactly as a user ruling would be recorded. Anything short of the full showing stays `[open]` — a partial showing is the memory case this rule was written against. This is the reviewer-side bar pointed the other way: a reviewer claiming a ruling is ABSENT must already measure every file rulings live in (`verify.md` · `changelog.md` · `questions.md`) or the finding does not stand, and requiring measurement for absence while refusing it for presence sends the user a decision list whose answers the mine already holds. Measured: a round escalated two `[recommended]` entries, one of which the defender had itself located in `changelog.md` and quoted **in the very entry it was escalating**. No new discretion is granted — without the full three-part showing the entry goes up exactly as before.
- Returns the confirmed list + new do-not-raise additions + the human-queue entries.

**Never touch fidelity violations** (contradiction/unsupported/missing-required) — those are facts, not opinions. Triage applies only to advisory findings.

## Round hand-off

Write the round's verdict to the state file:
- **review:** `documents/<doc-id>/review.md` — fidelity violations + advisory findings + adjudications.

**This hand-off is a gate, not a suggestion:** the next round may not start until every finding of this round is classified `fixed` / `do-not-raise` (user-ruled where semantic) / `human-queue` and written to the state file. Append the triage's drops to `adjudications` and **condense them into do-not-raise categories** for the next round (so fresh reviewers don't re-find them — skipping this cost a real run four re-discovered findings in round 2). On approve/done, surviving adjudications stay in the state file for future re-reviews.

## Review — fidelity gate lenses

The fidelity gate is **not** a cold persona review — it's a mechanical/exhaustive check. But for A0 (conflict re-hunt), cold reviewers add depth:

1. **conflict-hunter** (A0) — for every load-bearing claim in the draft, list the current facts under matching tags (`weavedoc list --json --tags …`; a fact that is pending, under review, unknown, blocked or uncurated may not ground a sentence) and exhaustively cross-check structured facts (numbers, dates, names, obligations). This is the heaviest lens — spend the most effort here. A miss is a defect, not an accepted cost.
2. **grounding-checker** (A1) — every claim traces to an eligible current fact (its claim, read through list/search; its evidence only when the wording is in question). Invalid or missing citation, or a sentence resting on a source line or a past value = finding.
3. **completeness-checker** (A2) — always for the plan's `required_truths` (each section's `must:`): every eligible one is cited; a required fact that is not eligible is reported as the separate blocking validate names. And when `config.fidelity.completeness: required`: required elements from the plan + required_tags all present.

## Review — advisory panel lenses

Proposed by AI, edited by the user (advisory, so safe to drop any). Default set:
1. **logic** — connections hold, no leaps, argument flows.
2. **gap-finder** — thin/weak spots that aren't outright unsupported.
3. **reader-proxy** — clear and persuasive to the target reader.
4. **editor** — wording, concision, consistency.
5. **breaker** — try to break the argument; name the weakest claim.

Scale count from `config.review.scale`. `skip` skips the advisory panel entirely — **the fidelity gate still runs.**
