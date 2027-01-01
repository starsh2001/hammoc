---
name: grovespec-plan
description: "The planning pass — decides what to build next and bundles it into work packages, and owns the tree gate (the cold decomposition check plus the person's approval). Empty tree (greenfield, right after init) = the first plan — draw out the intent (explore), write the intent record + brief with its invariants, lay the whole tree of planned nodes, order the milestone's work, make the packages, end at the tree gate. Every package closed + parked work (open issues · fresh hand-edits · new wants · legacy followups) = a later plan — collect, cluster, propose a disposition per cluster, get the person's confirmation, then lay or adjust the tree and make the packages. Use when the user wants to \"plan the next milestone / work off the backlog / what should we build next / grovespec plan / 다음 마일스톤 계획\", or when `grovespec next` answers `next: plan` or `next: tree → grovespec-plan`. For a single small change, grovespec-revise."
---

# grovespec-plan

`init` records what *is*; **plan decides what to build next** — from intent (plan #0) or from what the last milestone parked (plan #N) — and turns it into **work packages**, the only unit of work. It also owns the **tree gate**: whenever the tree's shape or source assignment changes, a cold decomposition check and the person's approval come before any package starts.

> **Language: read it first.** Read `language:` from `.grovespec/config.yaml` (or `node .grovespec/bin/grovespec.mjs lang`) and write **every** reply in that language. These files are English; your output is not. **The unit a plan opens is a *milestone*** in every language and in everything you write. *Round* is only a review round: where older records call the milestone a round, don't copy their word.

> **Decisions** follow `FORMATS.md` *Three kinds of decision*: GroveSpec's own (which path, record format) you decide and record; every disposition you put to the person marks a recommended option `(추천)` you would actually choose, with a "delegate" option and a free-form answer. **"Anything new to build?" is not a disposition** — it has no recommended option: show instead what the current scope does *not* do and what waits on real data (3–5 lines from the brief and records).

## Which mode
Run `node .grovespec/bin/grovespec.mjs next`:
- `next: tree → grovespec-plan …` → **§Tree gate** only.
- **The tree is empty** → plan #0.
- **Every package is closed and parked work exists** (`next: plan`) → plan #N.
- Anything else — a package open or planned — is not plan's moment; say so and stop.

**An older project first:** when every command refuses and names the `migrate` moves, run them (`node .grovespec/bin/grovespec.mjs migrate …`) in the order it names, each committed on its own (`migrate: …`) — before the claim, since migrate refuses inside a step. A refusal names what of the old model is still in flight; that is the person's to finish, so report it and stop.

**Claim the tree:** `node .grovespec/bin/grovespec.mjs claim tree plan` — non-zero = **stop** and report what it printed.

## The loop — main work, and a version when the person asks
The workflow is **init → [main ⇄ release]**. Every milestone this skill plans is main work — its packages carry `stage: main` — and what differs is the **kind** of work and its order, which the plan recommends and never forces:

| kind | what it delivers |
|---|---|
| prototype | the core flow end to end on placeholder resources (`FORMATS.md` "Placeholders") — something the person runs and points at; checks kept minimal |
| feature | the features, package by package; security *design* (auth scheme, private-data shape) and the basic tests belong here |
| hardening | must-fix defects held or handed back by a version check, and security work |
| quality-up | placeholder and prototype resources (art, sound, UI, copy) brought to final quality, by the specs in the Contracts that use them |
| cleanup | improvements the person picked from the backlog — tests, structure, performance, docs |

A milestone carries its requests and the critical defects — a critical one rides as a work inside the requested package whose nodes it touches (the last package when none does), never as a package of its own. Every other found defect waits, and nothing found is dropped: a must-fix kind blocks every version until it is fixed (`grovespec release add` refuses while one is open), so each plan names it and it is built when the person picks it or a version needs it; an improvement stays in the backlog for the person's pick. **A file the last retro named past the size limit (`code.file.max`) that still grew is offered as cleanup** — a row of its own that splits it along `conventions.md`'s Structure, recommended when the new requests touch it again; the person decides.

**A version is the person's to start** — in-house, test or service — through `grovespec-release`, which checks and records it and hands back here, as hardening or quality-up work, what it cannot pass. Close each plan's report with the next instruction the person can give now, as recommended options; while must-fix defects are open or placeholders remain (`grovespec placeholders`), name how many — they stand between the product and a version (placeholders only for a service one). A brownfield project may start with any kind of work, or with a version check of the existing code.

## plan #0 — greenfield: lay the tree from intent
1. **Draw out the intent** — `references/explore.md` (+ `elicitation.md`). A rough idea is explored; a spec the person brings is kept as the original (`references/ref-docs.md`) and only its gaps are filled. Show what the person will judge by looking and measure what the scope leans on (`explore.md` §Show it, measure it).
2. **Write the intent record** under `ref/` with its location map (`ref-docs.md`). It is frozen from here: later plans add new dated records; nobody edits an old one.
3. **Write `brief.md`** — direction · scope · risks, and under the risks a **`### Invariants`** list: the cross-module rules they imply, one checkable sentence each. Every package review holds its diff against them. The person approves the list with the tree gate.
4. **Lay the whole tree** — `references/spec-to-tree.md`: every node a one-line responsibility and rough inputs and outputs, `status: planned`, with the exact current ref headings it owns in `refs`. The full Contract and AC are written by the package that builds the node.
5. **Order the work** by the profile's `## Recommended order` (usually prototype first — the core flow on placeholder resources), saying in one line why each step comes where it does — a newcomer learns the workflow from it; the person may reorder — and **make the packages** (§Work packages).
6. **Commit as `plan #0: <summary>`**, keep the claim, and run **§Tree gate** — in a new session when the person drives by hand.

## plan #N — the next milestone from what is parked
1. **Collect — mechanically.** `node .grovespec/bin/grovespec.mjs followups` (legacy record lists and every open issue) and `grovespec fresh` (hand-edits that skipped the skills — this plan's commit closes every one it lists, so each gets its disposition here). Read the issue files and the newest `retro-N.md`; of the specs, `tree.md` and only the specs a cluster or a new want touches — never every spec at once. Ask the person for **new wants** — a small `explore.md` pass, not a re-interview.
   - **What the person put off comes first.** An issue with Source `request` reached this plan by their answer. Ask of each whether it is a **main requirement of this milestone**: what it is, when it was put off and how often, what waits on it.
   - **The backlog is not a queue.** An improvement becomes work only when the person picks it here. What they excluded (`excluded-by-user`) stays excluded unless new evidence of a current must-fix problem exists — then it goes back to them as exactly that.
2. **Cluster by the underlying hole, not by node.** Three nodes parking the same problem are one decision. Fresh signals join the cluster of the node they touch.
3. **Propose a disposition per cluster**, each with a recommendation:
   - **build** — a behavior change or new capability → a package (§Work packages). A Contract change pulls the nodes that lean on it into the same package (`node .grovespec/bin/grovespec.mjs impact SPEC-N`, plus a grep of the owner's exported symbols).
   - **structural** — split · merge · move · a new shared node → `tree.md` and planned specs, then the tree gate.
   - **align** — text that only catches up with behavior already built (an ancestor's Contract stating what its children already do), with no consumer leaning on the old wording → written in this plan's commit, with a Change Log line. Anything that moves an AC or what a consumer relies on is **build**.
   - **hold** — a finding nobody put off to this milestone that is not critical waits for a milestone a main requirement opens. Critical is `FORMATS.md`'s bar for *fix it now* — data lost or corrupted, a security hole, the main path of ordinary use crashing or blocked. A `fresh` signal is never held: align it, build for it, drop it, or record it as an issue.
   - **drop, consciously** — the issue's Status `Closed` with the reason in its Description; a legacy followup is deleted and its verdict written to the origin record's `adjudications`.
   - **A new want that changes a concept several nodes share** (a state, a threshold, when a period closes) is settled here: walk its life as scenes (done · undone · missed · deferred · carried over), ask each fork now, and write the rule into the intent record.
   - **An option that loosens a rule the person stated** — a requirement in a ref record, an AC, an invariant — says so in its row and quotes the rule it loosens ("import would take `a:b:c`, which the two-level rule refuses"). The recommended row is the narrowest one that leaves the stated rule standing: an edge case found by a review is not a reason to widen what the product accepts.
   - **A milestone opens for main requirements** — the new wants, the put-off items confirmed above, critical defects, and the work a version check handed back. What rides along is its requests and the critical defects (§The loop); every other found defect is held — a must-fix kind until the person picks it or a version needs it, an improvement until the person picks it. With no main requirement, the pass still applies its aligns and drops, keeps the rest parked, and opens no milestone.
   - **The recommendation follows the same line.** With no new want, nothing put off, nothing critical and no version's work handed back, the recommended answer is *open no milestone* — every non-critical cluster's recommended row is **hold**. Never frame the backlog as the default work ("if nothing new, the milestone covers the fixes below"): a person who takes the recommendation without reading the table must end with nothing opened.
4. **The person picks each cluster's disposition** — the decision of the pass; nothing is applied before it. A cluster that only restates an answer they gave (at a gate, in a plan), with nothing new since, is no question: its row shows the answer and when, and its issue closes with it (`FORMATS.md` *An answer stands*). Each cluster is its own question, its possible dispositions the options, the recommended first (`FORMATS.md` *Answered by picking*); the table is the overview the first question carries (`FORMATS.md` "A decision, not a stage"), with the kind of work, the packages (model · nodes · order) and their cost: each package is one build session plus one review cycle, and a tree change adds the tree gate. A disposition that changes what the person will judge by looking is shown first (`explore.md` §Show it).
5. **Write the dated intent record** — a new file in `ref/`: the new wants as deltas, each naming what it supersedes, and the confirmed table — each answer marked as the person's, with its date (`FORMATS.md` *An answer stands*). Move `ref/index.md` to the current records. Amend `brief.md` only if the scope or an invariant changed (a brief with no `### Invariants` — a brownfield one — gets them here, approved in the table).
6. **Apply** — each issue's disposition is an edit of its file (built → Status `Promoted` with Linked Epic `WP-N` · dropped → `Closed` · held → stays `Open`). New and structural nodes: `tree.md` and planned spec files, **each id from `node .grovespec/bin/grovespec.mjs id`**. Every affected spec's `refs` moves to the headings now current. Then **make the packages** (§Work packages).
7. **The tree gate when the shape or the source assignment changed** (new · moved · split nodes, or any changed `refs`): `node .grovespec/bin/grovespec.mjs reopen tree decomposition`, commit, then §Tree gate. Neither changed → `validate`, commit, release the tree; `next` starts the first package.

**Commit as `plan #N: <summary>`** — everything in the write scope below. A pass that keeps everything parked commits too: that commit tells `next` the parked list was ruled on. Never a `SPEC-N: ` prefix.

## Work packages
A package is the nodes one session of one implementer model builds, with its goal and its works (`FORMATS.md` "Work packages").
- **What leans together goes together** — a node with the node that defines a value it needs; a Contract change with the nodes it reaches. A child whose parent is still planned goes with or after it.
- **Within the budget** — a package's AC items (estimated for a thin node) stay within its model's budget in config `packages:`; give each the cheapest model that covers it. Over budget → a follow-up package with `after:`.
- **Record each**: `node .grovespec/bin/grovespec.mjs package add <model> SPEC-…`, then write the file's goal (in the person's words), its works (`### W1 …` — Status `Todo`, its Nodes, its Issues, what to do and when it counts as done), its `after` (`stage` stays `main`). A node already in an open or planned package cannot join another — order them with `after`.
- The packages are a column of the disposition table, and `next` takes them in `after` order, then by number.

**Write scope**: `ref/` (new record · samples · index) · `brief.md` · `tree.md` · planned specs · affected specs' `refs` · align text with its Change Log line · package files · issue Status and links · legacy `adjudications`. **Plan edits no code.**

## Tree gate — the cold decomposition check (`next: tree → grovespec-plan`)
The one check before code that survives the redesign: a wrong tree is the most expensive thing to build on. It runs after plan #0, and after any change to the tree's shape or `refs` (`reopen tree decomposition`, by plan or `grovespec-revise` §B). The brownfield survey's own check is `grovespec-init` §Fidelity gate.

**One cold wave, then the person** — no streak and no per-item fix loop. The tree is one-liners; what a wave misses at that altitude the person sees, and everything below it (an exit code, a format, an edge input, an error order) is the building package's Contract and its review's.

1. **Claim the tree** (`claim tree verify`, unless this session's plan holds it). The record is `<paths.review>/tree.verify.yaml` (template `review-state.yaml`, `target_type: tree`); a first record writes **`tree_evidence_mode: decomposition` before the wave** — a reopened one already carries it.
2. **Level** by the change: the first tree `standard` (round up for a big one), a small delta `light`; reviewer counts from config `verify.scale`. The reviewers read each node's **id · name · Overview · `refs`** only — never a drafted Contract or AC.
3. **One wave** — load `../grovespec-review/references/reviewers.md` (THE BAR, §Spawning, §Classification) and `tree-gate.md` beside it (the **decomposition checklist D1–D5**, the decomposition lenses and the check-assignment table — every check exactly one cold owner). Each reviewer reads the tree with every spec's `refs`, the brief, and the ref records the `refs` name. Classify the wave's finds once; a check it left PARTIAL is shown to the person, not re-waved.
4. **Settle every keep in the same pass** — a decomposition fix (a missing node, a moved boundary, a reassigned heading) is edited now, a sentence or two, with no cold confirmation per edit: the person's look is the confirmation. Prefer cut and defer over add. A record item worth a look → an issue. The record: one `rounds[]` entry (`phase: find`), `found` with each ruling, `checks`; nothing in `open_issues`; `status: passed`.
5. **The person decides — in every mode; the tree gate is never machine-taken.** First cycle: the whole tree in the person's words, the source→node assignment, the packages in the order `next` will take them, the first point where they can see a result, and every edit the wave made — *"is this the right decomposition?"*. A re-check: the **delta since their last approval** — what each changed node will now do and not do, what came in or dropped out — never a bare pointer at `tree.md`. The options: build on it, and each real alternative the plan or the wave weighed (a node split or merged, a heading owned elsewhere, a package earlier or later) — `FORMATS.md` *Answered by picking*. Another answer → edit what they picked or wrote and show it again; no new wave.
6. **Seal and approve** once they say yes: `node .grovespec/bin/grovespec.mjs pin tree` (the structure, the source assignment and the reviewers' input), `validate`, **commit as `verify tree: <summary>`** — the record, the round file, the tree and spec edits. Then `node .grovespec/bin/grovespec.mjs approve tree --human`, **commit as `approve tree: <summary>`** (it ends the claim).

> **Where it runs.** The main session — the tree gate spawns cold reviewers as subagents (`reviewers.md` §Spawning).

> **Open and close in the step-report shape** (`FORMATS.md` "The step report"). The closing's substance: the disposition table · the kind of work · the packages and their order · what was dropped and why · the next instruction the person can give.
