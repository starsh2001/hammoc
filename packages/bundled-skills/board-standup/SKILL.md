---
name: board-standup
description: Read the Hammoc project board issues from disk and produce a standup summary — status distribution, urgent unresolved items, stalled work, and a short prioritized what-to-do-today list. Use when the user asks for board status, a standup, priority triage, or "what should I work on today" ("보드 정리해줘", "오늘 뭐 하지").
---

# Board Standup

Give the user a standup-style read of their Hammoc Kanban board: where things stand, what is urgent, what looks stuck, and a small prioritized suggestion for today. **Read-only** — this skill never changes the board; issue files are read straight from disk (no MCP tools required).

## Procedure

### 1. Resolve the Issues Directory

The board's issues live as markdown files. Default directory: `docs/issues/`. If the project has `.bmad-core/core-config.yaml` and it defines `issuesLocation`, use that path instead (same resolution rule the board itself uses).

A missing directory or an empty board is a **normal case**, not an error — say the board is empty and offer to capture open threads from the conversation as issues (see step 5).

### 2. Parse the Issue Files

Read every `ISSUE-*.md` file in the directory (top level only — ignore subdirectories such as `reviews/`, which holds review YAML, and ignore non-issue files). From each file extract:

- **Title** — the `# H1` heading
- **Status** — the text under `## Status`
- **Severity** — the text under `## Severity` (`low` | `medium` | `high` | `critical`)
- **Type** — the text under `## Type` (`bug` | `improvement`)
- **Last touched** — the file's modification time (staleness signal)

Skip files that do not parse; mention them in one line rather than failing the standup.

### 3. Aggregate

Normalize each status (lowercase, spaces → hyphens) and group into the board's default five columns:

| Column | Status values |
|--------|---------------|
| **Open** | `open` |
| **To Do** | `draft`, `approved`, `blocked` |
| **Doing** | `in-progress`, `qa-failed`, `qa-concerns` |
| **Review** | `ready-for-review`, `qa-passed`, `qa-waived`, `qa-fixed`, `ready-for-done` |
| **Close** | `done`, `closed`, `promoted` |

A status outside this vocabulary goes into the column it most plausibly belongs to, flagged as non-standard.

On top of the column counts, surface:
- **Urgent**: `critical` / `high` severity items not in Close — call these out individually.
- **Stalled**: Doing-column items whose file has not been touched for a long stretch (roughly a week or more) — likely stuck, worth asking about.
- **Blocked**: anything with status `blocked`, with its title.

### 4. Suggest Today's Priorities

Recommend a **short ranked list** (about 3 items, not an exhaustive dump), each with a one-line reason. Sensible default ordering:

1. Urgent unresolved (`critical` > `high`) first
2. Unblocking blocked/stalled work second
3. Finishing near-done work (Review column) before starting new Open items

Adjust the ranking to what the conversation says the user cares about right now.

### 5. Capture New Issues (optional handoff)

If the conversation has surfaced problems that are not on the board yet, offer to file them with the bundled `create-board-issue` skill — one issue per problem, created only with the user's go-ahead.

## Boundaries

- **Never modify the board.** No status edits, no file writes — moving cards is the UI's job.
- Output in the conversation language.
- Keep the summary compact: counts + callouts + priorities. The user can open the Board tab for the full picture.
