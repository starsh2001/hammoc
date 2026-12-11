## 10. Project Board

Visual task and issue management for your projects. The board displays three card types: Issues, Stories, and Epics.

### 10.1 Kanban Board

The default view is a scrollable Kanban board:

- **Columns** represent statuses — each with a colored top border, label, and item count badge
- **Cards** display issues, stories, and epics with type badges: **[I]** (amber), **[S]** (blue), **[E]** (purple)
- **Horizontal scroll** — overflow columns peek from the edge. On desktop, vertical mouse wheel scrolling in empty column areas is automatically converted to horizontal scroll. The **−/+** stepper sets how many columns fit on screen (2–10, this device only)
- **Sort mode** (toolbar) — **Newest first** (default), **Oldest first**, **By priority** (Critical → Low, then newest), or **Custom**. In Custom, drag cards up and down within a column on the desktop Kanban to arrange them; the arrangement is saved with the project and shared across devices, and cards created later appear at the top. The sort mode you pick is remembered in this browser
- Cards never move between columns by dragging — status changes come from the card **context menu** (⋮) actions (§10.7)
- Columns are fully customizable (see §10.11)
- **Banners** — If older issue files lack an `ISSUE-N` id, an amber banner offers **Migrate** to renumber them. If the project's stories cannot be read (e.g. a broken `.bmad-core/core-config.yaml`), an amber notice says so and the board shows issues only

### 10.2 List View

Switch to an accordion-style list view:

- Items grouped by status column with chevron toggle
- **Item count** displayed next to each group header
- Only **non-empty columns** are shown (empty ones are hidden)
- On mobile, the last column auto-collapses to save space
- Compact card layout for browsing many items at once

### 10.3 Creating Issues

Click **Add Issue** (a **+** icon on mobile) to create:

| Field | Details |
|-------|---------|
| **Title** | Required, max 200 characters |
| **Description** | Optional, supports markdown |
| **Type** | Optional: Bug, Improvement |
| **Severity** | Optional: Low, Medium, High, Critical |
| **Attachments** | Optional — drag-and-drop, click to browse, or paste from clipboard |

Status is automatically set to **Open** (not a user-editable field). Each issue is assigned a sequential ID in the **ISSUE-N** format (e.g., ISSUE-1, ISSUE-2) automatically.

### 10.4 Editing Issues

Click the context menu (⋮) → **Edit** on any issue card:

- Same fields as the create dialog (title, description, type, severity)
- **Existing attachments** are shown with a delete button to remove each one
- **Add new attachments** via drag-and-drop, click, or paste

### 10.5 Issue Types

- **Bug** — Something is broken and needs fixing
- **Improvement** — Enhancement to existing functionality

### 10.6 Severity Levels

Severity badges are color-coded on cards:

- **Critical** — Red badge, urgent, needs immediate attention
- **High** — Orange badge, important, prioritize soon
- **Medium** — Yellow badge, should be addressed in normal workflow
- **Low** — Gray badge, minor issue, no urgency

### 10.7 Status Workflow

Items follow this lifecycle. Issues and stories use overlapping but distinct subsets of these statuses:

**Issue statuses:**
```
Open → In Progress → Ready for Done → Done → Closed
                                               ↓
                                           Promoted
```

**Story statuses (with QA gate):**
```
Draft → Approved → In Progress → Ready for Review → Done
                                       ↓
                              ┌────────┴────────┐
                          QA Passed          QA Failed
                          QA Waived          QA Concerns
                              ↓                  ↓
                        Ready for Done     QA Fixed → (re-review)
```

**QA gate badges** — When a story reaches "Ready for Review", the QA gate result determines the compound badge:
- **QA Passed** — Quality review passed
- **QA Waived** — Quality review waived/skipped
- **QA Failed** — Quality review failed, fixes needed
- **QA Concerns** — Quality review raised concerns
- **QA Fixed** — The developer has recorded a fix for the current gate; ready for re-review

Not all statuses are required. Statuses change through the card menu's actions (Close, Re-Open, Complete Issue, and the session-starting actions) and through the agents those sessions run; there is no free status picker. **Promoted** indicates an issue that has been escalated to a story or epic.

