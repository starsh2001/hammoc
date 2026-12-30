# reviewers — the cold-review engine (the package review and the tree gate)

> `grovespec-review` (a package's diff), `grovespec-plan` §Tree gate (the decomposition) and `grovespec-init` §Fidelity gate (the survey) load this to run a cycle. The skills hold the *rules* (levels, phase ends, the seal); this holds the *mechanics + the bar + the categories*, so every cycle comes out the same shape. What a reviewer reads lives beside it and is never pasted by the caller: `lens-brief.md` (the common preamble and the code lenses) and `tree-gate.md` (the D1–D5 · F1–F4 checklists and the tree lenses — only the tree gate loads it).
> **The exception is the tree gate** — decomposition and survey fidelity alike: one cold wave, no streak and no fix phase; its keeps are settled in the same pass and the person's look confirms them (`grovespec-plan` §Tree gate, `grovespec-init` §Fidelity gate).
> A cycle is **two phases — find → fix** (§The cycle): finders sweep a frozen target in waves, every wave's finds are **classified by category at that wave's boundary** (§Categories — fixed handling, no severity to argue), find closes when **`find_streak` consecutive waves confirm no new must-fix finding**, and the fix phase then closes the confirmed items **one at a time**. Finding is repeated generously; fixing is bounded strictly — that split is the whole design.
> Reviewers write findings in the project's language (`config.language`).

## THE BAR — read first. *Sufficient*, not exhaustive.
You review for a **competent implementer/consumer** who will research, make reasonable decisions, follow the project's conventions, and ask only when *truly* stuck. So:
- A finding is a real flaw **only if that person would be blocked, build the wrong thing, or meet a wrong result.** "I can imagine an unhandled edge / an unspecified detail" is **not** a flaw if a competent implementer would reasonably handle or decide it.
- Go in adversarially — **but a kept finding names *who meets it first, and what goes wrong*.** What is merely unstated is not enough.

## SCOPE — what a spec may and may not contain
A package's diff carries spec changes beside the code, and the tree gate reads specs whole, so this line holds for both:
- A spec states the **contract** — what it *takes · gives · guarantees* — and the line is **what a consumer can observe**: the public names it calls, the shape of what crosses the boundary, error behavior, ordering, any atomicity a consumer relies on. It does **not** state the unobservable inside — algorithms, private structure, a store's internal schema. "The file is valid JSON after every add" is contract; "writes go through a temp-file rename" is mechanism.
- A **skeleton**'s spec states its child pieces, the boundaries between them, and the cross-cutting invariants all children respect, and defers the rest.
- **An unspecified mechanism, an edge a child owns, or a detail deferred with `[→ child/deferred: …]` is not a gap — do not raise it.**

## Which lens set · scale · read-scope · do-not-raise
- **review** (`target_type: result`, `WP-N.review.yaml`) — the **code lenses**; count from config `review.scale`. Read **ONLY the package's diff (`grovespec diff WP-N`) + its members' AC·Contract + the test results + the brief's `### Invariants`** — never the wider codebase. This bound keeps the cost flat as the project grows.
- **tree gate** (`target_type: tree`, `tree.verify.yaml`) — one target, **two questions**, the record's `tree_evidence_mode` picks:
  - **decomposition** — the **decomposition lenses** + **D1–D5** (`tree-gate.md`): is this the right decomposition and source→node assignment? Read: the whole tree with every spec's `refs`, the brief, and the ref records those `refs` name (current through `ref/index.md`). Of each spec, its id · name · Overview · `refs` only — never a drafted Contract or AC. One wave — no streak, no fix phase.
  - **fidelity** — the **fidelity lenses** + **F1–F4** (`tree-gate.md`): is the brownfield survey an accurate photograph of the code? Read: the tree, every mapped spec's id · name · Overview · Contract, **the code itself**, and the survey's issues. **Criteria = the code, not any intent doc.** One wave — no streak, no fix phase.
  - Count from config `verify.scale`.
- **do-not-raise**: the caller passes the record's `adjudications` **itemized — each entry's claim (one line) + verdict + recorded reason** — plus the shape-level entries the two-strike rule wrote **and every scope the user excluded** (`excluded-by-user`). **Do not re-raise a listed claim, or a new instance of a listed shape.** A user-excluded scope is never revived because related code moved; only new evidence of a *current* must-fix problem reopens it, and that goes to the person. These are *verdict records, not clean-claims*: each settles one claim, and the area around it stays open.
- **Model (optional)**: each reviewer's model = `config[review|verify].models[<lens>]` if set, else `models.default`, else **the session model**. A model id the host cannot select for a subagent is a stop, named — never a silent substitution.

## Spawning
- **Count** from config (`review.scale[level].reviewers` / `verify.scale[level].reviewers`) — the SSoT.
- **Which lenses**: the fixed order (code, `lens-brief.md`), or the check-assignment table (tree, `tree-gate.md`).
- **Spawn as parallel subagents** with the host's subagent tool — one batch, concurrent, each from an **empty context** (that is what makes them cold). The host must offer at least the configured count as concurrent child slots; if it cannot, stop and name the capacity gap instead of serializing or shrinking the wave — but first tell a real gap from the skill's own residue (below). Main session only.
- **Talk to a reviewer once: the spawn prompt. Then take its result.** No queue-only message after the spawn (a tool that enqueues text without starting a turn). A prompt that turned out short is not topped up — spawn a fresh reviewer with the full prompt. A truly needed follow-up uses only the host's **turn-starting** tool.
- **"Over the limit" has two cases.** (1) **A real gap**: the host's concurrent-child limit is below the count → stop and name it. (2) **Own residue**: a spawn was refused while agents of an *earlier* wave still appear in the host's agent list → give each a short closing turn ("process any pending messages and finish; no further work"), then retry the wave **exactly once**; refused again → a real gap. A resident is **never reused as a new reviewer**.
- **Wave hygiene** — before each wave, read the host's agent list (where it offers one): every agent of the previous wave must be gone; any still listed gets the closing turn first.
- For `skip`: spawn none; the caller self-checks.
- Each reviewer's prompt = **the brief's path and its lens** ("read `<skills>/grovespec-review/references/lens-brief.md` — the common preamble and your lens, *breaker*", or `tree-gate.md` and its lens for the tree) + the target and the read-scope + the **found list** + the **adjudicated list** + the **strategies already run**. The caller does not read or paste those files — the reviewer does, in its own context. Never give them how the target was built, the author's reasoning, or a **clean-claim** ("area X is verified clean").
- **Don't end the turn while anything this step started is still running** — a wave, a test or a measurement in the background. Wait for it, or stop it and see its processes gone.
- **An experiment follows `FORMATS.md` "The person's machine"** — a mutation in a temp copy of the reviewer's own, a time and memory limit, stop or delete only by the id it started, clean-up before the report. A lens reporting what the committed source cannot produce has likely read a neighbour's mutation: re-measure in a copy first.

## The cycle — find → fix
One gate = one cycle. **Find repeats until it stops producing; fix closes what find confirmed, one item at a time, and never re-opens the sweep.** The record's counters (`no_new_streak` · `plan_clear_streak`) are what a resumed session continues from.

**1 · find — waves over a frozen target, until `find_streak` consecutive waves confirm nothing new.** Nothing is fixed while finding. Spawn a wave, **classify its finds at the wave boundary** (§Classification), then count — **once per completed wave, on one question: did this wave confirm a NEW must-fix finding?**
- **Yes** — a new `family` in a must-fix category, or a listed record item promoted by new evidence of a *current* problem → `no_new_streak: 0`.
- **No, and nothing is unresolved** → `no_new_streak + 1`. Re-finds, record-only finds, struck non-findings and **small fixes** (a few lines inside one member, closed in place after find — whatever their category) **do not make a wave loud**: a wave is re-run to find what the fix phase would have to plan for, and a small fix plans nothing.
- **The wave failed, was cut short, or left a candidate `pending`** → the counter holds.

`no_new_streak` reaching **`find_streak`** closes find and confirms `open_issues` as the fix list. (A tree target runs no cycle — its one wave and the person close it.) Each wave's payload adds three lists to the preamble:
- **the found list** — every finding so far (id · where · one line): *do not re-report these or their shape; find what is NOT here*;
- **the adjudicated list** — every settled claim with its verdict and reason;
- **the strategies already run** — *arm this wave differently*.

**Never hand a finder a clean-claim** — a ran strategy and an earlier wave's silence say what not to repeat, never that an area is safe.

**2 · fix — one item at a time.** Never batch: applying every fix and then reviewing the pile is how a wrong fix hides behind a right one.
- **Code** (`grovespec-fix`): **plan first, apply after.** The item's plan (condition → cause · the change · its direct blast radius · how closure is measured) is cold-reviewed before any code moves, and applied only after **`plan_streak`** consecutive clean plan reviews — a blocking flaw revises the plan and resets `plan_clear_streak` to 0. A plan review asks four questions and no more: does it remove the *current* cause? does it mask the shown repro while leaving the cause? does it break an existing requirement or the ordinary path? does it add machinery the problem doesn't need? "It could break under a future change" is not a blocking answer.
- **Confirm the item, not the target.** After apply, ONE cold confirmation scoped to **this item's own diff + the item + the use-sites of what it changed**: did it close (re-run the finding's measurement)? does the same cause still reach a wrong result another way? did it regress what it touched? **A failed confirmation returns to the item's plan** — first naming *which* it was: a mis-diagnosed cause, a symptom-only patch, an implementation slip.
- **A stacked mutant is closure evidence for nothing** — plant components separately; count one closed only when its own solo mutant dies.

