# GroveSpec artifact formats (the parser contract)

> **Read the section you were sent to, not the file.** A skill names it ("FORMATS.md "Issues""); `grep -n '^## ' .grovespec/templates/FORMATS.md` gives the line where it starts. Whatever a session reads rides along in every later call of that session.

So that tools can read these files and process them mechanically, **the format is fixed**. Don't change header names·order, field names·types, or the date format on a whim. (This is itself GroveSpec's *contract* to outside tools.)

> **Machine source of truth:** the checkable lists (frontmatter fields · enums · sections) are defined in `.grovespec/schema` and enforced by `.grovespec/bin/grovespec.mjs validate`. This doc is the human-readable contract; the lists below mirror `schema` — if they ever differ, `schema` (what `validate` reads) wins. Edit `schema` first.

> Headers and field names are fixed and English. The *content* (prose) is written in the project's language (`config.language`).

> **How the prose is written.** Every artifact here is read by a **person and an agent, from the same file** — so write for a competent person who does *not* know this project and is reading it months later. This is the bar a reader — and the `non-expert` lens of the tree gate — holds it to:
> - **Plainest exact word wins.** Don't coin terms, labels, or tier names — say the thing. A term you genuinely can't avoid goes in `conventions.md` *Glossary*, and then it's always the same word (search finds letters, not meanings).
> - **Established names travel as names.** GroveSpec's and the stack's existing terms (cold review, skeleton, gate…) keep their established form in every output language — transliterated (콜드 리뷰) or kept in English — never re-invented as a translation (냉정 검토): an invented rendering is a second name for the same concept, and different runs will invent different ones.
> - **Register: a document vs. addressing the person.** Artifacts are documents — write them in the language's documentary register (Korean: plain `~한다`/`~이다`). The step report, and anything else spoken *to* the person, uses that language's respectful-address register — Korean: formal polite **`~합니다`/`~하겠습니다`**, not casual `~해요`, and never plain `~한다`, which addressed to a person reads as rude. Warmth lives in *what gets explained*, not in the endings. (The fixed setup-interview strings keep their own register.)
> - **A rule, not an inventory.** A project-wide document (`brief.md`, `conventions.md`) states the rule and leaves the members to the code: "a command that changes data and can be undone", not the list of today's commands; a structure tree shows the pattern with one or two example names, not every feature. Nothing reviews these files when a later package adds a member, so a list in them goes stale silently.
> - **A changed rule is changed wherever it is stated.** A package, a fix or a hotfix's align that changes a rule searches the spec for the old statement — `brief.md`, `conventions.md`, every spec's Contract, AC and examples — and amends each line it made false, in the same commit. On another node that is the statement only, with a Change Log line there; its code is not part of it. A brief invariant the change would break is not amended — that is a broken invariant, and the person rules on it (a hotfix they asked for is that ruling: amend it and name it under *Your turn*). ref records are never edited (*ref/* below). A review reads the diff, so a stale line elsewhere is a contradiction nobody will see.
> - **No filler.** Cut anything that survives deletion — throat-clearing, a restated header, "it is important to note".
> - **Readable in one pass.** If a line needs a second read to parse, split it or cut it. Applies to the running record too: a Change-Log entry says *what changed and why* in a sentence, not a transcript.
> - **One fact per sentence.** Never a parenthesis inside a parenthesis, or an aside inside an aside; a list of cases is a nested list, not one sentence held together by semicolons.
> - **The spec says what is true now, as a reader sees it.** `brief.md` and a spec's body describe what a user or caller can observe — not the private mechanism (an internal function, a temp file, a retry loop), which lives in the code. Nor how it got this way: which plan, package, milestone, review or ruling changed it belongs in the Change Log and the ref records, never in the brief or a spec body.
> - **The machine lane stays in the machine's file.** Round numbers, check codes (`D2`, `F1`), finding ids, `PASS`/`FAIL`/`PARTIAL`, `open_issues` — that is the cold cycle's bookkeeping, and it has a home: the gate record under `paths.review`, which is where anyone auditing the cycle looks. In a spec file it is noise a reader cannot decode and cannot act on. Say what was found, not what it was filed as.

## The format version — how a reader decides it may read

Everything below this line is **format `2`**. The declaration is `.grovespec/config.yaml` top-level `version:` — spelled **exactly once, in that file and no other** (a copy elsewhere would create the state "the two declarations disagree", which no reader should have to adjudicate). That one field is the negotiation handle for **every** reader — grovespec's own runtime and any outside tool cold-parsing these artifacts (a dashboard reading `tree.md` · spec frontmatter · the review records under `paths.review`) — and it exists so that a reader meeting a different format can say *"version mismatch — migrate"* instead of *"broken data"*. The gate, implementable from this document alone:

1. **No `.grovespec/config.yaml`** → not an initialized GroveSpec project; nothing here claims these formats.
2. **Top-level `version:` more than once** → the format boundary is ambiguous: refuse to read and name the duplicate — never pick one. (The runtime refuses every command on this.)
3. **No `version:` line** → a **pre-versioning install**: read it as format `1` — to a format-`2` reader, a version mismatch like any other (rule 4). The runtime refuses it and names the moves (below).
4. **`version:` ≠ the format you implement** → version mismatch: refuse to interpret the artifacts and say migration/upgrade — never render what you did not read as damaged data.
5. **`version:` = the format you implement** → every shape in this document holds — unless the nodes are still `TASK-N` (the config names `paths.tasks`; below): then read it as rule 4.

**What the number promises.** An incompatible change to any externally-parsed artifact — a `config.yaml` key's meaning, `tree.md` structure, spec frontmatter required fields or the meaning of an enum value, review-record required fields or enums, any byte shape this document fixes — **bumps the format version**. Same number = same reading rules. **Additive changes do not bump it**: a new optional field or a new enum value may appear within the same format, so a reader must pass unknown fields through untouched and render an unknown enum value as an opaque state, never as an error — the version moves only when an existing correct reading would go wrong.

**Format `1` → `2` (GroveSpec 1.0).** Format `1` is what GroveSpec 0.x wrote. To an outside reader, format `2` differs in five places: a node is a spec — its id `SPEC-N`, its file `<paths.specs>/SPEC-N.md` with its Change Log in `changelog/SPEC-N.md`, and every id written anywhere (`tree.md`, `blocked_by`, a package's `nodes`, an issue's `## Nodes`, a commit subject) reads `SPEC-N` (format `1`: `TASK-N` under `paths.tasks`); a spec's `status` is the record status `planned · in-progress · built` (format `1`: `sketch · draft · approved · implemented · reviewed · fixed · done`); `.grovespec/packages.yaml` is gone — each package is its own file under `paths.packages`; the backlog files (`findings.md` · `restructuring.md` · `requests.md`) and the wait and candidate ledgers are gone — the backlog is issue files under `paths.issues`; and a gate record is a package's or the tree's (`WP-N.review.yaml` · `tree.verify.yaml`) — node records stay as history, never evidence. The runtime moves a format-`1` project with `grovespec migrate changelog`, then `migrate issues`, then `migrate packages`, then `migrate specs`, between steps, each committed on its own; `packages` stamps `version: 2` and `specs` renames the nodes, and until then every other command refuses the project and names these moves. v0.31.0 (the issue files) and v0.32.0 (the rest but the node names) already wrote format `2`'s records under the stamp `1` — the bump was missed. For a project v0.32.0 wrote, `migrate packages` writes the stamp and moves nothing else; a reader that meets a `1` may still find format-`2` files in a project those two releases wrote.

**`TASK-N` under the stamp `2`.** A format-`1` project between `migrate packages` and `migrate specs` — and an install from before the nodes were specs — reads `version: 2` with its nodes still `TASK-N` under `paths.tasks`. A reader tells it by `paths.tasks` in the config (or, with neither `paths.tasks` nor `paths.specs`, by a `docs/tasks/` directory) and treats it as a version mismatch. `grovespec migrate specs` moves it, changing nothing a node says (same fields, same sections, same numbers) — the files, every reference in the tree, specs, Change Logs, brief, conventions, packages and issues, and the config key (`paths.tasks` → `paths.specs`); the frozen intent records under `paths.ref` and the gate records stay as written, except that the tree record's digests are re-pinned when they held before the move. Git history is never rewritten: a `TASK-N:` commit names the same node as `SPEC-N:`, and every reader of history takes both.

`version` is the **format axis**, not the runtime: `.grovespec/VERSION` (and the `grovespec version` fingerprint) name the installed runtime bundle — many runtime releases read the same format, so a format decision reads `config.yaml` `version:` and nothing else. The runtime's spelling of the current format is the `FORMAT` constant in `bin/lib/project.mjs`; the number there, here, and in the config template move together.

## How it reads when rendered

The artifact is not a data file that a person occasionally tolerates — it is **the document they open**, in a Markdown renderer, on a laptop or a phone. The rules above govern the words; these govern the page. They are checkable, and `grovespec validate` checks them (the numbers live in `.grovespec/schema` under `read.*`, so code and this doc share one source). A violation is **a problem on a `planned` node or one an open package is changing** — where the text is being written — and **a notice on a `built` node** (its text is history until a package changes it) **or on a `planned` node whose file nothing has touched since a `migrate:` commit** (an older GroveSpec accepted that text; it is history until a step writes it); tidy each when a step next changes it:

| rule | limit | why |
|---|---|---|
| **Frontmatter must not become the title.** Leave **one blank line before the closing `---`**. | — | Without it CommonMark reads the closing fence as a setext underline and renders the entire frontmatter as the document's largest heading. Every YAML reader — and `grovespec` itself — is indifferent to the blank line; every renderer is not. |
| **A title, then a lede.** First body line is `# SPEC-N · <name>` (id and name exactly as the frontmatter spells them), then one `>` blockquote line saying what the node is responsible for. | lede ≤ `read.lede.max` | The page needs a name at the top and a sentence that tells a reader whether to keep reading. Without them the first thing rendered is `## Overview`, and the node's name is visible only inside the metadata block. |
| **One list item = one claim.** | ≤ `read.item.max` chars | An item is measured whole — its own continuation lines included, its nested children not — so hard-wrapping the source cannot buy room. Over the limit means the item is carrying two thoughts: the second one is a **nested item**, not another sentence. |
| **One paragraph = one point.** | ≤ `read.paragraph.max` chars | Past that it stops being read and starts being skimmed. |
| **No machine-lane vocabulary** (`read.jargon`). | — | See the prose rule above. |

Measured, in a real project, before these limits existed: one node's Change Log was **402 of the spec's 762 body lines**, its longest entry **2466 characters** — a single bullet nobody could read, in the section a person opens the file *for*.

## Layout — every page and every message

Everything GroveSpec writes for a person is **laid out in Markdown by section** — every Markdown artifact here, and every message a step says to the person: the step report, a question, a word mid-run. The reader finds each part by its label and reads it once; a wall of text is read by no one, however true each sentence in it is.

- **One section per point.** Each part opens with a heading or, where a heading is too loud — inside a question, a list item, under a `###` slot — a **bold label** opening its line.
- **Parallel items are a list.** Three or more things of one kind that each carry words of their own — nodes with their work, findings, options, steps — go one per line, never strung through a sentence: "SPEC-1: … SPEC-3: … SPEC-4: …" in one paragraph fails. Bare names may share a line (`SPEC-2 · SPEC-11`, an order as `SPEC-1 → SPEC-6`); a sub-point is a nested item.
- **A comparison is a table.** Items set against the same attributes — options × what each does × what it costs, nodes × what changes, before × after — at most four columns, cells short enough for a phone.
- **Bold is for what must not be missed** — the decision, the recommendation, a verdict, the deciding number. Labels aside, one or two per section — bold a whole paragraph and nothing stands out.
- **A paragraph makes one point**, in four sentences at most.
- **`code` for what is typed or matched literally** — a path, a command, an identifier, a value.
- **Plain Markdown only** — CommonMark and tables: no HTML, no nested tables. A host that does not render a field shows its source, and plain Markdown still reads there.

**What a parser reads keeps its shape; the layout works around it:**
- frontmatter, `tree.md`'s list, fenced packets, the gate records' YAML;
- the fixed `##` sections of a spec, the brief and conventions — a new part inside one is a `###` or a bold label, never another `##`;
- a ref record's numbered headings, however deep;
- a `(gap)` opening its item — a label goes after it, never before;
- `ref/index.md`'s one table;
- a Change-Log entry's one line — several things are several entries.



## specs/SPEC-N.md
YAML frontmatter + a title + a lede + fixed sections.

**frontmatter** — closed by a blank line and then `---` (see "How it reads when rendered"; every reader here tolerates the blank line, and `validate` asks for it).

| field | type | value |
|---|---|---|
| `id` | string | `SPEC-N` — immutable, same as the filename. New ids come from `grovespec id` (highest number that left a trace + 1: tree · files · gate records, plus convention subjects **and** spec-file paths, `TASK-N` ones included, across every reachable ref); **a retired id is never reused** — its commits would become the new node's cycle diff. Unreachable history (deleted branch, rewritten commit) is beyond any tool's reach; the command says so. In a git repository the result is also never below the shared issuance floor (*Shared worktree state*), so a number issued but not yet committed — by another worktree or an earlier call — is never issued again |
| `name` | string | node name — may change (rename) |
| `role` | enum | `skeleton` \| `feature` |
| `status` | enum | `planned` \| `in-progress` \| `built` — written by the runtime only (below) |
| `blocked_by` | list | `[SPEC-2, ...]`, `[]` if none — cross-tree nodes only: never the parent, never the node's own descendant (`validate` refuses one) |
| `refs` | list, optional for migration | the exact current ref coordinates assigned to this node — a numbered heading (`spec.md@5.4`) or a line range (`rules.md@L636-758`, for a document whose headings carry no numbers) — as one canonical flow list sorted by file, headings before ranges: `[rules.md@L636-758, spec.md@4, spec.md@5.4]`. Paths are relative to `paths.ref`; coordinates inside one spec may not duplicate or overlap (a heading and a range in one file may not read the same lines). `[]` means **intentionally no ref source**, never “unknown yet.” Every new planned spec and every brownfield-mapped spec writes this field; absence is accepted only through the legacy rule below. |
| `tdd` | bool | `true` \| `false` |
| `tdd_skip_reason` | string | required when `tdd: false` |
| `origin` | enum, optional | `mapped` — brownfield only: born `built` from existing code (code-to-tree), no package behind it. Absent on every node a package built from a plan. |

**Record status** (defined here once — skills point here, don't restate). A node is a living spec, not a work item: its status is a **record** for the bird's-eye view, written by the runtime from the packages and never by hand. The work itself is the package's (`## Work packages` below).
- `planned` — the spec exists, nothing built yet. A greenfield node is born `planned` (plan #0 lays the tree); `package drop` returns a never-built member here.
- `in-progress` — a member of an open package (`package start` writes it).
- `built` — the last package that touched it closed (`approve WP-N` writes it). A brownfield node is born `built` (`origin: mapped` — existing code, mapped by the survey).

A project written by v0.31.x or earlier moves onto this model once, between steps, with `grovespec migrate packages` (after `migrate issues`): `done` becomes `built` and `sketch` · `draft` · `approved` become `planned` (the status line only), each closed or dropped entry of the old `.grovespec/packages.yaml` becomes its package file (same id, `stage: main`, one work per node), each `followups` item of the old gate records becomes an issue (`Source: review — <record>`) and leaves its record, which stays as history, and the spent wait and candidate ledgers are removed. It refuses, writing nothing, while a node is mid-cycle (`implemented` · `reviewed` · `fixed`), a wait is live, a candidate is open, a legacy package is open, or a legacy backlog has unchecked items — finish each with the runtime that started it. Commit it on its own: `migrate: onto packages (GroveSpec v0.32.0)`.

**Drift** is not stored: `status` marks a node whose code moved outside the skills — the owner of a file `grovespec fresh` lists (uncommitted, or an out-of-band commit) — and the next plan aligns it.

**`refs` assignment and legacy resolution.** Its byte shape is strict: `refs:` begins at column 1, followed by one space and either `[]` or unquoted `file@number` tokens separated by comma + one space; tokens contain no `§` or surrounding whitespace and appear in canonical file/numeric-heading order. The field is structurally optional only so existing projects can cross the format boundary without a bulk rewrite. Runtime consumers resolve one authoritative assignment in this order:

1. Field present → use exactly its canonical coordinates; `refs: []` is explicit no-ref.
2. Field absent → derive only an adjacent citation tail shaped `ref/<file> §N` (optionally more coordinates joined by `·`), canonicalize the set, and call this `legacy-citations`. Intervening prose or punctuation ends the tail; a later `§N` on that line is not borrowed by the file mention.
3. Field absent, no citation, `origin: mapped` → legacy mapped no-ref.
4. Field absent, no citation, not mapped → refuse. A model may not guess which source the spec meant.

All non-empty assignments must still be current through `ref/index.md`. Empty source and empty clause roster are different states: `refs: []` has **no assigned source**; `refs: [spec.md@4]` whose logical candidates all begin `(gap)` has assigned scope whose behavior is deliberately undefined. The latter keeps its non-empty scope and source digest even though `clauses` is empty.

**`role` & decomposition** — `role` says whether the node has children:
- `skeleton` — has children (a container/dispatch holding sub-nodes); greenfield, its children are laid out in the tree by plan, thin, and detailed by the packages that build them.
- `feature` — a leaf: terminal behavior, no children.

`role` starts as a hypothesis (plan lays it) and is **confirmed by the package that builds the node**. A child the build shows is missing is added as a new planned node, and a change to the tree's shape re-runs the tree gate (`reopen tree decomposition`). The confirmed decomposition is recorded in the node's **Change Log**.

**title + lede** — between the frontmatter and `## Overview`, in this order: `# SPEC-N · <name>` (one `#`; id and name exactly as the frontmatter spells them — `validate` compares them, so a rename touches both), then one `>` blockquote line, ≤ `read.lede.max` characters, saying what this node is responsible for. The lede is the sentence a reader decides on; it is neither a copy of the Overview's opening nor a restatement of the machine fields.

**body sections** — this order, all `##`:
`Overview` · `Requirements` · `Contract` · `AC` · `Change Log`
- **A behavior is stated once.** `Overview` says what the node is for; `Requirements` say where each demand comes from and why; the `Contract` states the guarantee; an `AC` item names the check — the input and the observable result — without restating the guarantee in other words. The brief holds direction, scope and invariants, never one node's behavior. Every second statement is a second place a later change must find.
- `Contract`: states what a consumer can **observe and rely on** (takes·gives·guarantees — public names, boundary shapes, errors, ordering, observable atomicity), never the unobservable inside (algorithms · private structure · how a transaction is done); may carry **deferral markers** `[→ child/deferred: <what>]` for detail intentionally left to a child or to the build — correct delegation, not a gap. **A deferral points down only** — this node's own child or its own build. A value another node must define is an order inside one package, or `after:` between packages — never a sideways marker.
- `AC`: plain `- ` items, never ticked (an existing `[ ]`/`[x]` still reads). An AC item prefixed **`(gap)`** marks behavior *deliberately left undefined* (the spec/code is silent there): the build writes nothing for it, and the review leaves it out of the every-AC-has-a-test mapping. A gap the person must rule on is asked when it is found; a later package turns a gap into behavior.
- `Change Log`: holds **one line, the link to the node's Change Log file** — `- [changelog/SPEC-N.md](changelog/SPEC-N.md)`. The entries live in that file, `<paths.specs>/changelog/SPEC-N.md` (template `templates/changelog.md`): `# SPEC-N · Change Log`, then the entries — the id only, since the name lives here. They moved out in v0.28.0 because every step and every cold reviewer reads the spec whole, and the history had grown to 35–60% of it; `grovespec migrate changelog` moves an older project's sections once (the body verbatim, so a `Change Log:n` anchor names the same block before and after) — until then a section without the link is read first and the file after it (a step may start the file early; migrate joins the two in that order), and `validate` tells; once the section links its file, the file alone is the record and `validate` refuses an entry left beside the link. The link line is exactly `- [<text>](changelog/SPEC-N.md)` from a line's first column with nothing else on the line, not even a comment, standing alone (no line continues it), outside fences and indented code; the same text in a quote, a nested item, a code block or beside a comment is history. Everything else is what the anchors count — a fenced block is an entry. migrate takes out only the link lines, keeps every other line, and reads every node back before it writes: the same entries in the same order, every old line still there — or nothing is written.
  - An entry is `- YYYY-MM-DD — text` (ISO date). `text` = **what changed and why, in one plain sentence** a newcomer can follow — not a transcript of the review. One line per entry, ≤ `read.item.max` characters, no continuation lines and no round-by-round codes: the cycle's own account of itself already exists under `paths.review`.
  - **An entry records what a reader would ask about** — what the node does, its spec, its structure (a skeleton's decomposition), a divergence from its ref, a person's decision. A step that changed none of these writes nothing: its gate record and its commit already say it ran. (Measured: under the old per-node gates, a node whose code never moved gained six lines in one milestone — one per step — and one leaf reached 261 entries.) The package that changed a node writes one line naming it: `- YYYY-MM-DD — WP-N: <what changed, and why>`.
  - It is the running record a person reads to understand why the node is the way it is: the prose rule above applies to it as much as to the Contract.

**Node size — past the limit a node is split, not grown.** A node whose Contract holds more than `node.contract.max` top-level claims, or whose AC holds more than `node.ac.max` items (`.grovespec/schema`; items and paragraphs at no indent — a nested item is the fixture under one), has outgrown one spec: no reader holds it in one pass, and every gate pays for all of it each time. `validate` tells (a notice — never blocking); the step that next changes such a node — plan, the package that builds it, revise — proposes the split instead of adding lines: a leaf gains children that take the clauses they own, a skeleton hands its detail down to the children that build it. It is a structural change, so the person decides at the tree gate; a node kept whole stays on the notice.

## tree.md
2-space indented list. Items are `id` only. Indent depth = tree depth.
```
- SPEC-1
  - SPEC-2
```
The single source of truth for parent-child structure. (spec files don't record their parent.)
**It holds every node that has a spec file** — greenfield, that's the whole tree from plan #0 (the `planned` nodes too); a node's id and its spec file appear together. A tree-shape change re-runs the tree gate. `grovespec validate` requires every id here to have a spec file and vice-versa.

## brief.md
frontmatter `name`. Sections (`##`, fixed): `Direction` · `Scope` · `Risks`. Under `Risks`, an optional `### Invariants` list: the cross-module rules the risks imply, one checkable sentence each ("every balance change writes exactly one ledger row"), approved by the person. Every package review holds its diff against them (`reviewers.md` §Categories).

## conventions.md
Sections (`##`, fixed): `Glossary` · `Common Rules`. Under `Common Rules`, an optional `### Structure`: where code, tests, docs and specs, resources, scripts and deploy or packaging files go, how modules split and where shared code goes. Greenfield: taken from the structure profile's `## Structure` (config `profile` → `.grovespec/templates/profiles/<profile>.md`, the project's stack where the profile gives stack trees), with each difference the person asked for listed under *Deviations*. Brownfield: the layout the survey found, as it is.

## ref/ — the intent-record series
ref/ holds **frozen intent records** — plan #0's detailed spec, then one *dated* record per later planning pass (its new wants, deltas, and the confirmed disposition table). **Never edit an existing record**: a later record states *deltas only*, each naming what it supersedes ("this section replaces spec.md §4.1's X"). A wrong intent is a new record, not an edit — the series is the history of intent (the brief stays the current summary; Change Logs hold each node's history). A record's **samples** — what plan showed and the person approved (`grovespec-plan` explore §Show it) — sit in a folder named after it (`spec.md` → `spec/`), linked from the heading of the feature they show, and are frozen with it: a changed look is a later record's sample, never a replaced file.

## ref-index.md
Exactly one visible table. Fixed columns: `Topic | File | Location`. Tables inside HTML comments or Markdown fences are examples, not authority; two visible exact tables are ambiguous and fail closed. **The living catalog over the frozen series**: when a later record supersedes a section, the *index row* moves to the current record — records never change, the index does. spec `refs` assigns exact coordinates from that catalog to nodes; the package that builds a node reads its assignment, and the tree gate's seal (`pin tree`) proves each non-empty coordinate is still at/below one unambiguous current row. **Location is a coordinate**: a numbered heading (`4`, `§5.4`) or a line range (`L636-758`; `L636~L758` reads the same) — the Topic column carries the label. A prose Location (`Part 2 Article 8`) is no coordinate: no spec can cite that row, and `validate` names every such row. A Location beginning like one (a digit, `§`, `L` + digit) but malformed fails closed instead of disappearing.

## Issues — the backlog  (`<paths.issues>/ISSUE-N.md`, default `docs/issues/`)
One markdown file per item: a problem found and not fixed now (a survey's, a review's or a retro's), or a request the person put off. A kanban board's issue format, plus two sections of GroveSpec's own — in this order, each `##` heading followed by a blank line and its value:
- `# <title>` — one line, in `config.language`
- `## Status` — `Open` · `In Progress` · `Done` · `Closed` · `Promoted`. **Open** is the parked backlog.
- `## Description` — what is wrong or wanted, and where; no `#`/`##` line inside (the board would read it as a section)
- `## Severity` — `critical`: data lost or corrupted, a security hole or easy abuse, the documented main path crashes or is wrongly blocked · `high`: any other must-fix category (`reviewers.md` §Categories) left for later, among them one only a change outside the work closes · `medium` · `low`: everything else, by how much a user would notice. **Both `critical` and `high` need the category's ordinary condition** — a user doing what the docs say, in the environment the product states — and are filed only once the defender has ruled so (`reviewers.md` §The defender); a real defect without one is `medium`, a known limit. **It decides routing** — `next` sends only `critical` (and Source `request`) to plan; `high` waits for the person's pick and blocks every version until it is fixed (`grovespec-release`) — so the writer states it: `issue add` has no default.
- `## Type` — `bug` · `improvement`
- `## Linked Story` · `## Linked Epic` — empty until a plan promotes it
- `## Source` — `retro` · `review` · `survey` · `request` · `hand-edit` · `release`, optionally ` — <where>`. A package review names its package — `review — WP-N` — for what it found in its own diff, and the place (`review — <file>`) for a problem it saw outside it.
- `## Nodes` — the SPEC ids it touches, may be empty

**Created only by `grovespec issue add`** — it takes the next id (the issues dir and its history, never below what this repository issued — *Shared worktree state*), writes the file and never overwrites one. **Status is a plain edit** of the file, by a person, an agent or the board. An issue is never worked because it exists. Once every package is closed, `next` routes to `grovespec-plan` only what can open a milestone — an open issue at Severity `critical`, or one with Source `request` (the person put it off) — and ends with `NOTHING_TO_WORK` over the rest, naming the count; the person runs `grovespec-plan` when they want to pick from it. Plan asks — **promote** (Status `Promoted`, Linked Epic = the `WP-N` that takes it, Nodes filled) · **drop** (Status `Closed`, the reason added to the Description) · **hold** (stays `Open`). A plan that keeps parked work parked holds: `next` does not route to plan again until something it held is touched after that plan's commit: an issue that can open a milestone (added, edited, closed and reopened), a legacy backlog item, or — for a planned node in no package — any package file or that node's spec (a milestone ran, or a drop handed it back). Not in `.grovespec/schema`/`validate`. An older project's `findings.md` · `restructuring.md` · `requests.md` checklists are still counted until `grovespec migrate issues` turns each unchecked item into an issue and ticks the old line `- [x] … → ISSUE-N`.

## Interjected work — a request outside a GroveSpec step
While the milestone is open, a request to change the project that arrives outside a GroveSpec step — code or resources alike: art, copy and configuration are the product too — is asked once: **now, or next milestone?**
- **Now** lands at the nearest safe point, never inside a step: a step running in this checkout (`grovespec status` names it — the step mark) finishes first, and a package whose result seal is pending (pinned, not yet approved) is approved first — a commit in that window sends it back to review. Never stash, never pause a step half-way. The work is committed **on its own**; `fresh` records it, and the next plan reconciles it (that plan's commit closes it: `fresh` counts from the newest `plan #N:`). A fix that cannot wait that long is committed as `hotfix: …` instead, and its spec is aligned right after (`grovespec-revise` §C). A request that touches an open package's own files is folded into that package instead.
- **Next milestone** becomes an issue (`grovespec issue add --type improvement --severity medium --source request`, *Issues* above) — nothing is edited now.
- Uncommitted changes nobody can account for — GroveSpec commits at every step boundary, so they are not a step's — are asked about first: *commit these on their own first?*
- The routing hook says this at the first such edit, when no step is running here and a package is open. It cannot tell which session runs a step: with a step running in another session of the same checkout it stays quiet, and `grovespec status` is the check. (An interim rule until the host isolates sessions in worktrees.)

## The person's machine — whatever a step runs
Whatever a step runs — the project's tests (`grovespec test` included), the product itself, a measurement, a reviewer's experiment — runs on the person's machine. A run that drives its mouse, keyboard or windows, or changes its registry, system settings or services (Docker, WSL included), waits for their OK **every time**: say what it will touch and for how long, ask through the question tool (*A decision, not a stage*), and act within what you said once they agree — anything past that asks again. auto never gives this OK; a recommendation is not consent. Until the OK, run what leaves the machine alone and hold the rest out (a test filter, an ignore flag); a gate's test run is the whole suite, so it waits for the answer. When a defect can only be shown that way, ask — never skip it, never do it unasked.
- **A test that touches the machine is named in `conventions.md`** (which tests, what they touch, how to hold them out) by the step that writes it — that line is how a later run, in a fresh session, knows to ask.

Every run is also **bounded, owned and cleaned up** — whichever step starts it, a build's own check that a test bites included:
- **A copy for a mutation.** Breaking a line to watch a test go red happens in a temp copy of the project of your own, never in the shared checkout — other sessions and reviewers read that one.
- **Bounded.** Every process a run starts gets a time limit, and a memory limit where it can grow (a loop, a load, a mutated test), each with a means: the runtime's own (`DOTNET_GCHeapHardLimit`, `--max-old-space-size`), the container's (`docker run --memory`), or a job object.
- **Owned.** Touch only what you started — your copy, your processes and containers, your files. Stop or delete by the id you started (a PID, a container id), never by a name, a label or a wildcard: those match other sessions' processes too.
- **Cleaned up.** Before the step reports, stop what you started and delete your copy.

## Work packages — the only unit of work  (`<paths.packages>/WP-N.md`, default `docs/packages/`)
A **work package** is one file: the board's **Epic**, its works the **Stories**. Every change goes through one — a request, an issue picked from the backlog, a hand edit's alignment, a contract change's reach (`grovespec impact` names the nodes a plan pulls in). `grovespec package add <model> SPEC-…` allocates the id (never reused — like `ISSUE-N` and `SPEC-N`) and writes the skeleton; the plan fills the rest.

```
---
id: WP-3
stage: main                 # always main since 0.33.0 (intent · prototype · release · quality read as history)
status: planned             # planned | open | review | fix | closed | dropped — the runtime writes it
model: opus                 # the implementer model (a key of config packages:)
nodes: [SPEC-5, SPEC-6]     # the spec nodes this package builds or changes
after: [WP-2]               # packages that must be closed first (optional)
scope: human                # who took the start gate: human | machine — the runtime writes it
opened: 2026-12-15T09:00:00Z   # the runtime writes it
closed:                     # the runtime writes it
---
# <the goal in one line, as the person would say it>

## Goal
<what and why — from the request or the issues>

## Works
### W1 <work title>
- Status: Todo | In Progress | Review | Done
- Nodes: SPEC-5
- Issues: ISSUE-12
<what to do, and when it counts as done>
```

- **The runtime owns `status` · `scope` · `opened` · `closed`; the plan owns the rest.** A work's `Status` is edited by the package skill, the way an issue's is.
- **`package start WP-N [--human]`** is the start gate: refused while the tree gate is pending, while an `after` package is not closed, while a member sits in another open package, while a member's `blocked_by` names a node neither built nor in this package, or while another worktree holds a member — its claim on any package that names it, or a done mark on one not merged here (read under the shared lock the claim takes). It writes `open`, the scope and `opened`, and every member `in-progress`; its commit is `start WP-N: …` — the cycle counts from it. The members' contracts, drafted before any code (the package skill's behavior gate), are the cycle's first commits, one `SPEC-N: spec — …` per member.
- **`test WP-N`** records the run into the package's result record and moves `open` → `review` (the build is handed over). `review` · `fix` follow the record: open issues → fix, none → review.
- **The last `approve WP-N`** writes `closed` and every member `built`. **`package drop WP-N`** writes `dropped` and returns each member to where it stood right before the start: what its spec said in the parent of `start WP-N:` (at HEAD while the start is uncommitted) — `built` if built, else `planned`. A mapped origin or an earlier closed package is not that state: a node set back to `planned` since stays `planned`.
- **`grovespec next`** takes them in order: open packages before planned ones, by number — `next: WP-N start|build|review|fix → <skill>`. A planned package is picked only when the start gate would take it (one reading, shared with `check` and `status`): an outside blocker another package builds puts that package first; one no package builds stops `next`, naming the node. A package another worktree holds — by id, or through a member — is skipped with the holder named.

## Placeholders — a naming rule, not a list
A placeholder is a stand-in the product will replace: a file whose name holds `.placeholder.` (`hero.placeholder.png`) or that sits under a `placeholder/` directory, and a `PLACEHOLDER:` marker on a line of code or copy (`// PLACEHOLDER: final logo`). Its final spec — size, format, style — lives in the Contract of the node that uses it. `grovespec placeholders` counts them in the tracked files, so nothing keeps a list that could go stale. A service version ships none (`grovespec release add` refuses); a test version reports the count. Quality-up work replaces a placeholder with the final resource and drops the mark.

## Posting work and versions (0.33.0)
The workflow is init → [main ⇄ release]. **A work package is posted once**: after `approve WP-N`, `grovespec post WP-N` scans every commit the push would send for likely secrets (secret-looking file names and key patterns; a later deleting commit does not help — the push sends every commit), then pushes to config `publish.remote` · `publish.branch` — never forced, never anywhere else. With `publish.auto` off, or `publish.deploys` on (a push there deploys, and that is a version), it prints the command instead. Empty `publish.remote` or `publish.branch` → the work stays local.

**A version** is in-house, test or service, made by `grovespec-release` and recorded by `grovespec release add <inhouse|test|service> <name>` as `<paths.review>/release-<kind>-<N>.md`:
```
---
kind: service
name: "1.0.0"
anchor: <the commit the version is>
previous: <the anchor of the last version of this kind, '' for the first>
date: <ISO time>
---

<what was checked over which scope, and the limits it ships with>
```
A test or service version's security review answers `templates/security-checklist.md` item by item, with the profile's `## Security checks`, and the answers go into the body. The runtime refuses the record while a package is open, a must-fix issue (`critical` · `high`) is open, or — for a service version — a placeholder remains. `grovespec release last <kind>` prints the anchor a version's checks start from. A check that did not pass leaves `<paths.review>/release-<kind>-attempt.md` (`anchor:` and what it handed back) for the next attempt; the version's record replaces it.

## retro-N.md  (the milestone's closing record — appears when the first milestone closes)
`<paths.review>/retro-N.md`, written by `grovespec-retro` when every package is closed and SPEC- work landed since the last record (`grovespec retro` derives the owed-state and the milestone's numbers). Frontmatter: **`anchor: <commit sha>`** — the HEAD the retro's own commit lands on top of; SPEC- work after this anchor is what owes the *next* retro (the retro commit is not SPEC-shaped, so a closed retro never owes itself). Body in `config.language`: the measured numbers, the milestone's story in plain sentences, the findings table with dispositions, the lessons a next milestone should read. **Markdown on purpose, not a gate record**: it is prose for a person and vetoes nothing — its must-fix findings live as issues (`--source retro`, the surface plan already reads), so `validate`'s yaml record sweep never adopts it.

**The close run comes first** (`grovespec-retro` §2): `grovespec test milestone` writes `<paths.review>/milestone.test.log` — a header (`command` · `exit` · `when` · `commit`, the HEAD it ran on), a blank line, then the output; a log, not a yaml, for the same reason. `grovespec retro` names the next record only once that log shows a pass on HEAD, or when no suite is configured. A failed close run puts its fix in a package (`grovespec package add`) and commits as `retro #N: close run failed — …`; the record is written on the run that passes, and its commit carries the log.

## Shared worktree state — `<git-common-dir>/grovespec/state.json`
**Not a project artifact.** It lives in the git common directory every worktree of the repository shares (`.git/` in a plain checkout), is never committed, and only the runtime writes it — `grovespec id`, `grovespec claim`, `approve WP-N` when a package closes, and `approve tree --human` — under the short lock `<git-common-dir>/grovespec/lock/` (a second writer waits a few seconds; a lock still held after that is named by path, never reclaimed). JSON, one object:

| field | value |
|---|---|
| `version` | `1` — a runtime that reads another version refuses the file instead of guessing |
| `ids` | `{ "<project>": N }` — the highest id ever issued for the project at `<project>` (its path below the repository toplevel; `.` at the top). `grovespec id` issues `max(scan, N) + 1` and records it; `"<project>#issues"` is the same for `grovespec issue add` |
| `claims` | one entry per held target: `project` · `node` (`WP-N`, or `tree` for the tree-wide steps; a `SPEC-N` an older runtime left still reads) · `worktree` (the holder's toplevel path) · `branch` (`''` = detached HEAD) · `step` (`''` if none was given) · `since` (ISO-8601 UTC) · `nodes` (a package's members when it was claimed — another worktree's claim on a package naming any of them is refused; an older entry without it reads the package file of that id) · and, on a package that closed there, `done: { commit, at }` — a **done mark** instead of a claim |

A claim is live while its worktree is on `git worktree list` and not prunable; a lapsed one counts as released and is dropped at the next claim write. A done mark is not tied to its worktree: it holds for every worktree whose HEAD lacks `commit` while that commit is still reachable from a ref or a worktree, and it is dropped once the commit is reachable from nowhere (abandoned work) or in every live worktree (nothing left to protect), or when a person releases it. Unknown top-level keys survive a write. Deleting the file drops every claim and the floor — safe only once every issued id is committed. `uninstall` leaves it in place (other worktrees may still be using it); it is inert without a runtime.

## `status --json` — the status a program reads
`grovespec status --json` prints the same model `status` renders, as one JSON object (`protocol: grovespec-status/v2`) — what a dashboard reads instead of importing the runtime's modules. Top level:
- `stage` — the open package's stage, else the last closed one's (null before any)
- `treeGate` — null, or `kind` · `awaitingHuman` · `escalated`; `step` — the step running in this checkout (null between steps)
- `nodes[]` — `{ id, name, record: planned|in-progress|built, drift, package }` (`package`: the open package holding it, else the first planned one, else null)
- `packages[]` — `{ id, title, stage, status, model, nodes, after, works: [{ id, title, status }] }`
- `decisions[]` — what waits on a person: `{ kind: tree|start|escalation|ratify, id, text }`
- `problems` (package files that cannot be read) · `drift` (null, or why it could not be computed) · `retro` · `hotfixes` · `backlog` (issues and the legacy counts) · `planDue` (true exactly when `next` would answer plan — the same parked work, planned nodes in no package and fresh signals included, after any retro owed)
- `next` — `grovespec next`'s own answer (ask mode), so a program never re-derives the routing: `{ runnable, kind, target, step, skill, lines }` (+ `model` when the skill is `grovespec-package`). `kind` is `tree` · `align` · `package` · `retro` · `plan` when `runnable`, else `waiting` (a ruling only a person makes) · `blocked` (another worktree holds it, or a start waits on something) · `nothing` · `unreadable`; `target` is `WP-N`, `tree` or null; `step` is a package's `start` · `build` · `review` · `fix` · `approve` (the machine's — `skill` null); `lines` is exactly what `next` prints.

## config.yaml
Location: `.grovespec/config.yaml`. Keys: `version` (the format version — declared here, top-level, exactly once, in no other file; the whole contract is *The format version* at the top of this document), `language`, `paths` (`brief·tree·conventions·specs·ref·issues·packages·src·tests·review`, plus the legacy `findings·restructuring·requests` — only the locations are changeable; the structure is fixed). **Every path is relative, inside the project, and spelled as the filesystem spells it** (case included): absolute · drive-relative (`C:src`) · `..` escaping the project · the project root itself (`.`) are refused, because these paths are compared against git's own output and a spelling git never prints reads as "nothing to report" rather than as an error. `./x/`, `x//`, `a/../x` are accepted (one canonical form). Also: `publish` (`remote` · `branch` · `auto` · `deploys` — *Posting work and versions*), `verify` (`find_streak` · `max_rounds` · `scale` · optional `models` — the tree gate's cold check), `review` (`find_streak` · `plan_streak` · `max_rounds` · `scale` · `test` command — the fast per-unit tests every package's review runs · optional `models` — the package diff review) and `milestone` (`test` — the close run's command: the whole suite, slow integration tests included, run once per milestone by `grovespec test milestone`; empty or absent → `review.test`). `packages` (optional) maps each implementer model a plan may hand a work package to → its budget, the AC items one session of it covers (`opus: 120`); empty or absent → no packages. `find_streak` = how many consecutive no-new-must-fix waves end the find phase; `plan_streak` = how many consecutive clean cold reviews a fix plan needs before it is applied — init derives both from `disposition.rigor` (below), and a person may edit them. `models` (optional, either block, never written by init) maps a lens name — or `default` — to a host-accepted model id; **omit it and every reviewer inherits the session model** (the portable default). `disposition` (optional; init writes it from the setup interview) — `ask`: how often a product decision stops for the person, `decisions` (absent) · `details` · `auto` (*Three kinds of decision*); `found`: a problem found outside the target, `record` (absent — to the backlog, picked at a later plan) · `related` (fixed with the change when it sits in code the change touches) · `proactive` (fixed with the change when the change can carry it); `rigor`: `light` · `balanced` (absent) · `thorough`, read only by init, which derives the streaks from it. `profile` (optional) — the structure profile `conventions.md`'s `### Structure` is drawn from: `web-service` · `game` · `native-app` · `library` · `sdk` · `cli` — a greenfield recommendation that also carries the start questions plan #0 covers, its recommended order of work and the checks a service version adds; empty on brownfield and until greenfield plan #0 picks one. `validate` names a `disposition.*` or `profile` value outside these sets; an absent or empty one is fine. A configured id the host cannot select is an explicit stop, never a silent fallback to another model.

**Where a project may sit.** A repository may hold several GroveSpec projects side by side (a monorepo's `apps/a/` · `apps/b/` — each reads only its own commits); a project inside another project's tree (parent/child) is not supported — `validate` names it in a notice, and diff, the result seals and `fresh` may attribute commits between the two to the wrong project.

## Commits (the package diff boundary)

**A step does not commit an artifact that reads badly.** Before the commit, run `grovespec validate` and clear whatever it says under *hard to read rendered* about the files this step wrote — that check is the rendered-readability contract above, measured. It is cheapest here, while the step still has in mind what it was trying to say.

**Every step and every decision turn ends by committing what it wrote — whatever the outcome — and then `grovespec claim end`** (an approve or a release ends it too). A pass, an escalate stop and a decision all commit the same way. The step is not finished while its output sits only in the working tree, and an escalated record is exactly what the person's ruling will read. The table names the shapes; the skills' enumerations are examples, never fences:

| step | commit subject | why this shape |
|---|---|---|
| a package's build and fix — the members' spec, code and tests | **`SPEC-N: <what> — <summary>`** (`SPEC-N: fix <item> — …`) | the `SPEC-N: ` prefix is the **cycle-diff anchor**: these are the commits `diff WP-N` collects, and `fresh` · the hook · `files` attribute code by them; a `TASK-N:` commit from before 1.0 counts as the same node's |
| a package's gate commits | **`start WP-N: …`** (after `package start` — the cycle counts from it) · `review WP-N: …` (the hand-over, a review's verdict, its seal) · `fix WP-N: …` (record-only updates) · `approve WP-N: …` · `ratify WP-N: …` | one commit carries the package's gate state; the step name comes first so it never matches `^SPEC-N: ` |
| a tree-wide or non-package step | `plan #N: …` · `retro #N: …` · `init: …` · `revise: …` · the tree gate `verify tree: …` then `approve tree: …` · a one-off move to a newer shape `migrate: …` | none of these is a package's cycle |
| a **hotfix**, then its alignment (`grovespec-revise` §C) | **`hotfix: <what broke>`**, then **`align <sha7>: <summary>`** (`align <sha7> <sha7>: …` for several) | the hotfix is out-of-band on purpose: `fresh` lists it and `next` routes its alignment ahead of package work until an `align` commit names its sha — counted after the newest `plan #N:`, which reconciled what came before |

A step's commit carries **everything that step produced** — for a gate, its record under `paths.review`: the yaml plus **every round file of this cycle not yet in git**, and the test log. A gate whose evidence never enters git is a verdict whose subject is one clean-up away from gone. `validate` notices an untracked **passed** record yaml on every run; an escalated record and the round files ride on this rule alone.

A package's **cycle diff** — what *review* reads (`grovespec diff WP-N`) — is its members' `SPEC-N:` commits after its `start WP-N:` commit, from the parent of the oldest, plus uncommitted changes, limited to those commits' files. A `hotfix:` commit an `align` commit in that window tied to a member (by writing its spec or Change Log) joins it.

**The gate records, the issues and the package files are held out of that diff.** A *fix* commit rightly carries the round record it just updated — so `diff` excludes everything under `paths.review` (counted in the output, never named — a filename alone tells a cold reader which record to go open), `paths.issues` and `paths.packages`. That is why the paths obey one layout rule, which `validate` enforces (and every command refuses to run past): a GroveSpec-owned path (review · specs · tree · brief · conventions · ref · issues · packages) overlaps neither the product paths (src · tests — these may overlap each other) nor another owned path, only `paths.review` may live inside `.grovespec/`, in a subdirectory clear of the runtime's own files, and no owned path lives in git's or an agent host's directories (`.git` · `.claude` · `.agents` · `.codex` …). Every region GroveSpec owns is skipped by something, so an overlap would hide real code. Otherwise the next **cold** round opens the diff and reads the previous rounds' verdicts and dropped findings, and the blankness the method rests on is gone before it reads a line of code.

## Gate records
Two kinds of gate keep cold-review state at `paths.review` (default `.grovespec/review/`):
- `WP-N.review.yaml` — a package's result cycle (`target: WP-N`, `target_type: result`, `nodes: [SPEC-…]` — the package's members, as its file lists them), born by `grovespec test WP-N`. It has **no `followups`**: what a review records outside its must-fix list is an issue (`grovespec issue add --source review`).
- `tree.verify.yaml` — the tree gate (`target_type: tree`): `tree_evidence_mode: decomposition` for a new or changed structure or source assignment, `fidelity` for the initial brownfield survey, written when the cycle starts, before round 1.
- Node records from before the package gate (`TASK-N.verify.yaml` · `TASK-N.review.yaml`) stay as history and are never read as evidence.

Fields: `target`, `target_type` (`tree|result`), `level` (`skip|light|standard|full`), `find_streak` (consecutive no-new-must-fix waves that end find), `plan_streak` (consecutive clean plan reviews before a fix is applied), `max_rounds` (the budget of **find waves**; plan reviews and confirmations don't spend it), `round` (total spawned passes — it numbers the round files), `no_new_streak` (the live find counter), `phase` (`find|fix`), `current_item` + `item_phase` (`plan|confirm`) + `plan_clear_streak` (the fix phase's live position — a resumed session continues the same item at the same step), `status` (`in-progress|passed|escalated` — **`escalated` means a person must rule, for one of two reasons: find spent its `max_rounds` waves without closing, or the current item failed its cold confirmation twice in a row** (`current_item` names it); confirmed must-fix items otherwise are `in-progress` + `open_issues`, ordinary progress into the fix step, and `validate` refuses any other `escalated`), `approved_by` (`pending|human|machine`), the result seal `reviewed_commit` + `last_test`, the tree seal `tree_digest` + `source_scope_digest` + `tree_evidence_mode`/`tree_evidence_digest`, `strategies[]`, `found[]` (raw finds, classified at each wave boundary), `checks[]` (tree only: the D#/F# table with shown evidence and its basis), `rounds[]`, `open_issues[]`, `adjudications[]`. Template: `.grovespec/templates/review-state.yaml`; the mechanics are `reviewers.md` §The cycle.

**A round entry is the countable result, never the story**: `n` · `outcome` required, `phase` · `found` · `item` · a **one-line** `note` optional; the pass's reasoning lives in its own round file (`WP-N.review.round<n>.brief.md` · `.plan.md` · `.confirm.md`; the tree's `tree.round<n>.*`) and the note points at it. An entry is **flat** — every field on one line at the entry's own indent, `found` a one-line flow map. `validate` reads depth: a block scalar, a plain multi-line scalar and a nested mapping are each refused, as is any field the schema doesn't list. **Every list is block style** — one indented `- ` item per line; a flow list is refused (these records are read line by line, and flow style switched every per-item check off silently), `[]` for an empty list is fine.

**A quoted value is one line of strict YAML.** The free-text fields (`what` · `reason` · `note` · `shown` · …) quote documents and cite Windows paths, and grovespec's own readers strip a surrounding quote pair without interpreting escapes — so a malformed scalar fails only an outside consumer reading the record as real YAML. Inside `"…"` a literal backslash is `\\` and a literal quote `\"`; inside `'…'` a literal quote is doubled (`''`). A block scalar (`|`) is not the alternative — its indented body is exactly the depth the flat-entry rule refuses. `validate` names every spot strict YAML or grovespec's own line readers cannot read as a **notice, never a problem**. **Every spec frontmatter key and record top-level key appears once.** **A record is evidence only for what its filename names** — `validate` requires filename ↔ `target` ↔ `target_type` to agree, a package record's `nodes` to match its package, and flags an orphan record.

**The gate binding model.** A verdict must say *who decided it, which bytes it covers, and (for code) which run proved it* — each binding written **at the moment it becomes true**, by the runtime:
- **Run — `grovespec test WP-N`** runs `config.review.test` and writes `last_test` (`command` · `exit` · `when` · `commit` — the HEAD it ran on) into the record, the full output into `WP-N.test.log`; an open package moves to review. "The tests passed" is this record, not a session's reading of its scrollback.
- **Seal — `grovespec pin WP-N` at the cycle's pass** writes `reviewed_commit` (HEAD) and marks `approved_by: pending`. It refuses a record with open issues, and uncommitted project changes outside the package's gate state (its file, its members' specs and Change Logs, the review directory, the issues). **`pin tree`** writes `tree_digest` (the parsed structure), `source_scope_digest` (the current `ref/index.md` catalog, the source material and every node's `refs` assignment) and `tree_evidence_digest` over what the reviewers read under the record's mode — decomposition: the tree, the brief and every spec (on a built tree, id · name · Overview · `refs`); fidelity: the tree, every spec's id · name · Overview · Contract, the survey's issues and the src/tests bytes. **A completed seal is write-once per cycle**: an exact re-pin is read-only; changed evidence needs a fresh cycle.
- **Decide — `grovespec approve` writes no evidence.** It verifies the seal still covers the current input and only then decides. **`approve WP-N`**: HEAD may have moved only outside the reviewed project input, with no dirty bytes there; a machine approval also requires `last_test` with `exit: 0` bound the same way (`--human` replaces that test evidence, never the binding). It closes the package and writes its members `built`. **`approve tree --human`** recomputes all three tree seals; the tree gate is never machine-taken. All checks run before any write; an interrupted approval is finished by running it again.
- **Re-arm — `grovespec reopen tree decomposition|fidelity`** (a structural change): the tree record restarts as a fresh cycle, so a past `passed` never doubles as new evidence; it keeps `adjudications` and writes the mode before round 1. There is no node reopen: a node changes through a package.

**`approved_by` states.** `pending` = sealed, not yet taken — review takes a clean one in the same turn it sealed it, and `next` names `approve WP-N` for one left behind. `machine` = taken on the cold verdict alone — the verification result, kept apart from any person's decision; `status` and `validate` name every such package until `grovespec ratify WP-N…` stamps it `human`. `human` = a person looked (`approve --human`, or `ratify` after). The tree gate opens only on `human` (an absent field on a legacy tree record stays open).

**Evidence outside git.** A record that passed a gate but is not tracked is one clean-up away from gone; `validate` says so as a **notice, never a problem**, every run until it is added.

## The step report (what a skill says to the person)

Every step skill **opens and closes in the same shape**, so the person finds the same information in the same place on every run — a human gate only works if the report feeding it reads the same way the tenth time as the first. The headings are fixed English (like every header in this file); the prose between them is written in `config.language`, **warmly and in full sentences** (in the language's respectful-address register — the writing rules at the top of this file), for the same reader as the setup interview — someone who may not code. The artifact rules at the top of this file cut filler because artifacts are re-read; a report is spoken once to *orient a person*, so here the explanation is the payload — never compress it into a telegram line ("R2 pass, no issues" fails this format even when it's true). Full sentences are not a wall, either: the report is laid out like every page (*Layout*), and each item of a list is still a full sentence.

**Written so the reader has never read these docs.** This is the one place GroveSpec asks a person for something, and it is the place its vocabulary leaks hardest — the step has spent its whole run inside check codes, round numbers and lens names, and they come out sounding like words. They are not words to the reader. So:
- **Never a bare code.** `C4`, `R11`, `F-D`, `PASS`, `normal-use-bug` — none of these reach the person alone. Say what was found and what it means for them. The code is available in the record if they ask.
- **A GroveSpec term — or a word this project's spec coined (a node's name, a label the spec invented) — gets a plain gloss the first time it appears in that message** — "콜드 리뷰(이 코드를 쓰지 않은 검토자가 처음 보는 눈으로 다시 읽는 것)". The term keeps its established form (the naming rule at the top of this file); the gloss is what makes it land. Once glossed, use it plainly for the rest of the message.
- **The gate question is asked in the person's terms, about their thing** — what it now does, what it will not do, what they are agreeing to. "Is this the right decomposition?" is the *skill's* question; the person's is "이 구조로 지으면 원하시는 게 나오는지".
- The test: read your closing aloud to someone who has never heard of GroveSpec. Every sentence they would stop on is a sentence to rewrite.

**A decision, not a stage — what may stop for the person.** A step stops for the person only where a decision is genuinely theirs: **an ambiguous requirement** (the source or the person left it open — a name, a policy, a constraint, a question with no defensible default), **a product behavior or scope choice** (a `(gap)` ruling, a behavior a user will see — who may do it, what a refused one sees — even one the planning document already answers (never one the person answered — *An answer stands*), a planning disposition, the decomposition), or **accepting an unmet or unverifiable requirement** (a requirement the only fix would narrow or drop, a measurable target nothing can check). A gate that came out clean within the agreed requirements is **not** one: its verdict is recorded (`approved_by: machine` — the cold verdict, never the person's approval) and the flow goes on. Every ask has four parts — **the issue** (what is undecided, in one line) · **the options** · **each option's impact** · **the recommended one** with its one-line why — and always allows a free-form answer. Two asks carry no recommended one, because only the person can answer them: what to build next, and whether a sample the agent made shows what they mean. **Ask through the host's question tool whenever it has one** (`AskUserQuestion` · `request_user_input_async`): the host holds the session for the answer and the step goes on from it, while an ask left in the closing *Your turn* ends the turn — and any loop driving it. Only a host with no question tool, or one that refused the call in this session, asks there — a refusal remembered from another session (a note, a memory) is not one. **The question carries the decision**: write the four parts into the tool's question itself — the issue, what each option does and costs, the recommended one and why, and any list it approves (a disposition table, a tree delta, the packages a plan makes) — so a person who sees only the question can decide; the options get short labels. **Lay the question out** (*Layout*): the issue first, in bold, put as the question; then each part under its own bold label — the options and what each does and costs as a list or a table, the approved list one item per line or a table, the recommendation last. A question run as one paragraph fails however complete it is (filled example below). The question is the one field every host shows: an option's `preview` or description may never appear, and text written just before the call may be recorded as a folded thinking block the person never sees. Nothing the decision rests on lives only in an option's field or in the text before the call. **No issue, no ask**: "shall I record this as done?" over nothing to decide is a stage approval, and a stage approval is the rubber stamp this format exists to prevent. The verdicts (the gate records) and the person's decisions (`adjudications`, Change-Log lines, `ratify`) are kept apart — one never stands in for the other.

**Answered by picking, not typing.** A person should seldom have to write an answer: picking from good options is faster, and an option they had not thought of is part of what the ask gives them. So every decision is its own question, and its options are the concrete answers a reasonable person would weigh — the recommended one first, then real alternatives, each saying what it does — as many as the question tool holds. Free text is only the tool's *Other*, never an option like "change something — say what". A list put to the person (a disposition table, a package's behaviors, a tree) is never one approve-or-describe question: each item that could go another way is a question of its own, with its alternatives as options, and the list is the overview the first question carries. More questions than one call holds go in consecutive calls.

**Three kinds of decision — who decides.** The decisions above are *product* decisions; two other kinds sit beside them.
- **GroveSpec's own** — record format, which lane or step, review bookkeeping, the wording of a spec caveat: **never asked**. Decide, and record it (a Change-Log line or the gate record).
- **Product** — asked per config `disposition.ask` (absent = `decisions`): `decisions` asks only the real decisions above, **as requirements in the client's terms** — what the people using the product can do, see and get. How it is built (a framework, a schema step, a port, a retry policy) is not asked there: it is taken on the recommendation and recorded in the Change Log (`conventions.md` for a stack choice), and one whose consequence the client would feel is asked as that consequence ("may staff sign in with their company account in this version?"), never as the mechanism — a person who never used the library cannot answer it, and a vibe coder does not know what it means. **Nor is a smaller choice**, even one the planning document states: the form of something already decided — its wording, its place, a confirmation before it, where a link leads, what a screen opens on, an order — never what a user can do, learn or get; or an edge case the planning document never mentions, where every other option breaks what a spec already states or leaves the user at a dead end. What the planning document hands to this step to decide is never one, nor is a risky one (below). A smaller choice is taken on the recommendation, recorded, and listed in the overview the first question carries — one line each — so the person can overturn it before anything is built. `details` asks these too, and the technical ones; `auto` takes the recommended option, records what it took and why, and stops only where no option is defensible. An explicit *auto* in the invocation (`next auto`) is `auto` for that run. Decisions of one kind go into one ask, each with its own options and recommendation.
- **Risky** — deleting or overwriting data (keeping one of two copies deletes the other), security, anything irreversible, and an OK to touch the person's machine: **always asked**, whatever the disposition. So are the tree gate and plan's disposition table.

Every option list ends with **"delegate — let GroveSpec choose"**, except a risky decision, the tree gate, and the two asks with no recommendation. A delegated choice becomes GroveSpec's own: take the recommended option, say why in one line, record it. **A product decision taken on the recommendation** — by `auto`, delegated, or a smaller choice `decisions` does not ask — is recorded in one shape so the person can review them later: `decided on the recommendation: <the question> → <the option taken> (<why, one line>)`, as a Change Log entry of the node it shapes (in a package's work when no node does; in the dated intent record when a plan took it). The milestone's retro lists them for the person. A problem found outside the target is not a decision now — config `disposition.found` says where it goes (`record` (absent): an issue — `grovespec issue add --source <step>` — never fixed in place; `related`: fixed with the change when it sits in code the change already touches, the rest an issue; `proactive`: fixed with the change when the change can carry it, the rest an issue. The one ask is a defect only a contract change closes, below).

**The recommendation is the answer you would actually choose** — never the safe-looking one:
- **The person's planning document comes first.** Before recommending, look for the answer in what they wrote: the intent record (`ref/`, through `ref/index.md` — a spec they brought is kept there as written) and `brief.md`. What it says is the recommendation, with where it says so (`spec.md §4`); only what it leaves open is your judgment. It stays the person's decision: `auto` takes it, `decisions` and `details` still ask it — a person often wants to go another way than they first wrote — unless it records their own answer (*An answer stands*) or, under `decisions`, is a smaller choice (*Three kinds of decision*). Going against what it says is asked in every mode, `auto` included.
- Never recommend leaving a decision open, or skipping a check, because deciding is hard. Recommend *later* only with the reason it can't be decided now — what is missing, and when it arrives.
- When you can see for yourself — render the frame, run the case, read the code — look first, then recommend from what you saw (a run that touches the person's machine asks first — *The person's machine*).
- An estimate says it is one and what it rests on ("코드를 읽어 보면 …로 보입니다"); a reading is never stated as fact.
- Never recommend removing an existing feature; ask what it is for first.
- When the options shape the code or the tree (how to change a node, split · merge · move), each option's impact names what it costs now **and what it leaves behind** — a boundary that stays awkward, a node that nears its size limit, the next change landing on the same spot again. Recommend the option whose structure is right; recommend a cheaper one only with the reason the right one doesn't pay now (it reaches consumers for no present gain). When this is the second change to the same spot of a node, recommend the structural fix.
- One recommendation per decision — never several decisions under one.

Filled, a question reads like this (prose in the project's language; the options are short labels — `Build on it (recommended)` · `Hold WP-6` · `WP-5 first` — and anything else goes in the tool's *Other*):
```
**Build milestone 1 on this tree?**

**What changed since you approved the map**
- **New:** SPEC-23, the ledger writer — the one entry point that writes a balance row.
- **Changing:** the four nodes below.
- **Unchanged:** SPEC-2 · SPEC-11 · SPEC-15 · SPEC-20.

| node | what it does this milestone |
|---|---|
| SPEC-1 · the app | deploy settings and a Korean error page |
| SPEC-6 · balance | the balance from real ledger rows only |
| SPEC-14 · monthly run | catches up a missed 1st of the month |
| SPEC-22 · settlement | counts a partial refund by its net amount |

**Not this milestone:** the questions you put off, and 16 improvements recorded only.

**Packages, in order:** WP-4 (SPEC-1) → WP-5 (SPEC-23 · SPEC-6 · SPEC-22) → WP-6 (SPEC-14). WP-4 is the first result you can see.

**Options**
- **Build on it** — WP-4 starts.
- **Hold WP-6 for the next milestone** — this milestone ends a package sooner; a missed 1st of the month stays uncounted until then.
- **WP-5 first** — real balances come before the deploy settings and the error page.

**Recommended: build on it** — every change traces to a finding you confirmed in the plan, and nothing was added beyond them.
```

**Ask as soon as you know.** A decision you already know is the person's is asked in the step that finds it — never handed to a later step ("gap 3건은 리뷰에서 여쭙겠습니다"); one that first arises in a later step is asked there.

**An answer stands.** What the person picked in answer to a question — in a plan, at a gate, in an earlier package, a delegated one included — is decided: later steps build on it and never put it to them again, in any mode. It shows as one line of the overview the next question carries (what they chose, and when), and comes back as a question only when something they did not have when they answered bears on it — a measurement, a conflict the build found, a cost or a limit that turned out different — the question then opening with what is new. An answer that put the matter off (*next milestone*) is asked where it said. So each answer is written down as theirs, with its date, where it is recorded — the dated intent record, a Change-Log line (`the person, at <step>: …`), the issue — and only what they picked, never a detail filled in around it: a later step must tell an answer from text nobody put to them, which is still asked (*The recommendation*).

**A defect only a change outside the work closes is asked where it is found.** Whatever step finds it — a package's build, its review, its fix — a must-fix (`reviewers.md` §Categories) that the current package cannot close, because a node outside it says or does the wrong thing, becomes an issue at `--severity high` once the defender has ruled it must-fix (`reviewers.md` §The defender), and is named to the person on the spot: **in the next package, or next milestone?** Inside the package it is simply fixed — a member's spec is the package's to change. Recommend the next package when it is critical — data lost or corrupted, a security hole or easy abuse, or the documented main path crashes or is wrongly blocked; otherwise the next milestone. Never leave it as a Change-Log line or a line in a closing.

Fails this format, though every word is true — a *Result* reading `R2에서 C4가 PARTIAL로 남았고 normal-use-bug 하나가 open_issues에 있습니다.` Passes — `두 번째 검토에서 한 가지가 걸렸습니다. 목표를 세운 당일의 달성 여부를 세는 규칙이 스펙과 코드에서 서로 다르게 읽혀서, 지금 상태로는 스트릭 숫자가 하루 어긋날 수 있습니다.`

**Markdown headings, not label lines.** The anchor is a `##` heading and each slot a `###` heading — never `Result: …` run on as a label line, which buries the slots in one block of text. Inside a slot, *Layout* holds: lead with the point in a sentence or two, then the items — what was found, what changed, what waits — as a list or a table, never strung through one paragraph.

**Opening** — the first message when the skill starts:
```
## [grovespec <skill> <target>] starting

<what this step is for · what it is about to do on this target · what the person will have when it ends>
```
The paragraph is short (2–4 sentences) and in plain words — even if the person has seen it ten times.

**Closing** — the last message of the run: the anchor heading, then all four slot headings, this order, no slot ever dropped (an empty slot is information — write the sentence that says so):
```
## [grovespec <skill> <target>] done — <the outcome in half a line>

### Result
<what actually happened, with its evidence — rounds, tests, counts, decisions taken.>

### Open
<what this step leaves unresolved — open issues, parked findings, accepted gaps, unverified targets. "Nothing open" is a claim: say it only checked.>

### Your turn
<what now waits on the person — a decision in the four-part shape above (the issue · the options · each one's impact · the recommended one; left open here only on a host with no question tool), or the sentence that nothing does and what that means for the flow (a clean gate is recorded and passed through). A choice you made for them is offered back only as a question through the tool, never as "tell me if you want it otherwise" here — a loop has moved on before anyone reads it. A file path or command comes after the substance, never instead of it.>

### Next
<the next step and where to run it — including the new-session recommendation when the workflow calls for one.>
```
A run that ends without reaching its normal end (escalated · blocked · refused) closes the same way with **`stopped — <why>`** instead of `done`. The structure is what's fixed; the content must be **this run's facts** — every sentence checkable against what just happened, no stock reassurance.

Filled, it reads like this (prose in the project's language):
```
## [grovespec review WP-3] done — the daily totals are built, reviewed and clean; 14 of 14 tests pass

### Result
WP-3 builds the part that adds your records up per day and decides whether a goal was met. It is now built, and **all 14 of its tests pass**.

Reviewers who had not seen it being written read it twice over and raised nine concerns. **Three were real, and all three are fixed:**
- A record crossing midnight was counted on the wrong day.
- A goal set today reported a streak of one.
- An empty day returned nothing instead of zero minutes.

A fresh reading of just those fixes found nothing new.

### Open
Nothing is left open here. Of the other six concerns, two are worth a later look and are filed as backlog items; four were ruled out with reasons, kept with the review so they do not come back.

### Your turn
**Nothing here needs a decision from you.** The three problems were real and are fixed, and nothing the reviewers raised asks you to choose between behaviors or to accept a gap. So the package is recorded as passed by the review — not as approved by you — and closed.

### Next
**WP-4 — the weekly report screen** is the next package, and the loop goes there on its own. Best started in a fresh session, so the reviewers come to it without having watched it being written.
```
