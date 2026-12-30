---
name: grovespec-review
description: The package's end gate — ONE review cycle over `grovespec diff WP-N`, the code and the spec changes together. It runs the package's tests and maps them to the members' AC, then cold fresh-eyes reviewers inspect ONLY that diff (correctness · security · maintainer · breaker · test-quality), each also asking whether the diff keeps the brief's invariants and whether its complexity earns its keep. Must-fix is only two kinds; everything else worth a look becomes an issue. grovespec-fix closes the must-fix list; a clean pass is sealed (`pin WP-N`) and, with nothing to decide, taken on the record (`approve WP-N`), which closes the package. Use when `grovespec next` names `WP-N review`, or the user asks to "review the package / run the tests / code review / grovespec review".
---

# grovespec-review

The package's end gate, bounded to **its diff** so its cost never scales with the codebase:
1. **The tests, mapped to the AC** — the deterministic spine.
2. **Cold review of the package's diff only** — code and spec changes together, read by fresh-eyes reviewers with code roles. Not the wider codebase, not other packages' code.

There is no spec check before the code: a spec's gaps show up here, in the tests and in the diff.

> **Language: read it first.** Read `language:` from `.grovespec/config.yaml` (or `node .grovespec/bin/grovespec.mjs lang`) and write **every** reply in that language (the reviewers' findings too). These files are English; your output is not.

> **Where it runs.** The main session — usually the one that just built the package (`grovespec-package` continues into this skill), or a new one when `next` names `WP-N review`. Coldness lives in the reviewers, not in this session: it spawns them as subagents that never saw the build, and a classification in the build's favour (a find struck, a category lowered) is ruled by one cold defender, never by this session. Never run a grovespec skill *as* a subagent: it then cannot spawn reviewers and degrades to a warm self-check. Each reviewer gets one spawn prompt and returns one result (`references/reviewers.md` §Spawning).

## What it takes in
- **The package** `next` names. **Claim it:** `node .grovespec/bin/grovespec.mjs claim WP-N review` — non-zero = **stop** and report what it printed.
- **The diff, mechanically: `node .grovespec/bin/grovespec.mjs diff WP-N`** — the members' `SPEC-N:` commits after `start WP-N:`, their files, and the base→working-tree diff. Never assemble it by hand. It holds the gate records, issues and package files out; if a round asks what a held record said, answer from the spec, not the record.
- **The yardstick**: each member's AC and Contract as the diff leaves them, the package's goal and works, the test results, and the brief's `### Invariants`.
- `find_streak` · `plan_streak` · `max_rounds` · `scale` from config `review:` — the record `test WP-N` created carries them.

**A resumed review continues from its record** (`<paths.review>/WP-N.review.yaml`): its phase, counters and found list say where it stands. A new session never restarts a cycle.

> **Quoted record values stay one strict-YAML line** — in `"…"` write `\` as `\\` and `"` as `\"`; in `'…'` double the `'` (`''`). `validate` notices breakage (`FORMATS.md` "Gate records").

## 1. The tests (the spine)
The build's `test WP-N` recorded a run. If code moved since, run **`node .grovespec/bin/grovespec.mjs test WP-N`** again — "the tests passed" is a machine-written fact, never a reading of scrollback. A suite that outlasts your shell's time limit runs in the background and the turn waits for it.
- **Map the results to the AC — the gate's own evidence duty, not a finding.** Every non-`(gap)` AC item a member promises needs a runnable test that observes it: **present before find opens** (add the minimal test for exactly that item; correct a test whose expectation no requirement states) and **passing before the seal**. Satisfied once per cycle — a surviving mutation or an untested combination never re-arms it.
- **A test you add or correct here is committed before it counts** — it, and any runner change it needs (`review.test` in config), go in a **`SPEC-N:` commit** of the member whose AC it observes; then `test WP-N` again, then the cycle goes on. The diff then shows it to the reviewers, the recorded run covers HEAD, and `pin` finds nothing uncommitted outside the package's gate state.
- **An AC item only an integration test can observe** keeps its test present now; its passing moves to `milestone.test` at the close run — list it under *Open*.
- **A measurable target with no runnable check** (`p95 < 200ms` with no bench behind the test command) is **unverified**, put to the person as a decision before the seal — never counted as met.
- **A red suite splits on one question: can it run at all?** It cannot (an import crash, a harness abort) → that one `crash` item precedes find: write it to `open_issues` and hand to `grovespec-fix`. It runs and assertions fail → find opens anyway, the failure its first evidence: a wrong test is corrected here, and a product fault is classified (an AC-derived test red → `requirement-unmet`, citing the AC line).
- **`tdd: false`** members lean on the cold review alone; their unobserved AC goes under *Open* — that choice was made with the node.

## 2. The cold review — the diff only
Pick the level by the diff's size and risk; the reviewer count per wave lives in config `review.scale`.

| level | when |
|---|---|
| `skip` | trivial diff (format · comment · ≤2 lines) — tests only, no reviewers; you self-check and still write the record |
| `light` | small diff — one or two works, a few files |
| `standard` | a normal package |
| `full` | security-touching · large |

The level is the diff's reach, not the node's standing: a Contract others already use is held by the invariants and by its consumers' tests, and every lens reads it either way.

Load `references/reviewers.md` — spawning, THE BAR, the cycle, categories, classification. The code lenses (in fixed order: correctness · security · the-6-month-maintainer · breaker · test-quality; take the first *N*) are in `references/lens-brief.md`, which each reviewer reads itself: pass its path and the lens, never its text. **This session does not read the diff body either** — `grovespec diff WP-N` once for the file list and size, then only the lines a finding cites, when classifying it. The reviewers read the diff; a whole diff and every brief in the orchestrating session are carried through each of its later calls. Each reviewer reads **only the package's diff + the members' AC·Contract + the test results + the brief's `### Invariants`**. Every lens also asks: does this complexity earn its keep? does the diff keep the invariants? does product code cite the process (a node id, a package or plan number, a ruling)?

Run the cycle (`reviewers.md` §The cycle):
- **find** — cold waves over the frozen diff; nothing is fixed between waves. Each wave gets a search strategy earlier waves did not run and the found list. **Classify at each wave's boundary.** A new must-fix resets `no_new_streak`; a wave of re-finds, record items and small fixes (below) is quiet; an unresolved candidate holds the count. Find closes at `find_streak` quiet waves.
- **Must-fix is two kinds only** (`reviewers.md` §Categories): **(a)** the package breaks what it promised — a member's AC or Contract, or a brief invariant; **(b)** data destruction, a security hole, or a wrong pass or wrong block on the normal path. Confirmed ones go to `open_issues` → `grovespec-fix`, one at a time. None → the cycle passes now.
- **Everything else worth the person's look becomes an issue** — `node .grovespec/bin/grovespec.mjs issue add --type improvement|bug --severity low|medium --source "review — WP-N" --nodes … <title>`, its evidence in the Description. What is not worth a look is dropped in the found list, so no later wave raises it again. A problem outside the diff follows `disposition.found`, its Source naming the place, not the package (`FORMATS.md` "Issues"). A must-fix only a change to a node outside the package closes becomes an issue at `--severity high`, asked on the spot: the next package or the next milestone (`FORMATS.md` "A defect only a change outside the work closes").
- **A small fix closes in place, not as an issue** — a kept finding, must-fix or record, whose repro is in hand and whose repair is a few lines inside one member with nothing for the person to choose (a traceback on an input the documented syntax accepts → the documented refusal). After find closes: write the repro as a test, fix it, commit both as `SPEC-N: fix — <what>` for that member, `test WP-N` again, and name it in the round's note. It never enters `open_issues` and is not filed. A larger repair, or one with a choice in it, takes its normal path. Filing what a few lines would close costs more than closing it, and leaves the defect in the product.
- **Escalation** — find waves past `max_rounds` → `status: escalated`, the open items to the person. Reaching the budget is never a pass, and the budget is never raised to avoid escalating; raising it needs a named thing the next wave would learn.

## 3. The verdict
- **Must-fix items remain** → the record keeps `status: in-progress` with its `open_issues`; next is `grovespec-fix`. Commit the record and this cycle's round files as **`review WP-N: <n> must-fix — …`**. Confirmed items are a normal fix queue, never a question for the person — `escalated` means only that `max_rounds` ran out.
- **Clean** (tests green, find closed on its streak, every confirmed item closed with its own confirmation, every small fix closed in place):
  1. **Decisions first, before the seal** — what is genuinely the person's, in the four-part shape (the issue · the options · each option's impact · the recommended one): an unverified measurable target, a requirement the gate could pass only by narrowing. **A clean pass with nothing to decide asks nothing** (`FORMATS.md` "A decision, not a stage").
  2. Set the record `status: passed`, and every work's Status `Done` in the package file. If code moved since the last run, `test WP-N` again.
  3. **`node .grovespec/bin/grovespec.mjs pin WP-N`** — seals the reviewed commit. Then `validate` (must pass) and `fresh`.
  4. **Commit as `review WP-N: <summary>`** — the record, every round file of this cycle, the test log, the package file.
  5. **Take the gate in this same turn: `node .grovespec/bin/grovespec.mjs approve WP-N`.** It re-checks the seal and the bound green run, closes the package and sets its members `built`, recorded `approved_by: machine` — the cold verdict, never the person's approval; `status` names it until they `ratify`. A person in the session who says they looked is `approve WP-N --human`. Never hand-edit a status. **Commit as `approve WP-N: <goal>`**, then **post it** — `node .grovespec/bin/grovespec.mjs post WP-N`: one push per package, to the remote and branch config `publish` names; it refuses on a likely secret (name it under *Your turn*) and only prints the command while `publish.auto` is off — then `claim end`.

The surviving `adjudications` stay in the record — a later package's review of the same code reads them there.

> **Open and close in the step-report shape** (`FORMATS.md` "The step report"), in the person's words — no bare codes or round numbers. *Open / Your turn* typically carry: open must-fix items · an escalation · unverified targets · the issues filed · fresh signals.
