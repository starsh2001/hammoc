## 11. Development Methodologies

Hammoc supports structured development methodologies that organize AI-driven work into agents, documents, and phased workflows. Three are supported today, and Hammoc bundles, installs, and visualizes all three: **BMAD-METHOD** (§11.1–§11.6), **GroveSpec** (§11.7), a tree-based methodology, and **WeaveDoc** (§11.8), a methodology built on a searchable store of atomic truths. A project holds at most one methodology at a time.

Hammoc provides first-class support for the [BMAD-METHOD](https://github.com/bmad-code-org/BMAD-METHOD) (Breakthrough Method for Agile AI-Driven Development).

### 11.1 What is BMAD-METHOD?

BMAD-METHOD is an open-source framework that structures AI-driven software development. It defines:

- **Agents** — Specialized AI roles organized by workflow phase
- **Documents** — PRD, Architecture spec, Frontend spec, Stories, QA plans, and supplementary docs (brainstorming, market research, competitor analysis, project brief)
- **Workflows** — Phase-based processes from research through implementation to completion

### 11.2 Setting Up BMad in a Project

Hammoc installs a methodology through a general **methodology picker**. BMad, GroveSpec, and WeaveDoc are all bundled today; BMad is listed first, so it is the default choice, and the same picker will carry any other methodology Hammoc ships later. A project can hold at most one methodology at a time.

**During project creation:**
1. In the **New Project** dialog, the **Methodology** dropdown defaults to the first installable methodology (BMad). Choose **None** to create a plain project with nothing installed
2. When a methodology is selected, pick its version from the dropdown below (defaults to latest). Registering a project through the API or a Hammoc MCP tool without naming a methodology installs nothing — only the dialog pre-selects BMad; pass the methodology explicitly to install one
3. The methodology's files are copied in automatically when the project is registered — for BMad the `.bmad-core` folder, the `.claude/commands` slash commands for Claude sessions, and a matching set of `.agents/skills/bmad-*` skill wrappers for Codex sessions; for GroveSpec and WeaveDoc the `.grovespec` / `.weavedoc` folder plus the same skills installed twice: `.claude/skills` for Claude sessions and `.agents/skills` for Codex sessions. If that install fails, the project is still created and a message names the error and the way to try again — **⋮ → Install methodology** on the project's card (below)
4. **Adding a directory that already follows a methodology** — the dialog detects it, pins the dropdown to that methodology, and hides the version selector. Nothing is installed and nothing is overwritten: the project is registered exactly as it stands, so bringing an existing BMad / GroveSpec / WeaveDoc repository into Hammoc never changes its methodology
5. **The home folder takes no methodology** — your home folder's `.claude/commands`, `.claude/skills` and `.agents/skills` are where Claude and Codex read your user-wide commands and skills, so a methodology installed there would show up in every project. Hammoc refuses it everywhere: the New Project dialog pins **None** and says why, registering the home folder (also through the API or the Hammoc MCP tools) installs nothing and reports the reason, and installing or switching to a methodology on a home-folder project is refused before any file is copied or moved. Switching to **None** stays available, so a methodology an earlier version installed there can be archived away (it is not removed automatically). A folder inside your home is not affected

**For existing projects:**
1. Open the project card's **kebab menu** (⋮) on the project list page
2. Click **"Install methodology"** (shown only for projects that do not have a methodology yet)
3. In the dialog, choose the methodology and version, then confirm
4. The methodology's files are copied into the project

**Switching a project's methodology:**

Because a project holds at most one methodology at a time, switching is done through a dedicated flow that safely moves the outgoing methodology's files out of the way instead of deleting them.

1. Open the project card's **kebab menu** (⋮) and click **"Switch methodology"**. It is shown for projects with an active methodology, and also for projects **without** one (when something is installable) — that second case is how you bring a previously-archived methodology back
2. Pick the target: another installable methodology, or **None (archive only)** to just remove the current one (the None option is hidden when the project already has no methodology)
3. The dialog opens on an **auto-tidy summary**: it names exactly which methodology-owned items will move to the archive (e.g. `.bmad-core` and the `.claude/commands/BMad` slash commands) and leaves everything else untouched — for most switches you just confirm, without auditing any file list. (When the project has no methodology, there is nothing to archive, so no plan is shown)
4. **Choose files myself** (optional) expands the full checkbox picker: the project's top-level items, plus the methodology's nested folders as their own rows. **Checked items stay in the project; unchecked items move to the archive** — adjust freely. Unchecking a parent folder carries its listed children along: their rows lock to "Archive" and count toward the move. Collapsing the list keeps your customized plan, and the summary restates the current plan honestly (never the default one)
5. If the target methodology was archived from this project before, its files are **restored**; otherwise a **fresh copy is installed** (pick a version). Confirm to apply

**When a project carries several methodologies at once:**

A project can end up with more than one methodology's files side by side — you kept the outgoing one while switching, you forced an install, or the repository already had two before you added it. Only one is ever active (the first in Hammoc's detection order: BMad, then GroveSpec, then WeaveDoc), and the rest simply sit on disk unused. Rather than showing you the winner and staying quiet about the others, Hammoc flags it: an amber line on the project card and a compact selector at the top of the project's Overview. The selector keeps the active methodology visible and its adjacent warning disclosure lists the detected methodologies. To tidy it up, use **Switch methodology** from the project card's kebab menu and archive the ones you no longer want — the warning clears as soon as a single methodology is left.

