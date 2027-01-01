---
name: grovespec-init
description: "Sets up GroveSpec in a project — the fixed setup interview (language · how often to ask · found problems · cost vs thoroughness · routing hook · greenfield structure profile · where work is posted) writes config, and on existing code it surveys the codebase into an all-`built` mapped tree + parked issues, and owns the survey fidelity gate (the cold check of that map against the code, then the person's approval). It records what IS; deciding what to build is grovespec-plan's (greenfield: init hands straight to the first plan). Use when the user wants to \"start a new project with GroveSpec\", \"adopt GroveSpec in this codebase\", \"grovespec init\", \"reconfigure / change the review settings or language\", or to \"remove / uninstall GroveSpec / grovespec 제거\" (→ §Uninstall — the ledger stays). Re-invoking init re-runs the setup interview and updates config (it does not recreate the project). To plan or lay the tree use grovespec-plan; to change built behavior use grovespec-revise."
---

# grovespec-init

Setup of a GroveSpec project: **it records what *is*** — config from a fixed interview, and (brownfield) a survey of the existing code as an all-`built` mapped tree, checked cold against that code. **What to build is not init's question**: that is `grovespec-plan` (greenfield: plan #0 draws out the intent and lays the tree; brownfield: plan #1 structures the parked backlog). The split is by truth criterion — init's outputs are checkable against the machine and the code; everything whose truth lives in the user's head belongs to plan.

**Re-invoke init anytime to *reconfigure*** — it re-asks the interview and updates `.grovespec/config.yaml`, without recreating anything.