The confirmation spawns **the lens that raised the item** (when in doubt, correctness). **A confirmation finding may be dropped only by a cold defender** — never self-dropped by the fix's author. A real problem a confirmation stumbles on **outside its scope** is classified like any find: a new must-fix becomes its **own** item, worked after the current one. **A revert reopens every item that fix had closed.** **Every item closed ends the cycle** — no closing re-sweep.

This is narrower than re-sweeping after every fix **by design**: a defect find missed in *unedited* code stays unseen until a later package touches it. That window is the price of a terminating cycle — recall lives in find's streak of differently-armed waves.

`max_rounds` budgets **find waves** only. Past it → escalate. **A fix that won't converge escalates alone**: an item whose confirmation fails twice in a row goes to the person. Reaching a cap is never a pass.

## Search strategies — arming the waves differently
A wave that repeats the last wave's method measures luck, not the target: **recall is bought by strategy diversity**. The caller assigns each wave a strategy earlier waves didn't run and records it in `strategies[]`. The seeds are **aids, not obligations** — reach for one when the diff's risk calls for it.

Seeds — code:
- `clause-walk` — every Contract/AC clause held against the diff, one by one.
- `single-axis-sweep` — mutate/weaken/delete along one axis; do the tests bite? (A mutation-only hole is an improvement, not a must-fix.)
- `reference-model-fuzz` — implement the contract independently; differential runs against it. Expensive — for calculation-heavy contracts.
- `boundary-probe` — the boundary inputs a documented use can give (empty · limits · the stated encodings).
- `invariant-walk` — each brief invariant held against the diff.
- `harness-audit` — the suite itself: hollow asserts, fixtures that pin a contract-named axis to one value, isolation leaks.