**Reversibility (no data loss):** archived files are never deleted — they are moved to `~/.hammoc/methodology-archive/{project}/{methodology}/`. Switching back to a previously-archived methodology restores those exact files, so a round trip (e.g. BMad → None → BMad) preserves your work byte-for-byte. After a switch, the chat slash-command palette reflects the newly active methodology, and if the project has a `CLAUDE.md`, its managed `## Methodology` section is updated to match (the file is never created just for this). An `AGENTS.md` (read by Codex) that already carries the same managed section is kept in sync too; Hammoc never adds the section there on its own.

**BMad on both engines:** Claude sessions use the native slash commands (`/BMad:agents:sm` and friends, §11.3). Codex has no slash-command grammar and never reads `.claude/commands`, so the bundle also installs one **skill wrapper per command** under `.agents/skills/bmad-*` — each carries the original BMAD-METHOD V4 command verbatim (upstream V4 is frozen, so the wrappers were generated once from the final command set; MIT-licensed, see `.bmad-core/LICENSE`). Each wrapper's description embeds its slash spelling as a literal, which makes the slash command itself the **engine-agnostic invocation**: on Claude it expands natively, on Codex the matching wrapper skill picks it up — so every launch surface that sends BMad commands (dashboard buttons, board story actions, document cards, favorites) works on either engine without rewriting anything. In a Codex session you can also just ask conversationally — "run the BMad sm agent". The BMad overview carries the same **Run engine** control as GroveSpec/WeaveDoc (§11.7): **Default engine** follows the chain, an explicit Claude/Codex pick pins every launch below it, and the pick is remembered per project **in this browser only**.

**Coexisting markers (dashboard picker):** a directory can physically carry more than one methodology's marker — for example a repo that develops one methodology while managing its own work with another. Detection still activates exactly one, but the others are never hidden: the project card shows an amber note, and the overview opens with a compact row of selectable methodology pills and a collapsed explanation. **Clicking a pill switches which dashboard the project shows, on the spot** — the pick is saved as the project's methodology override, and **no files are touched**. Cleaning the marker files up remains the Switch-methodology flow's job; the picker only changes what is displayed.

If Hammoc cannot check a methodology folder (for example because of permissions), the overview shows **Cannot read the methodology folder (check permissions)** instead of treating the project as having no methodology. Fix the folder permissions and reopen the project.

The `.bmad-core` folder contains agents, tasks, templates, workflows, and configuration files including `core-config.yaml`.

### 11.3 BMad Agents

