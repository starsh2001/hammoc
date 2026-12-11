---
name: create-board-issue
description: Create a new issue on the Hammoc Kanban board based on the current conversation. Use when the user asks to create an issue, register a bug, or add a task to the board.
argument-hint: "[issue title or topic (optional)]"
---

# Create Hammoc Board Issue

Analyze the current conversation and create an issue markdown file for the Hammoc Kanban board.

## Allowed Values

**Severity** (required, pick the most appropriate):
- `low` — cosmetic or minor inconvenience
- `medium` — noticeable but has workaround
- `high` — significant impact on usability
- `critical` — blocks core functionality

**Type** (required, pick one):
- `bug` — something is broken or not working as expected
- `improvement` — new feature, enhancement, or refactoring

**Status** (always set to `Open` for new issues):
- `Open`

## Procedure

### 1. Analyze Conversation

Review the conversation to extract:
- **Title**: concise summary of the issue (in the conversation language, under 60 chars)
- **Description**: detailed explanation including context, expected behavior, and any technical details discussed
- **Severity**: classify based on impact (`low` | `medium` | `high` | `critical`)
- **Type**: classify as `bug` or `improvement`

**Do NOT pre-fill `Linked Story` / `Linked Epic`** when creating a new issue. See the warning under [§5 Create Issue File](#5-create-issue-file) for why those fields must stay empty. Any related story/epic that came up in the conversation belongs in the **Description body** as a markdown link, not in the structured `Linked` fields.

**Always create ONE issue, never split into sub-issues.** Even when the scope is large (epic-level), all context — design notes, infra requirements, task lists, etc. — goes into a single issue's Description. The board has a "Promote to Epic" workflow: after promotion, stories are created from the epic. Sub-issues are not a concept in this board; splitting prematurely loses context and clutters the board.

If the skill was invoked with an argument, or the user's request itself names a title or topic, use it as the issue title or topic focus.

### 2. Confirm with User

Before creating the file, present a brief summary to the user:

```
Title: {title}
Type: {bug | improvement}
Severity: {low | medium | high | critical}
```

Ask if they want to adjust anything. Skip this step if the user explicitly said to just create it.

### 3. Resolve Issues Directory

The issues directory defaults to `docs/issues/`. If the project has BMad and `.bmad-core/core-config.yaml` defines `issuesLocation`, use that path instead — unless it points outside the project folder, in which case use `docs/issues/` (the board's own rule).

If the directory does not exist yet (a project's first issue), create it and continue — the board screen does the same on its first issue:

```bash
mkdir -p "{issuesDir}"
```

Stop only if this `mkdir` itself fails.

### 4. Generate Issue ID

The canonical filename format is **`ISSUE-{N}.md`** where `N` is a monotonically increasing integer. The candidate number is `max(existing issue numbers) + 1`. Legacy filenames (timestamp-hex-slug, etc.) are ignored by the numbering.

```bash
# List existing ISSUE-N.md files and compute the candidate number
next=$(ls {issuesDir}/ 2>/dev/null | grep -oE '^ISSUE-([0-9]+)\.md$' | grep -oE '[0-9]+' | sort -n | tail -1)
next=$((${next:-0} + 1))
```

The candidate is not yours yet: another conversation in the same project may pick the same number at the same moment. Step 5 takes the number only by creating the file exclusively, and moves to the next number when it already exists.

Do **not** use timestamp/hex/slug-based names — the board's issue service classifies those as legacy and auto-renames them on its next migration pass. Matching the canonical `ISSUE-N.md` pattern from the start avoids that churn.

### 5. Create Issue File

Create the issue file `{issuesDir}/ISSUE-{N}.md` with an **exclusive create** — never with a plain write, which silently replaces an issue another conversation created under the same number a moment earlier. Put the content (format below) in a temporary file first, then copy it in with the shell's no-clobber mode, moving to the next number while the name is taken:

```bash
tmp=$(mktemp)
cat > "$tmp" <<'ISSUE_EOF'
{the issue content, in the format below}
ISSUE_EOF
n=$next; created=
while :; do
  if ( set -C; cat "$tmp" > "{issuesDir}/ISSUE-$n.md" ) 2>/dev/null; then created=1; break; fi
  # Taken by another issue: try the next number. Any other failure: stop.
  [ -e "{issuesDir}/ISSUE-$n.md" ] || break
  n=$((n + 1))
done
rm -f "$tmp"
if [ -n "$created" ]; then echo "created ISSUE-$n.md"; else echo "could not create {issuesDir}/ISSUE-$n.md" >&2; fi
```

`N` is the number this loop ended on — use it in every later reference (step 6). Never write to an `ISSUE-{N}.md` that already exists.

The issue content uses this exact format:

```markdown
# {Title}

## Status

Open

## Description

{Detailed description in the conversation language. Include context from
the conversation, expected behavior, technical considerations, and any
story breakdowns if applicable.}

## Severity

{low | medium | high | critical}

## Type

{bug | improvement}

## Linked Story



## Linked Epic

```

**Important format rules:**
- Each section header (`## Status`, `## Description`, etc.) must be followed by a blank line, then the value, then another blank line
- Empty sections (Linked Story, Linked Epic) must still have a blank line after the header
- Do NOT add sections that don't exist in the template (e.g., no `## Attachments` unless there are actual attachments)
- The file must end with a trailing newline

> **⚠️ Never put references into `Linked Story` / `Linked Epic`.**
>
> These two fields are **promotion bookkeeping**, not reference links. They are auto-populated by the board's `Promote to Story` / `Promote to Epic` actions to record the resulting story/epic ID. When non-empty, the board treats the issue as already promoted and **disables the promote action** (the board's card menu greys out the promote entries whenever a `Linked` field has any value).
>
> If you put a related story/epic ID or roadmap link here for "reference" purposes, you silently block the user from ever promoting the issue through the UI. They will see a greyed-out menu item with an "already promoted" tooltip even though no promotion happened.
>
> **Rule:** On a new issue, leave both fields empty. Put any related story/epic mention in the **Description body** instead (as a `[ISSUE-X](ISSUE-X.md)` link or a "Related: Story X.Y" line). The `Linked` fields stay reserved for the promote action to fill in later.

### 6. Confirm Creation

After creating the file, tell the user:
- The issue file path (as a clickable markdown link)
- That it will appear in the board's Open column on refresh
