---
name: grovespec-retro
description: The milestone's closing look — when every package is closed, ONE retrospective runs before the next plan. It measures the milestone's packages (grovespec retro), runs the close run (the whole suite and the product, once — a failure becomes a package that fixes it), then one wave of cold lenses — two that read ACROSS contract seams for defects no package-scoped review can see, one that holds the current documents against the code; defects become issues, never work in the milestone they close, and a stale document line is amended in the retro commit. It may suggest one change to the project's disposition. Use when `grovespec next` names retro, or the user asks for a "milestone retrospective / closing review / grovespec retro / 회고 / 마일스톤 마무리 검토".
---

# grovespec-retro

The one look that crosses node boundaries — for the defect class no package-scoped review can see (why, and the measured case: METHODOLOGY §6) — run **once per milestone**, so its cost scales with milestones, not packages.

> **Language**: read `config.language` (`node .grovespec/bin/grovespec.mjs lang`) and write every reply and the record in it. These files are English; your output is not. **What a retro closes is a *milestone*** in every language and in everything you write. *Round* is only a review round: where an earlier record calls the milestone a round, don't copy their word.

> **Termination safety — the one rule that must survive every edit of this file.** A capable reviewer asked again always returns *something*, so a closing review that could veto completion is a completion that never comes. The lenses **never open work, never block the close, never run a fix**: their must-fix findings become issues (`grovespec issue add --type bug --source retro --severity high|critical`), which the next plan picks from. **The one exception is the close run (§2):** a failed run holds the milestone open until a package fixes it — a run, unlike a reviewer, passes once fixed. A small must-fix the retro session closes itself (§5) does not break this: no wave runs after it, and a fix that does not hold is filed as the issue instead, so the close still comes.

## Steps

### 1. Measure — the machine speaks first
Run **`node .grovespec/bin/grovespec.mjs retro`**: whether a retro is owed, and the milestone's numbers — nodes changed, each package (stage · model · AC items against its budget · commits · review rounds), escalations, the ratify backlog, fresh debt. Not owed → report that and stop. Owed → **claim the tree:** `node .grovespec/bin/grovespec.mjs claim tree retro` — non-zero = **stop**. Carry the numbers into the record verbatim, then the honest prose: what the milestone set out to do (the plan record that opened it), what it cost, where it dragged — the heaviest package and why. Add what the host measured where it can (sessions, tokens); for a package far over or under its budget, propose the next budget — the person sets it (config `packages:`).