Click the **Agent Button** (Users icon, in the chat bottom bar right of the model selector) to open the agent dropdown (Claude sessions only — a Codex session shows Codex's own controls there; ask for the agent in plain words instead, §11.2):

**Planning group:**

| Agent | Role |
|-------|------|
| **Analyst** | Brainstorming, market research, competitor analysis, project brief |
| **PM** (Product Manager) | Defines PRD with epics and stories |
| **UX Expert** | Creates frontend specifications |
| **Architect** | Designs system architecture (backend, frontend, full-stack) |

**Implementation group:**

| Agent | Role |
|-------|------|
| **SM** (Scrum Master) | Drafts stories, orchestrates development |
| **PO** (Product Owner) | Validates story drafts against PRD |
| **Dev** (Developer) | Implements features, applies QA fixes |
| **QA** | Reviews and validates implementation quality |

**Agent dropdown features:**
- **Categorized groups** — Planning, Implementation, Other (with section labels)
- **Active agent checkmark** — Blue check icon next to the currently active agent
- **Agent icon & description** — Emoji icon and hover tooltip with role description
- **Keyboard navigation** — Arrow Up/Down to move, Enter to select, Escape to close
- Selecting an agent in an empty session sends the agent command (e.g., `/BMad:agents:pm`) as the first prompt; in a session that already has messages, Hammoc opens a new session and sends it there (anything still running in the old session keeps going in the background)

### 11.4 Project Overview Dashboard

For BMad projects, the overview page displays additional sections above the standard project overview (see §5.5):

**QA gate parse warning** — If any QA gate file has formatting errors, a compact warning row shows the error count. Expand it to see the affected files.

**BMad read warning** — Anything the dashboard found but could not read or accept is listed in a second compact warning (**BMad files not read**) instead of turning the page into an error: a `core-config.yaml` value of the wrong type or pointing outside the project (including through a symbolic link), a folder or document that exists but cannot be read, a gate decision outside PASS/CONCERNS/FAIL/WAIVED, a `.bmad-core` folder with no `core-config.yaml`, or BMad chosen as the methodology in Project Settings while the project has no `.bmad-core` folder at all. The affected item shows as absent on the cards; expand the warning to see each path and why it was not read.

**BMad Summary:**
- Overall **completion percentage** with a progress bar
- **Done/total epics** and **done/total stories** counts
- Background refresh indicator

**Next Step Recommender:**
- Detects the current **workflow phase** (Pre-PRD, Pre-Architecture, Implementation, Completed)
- Shows context-aware **action buttons** (primary/secondary) that navigate to the right agent + task command
- Common navigation stays in the project tabs and header; the recommendation card contains methodology actions only.
- **Disabled during refresh** — While the background status revalidation is running, all recommendation buttons are disabled (dimmed) and a spinner with "Updating project status..." appears, preventing launches based on stale cached state
- **Paused stories** — stories whose Status is not one of Draft, Approved, In Progress, Review, or Done are listed in a collapsed notice; the workflow skips them until you set a standard status
- See §11.5 for phase details

**Dashboard buttons remember what they started** (here and on the GroveSpec and WeaveDoc dashboards, §11.7, §11.8). While a button's own run or conversation is still going, the button opens it instead of starting a second one (end a run on its runner screen to start a fresh one). If a conversation's turn ended but its step did not move, a warning asks you to open it and see why; **Stop tracking** frees the button for new work. Starting a next-step action while a loop runner is going asks **Start anyway?** first.

**Document Status Card:**
- Core documents: **PRD** and **Architecture** with exists/missing indicators
- Supplementary documents: Brainstorming, Market Research, Competitor Analysis, Project Brief, Frontend Spec, UI Architecture
- **Write required** badge for missing core documents; **Write recommended** for optional ones; the header shows how many required documents exist (e.g. 1/2 required)
- **Agent shortcut buttons** (→) to create missing documents with the appropriate agent
- **Sharded document support** — PRD and Architecture can be split into multiple files; expandable file tree view
- **Deliverables** section — Stories and QA files with counts and expandable file trees

**Epic Progress Card:**
- Each epic shows a **color-coded progress bar** that reflects completion level
- **Done/total** story count per epic, where the total is the larger of the PRD's planned count and the story files written
- Click to **expand** and see individual story statuses with color-coded badges
- Story file links to navigate directly to the story file
- Unwritten story count shown when planned > written

**Recent activity** — The shared Recent Sessions and Recent Issues sections follow the BMad content. They are available to all projects, independently of methodology (see §5.5).

### 11.5 Workflow Phases & Recommendations

The Next Step Recommender analyzes the project state and suggests actions based on four phases:

**Phase 1: Pre-PRD** (PRD does not exist)
- **Primary:** Create PRD → PM agent
- **Secondary:** Brainstorming, Market Research, Competitor Analysis, Project Brief → Analyst agent
- Once a Project Brief already exists, the **Brainstorming** suggestion is hidden — the recommender treats the Brief as the brainstorm output and stops nagging

**Phase 2: Pre-Architecture** (PRD exists, Architecture does not)
- **Primary:** Create Backend / Frontend / Full-stack Architecture → Architect agent
- **Secondary:** Create Frontend Spec → UX Expert agent (if not exists)

**Phase 3: Implementation** (both PRD and Architecture exist)

Recommendations follow reverse workflow order (finish what's closest to done first):

- **Priority 1:** QA Passed/Waived stories → Commit and mark Done, mark Done without committing, or re-request QA review → Dev/QA agent
- **Priority 2:** QA Failed/Concerns stories → the next step depends on whether the developer has already recorded a fix for the *current* gate:
  - Fix already applied for this gate → Request QA re-review → QA agent
  - Fix still needed → Apply QA fixes → Dev agent
  - State unknown (a story from before this tracking existed, an external BMad project, or a manually-edited gate) → **both** "Apply QA fixes" and "Request QA review" are offered (apply-fixes leading) so you choose
- **Priority 3:** Ready for Review stories (no QA gate) → Request QA review → QA agent
- **Priority 4:** In Progress stories → Continue development → Dev agent
- **Priority 5:** Approved stories → Start development (Dev), or re-validate with Validate & Fix Story / Validate Story → PO agent
- **Priority 6:** Draft stories → Validate & Fix Story / Validate Story → PO agent
- **Priority 7:** Create next story → SM agent (when no actionable stories)

**Phase 4: Completed** (all planned stories are Done)
- Brainstorm new features → Analyst agent
- Add new epic → PM agent
- Add story to existing epic → SM agent

**Loop iteration cap:** while the PRD or architecture is still missing, the loop card is disabled under **Finish the document phase first** — those documents are written in conversation from the recommendation cards. Once they exist, the **BMad auto loop** card below the next-step card runs `%bmad-auto` in a fresh session per iteration, up to a cap set per project in **Project Settings → BMad Settings** (default 100, 1–1000; above the core-config editor). The run button spawns the loop as a **script-runner instance** and opens its detail in the runner hub — an explicit Claude/Codex pick on the dashboard's Run engine control pins every iteration's session to that engine, and on **Default engine** the card writes the project's default engine (§13.17) into the generated script when you start the run, so the loop runs where single launches go; iterations never pause for permission prompts. The note under the button names the engine that will run, and the button stays disabled until that engine is known and available. A run still ends early when nothing is left to work on. The value lives in Hammoc's project settings, not in `core-config.yaml`.

### 11.6 Story Launcher (formerly Queue Templates from PRD)

Queue templates were retired with the Queue Runner (§9). In BMad projects, the Script Runner's **story launcher** picks stories extracted from the PRD and a saved script that declares a string parameter, then writes sequential driver code into the editor for you to review and run — see §17.6.

### 11.7 GroveSpec Dashboard

**GroveSpec** is a tree-based development methodology. Hammoc bundles it, so you can install it from the methodology picker (§11.2) exactly like BMad. Hammoc **detects** a GroveSpec project by its `.grovespec/` marker folder and renders a read-only dashboard on the overview page.

**Works on both engines** — the bundle is dual-harness (GroveSpec 0.10.0+): the same skills (eleven as of 0.18) install for Claude sessions (`.claude/skills/grovespec-*`) and for Codex sessions (`.agents/skills/grovespec-*`, Codex's project discovery root), byte-identical. The dashboard's recommendation buttons start sessions on the project's **default engine** (§13.17), and every launch prompt is a plain ask (`grovespec implement TASK-2`) both engines understand. A **Run engine** control at the top of the dashboard can pin every recommendation launch below it to Claude or Codex explicitly — **Default engine** follows the chain, an unavailable engine's option is disabled, and the pick is remembered per project **in this browser only** (it never changes the project's settings). The loop card follows the control's explicit pick too — its runs execute as script-runner instances, and a Claude/Codex pick pins every iteration's session; on **Default engine** the loop uses the project's default engine, written into the generated script the moment you start it — the card and the auto confirmation state the engine that will run.

**Loop iteration cap:** the loop card's two runners — ask and auto — repeat `grovespec next` up to the same cap, set per project in **Project Settings → GroveSpec Settings** (default 100, 1–1000). Both runners spawn the loop as a **script-runner instance** and open its detail in the runner hub — iterations run on the Run engine control's explicit pick (Default = the project's default engine, fixed when the run starts) and never pause for permission prompts. A run still ends early when nothing is left to work on. The setting lives in Hammoc's project settings, not in GroveSpec's own files.

**Read-only by design:** the dashboard only **observes** the project's GroveSpec artifacts, lets you **navigate to files**, and **launches sessions**. It never edits GroveSpec artifacts — that stays with the GroveSpec skill commands. Recommendation buttons start a fresh session that runs the appropriate `grovespec` skill command.

For a detected GroveSpec project, the overview page shows these sections above the standard project overview (see §5.5):

**Summary:**
- **Task completion percentage** (done nodes / total nodes). Recheck candidates keep their existing `done` state, so 100% task completion can coexist with an outstanding change-impact check; a separate warning names that remaining work
- **7-state distribution bar** across the node lifecycle (sketch → draft → approved → implemented → reviewed → fixed → done) with a dot legend
- **greenfield / brownfield** indicator (brownfield when the tree carries nodes surveyed from existing code — the `origin: mapped` marker)
- **Task tree** approval pill (approved / awaiting approval / in review / escalated / pending) — hover it for a one-line explanation of the checkpoint — and the node count. A verification cycle that passed but has not been approved by a person shows as **awaiting approval**, not approved: GroveSpec seals a clean pass first and a human decision is what opens the tree gate
- **Milestone** pill — the milestone in progress (**Milestone N**, one past the newest retrospective record), or **Milestone N closed** once every node is done and its retrospective has landed

**Next Step Card:**
- Detects the current **phase** (Init, Plan, Task tree verification, Build, Change impact recheck, Waiting for origin completion, Scheduling needs attention, Milestone retrospective, Retro state needs attention, Build complete, Task tree unreadable). If the tree file cannot be read, the card offers a diagnostic conversation (**Check the unreadable task tree**) instead of init or any workflow step
- **Actionable node recommendations** — each button names the skill command and target node (e.g. `grovespec implement → TASK-2`)
- A collapsed **attention list** contains blocked nodes (waiting on unfinished dependencies), gates that passed while their record still lists open issues (no mode approves past them — clear the issues first), and escalated review cycles
- A gate that passed cleanly is **not** a wait: since GroveSpec 0.18 there is nothing for a person to decide there, so the card recommends **grovespec approve → TASK-N** and both loop modes take it, recorded as `approved_by: machine` until someone ratifies it
- Common navigation stays in the project tabs and header; the recommendation card contains methodology actions only.

**Change-impact rechecks:** when a completed task's contract changes, GroveSpec can record its dependents as candidates in `.grovespec/candidates.yaml`. The dashboard shows each open candidate's task, change-origin task, reason, and whether the origin is still in progress or the candidate is ready to check. The file-path link opens the original ledger in the global file editor. Candidates retain their completion state; the recheck skill judges the impact, and only affected work is reopened.

| Candidate state | Dashboard behavior |
|---|---|
| No ledger (`absent`) | No candidate notice; ordinary recommendations continue |
| No open entries (`empty`) | No outstanding recheck notice; closed entries may remain in the ledger |
| Origin still in progress (`waiting`) | Shows the candidate and its origin. Other runnable work, including work on the origin, can continue; waiting candidates alone do not freeze the build |
| Origin complete (`armed`) | Recommends one **grovespec recheck** step for the entire ready set; Ask and Auto can both drive it |
| Unreadable ledger (`broken`) | Shows the diagnostic and original-file link, offers a diagnostic conversation, and blocks node-work loops until the records can be read again |

**Milestones and retrospectives:** a milestone runs from a plan until every node is done and a retrospective closes it — however long that takes; it is not a time box — and each closed milestone leaves a `retro-N.md` record in the review folder. (A *round* is something else: one pass of a node's cold review, shown as round / max in the node detail.) When every node is done and task work has been committed since the last record, the dashboard recommends **grovespec retro** before any follow-up plan — the same order as `grovespec next` — and both loop modes can drive it. Whether a retrospective is owed is read from git history only in that all-done state; if it cannot be determined (for example a record without a readable anchor), the card shows the diagnostic and offers a diagnostic conversation instead of a plan.

**Scheduling order:** an unopened task-tree gate comes first. Once it opens, an unreadable wait ledger blocks scheduling before an unreadable candidate ledger; ready rechecks come before ordinary node work and an all-done/backlog planning recommendation. A tree gate awaiting a person's approval blocks both Ask and Auto, even if another node has a clean gate the loop could otherwise take. Ask and Auto run on exactly the same states: both stop only at decisions that are a person's (the tree gate, escalations, a passed gate whose record still lists issues), and Auto additionally takes in-step decisions that carry a recommended option. Auto's confirmation dialog names the clean gates the loop will record as machine approvals; when a ready recheck coexists with them, it explains that recheck comes first.

**Live updates and failed refreshes:** while the GroveSpec overview tab is visible, Hammoc checks its status again five seconds after the previous request finishes. This catches the first creation of the candidate ledger, external changes, and saves in Hammoc's editor. Background polling pauses while the tab is hidden and refreshes immediately when it becomes visible; runner changes and reconnection also trigger refreshes. Recommendation launches and both loop modes wait while a refresh is in progress. If it fails, the last readable snapshot stays visible with a stale-state notice, but launches remain disabled until a refresh succeeds. An already-open Auto confirmation stays open during refreshes, with its confirmation button disabled and the reason shown.

**Task Tree Card:**
- The decomposition tree in two views: a **Tree view** (indented full tree, desktop default) and a **Focus view** (one node + its children + an ancestor breadcrumb, mobile default). Deep trees stay usable on narrow screens because depth becomes drill-in navigation instead of horizontal scrolling
- Each node row shows a status dot, role icon, name, id, a file button to open the backing `tasks/TASK-N.md`, an unresolved-dependency chip, and a 7-state status pill
- Clicking a row drills into the Focus view; the **node detail** below shows the node's **Contract**, **AC** checklist, and **Change Log** (read on demand from the task file — since GroveSpec 0.28.0 a node's history lives in its own file, `changelog/TASK-N.md` beside the task file, and the detail reads it from there), plus its **review cycles** (round / max, status). Under a code-review cycle, **Review evidence** shows who decided (human, machine verdict not yet ratified, or awaiting), the reviewed commit, and a link to the review record; **Show evidence** reads git on demand — the commits recorded under the task, whether this task's files changed since the review, and the test-run record. It states recorded facts only and never calls a review valid or void

**Spec Documents Card:**
- The three core documents — **brief**, **conventions**, **tree** — with exists/missing indicators and open-file links
- The frozen **ref/** directory, the **tasks/** node count, brownfield **backlog** documents (shown only when present), the count of **review cycles in progress**, and the **milestone records** — one open-file link per `retro-N.md` (shown once the first milestone has closed)

**Partial-parse warning:** because the dashboard reads on-disk artifacts, a malformed artifact never breaks the whole page — a compact warning below the summary expands to list the affected files (e.g. a broken frontmatter block, or a task file not listed in the tree) while the rest of the dashboard renders normally. A node status outside the 7-state lifecycle is **not** an error: GroveSpec's format contract allows a later release to add states, so the dashboard shows it as a gray "unknown" pill and simply leaves it out of the distribution bar.

**Format version gate:** this dashboard reads GroveSpec **format 1** — the `version:` declared at the top of `.grovespec/config.yaml`. For a project declaring a different format it shows a "format version mismatch" notice and **does not read the contents at all** — so a foreign-format project never looks like an empty or broken one; migrate the project or update Hammoc, then reload. A config declaring `version:` twice is refused the same way (the boundary is ambiguous), and a config with no `version:` line at all — an install from before GroveSpec versioned its format — still renders normally as format 1, with a small note suggesting you add `version: 1`.

### 11.8 WeaveDoc Dashboard

**WeaveDoc** is a methodology built around a *mine* — a store of atomic **truths**, each carrying the verbatim source text it was drawn from. Documents are then written only from truths the mine already holds. As with GroveSpec, Hammoc bundles WeaveDoc, so you can install it from the methodology picker (§11.2); Hammoc **detects** a WeaveDoc project by its `.weavedoc/` marker folder and renders a read-only dashboard on the overview page.

**Works on both engines** — the bundle is dual-harness (WeaveDoc 0.7.0+): the same ten skills install for Claude sessions (`.claude/skills/weavedoc-*`) and for Codex sessions (`.agents/skills/weavedoc-*`), byte-identical, and dashboard buttons start sessions on the project's **default engine** (§13.17) with plain-ask prompts both engines understand. A **Run engine** control at the top of the dashboard can pin every launch below it to Claude or Codex explicitly — **Default engine** follows the chain, an unavailable engine's option is disabled, and the pick is remembered per project **in this browser only**. One Codex-side requirement comes from WeaveDoc itself: its enforcement hooks run only in a **trusted project**, and Codex asks for a one-time `/hooks` review — run `weavedoc init` once in a Codex session and follow its instructions. You can trust the project and approve those hooks in Hammoc too, under Project settings › Harness workbench › Hooks, Codex side (§12.7).

**Read-only by design:** the dashboard only **observes** the mine, lets you **navigate to files**, and **launches sessions**. It never edits an artifact — including the verbatim source text inside a truth card. Ruling on conflicts, verifying cards against their sources, and writing documents all stay with the WeaveDoc skill commands, which the offer buttons start in a fresh session.

**Schema version gate:** this dashboard reads **schema v3** mines only. For an older mine it shows a "migration required" notice naming the **pinned bridge runtimes** to migrate with (the current runtime carries no in-place migrator), and **does not read the contents at all** — so an unmigrated mine never looks like an empty one. Migration itself happens outside Hammoc, with those pinned runtimes.

Right after you install WeaveDoc there is no mine yet — `project.md` and `.weavedoc/config.yaml` are both absent. The dashboard reads that as **not initialized** rather than as a version problem: no version banner appears, and the offer card shows a single **Initialize with init** button that starts a `weavedoc init` session. Once init has written the two files, the dashboard switches to the normal cards. Only one of the two files missing is still reported as an unreadable version.

For a detected WeaveDoc project, the overview page shows these cards above the standard project overview (see §5.5):

**Materials come first (WeaveDoc 0.11.0+).** Since 0.11.0 a material can answer from its own lines — its frontmatter `answer_basis: fragments` — and truth cards are made only for the facts a document or a correction needs. So the dashboard is built around the materials: a mine whose materials answer from their own lines is complete with zero truths, and what a selective extraction left out is not counted as unfinished work. A material without `answer_basis` (every material written before 0.11.0) keeps answering only through its truths. A few answers need WeaveDoc's own fragment cutting — which rulings are still in force, whether documents owe a propagation, a search over the materials' lines, a material's fragments — so the dashboard asks **the WeaveDoc runtime bundled with Hammoc** for them, never the copy inside the project, and never runs an embedding command the project configures.

**Summary:**
- **Materials and truths** — the two counts side by side. Under them: what the materials answer with (*answers from source* · *truths only*), their conversion check with its states kept apart (*verified* · *unverified* · *verification failed* · *source changed* — the converted copy changed after it was verified · *legacy record*), and how many originals still wait in the inbox
- **Truth verification** — a stacked color bar showing currently verified, needs re-verification, legacy verification, not passed, and no verification record. The legend gives counts and percentages, including zero-count states. Files that could not be parsed remain in the total as an explicit unclassified share. With no truths, it says so — and for materials that answer from their own lines, that zero is normal
- **Secondary counts** below the legend — tags, materials with a selective extraction record, and full-text artifacts. The full-text count opens the Mine Browser with its full-text lens
- A **conflict gate** pill with three states: **0 recorded open conflicts** (never "no conflicts" — only a conflict someone recorded can be counted), recorded open conflicts that block finalization, or **unknown** when the machine state file could not be read

**Human Turn Notice** — what the ledgers say is waiting on *you*, not on the machine: open conflicts, the human queue (split by who is allowed to rule: you only / human recommended / machine may rule / no ownership tag), unconfirmed changes since the last confirmation, open questions, gaps, **rulings to re-anchor** (a ruling whose quoted span changed, so its section answers nothing until you rebind or release it), **corrections whose scope is unclear** (a `corrects:` that matches no single section of a material answering from its own lines), and stale documents. The notice is collapsed by default and omitted when nothing needs attention. Expand it to use the links to each detail section — the re-anchor and unclear-scope rows open the materials they name in the Materials card, whose detail says why each one waits. When those two read **unknown** (the bundled runtime could not say which rulings are in force), they open the partial-parse warning instead, whose diagnostic says why. Full-text counts stay in the summary card.

**Offers Card** — "what you can do now". These are suggestions, not instructions: a phase badge (not initialized → empty mine → materials in, truths not yet extracted → mine built → documenting) and the WeaveDoc skill commands that make sense at this point. Clicking one starts that command in a new session. While a conflict is open, ruling on it is the highlighted first offer (it launches `map`, whose flow lays the candidates before you) — an open conflict is the one thing that blocks shipping. The phase's own next step stays listed below it. Further offers appear only with work behind them: gathering the originals waiting in the inbox, `map` for materials that still owe extraction — or, titled **Propagate with map**, for an owed propagation — and verification, which counts unverified cards and material conversions separately.

**Mine search** — one search over the truths and the materials' own lines. Truths are listed first as the canonical current, then the matching fragments of the materials, each labeled with what it may do now: **may answer**, or why not (a truths-only material, a section another material corrected, a span a ruling displaced, a ruling to re-anchor, a note that is context only). A fragment also carries its material's labels — machine-fetched research, a conversation's speakers, the material's own date, a conversion not yet verified — because an answer that leans on it must say them. Two states stop it short of an answer: while the rulings in `truths/verify.md` cannot be read whole, no fragment answers (a ruling may set one aside), and a conflict ledger it cannot read stops the search itself (open conflicts would be unknown). It runs when you press Enter, is lexical only, and "nothing found" is said as what it is — this search found nothing, which does not prove the mine lacks it.

**Materials** — one row per original with four chips: **search readiness** (searchable · searchable but not yet ratified · withheld because retracted; originals still in the inbox are listed as *awaiting conversion*), **answer basis** (*answers from source* / *truths only*), **truths curated** (full extraction · selected · exempted · *no truths — answers from source* · *extraction owed*, the last only for truths-only materials) and **conversion check**. Opening a row walks the material through the mine: the **original** (the `source.*` files, where it came from, its intake declaration), the **converted copy**, its **search fragments** — computed from the converted copy right now, the same cut a search makes; no file records a "fragmented" state; **Recompute** cuts it again, also after a timeout, an error or a refusal — and the **linked truths** with the extraction record in map's own words. A file button opens the converted copy; a fragment's button opens it at that line. A comparison against the generated index stays at the top of the card.

**Data Mine Browser** — search across the truths, **including the verbatim body**, not just the one-line claim. Filter by source material, by tag, and by one of five lenses (all / full-text / re-verify first / unverified / conflict-involved). Expanding a row shows the source text **with its line breaks intact**, and a search match is highlighted inside it. A file button opens the truth file.

**Documents and Open Items:**
- **Documents** — each document's status, a **needs-review (drift)** marker when a truth it cites has since changed, and, while a document is stale, the **re-review reason** propagation wrote (a document reviewed back to done keeps the line in its plan, but it is history then and is not shown). When materials changed since the last propagation, an **owed propagation** note lists the documents it would mark for re-review
- **Open items** — the five things a person has to rule on, in collapsible sections: conflicts, human queue, unconfirmed delta, questions, gaps. A project whose WeaveDoc runtime is 0.9.0 or later has four: its verify no longer asks you to confirm changelog changes, so neither this card nor the Human Turn Notice counts an unconfirmed delta. A verify file that only records rulings made before any verify ran reads as **no verification yet**

**Partial-parse warning:** because the dashboard reads on-disk artifacts, one broken artifact never breaks the whole page — a collapsed warning shows the error count; expand it for affected files and each one's diagnostic sentence while the rest renders normally. In particular, when the machine state file cannot be read, open conflicts are reported as **unknown rather than zero** — the dashboard does not claim a safety it could not verify.