Seeds — tree: **the checklist doubles as the strategy list** (D1–D5 / F1–F4). Each check has one owner; the one wave works them all, and a check it leaves PARTIAL goes to the person.

## Categories — what kind of problem is it (name the victim)
Findings are not graded on a severity ladder — they are **classified by kind**, and each category's handling is fixed. **Five categories are must-fix** (they go to `open_issues` and block the gate); **two are record-only**. The five are two kinds: **(a)** the target breaks what it promised — a member's AC·Contract, or an invariant the brief lists; **(b)** data destruction, a security hole, or a wrong pass or wrong block on the normal path. **Every must-fix needs an ordinary condition** — a user doing what the docs say, in the environment the product states — data destruction and `crash` included. A real defect without one is not must-fix, however well it reproduces (below).

| category | it is one when | handling |
|---|---|---|
| `crash` | (b) in a supported environment, the program cannot run, a required test cannot proceed, or a documented use terminates abnormally | must-fix |
| `requirement-unmet` | (a) a behavior/result the target promised is missing or different, or the diff breaks a brief invariant — cite it (`requirement:` names the Contract·AC line or the invariant) | must-fix |
| `normal-use-bug` | (b) a user doing what the documented behavior says gets a wrong result, state or data, or is wrongly passed or blocked | must-fix |
| `easy-abuse` | (b) a simple, realistic action bypasses a limit, permission or condition of use **and reaches security or data** | must-fix |
| `security-hole` | (b) the **current implementation** has a concrete, realistic exploit path — auth bypass, sensitive-data exposure | must-fix |
| `improvement` | the feature holds, but structure · performance · tests · readability could be better | record only |
| `harmless-bug` | something is genuinely wrong, but it has no real effect on results, data, or security | record only |