### 10.8 File Attachments

Attach image files to issues:

- Up to **10 files** per issue
- Maximum **10MB** per file
- Supported formats: PNG, JPEG, GIF, WebP
- Upload methods: **drag-and-drop** onto the attachment zone, **click** to browse, or **paste** from clipboard
- Attachments are managed in the issue create/edit dialogs — they are not shown inline on board cards
- Preview thumbnails are shown in a grid with a remove button (×) for each

### 10.9 Card Context Menu

Click the **⋮** button on any card to open the context menu. Actions vary by card type:

**Run engine:** a **Run engine** control sits just below the board toolbar — **Default engine**, **Claude**, or **Codex**, with a *This device only* badge. Every menu action that starts a session (Quick Action, Resume Development, Promote, Commit & Complete Issue, every story workflow action, Create Next Story) runs on the engine picked there. It is the same per-project pick as the methodology dashboard's Run engine control (§11) — change it on either screen and the other follows. **Default engine** sends no engine, so the session follows your default (project override → global setting → Claude; see §13.17); **Claude** / **Codex** pin the engine explicitly and win over that chain. An unavailable engine's option is disabled with an install/login hint, and a stored pick whose engine has since become unavailable falls back to Default with a one-line amber notice. The control is shown for every project, with or without a methodology.

