## 3. Sessions

### 3.1 Session List

Access the session list via the sidebar or quick panel:

- **Preview** — First prompt of each session
- **Session name badge** — Custom name shown as a blue badge (if renamed)
- **Agent badge** — Active BMad agent shown as a purple badge (if set)
- **Session ID** — Truncated identifier
- **Message count** — Number of messages in the session
- **Date** — When the session was last active
- **Streaming indicator** — Green dot with animation when streaming
- **Waiting indicator** — Amber pulsing dot with "Waiting" badge when a session is connected but not yet streaming
- **Pending question indicator** — Cyan pulsing dot with "Awaiting selection" badge when a session has an active `AskUserQuestion` waiting for user input. Appears alongside the session entry so you can spot sessions that need attention without opening each one
- **Queue badge** — Shown when queue runner is active on the session
- **Early visibility** — New sessions appear in the list as soon as a message is sent, with no brief delay
- **Active session promotion** — When a session starts streaming, it jumps to the top of the list and its relative timestamp stays current for the whole turn (it no longer shows the previous turn's time while streaming). Project cards on the project list follow the same live ordering
- Empty sessions are hidden by default (toggle with the eye icon)

### 3.2 Creating a New Session

- Click the **New Session** button in the header
- Each session gets a unique ID

### 3.3 Session Search

Two distinct search modes:

- **By name/ID** — Client-side filtering of the session list by name or session ID
- **By content** — Toggle "Search content" to search through actual conversation messages (server-side, slower but thorough)
- Matching sessions are filtered and displayed in the list
- "Load more" pagination for large result sets

### 3.4 Session Operations

- **Rename** — Click the edit icon next to the session name
- **Export** — Download the session as a Markdown file from the row's kebab menu (see §3.6)
- **Delete** — Remove a session (with confirmation)
- **Selection mode** — Select multiple sessions for batch delete
- **Delete empty sessions** — Bulk-delete all empty sessions at once
- **Streaming guard** — A session that is currently streaming cannot be deleted: its delete action is disabled with a "Cannot delete while streaming" hint, and batch deletion skips streaming sessions

### 3.5 Quick Session Panel

Access sessions without leaving the chat:

- Open the quick panel (sidebar tab)
- Switch between sessions instantly
- See session previews and status
- **Side toggle** — Move the panel to the left or right side using the button in the panel header
- **Open in full tab** — A maximize button in the panel header jumps to the corresponding full project tab. All four quick panels (Sessions, Files, Git, Terminal) share this button
- **Mobile swipe** — Swipe inward from the screen edge to open, swipe back toward the edge to close

### 3.6 Session Export (Markdown)

Download an entire conversation as a single Markdown file:

- **From the chat header** — Click the download icon (desktop); on mobile it lives in the header's ⋮ overflow menu
- **From the session list** — Open a session row's kebab menu (⋮) and choose **Export**

Export is a one-click browser download with no options dialog. The file is named after the session name (or the session ID if unnamed), with unsafe characters sanitized.

**What the file contains:**

- A header with the session title, session ID, project, export time, and message count
- Every user and assistant message, including **all conversation branches** — fork points are marked with `━━━ Branch N/M ━━━` dividers and the latest branch is labeled
- Thinking blocks and tool results wrapped in collapsible `<details>` sections; tool calls listed with their input parameters
- Compaction boundaries and background-task notifications as compact markers

Image and PDF attachments are noted by count only — binary content is not embedded.