**Not must-fix unless the target explicitly promised it**: an invented input nobody following the docs would give, data or a stored file the product did not write (made or edited by hand, or brought in from such a file), an environment edge (filesystem case-folding · locale · clock skew · an exotic shell), a theoretical race no documented sequence produces. A real one is an issue at `medium` — a known limit — or, when a few lines close it, a small fix in place (`grovespec-review` §2). **A value the documented syntax accepts is not invented, however extreme** — an argument or a setting the docs define: a traceback or an undocumented exit on it is a `crash`.

**Where a kept finding goes:**
- A **small fix** — must-fix or record, its repro in hand, a few lines inside one member, nothing for the person to choose → closed in place by the review after find closes (`grovespec-review` §2), never filed. (A package review's rule; the tree gate files, and retro has its own — `grovespec-retro` §5.)
- A **must-fix** in the target → `open_issues`, with `kind: defect`.
- A **record item worth the person's look** (it changes a result a user meets, or it answers one of the three questions every code lens asks) → an **issue** (`grovespec issue add --type improvement|bug --severity low|medium --source "review — WP-N"|survey|retro --nodes …`, Source by `FORMATS.md` "Issues"). Not worth a look → `judged: dropped` in `found`, so no later wave re-raises it.
- A must-fix that only a change **outside the target** closes (another node's Contract) → an issue at `--severity high` once the defender has ruled it must-fix (§The defender), named to the person; the target's gate blocks only on what this cycle can fix.
- A problem in code this cycle did not touch follows config `disposition.found` (`FORMATS.md` *Three kinds of decision*) — by default an issue.

Every finding in `open_issues` carries `kind` + `family` (the underlying hole, not the path that showed it; one family appears once) + `category` + `where` + `what` + `condition` + `impact` (+ `requirement` for `requirement-unmet`). One finding per entry:
```
- [<category>] <where: file:line · §section · D#/F#> — <what exactly is wrong: expected vs actual, and who meets it first>
  condition: <the ordinary situation/steps that produce it — for abuse/security, the realistic path>
  impact: <what reaches the user — wrong result, lost data, blocked work, bypassed limit>
  <requirement: <the Contract·AC line or invariant> — required for requirement-unmet>
```
A finding with no condition, no impact, or (for `requirement-unmet`) no cited requirement is **not classifiable** — it dies at aggregation.

**Classification boundaries — the lines that keep the categories from re-growing a severity ladder:**
- **The requirement has an owner — the user.** `requirement-unmet` cites the user's requirement, the Contract derived from it, or an invariant the person approved. A duty a reviewer invented ("every combination must be tested") is not a requirement and never becomes one by repetition. **Nor is a rule GroveSpec wrote** — a release or quality ref, a refusal or guard a plan proposed — even once the tree gate approved the plan: a gap against it is an `improvement` unless it meets (b) under an ordinary condition on its own. Only the package that promised it in its AC misses it as its own (a).
- **The current implementation vs. future changes.** A problem that exists only after someone *deliberately breaks the code* — a surviving mutation, "what if a future edit removes this check" — is not a defect of the current product: **a test gap shown by mutation alone is an `improvement`**. A security condition needs a concrete path in today's code, not realized damage.
- **Reproduced ≠ must fix.** Reproduction and agreement establish that a problem is *real*; they never move it between categories.
- **Ordinary is the product's stated reality** (brief · Contract · conventions): for an internet-facing service a hostile caller is ordinary; for a single-user local tool, self-sabotage is not.
- **Same cause, one item — across cycles too.** Several symptoms of one cause are one finding (one `family`). Before filing an issue, look for an open one of the same family under `paths.issues`: a new symptom is added to its Description, not filed again, and its fix closes the family, not just the symptom that found it.
- **Unclear stays unclear.** A candidate whose category the evidence cannot settle is `pending` — measured further or ruled by a cold defender, never rounded down to let a wave count as quiet, or up on possibility alone.

**For a tree target the categories read at tree altitude**: nothing runs yet, so never demand execution evidence. A tree finding is must-fix as `requirement-unmet` — a user requirement or a needed piece with no owner, two owners for one thing, a one-liner hiding a subtree, a map that misstates the code (the D/F checks are the instruments). Wording and readability are `improvement`. **A behavior detail is not a tree finding** — an exit code, an output format, an edge input, a size limit, an error order, even one the intent record leaves open: the package that builds the node writes it into its Contract, and that package's review reads it. Strike it.

**Name the victim** — the rule that kills non-findings. "This seems unclear" / "what about X edge?" with no victim is dropped at the wave boundary. A lens that finds nothing returns `none` with one line on what it checked. The reviewer's final message **is** the result.

Examples — code:
- ✅ `- [normal-use-bug] tests/helpers/x.js:88 — the harness drops TIMELOG_FILE before a child's own teardown hook runs (t.after is FIFO), so a child test that writes on teardown hits the developer's real ~/.timelog.json. Reproduced at 6 files / 42 tests — suite green, exit 0, the real file modified.` *(an ordinary test run corrupts the user's data)*
- ✅ `- [improvement] tests/helpers/ — 216 lines of harness against 106 lines of product, and ten straight rounds found defects in the harness rather than the product. It defends the tests, not the behavior — cut it.` *(no lens bounded to one diff sees this; the caller raises it)*
- ❌ `- [requirement-unmet] the CLI has no --json flag yet` *(no requirement states it — a missing want is scope)*
- ❌ `- [normal-use-bug] csvio.py — on a case-insensitive filesystem, exporting to DATA.JSON overwrites data.json` *(an environment edge nothing promised — an issue at most; the 40-line guard it would add is the finding's real cost)*

Examples — tree:
- ✅ `- [requirement-unmet] D2 — no node owns *system settings*: core-time hours and rate multipliers are regulation values that must be admin-editable; the source doc never mentions a settings store.` *(infra the domain doc omits)*
- ✅ `- [requirement-unmet] D5 — "approval" is one flat node, but routing is org-chart-derived and rank-constrained → it hides a subtree; split it before building.`
- ❌ `- [normal-use-bug] what if two users disband at once?` *(mechanism a child owns — out of scope)*

## The defender
One cold ruling on must-fix: a subagent from an empty context, one spawn, every candidate of the step in one batch — each with its category, `condition`, `impact` and evidence — plus the brief's path (the product's stated reality) and this file's §Categories. It may read the code and run what it needs in a temp copy of its own. For each it rules **must-fix** (the category holds under an ordinary condition) or **not**, with one line why, and nothing else — a severity follows from the ruling (`FORMATS.md` "Issues": a must-fix is `critical` or `high`), never from the defender's own grading. A candidate ruled not is a record item — an issue at `medium` or `low` when worth the person's look. The caller takes the ruling as given. It rules a review wave's `pending` items, and every issue about to be filed at `high` or `critical` — by a review, a build, a retro or the survey (`FORMATS.md` "Issues").

## Aggregate
Merge findings; dedupe by (where + what). When duplicates disagree on category, keep what the *definitions* give the strongest evidence — never the more alarming label for its own sake. The same hole through two paths is one record, one `family`.

## Classification — at every wave boundary, never deferred
The caller classifies **each wave's finds as the wave closes** — the streak cannot be counted without knowing whether the wave produced a new *must-fix*. Per wave:
- **Strike first**: anything asking for mechanism or child-owned detail; anything failing *name the victim*; anything a competent implementer would reasonably decide; anything on the do-not-raise list; duplicates (merge into the listed id). Also strike "an unbuilt consumer would stumble, so this node must build scaffolding for it".
- **Classify the rest** by the category table — `category` + lane fields + `condition`/`impact` (+ `requirement`) on every keep. `validate` refuses a record category in `open_issues`.
- **A record-category keep gets a second question: is it worth the person's look?** Yes → an issue. No → `judged: dropped` in `found`.
- **UPGRADE folds in**: a stronger submission attached to a listed entry upgrades it — never a duplicate.
- **Contested or thin evidence → `pending`**: settle it by a targeted measurement or ONE cold defender ruling before the wave counts.
- **Two strikes closes a shape.** When two findings fall to the same reason, write ONE adjudication at the *shape* level, at the altitude of the two instances and with *why* they fell, and add it to do-not-raise; a third instance is struck on sight. An instance arriving with **evidence of a current must-fix problem always reaches classification**. Pre-seeded shapes: comparative-metric readability grounds · coverage demands naming no clause.

## The record
Write `<paths.review>/WP-N.review.yaml` (born by `grovespec test WP-N`) or `tree.verify.yaml` — template `review-state.yaml`. It holds:
- `phase` (find | fix) + the live counters (`no_new_streak`; fix: `current_item` · `item_phase` · `plan_clear_streak`) + one `rounds[]` entry per spawned pass. **A round entry is the countable result, never the story**: `n` and `outcome` required, `phase` · `found` · `item` · `note` optional, every field on one line, `found` as a one-line flow map. The pass's reasoning goes in its own file (`WP-N.review.round<n>.brief.md` · `.plan.md` · `.confirm.md`; the tree's `tree.round<n>.*`), with a **one-line** `note` pointing at it. `validate` reads depth: a block scalar, an indented paragraph or a nested mapping is refused, and every list is block style. **A changed fix plan never inherits the old plan's counter.**
- `found` (classified at each wave's boundary) + `strategies` (which wave ran which).
- `checks` (tree only: the D#/F# table — `verdict` PASS|PARTIAL|FAIL, one-line `shown`, its `basis`, the wave). A fix that edits what a check's `basis` cites reverts it to PARTIAL.
- for the tree, `tree_evidence_mode: decomposition|fidelity`, written before round 1. `pin tree` seals the structure, the source assignment and the reviewers' input; `approve tree --human` recomputes them.
- when find closes: the confirmed `open_issues` (worked in the order the caller sets: `crash` first, then by blast radius).
- `adjudications` — classification's strikes, **handed itemized (claim + verdict + reason) to every later wave**, with the two-strike shapes and the user's exclusions.

The next wave is a new cold session reading only this file. **Adjudications never leave it** — a copy elsewhere would reach the cold reviewers through it. When the substrate moves (a later package rewrote the code a reason leans on — "lock.js serializes it" after lock.js is gone), drop that entry: a reason that died with its substrate must not suppress a now-real finding. **An `excluded-by-user` entry is never pruned** — its reason is the person's decision, and it falls only when they reverse it.

> **The confirmation round's diff is assembled by hand — hold the gate records out of it.** `grovespec diff` excludes `paths.review`, but a confirmation reads *the fix's own diff*, and the fix commit carries the round record it updated. Pass the code, never the record.