### 2. The close run — the suite and the product, once
Package reviews ran only `review.test`; the slow suite and the product itself run here, once, on the code the milestone closes on:
- **`node .grovespec/bin/grovespec.mjs test milestone`** runs `milestone.test` (`review.test` when it is empty) and records the result with its commit; it refuses uncommitted product changes. A suite that outlasts your shell's time limit runs in the background and the turn waits for it — a run the shell cut off is rerun, never read as a failure.
- **The direct run:** start the product and walk the paths this milestone added or changed, end to end, keeping what it printed or showed. A run that touches the person's machine waits for their OK (`FORMATS.md` "The person's machine").
- **Both pass** → run `grovespec retro` again: its `next record:` line names the record; §3 goes on.
- **Either fails** → the milestone does not close. Find the nodes that own the failing behavior (the failing test's node — `grovespec files SPEC-N` — or the node whose Contract promises it) and **put the fix in a package**: `node .grovespec/bin/grovespec.mjs package add <model> SPEC-…`, one work naming what failed. **Commit as `retro #N: close run failed — WP-M (<what failed>)`** with the log and the package file, release the tree, and stop. `next` starts that package; the retro reruns once it closes.
- **A small failure is fixed here, not packaged**: when a few lines inside one node close it and nothing is left to decide, write a test that reproduces it, fix it in a `SPEC-N: fix — <what>` commit with a Change Log line, and run the close run again. A package (above) is for anything larger — it costs a build and a review.
- **A failure this milestone did not cause** — the same test failed the same way on the commit the milestone started from (check it there) — is not its failure. It is filed as a must-fix issue (`issue add --type bug --severity high --source retro`, the failing test named) — it blocks every version until it is fixed — and the close run counts on everything else.
- A failure that is not the product's (the environment, a service that is down) is asked: fix it and rerun. The milestone closes only on a passing run.

### 3. The ledger first — what already exists is cited, never re-raised
Collect the do-not-raise ground: the open issues, every `(gap)` AC line across the built specs, and the `adjudications` in the package records. A candidate the ledger already holds is **cited with its coordinates**, not re-found.

### 4. One cross-node cold wave
Spawn **three cold reviewers** (fresh sessions — they see the tree and the specs, never this milestone's reasoning or a clean-claim; `../grovespec-review/references/reviewers.md` §Spawning), one lens each, every lens reading *across* node boundaries:
- **journey** — walk real end-to-end user paths through several nodes' behavior and ask "then what?" at every stop (the dead-end no single node owns).
- **seam** — producer→consumer value lifecycles across Contracts: who writes each shared value, who reads it, and *when*; and the states, resources and orderings composed from several nodes' guarantees (lifetimes · locks · sequencing) that no single Contract owns.
- **doc-truth** — the current documents against the current code: every statement in `brief.md`, `conventions.md` and each built spec's Contract and AC that the code contradicts, each checked by reading or running the code. No package review reads a document its diff did not touch, so this is the one place a stale line is found.

journey and seam read the tree plus every built node's **id · name · Overview · Contract** (the cost bound) and the brief's `### Invariants`, descending into code only where a trail demands it; doc-truth reads those documents and the code. Each gets §3's ground itemized as do-not-raise. Classify by the fixed categories (`reviewers.md` §Categories). **One wave**, never a second: its findings become issues either way, so a second wave only grows the backlog.

### 5. Disposition — into issues, never into the milestone it closes
- **Must-fix candidates go to the defender first**, all in one batch (`../grovespec-review/references/reviewers.md` §The defender); what it rules not must-fix is a record item. What it rules must-fix → one issue each (`grovespec issue add --type bug --source retro --severity high|critical --nodes …` — `critical` when it loses data, opens a security hole or breaks the documented main path; FORMATS.md "Issues"), with its evidence, its ordinary condition and the nodes it crosses — or a new symptom added to an open issue of the same family. The next plan takes them.
- **A small must-fix is closed here instead, whatever its severity** — when a few lines inside one node close it and nothing is left to decide (a refusal the documented rule already implies, a guard against a traceback), like a small close-run failure (§2): a test that reproduces it, a `SPEC-N: fix — <what>` commit with a Change Log line, then `test milestone` again. It is named in the record, not filed. A critical one filed instead opens a whole milestone of its own — a plan, a package, its review and another retro — for what a few lines close. Larger, or with a choice in it → the issue as above.
- **Record categories** → listed in the retro record only.
- **A doc-truth contradiction** is text, so it is closed here, not filed: the line is amended to what the code does, in this retro's commit, with a Change Log line `retro #N: …` on the node it belongs to — unless the line states what the person asked (a ref record's requirement, an approved invariant). Then the code is what is wrong: a defect, filed by its category like any finding, and the line stays.
- Where each finding goes is GroveSpec's own, never asked. **The record may propose one change to config `disposition`** — once, with what the milestone showed (it asked too often, or too little; it checked more than the risk needed); the person takes it or not at the next plan. Nothing learns it automatically.

### 6. The record, then the commit
Write **`<paths.review>/retro-N.md`** (N from `retro`'s `next record:` line): frontmatter `anchor: <git rev-parse HEAD>` **taken before your own commit**, then the measured numbers, the close run's result, the milestone's story in plain sentences, the findings with their dispositions, **the files `retro` named past the size limit that grew** (each one a cleanup the next plan proposes), **the decisions taken on the recommendation** this milestone (every `decided on the recommendation:` line its commits added — `git log -p <anchor>..HEAD`, `FORMATS.md` "Three kinds of decision"), and the lessons the next milestone should read. **Commit as `retro #N: <one-line summary>`** — the record, the close run's log, the new issues and the amended document lines. Release the tree: `node .grovespec/bin/grovespec.mjs claim release tree`.

> **Open and close in the step-report shape** (`FORMATS.md` "The step report"). *Your turn* typically carries: a failed close run and its package · the issues now waiting for the next plan · **the decisions taken on the recommendation, each a line the person can overturn at the next plan** · the ratify backlog · a suggested disposition change.

> **Cold means cold**: the session driving this retro must not be one that built or reviewed this milestone's packages (WORKFLOW §5).