> **Language — detect, then CONFIRM (don't assume).**
> - **Detect**: `node .grovespec/bin/grovespec.mjs locale` → a code (`ko`/`en`/`ja`/…) read from the OS (`$LANG`/`LC_*` when set; elsewhere the OS locale Node's `Intl` reports — works on Windows too, where `$LANG` is empty).
> - **Confirm it with the user** — the setup interview's Q1, asked with the language as a **word, not the code** (*"OS 언어가 한국어로 잡혔어요 — 이 언어로 진행할까요?"*, default = the detected one; the code is stored to `config.language`, never shown). Reply in the chosen language from word one.
> - **Detection returned nothing? ASK outright** — **never silently default to English** (an empty locale isn't a vote for English).
>
> The choice is written to `config.language`; later skills just read it. (These files are English — irrelevant to your output.)

## Flow

### 1. Figure out what you have
**Check the directory first** (glob for source files + any docs); ask the user only if it's ambiguous.

- **Already a GroveSpec project** (a `tree.md` with nodes exists) → this is a *reconfigure*: run only **§2 (the setup interview)**, update config, and **stop**. (Plan the next milestone → grovespec-plan; change built behavior → grovespec-revise.)
- **Source files exist** → **brownfield**: §2 then §3 (the survey).
- **No code** → **greenfield**: §2, create the empty scaffolding (§4), and hand to `grovespec-plan` — init asks nothing about the product idea; the exploration is plan #0's.

### 2. Setup interview (the fixed questionnaire — ask before starting)
Run the **fixed** interview in `references/setup.md` — **language** (confirm the detected locale) · three **dispositions** (how often to ask · problems found along the way · cost vs thoroughness, from which the review streaks are derived) · **routing hook** (install into this project's `.claude/settings.json` and `.codex/hooks.json`, via the runtime) · on greenfield, the **structure profile** · **where work is posted** (Q7, when the repository has a remote) — and write the answers to `.grovespec/config.yaml`.
- Ask **exactly those questions, in order** — the strings, the order and the why live in `setup.md`; don't improvise, reorder or skip (the hook especially is asked, never silently installed).
- The **test command is not asked** — it's a derivable value, auto-detected per `setup.md`'s note (brownfield: §3; greenfield: the first package's build derives it — `grovespec-package` §2b).

### 3. Brownfield survey (existing code only)
**First ask what the code cannot tell** — one round, options and a recommendation where one is defensible: what the project is for and who uses it · what hurts today · what they plan to change next · where it ships (none yet · in-house · test · service — and how a version is released today). The answers go into `brief.md`'s Direction and Scope, and point the survey's attention; they never change what the map records.

Read and follow `references/code-to-tree.md` — read the code first and map it into the tree (even with docs present, code comes first: docs drift from code).
- **The survey is a photograph, not a design**: the whole existing structure as an all-`built` tree, `origin: mapped`, **honest even if ugly** — a tangled module maps to a tangled node; inventing a clean structure the code doesn't have is falsifying the survey.
- **Every mapped spec gets `refs: []`.** Its criterion is the code, even when the user brought reference docs. The explicit empty list records that this is intentionally no-ref; a doc↔code mismatch becomes an issue instead of turning the intent doc into the survey's truth.
- **What's *wrong* goes beside the tree, not into it**: one issue each (`grovespec issue add --source survey --severity …`, by FORMATS.md "Issues" — a defect that loses data or breaks the main path is `critical`, and a `high` or `critical` one is filed only once the defender has ruled it must-fix, `references/code-to-tree.md` §8) — bugs · duplications · doc↔code mismatches · structural debt. `grovespec-plan` offers them for a pick; the tree itself stays what *is*.
- **Set `paths` in `.grovespec/config.yaml` to the existing layout** (e.g. `src`, `specs`) so later searches hit the real dirs.
- **Detect the test command** (`package.json` `scripts.test` / pytest config / `Makefile` / `cargo`·`go` layout / …) and write `review.test`. Leave it empty only if nothing is clearly detectable.
- **conventions.md** — fill in the facts the code guarantees (terms · global rules · the layout as it is, under `### Structure`) now (→ `code-to-tree.md` §7). No profile is asked or applied; nothing moves.
- **brief.md — from the survey, not from intent**: Scope = what the code *observably* does / doesn't (code-derived, so it stays on init's side of the truth split); Direction = the user's one-line why (the one thing to ask); Risks = what the survey saw. Later plans amend it as the scope actually changes.
- If the user brought reference docs, keep the originals under `ref/` with a location map — originals are never edited.

### 4. Make the files
- *Greenfield*: the empty scaffolding only — `docs/specs/` dir, empty `tree.md`, empty `conventions.md` (headers per template; plan #0 fills `### Structure` from the profile). **No brief, no ref record, no specs** — those are plan #0's outputs. (`validate` treats the no-tree state as valid: the pre-plan state.)
- *Brownfield*: `tree.md` + one `built`, `origin: mapped`, `refs: []` spec per node (per `code-to-tree.md`), `conventions.md` filled, the survey's issues.
- Both: `.grovespec/config.yaml` from the template + the §2 answers.

### 5. Hand off
- *Greenfield* → **next is `grovespec-plan`** (plan #0: explore → intent record + brief → the tree of planned nodes → the packages → the decomposition gate). Init ends after config and scaffolding: adopting GroveSpec and designing the product are different acts.
- *Brownfield* → **next is the survey fidelity gate** (below), in a new session: the agent that mapped the tree must not also orchestrate its cold check. The runtime holds every package until the person approves it (`next: tree → grovespec-init (the survey fidelity gate)`). After it, `grovespec-plan` (plan #1) picks the first milestone from the survey's issues and the person's wants.

**Commit as `init: <summary>`** — the config, the hook registrations the interview installed (`.claude/settings.json` · `.codex/hooks.json`), and on brownfield everything the survey wrote (tree · mapped specs · brief · issues · ref). Run `grovespec validate` first: it names any GroveSpec file git still ignores and the fix — apply it and commit it with the rest. No `SPEC-N: ` prefix ever (`FORMATS.md` "Commits").

> **Open and close in the step-report shape** (`FORMATS.md` "The step report"). *Open / Your turn* typically carry: the survey awaiting its fidelity check · the issues it found · unanswered setup questions.

## Fidelity gate — is the map an accurate photograph of the code?
Runs **once per brownfield adoption**, on the pristine mapped tree, before any package. The map is an agent's claim too, and every later change computes its reach by trusting these Contracts — so it is checked **against the code**, never against the map's own say-so. **One cold wave, then the person's sample check** — no streak, no per-item fix loop. The survey records what is; a defect it finds is backlog, never work done here.

1. **Claim the tree:** `node .grovespec/bin/grovespec.mjs claim tree verify` — non-zero = **stop**. The record is `<paths.review>/tree.verify.yaml` (template `review-state.yaml`, `target_type: tree`, `level: standard`), and it writes **`tree_evidence_mode: fidelity` before the wave** — a tree record passes on one wave.
2. **One wave** — load `../grovespec-review/references/reviewers.md` (THE BAR, §Spawning, §Classification) and `tree-gate.md` beside it: the **fidelity checklist F1–F4** and its lenses (coverage-mapper · code-reader · honesty-auditor; at most the `standard` count from config `verify.scale` — a big survey widens F2's sample instead of adding lenses). Each reviewer reads the tree, every mapped spec's id · name · Overview · Contract, **the code**, and the survey's issues. Classify the wave's finds once. A check the wave left PARTIAL stays PARTIAL and is shown to the person — no second wave.
3. **Settle every keep in the same pass, by what it is:**
   - **The map misstates the code** — an unowned file, a code-less node, a Contract promising what the code does not do or silent on what consumers rely on, a node cleaner than its code → correct the map to what the code does. Never make the tree cleaner than its code. No cold confirmation per edit: the person's sample check is the confirmation.
   - **The code is wrong** (a defect the survey smoothed over — F4), or a record item worth a look → `grovespec issue add --source survey --severity …` (FORMATS.md "Issues"; a defect that loses data or breaks the main path is `critical`; `high` or `critical` only once the defender has ruled it must-fix). Never fixed here.
   - Not worth a look → `judged: dropped`.

   The record: one `rounds[]` entry (`phase: find`), every find in `found` with its ruling, the `checks` table; nothing in `open_issues`; `status: passed`.
4. **The person's sample check — in every mode.** Show, in their words: the tree at a glance; F2's sampled nodes, each Contract beside the code that backs it; every correction the wave made; the issues it filed; any check left PARTIAL. Ask: *"is this an accurate picture of what you have?"* No → correct what they name and show it again; no new wave.
5. **Seal and approve** once they say yes: `node .grovespec/bin/grovespec.mjs pin tree`, `validate`, **commit as `verify tree: <summary>`** — the record, the round file, the map's corrections, the issues. Then `node .grovespec/bin/grovespec.mjs approve tree --human`, **commit as `approve tree: <summary>`**.

> **Where it runs.** The main session — the fidelity gate spawns its one wave of cold reviewers as subagents (`reviewers.md` §Spawning).

### Uninstall (removing GroveSpec from the project)
When the user asks to remove GroveSpec, run **`node .grovespec/bin/grovespec.mjs uninstall`** — the runtime removes the tool (hook registration · both skill bundles · runtime files) and **keeps the ledger**: gate records · config · everything under docs/ stay as plain markdown/YAML that outlives the tool. Deleting the ledger too is `--purge` — collect the user's explicit yes before passing it; the runtime only obeys the flag. Never uninstall by hand-deleting folders — `.grovespec/` mixes the runtime with that ledger.

## What it looks like when done
```
greenfield                          brownfield
docs/                               docs/
  tree.md          (empty)            tree.md          the whole existing tree, all built (ids only)
  conventions.md   (empty headers)    conventions.md   facts the code guarantees
  specs/           (empty dir)        specs/           one spec per existing node (built, origin: mapped, refs: [])
                                      brief.md         from the survey (Scope = observed behavior)
                                      issues/          one ISSUE-N.md per problem the survey found
                                      ref/             brought-in originals (if any) + location map
.grovespec/config.yaml — the §2 interview's answers (+ brownfield: paths · review.test)
```
The greenfield brief and every ref *intent record* appear at plan #0 / plan #N — those are plan's outputs, written from intent, which is exactly why init doesn't write them.

