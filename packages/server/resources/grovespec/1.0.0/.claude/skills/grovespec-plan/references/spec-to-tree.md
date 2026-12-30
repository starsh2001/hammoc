# spec-to-tree — mapping a detailed spec into a tree of planned nodes (greenfield)

> grovespec-plan reads this (plan #0) after a **detailed spec** exists (drawn out by `explore.md`, or brought by the user). The greenfield parallel to init's `code-to-tree.md`: that one maps *code* (reality) into an all-`built` tree; this one maps a *spec* (intent) into a tree of thin planned nodes — the structure, not yet the full contracts.

## What a thin node is (and isn't)
A **thin node** is placed in the tree with just enough to see the shape: its **name**, a **one-line responsibility**, its **rough I/O** (what it roughly takes / gives), and the exact current ref headings that ground it in frontmatter **`refs`** — `status: planned`. It is **not** a full contract; that is written by the package that builds it, reading those headings. The point: lay out the **whole structure cheaply** (50 one-liners fit one session; 50 full contracts don't), then detail each node just before building it.

> Why thin: writing 50 full contracts in one pass is the "too much in one head" blow-up GroveSpec exists to avoid. The thin tree holds the *structure* (the expensive-to-reverse decision, checked at the tree gate); the *contract detail* stays bounded — written per package, beside its code.

## Big principles
- **The spec is intent, not truth.** Unlike brownfield (code = reality, mapped `built`), the spec is a *hypothesis* — mapped as planned nodes, refined as packages build them. The build will change things; that's expected.
- **Map the whole structure, not just the top.** The detailed spec covers the full scope, so the tree covers it — every node the spec implies, all levels, as one-liners. (For a very large spec, lay out the layers the spec makes clear and let deeper regions be added when their parent is built — the tree grows as you go; that's not a contradiction, the tree is always extendable.)
- **Lay out what the spec says, don't invent.** If the spec is vague on a region, the node is vague (a coarse node + a noted gap) — don't fabricate detail. The package that builds it sharpens it.
- **The spec persists as ref.** After mapping, the spec stays in ref/ unchanged — the record of intent. When implementation diverges, the spec stays; the divergence goes in the node's Change Log.
- **Assign source while the whole tree is visible.** For each spec, write the exact current coordinates it owns — numbered headings, or line ranges for a document numbered otherwise — as one canonical flow list, for example `refs: [spec.md@4, spec.md@5.4]` (paths are relative to `paths.ref`; do not prefix `ref/`). `refs: []` means the node intentionally has no ref source — typically system scaffolding D2 found outside the domain doc — and never means “we will locate it later.” A heading whose content is entirely `(gap)` remains a non-empty `refs` entry: it is sourced scope whose behavior is deliberately undefined, not a no-ref node.

## Steps

### 1. Find the entry points → top of the tree
Read from the spec (same rule as `code-to-tree.md`, but from intent not code):
- web/app → the screens·routes the spec describes
- CLI → the commands
- library → the public interface
- pipeline → the stages

Root = the whole app (skeleton), with the entry points under it. (A *trivial single-capability* tool — one command, one job, no sub-features — can instead have a **`feature` root** that builds itself; not every project needs a skeleton root.) A skeleton root's own deliverable is the **walking skeleton** (`grovespec-package` §2b): its spec names the main components its one path connects.

### 2. Decompose into skeletons and features (the whole tree)
Walk the spec top-down. Each distinct capability with its own eventual contract becomes a node.
- **Stop-splitting rule** (same as `code-to-tree.md`): a node has a *single nameable responsibility* **and** its own contract-to-be. No contract of its own (a button, an inline step) → not a node.
- **Skeleton vs feature** (a hypothesis): holds sub-nodes → skeleton; terminal behavior → feature. Confirmed when the package builds it.
- **Shared modules**: something 2+ features lean on (auth · storage · a data model) → a shared node; record it in the dependents' `blocked_by`. (Same trigger as `code-to-tree.md` step 3, from the spec's described dependencies.)

### 3. Write each node thin (not a full contract)
For each node, fill the spec **thinly**, `status: planned`:
- **name** + a **one-line responsibility** — it is the title line and the lede (`# SPEC-N · <name>`, then one `>` line), and the Overview restates it in two or three sentences. A thin node is mostly lede: that one line is what the tree gate reads.
- **Rough I/O** in the Contract section — a sentence on what it roughly takes / gives. **Not** the full takes·gives·guarantees; that is the building package's job. A `[→ detail when built]` marker is fine.
- **Note the spec's gaps** — where the spec is silent, say so (it becomes a `(gap)` AC item when the node is detailed — `FORMATS.md`). Don't invent.
- Leave the AC mostly empty (the building package writes it from the spec) — an AC placeholder is a plain item, no checkbox.
- **Actors & entities** the spec names (employee · hire-date · team) — note which node will *own* each, so the closure isn't lost (the tree gate's D3 checks it).
- **`refs`** — the exact current `file@numbered-heading` coordinates assigned to this node. Resolve them through `ref/index.md` now; do not leave the building package to rediscover the scope from prose. If one heading genuinely feeds multiple nodes, list it on each and make the responsibility split visible in the specs so D1 can verify that overlap rather than guessing.

### 4. Fill the meta
- `status: planned`.
- `role`: skeleton or feature (a hypothesis — confirmed when built).
- `blocked_by`: the shared/cross-tree nodes this one depends on (from step 2).
- `refs`: the canonical single-line flow list from step 3, including an explicit `[]` for an intentionally no-ref node.
- `tdd: true` (greenfield default; the building package can change it).

### 5. Write the tree · specs · conventions
- **tree.md**: the full structure by id. Indent = depth. Sibling order is reading order; **build order is the packages'** (`after`), so when the spec decides an order ("a minimal end-to-end path first, visuals after"), the first package carries that path.
- **specs/**: one thinly-filled planned spec per node (template/FORMATS format — all sections present, content thin), in `config.language`.
- **conventions.md**: if the spec states cross-cutting rules (all amounts whole-won · every request authenticated · key terms), seed them now. Then `### Structure` under Common Rules, from `.grovespec/templates/profiles/<config profile>.md` `## Structure`: its rules plus, where it gives them, the example tree of the stack the spec settled (only that one), in `config.language`; an engine's or toolchain's own folder is named, never laid out. `profile` empty (delegated at init) → pick it from the brief now, write it to config, and say why in one line in the closing. A layout the person asked for that differs goes under *Deviations*, one line each; never invent a layout the profile doesn't give.

## When done
Return to `grovespec-plan`'s flow — make the packages, commit, then the **tree gate** (`grovespec-plan` §Tree gate): the decomposition checklist D1–D5 (source→node scope assignment · system completeness · actor closure · boundaries · depth), `pin tree`, and the person's approval. The first package starts after that.
