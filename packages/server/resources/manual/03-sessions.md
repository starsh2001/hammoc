## 3. Sessions

### 3.1 Session List

Access the session list via the sidebar or quick panel:

- **Sections** — The list is split into **Pinned sessions**, **Active**, **Unread**, **Waiting** and **Other sessions**; a session sits in the first one it matches. Search results are one flat list
- **Title** — The session's name if you gave it one (marked with a tag icon; hover to see the first prompt), otherwise its first prompt. An amber pin marks a pinned session
- **Engine badge** — **Claude** (blue) or **Codex** (green) on every session. A session opened but not sent to yet shows no badge, because its engine is decided by the first message
- **Agent badge** — Active BMad agent shown as a purple badge (if set)
- **Session ID** — Truncated identifier
- **Message count** — Number of messages in the session
- **Date** — When the session was last active. A conversation continued outside Hammoc (`claude --resume`, `codex resume`) moves up by that time too
- **Streaming indicator** — Green dot with animation when streaming
- **Connected indicator** — Amber pulsing dot with a "Connected" badge when a screen has the session open but no turn is running
- **Background tasks badge** — An amber badge with a count shows background work still running after the turn ended (§2.25)
- **Runner badge** — A blue numbered-list badge names the script-runner instance using the session (§17.4)
- **Pending question indicator** — Cyan pulsing dot with "Awaiting selection" badge when a session has an active `AskUserQuestion` waiting for user input. Appears alongside the session entry so you can spot sessions that need attention without opening each one
- **Early visibility** — New sessions appear in the list as soon as a message is sent, with no brief delay
- **Active session promotion** — When a session starts streaming, it jumps to the top of the list and its relative timestamp stays current for the whole turn (it no longer shows the previous turn's time while streaming). Project cards on the project list follow the same live ordering
- **Unread dot** — A blue dot marks a session whose turn ended while nobody was viewing it. "Viewing" means the conversation is open on a screen that is in front and was used (mouse, keyboard, touch or scroll) in the last 5 minutes — so a conversation left open on a PC while you are away, in a background tab, or on a phone with the screen off still gets the dot when its turn ends. The dot clears when a screen starts viewing it: when you open it, or when you come back to a screen where it is open and use it. **Mark all read** (in the toolbar's ⋮ **Bulk actions** menu) clears the project's dots; with the assistant on, expanding the conversation in Hami's unread list (or its **Mark all read**) clears it too (§5.8)
- **Script runner groups** — Sessions used by the same script-runner instance are gathered into one group card (numbered-list icon, instance name, session count, active/waiting dots, unread count). Tap the card to expand the sessions beneath it as smaller cards in a tree; the button on the card's right opens the instance's task details (§17). The group sits in the highest section any of its sessions belongs to (e.g. pinned), each session inside keeps its own pin and unread marks, and the group stays after the run ends — it disappears only when you delete the instance. Search results are not grouped
- Empty sessions are hidden by default (toggle with the eye icon)
- **Refresh indicator** — At the left of the toolbar, the same indicator as on the project list (§5.1) tells you how fresh the list is: nothing when up to date, a spinner while re-reading (with **As of N seconds ago** and a dimmed list once it takes longer than 0.3 seconds), **Refresh failed · last checked HH:MM** with the list kept on screen when re-reading fails, or **Offline copy · as of HH:MM** when you open the list, the server has not answered within 4 seconds and the browser has a copy from the last 5 minutes — the real list replaces it as soon as it arrives

### 3.2 Creating a New Session

- Click **New Session** in the session list toolbar or the new-session button in the chat header
- Each session gets a unique ID

### 3.3 Session Search

Two distinct search modes:

- **By name/ID** — Matches the session name, ID or first prompt
- **By content** — Once you type a query, tick **Search conversation content** to search the messages themselves (slower). It scans the most recent 100 conversations first; **Search older conversations** widens the scan by 100 each time and shows how many were searched ("Searched X of Y conversations")
- Matching sessions are filtered and displayed in the list
- "Load more" pagination for large result sets

### 3.4 Session Operations

- **Rename** — Choose **Rename** in the row's ⋮ menu (or **Remove name**), or click the name in the chat header (**Set name** when it has none)
- **Pin / Unpin** — From the row's ⋮ menu; keeps the session in the **Pinned sessions** section at the top
- **Disconnect other devices** — On a Connected session, closes it on every other screen (they return to the list with a notice). **Disconnect devices from all sessions** in the toolbar's ⋮ menu does this for the whole project
- **Export** — Download the session as a Markdown file from the row's kebab menu (see §3.6)
- **Delete** — Remove a session (with confirmation)
- **Selection mode** — Select multiple sessions for batch delete
- **Delete empty sessions** — Bulk-delete all empty sessions at once (the button shows while empty sessions are made visible with the eye icon)
- If a deleted session is open in another tab or device, that screen shows "This conversation was deleted." and returns to the session list
- **Streaming guard** — A session whose turn is generating a response cannot be deleted: its delete action is disabled with a "Cannot delete while a response is being generated" hint, and batch deletion skips it. A session a script run is holding (§17) is not deleted either — its next step would fail, even while its turn waits on a card: its delete action is disabled while that turn runs, deleting it otherwise says to stop the run first, and batch deletion skips it
- **Waiting for an answer** — A session whose turn is waiting for your answer (a question, plan approval or tool approval card left open) can be deleted: its delete action asks "This conversation is waiting for an answer. Stop it and delete it?", and confirming stops the turn the way the Stop button does, waits for it to end, then deletes the session. A batch delete that includes such sessions says how many are waiting and stops and deletes them along with the rest. If the stopped turn does not end in time, the session is kept and you can try again

### 3.5 Quick Session Panel

Access sessions without leaving the chat:

- Open the quick panel (sidebar tab)
- Switch between sessions instantly
- See session previews and status — each row shows the engine badge, unread dot, name tag, status dot, an "Awaiting selection" badge while a question waits, message count, time and the runner badge; the current session has a blue left bar. A search box filters by name, ID or first prompt
- **Side toggle** — Move the panel to the left or right side using the button in the panel header
- **Open in full tab** — A maximize button in the panel header jumps to the corresponding full project tab. The Sessions, Files, Git and Terminal panels share this button
- **Hami tab** — While the assistant is on, a fifth tab named after Hami (orb icon) holds Hami's notifications and runners lists and an input that hands Hami a new job (§5.8). Its icon carries the Hami button's notifications badge (in the Git tab's badge spot) and a blue dot while Hami has unread replies of its own, whether or not the tab is active. It has no full-tab button; open it with the Hami button or **Alt+H**. Turning the assistant off removes the tab (an open Hami tab switches to Sessions)
- **Mobile swipe** — Swipe inward from the screen edge to open, swipe back toward the edge to close. The header's panel button, the swipe and the panel opening by default on a PC all reopen the tab you used last, the Hami tab included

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

Export works on both engines. A Codex session exports as a single linear transcript (Codex history has no branches, and its internal reasoning is encrypted, so there are no branch dividers or thinking blocks).
