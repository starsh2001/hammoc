---
name: grovespec-fix
description: Closes the must-fix items grovespec-review confirmed for a work package — ONE ITEM AT A TIME (plan → cold plan review → apply → cold confirm), then hands the package back to grovespec-review to seal. Use when `grovespec next` names `WP-N fix`, or the user wants to "fix the review issues / apply the fixes / address the findings / grovespec fix".
---

# grovespec-fix

Closing what `grovespec-review` confirmed. Fixing needs no independence, so it runs in a working session — but each item's **plan review** and **confirmation** are cold. It runs in a new session, never the one that built the package.

> **Language: read it first.** Read `language:` from `.grovespec/config.yaml` (or `node .grovespec/bin/grovespec.mjs lang`) and write **every** reply in that language. These files are English; your output is not.

> **Quoted record values stay one strict-YAML line** — in `"…"` write `\` as `\\` and `"` as `\"`; in `'…'` double the `'` (`''`). `validate` notices breakage (`FORMATS.md` "Gate records").

## One item at a time, never a batch
Applying every fix and then reviewing the pile is how a wrong fix hides behind a right one. Each item is planned, cold-reviewed, applied and cold-confirmed **before the next starts** (`../grovespec-review/references/reviewers.md` §The cycle). The record's `current_item` · `item_phase` · `plan_clear_streak` say where the loop stands — **a new session resumes there**; it never restarts the list or reopens find.

### 1. Pick the item
**Claim the package:** `node .grovespec/bin/grovespec.mjs claim WP-N fix` — non-zero = **stop** and report what it printed. Read `<paths.review>/WP-N.review.yaml`, and the AC·Contract of the member the item names, as the yardstick. Take `current_item` if the record names one; otherwise `crash` items first, then by blast radius — and write it to the record.

### 2. Plan the fix — before touching code
Write the plan into this round's `WP-N.review.round<n>.plan.md` (`item_phase: plan`) — a few sentences for a small fix:
- the problem's **condition and cause** — what makes it happen, not the symptom;
- **what will change**, and why that removes the cause;
- the existing behavior the change **directly touches**;
- **how closure will be measured**.

The fix is bounded: it removes the *current* problem's cause, nothing more. **Subtract first** — removing what made the problem possible beats adding a guard; a new mechanism is the last resort.

### 3. Cold-review the plan — `plan_streak` clean passes
Spawn ONE cold reviewer on the plan, the item, and the relevant Contract·AC lines. Four questions, no more: does it remove the current problem? does it only mask the shown repro? does it break an existing requirement or the ordinary path? does it add machinery the problem does not need? A blocking answer walks a concrete path; "it could matter someday" is not one. Blocking → revise the plan, `plan_clear_streak` back to 0. Clean → +1. Apply at `plan_streak` consecutive clean passes; a plan edit always restarts the count.

### 4. Apply — this item, the package's members only
- **Write scope**: the members' code, tests, specs and Change Log files, and any line elsewhere stating a rule the fix changed (`FORMATS.md` "A changed rule is changed wherever it is stated"). Another node's code is not yours; a problem there follows `disposition.found` (by default `grovespec issue add --source review --severity …` — FORMATS.md "Issues").
- **The spec was wrong, not the code** — a member's Contract or AC: correct it here when the package's goal still holds, with a Change Log line `WP-N: …`. A correction that changes what another node relies on, or the package's goal, is asked first (`FORMATS.md` "Three kinds of decision").
- A hollow or wrong test is fixed with the behavior it should have caught.
- Exactly what the plan says — no drive-by refactors, no second item folded in. **No process references** in product code.
- Your own runs are bounded, owned and cleaned up (`FORMATS.md` "The person's machine").
- **Commit as `SPEC-N: fix <item-id> — <summary>`** for the member that owns the change, with the net line delta in the body and the record plus this item's round files.

### 5. Confirm the item — one cold round, this item's scope only
`item_phase: confirm`. Spawn one cold confirmation on **this item's own diff + the item + the use-sites of what it changed** — assembled by hand, with the gate records held out. Is the problem gone (re-run its measurement)? Does the same cause still reach a wrong result another way? Did the fix regress what it touched?
- **Pass** → remove the item from `open_issues` (note the closer and the measurement), clear `current_item`, reset `plan_clear_streak` to 0. Next item: §1.
- **Fail** → no stacked patch. Name which it was — a mis-diagnosed cause, a symptom-only patch, an implementation slip — and return to §2. **The second failure in a row escalates this item alone**: `status: escalated`, and put it to the person with the two attempts and the options (a different approach · accept it as it stands, an `excluded-by-user` adjudication · change the requirement in a new package). A revert reopens every item that fix had closed.
- A confirmation find **outside** the item's scope is classified like any find: a new must-fix becomes its own item, worked after this one; never a widening of this one.

### 6. The list is closed → back to review
Commit any remaining record updates as **`fix WP-N: list closed — <summary>`**, then `claim end`. `next` names `WP-N review` again: review does not re-sweep — find already closed on its streak — it re-runs the tests and seals.

Test runtime is never this step's problem; a faster suite is an issue, not work this loop adopts.

> **Open and close in the step-report shape** (`FORMATS.md` "The step report"). *Open / Your turn* typically carry: an item that could not be fixed and why · an escalation · the issues filed.