**Issue actions (by status):**
- **Open:**
  - **Quick Action** — Marks the issue In Progress and opens a session (on the board's **Run engine**) whose agent fixes the issue, commits the change, and sets the issue to Done. It works on any project, with or without a methodology
  - **Continue as GroveSpec work** — Marks the issue as In Progress and opens a session that ties it to GroveSpec nodes (GroveSpec projects only; see *GroveSpec issue links* below)
  - **Promote to Story** — Convert an issue into a development story (BMad projects only; disabled if already linked)
  - **Promote to Epic** — Elevate an issue into an epic (BMad projects only; disabled if already linked)
  - **Edit** — Open the issue edit dialog
  - **Close** — Close the issue
- **In Progress:**
  - **Resume Development** — Resume development session for this issue (new session on the board's Run engine, like Quick Action). An issue linked to GroveSpec nodes resumes in the GroveSpec link session instead
  - **Continue as GroveSpec work** — Shown again on GroveSpec projects while the issue has no linked nodes yet (the route was never confirmed)
  - **Complete Issue** — Shown only when every linked GroveSpec node is done (see below)
- **Ready for Done:**
  - **Commit & Complete Issue** — Commit related changes and mark as Done
  - **Complete Issue** — Mark as Done without committing
- **Closed / Done / Promoted:**
  - **Re-Open** — Reopen the issue
- **Delete** — Permanently remove the issue (available in all states)

**Story actions (by status):**
- **Draft:**
  - **Validate & Fix Story** — Validate the story draft and fix issues
  - **Validate Story** — Validate the story draft without fix
- **Approved:**
  - **Start Development** — Begin implementing the story
  - **Validate & Fix Story** / **Validate Story** — Re-validate if needed
- **In Progress:**
  - **Resume Development** — Continue implementing the story
- **QA Passed / QA Waived:**
  - **Commit & Complete Story** — Commit related changes and mark as Done
  - **Complete Story** — Mark as Done without committing
  - **Re-request QA Review** — Re-request quality review
- **QA Failed / QA Concerns:**
  - **Apply QA Fix** — Apply fixes for QA issues (always offered)
  - **QA Review** — Re-request QA review; also offered unless Hammoc has confirmed fixes are still pending for the current gate (e.g., legacy stories or external BMad projects)
- **QA Fixed:**
  - **Apply QA Fix** / **QA Review** — Apply further fixes, or request re-review
- **Ready for Review / Ready for Done (no QA gate):**
  - **QA Review** — Request quality review

**Epic actions:**
- **View Sub-Stories** — Open a dialog showing all stories under the epic
- **Create Next Story** — Draft the next story for this epic with the SM agent (hidden when the epic is Done)

The menu supports keyboard navigation (Arrow Up/Down, Enter, Escape).

**GroveSpec issue links:** on a GroveSpec project, **Continue as GroveSpec work** hands the issue to an agent instead of fixing it directly. The agent reads the issue and its attachments, then the work tree, the related Task files, and the code, and proposes the nodes the issue touches — each with the evidence (which Contract, AC, or code it meets), never on a similar title alone. It recommends one route using the installed GroveSpec skills' own rules: change a node that already passed its gate (revise), fold the issue into a node still in progress, plan new work, or say that no route applies right now. **Nothing changes until you confirm.** After you confirm, the agent runs that GroveSpec step and records the link in both directions: a `## Linked GroveSpec Nodes` section in the issue file (one node id per line, e.g. `TASK-12`), and the issue id in the Task's Change Log or the plan's intent record. Board edits never remove that section. The board does not offer a node picker — to fix a wrong link, ask the agent in the same session or edit the section yourself.

Linked issues show their node ids as chips on the card (up to three, then *+N*). The issue edit dialog lists each linked node with its name and current status, marks open recheck candidates, and shows *Not in tree* for an id the tree no longer has; click a node to open its Task file. While the GroveSpec status cannot be read, only the ids are shown.

**Completing a linked issue is always your call.** When every linked node is in the tree, is `done`, and is not an open recheck candidate, an In Progress card shows **Linked work done** and its menu gains **Complete Issue**. Finishing the nodes never changes the issue's status on its own.

The run engine is **only a launch parameter** — nothing about the issue or story itself records an engine, and the file/status flow is the same on either engine. The BMad story and epic actions work on Codex too: the BMad bundle installs a Codex skill wrapper for every BMad command (§11). "Commit & Complete Issue" does not remember which engine worked on the issue — pick the same engine in the Run engine control if you want the commit to run there too.

### 10.10 Card Behavior

Cards display information based on their type:

- **Type badge** — [I], [S], or [E] with color coding
- **Severity badge** — For issues only, color-coded by level
- **Status badge** — Color-coded status indicator (stories also show QA gate badges such as QA Passed, QA Failed, etc.)
- **Issue number prefix** — Issues now show a short `#N` prefix (e.g., `#1`, `#42`) in monospace gray immediately before the title, so a board card and a chat mention or filename like `ISSUE-42.md` can be matched at a glance. Legacy issues without an `ISSUE-N` ID do not get a prefix
- **Epic progress bar** — On epic cards, shows completion percentage with done/total count
- **Story epic number** — Shows the parent epic reference
- **Linked GroveSpec nodes** — On issues linked to GroveSpec nodes, the node ids as chips, plus **Linked work done** when all of them are finished (§10.9)
- **Story / epic numbers** — Story cards show their story number (e.g. `12.3`) and epic cards `Epic N` before the title; issue cards add a one-line description preview and the issue type
- **Unrecognized status** — A card whose status matches none of the built-in badges shows its status text in a gray badge and is placed in the first column

**Click behavior:** Clicking an issue opens its edit dialog, an epic opens its sub-stories dialog, and a story opens its story file in the file editor. The same card actions are available to agents through the `hammoc_board_*` tools (§12.21).

### 10.11 Board Configuration

Customize the board layout via the gear icon:

**Columns:**
- Add, remove, and **reorder** columns (Arrow Up/Down buttons)
- Maximum **10 columns** allowed
- The **Open** and **Close** columns are required and cannot be deleted
- Each column has a name and a color

**Colors:**
- Pick from a preset **color palette** (swatches); a new column gets an unused one
- Colors appear as the column's top border

**Status Mapping:**
- Map statuses and QA gate badges (Open, Draft, Approved, In Progress, Blocked, Ready for Review, QA Passed, QA Waived, QA Failed, QA Concerns, QA Fixed, Ready for Done, Done, Closed, Promoted) to columns
- Statuses outside this list go to the first column (§10.10)

**Reset:**
- **Restore Defaults** button restores the original column layout (with confirmation dialog)

### 10.12 Mobile Kanban

On small screens, the board uses a swipe carousel:

- **Swipe left/right** to navigate between columns
- **Rubber-band resistance** at the first and last columns (cannot swipe past edges)
- **Indicator dots** at the bottom show current position
- Smooth transition animation between columns
- Touch-optimized card layout
