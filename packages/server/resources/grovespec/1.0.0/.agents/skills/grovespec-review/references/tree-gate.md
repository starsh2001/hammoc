# tree gate — the checklists and lenses

> Loaded by `grovespec-plan` §Tree gate and `grovespec-init` §Fidelity gate, with `reviewers.md` (THE BAR · §Spawning · §Categories). A package review, a fix and a retro never need this file.

## The tree gate — the decomposition checklist (D1–D5)
Runs on the whole tree (after plan #0, and after a change to its shape or `refs`), before any package starts. Each lens marks **PASS / PARTIAL / FAIL** *with shown evidence*; an unshown check is PARTIAL, never PASS — "found nothing" is not a pass.
- **D1 Source→node scope assignment — paste the map from `refs`.** Open every exact heading named by every spec's `refs` through current `ref/index.md`. Map each current in-scope ref behavior to ≥1 owning node, and every non-empty assignment back to behavior that node owns: **0 uncovered, 0 wrongly assigned, 0 unexplained overlap**. A heading may feed more than one node only when the specs show the split. `refs: []` is valid only for an intentionally no-ref node (system scaffolding D2 found), never an undecided source; a heading whose content is all `(gap)` stays assigned. Also map each brief-only scope item to ≥1 node and every node to brief/ref scope: **0 scope-creep**. *(coverage-mapper)*
- **D2 System completeness — what the domain doc omits** — a real multi-user or rules-driven system almost always needs infrastructure the source doc never mentions: **settings · admin & roles · audit log · org & user management · authentication · notification delivery**. A product also ships **deliverables made outside code**: **art · sound · translated text · content data · fonts**. For each: is it needed, and who owns it? Infrastructure is owned by a node; a deliverable by whoever **makes** it — a node, or a production process outside the tree named in the spec that takes it in. A placeholder that lets consumers build does not stand in for a maker. *(system-architect)*
- **D3 Prerequisite & actor closure** — every actor the system names and every entity/attribute its rules lean on (hire-date · team · rank · auth identity) is *owned* by some node, and every deliverable a feature consumes has a maker. Show the noun→owner table. *(coverage-mapper)*
- **D4 Boundaries & shared-state ownership** — no two nodes own the same thing; each piece of *mutable shared state* (a balance ledger · the audit log · the settings store) has exactly one owning node. *(boundary-checker)*
- **D5 Depth sanity — a one-liner hiding a subtree** — a node that flattens real complexity (an approval *routing* that is org-chart-derived and rank-constrained; a calculation engine with overlapping rate rules). Name the node **and** the complexity, so it is split now instead of discovered mid-build. *(depth-breaker)*
- **The root's own deliverable** — a skeleton root names the base environment and the walking skeleton: one real path through the main components. A root that only delegates builds nothing first. *(coverage-mapper)*

(Readability is the **non-expert** lens: the decomposition must be confirmable by a person at a glance — undefined or duplicate names, a tangle, two nodes that are really one.)

## The tree gate — the fidelity checklist (F1–F4)
Runs **once per brownfield adoption**, on the mapped tree, before any package — the cold check on the *survey itself*, in **one wave**: a check that wave leaves PARTIAL is shown to the person, not re-waved. **The criteria is the code**: every check is answered by reading (or running) it.
- **F1 Code↔tree coverage — paste the two maps** — every source file/module → an owning node, and every node → the real code it names: **0 unowned files, 0 code-less nodes**. *(coverage-mapper)*
- **F2 Contract↔behavior fidelity — sample and show** — pick the highest-risk nodes (entry points · shared state · the biggest), read their code, and check each sampled Contract states what the code *actually does*. A Contract promising what the code doesn't do, or behavior consumers rely on that no Contract names, is the finding: node + clause + code line. *(code-reader)*
- **F3 No beautification** — the tree mirrors the real structure: a tangled module maps to a tangled node. **A tree cleaner than its code is a falsified survey.** *(honesty-auditor)*
- **F4 Backlog honesty** — what the survey noticed as wrong is filed as issues, not smoothed over. Spot-check the code for defects no issue names. *(honesty-auditor)*

(Fidelity spawns at most the `standard` count — a big survey widens F2's sample instead of adding lenses.)

## Check assignment by level — every check has exactly one cold owner (tree gate)
The level sets the reviewer *count*, never the checklist's *coverage*: a check whose home lens is not spawned at this level is assigned to one of the spawned lenses, which applies it as written. Exactly one owner — never zero, never two.

| level | decomposition | fidelity |
|---|---|---|
| light (2) | coverage-mapper · system-architect | coverage-mapper · code-reader |
| standard (3) | + boundary-checker | + honesty-auditor |
| full (5) | + depth-breaker · non-expert | (capped at standard — widen F2's sample) |

## Role lenses — the tree gate
- **coverage-mapper** (D1, D3, the root) — paste two maps: current ref heading/behavior + brief-only scope → node using the specs' exact `refs`, and actor/entity/deliverable → owner. A blank cell is the finding. (Fidelity: F1's two maps.)
- **system-architect** (D2) — *you are shipping this for real.* What does the live product need that the domain doc never mentions? Name each one needed but ownerless — for a deliverable, makerless.
- **boundary-checker** (D4) — two nodes owning the same thing, or a mutable shared state with no single owner. Name the collision.
- **depth-breaker** (D5) — a one-line node hiding a real subtree. Name the node and what it flattens.
- **non-expert** — the tree must be confirmable at a glance: undefined or duplicated names, a tangle, one concept as two nodes. Quote the node.
- **code-reader** (F2) — *you verify claims against the code.* Read the sampled nodes' code and compare each Contract clause to actual behavior.
- **honesty-auditor** (F3, F4) — *you assume the surveyor wanted the map to look good.* Hunt beautification and smoothing; quote the code that contradicts the map.
